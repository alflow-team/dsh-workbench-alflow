// #150 S2：远程预览控件（单控件 · 状态即文案 · 色阶五档只做边框底色）。
// 落位：TicketEnvSection「状态：」行之前；只在本票有 staticDir 且产物存在时渲染。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Ticket } from '../src/domain/types'
import {
  remotePreviewIsDue,
  remotePreviewIsHttpUrl,
  remotePreviewToneColor,
  remotePreviewView,
} from '../src/domain/remote-preview'
import { command } from './api'

export interface RemotePreviewControlProps {
  ticket: Ticket
  /** env.status 返回的配对状态：未配对 → unpaired。 */
  paired: boolean
  /** 当前 env lease 状态（waiting 恢复时自动继续）。 */
  envStatus?: string
  /** 本机预览 URL（ready(local)「打开预览」用）。 */
  localUrl?: string
  onChanged: () => Promise<void>
  /** unpaired 点击 → 打开既有「多设备共享」登录入口。 */
  onOpenSharing?: () => void
  /** 测试注入时钟。 */
  nowProvider?: () => number
}

const FLOW_KEYFRAMES = '@keyframes af-rp-flow{0%{left:-40%}100%{left:100%}}'

export function RemotePreviewControl(props: RemotePreviewControlProps) {
  const { ticket, paired, envStatus, localUrl, onChanged, onOpenSharing } = props
  const nowRef = useRef(props.nowProvider ?? (() => Date.now()))
  const [now, setNow] = useState<number>(() => nowRef.current())
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [noticeVisible, setNoticeVisible] = useState(true)
  const [copied, setCopied] = useState(false)
  const dueKeyRef = useRef('')

  const record = ticket.remotePreview
  const view = useMemo(
    () => remotePreviewView(record, { now, paired }),
    [record, now, paired],
  )
  // PRD §5.2：状态变更时高亮 10s（changedAt 是持久化字段，每次转移都会刷新）。
  const highlighted = record?.changedAt !== undefined && now >= record.changedAt && now - record.changedAt < 10_000

  // 1s tick：倒计时 / 耗时 / expiresAt。
  useEffect(() => {
    const timer = setInterval(() => setNow(nowRef.current()), 1000)
    return () => clearInterval(timer)
  }, [])

  // notice 10s 后淡出（主行 tips 不动）。
  const noticeKey = record?.notice ? `${record.notice.count}:${record.notice.tickets.map((t) => t.ticketId).join(',')}` : ''
  useEffect(() => {
    if (!noticeKey) return
    setNoticeVisible(true)
    const timer = setTimeout(() => setNoticeVisible(false), 10_000)
    return () => clearTimeout(timer)
  }, [noticeKey])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  useEffect(() => {
    setActionError('')
  }, [view.state])

  // 客户端调度（面板可见时才计时 / 触发；重开面板已过点即触发）：
  //   ready(local, storage|active) 到 retryAt → 自动重传；limited 到点 → 自动重传；expiresAt 到点 → expired。
  useEffect(() => {
    if (typeof document !== 'undefined' && document.hidden) return
    const rec = ticket.remotePreview
    if (!rec) return
    if (rec.state === 'waiting') {
      if (envStatus !== 'active' && envStatus !== 'failed') return
      const key = `wait:${ticket.id}:${envStatus}`
      if (dueKeyRef.current === key) return
      dueKeyRef.current = key
      void command({ op: 'ticket.remotePreview.run', input: { ticketId: ticket.id, trigger: 'click' } })
        .then(() => onChanged())
        .catch(() => undefined)
      return
    }
    const due = remotePreviewIsDue(rec, now)
    if (!due) return
    const key = `${due}:${ticket.id}:${due === 'expire' ? rec.expiresAt : rec.retryAt}`
    if (dueKeyRef.current === key) return
    dueKeyRef.current = key
    const call = due === 'expire'
      ? command({ op: 'ticket.remotePreview.expire', input: { ticketId: ticket.id } })
      : command({ op: 'ticket.remotePreview.run', input: { ticketId: ticket.id, trigger: due === 'retry' ? 'auto' : 'limited' } })
    void call.then(() => onChanged()).catch(() => undefined)
  }, [now, ticket.id, ticket.remotePreview, envStatus, onChanged])

  const tone = remotePreviewToneColor(view.tone)
  const clickable = !view.disabled && !busy
  const onMainClick = async () => {
    if (!clickable) return
    if (view.state === 'unpaired') {
      onOpenSharing?.()
      return
    }
    if (view.opens) {
      const url = view.state === 'ready' && record?.readyMode === 'remote' ? record.url : localUrl
      if (url && remotePreviewIsHttpUrl(url) && typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer')
      return
    }
    setBusy(true)
    setActionError('')
    try {
      const res = await command<{ action?: string }>({ op: 'ticket.remotePreview.run', input: { ticketId: ticket.id, trigger: 'click' } })
      if (!res.ok) {
        setActionError(res.error?.message ?? '操作没成功，请再试一次')
        return
      }
      await onChanged()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '操作没成功，请再试一次')
    } finally {
      setBusy(false)
    }
  }

  const copyLink = async () => {
    const url = record?.url
    if (!url || !remotePreviewIsHttpUrl(url)) return
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  const showNotice = noticeVisible && !!view.notice
  // 倒计时 / 秒数每秒刷新：进度态容器 aria-live=off，另用只随状态变化的 sr-only 文案播报一次。
  const ticking = view.state === 'building' || view.state === 'uploading' || view.state === 'deploying' || view.state === 'limited'
  const style: React.CSSProperties = {
    minWidth: 96,
    padding: '3px 10px',
    fontSize: 12,
    lineHeight: '18px',
    borderRadius: 8,
    border: `1px solid ${tone.border}`,
    background: tone.background,
    color: tone.color,
    whiteSpace: 'nowrap',
    textAlign: 'center',
    position: 'relative',
    overflow: 'hidden',
    cursor: view.disabled ? 'default' : 'pointer',
    fontVariantNumeric: 'tabular-nums',
    boxSizing: 'border-box',
  }

  return (
    <div
      data-testid="remote-preview"
      data-state={view.state}
      data-tone={view.tone}
      style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minHeight: 26, marginBottom: 6 }}
    >
      <style>{FLOW_KEYFRAMES}</style>
      <button
        type="button"
        data-testid="remote-preview-main"
        data-tone={view.tone}
        aria-disabled={view.disabled || busy ? true : undefined}
        aria-busy={view.busy ? true : undefined}
        title={view.detail}
        onClick={() => void onMainClick()}
        style={style}
      >
        {view.button}
        {view.busy && view.progress === undefined && (
          <span aria-hidden style={{ position: 'absolute', left: 0, bottom: 0, height: 2, width: '40%', background: 'var(--af-accent)', animation: 'af-rp-flow 1.2s linear infinite' }} />
        )}
        {view.state === 'uploading' && view.progress !== undefined && (
          <span aria-hidden style={{ position: 'absolute', left: 0, bottom: 0, height: 2, width: `${Math.round(view.progress * 100)}%`, background: 'var(--af-accent)', transition: 'width 200ms linear' }} />
        )}
      </button>
      <span
        data-testid="remote-preview-tips"
        data-highlight={highlighted ? 'true' : undefined}
        role="status"
        aria-live={ticking ? 'off' : 'polite'}
        title={view.detail}
        style={{
          flex: '1 1 160px',
          minWidth: 0,
          fontSize: 12,
          lineHeight: '18px',
          color: 'var(--af-text-2)',
          fontVariantNumeric: 'tabular-nums',
          ...(highlighted ? { background: 'var(--af-accent-soft)', borderRadius: 4 } : {}),
        }}
      >
        {showNotice && (
          <span data-testid="remote-preview-notice" style={{ display: 'inline-block', padding: '0 6px', marginRight: 6, borderRadius: 4, background: 'var(--af-ok-soft)', color: 'var(--af-text)', whiteSpace: 'nowrap' }}>
            {view.notice}
          </span>
        )}
        {view.tips}
      </span>
      {ticking && (
        <span aria-live="polite" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' }}>
          {view.button}
        </span>
      )}
      {actionError && (
        <span data-testid="remote-preview-action-error" role="alert" style={{ fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2)' }}>
          {actionError}
        </span>
      )}
      {view.copyLink && record?.url && remotePreviewIsHttpUrl(record.url) && (
        <button
          type="button"
          data-testid="remote-preview-copy"
          onClick={() => void copyLink()}
          style={{ border: 'none', background: 'transparent', color: 'var(--af-accent)', fontSize: 12, textDecoration: 'underline', cursor: 'pointer', padding: 0 }}
        >
          {copied ? '已复制' : '复制链接'}
        </button>
      )}
    </div>
  )
}
