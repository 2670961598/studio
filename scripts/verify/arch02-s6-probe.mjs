#!/usr/bin/env node
/**
 * ARCH-02 S6 回滚/旧 binary 兼容探针（复用 spike `spikes/arch02/old-binary-probe.mjs` 思路，无本机硬编码路径）
 *
 * 依据：docs/sentinel-logs/提案-ARCH02-不可变验收发布链-2026-11-28.md §8（S6 改案：hist 前向兼容 + 影子链 shadow）
 *
 * 子命令（均为隔离库；**绝不对生产库跑**——probe 以读写句柄打开库副本）：
 *   export-root <targetDir> [--ref HEAD]
 *          把 `--ref`（缺省 HEAD＝未含工作区改动的已提交树）解包到 targetDir，并按 bun 隔离链接布局重建各包
 *          `node_modules`（工作区包→指向解包件内的**旧**包；第三方→指向本仓已装件）。零 .git 变更、零安装。
 *   seed   <dbPath> <company> <inflightTicket> [--future-rows N] [--shadow-records N]
 *          用**当前仓** store 造库：schema 17 ＋ 1 条已知类记录 ＋ 在途工据/工单 ＋（可选）N 条未来类型
 *          `records` 行 ＋（可选）N 条 `immutable-accept-release` 影子 kv 行。打印 JSON（含 oldRecordId）。
 *   probe  <dbPath> <company> <oldRecordId> <inflightTicket>
 *          [--store-root <dir>] [--strict-74] [--expect-unknown N] [--expect-shadow N] [--expect-corrupt-row]
 *          用指定 store 探测（对库内每个实际存在的 record_area 跑旧查询＋对账）：缺省＝当前仓（含 S6 补丁）；`--store-root`＝**真旧 binary**（如 `git archive HEAD`
 *          解包目录，store 源码自该目录动态导入）；`--strict-74`＝同一代码关掉前向兼容的**模拟**旧读面。
 *
 * 判定（exit）：0＝全部检查符合预期；1＝有检查不符（JSON 内 `verdict.failed` 列名）；2＝用法错。
 *   - 默认口径：零 schema-ahead、零 corrupt-row、reconcile settled=true、已知类/在途/事件链/kv 点读全部存活；
 *   - 未来行判定以**被测 binary 自身登记表**（contract `ALL_RECORD_TYPES`）为准，按 record_area 计数；含未来行的区域：
 *     前向兼容面须对平且跳过数恰＝该区未来行数；`--expect-corrupt-row` 仅对这些区域生效（其余区域恒须健康）；
 *   - `--expect-unknown N`：另要求库内未来类型行总数与 reconcile 跳过总数都恰为 N（前向兼容面才支持，旧 binary 报不符）；
 *   - `--expect-shadow N`：另要求影子命名空间 `arch02.shadow.accept-release.*` 总行数（记录键＋report.* 预检报告键）恰为 N；
 *   - `--expect-corrupt-row`：**反向预期**——显式断言旧 binary/strict 读面遇未来类型行必抛 corrupt-row
 *     （用于回滚演练取证「为何必须先部署前向兼容读面」；不传该旗时出现 corrupt-row 即判不符）。
 */
import { execSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')
const SHADOW_PREFIX = 'arch02.shadow.accept-release.'
const SHADOW_RECORD_PREFIX = `${SHADOW_PREFIX}rec.`
const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const T0 = Date.UTC(2026, 10, 1, 0, 0, 0)

const USAGE = [
  'usage: arch02-s6-probe.mjs seed <dbPath> <company> <inflightTicket> [--future-rows N] [--shadow-records N]',
  '       arch02-s6-probe.mjs probe <dbPath> <company> <oldRecordId> <inflightTicket>',
  '       arch02-s6-probe.mjs export-root <targetDir> [--ref HEAD]',
  '                 [--store-root DIR] [--strict-74] [--expect-unknown N] [--expect-shadow N] [--expect-corrupt-row]',
].join('\n')

const BOOL_FLAGS = ['strict-74', 'expect-corrupt-row']
const VALUE_FLAGS = ['store-root', 'expect-unknown', 'expect-shadow', 'future-rows', 'shadow-records', 'ref']

function usage(message) {
  console.error(`${USAGE}\n(${message})`)
  process.exit(2)
}

/** 旗标解析：布尔旗（BOOL_FLAGS）不带值；取值旗（VALUE_FLAGS）须带值；其余为位置参数 */
function parseArgs(argv) {
  const out = { positional: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const name = token.slice(2)
      if (BOOL_FLAGS.includes(name)) {
        out[name] = true
        continue
      }
      if (!VALUE_FLAGS.includes(name)) usage(`未知参数 ${token}`)
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) usage(`参数缺值 ${token}`)
      out[name] = value
      i += 1
      continue
    }
    out.positional.push(token)
  }
  return out
}

function intOf(value, name) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) usage(`${name} 须为非负整数（实得 ${value}）`)
  return n
}

/** 测试用确定性 ULID（Crockford base32：10 位 ms + 16 位序号） */
function ulid(ms, seq) {
  const enc = (value, len) => {
    let v = BigInt(value)
    let s = ''
    for (let i = 0; i < len; i += 1) {
      s = BASE32[Number(v & 31n)] + s
      v >>= 5n
    }
    return s
  }
  return enc(ms, 10) + enc(seq, 16)
}

const errText = (err) => (err instanceof Error ? err.message : String(err))

function readContext(company) {
  return {
    readScope: { company: { companyId: company, slug: company }, fields: ['record.payload'], purpose: 'arch02-s6-old-binary-compat-probe' },
    caller: { callerId: 'VERIFY-0', kind: 'position' },
  }
}

async function loadStore(storeRoot) {
  const root = storeRoot ?? REPO_ROOT
  const store = await import(pathToFileURL(path.join(root, 'packages/store/src/index.ts')).href)
  const contract = await import(pathToFileURL(path.join(root, 'packages/contract/src/records/index.ts')).href)
  return { store, contract, root }
}

