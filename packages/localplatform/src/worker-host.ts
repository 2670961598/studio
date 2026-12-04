/**
 * worker-host —— LocalFile 平台的 worker_threads 宿主（task-187；docs/quality/event-loop-stall-bound.md §4.3）
 *
 * 为什么要有本件：createLocalPlatform 的端口方法虽是 async，方法体内的盘 I/O 全是**同步** fs
 * （issues.list 每次扫全树：生产 2509 文件、暖页缓存实测 p50 ≈ 118ms/拍；activity.since 全文件重读 ≈ 8ms），
 * 整段在调用方线程上执行——daemon 主线程每拍被外置盘的读延迟按「文件数 × 单读延迟」放大
 * （06:00 事故 ≈123–133s 主线程失联的可疑放大器：单读冷/争用 50ms × 2509 ≈ 125s）。§3.5 同步段清单
 * 的处置口径＝「移出主线程」，不是加兜底。
 *
 * 本件：同一根目录上的 FlowPlatform 同形代理——每个端口调用 postMessage 给 worker 线程内跑的
 * createLocalPlatform（同步 I/O 阻塞的是 worker 的事件循环，主线程只 await Promise）：
 *   - **顺序语义不变**：单 worker 串行处理（与单线程版本逐字同序），读写不交错 → 无撕裂读；
 *   - **错误同形**：LocalPlatformError 在主线程按 category/subcause/message 重建（readIssue 的
 *     `instanceof LocalPlatformError`＋`issue-not-found` 权威不存在判定照常）；
 *   - **线程收口**：在飞请求期间 ref、空闲 unref；空闲超过 idleMs 自停，下次调用按需重拉；
 *     dispose() 显式停（daemon 停机收口）；worker 异常退出 → 在飞请求全部拒绝（STALL/read-unconfirmable：
 *     不可确认不冒充不存在），下次调用重拉。
 * 不改契约：对外仍是 FlowPlatform（端口签名冻结，本件只多一个 dispose）；只读消费方仍走 index.ts
 * 直出纯读函数（门户等非拍循环路径不在本件范围）。
 *
 * 入口即本文件（isMainThread/workerData.kind 双守卫，同 store/fencing/renew-backstop.ts）。
 */
import type {
  ActivityPage,
  Comment,
  CompanySlug,
  ErrorCategory,
  FieldProvisionMap,
  FieldSchema,
  FlowPlatform,
  GuardRule,
  IssueCreate,
  IssueQuery,
  IssueRecord,
  KbHit,
  LinkType,
  PlatformRole,
  SignedBody,
  TicketId,
} from '@studio-next/contract'
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads'
import { LocalPlatformError } from './errors.ts'
import { createLocalPlatform, type LocalPlatformOptions } from './platform.ts'

const WORKER_KIND = 'studio-next/localplatform/worker-host/v1'

/** 端口方法路径（主线程代理 ⇄ worker 分发共用的唯一键表） */
const OPS = [
  'issues.list', 'issues.get', 'issues.create', 'issues.transition', 'issues.setField',
  'comments.add', 'comments.list',
  'fields.schema', 'fields.provision',
  'kb.upsert', 'kb.search', 'kb.get',
  'activity.since',
  'links.link', 'links.children',
  'guards.install', 'guards.uninstall', 'guards.read',
] as const
type Op = (typeof OPS)[number]

interface WorkerInput {
  readonly kind: typeof WORKER_KIND
  readonly root: string
  readonly pageSize: number | undefined
  /** 测试注入：每次端口调用前同步等待的毫秒数（模拟慢盘；生产不传=0） */
  readonly ioDelayMs: number
}

type MainToWorker =
  | { readonly kind: typeof WORKER_KIND; readonly id: number; readonly op: Op; readonly args: unknown[] }
  | { readonly kind: typeof WORKER_KIND; readonly type: 'stop' }

type SerializedError = { readonly name: string; readonly message: string; readonly category?: string; readonly subcause?: string }

type WorkerToMain =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly error: SerializedError }

export interface LocalPlatformWorkerOptions extends Omit<LocalPlatformOptions, 'now'> {
  /** 空闲自停（ms；缺省 30_000）：停后下次调用按需重拉（拍循环 3s 一调用，实际不自停） */
  readonly idleMs?: number
  /** 测试注入：worker 内每次端口调用前同步等待的毫秒数（模拟慢盘；生产不传） */
  readonly ioDelayMs?: number
}

/** FlowPlatform 同形代理＋停机收口（端口签名不变，只多 dispose） */
export interface LocalPlatformWorker extends FlowPlatform {
  dispose(): Promise<void>
}

/** 错误序列化（worker 侧）：LocalPlatformError 带 category/subcause，其余只保 name/message */
function serializeError(err: unknown): SerializedError {
  const e = err as { name?: unknown; message?: unknown; category?: unknown; subcause?: unknown }
  const name = typeof e.name === 'string' ? e.name : 'Error'
  const message = typeof e.message === 'string' ? e.message : String(err)
  if (typeof e.category === 'string' && typeof e.subcause === 'string') {
    return { name, message, category: e.category, subcause: e.subcause }
  }
  return { name, message }
}

