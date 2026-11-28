/**
 * engine/fencing/platform-fence —— 平台网关跨进程围栏与回执未知审计适配器（ARCH-01 / P0-07）
 *
 * 职责：
 *   1. `assertCurrent(op)`：转发至 SQLite 权威 `WriterFenceVerifier`，旧代次/过期立即拒；
 *   2. `checkTargetHighWater`：对 LocalFile 平台目录维护 `.meta/writer-fence.json` 单调高水位，
 *      即使旧进程绕过/缓存了 SQLite 校验，只要平台根高水位已升至新代次，旧代次写必被拒；
 *   3. `onReceiptUnknown`：平台写调用抛错且外部副作用不可确认时，留结构化日志 + 台账 ESCALATE
 *      审计事件（`RECEIPT_UNKNOWN;platform;...`），绝不伪造成功、绝不盲目重放。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { ClassifiedError, EventRecord } from '@studio-next/contract'
import type { Ledger, WriterFenceVerifier } from '@studio-next/store'
import type {
  PlatformFenceGrant,
  PlatformReceiptUnknown,
  PlatformWriteFence,
} from '../tools/gated-platform.ts'
import { makeUlid } from '../tools/id.ts'

/** LocalFile 平台根下的单调高水位围栏文件相对路径 */
export const PLATFORM_FENCE_REL_PATH = path.join('.meta', 'writer-fence.json')

/** 平台根持久化高水位记录 */
export interface PlatformFenceHighWater {
  readonly highWaterToken: number
  readonly leaseId: string
  readonly owner: string
  readonly updatedAt: number
}

function externalFenceRejected(subcause: string, detail: string): Error & ClassifiedError {
  const err = new Error(`EXTERNAL_REJECT/${subcause}：${detail}`) as Error & ClassifiedError
  err.category = 'EXTERNAL_REJECT'
  err.subcause = subcause
  err.detail = detail
  return err
}

function parseHighWater(raw: string): PlatformFenceHighWater | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const o = parsed as Record<string, unknown>
  const highWaterToken = o['highWaterToken']
  const leaseId = o['leaseId']
  const owner = o['owner']
  const updatedAt = o['updatedAt']
  if (typeof highWaterToken !== 'number' || !Number.isInteger(highWaterToken) || highWaterToken <= 0) return undefined
  if (typeof leaseId !== 'string' || leaseId.trim() === '') return undefined
  if (typeof owner !== 'string' || owner.trim() === '') return undefined
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) return undefined
  return { highWaterToken, leaseId, owner, updatedAt }
}

/** 读取平台根围栏高水位（缺文件返 null；文件损坏 fail-closed 抛错） */
export function readPlatformFenceHighWater(platformRoot: string): PlatformFenceHighWater | null {
  const filePath = path.join(platformRoot, PLATFORM_FENCE_REL_PATH)
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return null
    throw externalFenceRejected('gw-fence-io', `读取平台围栏高水位失败：${err instanceof Error ? err.message : String(err)}`)
  }
  const parsed = parseHighWater(raw)
  if (parsed === undefined) {
    throw externalFenceRejected('gw-fence-corrupt', '平台围栏高水位文件不可解析或字段非法（fail-closed）')
  }
  return parsed
}

/**
 * 校验并单调推进平台根高水位：
 *   - `grant.token < current.highWaterToken` → 拒写（`EXTERNAL_REJECT/gw-fence-stale`）；
 *   - `grant.token === current.highWaterToken && grant.leaseId !== current.leaseId` → 拒写（同号异租约）；
 *   - `grant.token > current.highWaterToken`（或首次）→ 临时文件+原子 rename 推进高水位。
 */
