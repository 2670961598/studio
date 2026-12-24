/**
 * serve/config-types —— serve 配置形状与缺省（纯类型/常量面）
 *
 * 依据（实现单引用）：docs/20-§十五.三（600 行阈：config.ts 拆件，行为零漂移）；
 *   docs/17-§2（主循环七相位——配置面不增删相位）；docs/17-§6（收割四要件——配置面零判据变更）。
 *
 * 边界：本件只放 ServeConfig 形状与 DEFAULT_SERVE_CONFIG；解析/交叉校验仍在 config.ts。
 * 拆件前 config.ts 600/600（零余量）；拆后原文件余量 ≥50（阈 600），本件 <600。
 */
import type { SeatbeltGrant } from '@studio-next/adapters'
import type { SelectionChain } from '@studio-next/adapters/bindcard'
import { ENGINE_CONFIG_DEFAULTS } from '../../engine/engine.ts'
import { DEFAULT_ACCEPT_RELEASE_SHADOW_MODE, type AcceptReleaseShadowMode } from '../../engine/accept-release/shadow.ts'
import { HR_SERVE_DEFAULTS, type HrServeConfig } from '../hrsync/config.ts'
import { RESTART_SERVE_DEFAULTS, type RestartServeConfig } from '../serveconfig/restart.ts'
import type { SignatureServeConfig } from '../serveconfig/signature.ts'
import type { AuthorityServeConfig } from '../serveconfig/authority.ts'
import type { AnchorAbsenceDeclaration } from '../../control/hot-reload.ts'
import type { RootGrantAbsenceDeclaration } from './root-grant-absence.ts'
import { PROPOSAL_AUTO_DEFAULT_ALLOWLIST, type ProposalAutoCreateMode, type ProposalAutoImplementMode, type ProposalL3Config } from '../../control/proposal-import/types.ts'

/** L2 人工确认建单桥配置（task-223；docs/quality/proposal-import-l2.md §5；缺省全关） */
export interface ProposalImportServeConfig {
  enabled: boolean
  p0DailyCap: number
  p1DailyCap: number
  requestFile: string
  approvalsFile: string
  /** 受控审批密钥文件路径（可选；相对 rootDir 或绝对路径；env STUDIO_PROPOSAL_IMPORT_APPROVAL_KEYS_FILE 覆盖） */
  approvalKeysFile?: string
}

/** 提案程序总闸/L2 子闸/L3 自动日帽（缺省关；L2 面条件=program.enabled && l2 && import.enabled） */
export interface ProposalProgramServeConfig {
  enabled: boolean
  l2: boolean
  autoCreateDailyCap: number
  /** 部件 A 自动实现日帽（0..1，缺省 1；>1/负值/非整数拒启） */
  autoImplementDailyCap: number
}

/** L3 自动建单触发/白名单缺省（docs/quality/proposal-import-l3.md §5；timezone 缺省=daemon 本地） */
export interface ProposalL3ServeConfig extends ProposalL3Config {}


/**
 * serve 配置（v0 最小面；引擎子配置并入扁平键）。hr* 人事同步器键子面在
 * assembly/hrsync/config.ts 的 HrServeConfig（DEV-48，docs/52-§九——此处 extends 收平）。
 */
