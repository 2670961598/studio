/**
 * engine/acceptance/identity —— 验收人身份归一与独立性判定（pure；task-202 D0）
 *
 * 来源：`merge/push-gate.ts` R7 内联体**原样抽出**（personId / login / 唯一 name / aliases /
 * 大小写 / `@` 前缀归并＋匿名/系统主体词表），供 merge push 闸（ARCH-02 R7）与 CLOSE 验收闸
 * （task-39）共用——判定逻辑唯一实现，两面不复制（task-202 评审 F1(a)：独立性只在 push 闸有，
 * `evaluateCloseAcceptance` 只判 status∈PASSING，不判 by）。
 *
 * 语义冻结（按 push-gate 现语义；CLOSE 闸与 R7 同口径——task-202 r2 §4.1「同一 pure 函数、无独立
 * 影子挂点」：两闸判定须逐元一致，本件不收紧不放宽）：
 *   - 匿名/系统主体：`isNamedHumanActor`＝trim＋小写后不在 ANONYMOUS_ACTORS 且非空；
 *   - 同一人：`isSamePersonActor`＝归一化（trim／去 `@` 前缀／小写）串相等，或经名册把
 *     id／login／name／aliases 归并到同一底层人；任一侧空＝不是同一人；无名册＝只比归一化串；
 *   - 独立性：`judgeVerifierIndependence`＝先匿名（含空）后同一人（对全部交付者候选）。
 *
 * 纪律：零 IO、零时钟、零引擎状态；不改契约/schema/事件词。
 */
const ANONYMOUS_ACTORS: ReadonlySet<string> = new Set([
  'daemon',
  'system',
  'unknown',
  'anonymous',
  'auto',
  'bot',
  '*',
])

/** 具名（非匿名/系统主体、非空）判定——R7 白名单/跳过主体与验收人共用同一词表 */
export function isNamedHumanActor(actor: string): boolean {
  const trimmed = actor.trim()
  return trimmed !== '' && !ANONYMOUS_ACTORS.has(trimmed.toLowerCase())
}

/** 人员身份最小投影（PersonRef 结构子集 + 可选别名，供同一人判定） */
export interface PersonIdentityRef {
  readonly id: string
  readonly login?: string | undefined
  readonly name?: string | undefined
  readonly aliases?: readonly string[] | undefined
}

function normalizeIdentityToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase()
}

function identityTokensOf(person: PersonIdentityRef): Set<string> {
  const tokens = new Set<string>()
  const add = (value: string | undefined): void => {
    if (value === undefined) return
    const norm = normalizeIdentityToken(value)
    if (norm !== '') tokens.add(norm)
  }
  add(person.id)
  add(person.login)
  add(person.name)
  if (person.aliases !== undefined) {
    for (const alias of person.aliases) add(alias)
  }
  return tokens
}

function resolvePersonIdentity(actor: string, people: readonly PersonIdentityRef[]): PersonIdentityRef | undefined {
  const norm = normalizeIdentityToken(actor)
  if (norm === '') return undefined
  const byIdOrLogin = people.find(
    (p) => normalizeIdentityToken(p.id) === norm || (p.login !== undefined && normalizeIdentityToken(p.login) === norm),
  )
  if (byIdOrLogin !== undefined) return byIdOrLogin
  const byAlias = people.find((p) => p.aliases?.some((a) => normalizeIdentityToken(a) === norm) === true)
  if (byAlias !== undefined) return byAlias
  const byName = people.filter((p) => p.name !== undefined && normalizeIdentityToken(p.name) === norm)
  return byName.length === 1 ? byName[0] : undefined
}

/** 同一人判定：personId / login / aliases / 唯一 name 归一化归并为同一底层人（防 login 别名自验绕过） */
export function isSamePersonActor(a: string, b: string, people?: readonly PersonIdentityRef[]): boolean {
  const na = normalizeIdentityToken(a)
  const nb = normalizeIdentityToken(b)
  if (na === '' || nb === '') return false
  if (na === nb) return true
  if (people === undefined || people.length === 0) return false
  const pa = resolvePersonIdentity(a, people)
  const pb = resolvePersonIdentity(b, people)
  if (pa !== undefined && pb !== undefined) {
    return normalizeIdentityToken(pa.id) === normalizeIdentityToken(pb.id)
  }
  if (pa !== undefined && identityTokensOf(pa).has(nb)) return true
  if (pb !== undefined && identityTokensOf(pb).has(na)) return true
  return false
}

export type VerifierIndependence =
  | { readonly ok: true; readonly by: string }
  | { readonly ok: false; readonly code: 'anonymous-verifier'; readonly by: string }
  | { readonly ok: false; readonly code: 'self-approved'; readonly by: string; readonly deliverer: string }

/**
 * 验收人独立性判定（CLOSE 闸与 R7 push 闸同一口径）：先匿名（含空串），后同一人（逐个交付者候选）。
 * `by`＝台账 note `by=` 原串（自报，**不信任其形态**——本函数内 trim 后才判）；返回的 `by` 已 trim。
 * 交付者候选为空＝交付者不可判：只余匿名/具名判定（同 R7「deliverer 为空」语义，不另行放水）。
 */
export function judgeVerifierIndependence(input: {
  readonly by: string
  readonly deliverers: readonly string[]
  readonly people?: readonly PersonIdentityRef[] | undefined
}): VerifierIndependence {
  const by = input.by.trim()
  if (!isNamedHumanActor(by)) return { ok: false, code: 'anonymous-verifier', by }
  for (const deliverer of input.deliverers) {
    if (isSamePersonActor(by, deliverer, input.people)) {
      return { ok: false, code: 'self-approved', by, deliverer: deliverer.trim() }
    }
  }
  return { ok: true, by }
}
