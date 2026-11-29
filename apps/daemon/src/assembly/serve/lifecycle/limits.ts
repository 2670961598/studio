/**
 * serve/lifecycle/limits —— runServe 生命周期外部限值单点（task-178）：写者围栏 TTL、停机总超时与
 * 链全量校验总预算（task-175）的生效值解析——opts 注入 > 环境变量 > 缺省；env 非法/越界
 * fail-closed 拒启（不静默回落）。
 *
 * 依据：docs/quality/writer-fencing.md §7.1（默认 TTL 120s 与 env 覆盖）、§7.3（停机总超时强退）、
 * §8（链全量校验后台预算：缺省 120s 与 env 覆盖）。
 * 边界：
 *   - 不读 daemon.yaml（schema 不变——不新增配置键）；
 *   - env 只在本模块解析：runServe 入口调用一次，位于取围栏**之前**（拒启零持锁）；
 *   - opts 值供测试/验证脚本注入：TTL 沿用 store 的「正整数毫秒」校验（小 TTL 慢启动验证需要），
 *     不套 env 范围；停机超时与链校验预算须正整数。
 */
import { configInvalid } from '@studio-next/contract'
import { DEFAULT_WRITER_LEASE_TTL_MS } from '@studio-next/store'

/** 写者围栏 TTL 环境变量（整数毫秒，30_000..600_000；未设=store 缺省 120_000） */
export const WRITER_LEASE_TTL_ENV = 'STUDIO_WRITER_LEASE_TTL_MS'
export const WRITER_LEASE_TTL_ENV_MIN_MS = 30_000
export const WRITER_LEASE_TTL_ENV_MAX_MS = 600_000

/** 停机总超时环境变量（整数毫秒，5_000..120_000；未设=15_000） */
export const SHUTDOWN_TIMEOUT_ENV = 'STUDIO_SHUTDOWN_TIMEOUT_MS'
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000
export const SHUTDOWN_TIMEOUT_ENV_MIN_MS = 5_000
export const SHUTDOWN_TIMEOUT_ENV_MAX_MS = 120_000

/** 链全量校验总预算环境变量（整数毫秒，10_000..600_000；未设=120_000；task-175） */
export const CHAIN_VERIFY_TIMEOUT_ENV = 'STUDIO_CHAIN_VERIFY_TIMEOUT_MS'
export const DEFAULT_CHAIN_VERIFY_TIMEOUT_MS = 120_000
export const CHAIN_VERIFY_TIMEOUT_ENV_MIN_MS = 10_000
export const CHAIN_VERIFY_TIMEOUT_ENV_MAX_MS = 600_000

export type LifecycleLimitSource = 'opts' | 'env' | 'default'

export interface LifecycleLimit {
  readonly valueMs: number
  readonly source: LifecycleLimitSource
}

export interface LifecycleLimitInput {
  /** opts 注入值（测试/验证脚本；给定即最高优先级；undefined=未注入） */
  readonly optsValue: number | undefined
  /** 环境变量原文（undefined=未设） */
  readonly envValue: string | undefined
}

/** env 原文 → 整数毫秒：纯数字 + 范围内；否则 CONFIG_INVALID（空串/小数/带空白/越界一律拒启） */
function parseEnvMs(envName: string, raw: string, minMs: number, maxMs: number, subcause: string): number {
  if (!/^\d+$/.test(raw)) {
    configInvalid(subcause, `${envName} 须为整数毫秒（${String(minMs)}..${String(maxMs)}；未设=缺省），实得「${raw}」`)
  }
  const ms = Number(raw)
  if (!Number.isSafeInteger(ms) || ms < minMs || ms > maxMs) {
    configInvalid(subcause, `${envName} 越界（须 ${String(minMs)}..${String(maxMs)} 整数毫秒），实得 ${raw}`)
  }
  return ms
}

/** 写者围栏 TTL 生效值：opts > env `STUDIO_WRITER_LEASE_TTL_MS` > store 缺省（120_000） */
export function resolveWriterLeaseTtl(input: LifecycleLimitInput): LifecycleLimit {
  if (input.optsValue !== undefined) return { valueMs: input.optsValue, source: 'opts' }
  if (input.envValue === undefined) return { valueMs: DEFAULT_WRITER_LEASE_TTL_MS, source: 'default' }
  return {
    valueMs: parseEnvMs(
      WRITER_LEASE_TTL_ENV,
      input.envValue,
      WRITER_LEASE_TTL_ENV_MIN_MS,
      WRITER_LEASE_TTL_ENV_MAX_MS,
      'writer-lease-ttl-env-invalid',
    ),
    source: 'env',
  }
}

/** 停机总超时生效值：opts（须正整数毫秒）> env `STUDIO_SHUTDOWN_TIMEOUT_MS` > 缺省 15_000 */
export function resolveShutdownTimeout(input: LifecycleLimitInput): LifecycleLimit {
  if (input.optsValue !== undefined) {
    if (!Number.isInteger(input.optsValue) || input.optsValue <= 0) {
      configInvalid('shutdown-timeout-invalid', `shutdownTimeoutMs 须为正整数毫秒，实得 ${String(input.optsValue)}`)
    }
    return { valueMs: input.optsValue, source: 'opts' }
  }
  if (input.envValue === undefined) return { valueMs: DEFAULT_SHUTDOWN_TIMEOUT_MS, source: 'default' }
  return {
    valueMs: parseEnvMs(
      SHUTDOWN_TIMEOUT_ENV,
      input.envValue,
      SHUTDOWN_TIMEOUT_ENV_MIN_MS,
      SHUTDOWN_TIMEOUT_ENV_MAX_MS,
      'shutdown-timeout-env-invalid',
    ),
    source: 'env',
  }
}

/** 链全量校验总预算生效值：opts（须正整数毫秒）> env `STUDIO_CHAIN_VERIFY_TIMEOUT_MS` > 缺省 120_000（task-175） */
export function resolveChainVerifyTimeout(input: LifecycleLimitInput): LifecycleLimit {
  if (input.optsValue !== undefined) {
    if (!Number.isInteger(input.optsValue) || input.optsValue <= 0) {
      configInvalid('chain-verify-timeout-invalid', `chainVerifyTimeoutMs 须为正整数毫秒，实得 ${String(input.optsValue)}`)
    }
    return { valueMs: input.optsValue, source: 'opts' }
  }
  if (input.envValue === undefined) return { valueMs: DEFAULT_CHAIN_VERIFY_TIMEOUT_MS, source: 'default' }
  return {
    valueMs: parseEnvMs(
      CHAIN_VERIFY_TIMEOUT_ENV,
      input.envValue,
      CHAIN_VERIFY_TIMEOUT_ENV_MIN_MS,
      CHAIN_VERIFY_TIMEOUT_ENV_MAX_MS,
      'chain-verify-timeout-env-invalid',
    ),
    source: 'env',
  }
}
