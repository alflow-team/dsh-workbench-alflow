// AlFlow 个人版领域类型。
// 任务状态 = workflow 节点 id（或系统态），不硬编码状态名。
import { cleanDocPath } from './doc-links'
import type { AiDecisionRecord, AiIntervention, BlockedReport } from './ai-intervention'

export type Priority = 'urgent' | 'high' | 'medium' | 'low' | 'none'
export type Status = string

/** worktree 总占用告警默认阈值：5 GiB。 */
export const DEFAULT_DISK_WARN_BYTES = 5 * 1024 ** 3
/** 阈值下限：100 MiB。 */
export const MIN_DISK_WARN_BYTES = 100 * 1024 ** 2
/** 终态 / 归档任务 7 天无活动才进入可清理列表（M26 起可配）。 */
export const CLEANUP_IDLE_MS = 7 * 24 * 60 * 60_000
export const MIN_CLEANUP_DAYS = 1
export const MAX_CLEANUP_DAYS = 365
/** #59：项目级 worktree 保留天数（缺省继承 settings.cleanupAfterDays / 7 天）。 */
export const MIN_WORKTREE_RETENTION_DAYS = 1
export const MAX_WORKTREE_RETENTION_DAYS = 365
export const DEFAULT_WORKTREE_RETENTION_DAYS = 7
/** `disk_usage.payload` 最多带 20 个可清理候选、10 个不受票管理的孤儿目录。 */
export const MAX_DISK_CANDIDATES = 20
export const MAX_DISK_ORPHANS = 10

/** 收敛磁盘阈值：必须是 ≥ 100 MiB 的整数字节，否则视为非法。 */
export function normalizeDiskWarnBytes(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_DISK_WARN_BYTES ? value : undefined
}

/** #59：项目级 worktree 保留天数只接受 1–365 的整数。 */
export function normalizeWorktreeRetentionDays(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= MIN_WORKTREE_RETENTION_DAYS
    && value <= MAX_WORKTREE_RETENTION_DAYS
    ? value
    : undefined
}

/** #9 D3：P0-1 未绑定超时的合法区间（5 秒 ～ 24 小时）；越界 / 非整数视为未设置。 */
export const MIN_UNBOUND_ROUND_EXPIRE_MS = 5_000
export const MAX_UNBOUND_ROUND_EXPIRE_MS = 24 * 60 * 60_000

/** 收敛未绑定超时：合法区间内的整数毫秒，否则视为未设置（回退默认 10 分钟）。 */
export function normalizeUnboundRoundExpireMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= MIN_UNBOUND_ROUND_EXPIRE_MS && value <= MAX_UNBOUND_ROUND_EXPIRE_MS
    ? value
    : undefined
}

/** 收敛端口对账模式：只有 report / reclaim 合法，否则视为未设置（回退默认 reclaim）。 */
export function normalizeEnvReconcileMode(value: unknown): 'report' | 'reclaim' | undefined {
  return value === 'report' || value === 'reclaim' ? value : undefined
}

// ── #55 流程推进不依赖编排会话在线 ──

/** R1-2：等待中的事项归谁处理。user = 只有用户本人能拍板；orchestration = 编排会话能决定。 */
export type DecisionKind = 'user' | 'orchestration'

/** R2：替代证据放行策略。ask = 等待编排决定（默认）；accept = 把「替代证据 pass」视同当前功能测试。 */
export type AlternativeEvidencePolicy = 'ask' | 'accept'

export interface ProjectEvidencePolicy {
  alternativeEvidence: AlternativeEvidencePolicy
}

/**
 * R3-2：票的编排会话不可达 / 缺失标记。
 * no_session = 票无 sessionId 且项目无 main；session_gone = 候选会话连续不可达 ≥ 阈值。
 */
export interface OrchestratorOrphanMark {
  since: number
  reason: 'no_session' | 'session_gone'
  sessionId?: string
  probedAt: number
}

/** R3-2：候选会话连续不可达多久标孤儿（默认 10 分钟，与 STALE_RUNNING_EXPIRE_MS 同量级）。 */
export const ORCHESTRATOR_ORPHAN_AFTER_MS = 10 * 60_000
/** R3-1：resolveAgent 冷恢复探测的缓存窗口（默认 60 秒），避免每 5 秒冷恢复风暴。 */
export const ORCHESTRATOR_PROBE_INTERVAL_MS = 60_000
/** R4-2：dispatch / recover / advance 排队多久写一条告警（默认 10 分钟）。 */
export const DISPATCH_QUEUE_ALERT_AFTER_MS = 10 * 60_000

function normalizeDurationMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= MIN_UNBOUND_ROUND_EXPIRE_MS && value <= MAX_UNBOUND_ROUND_EXPIRE_MS
    ? value
    : undefined
}

export function normalizeOrchestratorOrphanAfterMs(value: unknown): number | undefined {
  return normalizeDurationMs(value)
}

export function normalizeOrchestratorProbeIntervalMs(value: unknown): number | undefined {
  return normalizeDurationMs(value)
}

export function normalizeDispatchQueueAlertAfterMs(value: unknown): number | undefined {
  return normalizeDurationMs(value)
}

/** #112 R2：autoDispatch=false 的 held 工作项多久后由宿主自动放行（默认 10 分钟）。 */
export const HELD_RELEASE_MS = 10 * 60_000

export function normalizeHeldReleaseMs(value: unknown): number | undefined {
  return normalizeDurationMs(value)
}

/** 字节数 → 人类可读（1024 进制，最多 1 位小数）。host 与 client 共用，纯函数。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** workflow 模板里的一个节点。constraints 在模板 JSON 里是字符串数组。 */
export interface WorkflowStepDef {
  step?: number
  id?: string
  name?: string
  title?: string
  description?: string
  status?: string
  color?: string
  assigneeRole?: string
  action?: string
  agentPrompt?: string
  constraints?: string[]
  /** 给编排会话看的自然语言流转条件；host 不解析它。 */
  transitionConditions?: string
  /** 显式声明的 gate 节点：出边迁移必须带 verdict（pass/fail）。 */
  gate?: boolean
  /** 关键节点：不可跳过，必须由指定角色执行并留下证据。 */
  critical?: boolean
  /** 只允许这些角色执行；不传则只要求 assigneeRole。 */
  requiredRoles?: string[]
  /** 独立执行：禁止 main / 实现者自己回写该节点结果。 */
  independent?: boolean
  /** 节点证据类型；用于 moveTicket 判断需要 verdict 还是 result。 */
  evidence?: 'implementation' | 'review' | 'qa' | 'preview' | 'deploy' | 'merge' | 'release'
  /** 执行前必须准备 ticket worktree；由工作流作者显式声明，不能靠节点名或角色猜。 */
  requiresWorktree?: boolean
  /** 这个节点必须由用户本人确认，main / 节点子代理不能用普通迁移代签。 */
  approvalBy?: 'user'
  /** 用户确认的语义：功能验收或正式发布审批；缺省按功能验收处理。 */
  approvalKind?: 'acceptance' | 'release'
  /** 离开节点前必须存在当前分支 commit 的真实预览运行。 */
  requiresPreview?: boolean
  /**
   * #55 R2-1：节点级替代证据策略；只对 requiresPreview / evidence='qa' 的节点有意义。
   * true = 接受（把 commit=HEAD 的替代证据 pass 视同当前功能测试）；false = 明确不接受（覆盖项目级 accept）；缺省 = 跟随项目。
   */
  acceptAlternativeEvidence?: boolean
  /**
   * 进入该节点前必须先有可用的普通测试环境（端口 / 库 / 设备）。
   * 缺省 false：只有 requiresPreview / requiresEnv 的节点才会被环境等待 / 失败阻塞，也只有它们会自动申请环境。
   */
  requiresEnv?: boolean
  /** 用户确认通过后，合并必须绑定同一个 accepted commit。 */
  requiresAcceptedCommit?: boolean
  /** 部署 / 预览运行作用的对象：分支、主干或生产。 */
  deploymentScope?: 'branch' | 'staging' | 'main' | 'production'
  /** 进入正式发布前必须已经完成测试服务器回归。 */
  requiresStagingRegression?: boolean
  /** 进入该节点前必须已经生成发布计划并由用户批准。 */
  requiresReleaseApproval?: boolean
  /** 该节点负责生成正式发布计划（不执行生产变更）。 */
  requiresReleasePlan?: boolean
  /** 离开正式发布节点前，所有 production target 必须已经 live。 */
  requiresReleaseLive?: boolean
  /** 合并后失败的专用恢复动作；只允许对应 host 恢复能力执行。 */
  recoveryKind?: 'merge-revert' | 'release-rollback'
  /** 是否允许 skipRemaining 跳过；critical 节点必须为 false。 */
  skippable?: boolean
  /** 合并 / 建 PR 类节点：自动续跑会跳过（可能已有 push / PR 副作用）。模板 JSON 已有这个字段。 */
  opens_pr?: boolean
  timeoutMinutes?: number
  isStart?: boolean
  /** 画布坐标（可选）：编辑器拖动 / 整理布局后写入；缺省时按边分层自动排版。 */
  x?: number
  y?: number
  /**
   * 「待发版」节点：发版回写时把停在这里的成员票迁到 done。
   * 缺省时按节点标题 / 名称 === 「待发版」识别（模板 JSON 不必改也能用）。
   */
  awaitingRelease?: boolean
}

/** 自动续跑对「上一轮怎么断的」的分类（落盘 + 指令里给 main 看）。 */
export type AutoResumeReason = 'gone' | 'mid_turn' | 'no_result'

/**
 * 自动续跑计数（M31）：按节点轮次落盘，旧档没有这个字段也合法。
 * count 是「这一轮中断链自动续跑过几次」，离开节点 / 结果回写时清空。
 */
export interface AutoResumeMark {
  count: number
  at: number
  status: 'requested' | 'failed' | 'done'
  reason: AutoResumeReason
}

/** 同一节点每次访问最多自动续跑 1 次；第 2 次失败转人工。 */
export const AUTO_RESUME_MAX = 1
/** 启动扫描只处理开始超过 60s 的轮次（避免碰到本进程刚派发的子代理）。 */
export const AUTO_RESUME_GRACE_MS = 60_000
/** 自动续跑中断原因的中文标签（收件箱 / 活动流 / 指令共用）。 */
export const AUTO_RESUME_REASON_LABEL: Record<AutoResumeReason, string> = {
  gone: '会话已消失',
  mid_turn: '跑到一半中断',
  no_result: '已结束但没结果',
}

/**
 * M32 启动恢复清单的分类：
 * - writeback：当前节点这一轮已经结束，但没有回写结果（手动标记结束 / 结果丢失），需要 main 回写并流转；
 * - advance：当前节点没有在跑的轮次（没派发，或结果已回写但票没流转），需要 main 决定派发下一轮 / 流转 / 收口；
 * - bind：已派发但还没绑定子会话（自动续跑要求已绑定，所以两条通道原本都看不见），需要 main 绑定或重派。
 */
export type RecoveryCategory = 'writeback' | 'advance' | 'bind'

/** 启动恢复清单分类的中文标签（指令 / 收件箱 / 测试共用）。 */
export const RECOVERY_CATEGORY_LABEL: Record<RecoveryCategory, string> = {
  writeback: '待回写',
  advance: '待推进',
  bind: '待绑定',
}

export interface WorkflowEdge {
  id?: string
  from: string
  to: string
  label?: string
  /**
   * 边的语义：`reject` 是打回边（gate 判 fail 只能走它、判 pass 不能走它）；
   * 不填表示正向 / 未声明（老票的快照没有这个字段，保持原来的宽松行为）。
   */
  kind?: 'forward' | 'reject'
  /** 给 LLM 看的正向判定说明；host 只校验边是否存在。 */
  rules?: string
  /**
   * #112 R0：按票路线收敛后标记的「路线边」。运行时的自动推进只走 selected 正向边；
   * 它是票快照上的可逆标记（改路线时重算），不是删除边；reject 边永不标记。
   */
  selected?: boolean
}

/**
 * #112 R0：建票时确定的路线。运行时正向流转永远只有唯一去向，改路线只能显式改（改完重新收敛边）。
 */
