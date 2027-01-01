// #164 任务引用渲染组件：行内链接（唯一命中 / 多候选）、hover 预览卡、候选弹层。
// 全部只读内存索引，不发起逐链接请求；浮层 portal 到 body 并自带 --af-* token 作用域，
// 这样工作台与 DSH 聊天区（没有 .af 祖先）共用同一套视觉。
import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { TicketRefHandlersContext } from './ticket-ref-context'
import { getTicketDirectorySnapshot, subscribeTicketDirectory } from './ticket-directory'
import {
  parseAlflowUri,
  resolveTicketRefCandidates,
  ticketRefDisplay,
  ticketRefHref,
  type TicketRefCandidate,
} from './ticket-refs'

export function useTicketDirectory() {
  return useSyncExternalStore(subscribeTicketDirectory, getTicketDirectorySnapshot, getTicketDirectorySnapshot)
}

/** 与工作台 .af 同一组 token 映射；浮层在 body 下时仍跟随 DSH 浅 / 深主题。 */
export const AF_TOKENS = {
  '--af-text': 'var(--dsw-alias-label-primary, #0f1115)',
  '--af-text-2': 'var(--dsw-alias-label-secondary, #61666b)',
  '--af-border': 'var(--dsw-alias-border-l3, rgba(127,127,127,.35))',
  '--af-border-soft': 'var(--dsw-alias-border-l2, rgba(127,127,127,.18))',
  '--af-surface': 'var(--dsw-alias-bg-layer-1, #fff)',
  '--af-surface-2': 'var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-2, #fff))',
  '--af-hover': 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1))',
  '--af-accent': 'var(--dsw-alias-link, #4176e6)',
  '--af-accent-soft': 'rgba(65,118,230,.12)',
  '--af-danger': 'var(--dsw-alias-state-error-primary, #c0392b)',
  '--af-danger-soft': 'rgba(236,19,19,.1)',
  '--af-warn': 'var(--dsw-alias-state-warn-label, #d35400)',
  '--af-warn-soft': 'rgba(221,134,41,.14)',
  '--af-ok': 'var(--dsw-alias-state-success-primary, #1f9d55)',
  '--af-shadow-soft': 'var(--dsw-elevation-soft, 0 2px 10px rgba(0,0,0,.06))',
  '--af-shadow-pop': '0 8px 24px rgba(15,17,21,.14), 0 1px 3px rgba(15,17,21,.08)',
} as React.CSSProperties

const CARD_STYLE: React.CSSProperties = {
  background: 'var(--af-surface, #fff)',
  color: 'var(--af-text, #0f1115)',
  border: '1px solid var(--af-border, rgba(127,127,127,.35))',
  borderRadius: 12,
  boxShadow: 'var(--af-shadow-pop, 0 8px 24px rgba(15,17,21,.14))',
  padding: '12px 14px',
  fontFamily: 'inherit',
  fontSize: 13,
  lineHeight: 1.5,
  textAlign: 'left',
  boxSizing: 'border-box',
}

export function TaskRefStatusPill({ label }: { label: string }) {
  const done = label === '已完成' || label === '完成'
  const cancelled = label === '已取消' || label === '取消'
  const blocked = label === '阻塞'
  const color = blocked
    ? 'var(--af-danger, #c0392b)'
    : done
      ? 'var(--af-ok, #1f9d55)'
      : cancelled
        ? 'var(--af-text-2, #61666b)'
        : 'var(--af-accent, #4176e6)'
  const background = blocked
    ? 'var(--af-danger-soft, rgba(236,19,19,.1))'
    : done
      ? 'rgba(127,127,127,.10)'
      : cancelled
        ? 'rgba(127,127,127,.08)'
        : 'var(--af-accent-soft, rgba(65,118,230,.12))'
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        flex: '0 0 auto',
        fontSize: 12,
        lineHeight: '18px',
        fontWeight: 600,
        padding: '0 8px',
        borderRadius: 999,
        color,
        background,
        whiteSpace: 'nowrap',
        maxWidth: 132,
        overflow: 'hidden',
      }}
    >
      <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: 999, background: 'currentColor', flex: '0 0 auto' }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
    </span>
  )
}

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0, lineHeight: '20px' }}>
      <span style={{ flex: '0 0 56px', fontSize: 12, fontWeight: 500, color: 'var(--af-text-2, #61666b)', whiteSpace: 'nowrap' }}>{label}</span>
      <span
        title={value}
        style={{ flex: '1 1 auto', minWidth: 0, fontSize: 13, fontWeight: 500, color: 'var(--af-text, #0f1115)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {value}
      </span>
    </div>
  )
}

