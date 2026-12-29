// #106 子任务待用户回复消息透传父任务：待回复判定 + 消息拼装 + 摘要（纯函数，可单测）。
//
// 数据源全部来自既有 state（Ticket.openQuestions / nodeSessions / waitReason / 项目 inbox），
// 不新增 op、不改服务端 childBucket / 父徽标入选口径；父任务详情区块按并集判定。
import type { InboxEvent, Ticket } from '../src/domain/types'
import { childBucket, isUserGateTicket } from '../src/domain/subtask'
import { executionDeviceLabel } from './api'

export type PendingReplySource =
  | 'agent_message'
  | 'open_question'
  | 'user_action_required'
  | 'round_question'
  | 'gate'
  | 'fallback'

export interface PendingReplyMessage {
  source: PendingReplySource
  title?: string
  text: string
}

export interface PendingReplyItem {
  child: Ticket
  messages: PendingReplyMessage[]
  /** 相关未读 feedback/review 里最新的一条 id（发送时作 replyTo；无则 undefined）。 */
  replyTo?: string
}

/** hover 摘要长度上限（含末尾省略号）。完整文本仍在详情卡片与原生 title 里。 */
export const PENDING_REPLY_SUMMARY_MAX = 120

function indexInbox(inbox: InboxEvent[]): Map<string, InboxEvent[]> {
  const map = new Map<string, InboxEvent[]>()
  for (const event of inbox) {
    if (!event.ticketId) continue
    const list = map.get(event.ticketId)
    if (list) list.push(event)
    else map.set(event.ticketId, [event])
  }
  return map
}

/** 当前节点 / 当前轮次内、未读的 agent 留言（feedback / review），新的在前；与 host stop-status 同口径。 */
function unreadFeedbackFor(child: Ticket, events: InboxEvent[]): InboxEvent[] {
  const ref = child.nodeSessions?.[child.status]
  return events
    .filter((e) => !e.read && e.type === 'agent_message' && (e.kind === 'feedback' || e.kind === 'review'))
    .filter((e) => !ref || !e.nodeId || e.nodeId === child.status)
    .filter((e) => !ref || e.createdAt >= (ref.startedAt ?? 0))
    .sort((left, right) => right.createdAt - left.createdAt)
}

/** 子任务当前是否在等用户回复（并集：childBucket=waiting / 未读 feedback·review / blocked 轮次 questions）。 */
function awaitingFromEvents(child: Ticket, events: InboxEvent[]): boolean {
  if (child.archived || child.status === 'done' || child.status === 'cancelled' || child.status === 'blocked') return false
  const ref = child.nodeSessions?.[child.status]
  if (ref?.finishedAt && !ref.supersededAt && ref.verdict === 'fail') return false
  if (childBucket(child) === 'waiting') return true
  if (unreadFeedbackFor(child, events).length > 0) return true
  if (ref?.resultStatus === 'blocked' && !ref.userRepliedAt && (ref.questions?.length ?? 0) > 0) return true
  return false
}

export function isChildAwaitingUserReply(child: Ticket, inbox: InboxEvent[]): boolean {
  return awaitingFromEvents(child, inbox.filter((e) => e.ticketId === child.id))
}

function stripUserActionPrefix(detail: string): string {
  return detail.replace(/^(?:等待用户决策|等待用户回复)[：:]\s*/, '').trim()
}

/** 一个子任务的待回复消息：完整文本、去重（trim 后相同跳过后出现者）、固定来源顺序。 */
function messagesForEvents(child: Ticket, events: InboxEvent[]): PendingReplyMessage[] {
  const messages: PendingReplyMessage[] = []
  const seen = new Set<string>()
  const push = (message: PendingReplyMessage): void => {
    const text = message.text.trim()
    if (!text || seen.has(text)) return
    seen.add(text)
    messages.push({ ...message, text })
  }

  // 1) 相关未读 agent_message(feedback|review)：新的在前，title + detail 全文。
  for (const event of unreadFeedbackFor(child, events)) {
    const title = event.title?.trim()
    push({ source: 'agent_message', ...(title ? { title } : {}), text: event.detail })
  }

  // 2) 当前节点未回复 openQuestions：全部，按存储顺序。
  const openQuestions = (child.openQuestions ?? []).filter(
    (question) => !question.resolvedAt && !question.repliedAt && (!question.nodeId || question.nodeId === child.status),
  )
  const openQuestionTexts = openQuestions.map((question) => question.question.trim()).filter(Boolean)
  for (const text of openQuestionTexts) push({ source: 'open_question', text })

  // 3) 第 2 步为空时才用未读 user_action_required（它是 openQuestion 的截断副本，避免同一问两遍）。
  const userActionTexts = openQuestionTexts.length
    ? []
    : events
        .filter((e) => !e.read && e.type === 'user_action_required')
        .sort((left, right) => right.createdAt - left.createdAt)
        .map((e) => stripUserActionPrefix(e.detail))
        .filter(Boolean)
  for (const text of userActionTexts) push({ source: 'user_action_required', text })

  // 4) 第 2、3 步都为空时，取当前轮 blocked 结果的未决问题。
  if (!openQuestionTexts.length && !userActionTexts.length) {
    const ref = child.nodeSessions?.[child.status]
    if (ref?.resultStatus === 'blocked' && !ref.userRepliedAt) {
      for (const question of ref.questions ?? []) push({ source: 'round_question', text: question })
    }
  }

  // 5) 都没有文本时按 gate / 兜底文案。
  if (!messages.length) {
    push({
      source: isUserGateTicket(child) ? 'gate' : 'fallback',
      text: isUserGateTicket(child) ? '当前节点需要你确认验收通过 / 不通过' : '等待你的确认或回复',
    })
  }
  return messages
}

