/**
 * control/proposal-import 审批密钥装载与组合根接线测试（MF-2）
 *
 * 覆盖：配置键解析；默认关零副作用（不读文件/不打日志）；开启但未注入/文件缺失/格式坏/
 * 权限过宽/符号链接 -> CONFIG_INVALID 拒启（fail-closed）；合法文件/注入密钥装载；
 * env 文件引用覆盖配置键；错误与日志不含密钥实体。文件路径运行时拼接（tmpdir）。
 */
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FlowPlatform } from '@studio-next/contract'
import type { Ledger } from '@studio-next/store'
import { parseDaemonConfig } from '../../../src/assembly/serve/config.ts'
import {
  APPROVAL_KEYS_SCHEMA_VERSION,
  PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV,
  parseProposalApprovalKeysDocument,
  resolveProposalImportApprovalKeys,
  wireProposalImportFromServe,
  type ProposalApprovalKey,
} from '../../../src/control/proposal-import/index.ts'

const KEY_ID = 'k-0123456789abcdef'
const SECRET = 's'.repeat(32)
const ACTOR = 'PRODUCER-0'
const VALID_KEY: ProposalApprovalKey = { keyId: KEY_ID, secret: SECRET, actor: ACTOR, role: 'producer' }

const DIRS: string[] = []
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proposal-import-wiring-'))
  DIRS.push(dir)
  return dir
}

function writeKeysFile(dir: string, content: string, mode = 0o600): string {
  const file = path.join(dir, 'approval-keys.json')
  writeFileSync(file, content, { mode })
  chmodSync(file, mode)
  return file
}

function keysJson(keys: unknown[] = [VALID_KEY]): string {
  return JSON.stringify({ schema_version: APPROVAL_KEYS_SCHEMA_VERSION, keys })
}

function enabledConfig(rootDir: string, extra: string[] = []) {
  return parseDaemonConfig([
    'company: demo',
    `companyDir: ${JSON.stringify(path.join(rootDir, 'company'))}`,
    `rootDir: ${JSON.stringify(rootDir)}`,
    'proposalProgram.enabled: true',
    'proposalProgram.l2: true',
    'proposal.import.enabled: true',
    'proposalAutoCreate: false',
    ...extra,
  ].join('\n'))
}

function wire(config: ReturnType<typeof parseDaemonConfig>, over: {
  env?: Record<string, string | undefined>
  approvalKeys?: readonly ProposalApprovalKey[]
} = {}) {
  const logs: string[] = []
  const face = wireProposalImportFromServe({
    config,
    ledger: {} as Ledger,
    platform: {} as FlowPlatform,
    clock: () => 0,
    makeId: () => '01J00000000000000000000000',
    log: (line) => logs.push(line),
    people: () => [{ id: ACTOR }],
    auditActor: ACTOR,
    auditDeptFallback: 'HQ',
    ...(over.env !== undefined ? { env: over.env } : {}),
    ...(over.approvalKeys !== undefined ? { approvalKeys: over.approvalKeys } : {}),
  })
  return { face, logs }
}

describe('L2 审批密钥配置键与默认关无副作用', () => {
  it('config-types 缺省无 approvalKeysFile；配置键可解析且空白路径拒启', () => {
    const cfg = parseDaemonConfig('company: demo')
    expect(cfg.proposalImport.approvalKeysFile).toBeUndefined()
    const withKey = parseDaemonConfig('company: demo\nproposalImport.approvalKeysFile: secrets/approval-keys.json')
    expect(withKey.proposalImport.approvalKeysFile).toBe('secrets/approval-keys.json')
    expect(() => parseDaemonConfig('company: demo\nproposalImport.approvalKeysFile: "   "')).toThrow(/approvalKeysFile/)
  })

  it('默认关：即使配置/env 指向不存在文件也不读文件、不打日志、不装配', () => {
    const dir = tmpDir()
    const cfg = parseDaemonConfig([
      'company: demo',
      `rootDir: ${JSON.stringify(dir)}`,
      'proposalImport.approvalKeysFile: nonexistent-keys.json',
    ].join('\n'))
    const { face, logs } = wire(cfg, { env: { [PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV]: path.join(dir, 'never.json') } })
    expect(face).toBeUndefined()
    expect(logs).toEqual([])
  })
})