export interface TicketRoute {
  /** 是否经过 ui-design。 */
  uiDesign: boolean
  /** 开发走哪边：backend = 只走 dev-backend；frontend = 只走 dev-frontend；fullstack = 前端 + 后端都走（顺序）。 */
  devKind: 'backend' | 'frontend' | 'fullstack'
  /** 路线来源：create = 建票时给出；inferred = 建票未给 / 对账补全（存量票）；changed = alflow_set_ticket_route 改过。 */
  source: 'create' | 'inferred' | 'changed'
  /** 最近一次改路线 / 推断路线的理由（source=inferred/changed 时有）。 */
  reason?: string
  changedAt?: number
}

/**
 * 完成方式声明（模板级）：这张票的 done 是怎么完成的。
 * 流程没声明完成方式时，迁 done 不接受完成方式（老模板 / software-dev-standard 保持原样）。
 */
export interface CompletionModeDef {
  id: string
  name: string
  /** 迁 done 时必须带版本号（例如「已上线」）。 */
  requiresVersion?: boolean
}

export interface WorkflowDef {
  templateId: string
  /**
   * #161 模板的唯一工作区归属：真实 workspaceId；无 workspaceId 的项目使用 `project:<projectId>`。
   * 旧存档可能暂时缺省（启动迁移补齐）；新建 / 导入必须由宿主按调用方作用域写入，不能由调用方指定。
   */
  workspaceId?: string
  name: string
  description?: string
  version: string
  /** 编辑乐观锁：每次 editWorkflow +1。 */
  revision?: number
  /**
   * 内置模板（随包 seed 进来的）：导入一律禁止覆盖（workflow_builtin_protected）。
   * 由 seedBuiltinTemplates 打标 / 启动时补标；导入入口不认这个字段。
   */
  builtin?: boolean
  steps: WorkflowStepDef[]
  edges: WorkflowEdge[]
  /** 本流程声明的完成方式；缺省 = 不接受完成方式。 */
  completionModes?: CompletionModeDef[]
  /**
   * L-S6：流程类别的显式标记。只有 `kind: 'release'` 的流程算「发版流程」——
   * 用它建票 / 迁入时会把 `releaseTicket: true` 快照到票上；普通流程（哪怕含待发版 /
   * 发布审批节点，例如 req-flow / software-dev-standard）不算。不改节点 / 边语义。
   */
  kind?: WorkflowKind
}

/** 流程类别（显式标记）：目前只有 'release' = 发版流程。 */
export type WorkflowKind = 'release'

export interface Project {
  id: string
  name: string
  description?: string
  workspaceId?: string
  /** #161 创建项目的会话（首会话 / 无流程项目的 builder 引导判定）。 */
  creatorSessionId?: string
  /** #161 首会话完整 builder 引导只注入一次；之后项目无可用流程期间仍会自动带 skill。 */
  builderOnboarding?: { sessionId?: string; deliveredAt: number }
  repoPath?: string
  /** Git 远程地址；跨设备代码交接唯一依靠它，不保存本机凭证。 */
  gitRemoteUrl?: string
  gitProvider?: 'github' | 'gitlab' | 'gitea' | 'other'
  /** 主仓库之外的关联仓库（例如嵌套的独立 Git 仓库）。repoPath/worktreesRoot 为设备本地字段。 */
  repositories?: ProjectRepositoryBinding[]
  /**
   * 该项目的 linked worktree 根目录；留空使用 Workbench 数据目录下的默认 worktrees/。
   * 实际路径仍是 <worktreesRoot>/<projectId>/t-<任务编号>。
   */
  worktreesRoot?: string
  baseBranch?: string
  /** 发布/部署分支；deployCheck 用它做祖先校验。默认 main。 */
  releaseBranch?: string
  defaultWorkflowId?: string
  /**
   * 项目登记过的流程模板 id 列表（项目多流程）。
   * defaultWorkflowId 始终隐含在允许集合里；老项目没有该字段时只有默认流程可建票。
   */
  workflowIds?: string[]
  /** 自动化绑定：宿主定时任务 → 本项目 + 触发后建票用哪套流程。 */
  automations?: ProjectAutomation[]
  setupCommands?: string[]
  /** M13 测试环境模板：端口池 / 服务 / 库 / 设备 / 线上（01 §20）。 */
  envTemplate?: EnvTemplate
  /** 项目交付配置：项目类型、部署目标、构建信息。agent 可通过工具读写。 */
  delivery?: ProjectDeliveryConfig
  /** #55 R2-1：项目级替代证据策略；缺省 = ask（保持既有行为）。 */
  evidencePolicy?: ProjectEvidencePolicy
  /** #59：终态 / 归档票的 worktree 保留天数；缺省继承 settings.cleanupAfterDays，再缺省 7 天。 */
  worktreeRetentionDays?: number
  /** #59：项目级 worktree 磁盘告警阈值（字节）；缺省继承 settings.diskWarnBytes，再缺省 5 GiB。 */
  diskThresholdBytes?: number
  createdAt: number
  archived: boolean
}

/** 一条自动化绑定（宿主 schedule 任务 id → 项目 + 流程）。启停与下次触发时间以宿主为准。 */
export interface ProjectAutomation {
  /** 宿主 schedule 任务 id。 */
  scheduleId: string
  /** 触发后建的票用哪套流程；缺省用项目默认流程。 */
  workflowId?: string
  /** 展示名快照（宿主任务改名后仍可读）。 */
  title?: string
  /**
   * #77 / #69 共用字段：这条绑定对应的项目自动化会话 id。
   * 自动化会话不能经 command 路由登记为 main 或绑定为票的编排会话（422 automation_session）。
   * 本票基线未合入 #69，这里先保留可选字段 + sanitize 落盘，便于 #69 合入后直接复用同一判据。
   */
  sessionId?: string
}

export interface ProjectRepositoryBinding {
  id: string
  name: string
  /** 相对源工作区或目标工作区的逻辑位置，例如 example-workbench。 */
  relativePath: string
  /**
   * 任务 worktree 布局：nested = 子仓库 worktree 放在主 worktree 内的 <mountPath>（子代理沙箱可直接写）；
   * sibling = 放在 <worktreesRoot>/<projectId>/t-<n>-<id>，**与主 worktree 并列**（#9 D1：旧实现建在主 worktree 内
   * 且不写主仓 exclude，主 worktree 的 git add -A 会把它按 gitlink 160000 卷进提交）。缺省 nested。
   */
  layout?: 'nested' | 'sibling'
  /** nested 布局下子仓库 worktree 在主 worktree 内的相对路径；缺省 = name。会自动写入主仓库 info/exclude。 */
  mountPath?: string
  /** 当前设备（工作区）的仓库路径，只保存在本机。 */
  repoPath?: string
  /** 当前设备的 worktree 根目录，不随普通同步。 */
  worktreesRoot?: string
  gitRemoteUrl?: string
  baseBranch?: string
}

export type ProjectType = 'web' | 'app' | 'backend' | 'library' | 'other'
/** 项目实际交付的产物类型；一个项目可以同时交付多个，例如 Web + Android + 后端。 */
export type DeliverableKind = 'web' | 'android' | 'ios' | 'backend' | 'library' | 'other'

export interface DeliveryTarget {
  id: string
  kind: 'web' | 'android' | 'ios' | 'backend' | 'other'
  label?: string
  /** 目标所属环境；旧配置缺省时不参与正式发布，避免把未知目标误当生产。 */
  environment?: 'staging' | 'production'
  /** App 正式目标的分发方式；server deploy 缺省按 immediate。 */
  releaseMode?: 'immediate' | 'internal' | 'store' | 'manual'
  /** 使用 buildProfiles 中哪套构建配置；旧配置回落到 build。 */
  buildProfile?: string
  /** App 商店/内部渠道名称，仅用于发布计划和审计。 */
  channel?: string
  /** web/backend 目标：地址、健康检查、版本接口。 */
  url?: string
  healthPath?: string
  versionPath?: string
  /** web/backend 目标：部署命令（host 侧执行，agent 不接触 secret）。 */
  deployCommand?: string
  /** app 目标：设备 serial / 实例、安装命令、版本读取命令。 */
  deviceSerial?: string
  installCommand?: string
  /** App 正式分发命令（可选）；不填则等待用户外部上传后确认。 */
  publishCommand?: string
  /** 生产服务器发布失败时的回滚命令；仅 host broker 可读取 / 执行。 */
  rollbackCommand?: string
  versionCommand?: string
  /** app 目标：包名（读取已安装版本 / 校验安装包时用）。 */
  packageName?: string
  /** secret 引用名（不存值），例如 PROD_SSH_KEY。 */
  authSecret?: string
}

export interface ProjectDeliveryConfig {
  /** 兼容字段：由 deliverables 自动推导，不再让用户单独选。 */
  projectType: ProjectType
  /** 项目交付物（多选）。旧配置只有 projectType 时按单值兼容。 */
  deliverables?: DeliverableKind[]
  targets: DeliveryTarget[]
  build?: {
    command?: string
    artifact?: string
    versionCommand?: string
    manifestPath?: string
    /** 构建时注入的环境变量（如 API_BASE / WEB_BASE）；本地联调和线上验证用不同的值。 */
    env?: Record<string, string>
  }
  /** 多环境 App 构建：测试包与正式包必须分开配置，禁止用 debug 包正式发版。 */
  buildProfiles?: Record<string, ProjectDeliveryConfig['build']>
  /**
   * #158：建发版票版本硬检查的来源配置（共享字段，面板用户确认）。
   * 缺省：第一个关联仓 / 主仓 repoPath；versionPath='package.json'；updateFeedUrl=默认更新源。
   */
  releaseCheck?: {
    repositoryId?: string
    versionPath?: string
    updateFeedUrl?: string
  }
}

export interface ReleaseTargetPlan {
  targetId: string
  kind: DeliveryTarget['kind']
  label: string
  environment: 'production'
  releaseMode: 'immediate' | 'internal' | 'store' | 'manual'
  channel?: string
  buildProfile?: string
  commit: string
  artifactPath?: string
  artifactHash?: string
  versionName?: string
  versionCode?: number
  signingFingerprint?: string
}

export interface ReleasePlan {
  id: string
  commit: string
  stagingRegressionId?: string
  createdAt: number
  hash: string
  targets: ReleaseTargetPlan[]
}

export interface ReleaseApproval {
  planId: string
  planHash: string
  decision: 'approved' | 'rejected'
  note?: string
  decidedBy: 'user' | 'main'
  /** main 代表用户审批时记录的业务理由。 */
  overrideReason?: string
  decidedAt: number
  /** #70 C：审批来源：工作台点击 = workbench，对话批准 = chat。 */
  via?: 'workbench' | 'chat'
  /** #70 C：对话批准时逐字引用的用户原话（≤500 字）。via=chat 必填。 */
  quote?: string
  /** #70 C：落审批的会话 id。 */
  sessionId?: string
  /** #70 C：落审批的设备 id。 */
  deviceId?: string
}

export type ReleaseExecutionTargetStatus = 'pending' | 'submitted' | 'waiting_external' | 'live' | 'failed'

export interface ReleaseExecution {
  planId: string
  planHash: string
  status: 'running' | 'waiting_external' | 'live' | 'failed'
  startedAt: number
  completedAt?: number
  targets: Array<{
    targetId: string
    status: ReleaseExecutionTargetStatus
    at: number
    detail?: string
    error?: string
  }>
}

export interface ReleaseRollbackTarget {
  targetId: string
  status: 'rolled_back' | 'paused' | 'unsupported' | 'failed'
  at: number
  detail?: string
  error?: string
}

export interface ReleaseRollback {
  id: string
  planId: string
  planHash: string
  reason: string
  status: 'rolled_back' | 'partial' | 'failed'
  startedAt: number
  completedAt: number
  targets: ReleaseRollbackTarget[]
}

export interface StagingRegressionRecord {
  id: string
  commit: string
  targetIds: string[]
  verdict: 'pass' | 'fail'
  summary: string
  actor: string
  testedAt: number
}

export interface DeliveryTargetState {
  status: 'verified' | 'unverified' | 'failed'
  version?: string
  commit?: string
  health?: 'ok' | 'fail' | 'unknown'
  verifiedAt?: number
  evidence?: string
  /** app 目标：当前安装包是否包含本任务 commit；拿不到 commit 时省略，UI 显示“未知”。 */
  includesTask?: boolean
}

export interface TicketDeliveryState {
  code?: {
    branch?: string
    commit?: string
    mergedMain?: boolean
    dirty?: boolean
    verifiedAt?: number
    evidence?: string
  }
  targets?: Record<string, DeliveryTargetState>
}

