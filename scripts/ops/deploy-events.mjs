/**
 * deploy-events —— 部署事件流（deploy.log）面（LOCAL-2406 方案 A；deploy.mjs 拆件）
 *
 * 职责：日志路径解析、默认开启/`--log none` 关闭、channel-reopened 声明、JSONL 追加、
 * 写失败可见（stderr + info）与 lastEvent 读取。只依赖 Node 标准库，不碰 state/守护核。
 *
 * 口径（docs/quality/deploy-dual-channel.md；2406 spec §4.2–§4.9）：
 *   - 省略 --log → <部署树>.deploy.log（与 <部署树>.deploy-state.json 同级、部署树外）；显式 --log none 关闭；
 *   - 旧日志不迁移/不回填；新文件首行写 channel-reopened 声明（非补录）；
 *   - 写失败不改变部署结果，但 stderr 必须可见，调用方 payload 带 log:{path,error}。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const OLD_LOG_REL = ['Library', 'Logs', 'studio-next', 'deploy.log']

/** 旧宿主 deploy.log 只读路径（仅用于 channel-reopened 声明哈希；不迁移/不回填） */
function legacyDeployLogPath() {
  const home = process.env.HOME
  return home === undefined || home === '' ? null : path.join(home, ...OLD_LOG_REL)
}

function legacyLogSha256() {
  const file = legacyDeployLogPath()
  if (file === null || !existsSync(file)) return null
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

/** 解析本次运行日志路径：缺省 <部署树>.deploy.log；`none`=关闭；显式路径兼容（相对 cwd 解析） */
export function logPathOf(opts, deploy) {
  if (typeof opts.log === 'string') {
    const raw = opts.log.trim()
    if (raw === 'none') return null
    if (raw !== '') return path.resolve(raw)
  }
  return `${deploy}.deploy.log`
}

/**
 * 创建本次部署的事件流写入器。append 永不抛出（写失败记入 error 并打印 stderr）；
 * info() 返回 `{path,error}` 供 --json payload 透出。
 */
export function createDeployLog(logPath, { stderr = process.stderr, now = () => new Date().toISOString() } = {}) {
  const pathName = typeof logPath === 'string' && logPath !== '' ? logPath : null
  let error = null
  let opened = false

  function append(entry) {
    if (pathName === null) return false
    try {
      mkdirSync(path.dirname(pathName), { recursive: true })
      let prefix = ''
      if (!opened) {
        opened = true
        if (!existsSync(pathName)) {
          const declaration = {
            ts: now(),
            event: 'channel-reopened',
            previousLog: legacyDeployLogPath(),
            previousLogSha256: legacyLogSha256(),
            note: '停更期 28 次部署未入流（reflog 推导；本行为声明，非补录）',
          }
          prefix = `${JSON.stringify(declaration)}\n`
        }
      }
      appendFileSync(pathName, `${prefix}${JSON.stringify({ ts: now(), ...entry })}\n`, 'utf8')
      return true
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      error = reason
      stderr.write(`[deploy:log] 写失败 ${pathName}：${reason}\n`)
      return false
    }
  }

  return { path: pathName, append, info: () => ({ path: pathName, error }) }
}

/** 读取日志末条事件（缺失/空/坏行=null；供 status 读取入口，不抛） */
export function readLastLogEvent(logPath) {
  if (typeof logPath !== 'string' || logPath === '' || !existsSync(logPath)) return null
  try {
    const lines = readFileSync(logPath, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i])
        if (parsed !== null && typeof parsed === 'object') return parsed
      } catch {
        // 跳过坏行，继续向前找
      }
    }
  } catch {
    // 读失败按缺失处理（status 只读观测，不因日志坏而失败）
  }
  return null
}

/** status 用 log 摘要：`{path,lastEvent:{event,ts,targetCommit,pid}}`（无日志时 lastEvent=null） */
export function readLogSummary(logPath) {
  const last = logPath === null ? null : readLastLogEvent(logPath)
  const lastEvent =
    last === null
      ? null
      : {
          event: last.event ?? null,
          ts: last.ts ?? null,
          targetCommit: last.targetCommit ?? null,
          pid: last.health?.pid ?? last.pid ?? null,
        }
  return { path: logPath, lastEvent }
}