/** 错误重建（主线程侧）：LocalPlatformError 原类原字段——readIssue 的 instanceof/subcause 判定照常 */
export function rehydratePlatformError(err: SerializedError): Error {
  if (err.category !== undefined && err.subcause !== undefined) {
    return new LocalPlatformError(err.category as ErrorCategory, err.subcause, err.message)
  }
  const e = new Error(err.message)
  e.name = err.name
  return e
}

/** worker 侧分发：键表 → 端口方法（显式 switch：不经 any，参数形状由主线程代理的同键调用保证） */
async function dispatch(platform: FlowPlatform, op: Op, args: unknown[]): Promise<unknown> {
  switch (op) {
    case 'issues.list': return platform.issues.list(args[0] as IssueQuery)
    case 'issues.get': return platform.issues.get(args[0] as TicketId)
    case 'issues.create': return platform.issues.create(args[0] as IssueCreate)
    case 'issues.transition': return platform.issues.transition(args[0] as TicketId, args[1] as string)
    case 'issues.setField': return platform.issues.setField(args[0] as TicketId, args[1] as string, args[2])
    case 'comments.add': return platform.comments.add(args[0] as TicketId, args[1] as SignedBody)
    case 'comments.list': return platform.comments.list(args[0] as TicketId)
    case 'fields.schema': return platform.fields.schema()
    case 'fields.provision': return platform.fields.provision(args[0] as FieldProvisionMap)
    case 'kb.upsert': return platform.kb.upsert(args[0] as string, args[1] as string)
    case 'kb.search': return platform.kb.search(args[0] as string)
    case 'kb.get': return platform.kb.get(args[0] as string)
    case 'activity.since': return platform.activity.since(args[0] as string | null)
    case 'links.link': return platform.links.link(args[0] as TicketId, args[1] as TicketId, args[2] as LinkType)
    case 'links.children': return platform.links.children(args[0] as TicketId)
    case 'guards.install': return platform.guards.install(args[0] as CompanySlug, args[1] as GuardRule[])
    case 'guards.uninstall': return platform.guards.uninstall(args[0] as CompanySlug)
    case 'guards.read': {
      // 契约里 read 是可选位：缺位≠支持——明报，不静默当空清单
      if (platform.guards.read === undefined) throw new LocalPlatformError('CONFIG_INVALID', 'guards-read-unsupported', '平台未实现 guards.read')
      return platform.guards.read(args[0] as CompanySlug)
    }
  }
  throw new Error(`CONFIG_INVALID：未知端口方法路径（主/worker 键表不同步）：${String(op)}`)
}

/** 慢端口调用告警线（task-212 观测：平台扫描/读盘端到端 ≥1s 即落 stderr；只观测不判定） */
const SLOW_CALL_LOG_MS = 1_000

/** worker 线程主体：开平台 → 就位 → 串行处理端口调用 → stop 后退出 */
function runLocalPlatformWorker(): void {
  const port = parentPort
  const input = workerData as WorkerInput
  if (port === null || input.kind !== WORKER_KIND) return
  const platform = createLocalPlatform(input.root, input.pageSize === undefined ? {} : { pageSize: input.pageSize })
  const simulateSlowDisk = (): void => {
    if (input.ioDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, input.ioDelayMs)
  }
  let queue: Promise<void> = Promise.resolve()
  port.on('message', (msg: MainToWorker) => {
    if ('type' in msg) {
      port.close()
      return
    }
    const { id, op, args } = msg
    queue = queue.then(async () => {
      try {
        simulateSlowDisk()
        const value = await dispatch(platform, op, args)
        port.postMessage({ id, ok: true, value } satisfies WorkerToMain)
      } catch (err) {
        port.postMessage({ id, ok: false, error: serializeError(err) } satisfies WorkerToMain)
      }
    })
  })
}

if (!isMainThread) runLocalPlatformWorker()

interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: unknown) => void
}