// ---------------------------------------------------------------------------
// seed：当前仓 store 造隔离库
// ---------------------------------------------------------------------------
async function seed(args) {
  const [dbPath, company, inflightTicket] = args.positional
  if (!dbPath || !company || !inflightTicket) usage('seed 需 <dbPath> <company> <inflightTicket>')
  const futureRows = args['future-rows'] === undefined ? 0 : intOf(args['future-rows'], '--future-rows')
  const shadowRecords = args['shadow-records'] === undefined ? 0 : intOf(args['shadow-records'], '--shadow-records')
  const { store } = await loadStore(REPO_ROOT)
  const ledger = store.openLedger(dbPath)
  try {
    ledger.upsertTicketMirror({
      issue: inflightTicket, company, created: T0, updated: T0, state: '已派发', type: 'feature',
      dept: 'departments/工程部', level: 3, dispatcher: 'PRIME-0',
    })
    ledger.insertWorkRecord({
      id: 'wr-inflight-s6', issue: inflightTicket, person_id: 'ENG-1', executor: 'dsh', session_id: 'sess-s6',
      lane: 'main', started_at: T0, attempt: 1, status: 'running',
    })
    const oldRecordId = ulid(T0 + 1_000, 1)
    const hist = store.createHistFace(ledger.db, { now: () => T0 + 9_000_000 })
    hist.append({
      recordId: oldRecordId,
      recordType: 'REC-EVT-01',
      schemaRef: { schemaId: 'rec.test', schemaVersion: '1.0.0' },
      specVersion: '2.1.0',
      companyRef: company,
      producedAt: new Date(T0 + 1_000).toISOString(),
      producer: { decidedBy: 'ENG-1', writtenBy: 'daemon' },
      basisRefs: [],
      payload: {
        event_kind: 'observation', actor_ref: 'ENG-1',
        occurred_at: new Date(T0 + 1_000).toISOString(), observed_at: new Date(T0 + 1_000).toISOString(),
        payload_summary: 'arch02-s6 seed', source_kind: 'harness', cursor: 'cursor-s6', event_completeness: 'unknown',
      },
      effectiveState: 'effective',
      effectiveTime: { from: new Date(T0 + 1_000).toISOString() },
    })
    const futureIds = []
    const insertFuture = ledger.db.prepare(
      'INSERT INTO records (record_id, record_type, record_area, schema_ref, spec_version, company, produced_at, producer, payload, proof_boundary, effective_state, effective_time, revises, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    for (let i = 0; i < futureRows; i += 1) {
      const id = ulid(T0 + 2_000 + i, 100 + i)
      const ts = T0 + 2_000 + i
      insertFuture.run(
        id, 'REC-WORK-ACCEPT-RELEASE', 'WORK',
        JSON.stringify({ schemaId: 'studio-next.records.work', schemaVersion: '1.0.0' }),
        '2.1.0', company, ts, JSON.stringify({ decidedBy: 'ENG-1', writtenBy: 'daemon' }),
        JSON.stringify({ ticket: inflightTicket, stage: 'GATE_PASS' }),
        null, 'effective', ts, null, null, ts,
      )
      futureIds.push(id)
    }
    const kvStore = store.createAcceptReleaseShadowKvStore(ledger)
    const stages = ['EXECUTION_DONE', 'GATE_PASS', 'ACCEPTED', 'RELEASED']
    for (let i = 0; i < shadowRecords; i += 1) {
      const stage = stages[i % stages.length]
      const at = T0 + 3_000 + i
      const digest = `sha256:${(String(i).padStart(2, '0')).repeat(32)}`
      const accepted = stage === 'ACCEPTED' || stage === 'RELEASED'
      const res = kvStore.put({
        draftRecordType: 'REC-WORK-ACCEPT-RELEASE',
        draftSchemaVersion: 'draft-1',
        recordId: `shd:${stage.toLowerCase()}:${inflightTicket}:seed${String(i)}`,
        company,
        ticket: inflightTicket,
        stage,
        migrationMode: 'shadow',
        dispatch: { dispatchId: `disp:seed:${String(i)}` },
        attempt: { attemptId: `${inflightTicket}:att1`, attemptNumber: 1, deliverer: 'ENG-1', workRecordId: 'wr-inflight-s6' },
        revision: { revisionId: `rev:${inflightTicket}:att1:seed${String(i)}`, sourceDigest: digest, briefDigest: digest },
        ...(stage === 'EXECUTION_DONE'
          ? {}
          : {
              gateRun: {
                gateRunId: `gate:seed:${String(i)}`, gateConfigDigest: digest, exitCode: 0, reportExists: true,
                evidenceIds: [{ evidenceId: `evd:seed:${String(i)}`, relPath: 'REPORT.md', sha256: digest }],
              },
            }),
        ...(accepted
          ? {
              acceptance: {
                acceptanceId: `acc:seed:${String(i)}`, status: 'pass', judgedBy: 'QA-1', eventId: `ev:seed:${String(i)}`,
                evidenceRefs: ['REPORT.md'], decidedAt: at, boundAttemptId: `${inflightTicket}:att1`,
                boundGateRunId: `gate:seed:${String(i)}`, boundRevisionId: `rev:${inflightTicket}:att1:seed${String(i)}`, boundSourceDigest: digest,
              },
            }
          : {}),
        ...(stage === 'RELEASED'
          ? { release: { releaseId: `rel:seed:${String(i)}`, targetBranch: 'dev', pushOk: true, pushNote: 'seed', releasedAt: at } }
          : {}),
        chainGaps: ['missing-dispatch-event'],
        recordedAt: at,
        producer: { decidedBy: accepted ? 'QA-1' : 'ENG-1', writtenBy: 'daemon' },
      })
      if (!res.ok) throw new Error(`seed 影子记录写入拒收：${res.code} ${res.reason ?? ''}`)
    }
    const kvCount = Number(ledger.db.prepare('SELECT COUNT(*) AS c FROM daemon_kv WHERE key GLOB ?').get(`${SHADOW_RECORD_PREFIX}*`)?.c ?? 0)
    console.log(JSON.stringify({
      cmd: 'seed', dbPath: path.resolve(dbPath), company, inflightTicket, oldRecordId, futureIds,
      schemaVersion: ledger.version(), shadowRecords: kvCount,
    }))
  } finally {
    ledger.close()
  }
  return 0
}

