#!/usr/bin/env node
/**
 * fake-sandbox-exec —— sandbox-exec 的直通假件（agy seatbelt 端子的包线生命周期夹具；
 * docs/quality/agy-seatbelt-terminal.md §五）
 *
 * 只在 agy-seatbelt-wrap.test.ts 内经 vi.mock 把 seatbeltArgv 返回数组的 argv[0] 从
 * /usr/bin/sandbox-exec 换成本文件（其余位原样）——真实二进制路径写死、无注入口，测试不另开旁门。
 * 真实二进制的用例在 agy-seatbelt.test.ts（零 mock）。为什么需要本件：施工/测试会话常自身
 * 在 seatbelt 内（嵌套 apply EPERM → exit 71），真实包线的子进程根本起不来——本件证的是
 * 「包装后适配器生命周期不漂移」，不证内核面拦截（拦截面归真实二进制用例与 PRB-04）。
 *
 * 行为：
 *   - 核对 argv 形状 `-f <profile> -- <child argv…>`（形状不符 exit 64 明报，不静默放行）
 *   - 落盘 sandbox-exec-fake-report.json（cwd）：{ pid, argv（收到的全部参数）, profilePath,
 *     profileText（拉起子进程前的 profile 全文快照——证明子进程起时 profile 已在盘上、路径一致）,
 *     childPid }
 *   - 原样拉起子进程（stdio / cwd / env 继承），随子进程退出码退出；子进程拉不起 → exit 127
 *   - 吞 SIGTERM/SIGINT：真 sandbox-exec 应用 profile 后 exec 成目标进程（无独立包装进程），
 *     信号直达 agy——本件不替子进程响应信号，kill 升级链（TERM→宽限→KILL 整组）照常可证
 */
import { spawn } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
if (argv.length < 4 || argv[0] !== '-f' || argv[2] !== '--' || argv[1] === '') {
  process.stderr.write(`fake-sandbox-exec: argv 形状不符（期望 -f <profile> -- <child…>）：${JSON.stringify(argv)}\n`)
  process.exit(64)
}
const profilePath = argv[1]
const childArgv = argv.slice(3)

process.on('SIGTERM', () => undefined) // 吞 TERM：升级链由适配器的宽限后 KILL 收口
process.on('SIGINT', () => undefined)

let profileText = null
try {
  profileText = readFileSync(profilePath, 'utf8')
} catch {
  profileText = null // profile 读不到如实记 null（断言面自会红）
}

const child = spawn(childArgv[0], childArgv.slice(1), { stdio: 'inherit', env: process.env })
try {
  writeFileSync(
    join(process.cwd(), 'sandbox-exec-fake-report.json'),
    `${JSON.stringify({ pid: process.pid, argv, profilePath, profileText, childPid: child.pid })}\n`,
  )
} catch {
  // 报告是断言面非主面：写不进不掩盖子进程行为
}
child.on('error', (e) => {
  process.stderr.write(`fake-sandbox-exec: 子进程拉起失败：${e.message}\n`)
  process.exit(127)
})
child.on('close', (code, signal) => {
  if (code !== null) process.exit(code)
  process.exit(signal !== null && signal in osConstants.signals ? 128 + osConstants.signals[signal] : 1)
})
