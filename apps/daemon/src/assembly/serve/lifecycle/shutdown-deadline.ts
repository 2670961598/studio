/**
 * serve/lifecycle/shutdown-deadline —— 停机总超时强退（task-178）
 *
 * 依据：docs/quality/writer-fencing.md §7.3（含与 guardian stopGraceMs 的竞速关系）。
 * 现场证据：stop() 的在途 drain（逐个 adapter.kill）可无限挂起——daemon 停不下来，只能靠外部 SIGKILL。
 *
 * 机制：`withShutdownDeadline(stop, timeoutMs)` 返回带总超时的 stop——
 *   - `stop()` 在期限内 settle（成功/失败）→ 原样透传，清除超时定时器（正常停机路径逐字不变）；
 *   - 超时 → 打一行 `[serve] 停机超时（预算=…ms，实耗=…ms）…` 后强退（缺省 `process.exit(3)`，
 *     `SHUTDOWN_TIMEOUT_EXIT_CODE`）；**不走**「已优雅关闭」/停机回执 `ok=true` 路径（不伪造优雅收口）；
 *   - 强退实现可注入（测试记录器）：注入实现**返回**时以 `ShutdownTimeoutError` reject，中断调用方
 *     后续的优雅收口/回执流程（生产 `process.exit` 永不返回，该分支不可达）。
 *
 * 边界：只包裹 stop()（drain 阶段）——tick 自身挂死不在范围（docs §6 第 5 条）。强退后状态等价 guardian
 * SIGKILL：WAL 崩溃安全、锁文件与围栏残留由新写者按崩溃接管（token+1）、在途 running 由重启 R-B 收口。
 * 超时定时器不 unref：它是停机挂死时唯一保证触发的句柄。
 */

/** 停机超时强退退出码（非 0：不与优雅停机/信号退出混淆） */
export const SHUTDOWN_TIMEOUT_EXIT_CODE = 3

/** 停机超时（仅在注入的强退实现返回时抛给调用方；生产路径已被 process.exit 终结） */
export class ShutdownTimeoutError extends Error {
  readonly timeoutMs: number
  readonly elapsedMs: number
  readonly exitCode: number
  constructor(timeoutMs: number, elapsedMs: number, exitCode: number) {
    super(`SHUTDOWN_TIMEOUT：停机收口超时（预算=${String(timeoutMs)}ms 实耗=${String(elapsedMs)}ms）——已请求强制退出 exit=${String(exitCode)}`)
    this.name = 'ShutdownTimeoutError'
    this.timeoutMs = timeoutMs
    this.elapsedMs = elapsedMs
    this.exitCode = exitCode
  }
}

export interface ShutdownDeadlineDeps {
  /** 强退实现（缺省 `process.exit(code)`）；测试注入记录器（返回即触发 ShutdownTimeoutError reject） */
  readonly exit?: (exitCode: number) => void
  /** 超时日志出口（缺省 console.error） */
  readonly errorLine?: (line: string) => void
  /** 时钟注入（缺省 Date.now；仅用于「实耗」观测量） */
  readonly now?: () => number
}

/** 给 stop 包一层总超时：每次调用独立计时；期限内 settle 原样透传，超时强退 */
export function withShutdownDeadline(
  stop: () => Promise<void>,
  timeoutMs: number,
  deps: ShutdownDeadlineDeps = {},
): () => Promise<void> {
  const exit = deps.exit ?? ((exitCode: number): void => {
    process.exit(exitCode)
  })
  const errorLine = deps.errorLine ?? ((line: string): void => {
    console.error(line)
  })
  const now = deps.now ?? ((): number => Date.now())
  return () =>
    new Promise<void>((resolve, reject) => {
      let settled = false
      const startedAt = now()
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const elapsedMs = now() - startedAt
        errorLine(
          `[serve] 停机超时（预算=${String(timeoutMs)}ms，实耗=${String(elapsedMs)}ms）：停机收口（停唤起源→在途 drain→关台账）未在期限内返回——强制退出 exit=${String(SHUTDOWN_TIMEOUT_EXIT_CODE)}（台账未显式关闭；在途 work_records 留 running，重启启动例行接管收口 R-B；写者围栏按崩溃接管）`,
        )
        exit(SHUTDOWN_TIMEOUT_EXIT_CODE)
        // 仅注入的强退实现会返回：以超时错误中断后续优雅收口/回执
        reject(new ShutdownTimeoutError(timeoutMs, elapsedMs, SHUTDOWN_TIMEOUT_EXIT_CODE))
      }, timeoutMs)
      let stopping: Promise<void>
      try {
        stopping = stop()
      } catch (err) {
        settled = true
        clearTimeout(timer)
        reject(err)
        return
      }
      stopping.then(
        () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        },
        (err: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(err)
        },
      )
    })
}