export function pendingMessagesFor(child: Ticket, inbox: InboxEvent[]): PendingReplyMessage[] {
  return messagesForEvents(child, inbox.filter((e) => e.ticketId === child.id))
}

/**
 * 父任务详情「待你回复」区块的数据：全部未归档直接子任务里满足并集判据的，按 #number 升序。
 * children 传全量项目票即可（内部只取 parentId === ticket.id && !archived）。
 */
export function pendingReplyItems(ticket: Ticket, children: Ticket[], inbox: InboxEvent[]): PendingReplyItem[] {
  const byTicket = indexInbox(inbox)
  return children
    .filter((child) => child.parentId === ticket.id && !child.archived)
    .filter((child) => awaitingFromEvents(child, byTicket.get(child.id) ?? []))
    .sort((left, right) => left.number - right.number)
    .map((child) => {
      const events = byTicket.get(child.id) ?? []
      const replyTo = unreadFeedbackFor(child, events)[0]?.id
      return {
        child,
        messages: messagesForEvents(child, events),
        ...(replyTo ? { replyTo } : {}),
      }
    })
}

function clipSummary(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= PENDING_REPLY_SUMMARY_MAX) return normalized
  return `${normalized.slice(0, PENDING_REPLY_SUMMARY_MAX - 1)}…`
}

/** hover 摘要：第一条消息压缩空白后最多 120 字（含省略号）；agent 留言带 title。 */
export function pendingReplySummary(messages: PendingReplyMessage[]): string {
  const first = messages[0]
  if (!first) return ''
  return clipSummary([first.title, first.text].filter((part) => !!part?.trim()).join('：'))
}

/** hover 行文案：摘要 + 多条时的「（共 N 条）」。 */
export function pendingReplySummaryLabel(messages: PendingReplyMessage[]): string {
  const summary = pendingReplySummary(messages)
  if (!summary) return ''
  return messages.length > 1 ? `${summary}（共 ${messages.length} 条）` : summary
}

/** 详情页顶栏状态标签 hover：每行「#N 标题：摘要」；无待回复时返回空串（调用方维持原 title）。 */
export function pendingReplyHoverTitle(items: PendingReplyItem[]): string {
  if (!items.length) return ''
  return `子任务等待你的回复：\n${items
    .map((item) => `#${item.child.number} ${item.child.title}：${pendingReplySummaryLabel(item.messages)}`)
    .join('\n')}`
}

/** 原生 title 用的完整文本（不截断；多条按空行分隔）。 */
export function pendingReplyFullText(messages: PendingReplyMessage[]): string {
  return messages
    .map((message) => [message.title, message.text].filter((part) => !!part?.trim()).join('\n'))
    .join('\n\n')
}

/** 子任务卡片回复的唯一 payload：ticketId 必须是子任务 id，target=ticket（子任务 main）。 */
export function pendingReplyCommand(child: Pick<Ticket, 'id'>, text: string, replyTo?: string) {
  return {
    op: 'ticket.reply' as const,
    input: {
      ticketId: child.id,
      text: text.trim(),
      target: 'ticket' as const,
      ...(replyTo ? { replyTo } : {}),
    },
  }
}

export interface PendingReplySendResponse {
  ok: boolean
  error?: { message?: string }
  result?: { queued?: boolean; executionDeviceId?: string; executionDeviceName?: string }
}

export interface PendingReplySendInput {
  child: Pick<Ticket, 'id' | 'number'>
  text: string
  replyTo?: string
  send: (payload: ReturnType<typeof pendingReplyCommand>) => Promise<PendingReplySendResponse> | PendingReplySendResponse
  /** 设备 id → 用户自定义名称（与详情页既有 deviceNames 同源，不引用会被开源版剔除的跨设备块）。 */
  deviceNames?: Record<string, string>
}

export type PendingReplySendOutcome = { ok: true; notice: string } | { ok: false; error: string }

/**
 * 发送父任务卡片里的回复：沿用既有 ticket.reply（ticketId=子任务），区分成功 / queued / 失败。
 * 不做本地乐观清除、不回写子任务状态；卡片是否消失由下一次 state 决定。
 */
export async function sendPendingReply(input: PendingReplySendInput): Promise<PendingReplySendOutcome> {
  const text = input.text.trim()
  if (!text) return { ok: false, error: '请输入回复内容' }
  try {
    const response = await input.send(pendingReplyCommand(input.child, text, input.replyTo))
    if (!response.ok) return { ok: false, error: response.error?.message ?? '回复失败' }
    const queued = response.result
    if (queued?.queued) {
      return {
        ok: true,
        notice: `已排队，等待执行设备「${executionDeviceLabel(input.deviceNames, queued.executionDeviceId, queued.executionDeviceName)}」上线后送达并继续执行。`,
      }
    }
    return { ok: true, notice: '已发送，等待子任务处理…' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '回复失败' }
  }
}
