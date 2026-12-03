/**
 * portal/ticket-scanner —— 单子全树扫描移出主线程（task-210 P2）。
 *
 * 依据：docs/plan/11-公司门户-2026-11-23.md §十一（已知慢点）。同族先例：
 * packages/localplatform/src/worker-host.ts（task-187「同步段移出主线程」——门户当时不在其范围）。
 *
 * 为什么要有本件：listIssues 是同步 fs 全树扫（生产 2399 文件／10.7MB；页缓存冷时单读延迟
 * ×文件数＝冷首击 2.3–8.5s），原在请求路径上同步执行——扫描期间**整个事件循环**停摆，
 * /api/stats 等低延迟端点一并被拖住。本件把扫描放进 worker 线程：主线程只 await Promise。
 *
 * 形态：一次性 worker（扫完即退）＋超时硬杀——无常驻线程/空闲定时器；扫描失败按错误上抛
 * （调用方 swr-cache 决定「留上一好值」还是「降级空清单」）。入口即本文件
 * （isMainThread/workerData.kind 双守卫，同 worker-host.ts 判例）。
 */
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads'
import type { IssueRecord } from '@studio-next/contract'
import { listIssues } from '@studio-next/localplatform'

const WORKER_KIND = 'studio-next/portal/ticket-scanner/v1'

interface ScannerInput {
  readonly kind: typeof WORKER_KIND
  readonly root: string
}

type ScannerOutput = { readonly ok: true; readonly list: IssueRecord[] } | { readonly ok: false; readonly message: string }

/** worker 线程主体：扫全树 → 回传 → 事件循环排空自退 */
function runScannerWorker(): void {
  const port = parentPort
  const input = workerData as ScannerInput
  if (port === null || input.kind !== WORKER_KIND) return
  try {
    port.postMessage({ ok: true, list: listIssues(input.root, {}) } satisfies ScannerOutput)
  } catch (err) {
    port.postMessage({ ok: false, message: err instanceof Error ? err.message : String(err) } satisfies ScannerOutput)
  }
}

if (!isMainThread) runScannerWorker()

/** 扫描超时硬上限（ms）：外置盘卡死不得让刷新永远在飞（在飞期间旧值照常返回） */
export const TICKET_SCAN_TIMEOUT_MS = 60_000

/** 扫描器工厂：每次调用＝一次 worker 全树扫（测试经 PortalDataOptions.ticketScan 注入替身） */
/** 返回形状与 listIssues(root, {}) 同序同集（structured clone 保 plain object） */
export function createTicketScanner(root: string, timeoutMs: number = TICKET_SCAN_TIMEOUT_MS): () => Promise<IssueRecord[]> {
  return () =>
    new Promise((resolve, reject) => {
      const w = new Worker(new URL('./ticket-scanner.ts', import.meta.url), { workerData: { kind: WORKER_KIND, root } satisfies ScannerInput })
      let done = false
      const finish = (settle: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        settle()
      }
      const timer = setTimeout(
        () => finish(() => reject(new Error(`单子全树扫描超时（>${String(timeoutMs)}ms）`))),
        timeoutMs,
      )
      w.on('message', (msg: ScannerOutput) =>
        finish(() => {
          void w.terminate()
          if (msg.ok) resolve(msg.list)
          else reject(new Error(msg.message))
        }),
      )
      w.on('error', (err) => finish(() => reject(err)))
      w.on('exit', (code) =>
        finish(() => reject(new Error(code === 0 ? '单子扫描 worker 未回传即退出' : `单子扫描 worker 异常退出（code=${String(code)}）`))),
      )
    })
}