describe('L2 审批密钥 fail-closed（开启但未注入/文件坏均拒启）', () => {
  it('开启但未注入且无文件源=CONFIG_INVALID 拒启；注入空表同样拒启', () => {
    const dir = tmpDir()
    const cfg = enabledConfig(dir)
    expect(() => wire(cfg, { env: {} })).toThrow(/CONFIG_INVALID\/proposal-import-approval-keys-missing/)
    expect(() => wire(cfg, { env: {}, approvalKeys: [] })).toThrow(/proposal-import-approval-keys-empty-or-not-list/)
    try {
      wire(cfg, { env: {} })
    } catch (err) {
      expect(err instanceof Error ? err.message : String(err)).not.toContain(SECRET)
    }
  })

  it('文件缺失/符号链接/权限过宽均拒启（与审批文件同级安全读）', () => {
    const dir = tmpDir()
    const missingCfg = enabledConfig(dir, ['proposalImport.approvalKeysFile: missing-keys.json'])
    expect(() => wire(missingCfg, { env: {} })).toThrow(/CONFIG_INVALID\/proposal-import-approval-keys-absent/)

    const wide = writeKeysFile(dir, keysJson(), 0o666)
    expect(() => wire(missingCfg, { env: { [PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV]: wide } })).toThrow(
      /proposal-import-approval-keys-permissions-too-wide/,
    )

    const target = path.join(dir, 'target-keys.json')
    writeFileSync(target, keysJson(), { mode: 0o600 })
    chmodSync(target, 0o600)
    const link = path.join(dir, 'link-keys.json')
    symlinkSync(target, link)
    expect(() => wire(missingCfg, { env: { [PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV]: link } })).toThrow(
      /proposal-import-approval-keys-not-regular-file/,
    )
  })

  it('文件格式坏（非 JSON/schema 错/空表/重复 keyId/坏角色/过期时间坏）=拒启且错误不含密钥', () => {
    const dir = tmpDir()
    const cfg = enabledConfig(dir, ['proposalImport.approvalKeysFile: approval-keys.json'])
    const cases: Array<{ content: string; reason: RegExp }> = [
      { content: '{not-json', reason: /proposal-import-approval-keys-invalid-json/ },
      { content: JSON.stringify({ schema_version: 'wrong', keys: [VALID_KEY] }), reason: /proposal-import-approval-keys-invalid-schema/ },
      { content: keysJson([]), reason: /proposal-import-approval-keys-empty-or-not-list/ },
      { content: keysJson([VALID_KEY, VALID_KEY]), reason: /proposal-import-approval-keys-duplicate-key-id/ },
      { content: keysJson([{ ...VALID_KEY, role: 'intern' }]), reason: /proposal-import-approval-keys-invalid-role/ },
      { content: keysJson([{ ...VALID_KEY, expiresAt: 'soon' }]), reason: /proposal-import-approval-keys-invalid-expires-at/ },
    ]
    for (const c of cases) {
      writeKeysFile(dir, c.content)
      let message = ''
      try {
        wire(cfg, { env: {} })
      } catch (err) {
        message = err instanceof Error ? err.message : String(err)
      }
      expect(message).toMatch(c.reason)
      expect(message).not.toContain(SECRET)
    }
    const parsed = parseProposalApprovalKeysDocument(keysJson())
    expect(parsed).toEqual({ ok: true, keys: [VALID_KEY] })
  })
})

describe('L2 审批密钥接线成功面（配置键/ env 覆盖/编程注入）', () => {
  it('配置键指向合法 0600 文件=装配成功，日志只报把数不含密钥', () => {
    const dir = tmpDir()
    const cfg = enabledConfig(dir, ['proposalImport.approvalKeysFile: approval-keys.json'])
    writeKeysFile(dir, keysJson())
    const { face, logs } = wire(cfg, { env: {} })
    expect(face).toBeDefined()
    expect(logs.join('\n')).toContain('审批密钥已装载：1 把')
    expect(logs.join('\n')).not.toContain(SECRET)
    expect(logs.join('\n')).not.toContain(KEY_ID)
  })

  it('env 文件引用覆盖配置键；编程注入优先且不读文件', () => {
    const dir = tmpDir()
    const envFile = writeKeysFile(dir, keysJson())
    const cfgWithMissingKey = enabledConfig(dir, ['proposalImport.approvalKeysFile: missing-keys.json'])
    expect(wire(cfgWithMissingKey, { env: { [PROPOSAL_IMPORT_APPROVAL_KEYS_FILE_ENV]: envFile } }).face).toBeDefined()

    const cfgWithBadKey = enabledConfig(dir, ['proposalImport.approvalKeysFile: missing-keys.json'])
    expect(wire(cfgWithBadKey, { env: {}, approvalKeys: [VALID_KEY] }).face).toBeDefined()
    const resolved = resolveProposalImportApprovalKeys({
      enabled: false, rootDir: dir, configuredFile: 'missing-keys.json', env: {},
    })
    expect(resolved).toBeUndefined()
  })
})
