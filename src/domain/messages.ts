// #130 消息治理核心：统一消息模型元数据、注册表与 legacy 分类。
// 纯数据 / 纯函数模块：不依赖 Store 实例，host（service / sync engine）、迁移与同步服务
// 都按同一份契约工作（sync 包有一份等价实现，用同一组 fixtures 做契约测试）。
import { createHash } from 'node:crypto'
import type { AgentMessageKind, InboxEvent, InboxType, MessageAction, MessageRecipient, MessageStatus } from './types'

/** canonical resolveCondition 枚举（PRD 附录 C）。 */
export const RESOLVE_CONDITIONS = [
  'question.answered',
  'acceptance.decided',
  'release.approval_decided',
  'release.acknowledged',
  'user.replied',
  'effect.confirmed',
  'permission.restored',
  'update.applied',
  'blocking_failure.resolved',
  'account.action_done',
  'result.recorded',
  'resume.succeeded',
  'child_question.answered',
  'env.available',
  'env.contention_cleared',
  'disk.cleared',
  'status.stable',
  'env_template.updated',
  'log.recorded',
] as const
export type ResolveCondition = (typeof RESOLVE_CONDITIONS)[number]

/** 注册表收件人：user/main/log 写入消息表；local/dsh 只登记、不写入本地队列。 */
export type RegistryRecipient = MessageRecipient | 'local' | 'dsh'

/** 界面主操作标签白名单（父票 03 §10.2）。 */
export const MESSAGE_ACTION_LABELS = [
  '回复',
  '去验收',
  '去审批',
  '查看发布记录',
  '确认结果',
  '重新设为 main',
  '去确认',
  '查看交付物',
  '查看并处理',
] as const
export type MessageActionLabel = (typeof MESSAGE_ACTION_LABELS)[number]

/** Ticket focus 白名单（D-14，新增 confirm）。 */
export const TICKET_FOCUSES = [
  'reply',
  'acceptance',
  'release-approval',
  'effect-confirm',
  'deliverable',
  'release-record',
  'confirm',
] as const
export type TicketFocus = (typeof TICKET_FOCUSES)[number]

export const MESSAGE_RECIPIENTS: readonly MessageRecipient[] = ['user', 'main', 'log']
export const MESSAGE_STATUSES: readonly MessageStatus[] = ['pending', 'resolved', 'expired', 'withdrawn']

/** ack 型 user 事实的安全 TTL（仅兜底，默认 30 天）。 */
export const ACK_MESSAGE_TTL_MS = 30 * 24 * 60 * 60_000

export interface ActionPolicy {
  /** fixed：注册表默认动作（可省略 action）；whitelist：调用方必须给出白名单子集；reserved：仅启用后可用。 */
  mode: 'fixed' | 'whitelist' | 'reserved' | 'none'
  allowed?: ReadonlyArray<{ label: MessageActionLabel; focus: string }>
  default?: { label: MessageActionLabel; focus: string }
}

export interface MessageRegistryEntry {
  messageType: string
  recipient: RegistryRecipient
  legacyType: InboxType | null
  legacyKind?: AgentMessageKind
  legacyReason?: string
  resolveCondition: ResolveCondition
  actionPolicy: ActionPolicy
  /** 允许触达的渠道语义（user 可到用户渠道；main 只到 main 队列；log 只留痕）。 */
  channels: readonly ('inbox' | 'main-queue' | 'activity' | 'local' | 'dsh')[]
  /** 仅 ack 型安全 TTL 兜底；决策/验收/审批/提问类不设。 */
  ttlMs?: number
  /** 由 host 状态驱动的权威事实（main 留言只可合并，不另起记录）。 */
  hostFact?: boolean
  description: string
}

function entry(e: MessageRegistryEntry): MessageRegistryEntry {
  return e
}

const USER_REPLY = { label: '回复' as const, focus: 'reply' }

