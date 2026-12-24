/**
 * serve/run —— 常驻主循环启动与停机编排（`studio-next serve --config <daemon.yaml>`）
 *
 * 依据（实现单引用）：plan/05 IMPL-06-05「serve 拆分·config/runtime/run」；docs/v2/16 §三
 *   daemon 行（DISP-02：薄壳只留转发）；docs/17-§2（主循环七相位）；docs/16-§四 v0.5
 *   「主循环 + demo 端到端」；docs/38-§2（L1 热重载拍边界/优雅停）与 §4 R-B（在途接管）；
 *   docs/41-§2（控制面停机通道，DEV-9/DEV-41 去重语义）；docs/quality/writer-fencing.md §7
 *   （task-178：写者围栏 TTL 120s 与 env 覆盖 / 续期瞬时失败重试 / 停机总超时强退）与 §8
 *   （task-175：liveness 链全量校验移出事件循环——后台单飞分批、总预算、健康语义）。
 *
 * 职责：runServe —— 配置装载＋台账打开＋在途接管＋公司目录装载＋Taiga 启动探针 →
 * buildServeRuntime 装配 → 信号可打断的 tick 循环（拍边界：L1 热重载/控制面停机/notify
 * 中继）→ 统一停机收口（停唤起源→在途 drain→关台账）＋停机回执。
 *
 * 行为边界：启动/停机顺序、错误码（CONFIG_INVALID 明报）、日志行与 ServeResult 语义与原
 * assembly/serve.ts 逐字迁移零漂移。本文件只编排生命周期——装配归 runtime.ts、配置面归
 * config.ts；RunServeOpts 是组合根（apps/boot）与 runServe 的唯一注入契约。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { InvokeSource } from '@studio-next/contract'
import { openLedgerWriter, startWriterFenceHeartbeat, type FencedLedger } from '@studio-next/store'
import { createGitCommitFence } from '../../engine/fencing/git-fence.ts'
import { locateStall } from '../../engine/tools/activity-point.ts'
import { answerReloadNoCompanyDir } from '../../control/hot-reload.ts'
import { consumeStopRequest, readStopRequest, STOP_LAST_SEEN_KV_KEY, writeStopResult } from '../../control/stop-channel.ts'
import { writeExitMarkOnStop } from '../../control/restart/checkpoint.ts'
import { orphanSweepDue, type OrphanRecoveryResult } from '../../engine/recovery/orphan-recovery.ts'
import type { TickReport } from '../../engine/tick-report/types.ts'
import { takeOverRunningWorkRecords } from '../../engine/harvest/inflight-takeover.ts'
import { holdLaneBusyLinesOf, holdQuotaLinesOf, noopAggregatedLinesOf, renderTick, sourceHoldLinesOf } from '../render/tick.ts'
import { DEMO_SNAPSHOT } from '../demo/demo-snapshot.ts'
import { loadCompanyAtBoot } from '../assets/boot.ts'
import { wirePlatform } from '../platform/wire.ts'
import type { MatrixHrFace } from '../../engine/hrsync/hrsync.ts'
import type { NotifyBroadcastFace } from '../../engine/notify/broadcast.ts'
import type { MatrixRoomFace, MatrixRoomFaceContext } from '../../engine/rooms/room-duty.ts'
import { parseDaemonConfig } from './config.ts'
import { buildServeRuntime } from './runtime.ts'
import type { ChatdSourceFactory } from './chatd-mention-source.ts'
import type { SecretDeclarationInput } from '../trust/wire.ts'
import { RestartOrchestrator, readRestartStartupFace } from './restart/orchestrator.ts'
import { buildHealthz } from '../api/healthz.ts'
import { createReportsCommitFace } from './reports-commit.ts'
import { resolveRootGrantAbsenceState } from './root-grant-absence-state.ts'
import { anchorGrantForInjection, loadRootGrantFromAnchors } from '../records/anchor-grant.ts'
import { CHAIN_MAX_AGE_MS, createChainSnapshotReader } from './liveness/chain-snapshot.ts'
import { createFullChainVerifier } from './liveness/chain-full-verifier.ts'
import { createFenceRetryAudit } from './lifecycle/fence-retry-audit.ts'
import { attachFenceRenewBackstop, type FenceBackstopWiring } from './lifecycle/fence-backstop.ts'
import { startLoopLagSampler } from './lifecycle/loop-lag.ts'
import { createBootTimer } from './lifecycle/boot-timing.ts'
import { printBootBanner } from './lifecycle/boot-banner.ts'
import {
  CHAIN_VERIFY_TIMEOUT_ENV,
  resolveChainVerifyTimeout,
  resolveShutdownTimeout,
  resolveWriterLeaseTtl,
  SHUTDOWN_TIMEOUT_ENV,
  WRITER_LEASE_TTL_ENV,
} from './lifecycle/limits.ts'
import { withShutdownDeadline } from './lifecycle/shutdown-deadline.ts'

/** 常驻主循环结果（exit code 由调用方定：signal=0；error=1；restart=0；restart-failed=1） */
export interface ServeResult {
  ticks: number
  stopReason: 'signal' | 'stop-request' | 'error' | 'restart' | 'restart-failed'
  lastError?: string
  /** 受权重启成功面的检查点证据（exit 0 + last-exit.json 之外的结构化回执） */
  restart?: { requestId: string; checkpointPath: string; checkpointHash: string; interrupted: number }
}

