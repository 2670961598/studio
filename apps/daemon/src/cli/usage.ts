// ✦ DEV-45 结构刀（studio-dev-78）：本文件自 apps/daemon/src/bin.ts L145-L264 逐字节拆出（纯移动零功能变更；核验=对 git 历史旧路径对应行区间字节一致，仅增本行头注、import 头与 export 关键字）。
//
// 【命令文档单一源】（studio-dev-103 S1a/S6，studio-dev-125 实施）：
//   - SECTION：各命令全文段（-h/--help/help 面与 --help 全文的拼装原料）
//   - CONCISE：各命令简段（错误面/裸命令面——描述+用法行+例+「看全文」指引）
//   - USAGE = USAGE_HEADER + Σ SECTION + USAGE_TAIL（装配式——机械单源，对账闸=
//     apps/daemon/test/cli/help-face.test.ts 断言键集与装配全等）
//   - 增删/改名命令：只回写本文件与 docs/17-§2（main.ts 头注已收敛为指针）

/** 全文段（键序=USAGE 装配序=顶级分发序；每段行尾带换行） */
export const SECTION = {
  init: `  studio-next init <slug> [--name <公司名>] [--dir <目录>] [--template <模板目录>]
      从模板生成公司目录（默认模板 templates/company-2-level）：复制 → 占位替换 → 自检 → git 首提
      --template 可指任意分级模板（templates/company-3..9-level，DEV-14——.studio-next.yaml
      的 template 行为行级键替换，值域不限 2 级模板名）
`,
  'gen-templates': `  studio-next gen-templates [--out <目录>]
      分级公司模板生成器（DEV-14；docs/36-§4 M-A，结构源=docs/33-§3 逐级部门表）：
      渲染 company-{3..9}-level 七套骨架模板（部门树+人事档案六节格式+每根部门 2 定时
      岗+accounts=根部门负责人；花名=命名器确定性生成，种子=模板名冻结）→ 逐套自检
      （loadCompanyDirectory 目录校验 + init 占位恰好一次断言）红即不落盘 → 写盘。
      --out 缺省仓根 templates/；再生成字节零 diff（手改产物会被覆盖——改结构先改
      packages/company/src/level-specs.ts，文档先行）
`,
  company: `  studio-next company add <git-url> [名] [--dir <目录>] [--work-root <根>]
                            [--plugin-root <目录>] [--platform-root <目录>]
                            [--aiws-root <目录>] [--by <动作人>] [--json]
       git 网址即公司（DEV-27；docs/43-§一，v1.1）：真实 git clone → 剥离活性 .git 重建
       本地仓 → schema 校验 → 初始化（localfile 字段 provision+信任锚 trust=false+.AIWS
       员工工作区树+依赖清单自动安装到隔离插件根——绝不写 ~/.dsh）。升级=同 url 再跑
       （镜像同步+幂等——§十-2 四点）。布局：<work-root>/<名>=公司 git 目录；.AIWS/ 与
       var/platform|plugins 在 work-root 下
  studio-next company validate <git-url | 本地路径 | tarball> [--json] [--allow-extra] [--product]
       公司仓库判定器（DEV-32；docs/51 规范正文）：五契约规则集全量——A 目录封闭集 /
       B 逐文件 schema 与值域 / C 交叉引用 / D 依赖 / E 卫生（闸跑克隆产物）。合法=
       PASS+摘要+「可初始化」exit 0；不合法=逐条违规 {规则号,文件,位置,违规描述,
       修复建议} exit 1；判定器自身错误（网络/权限/解包失败）exit 2。--json 走机器面；
       --allow-extra 豁免 A-1 封闭集外路径并留痕；--product 按导入产物面判（.studio-next/
       信任锚合法在场——复验已导入公司用）
  studio-next company create <slug> [名] [--name <公司名>] [--dir <目录>]
                               [--template <模板目录>] [--platform localfile]
                               [--work-root <根>] [--db <库路径>] [--plugin-root <目录>]
                               [--platform-root <目录>] [--aiws-root <目录>] [--by <动作人>]
                               [--dry-run] [--json]
       公司创建编排（DEV-15 / docs/36-§4 M-B 骨架刀）：init→provision→全员建号→jobs 装载→
       插件 provisioning→验收报告，一条命令串完（幂等——同命令再跑=adopt 收敛不重建；
       --dry-run 全相位只出计划零落盘）。布局与 company add 同款：<work-root>/<slug>=公司
       git 目录；.AIWS/ 与 var/platform|plugins|ledger 在 work-root 下
  studio-next company check <目录>
       目录结构校验（studio-dev-103 S2：接棒顶级 validate 的语义——挂载闸，docs/04-§九）：
       合法=摘要+「下一步」exit 0；不合法=逐条「文件:行 [规则] 修法」到 stderr 并 exit 1。
       本命令无旗标；-h/--help/help 预检零副作用
  studio-next company seed <目录> [--slug <slug>] [--by <动作人>] [--note <说明>] [--json]
       补锚（init 通道/手工目录）：落 .studio-next/trust.json trust=false（未批准态）——
       只写锚文件、公司内容零改动；锚已在场/坏锚在场=拒（升级重落归 company add 升级通道；
       坏锚≠无锚，不覆盖坏值——SEC-FC-03）。--by 缺省 cli:company-seed（诚实系统署名）
  studio-next company approve <目录> --by <批准人> [--note <说明>] [--json]
       制作人显式批准信任锚（docs/43-附录A-3）：trust=true + 内容指纹 + 留痕（approve/
       re-approve 幂等）；--by 必填（署名可还原决定人——SEC-SIG-01）。指纹口径=公司内容，
       排除 .studio-next/（锚自指）与 reports/（产出落点）——与 daemon 热载指纹同源。
       批准后显式应用：studio-next reload --company <slug>（锚目录不在自动监听面）；
       公司内容再变→RELOAD_TRUST_DRIFT 拒载+撤销受信位，须重新 approve 再 reload
`,
  validate: `  studio-next validate <目录>
       校验公司目录结构：不合法逐条打印「文件:行 [规则] 修法」到 stderr 并 exit 1
       （兼容别名——已让位 company check，同语义同退码；跑时 stderr 附一行弃用告警，
       后续版本移除——studio-dev-103 S2）
`,
  ledger: `  studio-next ledger drill <库路径>
       删库重建演习（F2-12）：语料写入 → dump → 删库三件套 → 原路径重建 → 比对报告，
       结论「演习 PASS/FAIL」exit 0/1；库路径必须不存在（防误删真实台账）；报告走 stdout 可重定向留证
  studio-next ledger dump <库路径> <输出.jsonl>
       events 全量导出 JSONL（F2-11 单向派生）
  studio-next ledger rebuild <源.jsonl> <目标库>
       JSONL → 新库重放（单事务原子；F2-12）
`,
  acceptance: `  studio-next acceptance record --db <库路径> --company <slug> --ticket <单号> --status pass|return|need-evidence|waived
                                  --by <验收方> --evidence <证据说明/路径> [--signoff lead-verifier|eng0|producer]
                                   [--shadow off|shadow]
       验收结论记录（task-39，提案 task-38）：写一条既有事件词 APPROVE（note \`ACCEPTANCE;status=…\`；
       不新增事件词/表/schema），由派发/CLOSE 闸读取；验收方/证据必填（不伪造），不自动改单。
       status=pass|waived 视为通过；return/need-evidence 不通过（功能类 CLOSE enforce 下 HOLD）。
       分级签收：低风险=lead-verifier；中风险=eng0；高风险/契约/对外=producer（本命令记录签名位）。
       --shadow（ARCH-02 S6）：验收决定旁路影子写 daemon_kv（缺省 shadow；off=零影子写）；
       仅 pass|waived 记 ACCEPTED，return/need-evidence 不冒充已验收。
`,
  candidates: `  studio-next candidates list --db <库路径>
       进化管线现状只读列表（v0.10，docs/16-§四）：汇总行（总数+状态分布）+ 候选逐行
       id/状态/资产类型/blast_radius/version/谱系父/资产路径/diff 哈希（(created_at,id) 升序）；
       库不存在即拒（只读面不代建库）
`,
  provenance: `  studio-next provenance trace <ticket> --db <库路径> --company <slug> [--out-dir <目录>] [--depth N]
  studio-next provenance impact --from <ticket|eventId|alertId> --db <库路径> --company <slug>
                                [--since YYYY-MM-DD|epochMs] [--until …] [--depth N] [--out-dir <目录>]
       Airlock provenance（A+C phase1，observe-only）：只读派生 provenance 图（events/work_records/
       sessions/ticket_mirror/price_snapshots；不新增存储/表/事件词）。trace=单票全链路（dispatch/attempt/
       artifact/merge/close + 审计/告警）；impact=告警/单票影响面（≤2 跳，affected ticket/person/dept/
       artifact/session/commit + direct/inferred/gap 置信与缺口）。事件默认不作节点（只作边证据）。
       输出 <companyDir>/var/reports/provenance/prov-trace|impact-<name>.json|.md（原子写/幂等同字节/
       失败零输出）；note 仅白名单 token 脱敏，artifact 仅 basename+hash 前缀；空图/未知 from exit0 空形状；
       **只观察不动作**（不隔离/不重派/不改单）；坏参数/坏库 exit≠0。口径：docs/quality/provenance.md
`,
  'qa-eval': `  studio-next qa-eval --db <库路径> --company <slug> --date YYYY-MM-DD [--golden-dir <目录>]
                            [--out-dir <目录>] [--golden-version v1] [--baseline qa-report.json] [--models <models.yaml>] [--top N]
       #811 阶段2 golden 评测（observe-only）：读 <companyDir>/var/qa/golden 的 golden+manifest，
       对 target 日窗口算一次通过率/失败原因 JSD+top/耗时漂移/tier 分布/outcome 与 coverage，
       输出 qa-eval/v1 JSON+MD（结论先行、baseline 版本+sha256+样本量；drift 只观测不阻断）。
       --build-golden <目录> 为**显式人工入口**（QA-1 审后运行；已存在即拒、不自动覆盖；
       交付/常规流程绝不自动生成 golden）。只读 node:sqlite（未走 openLedger），不写台账/单据/事件。
       输出默认 <companyDir>/var/reports/qa/qa-eval-<date>.json|.md；--baseline 可载入阶段1 qa-report JSON
       以其窗口指标替代 golden 基线做 drift（golden 仍供 coverage/逐单；版本/sha/builtUntil 保留）。
       坏参数/坏库/坏 golden/坏 baseline exit≠0 零输出。
       口径/版本/人工审流程：docs/quality/golden.md（阶段1：docs/quality/README.md）
`,
  'qa-report': `  studio-next qa-report --db <库路径> --company <slug> [--date YYYY-MM-DD] [--out-dir <目录>]
                             [--log <daemon.log>] [--models <models.yaml>] [--top N]
       #811 阶段1 QA 只读指标报表（observe-only）：从本仓台账只读生成昨日 QA 指标 JSON+Markdown
       （GATE_PASS/GATE_FAIL/STALL/JOB_STALE/ESCALATE/CLOSE 计数、失败原因 top-N、模型/tier 分布、
       单耗时 median/p90；--log 可选 tail 摘要 noop/loop-lag，不参与日期对比）。只 SELECT
       （node:sqlite readOnly，不走 openLedger），不写台账/单据/事件，不做门禁/阻断；
       输出默认 <companyDir>/var/reports/qa/qa-report-<date>.json|.md（不写公司 git 树）；重跑同字节。
       坏日期/坏库 exit 1/2 且零输出。指标定义见 docs/quality/README.md（台账事实源 docs/17-§3）
`,
  jobs: `  studio-next jobs list --db <库路径>
        调度表只读列表（127-A R2，docs/17-§2）：岗逐行 job_id/cron/dept/status/型/
        下跑槽/末跑槽（next_run_at 升序——越窗分诊先看这里）；库不存在即拒（只读面
        不代建库）
  studio-next jobs catchup --db <库路径> --job <job_id>
        手动补跑（127-A 批示④）：next_run_at 推到当下——等价「槽已到期」，下一拍
        scheduler 即物化岗单照常走派发-收割链。只挪槽不派工（到点意图仍走 jobs 源
        tick 面）；停跑根因不在此治（JOB_STALE/LATE_FIRST_RUN 哨兵事件分诊——freshness 源）；
        last_run_at 真实末跑事实不被本命令覆盖
`,
  sandbox: `  studio-next sandbox --db <库路径> --candidate <id> [--command <冻结验收命令>]
                       [--file <变更文件>] [--timeout <ms>] [--root <资产根目录>]
       进化链沙箱执行器（20-§九沙箱环节，src/evolve/sandbox.ts）：临时目录拷贝资产最小集 → 应用
       变更（--file=候选资产整文件替换）→ 跑 --command 冻结验收命令（超时杀进程组）→
       updateVerification 落证据 → proposed 迁移 sandboxed。生产零触碰（结构性保证）；
       判定 PASS/FAIL 均非命令错误（exit 0——红是档案面）；--command 缺省=fail 如实落账；
       --timeout 缺省 60000；--root 缺省当前目录；库不存在即拒（候选必须在库，不代建库）
`,
  cutover: `  studio-next cutover --db <库路径> --candidate <id> --file <新文件> --company <公司slug>
                       [--no-restart] [--no-gray] [--root <资产根目录>] [--actor <actor>]
                       [--dept <部门path>] [--level <1-9>]
       进化链切权执行器（20-§九切权环节，进化链四刀之三，src/evolve/cutover.ts）：approved/promoted
       候选受控上产——双闸（状态∈{approved,promoted} + 判负闸 authorize 写前复跑）→ 备份
       <目标>.bak-<候选id>（回滚锚点保留）→ tmp+rename 原子写 → 读回复核 → approved 迁移
       promoted → SCHEMA_EVOLVE 事件落账（note=候选+资产+旧新 hash）；失败面先回滚再报
       （不留半改态）。切权成功默认开灰度观察窗（kv gray:<候选id>；--no-gray 跳过）。
       --no-restart 抑制重启提示（v0 恒不实际重启——supervisor 看护归运维刀）；
       --root 缺省当前目录；库必须已存在（写面不代建库）
`,
  gray: `  studio-next gray --db <库路径> --candidate <id> [--check | --close] [--root <资产根目录>]
       灰度观察窗三动作（20-§四灰度零事故；进化链四刀之四收官，src/evolve/gray.ts）：缺省=查窗
       （窗状态/阈值/备份锚点，只读）；--check=手动检查（窗内 ESCALATE/CIRCUIT_BREAK 事故
       信号计数 ≥ 阈值 → 自动回滚——备份逐字节恢复+复核+promoted→retired+SCHEMA_EVOLVE 事件
       note=gray-rollback；窗到期无事故 → 关窗=灰度完成可请求制作人过目；守夜中 → 无动作）；
       --close=手动关窗（幂等；关窗不回滚——回滚只由事故阈值触发）。回滚是合法判定结果
       非命令错误（exit 0）；无窗候选/用法错 exit 1；备份锚点按 cutover 定名从 --root（缺省
       当前目录）派生；库必须已存在（写面不代建库）。观察窗驱动接 daemon tick 归真单刀——
       本面为 check+CLI
`,
  postmortem: `  studio-next postmortem --db <库路径> --company <slug> --issue <复盘单号> --input <复盘.json>
                          [--casebook <案例库目录>] [--slug <条目slug>] [--date <YYYY-MM-DD>]
                          [--dept <部门path>] [--level <1-9>] [--actor <actor>]
       复盘归档链（20-§十一复盘→案例库，src/evolve/postmortem.ts）：断路器关联（该单 CIRCUIT_BREAK/
       ESCALATE 台账历史自动进时间线）→ 渲染复盘模板（七节；无「责任人」字段——复盘不追责
       的机制化）→ 写案例库条目（<casebook>/<date>-<slug>.md，缺省案例库=当前目录 docs/casebook；
       条目=现象/根因/解法/预防 + 完整复盘附录）→ 落 POSTMORTEM 事件（note=条目约定路径、
       size、payload_hash）。--input JSON 七件套见 src/evolve/postmortem.ts PostmortemInput；
       --input 必给（复盘正文不可虚构）；库必须已存在（写面不代建库）
`,
  panel: `  studio-next panel --db <库路径> [--port 8791] [--company-dir <公司目录>]
       :8791 只读监控面（v0.3，docs/16-§四）：jobs/runs/workers/事件流（SSE），
       全部读 SQLite 零写；库不存在即拒启；Ctrl-C 优雅关闭
  studio-next panel --portal --company-dir <公司目录> --db <库路径> [--platform-root <平台根>]
                    [--portal-port 8800] [--chatd-socket <socket 路径>] [--chatd-token-file <token 文件>]
                    [--chat-actor <工号>]
       :8800 公司门户（docs/plan/11-公司门户-2026-11-23.md）：概览/单子/聊天/组织/报表
       五读面同端口＋只读 JSON API（/api/stats|activity|tickets|org|reports），自研 CSS 零外网依赖；
       --platform-root 缺省 <companyDir>/../platform（缺=单子面空列表降级，不代建）；
       --chatd-socket 缺省 env WORKBENCH_CHATD_SOCKET（缺=聊天面降级卡，/api/chat/* 503）；
       --chat-actor 聊天缺省操作者（缺省 env PANEL_CHAT_ACTOR，再缺省 PRIME-0；chatd 按房间
       成员校验——非成员/未配均降级不 500）；
       token 仅驻内存；库/公司目录不存在即拒启；监控面 :8791 独立不并入
`,
  overview: `  studio-next overview --company <目录> [--company <目录2> …] [--db <库路径>] [--port 8789]
       :8789 公司概览面（v0.7 读面，docs/04-§七）：挂载公司目录（可多家，校验不过拒绝挂载）
       → /<slug>/ 概览/组织/人事/进度/财务五读面（全 GET 只读、零前端依赖）；
       --db 可选（给出则进度/财务页读台账，必须已存在——只读不代建）；Ctrl-C 优雅关闭
`,
  serve: `  studio-next serve --config <daemon.yaml>
       常驻主循环（v0.5，docs/16-§四）：七相位引擎 + 心跳日志 + SIGINT/SIGTERM 优雅停。
       配置最小面（扁平 YAML 子集）：db / platform(fake|localfile) / company / rootDir / apiPort(0..65535；0=ephemeral，生产单实例写 8788) / tickMs /
       maxActionsPerTick / maxInflight / stallAfterMs / stallAfterMsByExecutor(executor=ms;...) / stallKillAfterAlarms / laneTtlMs / mergeLeaseTtlMs / breakerThreshold /
       autoApprove / seatbeltTier(read-only|workspace-write；缺省 read-only) / seatbeltWriteRoots(引号 JSON 数组，仅 workspace-write) /
       seatbeltAuthorization(谁/何单/何策略，仅 workspace-write 必填) /
       companyDir / jobs / jobPollMs / models / budgetTicketCapUsd / budgetPersonCapUsd / reloadWatch；
       apiPort: 对外 API 监听端口（缺省 0=ephemeral——测试/多实例同机不撞端口；单实例生产写 8788，
       绑定恒 127.0.0.1 环回，v2/14 §四）；启动后以 API-01 GET /v1/company 只读探活，失败=CONFIG_INVALID 拒启；
       jobs: true 起定时岗调度器（v0.4：cron 到点→schedule 意图→主循环，结果落台账）；
       models: <models.yaml> 装载价目表→派发前预算闸估算校准（态 A；缺省态 B=适配器自报），
       预算预留-结算不落即不派（20-§六.8）；companyDir 给定时接 L1 配置热重载（指纹自动+
       reload 手动，reloadWatch 缺省开）；demo 模式=fake 全家桶零外部依赖
       （真 dsh/YouTrack/网关未接线，见 src/assembly/serve.ts 头注）
       配置样例（最小可跑——company create 顺产骨架同款，studio-dev-103 S4C；apiPort 单实例生产写 8788）：
         db: "/abs/work-root/var/ledger.sqlite"
         platform: localfile
         company: "my-corp"
         companyDir: "/abs/work-root/my-corp"
         rootDir: "/abs/work-root/var"
         apiPort: 8788
         tickMs: 1000
         jobs: true
`,
  'taiga-cure': `  studio-next taiga-cure --config <daemon.yaml>
       Taiga 出厂态根治三步一次性运营命令（DEV-49，docs/52-§十 A1→A2→A3；幂等重跑零写零删）：
       A1 项目默认态重指声明集收件态 + A2 存量出厂态单归化 + A3 出厂状态退役（先落全实体
       状态集快照进 <rootDir>/var/ 再 DELETE——删除不可逆，入档后行）。前置 platform: taiga +
       taigaFieldsFile（声明集事实源，缺=拒不猜）；A4 未知态哨在引擎采集相位（非本命令面）。
       daemon 不代写 provision——根治同属 onboard 一次性运营动作（serve.ts wirePlatform 同口径）。
`,
  reload: `  studio-next reload [--company <slug>] [--root <工位根>] [--config <daemon.yaml>] [--timeout <ms>]
       L1 配置热重载手动触发（docs/38-§2 L1 / §4 R-A）：向运行中的 daemon 发重载请求（控制面
       文件通道 <rootDir>/control/reload.request.json）并轮询回执（缺省 15s）——daemon 在拍边界
       重走公司目录装载面（校验→快照→装配器/人员索引/调度岗/署名上下文替换），零进程重启、
       不中断在途单。--company 错家=回执拒绝 exit 1；未挂公司目录=回执 no-company-dir exit 1；
       内容未变=回执 unchanged（幂等，exit 0）。工位根发现序：--root > --config（缺省
       ./daemon.yaml）的 rootDir > 缺省 ./var。
`,
  stop: `  studio-next stop [--reason <事由>] [--root <工位根>] [--config <daemon.yaml>] [--timeout <ms>]
       控制面优雅停机（DEV-9 顺带项）：向运行中的 daemon 发停机请求（控制面文件通道
       <rootDir>/control/stop.request.json）并轮询回执——daemon 在拍边界收到后走自身优雅停
       （停唤起源→在途 drain→worker 整树杀→台账落盘），回执落盘为证。运维不再 kill
       nohup sh -c 外层壳（kill 壳不杀 node 孙进程——孤儿问题从通道面根除）。DEV-41：daemon
       消费请求后改名 .consume（去重位落 daemon_kv 跨重启）——残留请求不再使重启进程一拍自停；
       回执文件保留，轮询按 id 匹配不受影响。超时无回执 exit 1（daemon 未运行/拍太慢/控制面
       目录不符）；工位根发现序与 reload 同款。
`,
  stack: `  studio-next stack status|doctor|up|down|run [旗标]
        公司闭环一命令起停/体检（M5-1 第一刀＋M5-2 Linux 分支＋M5-3 run 前台分支，
        plan/08-§2.2/§三/§八/§九；里程碑5：干净机器零 Docker）。
        status＝只读探测三端点（daemon /healthz，--port 缺省 8788；chatd socket+token 两步
        探针，缺 --company-dir 即跳过不算失败；panel --panel-port 缺省 8791）——绝不启动
        进程；表/JSON（--json）。doctor＝六项体检＋Docker 退役可选提示（node>=24／companyDir 存在／daemon.yaml
        platform=localfile／chatd 三件权限 socket 0700·db·token 0600／备份目录可写／磁盘
        余量≥2GiB；提示项恒绿——Docker 声明退役则 hint 可卸载），缺项 exit 2 逐项明报。up/down 双平台：macOS＝launchd——三 plist
        （__占位符__ 模板实例化；token 0600 首产不覆盖）＋bootstrap（bootout 先行——幂等
        重入）；Linux＝systemd user unit——三枚 .service 写入 ~/.config/systemd/user/
        （--user-units-dir 可注入口；--env-file 可选 EnvironmentFile 行）后 daemon-reload
        ＋enable --now（日志走 journald）。down＝停服三服务（bootout／disable --now），
        单元文件与数据全保留（销毁走 chatd-setup --remove，plan/08-§2.5）。
        run＝前台双进程（M5-3，干净机器无 launchd/systemd 也能起公司闭环）：node 裸跑
        daemon（apps/daemon/src/index.ts --config，--daemon-args 透传）＋chatd（env 四键；
        token 首产 0600 复用不覆盖）两个子进程——不写任何服务管理器；就绪门＝daemon
        /healthz ∧ chatd health 双绿后打 READY daemon=<pid> chatd=<pid>；Ctrl-C/SIGTERM
        优雅停（先 chatd 后 daemon，SIGTERM→宽限→SIGKILL）exit 0；任一子进程意外退出
        或就绪超时→停另一个 exit 1（fail-closed）。前置：--company-dir 必需且存在、
        daemon.yaml platform=localfile（--config 可指位；探针端口缺省=其 apiPort 再缺省
        8788，0=ephemeral 拒跑）、--deploy-root 缺省仓根推导；healthz 端口已有 daemon
        在跑=拒跑不触碰（--no-chatd 只跑 daemon；--ready-timeout-ms 缺省 60000、
        --stop-timeout-ms 缺省 8000）。run=临时/CI/干净机器烟测面，常驻服务走 up。
        其余平台或 Linux 无 systemd user 会话（/run/systemd/users/<uid>）exit 3；up/down
        默认 dry-run 零副作用，写盘/launchctl/systemctl 需显式 --apply；路径全显式入参
        （--company-dir/--deploy-root/--label-prefix/--guardian-config…），缺省值运行时
        推导（仓内零主机路径）。退出码：0=成功；1=用法错/前置缺件/status 探针失败/up
        加载失败／run 就绪超时或子进程崩溃（fail-closed）；2=doctor 缺项；3=up/down
        平台或服务管理器不支持。
`,
} as const

