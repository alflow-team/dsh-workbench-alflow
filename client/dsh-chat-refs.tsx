// #164 DSH 聊天区任务引用（只在插件侧使用公开扩展点，不改 DSH 源码）：
// - P2 `conversation.chat.markdown.fence` key=alflow-ticket → 任务卡片（流式渲染 children）
// - P3/P4 DSH 原生 markdown `alflow://` 链接：document 事件委托处理点击 / hover / focus 预览
// - P5 `uiConversation.userText` matcher + `conversation.user.text.node` renderer → 用户文本渲染层链接化
//
// PoC 结论（DSH 0.4.0-rc.2 源码核对，证据见 PRD §5.5 / 实现记录）：
// P1 内联扩展不可用（assistant markdown 没有内联槽）；P2 / P3 / P4 / P5 均有公开扩展点。
// 因此走路径 A：卡片 + 标准 markdown 链接；聊天区裸 #N 不自动链接化。

import React, { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AF_TOKENS,
  FloatingLayer,
  TaskRefCandidateMenu,
  TaskRefHoverContent,
  TaskRefStatusPill,
  TicketRefLink,
  useTicketDirectory,
  type CandidateMenuCloseReason,
} from './task-ref'
import { TicketRefHandlersContext, type TicketRefHandlers } from './ticket-ref-context'
import { ensureTicketDirectory, getTicketDirectorySnapshot, subscribeTicketDirectory } from './ticket-directory'
import {
  findTicketRef,
  parseAlflowUri,
  resolveTicketRefCandidates,
  ticketRefDisplay,
  ticketRefHref,
  ticketRefProgress,
  type TicketRefCandidate,
} from './ticket-refs'
import {
  openDocumentReference,
  openInboxReference,
  openProjectReference,
  openSessionReference,
  openTicketReference,
  resolveInboxReference,
  resolveProjectReference,
} from './ticket-actions'

// ── 轻提示（DSH 侧没有工作台 snackbar 时，浮层自己报结果） ──────────────────

let toastSeq = 0
let toastTimer: ReturnType<typeof setTimeout> | undefined
let sessionOpener: ((sessionId: string) => unknown) | undefined
let chatArchivedSessionIds: (() => readonly string[] | undefined) | undefined

export function setChatSessionOpener(opener: ((sessionId: string) => unknown) | undefined): void {
  sessionOpener = opener
}

/** #164 复审 B1：DSH 侧注入归档会话列表（ClientWorkspaceModel.archivedSessionIds）。 */
export function setChatArchivedSessionIds(provider: (() => readonly string[] | undefined) | undefined): void {
  chatArchivedSessionIds = provider
}

function readChatArchivedSessionIds(): readonly string[] | undefined {
  try {
    return chatArchivedSessionIds?.()
  } catch {
    return undefined
  }
}

interface ToastState {
  text: string
  tone: 'info' | 'error'
  id: number
}

export function pushChatToast(text: string, tone: 'info' | 'error' = 'info'): void {
  if (!text) return
  if (typeof document === 'undefined') return
  toastSeq += 1
  updateOverlay({ toast: { text, tone, id: toastSeq } })
  if (toastTimer !== undefined) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastTimer = undefined
    updateOverlay({ toast: undefined })
  }, 6000)
}

// ── 原生 markdown alflow:// 链接的浮层状态（P3 / P4） ────────────────────────

interface NativeHover {
  href: string
  rect: DOMRect
}

interface NativeMenu {
  href: string
  rect: DOMRect
  anchor: HTMLAnchorElement
}

interface NativeOverlayState {
  hover?: NativeHover
  menu?: NativeMenu
  toast?: ToastState
}

let overlayState: NativeOverlayState = {}
const overlayListeners = new Set<() => void>()
/** Esc / Tab / 滚动关闭候选后把焦点还给链接时，抑制这一次 focus 立即重开预览。 */
let suppressNativeFocus = false

function emitOverlay(): void {
  for (const listener of overlayListeners) {
    try {
      listener()
    } catch {
      // 浮层订阅者失败不影响其它订阅者。
    }
  }
}

function updateOverlay(patch: Partial<NativeOverlayState>): void {
  overlayState = { ...overlayState, ...patch }
  emitOverlay()
}

