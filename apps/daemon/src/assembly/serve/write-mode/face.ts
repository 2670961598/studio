/**
 * assembly/serve/write-mode/face —— serve 运行时写态控制器装配（ARCH-02 I6）
 *
 * 子域拆件（BC-S1 目录直属 ≤25 文件 + runtime.ts <600 行）：创建 WriteModeController
 * （启动先读 daemon_kv `runtime.write_mode`，若已持久化 RO 则保持 RO，无旧态才默认 RW 并落盘）
 * 并提供生产对账闭包（events 哈希链核验 + 平台 schema 探活 + running 工时单与平台单态漂移检查）。
 */
import type { FlowPlatform } from '@studio-next/contract'
import type { FlowTable } from '@studio-next/core'
import type { Ledger } from '@studio-next/store'
import { reconcileWriteModeState, WriteModeController } from '../../../engine/fencing/write-mode.ts'

export function createServeWriteMode(deps: {
  readonly ledger: Ledger
  readonly company: string
  readonly dept: string
  readonly actor: string
  readonly clock: () => number
  readonly makeId: (ts: number) => string
  readonly log: (line: string) => void
}): WriteModeController {
  return new WriteModeController({
    owner: `daemon:${deps.company}:${String(process.pid)}`,
    leaseId: `serve:${String(process.pid)}`,
    ledger: deps.ledger,
    company: deps.company,
    dept: deps.dept,
    actor: deps.actor,
    clock: deps.clock,
    makeId: deps.makeId,
    log: deps.log,
  })
}

export function createServeWriteModeReconciler(deps: {
  readonly ledger: Ledger
  readonly platform: FlowPlatform
  readonly flows?: FlowTable
}): () => Promise<{ ok: boolean; detail: string }> {
  return () => reconcileWriteModeState(deps)
}