export interface ServeConfig extends HrServeConfig, RestartServeConfig, SignatureServeConfig, AuthorityServeConfig {
  /** 提案程序总闸/L2 子闸（task-223；缺省 enabled=false/l2=false） */
  proposalProgram: ProposalProgramServeConfig
  /** L2 人工确认建单桥（task-223；缺省 enabled=false；密钥/名单运行时注入不在 yaml） */
  proposalImport: ProposalImportServeConfig
  /** L3 自动建单开关枚举（false|canary|on；缺省 'false'；bool true/未知值拒启） */
  proposalAutoCreate: ProposalAutoCreateMode
  /** 部件 S：L3 来源 hold 闸（缺省 false=不装配零读取；仅裸 bool，坏值 CONFIG_INVALID 拒启） */
  proposalSourceHold: boolean
  /** 部件 A：L4 自动放行闸（false|canary|on；缺省 false=不装配零读取；bool true/未知值拒启） */
  proposalAutoImplement: ProposalAutoImplementMode
  /** L3 触发/白名单配置（缺省关；仅 canary/on 且 L2 交叉闸开时读取） */
  proposalL3: ProposalL3ServeConfig
  /** 台账库路径（不存在则建库+migrate——store openLedger 语义） */
  db: string
  /** 协作平台：fake（demo）| localfile（docs/23 LocalFile 平台）| taiga（docs/30 推荐 + docs/32 真机试点；接入点见 wirePlatform） */
  platform: 'localfile' | 'taiga' | 'fake'
  /** 公司 slug（events/intents/mirror 的 company 维） */
  company: string
  /** 主绑定执行器（v2/07 §一 默认=dsh；可选 kimi 等 ENU-88 值；缺省 dsh——零漂移） */
  primaryExecutor?: string
  /** task-100：档位→执行器名（high/mid/low；缺省/未注册回退现逻辑） */
  tierExecutors?: Readonly<Partial<Record<'high' | 'mid' | 'low', string>>>
  /**
   * daemon 工位根（tmp/instructions、platform、控制面等 daemon 自管面落此）。
   * 派发 workspace 归 .AIWS 员工家（DEV-28，docs/43-§五）——根推导见 aiwsRoot。
   */
  rootDir: string
  /** 对外 API 监听端口（MIG-06 装配欠账收口；docs/v2/14 §四）：**缺省 0＝ephemeral**（不抢 :8788；
   *  测试/多实例同机不撞端口）；生产在 daemon.yaml 显式指定 8788。绑定地址恒 127.0.0.1（v2/14 §四
   *  默认环回 fail-closed——LAN 暴露需显式旗标，当前未落位＝缺口，不默认监听 0.0.0.0）。 */
  apiPort?: number
  /** .AIWS 员工工作区树根（DEV-28，docs/43-§五+§十9）：缺省推导=显式本键 > dirname(companyDir)/.AIWS
   *  （公司根，生产形态——与公司 git 目录/var 平级）> `<rootDir>/.AIWS`（demo 无公司目录）。
   *  per-company 不并树：根归属标记异 slug 拒启动。 */
  aiwsRoot?: string
  /** 自动派工分配器开关（studio-dev-345；缺省关=行为零变） */
  autoAssign?: boolean
  /** 派工排除工号（studio-dev-775/C2）：分号/逗号清单；缺省不排除 */
  autoAssignExcludePeople?: readonly string[]
  /** 派工排除岗位名（studio-dev-775/C2，精确匹配 people[].role）；缺省不排除 */
  autoAssignExcludeRoles?: readonly string[]
  /** 执行类单据监控岗位（775/C3）：这些岗位被指派含执行关键词单据时 ESCALATE；缺省关 */
  executionGuardRoles?: readonly string[]
  /** 执行类关键词覆盖（775/C3；缺省内置 deploy/release/tag/push 等） */
  executionGuardKeywords?: readonly string[]
  /** 拍间隔 ms */
  tickMs: number
  /** 并发三闸 */
  maxActionsPerTick: number
  maxInflight: number
  /** 在工静默告警阈值 ms */
  stallAfterMs: number
  /** STALL 响置咬合阈（DEV-44，2026-10-20 三例实证：看门狗只叫不咬）：同 attempt 内告警达 N 次 →
   *  整树杀在途 worker（stop 通道同款 kill 链）+ 工位收口 + 回首批位重派 attempt+1（rescan 兜底）；
   *  无在途句柄=GATE_FAIL（WORKER_DEAD）收口。0=关；缺省 2。 */
  stallKillAfterAlarms: number
  /** 按 executor 分级静默阈值（studio-dev-505；`executor=ms;...` 单行字符串；缺省/未命中回退 stallAfterMs；装载期解析即验——空段/坏键/重复键/非正整数一律拒启 fail-closed，不静默忽略）。 */
  stallAfterMsByExecutor?: Readonly<Record<string, number>>
  /** 收割相位每工位每拍泵流时间片 ms（DEV-9 P1 冻结修复，docs/17-§2 拍有界；须 ≪ tickMs） */
  harvestSliceMs: number
  /** 泳道租约 TTL ms */
  laneTtlMs: number
  /** 泳道容量表（LOCAL-329 泳道容量域，docs/quality/lane-capacity.md）：lane→并发槽位；缺省 {}＝
   *  全泳道容量 1（单持有者旧语义，零行为变）。daemon.yaml `laneCapacity` JSON 对象解析即验——
   *  键非空、1..8 整数、坏值启动拒（CONFIG_INVALID fail-closed，同 stallAfterMsByExecutor 风格）。 */
  laneCapacity?: Readonly<Record<string, number>>
  /** 合并租约 TTL ms（202-P4：TTL+每拍续租+死主回收；缺省同泳道 30min） */
  mergeLeaseTtlMs: number
  /** 断路阈值 N */
  breakerThreshold: number
  /** 断路半开冷却窗 ms（DEV-46：熔断后停重派至窗过→放行一次半开试探；0=即试探） */
  breakerCooldownMs: number
  /** 镜像对账重决策节流（DEV-42①，2026-10-20 哨查）：每 N 拍把非闭环（未 CLOSE）mirror 单
   * 补进决策候选——活动驱动候选只看「有新活动」，被三闸顺延且活动已被游标消费的单会
   * 永久搁置（实测 9 单零事件滞留数小时）。0=关；缺省 30。 */
  mirrorRescanEveryTicks: number
  /** demo 自动批（真制作人批准信号经网关动作词归一） */
  autoApprove: boolean
  /** 验收口径模式（task-39）：off|observe|enforce（缺省 observe） */
  acceptanceEnforce: 'off' | 'observe' | 'enforce'
  /** 存量判定线 epoch ms（缺省=首次启动时间，daemon_kv 持久化） */
  acceptanceEnforceSince?: number
  /**
   * ARCH-02 S6 不可变验收发布链影子写模式（docs/sentinel-logs/提案-ARCH02-…-2026-11-28 §8.2）：
   * off|shadow，缺省 shadow（R2 裁决）——旁路写 daemon_kv，零写 records/零升 schema/零阻断 CLOSE；
   * 回滚第一步＝置 off（零影子写）。
   */
  acceptReleaseShadowMode: AcceptReleaseShadowMode
  /**
   * 验收闸门超时 ms（task-138，公司级可配；docs/quality/验收超时配置与调优.md）：
   * 真验收闸门逐条冻结验收命令的执行超时（gate runShell + 合并跑门禁同值——单一生效值双消费）。
   * 整数 1000..3600000（非法=CONFIG_INVALID 拒启 fail-closed，不静默取缺省）；
   * 缺省不配=ACCEPTANCE_GATE_TIMEOUT_MS（60s，真源在 engine/gate.ts——本处不复制数值）。
   */
  acceptanceTimeoutMs?: number
  /** 批示归一层·制作人账号（studio-dev-171，docs/18-§2.5）：批示豁免位（§2.3 任意
   * 介入不受限——含派单律）；缺省=未知 actor 面 fail-closed 拒 */
  directiveProducer?: string
  /** 批示归一层·组织锚白名单（分号分隔工号/账号）：部长外的固定白名单位；缺省=仅部长面 */
  directiveWhitelist?: string
  /** 定时岗调度开关（v0.4，16-§四）：true=scheduler + engine 同栈起（demo 样例岗见 DEMO_SNAPSHOT）。
   *  v0.8 地基起 jobs 兼作 scheduler 源开关（22-§一/§二：注册表注册并随 startAll 起） */
  jobs: boolean
  /** 调度轮询间隔 ms（22-§二「节奏可配」；缺省 15 秒） */
  jobPollMs: number
  /** matrix @唤醒源开关（22-§二；缺省关）：true 时经**注入工厂**装配（buildServeRuntime opts.matrixSource）——
   *  daemon 不强依赖 @studio-next/matrix（装配单元注入 createMentionSource 产物；start/stop 签名对齐
   *  InvokeSource 端口即可接入）。开而未注入工厂=CONFIG_INVALID 拒启动（不静默空转）。 */
  matrix: boolean
  /**
   * matrix homeserver 基址（105-刀A A-3；matrix: true 时必配）：如 http://127.0.0.1:8008。
   * daemon.yaml 只配非敏感面——bot 密码**永不入 yaml**，经 env MATRIX_BOT_PASSWORD 供给（21A D5：密码红名单；apps/boot 读取）。
   */
  matrixHomeserverUrl?: string
  /** matrix bot 账号 user_id（@slug-bot:server；matrix: true 时必配） */
  matrixUserId?: string
  /** 监听房间白名单（分号分隔 room_id；缺省=bot 可见全部已加入房间）——扁平 YAML 不收列表 */
  matrixRooms?: string
  /** 角色词映射（分号分隔 角色词=工号，如 宰相=PRIME-0;制作人=PRODUCER-0；③混合语义源侧面） */
  matrixRoles?: string
  /** data-change 路由表登记位（129-A；分号对 变更类型=工号，如 入=HR-1;升=PLN-1；org-config 接线归拆单 C） */
  dataChangeRoutes?: string
  costThresholdTarget?: string // 129-D 缺省指派逃生位（org-config hooks.cost_threshold.target 规范位）
  costThresholdLane?: string // 129-D 泳道逃生位（org-config hooks.cost_threshold.lane 规范位）
  /** 轮询间隔 ms（缺省 3000——源节奏；@studio-next/matrix adapter 同名缺省） */
  matrixPollMs?: number
  /** 增量 sync 长轮询超时 ms（缺省 25000——空闲期挂连接，A-4；基线拉取恒 0） */
  matrixSyncTimeoutMs?: number
  /**
   * @唤醒源选型（M4-1 接线收口，team task-136；docs/plan/07-…-2026-11-19.md §5.4）：
   * 'matrix'（缺省——生产现状零漂移，仍由 matrix: true 门控）| 'chatd'（workbench-chatd
   * 唤起源，自身即门控，socket 见 chatdSocket）。非法值解析即拒（CONFIG_INVALID）；
   * 'chatd' 与 matrix: true 互斥（双唤起源=双写拒启——M4 双跑走影子工具不走配置双开）。
   */
  mentionSource: 'matrix' | 'chatd'
  /**
   * chatd Unix socket 路径（mentionSource: chatd 时生效）：显式配置须绝对路径（相对=拒启）；
   * 缺省推导 `<companyDir>/var/workbench/chat.sock`（无 companyDir 又未配=拒启，不猜 cwd）。
   * token **不落本配置面**——仅经 env WORKBENCH_CHATD_TOKEN 由组合根 apps/boot 读取注入。
   */
  chatdSocket?: string
  /** chatd 唤起源轮询间隔 ms（缺省沿用 3000——chatd-mention-source.ts 源内缺省单一源） */
  mentionPollMs?: number
  /**
   * chatd 唤起源传输连接超时 ms（mentionSource: chatd 时由组合根 apps/boot 消费；缺省
   * 5000——boot 装配面缺省单一源 DEFAULT_MENTION_CONNECT_TIMEOUT_MS）。P1 加固：transport
   * 包内缺省 1000ms 在 daemon 事件循环偶发 >1s 停顿（localplatform 全量 list 每拍扫描）时
   * 首轮 poll 偶发 connect timeout——boot 显式抬高，不动物理包缺省（其余消费面零漂移）。
   * 正整数毫秒，非法值解析即拒（CONFIG_INVALID）。
   */
  mentionConnectTimeoutMs?: number
  /**
   * chatd 唤起源传输请求超时 ms（同上；缺省 10000——DEFAULT_MENTION_REQUEST_TIMEOUT_MS）。
   * 覆盖 inbox/claim/ack/list 各请求；正整数毫秒，非法值解析即拒（CONFIG_INVALID）。
   */
  mentionRequestTimeoutMs?: number
  /**
   * chatd 通知面目标房间 roomId（M5 尾收口，plan/09 §二#3；键在场=面开——组合根 apps/boot
   * 在 matrix: false 时注入 createChatdNotifyFace 产物替代 matrix broadcast 的 fail-closed
   * 出口）。非空字符串解析即拒；与 matrix/matrixChannels 互斥（notify 出口单一）；
   * socket/token 复用 chatdSocket/WORKBENCH_CHATD_TOKEN（见 chatd-notify-face.ts 收口）。
   */
  notifyChatdRoomId?: string
  /**
   * chatd 通知面发送者工号（缺省 PRIME-0——DEFAULT_CHATD_NOTIFY_SENDER_ID 装配面单一源；
   * 工号样式解析即拒）。单独在场（无 notifyChatdRoomId）=CONFIG_INVALID 孤儿键拒启。
   */
  notifyChatdSenderId?: string
  /**
   * 公司频道供给开关（130-P3，130 提案 §6.7.3-③；缺省关）：true=注入工厂装配（opts.
   * matrixRoomFace）——启动+热重载 ensure 八类地图＋派发/CLOSE 生命周期钩（EngineDeps.
   * rooms）。开而未注入=CONFIG_INVALID；供给失败不阻主循环（执行体 assembly/channels/）。
   */
  matrixChannels: boolean
  /** 部门 path → ASCII slug 映射 JSON 路径（DEV-20 D6；matrixChannels: true 时必配） */
  matrixDeptMap?: string
  /** 制作人 MXID（缺省 @opengames:localhost——神号全知，130 §6.7.2；21A-§2.2） */
  matrixProducerMxid?: string
  /**
   * 制作人-岗位持久对话开关（docs/21-§七，studio-dev-646 Phase 1；缺省关）：true=装配
   * 会话存储/入站消费/出站中继（daemon 侧）；DM 房消息走会话路径（不走 @唤醒）。
   * 开而未注入 notify 面或矩阵源=CONFIG_INVALID 拒启（不静默空转）。
   */
  conversation: boolean
  /** 会话目录（缺省 `<rootDir>/conversations`；append-only JSONL，daemon 唯一读写） */
  conversationDir?: string
  /** DM 房 ID 白名单（分号分隔；`conversation: true` 时必配） */
  conversationRooms?: string[]
  /** 未绑定 DM 房的缺省岗位（缺省 PRIME-0 宰相） */
  conversationDefaultPerson?: string
  /** 上下文窗口条数（缺省 12；docs/21-§七.3 冻结策略） */
  conversationWindow?: number
  /** 上下文总字数预算（缺省 6000） */
  conversationMaxChars?: number
  /** 单条消息注入上限（缺省 2000） */
  conversationMaxMessageChars?: number
  /** 回复正文上限（缺省 12000） */
  conversationReplyMaxChars?: number
  /**
   * watch-file 示例源开关（22-§三.1 验收靶子；缺省关）：true 时监听 fileWatchPath 指定
   * 文件的变化，JSON 行各产一条 webhook 意图（dedupKey=mtime#行号，见 src/engine/sources.ts）。
   */
  fileWatch: boolean
  /** watch-file 监听文件路径（fileWatch: true 时必配；文件须先存在——CONFIG_INVALID 明报） */
  fileWatchPath?: string
  /**
   * cadence 档位展开器源开关（35-§3 首刀；缺省关）：true 时注册档位岗调度表生命周期源
   * （src/engine/jobs-sources.ts——start 播种/周期刷新/stop 移除 payload 带 cadence_tier 的岗；到点
   * 意图仍走既有 scheduler→schedule 链，零新轮子）。jobs: false 时开了也无 scheduler 消费（诚实共存）。 */
  cadence: boolean
  /**
   * SLA/升级计时器源开关（35-§3 首刀；缺省关）：true 时注册 tick 驱动扫描器——岗单据
   * first-ack 超时/升级链档产 kind='escalate' 意图 + ESCALATE 落账（src/engine/jobs-sources.ts；
   * 只产意图+落账，notify 发送归 notify 端口后续刀；轮询复用 jobPollMs）。 */
  sla: boolean
  /**
   * 成本警戒源开关（132-§6.4 单C·studio-dev-177；缺省关）：true 时注册 cost-threshold 源
   * （tick 扫当日投影+预留，达档产 escalate+落账——cost-guard/source.ts；配置真源=org-config
   * cost_guard 段（快照装载，本开关只控注册面）；轮询复用 jobPollMs）。
   */
  costGuard: boolean
  /**
   * 新鲜度窗哨兵源开关（127-A R2 批示④；缺省关）：tick 驱动越窗扫描——JOB_STALE/
   * LATE_FIRST_RUN 事件（同岗同槽幂等、零内存态，src/engine/jobs/freshness.ts）；只落事件
   * 不自动补跑（处置=CLI jobs catchup）。扫描轮询复用 jobPollMs。
   */
  freshness: boolean
  /** 接力源开关（129-§6.1⑥/§6.5 单E·studio-dev-184；缺省关）：收割完成钩→「请重估单 X」幂等意图（誓作用域防抖，F1-11；缺省关=零装配零注入） */
  relay: boolean
  /** 续命源开关（129-§6.1⑥/§6.5 单E·studio-dev-184；缺省关）：断点续跑意图推送面（v0 生产调用面=测试与后续 CLI resume，50a-B4 归档） */
  resume: boolean
  /**
   * L1 配置热重载·自动指纹监听开关（docs/38-§2 L1 / §4 R-A；缺省开，仅 companyDir 给定
   * 时生效）：每拍轻量 stat+mtime 扫公司目录，变更且稳定 → 拍边界重装载（零进程重启）。
   * false=只剩手动通道（`studio-next reload`）。坏配置拒载保持旧态（RELOAD_CONFIG_INVALID
   * 落账，面板可见）。详见 src/control/hot-reload.ts 头注。
   */
  reloadWatch: boolean
  /**
   * 装配显式声明无锚（SEC-FC-03；docs/44-§2.3-4「init 通道目录无锚＝闸不适用」的显式化）：
   * daemon.yaml 两键 `reloadAnchorAbsenceDeclaredBy`/`reloadAnchorAbsenceReason` 的解析产物。
   * 缺省 undefined＝未声明→无锚拒自动应用（fail-closed 保持）；锚在场时走批准指纹面
   * （声明不越过锚）；坏锚仍拒启/拒应用（声明≠放行开关）。解析规则见
   * assembly/serve/anchor-absence.ts 头注。
   */
  reloadAnchorAbsence?: AnchorAbsenceDeclaration
  /**
   * 根授予无锚「显式声明」（studio-dev-707；#648 方案 c；docs/v2/03 §3.1.1）。
   * 缺省 undefined＝未声明（无锚仍 fail-closed；面板/日志标欠账）；声明不是授予、不是外部事实。
   * 解析规则见 assembly/serve/root-grant-absence.ts 头注。
   */
  recordRootGrantAbsence?: RootGrantAbsenceDeclaration
  /** 公司目录路径（可选：装载 CompanySnapshot；缺省用内置 demo 快照） */
  companyDir?: string
  /**
   * 价目表路径（可选，17-§4 models.yaml）：装载→catalog 注入引擎（估算态 A：
   * estimateCost 校准+双帽）；缺省不装载=态 B 降级（估算=适配器自报、仅票级帽）——
   * **缺省不拷贝 models.example.yaml**（示例价入账=伪依据，两态见 budget-gate.ts 头注）。
   */
  models?: string
  /** 票级预算帽缺省（USD；docs/16-§三 reserve 票帽；TaskBrief.budgetCap 优先） */
  budgetTicketCapUsd?: number
  /** 岗级预算帽缺省（USD；04-§四；仅价目表态 A 生效） */
  budgetPersonCapUsd?: number
  /**
   * 路由预算预检显式降档开关（task-135；docs/quality/model-routing.md §5）：true=候选源
   * 超帽后继续按序尝试更便宜源（HOLD/ESCALATE 审计仍留）；缺省/false=超帽即 HOLD 不降档
   * （现状）。布尔面（bool() 校验，非布尔启动拒）。
   */
  allowBudgetDowngrade?: boolean
  /**
   * 人闸每人并发缺省帽（129-§6.2-R3 第四闸，studio-dev-167 单B）：人同时在工上限，
   * 缺省 1（串行）；批量执行岗走 personInflightOverrides 单独放宽。
   */
  maxInflightPerPerson?: number
  /**
   * 队列 ageBoost 步长 ms（129-§6.2-R4 排序键）：wait/step 取档两档封顶；缺省
   * 60min（引擎侧 DEFAULT_QUEUE_AGE_STEP_MS 单一源）。
   */
  queueAgeStepMs?: number
  /**
   * 人闸覆盖表（129-§6.2-R3）：`工号=N` 分号对（matrixRoles 先例），批量执行岗才可
   * 配 >1——坏形态启动即拒（CONFIG_INVALID 语义，不静默忽略段）。
   */
  personInflightOverrides?: string
  /**
   * 制作人置顶单集（129-§6.2-R4：pinned=+∞ 恒首）：逗号清单；平台字段写通道归刀B
   * （登记在案），配置面改了即刻生效。
   */
  pinnedTickets?: string
  /** 队列小模型址开关（160-B·studio-dev-182）：逗号清单 mj-129-pick/mj-129-interrupt；缺省空=两址全关（规则缺省档）；未知址名启动即拒；开关需 judge 注册位+价目表在场 */
  judgeSites?: string
  /**
   * 模型档显式单级覆盖（studio-dev-196）：`单号=档` 分号对（档∈ high/mid/low，
   * 如 `STUDIO-196-H=high;STUDIO-196-L=low`）——解析即验（坏段/未知档/重复单号启动
   * 拒，CONFIG_INVALID fail-closed）。缺省=无覆盖（只靠角色映射路由；org-config
   * 规范位/单据字段=登记债务）。路由面开合随 models: 段（价目表）。
   */
  modelTierTickets?: string
  /**
   * 网关写路径收口位（**不是配置键**——SEC-FC-01：daemon.yaml `gateway:` 键已删除，出现即拒）。
   * 恒为 `true`：装配层只有 gated 形态，无「关掉即裸 platform」分支（wire.ts 裸 platform 分支
   * 已删）。保留此位只为把「恒定开」写成类型事实（runtime.ts 的旧分支成为静态死分支）。
   */
  gateway: true
  /**
   * 派发 seatbelt 配置通道（IMPL-07-09 随动；v2/15 §一 SEC-FC-05）：daemon.yaml 三键
   * `seatbeltTier`/`seatbeltWriteRoots`/`seatbeltAuthorization` 的解析产物。
   * **缺省 undefined＝read-only 最严**（不注入 grant）；workspace-write 只在三键齐备时成立；
   * 解析/校验在 serveconfig/coerce.ts（fail-closed，不静默放宽）——本字段是唯一装配事实源，
   * resolver 与 `EngineDeps.dispatchSeatbelt` 同取此一处。
   */
  seatbelt?: SeatbeltGrant
  /** 执行器选择链登记（studio-dev-620；v2/07 §一；NEG-RUN-05／GAP-V2-04 代偿；解析/校验见 serveconfig/coerce.ts；缺省=空链——只允许主绑定缺省链） */
  dispatchSelections?: SelectionChain
  /** LocalFile 平台根（platform: localfile 时生效；缺省 <rootDir>/platform） */
  platformDir?: string
  /** Taiga 实例根（platform: taiga 时必配；如 http://localhost:9000——/api/v1 由客户端拼接，尾斜杠自动剥） */
  taigaUrl?: string
  /** Taiga 项目 slug（platform: taiga 时必配；公司=项目，docs/30 §6 ③——单据 TicketId 前缀即它） */
  taigaProject?: string
  /**
   * Taiga 单据承载实体（platform: taiga 时可选；userstory（缺省，docs/32 试点路径）| issue；
   * task 仅作 workflows 类型流 entity 映射的 provision 档案目标——DEV-43 v1 运行时单实体
   * CRUD 绑定仍 userstory|issue，docs/18-§2.1.1）
   */
  taigaEntity?: 'userstory' | 'issue' | 'task'
  /**
   * Taiga 认证态（platform: taiga 时必配）：password=env TAIGA_USERNAME+TAIGA_PASSWORD
   * （JWT 自动登录+401 自动刷新/重登）；token=env TAIGA_TOKEN(+TAIGA_REFRESH 可续期；无
   * refresh 且 token 失效须重启换新）。凭据值只进 env 永不入 daemon.yaml/日志/台账
   * （红名单——与网关签根同纪律：值只经 env/秘密源，永不入 yaml/日志/台账；文件形态 0600 token
   * 归部署面装载进 env）。
   */
  taigaAuth?: 'password' | 'token'
  /**
   * Taiga 字段映射文件（taiga 时可选；JSON 装 FieldProvisionMap{fields,types?,states,
   * stateFlow}——扁平 YAML 不收嵌套故旁挂 JSON）。缺省=无映射（自定义维读不见、写报
   * unmapped-field）；同文件也是迁移期 fields.provision 输入（单一事实源）。
   */
  taigaFieldsFile?: string
  /**
   * agent.yaml 路径（可选，docs/17-§4 executor 注册面）：给定时装载真 executor 注册表
   * （loadAgentConfig→wireRegistry→builtinResolver）；缺省 fake adapter（demo 不变）。
   */
  agentYaml?: string
  /**
   * 冻结验收命令（可选，v0.5 真单面）：给定时=真单模式——单一命令串（多条用 && / ; 连接）
   * 拆为单元素数组，作为任务书 L4 acceptance / Blind 读面 / 真验收闸门三消费面的单一事实源；
   * 缺省 demo 占位常量 + 占位闸门（exit0 模拟）。
   */
  acceptance?: string
}