export function checkAndAdvancePlatformHighWater(
  platformRoot: string,
  grant: PlatformFenceGrant,
  clock: () => number,
  op: string,
): void {
  const current = readPlatformFenceHighWater(platformRoot)
  if (current !== null) {
    if (grant.token < current.highWaterToken) {
      throw externalFenceRejected(
        'gw-fence-stale',
        `平台写 ${op} 携带旧代次 token=${grant.token} < 平台根高水位 ${current.highWaterToken}（owner=${current.owner}），fail-closed 拒绝`,
      )
    }
    if (grant.token === current.highWaterToken && grant.leaseId !== current.leaseId) {
      throw externalFenceRejected(
        'gw-fence-stale',
        `平台写 ${op} 同代次 token=${grant.token} 但 leaseId 不匹配（fail-closed 拒绝）`,
      )
    }
    if (grant.token === current.highWaterToken) return
  }

  const filePath = path.join(platformRoot, PLATFORM_FENCE_REL_PATH)
  mkdirSync(path.dirname(filePath), { recursive: true })
  const next: PlatformFenceHighWater = {
    highWaterToken: grant.token,
    leaseId: grant.leaseId,
    owner: grant.owner,
    updatedAt: clock(),
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(next)}\n`, { mode: 0o600, encoding: 'utf8' })
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // 忽略清理失败
    }
    throw externalFenceRejected('gw-fence-io', `推进平台围栏高水位失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

export interface CreatePlatformWriteFenceDeps {
  readonly verifier: WriterFenceVerifier
  /** LocalFile 平台根目录（给出即启用磁盘高水位防线；remote/fake 平台可省略） */
  readonly platformRoot?: string
  /** 审计台账（可选；回执未知时落 ESCALATE 留痕，若围栏已失效应优雅降级仅落日志） */
  readonly ledger?: Ledger
  readonly company?: string
  readonly dept?: string
  readonly actor?: string
  readonly clock?: () => number
  readonly makeId?: (ts: number) => string
  readonly log?: (line: string) => void
  /** 可选钩子（测试观测回执未知事件） */
  readonly onReceiptUnknownAudit?: (info: PlatformReceiptUnknown & { readonly eventId: string | null }) => void
}

/** 构造生产/集成共用的平台网关写围栏 */
export function createPlatformWriteFence(deps: CreatePlatformWriteFenceDeps): PlatformWriteFence {
  const clock = deps.clock ?? ((): number => Date.now())
  const makeId = deps.makeId ?? makeUlid
  const log = deps.log ?? ((): void => {})
  return {
    assertCurrent(op: string): PlatformFenceGrant {
      const g = deps.verifier.assertCurrent(`platform:${op}`)
      return { token: g.token, leaseId: g.leaseId, owner: g.owner }
    },
    ...(deps.platformRoot !== undefined
      ? {
          checkTargetHighWater(grant: PlatformFenceGrant, op: string): void {
            checkAndAdvancePlatformHighWater(deps.platformRoot!, grant, clock, op)
          },
        }
      : {}),
    onReceiptUnknown(info: PlatformReceiptUnknown): void {
      const note = `RECEIPT_UNKNOWN;platform;op=${info.op};ticket=${info.ticket};fence=${info.fenceToken};lease=${info.leaseId};${info.error}`
      log(`[fence] 平台写回执未知（不伪造成功、不盲重放，须对账）：${note}`)
      let eventId: string | null = null
      if (deps.ledger !== undefined && deps.company !== undefined) {
        try {
          const ts = clock()
          const id = makeId(ts)
          const rec: EventRecord = {
            id,
            ts,
            company: deps.company,
            issue: info.ticket,
            event: 'ESCALATE',
            actor: deps.actor ?? 'daemon',
            attempt: 1,
            level: 1,
            dept: deps.dept ?? 'departments/系统',
            tokens: { input: 0 },
            note,
          }
          deps.ledger.appendEvent(rec)
          eventId = id
        } catch (auditErr) {
          log(`[fence] 平台写回执未知落账失败（可能代次已失效，已留日志）：${auditErr instanceof Error ? auditErr.message : String(auditErr)}`)
        }
      }
      deps.onReceiptUnknownAudit?.({ ...info, eventId })
    },
  }
}