/**
 * hover 预览内容：唯一命中 / 多候选摘要 / 加载。纯展示，不可交互。
 */
export function TaskRefHoverContent(props: {
  number: number
  candidates: readonly TicketRefCandidate[]
  currentProjectId?: string
  roleLabels?: Record<string, string>
  round?: { node: string; round: number }
  loading?: boolean
}) {
  const { number, candidates, currentProjectId, roleLabels, round, loading } = props
  const headerNumber = (
    <span style={{ fontSize: 13, lineHeight: '18px', fontWeight: 600, color: 'var(--af-accent, #4176e6)', fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' }}>
      #{number}
    </span>
  )
  if (candidates.length === 0) {
    if (!loading) return null
    return (
      <div style={CARD_STYLE} role="tooltip">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{headerNumber}</div>
        <div style={{ marginTop: 8, fontSize: 13, color: 'var(--af-text-2, #61666b)' }}>正在读取任务信息…</div>
      </div>
    )
  }
  if (candidates.length > 1) {
    const visible = candidates.slice(0, 3)
    return (
      <div style={CARD_STYLE} role="tooltip">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {headerNumber}
          <span style={{ marginLeft: 'auto', fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)' }}>{candidates.length} 个同号任务</span>
        </div>
        <div style={{ marginTop: 8, fontSize: 12, lineHeight: '20px', color: 'var(--af-text-2, #61666b)' }}>此编号在多个项目中存在：</div>
        {visible.map((candidate) => {
          const isCurrent = candidate.ticket.projectId === currentProjectId
          return (
            <div key={candidate.ticket.id} style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12, lineHeight: '20px', minWidth: 0 }}>
              <span style={{ color: 'var(--af-text-2, #61666b)', flex: '0 0 auto' }}>·</span>
              <span style={{ color: isCurrent ? 'var(--af-accent, #4176e6)' : 'var(--af-text-2, #61666b)', flex: '0 0 auto', maxWidth: 128, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {candidate.projectName}
              </span>
              {isCurrent && <span style={{ color: 'var(--af-accent, #4176e6)', flex: '0 0 auto' }}>当前项目</span>}
              <span style={{ color: 'var(--af-text, #0f1115)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{candidate.ticket.title}</span>
            </div>
          )
        })}
        {candidates.length > 3 && (
          <div style={{ fontSize: 12, lineHeight: '20px', color: 'var(--af-text-2, #61666b)' }}>还有 {candidates.length - 3} 个同号任务</div>
        )}
        <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--af-border-soft, rgba(127,127,127,.18))', fontSize: 12, lineHeight: '18px', color: 'var(--af-accent, #4176e6)', fontWeight: 500 }}>
          点击选择要打开的任务
        </div>
      </div>
    )
  }
  const candidate = candidates[0]!
  const display = ticketRefDisplay(candidate, roleLabels, round)
  const showProject = candidate.ticket.projectId !== currentProjectId || !currentProjectId
  return (
    <div style={CARD_STYLE} role="tooltip">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        {headerNumber}
        {showProject && (
          <span title={display.projectName} style={{ minWidth: 0, flex: '1 1 auto', fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {display.projectName}
          </span>
        )}
        <span style={{ marginLeft: showProject ? 0 : 'auto' }}><TaskRefStatusPill label={display.statusLabel} /></span>
      </div>
      <div
        title={display.title}
        style={{
          marginTop: 8,
          fontSize: 14,
          lineHeight: '20px',
          fontWeight: 600,
          color: 'var(--af-text, #0f1115)',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
          overflowWrap: 'anywhere',
        }}
      >
        {display.title}
      </div>
      <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <MetaRow label="当前节点" value={display.nodeLabel} />
        <MetaRow label="负责角色" value={display.roleLabel} />
        {display.roundLabel && <MetaRow label="定位" value={display.roundLabel} />}
      </div>
    </div>
  )
}

interface FloatingState {
  top: number
  left: number
  visible: boolean
}

/** 固定定位 + 视口内夹取：优先锚点上方，空间不足翻到下方。 */
export function FloatingLayer(props: {
  anchor: DOMRect
  width: number
  zIndex: number
  role?: string
  id?: string
  interactive?: boolean
  layerRef?: React.Ref<HTMLDivElement>
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
  /**
   * 首次完成视口定位、真正可见后调用一次（#164 QA B1）。
   * 初始渲染是 visibility:hidden，在隐藏态 focus() 会被浏览器忽略；需要初始聚焦的使用方
   * （候选弹层）必须等这个回调，而不是在挂载 effect 里直接聚焦。
   */
  onShown?: () => void
  children: React.ReactNode
}) {
  const { anchor, width, zIndex, role, id, interactive, layerRef, onKeyDown, onShown, children } = props
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<FloatingState>({ top: 0, left: 0, visible: false })
  const onShownRef = useRef(onShown)
  onShownRef.current = onShown
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (typeof window === 'undefined') return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const rect = el.getBoundingClientRect()
    const h = rect.height
    const w = rect.width
    const left = Math.max(8, Math.min(anchor.left, Math.max(8, vw - 8 - w)))
    let top = anchor.top - h - 8
    if (top < 8) {
      const below = anchor.bottom + 8
      top = below + h <= vh - 8 ? below : Math.max(8, Math.min(below, vh - 8 - h))
    }
    setPos((prev) => (
      Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5 && prev.visible ? prev : { top, left, visible: true }
    ))
  })
  // 只在 visible=false → true 的那次提交后触发一次；重新定位（仍 visible）不会重复抢焦点。
  useEffect(() => {
    if (pos.visible) onShownRef.current?.()
  }, [pos.visible])
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={(node) => {
        ref.current = node
        if (typeof layerRef === 'function') layerRef(node)
        else if (layerRef && typeof layerRef === 'object') (layerRef as React.MutableRefObject<HTMLDivElement | null>).current = node
      }}
      role={role}
      id={id}
      aria-modal={undefined}
      onKeyDown={onKeyDown}
      style={{
        ...AF_TOKENS,
        position: 'fixed',
        top: pos.top,
        left: pos.left,
        width,
        maxWidth: 'calc(100vw - 16px)',
        zIndex,
        visibility: pos.visible ? 'visible' : 'hidden',
        pointerEvents: interactive ? 'auto' : 'none',
        animation: 'none',
      }}
    >
      {children}
    </div>,
    document.body,
  )
}

export type CandidateMenuCloseReason = 'escape' | 'tab' | 'outside' | 'scroll' | 'choose'

/**
 * 候选弹层：role=menu，首项聚焦，↑↓ Home End Enter/Space Esc/Tab，焦点归还由调用方处理。
 */
export function TaskRefCandidateMenu(props: {
  number: number
  candidates: readonly TicketRefCandidate[]
  currentProjectId?: string
  roleLabels?: Record<string, string>
  round?: { node: string; round: number }
  anchor: DOMRect
  anchorEl?: HTMLElement | null
  onChoose(candidate: TicketRefCandidate): void
  onClose(reason: CandidateMenuCloseReason, refocus: boolean): void
}) {
  const { number, candidates, currentProjectId, roleLabels, round, anchor, anchorEl, onChoose, onClose } = props
  const menuRef = useRef<HTMLDivElement | null>(null)
  const itemsRef = useRef<Array<HTMLButtonElement | null>>([])
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // 首项聚焦必须等 FloatingLayer 真正可见（QA B1）；只在本次打开时聚焦一次，
  // 候选列表随后变化不抢用户焦点。
  const focusFirstItem = useCallback(() => {
    if (menuRef.current?.contains(document.activeElement)) return
    itemsRef.current[0]?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const el = menuRef.current
      if (!el) return
      const target = event.target as Node | null
      if (target && el.contains(target)) return
      if (target && anchorEl && anchorEl.contains(target)) return
      const hadFocus = !!document.activeElement && el.contains(document.activeElement)
      onCloseRef.current('outside', hadFocus)
    }
    const onScroll = (event: Event) => {
      const target = event.target
      if (target instanceof Node && menuRef.current?.contains(target)) return
      const hadFocus = !!menuRef.current && !!document.activeElement && menuRef.current.contains(document.activeElement)
      onCloseRef.current('scroll', hadFocus)
    }
    const onResize = () => {
      const hadFocus = !!menuRef.current && !!document.activeElement && menuRef.current.contains(document.activeElement)
      onCloseRef.current('scroll', hadFocus)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [anchorEl])

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = itemsRef.current.filter((item): item is HTMLButtonElement => !!item)
    if (items.length === 0) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose('escape', true)
      } else if (event.key === 'Tab') {
        event.preventDefault()
        onClose('tab', true)
      }
      return
    }
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose('escape', true)
    } else if (event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      onClose('tab', true)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(index + 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(index - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }

  const titleId = 'af-candidate-menu-title'
  return (
    <FloatingLayer anchor={anchor} width={360} zIndex={45} interactive layerRef={menuRef} onKeyDown={onKeyDown} onShown={focusFirstItem}>
      <div role="menu" aria-labelledby={titleId} aria-label={`选择要打开的任务：#${number}`} style={{ ...CARD_STYLE, padding: 6, maxHeight: 'min(336px, calc(100vh - 16px))', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div id={titleId} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px 6px', fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)', flex: '0 0 auto' }}>
          <span style={{ fontWeight: 600 }}>选择要打开的任务</span>
          <span style={{ marginLeft: 'auto', fontWeight: 400 }}>{candidates.length} 个</span>
        </div>
        <div style={{ overflowY: 'auto', overscrollBehavior: 'contain', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {candidates.map((candidate, index) => {
            const display = ticketRefDisplay(candidate, roleLabels, round)
            const isCurrent = candidate.ticket.projectId === currentProjectId
            return (
              <button
                key={candidate.ticket.id}
                ref={(node) => {
                  itemsRef.current[index] = node
                }}
                type="button"
                role="menuitem"
                title={display.title}
                onClick={() => onChoose(candidate)}
                style={{
                  display: 'block',
                  width: '100%',
                  textAlign: 'left',
                  padding: '8px 10px',
                  border: '1px solid transparent',
                  borderRadius: 8,
                  background: 'transparent',
                  color: 'var(--af-text, #0f1115)',
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                  fontSize: 13,
                  minHeight: 76,
                  boxSizing: 'border-box',
                }}
                onMouseEnter={(event) => {
                  event.currentTarget.style.background = 'var(--af-hover, rgba(127,127,127,.1))'
                }}
                onMouseLeave={(event) => {
                  event.currentTarget.style.background = 'transparent'
                }}
                onFocus={(event) => {
                  event.currentTarget.style.background = 'var(--af-accent-soft, rgba(65,118,230,.12))'
                  event.currentTarget.style.outline = '2px solid var(--af-accent, #4176e6)'
                  event.currentTarget.style.outlineOffset = '-2px'
                }}
                onBlur={(event) => {
                  event.currentTarget.style.background = 'transparent'
                  event.currentTarget.style.outline = ''
                  event.currentTarget.style.outlineOffset = ''
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span style={{ fontSize: 12, lineHeight: '18px', fontWeight: 600, color: 'var(--af-accent, #4176e6)', fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' }}>#{display.number}</span>
                  <span title={display.projectName} style={{ minWidth: 0, flex: '0 1 auto', fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{display.projectName}</span>
                  {isCurrent && (
                    <span style={{ flex: '0 0 auto', fontSize: 12, lineHeight: '18px', color: 'var(--af-accent, #4176e6)', background: 'var(--af-accent-soft, rgba(65,118,230,.12))', borderRadius: 999, padding: '0 6px' }}>当前项目</span>
                  )}
                  <span style={{ marginLeft: 'auto', flex: '0 0 auto' }}><TaskRefStatusPill label={display.statusLabel} /></span>
                </div>
                <div style={{ marginTop: 4, fontSize: 14, lineHeight: '20px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{display.title}</div>
                <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: '2px 12px', fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)' }}>
                  <span style={{ minWidth: 0, flex: '1 1 140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>当前节点 <span style={{ color: 'var(--af-text, #0f1115)', fontWeight: 500 }}>{display.nodeLabel}</span></span>
                  <span style={{ minWidth: 0, flex: '1 1 140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>负责角色 <span style={{ color: 'var(--af-text, #0f1115)', fontWeight: 500 }}>{display.roleLabel}</span></span>
                </div>
              </button>
            )
          })}
        </div>
      </div>
    </FloatingLayer>
  )
}

const HOVER_DELAY_MS = 220
const HOVER_CLOSE_DELAY_MS = 140

/**
 * 工作台 RichText 里的任务引用：`#N` 自动链接或 markdown 协议链接（ticket host）。
 * 唯一命中点击直接导航；多候选点击弹候选；hover / focus 显示预览卡。
 */
export function TicketRefLink(props: {
  number: number
  label?: React.ReactNode
  auto?: boolean
  /** user = DSH 用户消息气泡内引用：继承气泡文字色 + accent 实线下划线（设计 §5.1）。 */
  variant?: 'body' | 'user'
  projectId?: string
  round?: { node: string; round: number }
  /** 协议链接原 href；自动链接不需要。 */
  href?: string
}) {
  const { number, auto = false, projectId, round, href, variant = 'body' } = props
  const label = props.label ?? `#${number}`
  const handlers = useContext(TicketRefHandlersContext)
  const directory = useTicketDirectory()
  const info = directory.index
  const candidates = useMemo(
    () => resolveTicketRefCandidates(info, number, projectId),
    [info, number, projectId],
  )
  const anchorRef = useRef<HTMLAnchorElement>(null)
  const [hoverRect, setHoverRect] = useState<DOMRect | null>(null)
  const [menuRect, setMenuRect] = useState<DOMRect | null>(null)
  const [focused, setFocused] = useState(false)
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const suppressFocusRef = useRef(false)

  const clearTimers = useCallback(() => {
    if (showTimerRef.current !== undefined) clearTimeout(showTimerRef.current)
    if (hideTimerRef.current !== undefined) clearTimeout(hideTimerRef.current)
    showTimerRef.current = undefined
    hideTimerRef.current = undefined
  }, [])

  useEffect(() => () => clearTimers(), [clearTimers])

  // 候选变 0（归档 / 刷新）时收起浮层，避免显示空壳。
  useEffect(() => {
    if (candidates.length === 0) {
      setHoverRect(null)
      setMenuRect(null)
    }
  }, [candidates.length])

  // 预览卡随滚动 / 视口变化关闭（设计 §5.2）；候选弹层由菜单自己监听滚动并归还焦点。
  useEffect(() => {
    if (!hoverRect && !menuRect) return
    const onScroll = (event: Event) => {
      if (menuRect) return
      if (event.target instanceof Node && anchorRef.current?.contains(event.target)) return
      setHoverRect(null)
    }
    const onResize = () => {
      if (!menuRect) setHoverRect(null)
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [hoverRect, menuRect])

  // 鼠标 hover 未聚焦时 Esc 也能关闭预览；焦点在链接 / 菜单时由各自的 keydown 处理。
  useEffect(() => {
    if (!hoverRect || menuRect) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setHoverRect(null)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [hoverRect, menuRect])

  const showHover = useCallback(() => {
    const anchor = anchorRef.current
    if (!anchor) return
    setHoverRect(anchor.getBoundingClientRect())
  }, [])

  const onMouseEnter = () => {
    if (menuRect) return
    suppressFocusRef.current = false
    clearTimers()
    showTimerRef.current = setTimeout(() => {
      showTimerRef.current = undefined
      showHover()
    }, HOVER_DELAY_MS)
  }

  const onMouseLeave = () => {
    if (showTimerRef.current !== undefined) clearTimeout(showTimerRef.current)
    showTimerRef.current = undefined
    if (hideTimerRef.current !== undefined) clearTimeout(hideTimerRef.current)
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = undefined
      setHoverRect(null)
    }, HOVER_CLOSE_DELAY_MS)
  }

  const closeMenu = useCallback((reason: CandidateMenuCloseReason, refocus: boolean) => {
    setMenuRect(null)
    if (refocus) {
      if (reason !== 'choose') suppressFocusRef.current = true
      anchorRef.current?.focus()
    }
  }, [])

  if (!handlers || candidates.length === 0) {
    // 没有索引 / 解析不到：保持原文（不产生 <a>、不占点击、不报错）。
    return <span>{label}</span>
  }

  const targetHref = href ?? ticketRefHref(number, { projectId, round })
  const openMenu = () => {
    const anchor = anchorRef.current
    if (!anchor) return
    setHoverRect(null)
    setMenuRect(anchor.getBoundingClientRect())
  }
  const choose = (candidate: TicketRefCandidate) => {
    closeMenu('choose', false)
    handlers.openTicket(candidate.ticket.id, round)
  }
  const onClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    event.stopPropagation()
    clearTimers()
    setHoverRect(null)
    suppressFocusRef.current = false
    if (candidates.length > 1) {
      if (menuRect) setMenuRect(null)
      else openMenu()
      return
    }
    handlers.openTicket(candidates[0]!.ticket.id, round)
  }

  const linkStyle: React.CSSProperties = {
    color: variant === 'user' ? 'inherit' : 'var(--af-accent, #4176e6)',
    textDecoration: 'underline',
    textDecorationStyle: variant === 'user' ? 'solid' : (menuRect || hoverRect || focused ? 'solid' : 'dotted'),
    textDecorationColor: variant === 'user' ? 'var(--af-accent, var(--dsw-alias-link, #4176e6))' : undefined,
    textDecorationThickness: 1,
    textUnderlineOffset: 2,
    fontWeight: variant === 'user' ? undefined : (auto ? 500 : undefined),
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    background: hoverRect || focused ? 'var(--af-accent-soft, rgba(65,118,230,.12))' : undefined,
    borderRadius: 3,
    outline: focused ? '2px solid var(--af-accent, #4176e6)' : undefined,
    outlineOffset: 2,
  }

  const roundRef = round && { node: round.node, round: round.round }
  return (
    <>
      <a
        ref={anchorRef}
        href={targetHref}
        data-af-taskref="1"
        aria-haspopup={candidates.length > 1 ? 'menu' : undefined}
        aria-expanded={candidates.length > 1 ? !!menuRect : undefined}
        aria-describedby={hoverRect && !menuRect ? 'af-tooltip' : undefined}
        style={linkStyle}
        onClick={onClick}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onMouseDown={() => {
          clearTimers()
          setHoverRect(null)
        }}
        onFocus={(event) => {
          const keyboard = typeof event.currentTarget.matches === 'function'
            ? event.currentTarget.matches(':focus-visible')
            : true
          setFocused(keyboard)
          if (menuRect) return
          if (suppressFocusRef.current) {
            suppressFocusRef.current = false
            return
          }
          if (keyboard) showHover()
        }}
        onBlur={() => {
          setFocused(false)
          suppressFocusRef.current = false
          if (!menuRect) setHoverRect(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            if (menuRect || hoverRect) {
              event.preventDefault()
              event.stopPropagation()
              setHoverRect(null)
              if (menuRect) closeMenu('escape', true)
            }
          }
        }}
      >
        {label}
      </a>
      {menuRect && (
        <TaskRefCandidateMenu
          number={number}
          candidates={candidates}
          currentProjectId={info.currentProjectId}
          roleLabels={directory.roleLabels}
          round={roundRef}
          anchor={menuRect}
          anchorEl={anchorRef.current}
          onChoose={choose}
          onClose={closeMenu}
        />
      )}
      {hoverRect && !menuRect && (
        <FloatingLayer anchor={hoverRect} width={320} zIndex={40} role="tooltip" id="af-tooltip">
          <TaskRefHoverContent
            number={number}
            candidates={candidates}
            currentProjectId={info.currentProjectId}
            roleLabels={directory.roleLabels}
            round={roundRef}
          />
        </FloatingLayer>
      )}
    </>
  )
}

/** 非票号 alflow:// 目标（session / inbox / document / project）：沿用现有链接样式。 */
export function AlflowProtocolLink(props: { label: React.ReactNode; href: string }) {
  const handlers = useContext(TicketRefHandlersContext)
  const { label, href } = props
  if (!handlers) return <span>{label}</span>
  const target = parseAlflowUri(href)
  if (!target || target.kind === 'ticket') return <span>{label}</span>
  const linkStyle: React.CSSProperties = {
    color: 'var(--af-accent, #4176e6)',
    textDecoration: 'underline',
    textDecorationThickness: 1,
    textUnderlineOffset: 2,
  }
  return (
    <a
      href={href}
      data-af-taskref="1"
      style={linkStyle}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (target.kind === 'session') handlers.openSession(target.sessionId)
        else if (target.kind === 'inbox') handlers.openInbox(target.eventId)
        else if (target.kind === 'document') handlers.openDocument(target.ticket, target.projectId, target.href)
        else handlers.openProject(target.projectId)
      }}
    >
      {label}
    </a>
  )
}