/** 轮次状态：running → settled / ended_no_result / stuck / unbound / interrupted / superseded。 */
export type RoundState =
  | 'running'
  | 'ended_no_result'
  | 'stuck'
  | 'unbound'
  | 'interrupted'
  | 'orphan'
  | 'superseded'
  | 'settled'

/** #40：把真实子会话挂到当前轮（adoptNodeChildSession*）的结果。 */
export type NodeChildAdoptionOutcome =
  | 'adopted'
  | 'already'
  | 'not_current'
  | 'bound_alive'
  | 'name_mismatch'
  /** #40 R1：无父会话时同一 agentName 命中多张票（跨项目同号）→ 不猜，不改绑。 */
  | 'ambiguous'
  | 'short_name'

export interface NodeSessionRef {
  agentName: string
  sessionId: string
  startedAt: number
  finishedAt?: number
  round: number
  /** 显式轮次状态；老数据没有，按 finishedAt / interruptedAt / autoResume 推导。 */
  state?: RoundState
  /** 结算时间（recordResult / fallback）。 */
  settledAt?: number
  /** 被新一轮 / done / cancelled 取代的时间；取代后不再参与结算和提醒。 */
  supersededAt?: number
  /** host 判定卡住的时间与原因；结算 / 重派时清除。 */
  stuckAt?: number
  stuckReason?: string
  /** 已派发但还没绑定真实 session id（bindPending=true 时 sessionId 应为空）。 */
  bindPending?: boolean
  /**
   * #40：被纠正过的旧绑定 id（审计用，只追加不改写；缺省 = 无）。
   * 旧版本插件读到多出的字段直接忽略；不参与任何权限 / 结算判定。
   */
  sessionAliases?: string[]
  /** 宿主已自动重派过这个占位轮次的时间；防止启动/定时修复反复创建子代理。 */
  hostDispatchAttemptedAt?: number
  /** 宿主自动重派失败原因，供详情与 main 队列展示。 */
  hostDispatchError?: string
  /** 子代理回写的 ResultEnvelope 摘要。 */
  summary?: string
  /** 结构化结果状态；用于宿主恢复/状态展示，不能从摘要文案猜。 */
  resultStatus?: ResultEnvelope['status']
  /** 子代理回写的未决问题；派发时作为 previousRounds 的一部分带给下一轮。 */
  questions?: string[]
  /**
   * 这一轮结果由谁落盘：fallback 兜底 / main / 节点子会话 / main 代签。
   * main-attested（P1-4）：独立节点在子代理未绑定 / 失联时由 main 带 attestation 回写，审计链单独标记。
   */
  resultSource?: 'fallback' | 'main' | 'node' | 'main-attested'
  /** main 代签时的依据原文（≥20 字），供详情「执行记录」展示。 */
  attestation?: string
  /** 门禁节点最近一次回写的判定；moveTicket 没显式传 verdict 时用它。 */
  verdict?: 'pass' | 'fail'
  /** 本轮 token 用量（平台 assistant/message.usage 汇总；回写时合并，取各字段最大值）。 */
  usage?: RoundUsage
  /** 用户已在会话里回复本节点（agent 调 alflow_record_user_reply 回写）；用于压掉旧的 questions 等待态。 */
  userRepliedAt?: number
  /** M31：host 判定这一轮是「会话已死 / 跑到一半 / 结束没结果」并接管续跑的时间。 */
  interruptedAt?: number
  /**
   * #80 审查 r4 N1 / r5 B1：本轮已计过一次 429 限流 strike 的时间（本机字段，不随同步）。
   * 同一轮被 main 补写 / settlement 重复进入时据此判重：不重复计次，也不清零连续计数。
   */
  rateLimitedAt?: number
  /** M31：自动续跑计数与状态；没有 = 没自动续跑过。 */
  autoResume?: AutoResumeMark
  /** 本轮复用了上一轮子代理（bind 时 sessionId 与上一轮相同）。 */
  reused?: boolean
  reusedFromSessionId?: string
  reusedFromRound?: number
  /**
   * #148 F1：首次观察到本轮绑定会话「不存活」的时间戳（ms，本机字段，不随同步）。
   * `staleEligibleAt = max(notRunningSince, startedAt + STALE_RUNNING_EXPIRE_MS)`，
   * 再等满 STALE_GRACE_MS 才允许判 ended_no_result；再次观察到存活即删除。
   */
  notRunningSince?: number
  /**
   * 本轮声明的产出文件（#21，ResultEnvelope.outputs，≤50 条、每条 ≤1024 字）。同设备冗余：
   * 跨设备以 result Activity 的 outputs 为准（nodeSessions 不随同步下发）。
   */
  outputs?: string[]
  /** 派发时 taskBrief 的版本；用于判断复用提示里的目标是否变化。 */
  briefRevision?: number
  /** 派发时检测到 brief 变化；只是提示，不阻断。 */
  briefChanged?: boolean
}

/** 一轮的 token 用量；字段缺失表示平台/模型没有上报。 */
export interface RoundUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  totalTokens?: number
}

/**
 * 同一节点被再次派发时，上一轮的引用挪到这里（只追加、按时间排）；最新一轮仍在 nodeSessions[nodeId]。
 * 详情页按轮次展示每一轮的输出，没有它就只能看到最新一轮。
 */
export interface NodeRound extends NodeSessionRef {
  nodeId: string
}

/** 列表 / 看板 / 详情共用的执行状态类型。 */
export type TicketExecutionKind =
  | 'running'
  | 'waiting_feedback'
  | 'waiting_env'
  | 'waiting_children'
  | 'waiting_advance'
  | 'waiting_dispatch'
  | 'not_started'
  | 'error_blocked'
  | 'stopped'

export type ExecutionRecordKind = 'text' | 'reasoning'

/**
 * 跨设备流式执行记录：只保存 DSH 会话里提炼后的可见文字 / 思考，不含工具调用和原始输出。
 * 这是设备本地字段，不上传同步服务；执行设备记录自己的输出，其它设备收到后再落本机。
 */
export interface ExecutionRecord {
  id: string
  nodeId?: string
  round?: number
  kind: ExecutionRecordKind
  text: string
  at: number
  sourceDeviceId?: string
  sourceDeviceName?: string
}

/** 其它设备通过实时流送达的最新执行状态；只保存在接收设备本地。 */
export interface RemoteExecutionStatus {
  deviceId: string
  deviceName: string
  kind: TicketExecutionKind
  label: string
  detail: string
  /** 机器可读的原因；客户端不能从 detail 文案反推交互语义。 */
  reasonCode?: 'plan_mode_limited'
  nodeId?: string
  round?: number
  updatedAt: number
}

/**
 * 执行模式：由 Agent 显式选择，并应用到任务运行中的会话。
 * default = 不调起（平台默认行为）；plan = 平台 plan-mode（先出计划再执行）；goal = 平台同会话 goal（自动续行直到完成 / 阻塞）。
 */
export type ExecMode = 'default' | 'plan' | 'goal'

/** 执行模式的中文标签（详情选择器、活动流共用）。 */
export const MODE_LABEL: Record<ExecMode, string> = {
  default: '默认（不调起）',
  plan: 'Plan 模式',
  goal: '目标模式',
}

/** 某个会话上应用执行模式的结果（同一会话只留一条，重试覆盖）。 */
export interface ModeApplication {
  mode: ExecMode
  at: number
  ok: boolean
  /** 平台返回的结果：plan = committed / queued / noop / cancelled；goal = created / resumed / edited / paused。 */
  result: string
  error?: string
}

export interface WorktreeRef {
  path: string
  branch: string
  base: string
  /** 基线来源：origin（已 fetch 最新）/ local（无 origin 或拉取失败）；P2-12 可见性。 */
  baseSource?: 'origin' | 'local'
  /** 基线 commit 短 SHA（P2-12 TaskEnvelope.repositories[].baseCommit）。 */
  baseCommit?: string
  /** 本地基线分支落后 origin 的提交数（P2-12）。 */
  baseBehind?: number
  /** 基线同步告警原文（P2-12）。 */
  syncWarning?: string
  /** 最近一次 setup 的指纹；命令或 lockfile 变了会重跑。 */
  setupHash?: string
  setupAt?: number
  /** setup 失败：派发被拒绝，直到重新准备环境成功。 */
  setupFailed?: boolean
}

// ── M13 测试环境租约（01 §20） ──

/** 需要独占端口的服务（web / 服务端）：端口号隔离。 */
export interface EnvServiceDef {
  /** 服务名（唯一），如 backend / web。 */
  name: string
  /** 启动命令（shell），可用 ${PORT} ${DB_NAME} ${WORKTREE} ${TICKET_NUMBER} ${DEVICE_SERIAL}。 */
  start: string
  /** #150 S2：静态产物目录（相对 worktree，不能以 / 开头、不能含 ..）；声明了这个服务的产物可做远程预览。 */
  staticDir?: string
  /** 健康检查 URL 模板（如 http://127.0.0.1:${PORT}/health）；不填则等端口可连。 */
  health?: string
  /** 固定端口；不填从端口池分配。 */
  port?: number
  /** 等健康的超时（秒），默认 90。 */
  healthTimeoutSec?: number
}

/** 每票独立库：command（外部命令建 / 删库）或 sqlite（worktree 内文件）。 */
export interface EnvDbDef {
  kind: 'command' | 'sqlite'
  /** 库名模板，默认 alflow_t${TICKET_NUMBER}。 */
  namePattern?: string
  /** kind=command：建库命令（必填）。 */
  create?: string
  /** kind=command：可选探库命令；返回 0 表示库已存在（#58：存在则跳过 create，直接复用）。 */
  exists?: string
  /** kind=command：删库命令；不填则释放时不删库。 */
  drop?: string
  /** 建库后执行的初始化命令（迁移 / 种子），可用 ${DB_NAME}。 */
  init?: string[]
  /** kind=sqlite：库文件路径模板（相对 worktree），默认 .alflow-env/t${TICKET_NUMBER}.db。 */
  pathPattern?: string
  /** 给子代理看的连接串模板（不含密码；密码在 .env / secrets）。 */
  dsnPattern?: string
}

/** 设备类型：真机 / MuMu / Android AVD / iOS 模拟器。 */
export type EnvDeviceKind = 'real' | 'mumu' | 'avd' | 'ios-simulator' | 'none'

/** 设备定义：可以直接写连接参数，也可以只写 deviceId 引用设备注册表里的记录。 */
export interface EnvDeviceDef {
  kind: EnvDeviceKind
  /** 引用设备注册表里的记录；填了就以注册表为准，下面的同名字段可覆盖。 */
  deviceId?: string
  /** 显示名，方便在设备表里辨认。 */
  label?: string
  /** mumu：实例 index，默认 0（基线实例只读不改）。 */
  baseIndex?: number
  /** mumu/avd/ios：true/缺省 = 复用；false = mumu clone / avd 只读多实例 / ios 独占并在释放时 shutdown（不 clone）。 */
  shared?: boolean
  /** real/mumu/avd：adb serial；real 不填自动发现第一台。 */
  serial?: string
  /** ios-simulator：模拟器 UDID。 */
  udid?: string
  /** avd：AVD 名称（emulator -list-avds 里的名字）。 */
  avdName?: string
  /** mumu / avd 的 adb 端口（可选，能从 serial 解析时不用填）。 */
  adbPort?: number
  adbPath?: string
  mumuTool?: string
  emulatorPath?: string
  simctlPath?: string
  /** Android 包名（可选）。 */
  packageName?: string
  /** Android APK 路径模板（相对 worktree）；填了就在申请时安装。 */
  apk?: string
  /** iOS .app 路径模板（相对 worktree）；填了就在申请时安装。 */
  appPath?: string
  /** iOS bundle id；appPath 填了才需要。 */
  bundleId?: string
  /** 是否把服务端口 adb reverse 到设备，默认 true（仅 Android）。 */
  reverse?: boolean
}

/** 线上环境：共享资源，排队独占。 */
export interface EnvOnlineDef {
  /** 名称，默认 production。 */
  name?: string
  baseUrl?: string
  /** 线上凭据在 secrets 里的 key（值不进上下文）。 */
  secretKeys?: string[]
  notes?: string
}