/**
 * runServe 注入面（组合根 apps/boot 为唯一合法调用方）：matrix 系工厂/通知面/人事面——
 * daemon 不强依赖 @studio-next/matrix（25-§一.2），全部以结构同形接口注入；缺省不注入
 * 时对应开关打开=CONFIG_INVALID 拒启动（不静默空转）。
 */
export interface RunServeOpts {
  /** matrix 源工厂（105-刀A A-3）：matrix: true 时注入（装配单元 apps/boot 构造
   * createMentionSource 产物——daemon 不强依赖 @studio-next/matrix）；缺省不注入
   * （matrix: true 且未注入=CONFIG_INVALID 拒启动）。 */
  matrixSource?: () => InvokeSource
  /** chatd 唤起源工厂（M4-1 team task-136）：mentionSource: chatd 时注入（apps/boot 构造
   * createChatdMentionSource 产物——daemon 不启动 chatd 进程，独立 ops/launchd 运维）；
   * 缺省不注入（mentionSource: chatd 且未注入=CONFIG_INVALID 拒启动）。 */
  chatdSource?: ChatdSourceFactory
  /** matrix 频道供给面工厂（130-P3 §6.7.3）：matrixChannels: true 时注入（apps/boot
   * 构造 createMatrixProvisionFace 产物）；缺省不注入（开而未注入=CONFIG_INVALID）。 */
  matrixRoomFace?: (ctx: MatrixRoomFaceContext) => MatrixRoomFace
  /** notify 广播面（105-刀B，studio-dev-219）：boot 组合根注入 createMatrixBroadcastFace
   * 产物（daemon 不 import @studio-next/matrix，同注入纪律）；注入后 serve 把它交给
   * buildServeRuntime（拍边界事件中继+escalate 警戒 IM 出口）。缺省不注入=面关零行为。 */
  notifyBroadcast?: NotifyBroadcastFace
  /** matrix 人事执行面工厂（studio-dev-217，docs/52-§七）：boot 组合根注入
   * assembleMatrixHrFace 产物；缺省不注入（hrMatrix: true 且未注入=CONFIG_INVALID） */
  hrMatrixFace?: () => MatrixHrFace
  /** 对外 API 监听开关（缺省 true；隔离实例 E2E/无面板形态注入 false——不改变生产缺省） */
  apiStart?: boolean
  /** PORT-TRUST 凭据目录声明（组合根注入；缺省=目录空置，伙伴档/供给 fail-closed） */
  secretDeclarations?: readonly SecretDeclarationInput[]
  /** L2 提案审批密钥注册表（运行时注入；不入 yaml/公司目录/日志；缺省=空表 fail-closed） */
  proposalImportApprovalKeys?: readonly import('../../control/proposal-import/types.ts').ProposalApprovalKey[]
  /** 写者围栏租约 TTL 覆盖（可选；最高优先级，次为 env STUDIO_WRITER_LEASE_TTL_MS，缺省 120s——
   * docs/quality/writer-fencing.md §7.1；须正整数毫秒，测试/慢启动验证用，生产走 env 或缺省） */
  writerLeaseTtlMs?: number
  /** 停机总超时覆盖（可选；须正整数毫秒；次为 env STUDIO_SHUTDOWN_TIMEOUT_MS，缺省 15s——§7.3；测试注入用） */
  shutdownTimeoutMs?: number
  /** liveness 链全量校验总预算覆盖（可选；须正整数毫秒；次为 env STUDIO_CHAIN_VERIFY_TIMEOUT_MS，缺省 120s——
   * writer-fencing.md §8，task-175；测试注入用） */
  chainVerifyTimeoutMs?: number
  /** 停机超时强退实现注入（可选；缺省 process.exit(3)；测试注入记录器——注入实现**返回**时 runServe
   * 以 ShutdownTimeoutError 拒绝，不走「已优雅关闭」/停机回执路径） */
  forceExit?: (exitCode: number) => void
  /** 启动阶段测试/验证钩子（可选；pre-fence 在取锁前、post-fence 在主循环前） */
  onBootPhase?: (phase: 'pre-fence' | 'post-fence') => Promise<void> | void
}

/**
 * 常驻主循环：装配运行栈（jobs=true 时含调度器播种与启动）→ 循环 tick（tickMs 间隔，
 * 信号可打断等待）→ 信号/出错优雅停（runtime.stop 统一收口：停调度器→drain→关台账）。
 * 返回 ServeResult（exit code 由调用方定：signal=0；error=1）。
 */