/**
 * 简段（错误面/裸命令面）：描述一行 + 用法行 + 一个例子 + 看全文指引。
 * 键集必须与 SECTION 全等（对账闸=help-face.test.ts）；每段行尾带换行。
 */
export const CONCISE = {
  init: `init <slug> —— 从模板生成公司目录（默认模板 templates/company-2-level）：复制→占位替换→自检→git 首提
  studio-next init <slug> [--name <公司名>] [--dir <目录>] [--template <模板目录>]
  例：studio-next init my-company（--template 可指 company-3..9-level 分级模板——DEV-14）
  本命令全文：studio-next init --help
`,
  'gen-templates': `gen-templates —— 分级模板生成器：渲染 company-{3..9}-level 七套骨架（docs/33-§3 逐级部门表+确定性花名），逐套自检红即不落盘
  studio-next gen-templates [--out <目录>]
  例：studio-next gen-templates（--out 缺省仓根 templates/；再生成零 diff——种子冻结）
  本命令全文：studio-next gen-templates --help
`,
  company: `company <子命令> —— 公司面命令组：add（git 网址即公司导入）/ approve（制作人批准信任锚）/ seed（补锚 trust=false）/ validate（仓库判定器）/ create（一条命令创建编排）/ check（目录结构校验——接棒顶级 validate）
  例：studio-next company add <git-url> my-corp
  本组全文：studio-next company --help（各子命令 -h 看分面全文）
`,
  validate: `validate <目录> —— 校验公司目录结构（兼容别名——已让位 company check；同语义同退码，跑时附弃用告警）
  例：studio-next validate ./my-company（推荐改用 studio-next company check ./my-company）
  本命令全文：studio-next validate --help
`,
  ledger: `ledger <子命令> —— 台账面命令组：drill（删库重建演习）/ dump（events→JSONL 导出）/ rebuild（JSONL→新库重放）
  例：studio-next ledger drill ./new-ledger.sqlite
  本组全文：studio-next ledger --help（各子命令 -h 看分面全文）
`,
  acceptance: `acceptance <record> —— 验收结论记录（task-39）：写既有 APPROVE 事件，供派发/CLOSE 验收闸读取；不自动改单
  studio-next acceptance record --db <库路径> --company <slug> --ticket <单号> --status pass|return|need-evidence|waived --by <验收方> --evidence <证据> [--signoff lead-verifier|eng0|producer] [--shadow off|shadow]
  例：studio-next acceptance record --db var/ledger.sqlite --company my-corp --ticket ISSUE-7 --status pass --by verifier --evidence "REPORT#L12;verify:v2 exit0"
  本命令全文：studio-next acceptance --help
`,
  candidates: `candidates list —— 进化管线现状只读列表（汇总+逐行候选档案；只读面不代建库）
  studio-next candidates list --db <库路径>
  例：studio-next candidates list --db var/ledger.sqlite
  本命令全文：studio-next candidates list --help
`,
  provenance: `provenance <trace|impact> —— Airlock 只读派生 provenance 图（observe-only：trace 单票全链路 / impact 告警影响面 ≤2 跳；不写台账/不动作）
  studio-next provenance trace <ticket> --db <库路径> --company <slug> [--out-dir <目录>]
  studio-next provenance impact --from <ticket|eventId|alertId> --db <库路径> --company <slug> [--since YYYY-MM-DD] [--until YYYY-MM-DD]
  例：studio-next provenance trace studio-dev-1234 --db var/ledger.sqlite --company studio-dev
  本命令全文：studio-next provenance --help（各子命令 -h 看分面）
`,
  'qa-eval': `qa-eval —— #811 阶段2 golden 评测（observe-only：只读/不写台账/不做门禁；drift 不阻断；JSON+MD）
  studio-next qa-eval --db <库路径> --company <slug> --date YYYY-MM-DD [--golden-dir <目录>] [--out-dir <目录>] [--models <models.yaml>]
  studio-next qa-eval --build-golden <目录> --db <库路径> --company <slug> [--count 80] [--until YYYY-MM-DD] [--version v1]（显式人工入口，已存在即拒）
  例：studio-next qa-eval --db var/ledger.sqlite --company my-corp --date 2026-11-10
  本命令全文：studio-next qa-eval --help
`,
  'qa-report': `qa-report —— #811 QA 只读指标报表（observe-only：只 SELECT/不写台账/不做门禁；JSON+MD；默认 <companyDir>/var/reports/qa/）
  studio-next qa-report --db <库路径> --company <slug> [--date YYYY-MM-DD] [--out-dir <目录>] [--log <daemon.log>] [--models <models.yaml>] [--top N]
  例：studio-next qa-report --db var/ledger.sqlite --company my-corp --date 2026-11-10
  本命令全文：studio-next qa-report --help
`,
  jobs: `jobs <子命令> —— 调度岗面命令组（127-A R2）：list（调度表只读列表）/ catchup（手动补跑——next_run_at 推到当下，下一拍 scheduler 照常物化）
  例：studio-next jobs catchup --db var/ledger.sqlite --job hf-finance-daily
  本组全文：studio-next jobs --help（各子命令 -h 看分面全文）
`,
  sandbox: `sandbox —— 进化链沙箱执行器（候选资产+同目录测试→跑冻结验收命令→落证据；生产零触碰）
  studio-next sandbox --db <库路径> --candidate <id> [--command <冻结验收命令>] [--file <变更文件>] [--timeout <ms>] [--root <资产根目录>]
  例：studio-next sandbox --db var/ledger.sqlite --candidate cand-1 --command "bun run test"
  本命令全文：studio-next sandbox --help
`,
  cutover: `cutover —— 进化链切权执行器（approved/promoted 候选受控上产：双闸→备份→原子写→复核→迁移→落账；失败先回滚）
  studio-next cutover --db <库路径> --candidate <id> --file <新文件> --company <公司slug> [--no-restart] [--no-gray] [--root <资产根目录>] [--actor <actor>] [--dept <部门path>] [--level <1-9>]
  例：studio-next cutover --db var/ledger.sqlite --candidate cand-1 --file new-file.ts --company my-corp
  本命令全文：studio-next cutover --help
`,
  gray: `gray —— 灰度观察窗三动作（缺省查窗；--check 手动检查含自动回滚；--close 手动关窗；回滚是合法判定 exit 0）
  studio-next gray --db <库路径> --candidate <id> [--check | --close] [--root <资产根目录>]
  例：studio-next gray --db var/ledger.sqlite --candidate cand-1 --check
  本命令全文：studio-next gray --help
`,
  postmortem: `postmortem —— 复盘归档链（断路器关联→渲染复盘模板→写案例库条目→落 POSTMORTEM 事件；--input 必给）
  studio-next postmortem --db <库路径> --company <slug> --issue <复盘单号> --input <复盘.json> [--casebook <案例库目录>] [--slug <条目slug>] [--date <YYYY-MM-DD>] [--dept <部门path>] [--level <1-9>] [--actor <actor>]
  例：studio-next postmortem --db var/ledger.sqlite --company my-corp --issue ISSUE-7 --input review.json
  本命令全文：studio-next postmortem --help
`,
  panel: `panel —— :8791 监控面（jobs/runs/workers/事件流 SSE 全读零写；库不存在即拒启；--company-dir 目录不存在即拒启）
  studio-next panel --db <库路径> [--port 8791] [--company-dir <公司目录>]
  例：studio-next panel --db var/ledger.sqlite --company-dir /path/to/company（含 --company-dir 时装配对话页）
  studio-next panel --portal --company-dir <公司目录> --db <库路径> [--platform-root <平台根>] [--portal-port 8800] [--chatd-socket <socket>] [--chatd-token-file <文件>] [--chat-actor <工号>]
       :8800 公司门户（docs/plan/11）：概览/单子/聊天/组织/报表五读面＋只读 API；平台/chatd 缺=降级不拒启
  本命令全文：studio-next panel --help
`,
  overview: `overview —— :8789 公司概览面（挂载公司目录→/<slug>/ 概览/组织/人事/进度/财务五读面，全 GET 只读）
  studio-next overview --company <目录> [--company <目录2> …] [--db <库路径>] [--port 8789]
  例：studio-next overview --company ./my-company
  本命令全文：studio-next overview --help
`,
  serve: `serve —— 常驻主循环（七相位引擎+心跳；SIGINT/SIGTERM 优雅停；配置=扁平 YAML 子集，样例见全文）
  studio-next serve --config <daemon.yaml>
  例：studio-next serve --config var/daemon.yaml
  本命令全文：studio-next serve --help
`,
  'taiga-cure': `taiga-cure —— Taiga 出厂态根治三步一次性运营命令（A1 默认态重指+A2 存量归化+A3 状态退役；幂等重跑零写零删）
  studio-next taiga-cure --config <daemon.yaml>
  例：studio-next taiga-cure --config var/daemon.yaml
  本命令全文：studio-next taiga-cure --help
`,
  reload: `reload —— L1 配置热重载手动触发（向运行中 daemon 发重载请求并轮询回执；零进程重启）
  studio-next reload [--company <slug>] [--root <工位根>] [--config <daemon.yaml>] [--timeout <ms>]
  例：studio-next reload --company my-corp
  本命令全文：studio-next reload --help
`,
  stop: `stop —— 控制面优雅停机（向运行中 daemon 发停机请求并轮询回执；替代 kill 外层壳）
  studio-next stop [--reason <事由>] [--root <工位根>] [--config <daemon.yaml>] [--timeout <ms>]
  例：studio-next stop --reason "维护窗口"
  本命令全文：studio-next stop --help
`,
  stack: `stack —— 公司闭环一命令起停/体检（status 三端点只读探测／doctor 六项体检＋Docker 退役可选提示／up·down 走 launchd 或 systemd user／run 前台双进程；M5-1＋M5-2＋M5-3）
  studio-next stack status|doctor|up|down|run [--company-dir <公司目录>] [--json] [--apply] [其余旗标]
  例：studio-next stack doctor --company-dir /abs/work-root/my-corp（体检缺项 exit 2）；
      studio-next stack run --company-dir /abs/work-root/my-corp（前台 daemon+chatd，Ctrl-C 优雅停）
  本命令全文：studio-next stack --help
`,
} as const