/** 注册表（PRD 附录 A 全量：user 11 / main 11 / log 12 = 34 条）。 */
export const MESSAGE_REGISTRY_LIST: readonly MessageRegistryEntry[] = [
  // ── user ──
  entry({
    messageType: 'user.question', recipient: 'user', legacyType: 'user_action_required', legacyReason: 'question',
    resolveCondition: 'question.answered',
    actionPolicy: { mode: 'fixed', allowed: [USER_REPLY], default: USER_REPLY },
    channels: ['inbox'], description: '真实需要用户回答的问题（askUser / 当前 openQuestion）。',
  }),
  entry({
    messageType: 'user.acceptance', recipient: 'user', legacyType: 'user_action_required', legacyReason: 'user_acceptance',
    resolveCondition: 'acceptance.decided',
    actionPolicy: { mode: 'fixed', allowed: [{ label: '去验收', focus: 'acceptance' }], default: { label: '去验收', focus: 'acceptance' } },
    channels: ['inbox'], hostFact: true, description: '当前用户验收 gate 可操作（待验收/打回）。',
  }),
  entry({
    messageType: 'user.release_approval', recipient: 'user', legacyType: 'user_action_required', legacyReason: 'release_approval',
    resolveCondition: 'release.approval_decided',
    actionPolicy: { mode: 'fixed', allowed: [{ label: '去审批', focus: 'release-approval' }], default: { label: '去审批', focus: 'release-approval' } },
    channels: ['inbox'], hostFact: true, description: '当前 ReleasePlan 等待用户审批。',
  }),
  entry({
    messageType: 'user.release_result', recipient: 'user', legacyType: 'agent_message', legacyKind: 'info',
    resolveCondition: 'release.acknowledged',
    actionPolicy: { mode: 'fixed', allowed: [{ label: '查看发布记录', focus: 'release-record' }], default: { label: '查看发布记录', focus: 'release-record' } },
    channels: ['inbox'], hostFact: true, ttlMs: ACK_MESSAGE_TTL_MS,
    description: '正式发布结果落定（live/failed）；仅用户 ack / 新版本 / 安全 TTL 关闭。',
  }),
  entry({
    messageType: 'user.review', recipient: 'user', legacyType: 'agent_message', legacyKind: 'review',
    resolveCondition: 'user.replied',
    actionPolicy: { mode: 'whitelist', allowed: [{ label: '查看交付物', focus: 'deliverable' }, USER_REPLY] },
    channels: ['inbox'], description: 'main 的 notify_user(review)，未命中 gate。',
  }),
  entry({
    messageType: 'user.confirm', recipient: 'user', legacyType: 'agent_message', legacyKind: 'feedback',
    resolveCondition: 'user.replied',
    actionPolicy: { mode: 'whitelist', allowed: [{ label: '去确认', focus: 'confirm' }] },
    channels: ['inbox'], description: 'main 的 notify_user(feedback)。',
  }),
  entry({
    messageType: 'user.effect_confirm', recipient: 'user', legacyType: 'user_action_required', legacyReason: 'effect_confirm',
    resolveCondition: 'effect.confirmed',
    actionPolicy: { mode: 'fixed', allowed: [{ label: '确认结果', focus: 'effect-confirm' }], default: { label: '确认结果', focus: 'effect-confirm' } },
    channels: ['inbox'], hostFact: true, description: '未委派/委派失败的 unknown 副作用。',
  }),
  entry({
    messageType: 'user.main_permission_lost', recipient: 'user', legacyType: 'main_changed',
    resolveCondition: 'permission.restored',
    actionPolicy: { mode: 'fixed', allowed: [{ label: '重新设为 main', focus: 'main-settings' }], default: { label: '重新设为 main', focus: 'main-settings' } },
    channels: ['inbox'], description: '受影响会话失去 main 且需用户处理（只登记，本票无生产者）。',
  }),
  entry({
    messageType: 'user.app_update', recipient: 'local', legacyType: null,
    resolveCondition: 'update.applied',
    actionPolicy: { mode: 'reserved' },
    channels: ['local'], description: '本地更新提示（UpdateStatusBar），不进收件箱/同步。',
  }),
  entry({
    messageType: 'user.blocking_failure', recipient: 'user', legacyType: null,
    resolveCondition: 'blocking_failure.resolved',
    actionPolicy: { mode: 'reserved', allowed: [{ label: '查看并处理', focus: 'reply' }], default: { label: '查看并处理', focus: 'reply' } },
    channels: ['inbox'], description: '未来阻断性故障（预留，无生产者）。',
  }),
  entry({
    messageType: 'user.account_action', recipient: 'user', legacyType: null,
    resolveCondition: 'account.action_done',
    actionPolicy: { mode: 'reserved' },
    channels: ['inbox'], description: '账号动作（预留，无生产者）。',
  }),
  // ── main ──
  entry({
    messageType: 'main.result_missing', recipient: 'main', legacyType: 'user_action_required',
    resolveCondition: 'result.recorded', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: '子代理结束却没有可解析结果 / 需补回写（notifyResultMissing）。',
  }),
  entry({
    messageType: 'main.resume_blocked', recipient: 'main', legacyType: 'user_action_required',
    resolveCondition: 'resume.succeeded', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: '自动续跑阻断（notifyResumeBlocked 非 effect 场景）。',
  }),
  entry({
    messageType: 'main.child_question', recipient: 'main', legacyType: 'agent_message', legacyKind: 'feedback',
    resolveCondition: 'child_question.answered', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: '子代理提问 / ALFLOW_RESULT.questions / 子代理 notify_user。',
  }),
  entry({
    messageType: 'main.effect_confirm', recipient: 'main', legacyType: 'agent_message', legacyKind: 'info',
    resolveCondition: 'effect.confirmed', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: 'unknown 副作用已委派 main 核实（noteEffectDelegation）。',
  }),
  entry({
    messageType: 'main.env_failed', recipient: 'main', legacyType: 'env_failed',
    resolveCondition: 'env.available', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: '测试环境开通失败（env_failed）。',
  }),
  entry({
    messageType: 'main.env_contention', recipient: 'main', legacyType: 'user_action_required',
    resolveCondition: 'env.contention_cleared', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: '独占环境被占用且有人在排队。',
  }),
  entry({
    messageType: 'main.disk_usage', recipient: 'main', legacyType: 'disk_usage',
    resolveCondition: 'disk.cleared', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: 'worktree 占用超过阈值（scanDisk）。',
  }),
  entry({
    messageType: 'main.status_conflict', recipient: 'main', legacyType: 'user_action_required',
    resolveCondition: 'status.stable', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: '跨设备状态漂移（detectStatusFlap）。',
  }),
  entry({
    messageType: 'main.env_template_hint', recipient: 'main', legacyType: 'agent_message', legacyKind: 'info',
    resolveCondition: 'env_template.updated', actionPolicy: { mode: 'none' },
    channels: ['main-queue'], description: '环境模板可能配置错误（maybeHintEnvTemplateMisconfigured）。',
  }),
  entry({
    messageType: 'main.subagent_settled', recipient: 'dsh', legacyType: null,
    resolveCondition: 'child_question.answered', actionPolicy: { mode: 'none' },
    channels: ['dsh'], description: 'DSH 外部结算消息（保持 delivery parent，只登记）。',
  }),
  entry({
    messageType: 'main.subagent_message', recipient: 'dsh', legacyType: null,
    resolveCondition: 'child_question.answered', actionPolicy: { mode: 'none' },
    channels: ['dsh'], description: 'DSH 外部 send_message（只登记，不新增拦截）。',
  }),
  // ── log ──
  entry({ messageType: 'log.subagent_started', recipient: 'log', legacyType: null, resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '子代理派发/开始（保留活动）。' }),
  entry({ messageType: 'log.subagent_result', recipient: 'log', legacyType: null, resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '子代理完成/失败结果（保留活动）。' }),
  entry({ messageType: 'log.node_transition', recipient: 'log', legacyType: null, resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '节点流转/排队/超时/重试（保留活动）。' }),
  entry({ messageType: 'log.node_failure', recipient: 'log', legacyType: null, resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '本地测试失败/合并冲突/预览失败等。' }),
  entry({ messageType: 'log.env_ready', recipient: 'log', legacyType: 'env_ready', resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '环境就绪（不再给用户）。' }),
  entry({ messageType: 'log.auto_resume', recipient: 'log', legacyType: 'agent_message', legacyKind: 'info', resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '自动续跑通知（不再给用户）。' }),
  entry({ messageType: 'log.startup_recovery', recipient: 'log', legacyType: 'agent_message', legacyKind: 'info', resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '启动恢复清单（不再给用户）。' }),
  entry({ messageType: 'log.device_transfer', recipient: 'log', legacyType: null, resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '执行设备转移（不再给用户）。' }),
  entry({ messageType: 'log.lease_takeover', recipient: 'log', legacyType: null, resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: 'main 租约强制接管（不再给用户）。' }),
  entry({ messageType: 'log.main_changed', recipient: 'log', legacyType: 'main_changed', resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: 'main 会话变更（仅日志）。' }),
  entry({ messageType: 'log.progress', recipient: 'log', legacyType: 'agent_message', legacyKind: 'info', resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: 'notify_user(info)/进展/里程碑（不再给用户）。' }),
  entry({ messageType: 'log.unknown_legacy', recipient: 'log', legacyType: null, resolveCondition: 'log.recorded', actionPolicy: { mode: 'none' }, channels: ['activity'], description: '无法分类的旧类型/损坏记录（保留 degradedFrom，绝不成为用户待办）。' }),
]