export interface EnvTemplate {
  /** 端口池；默认 { from: 8700, count: 20 }。 */
  portPool?: { from: number; count: number }
  services?: EnvServiceDef[]
  db?: EnvDbDef
  device?: EnvDeviceDef
  online?: EnvOnlineDef
}

export type EnvLeaseStatus = 'waiting' | 'provisioning' | 'active' | 'releasing' | 'failed' | 'released'
export type EnvExclusiveResource = 'real-device' | 'online'

export interface EnvServiceLease {
  name: string
  port: number
  url?: string
  pid?: number
  healthy?: boolean
}

export interface EnvDbLease {
  kind: 'command' | 'sqlite'
  name: string
  dsn?: string
  path?: string
  /** #58：释放 / 回滚时删库失败，库仍在，下次开通会先尝试清理。 */
  orphaned?: boolean
  /** #58 B1 复审：本次开通没有新建库（db.exists 命中 / create 报 already exists），是复用既有库。 */
  reused?: boolean
}

export interface EnvDeviceLease {
  kind: 'mumu' | 'real' | 'avd' | 'ios-simulator'
  serial?: string
  udid?: string
  avdName?: string
  adbPort?: number
  instanceIndex?: number
  emulatorPort?: number
  pid?: number
  /** true = 共享已注册实例，释放时不关闭/不删除。 */
  shared?: boolean
  packageName?: string
  bundleId?: string
  reversePorts?: number[]
  apk?: string
  appPath?: string
}

export interface EnvQueueEntry {
  resource: EnvExclusiveResource
  requestedAt: number
}

export interface EnvStep {
  at: number
  name: string
  ok: boolean
  detail?: string
}

/** #58：开通失败分类（模板命令 / 服务健康检查 / 资源 / 超时）。 */
export type EnvFailureCategory = 'template_command' | 'service_health' | 'resource' | 'timeout'

/** #58：一次开通失败的结构化诊断；step / category 用于 env_failed 文案，logTail 已脱敏。 */
export interface EnvFailureInfo {
  category: EnvFailureCategory
  step: string
  /** 最后 ≤20 行、每行 ≤300 字、总长 ≤2000 字的脱敏日志尾部。 */
  logTail?: string
  /** 原始错误摘要（不含日志尾部），供 1000 字 env_failed 文案优先保留。 */
  summary?: string
}

/** #58：租约上的有界重试 / 熔断状态。 */
export interface EnvRetryState {
  /** 已自动重试次数（首次开通失败 = 0；第 4 次失败时到 3 并熔断）。 */
  attempts: number
  /** 下次允许自动重试的时间；undefined = 不再自动重试。 */
  nextRetryAt?: number
  /** 熔断时间；存在即熔断，只有显式 acquire 才能重置。 */
  brokeAt?: number
  /** 最后一次错误（≤1000 字）。 */
  lastError?: string
}

/** #58：自动重试退避（分钟）：首次失败后 1 → 2 → 4；最多 3 次自动重试。 */
export const ENV_RETRY_BACKOFF_MINUTES = [1, 2, 4] as const
/** #58：最多自动重试 3 次；第 3 次重试仍失败即熔断。 */
export const ENV_RETRY_MAX_ATTEMPTS = 3

/** 任务级租约：这张票当前占着哪些端口 / 库 / 设备 / 线上。 */
export interface EnvLease {
  status: EnvLeaseStatus
  requestedAt: number
  /** 申请时要的设备 / 线上（排队放行时按它重新开通）。 */
  request?: { device: EnvDeviceKind; online: boolean }
  acquiredAt?: number
  releasedAt?: number
  lastActiveAt?: number
  /** true = 自动回收跳过（用户自己负责释放）。 */
  keep?: boolean
  services?: EnvServiceLease[]
  db?: EnvDbLease
  device?: EnvDeviceLease
  online?: { name: string; baseUrl?: string; heldAt: number }
  queue?: EnvQueueEntry[]
  steps?: EnvStep[]
  error?: string
  /** #58：结构化失败诊断（分类 / step / 脱敏日志尾部）。 */
  failure?: EnvFailureInfo
  /** #58：退避 + 熔断状态；成功 / 显式重试失败都会重置 / 清空。 */
  retry?: EnvRetryState
  /** #58 B1 复审：本次 provisioning 的发起方（host = 自动路径，其余 = 显式 acquire）；超时路径据此决定是否计入自动退避。 */
  requestedBy?: string
  /** 已停掉的历史服务进程（按 pid）；供审计与 LISTEN ↔ 租约对账使用，不随失败路径丢失。 */
  stoppedServices?: EnvServiceLease[]
  /** 本次租约实际启动的分支 / commit；用户确认和合并门禁以它为准。 */
  preview?: {
    runId: string
    branch: string
    commit: string
    /** #42 C1：按仓库的 commit 快照（repositoryId → HEAD）；`commit` 仍是主仓 HEAD（兼容旧记录）。 */
    commits?: Record<string, string>
    artifactHash?: string
    /** #150 D13：构建本次 run 时注入的 base path；与 PreviewRun.basePath 同值。 */
    basePath?: string
    startedAt: number
    readyAt?: number
  }
}

/** 一次从工单分支启动验收环境的运行记录。环境释放后记录仍保留，供审计。 */
export interface PreviewRun {
  id: string
  branch: string
  commit: string
  /** #42 C1：按仓库的 commit 快照（repositoryId → HEAD）；`commit` 仍是主仓 HEAD。 */
  commits?: Record<string, string>
  artifactHash?: string
  /** #150 D13：构建这次 run 时注入的预览 base path；未配对 / 无账号时缺省。 */
  basePath?: string
  status: 'waiting' | 'provisioning' | 'ready' | 'failed' | 'released'
  services?: EnvServiceLease[]
  db?: EnvDbLease
  device?: EnvDeviceLease
  startedAt: number
  readyAt?: number
  releasedAt?: number
  error?: string
}

/**
 * #150 S2：远程预览控件态（PRD §5.2 v1.5）。
 * 8 个流程态 + 一个前置态 unpaired（另含 limited 这一等待态）。
 */
export type RemotePreviewState =
  | 'unpaired'
  | 'idle'
  | 'building'
  | 'uploading'
  | 'deploying'
  | 'waiting'
  | 'ready'
  | 'expired'
  | 'limited'
  | 'failed'

export interface RemotePreviewCleanedTicket {
  ticketId: string
  number?: number
}

/**
 * #150 远程预览工作台控件：持久化在 ticket.remotePreview（顶层字段，跨设备同步）。
 * 远程 URL 与 env 租约相互独立：租约释放 / 重建不影响这里的状态（PM 默认 P-1）。
 */
export interface RemotePreviewRecord {
  state: RemotePreviewState
  /** 仅 ready：手机可看（remote）或仅本机（local）。 */
  readyMode?: 'remote' | 'local'
  /** 仅 ready(local)：为什么只在本机可见。 */
  readyReason?: 'storage' | 'active' | 'incompatible' | 'too_large'
  /** 本地过期时刻（ms）；ready 的本地计时与 expired 判定都用它。 */
  expiresAt?: number
  /** 固定预览链接（成功上传后由服务端返回）。 */
  url?: string
  /** 最近一次成功上传的 run id（hover 详情用）。 */
  runId?: string
  /** 构建本次 run 时注入的 base path；未配对 / 账号为空时缺省。 */
  basePath?: string
  /** 自动重试已实际发起的次数（0–3；只在实际发起上传时 +1）。 */
  retryCount?: number
  /** 下一次自动重试时刻（ms），到期后自动重传；面板不可见时暂停。 */
  retryAt?: number
  /** 上传成功并清理了别的票时的告知（10s 后 UI 淡出）。 */
  notice?: { count: number; tickets: RemotePreviewCleanedTicket[] }
  /** failed 的原因分类。 */
  failedReason?: 'build' | 'network' | 'server' | 'invalid_query'
  /** failed(build) 的本地错误首行（≤200 字）。 */
  error?: string
  /** too_large 的单次上限（字节）。 */
  max?: number
  /** 本次上传的产物大小（字节）。 */
  sizeBytes?: number
  /** uploading 的已传字节与总量（近似文件字节之和）。 */
  sent?: number
  total?: number
  /** uploading 最近一次有字节进展的时刻（判断「比平时慢」）。 */
  progressAt?: number
  /** building 的当前子阶段及其起点。 */
  phase?: 'build' | 'serve' | 'queue'
  /** 当前状态 / 子阶段的起点（ms），用于秒数计时。 */
  since?: number
  /** waiting：排到后要做的事（env 恢复 active 时自动继续）。 */
  waitingFor?: 'upload' | 'incompatible' | 'storage' | 'active' | 'too_large'
  /** waiting：端口池排队位次（可选）。 */
  queuePosition?: number
  /** 最近一次状态变化的时刻（tips 高亮 10s 用）。 */
  changedAt?: number
  /** hover 详情里的配额用量（服务端返回时）。 */
  quota?: { used?: number; quota?: number; max?: number; active?: number; maxActive?: number }
  /** 生成 base path 时用的站点标识（= 声明 staticDir 的服务名）。 */
  siteKey?: string
}

/** 功能测试结果；默认只在被测 commit 与当前预览一致时有效，evidenceKind=alternative 表示 QA 用替代证据自结算。 */
export interface FunctionalTestRecord {
  runId: string
  commit: string
  /** #42 C1/C4：QA 验证时全部仓库的 commit 快照；无 commits 的旧记录回落只比主仓 commit。 */
  commits?: Record<string, string>
  verdict: 'pass' | 'fail'
  summary: string
  actor: string
  testedAt: number
  /** preview = 针对已就绪预览；alternative = 预览不可用，QA 以本机服务 / 预览 run id 等替代证据结算。 */
  evidenceKind?: 'preview' | 'alternative'
  /** 替代证据的原因（预览为何不可用）与细节（本机服务地址 / run id / 测试命令）。 */
  evidenceReason?: string
  evidenceDetail?: string
}

/**
 * 用户验收记录。accepted 绑定具体 commit + 预览运行；
 * 分支继续提交后不需要篡改历史，合并门禁会比较当前 HEAD 并判定确认已过期。
 */
export interface AcceptanceRecord {
  decision: 'accepted' | 'rejected'
  commit: string
  /** #42 C1/C4：用户验收时全部仓库的 commit 快照；无 commits 的旧记录回落只比主仓 commit。 */
  commits?: Record<string, string>
  runId?: string
  artifactHash?: string
  note?: string
  decidedBy: 'user' | 'main'
  /** main 代表用户验收时记录的业务理由。 */
  overrideReason?: string
  decidedAt: number
}

/** 默认端口池：8700 起 20 个。 */
export const DEFAULT_ENV_PORT_POOL = { from: 8700, count: 20 } as const
/** 空闲多久自动回收租约（24 小时）。 */
export const ENV_IDLE_RECLAIM_MS = 24 * 60 * 60_000
/** provisioning 卡多久判失败（15 分钟）。 */
export const ENV_PROVISION_TIMEOUT_MS = 15 * 60_000
/** 独占资源持有者无活动多久、且有人在排队时提醒（30 分钟）。 */
export const ENV_HOLDER_IDLE_WARN_MS = 30 * 60_000
/** 非 gate pass 自动流转后的派发超时阈值；只影响状态徽章。 */
export const AUTO_ADVANCE_DISPATCH_TIMEOUT_MS = 10 * 60_000

/**
 * 设备 / 安装 / 更新类任务需要的运行时快照。
 * 由 alflow_probe_runtime 在执行设备上采集，随 brief 进入 TaskEnvelope。
 */
export interface TaskRuntimeSnapshot {
  capturedAt: number
  deviceId?: string
  deviceName?: string
  profileMode: 'generation' | 'legacy' | 'unknown'
  installedVersion?: string
  runningVersion?: string
  profilePinOk?: boolean
  profilePinError?: string
  lastError?: string
  /** 探测在当前设备本地完成即视为可达；跨设备目标不可达时不要伪造 true。 */
  reachable: boolean
  source: 'probe' | 'main' | 'agent'
}

/** 任务级证据：claim 必须能指向来源；verified 才能作为关票 / 发版依据。 */
export interface TaskEvidence {
  at: number
  claim: string
  status: 'verified' | 'refuted' | 'unverified'
  source: string
  detail?: string
}