export const USAGE_HEADER = `studio-next —— Studio Next 框架 CLI（v0.1）

用法：
`

export const USAGE_TAIL = `默认值：--dir 缺省 ./<slug>；--name 缺省 <slug>；--port 缺省 8791（panel）/ 8789（overview）；--portal-port 缺省 8800（panel --portal；覆盖 --port）
语法位：位置参数=必给先给（init <slug>；company add <git-url> [名]）；旗标=--key value 或
  --key=value（两式同效）；布尔旗标无值（--dry-run/--json/--apply/--allow-extra/
  --product/--no-restart/--no-gray/--check/--close/--portal）；-h/--help/help 任何位置=该命令帮助面（先于
  参数解析，零副作用）
旗标同义：-h ≡ --help ≡ help；--flag=value ≡ --flag value；短旗标仅 -h 与 -V（版本）
退出码：0=成功/显式求助/判定红是档案面（sandbox 判 FAIL、gray 自动回滚——链走完即 0）；
  1=用法错（缺参/未知旗标/未知子命令/裸命令）/校验或判定不通过/库不存在（不代建库）/
  超时无回执（reload/stop）／stack 前置缺件与 status 探针失败／stack run 就绪超时或
  子进程崩溃（fail-closed）；2=命令自身错误：company
  validate 判定器自身错误（网络/权限/解包失败）与 serve 运行中断（tick 异常——错误明细已
  先行打日志）／stack doctor 体检缺项（逐项明报）；3=stack up/down 平台或服务管理器不支持
  （非 macOS launchd／非 Linux systemd user，或 Linux 无 systemd user 会话——plan/08-§八）
版本：studio-next --version 或 -V（读 apps/daemon/package.json，单行 studio-next <版本>）
文档：docs/04-公司目录与等级体系.md §二/§七/§九；docs/16-技术实现与里程碑.md §四；docs/02-需求-框架面.md F2-11/F2-12；docs/17-整体技术设计.md §8`

/** 全文=头部+Σ全文段+尾部（装配式单源；勿手写全文——S1a） */
export const USAGE: string = USAGE_HEADER + Object.values(SECTION).join('') + USAGE_TAIL
