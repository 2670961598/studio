/**
 * agy seatbelt 端子（sandbox-exec 包装）——照 KimiAdapter（task-104）现成机制，不新造机制；
 * 验收标准 / 备选方案 / 证据边界见 docs/quality/agy-seatbelt-terminal.md
 *
 * 分片理由（BC-S2 尺寸阈「先拆后加」，docs/20-§十五）：agy.ts 已在阈边。本件只放端子两件——
 * profile 落盘＋argv 包装的纯构造，与 profile 清理。写域 / 网域 / 落盘目录**全部来自 daemon
 * 传入的 SeatbeltPlan**（档位守门归 seatbelt.ts 的 resolveSeatbeltGrant，构造期已决）：本件
 * 不做档位判断、不扩写域（agy 运行面 HOME 写入不在写根内，未证面见文档 §四）、不读环境。
 * 与 kimi 端子的唯一差异＝渲染时固定传 `allowLocalBind: true`（agy 启动即起本地回环监听，
 * 缺 bind / inbound 放行起不来——真机实证见文档 §四-7）；kimi / dsh 不传，profile 零变。
 * sandbox-exec 路径写死在 seatbelt.ts（防 PATH 劫持）——本件不开注入口 / env 覆盖。
 * 只被 agy.ts 与测试直证引用（kimi-wire.ts 同例：不进 index.ts）。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildWorkerSeatbeltProfile, seatbeltArgv, seatbeltProfileFileName, type SeatbeltPlan } from './seatbelt.ts'

export interface AgySeatbeltInvocation {
  /** 包装后的 spawn argv：`/usr/bin/sandbox-exec -f <profilePath> -- <childArgv…>` */
  readonly argv: readonly string[]
  readonly profilePath: string
  readonly profileText: string
}

/**
 * 端子纯构造（含 profile 落盘）：launch 与测试共用，argv[0]=sandbox-exec。
 * 写域根=plan.writeRoots（read-only 恒空）；rpcEndpoints / outboundTcp 原样透传（照 kimi；
 * 缺省语义归 buildWorkerSeatbeltProfile——回环端点取渲染器缺省、远程出口缺省禁）；profile 落
 * `<workspace>/.seatbelt/`（plan.profileDir 可覆盖），文件名每 attempt 唯一（证据随单走）。
 * allowLocalBind 固定 true（端子内钉死、不进 SeatbeltPlan——不是派工授权面）：agy 需起本地
 * 回环监听；仅 localhost:* 回环、非对外监听，deny network* 基线与 outboundTcp 出口不变。
 * 渲染期拒收（如非回环 host 字面量）发生在落盘**之前**——不留半截 profile。
 */
export function agySeatbeltInvocation(
  plan: SeatbeltPlan,
  childArgv: readonly string[],
  workspace: string,
  ticket: string,
  attempt: number,
): AgySeatbeltInvocation {
  const profileText = buildWorkerSeatbeltProfile({
    writeRoots: plan.writeRoots,
    ...(plan.rpcEndpoints !== undefined ? { localRpcEndpoints: plan.rpcEndpoints } : {}),
    ...(plan.outboundTcp !== undefined ? { outboundTcp: plan.outboundTcp } : {}),
    allowLocalBind: true,
    label: `${ticket}/att${String(attempt)}`,
  })
  const profileDir = plan.profileDir ?? join(workspace, '.seatbelt')
  mkdirSync(profileDir, { recursive: true })
  const profilePath = join(profileDir, seatbeltProfileFileName())
  writeFileSync(profilePath, profileText, 'utf8')
  return { argv: seatbeltArgv(profilePath, childArgv), profilePath, profileText }
}

/** 清理目标：持有 profilePath 的伴生状态（agy.ts 的 SessionState 结构兼容——分片不反向依赖本体） */
export interface AgySeatbeltHolder {
  profilePath?: string | undefined
}

/**
 * profile 清理（流尾 / kill / spawn 失败三路共用）：profile 只在 spawn 时被 sandbox-exec 读一次，
 * 进程起后即无用途——删文件不设断言面；清理失败不掩盖主面（force：已删不报）。
 */
export function removeAgySeatbeltProfile(state: AgySeatbeltHolder): void {
  if (state.profilePath !== undefined) {
    try { rmSync(state.profilePath, { force: true }) } catch { /* 清理失败不掩盖主面 */ }
    state.profilePath = undefined
  }
}