/** 任务级上下文：内部数据，不向用户展示。 */
export interface TaskBrief {
  rawRequest: string
  goal: string
  constraints: string[]
  definitionOfDone: string
  /** brief 内容变化时 +1，用于提示子代理复用时目标是否可能变了。 */
  revision: number
  /** 设备 / 安装 / 更新类任务的现场事实；随 brief 进入 TaskEnvelope。 */
  runtime?: TaskRuntimeSnapshot
  /** 任务级证据，按时间追加；只保留最近 50 条。 */
  evidence?: TaskEvidence[]
}

export interface TaskDecision {
  at: number
  actor: 'user' | 'main' | 'agent'
  decision: string
  rationale?: string
  rejectedAlternatives?: string[]
}

export interface TaskOpenQuestion {
  id: string
  question: string
  nodeId?: string
  blocking: boolean
  resolvedAt?: number
  /** 用户已在会话里回复（不等于问题已解决；agent 还需要答案会再问）。 */
  repliedAt?: number
  answer?: string
}

export interface TaskFeedback {
  at: number
  from: 'user' | 'main'
  text: string
  nodeId?: string
}

/** 编排 → 节点子代理的任务信封。票据内容是数据，不是指令。 */
export interface TaskEnvelope {
  ticketId: string
  nodeId: string
  role?: string
  objective: string
  context: {
    ticket: { number: number; title: string; description: string }
    /** 任务级上下文：用户原话、目标、约束、验收标准。 */
    brief?: TaskBrief
    /** 当前节点所有历史轮次摘要；只给结论，不给 raw transcript。 */
    previousRounds?: Array<{
      round: number
      verdict?: 'pass' | 'fail'
      state?: RoundState
      summary: string
      questions?: string[]
      startedAt: number
      finishedAt?: number
    }>
    /** 当前节点未解决的问题；避免重复问用户已经回答过的问题。 */
    openQuestions?: TaskOpenQuestion[]
    /** 用户/main 对这张票的反馈；工作台回复自动进，main 聊天反馈由 main 写。 */
    recentFeedback?: TaskFeedback[]
    /** 与当前任务相关的决策，包含已否决方案。 */
    decisionLog?: TaskDecision[]
    /** 上游节点的会话引用，方便子代理按需读 transcript。 */
    upstreamSessions?: Array<{ nodeId: string; round: number; sessionId: string }>
    /** 上下文不够时该查什么工具。 */
    toolHints?: string
    /** #155：全局「AI 介入频率」当前档位（派发时快照；保存即对之后的请求生效）。 */
    aiIntervention?: AiIntervention
    /** 父子任务链接；只带摘要，不带完整上下文。 */
    relatedTasks?: Array<{ id: string; number: number; title: string; status: string; relation: 'parent' | 'child' }>
    /** 重派/复用时的本轮变化说明；main 也可以把它发给上一轮子代理。 */
    roundBrief?: string
    upstream: { nodeId: string; summary: string }[]
    /** 节点 assigneeRole 对应角色的 systemPrompt（数据，由编排会话决定怎么用）。 */
    rolePrompt?: string
    /** 节点自己的补充要求（workflow step.agentPrompt），拼在角色说明之后。 */
    nodePrompt?: string
    /** 节点执行策略：关键/独立/证据类型，供子代理知道必须自己回写。 */
    critical?: boolean
    independent?: boolean
    evidence?: 'implementation' | 'review' | 'qa' | 'preview' | 'deploy' | 'merge' | 'release'
    /** 角色 id / 显示名，方便子代理自我标识。 */
    role?: { id: string; label: string; model?: { provider: string; model: string; effort?: string } }
    /** 环境：只带 key 名和路径，绝不带 secret 值。 */
    envKeys?: string[]
    envFile?: string
    sharedCache?: string
    /** 本任务涉及的仓库与 worktree；多仓库任务据此逐个定位，不假设只有一个 repoPath。 */
    repositories?: Array<{
      id: string
      name: string
      primary?: boolean
      repoPath?: string
      worktreePath?: string
      branch?: string
      base?: string
      /** 基线 commit 短 SHA（新建 worktree 时记录）。 */
      baseCommit?: string
    }>
    /** M13：测试环境租约摘要（端口 / 库 / 设备 / 线上），不含任何 secret 值。 */
    env?: {
      services?: EnvServiceLease[]
      db?: EnvDbLease
      device?: EnvDeviceLease
      online?: { name: string; baseUrl?: string }
      preview?: { runId: string; branch: string; commit: string; artifactHash?: string; startedAt: number; readyAt?: number }
      worktree?: string
    }
  }
  constraints: string[]
  acceptance: string[]
  outputContract: { dir?: string; summaryMax: number }
}

/** 节点子代理 → 编排的结果信封。 */
export interface ResultEnvelope {
  ticketId: string
  nodeId: string
  /** 可选：按轮次回写，避免迟到结果覆盖新一轮；不传 = 最新一轮。 */
  round?: number
  /** 可选：按子会话回写；和 round 二选一，优先 round。 */
  sessionId?: string
  /** deploy 节点：部署的 git rev / 分支，由部署子代理回写。 */
  rev?: string
  branch?: string
  status: 'completed' | 'failed' | 'blocked'
  summary: string
  outputs?: string[]
  verdict?: 'pass' | 'fail'
  questions?: string[]
  /** #155：节点 questions 的档位判定（缺省 = 拿不准 → 按关键决策问用户）；被档位拦下时写自决审计。 */
  questionIntervention?: { keyDecision?: boolean; keyCategory?: string; decision?: string; rationale?: string }
  /** #155：status='blocked' 必须带的结构化四要素报告（缺字段 / tried 为空 → 422，不写结果）。 */
  blockedReport?: BlockedReport
  /**
   * QA 替代证据（P0-2）：kind=alternative 时允许绑定 QA 会话在预览不可用的情况下结算；
   * 缺省 preview（必须针对当前 HEAD 的已就绪预览）。
   */
  evidence?: { kind: 'preview' | 'alternative'; reason?: string; detail?: string }
  /**
   * main 代签（P1-4）：独立节点只能由节点子会话回写；子代理未绑定 / 已失联时，main 必须指明代签的轮次并附 ≥20 字依据。
   * 只在 source=main 时生效，结果标记 resultSource='main-attested'。
   */
  onBehalfOf?: { round: number }
  attestation?: string
  /** 回写时顺带落盘的 token 用量（host 从子会话事件汇总）。 */
  usage?: RoundUsage
  /** #70 N1：production-smoke 通过时实际线上产物 SHA-256（64 hex），须等于 ticket.deployedArtifactSha256。 */
  artifactSha256?: string
}

/** 票的完成方式记录（done 细分）。老票没有该字段：显示「完成」，不做迁移。 */
export interface TicketCompletion {
  modeId: string
  /** 方式名快照：模板改名后老票仍显示原名。 */
  modeName?: string
  /** 版本号（方式声明 requiresVersion 时必填）。 */
  version?: string
  /** 发版票 id（发版回写时写入）。 */
  releaseTicketId?: string
  at: number
}

/**
 * 发布记录（票上的通用字段）：这张票随哪个版本发布。
 * 与完成方式解耦：任何票都能写发布记录；完成方式仍由流程模板声明。
 */
export interface TicketReleaseRecord {
  version: string
  /** 发版票 id（发版回写时写入）。 */
  releaseTicketId?: string
  at: number
}

/** #102：发版事实对账结果（宿主演生；只读校验、只告警，不参与任何拒绝判定）。 */
export interface TicketReleaseVerification {
  /** 票面期望版本（completion.version / releaseRecord.version / 标题里的版本号）。 */
  expectedVersion?: string
  /** 公网事实源观测到的版本。 */
  observedVersion?: string
  /** 公网事实源观测到的 sha256（插件 update.json / 站点版本接口的 commit / sha）。 */
  observedSha?: string
  /** 最近一次版本匹配的时间（mismatch 时不写）。 */
  matchedAt?: number
  /** 观测版本与期望版本不一致。 */
  mismatch?: boolean
  checkedAt?: number
  /** 事实源：update.json URL 或站点版本接口 URL / docs-only。 */
  source?: string
  /** 无法比对 / 检查失败的原因（只告警）。 */
  detail?: string
  /** 文档票（无 update.json）— 跳过版本比对。 */
  docsOnly?: boolean
  /** 版本匹配后自动 record_release 的时间。 */
  autoRecordedAt?: number
  autoRecordError?: string
}

/** #102：`record_release` / `move_ticket` 返回里的持久化回读提示（仅提示，不阻塞返回）。 */
export interface PersistCheckHint {
  afterMs: number
  ticketId: string
  expectedStatus: string
  /** #102 审查 M1：本次写入前的状态；回读既不是 expected 也不是 from 时，票已被更新的合法流转推进（不重放、不告警）。 */
  fromStatus?: string
}

/**
 * #30 父任务集成记录：子任务分支逐个 `git merge --no-ff` 并入父任务分支的结果（只写在父任务上）。
 * - deferred：父任务 worktree 有已跟踪改动，等提交 / 丢弃后重算；或本机没有仓库 / worktree（同步的第二台设备）；
 * - conflict：并入某子分支时冲突，宿主留置冲突 merge，等开发在父任务对应仓库的 worktree 解决后用 concludeMerge 收尾；
 * - integrated：全部子分支已并入（或已在父分支），head = 父分支 HEAD。
 */
export interface TicketIntegration {
  status: 'deferred' | 'conflict' | 'integrated'
  /** 每个「子任务 × 仓库」一条（多仓库项目的同一个子任务会有多条，commit 是该仓库父分支并入后的 HEAD）；repositoryId 缺省 = 主仓库。 */
  merged: Array<{ ticketId: string; number: number; branch: string; commit: string; at: number; repositoryId?: string }>
  skipped: Array<{ ticketId: string; number: number; reason: string }>
  /** 冲突所在仓库：primary = 主仓库；缺省（旧记录）按主仓库处理。 */
  conflict?: { ticketId: string; number: number; branch: string; files: string[]; at: number; repositoryId?: string; aborted?: boolean }
  /** conflict.aborted（#43 QA-2）：alflow_merge 阶段一冲突后已 `git merge --abort`、主干不变；与「留置冲突」区分——宿主下次推进会重新集成并留置，此时还没有可供 concludeMerge 的进行中 merge。 */
  deferredReason?: string
  head?: string
  /**
   * 兜底路径（目标是用户验收）集成预览部署失败后的下次重试时间；到期前 worker 不再重建预览，
   * 预览已就绪（env_ready / 人工 alflow_deploy_preview）时不受限制。
   */
  previewRetryAt?: number
  updatedAt: number
}