export const DEFAULT_SERVE_CONFIG: ServeConfig = {
  proposalProgram: { enabled: false, l2: false, autoCreateDailyCap: 3, autoImplementDailyCap: 1 },
  proposalImport: { enabled: false, p0DailyCap: 1, p1DailyCap: 2, requestFile: 'proposal-import.request.json', approvalsFile: 'proposal-import.approvals.json' },
  proposalAutoCreate: 'false',
  proposalSourceHold: false,
  proposalAutoImplement: 'false',
  proposalL3: {
    trigger: 'posts', runAfter: '09:00', settleSeconds: 60, graceMinutes: 60, maxLagDays: 3,
    domainAllowlist: [...PROPOSAL_AUTO_DEFAULT_ALLOWLIST],
  },
  db: './var/ledger.sqlite',
  platform: 'fake',
  company: 'demo',
  rootDir: './var',
  // 对外 API 缺省 ephemeral（不抢 8788；生产 daemon.yaml 显式指定——MIG-06 装配收口）
  apiPort: 0,
  tickMs: 1000,
  maxActionsPerTick: ENGINE_CONFIG_DEFAULTS.limits.maxActionsPerTick,
  maxInflight: ENGINE_CONFIG_DEFAULTS.limits.maxInflight,
  stallAfterMs: ENGINE_CONFIG_DEFAULTS.stallAfterMs,
  stallKillAfterAlarms: ENGINE_CONFIG_DEFAULTS.stallKillAfterAlarms ?? 2,
  harvestSliceMs: ENGINE_CONFIG_DEFAULTS.harvestSliceMs,
  laneTtlMs: ENGINE_CONFIG_DEFAULTS.laneTtlMs,
  // LOCAL-329：缺省空表＝全泳道容量 1（既有部署字节不变；启用＝daemon.yaml 加键+重启）
  laneCapacity: {},
  mergeLeaseTtlMs: ENGINE_CONFIG_DEFAULTS.mergeLeaseTtlMs,
  breakerThreshold: ENGINE_CONFIG_DEFAULTS.breakerThreshold,
  breakerCooldownMs: ENGINE_CONFIG_DEFAULTS.breakerCooldownMs ?? 30 * 60_000,
  mirrorRescanEveryTicks: ENGINE_CONFIG_DEFAULTS.mirrorRescanEveryTicks ?? 30,
  autoApprove: false,
  acceptanceEnforce: 'off',
  acceptReleaseShadowMode: DEFAULT_ACCEPT_RELEASE_SHADOW_MODE,
  jobs: false,
  jobPollMs: 15_000,
  matrix: false,
  matrixChannels: false,
  // @唤醒源选型缺省 matrix（M4-1 task-136；chatd 默认关闭——生产现状不动）
  mentionSource: 'matrix',
  // 制作人-岗位持久对话缺省关（docs/21-§七）：关=零装配零注入
  conversation: false,
  conversationDefaultPerson: 'PRIME-0',
  conversationWindow: 12,
  conversationMaxChars: 6000,
  conversationMaxMessageChars: 2000,
  conversationReplyMaxChars: 12000,
  // 人事同步器缺省关（DEV-48，docs/52-§九；缺省值面=HR_SERVE_DEFAULTS 单一源）
  ...HR_SERVE_DEFAULTS,
  // 受权重启缺省关（studio-dev-504 / #497 C-6）：不开面=生产零行为
  ...RESTART_SERVE_DEFAULTS,
  fileWatch: false,
  cadence: false,
  sla: false,
  costGuard: false,
  freshness: false,
  // 接力/续命源缺省关（129-E studio-dev-184）：关=零装配零注入，行为字节不变
  relay: false,
  resume: false,
  reloadWatch: true,
  gateway: true,
}