function subscribeOverlay(listener: () => void): () => void {
  overlayListeners.add(listener)
  return () => {
    overlayListeners.delete(listener)
  }
}

function getOverlay(): NativeOverlayState {
  return overlayState
}

// ── 引用点击动作（DSH 侧没有工作台面板的 handlers 时用） ───────────────────

/** 目录未就绪时先等一次批量读取（不是逐链接请求）；失败也继续，由调用方按已知性兜底。 */
function whenTicketDirectoryReady(run: (snapshot: ReturnType<typeof getTicketDirectorySnapshot>) => void): void {
  const snapshot = getTicketDirectorySnapshot()
  if (snapshot.status === 'ready') {
    run(snapshot)
    return
  }
  void ensureTicketDirectory().then(() => run(getTicketDirectorySnapshot()))
}

/** inbox 事件不存在 → 打开收件箱列表 + 轻提示，不把 event_not_found 抛给界面。 */
function openChatInbox(eventId?: string): void {
  if (!eventId) {
    void openInboxReference()
    return
  }
  whenTicketDirectoryReady((snapshot) => {
    if (snapshot.status !== 'ready') {
      void openInboxReference()
      return
    }
    const resolved = resolveInboxReference(eventId, snapshot.inboxEventIds)
    if (resolved.notice) pushChatToast(resolved.notice)
    void openInboxReference(resolved.eventId)
  })
}

/** 项目不存在 / 已归档 → 无操作 + 轻提示（与工作台守卫一致）。 */
function openChatProject(projectId: string): void {
  whenTicketDirectoryReady((snapshot) => {
    const resolved = resolveProjectReference(projectId, snapshot.status === 'ready' ? snapshot.index.projects : undefined)
    if (!resolved.ok) {
      pushChatToast(resolved.notice ?? '项目不存在或已归档，未切换')
      return
    }
    void openProjectReference(projectId)
  })
}

/** 导出供测试直接验证 inbox / project / session 守卫（内部只做导航，不写数据）。 */
export const dshTicketRefHandlers: TicketRefHandlers = {
  openTicket: (ticketId, round) => {
    void openTicketReference(ticketId, round, pushChatToast)
  },
  openSession: (sessionId) => openSessionReference(sessionOpener, sessionId, pushChatToast, readChatArchivedSessionIds),
  openInbox: (eventId) => openChatInbox(eventId),
  openDocument: (ticketNumber, projectId, href) => {
    const candidates = resolveTicketRefCandidates(getTicketDirectorySnapshot().index, ticketNumber, projectId)
    const ticketId = candidates[0]?.ticket.id ?? `#${ticketNumber}`
    void openDocumentReference(ticketId, href)
  },
  openProject: (projectId) => openChatProject(projectId),
  notify: (text, tone) => pushChatToast(text, tone),
}

// ── 候选选择（原生链接 / 卡片共用） ────────────────────────────────────────

function chooseCandidate(
  candidate: TicketRefCandidate,
  round: { node: string; round: number } | undefined,
  after?: () => void,
): void {
  after?.()
  void openTicketReference(candidate.ticket.id, round, pushChatToast)
}

// ── P2：alflow-ticket 围栏卡片 ──────────────────────────────────────────────

function parseCardNumber(code: string): number | undefined {
  const match = /^\s*#([1-9]\d{0,3})\s*$/.exec(code)
  return match ? Number(match[1]) : undefined
}

const CARD_FONT: React.CSSProperties = { fontFamily: 'inherit', fontSize: 13, lineHeight: 1.5, color: 'var(--af-text, #0f1115)' }

function CardShell({ children, as = 'div', anchorRef, ...rest }: { children: React.ReactNode; as?: 'div' | 'a'; anchorRef?: React.MutableRefObject<HTMLAnchorElement | null>; [key: string]: unknown }) {
  const Tag = as as 'div'
  return (
    <Tag
      {...(rest as React.HTMLAttributes<HTMLDivElement>)}
      ref={as === 'a' ? (anchorRef as unknown as React.Ref<HTMLDivElement>) : undefined}
      style={{
        ...AF_TOKENS,
        ...CARD_FONT,
        display: 'block',
        width: '100%',
        maxWidth: 480,
        margin: '8px 0',
        padding: '12px 14px',
        boxSizing: 'border-box',
        background: 'var(--af-surface, #fff)',
        border: '1px solid var(--af-border, rgba(127,127,127,.35))',
        borderRadius: 12,
        cursor: rest.onClick ? 'pointer' : 'default',
        textAlign: 'left',
        textDecoration: 'none',
      }}
    >
      {children}
    </Tag>
  )
}

