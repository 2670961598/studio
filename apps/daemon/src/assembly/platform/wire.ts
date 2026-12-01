/**
 * wire —— 协作平台接线三件（BC-S2 先拆再增：自 serve.ts 拆出——DEV-48 施工时顺带办理）
 *
 * 规格依据（实现单引用）：docs/23（localfile 协作平台）、docs/30+32（Taiga 推荐+真机
 * 试点——凭据 env 供给/字段映射旁挂文件）、docs/52-§六.1（hr-sync Taiga 面复用本件
 * buildContext 同源配置）。daemon.yaml 平台键 coerce 面仍归 serve.ts（配置事实源单一），
 * 本件只做运行时接线：resolveTaigaAuth（凭据）/ loadTaigaFieldMap（字段映射）/
 * wirePlatform（FlowPlatform 装配——serve 与 hr-sync 装配两处消费）。
 *
 * 搬移前原位注释（studio-dev-620 Q6 先拆后增适配——runtime.ts 一行既有装配注释随 gated-platform
 * 装配搬入，逐字保留；仅位置变、语义不变）：
 *   - 写路径网关收口（17-§7）：raw platform 包一层 gated 代理——engine 写调用签名不变（透明）。
 */

import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import type { FieldProvisionMap, FlowPlatform } from '@studio-next/contract'
import { createGateway, CONTROL_TICKET, type Gateway, type RootDelegationOptions } from '@studio-next/gateway'
import { createLocalPlatformWorker } from '@studio-next/localplatform'
import { writerFenceOf, type Ledger } from '@studio-next/store'
import { createTaigaPlatform, type TaigaAuth, type TaigaEntity } from '@studio-next/taiga'
import { createFakePlatform } from '../../engine/fakes.ts'
import { createPlatformWriteFence } from '../../engine/fencing/platform-fence.ts'
import type { WriteModeController } from '../../engine/fencing/write-mode.ts'
import { createAuthorityGate, type AuthorityGate } from '../../engine/tools/authority-gate.ts'
import {
  AUTHORITY_EVIDENCE_EVENT,
  createAuthorityLedgerSink,
  type AuthorityEvidenceLedgerFace,
} from '../../engine/tools/authority-evidence.ts'
import {
  authorityModeOf,
  assertAuthorityModeNotOverdue,
  parseAuthorityEnforceByMs,
} from '../../engine/tools/authority-policy.ts'
import { createGatedPlatform, type PlatformWriteFence } from '../../engine/tools/gated-platform.ts'
// 类型环破口（IMPL-06-05）：ServeConfig 归位 assembly/serve/config.ts（本件只做平台接线，
// 不经 serve.ts 门面取型——门面只保留公共导出/转发）
import { GATEWAY_SECRET_ENV, type DaemonIdentity, type ServeConfig } from '../serve/config.ts'

/**
 * 网关写收口接线（17-§7：engine 直调 platform 是最后一条未收口写路径——本函数收口）。
 *
 * **SEC-FC-01 收口（v2/15 §一；plan/05 IMPL-07-06）**：裸 platform 分支已删除——本函数**只产
 * gated 形态**，`gateway: false`/缺省分支不再存在（daemon.yaml 键亦已删除，出现即
 * `CONFIG_INVALID/gateway-key-removed`）。注入裸 platform 不再是「可配置行为」，而是装配错误：
 * 调用方拿到的对象必过 wkey 闸（鉴权→结构化→署名），被拒时底层 platform 不被调用。
 *
 * **签根供给（SEC-FC-02）**：`identity` 由 `daemonIdentity` 产出——env `STUDIO_GATEWAY_SECRET`
 * 注入，或无公司目录 demo 的进程内临时签根（降级标记随启动日志落一行；值/材料永不打印）。
 * 缺失/空/过短/弱形态由 `createGateway` 构造期 `CONFIG_INVALID` 拒启（本件不做降级）。
 *
 * 身份=共享活对象（serve.ts daemonIdentity 产物——L1 热重载 mutate 面）。130-P3 自 serve.ts
 * 拆出（20-§十五「先拆再增」；逐字搬迁）。
 */
