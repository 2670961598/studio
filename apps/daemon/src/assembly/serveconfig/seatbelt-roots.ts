/**
 * serveconfig/seatbelt-roots —— 787 seatbelt 写根围栏（canonical／公司布局探测／白名单校验／拒启报文）
 *
 * 依据（实现单引用）：
 *   - docs/20-§十五.三（BC-S2 600 行阈「先拆后加」）／docs/91-§2（撞阈一律拆件：只搬不改、导出面零漂移）；
 *   - docs/quality/agy-seatbelt-terminal.md §四-2（agy 运行面写根 `~/.gemini` 纳入 worker 数据根白名单，2026-12-09）。
 *
 * 来源＝原 assembly/serve/config.ts「787 F1/F2」整段**原样搬出**（studio-dev-567 config-types 拆件同例）：
 * config.ts 原恰 600 行零余量，加 agy 写根前先拆；config.ts 保留 re-export，既有导入路径零改行
 * （daemon 启动面、test/v2/serve/seatbelt-company-roots.test.ts、scripts/ops/multicompany-check 同源取用）。
 *
 * 边界：零业务 IO——文件系统只读探测（existsSync/realpathSync，仅用于 canonical 与布局探测）；
 * 唯一进程面＝env `KIMI_CODE_HOME` 读取（路径，非秘密）。
 */

import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { SeatbeltGrant } from '@studio-next/adapters'

/**
 * 787 F1/F2：seatbelt 写根 canonical 化与白名单校验（**唯一源**）。
 *
 * - canonical：绝对路径先 resolve；对「最长已存在前缀」做 realpathSync，再拼回不存在后缀
 *   （父目录 symlink 也能识破）；macOS 大小写不敏感按 lower 比较，防 case 绕过；
 * - 允许根（canonical 后 isUnder）：
 *     1) `<CROOT>/.AIWS` 子树；2) `<companyDir>/workspaces` 子树；
 *     3) 基础设施与 worker 数据根：`~/.dsh`、`~/.kimi-code`（`KIMI_CODE_HOME` 优先）、`~/.gemini`（agy 运行面写根，
 *        2026-12-09 纳入——安全边界见 workerDataRoots）、`/private/tmp`、`/tmp`、`/private/var/folders`、`/var/folders`；
 * - 其余：公司根内→`not-whitelisted`（如 company/docs/.AIWS、x/workspaces/y）；
 *   公司根外但 workroot 内→`cross-company`（全局 .AIWS/兄弟公司）；再外→`not-whitelisted`。
 * 失败原因带 raw+canonical（错误/报告可用），供 daemon 启动与 multicompany-check 同源消费。
 */
export type SeatbeltWriteRootViolation = { raw: string; canonical: string; reason: 'not-absolute' | 'cross-company' | 'not-whitelisted' }

/** 归一化比较 key：macOS 默认大小写不敏感（防 case 绕过） */
function pathKey(p: string): string {
  return process.platform === 'darwin' ? p.toLowerCase() : p
}
function isUnderKey(target: string, base: string): boolean {
  const t = pathKey(target)
  const b = pathKey(base)
  return t === b || t.startsWith(`${b}${path.sep}`)
}
/** 绝对路径 canonical：最长存在前缀 realpath + 剩余 suffix（不存在也可安全判定） */
export function canonicalizeSeatbeltWriteRoot(raw: string): string {
  const abs = path.resolve(String(raw))
  let probe = abs
  const suffix: string[] = []
  while (!existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    suffix.unshift(path.basename(probe))
    probe = parent
  }
  let base = probe
  try {
    base = realpathSync(probe)
  } catch {
    base = probe
  }
  return path.resolve(base, ...suffix)
}
/** 公司目录布局（787 v4）：嵌套=companyDir 的父目录是公司根；扁平=companyDir 本身就是公司根（profit） */
export type CompanyLayout = 'nested' | 'flat'
export interface CompanyRoots {
  layout: CompanyLayout
  /** 公司根（.AIWS 的父；嵌套=dirname(companyDir)，扁平=companyDir） */
  companyRoot: string
  /** 公司的父目录（cross-company 判定用） */
  workRoot: string
}
/**
 * 布局解析（唯一源；自动探测基于 daemon.yaml 位置）：
 *   - 嵌套：`dirname(companyDir)/daemon.yaml` 存在 → companyRoot=dirname(companyDir)，workRoot=dirname(companyRoot)；
 *   - 扁平：`companyDir/daemon.yaml` 存在且父目录无 daemon.yaml（profit）→ companyRoot=companyDir，workRoot=dirname(companyRoot)；
 *   - 探测不到（单测 synthetic 路径/未落盘）→ 默认嵌套（保持既有语义；生产文件存在时自动正确）。
 *   这样扁平布局的 `<companyDir>/.AIWS` 是公司局部，而 `<WORKROOT>/.AIWS`（dirname(companyDir)/.AIWS）落在 workRoot 下→cross-company 拒。
 */
