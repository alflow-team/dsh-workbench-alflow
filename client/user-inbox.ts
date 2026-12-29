// #131 用户侧消息：渠道展示映射（标签 / 筛选域 / 路由）——纯函数，工作台收件箱、详情、看板共用。
// 准入判断在 src/domain/user-message.ts（recipient=user && status=pending + 必填字段），
// 这里只做「展示映射」，不复制收件人规则、不读 legacy type/kind。
import {
  dedupeUserTodos,
  toUserTodo,
  userTodosFrom,
  type InboxAction,
  type InboxActionTarget,
  type UserMessageRecord,
} from '../src/domain/user-message'

export type { UserMessageRecord, InboxAction, InboxActionTarget }
export { toUserTodo, userTodosFrom, dedupeUserTodos }

/**
 * #131 审查 r2 N9：处理区的「已确认 / 报错」状态键 = 事实 id + 消息 revision。
 * 同一事实重开（#130 reopen：revision+1）后键不同，旧确认不残留、重新可操作。
 */
export function confirmFactKey(id: string, revision?: number): string {
  return typeof revision === 'number' ? `${id}:${revision}` : id
}

export type ConfirmReplyOutcome = { ok: true; text: string } | { ok: false; text: string }

/**
 * #131 审查 r2 N8：user.confirm 的确认 / 需要调整提交。
 * - 调整原因必填（空原因不发送，就地报错）；
 * - 命令返回 !ok 或直接抛异常都转成就地报错文案（不吞错）；
 * - 失败时不返回成功结果，调用方保留 confirmReason / 展开态，用户可修正后重试。
 */
export async function runConfirmReply(
  kind: 'confirm' | 'adjust',
  reason: string,
  send: (text: string) => Promise<{ ok: boolean; error?: { message?: string } }>,
): Promise<ConfirmReplyOutcome> {
  const text = kind === 'confirm' ? '确认，按此继续' : reason.trim()
  if (kind === 'adjust' && !text) return { ok: false, text: '请写明需要调整什么' }
  try {
    const r = await send(text)
    if (!r.ok) return { ok: false, text: `没有提交成功，请检查网络后重试${r.error?.message ? `（${r.error.message}）` : ''}` }
    return { ok: true, text }
  } catch (e) {
    return { ok: false, text: `没有提交成功，请检查网络后重试${e instanceof Error && e.message ? `（${e.message}）` : ''}` }
  }
}

export type InboxFilterKey = 'all' | 'reply' | 'acceptance' | 'confirm' | 'release'
export type MessageTone = 'accent' | 'warn' | 'ok' | 'danger' | 'neutral'

export const INBOX_FILTERS: ReadonlyArray<{ key: InboxFilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'reply', label: '待你回复' },
  { key: 'acceptance', label: '待你验收审批' },
  { key: 'confirm', label: '待你确认' },
  { key: 'release', label: '发布结果' },
]

export const INBOX_FILTER_LABEL: Record<InboxFilterKey, string> = {
  all: '全部',
  reply: '待你回复',
  acceptance: '待你验收审批',
  confirm: '待你确认',
  release: '发布结果',
}

const MESSAGE_LABEL: Record<string, { label: string; tone: MessageTone }> = {
  'user.question': { label: '待你回复', tone: 'accent' },
  'user.acceptance': { label: '待你验收', tone: 'warn' },
  'user.release_approval': { label: '待你审批', tone: 'warn' },
  'user.release_result': { label: '发布结果', tone: 'ok' },
  'user.review': { label: '待你确认', tone: 'accent' },
  'user.confirm': { label: '待你确认', tone: 'accent' },
  'user.effect_confirm': { label: '待你确认', tone: 'accent' },
  'user.main_permission_lost': { label: '权限提醒', tone: 'danger' },
  'user.blocking_failure': { label: '需要你处理', tone: 'danger' },
}