// ---------------------------------------------------------------------------
// export-root：旧 binary 树（git archive 解包＋node_modules 链接重建；零 .git 变更）
// ---------------------------------------------------------------------------
function exportRoot(args) {
  const [rawTarget] = args.positional
  if (!rawTarget) usage('export-root 需 <targetDir>')
  const ref = args.ref ?? 'HEAD'
  const targetDir = path.resolve(rawTarget)
  if (existsSync(targetDir)) usage(`目标目录已存在（不覆盖）：${targetDir}`)
  if (!path.relative(REPO_ROOT, targetDir).startsWith('..')) usage(`目标目录须在仓外（实得 ${targetDir}）`)
  const commit = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  // -z：路径含非 ASCII 时 git 会加引号转义，按 NUL 切分才拿到真实首段
  const top = execSync('git ls-files -z', { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean).map((f) => f.split('/')[0]).filter((f) => f !== 'docs')
  const unique = [...new Set(top)].map((f) => `'${f.replaceAll("'", "'\\''")}'`).join(' ')
  const resolved = execSync(`git rev-parse --short '${ref.replaceAll("'", "'\\''")}'`, { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  if (resolved !== commit) usage(`--ref 须解析到 HEAD（实得 ${resolved}）——旧 binary 取证固定对已提交树`)
  mkdirSync(targetDir, { recursive: true })
  try {
    execSync(`git archive '${ref}' -- ${unique} | tar -x -C '${targetDir.replaceAll("'", "'\\''")}'`, { cwd: REPO_ROOT, stdio: 'pipe' })
    if (!existsSync(path.join(targetDir, 'packages/store/src/index.ts'))) throw new Error('解包件缺 packages/store/src/index.ts')
  } catch (err) {
    rmSync(targetDir, { recursive: true, force: true })
    usage(`git archive 失败：${errText(err)}`)
  }

  /** 单层链接：符号链接→按真实归属重定向；@scope 目录→递归；其余（实目录）→整链本仓实件 */
  const linkDir = (fromDir, toDir) => {
    mkdirSync(toDir, { recursive: true })
    for (const name of readdirSync(fromDir)) {
      const from = path.join(fromDir, name)
      const to = path.join(toDir, name)
      const st = lstatSync(from)
      if (st.isSymbolicLink()) {
        const real = realpathSync(from)
        const rel = path.relative(REPO_ROOT, real)
        const inRepo = !rel.startsWith('..')
        const isWorkspace = inRepo && !rel.startsWith(`node_modules${path.sep}`)
        symlinkSync(isWorkspace ? path.join(targetDir, rel) : real, to)
      } else if (st.isDirectory() && name.startsWith('@')) {
        linkDir(from, to)
      } else {
        symlinkSync(realpathSync(from), to)
      }
    }
  }
  let linked = 0
  for (const group of ['packages', 'apps']) {
    for (const pkg of readdirSync(path.join(REPO_ROOT, group))) {
      const fromNm = path.join(REPO_ROOT, group, pkg, 'node_modules')
      if (!existsSync(fromNm) || !existsSync(path.join(targetDir, group, pkg))) continue
      linkDir(fromNm, path.join(targetDir, group, pkg, 'node_modules'))
      linked += 1
    }
  }
  console.log(JSON.stringify({ cmd: 'export-root', ref, commit: resolved, targetDir, nodeModulesLinked: linked }))
  return 0
}

// ---------------------------------------------------------------------------
// probe：指定 store 探测
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
async function probe(args) {
  const [dbPath, company, oldRecordId, inflightTicket] = args.positional
  if (!dbPath || !company || !oldRecordId || !inflightTicket) usage('probe 需 <dbPath> <company> <oldRecordId> <inflightTicket>')
  const storeRoot = args['store-root']
  if (storeRoot !== undefined && args['strict-74'] !== undefined) usage('--store-root 与 --strict-74 互斥')
  const expectUnknown = args['expect-unknown'] === undefined ? null : intOf(args['expect-unknown'], '--expect-unknown')
  const expectShadow = args['expect-shadow'] === undefined ? null : intOf(args['expect-shadow'], '--expect-shadow')
  const expectCorruptRow = args['expect-corrupt-row'] === true
  const { store, contract } = await loadStore(storeRoot)
  const LATEST_VERSION = store.LATEST_VERSION

  const report = {
    cmd: 'probe',
    mode: storeRoot !== undefined ? 'old-binary' : args['strict-74'] !== undefined ? 'strict-74-simulated' : 'forward-compat',
    storeRoot: storeRoot === undefined ? 'this-repo' : path.resolve(storeRoot),
    binary: { latestVersion: LATEST_VERSION, recordTypeCount: contract.RECORD_TYPE_COUNT, supportsForwardCompat: typeof store.createHistFace === 'function' },
    dbPath: path.resolve(dbPath),
    company,
    oldRecordId,
    inflightTicket,
    expect: { unknown: expectUnknown, shadow: expectShadow, corruptRow: expectCorruptRow },
    facts: {
      openOk: false, openError: null,
      readonlyOpenOk: false, readonlyOpenSubcause: null,
      schemaVersion: null, eventsChainOk: false, eventsCount: 0,
      recordsCount: 0, shadowKvRecords: 0, shadowKvTotal: 0, kvPointReadOk: false, kvPointReadError: null,
      inflightWorkRecords: 0, inflightMirrorState: null,
      histGetKnownOk: false, histGetKnownError: null,
      histQueryKnownTypeOk: false, histQueryKnownTypeError: null,
      areasProbed: [], futureRowsByArea: {}, futureRowsTotal: 0, histQueryArea: [], histReconcile: [], histReconcileSkippedUnknownCount: null,
      histUnknownDiagnostics: null,
    },
    checks: [],
    verdict: { ok: false, failed: [] },
  }
  const facts = report.facts
  const check = (name, ok, detail) => report.checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })

  const ro = store.openLedgerReadonly({ path: dbPath, expectedSchemaVersion: LATEST_VERSION, readOnly: true, queryOnly: true })
  if (ro.kind === 'ok') {
    facts.readonlyOpenOk = true
    ro.value.close()
  } else {
    facts.readonlyOpenSubcause = ro.error.subcause ?? ro.error.code ?? String(ro.error)
  }

  let ledger
  try {
    ledger = store.openLedger(dbPath)
    facts.openOk = true
    facts.schemaVersion = ledger.version()

    const chain = store.verifyEventsChain(ledger.db)
    facts.eventsChainOk = true
    facts.eventsCount = chain.events
    facts.recordsCount = Number(ledger.db.prepare('SELECT COUNT(*) AS c FROM records').get()?.c ?? 0)
    // 影子 kv：rec.<…> 记录键数 ＋ 命名空间总行数（含 report.* 预检报告键）——旧 binary 对两者一律无感
    const countKv = (glob) => Number(ledger.db.prepare('SELECT COUNT(*) AS c FROM daemon_kv WHERE key GLOB ?').get(glob)?.c ?? 0)
    facts.shadowKvRecords = countKv(`${SHADOW_RECORD_PREFIX}*`)
    facts.shadowKvTotal = countKv(`${SHADOW_PREFIX}*`)
    try {
      // 旧查询存活面：kv 点读（游标/拍序类键的读法）在影子键共存时不抛
      const v = ledger.kvGet('tick.seq')
      facts.kvPointReadOk = v === null || typeof v === 'string'
    } catch (err) {
      facts.kvPointReadError = errText(err)
    }
    const runs = ledger.listWorkRecords({ issue: inflightTicket })
    facts.inflightWorkRecords = runs.filter((r) => r.status === 'running').length
    facts.inflightMirrorState = ledger.getTicketMirror(inflightTicket)?.state ?? null

    const hist = store.createHistFace(ledger.db, { forwardCompatUnknownTypes: args['strict-74'] === undefined })
    const supportsForwardCompat = typeof hist.unknownDiagnostics === 'function'
    report.binary.supportsForwardCompat = supportsForwardCompat
    const rc = readContext(company)
    const oldType = ledger.db.prepare('SELECT record_type FROM records WHERE record_id = ?').get(oldRecordId)?.record_type ?? 'REC-EVT-01'
    // 未来行判定（以**被测 binary 自身的登记表**为准）：record_type 未登记＝未来/未知类型行；按区域计数
    const registry = new Set(contract.ALL_RECORD_TYPES ?? [])
    for (const row of ledger.db
      .prepare('SELECT record_area AS area, record_type AS type, COUNT(*) AS c FROM records WHERE company = ? GROUP BY record_area, record_type')
      .all(company)) {
      const area = String(row.area)
      if (!registry.has(String(row.type))) {
        facts.futureRowsByArea[area] = (facts.futureRowsByArea[area] ?? 0) + Number(row.c)
        facts.futureRowsTotal += Number(row.c)
      }
    }

    try {
      const got = hist.get(oldRecordId, rc)
      facts.histGetKnownOk = got?.recordId === oldRecordId
    } catch (err) {
      facts.histGetKnownError = errText(err)
    }
    try {
      const typed = hist.query({ company, type: oldType }, rc)
      facts.histQueryKnownTypeOk = Array.isArray(typed) && typed.some((r) => r.recordId === oldRecordId)
    } catch (err) {
      facts.histQueryKnownTypeError = errText(err)
    }
    const isCorruptRow = (text) => /store\/hist:corrupt-row/.test(text)
    // 区域遍历：对库内**每个实际存在的 record_area** 跑旧查询与对账（未来类型行落在哪个区域就必然被触及）
    const areas = ledger.db
      .prepare('SELECT DISTINCT record_area AS a FROM records WHERE company = ? ORDER BY record_area')
      .all(company)
      .map((r) => String(r.a))
    facts.areasProbed = areas
    for (const area of areas) {
      // 仅「含未来类型行」的区域才适用 --expect-corrupt-row 反向预期；无未来行的区域任何口径下都必须健康
      const futureInArea = facts.futureRowsByArea[area] ?? 0
      const wantCorrupt = expectCorruptRow && futureInArea > 0
      try {
        const areaRows = hist.query({ company, area }, rc)
        facts.histQueryArea.push({ area, ok: true, count: areaRows.length, error: null })
        check(`hist-query-area[${area}]`, !wantCorrupt, wantCorrupt ? '预期 corrupt-row 却成功返回' : undefined)
      } catch (err) {
        const text = errText(err)
        facts.histQueryArea.push({ area, ok: false, count: null, error: text })
        check(`hist-query-area[${area}]`, expectCorruptRow && isCorruptRow(text), text)
      }
      try {
        const recon = hist.reconcile({ company, area }, rc)
        const diffs = recon.differences ?? []
        const bad = diffs.filter((d) => d.kind === 'conflict' || d.kind === 'error' || d.kind === 'undeterminable')
        const skipped = typeof recon.skippedUnknownCount === 'number' ? recon.skippedUnknownCount : null
        facts.histReconcile.push({
          area, settled: recon.settled === true, error: null,
          differenceKinds: diffs.map((d) => d.kind), skippedUnknownCount: skipped,
        })
        const detail = `settled=${String(recon.settled)} kinds=${bad.map((d) => d.kind).join(',') || '-'} skipped=${String(skipped)} future=${String(futureInArea)}`
        if (wantCorrupt) {
          check(`hist-reconcile[${area}]`, recon.settled === false && bad.some((d) => d.kind === 'conflict'), detail)
        } else {
          // 前向兼容面：含未来行的区域须对平、零 conflict/error，且跳过数恰＝该区未来行数（不多跳＝已知类不受累）
          check(`hist-reconcile[${area}]`, recon.settled === true && bad.length === 0 && (futureInArea === 0 || skipped === futureInArea), detail)
        }
      } catch (err) {
        const text = errText(err)
        facts.histReconcile.push({ area, settled: false, error: text, differenceKinds: [], skippedUnknownCount: null })
        check(`hist-reconcile[${area}]`, wantCorrupt && isCorruptRow(text), text)
      }
    }
    if (supportsForwardCompat) {
      facts.histReconcileSkippedUnknownCount = facts.histReconcile.reduce((n, r) => n + (r.skippedUnknownCount ?? 0), 0)
      facts.histUnknownDiagnostics = hist.unknownDiagnostics()
    }
  } catch (err) {
    facts.openError = errText(err)
  } finally {
    if (ledger) ledger.close()
  }

  const schemaAhead = facts.schemaVersion !== null && facts.schemaVersion > LATEST_VERSION
  check('open', facts.openOk, facts.openError ?? undefined)
  check('readonly-open', facts.readonlyOpenOk, facts.readonlyOpenSubcause ?? undefined)
  check('schema-not-ahead', facts.openOk && !schemaAhead, `db=${String(facts.schemaVersion)} binary=${String(LATEST_VERSION)}`)
  check('events-chain', facts.eventsChainOk)
  check('kv-point-read-survives-shadow', facts.kvPointReadOk, facts.kvPointReadError ?? undefined)
  check('hist-get-known', facts.histGetKnownOk, facts.histGetKnownError ?? undefined)
  check('hist-query-known-type', facts.histQueryKnownTypeOk, facts.histQueryKnownTypeError ?? undefined)
  if (expectUnknown !== null) {
    check('unknown-skipped-count', facts.histReconcileSkippedUnknownCount === expectUnknown && facts.futureRowsTotal === expectUnknown, `skipped=${String(facts.histReconcileSkippedUnknownCount)} futureRows=${String(facts.futureRowsTotal)} expect=${String(expectUnknown)}`)
  }
  if (expectShadow !== null) {
    check('shadow-kv-count', facts.shadowKvTotal === expectShadow, `shadowTotal=${String(facts.shadowKvTotal)} records=${String(facts.shadowKvRecords)} expect=${String(expectShadow)}`)
  }
  const failed = report.checks.filter((c) => !c.ok).map((c) => c.name)
  report.verdict = { ok: report.checks.length > 0 && failed.length === 0, failed }
  console.log(JSON.stringify(report))
  return report.verdict.ok ? 0 : 1
}

const [cmd, ...rest] = process.argv.slice(2)
if (cmd === 'seed') {
  process.exit(await seed(parseArgs(rest)))
} else if (cmd === 'probe') {
  process.exit(await probe(parseArgs(rest)))
} else if (cmd === 'export-root') {
  process.exit(exportRoot(parseArgs(rest)))
} else {
  usage(`子命令须 seed|probe|export-root（收到 ${cmd ?? '空'}）`)
}
