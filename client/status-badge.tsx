// 状态标签 + 快速 hover 卡片：延迟 120ms（比原生 title 快），卡片可点击、可放链接。
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TicketExecutionBadge, TicketExecutionKind } from './api'
import { usefulStatusDetail } from './status-tooltip'

export const EXEC_BADGE_STYLE: Record<TicketExecutionKind, { color: string; bg: string }> = {
  running: { color: 'var(--af-accent)', bg: 'var(--af-accent-soft)' },
  waiting_feedback: { color: 'var(--af-warn)', bg: 'var(--af-warn-soft)' },
  waiting_env: { color: 'var(--af-accent)', bg: 'var(--af-accent-soft)' },
  waiting_children: { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.10)' },
  waiting_advance: { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.10)' },
  waiting_dispatch: { color: 'var(--af-warn)', bg: 'var(--af-warn-soft)' },
  not_started: { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.08)' },
  error_blocked: { color: 'var(--af-danger)', bg: 'var(--af-danger-soft)' },
  stopped: { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.10)' },
}

const OPEN_DELAY = 120
const CLOSE_DELAY = 160
const TOOLTIP_WIDTH = 288
const TOOLTIP_ESTIMATED_HEIGHT = 180

export const statusOpenLabel = (kind: TicketExecutionKind): string =>
  kind === 'waiting_feedback'
    ? '去回复'
    : kind === 'waiting_env'
      ? '查看环境'
      : kind === 'error_blocked'
        ? '查看异常'
        : kind === 'waiting_children'
          ? '打开父任务'
          : '打开任务'

export function StatusBadge(props: {
  badge: TicketExecutionBadge
  children?: ReactNode
  onOpen?: () => void
  openLabel?: string
  block?: boolean
  maxWidth?: number
}) {
  const { badge, children, onOpen, openLabel = '打开任务', block, maxWidth } = props
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  const ref = useRef<HTMLSpanElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const style = EXEC_BADGE_STYLE[badge.kind]
  const detail = usefulStatusDetail(badge)
  const hasContent = !!detail || (children !== undefined && children !== null)

  const enter = () => {
    if (!hasContent) return
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      const rect = ref.current?.getBoundingClientRect()
      if (!rect) return
      const top = rect.bottom + 6 + TOOLTIP_ESTIMATED_HEIGHT > window.innerHeight
        ? Math.max(8, rect.top - TOOLTIP_ESTIMATED_HEIGHT - 6)
        : rect.bottom + 6
      setPos({ top, left: Math.max(8, Math.min(rect.left, window.innerWidth - TOOLTIP_WIDTH - 8)) })
      // .af 的 CSS 变量只在工作台根节点里定义；挂到 body 会变成透明背景。
      setPortalRoot((ref.current?.closest('.af') as HTMLElement | null) ?? document.body)
      setOpen(true)
    }, OPEN_DELAY)
  }
  const leave = () => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(false), CLOSE_DELAY)
  }
  useEffect(() => () => clearTimeout(timer.current), [])

  const pill = block ? (
    <span
      ref={ref}
      onMouseEnter={hasContent ? enter : undefined}
      onMouseLeave={hasContent ? leave : undefined}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 11,
        lineHeight: 1.35,
        marginTop: 5,
        color: style.color,
        background: style.bg,
        borderLeft: `2px solid ${style.color}`,
        borderRadius: 999,
        padding: '2px 8px',
        alignSelf: 'flex-start',
        width: 'fit-content',
        maxWidth: '100%',
        cursor: hasContent ? 'help' : 'default',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: style.color, flexShrink: 0 }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{badge.label}</span>
    </span>
  ) : (
    <span
      ref={ref}
      onMouseEnter={hasContent ? enter : undefined}
      onMouseLeave={hasContent ? leave : undefined}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 11,
        fontWeight: 600,
        color: style.color,
        background: style.bg,
        borderRadius: 999,
        padding: '1px 8px',
        whiteSpace: 'nowrap',
        maxWidth: maxWidth ?? 96,
        overflow: 'hidden',
        flexShrink: 0,
        cursor: hasContent ? 'help' : 'default',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: style.color, flexShrink: 0 }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{badge.label}</span>
    </span>
  )

  return (
    <>
      {pill}
      {hasContent &&
        open &&
        pos &&
        createPortal(
          <div
            onClick={(event) => event.stopPropagation()}
            onMouseEnter={enter}
            onMouseLeave={leave}
            style={{
              position: 'fixed',
              top: pos.top,
              left: pos.left,
              zIndex: 10000,
              width: TOOLTIP_WIDTH,
              maxWidth: 'calc(100vw - 16px)',
              maxHeight: TOOLTIP_ESTIMATED_HEIGHT,
              overflow: 'hidden',
              background: 'var(--af-surface, #ffffff)',
              color: 'var(--af-text, #0f1115)',
              border: '1px solid var(--af-border, rgba(127,127,127,.35))',
              borderRadius: 8,
              padding: 10,
              boxShadow: 'var(--af-shadow-soft, 0 4px 16px rgba(0,0,0,.14))',
              fontSize: 12,
              lineHeight: 1.45,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
              <span style={{ width: 8, height: 8, borderRadius: 4, background: style.color, flexShrink: 0 }} />
              <strong>{badge.label}</strong>
            </div>
            {detail && (
              <div
                style={{
                  opacity: 0.75,
                  overflow: 'hidden',
                  overflowWrap: 'anywhere',
                  display: '-webkit-box',
                  WebkitLineClamp: 3,
                  WebkitBoxOrient: 'vertical',
                }}
              >
                {detail}
              </div>
            )}
            {children !== undefined && children !== null && (
              <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--af-border-soft)' }}>{children}</div>
            )}
            {onOpen && (
              <div style={{ marginTop: 6 }}>
                <span
                  style={{ color: 'var(--af-accent)', cursor: 'pointer' }}
                  onClick={() => {
                    setOpen(false)
                    onOpen()
                  }}
                >
                  {openLabel} →
                </span>
              </div>
            )}
          </div>,
          portalRoot ?? document.body,
        )}
    </>
  )
}
