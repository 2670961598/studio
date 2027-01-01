# 独立复验：harvest-recon 索引快照与预热有界重建（2b6834fb）

- 复验对象：`2b6834fb`（HEAD 已由其他流程推进到 `825084d2` docs-only，不在本单范围）。
- 方法：只读源码/文档 + 只读生产日志 `~/Library/Logs/studio-next/daemon.log` + 实跑测试/双 tsc/边界/precommit；未改代码、未 commit/push/部署。
- 结论：**通过（无阻断必须修项；带下述残留风险，需部署后观察）**。

## 1. 根因证据

- **12-30 成立（强同窗）**：日志同窗 `[loop-lag] stall lagMs=1658459`、`[fence-heartbeat] 续期滞后 1680101ms`、
  `[harvest-recon] 索引全量重建（预热） newEvents=1925987 ... 耗时=1703730ms`、随后 `STALL/writer-fence-expired` 停机重启；
  证据链足以把“重启后全量重建”列为可行动根因。非 S/A 扫描属实（链校验在 worker）。
- **12-28 归因偏强**：所引 7 条重建实测 31–75s（如 4439805=75191ms、4439994=36332ms），单次均 <120s TTL；
  本次事故另有 fence 滞后 4.38M ms/chain-reverify 120s 超时等。可证明“重启放大停顿”，不足以单独证明“全量重建→fence 过期”。
- **机制疑点**：现网流式重建本应批间让出，12-30 却出现 27.6min 单次 stall（活动位置“未知”）；“全量重建阻塞主线程”
  是时序强相关，单批/GC/盘/SQLite 同步段的具体占比未定位。修法（快照免重建）方向仍成立。

## 2. 快照安全与语义（验证结果）

- 键 `harvest.recon.index.snapshot`，仅派生字段 `v/cursor/lastTs/a/g/r`，无 schema/事件/契约改动；默认无快照回退流式全量；
  未清空旧快照/未误用：损坏、版本不符、形状/重复键非法、kv 游标缺失非法、快照 cursor≠kv 游标、cursor>链尾均拒绝并全量重写（有测试）。
- 提交顺序“先快照后游标”；中途崩溃/游标写失败→两值不一致→下次拒绝回退全量（fail-safe，不丢不重）。
- 启动读快照 + `queryEventsAfterChainSeq` 追平；零新增直接 `delta/0`；seq 连续且 ts 严格前进才 `applyDelta`；
  ts 回填/乱序/追平后未到链尾→全量。anchorOf/gatePass/reported/cursor/lastTs 与 `reconIndexFromEvents` 逐字段等价（测试覆盖）。
- 16MiB 上限：超限写空串使旧快照失效、游标照常，下次全量（有测试）。
- **偏差（非阻断）**：快照含事件原文 `note`（anchor/gatePass），生产 GATE_PASS note 可含工位/报告绝对路径，且测试种子本身含
  `/tmp/ws/REPORT.md`；因此“快照不含宿主路径/根路径”仅对结构字段成立。同一 SQLite 库 events 已有该数据，未新增密钥字段，
  但文档/测试表述应收窄。
- 失败/中止不写 cursor/快照、不设 prebuilt；退避期对账拍 `skipped='index-warming'`；无孤儿/重复写入路径。

## 3. 超时 / 退避 / 心跳

- `90_000ms < 120s` fence TTL；心跳缺省 40s 续期；测试用真实 `openLedgerWriter+startWriterFenceHeartbeat` 断言
  `renewCount > before+1`、`errors=[]`、`isStopped=false`（TTL 500ms/interval 5ms + 注入让出，属合成验证）。
- 超时回调同时结算外层 Promise，迟到结果丢弃不写 kv；`streamEvents` signal 批间中止且 finally 清临时键表（测试查 sqlite_temp_master）。
- 60s 退避下轮重试；对账拍跳过不内联重撞。**残留**：超时无法打断单条同步 SQLite/GC/盘停顿，单次同步段 >120s 仍可使 fence 过期
  （文档 §4 已列）；90s 只约束“会让出的长重建”，不构成对单次阻塞的上界。
- **残留**：预热失败/中止仅 `console.log`，对账拍因退避直接返回 skipped，不触发 `onProblem`/healthz 告警；长时间持续超时
  表现为日志刷屏 + 对账长期跳过（功能静默降级）。

## 4. 首启/性能/回滚

- 生产当前无快照：部署后首启仍要跑一次全量。历史正常全量 10–42s，90s 有约 2 倍余量；但若重现 12-30 的 1703s 慢速，
  每次 90s 中止+60s 退避→**快照永远建不出**、harvest-recon 持续跳过，直到负载恢复能在 90s 内完成。这是本修法最大残留，
  需部署后盯 `索引快照恢复（预热）`/`索引全量重建（预热）`、snapshot 大小、`[loop-lag]`/`[fence-heartbeat]`。
- 1.9M 行快照读写耗时/大小未实测；每次 `newEvents>0` 的 delta 提交都会重写整份快照（同步 JSON 序列化+kvSet），
  大快照下可能形成每对账周期的主线程写开销；16MiB 若被生产触发则永久回退全量。
- 快照追平仍是同步 `queryEventsAfterChainSeq`，无 90s 超时/批间让出；快照很旧且新增量巨大时可能同步阻塞。
- `reconIndexOf` 直接调用面仍无 90s 保护（仅 `warmReconIndex` 有）；生产若仅经 `runTick` 预热路径可接受，但导出面不对称。

## 5. 测试与门禁（实跑）

- `snapshot.test.ts`（7 例）+ `harvest-recon-incremental.test.ts`：15/15 通过；断言 streamEvents 调用/不调用、键表清理、
  退避/重试、心跳 renewCount、等价投影，测试真实度尚可（无 skip/only）。
- 双 tsc（root / v2）exit 0；`boundaries.mjs` PASS；`precommit-gate.mjs` PASS（未加可选 tsc/boundary 开关，已另跑）；
  文件行数：index 465、新测试 331、文档 77（<600）。
- 建议修（非阻断）：①文档测试路径写成 `harvest-recon-snapshot.test.ts`，实际为 `harvest-recon/snapshot.test.ts`；
  ②收窄“快照不含宿主路径”表述或说明 note 透传同库 events 已有数据；③补 onProblem/healthz 暴露持续预热失败；
  ④评估首启慢全量 90s 超时的长期跳过/重复 I/O 策略（延长/分段/进度化）。