/** 主线程侧：FlowPlatform 同形代理（端口调用 → worker RPC）＋线程生命周期收口 */
export function createLocalPlatformWorker(root: string, opts?: LocalPlatformWorkerOptions): LocalPlatformWorker {
  const idleMs = opts?.idleMs ?? 30_000
  const pending = new Map<number, Pending>()
  let worker: Worker | undefined
  let idleTimer: NodeJS.Timeout | undefined
  let nextId = 1
  let disposed = false

  const failAll = (message: string): void => {
    for (const p of pending.values()) p.reject(new LocalPlatformError('STALL', 'read-unconfirmable', message))
    pending.clear()
  }
  const stopWorker = async (): Promise<void> => {
    const w = worker
    worker = undefined
    if (w === undefined) return
    failAll('平台 worker 已停（停机收口/空闲自停）：调用结果不可确认')
    const exited = new Promise<number>((resolve) => w.once('exit', resolve))
    let raceTimer: NodeJS.Timeout | undefined
    try {
      // 空闲期 worker 是 unref 的：停机收口时若进程里已无其它 ref 句柄（daemon 停机尾），不 ref 会让进程
      // 在 exit 事件派发前以「未决顶层 await」退场（exit 13）。收口期间 ref 住，直到 worker 退出或超时。
      w.ref()
      w.postMessage({ kind: WORKER_KIND, type: 'stop' } satisfies MainToWorker)
      const code = await Promise.race([
        exited,
        new Promise<null>((resolve) => {
          raceTimer = setTimeout(() => resolve(null), 2_000)
        }),
      ])
      if (code === null) await w.terminate()
    } catch {
      await w.terminate().catch(() => undefined)
    } finally {
      // worker 先退出（或 postMessage 抛错）时清掉 2s 兜底定时器——它是 ref 的：不清则每次 stop 留一个
      // ref 定时器，停机尾（事件循环排空）最多迟 2s（task-189）
      if (raceTimer !== undefined) clearTimeout(raceTimer)
    }
  }
  const spawn = (): Worker => {
    const w = new Worker(new URL('./worker-host.ts', import.meta.url), {
      workerData: { kind: WORKER_KIND, root, pageSize: opts?.pageSize, ioDelayMs: opts?.ioDelayMs ?? 0 } satisfies WorkerInput,
    })
    w.on('message', (msg: WorkerToMain) => {
      const p = pending.get(msg.id)
      if (p === undefined) return
      pending.delete(msg.id)
      if (msg.ok) p.resolve(msg.value)
      else p.reject(rehydratePlatformError(msg.error))
    })
    const onGone = (why: string): void => {
      if (worker !== w) return
      worker = undefined
      failAll(`平台 worker ${why}：调用结果不可确认`)
    }
    w.on('error', (err) => onGone(`异常（${err instanceof Error ? err.message : String(err)}）`))
    w.on('exit', (code) => onGone(`退出（code=${String(code)}）`))
    w.unref()
    worker = w
    return w
  }
  const call = async <T>(op: Op, args: unknown[]): Promise<T> => {
    if (disposed) throw new LocalPlatformError('STALL', 'platform-disposed', '平台 worker 已 dispose（停机后调用）')
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    const w = worker ?? spawn()
    w.ref()
    const id = nextId++
    const startedAt = performance.now() // task-212 观测：端口调用端到端耗时（含排队＋worker 内 IO），慢调用落 stderr
    try {
      // 在飞期间 worker 被 ref 住（无其它 ref 时进程不得在响应前退出）；settle 后由 finally 收口
      return (await new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject })
        w.postMessage({ kind: WORKER_KIND, id, op, args } satisfies MainToWorker)
      })) as T
    } finally {
      const elapsedMs = performance.now() - startedAt
      if (elapsedMs >= SLOW_CALL_LOG_MS) {
        console.error(
          `[localplatform] 慢端口调用 op=${op} elapsedMs=${String(Math.round(elapsedMs))}（在 worker 线程内执行，不卡主线程；docs/quality/event-loop-stall-bound.md §11）`,
        )
      }
      if (worker === w && pending.size === 0) {
        w.unref()
        idleTimer = setTimeout(() => {
          idleTimer = undefined
          void stopWorker()
        }, idleMs)
        idleTimer.unref?.()
      }
    }
  }

  return {
    issues: {
      list: (q) => call<IssueRecord[]>('issues.list', [q]),
      get: (id) => call<IssueRecord>('issues.get', [id]),
      create: (input) => call<IssueRecord>('issues.create', [input]),
      transition: (id, to) => call<IssueRecord>('issues.transition', [id, to]),
      setField: (id, field, value) => call<void>('issues.setField', [id, field, value]),
    },
    comments: {
      add: (id, body) => call<void>('comments.add', [id, body]),
      list: (id) => call<Comment[]>('comments.list', [id]),
    },
    fields: {
      schema: () => call<FieldSchema[]>('fields.schema', []),
      provision: (map) => call<void>('fields.provision', [map]),
    },
    kb: {
      upsert: (p, md) => call<void>('kb.upsert', [p, md]),
      search: (q) => call<KbHit[]>('kb.search', [q]),
      get: (p) => call<string>('kb.get', [p]),
    },
    activity: { since: (cursor) => call<ActivityPage>('activity.since', [cursor]) },
    links: {
      link: (a, b, type) => call<void>('links.link', [a, b, type]),
      children: (id) => call<TicketId[]>('links.children', [id]),
    },
    guards: {
      install: (company, rules) => call<void>('guards.install', [company, rules]),
      uninstall: (company) => call<void>('guards.uninstall', [company]),
      read: (company) => call<PlatformRole[]>('guards.read', [company]),
    },
    dispose: async () => {
      disposed = true
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      idleTimer = undefined
      await stopWorker()
    },
  }
}