/** 父票 UI 规范 §10.3 的标签；未知但合法的 user messageType 用通用标签。 */
export function messageTypeLabel(messageType: string): { label: string; tone: MessageTone } {
  return MESSAGE_LABEL[messageType] ?? { label: '需要你处理', tone: 'neutral' }
}

/** 五域筛选：权限提醒 / 未知类型只出现在「全部」（PRD §4.4 / UI B-2）。 */
export function filterOf(messageType: string): Exclude<InboxFilterKey, 'all'> | null {
  if (messageType === 'user.question') return 'reply'
  if (messageType === 'user.acceptance' || messageType === 'user.release_approval') return 'acceptance'
  if (messageType === 'user.review' || messageType === 'user.confirm' || messageType === 'user.effect_confirm') return 'confirm'
  if (messageType === 'user.release_result') return 'release'
  return null
}

export function inInboxFilter(todo: UserMessageRecord, filter: InboxFilterKey): boolean {
  if (filter === 'all') return true
  return filterOf(todo.messageType) === filter
}

/** 各筛选域的待办数（pending 全部，含已读）：与 UI B-3 一致。 */
export function countByFilter(todos: readonly UserMessageRecord[]): Record<InboxFilterKey, number> {
  const counts: Record<InboxFilterKey, number> = { all: 0, reply: 0, acceptance: 0, confirm: 0, release: 0 }
  for (const t of todos) {
    counts.all += 1
    const f = filterOf(t.messageType)
    if (f) counts[f] += 1
  }
  return counts
}

export function unreadCount(todos: readonly UserMessageRecord[]): number {
  let n = 0
  for (const t of todos) if (!t.read) n += 1
  return n
}

export function todoTime(todo: Pick<UserMessageRecord, 'createdAt' | 'updatedAt'>): number {
  return todo.updatedAt || todo.createdAt || 0
}