export function detectCompanyLayout(companyDir: string, layoutOverride?: CompanyLayout): CompanyRoots {
  const companyDirCanonical = canonicalizeSeatbeltWriteRoot(companyDir)
  let layout: CompanyLayout
  if (layoutOverride !== undefined) layout = layoutOverride
  else {
    const nestedMarker = path.join(path.dirname(companyDirCanonical), 'daemon.yaml')
    const flatMarker = path.join(companyDirCanonical, 'daemon.yaml')
    if (!existsSync(nestedMarker) && existsSync(flatMarker)) layout = 'flat'
    else layout = 'nested'
  }
  const companyRoot = layout === 'flat' ? companyDirCanonical : path.dirname(companyDirCanonical)
  return { layout, companyRoot, workRoot: path.dirname(companyRoot) }
}
/**
 * worker 数据根白名单（封闭清单；逐根 canonical 后参与 787 白名单比对）：
 *   - `~/.dsh`：dsh 会话/配置；
 *   - KimiCode 数据根：`KIMI_CODE_HOME`（绝对路径）优先，否则 `~/.kimi-code`；
 *   - `~/.gemini`：agy 运行面（`antigravity-cli/` 登录态、会话、摘要；2026-12-09 制作人指示纳入，
 *     docs/quality/agy-seatbelt-terminal.md §四-2）。
 *
 * 安全边界（787 P0 不变）：放行的只是「**本用户**各执行体自家数据根」——允许 worker 在 seatbelt 下写
 * 用户 agy 登录态/缓存正是本单目的；但白名单只管「daemon.yaml 能不能配」，实际写域仍须 `seatbeltWriteRoots`
 * 显式列根＋`seatbeltAuthorization` 留痕（不自动加根）。**不得泛化**到 `~` 根或其它 ad-hoc 目录：
 * `~/`、`~/.gemini-*` 同级名、随机目录、兄弟公司内同名 `.gemini` 一律拒（seatbelt-company-roots.test.ts 直证）。
 *
 * agy **不设 env 口**（对比 Kimi 的 `KIMI_CODE_HOME`）：agy 是否读 home 覆盖 env **未证**（仓内零依据；且 agy
 * 子进程 env 是封闭允许集——`filterAgyEnv` 之外的宿主键不透传、注入通道枚举外键拒收），加 `AGY_HOME` 即伪配置，
 * 故固定 HOME 下。回滚＝删去下方 `~/.gemini` 一行（已配该根的 daemon.yaml 随即 not-whitelisted 拒启，须同步摘根）。
 */
