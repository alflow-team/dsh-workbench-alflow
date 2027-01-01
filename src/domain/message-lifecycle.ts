// #130 消息生命周期：当前事实生成（host 驱动）+ 条件解析 reconcileMessages。
// 纯函数：接收完整 Store 快照，返回变更计数；不改主流程、不依赖 Store 实例。
import type { Activity, InboxEvent, MessageStatus, Project, Store, Ticket } from './types'
import { ACK_MESSAGE_TTL_MS, appendMessageToState, getMessageEntry } from './messages'
import { isFinalStatus } from './system-states'
import { envTemplateIsNoPreview } from '../env/template'
import { commitsMatchHeads, staleRepositoryIds, type RepositoryCommits } from './preview-commits'
import { integrationSatisfiesTest, unarchivedChildren } from './subtask'
import { clipCodepoints, QUESTION_DETAIL_PREFIX, QUESTION_TITLE_MAX, questionHostCopy } from './question-summary'

export interface UnknownEffectFact {
  effectId: string
  ticketId?: string
  projectId?: string
  summary?: string
}

export interface ReconcileOptions {
  now?: number
  /** 缺省 true：按当前票/环境/发布状态生成 host 驱动的 user 事实。 */
  generate?: boolean
  /** 未委派/委派失败的 unknown effect（来自 host runtime store，由调用方传入）。 */
  unknownEffects?: UnknownEffectFact[]
  /**
   * #130 审查 F6：service 层按实时 git HEAD 算出的用户验收 gate 可操作性（票 id → 结果）。
   * 缺省（同步 reconcile / 纯函数调用）时按 commit/merge 活动时间线 + 环境判定。
   */
  acceptance?: Readonly<Record<string, AcceptanceGateStatus>>
}

export interface ReconcileResult {
  generated: number
  resolved: number
  expired: number
  changed: number
  generatedIds: string[]
}

/** 用户待办口径（唯一）：recipient=user && status=pending。 */
export function isUserPendingMessage(e: InboxEvent): boolean {
  return e.recipient === 'user' && (e.status ?? 'pending') === 'pending'
}

export function isMainPendingMessage(e: InboxEvent): boolean {
  return e.recipient === 'main' && (e.status ?? 'pending') === 'pending'
}

/** 用户态读路径过滤：只返回 user pending；显式按票/项目作用域。 */
export function filterUserPendingInbox(
  inbox: readonly InboxEvent[] | undefined,
  options: { ticketId?: string; projectId?: string } = {},
): InboxEvent[] {
  return (inbox ?? []).filter((e) => isUserPendingMessage(e)
    && (!options.ticketId || e.ticketId === options.ticketId)
    && (!options.projectId || e.projectId === options.projectId))
}

export function userUnreadCount(inbox: readonly InboxEvent[] | undefined): number {
  return (inbox ?? []).filter((e) => isUserPendingMessage(e) && e.read !== true).length
}

export const ACCEPTANCE_FACT = (ticketId: string): string => `ticket:${ticketId}:acceptance`
export const RELEASE_APPROVAL_FACT = (ticketId: string, planId = ''): string => `ticket:${ticketId}:release-approval:${planId}`
export const RELEASE_RESULT_FACT = (ticketId: string, planId: string): string => `ticket:${ticketId}:release-result:${planId}`
export const QUESTION_FACT = (ticketId: string, questionId: string): string => `ticket:${ticketId}:question:${questionId}`
export const EFFECT_FACT = (effectId: string): string => `effect:${effectId}`

/** 状态漂移告警的稳定窗口：最近 10 分钟没有 main transition → 视为 status.stable。 */
export const STATUS_STABLE_WINDOW_MS = 10 * 60_000

/** #130 审查 N9：只有真正修改环境模板的活动才关闭 main.env_template_hint（env_template.updated）。 */
const ENV_TEMPLATE_UPDATE_TEXTS = [
  '更新测试环境模板',
  '清空测试环境模板',
  '更新任务级测试环境覆盖',
  '清空任务级测试环境覆盖',
] as const