export const MESSAGE_REGISTRY: Readonly<Record<string, MessageRegistryEntry>> = Object.freeze(
  Object.fromEntries(MESSAGE_REGISTRY_LIST.map((e) => [e.messageType, e])),
)
export const MESSAGE_TYPES: readonly string[] = MESSAGE_REGISTRY_LIST.map((e) => e.messageType)

export function getMessageEntry(messageType: string | undefined | null): MessageRegistryEntry | undefined {
  if (!messageType) return undefined
  return Object.prototype.hasOwnProperty.call(MESSAGE_REGISTRY, messageType) ? MESSAGE_REGISTRY[messageType] : undefined
}

export function isUserMessageType(messageType: string): boolean {
  return getMessageEntry(messageType)?.recipient === 'user'
}

/** 确定性消息 id：scope（项目/票/账户）+ factKey 派生，跨设备同事实同 id，≤120 字符。 */
export function deterministicMessageId(scope: string, factKey: string): string {
  const digest = createHash('sha256').update(`${scope}\u0000${factKey}`).digest('hex').slice(0, 24)
  return `msg_${digest}`
}

/** 同 fact / 同 revision 合并时的确定性内容摘要（tie-break 用）。 */
export function messageContentDigest(payload: Record<string, unknown>): string {
  const keys = ['messageType', 'factKey', 'recipient', 'status', 'read', 'title', 'detail', 'whatUserMustDo', 'action', 'resolveCondition', 'revision']
  const stable: Record<string, unknown> = {}
  for (const key of keys) if (payload[key] !== undefined) stable[key] = payload[key]
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}

// ── 写入字段归一化与校验 ──

export type MessageActionInput = {
  label?: unknown
  kind?: unknown
  focus?: unknown
  target?: { surface?: unknown; focus?: unknown; ticketId?: unknown; projectId?: unknown; url?: unknown } | unknown
}

export interface MessageWriteInput {
  messageType: string
  factKey: string
  ticketId?: string
  projectId?: string
  title?: string
  detail?: string
  actor?: string
  nodeId?: string
  round?: number
  sessionId?: string
  producer?: string
  whatUserMustDo?: unknown
  action?: unknown
  /** 调用方显式指定 status 只用于重开（pending）；关闭走 resolver。 */
  reopen?: boolean
}

export interface NormalizedMessageFields {
  recipient: MessageRecipient
  legacyType: InboxType | null
  legacyKind?: AgentMessageKind
  legacyReason?: string
  resolveCondition: ResolveCondition
  whatUserMustDo?: string
  action?: MessageAction
  source: NonNullable<InboxEvent['source']>
  status: MessageStatus
}

export interface MessageWriteValidation {
  ok: boolean
  errors: { code: string; message: string }[]
  fields?: NormalizedMessageFields
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return [...trimmed].slice(0, max).join('')
}

export function normalizeMessageAction(entry: MessageRegistryEntry, action: unknown, ticketId?: string, projectId?: string): { action?: MessageAction; error?: string } {
  if (action === undefined || action === null) return {}
  if (typeof action !== 'object' || Array.isArray(action)) return { error: 'action 必须是 { kind, label, target } 对象。' }
  const raw = action as MessageActionInput
  const label = typeof raw.label === 'string' ? raw.label.trim() : ''
  if (!label) return { error: 'action.label 不能为空。' }
  if (!(MESSAGE_ACTION_LABELS as readonly string[]).includes(label)) {
    return { error: `action.label 必须取界面白名单（${MESSAGE_ACTION_LABELS.join(' / ')}）。` }
  }
  const targetRaw = (raw.target && typeof raw.target === 'object' && !Array.isArray(raw.target)) ? raw.target as Record<string, unknown> : {}
  const focusRaw = typeof targetRaw.focus === 'string' ? targetRaw.focus : typeof raw.focus === 'string' ? raw.focus : typeof raw.kind === 'string' ? raw.kind : ''
  const surfaceRaw = typeof targetRaw.surface === 'string' ? targetRaw.surface : undefined
  if (!focusRaw) return { error: 'action 必须带 target.focus（主操作直达位置）。' }
  const policy = entry.actionPolicy
  if (policy.mode === 'none') return { error: `${entry.messageType} 不允许携带用户主操作。` }
  if (policy.mode === 'reserved' && !policy.allowed) return { error: `${entry.messageType} 是预留类型，当前不能写入用户消息。` }
  const allowed = policy.allowed ?? []
  const match = allowed.find((a) => a.label === label && a.focus === focusRaw)
  if (!match) {
    return {
      error: `${entry.messageType} 的 action 只允许：${allowed.map((a) => `${a.label}/${a.focus}`).join('、') || '无'}；收到 ${label}/${focusRaw}。`,
    }
  }
  const focus = match.focus
  let surface: 'ticket' | 'project' | 'external'
  if (surfaceRaw) {
    if (surfaceRaw !== 'ticket' && surfaceRaw !== 'project' && surfaceRaw !== 'external') return { error: 'action.target.surface 只能是 ticket / project / external。' }
    surface = surfaceRaw
  } else {
    surface = focus === 'main-settings' ? 'project' : 'ticket'
  }
  if (surface === 'ticket') {
    if (!(TICKET_FOCUSES as readonly string[]).includes(focus)) return { error: `Ticket 主操作 focus 非法：${focus}。` }
    const id = typeof targetRaw.ticketId === 'string' && targetRaw.ticketId ? targetRaw.ticketId : ticketId
    if (!id) return { error: 'Ticket 主操作必须带 ticketId。' }
    if (ticketId && id !== ticketId) return { error: 'action.target.ticketId 必须与本条消息的 ticketId 一致。' }
    return { action: { kind: focus, label: match.label, target: { surface: 'ticket', ticketId: id, focus: focus as never } } }
  }
  if (surface === 'project') {
    if (focus !== 'main-settings') return { error: 'project 目标只支持 focus=main-settings。' }
    const id = typeof targetRaw.projectId === 'string' && targetRaw.projectId ? targetRaw.projectId : projectId
    if (!id) return { error: 'project 主操作必须带 projectId。' }
    return { action: { kind: 'main-settings', label: match.label, target: { surface: 'project', projectId: id, focus: 'main-settings' } } }
  }
  // external：仅注册表白名单显式允许的类型（当前没有）；review/confirm 等不得由 main 任意填 URL。
  return { error: `${entry.messageType} 不允许 external 目标。` }
}

