/**
 * serve/runtime —— serve 运行时装配（运行栈＋依赖注入）
 *
 * 依据（实现单引用）：plan/05 IMPL-06-05「serve 拆分·config/runtime/run」（LANE-E）；
 *   docs/v2/16 §三 daemon 行（DISP-02：serve 拆 config/runtime/run，薄壳只留转发）；
 *   docs/17-§2（主循环七相位——装配不改相位）；22-§一（唤起源注册表，源零直驱）；
 *   17-§7（网关写收口）；38-§2（L1 热重载）；130-P3（频道供给）；105-刀B（notify 广播）。
 *
 * 职责：buildServeRuntime —— executor 注册/平台网关/人事同步/频道供给/notify 广播/唤起源
 * 注册表的装配，返回统一 ServeRuntime（engine＋scheduler＋sources＋hotReload＋stop）。
 * 行为/错误码/事件序与原 assembly/serve.ts 装配段零漂移；run.ts 只消费返回值。
 *
 * 拆分纪律（20-§十五.三／.四）：本文件是 assembly/serve/ 子域件，域平面零新增散件；
 * 配置解析/身份派生在 config.ts，主循环与停机编排在 run.ts，executor 注册面在
 * executor-face.ts——拆出件与本文均 <600 行（尺寸阈即拆件依据）。
 */
import { loadCompanyDirectory, readDirectoryFiles } from '@studio-next/company'
import { loadRolePacks } from '../roles/loader.ts'
import type {
  CompanySnapshot,
  CostGuardConfig,
  InvokeSource,
  PersonRef,
  ScheduledJob,
  SourceManifest,
} from '@studio-next/contract'
import type { Ledger } from '@studio-next/store'
import path from 'node:path'
import { createEngine, ENGINE_CONFIG_DEFAULTS, parseDataChangeRoutes, type Engine, type EngineConfig } from '../../engine/engine.ts'
import type { FrozenAsset } from '../../evolve/evolve-guard.ts'
import { mergeDataChangeRoutes } from '../../engine/intents/taxonomy.ts'
import { createCostNotifyOutlet } from '../../engine/intents/escalate.ts'
import { wirePeopleChangeSource } from '../../engine/hrsync/people-change-source.ts'
import { wireRelaySource, wireResumeSource, type RelayWorkSignal } from '../../engine/intents/relay-resume-sources.ts'
import { buildServeDirectiveDeps } from '../../engine/directive/index.ts'
import { createDefaultGateRunner, createAcceptanceGateRunner } from '../../engine/gate.ts'
import { createDefaultMergeRunDeps } from '../../engine/merge/default-deps.ts'
import { createHotReload, type HotReload, type HotReloadApplyReport } from '../../control/hot-reload.ts'
import { PLUGINS_DIR, executorFamiliesOf, wireCompanyAssets } from '../assets/wire.ts'
import { wireServeOps } from '../ops/index.ts'
import { bootRecordRoster, wireServeRecords } from '../records/index.ts'
import { wireObservationFace } from '../observe/wire.ts'
import { makeUlid } from '../../engine/tools/id.ts'
import { logJobContractWarnings } from '../../engine/jobs/freshness.ts'
import { registerJobSources } from '../sources/jobs.ts'
import { createDefaultAssembler, type PromptAssembler } from '../../engine/prompt-assembly.ts'
import type { Scheduler } from '../../engine/scheduler.ts'
import { flowsFromWorkflows } from '../../engine/typeflows.ts'
import type { MatrixHrFace } from '../../engine/hrsync/hrsync.ts'
import type { MatrixRoomFace, MatrixRoomFaceContext } from '../../engine/rooms/room-duty.ts'
import { wireServeNotify } from './notify/notify-face.ts'
import { conversationAcceptanceOptions, wireServeConversation } from './conversation-face.ts'
import { wireServeOutboundGate } from '../outbound-gate/wire.ts'
import type { NotifyBroadcastFace } from '../../engine/notify/broadcast.ts'
import { assembleHrSync } from '../hrsync/assemble.ts'
import { wireGatedPlatform, wirePlatform } from '../platform/wire.ts'
import {
  createFileWatchSource,
  createSchedulerSource,
  createSourceRegistry,
  FILE_WATCH_MANIFEST,
  SCHEDULER_SOURCE_MANIFEST,
} from '../../engine/sources.ts'
import { startChannelSupply, wireRoomFace } from '../channels/channels.ts'
import { seedJobs } from '../jobs-seed/jobs-seed.ts'
import { daemonIdentity, type ServeConfig } from './config.ts'
import { wireChatdMentionSource, type ChatdSourceFactory } from './chatd-mention-source.ts'
import { authorityEvidenceGateOptions } from '../serveconfig/authority.ts'
import { wireAiwsFace } from './aiws-face.ts'
import { wireWorkspaceFace } from './workspace-face.ts'
import { buildServeEngineConfig } from './engine-config.ts'
import { loadRootDelegationFace } from './root-delegation/root-face.ts'
import { wireWorkerKeys } from './root-delegation/worker-key-face.ts'
import { wireKimiTokenFace } from './kimi-token/kimi-token-face.ts'
import { wireDerivation } from './derivation.ts'
import { wireExecutorFace } from './executor-face.ts'
import { wireServeEvolveSelfCheck } from './evolve-face.ts'
import { wireServeApi } from '../api/serve-face.ts'
import { wireSecretTrust, type SecretDeclarationInput } from '../trust/wire.ts'
import { wireServeHarvestRecords } from '../harvest/records-wire.ts'
import { createCompanyWriteFace, type CompanyWriteFace } from '../../engine/company-write/runtime.ts'
import { createModelsHotSwap, type ModelsHotSwap } from './models-hot-swap.ts'
import { createCompanyApplySegment } from './company-apply.ts'
import { createServeWriteMode, createServeWriteModeReconciler } from './write-mode/face.ts'
import type { ServeRecordsOptions, ServeRuntime } from './runtime-types.ts'
import type { ObjectRecordPositions } from '../../engine/records/object-wire.ts'
import { wireProposalImportFromServe, wireProposalL4GateFromServe, wireProposalSourceHoldFromServe } from '../../control/proposal-import/index.ts'
export type { ServeRuntime }