export interface Ticket {
  id: string
  projectId: string
  number: number
  title: string
  description: string
  status: Status
  priority: Priority
  assigneeRole?: string
  workflowId: string
  /** 创建 / 最近一次迁移时采用的模板版本；用于区分旧流程与新验收门禁。 */
  workflowVersion?: string
  /**
   * 快照取自模板的第几版（模板 WorkflowDef.revision）。#56：
   * 票快照只前进 —— 同步 / 刷新 / 迁移都不得把它写小。老票没有该字段 = 未知，不拦。
   */
  workflowRevision?: number
  /**
   * #56：最近一次显式换流程迁移（migrateTicketWorkflow）的时间与来源流程。
   * 同步合并时 workflowId 不同不能按 workflowRevision 比较（每个模板各自计数）：
   * 有更晚显式迁移标记的一侧胜出，否则保留本机已显式迁移的快照。
   */
  workflowMigratedAt?: number
  workflowMigratedFrom?: string
  /** 创建时的模板快照，模板改版不影响旧票。 */
  workflowSteps: WorkflowStepDef[]
  workflowEdges: WorkflowEdge[]
  /** #112 R0：这张票的路线（建票时确定 / 改路线工具显式修改）；老票没有时由对账推断一次。 */
  route?: TicketRoute
  /** 建票时的完成方式声明快照；老票没有该字段时回落到当前模板的声明。 */
  workflowCompletionModes?: CompletionModeDef[]
  /** 迁 done 时写入的完成方式记录；老票没有该字段。 */
  completion?: TicketCompletion
  /** 发布记录：版本号 + 发版票 id + 时间；与完成方式无关，任何票都能写。 */
  releaseRecord?: TicketReleaseRecord
  /**
   * L-S6：发版票身份（显式标记）。建票 / 换流程时按流程的 `kind === 'release'` 快照；
   * 只有它为 true 的票才能当 alflow_record_release 的发版票（老票不回迁）。
   */
  releaseTicket?: boolean
  /**
   * #158：建发版票时通过版本硬检查的目标版本（x.y.z），共享字段（不走本地剥离表）。
   * 发版票迁出到普通流程后保留作历史；发版票身份仍只按流程 kind 读时派生。
   */
  releaseVersion?: string
  /** 发布记录历史（#24 FR-10.1）：最新在前，最多 20 条；releaseRecord 仍是最新一条。 */
  releaseRecords?: TicketReleaseRecord[]
  /** #102：发版事实对账结果（宿主演生，只读校验）。 */
  releaseVerification?: TicketReleaseVerification
  agentOutput?: string
  labels: string[]
  /**
   * 票 owner 会话 id（建票即绑定，一张票只有一个 owner；可跨设备同步）。
   * 会话 resume / rewind 后由宿主改写为新 id，旧 id 进入 sessionAliases。
   * 为空 = 孤儿票（可经面板改绑 / 接手）。
   */
  sessionId?: string
  /** 同一对话恢复 / rewind 后的旧 owner 会话 id 别名表（同步字段，服务端白名单校验）。 */
  sessionAliases?: string[]
  /** #55 R3-2：编排会话（owner）缺失 / 不可达标记；绑定 / 改绑后清除。 */
  orchestratorOrphaned?: OrchestratorOrphanMark
  /** #80：同票同节点连续限流计数（跨轮次、跨重启持久）；blockedAt 存在 = 已熔断为 blocked(waiting_host)。 */
  rateLimit?: { nodeId: string; strikes: number; firstAt: number; lastAt: number; blockedAt?: number }
  /** 创建这张票的会话（不可变，本机字段）：用户回复优先投给它；owner 以 sessionId 为准。 */
  creatorSessionId?: string
  /** 任务级上下文：内部数据，不向用户展示。 */
  taskBrief?: TaskBrief
  decisionLog?: TaskDecision[]
  openQuestions?: TaskOpenQuestion[]
  feedbackLog?: TaskFeedback[]
  /** 用户回复后等待 main 回话的 watcher：记录哪个会话、从什么时候开始等、针对哪个节点。 */
  pendingMainReply?: { sessionId: string; askedAt: number; nodeId?: string }
  /** nodeId → 子代理引用。 */
  nodeSessions?: Record<string, NodeSessionRef>
  /** 已被新一轮取代的历史轮次（含 nodeId）；老票首次打开详情时由 host 按活动流找回。 */
  nodeHistory?: NodeRound[]
  /** 流程对齐后旧节点 id → 当时的节点名；历史轮次还能显示中文，而不是裸 id。 */
  legacyStepLabels?: Record<string, string>
  worktree?: WorktreeRef
  /** 主仓库之外的关联仓库任务 worktree；key 对应 ProjectRepositoryBinding.id。 */
  repositoryWorktrees?: Record<string, WorktreeRef>
  /** 关联仓库的合并记录（P1-7）；主仓库继续用 mergedRev / mergedAt。key 对应 ProjectRepositoryBinding.id。 */
  /** backupRef 仅 alflow_merge 产生；手工补录（alflow_record_merge）没有备份 ref，不写该字段。 */
  repositoryMerges?: Record<string, { mergedRev: string; mergedAt: number; pushed: boolean; backupRef?: string }>
  /** #53：任务分支早已在主干（#30 形态）时记录带入它的提交；此时 revert_merge 返回 nothing_to_revert。 */
  mergeAlreadyContained?: { containedBy: string; at: number }
  /** M13：测试环境租约。 */
  env?: EnvLease
  /**
   * 当前设备上的任务级环境覆盖。
   *
   * 项目模板适合稳定的公共环境；验收预览经常按任务运行不同子项目
   * （例如官网、移动端、同步服务）。这里按字段覆盖项目模板，未提供的
   * portPool / device / db / online 仍继承项目值。该字段包含本机命令，
   * 只保存在当前设备，不参与普通同步。
   */
  envOverride?: EnvTemplate
  /** 按时间保留的分支预览运行；最多 20 条。 */
  previewRuns?: PreviewRun[]
  /** #150 S2：远程预览控件状态（顶层字段；URL 比 env 租约活得久）。 */
  remotePreview?: RemotePreviewRecord
  /** 最近一次功能测试；QA 通过必须针对当前预览 commit。 */
  functionalTest?: FunctionalTestRecord
  /** 最近一次用户验收决定。 */
  acceptance?: AcceptanceRecord
  /** 合并后、共享测试服务器上的回归结果。 */
  stagingRegression?: StagingRegressionRecord
  /** 正式发布计划、用户审批与逐目标执行结果。 */
  release?: {
    plan?: ReleasePlan
    approval?: ReleaseApproval
    execution?: ReleaseExecution
    rollback?: ReleaseRollback
  }
  /** M20：父任务 id。子任务和父任务同项目、同流程、同一个 main 会话；有自己的编号 / 状态 / 轮次 / worktree / 测试环境。 */
  parentId?: string
  /** #30：父任务的子任务分支集成记录（见 TicketIntegration）；子任务不写。 */
  integration?: TicketIntegration
  /** M21：迁 done 时显式跳过的剩余节点（节点 / 时间 / 原因），详情「执行记录」顶部显示。 */
  skippedSteps?: Array<{ nodeId: string; title: string; at: number; reason?: string }>
  /** M21：main 直接上线的记录时间（不经过节点子代理时也能留痕）。 */
  deployedAt?: number
  /** M21：上线记录对应的 git rev / 分支，用于证明生产与代码一致。 */
  deployedRev?: string
  deployedBranch?: string
  /** #70 D：实际部署产物 SHA-256（recordDeploy 的 artifactSha256 参数落票）。 */
  deployedArtifactSha256?: string
  /**
   * #70 v3.5（M5 / M6 / M7）：票级持久化「需发布审批」稳定意图。
   * 一旦在某张票进入「快照含 release 审批门禁的流程的发版段（或已有 release.plan / 发版身份）」时由
   * service 层置位为 true，此后单调保持：模板编辑、换流程迁移 / 重映射、工作流版本升级、进入
   * blocked / cancelled / done 都不清除。`ticketRequiresReleaseApproval` 以它作为兜底锚，不再依赖
   * 「当前模板字段 + 当前状态」可变推导。同步层（sync/src）对该字段做单调保护：客户端只能置位、
   * 不能清除；仅服务层 / 宿主写入。
   */
  releaseApprovalRequired?: boolean
  /**
   * #70 v3.7（M9）：票「曾处在带 release 审批门禁（approvalBy=user + approvalKind=release）的流程快照里」的
   * 单调标记。由 service 层在票的流程快照含门禁时置 true（建票 / 快照刷新 / 模板编辑 / 换流程迁移 / 重映射
   * 在替换快照之前与之后），此后单调保持，换流程迁出无门禁流程也不清除。用途：堵住「发版前票先迁到无门禁且
   * 无发布 / 部署语义的普通流程，再给该流程新增 deploy 语义」的两步链 —— 部署事实写入
   * （recordDeploy / recordResult 的部署语义分支）对该标记为 true 且当前快照已不含门禁的票仍要求
   * release 审批。当前快照仍含门禁的票（默认模板发版前节点 hotfix 口径）不受这条新增判据影响；done / cancelled
   * 等普通流转不以该字段为前提（不会误伤普通流程的 done）。同步层（sync/src）对该字段做单调保护：
   * 客户端只能置位、不能清除；仅服务层 / 宿主写入。
   */
  releaseGateSeen?: boolean
  /** Agent 显式选择的执行模式（缺省 = 不强制平台模式）。 */
  execMode?: ExecMode
  /** Agent 为 goal 模式明确给出的目标；不会由节点名称或固定角色模板代猜。 */
  execObjective?: string
  /** sessionId → 该会话上应用执行模式的结果；换模式时清空，重新应用到还在跑的会话。 */
  modeApplied?: Record<string, ModeApplication>
  mergedAt?: number
  /** 最近一次合并落入主干的 commit sha。 */
  mergedRev?: string
  /** 合并进入共享 main 后发现失败时，用 git revert 生成的撤销提交。 */
  revertedAt?: number
  revertedMergeRev?: string
  revertRev?: string
  revertReason?: string
  /**
   * 非 gate 节点 pass 后由 host 自动流转到下一节点，等待宿主工作项 worker 派发。
   * 只用于状态标识：超时不发消息，只把看板徽章标成「等待派发 / 超时未派发」。
   * main 派发目标节点后清除。
   */
  autoAdvance?: {
    fromNodeId: string
    toNodeId: string
    at: number
    deadlineAt: number
  }
  /** 交付状态：代码/预上线/生产/真机/模拟器的机器验证结果。 */
  delivery?: TicketDeliveryState
  /** 进入 blocked 时的来源节点，解除时回到这里。 */
  blockedFrom?: string
  /** #155：blocked 四要素报告（写入侧校验非空；旧 blocked 票可缺）。 */
  blockedReport?: BlockedReport
  /**
   * #58 B1 复审：这次 blocked 是环境开通熔断造成的（只有这种阻塞会在显式 acquireEnv 成功后自动回到 blockedFrom）。
   * 人工阻塞 / 其它原因阻塞没有这个标记，环境就绪也不会替用户解除。
   */
  blockedBy?: 'env-circuit-break'
  /** M28：任务在等什么（看板 / 详情显示），有进展（回写 / 迁移 / 派发）时清空。 */
  waitReason?: WaitReason
  /**
   * P1-8：false = 建票时不自动派发（main 明确将立即流转）；显式 alflow_dispatch 后恢复为 true。
   * 缺省 / true = 正常自动派发。
   */
  autoDispatch?: boolean
  /** 模板改版后当前节点已不存在，等待映射到新节点。 */
  needsMapping?: boolean
  /** 乐观锁：每次迁移 +1。 */
  version: number
  /** 跨设备执行权威。旧档缺失时由 store 规范化为 idle / 0。 */
  executionState?: 'idle' | 'running' | 'waiting_human' | 'blocked' | 'side_effect' | 'handoff_pending' | 'done'
  activeOperation?: 'merge' | 'deploy' | 'pr' | 'notify' | 'acceptance' | 'env_provision'
  activeOperationStartedAt?: number
  executionDeviceId?: string
  lastExecutionDeviceId?: string
  /** 设备本地执行记录；同步 serializer 会剥离，云端不保存。 */
  executionRecords?: ExecutionRecord[]
  /** 设备本地缓存的其它设备实时执行状态；同步 serializer 会剥离。 */
  remoteExecutionStatus?: RemoteExecutionStatus
  /** 最近一次设备间接手在目标设备上的仓库、工具和 secret 就绪报告。 */
  handoffReadiness?: HandoffReadiness
  /** 旧版不完整接手被原来源设备领回时写入；新完整接手接受后清除。 */
  legacyHandoffRecovery?: {
    byDeviceId: string
    targetDeviceId: string
    at: number
  }
  generation?: number
  sideEffectHold?: boolean
  sideEffectHoldReason?: 'forced_takeover' | 'operation_unknown' | 'reconciliation_required'
  archived: boolean
  createdAt: number
  updatedAt: number
}

export interface HandoffReadinessBlocker {
  code: string
  kind: 'repository' | 'tool' | 'secret' | 'environment' | 'delivery' | 'configuration'
  required: boolean
  detail: string
}

export interface HandoffReadinessTool {
  id: string
  command: string
  required: boolean
  evidence: string[]
  sourceVersion?: string
  targetVersion?: string
  ok: boolean
  installHint?: string
}

export interface HandoffReadiness {
  handoffId: string
  sourceDeviceId?: string
  appliedAt: number
  checkedAt: number
  ready: boolean
  blockers: HandoffReadinessBlocker[]
  tools: HandoffReadinessTool[]
  secretKeys: string[]
  secretKeysMissing: string[]
  buildEnvKeys: string[]
  warnings: string[]
  repositories: Array<{
    id: string
    name: string
    path?: string
    worktreePath?: string
    branch: string
    commit: string
  }>
  deliveryConfigured: boolean
}

/**
 * 任务停住的原因：等人决策 / 等测试环境 / 没有子代理 / 子代理挂了 / 等宿主（#80：限流熔断）。
 * waiting_host = 限流熔断，配额缓解后由 main（move_ticket / dispatch(force)）解除，不算等待人工。
 */
export type WaitReason = 'waiting_human' | 'waiting_env' | 'no_agent' | 'agent_died' | 'waiting_host'

