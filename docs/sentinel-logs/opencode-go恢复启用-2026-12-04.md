# opencode-go 套餐恢复 → high 档 fallback 重新启用（2026-12-04 16:41）

**结论：套餐已恢复；配置已热切生效（无需重启）。**

## 一、恢复验证（Lead 实测）
- 2026-12-04 16:35 用 dsh headless 探针切 `provider=opencode-go / model=deepseek-v4.1-flash`，返回「可用」；usage input 7,275 / output 16 / cacheRead 256 tokens，**无 429/额度错误**；
- dsh headless profile 的 opencode-go provider 配置仍在（key 走 `~/.dsh/.credentials.yaml`，未落盘/未入仓）。

## 二、配置变更（host 文件，非仓库）
- 文件：`models.yaml`（三档供给）；
- 备份：`models.yaml.bak-ocgo-20261204-164122`（2255 bytes，原文件）；
- 变更：`tiers.high.sources` 追加 **go-dsflash**（provider `opencode-go`、model `deepseek-v4.1-flash`、priority 30、price 0.015/0.06、cooldown 60s）；头注加恢复说明；**mid/low/roles/tierExecutors 未动**；
- 解析校验：`parseModelsYaml` 通过；相邻 models/routing 测试 42/42 + 35/35 全绿（builder 预验证；写入后 healthz 已见源）。

## 三、生效方式与证据
- `models-hot-swap` 每拍 hash 检测 → 写入后 1–2s 热切（pid 77720 不变）；
- daemon 日志：`[models-hot-swap] 已热切：high=glm/GLM-5.4、mid=glm/GLM-5.3、low=glm/GLM-5.3-Flash；overlay 已重写（下一次 spawn 生效）；台账 SCHEMA_EVOLVE …`；
- healthz `routing.sources` 现含 `high: glm-54@10 / glm-main@20 / **go-dsflash@30 (opencode-go, enabled, available)**`；
- 回滚：把 backup 文件覆盖回 `models.yaml` 即可（同样热切）。

## 四、边界
- 当前仅 **high 档第三顺位 fallback**（沿用历史 11-23 配置口径）；mid/low 仍 GLM；
- 若要让 mid/low 主源改 opencode-go（省 GLM 额度）需制作人另令；
- 未改仓库代码/契约/事件词；未重启生产。
