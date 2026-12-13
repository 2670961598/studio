/**
 * agent.yaml patches 的家族专属消费（agentconfig.ts 分片；BC-S2 尺寸阈「先拆后加」，docs/20-§十五）
 *
 * generic 层「patches 透传不解释」维持：本文件是家族专属消费（cmd 同位先例），其余家不读 patches。
 * 自 agentconfig.ts **原样迁出** dshModelFromPatches（studio-dev-168；逐字不变）＋ task-140 新增
 * agy 家 agyOptionsFromPatches；agentconfig.ts 保留 re-export——既有引用路径零变
 * （apps/daemon engine/tier/model-tier.ts 经包 index；adapters/test/agentconfig.test.ts 相对路径）。
 */
import { configInvalid } from '@studio-next/contract'
import { assertAgyInjectKeys } from './agy-argv.ts'
import type { AgyAdapterOptions } from './agy.ts'

/**
 * agy 家 patches 消费（家族专属，dshModelFromPatches 同位先例；generic 层仍透传不解释）：
 *   - `model`：字符串（非空、不含换行）→ AgyAdapter --model 与 ResultStats.model
 *     （实测可用自然语言串，如 "Gemini 4 Neon (High)"）
 *   - `print-timeout-sec`：正整数 → --print-timeout + 适配器 watchdog（agy.ts 头注）；单位按秒
 *     是**未证假设**（CLI 侧单位未实测，见 docs/quality/agy-adapter.md §八）——只收整数秒，
 *     不收时长串/小数（形状坏即 CONFIG_INVALID，不静默不猜）
 *   - `proxy-env`：引号包裹的 JSON 对象字符串 → AgyAdapterOptions.proxyEnv（代理钉扎位；沙箱内宿主
 *     env 不一定带代理键，故给配置面）。键只收代理四键的大小写两形（枚举单一源=agy-argv.ts
 *     assertAgyInjectKeys：`Https_Proxy` 混合大小写、HOME／凭据键一律拒）；HTTPS_PROXY／HTTP_PROXY／
 *     ALL_PROXY 的值须为**不带口令**的 http(s) URL（`scheme://host[:port]`，不带路径/查询/片段），
 *     NO_PROXY 的值是逗号分隔主机列表（非 URL）。报文只带键名不带值。用法示例见
 *     docs/quality/agy-adapter.md §七。
 * 三键缺=undefined（如实缺席）；键在而形状坏 → CONFIG_INVALID。
 */
export function agyOptionsFromPatches(patches: Readonly<Record<string, unknown>> | undefined): AgyAdapterOptions {
  if (patches === undefined) return {}
  const opts: { model?: string; printTimeoutSec?: number; proxyEnv?: Readonly<Record<string, string>> } = {}
  if (Object.hasOwn(patches, 'model')) {
    const model = patches['model']
    if (typeof model !== 'string' || model.trim() === '' || /[\r\n]/.test(model)) {
      configInvalid(
        'agentconfig/agy-patch-shape',
        `agy patches.model 形状坏（期望非空单行 string，收到 ${JSON.stringify(model)}）——不静默不猜（task-140）`,
      )
    }
    opts.model = model
  }
  if (Object.hasOwn(patches, 'print-timeout-sec')) {
    const sec = patches['print-timeout-sec']
    if (typeof sec !== 'number' || !Number.isInteger(sec) || sec <= 0) {
      configInvalid(
        'agentconfig/agy-patch-shape',
        `agy patches.print-timeout-sec 形状坏（期望正整数秒，收到 ${JSON.stringify(sec)}）——不静默不猜（task-140）`,
      )
    }
    opts.printTimeoutSec = sec
  }
  if (Object.hasOwn(patches, 'proxy-env')) {
    opts.proxyEnv = agyProxyEnvFromPatch(patches['proxy-env'])
  }
  return opts
}

/** 空白或控制字符（含 tab/换行/DEL）——代理值一律不得含（先于 URL 解析查：WHATWG 解析会静默剥离 tab/换行） */
const AGY_PROXY_VALUE_FORBIDDEN = /[\s\x00-\x1f\x7f]/

/**
 * `proxy-env` patch 解析（fail-closed；报文只带键名不带值——代理 URL 可内嵌口令）：
 * 非 string／非 JSON／非对象／空对象／键在枚举外／值非 string／值形状坏 → CONFIG_INVALID。
 * 键闸先于值闸（`{"HOME":…}` 报「宿主专属键」而非「值不是 URL」）。
 */