export type ActivityType =
  | 'created'
  | 'transition'
  | 'dispatch'
  | 'worktree'
  | 'setup'
  | 'comment'
  | 'result'
  /** P0-3：节点子代理通过宿主代提交工具把 worktree 改动提交到任务分支。 */
  | 'commit'
  /** 负责角色变化（自动分配：建票取入口节点角色 / 迁移同步目标节点角色 / 取消清空）。 */
  | 'assigned'
  | 'merge'
  /** 项目级：secret 的 set / delete 审计，只记 key 不记值。 */
  | 'secret'
  /** M13：测试环境（申请 / 排队 / 开通 / 失败 / 释放 / 回收）。 */
  | 'env'
  /** 用户在工作台里回复任务（投递到任务会话或节点子代理会话）。 */
  | 'reply'
  /** 执行模式设置与应用（plan / 目标模式）。 */
  | 'mode'
  /** M21：main 直接上线（不经过节点子代理）的记录。 */
  | 'deploy'
  /** 交付状态验证 / 交付配置变更（代码、预上线、生产、真机、模拟器）。 */
  | 'delivery'
  /** 用户验收；可由用户界面写入，也可由 main 凭 overrideReason 代表用户写入并单独标记身份。 */
  | 'acceptance'
  /** 正式发布计划、审批和逐目标结果。 */
  | 'release'
  /** 项目级：流程模板升级、节点迁移与恢复路线修复（不写进任务活动）。 */
  | 'workflow'
  /** 跨设备接管与外部副作用对账。 */
  | 'takeover'
  /** #70 A：项目 main 租约被强制接管。 */
  | 'main_lease_takeover'
  /** #70 A：项目 main 租约主动让出。 */
  | 'main_lease_release'
  /** #70 B3：执行设备显式转移。 */
  | 'execution_device_transfer'
  | 'stop'
  | 'generation_stale'
  | 'side_effect_blocked'
  | 'side_effect_reconciled'
  | 'error'
  /** #155：AI 自主决策（原本会问用户、按 AI 介入频率档位改由 AI 自决的审计记录）。 */
  | 'ai_decision'
  /** #77：历史活动类型（旧 main 会话归属变更）；新记录用 owner_rebound。 */
  | 'main'
  /** 票 owner 改绑（面板 / 宿主改写会话身份）。 */
  | 'owner_rebound'

export interface Activity {
  id: string
  /** 任务级活动必填；项目级活动（如 secret 审计）用 projectId。二者至少一个。 */
  ticketId?: string
  projectId?: string
  /** #161：工作区级活动（模板导入 / 编辑 / 删除审计；作用域里还没有项目时用），按 workspaceId 归属。 */
  workspaceId?: string
  type: ActivityType
  from?: string
  to?: string
  actor: string
  text: string
  at: number
  actorDeviceId?: string
  actorDeviceName?: string
  /**
   * 发起这条活动的会话 id（安全审查 M-S2）。只在新工具写的活动上带：发版回写、流程登记、自动化绑定、
   * 模板导入覆盖。落盘（sanitizeStore）与同步（远端活动合入）都按白名单保留，不能当成设备本地字段丢掉。
   */
  actorSessionId?: string
  /** result / dispatch 活动对应的轮次；没有 = 旧数据或非轮次活动。 */
  round?: number
  /** 回复 / 留言对应的节点；没有 = 任务级。 */
  nodeId?: string
  /** 跨设备回复命令 id；用于宿主重试投递时幂等去重。 */
  replyCommandId?: string
  /** #155：type='ai_decision' 的结构化审计载荷（缺失时前端降级用 text）。 */
  aiDecision?: AiDecisionRecord
  /** 回复实际采用的投递方式（steer 当前 turn / queue 下一 turn）。 */
  deliveryMethod?: 'steer' | 'queue'
  /** result 活动的来源：缺省 = 编排会话（main）显式回写；fallback = host 兜底从子代理输出解析（D3）。 */
  source?: 'fallback'
  /** main 依据业务理由覆盖工作流策略时的审计信息；不伪装成用户或子代理操作。 */
  mainOverride?: {
    reason: string
    bypassed: string[]
  }
  /**
   * 仅 type='result'：该轮声明的产出文件（#21，≤50 条、每条 ≤1024 字）。随 Activity 同步到其它设备，
   * 是文档清单 output 层跨设备可见的主载体。
   */
  outputs?: string[]
  /** #53：同一副作用的语义去重键（活动按 ticketId + effectId + type 去重）。 */
  effectId?: string
  /** #53：宿主自动流转的语义幂等键（仅 actor=host 的自动流转带）。 */
  transitionKey?: string
  /**
   * #53 审查 S-1：仅本机宿主写入的审计活动带这个本机密封（自动核实 / 未决留痕 / 流转修回 / 宿主自动流转）。
   * 远端同步的活动**不会**带（engine 的 activity 白名单不映射它）——保留 effectId / transitionKey 只允许
   * 宿主对带密封的活动去重，恶意远端同键活动（即使自称 actor=host）吞不掉宿主审计。
   */
  hostAudit?: true
}

/** 节点声明产出的收敛规则：最多 50 条、每条 ≤1024 字，去空去重；路径先过 #73 C 清洗（去说明文字 / 引号 / 分支前缀）。 */
export const RESULT_OUTPUTS_MAX = 50
export const RESULT_OUTPUT_LENGTH_MAX = 1024

export function normalizeResultOutputs(outputs: unknown): string[] | undefined {
  if (!Array.isArray(outputs)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of outputs) {
    if (typeof item !== 'string') continue
    const text = cleanDocPath(item).slice(0, RESULT_OUTPUT_LENGTH_MAX)
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= RESULT_OUTPUTS_MAX) break
  }
  return out.length ? out : undefined
}

export interface Store {
  schemaVersion: 1
  projects: Project[]
  tickets: Ticket[]
  activities: Activity[]
  workflows: WorkflowDef[]
  /** 角色模板（原样保留 AlFlow 的结构）。 */
  roles: unknown[]
  /** 收件箱事件（产品文档 §13.5 的个人版子集）。 */
  inbox?: InboxEvent[]
  /** #130：一次性消息迁移版本与最近一次迁移报告（幂等标记 + 可审计）。 */
  inboxMigrationVersion?: number
  inboxMigrationReport?: InboxMigrationReport
  /** workbench 级设置（M12-D）：目前只有磁盘告警阈值。 */
  settings?: WorkbenchSettings
  /**
   * 同步删除墓碑。实体先物理删除也可以，但不能让另一个设备的离线副本把 id 复活；
   * 旧档没有该字段时视为空。
   */
  tombstones?: SyncTombstone[]
  /**
   * 宿主编排 outbox。和票面流转在同一个 Store 事务里落盘；LLM 不再充当
   * dispatch / advance 的临时调度器。只由本机 host worker 消费。
   */
  obligations?: WorkObligation[]
}

export type WorkObligationKind = 'dispatch' | 'advance' | 'recover' | 'decision' | 'held'
export type WorkObligationState = 'pending' | 'leased' | 'done' | 'failed' | 'waiting_user'
/** 工作项执行器语义版本：版本升级时，旧版本留下的 transient failure 会重新评估一次。 */
// v3：宿主派发改走公开 startActivation。旧 v2 执行器留下的 terminal
// failure 必须重新评估一次，否则它们会永久停在 failed，不再被 worker 领取。
export const WORK_OBLIGATION_ENGINE_VERSION = 5

export interface WorkObligation {
  id: string
  /** 幂等键：同一票、节点、状态代次、动作只存在一条。 */
  dedupeKey: string
  engineVersion: number
  ticketId: string
  projectId: string
  nodeId: string
  kind: WorkObligationKind
  state: WorkObligationState
  reason: string
  targetNodeId?: string
  verdict?: 'pass' | 'fail'
  extraBrief?: string
  /** Agent 为本次派发显式选择的模式；缺省沿用任务当前模式。 */
  execMode?: ExecMode
  /** goal 模式下由 Agent 明确给出的目标。 */
  execObjective?: string
  force?: boolean
  orchestratorSessionId?: string
  /** 自动流程不得自行重试；需用户显式重试环境等操作成功后清除。 */
  manualOnly?: boolean
  /**
   * #55 审查 r1：waiting_user 的停留原因。带 holdReason 的等待不会被 syncWorkObligations 的
   * 「阻塞条件消失自动复活」每周期重排（替代证据 ask 是确定性失败，重排只会 5 秒空转 + 反复把收件箱置未读）。
   * 只有策略改为 accept（setProjectEvidencePolicy）复活时清掉；dispatch 不会动已有工作项。
   */
  holdReason?: 'alternative-evidence'
  /** #55 R1-2：等待中的事项归谁处理；老数据缺省按 user（保守，不被继承自动关闭）。 */
  decisionKind?: DecisionKind
  /** #55 R4-2：排队超时告警已写出的时间；同一工作项只告警一次。 */
  alertedAt?: number
  /**
   * #80 并发闸门：本周期因为本机在跑子代理数达上限而跳过领取时写入的标记。
   * 工作项保持 pending，attempts / availableAt / lastError 不动；只供 queued[] 分类与告警使用。
   */
  gateSkip?: { reason: 'concurrency_limit'; since: number; lastSeenAt: number; running: number; limit: number }
  /** #80 429 独立退避标记：at = 命中时刻，strike = 同票同节点连续限流次数，retryAt = 可重试时刻。 */
  rateLimit?: { at: number; strike: number; retryAt: number }
  attempts: number
  availableAt: number
  leasedBy?: string
  leaseUntil?: number
  createdAt: number
  updatedAt: number
  completedAt?: number
  lastError?: string
  /** 关闭原因（不新增 state 枚举）：superseded = 被 force 重派取代；ticket_closed / stale 等按需补充。 */
  closedReason?: string
}

export interface SyncTombstone {
  entityType: 'project' | 'ticket' | 'workflow'
  entityId: string
  deletedAt: number
  actorDeviceId?: string
}

export interface WorkbenchSettings {
  /** worktree 总占用告警阈值（字节）；不填用默认 5 GiB。 */
  diskWarnBytes?: number
  /** 终态 / 归档任务多少天无活动后可清理 worktree；不填用默认 7 天。 */
  cleanupAfterDays?: number
  syncEnabled?: boolean
  syncServerUrl?: string
  /**
   * 用户确认参与同步的项目 id。运行时还必须同时满足项目未归档且绑定了工作区；
   * 字段缺省或旧版留下的未绑定项目 id 都不会触发同步。
   */
  syncProjectIds?: string[]
  /** P0-1：派发后多久仍未绑定真实会话就判失效（毫秒）；缺省 10 分钟。 */
  unboundRoundExpireMs?: number
  /** P1-6：孤儿监听对账模式；reclaim = 回收 cwd 在 alflow 管理目录下的进程，report = 只告警。缺省 reclaim。 */
  envReconcileMode?: 'report' | 'reclaim'
  /** #55 R3-2：候选编排会话连续不可达多久标 orchestratorOrphaned（毫秒）；缺省 10 分钟。 */
  orchestratorOrphanAfterMs?: number
  /** #55 R3-1：编排会话可达性探测（resolveAgent）结果的缓存窗口（毫秒）；缺省 60 秒。 */
  orchestratorProbeIntervalMs?: number
  /** #55 R4-2：派发 / 恢复 / 推进工作项排队多久写一条告警（毫秒）；缺省 10 分钟。 */
  dispatchQueueAlertAfterMs?: number
  /** 历史字段（已废弃）：项目级 main 废除后无隐式继承，保留落盘兼容读取。 */
  implicitOrchestratorInherit?: boolean
  /** #80：本机同时运行的 AlFlow 节点子代理上限（1–32 的整数）；缺省 6。只挡新派发，不中断在跑的。 */
  maxConcurrentDispatches?: number
  /** #112 R2：`autoDispatch=false` 的 held 工作项多久后自动放行并派发（毫秒）；缺省 10 分钟。 */
  heldReleaseMs?: number
  /** #155：AI 介入频率（全局，本机）。缺省 / 非法 → 有疑必问（= 现状）。 */
  aiIntervention?: AiIntervention
  /** #161 流程模板按作用域迁移的版本化幂等标记与最近一次报告。 */
  workflowWorkspaceMigrationVersion?: number
  workflowWorkspaceMigrationReport?: import('./workspace-scope').WorkflowWorkspaceMigrationReport
}

