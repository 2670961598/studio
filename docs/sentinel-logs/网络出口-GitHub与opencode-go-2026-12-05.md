# 网络出口异常：直连 HTTPS 被 fake-IP 拦截；GitHub API 走 7897 代理恢复；opencode-go 探测失败（2026-12-05 20:20）

## 现象
- `curl https://api.github.com / https://github.com / https://www.google.com` 全部 `000` + `SSL_ERROR_SYSCALL`；DNS 解析为 `198.18.0.81`（fake-IP 网段）；
- 本地代理端口：**7890 已不可用**（API 返回 000），**7897 可用**（`api.github.com` 200）；
- 因此 `python3 /tmp/api-git-push.py` 直连失败 3 次；改用 `HTTPS_PROXY=http://127.0.0.1:7897` 后推送成功：远端 dev=`133d068a`（= 本地 HEAD）；
- git smart HTTP 即使走 7897 仍 `403`（既有风控），继续用 API 兜底。

## 模型侧（重要）
- **opencode-go 探针失败**：`dsh headless` 切 `opencode-go/deepseek-v4.1-flash` → `ECONNRESET`（TLS 握手前断开）——与套餐无关，属当前网络出口/代理路由问题；
- **GLM 主路径正常**：默认 headless 探针返回「可用」（tokens 7,315，无错误）；生产 20:00 批仍正常 CLOSE，worker 交付未受影响；
- 结论：当前 **opencode-go high fallback 实际不可用**（待网络修复）；GLM 主源可用，业务不受影响。

## 处置
- 本机/工具链 GitHub 操作临时统一走 `HTTPS_PROXY=http://127.0.0.1:7897`；
- 需制作人/运维检查 Clash/代理软件：为何 7890 挂、system proxy 为空、直连被 fake-IP 拦；确认 7897 是当前有效出口后再决定是否恢复 opencode-go；
- 未改生产配置/未重启；新增 task-214 跟踪网络出口与 provider 路由。

## 证据
- curl 三站 000；`api.github.com` DNS 198.18.0.81；7890/7897 连通性测试；
- push 日志：直连 EOF×3 → 7897 成功 `133d068a`；
- dsh probes：opencode-go ECONNRESET；GLM「可用」；
- 远端 dev=`133d068a`。