function TicketCardFields({
  candidate,
  roleLabels,
  number,
}: {
  candidate: TicketRefCandidate
  roleLabels: Record<string, string>
  number: number
}) {
  const display = ticketRefDisplay(candidate, roleLabels)
  const progress = ticketRefProgress(candidate.ticket)
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span style={{ fontSize: 13, lineHeight: '18px', fontWeight: 600, color: 'var(--af-accent, #4176e6)', fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' }}>#{number}</span>
        <span title={display.projectName} style={{ minWidth: 0, flex: '1 1 auto', fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{display.projectName}</span>
        <TaskRefStatusPill label={display.statusLabel} />
      </div>
      <div
        title={display.title}
        style={{
          marginTop: 6,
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
      <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: '2px 12px', fontSize: 12, lineHeight: '20px', color: 'var(--af-text-2, #61666b)' }}>
        <span style={{ minWidth: 0, flex: '1 1 140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>当前节点 <span style={{ color: 'var(--af-text, #0f1115)', fontWeight: 500 }}>{display.nodeLabel}</span></span>
        <span style={{ minWidth: 0, flex: '1 1 140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>负责角色 <span style={{ color: 'var(--af-text, #0f1115)', fontWeight: 500 }}>{display.roleLabel}</span></span>
      </div>
      {progress && (
        <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--af-border-soft, rgba(127,127,127,.18))', display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)' }}>
          <span>进度</span>
          <span aria-hidden="true" style={{ display: 'inline-block', width: 64, height: 3, borderRadius: 2, background: 'var(--af-border-soft, rgba(127,127,127,.18))', overflow: 'hidden' }}>
            <span style={{ display: 'block', height: '100%', width: `${Math.round((progress.done / progress.total) * 100)}%`, background: 'var(--af-accent, #4176e6)' }} />
          </span>
          <span style={{ color: 'var(--af-text, #0f1115)', fontWeight: 500 }}>{progress.done}/{progress.total}</span>
        </div>
      )}
    </>
  )
}

/**
 * P2 围栏层：语言键为 `alflow-ticket`。流式 / 非票号 / 解析不到 → 渲染 DSH 默认 code 块。
 */
export function TicketFenceLayer(props: { code?: string; streaming?: boolean; children?: React.ReactNode }) {
  const { code = '', streaming, children } = props
  const number = parseCardNumber(code)
  const directory = useTicketDirectory()
  const anchorRef = useRef<HTMLAnchorElement | null>(null)
  const [menuRect, setMenuRect] = useState<DOMRect | null>(null)

  useEffect(() => {
    if (number !== undefined && !streaming) void ensureTicketDirectory()
  }, [number, streaming])

  if (streaming || number === undefined) return <>{children}</>

  if (directory.status === 'error') return <>{children}</>

  if (directory.status !== 'ready') {
    return (
      <CardShell as="div" aria-busy="true">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--af-accent, #4176e6)', fontVariantNumeric: 'tabular-nums' }}>#{number}</span>
        </div>
        <div style={{ marginTop: 8, fontSize: 13, color: 'var(--af-text-2, #61666b)' }}>正在读取任务信息…</div>
      </CardShell>
    )
  }

  const candidates = resolveTicketRefCandidates(directory.index, number)
  if (candidates.length === 0) return <>{children}</>

  if (candidates.length > 1) {
    return (
      <>
        <CardShell
          as="a"
          href={ticketRefHref(number)}
          data-af-taskref="1"
          data-af-ticket-card="1"
          anchorRef={anchorRef}
          onClick={(event: React.MouseEvent) => {
            event.preventDefault()
            event.stopPropagation()
            const anchor = anchorRef.current
            if (!anchor) return
            setMenuRect((current) => (current ? null : anchor.getBoundingClientRect()))
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 13, lineHeight: '18px', fontWeight: 600, color: 'var(--af-accent, #4176e6)', fontVariantNumeric: 'tabular-nums' }}>#{number}</span>
            <span style={{ marginLeft: 'auto', fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2, #61666b)' }}>{candidates.length} 个同号任务</span>
          </div>
          <div style={{ marginTop: 6, fontSize: 14, lineHeight: '20px', fontWeight: 600, color: 'var(--af-accent, #4176e6)' }}>点击选择要打开的任务</div>
        </CardShell>
        {menuRect && (
          <TicketCardMenu
            number={number}
            candidates={candidates}
            anchor={menuRect}
            anchorEl={anchorRef.current}
            roleLabels={directory.roleLabels}
            currentProjectId={directory.index.currentProjectId}
            onChoose={(candidate) => {
              setMenuRect(null)
              chooseCandidate(candidate, undefined, () => undefined)
            }}
            onClose={(reason: CandidateMenuCloseReason, refocus: boolean) => {
              setMenuRect(null)
              if (refocus) anchorRef.current?.focus()
              void reason
            }}
          />
        )}
      </>
    )
  }

  const candidate = candidates[0]!
  return (
    <CardShell
      as="a"
      href={ticketRefHref(number)}
      data-af-taskref="1"
      data-af-ticket-card="1"
      anchorRef={anchorRef}
      onClick={(event: React.MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        chooseCandidate(candidate, undefined)
      }}
    >
      <TicketCardFields candidate={candidate} roleLabels={directory.roleLabels} number={number} />
    </CardShell>
  )
}

function TicketCardMenu(props: {
  number: number
  candidates: readonly TicketRefCandidate[]
  anchor: DOMRect
  anchorEl: HTMLAnchorElement | null
  roleLabels: Record<string, string>
  currentProjectId?: string
  onChoose(candidate: TicketRefCandidate): void
  onClose(reason: CandidateMenuCloseReason, refocus: boolean): void
}) {
  return (
    <TaskRefCandidateMenu
      number={props.number}
      candidates={props.candidates}
      currentProjectId={props.currentProjectId}
      roleLabels={props.roleLabels}
      anchor={props.anchor}
      anchorEl={props.anchorEl}
      onChoose={props.onChoose}
      onClose={props.onClose}
    />
  )
}

// ── P5：用户文本 matcher + renderer ────────────────────────────────────────

interface TicketUserTextNodeLike {
  id: string
  start?: number
  end?: number
  data?: { number?: number }
}

/** 注册到 `uiConversation.userText`：只匹配 `#N` 词法，是否渲染链接交给 renderer 判断。 */
export const ticketRefUserTextRule = {
  id: 'alflow-ticket',
  order: 20,
  match(text: string, from: number) {
    const match = findTicketRef(text, from)
    if (!match) return undefined
    return { id: 'alflow-ticket', start: match.start, end: match.end, data: { number: match.number } }
  },
}

/**
 * `conversation.user.text.node` 的 alflow-ticket renderer：
 * 只在能定位到 AlFlow 项目且票可解析时成为链接；否则原样返回 raw（不隐藏、不改写）。
 */
export function TicketUserTextNode(props: { node: TicketUserTextNodeLike; raw: string; interactive?: boolean }) {
  const { node, raw } = props
  const directory = useTicketDirectory()
  const number = node?.data?.number
  if (typeof number !== 'number' || !Number.isInteger(number)) return <span>{raw}</span>
  // N3：只用「当前聊天会话所属工作区」判定（不借用面板当前项目）；非 AlFlow 会话 / 目录未就绪保持原文。
  const chatWorkspaceId = directory.workspaceId
  const activeProject = chatWorkspaceId
    ? Array.from(directory.index.projects.values()).find((project) => project.workspaceId === chatWorkspaceId && project.archived !== true)
    : undefined
  if (!activeProject) return <span>{raw}</span>
  const candidates = resolveTicketRefCandidates(directory.index, number)
  if (candidates.length === 0) return <span>{raw}</span>
  return (
    <TicketRefHandlersContext.Provider value={dshTicketRefHandlers}>
      <TicketRefLink number={number} label={raw} variant="user" />
    </TicketRefHandlersContext.Provider>
  )
}

// ── P3 / P4：DSH 原生 markdown alflow:// 链接的交付入口 + 浮层渲染 ──────────

const HOVER_DELAY_MS = 220
const HOVER_CLOSE_DELAY_MS = 140

let delegationStarted = false

function anchorOf(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null
  // N4：不用大小写敏感的 CSS 前缀选择器，统一交给 parseAlflowUri（host 大小写不敏感）。
  const anchor = target.closest('a[href]')
  if (!(anchor instanceof HTMLAnchorElement)) return null
  return parseAlflowUri(anchor.getAttribute('href') ?? '') ? anchor : null
}

function isOwnAnchor(anchor: HTMLAnchorElement): boolean {
  return anchor.hasAttribute('data-af-taskref')
}

function showNativeHover(anchor: HTMLAnchorElement): void {
  const href = anchor.getAttribute('href') ?? ''
  const target = parseAlflowUri(href)
  if (!target || target.kind !== 'ticket') return
  const directory = getTicketDirectorySnapshot()
  if (directory.status !== 'ready') void ensureTicketDirectory()
  if (overlayState.menu) return
  updateOverlay({ hover: { href, rect: anchor.getBoundingClientRect() } })
}

function openNativeMenu(anchor: HTMLAnchorElement): void {
  const href = anchor.getAttribute('href') ?? ''
  const target = parseAlflowUri(href)
  if (!target || target.kind !== 'ticket') return
  updateOverlay({ hover: undefined, menu: { href, rect: anchor.getBoundingClientRect(), anchor } })
}

/**
 * 只读委托：document 级监听 `a[href^="alflow://"]`（跳过插件自己渲染的 data-af-taskref）。
 * 不遍历消息节点、不 MutationObserver、不改写 DSH DOM 文本结构。
 */
export function startNativeAlflowLinkDelegation(): () => void {
  if (typeof document === 'undefined' || delegationStarted) return () => {}
  delegationStarted = true
  let showTimer: ReturnType<typeof setTimeout> | undefined
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  let suppressHover = false

  const clearShow = () => {
    if (showTimer !== undefined) clearTimeout(showTimer)
    showTimer = undefined
  }
  const clearHide = () => {
    if (hideTimer !== undefined) clearTimeout(hideTimer)
    hideTimer = undefined
  }
  const onPointerOver = (event: PointerEvent) => {
    const anchor = anchorOf(event.target)
    if (!anchor || isOwnAnchor(anchor)) return
    if (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) return
    suppressHover = false
    suppressNativeFocus = false
    clearShow()
    clearHide()
    showTimer = setTimeout(() => {
      showTimer = undefined
      showNativeHover(anchor)
    }, HOVER_DELAY_MS)
  }
  const onPointerOut = (event: PointerEvent) => {
    const anchor = anchorOf(event.target)
    if (!anchor || isOwnAnchor(anchor)) return
    if (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) return
    clearShow()
    clearHide()
    hideTimer = setTimeout(() => {
      hideTimer = undefined
      if (overlayState.hover) updateOverlay({ hover: undefined })
    }, HOVER_CLOSE_DELAY_MS)
  }
  const onFocusIn = (event: FocusEvent) => {
    const anchor = anchorOf(event.target)
    if (!anchor || isOwnAnchor(anchor)) return
    if (suppressNativeFocus) {
      suppressNativeFocus = false
      return
    }
    if (suppressHover) {
      suppressHover = false
      return
    }
    clearShow()
    clearHide()
    showNativeHover(anchor)
  }
  const onFocusOut = (event: FocusEvent) => {
    const anchor = anchorOf(event.target)
    if (!anchor || isOwnAnchor(anchor)) return
    suppressHover = false
    suppressNativeFocus = false
    if (overlayState.hover) updateOverlay({ hover: undefined })
  }
  const onClick = (event: MouseEvent) => {
    const anchor = anchorOf(event.target)
    if (!anchor || isOwnAnchor(anchor)) return
    // 只接管普通左键点击；修饰键 / 中键保留宿主默认行为（与 DSH 原生链接一致）。
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    // N5：在链接上拖选文字后松手不触发导航（与 DSH 原生链接的选择语义一致）。
    if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.anchorNode && anchor.contains(selection.anchorNode)) {
        event.preventDefault()
        return
      }
    }
    event.preventDefault()
    event.stopPropagation()
    clearShow()
    clearHide()
    suppressHover = false
    updateOverlay({ hover: undefined })
    const href = anchor.getAttribute('href') ?? ''
    const target = parseAlflowUri(href)
    if (!target) return
    if (target.kind === 'ticket') {
      const directory = getTicketDirectorySnapshot()
      const handle = (candidates: TicketRefCandidate[]): void => {
        if (candidates.length === 1) {
          void openTicketReference(candidates[0]!.ticket.id, target.round, pushChatToast)
        } else if (candidates.length > 1) {
          openNativeMenu(anchor)
        }
        // 0 个候选：无操作、不报错（AC-4）。
      }
      const candidates = resolveTicketRefCandidates(directory.index, target.number, target.projectId)
      if (candidates.length > 0 || directory.status === 'ready') {
        handle(candidates)
      } else {
        void ensureTicketDirectory().then(() => {
          handle(resolveTicketRefCandidates(getTicketDirectorySnapshot().index, target.number, target.projectId))
        })
      }
      return
    }
    if (target.kind === 'session') {
      openSessionReference(sessionOpener, target.sessionId, pushChatToast, readChatArchivedSessionIds)
      return
    }
    if (target.kind === 'inbox') {
      openChatInbox(target.eventId)
      return
    }
    if (target.kind === 'project') {
      openChatProject(target.projectId)
      return
    }
    const candidates = resolveTicketRefCandidates(getTicketDirectorySnapshot().index, target.ticket, target.projectId)
    const ticketId = candidates[0]?.ticket.id ?? `#${target.ticket}`
    void openDocumentReference(ticketId, target.href)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    const menu = overlayState.menu
    if (menu) {
      // 原生链接候选的兜底（#164 QA B1）：焦点还在触发链接上时菜单自己的 keydown 收不到 Esc，
      // 由委托层关闭并把焦点还给链接；焦点已在菜单内时这里同样先于菜单处理，语义一致。
      event.preventDefault()
      event.stopPropagation()
      updateOverlay({ menu: undefined })
      suppressNativeFocus = true
      menu.anchor.focus()
      return
    }
    if (overlayState.hover) {
      event.preventDefault()
      suppressHover = true
      updateOverlay({ hover: undefined })
    }
  }
  const onScroll = () => {
    if (overlayState.hover) updateOverlay({ hover: undefined })
  }
  const onResize = () => {
    if (overlayState.hover) updateOverlay({ hover: undefined })
  }

  document.addEventListener('pointerover', onPointerOver, true)
  document.addEventListener('pointerout', onPointerOut, true)
  document.addEventListener('focusin', onFocusIn, true)
  document.addEventListener('focusout', onFocusOut, true)
  document.addEventListener('click', onClick, true)
  document.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', onResize)
  return () => {
    delegationStarted = false
    clearShow()
    clearHide()
    document.removeEventListener('pointerover', onPointerOver, true)
    document.removeEventListener('pointerout', onPointerOut, true)
    document.removeEventListener('focusin', onFocusIn, true)
    document.removeEventListener('focusout', onFocusOut, true)
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('scroll', onScroll, true)
    window.removeEventListener('resize', onResize)
    updateOverlay({ hover: undefined, menu: undefined, toast: undefined })
  }
}

/** shell.overlay 里的常驻浮层：原生链接 hover 预览 / 候选 / 轻提示。 */
export function NativeAlflowLinkOverlay() {
  const state = useSyncExternalStore(subscribeOverlay, getOverlay, getOverlay)
  const directory = useTicketDirectory()

  const hoverTarget = state.hover ? parseAlflowUri(state.hover.href) : undefined
  const menuTarget = state.menu ? parseAlflowUri(state.menu.href) : undefined
  const hoverCandidates = hoverTarget?.kind === 'ticket'
    ? resolveTicketRefCandidates(directory.index, hoverTarget.number, hoverTarget.projectId)
    : []
  const menuCandidates = menuTarget?.kind === 'ticket'
    ? resolveTicketRefCandidates(directory.index, menuTarget.number, menuTarget.projectId)
    : []

  const closeMenu = (reason: CandidateMenuCloseReason, refocus: boolean) => {
    const anchor = state.menu?.anchor
    updateOverlay({ menu: undefined })
    if (refocus && anchor) {
      // 焦点回到触发链接；抑制这一次 focus 立即重开预览。
      suppressNativeFocus = true
      anchor.focus()
    }
    void reason
  }

  const hoverLoading = hoverTarget?.kind === 'ticket'
    && hoverCandidates.length === 0
    && (directory.status === 'loading' || directory.status === 'empty')

  return (
    <>
      {state.hover && hoverTarget?.kind === 'ticket' && (hoverCandidates.length > 0 || hoverLoading) && (
        <FloatingLayer anchor={state.hover.rect} width={320} zIndex={40} role="tooltip" id="af-tooltip">
          <TaskRefHoverContent
            number={hoverTarget.number}
            candidates={hoverCandidates}
            currentProjectId={directory.index.currentProjectId}
            roleLabels={directory.roleLabels}
            round={hoverTarget.round}
            loading={hoverLoading}
          />
        </FloatingLayer>
      )}
      {state.menu && menuTarget?.kind === 'ticket' && menuCandidates.length > 0 && (
        <TaskRefCandidateMenu
          number={menuTarget.number}
          candidates={menuCandidates}
          currentProjectId={directory.index.currentProjectId}
          roleLabels={directory.roleLabels}
          round={menuTarget.round}
          anchor={state.menu.rect}
          anchorEl={state.menu.anchor}
          onChoose={(candidate) => {
            updateOverlay({ menu: undefined })
            chooseCandidate(candidate, menuTarget.round)
          }}
          onClose={closeMenu}
        />
      )}
      {state.toast && (
        <div
          role={state.toast.tone === 'error' ? 'alert' : 'status'}
          style={{
            ...AF_TOKENS,
            position: 'fixed',
            left: '50%',
            bottom: 96,
            transform: 'translateX(-50%)',
            zIndex: 50,
            maxWidth: 'min(720px, calc(100vw - 32px))',
            padding: '8px 12px',
            borderRadius: 12,
            border: '1px solid var(--af-border, rgba(127,127,127,.35))',
            background: 'var(--af-surface, #fff)',
            color: state.toast.tone === 'error' ? 'var(--af-danger, #c0392b)' : 'var(--af-text, #0f1115)',
            boxShadow: 'var(--af-shadow-soft, 0 2px 10px rgba(0,0,0,.06))',
            fontSize: 12,
            lineHeight: '18px',
          }}
        >
          {state.toast.text}
        </div>
      )}
    </>
  )
}

// ── 注册（由 client/index.tsx 在服务可用时调用） ────────────────────────────

interface SlotsLike {
  inject(name: string, setup: () => unknown): unknown
  register(options: Record<string, unknown>, component: (props: any) => React.ReactNode): unknown
}

export interface DshChatRefsContext {
  slots?: SlotsLike
  uiConversation?: { userText?: { register(rule: unknown): () => void | void } }
  effect?: (fn: () => unknown) => unknown
}

/**
 * 注册围栏卡片、用户文本 matcher/renderer、原生链接委托与 shell.overlay 浮层。
 * 任一步失败只影响该能力，不阻断工作台主面板。
 */
export function registerDshChatRefs(ctx: DshChatRefsContext): void {
  const { slots } = ctx
  if (!slots) return
  const effect = ctx.effect ?? ((fn: () => unknown) => fn())

  effect(() => slots.inject('conversation.chat.markdown.fence', () => slots.register({
    name: 'conversation.chat.markdown.fence',
    key: 'alflow-ticket',
    id: 'alflow.ticket-ref/fence',
  }, TicketFenceLayer)))

  effect(() => slots.inject('shell.overlay', () => slots.register({
    name: 'shell.overlay',
    id: 'alflow.ticket-ref/overlay',
  }, NativeAlflowLinkOverlay)))

  effect(() => startNativeAlflowLinkDelegation())

  const userText = ctx.uiConversation?.userText
  if (userText?.register) {
    effect(() => userText.register(ticketRefUserTextRule))
    effect(() => slots.inject('conversation.user.text.node', () => slots.register({
      name: 'conversation.user.text.node',
      key: 'alflow-ticket',
      priority: 100,
    }, TicketUserTextNode)))
  }
}