/**
 * 校验并归一化一次消息写入。recipient / legacy / resolveCondition 只来自注册表；
 * 调用方传入的 recipient 一律忽略（不在这里接收）。
 */
export function validateMessageWrite(input: MessageWriteInput): MessageWriteValidation {
  const errors: MessageWriteValidation['errors'] = []
  const entry = getMessageEntry(input.messageType)
  if (!entry) {
    return { ok: false, errors: [{ code: 'unknown_message_type', message: `未登记的 messageType「${String(input.messageType)}」：请先在消息注册表登记后再写入。` }] }
  }
  if (entry.recipient === 'local' || entry.recipient === 'dsh') {
    return { ok: false, errors: [{ code: 'non_queue_message_type', message: `${entry.messageType} 是 ${entry.recipient} 类型，不写入本地收件箱/同步队列。` }] }
  }
  const factKey = typeof input.factKey === 'string' ? input.factKey.trim() : ''
  if (!factKey) errors.push({ code: 'fact_key_required', message: 'factKey 必填（同一事实的事实键）。' })
  if (factKey.length > 240) errors.push({ code: 'fact_key_too_long', message: 'factKey 最多 240 字符。' })
  if (entry.recipient === 'user') {
    if (!input.ticketId && !input.projectId) errors.push({ code: 'message_scope_required', message: '消息必须带 ticketId 或 projectId。' })
  }
  let whatUserMustDo: string | undefined
  let action: MessageAction | undefined
  if (entry.recipient === 'user') {
    if (input.action !== undefined || input.whatUserMustDo !== undefined) {
      const normalizedAction = normalizeMessageAction(entry, input.action, input.ticketId, input.projectId)
      if (normalizedAction.error) errors.push({ code: 'invalid_action', message: normalizedAction.error })
      action = normalizedAction.action
    } else if (entry.actionPolicy.mode === 'fixed' && entry.actionPolicy.default) {
      const def = entry.actionPolicy.default
      const normalizedAction = normalizeMessageAction(entry, { label: def.label, focus: def.focus }, input.ticketId, input.projectId)
      if (normalizedAction.error) errors.push({ code: 'invalid_action', message: normalizedAction.error })
      action = normalizedAction.action
    } else {
      errors.push({ code: 'action_required', message: `${entry.messageType} 必须提供 action（label 取界面白名单 + target.focus）。` })
    }
    const rawMust = typeof input.whatUserMustDo === 'string' ? input.whatUserMustDo.trim() : ''
    if (input.whatUserMustDo === undefined) {
      if (entry.hostFact || entry.actionPolicy.mode === 'fixed') {
        whatUserMustDo = defaultWhatUserMustDo(entry.messageType)
      } else if (entry.actionPolicy.mode !== 'reserved') {
        errors.push({ code: 'what_user_must_do_required', message: `${entry.messageType} 必须提供 whatUserMustDo（一句话说明需要用户做什么）。` })
      }
    } else if (!rawMust) {
      errors.push({ code: 'what_user_must_do_required', message: 'whatUserMustDo 不能为空（trim 后非空，且不得只含控制字符）。' })
    } else if ([...rawMust].length > 200) {
      errors.push({ code: 'what_user_must_do_too_long', message: 'whatUserMustDo 最多 200 字符。' })
    } else {
      whatUserMustDo = rawMust
    }
    if (action && (entry.actionPolicy.mode === 'fixed' || entry.actionPolicy.mode === 'reserved') && action.label !== (entry.actionPolicy.default?.label ?? action.label)) {
      errors.push({ code: 'invalid_action', message: `${entry.messageType} 的主操作固定为「${entry.actionPolicy.default?.label}」。` })
    }
  } else {
    if (input.action !== undefined || input.whatUserMustDo !== undefined) {
      errors.push({ code: 'user_fields_on_non_user', message: `${entry.messageType} 的收件人是 ${entry.recipient}，不允许携带用户 action / whatUserMustDo。` })
    }
  }
  if (errors.length) return { ok: false, errors }
  return {
    ok: true,
    errors: [],
    fields: {
      recipient: entry.recipient as MessageRecipient,
      legacyType: entry.legacyType,
      ...(entry.legacyKind ? { legacyKind: entry.legacyKind } : {}),
      ...(entry.legacyReason ? { legacyReason: entry.legacyReason } : {}),
      resolveCondition: entry.resolveCondition,
      ...(whatUserMustDo ? { whatUserMustDo } : {}),
      ...(action ? { action } : {}),
      source: normalizeSource(input),
      status: 'pending',
    },
  }
}

export function normalizeSource(input: { actor?: string; nodeId?: string; round?: number; sessionId?: string; producer?: string }): NonNullable<InboxEvent['source']> {
  const source: NonNullable<InboxEvent['source']> = { actor: input.actor?.trim() || 'host' }
  if (input.nodeId) source.nodeId = input.nodeId
  if (typeof input.round === 'number' && Number.isSafeInteger(input.round)) source.round = input.round
  if (input.sessionId) source.sessionId = input.sessionId
  if (input.producer) source.producer = input.producer
  return source
}

/** 注册表默认的 whatUserMustDo（用于 host 事实与旧数据归一化补齐）。 */
export function defaultWhatUserMustDo(messageType: string): string {
  switch (messageType) {
    // #141：用户类型默认值避免「回答这个问题 / 验收当前交付物」这类没有上下文的空占位。
    case 'user.question': return '打开任务查看完整问题后回复'
    case 'user.acceptance': return '查看交付物后验收通过或打回'
    case 'user.release_approval': return '查看发布计划后批准或驳回'
    case 'user.release_result': return '查看发布结果并确认知悉'
    case 'user.review': return '查看交付物并回复'
    case 'user.confirm': return '确认是否按此继续'
    case 'user.effect_confirm': return '确认副作用结果是否已生效'
    case 'user.main_permission_lost': return '重新登记 main 会话'
    case 'user.blocking_failure': return '查看并处理故障'
    case 'user.account_action': return '完成账号操作'
    default: return ''
  }
}

// ── legacy 分类（host 迁移与服务端归一化共用契约；sync 包等价实现） ──

export interface LegacyClassifyInput {
  type: string
  kind?: string
  reason?: string
  dedupeKey?: string
  detail?: string
  title?: string
  actor?: string
  degradedFrom?: string
  ticketId?: string
  projectId?: string
}