export interface WireGatedPlatformDeps {
  /**
   * 网关实例注入（缺省按 identity 现造）：**测试/对照装配的显式注入面**（SEC-FC-01 通则 1）——
   * 用于验证「闸拒绝时底层 platform 不被调用」（NEG-SEC-01/N-a 装配腿），生产装配不传。
   */
  gateway?: Gateway
  /**
   * 授权链闸注入（studio-dev-528；缺省按下面默认策略现造）：测试/硬切装配的显式注入面。
   * 生产缺省＝`grants: () => []` ＋ shadow 策略——授予记录生产者未建（差距 #4）期间不阻断
   * 存量控制面写；有授权主张时仍强制核验（fail-closed）。硬切 `requireClaim: true` 在
   * 授予记录生产者落地后由装配处一行切换。
   */
  authority?: AuthorityGate
  /**
   * 根委任装配面（SEC-ROOT-02 启动腿；docs/v2/15 §7.3；studio-dev-530）：生产装配由
   * `buildServeRuntime` 把启动期装载的 root 面透传至此——给出即在构造期验 `root_delegation`，
   * 坏委任/缺证明＝CONFIG_INVALID 拒启；缺省＝不装 root 面（`rootPreflight` 恒拒
   * `gw-root-no-delegation`，不误放行）。与 `gateway` 互斥语义：显式注入实例优先（测试面）。
   */
  root?: RootDelegationOptions
  /**
   * 判定证据落账面（studio-dev-579；docs/v2/08 §1.9 / v2/15 §一 SEC-FC-08）：给出即把
   * `AuthorityEvidence` 作为 `events/GW_AUTHORITY_DECISION` 行落账（可 SQL 复算，非仅日志）。
   * 生产装配由 `buildServeRuntime` 注入同一台账句柄（三不入·库闸后）；缺省＝log-only
   * **测试/对照装配面**（生产缺省不成立：runtime 恒传）。
   */
  authorityEvidence?: {
    readonly ledger: AuthorityEvidenceLedgerFace
    readonly company: string
    readonly actor: string
    readonly dept: string
    readonly level: number
    readonly attempt?: number
  }
  /** 授权模式开关（daemon.yaml `authorityRequireClaim`；缺省 false=shadow） */
  requireClaim?: boolean
  /** shadow 失效日（daemon.yaml `authorityEnforceBy`；ISO YYYY-MM-DD，过期待 shadow 启动即拒） */
  enforceBy?: string
  /** 跨进程写者围栏（ARCH-01 / P0-07）：生产装配由 buildServeRuntime 注入，缺省仅测试对照面 */
  fence?: PlatformWriteFence
  /** 运行时写态控制器（ARCH-02 I6：宿主不可达/对账期只读禁写） */
  writeMode?: WriteModeController
}

