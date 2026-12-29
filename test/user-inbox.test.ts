// #131 用户侧收件箱模型（纯函数 + SSR 行渲染）：
// 准入 fail-closed / 不读 legacy / 五域筛选 / 未读只基于 read / 已读不关闭 / 主操作路由 / 父任务待回复计数。
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { InboxPanel } from '../client/inbox'
import {
  INBOX_FILTERS,
  actionRoute,
  countByFilter,
  dedupeUserTodos,
  filterOf,
  h5UrlForAction,
  h5UrlForRoute,
  inInboxFilter,
  isActionFocus,
  messageTypeLabel,
  pendingUserQuestions,
  safeExternalUrl,
  sortUserTodos,
  toUserTodo,
  todoTime,
  unreadCount,
  userTodosFrom,
  userTodoBadgeForTicket,
} from '../client/user-inbox'
import { INVALID_MESSAGES, LIFECYCLE, NON_USER_MESSAGES, USER_TODOS, type FixtureMessage } from './fixtures/user-messages'

const noop = async () => {}
const panelHtml = (inbox: unknown[], projectNames: Record<string, string> = {}) =>
  renderToStaticMarkup(
    createElement(InboxPanel, {
      inbox: inbox as never,
      projectNames,
      onChanged: noop,
      onOpenTicket: () => {},
      onError: () => {},
      highlight: null,
    }),
  )

describe('#131 canonical 准入（fail-closed）', () => {
  it('合法 user pending 全部可渲染；旧字段不参与资格判断', () => {
    const todos = userTodosFrom(USER_TODOS)
    expect(todos.map((t) => t.id)).toEqual(USER_TODOS.map((t) => t.id))
    // 未知但合法的 user messageType 保留并显示通用标签
    expect(todos.some((t) => t.messageType === 'user.unknown_future')).toBe(false)
  })

  it('main / log / resolved / expired / withdrawn 一律不渲染', () => {
    expect(userTodosFrom(NON_USER_MESSAGES)).toEqual([])
    expect(userTodosFrom(LIFECYCLE.filter((m) => m.status !== 'pending'))).toEqual([])
    expect(userTodosFrom(LIFECYCLE.filter((m) => m.id === 'life-1'))).toHaveLength(2) // 两条 pending 版本，后面 dedupe
  })

  it('缺必填字段 / 只有 legacy type / 非法 target 不渲染（不读 type/kind/actor）', () => {
    const ids = userTodosFrom(INVALID_MESSAGES).map((t) => t.id)
    expect(ids).toEqual(['unknown-type'])
    for (const bad of INVALID_MESSAGES.filter((m) => m.id !== 'unknown-type')) expect(toUserTodo(bad)).toBeNull()
  })

  it('只改 view 字段（read=true）仍是 pending 可渲染；非法 external 协议拒绝', () => {
    const readTodo = toUserTodo(USER_TODOS.find((m) => m.id === 'u-read'))
    expect(readTodo).not.toBeNull()
    expect(readTodo!.read).toBe(true)
    expect(safeExternalUrl('javascript:alert(1)')).toBe(false)
    expect(safeExternalUrl('https://example.com/x')).toBe(true)
    expect(toUserTodo({ ...USER_TODOS[0], action: { label: 'x', target: { surface: 'external', url: 'javascript:alert(1)' } } })).toBeNull()
  })
})