/** 可选上下文：host 迁移/归一化在有票快照时传入；服务端拿不到快照时单传 undefined。 */
export interface LegacyClassifyContext {
  ticketExists?: boolean
  ticketFinal?: boolean
  ticketArchived?: boolean
  projectArchived?: boolean
  hasOpenQuestion?: boolean
  /** 当前用户 gate 类型（命中则 main 的 review/confirm 让位给 host 事实）。 */
  gateKind?: 'acceptance' | 'release_approval'
  /** 当前节点/轮次仍是这条留言对应的最新一条未读反馈。 */
  isLatestReview?: boolean
  hasPendingReleasePlan?: boolean
  /** 运行时（非迁移）：该留言由节点子代理产生（非 main/host），不作为用户待办，落 main.child_question。 */
  nonMainActor?: boolean
}

export interface LegacyClassification {
  messageType: string
  recipient: MessageRecipient
  status: MessageStatus
  resolveCondition: ResolveCondition
  legacyType: InboxType
  legacyKind?: AgentMessageKind
  legacyReason?: string
  whatUserMustDo?: string
  action?: MessageAction
  /** 关闭/退化原因（审计用）。 */
  reason: string
  /** 旧记录携带的 degradedFrom / 原类型（未知类型审计）。 */
  degradedFrom?: string
  /** 分类是否依赖上下文（true 表示无上下文时已按 fail-closed 规则处理）。 */
  contextRequired?: boolean
}

const RESULT_MISSING_REASONS = new Set(['missing_result', 'gate_missing_verdict', 'result_conflict', 'agent_yielded', 'stuck', 'unbound', 'dispatch_failed'])

function defaultAction(messageType: string, ticketId?: string, projectId?: string): MessageAction | undefined {
  const ticket = (focus: TicketFocus, label: MessageActionLabel, kind: MessageAction['kind']): MessageAction | undefined =>
    ticketId ? { kind, label, target: { surface: 'ticket', ticketId, focus } } : undefined
  switch (messageType) {
    case 'user.question': return ticket('reply', '回复', 'reply')
    case 'user.acceptance': return ticket('acceptance', '去验收', 'acceptance')
    case 'user.release_approval': return ticket('release-approval', '去审批', 'release-approval')
    case 'user.release_result': return ticket('release-record', '查看发布记录', 'release-record')
    case 'user.review': return ticket('reply', '回复', 'reply')
    case 'user.confirm': return ticket('confirm', '去确认', 'confirm')
    case 'user.effect_confirm': return ticket('effect-confirm', '确认结果', 'effect-confirm')
    case 'user.main_permission_lost':
      return projectId ? { kind: 'main-settings', label: '重新设为 main', target: { surface: 'project', projectId, focus: 'main-settings' } } : undefined
    case 'user.blocking_failure': return ticket('reply', '查看并处理', 'reply')
    default: return undefined
  }
}

function userClassification(
  messageType: string,
  reason: string,
  input: LegacyClassifyInput,
  options: { status?: MessageStatus; legacyType?: InboxType; legacyKind?: AgentMessageKind; legacyReason?: string } = {},
): LegacyClassification {
  const entry = getMessageEntry(messageType)!
  const status = options.status ?? 'pending'
  const action = status === 'pending' ? defaultAction(messageType, input.ticketId, input.projectId) : undefined
  return {
    messageType,
    recipient: 'user',
    status,
    resolveCondition: entry.resolveCondition,
    legacyType: options.legacyType ?? entry.legacyType ?? 'user_action_required',
    ...(options.legacyKind ? { legacyKind: options.legacyKind } : {}),
    ...(options.legacyReason ? { legacyReason: options.legacyReason } : {}),
    ...(status === 'pending' ? { whatUserMustDo: defaultWhatUserMustDo(messageType) } : {}),
    ...(action ? { action } : {}),
    reason,
  }
}

function mainClassification(messageType: string, reason: string, input: LegacyClassifyInput, status: MessageStatus = 'pending'): LegacyClassification {
  const entry = getMessageEntry(messageType)!
  return {
    messageType,
    recipient: 'main',
    status,
    resolveCondition: entry.resolveCondition,
    legacyType: (entry.legacyType ?? 'agent_message') as InboxType,
    ...(entry.legacyKind ? { legacyKind: entry.legacyKind } : {}),
    ...(entry.legacyReason ? { legacyReason: entry.legacyReason } : {}),
    reason,
  }
}

function logClassification(messageType: string, reason: string, input: LegacyClassifyInput, extra: { degradedFrom?: string; legacyType?: InboxType } = {}): LegacyClassification {
  const entry = getMessageEntry(messageType)!
  return {
    messageType,
    recipient: 'log',
    status: 'resolved',
    resolveCondition: entry.resolveCondition,
    legacyType: extra.legacyType ?? (entry.legacyType ?? legacyInboxType(input.type)),
    ...(entry.legacyKind ? { legacyKind: entry.legacyKind } : {}),
    ...(extra.degradedFrom ? { degradedFrom: extra.degradedFrom } : {}),
    reason,
  }
}

const KNOWN_INBOX_TYPES: readonly InboxType[] = ['task_stuck', 'task_timeout', 'user_action_required', 'disk_usage', 'env_ready', 'env_failed', 'agent_message', 'main_changed']
function legacyInboxType(type: string): InboxType {
  return (KNOWN_INBOX_TYPES as readonly string[]).includes(type) ? type as InboxType : 'task_stuck'
}

/**
 * legacy 分类：8 类旧 InboxType / producer 样例 → 目标 messageType/recipient/status。
 * 不确定性一律 fail-closed 到 main/log；除明确问题模式外，无上下文的产品类留言不得成为用户待办。
 */