export function wireGatedPlatform(
  raw: FlowPlatform,
  config: ServeConfig,
  identity: DaemonIdentity,
  clock: () => number,
  log: (line: string) => void,
  deps?: WireGatedPlatformDeps,
): FlowPlatform {
  const { secret, ctx, author } = identity
  const gateway =
    deps?.gateway ??
    createGateway({
      secret,
      clock,
      ticket: CONTROL_TICKET,
      ctx,
      author,
      ...(deps?.root !== undefined ? { root: deps.root } : {}),
    })
  const secretLine =
    identity.secretSource === 'env'
      ? `签根来源=env ${GATEWAY_SECRET_ENV}（值不入日志/台账/错误消息）`
      : `签根来源=demo-ephemeral【降级标记】无公司目录 demo 装配的进程内临时签根（重启即换、不跨进程验；` +
        `生产必配 env ${GATEWAY_SECRET_ENV}）`
  log(
    `[serve] 网关已接：平台写路径全收口（17-§7；platform=${config.platform}；控制面 control key，一调用一签发）；${secretLine}`,
  )
  // —— 署名三值接线证据行（SEC-FC-06 / SEC-SIG-01；studio-dev-529 P0，studio-dev-567 rebase #528）——
  //   actorRef=通道位（daemon 进程），onBehalfOf=决定人；最终署名取决定人（engine writeActor
  //   与 SignedBody.author 同源 identity.author）——不再恒 'daemon'。
  log(
    `[serve] 写路径署名已接：system;actorRef=${identity.signature.actorRef};onBehalfOf=${identity.author}` +
      `（决定人来源=${identity.signatureOrigin}；SignedBody.author=决定人）`,
  )
  if (identity.signatureOrigin === 'migration') {
    log('[serve] 署名决定人=迁移期常量【降级标记】无公司目录 demo 装配（生产必配 daemon.yaml signatureOnBehalfOf 或公司目录在册人员——SEC-FC-06）')
  }
  // 授权链闸（studio-dev-528／579）：core/authority 五函数经本闸接进写路径。默认 grants 为空＝
  // 授予记录生产者未建（差距 #4），故无主张的存量写走 shadow（放行＋留痕），有主张强制核验。
  // **证据落账（studio-dev-579）**：生产装配把 AuthorityEvidence 写 events/GW_AUTHORITY_DECISION
  // （SQL 可复算，非仅日志）；缺省 log-only 仅测试/对照装配。落账失败→gate 的 decide() 转
  // `gw-authority-evidence-failed` 拒绝本次写（无留痕不放行，fail-closed）。
  const requireClaim = deps?.requireClaim === true
  const enforceByMs = deps?.enforceBy === undefined ? undefined : parseAuthorityEnforceByMs(deps.enforceBy)
  const mode = authorityModeOf(requireClaim)
  assertAuthorityModeNotOverdue({
    requireClaim,
    ...(enforceByMs !== undefined ? { enforceByMs } : {}),
    nowMs: clock(),
  })
  const enforceByLine =
    enforceByMs !== undefined
      ? ` enforceBy=${new Date(enforceByMs).toISOString().slice(0, 10)}`
      : requireClaim
        ? ' enforceBy=不适用（已 enforce）'
        : ' enforceBy=未声明【欠账：shadow 不得无限期，落地后须设 authorityEnforceBy】'
  const evidenceLine =
    deps?.authorityEvidence === undefined
      ? 'evidence=log-only【降级：非生产装配，证据不落账】'
      : `evidence=events/${AUTHORITY_EVIDENCE_EVENT}`
  log(
    `[serve] 授权链闸已接：mode=${mode} requireClaim=${requireClaim ? 'true' : 'false'}` +
      ` ${evidenceLine}${enforceByLine}`,
  )
  const authority =
    deps?.authority ??
    createAuthorityGate({
      grants: () => [],
      now: clock,
      ...(requireClaim ? { requireClaim: true } : {}),
      record:
        deps?.authorityEvidence === undefined
          ? (evidence) => {
              log(
                `[authority] ${evidence.mode}/${evidence.state} action=${evidence.action} ticket=${evidence.ticket} evidence=${evidence.evidenceId}` +
                  `${evidence.detail !== undefined ? ` detail=${evidence.detail}` : ''}`,
              )
            }
          : createAuthorityLedgerSink({ ...deps.authorityEvidence, log, clock }),
    })
  // 跨进程写者围栏（ARCH-01 / P0-07）：显式注入优先；生产装配（authorityEvidence.ledger 来自 openLedgerWriter）
  // 自动派生 SQLite 围栏 + LocalFile 平台根高水位 + 回执未知审计落账，零改 runtime.ts 行数。
  const autoVerifier = writerFenceOf(deps?.authorityEvidence?.ledger as Ledger | undefined)
  const resolvedFence: PlatformWriteFence | undefined =
    deps?.fence ??
    (autoVerifier === undefined
      ? undefined
      : createPlatformWriteFence({
          verifier: autoVerifier,
          ...(config.platform === 'localfile'
            ? { platformRoot: resolvePath(config.platformDir ?? `${config.rootDir}/platform`) }
            : {}),
          ...(deps?.authorityEvidence !== undefined
            ? {
                ledger: deps.authorityEvidence.ledger as Ledger,
                company: deps.authorityEvidence.company,
                dept: deps.authorityEvidence.dept,
                actor: deps.authorityEvidence.actor,
              }
            : {}),
          clock,
          log,
        }))
  if (resolvedFence !== undefined) {
    const grant = autoVerifier?.currentGrant()
    log(
      `[serve] 平台写围栏已接：FenceToken=${grant === undefined ? 'injected' : String(grant.token)}` +
        `${config.platform === 'localfile' ? '（含 LocalFile 平台根高水位防线）' : ''}（旧代次写拒、回执未知留痕）`,
    )
  }
  const finalFence =
    deps?.writeMode !== undefined ? deps.writeMode.asPlatformWriteFence(resolvedFence) : resolvedFence
  return createGatedPlatform(raw, gateway, {
    ctx,
    author,
    authority,
    ...(finalFence !== undefined ? { fence: finalFence } : {}),
    ...(deps?.writeMode !== undefined ? { writeMode: deps.writeMode } : {}),
  })
}

