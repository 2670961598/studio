# 事故：tierExecutors 误配导致 daemon 拒启（2026-12-21 15:45–15:51，Lead 配置操作错误）

## 一、时间线（本地 +08）
- 15:45:19 生产 0 在途、配额窗口将到期；为修复「low 档实际走 GLM/opencode-go 未用」执行配置 A：备份 `daemon.yaml.bak-tierfix-20261221-1545`，将 `tierExecutors` 改为 `{"high":"dsh-high","mid":"dsh","low":"dsh-low"}`，`launchctl kickstart -k` 重启。
- 15:45–15:50 daemon 启动失败：`daemon.yaml：tierExecutors.high 须为 ENU-88 执行器（实得 dsh-high）`；`/healthz` 无响应，launchd 进程反复退出（日志栈 `coerceServeConfig`/`parseDaemonConfig`）。
- 15:49:30 从备份还原 `tierExecutors` 为原值 `{"high":"dsh","mid":"dsh","low":"dsh"}`，重启。
- 15:48:40（事故窗口内）GLM/opencode-go 配额窗口到期；15:51:04 新 daemon **PID 68359 healthy**（chain reverify 76s），routing 全源 available；15:51:54 恢复派发（LOCAL-1726/1740 running；已派发 2）。
- 影响窗口约 **5–6 分钟**；事故前 0 在途，**未杀 worker、无在途单被中断、无数据丢失**；队列 新单 119 / 已交付 3171 未变（恢复后 2 单派发）。

## 二、根因
- `config.ts` 校验 `tierExecutors` 值必须在 ENU-88 `EXECUTOR_VALUES`（`dsh|claude|codex|kimi|agy`）内；`dsh-high`/`dsh-low` 是代理 agent.yaml 的档位位名，不是 ENU-88 执行器值。
- `tierExecutors` 是「档位→执行器家族显式覆盖」；其值 `dsh` 会直接选 `dsh` 适配器（不带档位 overlay），因此 low/high 实际使用 dsh 的 profile 缺省模型（GLM-5.3）。
- 要用到 agent.yaml 的 `dsh-high`/`dsh-low`（各自带 tier overlay），正确方式是**不配置该档的 tierExecutors**（引擎回退 `<family>-<tier>`）；这是 12-19 事故记录里 A 方案表述不准确之处（写成了 dsh-high/dsh-low）。
- 配置写入前未先跑 `config` 校验/DRY 检查，直接重启，导致本次短暂拒启——Lead 操作错误，已如实留档。

## 三、当前状态
- 生产已恢复：daemon 68359、routing 全 available（GLM-5.4/5.3、go-dsflash）、已派发 2；`tierExecutors` 已还原为全 dsh。
- 未修复项：low 仍实际走 GLM（profile 缺省）+ high 走 GLM-5.3（非 5.4）；**正确修法 = 移除 tierExecutors 行（或对 high/low 不配置）**，需在无在途窗口验证（重启会中断在途，禁止）；待执行。
- 12-18 起积压的 96 task + 23 bug 新单正在恢复派发；PLN 12-19/20/21 三张报告单分别在第 20/53/86 位；恢复后逐拍消化。

## 四、教训/改进
1. 生产 yaml 变更前先做本地 config 校验（用同版本代码加载 daemon.yaml 或最小 dry-run），确认通过后再重启；
2. 档位覆盖语义以 `model-tier.ts`/`tier-executors.md` 为准：**ENU-88 值只能选家族；档位位名不能用**；要用 dsh-high/low 应**不配置** tierExecutors；
3. 重启前查在途=0；优先无在途窗口（本次事故前满足）；
4. 事故窗口与配额恢复重叠，恢复后观察 2 拍确认无副作用（15:51:54 已派发 2 单 running）。