export function classifyLegacyInbox(input: LegacyClassifyInput, ctx?: LegacyClassifyContext): LegacyClassification {
  const type = typeof input.type === 'string' ? input.type : ''
  const detail = typeof input.detail === 'string' ? input.detail : ''
  const kind = typeof input.kind === 'string' ? input.kind : ''
  const reason = typeof input.reason === 'string' ? input.reason : ''
  const dedupeKey = typeof input.dedupeKey === 'string' ? input.dedupeKey : ''
  const title = typeof input.title === 'string' ? input.title : ''
  const actor = typeof input.actor === 'string' ? input.actor : ''

  const ctxClosed = !!ctx && (ctx.ticketFinal === true || ctx.ticketArchived === true || ctx.projectArchived === true || ctx.ticketExists === false)

  if (!(KNOWN_INBOX_TYPES as readonly string[]).includes(type)) {
    return {
      ...logClassification('log.unknown_legacy', `未知 legacy 类型「${type || '缺失'}」，fail-closed 到 log（不成为用户待办）`, input, {
        degradedFrom: (input.degradedFrom || type || 'missing').slice(0, 40),
      }),
      contextRequired: false,
    }
  }

  if (type === 'user_action_required') {
    // 1) 真实问题：等待用户决策：前缀 + 当前未解决 openQuestion（无上下文时按明确问题模式保留）
    if (detail.trimStart().startsWith('等待用户决策：')) {
      if (ctxClosed) return { ...userClassification('user.question', '旧用户问题所属票已归档/终态/不存在，撤下', input, { status: 'withdrawn' }), contextRequired: true }
      if (ctx && ctx.hasOpenQuestion === false) {
        return { ...userClassification('user.question', '当前票已无未解决 openQuestion，旧问题提醒视为过期撤下', input, { status: 'withdrawn' }), contextRequired: true }
      }
      return { ...userClassification('user.question', '等待用户决策前缀 + 当前未解决 openQuestion，保留为真实用户问题', input), contextRequired: true }
    }
    // 1b) 旧 host 生成的用户验收 / 发布审批提醒：仅当前仍处于对应用户 gate 时保留。
    if (reason === 'user_acceptance' || detail.includes('等待用户验收') || detail.includes('用户确认验收')) {
      if (ctxClosed || (ctx && ctx.gateKind !== 'acceptance')) {
        return { ...userClassification('user.acceptance', '当前已不在用户验收 gate，旧验收提醒撤下', input, { status: 'withdrawn' }), contextRequired: true }
      }
      return { ...userClassification('user.acceptance', '当前仍处于用户验收 gate，保留并补齐为 user.acceptance', input), contextRequired: true }
    }
    if (reason === 'release_approval' || detail.includes('等待你审批发布') || detail.includes('发布审批')) {
      if (ctxClosed || (ctx && ctx.gateKind !== 'release_approval')) {
        return { ...userClassification('user.release_approval', '当前已不在发布审批 gate，旧审批提醒撤下', input, { status: 'withdrawn' }), contextRequired: true }
      }
      return { ...userClassification('user.release_approval', '当前仍处于发布审批 gate，保留并补齐为 user.release_approval', input), contextRequired: true }
    }
    // 2) 状态漂移
    if (dedupeKey.startsWith('status_flap:') || detail.includes('两台设备间来回覆盖')) {
      return { ...mainClassification('main.status_conflict', '跨设备状态漂移提醒 → main 队列', input), contextRequired: false }
    }
    // 3) 续跑阻断（含 effect unknown 文案：给 main，user.effect_confirm 由 host runtime 状态生成）
    if (detail.includes('自动续跑已停止') || (detail.trimStart().startsWith('节点「') && detail.includes('自动续跑'))) {
      return { ...mainClassification('main.resume_blocked', '自动续跑阻断提醒 → main 队列', input), contextRequired: false }
    }
    if (detail.includes('检测到结果未确认的副作用') || detail.includes('结果未确认的副作用')) {
      return { ...mainClassification('main.resume_blocked', 'unknown effect 阻断提醒 → main；用户侧由 host runtime 事实生成 user.effect_confirm', input), contextRequired: false }
    }
    // 4) result missing（reason / dedupeKey 集合 / 文案）
    const dedupeReason = dedupeKey.split(':').pop() ?? ''
    if (RESULT_MISSING_REASONS.has(reason) || RESULT_MISSING_REASONS.has(dedupeReason)
      || detail.includes('没有可解析的 ALFLOW_RESULT') || detail.includes('没有可解析的结果') || detail.includes('子代理') && detail.includes('未回写')) {
      return { ...mainClassification('main.result_missing', '结果缺失/需回写提醒 → main 队列', input), contextRequired: false }
    }
    // 5) 环境占用
    if (detail.trimStart().startsWith('测试环境：') || detail.includes('在排队')) {
      return { ...mainClassification('main.env_contention', '独占测试环境占用/排队提醒 → main 队列', input), contextRequired: false }
    }
    // 6) 无法判定：fail-closed 到 log（绝不猜成用户待办）
    return {
      ...logClassification('log.unknown_legacy', '无法判定的 user_action_required 旧记录，fail-closed 到 log（不成为用户待办）', input, {
        degradedFrom: (input.degradedFrom || 'user_action_required').slice(0, 40),
      }),
      contextRequired: false,
    }
  }

  if (type === 'agent_message') {
    // host info（旧系统/运维/里程碑）按标题/正文细分到 main/log，不再给用户。
    if (kind === 'info' || (!kind && actor === 'host') || actor === 'host') {
      if (kind !== 'review' && kind !== 'feedback') {
        if (/自动续跑|已自动续跑/.test(title + detail) && !/影子|副作用/.test(title)) {
          return { ...logClassification('log.auto_resume', 'host 自动续跑 info → log', input), contextRequired: false }
        }
        if (/启动恢复/.test(title + detail)) return { ...logClassification('log.startup_recovery', 'host 启动恢复 info → log', input), contextRequired: false }
        if (/副作用结果待确认|已交由.*核实|结果待确认，已交由/.test(title + detail)) {
          return { ...mainClassification('main.effect_confirm', 'unknown 副作用委派记录 → main 队列', input, ctxClosed ? 'resolved' : 'pending'), contextRequired: false }
        }
        if (/设备/.test(title) && /转移|接管/.test(title + detail)) return { ...logClassification('log.device_transfer', 'host 设备转移 info → log', input), contextRequired: false }
        if (/租约|强制接管/.test(title)) return { ...logClassification('log.lease_takeover', 'host 租约接管 info → log', input), contextRequired: false }
        if (/环境模板/.test(title + detail)) {
          return { ...mainClassification('main.env_template_hint', 'host 环境模板提示 → main 队列', input, ctxClosed ? 'resolved' : 'pending'), contextRequired: false }
        }
        return { ...logClassification('log.progress', 'host/agent 进展 info → log（不占未读额度）', input), contextRequired: false }
      }
    }
    // review / feedback（非 host）：只有能确认“当前有效 + 最近一条”时才保留为用户待办。
    if (kind === 'review' || kind === 'feedback') {
      const targetType = kind === 'review' ? 'user.review' : 'user.confirm'
      const legacyKind = kind as AgentMessageKind
      if (ctx?.nonMainActor) {
        return {
          ...mainClassification('main.child_question', '节点子代理留言 → main 队列（不直接打扰用户）', input),
          legacyKind, contextRequired: true,
        }
      }
      if (ctxClosed) {
        return { ...userClassification(targetType, '旧留言所属票已归档/终态/不存在，撤下', input, { status: 'withdrawn', legacyKind }), contextRequired: true }
      }
      if (!ctx) {
        // 无上下文（服务端旧 host 归一化）无法确认仍是当前有效待办 → fail-closed 到 main，保留内容供 main 判断。
        return {
          ...mainClassification('main.child_question', '无上下文无法确认旧 agent_message 仍有效，fail-closed 到 main.child_question', input),
          legacyKind, contextRequired: true,
        }
      }
      if (ctx.gateKind) {
        const gateType = ctx.gateKind === 'acceptance' ? 'user.acceptance' : 'user.release_approval'
        return { ...userClassification(gateType, '旧 review/confirm 命中当前用户 gate，并入 host 权威事实（同 fact 合并，不另起记录）', input, { legacyKind }), contextRequired: true }
      }
      if (ctx.isLatestReview === false) {
        return { ...userClassification(targetType, '旧留言已被后续留言取代，撤下（保留历史）', input, { status: 'withdrawn', legacyKind }), contextRequired: true }
      }
      return { ...userClassification(targetType, '当前有效且仍是最近一条未读反馈，保留为用户待办', input, { legacyKind }), contextRequired: true }
    }
    // 未知 kind：fail-closed 到 log
    return { ...logClassification('log.unknown_legacy', 'agent_message 未知 kind，fail-closed 到 log', input, { degradedFrom: 'agent_message' }), contextRequired: false }
  }

  if (type === 'env_ready') return { ...logClassification('log.env_ready', '环境就绪 → log（不再给用户）', input), contextRequired: false }
  if (type === 'env_failed') return { ...mainClassification('main.env_failed', '环境开通失败 → main 队列', input, ctxClosed ? 'resolved' : 'pending'), contextRequired: false }
  if (type === 'disk_usage') return { ...mainClassification('main.disk_usage', '磁盘占用告警 → main 队列', input, ctxClosed ? 'resolved' : 'pending'), contextRequired: false }
  if (type === 'main_changed') return { ...logClassification('log.main_changed', 'main 会话变更 → log（不再给用户）', input), contextRequired: false }
  if (type === 'task_stuck' || type === 'task_timeout') {
    return {
      ...logClassification('log.unknown_legacy', '历史停滞提醒 / #103 退化类型 → log（保留 degradedFrom，不成为用户待办）', input, {
        degradedFrom: (input.degradedFrom || type).slice(0, 40),
      }),
      contextRequired: false,
    }
  }
  return { ...logClassification('log.unknown_legacy', '未覆盖的 legacy 类型，fail-closed 到 log', input, { degradedFrom: type.slice(0, 40) }), contextRequired: false }
}

