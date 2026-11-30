/**
 * serve/lifecycle/boot-banner —— 启动横幅（栈形态／验收闸门超时／生命周期限值／开库链校验结论）
 *
 * 自 serve/run.ts 抽出（task-177：run.ts 守 600 行尺寸阈；只打印、无逻辑，行文案与 task-138/174/175/178 逐字不变）。
 * 依据：docs/quality/writer-fencing.md §7（TTL/停机超时）、§8（链校验预算）、§9.2（开库链校验模式）。
 */
import path from 'node:path'
import { ACCEPTANCE_GATE_TIMEOUT_MS } from '../../../engine/gate.ts'
import type { ServeConfig } from '../config.ts'
import type { LifecycleLimit } from './limits.ts'

export interface BootBannerInput {
  readonly config: ServeConfig
  /** 解析后的台账路径（横幅显示用） */
  readonly dbPath: string
  /** 开库链校验结论（task-177 §9.2）：delta=旧前缀后台全量复核中（完成前 /healthz 503 chain-verifying） */
  readonly chainOpenMode: 'full' | 'delta'
  readonly writerLeaseTtl: LifecycleLimit
  /** 围栏续期周期（心跳句柄 intervalMs；undefined 时按原文 `undefined` 打印） */
  readonly renewIntervalMs: number | undefined
  readonly shutdownTimeout: LifecycleLimit
  readonly chainVerifyTimeout: LifecycleLimit
}

export function printBootBanner(input: BootBannerInput): void {
  const { config } = input
  console.log(`[serve] studio-next daemon 启动（company=${config.company} platform=${config.platform} db=${input.dbPath} tickMs=${config.tickMs}${config.jobs ? ` jobs=on pollMs=${config.jobPollMs}` : ''}）`)
  const stackMode =
    config.platform === 'localfile'
      ? `LocalFile 平台（${path.resolve(config.platformDir ?? path.join(config.rootDir, 'platform'))}）`
      : config.platform === 'taiga'
        ? `Taiga 平台（${config.taigaUrl ?? '?'} 项目=${config.taigaProject ?? '?'} 实体=${config.taigaEntity ?? 'userstory'}）`
        : 'fake 平台（demo）'
  const execMode = config.agentYaml !== undefined ? `真 executor（agent.yaml=${config.agentYaml}）` : 'fake executor（demo）'
  const gateMode = config.acceptance !== undefined ? '真验收闸门（冻结验收命令真执行）' : '占位闸门（exit0 模拟）'
  console.log(`[serve] 栈形态：${stackMode} + ${execMode} + ${gateMode}（边界见 src/assembly/serve.ts 头注）`)
  // 验收闸门超时（task-138）：公司级生效值一行可核对——值面单源（缺省=engine/gate.ts 常量，
  // 配置=daemon.yaml acceptanceTimeoutMs；装配面 runtime.ts 双消费，见 docs/quality/验收超时配置与调优.md）
  console.log(
    `[serve] 验收闸门超时=${config.acceptanceTimeoutMs ?? ACCEPTANCE_GATE_TIMEOUT_MS}ms（来源=${config.acceptanceTimeoutMs !== undefined ? 'daemon.yaml' : '缺省'}）`,
  )
  // 生命周期限值（task-178／175）：生效值与来源一行可核对（TTL：opts>env STUDIO_WRITER_LEASE_TTL_MS>缺省；
  // 停机总超时：opts>env STUDIO_SHUTDOWN_TIMEOUT_MS>缺省 15s；链全量校验预算：opts>env
  // STUDIO_CHAIN_VERIFY_TIMEOUT_MS>缺省 120s；docs/quality/writer-fencing.md §7/§8）
  console.log(
    `[serve] 生命周期限值：写者围栏 TTL=${String(input.writerLeaseTtl.valueMs)}ms（来源=${input.writerLeaseTtl.source}；续期周期=${String(input.renewIntervalMs)}ms）｜停机总超时=${String(input.shutdownTimeout.valueMs)}ms（来源=${input.shutdownTimeout.source}；超时强退 exit=3）｜链全量校验预算=${String(input.chainVerifyTimeout.valueMs)}ms（来源=${input.chainVerifyTimeout.source}；后台分批，超时不判链坏）`,
  )
  // 开库链校验结论（task-177 §9.2/§9.3）：delta=开库未做同步全量，旧前缀由 liveness 读取器后台全量复核——
  // 复核完成前 /healthz 如实 503 chain-verifying（guardian/deploy-health 只认 200 ∧ ok）
  console.log(
    input.chainOpenMode === 'delta'
      ? '[serve] 启动链校验：mode=delta（检查点有效，开库未做同步全量；旧前缀后台全量复核中，完成前 /healthz 503 chain-verifying）'
      : '[serve] 启动链校验：mode=full（开库同步全量已通过）',
  )
}