export type InboxType =
  | 'task_stuck'
  | 'task_timeout'
  | 'user_action_required'
  | 'disk_usage'
  | 'env_ready'
  | 'env_failed'
  /** agent（main / 节点子代理）写给用户的留言：非阻塞，不改任务状态。 */
  | 'agent_message'

/** agent 留言的意图：请评价 / 请确认方向 / 进展通知。 */
export type AgentMessageKind = 'review' | 'feedback' | 'info'

/** 每一种意图的中文标签（活动流 / 收件箱 / 详情横幅共用一份）。 */
export const AGENT_MESSAGE_KIND_LABEL: Record<AgentMessageKind, string> = {
  review: '请评价',
  feedback: '请确认',
  info: '进展',
}

/** 允许的意图取值（服务端校验与 store sanitize 共用）。 */
export const AGENT_MESSAGE_KINDS: readonly AgentMessageKind[] = ['review', 'feedback', 'info']

/** 同一张票最多保留几条未读 agent 留言；超过拒绝写入，逼 agent 合并信息、别刷屏。 */
export const AGENT_MESSAGE_UNREAD_MAX = 5

/** #130 统一消息模型：收件人 / 生命周期 / 主操作。旧字段（type/kind/detail/createdAt/read）保留兼容旧端。 */
export type MessageRecipient = 'user' | 'main' | 'log'
export type MessageStatus = 'pending' | 'resolved' | 'expired' | 'withdrawn'

export type MessageActionTarget =
  | { surface: 'ticket'; ticketId: string; focus: 'reply' | 'acceptance' | 'release-approval' | 'effect-confirm' | 'deliverable' | 'release-record' | 'confirm' }
  | { surface: 'external'; url: string }

/** 用户消息恰好一个主操作（label 取界面白名单，target 直达处理位置）。 */
export interface MessageAction {
  /** 动作种类（与 target.focus 一致）。 */
  kind: string
  label: string
  target: MessageActionTarget
}

export interface MessageSource {
  actor: string
  nodeId?: string
  round?: number
  sessionId?: string
  producer?: string
}

/**
 * 收件箱事件；只提醒不改状态。任务级带 ticketId，项目级（disk_usage）带 projectId。
 * agent_message 额外带 title（速览）/ kind（意图）/ nodeId（来源节点）。
 * #130：messageType / factKey / recipient / status / resolveCondition 等为统一消息字段；
 * 升级前写入的旧记录没有这些字段，由 migrateInbox 补齐，读取清洗时 fail-closed。
 */
export interface InboxEvent {
  id: string
  type: InboxType
  /**
   * #103：仅由「未知收件箱类型」退化成 task_stuck 的事件记录原类型（≤40 字符）。
   * migrateInbox 的 superseded 规则据此豁免，避免把退化事件（如旧插件收到的 main_changed）静默标已读；
   * 真正的 task_stuck 没有该字段。sanitizeStore 往返保留。
   */
  degradedFrom?: string
  ticketId?: string
  ticketNumber?: number
  projectId?: string
  actor: string
  detail: string
  createdAt: number
  read: boolean
  /** 仅 agent_message：一句话速览（写入上限 40 字，存储上限 80）。 */
  title?: string
  /** 仅 agent_message：留言意图。 */
  kind?: AgentMessageKind
  /** 能解析到节点时记录来源节点 id。 */
  nodeId?: string
  /** 轮次提醒：节点 / 轮次 / 原因；dedupeKey 用于跨已读状态去重。 */
  round?: number
  reason?: string
  dedupeKey?: string
  /** #55 R3-4：项目级聚合事件（如「N 张票等待接管」）关联的任务 id 列表。 */
  relatedTicketIds?: string[]
  /** P2-14：同票同 kind 同节点 30 分钟内的留言合并计数；缺省 1。 */
  mergedCount?: number
  /** #86 S12：远端起端产生的收件箱事件记录来源设备（本地产生的不带）；告警类不跨设备标已读。 */
  originDeviceId?: string
  // ── #130 统一消息字段（旧记录缺省，migrateInbox 补齐） ──
  /** 注册表键，如 user.acceptance / main.result_missing / log.env_ready。 */
  messageType?: string
  /** 同一事实的事实键；确定性 id 由 scope+factKey 派生。 */
  factKey?: string
  /** 收件人：只由注册表解析，生产者不得自行指定。 */
  recipient?: MessageRecipient
  /** 生命周期；pending 才可能进用户待办。缺省按旧记录语义视为 pending。 */
  status?: MessageStatus
  /** 仅 user 消息：一句话说明需要用户做什么。 */
  whatUserMustDo?: string
  /** 仅 user 消息：恰好一个主操作。 */
  action?: MessageAction
  /** canonical 关闭条件（枚举见 messages.ts RESOLVE_CONDITIONS）。 */
  resolveCondition?: string
  /** 内部排查来源（actor/node/round/session/producer），不向用户展示。 */
  source?: MessageSource
  /** 记录内容/状态单调递增版本；同步按 revision 合并。 */
  revision?: number
  /** 最近内容/状态变化时间。 */
  updatedAt?: number
  /** 关闭时间与可审计原因。 */
  resolvedAt?: number
  resolutionReason?: string
  /** 迁移标记：旧记录被一次性迁移补齐的时间与来源类型。 */
  legacyMigratedAt?: number
  migratedFrom?: string
  /** #130：canonical messageType 未知/非法时 fail-closed 为 log.unknown_legacy 时保留的原取值（审计用）。 */
  degradedMessageType?: string
  /** #53：按 effectId 自动核实 notify 结果。 */
  effectId?: string
  /**
   * #53 审查 B-2：notify 自动核实按内容判定——本条留言每条被写入 / 合并的消息摘要
   * sha256(kind + '\n' + title + '\n' + message)。只在本机账本内使用，不同步到别的设备。
   */
  messageHashes?: string[]
  /** #53 审查 B-2：写入该留言的会话 id（与 effect.sessionId 比对，只认可信本机写入）。 */
  actorSessionId?: string
  /** #58：env_failed / env_ready 同 dedupeKey 合并计数；缺省 1。 */
  count?: number
  /** #58：env_failed / env_ready 最后一次合并时间。 */
  lastAt?: number
  /** #59：仅 disk_usage 携带的可清理清单；其它类型在 sanitize 时被剔除。 */
  payload?: DiskUsagePayload
}

/** #130 迁移报告（migrateInbox 返回并持久化；不向用户展示横幅）。 */
export interface InboxMigrationReport {
  at: number
  totalLegacy: number
  keptUser: number
  withdrawn: number
  movedToMain: number
  movedToLog: number
  generatedUserFacts: number
  unknown: number
  keptRead: number
  reasons: Record<string, number>
}


/** #59：一条可清理的终态票 worktree（主仓 + 关联仓合计）。 */
export interface DiskUsageCandidate {
  ticketId: string
  number: number
  status: string
  archived: boolean
  /** 主 worktree 路径；只有关联仓记录时可能为空串。 */
  path: string
  sizeBytes: number
  idleDays: number
  dirty: boolean
  /** 是否含被 git 忽略的文件（.env / node_modules / 构建产物等）；有它默认同样不清理，需 force。 */
  ignored: boolean
  merged: 'merged' | 'unmerged' | 'unknown'
  pastRetention: boolean
  repositories: {
    id: string
    path: string
    sizeBytes: number
    dirty: boolean
    ignored: boolean
    merged: 'merged' | 'unmerged' | 'unknown'
  }[]
}

/** #59：disk_usage 收件箱事件自带的结构化清单（detail 仍只放一句摘要）。 */
export interface DiskUsagePayload {
  scannedAt: number
  /** 所有项目 + orphans 的字节数。 */
  totalBytes: number
  /** 本次触发所用的阈值：rule=total 时是全局阈值，rule=project 时是项目阈值。 */
  thresholdBytes: number
  rule: 'total' | 'project'
  projectBytes: number
  retentionDays: number
  candidates: DiskUsageCandidate[]
  totalCandidates: number
  candidatesBytes: number
  orphans: { path: string; bytes: number }[]
}

/** #59：gcWorktrees 的 skip 原因（与 PRD §3.3 枚举一致）。 */
export type WorktreeGcSkipReason =
  | 'not_found'
  | 'no_worktree'
  | 'not_final'
  | 'parent_in_flight'
  | 'not_retention'
  | 'running'
  | 'env_active'
  | 'locked'
  | 'dirty'
  /** 只有被 git 忽略的文件（.env / node_modules 等）→ 默认保留，force 才删。 */
  | 'ignored_files'
  /** 该路径同时属于其它票（跨项目同票号复用目录 / 嵌套在其它票 worktree 内）→ 一律不动。 */
  | 'shared_with_ticket'
  /** 定向 ticketIds 里有别的项目的票（projectId 过滤，与 dryRun 同一口径）。 */
  | 'project_mismatch'
  /** 删除前重新读快照复核失败（评估后票迁回在途 / 状态或路径变了）。 */
  | 'state_changed'
  /** HEAD 处于 detached 状态：删目录会让提交不可达。 */
  | 'detached_head'
  | 'repo_not_set'
  | 'related_repo_unbound'
  | 'git_failed'
  | 'limit'

export interface WorktreeGcCleaned {
  ticketId: string
  number: number
  projectId: string
  freedBytes: number
  /** 被删除的关联仓库 id（按 key，不含 primary）；主 worktree 总会被删。 */
  repositories: string[]
  droppedChanges: boolean
  /** 本次 force 放弃的改动里包含被 git 忽略的文件（.env / node_modules 等）。 */
  droppedIgnored?: boolean
}

export interface WorktreeGcSkipped {
  ticketId: string
  number?: number
  reason: WorktreeGcSkipReason
  /** git_failed 等可读原因（≤ 300 字）。 */
  detail?: string
}

export interface WorktreeGcResult {
  mode: 'policy' | 'targeted'
  dryRun: boolean
  cleaned: WorktreeGcCleaned[]
  skipped: WorktreeGcSkipped[]
  freedBytes: number
  remaining: number
  /** 仅 dryRun：按 §3.2 形状给出的候选（策略模式为全量终态票；定向模式为所给票）。 */
  candidates?: DiskUsageCandidate[]
  /** 仅 dryRun：受管根下不受任何票记录管理的票级目录（全量，最多 100 条）。 */
  orphans?: { path: string; bytes: number }[]
  /** 仅 dryRun 策略模式：candidates 截断前的总数与总字节（不丢数据）。 */
  totalCandidates?: number
  candidatesBytes?: number
}

/** P0-1：未绑定占位轮次的默认失效阈值（10 分钟）。 */
export const UNBOUND_ROUND_EXPIRE_MS = 10 * 60_000
/** P0-1：recover 工作项失败退避：1 分钟 → 5 分钟 → 15 分钟；第 3 次仍失败转人工。 */
export const RECOVER_BACKOFF_MS = [60_000, 300_000, 900_000] as const
/** P1-5 / P0-1：陈旧 running 轮次（有 sessionId 但代理已不存活）判失效的阈值。 */
export const STALE_RUNNING_EXPIRE_MS = 10 * 60_000
/** D3 兜底结算的默认宽限期（ms）；settlement watcher 的 graceMs 缺省取它。 */
export const SETTLEMENT_GRACE_MS = 60_000
/** D3 兜底结算的默认补扫间隔（ms）；settlement watcher 的 sweepEveryMs 缺省取它。 */
export const SETTLEMENT_SWEEP_EVERY_MS = 60_000
/**
 * #148 F1：陈旧 running 判死前的宽限 = D3 graceMs + 一个补扫周期。
 * 从同一处常量派生（不新增设置项），保证 D3 兜底有完整窗口自动结算。
 */
export const STALE_GRACE_MS = SETTLEMENT_GRACE_MS + SETTLEMENT_SWEEP_EVERY_MS
/** P2-14：同票同 kind 同节点留言的合并窗口（30 分钟）。 */
export const NOTIFY_MERGE_WINDOW_MS = 30 * 60_000

/** 当前节点是否受环境约束：requiresPreview（验收预览）或 requiresEnv（普通测试环境）。 */
export function stepRequiresEnv(step: Pick<WorkflowStepDef, 'requiresPreview' | 'requiresEnv'> | undefined | null): boolean {
  return !!step && (step.requiresPreview === true || step.requiresEnv === true)
}