// ── 状态级写入（service 与 sync engine 共用，纯函数） ──

export class MessageWriteError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'MessageWriteError'
    this.code = code
  }
}

export interface MessageRecordInput extends MessageWriteInput {
  ticketNumber?: number
  createdAt?: number
  /** 只有 resolver/迁移/重开调用方显式要求重开时才重置已关闭事实。 */
  reopen?: boolean
  /**
   * #141：仅文案回填升级（如旧占位 title/whatUserMustDo → 真实摘要）且问题内容未变时保留既有 read。
   * 真正的新问题 / 内容更新仍由调用方不传或传 false，按既有语义 read=false。
   */
  preserveRead?: boolean
  detail?: string
  title?: string
}

function sameMessageContent(existing: InboxEvent, next: { title?: string; detail?: string; whatUserMustDo?: string; action?: MessageAction; resolveCondition?: string; status: MessageStatus }): boolean {
  return (existing.title ?? undefined) === (next.title ?? undefined)
    && (existing.detail ?? '') === (next.detail ?? '')
    && (existing.whatUserMustDo ?? undefined) === (next.whatUserMustDo ?? undefined)
    && JSON.stringify(existing.action ?? null) === JSON.stringify(next.action ?? null)
    && (existing.resolveCondition ?? undefined) === (next.resolveCondition ?? undefined)
    && (existing.status ?? 'pending') === next.status
}

/** 容量保护：pending 的 user/main 永不被容量挤出；先淘汰 log/已关闭/最旧。 */
export function trimInboxCapacity(inbox: InboxEvent[], max: number): InboxEvent[] {
  if (inbox.length <= max) return inbox
  const protectedOf = (e: InboxEvent): boolean => {
    const recipient = e.recipient ?? (e.type === 'user_action_required' || e.type === 'agent_message' ? 'user' : 'log')
    const status = e.status ?? 'pending'
    return (recipient === 'user' || recipient === 'main') && status === 'pending'
  }
  const evictable = inbox.map((e, index) => ({ e, index })).filter(({ e }) => !protectedOf(e))
  const remove = new Set<number>()
  // 先删 log，再删已关闭的 user/main，最后按时间最旧。
  evictable.sort((a, b) => {
    const rank = (e: InboxEvent): number => {
      const recipient = e.recipient ?? 'user'
      if (recipient === 'log') return 0
      return 1
    }
    return rank(a.e) - rank(b.e) || a.e.createdAt - b.e.createdAt || a.index - b.index
  })
  let overflow = inbox.length - max
  for (const { index } of evictable) {
    if (overflow <= 0) break
    remove.add(index)
    overflow--
  }
  return inbox.filter((_, index) => !remove.has(index))
}

/**
 * 唯一消息写入实现：校验 → 确定性 id → 同 fact upsert/合并/重开 → revision/mergedCount → 容量保护。
 * 不修改输入；调用方负责放在同一次 store.update 内。
 */
