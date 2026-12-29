// #131 收件箱：只消费服务端已过滤的 canonical user 待办（recipient=user && status=pending），
// 行 = 标签 + 标题 + 需要你 + 恰好一个 action.label 主操作；不展示 detail / 来源 / 内部角色。
// 已读只清未读，不关闭事实；筛选 / 只看未读只切换视图，不改已读。
import { useEffect, useMemo, useRef, useState } from 'react'
import { command } from './api'
import {
  INBOX_FILTERS,
  INBOX_FILTER_LABEL,
  actionRoute,
  countByFilter,
  inInboxFilter,
  messageTypeLabel,
  relativeTime,
  sortUserTodos,
  todoTime,
  unreadCount,
  userTodosFrom,
  type InboxFilterKey,
  type UserMessageRecord,
} from './user-inbox'

function MarkReadButton({ disabled = false, onClick }: { disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      data-testid="mark-read"
      style={{ border: 0, background: 'transparent', color: 'var(--af-accent)', fontSize: 11.5, fontWeight: 500, cursor: disabled ? 'default' : 'pointer', padding: 0, minHeight: 26 }}
    >
      标为已读
    </button>
  )
}

export function InboxPanel({
  inbox,
  projectNames = {},
  onChanged,
  onOpenTicket,
  onOpenProject,
  onError,
  highlight,
  filter: filterProp,
  onFilterChange,
}: {
  /** 已经是 canonical user 待办（准入在 panel 收口；面板再 fail-closed 一次）。 */
  inbox: UserMessageRecord[]
  projectNames?: Record<string, string>
  onChanged: () => Promise<void>
  onOpenTicket: (ticketId: string, focus?: string) => void
  /** project target：main-settings → 重新登记当前会话为 main；其它 focus 打开项目设置区。 */
  onOpenProject?: (projectId: string, focus?: string) => void
  onError: (msg: string) => void
  highlight?: { id: string; seq: number } | null
  /** 受控筛选（父任务入口切到「待你回复」用）；不传则内部状态。 */
  filter?: InboxFilterKey
  onFilterChange?: (filter: InboxFilterKey) => void
}) {
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [ownFilter, setOwnFilter] = useState<InboxFilterKey>('all')
  const filter = filterProp ?? ownFilter
  const setFilter = (next: InboxFilterKey) => {
    if (onFilterChange) onFilterChange(next)
    else setOwnFilter(next)
  }
  const [notice, setNotice] = useState('')
  const listHeadingRef = useRef<HTMLDivElement>(null)
  const focusedRowRef = useRef<string | null>(null)
  const shownIdsRef = useRef<Set<string>>(new Set())
  const highlightId = highlight?.id
  const highlightRow = useMemo(() => inbox.find((e) => e.id === highlightId), [inbox, highlightId])

  // #16 open_inbox(event)：目标被筛选 / 只看未读挡住时切回全部，让高亮可见。
  useEffect(() => {
    if (!highlightId || !highlightRow) return
    if (unreadOnly && highlightRow.read) setUnreadOnly(false)
    if (filter !== 'all' && !inInboxFilter(highlightRow, filter)) setFilter('all')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlight?.seq, highlightId, highlightRow?.id])

  const scrolledHighlightSeqRef = useRef(-1)
  useEffect(() => {
    if (!highlightId) return
    if (scrolledHighlightSeqRef.current === highlight?.seq) return
    if (typeof document === 'undefined') return
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-alflow-event]')).find((node) => node.dataset.alflowEvent === highlightId)
    if (!row) return
    scrolledHighlightSeqRef.current = highlight?.seq ?? -1
    row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
  }, [highlight?.seq, highlightId, inbox, unreadOnly, filter])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 4000)
    return () => clearTimeout(timer)
  }, [notice])

  // 入口再 fail-closed 一次：绕过 panel 直接传进来的 legacy / 缺字段记录也不渲染。
  const todos = useMemo(
    () => userTodosFrom(inbox).filter((t) => actionRoute(t.action) !== null),
    [inbox],
  )
  const sorted = useMemo(() => sortUserTodos(todos), [todos])
  const counts = useMemo(() => countByFilter(sorted), [sorted])
  const total = sorted.length
  const unread = unreadCount(sorted)
  const visible = useMemo(
    () => sorted.filter((t) => inInboxFilter(t, filter) && (!unreadOnly || !t.read)),
    [sorted, filter, unreadOnly],
  )

  // 远端处理导致事实关闭：若焦点所在的行动作被移除，焦点迁到下一行主操作 / 列表标题并播报。
  useEffect(() => {
    const ids = new Set(visible.map((t) => t.id))
    const removed = [...shownIdsRef.current].filter((id) => !ids.has(id))
    shownIdsRef.current = ids
    if (!removed.length) return
    const focused = focusedRowRef.current
    if (!focused || !removed.includes(focused)) return
    focusedRowRef.current = null
    setNotice('1 件待办已处理，收件箱已更新')
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return
    const next = document.querySelector<HTMLElement>('[data-af-todo-action]')
    if (next) next.focus()
    else listHeadingRef.current?.focus()
  }, [visible])

  const clearFilterAndUnread = () => {
    setFilter('all')
    setUnreadOnly(false)
  }

  /** 只标已读；失败不阻塞打开，返回是否成功（用于提示未读未清）。 */
  const markRead = async (ids: string[]): Promise<boolean> => {
    if (!ids.length) return true
    const r = await command({ op: 'inbox.markRead', input: { ids } })
    if (!r.ok) {
      onError(r.error?.message ?? '标记失败，请重试')
      return false
    }
    await onChanged()
    return true
  }

  const markOneRead = async (ids: string[]) => {
    if (!ids.length) return
    const ok = await markRead(ids)
    if (ok) setNotice(ids.length > 1 ? `已标为已读 ${ids.length} 件，事项仍待你处理` : '已标为已读，仍待你处理')
  }

  const markAll = async () => {
    const ids = visible.filter((t) => !t.read).map((t) => t.id)
    if (!ids.length) return
    const ok = await markRead(ids)
    if (ok) setNotice(`已标为已读 ${ids.length} 件，事项仍待你处理`)
  }

  const openTitle = async (todo: UserMessageRecord) => {
    if (!todo.read) {
      const ok = await markRead([todo.id])
      if (!ok) setNotice(`未读未清；仍打开任务 #${todo.ticketNumber ?? ''}`.trim())
    }
    if (todo.ticketId) onOpenTicket(todo.ticketId)
  }

  const runAction = async (todo: UserMessageRecord) => {
    const route = actionRoute(todo.action)
    if (!route) return
    if (!todo.read) {
      const ok = await markRead([todo.id])
      if (!ok) setNotice('未读未清，已继续打开处理区')
    }
    if (route.kind === 'ticket') onOpenTicket(route.ticketId, route.focus)
    else if (route.kind === 'project') onOpenProject?.(route.projectId, route.focus)
    else if (typeof window !== 'undefined') window.open(route.url, '_blank', 'noopener,noreferrer')
  }

  const btnBase: React.CSSProperties = { border: 1, borderStyle: 'solid', borderColor: 'var(--af-border)', background: 'var(--af-surface)', color: 'var(--af-text)', borderRadius: 8, padding: '5px 10px', fontSize: 12, cursor: 'pointer' }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, height: '100%', minHeight: 0, fontSize: 12 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexShrink: 0 }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700, lineHeight: '25px' }}>收件箱</div>
          <div style={{ fontSize: 12, opacity: 0.6 }}>现在需要你处理的事</div>
        </div>
        {total > 0 && (
          <button
            type="button"
            data-testid="mark-all-read"
            disabled={unread === 0}
            onClick={() => void markAll()}
            title="只作用于当前筛选下未读的待办；不会关闭事项"
            style={{ border: 0, background: 'transparent', color: unread ? 'var(--af-accent)' : 'var(--af-text-2)', fontSize: 12, padding: '4px 2px', cursor: unread ? 'pointer' : 'default', opacity: unread ? 1 : 0.5 }}
          >
            全部标为已读
          </button>
        )}
      </div>

      <div role="group" aria-label="收件箱筛选" style={{ display: 'flex', flexWrap: 'wrap', gap: 4, flexShrink: 0 }}>
        {INBOX_FILTERS.map((f) => {
          const on = filter === f.key
          return (
            <button
              key={f.key}
              type="button"
              aria-pressed={on}
              data-testid={`inbox-filter-${f.key}`}
              onClick={() => setFilter(f.key)}
              style={{
                ...btnBase,
                borderColor: on ? 'var(--af-accent)' : 'var(--af-border-soft)',
                background: on ? 'var(--af-accent-soft)' : 'transparent',
                color: on ? 'var(--af-accent)' : 'var(--af-text-2)',
                fontWeight: on ? 600 : 400,
                padding: '3px 8px',
                fontSize: 11.5,
              }}
            >
              {f.label}
              <span style={{ opacity: 0.7, marginLeft: 3 }}>{counts[f.key]}</span>
            </button>
          )
        })}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
        <span aria-live="polite" data-testid="inbox-summary" style={{ opacity: 0.75 }}>
          {total} 件待处理 · {unread} 件未读
        </span>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 'auto', opacity: 0.8 }}>
          <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} />
          只看未读
        </label>
      </div>

      {notice && (
        <div role="status" aria-live="polite" style={{ color: 'var(--af-accent)', background: 'var(--af-accent-soft)', borderRadius: 6, padding: '4px 8px', flexShrink: 0 }}>
          {notice}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <div ref={listHeadingRef} tabIndex={-1} aria-label="收件箱列表" style={{ outline: 'none' }}>
          {total === 0 ? (
            <div data-testid="inbox-empty" style={{ opacity: 0.6, padding: 24, textAlign: 'center', lineHeight: 1.7 }}>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>现在没有需要你处理的事</div>
              <div>需要你决策、验收或确认时，会出现在这里。</div>
            </div>
          ) : visible.length === 0 ? (
            <div data-testid="inbox-filter-empty" style={{ opacity: 0.65, padding: 24, textAlign: 'center', lineHeight: 1.7 }}>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>
                {filter !== 'all' && !unreadOnly
                  ? `「${INBOX_FILTER_LABEL[filter]}」下暂无待办`
                  : unreadOnly && filter === 'all'
                    ? '没有未读待办'
                    : `「${INBOX_FILTER_LABEL[filter]}」下没有未读待办`}
              </div>
              <div>看看其他分类，或回到全部。</div>
              <button type="button" style={{ ...btnBase, marginTop: 10 }} onClick={clearFilterAndUnread}>
                查看全部
              </button>
            </div>
          ) : (
            visible.map((todo) => {
              const meta = messageTypeLabel(todo.messageType)
              const at = todoTime(todo)
              const route = actionRoute(todo.action)
              if (!route) return null
              const projectName = todo.projectId ? projectNames[todo.projectId] : undefined
              return (
                <article
                  key={todo.id}
                  data-alflow-event={todo.id}
                  data-testid="inbox-item"
                  data-message-type={todo.messageType}
                  data-read={todo.read ? 'true' : 'false'}
                  onFocus={() => { focusedRowRef.current = todo.id }}
                  style={{
                    border: `1px solid ${highlightId === todo.id ? 'var(--af-accent)' : 'var(--af-border)'}`,
                    borderRadius: 12,
                    padding: '12px 14px',
                    marginBottom: 10,
                    background: 'var(--af-bg)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0, fontSize: 11, opacity: 0.8 }}>
                    {!todo.read && (
                      <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--af-accent)', display: 'inline-block', flexShrink: 0 }} />
                    )}
                    {!todo.read && <span className="sr-only" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>未读</span>}
                    <span
                      data-testid="inbox-label"
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        height: 20,
                        display: 'inline-flex',
                        alignItems: 'center',
                        padding: '0 7px',
                        borderRadius: 6,
                        whiteSpace: 'nowrap',
                        color:
                          meta.tone === 'warn' ? 'var(--af-warn)'
                            : meta.tone === 'ok' ? 'var(--af-ok)'
                              : meta.tone === 'danger' ? 'var(--af-danger)'
                                : meta.tone === 'accent' ? 'var(--af-accent)'
                                  : 'var(--af-text-2)',
                        background: 'var(--af-surface-2)',
                      }}
                    >
                      {meta.label}
                    </span>
                    <span style={{ fontWeight: 500, fontVariantNumeric: 'tabular-nums' }} data-testid="inbox-ticket">
                      {todo.ticketNumber !== undefined ? `#${todo.ticketNumber}` : projectName ?? ''}
                    </span>
                    <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()} style={{ fontWeight: 500 }} data-testid="inbox-time">
                      {relativeTime(at)}
                    </time>
                    <span style={{ marginLeft: 'auto' }}>
                      {todo.read ? (
                        <span style={{ fontSize: 11, fontWeight: 400, opacity: 0.65 }}>已读</span>
                      ) : (
                        <MarkReadButton onClick={() => void markOneRead([todo.id])} />
                      )}
                    </span>
                  </div>

                  {todo.ticketId ? (
                    <button
                      type="button"
                      data-testid="inbox-title"
                      title={todo.title}
                      onClick={() => void openTitle(todo)}
                      style={{
                        border: 0,
                        background: 'transparent',
                        padding: 0,
                        textAlign: 'left',
                        color: 'var(--af-text)',
                        fontSize: 14,
                        lineHeight: '20px',
                        fontWeight: todo.read ? 500 : 600,
                        cursor: 'pointer',
                        display: '-webkit-box',
                        WebkitBoxOrient: 'vertical',
                        WebkitLineClamp: 2,
                        overflow: 'hidden',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {todo.title}
                    </button>
                  ) : (
                    <div style={{ fontSize: 14, lineHeight: '20px', fontWeight: todo.read ? 500 : 600, overflowWrap: 'anywhere', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }} title={todo.title}>
                      {todo.title}
                    </div>
                  )}

                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 13, lineHeight: '19px', fontWeight: 500, minWidth: 0 }}>
                    <span style={{ fontSize: 11, fontWeight: 600, height: 17, lineHeight: '17px', padding: '0 5px', borderRadius: 5, background: 'var(--af-accent-soft)', color: 'var(--af-accent)', flexShrink: 0 }}>需要你</span>
                    <span data-testid="inbox-what" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{todo.whatUserMustDo}</span>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      data-testid="inbox-action"
                      data-af-todo-action={todo.id}
                      aria-label={`${todo.action.label}：${todo.title}`}
                      onClick={() => void runAction(todo)}
                      style={{
                        border: 0,
                        background: 'var(--af-accent)',
                        color: '#fff',
                        borderRadius: 8,
                        padding: '7px 14px',
                        height: 32,
                        fontSize: 12.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {todo.action.label}
                    </button>
                  </div>
                </article>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