/** 列表排序：updatedAt（缺省 createdAt）倒序；同一事实更新后自然置顶。 */
export function sortUserTodos(todos: readonly UserMessageRecord[]): UserMessageRecord[] {
  return [...todos].sort((a, b) => todoTime(b) - todoTime(a) || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

/** 相对时间（悬停 title / <time> 仍给绝对时间）。 */
export function relativeTime(at: number, now: number = Date.now()): string {
  if (!at || !Number.isFinite(at)) return ''
  const diff = now - at
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return new Date(at).toLocaleDateString()
}

export function sameTodoSet(a: readonly UserMessageRecord[], b: readonly UserMessageRecord[]): boolean {
  if (a.length !== b.length) return false
  const map = new Map(a.map((t) => [t.id, t]))
  for (const t of b) {
    const prev = map.get(t.id)
    if (!prev || prev.revision !== t.revision || prev.read !== t.read || prev.status !== t.status) return false
  }
  return true
}

// ───────────── 路由（工作台 / H5 深链共用） ─────────────

export type ActionFocus = 'reply' | 'acceptance' | 'release-approval' | 'effect-confirm' | 'deliverable' | 'release-record' | 'confirm'

export const ACTION_FOCUSES: readonly ActionFocus[] = [
  'reply', 'acceptance', 'release-approval', 'effect-confirm', 'deliverable', 'release-record', 'confirm',
]

export function isActionFocus(focus: string | undefined): focus is ActionFocus {
  return !!focus && (ACTION_FOCUSES as readonly string[]).includes(focus)
}

export type InboxRoute =
  | { kind: 'ticket'; ticketId: string; focus?: string }
  | { kind: 'project'; projectId: string; focus?: string }
  | { kind: 'external'; url: string }

/** action.target → 渠道导航；target 不合法返回 null（fail-closed，不猜测）。 */
export function actionRoute(action: InboxAction | undefined | null): InboxRoute | null {
  const target = action?.target
  if (!target || typeof target !== 'object') return null
  if (target.surface === 'ticket' && typeof target.ticketId === 'string' && target.ticketId) {
    return { kind: 'ticket', ticketId: target.ticketId, ...(typeof target.focus === 'string' && target.focus ? { focus: target.focus } : {}) }
  }
  if (target.surface === 'project' && typeof target.projectId === 'string' && target.projectId) {
    return { kind: 'project', projectId: target.projectId, ...(typeof target.focus === 'string' && target.focus ? { focus: target.focus } : {}) }
  }
  if (target.surface === 'external' && safeExternalUrl(target.url)) return { kind: 'external', url: target.url as string }
  return null
}

/** 只允许 http(s) 外部链接，避免 javascript: 等协议被注入。 */
export function safeExternalUrl(url: string | undefined): boolean {
  if (typeof url !== 'string' || !url.trim()) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** H5 深链（工作台 / 跨渠道测试共用同一段拼装规则）。 */
export function h5UrlForRoute(route: InboxRoute, base = ''): string {
  const prefix = base.replace(/\/+$/, '')
  if (route.kind === 'ticket') {
    const q = route.focus ? `?focus=${encodeURIComponent(route.focus)}` : ''
    return `${prefix}/m/t/${encodeURIComponent(route.ticketId)}${q}`
  }
  if (route.kind === 'project') {
    const q = route.focus ? `?focus=${encodeURIComponent(route.focus)}` : ''
    return `${prefix}/m/settings${q}`
  }
  return route.url
}

/** 工作台收件箱主操作 → 内部路由（不先停在详情顶部）。 */
export function h5UrlForAction(action: InboxAction | undefined | null, base = ''): string | null {
  const route = actionRoute(action)
  return route ? h5UrlForRoute(route, base) : null
}

/** 详情 focus 高亮时长（UI §12：1.6s）。 */
export const FOCUS_HIGHLIGHT_MS = 1600

// ───────────── 父任务「待你回复」收敛（#106 发现能力保留） ─────────────

/** 子任务里仍是 pending 的 user.question（按事实 id 去重）。main-only / 历史 / 已关闭不计。 */
export function pendingUserQuestions(
  parentId: string,
  tickets: ReadonlyArray<{ id: string; parentId?: string; archived?: boolean }>,
  todos: readonly UserMessageRecord[],
): UserMessageRecord[] {
  const childIds = new Set(tickets.filter((t) => t.parentId === parentId && !t.archived).map((t) => t.id))
  if (childIds.size === 0) return []
  const seen = new Set<string>()
  const out: UserMessageRecord[] = []
  for (const t of dedupeUserTodos(todos)) {
    if (t.messageType !== 'user.question' || t.status !== 'pending') continue
    if (!t.ticketId || !childIds.has(t.ticketId)) continue
    if (seen.has(t.id)) continue
    seen.add(t.id)
    out.push(t)
  }
  return out
}

/** 某票自己的待办（工作台详情处理区 / stop-status 用）。 */
export function todosForTicket(todos: readonly UserMessageRecord[], ticketId: string): UserMessageRecord[] {
  return todos.filter((t) => t.ticketId === ticketId)
}

/** 详情状态文案：有用户待办时显示对应标签，否则返回 undefined（保持原有非用户状态徽标）。 */
export function userTodoBadgeForTicket(todos: readonly UserMessageRecord[], ticketId: string): { label: string; detail: string; todo: UserMessageRecord } | undefined {
  const list = todosForTicket(todos, ticketId)
  if (!list.length) return undefined
  const priority = (t: UserMessageRecord) => {
    const order = ['user.acceptance', 'user.release_approval', 'user.release_result', 'user.question', 'user.effect_confirm', 'user.confirm', 'user.review']
    const i = order.indexOf(t.messageType)
    return i < 0 ? order.length : i
  }
  const todo = [...list].sort((a, b) => priority(a) - priority(b) || todoTime(b) - todoTime(a))[0]!
  return { label: messageTypeLabel(todo.messageType).label, detail: todo.whatUserMustDo, todo }
}