describe('#131 展示标签与筛选域（父票 UI §10.3）', () => {
  it('各 user 类型标签稳定；未知类型用通用标签不猜动作', () => {
    expect(messageTypeLabel('user.acceptance').label).toBe('待你验收')
    expect(messageTypeLabel('user.release_approval').label).toBe('待你审批')
    expect(messageTypeLabel('user.release_result').label).toBe('发布结果')
    expect(messageTypeLabel('user.question').label).toBe('待你回复')
    expect(messageTypeLabel('user.confirm').label).toBe('待你确认')
    expect(messageTypeLabel('user.main_permission_lost').label).toBe('权限提醒')
    expect(messageTypeLabel('user.brand_new').label).toBe('需要你处理')
  })

  it('五域筛选映射；权限提醒只出现在全部', () => {
    expect(INBOX_FILTERS.map((f) => f.key)).toEqual(['all', 'reply', 'acceptance', 'confirm', 'release'])
    expect(filterOf('user.question')).toBe('reply')
    expect(filterOf('user.acceptance')).toBe('acceptance')
    expect(filterOf('user.release_approval')).toBe('acceptance')
    expect(filterOf('user.review')).toBe('confirm')
    expect(filterOf('user.confirm')).toBe('confirm')
    expect(filterOf('user.effect_confirm')).toBe('confirm')
    expect(filterOf('user.release_result')).toBe('release')
    expect(filterOf('user.main_permission_lost')).toBeNull()
    expect(filterOf('user.brand_new')).toBeNull()
    const todos = userTodosFrom(USER_TODOS)
    expect(countByFilter(todos)).toEqual({ all: 10, reply: 2, acceptance: 3, confirm: 3, release: 1 })
    expect(inInboxFilter(todos.find((t) => t.messageType === 'user.main_permission_lost')!, 'all')).toBe(true)
    expect(inInboxFilter(todos.find((t) => t.messageType === 'user.main_permission_lost')!, 'reply')).toBe(false)
  })

  it('未读只统计 read=false 的 pending；已读仍计入待办数', () => {
    const todos = userTodosFrom(USER_TODOS)
    expect(todos).toHaveLength(10)
    expect(unreadCount(todos)).toBe(9)
  })

  it('排序按 updatedAt 倒序，同事实新 revision 覆盖旧值并置顶', () => {
    const deduped = dedupeUserTodos(userTodosFrom(LIFECYCLE)).filter((t) => t.status === 'pending')
    expect(deduped.map((t) => t.id)).toEqual(['life-1'])
    expect(deduped[0]!.title).toBe('验收 v2（内容更新）')
    const newer = { ...deduped[0]!, id: 'newer', updatedAt: todoTime(deduped[0]!) + 1000 }
    expect(sortUserTodos([deduped[0]!, newer]).map((t) => t.id)).toEqual(['newer', 'life-1'])
  })
})

describe('#131 主操作路由（action.label 原样、target 不猜测）', () => {
  it('ticket / project / external 三类目标映射到 focus 深链', () => {
    const todos = userTodosFrom(USER_TODOS)
    const byId = new Map(todos.map((t) => [t.id, t]))
    expect(actionRoute(byId.get('u-acceptance')!.action)).toEqual({ kind: 'ticket', ticketId: 't-1', focus: 'acceptance' })
    expect(h5UrlForAction(byId.get('u-acceptance')!.action)).toBe('/m/t/t-1?focus=acceptance')
    expect(h5UrlForAction(byId.get('u-main-permission-lost')!.action)).toBe('/m/settings?focus=main-settings')
    expect(actionRoute(byId.get('u-external')!.action)).toEqual({ kind: 'external', url: 'https://example.com/acceptance' })
    expect(h5UrlForAction(byId.get('u-external')!.action)).toBe('https://example.com/acceptance')
    expect(h5UrlForRoute({ kind: 'ticket', ticketId: 'a b', focus: 'confirm' }, 'https://h5.example')).toBe('https://h5.example/m/t/a%20b?focus=confirm')
  })

  it('缺少/非法 target 返回 null；focus 白名单与动作标签不被改写', () => {
    expect(actionRoute(undefined)).toBeNull()
    expect(actionRoute({ label: 'x', target: { surface: 'ticket' } as never })).toBeNull()
    expect(isActionFocus('confirm')).toBe(true)
    expect(isActionFocus('reply')).toBe(true)
    expect(isActionFocus('main-settings')).toBe(false)
    const labels = userTodosFrom(USER_TODOS).map((t) => t.action.label)
    expect(labels).not.toContain('查看详情')
    expect(labels).not.toContain('查看')
  })
})

describe('#131 父任务「待你回复」单条入口计数', () => {
  const tickets = [
    { id: 't-1', parentId: 'parent' },
    { id: 't-2', parentId: 'parent' },
    { id: 't-3', parentId: 'other' },
    { id: 'parent' },
  ]
  it('只数子任务的 user pending user.question，按事实 id 去重；main-only/已关闭/子树外不计', () => {
    const raw = [
      ...USER_TODOS,
      { ...(USER_TODOS[0] as FixtureMessage), id: 'q-dup', messageType: 'user.question', ticketId: 't-1' },
      { ...(USER_TODOS[0] as FixtureMessage), id: 'q-dup', messageType: 'user.question', ticketId: 't-1', revision: 2 },
      { ...(USER_TODOS[0] as FixtureMessage), id: 'q-other', messageType: 'user.question', ticketId: 't-3' },
      { ...(USER_TODOS[0] as FixtureMessage), id: 'q-parent', messageType: 'user.question', ticketId: 'parent' },
      { ...(USER_TODOS[0] as FixtureMessage), id: 'q-resolved', messageType: 'user.question', ticketId: 't-2', status: 'resolved' },
      { ...(USER_TODOS[0] as FixtureMessage), id: 'q-non-user', messageType: 'user.question', ticketId: 't-2', recipient: 'main', whatUserMustDo: undefined, action: undefined },
      { ...(USER_TODOS[0] as FixtureMessage), id: 'q-closed-but-missing-status', messageType: 'user.question', ticketId: 't-2', status: 'expired' },
    ]
    const todos = userTodosFrom(raw)
    const pending = pendingUserQuestions('parent', tickets, todos)
    expect(pending.map((t) => t.id).sort()).toEqual(['q-dup', 'u-question', 'u-read'])
    expect(new Set(pending.map((t) => t.id)).size).toBe(pending.length)
  })

  it('无父任务/无子任务/全部 main-only 时返回空（不渲染 DOM）', () => {
    const mainOnly = userTodosFrom(NON_USER_MESSAGES)
    expect(pendingUserQuestions('parent', tickets, mainOnly)).toEqual([])
    expect(pendingUserQuestions('nope', tickets, userTodosFrom(USER_TODOS))).toEqual([])
  })
})

