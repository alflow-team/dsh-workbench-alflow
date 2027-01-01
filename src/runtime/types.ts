export type RuntimeRunKind = 'main' | 'child'

export type RuntimeRunPhase =
  | 'active'
  | 'interrupted'
  | 'preflight_failed'
  | 'recovering'
  | 'waiting_confirmation'
  | 'recovery_failed'
  | 'completed'
  | 'cancelled'

export type RuntimeEffectKind = 'commit' | 'push' | 'merge' | 'pr' | 'deploy' | 'notify' | 'other'

export type RuntimeEffectState = 'started' | 'committed' | 'unknown' | 'reconciled'

export interface RuntimeOwner {
  /** One loaded plugin instance. A DSH restart creates a different value. */
  instanceId: string
  pid: number
  /** Monotonic write fence. Only the current epoch may update this run. */
  epoch: number
  leaseUntil: number
}

export interface RuntimeCheckpoint {
  sessionId: string
  /** Last DSH session event sequence observed by this Run. */
  seq?: number
  turn?: number
  step?: number
  lastEventType?: string
  /** True after turn/start and before the matching turn/end. */
  turnOpen?: boolean
  lastToolCallId?: string
  lastAssistantText?: string
  updatedAt: number
}

export interface RuntimeRecoveryState {
  /** Number of automatic continuations already reserved for this Run. */
  attempts: number
  /**
   * Reservations made by the silent-continuation protocol. Legacy records do
   * not carry this field, so an open legacy Run may migrate to one silent
   * continuation without ever becoming retryable forever.
   */
  silentAttempts?: number
  /** Why the Run became recoverable. */
  reason?: 'restart' | 'runtime_interrupted' | 'manual'
  requestedAt?: number
  operationId?: string
  /** Set only immediately before the continuation is handed to DSH. */
  deliveryStartedAt?: number
  /** Failures before delivery: safe to retry after the host/session is repaired. */
  preflightFailures?: number
  lastPreflightError?: string
  lastPreflightAt?: number
  /** Delivery-stage failure. This may have reached the Agent and must stay latched. */
  lastError?: string
  lastErrorAt?: number
}

export interface RuntimeRun {
  id: string
  kind: RuntimeRunKind
  ticketId: string
  nodeId?: string
  round?: number
  parentRunId?: string
  sessionId: string
  phase: RuntimeRunPhase
  checkpoint: RuntimeCheckpoint
  recovery: RuntimeRecoveryState
  owner?: RuntimeOwner
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export interface RuntimeEffectIntent {
  kind: RuntimeEffectKind
  /** Tool name that initiated the action. */
  toolName: string
  cwd?: string
  /** Short, secret-redacted description safe to show in the UI and activity log. */
  summary: string
  /** Hash of the exact normalized arguments, never the arguments themselves. */
  argumentsHash: string
  /** Git HEAD before the action when it was available. */
  headBefore?: string
  branch?: string
  /** Remote/ref/deployment target when it can be derived without storing credentials. */
  target?: string
  jobId?: string
  /** #53：alflow_merge 的合并模式；运行账本 merge 核实器据此选 no-ff / squash 规则。 */
  mode?: 'no-ff' | 'squash'
  /**
   * #53 审查 B-2：alflow_notify_user 的内容摘要 sha256(kind + '\n' + title + '\n' + message)。
   * notify 自动核实按内容（不是 effectId 存在性）判定；缺失 → unknown（交 #35）。
   */
  messageHash?: string
}

export interface RuntimeEffectResult {
  /** Machine-checkable evidence used by recovery. */
  exitCode?: number | null
  error?: string
  headAfter?: string
  remoteHead?: string
  detail?: string
}

export interface RuntimeEffect {
  id: string
  runId?: string
  ticketId?: string
  sessionId: string
  callId: string
  state: RuntimeEffectState
  intent: RuntimeEffectIntent
  result?: RuntimeEffectResult
  confirmation?: {
    /** unknown_local（P2-11）：本地 commit 结果未知但不作为外部副作用 hold，仅审计。 */
    outcome: 'executed' | 'not_executed' | 'unknown_local'
    evidence: string
    confirmedAt: number
    /**
     * 谁给出的结论：面板按钮 = user；main 调用 alflow_confirm_side_effect = main；
     * 宿主确定性自动对账 = host。旧记录没有该字段，按 user 展示。
     */
    decidedBy?: EffectDecidedBy
    /** #53：宿主自动核实使用的核实器（merge / push / notify / deploy）。 */
    verifier?: string
  }
  /**
   * #35：宿主已把这条 unknown effect 交给任务 main 会话核实。
   * 有它 = 界面显示「已交由任务 agent 核实」，问题中心不计入「需要你操作」。
   */
  delegation?: EffectDelegation
  startedAt: number
  updatedAt: number
  settledAt?: number
}

export type EffectDecidedBy = 'main' | 'user' | 'host'

export interface EffectDelegation {
  requestId: string
  /** 接收确认指令的 main 会话。 */
  sessionId: string
  method: 'steer' | 'queue'
  deliveredAt: number
  /** 同一 unknown effect 集合最多投递 3 次（15 分钟退避）。 */
  attempts: number
  /** 被投递的 unknown effect 集合签名（effectId 排序拼接），集合变化才允许提前重投。 */
  signature: string
  /**
   * 这次投递没有送到 main 会话（会话无法加载 / 投递异常）。只用于计数 + 退避，
   * 界面与问题中心把它当成「未委派」：用户兜底仍然生效，不会显示「无需你操作」。
   */
  failed?: boolean
}

export interface RuntimeState {
  version: 1
  revision: number
  runs: Record<string, RuntimeRun>
  effects: Record<string, RuntimeEffect>
}

export interface RuntimeRunInput {
  kind: RuntimeRunKind
  ticketId: string
  nodeId?: string
  round?: number
  parentRunId?: string
  sessionId: string
  now: number
}

export const RUNTIME_AUTO_RECOVERY_MAX = 1
export const RUNTIME_OWNER_LEASE_MS = 30_000

/**
 * Errors that prove the continuation was rejected before it could be admitted
 * to the Agent. Older ledger records only stored `lastError`; recognizing these
 * messages lets one startup migrate them out of the permanent unknown-delivery
 * latch without reopening genuinely ambiguous delivery failures.
 */
export function isPreflightRecoveryError(message: string | undefined): boolean {
  if (!message) return false
  return /(?:SessionFormatError|SessionQueryError|stored (?:session|log) .*corrupt|outside an open turn|无法先加载子代理树|无法冷恢复主会话|宿主没有子代理冷恢复通道|宿主没有 sessionController|平台没有把原主会话解析为 Agent|宿主不支持不新增消息的原 child 恢复)/u
    .test(message)
}

export function mainRunId(ticketId: string): string {
  return `main:${ticketId}`
}

export function childRunId(ticketId: string, nodeId: string, round: number, sessionId: string): string {
  return `child:${ticketId}:${nodeId}:${round}:${sessionId}`
}

export function unresolvedEffect(effect: Pick<RuntimeEffect, 'state'>): boolean {
  return effect.state === 'unknown'
}