export async function runServe(
  configPath: string,
  opts?: RunServeOpts,
): Promise<ServeResult> {
  // —— 启动阶段归因（task-177；docs/quality/writer-fencing.md §9.1）：关键阶段各打一行 [boot-timing]（ms 级），
  //    源启动后打汇总行「至可服务」——冷启动耗时可按阶段归因，不再只有「开库全量」一块有数字。
  const boot = createBootTimer()
  const config = parseDaemonConfig(readFileSync(path.resolve(configPath), 'utf8'))
  const rootDirAbs = path.resolve(config.rootDir)
  // —— 生命周期限值（task-178；docs/quality/writer-fencing.md §7.1/§7.3/§8）：写者围栏 TTL、停机总超时与
  //    链全量校验预算在取围栏**之前**解析——env 非法/越界即 CONFIG_INVALID 拒启，零持锁、零慢初始化。
  const writerLeaseTtl = resolveWriterLeaseTtl({ optsValue: opts?.writerLeaseTtlMs, envValue: process.env[WRITER_LEASE_TTL_ENV] })
  const shutdownTimeout = resolveShutdownTimeout({ optsValue: opts?.shutdownTimeoutMs, envValue: process.env[SHUTDOWN_TIMEOUT_ENV] })
  const chainVerifyTimeout = resolveChainVerifyTimeout({ optsValue: opts?.chainVerifyTimeoutMs, envValue: process.env[CHAIN_VERIFY_TIMEOUT_ENV] })
  boot.mark('config')
  // —— 受权重启启动面（studio-dev-504 S3/S5；编排体=assembly/serve/restart/orchestrator.ts）：
  //    上一命 last-exit/checkpoint 读回（仅开面时）+ 部署面预登记授权装载——须在
  //    openLedgerWriter **之前**（坏授权文件在拿写者围栏前拒启，与原内联实现同序）。
  const restartStartup = readRestartStartupFace(config, rootDirAbs)
  boot.mark('restart-face')

  let stopped = false
  let stopReason: ServeResult['stopReason'] = 'signal'
  let lastError: string | undefined
  let signalsAttached = true
  const onSignal = (): void => {
    stopped = true
  }
  const detachSignals = (): void => {
    if (!signalsAttached) return
    signalsAttached = false
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.off(sig, onSignal)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  // —— 非台账慢初始化先行（task-174 P0）：公司目录/资产插件、Taiga 启动探针、外部锚章程均在
  //    openLedgerWriter 之前执行——慢初始化不消耗 writer-fence TTL，失败 fail-closed 且零持锁。
  let snapshot = DEMO_SNAPSHOT
  let anchorGrant: ReturnType<typeof loadRootGrantFromAnchors>
  let ledger: FencedLedger
  try {
    if (config.companyDir !== undefined) {
      snapshot = await loadCompanyAtBoot({ companyDir: config.companyDir, rootDir: rootDirAbs, log: (line) => console.log(line), onRefuse: () => {}, ...(config.agentYaml !== undefined ? { agentYaml: config.agentYaml } : {}) })
      boot.mark('company')
    }
    if (config.platform === 'taiga') {
      try {
        const schema = await wirePlatform(config).fields.schema()
        console.log(`[serve] Taiga 启动探针通过：schema ${String(schema.length)} 字段（auth/项目/状态集连通）`)
      } catch (err) {
        throw new Error(
          `CONFIG_INVALID：Taiga 启动探针失败（检查 taigaUrl/taigaProject/taigaAuth 凭据 env/平台状态集）：` +
          `${err instanceof Error ? err.message : String(err)}`,
        )
      }
      boot.mark('taiga')
    }
    anchorGrant = loadRootGrantFromAnchors({
      ...(config.companyDir !== undefined ? { companyDir: config.companyDir } : {}),
      log: (line) => console.log(line),
    })
    await opts?.onBootPhase?.('pre-fence')
    boot.mark('anchors')
    if (stopped) {
      detachSignals()
      return { ticks: 0, stopReason: 'signal' }
    }
    // 台账写者围栏（PB-5 / PRB-14 + ARCH-01 + task-174）：非台账慢初始化完成后再取
    // `<db>.writer.lock` 与单调递增 FenceToken，并立即启动后台续期心跳（每 TTL/3 续期）。
    ledger = openLedgerWriter(path.resolve(config.db), undefined, {
      ttlMs: writerLeaseTtl.valueMs,
      // task-177（§9.2）：检查点有效 ⇒ 开库只做 delta（不做同步全量），旧前缀由 liveness 读取器后台全量复核
      chainVerification: 'checkpoint-first',
      onTiming: boot.external,
    })
    boot.mark('ledger', `mode=${ledger.chainVerification.mode} sinceSeq=${String(ledger.chainVerification.sinceSeq)}`)
  } catch (err) {
    detachSignals()
    throw err
  }
  let fenceFailure: Error | undefined
  // 续期瞬时类失败的重试观测/审计（task-178，§7.2）；裁决类与重试仍失败走 onError 终态 fail-closed。
  // 如实边界（task-175 登记，代码不改）：onError 置 stopped 是**协作式**——不打断 api.start → post-fence →
  // sources.startAll → boot 孤儿扫描这段启动推进，到主循环 `while (!stopped)` 才生效（走 error 停机）；
  // 期间台账写入由写口围栏逐笔拒（fencing/ledger-guard），不会带失权代次落盘。
  // task-184：心跳与兜底 worker 共用同一终态路径（裁决类失败 = 同一个 onError）。
  const onFenceError = (err: unknown): void => {
    const e = err instanceof Error ? err : new Error(String(err))
    if (fenceFailure === undefined) fenceFailure = e
    lastError = e.message
    stopReason = 'error'
    stopped = true
  }
  let fenceBackstop: FenceBackstopWiring | undefined // task-184（§10）：装配在心跳之后（需 currentGrant）
  const fenceHeartbeat = startWriterFenceHeartbeat(ledger.writerFence, {
    onError: onFenceError,
    onRenewed: () => fenceBackstop?.backstop.notifyRenewed(Date.now()),
    onLate: (info) => fenceBackstop?.onLate(info),
    onRetry: createFenceRetryAudit({
      ledger,
      company: config.company,
      snapshot,
      errorLine: (line) => console.error(line),
      log: (line) => console.log(line),
    }),
  })
  // task-184（writer-fencing §10）：主循环被同步 I/O 卡死（2026-12-01 事故 ≈123–133s）时心跳定时器同线程冻结 → 解卡即
  // fence-expired 自停。worker_threads 兜底代续期（判据单源 renewWriterFence；宽限 2×TTL 后停代续期，fail-closed 不降级）。
  fenceBackstop = attachFenceRenewBackstop({
    dbPath: path.resolve(config.db),
    grant: ledger.writerFence.currentGrant(),
    intervalMs: fenceHeartbeat.intervalMs,
    onError: onFenceError,
  })

  let takeover: ReturnType<typeof takeOverRunningWorkRecords>
  let restart: RestartOrchestrator
  let runtime: ReturnType<typeof buildServeRuntime>
  try {
    // —— 在途接管（DEV-13 R-B，docs/38-§2）：serve 启动例行接管 work_records running ——
    takeover = takeOverRunningWorkRecords(ledger, Date.now())
    console.log(
      takeover.takenOver > 0
        ? `[serve] 在途接管（R-B）：${takeover.takenOver} 条前命孤儿 running 工位收口 interrupted（${takeover.items.map((i) => `${i.issue}#att${i.attempt}`).join('、')}）——接管≠收割（四要件无据不判）；重派走新 attempt、预算沿用未结预留；会话归档同体收口 ${takeover.sessionsClosed} 条${takeover.sessionProblems.length > 0 ? `（问题 ${takeover.sessionProblems.length} 条：${takeover.sessionProblems[0]}）` : ''}`
        : '[serve] 在途接管（R-B）：0 条前命孤儿 running 工位（无在途账待接管）',
    )
    boot.mark('takeover')
    restart = new RestartOrchestrator({
      config,
      ledger,
      rootDir: rootDirAbs,
      snapshot,
      startup: restartStartup,
      now: () => Date.now(),
      log: (line) => console.log(line),
      errorLine: (line) => console.error(line),
    })
    restart.alarmIfCheckpointMissing()
    const injection = anchorGrantForInjection({
      ...(anchorGrant.fact !== undefined ? { fact: anchorGrant.fact } : {}),
      declarationPresent: config.recordRootGrantAbsence !== undefined,
    })
    if (injection.skippedReason !== undefined) console.log(`[records][anchor-grant] ${injection.skippedReason}`)
    runtime = buildServeRuntime(config, ledger, snapshot, {
      ...(opts?.matrixSource !== undefined ? { matrixSource: opts.matrixSource } : {}),
      ...(opts?.chatdSource !== undefined ? { chatdSource: opts.chatdSource } : {}),
      ...(opts?.matrixRoomFace !== undefined ? { matrixRoomFace: opts.matrixRoomFace } : {}),
      ...(opts?.notifyBroadcast !== undefined ? { notifyBroadcast: opts.notifyBroadcast } : {}),
      ...(opts?.hrMatrixFace !== undefined ? { hrMatrixFace: opts.hrMatrixFace } : {}),
      ...(opts?.secretDeclarations !== undefined ? { secretDeclarations: opts.secretDeclarations } : {}),
      ...(opts?.proposalImportApprovalKeys !== undefined ? { proposalImportApprovalKeys: opts.proposalImportApprovalKeys } : {}),
      ...(injection.fact !== undefined ? { recordsRootGrant: injection.fact } : {}),
    })
    // —— 根授予无锚启动判定（studio-dev-707 段1；docs/v2/03 §3.1.1）：必须在 records 相位 0 装载后读 ——
    resolveRootGrantAbsenceState({ config, ledger, log: (line) => console.log(line) })
    boot.mark('runtime')
  } catch (err) {
    fenceBackstop?.backstop.stop()
    fenceHeartbeat.stop()
    ledger.close()
    detachSignals()
    throw err
  }
  const { engine, sources, stop: stopRuntime, hotReload, modelsHotSwap, notifyRelay, conversationRelay, api, ops, restartProbe, writeMode, proposalImport } = runtime
  // —— liveness 链摘要读取器（studio-dev-697／785；task-175）：检查点+delta 同步毫秒级；检查点缺失/失效的
  //    全量校验后台单飞分批（store verifyEventsChainAsync，批间让出），不压 /healthz 处理链与围栏心跳。
  //    boot 主动 kick：无检查点的全量在 guardian 启动宽限内起跑，不等首个被计失败的探测。kick 的同步部分
  //    只有检查点 kvGet 与一行日志（校验首批推迟一个微任务；让出与心跳定时器同等等事件循环轮转——§8.5-4）。
  const readChainSnapshot = createChainSnapshotReader(ledger, {
    verifyTimeoutMs: chainVerifyTimeout.valueMs,
    // task-177：开库 delta 后的后台全量复核收尾 → [boot-timing] chain-reverify（启动归因）
    onReverifySettled: (outcome, ms) => boot.external('chain-reverify', ms, `boot-reverify=${outcome}`),
    // task-182（§9.8）：大库全量复核派发 worker_threads——不与首拍索引冷重建同线程交织（首跑超时根因）
    verifyFull: createFullChainVerifier({ dbPath: path.resolve(config.db) }),
  })
  readChainSnapshot()
  boot.mark('chain-kick')
  // 停机总超时强退（task-178，docs/quality/writer-fencing.md §7.3）：stop 整体包裹预算——期限内返回=原路径
  // 逐字不变；超时=打日志+强退（exit 3），不走「已优雅关闭」/回执。编排器经 bindRuntime 拿到同一包裹。
  const stop = withShutdownDeadline(async () => {
    fenceBackstop?.backstop.stop()
    fenceHeartbeat.stop()
    readChainSnapshot.dispose() // 中止在飞全量校验（先于台账关闭；晚到结果不写检查点）
    await stopRuntime()
  }, shutdownTimeout.valueMs, opts?.forceExit !== undefined ? { exit: opts.forceExit } : {})
  // PORT-OPS 装配面（OPS 补形 A）：runServe 只持有装配面、不自动触发 emergencyStop。
  void ops
  // 编排器注入运行栈面（engine 派发闸/在途结算、唤起源停、优雅停、退出前信号解绑）
  restart.bindRuntime({
    engine,
    sources,
    stop,
    detachSignals,
  })

  // 未挂公司目录的 daemon：L1 热重载不适用——reload 请求仍回执拒绝（不悬空 CLI 轮询）
  let answeredRequestId: string | null = null
  // 控制面停机请求的去重位（DEV-41 ①：落 daemon_kv 跨重启——重启读回，残留请求不当新
  // 请求消费；旧口径只存内存，daemon 重启即失忆，taiga6 一拍自停事故根因）
  let stopLastSeenId: string | null = ledger.kvGet(STOP_LAST_SEEN_KV_KEY)
  // 本进程已应答的停机请求 id（回执面：只对本进程消费的请求落回执——kv 读回的旧 id 不复回）
  let honoredStopId: string | null = null
  const processStartedAt = Date.now()
  let cursorLoopSeen = false
  // 残留请求去重观测（静默去重=观察黑洞）：启动期 live 请求与 kv 去重位命中即落一行
  const residualStop = readStopRequest(path.resolve(config.rootDir))
  if (residualStop !== undefined && residualStop.id === stopLastSeenId) {
    console.log(`[serve] 残留停机请求已去重（id=${residualStop.id}，daemon_kv 读回——DEV-41）：不当新请求消费，正常起拍`)
  }

  printBootBanner({
    config,
    dbPath: path.resolve(config.db),
    chainOpenMode: ledger.chainVerification.mode,
    writerLeaseTtl,
    renewIntervalMs: fenceHeartbeat.intervalMs,
    shutdownTimeout,
    chainVerifyTimeout,
  })
  let ticks = 0
  let lastReport: TickReport | undefined
  let lastTickAt: number | null = null
  // —— liveness 探针状态（studio-dev-697／785 增量）：tick 前进＋events 哈希链摘要 ——
  //    链摘要读取器已在停机收口之前创建并 kick（见上）。
  // —— 事件循环延迟观测（studio-dev-785；task-184 修盲区：先记后翻 + 单次漂移>10s 即时 `[loop-lag] stall` 行，
  //    卡顿后进程立即退出也不丢证据）；healthz 加法字段 loop.lagMs/windowMs 口径不变。
  const loopLag = startLoopLagSampler({ seq: () => lastReport?.seq ?? 0, log: (line) => console.log(line), locateStall }) // task-187：stall 行带主线程最后活动位置
  // —— 报表产出挂单 commit 面（studio-dev-705，docs/17-§2/docs/43-§十一）——
  //    收账/补收把进度落进 <companyDir>/reports/，拍边界收敛为挂单 commit（只处理 reports/ 前缀；
  //    org-config 等其它脏路径不纳入；失败回滚索引、下拍再试；状态切换才打日志防刷屏）。
  const reportsCommit = createReportsCommitFace({
    ...(config.companyDir !== undefined ? { companyDir: config.companyDir } : {}),
    fence: createGitCommitFence(ledger.writerFence, { writeMode }),
    log: (line) => console.log(line),
  })
  let reportsCommitState = 'init'
  const kickReportsCommit = (): void => {
    void reportsCommit
      .commitPending()
      .then((result) => {
        const key =
          result.status === 'committed'
            ? `committed:${result.commit ?? ''}`
            : result.status === 'clean'
              ? `clean:${String(result.otherDirty)}`
              : `${result.status}:${result.reason ?? ''}`
        if (key === reportsCommitState) return
        reportsCommitState = key
        if (result.status === 'error' || result.status === 'blocked') {
          console.error(`[serve] 报表挂单 commit 状态=${result.status}${result.reason !== undefined ? `（${result.reason}）` : ''}`)
        }
      })
      .catch((err: unknown) => {
        console.error(`[serve] 报表挂单 commit 异常：${err instanceof Error ? err.message : String(err)}`)
      })
  }
  // —— 对外 API 起监听 + 只读探活（MIG-06 欠账收口；v2/14 §四）：同进程装配已在 buildServeRuntime 完成，
  //    此处只起 node:http 壳（apiPort 缺省 0=ephemeral）——监听/探活失败=CONFIG_INVALID 拒启（探活体在 serve-face）。
  try {
    if (opts?.apiStart !== false) {
      await api.start({
        healthz: () =>
          buildHealthz({
            pid: process.pid,
            startedAt: processStartedAt,
            now: Date.now(),
            tick: {
              seq: lastReport?.seq ?? 0,
              count: ticks,
              lastAt: lastTickAt,
              tickMs: config.tickMs,
            },
            chain: readChainSnapshot(),
            chainMaxAgeMs: CHAIN_MAX_AGE_MS,
            loop: loopLag.healthz(), // task-187：有卡顿告警时附加法字段 loop.lastStall（含主线程最后活动位置）
            // task-184 加法观测：围栏续期计数/最近续期/滞后/宽限（body 新字段，不参与 ok 判定）
            ...(fenceBackstop !== undefined ? { fence: fenceBackstop.healthz(fenceHeartbeat) } : {}),
            ...(engine.modelRoutingHealth?.() !== undefined ? { routing: engine.modelRoutingHealth() } : {}),
            mentionSource: config.mentionSource, // M4-1 task-136：加法观测（body 新字段，旧探针忽略）
            writeMode: writeMode.current(), // ARCH-02 I6：写态只读/可写观测
          }),
      })
    }
  } catch (err) {
    loopLag.dispose()
    await stop()
    detachSignals()
    throw new Error(
      `CONFIG_INVALID：对外 API 启动/探活失败（apiPort=${String(config.apiPort ?? 0)}）：${err instanceof Error ? err.message : String(err)}`,
    )
  }
  boot.mark('api')
  try {
    await opts?.onBootPhase?.('post-fence')
  } catch (err) {
    loopLag.dispose()
    await stop()
    detachSignals()
    throw err
  }
  boot.mark('post-fence')
  // 唤起源统一启动（22-§一）：各源 start(emit)——emit 统一进引擎 ingest 队列，
  // 下一拍 state-diff 前消费；单源启动异常由注册表隔离（捕获+计数+继续，src/engine/sources.ts）
  sources.startAll((intent) => {
    engine.ingest([intent])
  })
  boot.summary()

  // 孤儿扫描观测（boot 838 + 运行期周期扫描共用）：回退明细与失败明细都可见，不静默。
  const reportOrphanSweep = (label: string, orphan: OrphanRecoveryResult): void => {
    if (orphan.recovered > 0) {
      console.log(
        `[serve] 孤儿扫描（${label}）：平台单=${String(orphan.scanned)} 回退=${String(orphan.recovered)}（${orphan.items.map((i) => `${i.ticket}#att${String(i.attempt)}@${i.lane}`).join('、') || '-'}）` +
          ` 跳过=inflight:${String(orphan.skippedInflight)}/lane-busy:${String(orphan.skippedLaneBusy)}/非已派发:${String(orphan.skippedNotDispatched)} 失败=${String(orphan.failed)}`,
      )
    }
    // studio-dev-838 F2：失败/异常明细必须可见（不静默）——list 不可达/failed>0 均打印
    if (orphan.failed > 0 || orphan.errors.length > 0) {
      console.error(
        `[serve] 孤儿扫描（${label}）失败：平台单=${String(orphan.scanned)} 失败=${String(orphan.failed)}；明细=${orphan.errors.length > 0 ? orphan.errors.join('；') : '（无明细）'}`,
      )
    }
  }
  let orphanSweepRunning = false // 运行期周期扫描单飞（同一时刻至多一次全平台扫描）

  // —— boot 孤儿扫描（studio-dev-838；启动例行，非第八相位）：平台=已派发 ∧ 本地 inflight=空 的
  //    孤票 → 回退新单（下一拍按活动/镜像重决策自动重派）。异步不挡首拍；幂等/限速/审计在
  //    recovery/orphan-recovery.ts；失败逐单进日志，不静默。 ——
  void engine
    .recoverOrphans()
    .then((orphan) => {
      reportOrphanSweep('boot', orphan)
    })
    .catch((err: unknown) => {
      console.error(`[serve] 孤儿扫描（boot）异常：${err instanceof Error ? err.message : String(err)}`)
    })

  // 观测去重表（跨拍持有：hold/noop 签名不变不重复落行；S 源 hold 同表范式）
  const holdLaneSeen = new Map<string, string>(), holdQuotaSeen = new Map<string, string>(), sourceHoldSeen = new Map<string, string>(), noopSeen = new Map<string, string>()

  while (!stopped) {
    try {
      // —— 跨进程写者围栏 TTL 续期（ARCH-01 / task-174）：后台心跳每 TTL/3 续期，拍前同步复核 ——
      if (fenceFailure !== undefined) throw fenceFailure
      if (!fenceHeartbeat.renewIfDue(Date.now()) && fenceFailure !== undefined) throw fenceFailure
      fenceBackstop?.backstop.notifyProgress(Date.now()) // task-184：主线程还活着（宽限计时锚点）
      const report = await engine.tick()
      lastReport = report
      ticks += 1
      lastTickAt = Date.now()
      if (report.phases.collect.cursorLoop) cursorLoopSeen = true
      console.log(`[serve] ${renderTick(report)}`)
      // noop 观测面（见 renderNoopAggregatedLinesOf 头注）：静默 noop=观察黑洞；按 (code,state)
      // 聚合+签名去重（归档票 ~135 行/拍 → 稳态 0–3 行/拍；样本 ticket+count 保留可追溯；
      // 逐票全量入口 noopLinesOf 仍在，排障可用）。
      for (const line of noopAggregatedLinesOf(report, noopSeen)) console.log(line)
      // 泳道租约 hold 观测面（见 renderHoldLaneBusy 头注；签名去重）
      for (const line of holdLaneBusyLinesOf(report, holdLaneSeen)) console.log(line)
      // 供给级配额 hold 观测面（task-157；见 renderHoldQuota 头注；签名去重）
      for (const line of holdQuotaLinesOf(report, holdQuotaSeen)) console.log(line)
      for (const line of sourceHoldLinesOf(report, sourceHoldSeen)) console.log(line)
      for (const err of report.errors) console.error(`[serve] tick#${report.seq} 错误：${err}`)
      // —— 运行期孤儿周期扫描（studio-dev-838 缺口 B / 858）：每 60 拍一次（boot 扫描保留）；
      //    复用 engine.recoverOrphans()（maxRecover=10/幂等/审计），单飞防重叠；fire-and-forget
      //    不挡主循环，失败走 reportOrphanSweep 的 error 面（不静默）。 ——
      if (orphanSweepDue(ticks) && !orphanSweepRunning) {
        orphanSweepRunning = true
        const sweepTick = ticks
        void engine
          .recoverOrphans()
          .then((orphan) => {
            reportOrphanSweep(`周期 tick#${String(sweepTick)}`, orphan)
          })
          .catch((err: unknown) => {
            console.error(`[serve] 孤儿扫描（周期 tick#${String(sweepTick)}）异常：${err instanceof Error ? err.message : String(err)}`)
          })
          .finally(() => {
            orphanSweepRunning = false
          })
      }
      // —— notify 事件中继（105-刀B；拍边界只读广播；fire-and-forget，relayEvents 恒不抛）——
      if (notifyRelay !== undefined && report.events.length > 0) {
        void notifyRelay(report.events).catch((): void => {})
      }
      // —— 制作人-岗位持久对话出站中继（docs/21-§七.4；fire-and-forget，不阻主循环）——
      if (conversationRelay !== undefined) {
        void conversationRelay.relay().catch((): void => {})
      }
      // —— 报表产出挂单 commit（studio-dev-705）：拍边界收敛 reports/（失败下拍重试）——
      kickReportsCommit()
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      stopReason = 'error'
      break
    }
    // —— L1 热重载拍边界（docs/38-§2）：tick() 已收口、下一拍未开——指纹自动 + 控制面手动
    //    两触发面在此汇合；check() 恒不抛（失败面已落 ESCALATE/回执，hot-reload.ts 头注） ——
    if (hotReload !== undefined) {
      await hotReload.check()
    } else {
      answeredRequestId = answerReloadNoCompanyDir(path.resolve(config.rootDir), config.company, answeredRequestId)
    }
    // —— L2 提案建单桥（task-223；默认关=undefined 空转；拍边界消费） ——
    await proposalImport?.check()
    // —— models.yaml 动态热切（task-34）：拍边界 hash 去抖检测；失败恒不抛/旧配置继续跑 ——
    await modelsHotSwap?.check()
    // —— 重启后自检（studio-dev-504 S5；#497 §4.8）：tick 窗口/总超时到即跑一次，四口径
    //    ＋takeover 交叉核对；幂等闸/落盘/失败 ALARM+ESCALATE 全在编排器内（不宣称恢复）。
    await restart.maybeRunSelfcheck({
      ticks,
      processStartedAt,
      cursorLoopSeen,
      takeover: takeover.takenOver,
      restartProbe,
    })

    // —— 受权重启拍边界编排（studio-dev-504 S3；#497 §4.1/§4.2/§4.4/§4.5）：受理→draining
    //    结算→检查点→exit；拒绝/重放/越级一律回执+事件不改运行态（体见 restart/orchestrator.ts）。
    const restartOutcome = await restart.step({ ticks, lastReport })
    if (restartOutcome.kind === 'exit') {
      loopLag.dispose()
      readChainSnapshot.dispose()
      fenceBackstop?.backstop.stop()
      fenceHeartbeat.stop()
      return restartOutcome.exit.kind === 'restart'
        ? { ticks, stopReason: 'restart', restart: restartOutcome.exit.restart }
        : { ticks, stopReason: 'restart-failed', lastError: restartOutcome.exit.lastError }
    }

    // —— 控制面停机通道（DEV-9 顺带项，src/control/stop-channel.ts；DEV-41 重启失忆修复）：reload
    //    应答在前、停机请求在后；按 id 去重双保险：①先落 daemon_kv（改名前崩由重启读回
    //    兜底）②原子改名 .consume。拍边界纪律不变（17-§2——停机也是拍收口面）。
    const stopRequest = readStopRequest(path.resolve(config.rootDir))
    if (stopRequest !== undefined && stopRequest.id !== stopLastSeenId) {
      stopLastSeenId = stopRequest.id
      honoredStopId = stopRequest.id
      // ① 去重位先落台账（crash 窗口兜底：②改名前崩——重启后 kv 读回即去重）
      ledger.kvSet(STOP_LAST_SEEN_KV_KEY, stopRequest.id)
      // ② 消费请求（原子改名 .consume；失败不阻断停机——①已兜底）
      const consumed = consumeStopRequest(path.resolve(config.rootDir))
      stopped = true
      stopReason = 'stop-request'
      console.log(
        `[serve] 控制面停机请求（id=${stopRequest.id}${stopRequest.reason !== undefined ? ` reason=${stopRequest.reason}` : ''}）——本拍已收口，优雅停开始` +
          `${consumed ? '（请求已消费：live 改名 .consume——重启见无请求即正常起）' : '（请求消费失败——daemon_kv 去重位兜底）'}`,
      )
    }
    // 拍间隔等待（信号打断不硬等满；后台心跳与拍间兜底共同维护围栏续期，失权即退出）
    const deadline = Date.now() + config.tickMs
    while (!stopped && Date.now() < deadline) {
      fenceHeartbeat.renewIfDue(Date.now())
      if (stopped) break
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, deadline - Date.now())))
    }
  }

  loopLag.dispose()
  console.log(`[serve] 停机（${stopReason}${lastError !== undefined ? `：${lastError}` : ''}）——先停唤起源（不进新意图）+ 在途 drain${stopReason === 'error' ? `｜loop-lag 窗 max=${String(loopLag.maxMs())}ms 最近卡顿=${loopLag.lastStallMs() === null ? '无' : `${String(loopLag.lastStallMs())}ms`}` : ''}`)
  await stop()
  if (config.restartEnabled) writeExitMarkOnStop(rootDirAbs, stopReason === 'stop-request' ? 'stop-request' : stopReason, Date.now())
  console.log('[serve] 已优雅关闭（台账落盘；在途 work_records 留 running——重启启动例行接管收口（R-B））')
  // 控制面停机回执（src/control/stop-channel.ts）：优雅停收口**之后**落——CLI 见回执即在途
  // worker 已整树杀、台账已落盘（孤儿进程面闭环）。只回本进程应答的请求（honoredStopId）：
  // kv 读回的旧 id 属上一进程的应答面，不复回（旧回执仍在盘，按 id 匹配不误读）
  if (honoredStopId !== null) {
    writeStopResult(path.resolve(config.rootDir), {
      id: honoredStopId,
      ok: true,
      stopped: true,
      detail: `优雅停收口完成：ticks=${ticks}（停唤起源→在途 drain→worker 整树杀→台账落盘）`,
    })
  }
  detachSignals()
  return { ticks, stopReason, ...(lastError !== undefined ? { lastError } : {}) }
}