function agyProxyEnvFromPatch(raw: unknown): Readonly<Record<string, string>> {
  const bad: (why: string) => never = (why) =>
    configInvalid('agentconfig/agy-patch-shape', `agy patches.proxy-env ${why}——形状见 docs/quality/agy-adapter.md §七`)
  if (typeof raw !== 'string') {
    bad(`须为引号包裹的 JSON 对象字符串（收到 ${raw === null ? 'null' : typeof raw}）`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    bad('不是合法 JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    bad('须为 JSON 对象（非数组／非标量／非 null）')
  }
  const record = parsed as Record<string, unknown>
  const entries = Object.entries(record)
  if (entries.length === 0) bad('是空对象——不写即如实缺席，写了须至少一键')
  assertAgyInjectKeys('proxyEnv', Object.fromEntries(entries.map(([key]) => [key, '']))) // 只看键：封闭枚举单一源
  const proxyEnv: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (typeof value !== 'string') {
      bad(`键 ${JSON.stringify(key)} 的值须为字符串（实得 ${value === null ? 'null' : typeof value}）`)
    }
    if (key.toLowerCase() === 'no_proxy') assertAgyNoProxyValue(key, value)
    else assertAgyProxyUrlValue(key, value)
    proxyEnv[key] = value
  }
  return proxyEnv
}

function assertAgyProxyUrlValue(key: string, value: string): void {
  const bad: (why: string) => never = (why) =>
    configInvalid('agentconfig/agy-patch-shape', `agy patches.proxy-env 键 ${JSON.stringify(key)} ${why}（报文不带值）`)
  if (AGY_PROXY_VALUE_FORBIDDEN.test(value)) bad('的值须为无空白的 http(s) 代理 URL')
  let url: URL | undefined
  try {
    url = new URL(value)
  } catch {
    url = undefined // 落下方 undefined 判（不靠异常分支收窄）
  }
  if (url === undefined) bad('的值不是合法 URL')
  if (url.protocol !== 'http:' && url.protocol !== 'https:') bad('的值须为 http(s) URL（socks5 等协议不收）')
  if (url.hostname === '') bad('的值缺主机')
  if (url.username !== '' || url.password !== '') bad('的值不得内嵌口令（agent.yaml 不存凭据）')
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') bad('的值只收 scheme://host[:port]（不带路径／查询／片段）')
}

function assertAgyNoProxyValue(key: string, value: string): void {
  const bad: (why: string) => never = (why) =>
    configInvalid('agentconfig/agy-patch-shape', `agy patches.proxy-env 键 ${JSON.stringify(key)} ${why}（报文不带值）`)
  if (AGY_PROXY_VALUE_FORBIDDEN.test(value)) bad('的值须为无空白的逗号分隔主机列表')
  if (value.includes('://')) bad('的值不得写成 URL（NO_PROXY 是直连主机列表，不是代理地址）')
  if (!value.split(',').every((host) => host !== '')) bad('的主机列表含空条目')
}

/**
 * dsh 家 patches['agent-default-model'] 声明解析（132-§6.1 单A·C3）：dsh 无 `--model` 旗标，
 * 模型=profile 插件配置（provider+model）——daemon 直读机器全局态与 per-company 隔离相抵，
 * agent.yaml patches 段是部署对该 patch 的**声明镜像**（非新增第三事实源）。形状照录
 * `{config: {provider, model}}`（两非空串且不含 `/`）；缺键=undefined（如实缺席），键在而
 * 形状坏 → CONFIG_INVALID（不静默不猜）。generic 层「patches 透传不解释」维持：本解析是 dsh
 * 家族专属消费（cmd 同位先例），其余家不读 patches。
 */
export function dshModelFromPatches(patches: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (patches === undefined || !Object.hasOwn(patches, 'agent-default-model')) return undefined
  const entry = patches['agent-default-model']
  const detail = (why: string): never =>
    configInvalid(
      'agentconfig/dsh-model-patch',
      `executors.dsh.patches['agent-default-model'] ${why}——形状须为 {config: {provider, model}}（profile patch 条目的声明镜像，132-§6.1 单A）`,
    )
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    detail(`形状不合（收到 ${Array.isArray(entry) ? '数组' : typeof entry}）`)
  }
  const config = (entry as Record<string, unknown>)['config']
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    detail('缺 config 映射段')
  }
  const c = config as Record<string, unknown>
  const provider = c['provider']
  const model = c['model']
  if (typeof provider !== 'string' || provider === '') detail('config.provider 须为非空字符串')
  if (typeof model !== 'string' || model === '') detail('config.model 须为非空字符串')
  const p = provider as string
  const m = model as string
  if (p.includes('/') || m.includes('/')) {
    detail(`provider/model 不得含 '/'（归一形 ${JSON.stringify(`${p}/${m}`)} 有歧义）`)
  }
  return `${p}/${m}`
}