/**
 * Taiga 凭据供给（token 供给面）：daemon.yaml 只配形态（taigaAuth: password|token），
 * 值一律经进程 env——TAIGA_USERNAME+TAIGA_PASSWORD（密码态：JWT 自动登录，401 自动
 * 刷新/重登，http.ts）或 TAIGA_TOKEN+TAIGA_REFRESH（token 态：预换 token，有 refresh
 * 才可续）。凭据值永不入 daemon.yaml/日志/台账（红名单，与网关签根同纪律：值只经 env/秘密源）；
 * 缺键=fail-closed CONFIG_INVALID，只报缺哪个键名、不打印值。文件形态（0600 token
 * 文件，docs/32 冒烟惯例）归部署面装载（systemd EnvironmentFile / docker secrets
 * → env），daemon 只认 env。
 */
export function resolveTaigaAuth(mode: 'password' | 'token'): TaigaAuth {
  if (mode === 'password') {
    const username = process.env['TAIGA_USERNAME']
    const password = process.env['TAIGA_PASSWORD']
    if (username === undefined || username === '' || password === undefined || password === '') {
      throw new Error(
        'CONFIG_INVALID：taigaAuth: password 需 env TAIGA_USERNAME + TAIGA_PASSWORD' +
          '（值不入配置/日志；部署面经 EnvironmentFile/secrets 注入进程 env）',
      )
    }
    return { type: 'password', username, password }
  }
  const token = process.env['TAIGA_TOKEN']
  if (token === undefined || token === '') {
    throw new Error(
      'CONFIG_INVALID：taigaAuth: token 需 env TAIGA_TOKEN（可选 TAIGA_REFRESH 供续期；' +
        '无 refresh 且 token 失效须重启换新——token 态无密码可重登）',
    )
  }
  const refresh = process.env['TAIGA_REFRESH']
  return { type: 'token', token, ...(refresh !== undefined && refresh !== '' ? { refresh } : {}) }
}

/**
 * Taiga 字段映射装载（taigaFieldsFile）：扁平 YAML 子集不收嵌套，FieldProvisionMap
 * 形状的映射旁挂 JSON 文件；读不到/非法 JSON/缺 fields 段=CONFIG_INVALID（明报不猜）。
 * 深层形状（值非空、类型枚举）归 TaigaFieldMap/validateProvisionMap 二道校验。同一份
 * 文件在迁移期也是 fields.provision 的输入（单一事实源，见 deliverables/migration.md）。
 */