export function appendMessageToState(state: { inbox?: InboxEvent[]; tickets?: Array<{ id: string; projectId?: string }> }, input: MessageRecordInput, now: number): InboxEvent {
  const validation = validateMessageWrite(input)
  if (!validation.ok || !validation.fields) {
    const first = validation.errors[0]
    throw new MessageWriteError(first?.code ?? 'invalid_message', validation.errors.map((e) => e.message).join('；') || '消息写入校验失败。')
  }
  const fields = validation.fields
  const entry = getMessageEntry(input.messageType)!
  state.inbox ??= []
  const inbox = state.inbox
  // 票事实统一带 projectId（事实作用域 = projectId）：pushMessage 只给 ticketId 时也从票补齐，
  // 否则同一 ticket 的 canonical 记录会因 scope 不同得到不同确定性 id，且按 projectId 过滤不到。
  const ticket = input.ticketId ? state.tickets?.find((t) => t.id === input.ticketId) : undefined
  const projectId = input.projectId ?? ticket?.projectId
  const scope = projectId ?? input.ticketId ?? 'global'
  const factKey = input.factKey.trim()
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if ([...title].length > 80) throw new MessageWriteError('title_too_long', 'title 最多 80 字符。')
  const detail = typeof input.detail === 'string' ? input.detail : ''
  const detailMax = fields.recipient === 'user' ? 1000 : 2000
  if ([...detail].length > detailMax) throw new MessageWriteError('detail_too_long', `detail 最多 ${detailMax} 字（当前 ${[...detail].length} 字）。`)
  const source = normalizeSource({ ...fields.source, actor: input.actor?.trim() || fields.source.actor })
  const legacyType = fields.legacyType ?? 'agent_message'
  const nextStatus: MessageStatus = fields.recipient === 'log' ? 'resolved' : 'pending'
  const existing = inbox.find((e) => e.messageType === input.messageType && e.factKey === factKey && (e.projectId ?? e.ticketId ?? 'global') === scope)
    ?? inbox.find((e) => e.id === deterministicMessageId(scope, factKey))
  if (existing) {
    const currentStatus: MessageStatus = existing.status ?? 'pending'
    const reopen = input.reopen === true && currentStatus !== 'pending'
    const staysClosed = currentStatus !== 'pending' && !reopen
    const candidate = {
      title: title || existing.title,
      detail: detail || existing.detail,
      whatUserMustDo: fields.whatUserMustDo ?? existing.whatUserMustDo,
      action: fields.action ?? existing.action,
      resolveCondition: fields.resolveCondition,
      status: staysClosed ? currentStatus : nextStatus,
    }
    if (sameMessageContent(existing, candidate)) return existing
    if (staysClosed) {
      // 已关闭/终态不被低 revision 或新生事实重新打开；内容也不倒灌（由 reopen 显式重开）。
      return existing
    }
    if (reopen) {
      existing.status = 'pending'
      existing.read = false
      delete existing.resolvedAt
      delete existing.resolutionReason
    }
    if (title) existing.title = title
    if (detail) existing.detail = detail
    if (fields.whatUserMustDo) existing.whatUserMustDo = fields.whatUserMustDo
    if (fields.action) existing.action = fields.action
    existing.resolveCondition = fields.resolveCondition
    existing.revision = (existing.revision ?? 1) + 1
    existing.updatedAt = now
    existing.mergedCount = (existing.mergedCount ?? 1) + 1
    existing.source = source
    existing.actor = source.actor
    if (input.ticketNumber !== undefined) existing.ticketNumber = input.ticketNumber
    if (fields.recipient !== 'log') existing.status = 'pending'
    // 内容更新给用户新信息 → 重新提醒（read=false 只是提醒，不是关闭）。
    // #141：文案回填升级（preserveRead=true）不把用户已读的旧待办重新标未读；重开（reopen）始终 read=false。
    if (fields.recipient === 'user' && !staysClosed && !reopen && input.preserveRead !== true) existing.read = false
    if (fields.recipient === 'log') {
      existing.status = 'resolved'
      existing.resolvedAt = existing.resolvedAt ?? now
      existing.resolutionReason = existing.resolutionReason ?? 'log_recorded'
    }
    state.inbox = trimInboxCapacity(inbox, INBOX_MAX_MESSAGES)
    return existing
  }
  const createdAt = typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : now
  const event: InboxEvent = {
    id: deterministicMessageId(scope, factKey),
    type: legacyType,
    messageType: input.messageType,
    factKey,
    recipient: fields.recipient,
    status: nextStatus,
    ...(input.ticketId ? { ticketId: input.ticketId } : {}),
    ...(input.ticketNumber !== undefined ? { ticketNumber: input.ticketNumber } : {}),
    ...(projectId ? { projectId } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.round !== undefined ? { round: input.round } : {}),
    ...(entry.legacyKind ? { kind: entry.legacyKind } : {}),
    ...(entry.legacyReason ? { reason: entry.legacyReason } : {}),
    ...(title ? { title } : {}),
    actor: source.actor,
    detail,
    createdAt,
    read: false,
    ...(fields.whatUserMustDo ? { whatUserMustDo: fields.whatUserMustDo } : {}),
    ...(fields.action ? { action: fields.action } : {}),
    resolveCondition: fields.resolveCondition,
    source,
    revision: 1,
    updatedAt: now,
    ...(fields.recipient === 'log' ? { resolvedAt: now, resolutionReason: 'log_recorded' } : {}),
  }
  state.inbox.push(event)
  state.inbox = trimInboxCapacity(state.inbox, INBOX_MAX_MESSAGES)
  return event
}

/**
 * #55 / #112 兼容：宿主工作项队列告警（queue-stuck）与项目级孤儿聚合提醒是 #130 统一消息表之前落盘的
 * legacy 形状记录（user_action_required + reason / dedupeKey / relatedTicketIds）。统一落盘入口放在消息模块，
 * service / orchestrator 不再直接操作 state.inbox；后续 reconcileMessagesInState 会按注册表迁移 / 收口。
 */
export function appendLegacyAlertToState(
  state: { inbox?: InboxEvent[] },
  event: InboxEvent,
  max = INBOX_MAX_MESSAGES,
): InboxEvent {
  state.inbox ??= []
  state.inbox.push(event)
  state.inbox = trimInboxCapacity(state.inbox, max)
  return event
}

/** 消息表容量（与 store INBOX_MAX 一致；pending user/main 受保护）。 */
export const INBOX_MAX_MESSAGES = 500

/** 注册表/legacy 分类一致性自检（守卫测试使用）。 */
export function registryIntegrityErrors(): string[] {
  const errors: string[] = []
  const seen = new Set<string>()
  for (const e of MESSAGE_REGISTRY_LIST) {
    if (seen.has(e.messageType)) errors.push(`重复 messageType: ${e.messageType}`)
    seen.add(e.messageType)
    if (e.recipient === 'user' || e.recipient === 'main' || e.recipient === 'log') {
      if (!(RESOLVE_CONDITIONS as readonly string[]).includes(e.resolveCondition)) errors.push(`${e.messageType} resolveCondition 未登记: ${e.resolveCondition}`)
      if (e.recipient === 'user') {
        if (!e.actionPolicy.default && e.actionPolicy.mode === 'fixed') errors.push(`${e.messageType} user fixed 缺默认 action`)
      }
      if (e.recipient !== 'user' && e.actionPolicy.mode !== 'none') errors.push(`${e.messageType} 非 user 类型不得有用户 action 策略`)
      if (e.legacyType === null && e.recipient !== 'log' && e.actionPolicy.mode !== 'reserved') errors.push(`${e.messageType} 缺 legacy 兼容类型`)
    }
  }
  for (const t of MESSAGE_TYPES) if (!getMessageEntry(t)) errors.push(`注册表缺条目: ${t}`)
  return errors
}
