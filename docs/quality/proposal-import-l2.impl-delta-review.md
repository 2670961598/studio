# L2 daemon 控制面建单桥 增量复验（MF-1/MF-2，commit b2a40b61）

> 复验者：LEAD verifier（只读代码+只写本 delta-review；未改代码/未 commit/push）。
> 对象：`b2a40b61` 相对 `b86bb9e4` 的 10 文件增量；时间盒 15 分钟。

## 0. 结论

**两档判定：2 项必改（MF-1、MF-2）均已闭环。** 默认关无副作用；启用链路缺失/坏配置均 fail-closed 拒启。

## 1. MF-1：平台二次校验 proposal_id 整行精确匹配

- 实现：`consumer.ts:42-45` 新增 `descriptionHasProposalId`（按 `/\r?\n/` 拆行 + `trim()` 后整行等于
  `- proposal_id: <id>`）；`:275` 替换原 `includes` 子串匹配。无其他 `proposal_id` 子串匹配残留。
- 测试：`proposal-import.test.ts:330-355` 覆盖：
  1) 平台已有同 id 行 → `already-created`、不建新单，`proposal.<id>`/`proposal.seen.<dedupe>` 双索引均指向既有 `T-EXIST`；
  2) 已有 `...-210` 时新请求 `...-21` → 正常 `created`（`T-1`），双索引均指向新单，子串误判消除。
- 旧 16 例幂等/失败不写索引/并发等回归全绿。**符合。**

## 2. MF-2：审批密钥生产注入链路与 fail-closed

- 组合根接线：新增 `approval-keys.ts`（`resolveProposalImportApprovalKeys`）；`serve-wire.ts:101-112` 在
  `wireProposalImportFromServe` 内解析；`runtime.ts:315` 传入 `config` 与可选编程注入 opts（不传 env 时默认
  `process.env`）；`config.ts:393-398` 解析 yaml 键 `proposalImport.approvalKeysFile`；`config-types.ts:29` 声明。
- 来源优先级：编程注入 ＞ env `STUDIO_PROPOSAL_IMPORT_APPROVAL_KEYS_FILE` ＞ yaml 文件（`approval-keys.ts:78-124`）。
- fail-closed：启用（四重开关+`proposalAutoCreate=false`）但注入空表/未注入且无文件源/文件缺失/非 JSON/schema 错/
  空表/重复 keyId/坏角色/坏 expiresAt/权限过宽/符号链接 → 抛 `CONFIG_INVALID/...` 拒启；安全读复用
  `readSecureText`（lstat 常规文件/非符号链接/属主/禁组其他写/≤64KiB）。
- 默认关零读取/零日志：`approval-keys.ts:79-80` 提前返回；`wireProposalImportFromServe` 仅在开闸时解析。
- 密钥不落日志：成功日志只报把数（`approval-keys.ts:124`）；错误消息只含分类原因，无密钥/keyId/宿主路径。
- 文档：`proposal-import-l2.md` §8.1 文件表+测试数、§8.2 配置键/受控文件形状/优先级/fail-closed、§8.4 启用检查单均已更新。
- 测试：`proposal-import-wiring.test.ts` 7 例覆盖配置键与默认关零副作用、缺密钥/空注入/文件缺失/符号链接/权限过宽/
  多类格式坏、合法 yaml/env 覆盖/编程注入优先、日志与错误不含密钥/keyId。**符合。**
- 非阻断备注：文档示例写“32+ 字节随机密钥”，加载器只校验非空 ≤4096；属主不符分支依赖非 root 运行环境无法单测。
  均不影响 2 项必改闭环。

## 3. 回归与门禁（本机复跑）

- `vitest run --config vitest.v2.config.ts proposal-import.test.ts proposal-import-wiring.test.ts`：**2 files / 25 tests passed**（18+7）。
- `tsc --noEmit`（本地 `node_modules/.bin/tsc`，PATH 无 bun）：exit 0。
- `node scripts/guards/boundaries.mjs`：PASS，1493 文件扫描 / 0 违例。
- `node scripts/ops/precommit-gate.mjs`：PASS 2/2（scan-repo-secrets newHits=0、v0-doc-check）；本次 delta-review 落盘后复跑。
- 规模：改动源码最大 `runtime.ts` 596 行、`run.ts` 599 行，均 <600；改动/新增文件无宿主绝对路径；
  两个测试文件无 `skip/only/todo`、断言非空；git 树改动仅限预期文件。
