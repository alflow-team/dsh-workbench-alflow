// 收件箱：需用户处理的事件 + agent 留言（M30）。只读 + 标记已读 + 跳转任务 / 项目；不改任务状态。
// M31：删掉「立即巡检 / 每 60s」——停滞提醒通道已移除，收件箱只剩需要人动作或需要知道进展的事件。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { InboxEvent } from '../src/domain/types'
import { command } from './api'
import { agentMessageKindLabel, inboxSourceLabel, inboxTypeLabel } from './inbox-labels'

export function InboxPanel({
  inbox,
  projectNames = {},
  onChanged,
  onOpenTicket,
  onOpenProject,
  onError,
  highlight,
}: {
  inbox: InboxEvent[]
  /** projectId → 项目名，项目级事件（disk_usage / main_changed）用。 */
  projectNames?: Record<string, string>
  onChanged: () => Promise<void>
  onOpenTicket: (ticketId: string) => void
  /** 项目级事件的去向：打开该项目的环境面板（占用 / 清理入口在那里）。 */
  onOpenProject?: (projectId: string) => void
  onError: (msg: string) => void
  /** #16 open_inbox(event)：定位并高亮该事件 2s。 */
  highlight?: { id: string; seq: number } | null
}) {
  const [unreadOnly, setUnreadOnly] = useState(true)
  const highlightId = highlight?.id
  // #16 复审 F9：目标事件已读而被「只看未读」过滤时，本次自动切到全部，让高亮可见。
  useEffect(() => {
    if (!highlightId) return
    const target = inbox.find((e) => e.id === highlightId)
    if (target?.read && unreadOnly) setUnreadOnly(false)
  }, [highlight?.seq, highlightId, inbox, unreadOnly])
  const scrolledHighlightSeqRef = useRef(-1)
  // 行可能还没渲染（列表加载中 / 刚切 unreadOnly）→ inbox 或过滤变化后重试，找到后同一 seq 只滚一次。
  useEffect(() => {
    if (!highlightId) return
    if (scrolledHighlightSeqRef.current === highlight?.seq) return
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-alflow-event]'))
      .find((node) => node.dataset.alflowEvent === highlightId)
    if (!row) return
    scrolledHighlightSeqRef.current = highlight?.seq ?? -1
    row.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [highlight?.seq, highlightId, inbox, unreadOnly])
  const shown = useMemo(
    () => [...inbox].sort((a, b) => b.createdAt - a.createdAt).filter((e) => !unreadOnly || !e.read),
    [inbox, unreadOnly],
  )
  const btn: React.CSSProperties = { padding: '4px 10px', fontSize: 12 }

  const markRead = async (ids?: string[]) => {
    const r = await command({ op: 'inbox.markRead', input: ids ? { ids } : { ids: 'all' } })
    if (!r.ok) onError(r.error?.message ?? '标记失败')
    await onChanged()
  }
  const open = async (e: InboxEvent) => {
    await markRead([e.id])
    if (e.ticketId) onOpenTicket(e.ticketId)
    else if (e.projectId) onOpenProject?.(e.projectId)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, height: '100%', minHeight: 0, fontSize: 12 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} />
          只看未读
        </label>
        <span style={{ opacity: 0.6 }}>
          {shown.length} 条{unreadOnly ? '未读' : ''}
        </span>
        <button style={btn} disabled={!inbox.some((e) => !e.read)} onClick={() => void markRead()}>
          全部已读
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {shown.length === 0 && <div style={{ opacity: 0.45, padding: 20, textAlign: 'center' }}>没有提醒</div>}
        {shown.map((e) => {
          const isMessage = e.type === 'agent_message'
          const kindLabel = agentMessageKindLabel(e.kind)
          return (
          <div
            key={e.id}
            data-alflow-event={e.id}
            style={{
              outline: highlightId === e.id ? '2px solid var(--af-accent)' : undefined,
              border: '1px solid var(--af-border)',
              borderLeft: `3px solid ${
                e.read
                  ? 'var(--af-border)'
                  : e.type === 'task_timeout'
                    ? 'var(--af-danger)'
                    : e.type === 'disk_usage' || e.type === 'main_changed' || isMessage
                      ? 'var(--af-accent)'
                      : 'var(--af-warn)'
              }`,
              borderRadius: 4,
              padding: 8,
              marginBottom: 6,
              opacity: e.read ? 0.6 : 1,
              display: 'flex',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div>
                <span style={{ fontWeight: 600 }}>{inboxTypeLabel(e)}</span>{' '}
                {isMessage && kindLabel && (
                  <span
                    style={{
                      fontSize: 10,
                      border: '1px solid var(--af-border-soft)',
                      borderRadius: 3,
                      padding: '0 4px',
                      marginRight: 4,
                      opacity: 0.8,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {kindLabel}
                  </span>
                )}
                <span style={{ opacity: 0.6 }}>
                  {e.ticketId ? `#${e.ticketNumber}` : projectNames[e.projectId ?? ''] ?? '项目'}
                  {isMessage ? ` · ${inboxSourceLabel(e.actor)}` : ''} · {new Date(e.createdAt).toLocaleString()}
                </span>
              </div>
              {isMessage && e.title ? (
                <div style={{ fontWeight: 600, marginTop: 3, overflowWrap: 'anywhere' }}>{e.title}</div>
              ) : null}
              <div style={{ overflowWrap: 'anywhere', marginTop: 2 }}>{e.detail}</div>
            </div>
            <span style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
              <button style={btn} onClick={() => void open(e)}>
                查看
              </button>
              {!e.read && (
                <button style={btn} onClick={() => void markRead([e.id])}>
                  已读
                </button>
              )}
            </span>
          </div>
          )
        })}
      </div>
    </div>
  )
}
