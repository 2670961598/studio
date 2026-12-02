/**
 * driver —— node:sqlite 打开边界（本包唯一的引擎触点）
 *
 * 探测结论（2026-10-16，v0.2 首刀前置探测，如实记录）：
 *   - 仓内登记选型「node:sqlite + drizzle migration」（docs/16-§二），骨架期 package.json
 *     预挂了 drizzle-orm ^0.44.0；实测 **drizzle-orm 稳定线（0.44.7 / 最新 0.45.4）不含
 *     node:sqlite 驱动**（tarball 无 node-sqlite/ 目录，仅 better-sqlite3/bun-sqlite/libsql 等）。
 *   - node:sqlite 驱动（drizzle-orm/node-sqlite + migrator）只存在于 **1.0.0-RC 线**
 *     （1.0.0-rc.4 tarball 实测含 node-sqlite/driver.js 与 migrator）；且 drizzle-kit 迁移
 *     工具对 node:sqlite 无驱动支持（drizzle-orm #5471），migration 反正要手写。
 *   - 结论：按任务预案走「不支持」分支——**纯 node:sqlite（DatabaseSync 原生 API）+
 *     手写薄 migration runner（migrations.ts，schema_version 表）**；drizzle 留待后续单
 *     （待其稳定线带 node-sqlite 驱动后再评估），drizzle-orm 依赖已从 package.json 移除。
 *
 * 风险与回退（docs/16-§六）：node:sqlite RC → better-sqlite3 一行切换。
 * **全部引擎调用收口在本文件 + 各模块经 Ledger.db 句柄使用 DatabaseSync 标准面**；
 * 换引擎时只改本文件的 open()，DDL/语句不感知（语句本身是标准 SQL）。
 *
 * PRAGMA 对齐（骨架 TODO「WAL、busy_timeout、PRAGMA 对齐」落地）：
 *   busy_timeout=5000ms（**必须最先**，见 openSqlite）｜ journal_mode=WAL（单写多读）｜
 *   synchronous=NORMAL（WAL 常规搭档）｜ foreign_keys=ON（v1 三表暂无 FK，先对齐开关不留暗默）。
 */
import { DatabaseSync } from 'node:sqlite'

/**
 * 打开（或创建）SQLite 台账库文件，并对齐 PRAGMA。
 * path 为文件路径（测试/演习一律真文件，不用 :memory:——重建演习要真文件）。
 *
 * `busy_timeout` 必须在 `journal_mode` 之前（task-205，docs/quality/event-loop-stall-bound.md §10）：
 * 新连接的 busy handler 缺省为 0，`PRAGMA journal_mode = WAL` 是**第一条触盘语句**（读库头判 WAL、必要时升
 * 独占锁转换）——若此刻另一连接正持独占库文件锁（如「末连接关闭时 checkpoint」窗口：兜底 worker 异步收口），
 * 旧序立即 `database is locked`（0ms，实测）；`busy_timeout` 是纯连接级设置不触盘，先设它即可让首条触盘语句
 * 等锁（实测 150ms 窗口 → 246ms 成功）。迁移在两者之后执行，顺序不变；被真卡住时仍 fail-closed（等满后抛错）。
 */
export function openSqlite(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  return db
}

/**
 * 只读打开既有台账库（D12；docs/80 §8.2）：
 *   - `readOnly:true`：文件不存在时**不建库**，SQLite 引擎拒绝一切写语句；
 *   - 只设连接级 `query_only=ON`（双保险，回读校验必须为 1）与 `busy_timeout`；
 *     **不**设 journal_mode / synchronous / foreign_keys——前两者会写库头，且只读分支
 *     不得改变库结构；
 *   - 不迁移、不建表、不清理 WAL：DDL 只归 daemon 的独占迁移窗口。
 *
 * 调用方（readonly.ts）负责缺库/版本偏移的分类与只读 face 封装；本函数只保证引擎级
 * 只读，失败即关闭句柄并抛出（不把半开句柄外泄）。
 */
export function openSqliteReadonly(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    const row = db.prepare('PRAGMA query_only').get() as { query_only?: unknown } | undefined
    if (row === undefined || Number(row.query_only) !== 1) {
      throw new Error('PRAGMA query_only 未生效（拒绝外发可写句柄）')
    }
  } catch (err) {
    try {
      db.close()
    } catch {
      // 关闭失败不覆盖原始错误（连接随进程退出回收）
    }
    throw err
  }
  return db
}
