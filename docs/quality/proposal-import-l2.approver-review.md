# L2 启用阻塞修复复核：外部审批人不再要求公司名册（commit 9abed94c）

> 复核者：LEAD verifier（只读代码 + 只写本 review；未改代码/未 commit/push；时间盒 12 分钟）。
> 范围：`9abed94c` 的 3 文件增量（`validation.ts`、`proposal-import.test.ts`、`proposal-import-l2.md`）。
> 依据：`proposal-to-implementation-program.md` §2 L2/§12、`proposal-import-l2.md` §2.1.4/§8.1/§8.2/§8.4。

## 0. 判定

**两档判定：阻塞已解且安全可接受。** lead/producer 审批人不再要求公司名册工号，仍由受控密钥文件 + signers +
HMAC 绑定身份与内容；未知 actor/错 key/错 role/未知 keyId/坏签名/未入名单均仍拒。非阻断备注见 §5。

## 1. 背景真实性

- 生产公司名册 `company/org-config.yaml`（studio-dev）`people[]` 实测 **29 人**（PRIME-0/ENG-0/PLN-1…REL-1），
  岗位为总经理/部长/策划/工程师/QA/运维等，**无 LEAD/PRODUCER 工号**（制作人/Lead 为外部人类审批人）。
  commit 前 `validation.ts:398` 确有 `people.some(p=>p.id===actor)` 否则 `approval-actor-not-in-roster`，
  外部 Lead/制作人必被拒 → **阻塞真实存在**。文档写“38 人”与实际 29 不符（计数陈旧，不影响结论，见 §5）。
- dry-run 脚本本来就不查名册，本次改动使 daemon 与 dry-run 口径一致。

## 2. 新语义核证

- `validation.ts:401-405`：仅 `role!==lead && role!==producer` 才查 `people[]`；lead/producer 跳过名册检查。
- `types.ts:31` `APPROVER_ROLES={lead,producer}`、`ProposalApprovalKey.role:'lead'|'producer'`，且
  `validation.ts:369-371` 先拒非 lead/producer 角色 → **类型/枚举不允许其他角色**，名册分支当前不可达，
  仅为未来角色扩展保留；文档 §2.1.4 `:58-61` 已如实注明“当前不存在”。
- 强制拒绝链仍完整（顺序先于名册/HMAC）：
  - actor 未入 signers 或 role/key_id 不一致 → `approval-role-unbound`（`:389-392`）；
  - 无密钥/未知 keyId/过期 → `missing/unknown/expired-approval-key`（`:393-398`）；
  - `key.actor/key.role` 与审批不符 → `approval-role-unbound`（`:400`）；
  - 签名坏/内容 hash 不符 → `invalid-approval-signature`/`approval-content-hash-mismatch`（`:385-386,406-413`）。
- 测试 `proposal-import.test.ts:318-327` 覆盖外部 producer/lead（people 仅 OTHER-1）成功建单、名册内 actor 仍成功；
  `:275-316` 覆盖坏签名/未知 keyId/role 不匹配/actor 与 key 不匹配/actor 不在 signers/不在 keys 全部拒且零建单。
- 文档 §2.1.4（`:54-61`）、§8.2（`:233-238`）、§8.4（`:266-276`）、§8.1 测试数（`:200`）已同步更新。

## 3. 安全评估

- **未削弱安全**：原 `people[]` 只是工号字符串名单（非认证），不校验凭证；现在身份权威=0600 受控密钥文件
  （keyId+secret+actor+role+expiresAt，属主/lstat/非符号链接校验，运行时注入或 env/yaml 引用）+
  approvals 的 `signers[]`（同 actor/role/key_id）+ 审批文件 0600 + HMAC（域/v1 绑定 actor/role/时刻/
  proposal_id/content_hash，`timingSafeEqual`）+ 平台二次精确幂等。伪造者不掌握受控文件写权限即无法让任意
  actor 通过；能改 0600 密钥文件者本来即可自定 actor，名册检查对其无额外防护。
- **任意 actor 空间**：actor 可由密钥发行方在受控文件中指定（如 PRODUCER-0），但必须同时出现在 signers 且
  role/keyId/签名/内容 hash 全部吻合；非 lead/producer 另被枚举拒绝。未扩大攻击面。
- **与 program §2/旧复核意见**：program §2 L2 明确“Lead/制作人批”，无公司名册要求，修复与之一致；旧 L1/L2 复核
  将名册列为实现符合性项，本次同步改 §2.1.4（不再要求名册），属把阻塞项修到与 program 语义一致，无冲突。
  非阻断流程提醒：§6 启用前仍需制作人书面批准首次启用，建议在该批复中确认本次契约变更。

## 4. 命令与测试复跑（本机，均 exit 0）

- `vitest run --config vitest.v2.config.ts proposal-import.test.ts proposal-import-wiring.test.ts` → **2 files / 26 passed**（19+7）。
- `vitest run apps/daemon/test/assembly/serve-config.test.ts` → **28 passed**（该文件在默认 v2 外配置，用默认配置跑）。
- `tsc --noEmit` → exit 0；`node scripts/guards/boundaries.mjs` → PASS（1493 文件/0 违例）。
- `node scripts/ops/precommit-gate.mjs` → PASS 2/2（secret 扫描 newHits=0、v0-doc-check）。
- 测试无 `skip/only/todo`；改动文件 `validation.ts` 557 行 <600，`git show --check` 无空白错误。
- 12-18 回放（triage 原件 + 临时 L0 由元数据重构；外部审批人 `PRODUCER-0`/producer 不在名册；临时夹具未入仓）：
  - 无 approvals：candidates=0，02/03 `unconfirmed`，01/04/05 `not-adopt`。
  - 仅批 02/03：candidates=2，仅 `PROP-20261218-02`（5 条验收）与 `-03`（4 条）`would-create`，
    01/04/05 `not-adopt`，skipped=0，stdout 无宿主路径；exit 0。

## 5. 非阻断备注

1. 文档 §8.4 `:271` 写“公司名册（38 人）”，实际 `people[]` 为 29 人，建议改为 29 或去掉人数。
2. 名册分支因角色枚举仅 `lead|producer` 当前不可达（死分支）；已有注释/文档说明，可留待新增角色时启用。
3. 启用前 §8.4 其余检查项（制作人书面批准、首单、生产 yaml 开关、0600 密钥文件与轮换演练）仍须逐项完成。