/** matrix 源 manifest（工厂注入面——daemon 不强依赖 @studio-next/matrix，22-§二） */
const MATRIX_MANIFEST: SourceManifest = {
  name: 'matrix',
  kind: 'mention',
  configSchema: '注入工厂（装配单元供 createMentionSource 产物；daemon.yaml matrix 开关）',
}

/**
 * 装配 serve 运行栈：唤起源统一走注册表（22-§一）——
 *   - jobs=true：快照播种 + scheduler 源注册（源开关=既有 jobs 键，缺省语义不动）；
 *   - matrix=true：注入工厂装配（开而未注入=CONFIG_INVALID 拒启动）；
 *   - fileWatch=true：watch-file 示例源注册（fileWatchPath 必配）。
 * 源的 emit 由 runServe 的 startAll 统一接进 engine.ingest——源零直驱，决策归主循环。

 */
export function buildServeRuntime(
  config: ServeConfig,
  ledger: Ledger,
  snapshot: CompanySnapshot,
  opts?: {
    log?: (line: string) => void
    clock?: () => number
    quarantineMs?: number
    /** matrix 源工厂（matrix: true 时调用；不注入=CONFIG_INVALID——daemon 不强依赖 matrix 包） */
    matrixSource?: () => InvokeSource
    /** chatd 源工厂（M4-1 task-136）：mentionSource: chatd 时以 roster 在册工号回调（不注入=CONFIG_INVALID——boot 组合根注入 createChatdMentionSource 产物） */
    chatdSource?: ChatdSourceFactory
    /** Matrix 人事执行面工厂（DEV-48；hrSync+hrMatrix 时调用；结构同形 Engine 侧，不 import matrix 包） */
    hrMatrixFace?: () => MatrixHrFace
    /**
     * Matrix 频道供给面工厂（130-P3，130 提案 §6.7.3-③；matrixChannels: true 时调用）：
     * 装配单元（apps/boot）注入 createMatrixProvisionFace 产物（结构同形 engine/rooms/room-duty
     * MatrixRoomFace——daemon 不 import @studio-next/matrix，同注入纪律）。ctx.snapshot 活取
     * 公司快照（L1 热重载新鲜面）——daemon 只收工厂不持 Matrix 网络面。
     */
    matrixRoomFace?: (ctx: MatrixRoomFaceContext) => MatrixRoomFace
    /**
     * notify 广播面（105-刀B，studio-dev-219；matrixChannels: true 时由 boot 注入）：
     * createMatrixBroadcastFace 产物（结构同形 engine/notify/broadcast NotifyBroadcastFace
     * ——daemon 不 import @studio-next/matrix，同注入纪律）。注入后：①拍边界中继把本拍
     * 新事件（TickReport.events）按冻结路由表广播到 #alert/部门频道/总览；②engine escalate
     * cost-threshold 警戒出口从 v0 日志线切到 IM 即时广播（129 批示项④）。不注入=面关零
     * 行为（v0 出口保留——面板第一落点语义不变）。
     */
    notifyBroadcast?: NotifyBroadcastFace
    /** 出站脱敏补充秘密面（DEV-48，docs/52-§十二；matrix shared_secret 等装配单元持有物） */
    hrKnownSecrets?: readonly string[]
    /** 五对象记录载体生产位置（studio-dev-537；缺省=载体不开面，不以 daemon 冒充决定者） */
    objectPositions?: ObjectRecordPositions
    /**
     * 进化判负自检注入面（测试确定性；缺省=仓样例集 FROZEN_FRAMEWORK_ASSETS + cwd 真文件
     * 哈希——src/evolve/evolve-guard.ts 头注锚定口径）：manifest/hashFile/fileExists 逐项覆盖。
     */
    evolveSelfCheck?: {
      manifest?: readonly FrozenAsset[]
      hashFile?: (assetPath: string) => string
      fileExists?: (assetPath: string) => boolean
    }
    /** PORT-TRUST 凭据目录声明（组合根注入；缺省=目录空置，伙伴档/供给 fail-closed） */
    secretDeclarations?: readonly SecretDeclarationInput[]
    proposalImportApprovalKeys?: readonly import('../../control/proposal-import/types.ts').ProposalApprovalKey[]
  } & ServeRecordsOptions,
): ServeRuntime {
  const rawLog = opts?.log ?? ((line: string): void => console.log(line))
  const clock = opts?.clock ?? ((): number => Date.now())
  // —— 出站闸（IMPL-07-11；docs/v2/15 §4.4/4.5）：五出口＋三不入统一件。日志/平台写/通知/
  //    提示词/台账五处即刻过闸；证据导出经 engineConfig.evidenceExportGuard（收割归档/对账
  //    补收写出前），API 响应经 guardResponse——五出口全 wired（outbound-gate/exits.ts）
  const outbound = wireServeOutboundGate({
    env: process.env,
    ledger,
    company: config.company,
    dept: snapshot.departments[0]?.path ?? ENGINE_CONFIG_DEFAULTS.deptFallback,
    issue: ENGINE_CONFIG_DEFAULTS.heartbeatIssue,
    clock,
    rawLog,
    ...(opts?.hrKnownSecrets !== undefined ? { extraKnowns: opts.hrKnownSecrets } : {}),
  })
  const log = outbound.guardLog(rawLog)
  // 三不入·库（docs/v2/15 §4.5）：台账写口一处收口（失败落账 sink 持原件，避免自噬）
  ledger = outbound.createStoreWriteGuard(ledger)

  // —— 派生树面（GAP-V2-04 S6）：持久网关重建＋派发 0 号闸＋spawn 前登记＋撤回入口 ——
  //    装配期失败即抛（run.ts 不吞）＝启动 fail-closed，不静默关闸。写入口经已持 202-P4
  //    写者租约的 ledger 句柄，不另开库/不另建锁。
  const derivation = wireDerivation({ ledger, clock, company: config.company, log })

  // —— PORT-OPS 面（OPS 补形 A；v2/14 §1.8）：装配体在 assembly/ops/serve-face.ts；不自动触发。
  const opsFace = wireServeOps({ ledger, clock, guardRecord: outbound.gate.guardStoreRecord, log })
  // —— 记录族生产写面（studio-dev-527；docs/17-§2 映射表）：PORT-HIST append 唯一写口。
  const recordsFace = wireServeRecords({
    ledger,
    company: config.company,
    guardRecord: outbound.gate.guardStoreRecord,
    log,
    clock,
    ...(opts?.recordsRootGrant !== undefined ? { rootGrant: opts.recordsRootGrant } : {}),
    ...(opts?.objectPositions !== undefined ? { positions: opts.objectPositions } : {}),
  })
  const companyState: { snapshot: CompanySnapshot } = { snapshot }
  const observationFace = wireObservationFace({ ledger, snapshot: companyState.snapshot, company: config.company, clock, makeId: makeUlid, log, guardRecord: outbound.gate.guardStoreRecord }) // 观察面 OBS 装配（studio-dev-539/617；搬移说明见 assembly/observe/wire.ts 头注）

  const typeFlows = flowsFromWorkflows(snapshot.workflows)
  if (typeFlows !== undefined) {
    log(`[serve] 类型流装载：${Object.keys(typeFlows).length} 类（${Object.keys(typeFlows).join('、')}）——T 键叠缺省表（docs/18-§2.1.1）`)
  }
  // 岗契约装载警告（127-A R3 配套，§4.1 诚实化——不阻断）：patrol 缺 T:patrol 流①＋patrol×output②
  logJobContractWarnings(snapshot.jobs, typeFlows, log)
  // daemon 网关身份（共享活对象——reload 时 mutate ctx 三字段，署名跟随新组织）
  const identity = daemonIdentity(config, snapshot)

  // —— SEC-ROOT-02 启动腿（docs/v2/15 §7.3；studio-dev-530）：装载部署信任域根委任并交
  //     createGateway 构造期验。缺省 env＝不装 root 面（rootPreflight 恒拒 gw-root-no-delegation，
  //     「没配」≠「不用验」）；载体坏/缺证明＝CONFIG_INVALID 拒启（禁先起来后补）。
  const rootDelegation = loadRootDelegationFace({ log })

  // .AIWS 员工工作区树（DEV-28，docs/43-§五+§十9）：体=aiws-face.ts（20-§十五.三 拆件；
  // 热重载 apply 段复用同一 aiwsRoot/aiwsClock 活引用，不双源）
  const { aiwsRoot, aiwsClock } = wireAiwsFace(config, snapshot, clock, log)
  // 常驻角色工作目录树（studio-dev-723 / 计划 725；docs/90-§八）：与 .AIWS 分工——
  // .AIWS=单次执行证据沙盒，workspaces=常驻角色家；热重载 apply 段复用同一活引用。
  const { workspaceRoot, workspaceClock } = wireWorkspaceFace(config, snapshot, clock, log)

  // —— executor 面装配（注册表/桥接 overlay/价目表与档位/judge 两址）——体=runtime-executor（20-§十五.三 先拆再增：本段零 engine 实例依赖，构造结果供下方 engine 注入与启动日志）
  const { registry, catalog, modelRoles, modelTierTickets, modelSources, judgeHook, acceptance, realGate, restartProbe, capabilitySupply, dispatchSelection } = wireExecutorFace(config, {
    ledger,
    clock,
    log,
  })

  // data-change 路由登记位（129-A）：坏形态 CONFIG_INVALID 明报拒启动（解析件在 engine/intents/taxonomy.ts）
  const dataChangeRoutes = mergeDataChangeRoutes(snapshot.hooks, parseDataChangeRoutes(config.dataChangeRoutes)) // 129-C：org-config 规范位+daemon.yaml 逃生位逐键覆盖；合并空=undefined（路由闸 fail-closed 不变）

  const engineConfig: EngineConfig = buildServeEngineConfig({
    config,
    snapshot,
    aiwsRoot,
    dataChangeRoutes,
    modelRoles,
    modelTierTickets,
    acceptance,
    typeFlows,
    evidenceExportGuard: outbound.gate.guardEvidenceExport,
  })
  // 装配器工厂（L1 热重载换装配器=换快照重建——静态部分不随公司目录变）
  const makeAssembler = (): PromptAssembler => {
    // L2.5 角色包（studio-dev-724）：公司目录 prompts/roles 只读装载；热重载重建装配器时重读。
    const rolePacks = config.companyDir !== undefined ? loadRolePacks(path.resolve(config.companyDir)) : undefined
    return createDefaultAssembler({
      fwkVersion: 'v0.5-demo',
      frameworkPrompts: '你是 Studio Next demo worker：按任务书目标产出，落 REPORT 与 summary，验收口径即闸门。',
      snapshot: companyState.snapshot,
      acceptance,
      docRefs: ['docs/17-§2（主循环七相位）', 'docs/17-§6（收割四要件）'],
      redactKnown: outbound.gate.promptRedactor, // 三不入·提示词（IMPL-07-11；IMPL-06-12 注入点）
      ...(rolePacks !== undefined
        ? {
            rolePack: (person: PersonRef) => {
              const pack = rolePacks.rolePackFor(person.id)
              return pack === undefined
                ? undefined
                : { roleClass: pack.roleClass, classText: pack.classText, cardText: pack.card.body, cardVersion: pack.card.version }
            },
          }
        : {}),
    })
  }

  // worker 级 wkey（17-§7）：按单签发→TaskBrief.credentials env 注入→关单吊销（src/engine/worker-key.ts）
  const workerKeys = wireWorkerKeys(config, identity, clock, log, rootDelegation)
  // Kimi（kimi-coding）token 注入面（docs/quality/kimi-on-dsh.md §4）：dispatch 前按需刷新＋现读
  // token 文件→KIMI_API_KEY（v1.4 env 通道）；未路由 kimi-coding 源=零触发零行为（恒装配）。
  const kimiToken = wireKimiTokenFace({ log })
  // raw platform（未包网关代理的原件）：engine 拿 gated 代理（下）；daemon 自身动作
  //（hr-sync 对账单开单）拿原件——网关收口的是 worker 写路径，非 daemon 自身动作
  const rawPlatform = wirePlatform(config)

  // —— 人事同步器装配（DEV-48，docs/52-§九；hrSync: true 时）：三面执行体 + 消化器 ——
  //    注入位=EngineDeps.hrSync（相位 7 尾 drain）；关=零装配零注入行为零变；装配体收口
  //    assembly/hrsync/assemble.ts（台账镜像+断电复位+两平台面接线——52-§六/§七/§九）。
  const hrDigester = assembleHrSync({
    config,
    ...(opts?.hrMatrixFace !== undefined ? { hrMatrixFace: opts.hrMatrixFace } : {}),
    ...(opts?.hrKnownSecrets !== undefined ? { hrKnownSecrets: opts.hrKnownSecrets } : {}),
    ledger,
    snapshot,
    clock,
    log,
    engineDeptFallback: engineConfig.deptFallback,
    platformIssues: rawPlatform.issues,
    makeId: makeUlid,
  })
  // —— 记录面相位 0 启动装载（studio-dev-605 刀B）：**必须在上面 assembleHrSync 的 syncCompany 镜像之后**——
  //    否则新库名册为空、任职/授权链必然拒写；幂等（同 recordId 重放 deduped），随每次启动重跑即可。
  bootRecordRoster({ records: recordsFace.records, at: clock(), ...(log !== undefined ? { log } : {}) })
  // —— 频道供给面装配（130-P3，130 提案 §6.7.3；装配体拆至 assembly/channels/）：
  //    matrixChannels 关=零装配零注入，既有行为字节不变（同 hrSync 纪律）。
  let roomFace: MatrixRoomFace | undefined
  if (config.matrixChannels) roomFace = wireRoomFace(opts?.matrixRoomFace, () => companyState.snapshot)
  // —— notify 广播中继装配（105-刀B，studio-dev-219）：体=serve/notify-face.ts（20-§十五.三
  //    先拆再增——面注入=开，缺省=零装配零行为；matrix 挂=IM 副本缺失，面板仍第一落点）。
  const { face: wrappedNotifyFace, wired: wiredNotify } = wireServeNotify({ face: opts?.notifyBroadcast, outbound, company: config.company, companyDir: config.companyDir, engineConfig, ledger, clock, people: companyState.snapshot.people, log })
  // —— 制作人-岗位持久对话装配（docs/21-§七，studio-dev-646 Phase 1；关=零装配零注入）——
  //    装配体拆至 assembly/serve/conversation-face.ts（先拆后增：runtime 只留一行调用）
  const wiredConversation = wireServeConversation({ config, wrappedNotifyFace, ledger, people: () => companyState.snapshot.people, log })
  // 闸门双形态（v0.5 真单刀）：真单=逐条真执行冻结验收命令；demo=exit0 模拟占位。验收闸门超时透传
  // （task-138）：daemon.yaml acceptanceTimeoutMs 单一生效值双消费（收割闸门+合并跑门禁——缺省 undefined
  // 由 gate.ts/default-deps.ts 兜底 60s，不复制真源）；FIX-04 ②（task-158）证据复验闸复用同一实例独立复跑。
  const acceptanceGate = realGate
    ? createAcceptanceGateRunner(acceptance, {
      ...conversationAcceptanceOptions(wiredConversation),
      ...(config.acceptanceTimeoutMs !== undefined ? { timeoutMs: config.acceptanceTimeoutMs } : {}),
    })
    : undefined
  // cost 警戒出口（181 EngineDeps.notify 注入件）：面注入=IM 即时广播叠加（129 批示项④）
  const costNotifyOutlet = wiredNotify?.costNoticeOutlet ?? createCostNotifyOutlet(log)
  // 平台写出站闸（exits.ts platform-write）＋ARCH-02 I6 写态控制器（宿主不可达只读禁写）
  const writeMode = createServeWriteMode({ ledger, company: config.company, dept: identity.ctx.dept, actor: identity.author, clock, makeId: makeUlid, log })
  const enginePlatform = outbound.wrapPlatform(
    wireGatedPlatform(rawPlatform, config, identity, clock, log, {
      authority: derivation.authority,
      writeMode,
      ...authorityEvidenceGateOptions({ root: rootDelegation?.options, ledger, company: config.company, actor: identity.author, dept: identity.ctx.dept, level: identity.ctx.level, config }),
    }),
  )
  const proposalImport = wireProposalImportFromServe({ config, ledger, platform: enginePlatform, clock, makeId: makeUlid, log, ...(opts?.proposalImportApprovalKeys !== undefined ? { approvalKeys: opts.proposalImportApprovalKeys } : {}), people: () => companyState.snapshot.people, auditActor: identity.author, auditDeptFallback: identity.ctx.dept, writeMode })
  const proposalSourceHold = wireProposalSourceHoldFromServe({ config, ledger, clock, makeId: makeUlid, log, writeMode }); const proposalL4Gate = wireProposalL4GateFromServe({ config, ledger, clock, makeId: makeUlid, log, ...(opts?.proposalImportApprovalKeys !== undefined ? { approvalKeys: opts.proposalImportApprovalKeys } : {}), writeMode })
  // 公司目录写面端口（studio-dev-541）：相位 7 尾只依赖端口；真装配在应用段/hotReload 就绪后赋值
  let companyWriteFace: CompanyWriteFace | undefined
  const companyWritePort: CompanyWriteFace = {
    submit: (order: unknown) => (companyWriteFace === undefined ? Promise.reject(new Error('company-write 未装配')) : companyWriteFace.submit(order)),
  }
  const engine = createEngine({
    ...(modelSources !== undefined ? { modelRouting: { sources: modelSources, rootDir: path.resolve(config.rootDir) } } : {}),
    platform: enginePlatform,
    writeMode,
    ...(proposalSourceHold !== undefined ? { proposalSourceHold } : {}), ...(proposalL4Gate !== undefined ? { proposalL4Gate } : {}),
    reconcileWriteMode: createServeWriteModeReconciler({ ledger, platform: rawPlatform, ...(typeFlows !== undefined ? { flows: typeFlows } : {}) }),
    signature: identity.signature, // 署名三值注入（SEC-FC-06/SEC-SIG-01；studio-dev-529）
    ...(workerKeys !== undefined ? { workerKeys } : {}),
    kimiToken, // Kimi via DSH（kimi-on-dsh §4；恒注入——未路由 kimi-coding 源=零行为）
    ...(wiredConversation !== undefined ? { conversation: wiredConversation.tick } : {}),
    ...(hrDigester !== undefined ? { hrSync: hrDigester } : {}),
    ...(config.companyDir !== undefined ? { companyWrite: companyWritePort } : {}), // 公司目录写面（studio-dev-541；DOM-01 唯一写入者）
    ...(roomFace !== undefined ? { rooms: roomFace } : {}),
    ledger, // 已在装配序开头过三不入·库闸（appendEvent 写前扫描）
    records: recordsFace.records, log, // 记录族生产写面（docs/17-§2「记录族生产写面」段）；log＝E 观测出口（guardLog 产物；docs/quality/recycle-stall-analysis-2026-12-09.md §6.0 E-③）
    ...(observationFace !== undefined ? { obs: observationFace.step } : {}), // 观察面 OBS（相位 1 尾；无观察位置＝面关）
    ...(opts?.recordsPhaseFacts !== undefined ? { recordPhaseFacts: opts.recordsPhaseFacts } : {}),
    ...(config.seatbelt !== undefined ? { dispatchSeatbelt: config.seatbelt } : {}), capabilitySupply, // IMPL-07-09 配置通道＋CAP 记录/五出口决策（studio-dev-540）
    dispatchSelection, // studio-dev-620：执行器选择链（serve 恒注入——非主绑定未登记=拒派；NEG-RUN-05/GAP-V2-04 代偿）
    derivationGuard: derivation.guard, // GAP-V2-04 派发 0 号闸（撤回面）
    derivationRegistry: derivation.registry, // GAP-V2-04 S6 spawn 前登记（失败即不派）
    registry,
    ...(judgeHook !== undefined ? { judge: judgeHook } : {}), // 160-B 两址精序（缺省不注入=规则缺省档）
    assembler: makeAssembler(),
    gateRunner: acceptanceGate ?? createDefaultGateRunner(),
    // FIX-04 ②（task-158；docs/quality/idempotent-closeout.md §2）：证据复验闸=同一真验收闸实例独立复跑（同口径同超时、单值不增源）；占位闸门不注入=无补终态资格（fail-closed）
    ...(acceptanceGate !== undefined ? { reverifyGate: acceptanceGate } : {}),
    ...(realGate
      ? { mergeRun: createDefaultMergeRunDeps({ gateCommand: acceptance, ...(config.acceptanceTimeoutMs !== undefined ? { timeoutMs: config.acceptanceTimeoutMs } : {}) }) }
      : {}), // 202-P2 相位 5 合并跑（面关=v0 模拟轨）
    clock,
    config: engineConfig,
    people: snapshot.people, departments: snapshot.departments, // 130-P2（studio-dev-173）：部门索引随快照注入——父单立案 leader 解析
    // 任职闸门（studio-dev-550；v2/02 §3.4）：生产装配恒 strict——非在岗/任职事实缺失/
    // 不一致=拒出工（HOLD_NOT_IN_SERVICE，fail-closed）；热重载经 people thunk 随快照换。
    hrGate: { mode: 'strict' },
    ...(snapshot.costGuard !== undefined ? { costGuard: snapshot.costGuard } : {}), // cost_guard 段（132-§6.4 单C）：段不声明=面关
    // 成本警戒 notify 出口（129-D 181）：v0 接 log 行；刀B 面注入=IM 即时广播叠加
    notify: costNotifyOutlet,
    ...(catalog !== undefined ? { catalog } : {}),
    // 收割证据落库口（REC-EVD-01/02 → PORT-HIST）：第 4 相位封批整批原子写（assembly/harvest/records-wire.ts）
    harvestRecords: wireServeHarvestRecords({ ledger, company: config.company, guardRecord: outbound.gate.guardStoreRecord, log }),
    // 批示归一层（studio-dev-171，docs/18-§2.5）：恒注入（装配缝=engine/directive/
    // serve-config.ts——leader 表随快照，热重载整组换）
    directives: buildServeDirectiveDeps(
      { producer: config.directiveProducer, whitelist: config.directiveWhitelist },
      snapshot.departments,
    ),
    // 收割完成钩（129-E 单E，F1-11 接力产面）：engine 相位 4 收口回调→relay 源 publish。
    // 源注册在 engine 之后（22-§一 装配序）——闭包后绑定（下方 relayPublish 绑定位）；
    // relay 源未开=闭包转发空跳零行为（缺省不注入语义等效）
    onWorkComplete: (signal: RelayWorkSignal): void => {
      recordsFace.objectRecords.afterHarvest(signal)
      relayPublish?.(signal)
      wiredConversation?.relay.onWorkComplete(signal) // 会话轮次回写信号（拍边界 relay 消费）
    },
  })

  // —— models.yaml 动态模型热切（task-34；零重启/不打断在途单） ——
  //    复用 885 overlay 生成/196 价目/882 model 声明镜像；监听面独立于 L1 reload（理由见提案）。
  const modelsHotSwap: ModelsHotSwap = createModelsHotSwap({
    modelsPath: config.models,
    rootDir: path.resolve(config.rootDir),
    company: config.company,
    deptFallback: engineConfig.deptFallback,
    ledger,
    clock,
    makeId: makeUlid,
    log,
    registry, // task-141：热切先校验 sources[].executor 登记（未登记=拒绝热切保持旧配置）
    apply: ({ catalog, modelTierByRole, tierModels, sources }) => {
      engine.applyModelsUpdate({ catalog, ...(modelTierByRole !== undefined ? { modelTierByRole } : {}), ...(sources !== undefined ? { sources } : {}) })
      // adapter model 声明镜像刷新：仅影响**后续** launch（DshAdapter 在途用 launch 捕获值）
      for (const [name, model] of Object.entries(tierModels)) {
        if (!registry.list().some((entry) => entry.name === name)) continue
        const adapter = registry.resolve(name) as { setModel?: (m: string | undefined) => void }
        if (typeof adapter.setModel === 'function') adapter.setModel(model)
      }
    },
  })

  // 任职闸门接线留痕（启动日志；studio-dev-550）——真机验证据此 grep「任职闸门」
  log('[serve] 任职闸门已装配：mode=strict（v2/02 §3.4：非在岗/任职事实缺失/不一致=拒出工，HOLD_NOT_IN_SERVICE，fail-closed）')

  // —— 唤起源注册表（22-§一）：三源按配置接入，emit 统一进 engine.ingest（runServe 接线） ——
  const sources = createSourceRegistry({ log })
  const ingestSink = (intent: Parameters<Engine['ingest']>[0][number]): void => {
    engine.ingest([intent])
  }
  // people-change 源（129-C P0-A，studio-dev-178）：hrSync+hrPeopleWatch 开=挂 hr-sync 分类器出口双写 data-change 意图（源本体 engine/hrsync/people-change-source.ts）
  const peopleChangePublish = config.hrPeopleWatch ? wirePeopleChangeSource(sources, { company: config.company, sink: ingestSink, log }) : undefined
  // —— relay/resume 源（129-E 单E，studio-dev-184；§6.4-C6 注册三件套：源件+开关+manifest）——
  // relay：收割完成钩转发面（onWorkComplete 闭包→publish；誓作用域防抖——relay-resume-sources.ts 头注）
  // resume：续命意图推送面（v0 产面=测试/后续 CLI resume 命令，50a-B4 归档；publish 面经
  // runtime 返回口露出——命令面另批接）。
  const relayPublish = config.relay ? wireRelaySource(sources, { company: config.company, sink: ingestSink, log }) : undefined
  const resumePublish = config.resume ? wireResumeSource(sources, { company: config.company, sink: ingestSink, log }) : undefined

  let scheduler: Scheduler | null = null
  if (config.jobs) {
    const seeded = seedJobs(ledger, snapshot.jobs, clock())
    log(`[serve] 定时岗播种：新 ${seeded.seeded} / 保留 ${seeded.kept}（快照共 ${snapshot.jobs.length} 岗）`)
    // scheduler 源：包装现有调度器（零改 scheduler.ts）——手动泵（poll）经 sink 直达 ingest
    // （serve 测试面），start 后由注册表 emit 接管同一队列（src/engine/sources.ts 头注）
    const schedulerSource = createSchedulerSource({
      ledger,
      clock,
      intervalMs: config.jobPollMs,
      ...(opts?.quarantineMs !== undefined ? { quarantineMs: opts.quarantineMs } : {}),
      sink: ingestSink,
      log,
    })
    scheduler = schedulerSource.scheduler
    sources.register(schedulerSource, SCHEDULER_SOURCE_MANIFEST)
  }

  // —— chatd @唤醒源（M4-1 task-136）：mentionSource: chatd 时注入工厂装配（体在 chatd-mention-source.ts；
  //    与 matrix 块互斥由配置面保证——validateChatdMentionCross，二者不同时为开）——
  if (config.mentionSource === 'chatd') wireChatdMentionSource(sources, opts?.chatdSource, snapshot.people.map((p) => p.id))

  if (config.matrix) {
    if (opts?.matrixSource === undefined) {
      throw new Error(
        'CONFIG_INVALID：matrix: true 需注入 matrix 源工厂（runServe/buildServeRuntime opts.matrixSource）——' +
          'daemon 不强依赖 @studio-next/matrix（25-§一.2）；装配单元 apps/boot 组合根注入 ' +
          'createMentionSource 产物（105-刀A A-3：boot 读 daemon.yaml matrixHomeserverUrl/' +
          'matrixUserId/matrixRooms/matrixRoles/matrixPollMs/matrixSyncTimeoutMs + env ' +
          'MATRIX_BOT_PASSWORD → login → createMentionSource → runServe opts）',
      )
    }
    sources.register(opts.matrixSource(), MATRIX_MANIFEST)
  }

  if (config.fileWatch) {
    if (config.fileWatchPath === undefined || config.fileWatchPath === '') {
      throw new Error('CONFIG_INVALID：fileWatch: true 需配 fileWatchPath（监听文件路径，文件须先存在——22-§三.1）')
    }
    sources.register(
      createFileWatchSource({ company: config.company, file: path.resolve(config.fileWatchPath), log }),
      FILE_WATCH_MANIFEST,
    )
  }

  // —— 岗位域源群注册（cadence/SLA/新鲜度/成本警戒）——体拆至 sources-jobs.ts
  //（20-§十五.三 先拆再增；cost-threshold=132-§6.4 单C：guard/people getter 闭包
  // 快照——热更经 applyCompanyUpdate 整组换，摘段=undefined=面关零行为）
  registerJobSources({
    sources,
    flags: { cadence: config.cadence, sla: config.sla, freshness: config.freshness, costGuard: config.costGuard, company: config.company, jobPollMs: config.jobPollMs },
    ledger,
    clock,
    heartbeatIssue: engineConfig.heartbeatIssue,
    deptFallback: engineConfig.deptFallback,
    jobs: (): readonly ScheduledJob[] => companyState.snapshot.jobs,
    people: (): readonly PersonRef[] => companyState.snapshot.people,
    guard: (): CostGuardConfig | undefined => companyState.snapshot.costGuard,
    declared: catalog !== undefined ? catalog.tiers() : undefined,
    log,
  })

  log(`[serve] 唤起源注册表：${sources.list().map((e) => e.source.name).join('、') || '（空）'}——emit 统一进 engine.ingest（22-§一 源零直驱）`)

  // —— 公司频道地图启动供给（130-P3 §6.7.3-③；DEV-20 §5.4 ensure 幂等）：fire-and-forget
  //    不阻主循环（执行体拆至 assembly/channels/；报告/problems/failures 逐条落日志）
  if (roomFace !== undefined) startChannelSupply(roomFace, log)

  // —— 公司快照应用段（L1 热重载与运行期挂单共用唯一 apply 体；studio-dev-541 先拆再增）——
  //    apply 段（校验绿后调用，幂等可重入）：资产接线→岗播种/移除→快照替换→
  //    engine.applyCompanyUpdate→署名上下文；本件只留装配（600 行阈）。
  let hotReload: HotReload | undefined

  // —— L1 配置热重载执行体（docs/38-§2 L1 / §4 R-A；companyDir 给定时装配）——
  if (config.companyDir !== undefined) {
    const companyDirAbs = path.resolve(config.companyDir)
    const pluginRootAbs = path.join(path.resolve(config.rootDir), PLUGINS_DIR)
    const applyBase = createCompanyApplySegment({
      config,
      ledger,
      clock,
      log,
      companyState,
      engine,
      identity,
      makeAssembler,
      aiwsRoot,
      aiwsClock,
      workspaceRoot,
      workspaceClock,
      roomFace: () => roomFace,
      ...(peopleChangePublish !== undefined ? { publish: peopleChangePublish } : {}),
    })
    // 资产部生产接线先行（DOM-07；docs/17-§2 boot 装配＋热载 apply）：装载=只读校验、
    // 插件=指纹幂等补装；抛错=apply 失败 → 保持旧快照 + ESCALATE（fail-closed，docs/38-§2）。
    // 热重载与运行期挂单共用本包装（提交成立后的生效段同路，防两条 apply 路径语义漂移）。
    const applySegment = async (next: CompanySnapshot): Promise<HotReloadApplyReport> => {
      await wireCompanyAssets({ companyDir: companyDirAbs, pluginRoot: pluginRootAbs, executorFamilies: executorFamiliesOf(registry.list().map((e) => e.name)), log })
      return applyBase(next)
    }
    hotReload = createHotReload({
      companyDir: companyDirAbs,
      rootDir: path.resolve(config.rootDir),
      ledger,
      company: config.company,
      clock,
      makeId: makeUlid,
      log,
      deptFallback: engineConfig.deptFallback,
      watch: config.reloadWatch,
      // 显式声明无锚（SEC-FC-03；init 通道不落锚——docs/44-§2.3-4）：缺键＝未声明→无锚仍拒（fail-closed）
      ...(config.reloadAnchorAbsence !== undefined ? { anchorAbsence: config.reloadAnchorAbsence } : {}),
      apply: applySegment,
    })
    log(
      `[serve] L1 热重载已接：公司目录指纹监听${config.reloadWatch ? '开（每拍 stat+mtime，稳定后拍边界重装载）' : '关（reloadWatch: false——只剩手动通道）'}；手动通道 studio-next reload（<rootDir>/control/，docs/38-§2）`,
    )
    // —— 公司目录运行期写面（studio-dev-541；docs/v2/05-§三 DOM-01）：daemon 唯一写入者 ——
    //    提交成立→重装载（校验）→共用应用段→hotReload.adopt（承认自写，不重复装载）；
    //    fail-closed：审计零发现才写、失败回滚留痕、已提交未生效如实分列（company-write/runtime.ts）
    companyWriteFace = createCompanyWriteFace({
      companyDir: companyDirAbs,
      company: config.company,
      dept: engineConfig.deptFallback,
      ledger, clock, makeId: makeUlid, log, writeMode,
      apply: async (): Promise<void> => {
        const mounted = loadCompanyDirectory(await readDirectoryFiles(companyDirAbs))
        if (!mounted.ok) {
          throw new Error(`公司目录重装载校验不通过：${mounted.issues.map((i) => `${i.file}:${i.line} [${i.rule}]`).join('；')}`)
        }
        await applySegment(mounted.snapshot)
        await hotReload?.adopt()
      },
    })
    log(`[serve] 公司目录写面已接：daemon 唯一写入者＝挂单 commit（phase 7 tail，每拍 ≤1 单；审计零发现才写/失败回滚/已提交≠已生效）——${companyDirAbs}`)
  }

  // —— 进化管线判负闸·启动自检（v0 观察模式，src/evolve/evolve-guard.ts；20-§九 无 candidate id
  //    的生产改动判负）：对框架资产清单逐项 authorize，unauthorized 落 ESCALATE 如实报告、
  //    不阻断启动（阻断模式+资产面扩展归真单刀——头注冻结边界） ——
  const evolveSelfCheck = wireServeEvolveSelfCheck({ config, snapshot, ledger, clock, log, ...(opts?.evolveSelfCheck !== undefined ? { overrides: opts.evolveSelfCheck } : {}) })

  // —— PORT-GATE 生产装配（studio-dev-542）：交给 serve-face 装配腿的窄接缝只有
  //    engine.ingest（不交引擎本体）——intent 入队后由主循环下一拍消费（docs/17-§2/§6）
  //    PORT-TRUST 生产装配（studio-dev-544/rework-624）：声明经组合根注入；未注入＝目录
  //    空置（伙伴档/供给 fail-closed），注入非法/缺证＝构造期 CONFIG_INVALID 拒启。
  const secretTrust = wireSecretTrust({ ...(opts?.secretDeclarations !== undefined ? { declarations: opts.secretDeclarations } : {}), clock, log })
  const api = wireServeApi({ company: { companyId: config.company, slug: config.company }, readSnapshot: () => companyState.snapshot, port: config.apiPort ?? 0, clock, log, writeMode, enqueueIntent: (intent) => engine.ingest([intent]), guardResponse: outbound.guardApiResponse, ...(secretTrust !== undefined ? { trust: secretTrust } : {}) })

  return {
    engine,
    scheduler,
    sources,
    api,
    dispatchSeatbelt: config.seatbelt,
    derivation,
    writeMode,
    ...(rootDelegation !== undefined ? { rootDelegation: rootDelegation.trace } : {}),
    ...opsFace,
    evolveSelfCheck,
    restartProbe,
    ...(hotReload !== undefined ? { hotReload } : {}),
    modelsHotSwap,
    ...(companyWriteFace !== undefined ? { companyWrite: companyWriteFace } : {}),
    ...(proposalImport !== undefined ? { proposalImport } : {}),
    ...(resumePublish !== undefined ? { resumePublish } : {}),
    ...(wiredNotify !== undefined ? { notifyRelay: wiredNotify.relayEvents } : {}),
    ...(wiredConversation !== undefined ? { conversationRelay: wiredConversation.relay } : {}),
    async stop(): Promise<void> {
      // 先关 API 入口（不再接新请求）→ 停源（不再进新意图）→ 引擎 drain → 关台账（22-§三.3）
      await api.close()
      sources.stopAll()
      modelsHotSwap.close()
      await engine.dispose()
      ledger.close()
      await rawPlatform.dispose() // task-187：localfile worker 线程显式停（在飞调用按不可确认拒绝）
    },
  }
}
