// #131 用户侧统一消息消费模型（纯函数；工作台客户端与 host stop-status 共用）。
//
// 这里只做两件事：
// 1) 按 #130 冻结契约校验「服务端已经按 recipient 过滤后的 user 待办」必填字段是否齐全（fail-closed）；
// 2) 归一化成渠道可直接渲染的记录。
// 这不是第二套「给不给用户」的判断：不看 legacy type/kind/actor，不解释 factKey/resolveCondition/source。

export type InboxRecipient = 'user' | 'main' | 'log'
export type InboxMessageStatus = 'pending' | 'resolved' | 'expired' | 'withdrawn'

export interface InboxActionTarget {
  surface: 'ticket' | 'project' | 'external'
  ticketId?: string
  projectId?: string
  focus?: string
  url?: string
}

export interface InboxAction {
  kind?: string
  label: string
  target: InboxActionTarget
}

/** #131 消费的 canonical 字段（字段命名以 #130 冻结契约 §4.1 为准）。 */
export interface UserMessageRecord {
  id: string
  messageType: string
  recipient: InboxRecipient
  status: InboxMessageStatus
  read: boolean
  title: string
  detail?: string
  whatUserMustDo: string
  action: InboxAction
  ticketId?: string
  ticketNumber?: number
  projectId?: string
  createdAt: number
  updatedAt: number
  revision: number
  /** 旧字段原样保留给过程记录，但准入/展示不使用。 */
  type?: string
  kind?: string
  actor?: string
  nodeId?: string
  [key: string]: unknown
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function validTarget(target: unknown): target is InboxActionTarget {
  if (!isObject(target)) return false
  if (target.surface === 'ticket') return nonEmptyString(target.ticketId) && nonEmptyString(target.focus)
  if (target.surface === 'project') return nonEmptyString(target.projectId) && nonEmptyString(target.focus)
  if (target.surface === 'external') return safeExternalUrl(target.url)
  return false
}

/** 外部动作只允许 http(s)：避免把 javascript: 等协议当成主操作打开。 */
export function safeExternalUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url.trim()) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 统一准入（PRD §4.4）：只有 recipient=user && status=pending 且 title / whatUserMustDo /
 * action.label / action.target 齐全的记录才可渲染。read=true 的 user pending 仍然渲染（只不算未读）。
 * 资格判断不读 legacy type/kind/actor/agent_message.kind。
 */
export function isRenderableUserTodo(m: unknown): m is UserMessageRecord {
  if (!isObject(m)) return false
  if (m.recipient !== 'user' || m.status !== 'pending') return false
  if (!nonEmptyString(m.id) || !nonEmptyString(m.messageType) || !nonEmptyString(m.title)) return false
  if (!nonEmptyString(m.whatUserMustDo)) return false
  if (!isObject(m.action)) return false
  if (!nonEmptyString(m.action.label) || !validTarget(m.action.target)) return false
  return true
}

/** 返回可渲染记录，否则 null（缺字段 / 非 user / 非 pending 一律 fail-closed）。 */
export function toUserTodo(m: unknown): UserMessageRecord | null {
  if (!isRenderableUserTodo(m)) return null
  const createdAt = typeof m.createdAt === 'number' ? m.createdAt : 0
  const updatedAt = typeof m.updatedAt === 'number' ? m.updatedAt : createdAt
  const revision = typeof m.revision === 'number' ? m.revision : 0
  const action = m.action
  const target: InboxActionTarget = {
    surface: action.target.surface,
    ...(action.target.ticketId ? { ticketId: action.target.ticketId } : {}),
    ...(action.target.projectId ? { projectId: action.target.projectId } : {}),
    ...(action.target.focus ? { focus: action.target.focus } : {}),
    ...(action.target.url ? { url: action.target.url } : {}),
  }
  const normalizedAction: InboxAction = { label: action.label, target }
  if (typeof action.kind === 'string') normalizedAction.kind = action.kind
  return {
    ...m,
    id: m.id,
    messageType: m.messageType,
    recipient: 'user',
    status: 'pending',
    read: m.read === true,
    title: m.title,
    whatUserMustDo: m.whatUserMustDo,
    action: normalizedAction,
    createdAt,
    updatedAt,
    revision,
  }
}

/** 过滤出当前服务端已给的用户待办；非 user / 非 pending / 缺字段全部丢弃。 */
export function userTodosFrom(events: readonly unknown[] | undefined | null): UserMessageRecord[] {
  const out: UserMessageRecord[] = []
  for (const e of events ?? []) {
    const todo = toUserTodo(e)
    if (todo) out.push(todo)
  }
  return out
}

/** 同一事实只保留 revision 最大的一条（乱序保护）；同 revision 保留先出现的。 */
export function dedupeUserTodos(todos: readonly UserMessageRecord[]): UserMessageRecord[] {
  const map = new Map<string, UserMessageRecord>()
  for (const t of todos) {
    const cur = map.get(t.id)
    if (!cur || t.revision > cur.revision) map.set(t.id, t)
  }
  return [...map.values()]
}