export function loadTaigaFieldMap(file: string): FieldProvisionMap {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(resolvePath(file), 'utf8'))
  } catch (err) {
    throw new Error(
      `CONFIG_INVALID：taigaFieldsFile 不是合法 JSON（${file}）：${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const fields = (raw as Record<string, unknown> | null)?.['fields']
  if (typeof raw !== 'object' || raw === null || typeof fields !== 'object' || fields === null) {
    throw new Error(`CONFIG_INVALID：taigaFieldsFile 须是 FieldProvisionMap 形状（{fields,types?,states,stateFlow}，缺 fields 段）：${file}`)
  }
  return raw as FieldProvisionMap
}

/**
 * provision 声明态面（studio-dev-126 C2 巡逻核输入，单源计算）：
 * 绑定实体的声明态全集 =（entities[entity] 档案优先，回退 map.states——provision
 * 写入 ctx.desc.statuses 的同域面）∪ typeInbox 值域（类型收件态是绑定实体上的
 * 状态名——建单解析序第二级）。**不含**其它实体的 entities[].states（它们落
 * issue-statuses/task-statuses 别端点，与 schema() 反射的绑定实体状态集不可比——
 * 收进来自会双向假红）。排序输出=确定性（配置指纹可比）。
 */
export function provisionDeclaredStates(map: FieldProvisionMap, entity: TaigaEntity): string[] {
  const profile = map.entities?.[entity]
  const base = profile !== undefined && profile.states.length > 0 ? profile.states : map.states
  const out = new Set<string>(base)
  for (const inbox of Object.values(map.typeInbox ?? {})) out.add(inbox)
  return [...out].sort()
}

/**
 * 平台接线：localfile=@studio-next/localplatform（docs/23 LocalFile 协作平台——真单首跑
 * 用本地文件平台，不依赖 Taiga/YouTrack 写面）；taiga=@studio-next/taiga（docs/30 推荐
 * + docs/32 真机试点——构造期公司作用域绑定 baseUrl/project/entity/字段映射/凭据；
 * 状态集/自定义属性经 fields.provision 建档后才可 transition/setField，缺档
 * unknown-state/unknown-attribute 明报）；fake=demo 内存平台。
 * LocalFile 根=platformDir（缺省 <rootDir>/platform）。**provision（初始态=流表首态）不在此
 * 做**：字段/状态 provision 是公司装载面的一次性运营动作（platform.fields.provision），
 * daemon 不代写——建单初始态定格在 created 事件（packages/localplatform/issues.ts 头注）。
 * taiga 同理：provision 归迁移/onboard 脚本（deliverables/migration.md），daemon 只消费。
 */
export type WiredPlatform = FlowPlatform & {
  /** 停机收口（task-187：localfile worker 线程显式停；其余平台空操作） */
  dispose(): Promise<void>
}

export interface WirePlatformOptions {
  /** 测试注入：localfile worker 内每次端口调用的同步等待（模拟慢盘；生产装配不传） */
  readonly localfileIoDelayMs?: number
}

export function wirePlatform(config: ServeConfig, opts?: WirePlatformOptions): WiredPlatform {
  if (config.platform === 'localfile') {
    const root = resolvePath(config.platformDir ?? `${config.rootDir}/platform`)
    // task-187（docs/quality/event-loop-stall-bound.md §4.3）：localfile 盘 I/O 移出主线程——issues.list 每拍全树扫描
    // （生产 2509 文件）曾同步阻塞事件循环 ≥118ms/拍（暖缓存），外置盘单读延迟按文件数放大；现全部在 worker 线程内跑
    return createLocalPlatformWorker(root, opts?.localfileIoDelayMs === undefined ? undefined : { ioDelayMs: opts.localfileIoDelayMs })
  }
  if (config.platform === 'taiga') {
    if (config.taigaAuth === undefined) {
      // parse 面已交叉校验；直接构造 ServeConfig 的测试面在此兜底（明报不猜）
      throw new Error('CONFIG_INVALID：platform: taiga 需配 taigaAuth（password|token）——凭据值经 env TAIGA_* 供给')
    }
    return {
      ...createTaigaPlatform({
        baseUrl: config.taigaUrl ?? '',
        project: config.taigaProject ?? '',
        auth: resolveTaigaAuth(config.taigaAuth),
        ...(config.taigaEntity !== undefined ? { entity: config.taigaEntity } : {}),
        ...(config.taigaFieldsFile !== undefined ? { fields: loadTaigaFieldMap(config.taigaFieldsFile) } : {}),
      }),
      dispose: async () => {},
    }
  }
  return { ...createFakePlatform(), dispose: async () => {} }
}