function isEnvTemplateUpdateActivity(activity: { type?: string; text?: string }): boolean {
  if (activity.type !== 'env') return false
  const text = activity.text ?? ''
  return ENV_TEMPLATE_UPDATE_TEXTS.some((prefix) => text.startsWith(prefix))
}

/**
 * host 用户事实的权威文案（title/detail）：reconcile 生成与 main 留言并入 gate 时共用，
 * 保证“权威字段以 host 事实为准、main 文案合并进 detail”可确定性复算（重复留言不叠加）。
 */
/** 任务标题摘要（单行、去控制字符，最多拨出 60 码点给标题里的任务名）。 */
function ticketTitleBrief(ticket: Ticket, max = 60): string {
  const title = (ticket.title ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clipCodepoints(title || '任务', max)
}

export function acceptanceHostCopy(ticket: Ticket): { title: string; detail: string; whatUserMustDo: string } {
  return {
    // #141：标题带任务标题摘要，避免收件箱行只有「#N 等待你验收」看不出是什么任务。
    title: clipCodepoints(`#${ticket.number} 验收：${ticketTitleBrief(ticket)}`, QUESTION_TITLE_MAX),
    detail: `任务 #${ticket.number}「${ticket.title}」处于用户验收节点，请确认验收结果。`,
    whatUserMustDo: `查看 #${ticket.number} 的验收交付物后通过或打回`,
  }
}

export function releaseApprovalHostCopy(ticket: Ticket, planId: string, commit: string): { title: string; detail: string; whatUserMustDo: string } {
  const planBrief = clipCodepoints((planId || commit.slice(0, 7) || 'plan').trim(), 12)
  const commitBrief = commit ? `（commit ${commit.slice(0, 7)}）` : ''
  return {
    // #141：标题带任务标题摘要 + 计划摘要，避免收件箱行只有「#N 等待你审批发布」。
    title: clipCodepoints(`#${ticket.number} 审批发布 ${planBrief}：${ticketTitleBrief(ticket)}`, QUESTION_TITLE_MAX),
    detail: `任务 #${ticket.number}「${ticket.title}」的 ReleasePlan ${planId}（commit ${commit.slice(0, 12)}）等待你的发布审批。`,
    whatUserMustDo: clipCodepoints(`确认发布计划${commitBrief}后批准或驳回`, 200),
  }
}

/** 用户验收 gate 不可操作原因（写入关闭消息的 resolutionReason / notifyUser 的 note）。 */
export type AcceptanceGateReason = 'acceptance_not_actionable' | 'preview_not_current' | 'functional_test_not_current'

export interface AcceptanceGateStatus {
  actionable: boolean
  /** actionable=true 时不参与关闭原因；不可操作时说明原因。 */
  reason: AcceptanceGateReason | ''
}

export interface AcceptanceGateContext {
  /** service 层实时读取的各仓库 HEAD 快照（与 decideUserAcceptance 的 previewIsCurrent/testIsCurrent 同口径）。 */
  heads?: RepositoryCommits
  /** 票所属项目（解析有效环境模板、判断是否声明无预览）。 */
  project?: Pick<Project, 'envTemplate'>
  /** 未归档子任务（父任务集成兜底判定）。 */
  children?: readonly Ticket[]
  /** 历史活动：无 HEAD 快照的同步路径用它判定 commit/merge 是否晚于预览/功能测试。 */
  activities?: readonly Activity[]
}

function effectiveEnvTemplate(ticket: Ticket, project?: Pick<Project, 'envTemplate'>): Project['envTemplate'] {
  if (!ticket.envOverride && !project?.envTemplate) return undefined
  return { ...(project?.envTemplate ?? {}), ...(ticket.envOverride ?? {}) }
}

/** 该票最近一次代码变化（commit / merge）活动的写入时间；没有则 0。 */
function latestCodeChangeAt(ticketId: string, activities?: readonly Activity[]): number {
  let latest = 0
  for (const activity of activities ?? []) {
    if (activity.ticketId !== ticketId) continue
    if (activity.type !== 'commit' && activity.type !== 'merge') continue
    if (activity.at > latest) latest = activity.at
  }
  return latest
}

/** 与 decideUserAcceptance 相同的预览 / 功能测试时效判定（需要实时 HEAD）。 */
function acceptanceGateStatusWithHeads(
  ticket: Ticket,
  heads: RepositoryCommits,
  noPreviewDeclared: boolean,
  children: readonly Ticket[],
): AcceptanceGateStatus {
  const branchHead = heads.primary
  const previewMeta = ticket.env?.status === 'active' ? ticket.env.preview : undefined
  const previewIsCurrent = !!previewMeta
    && staleRepositoryIds(previewMeta.commits, heads, previewMeta.commit).length === 0
  const functionalTestIsCurrent = !!ticket.functionalTest
    && ticket.functionalTest.verdict === 'pass'
    && (ticket.functionalTest.commits
      ? commitsMatchHeads(ticket.functionalTest.commits, heads)
      : !!branchHead && ticket.functionalTest.commit === branchHead)
  const previewTestIsCurrent = !!previewMeta
    && !!ticket.functionalTest
    && ticket.functionalTest.verdict === 'pass'
    && ticket.functionalTest.runId === previewMeta.runId
    && (ticket.functionalTest.commits
      ? commitsMatchHeads(ticket.functionalTest.commits, heads)
      : ticket.functionalTest.commit === previewMeta.commit)
  const integrationTestOk = integrationSatisfiesTest({
    ticket,
    children: [...children],
    previewCommit: noPreviewDeclared ? branchHead : previewMeta?.commit,
    head: branchHead,
  })
  const testIsCurrent = noPreviewDeclared
    ? functionalTestIsCurrent || integrationTestOk
    : !!previewMeta && (previewTestIsCurrent || integrationTestOk)
  if (!noPreviewDeclared && (!previewMeta || !previewIsCurrent)) {
    return { actionable: false, reason: 'preview_not_current' }
  }
  if (!testIsCurrent) return { actionable: false, reason: 'functional_test_not_current' }
  return { actionable: true, reason: '' }
}

/**
 * 没有实时 HEAD 快照时的兜底：只有存在晚于预览/功能测试的 commit / merge 活动才判 stale；
 * 没有代码变化事实时保持既有「环境就绪即可操作」口径（无代码票 / 旧端数据不误伤）。
 */
function acceptanceGateStatusByActivity(
  ticket: Ticket,
  noPreviewDeclared: boolean,
  activities?: readonly Activity[],
): AcceptanceGateStatus {
  const changedAt = latestCodeChangeAt(ticket.id, activities)
  if (!changedAt) return { actionable: true, reason: '' }
  const preview = ticket.env?.status === 'active' ? ticket.env.preview : undefined
  if (!noPreviewDeclared) {
    if (!preview) return { actionable: false, reason: 'preview_not_current' }
    // 预览必须晚于最近一次代码变化（重建预览后 readyAt / startedAt 更新）。
    if ((preview.readyAt ?? preview.startedAt) <= changedAt) return { actionable: false, reason: 'preview_not_current' }
  }
  const test = ticket.functionalTest
  const testOk = !!test
    && test.verdict === 'pass'
    && test.testedAt > changedAt
    && (noPreviewDeclared || (!!preview && test.runId === preview.runId))
  if (!testOk) return { actionable: false, reason: 'functional_test_not_current' }
  return { actionable: true, reason: '' }
}

/**
 * #130 审查 F6：用户验收 gate 当前是否可操作（reconcile 生成事实、notifyUser 合并留言、
 * 关闭原因四处共用同一判定）。
 *
 * - 验收要求预览 / 环境时，环境必须 active；
 * - 有实时 HEAD 时与 decideUserAcceptance 完全同口径：预览 commit / 功能测试 commit 必须等于当前 HEAD
 *   （多仓逐仓库比较；父任务保留集成记录兜底），新 commit 后旧预览 / 旧测试即不可操作；
 * - 无实时 HEAD（service 尚未计算 / 无 worktree）时用 commit/merge 活动时间线兜底，避免同步 reconcile 误重开。
 */
export function acceptanceGateStatus(
  ticket: Ticket,
  step: Ticket['workflowSteps'][number] | undefined,
  context: AcceptanceGateContext = {},
): AcceptanceGateStatus {
  if (!step || step.approvalBy !== 'user' || step.approvalKind === 'release') {
    return { actionable: false, reason: 'acceptance_not_actionable' }
  }
  if (isFinalStatus(ticket.status)) return { actionable: false, reason: 'acceptance_not_actionable' }
  const needsEnv = step.requiresPreview === true || step.requiresEnv === true
  if (needsEnv && ticket.env?.status !== 'active') return { actionable: false, reason: 'acceptance_not_actionable' }
  const noPreviewDeclared = envTemplateIsNoPreview(effectiveEnvTemplate(ticket, context.project))
  if (context.heads) {
    return acceptanceGateStatusWithHeads(ticket, context.heads, noPreviewDeclared, context.children ?? [])
  }
  return acceptanceGateStatusByActivity(ticket, noPreviewDeclared, context.activities)
}

/** #130 审查 F4/F6：布尔接口（兼容既有调用）。 */
export function acceptanceGateActionable(
  ticket: Ticket,
  step: Ticket['workflowSteps'][number] | undefined,
  context: AcceptanceGateContext = {},
): boolean {
  return acceptanceGateStatus(ticket, step, context).actionable
}

/** #130 审查 F4：发布审批 gate 当前是否可操作 —— 有当前 ReleasePlan 且尚无匹配的 approval。 */
export function releaseApprovalGateActionable(ticket: Ticket): boolean {
  const plan = ticket.release?.plan
  const approval = ticket.release?.approval
  return !!plan && !(approval && approval.planId === plan.id && approval.planHash === plan.hash)
}

function closeMessage(e: InboxEvent, status: MessageStatus, reason: string, now: number): boolean {
  if ((e.status ?? 'pending') === status && e.resolutionReason === reason) return false
  const before = JSON.stringify([e.status, e.resolutionReason, e.resolvedAt, e.revision, e.read])
  e.status = status
  e.resolveCondition ??= getMessageEntry(e.messageType)?.resolveCondition
  e.resolvedAt ??= now
  e.resolutionReason = reason
  e.updatedAt = now
  e.revision = (e.revision ?? 1) + 1
  // 关闭不等于用户已读：保留 read 值（迁移/审计需要）。只对日志关闭不需要读状态。
  return JSON.stringify([e.status, e.resolutionReason, e.resolvedAt, e.revision, e.read]) !== before
}

interface FactSpec {
  messageType: string
  factKey: string
  ticket?: Ticket
  projectId?: string
  nodeId?: string
  title: string
  detail: string
  whatUserMustDo?: string
  reopen?: boolean
  round?: number
  /** #141：user.question 的原始问题文本（用于判断旧详情是否是旧版的 300 字截断文案）。 */
  questionText?: string
}

/**
 * 旧详情是否只是 #141 文案回填（旧实现把完整问题截断到 300 字符）：是则保留 read。
 * 判定要求旧详情精确等于「等待用户决策： + 当前问题前 300 字符」；同一问题文本后来被改长（内容更新）
 * 时旧详情对不上这个格式，仍按内容更新重置 read。
 */
function isCopyBackfillDetail(previousDetail: string | undefined, nextDetail: string, question: string): boolean {
  if (!previousDetail) return true
  if (nextDetail === previousDetail) return true
  // 旧实现按 UTF-16 截断，可能留下孤立高代理项；剥掉后再比较。
  const stripDanglingSurrogate = (value: string): string => value.replace(/[\uD800-\uDBFF]$/u, '')
  const legacyDetail = stripDanglingSurrogate(`${QUESTION_DETAIL_PREFIX}${question.slice(0, 300)}`)
  const previous = stripDanglingSurrogate(previousDetail)
  return previous.length > 0 && previous === legacyDetail && nextDetail.startsWith(previous)
}

function generateFacts(
  state: Store,
  now: number,
  options: ReconcileOptions,
): { ids: string[]; keys: Set<string>; acceptanceReasons: Map<string, string> } {
  const keys = new Set<string>()
  const ids: string[] = []
  const acceptanceReasons = new Map<string, string>()
  const projects = new Map(state.projects.map((p) => [p.id, p]))
  const specs: FactSpec[] = []
  for (const ticket of state.tickets) {
    if (ticket.archived) continue
    const project = projects.get(ticket.projectId)
    if (!project || project.archived) continue
    const step = ticket.workflowSteps.find((s) => s.id === ticket.status)
    const final = isFinalStatus(ticket.status)
    // 用户验收 gate：仅在当前节点可操作（环境就绪 + 当前预览 / 功能测试 commit 对应当前 HEAD）时生成。
    // #130 审查 F6：service 传入的实时 HEAD 结果优先；同步路径按活动时间线 / 环境兜底。
    const acceptance = options.acceptance?.[ticket.id] ?? acceptanceGateStatus(ticket, step, {
      project,
      activities: state.activities,
      children: unarchivedChildren(state.tickets, ticket.id),
    })
    if (acceptance.actionable) {
      const copy = acceptanceHostCopy(ticket)
      specs.push({
        messageType: 'user.acceptance', factKey: ACCEPTANCE_FACT(ticket.id), ticket, nodeId: ticket.status,
        title: copy.title, detail: copy.detail, whatUserMustDo: copy.whatUserMustDo,
        reopen: true,
      })
    } else if (acceptance.reason && acceptance.reason !== 'acceptance_not_actionable') {
      acceptanceReasons.set(ticket.id, acceptance.reason)
    }
    const plan = ticket.release?.plan
    if (!final && plan && releaseApprovalGateActionable(ticket)) {
      const copy = releaseApprovalHostCopy(ticket, plan.id, plan.commit)
      specs.push({
        messageType: 'user.release_approval', factKey: RELEASE_APPROVAL_FACT(ticket.id, plan.id), ticket, nodeId: ticket.status,
        title: copy.title, detail: copy.detail, whatUserMustDo: copy.whatUserMustDo,
        reopen: true,
      })
    }
    const execution = ticket.release?.execution
    // 正式发布结果：仅 live/failed（production 执行终态）；不用于 staging/测试/合并。
    if (!final && plan && execution && execution.planId === plan.id && (execution.status === 'live' || execution.status === 'failed')) {
      const live = execution.status === 'live'
      specs.push({
        messageType: 'user.release_result', factKey: RELEASE_RESULT_FACT(ticket.id, plan.id), ticket,
        title: clipCodepoints(`#${ticket.number} 发布结果：${live ? '已上线' : '失败'} · ${ticketTitleBrief(ticket)}`, QUESTION_TITLE_MAX),
        detail: `任务 #${ticket.number}「${ticket.title}」的正式发布（plan ${plan.id} / commit ${plan.commit.slice(0, 12)}）结果：${live ? '已上线' : '失败'}。`,
        whatUserMustDo: live
          ? `查看 #${ticket.number} 已上线发布记录并确认知悉`
          : `查看 #${ticket.number} 发布失败原因并决定下一步`,
        reopen: false,
      })
    }
    // #141：同一票只把「最新一个」openQuestion 作为当前 user.question 事实；旧问题不重复展示、
    // 最新问题解决后也不回退露出更早的问题（openQuestions 按提问顺序 append，取最后一条）。
    const questions = ticket.openQuestions ?? []
    const currentQuestion = questions[questions.length - 1]
    if (currentQuestion && !currentQuestion.resolvedAt && !currentQuestion.repliedAt) {
      const copy = questionHostCopy(ticket.number, currentQuestion.question)
      specs.push({
        messageType: 'user.question', factKey: QUESTION_FACT(ticket.id, currentQuestion.id), ticket,
        nodeId: currentQuestion.nodeId ?? ticket.status,
        title: copy.title, detail: copy.detail, whatUserMustDo: copy.whatUserMustDo,
        questionText: currentQuestion.question,
        reopen: false,
      })
    }
  }
  if (options.unknownEffects) {
    for (const effect of options.unknownEffects) {
      const ticket = effect.ticketId ? state.tickets.find((t) => t.id === effect.ticketId) : undefined
      const projectId = effect.projectId ?? ticket?.projectId
      const title = ticket ? `#${ticket.number} 有副作用结果待确认` : '有副作用结果待确认'
      specs.push({
        messageType: 'user.effect_confirm', factKey: EFFECT_FACT(effect.effectId), ticket, projectId, nodeId: ticket?.status,
        title: ticket
          ? clipCodepoints(`#${ticket.number} 副作用待确认：${ticketTitleBrief(ticket)}`, QUESTION_TITLE_MAX)
          : title,
        detail: effect.summary ?? `检测到结果未确认的副作用（${effect.effectId}），请确认结果或交由 main 核实。`,
        whatUserMustDo: '确认副作用结果是否已生效',
        reopen: true,
      })
    }
  }
  state.inbox ??= []
  for (const spec of specs) {
    // #130 审查 F1：票事实同时带 projectId（事实作用域 = projectId），与 pushInbox / askUser 等写入路径
    // 以及窗口/迁移记录的作用域口径一致，避免同一 fact 因 scope 不同被写成两条。
    const projectId = spec.ticket?.projectId ?? spec.projectId
    const scope = projectId ?? spec.ticket?.id ?? 'global'
    keys.add(spec.factKey)
    const existing = state.inbox.find((e) => e.messageType === spec.messageType && e.factKey === spec.factKey && (e.projectId ?? e.ticketId ?? 'global') === scope)
    // 已 pending 的同一事实不重写（保留 main 合并进来的文案；也不在每次巡检时增加 revision）。
    const pendingQuestion = spec.messageType === 'user.question' && existing && (existing.status ?? 'pending') === 'pending'
    if (existing && (existing.status ?? 'pending') === 'pending' && !pendingQuestion) continue
    // 已由用户 ack/明确关闭且不需要重开的 ack 型/问题事实保持关闭。
    const beforeRevision = existing?.revision ?? 0
    const beforeStatus = existing?.status
    const created = appendMessageToState(state, {
      messageType: spec.messageType,
      factKey: spec.factKey,
      ...(spec.ticket ? { ticketId: spec.ticket.id, ticketNumber: spec.ticket.number } : {}),
      ...(projectId ? { projectId } : {}),
      ...(spec.nodeId ? { nodeId: spec.nodeId } : {}),
      ...(spec.round !== undefined ? { round: spec.round } : {}),
      title: spec.title,
      detail: spec.detail,
      ...(spec.whatUserMustDo ? { whatUserMustDo: spec.whatUserMustDo } : {}),
      actor: 'host',
      producer: `reconcile:${spec.messageType}`,
      reopen: spec.reopen === true,
      // createdAt 仅在新建时生效；复用既有记录保持原创建时间。
      createdAt: now,
      // #141：已存在的 pending user.question 做文案回填（旧占位 → 真实摘要）时，若只是详情截断扩写则保留 read。
      ...(pendingQuestion && existing && isCopyBackfillDetail(existing.detail, spec.detail, spec.questionText ?? '') ? { preserveRead: true } : {}),
    }, now)
    if (!existing || beforeStatus !== (created.status ?? 'pending') || beforeRevision !== (created.revision ?? 0)) {
      if (!ids.includes(created.id)) ids.push(created.id)
    }
  }
  return { ids, keys, acceptanceReasons }
}

/**
 * 统一条件解析：实体消失/归档/终态/节点变化/门禁关闭/计划审批/环境恢复/ack TTL。
 * 幂等：state 无变化时返回 0；不改 read（用户读状态只由用户渠道改变）。
 */
export function reconcileMessagesInState(state: Store, options: ReconcileOptions = {}): ReconcileResult {
  const now = options.now ?? Date.now()
  const result: ReconcileResult = { generated: 0, resolved: 0, expired: 0, changed: 0, generatedIds: [] }
  let activeKeys = new Set<string>()
  const acceptanceReasons = new Map<string, string>()
  if (options.generate !== false) {
    const before = new Set((state.inbox ?? []).map((e) => `${e.id}:${e.revision ?? 0}:${e.status ?? ''}`))
    const facts = generateFacts(state, now, options)
    activeKeys = facts.keys
    for (const [ticketId, reason] of facts.acceptanceReasons) acceptanceReasons.set(ticketId, reason)
    result.generatedIds = facts.ids
    result.generated = facts.ids.length
    for (const e of state.inbox ?? []) {
      if (!before.has(`${e.id}:${e.revision ?? 0}:${e.status ?? ''}`)) result.changed++
    }
  }
  const tickets = new Map(state.tickets.map((t) => [t.id, t]))
  const projects = new Map(state.projects.map((p) => [p.id, p]))
  state.inbox ??= []
  for (const e of state.inbox) {
    if (!e.messageType || !e.recipient) continue
    const recipient = e.recipient
    if (recipient === 'log') {
      if ((e.status ?? 'pending') !== 'resolved') {
        if (closeMessage(e, 'resolved', 'log_recorded', now)) result.changed++
      }
      continue
    }
    if ((e.status ?? 'pending') !== 'pending') continue
    const ticket = e.ticketId ? tickets.get(e.ticketId) : undefined
    const project = ticket ? projects.get(ticket.projectId) : e.projectId ? projects.get(e.projectId) : undefined
    let closed: MessageStatus | undefined
    let reason = ''
    const mark = (status: MessageStatus, why: string): void => { closed = status; reason = why }
    if (e.ticketId && !ticket) mark('withdrawn', 'ticket_missing')
    else if (project?.archived) mark('withdrawn', 'project_archived')
    else if (ticket?.archived) mark('withdrawn', 'ticket_archived')
    const final = !!ticket && isFinalStatus(ticket.status)
    if (!closed && final) {
      // 正式发布结果不因任务终态消失：只能由用户 ack / 新版本 / TTL 关闭。
      if (e.messageType !== 'user.release_result') mark('resolved', 'ticket_final')
    }
    if (!closed) {
      const type = e.messageType
      const nodeChanged = !!ticket && !!e.nodeId && ticket.status !== e.nodeId
      switch (type) {
        case 'user.acceptance':
          // generate:false 时不计算当前事实，不能据空 activeKeys 关闭验收/审批/问题事实。
          if (options.generate !== false && !activeKeys.has(e.factKey ?? '')) {
            // #130 审查 F6：新 commit 使预览 / 功能测试过期时写入明确原因（preview_not_current /
            // functional_test_not_current）；环境 / 节点类不可操作保持 acceptance_not_actionable。
            mark('resolved', acceptanceReasons.get(e.ticketId ?? '') ?? 'acceptance_not_actionable')
          }
          break
        case 'user.release_approval':
          if (options.generate !== false && !activeKeys.has(e.factKey ?? '')) mark('resolved', 'release_approval_closed')
          break
        case 'user.question':
          if (options.generate !== false && e.factKey && e.factKey.includes(':question:') && !activeKeys.has(e.factKey)) {
            // #141：旧问题被新问题取代（仍未解决）不是「已回答」；只有问题已 resolved/replied 或已不存在才记 answered。
            const question = (ticket?.openQuestions ?? []).find((item) => QUESTION_FACT(ticket!.id, item.id) === e.factKey)
            const answered = !question || !!question.resolvedAt || !!question.repliedAt
            mark('resolved', answered ? 'question_answered' : 'question_superseded')
          } else if (nodeChanged) mark('resolved', 'question_answered')
          break
        case 'user.review':
        case 'user.confirm':
        case 'user.owner_rebound':
          if (nodeChanged) mark('resolved', 'user_replied')
          break
        case 'user.blocking_failure':
          // #155：blocked 四要素上报只在票仍处于 blocked 时有效；离开 blocked 或报告缺失即按条件关闭。
          if (ticket?.status !== 'blocked' || !ticket.blockedReport) mark('resolved', 'blocking_failure.resolved')
          break
        case 'user.effect_confirm':
          if (options.generate !== false && options.unknownEffects && !activeKeys.has(e.factKey ?? '')) mark('resolved', 'effect.confirmed')
          break
        case 'user.release_result': {
          const plan = ticket?.release?.plan
          const execution = ticket?.release?.execution
          const currentFact = ticket && plan && execution && execution.planId === plan.id && (execution.status === 'live' || execution.status === 'failed')
            ? RELEASE_RESULT_FACT(ticket.id, plan.id) : undefined
          if (currentFact && e.factKey && e.factKey.startsWith(`ticket:${ticket!.id}:release-result:`) && e.factKey !== currentFact) {
            mark('resolved', 'release_result_superseded')
          } else {
            const ttl = getMessageEntry(type)?.ttlMs ?? ACK_MESSAGE_TTL_MS
            const since = e.updatedAt ?? e.createdAt
            if (now - since > ttl) mark('expired', 'ack_ttl_expired')
          }
          break
        }
        case 'main.result_missing':
        case 'main.resume_blocked':
        case 'main.child_question':
          if (nodeChanged) mark('resolved', type === 'main.result_missing' ? 'result.recorded' : type === 'main.resume_blocked' ? 'resume.succeeded' : 'child_question.answered')
          break
        case 'main.env_failed':
          if (!ticket?.env || ticket.env.status === 'active' || ticket.env.status === 'released') mark('resolved', 'env.available')
          break
        case 'main.env_contention':
          if (!ticket?.env || (ticket.env.status !== 'waiting' && ticket.env.status !== 'provisioning' && (ticket.env.queue?.length ?? 0) === 0)) {
            mark('resolved', 'env.contention_cleared')
          }
          break
        case 'main.effect_confirm':
          if (options.generate !== false && options.unknownEffects && !activeKeys.has(e.factKey ?? '')) mark('resolved', 'effect.confirmed')
          break
        case 'main.status_conflict': {
          // 审查 N2：status.stable —— 最近 10 分钟窗口内没有新的 main transition（无持续漂移）。
          let lastMainTransition = 0
          for (const activity of state.activities ?? []) {
            if (activity.ticketId !== e.ticketId || activity.type !== 'transition' || (activity.actor ?? '') !== 'main') continue
            if (activity.at > lastMainTransition) lastMainTransition = activity.at
          }
          if (lastMainTransition <= now - STATUS_STABLE_WINDOW_MS) mark('resolved', 'status.stable')
          break
        }
        case 'main.env_template_hint': {
          // 审查 N2 / N9：env_template.updated —— 消息生成后项目/任务环境模板被真正更新过才关闭；
          // 申请环境、环境就绪/失败、释放、预览构建等其它 env 活动不得误关该提示。
          const hintProjectId = ticket?.projectId ?? e.projectId
          const updated = (state.activities ?? []).some((activity) => isEnvTemplateUpdateActivity(activity)
            && activity.at > (e.createdAt ?? 0)
            && (activity.ticketId === e.ticketId || (!!activity.projectId && activity.projectId === hintProjectId)))
          if (updated) mark('resolved', 'env_template.updated')
          break
        }
        default:
          break
      }
    }
    if (closed) {
      if (closeMessage(e, closed, reason, now)) {
        result.changed++
        if (closed === 'expired') result.expired++
        else result.resolved++
      }
    }
  }
  return result
}