describe('#131 详情徽标只由用户事实推导', () => {
  it('有用户待办时给出对应标签；没有则返回 undefined（保持原有非用户状态）', () => {
    const todos = userTodosFrom(USER_TODOS)
    expect(userTodoBadgeForTicket(todos, 't-1')?.label).toBe('待你验收')
    expect(userTodoBadgeForTicket(todos, 'no-such-ticket')).toBeUndefined()
    expect(userTodoBadgeForTicket(userTodosFrom(NON_USER_MESSAGES), 't-1')).toBeUndefined()
  })
})

describe('#131 收件箱行渲染（SSR）', () => {
  it('行 = 标签 + 标题 + 需要你 + 恰好一个主操作；不展示 detail / 来源 / 已读内部状态', () => {
    const html = panelHtml(USER_TODOS, { 'p-1': '用户消息治理项目' })
    expect(html).toContain('data-testid="inbox-item"')
    // 10 条合法 user 待办（含已读那条）
    expect(html.match(/data-testid="inbox-item"/g)).toHaveLength(10)
    expect(html.match(/data-testid="inbox-action"/g)).toHaveLength(10)
    expect(html).toContain('去验收')
    expect(html).toContain('验收：消息治理用户侧收敛')
    expect(html).toContain('查看交付物并决定通过或打回')
    expect(html).toContain('10 件待处理 · 9 件未读')
    // 列表行不出现 detail 正文、来源、legacy 类型标签
    expect(html).not.toContain('不应出现在列表行里')
    expect(html).not.toContain('来自 main')
    expect(html).not.toContain('来自 product_manager')
    expect(html).not.toContain('Agent 留言')
    expect(html).not.toContain('测试环境就绪')
    expect(html).not.toContain('磁盘水位')
    // 主操作文案原样，不以「查看详情」替代
    expect(html).not.toContain('查看详情')
    // 未读点 / 已读状态：已读那条仍渲染但不计未读
    expect(html).toContain('aria-label="去验收：验收：消息治理用户侧收敛"')
    // 任务标题是次级入口；已读行不显示「标为已读」按钮，显示「已读」
    expect(html.match(/data-testid="mark-read"/g)).toHaveLength(9)
    expect(html).toContain('>已读<')
  })

  it('无待办渲染空态；非用户/缺字段记录不进入 DOM', () => {
    const empty = panelHtml([])
    expect(empty).toContain('现在没有需要你处理的事')
    expect(empty).not.toContain('data-testid="inbox-item"')
    const badOnly = INVALID_MESSAGES.filter((m) => m.id !== 'unknown-type')
    const dirty = panelHtml([...NON_USER_MESSAGES, ...badOnly])
    expect(dirty).not.toContain('data-testid="inbox-item"')
    expect(dirty).not.toContain('环境就绪')
    expect(dirty).not.toContain('来自 main')
    expect(dirty).not.toContain('Agent 留言')
    // 未知但合法的 user messageType：通用标签 + 原 action.label，不崩溃
    const unknown = panelHtml(INVALID_MESSAGES)
    expect(unknown.match(/data-testid="inbox-item"/g)).toHaveLength(1)
    expect(unknown).toContain('需要你处理')
    expect(unknown).toContain('去处理')
  })

  it('项目级消息无 ticketId 时不渲染标题按钮，但保留主操作', () => {
    const html = panelHtml([USER_TODOS.find((t) => t.id === 'u-main-permission-lost')!], { 'p-1': '用户消息治理项目' })
    expect(html).toContain('查看 main 设置')
    expect(html).toContain('用户消息治理项目')
    expect(html).not.toContain('data-testid="inbox-title"')
  })
})