function workerDataRoots(): string[] {
  const roots = [canonicalizeSeatbeltWriteRoot(path.join(homedir(), '.dsh'))]
  const kimiHome = process.env['KIMI_CODE_HOME']
  const kimiRoot = kimiHome !== undefined && kimiHome.trim() !== '' && path.isAbsolute(kimiHome)
    ? kimiHome
    : path.join(homedir(), '.kimi-code')
  roots.push(canonicalizeSeatbeltWriteRoot(kimiRoot))
  roots.push(canonicalizeSeatbeltWriteRoot(path.join(homedir(), '.gemini'))) // agy 运行面写根（见上）
  return roots
}
/** 允许根全集＝公司局部两根＋worker 数据根（workerDataRoots；安全边界见其注释）＋基础设施 tmp/folders */
function seatbeltAllowedRoots(companyDir: string, companyRoot: string): string[] {
  const companyDirCanonical = canonicalizeSeatbeltWriteRoot(companyDir)
  return [
    path.join(companyRoot, '.AIWS'),
    path.join(companyDirCanonical, 'workspaces'),
    ...workerDataRoots(),
    canonicalizeSeatbeltWriteRoot('/private/tmp'),
    canonicalizeSeatbeltWriteRoot('/tmp'),
    canonicalizeSeatbeltWriteRoot('/private/var/folders'),
    canonicalizeSeatbeltWriteRoot('/var/folders'),
  ]
}
export function checkCompanySeatbeltWriteRoots(
  seatbelt: SeatbeltGrant | undefined,
  companyDir: string | undefined,
  /** 测试/诊断面：强制布局；生产=auto 探测 */
  layoutOverride?: CompanyLayout,
): SeatbeltWriteRootViolation[] {
  if (seatbelt === undefined || companyDir === undefined || companyDir === '') return []
  const { companyRoot, workRoot } = detectCompanyLayout(companyDir, layoutOverride)
  const allowed = seatbeltAllowedRoots(companyDir, companyRoot)
  const violations: SeatbeltWriteRootViolation[] = []
  for (const raw of seatbelt.writeRoots ?? []) {
    const text = String(raw)
    if (!path.isAbsolute(text)) {
      violations.push({ raw: text, canonical: text, reason: 'not-absolute' })
      continue
    }
    const canonical = canonicalizeSeatbeltWriteRoot(text)
    // cross-company 判定先于基础设施白名单：workRoot 内的"全局 .AIWS/兄弟公司"即使恰好落在
    // /private/tmp 等基础设施路径（开发/测试布局）也必须拒——生产 workRoot=/Volumes/... 不受影响。
    if (isUnderKey(canonical, workRoot) && !isUnderKey(canonical, companyRoot)) {
      violations.push({ raw: text, canonical, reason: 'cross-company' })
      continue
    }
    if (allowed.some((base) => isUnderKey(canonical, base))) continue
    if (isUnderKey(canonical, companyRoot)) {
      violations.push({ raw: text, canonical, reason: 'not-whitelisted' })
      continue
    }
    violations.push({ raw: text, canonical, reason: 'not-whitelisted' })
  }
  return violations
}
function seatbeltViolationMessage(v: SeatbeltWriteRootViolation): string {
  if (v.reason === 'not-absolute') return `daemon.yaml：seatbeltWriteRoots「${v.raw}」须为绝对路径且经 canonical 校验（787 fail-closed）`
  if (v.reason === 'cross-company') {
    return `daemon.yaml：seatbeltWriteRoots「${v.raw}」（realpath=${v.canonical}）越出本公司根（787 P0：禁止写全局 <WORKROOT>/.AIWS/兄弟公司；嵌套布局改为 <CROOT>/.AIWS，扁平布局改为 <companyDir>/.AIWS）`
  }
  return `daemon.yaml：seatbeltWriteRoots「${v.raw}」（realpath=${v.canonical}）不在允许根白名单（787：只允许嵌套布局 <CROOT>/.AIWS 或扁平布局 <companyDir>/.AIWS 的子树、<companyDir>/workspaces，及 worker 数据根 ~/.dsh、~/.kimi-code（KIMI_CODE_HOME 优先）、~/.gemini（agy）、/private/tmp、/private/var/folders）`
}
/** 兼容旧调用面：失败抛第一条（含 raw/realpath）；校验**唯一实现**=checkCompanySeatbeltWriteRoots */
export function validateCompanySeatbeltWriteRoots(seatbelt: SeatbeltGrant | undefined, companyDir: string | undefined): void {
  const violations = checkCompanySeatbeltWriteRoots(seatbelt, companyDir)
  const first = violations[0]
  if (first !== undefined) throw new Error(seatbeltViolationMessage(first))
}
