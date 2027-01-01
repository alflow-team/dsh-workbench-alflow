// 任务详情：占满整个工作台面板（不再是看板旁边的窄抽屉）。
// 顶栏：返回 / 编号 / 当前节点 / 优先级 / 归档 / 删除；正文两列：
//   主列 = 标题描述 +「过程记录」时间流（轮次 / 对话 / 系统事件三层，按时间倒序）；侧列 = 流转 + 环境 + 合并。
// 节点轮次来自 ticket.nodeRounds：历史轮次 + 最新一轮，老票缺的轮次由 host 第一次打开时按活动流找回。
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Activity, ExecutionRecord, NodeRoundView, Project, RuntimeView, StopStatus, StopStatusKind, Ticket, TicketExecutionKind, TicketExecutionStatus, Transcript, TranscriptItem, WorkflowDef } from './api'
import { CHILD_BUCKET_LABEL, INTEGRATION_SKIP_CONTAINED, MODE_LABEL, PRIORITY_LABEL, SYSTEM_LABEL, childDeliveryLabel, childProgress, columnLabel, command, conversationToolLabel, executionDeviceLabel, gateTargets, isGateStep, isUserGateTicket, keyOutputItems, legalTargets, newestFirst, processStepItems, processStepSummary, remainingSteps, roundStatusColor, waitReasonOf } from './api'
import { sortSubtasks, subtaskNodeLabel, subtaskRunBadge } from './subtask-list'
import { EXEC_BADGE_STYLE } from './status-badge'
import { SkipRemainingDialog } from './skip-dialog'
import { EffectConfirmationPanel } from './runtime-banner'
import { confirmFactKey, messageTypeLabel, pendingUserQuestions, runConfirmReply, todoTime, userTodoBadgeForTicket, userTodosFrom, type UserMessageRecord } from './user-inbox'
import { TicketEnvSection } from './env'
import { RichText } from './rich-text'
import { DeliverySection, SubtaskDelivery } from './delivery'
import { CompletionTag } from './completion-tag'
import { localPathForFile, openDocHref, setDocNotice as installDocNoticeSink, setDocTarget, type DocNotice, type OpenDocOutcome } from './open'
import { clearReplyDraft, isEmptyReplyDraft, loadReplyDraft, saveReplyDraft } from './reply-draft'
import { buildTaskTimeline, buildTaskTrace, type TaskTraceTimelineItem } from './task-trace'
import { AiDecisionRow } from './ai-decision'
import { BlockedReportCard } from './blocked-report'
import { TRANSCRIPT_CONCURRENCY, createTranscriptScheduler, isReadableRound, visibleTranscriptSignature, type TranscriptScheduler } from './transcript-queue'
import { TRACE_PAGE_SIZE, traceLimitForIndex, tracePage } from './trace-paging'
import { TRACE_CLAMP_LINES, groupProcessTimeline, isAiDecisionActivity, likelyTraceClamped, processEventLabel, processEventTone, summarizeProcessTimeline, traceClockText, traceDateKey, traceDayLabel, traceDurationText, traceFullTime, type ProcessTimelineEntry } from './process-log'
import { sessionBridgePolicy } from '../src/domain/session-bridge'
import { envTemplateIsNoPreview } from '../src/env/template'
import { envTemplateHasStaticDir } from '../src/domain/remote-preview'
import { repositoryDisplayName } from '../src/domain/preview-commits'
import { navigateFromUi, showTicketSessionGuarded } from './navigation'
import { useEnterSubmit } from './enter-submit'

interface MergeCheckView {
  ok: boolean
  reasons: string[]
  warnings: string[]
  commits: string[]
  diffStat: string
  conflictFiles: string[]
  behind: number
  ahead: number
  /** #30 父任务的子任务清单（merge_check 返回）。 */
  children?: Array<{ ticketId: string; number: number; status: string; branch?: string; contained: boolean; onMain: boolean; qaVerdict?: 'pass' | 'fail'; worktreeDirty: boolean; conflictFiles: string[] }>
}

interface ServiceLike {
  showSession(sessionId: string): void
  /** DSH 归档会话 id（#16 §3.3 预检）；旧壳没有就不预检。 */
  archivedSessionIds?(): string[]
  currentSession?(): string | undefined
  workspaceFor?(sessionId: string): { path?: string } | undefined
  /** DSH 宿主工作台归属校验：true = 该会话绑定在当前工作台上，留在主视图不会触发退出工作台。 */
  ownsSession?(sessionId: string): boolean
}

const btn: React.CSSProperties = { padding: '4px 10px', fontSize: 13, lineHeight: '20px', borderRadius: 8, whiteSpace: 'nowrap', cursor: 'pointer' }
const ghostBtn: React.CSSProperties = { ...btn, background: 'transparent', border: '1px solid var(--af-border-soft)' }
/** 文字链式小按钮（重试 / 关闭），颜色随所在行。 */
const linkBtn: React.CSSProperties = { padding: 0, border: 0, background: 'transparent', color: 'inherit', textDecoration: 'underline', fontSize: 'inherit', lineHeight: 'inherit', cursor: 'pointer' }
const moveBtn: React.CSSProperties = { ...btn, background: 'var(--af-accent-soft)', border: '1px solid var(--af-accent)', color: 'var(--af-accent)' }
const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }
const roundKey = (nodeId: string, round: number) => `${nodeId}#${round}`
const kTokens = (n?: number) => (typeof n === 'number' && n > 0 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : '')
const usageLine = (u?: NodeRoundView['usage']) =>
  [
    kTokens(u?.inputTokens) && `输入 ${kTokens(u?.inputTokens)}`,
    kTokens(u?.cacheReadTokens) && `缓存 ${kTokens(u?.cacheReadTokens)}`,
    kTokens(u?.outputTokens) && `输出 ${kTokens(u?.outputTokens)}`,
  ]
    .filter(Boolean)
    .join(' · ')
const STOP_STYLE: Record<StopStatusKind, { color: string; bg: string; border: string }> = {
  waiting_feedback: { color: 'var(--af-warn)', bg: 'var(--af-warn-soft)', border: 'var(--af-warn)' },
  waiting_env: { color: 'var(--af-accent)', bg: 'var(--af-accent-soft)', border: 'var(--af-accent)' },
  error_blocked: { color: 'var(--af-danger)', bg: 'var(--af-danger-soft)', border: 'var(--af-danger)' },
  stopped: { color: 'var(--af-text)', bg: 'var(--af-surface-2)', border: 'var(--af-border)' },
}
const EXEC_STYLE: Record<TicketExecutionKind, { color: string; bg: string; border: string }> = {
  running: { color: 'var(--af-accent)', bg: 'var(--af-accent-soft)', border: 'var(--af-accent)' },
  waiting_feedback: { color: 'var(--af-warn)', bg: 'var(--af-warn-soft)', border: 'var(--af-warn)' },
  waiting_env: { color: 'var(--af-accent)', bg: 'var(--af-accent-soft)', border: 'var(--af-accent)' },
  waiting_children: { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.10)', border: 'var(--af-border)' },
  waiting_advance: { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.10)', border: 'var(--af-border)' },
  waiting_dispatch: { color: 'var(--af-warn)', bg: 'var(--af-warn-soft)', border: 'var(--af-warn)' },
  not_started: { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.08)', border: 'var(--af-border)' },
  error_blocked: { color: 'var(--af-danger)', bg: 'var(--af-danger-soft)', border: 'var(--af-danger)' },
  stopped: { color: 'var(--af-text-2)', bg: 'var(--af-surface-2)', border: 'var(--af-border)' },
}

/** 一节：细分隔线 + 小标题（右侧可放该节的主操作）。
 *
 * `collapsible`：任务正文下面的横向折叠节（流转 / 环境 / 测试环境 / 合并），默认收起、点标题展开。 */
function Section(props: { title: string; right?: React.ReactNode; children: React.ReactNode; collapsible?: boolean; titleStyle?: React.CSSProperties }) {
  if (props.collapsible) {
    return (
      <details style={{ borderTop: '1px solid var(--af-border-soft)', paddingTop: 10, marginTop: 10, flex: '1 1 260px', minWidth: 240 }}>
        <summary style={{ fontSize: 13, fontWeight: 600, opacity: 0.72, cursor: 'pointer' }}>{props.title}</summary>
        <div style={{ marginTop: 8 }}>
          {props.right && <div style={{ marginBottom: 6 }}>{props.right}</div>}
          {props.children}
        </div>
      </details>
    )
  }
  return (
    <section style={{ borderTop: '1px solid var(--af-border-soft)', paddingTop: 12, marginTop: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 600, opacity: 0.72, ...props.titleStyle }}>{props.title}</span>
        {props.right}
      </div>
      {props.children}
    </section>
  )
}

const SUBTASK_DONE_BADGE = { color: 'var(--af-ok)', bg: 'var(--af-ok-soft, rgba(31,157,85,.12))' }
const SUBTASK_CANCELLED_BADGE = { color: 'var(--af-text-2)', bg: 'rgba(127,127,127,0.10)' }

/** #85 任务详情：完整子任务列表（整体一个列表，默认展开，不按节点 / 状态分组）。 */
export function SubtaskList(props: {
  subtasks: Ticket[]
  executionStatuses?: Record<string, TicketExecutionStatus>
  onOpenTicket?: (id: string) => void
}) {
  const { subtasks, executionStatuses, onOpenTicket } = props
  return (
    <div data-testid="subtask-list" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      {subtasks.map((child) => {
        const node = subtaskNodeLabel(child)
        const run = subtaskRunBadge(child, executionStatuses?.[child.id])
        const runStyle = run
          ? run.kind === 'done'
            ? SUBTASK_DONE_BADGE
            : run.kind === 'cancelled'
              ? SUBTASK_CANCELLED_BADGE
              : EXEC_BADGE_STYLE[run.kind]
          : undefined
        return (
          <button
            key={child.id}
            type="button"
            data-subtask-row={child.id}
            disabled={!onOpenTicket}
            onClick={onOpenTicket ? () => onOpenTicket(child.id) : undefined}
            title={`打开子任务 #${child.number}`}
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'baseline',
              gap: '3px 8px',
              width: '100%',
              boxSizing: 'border-box',
              textAlign: 'left',
              font: 'inherit',
              fontSize: 12,
              lineHeight: 1.5,
              color: 'inherit',
              background: 'var(--af-surface-2)',
              border: '1px solid var(--af-border-soft)',
              borderRadius: 8,
              padding: '7px 10px',
              cursor: onOpenTicket ? 'pointer' : 'default',
            }}
          >
            <span
              data-subtask-node-label={child.id}
              title={`当前节点：${node}`}
              style={{
                flexShrink: 0,
                whiteSpace: 'nowrap',
                fontSize: 11,
                lineHeight: 1.4,
                padding: '0 6px',
                borderRadius: 6,
                border: '1px solid var(--af-border-soft)',
                background: 'rgba(127,127,127,0.08)',
                color: 'var(--af-text-2)',
              }}
            >
              {node}
            </span>
            <span style={{ flexShrink: 0, opacity: 0.55 }}>#{child.number}</span>
            <span style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{child.title}</span>
            {run && runStyle && (
              <span
                style={{
                  flexShrink: 0,
                  fontSize: 11,
                  fontWeight: 600,
                  lineHeight: 1.4,
                  borderRadius: 999,
                  padding: '1px 8px',
                  whiteSpace: 'nowrap',
                  color: runStyle.color,
                  background: runStyle.bg,
                }}
              >
                {run.label}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

function LoadingSpinner({ label, size = 11 }: { label?: string; size?: number }) {
  return (
    <span
      role="status"
      aria-label={label ?? '正在加载'}
      title={label ?? '正在加载'}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}
    >
      <span
        className="af-rec-spinner"
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          borderRadius: '50%',
          border: '2px solid var(--af-border)',
          borderTopColor: 'var(--af-accent)',
          display: 'inline-block',
          flexShrink: 0,
        }}
      />
      {label && <span>{label}</span>}
    </span>
  )
}

function summaryLine(text: string, max = 160): string {
  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value && !value.startsWith('```')) ?? ''
  const normalized = line.replace(/\*\*/g, '').replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim()
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized
}

function runningStepText(item: TranscriptItem | undefined): string {
  if (item?.kind === 'reasoning') return '正在思考'
  if (item?.kind === 'tool') {
    const label = conversationToolLabel(item.tool, item.text)
    return ['读取文件', '读取图片', '搜索', '搜索网页', '访问网页', '写入文件', '编辑文件', '运行命令', '运行代码'].includes(label)
      ? `正在${label}`
      : '正在调用工具'
  }
  if (item?.kind === 'result') return '正在继续处理'
  return '正在分析请求'
}

/** DSH 会话同款折叠行：一行动作标题 + 摘要，点开才展示正文。 */
function StepDisclosure(props: {
  title: string
  summary?: string
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  const { title, summary, open, onToggle, children } = props
  const bodyId = useId()
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggle}
        style={{
          width: '100%',
          minHeight: 28,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '0 4px',
          border: 'none',
          background: 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          textAlign: 'left',
          fontFamily: 'inherit',
          borderRadius: 8,
        }}
      >
        <span aria-hidden="true" style={{ width: 12, flexShrink: 0, fontSize: 12, color: 'var(--af-text-2)', textAlign: 'center' }}>
          {open ? '▾' : '▸'}
        </span>
        <span style={{ flexShrink: 0, fontSize: 12, fontWeight: 600, color: 'var(--af-text-2)' }}>{title}</span>
        {summary && (
          <span
            title={summary}
            style={{ minWidth: 0, fontSize: 12, color: 'var(--af-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {summary}
          </span>
        )}
      </button>
      {open && (
        <div id={bodyId} style={{ marginLeft: 18, marginTop: 2, marginBottom: 4, paddingLeft: 10, borderLeft: '2px solid var(--af-border-soft)' }}>
          {children}
        </div>
      )}
    </div>
  )
}

function ReasoningStepRow({ item, ticketId }: { item: TranscriptItem; ticketId: string }) {
  const [open, setOpen] = useState(false)
  return (
    <StepDisclosure title="思考" summary={summaryLine(item.text)} open={open} onToggle={() => setOpen((value) => !value)}>
      <div style={{ paddingBottom: 4, color: 'var(--af-text-2)' }}>
        <RichText text={item.text} ticketId={ticketId} style={{ fontSize: 12, lineHeight: 1.55 }} />
      </div>
    </StepDisclosure>
  )
}

function ResultStepRow({ item }: { item: TranscriptItem }) {
  const [open, setOpen] = useState(false)
  const exit = item.exitCode !== undefined && item.exitCode !== null
    ? `退出码 ${item.exitCode}`
    : item.isError ? '执行失败' : ''
  const summary = [exit, summaryLine(item.text) || '无输出'].filter(Boolean).join(' · ')
  return (
    <StepDisclosure title="输出" summary={summary} open={open} onToggle={() => setOpen((value) => !value)}>
      <pre
        style={{
          ...mono,
          margin: '2px 0 4px',
          padding: '7px 8px',
          borderRadius: 6,
          background: item.isError ? 'rgba(192,57,43,0.08)' : 'rgba(127,127,127,0.07)',
          color: item.isError ? 'var(--af-danger)' : undefined,
          fontSize: 12,
          lineHeight: 1.5,
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
          maxHeight: 260,
          overflow: 'auto',
        }}
      >
        {item.text || '无输出'}
      </pre>
    </StepDisclosure>
  )
}

function ProcessItemRow({ item, ticketId }: { item: TranscriptItem; ticketId: string }) {
  if (item.kind === 'reasoning') return <ReasoningStepRow item={item} ticketId={ticketId} />
  if (item.kind === 'result') return <ResultStepRow item={item} />
  const title = item.kind === 'tool' ? conversationToolLabel(item.tool, item.text) : '任务'
  const rawSummary = item.kind === 'task' ? summaryLine(item.text, 240) : item.text.trim()
  const genericCall = item.kind === 'tool' && /^(?:[A-Za-z0-9_]+ · )?[A-Za-z0-9_]+\(…\)$/.test(rawSummary)
  const summary = (genericCall ? '' : rawSummary) || (item.kind === 'task' ? '已收到任务' : '已调用')
  return (
    <div
      title={item.kind === 'task' ? item.text : summary}
      style={{ minHeight: 26, display: 'flex', alignItems: 'center', gap: 6, padding: '3px 2px', fontSize: 12 }}
    >
      <span aria-hidden="true" style={{ width: 12, flexShrink: 0, textAlign: 'center', color: 'var(--af-text-2)' }}>•</span>
      <span style={{ flexShrink: 0, fontWeight: 600, color: 'var(--af-text-2)' }}>{title}</span>
      <span style={{ minWidth: 0, color: 'var(--af-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary}</span>
    </div>
  )
}

// #156 过程记录：所有元信息 12px 实色（--af-text-2），不再用 opacity 承载信息。
const traceSegmentBtn: React.CSSProperties = { height: 28, padding: '0 10px', border: 0, borderRadius: 0, background: 'var(--af-surface)', color: 'var(--af-text-2)', fontSize: 12, lineHeight: '18px', cursor: 'pointer' }
const traceSegmentActive: React.CSSProperties = { background: 'var(--af-accent-soft)', color: 'var(--af-accent)', fontWeight: 600 }
const traceChipStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  height: 20,
  padding: '0 7px',
  border: '1px solid var(--af-border-soft)',
  borderRadius: 999,
  background: 'var(--af-surface-2)',
  color: 'var(--af-text-2)',
  fontSize: 12,
  lineHeight: 1,
  whiteSpace: 'nowrap',
  maxWidth: '100%',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
}
const traceActionBtn: React.CSSProperties = { ...btn, minHeight: 28, padding: '0 10px', fontSize: 12, lineHeight: '18px', borderRadius: 8, border: '1px solid var(--af-border)' }
const traceLinkBtn: React.CSSProperties = { minHeight: 28, padding: '0 6px', border: 0, background: 'transparent', color: 'var(--af-accent)', fontSize: 12, lineHeight: '18px', cursor: 'pointer', borderRadius: 8 }
const traceTalkGrid: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'auto auto 1fr', gap: '6px 8px', alignItems: 'start', padding: '6px 10px', borderLeft: '2px solid var(--af-border-soft)', borderRadius: '0 8px 8px 0', minWidth: 0 }

/** #156：轮次展示状态推导（与旧渲染逻辑一致，仅抽成纯函数供默认折叠策略复用）。 */
function traceRoundFlags(r: NodeRoundView) {
  const isRemote = r.remote === true
  const isRecordOnly = !isRemote && !r.sessionId && !r.bindPending
  const isSuperseded = !!r.supersededAt
  const isInterrupted = !!r.interruptedAt
  const isStuck = r.state === 'stuck'
  const isUnbound = !isRemote && !isRecordOnly && !r.finishedAt && !isSuperseded && !isInterrupted && (r.bindPending || !r.sessionId)
  const isRunning = !isRecordOnly && !r.finishedAt && !isSuperseded && !isInterrupted && !isStuck && (isRemote ? r.live === true : r.live !== false)
  const isStopped = !isRemote && !isRecordOnly && !r.finishedAt && !isSuperseded && !isInterrupted && r.live === false
  return { isRemote, isRecordOnly, isSuperseded, isInterrupted, isStuck, isUnbound, isRunning, isStopped }
}

function TraceTime({ at, now, note }: { at: number; now: number; note?: string }) {
  const full = traceFullTime(at)
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={note ? `${full} · ${note}` : full}
      aria-label={note ? `${full}（${note}）` : full}
      style={{ fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
    >
      {traceClockText(at, now)}
    </time>
  )
}

/** #156 长文折叠：默认最多 4 行，只有真的被截断才出现「展开全文（N 字）」。 */
function TraceClampText(props: {
  clampKey: string
  text: string
  ticketId: string
  expanded: boolean
  onToggle: () => void
  fontSize?: number
  lineHeight?: number
}) {
  const { clampKey, text, ticketId, expanded, onToggle, fontSize = 14, lineHeight = 1.65 } = props
  const textId = `af-clamp-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const ref = useRef<HTMLDivElement | null>(null)
  const [measured, setMeasured] = useState<boolean | null>(null)
  useEffect(() => {
    // 展开态是全文：此时不能重新测量（否则会把「曾被截断」误判成 false，收起按钮消失）。
    if (expanded) return
    const el = ref.current
    if (!el) return
    const measure = () => {
      const style = window.getComputedStyle(el)
      const lineHeightPx = Number.parseFloat(style.lineHeight)
      const max = Number.isFinite(lineHeightPx) && lineHeightPx > 0
        ? lineHeightPx * TRACE_CLAMP_LINES
        : fontSize * lineHeight * TRACE_CLAMP_LINES
      setMeasured(el.scrollHeight > max + 1)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text, expanded, fontSize, lineHeight])
  const truncated = measured ?? likelyTraceClamped(text)
  const clampStyle: React.CSSProperties = expanded ? {} : {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: TRACE_CLAMP_LINES,
    overflow: 'hidden',
    maxHeight: `${lineHeight * TRACE_CLAMP_LINES}em`,
  }
  return (
    <div data-trace-clamp={clampKey} style={{ minWidth: 0 }}>
      <div
        id={textId}
        ref={ref}
        style={{ maxWidth: 960, fontSize, lineHeight, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', ...clampStyle }}
      >
        <RichText text={text} ticketId={ticketId} style={{ fontSize, lineHeight }} />
      </div>
      {truncated && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={textId}
          onClick={onToggle}
          style={{ ...traceLinkBtn, marginLeft: -6 }}
        >
          {expanded ? '收起' : `展开全文（${text.length} 字）`}
        </button>
      )}
    </div>
  )
}

/** 对话（次层）：角色 chip + 时间 + 正文。一行只保留一个角色概念（不渲染旧 actor pill）。 */
function TraceTalkRow(props: {
  activity: Activity
  ticketId: string
  nodeText?: string
  now: number
  expanded: boolean
  onToggle: () => void
}) {
  const { activity, ticketId, nodeText, now, expanded, onToggle } = props
  const actor = activity.actor === 'user' ? '你' : activity.actor === 'main' ? 'main' : '系统'
  const chip = nodeText ? `${actor} · ${nodeText}` : actor
  const isUser = activity.actor === 'user' || activity.type === 'reply'
  return (
    <div
      className="af-trace-talk"
      style={{ ...traceTalkGrid, ...(isUser ? { borderLeftColor: 'var(--af-accent)', background: 'var(--af-accent-soft)' } : null) }}
    >
      <span
        title={chip}
        style={{ ...traceChipStyle, ...(isUser ? { color: 'var(--af-accent)', borderColor: 'color-mix(in srgb, var(--af-accent) 30%, transparent)' } : null) }}
      >
        {chip}
      </span>
      <TraceTime at={activity.at} now={now} />
      <div className="af-trace-talk-body" style={{ minWidth: 0 }}>
        {activity.text ? (
          <TraceClampText
            clampKey={`interaction:${activity.id}`}
            text={activity.text}
            ticketId={ticketId}
            expanded={expanded}
            onToggle={onToggle}
            fontSize={13}
            lineHeight={1.6}
          />
        ) : null}
      </div>
    </div>
  )
}

/** 执行记录（主层轻量）：chip「执行记录 · <角色>」+ 时间 + 正文。 */
function ExecutionRecordCard(props: {
  record: ExecutionRecord
  ticketId: string
  deviceNames?: Record<string, string>
  role: string
  now: number
  expanded: boolean
  onToggle: () => void
}) {
  const { record, ticketId, deviceNames, role, now, expanded, onToggle } = props
  if (record.kind === 'reasoning') {
    return (
      <div style={{ borderLeft: '2px solid var(--af-border-soft)', padding: '3px 0 3px 8px' }}>
        <ReasoningStepRow item={{ kind: 'reasoning', at: record.at, text: record.text }} ticketId={ticketId} />
      </div>
    )
  }
  let device: string | undefined
  return (
    <div className="af-trace-talk" style={{ ...traceTalkGrid, borderLeftColor: 'var(--af-accent)' }}>
      <span style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <span style={{ ...traceChipStyle, color: 'var(--af-accent)', borderColor: 'color-mix(in srgb, var(--af-accent) 30%, transparent)' }}>
          执行记录 · {role}
        </span>
        {device && <span style={{ fontSize: 12, color: 'var(--af-text-2)' }}>来自「{device}」</span>}
      </span>
      <TraceTime at={record.at} now={now} />
      <div className="af-trace-talk-body" style={{ minWidth: 0 }}>
        <TraceClampText
          clampKey={`record:${record.id}`}
          text={record.text}
          ticketId={ticketId}
          expanded={expanded}
          onToggle={onToggle}
          fontSize={13}
          lineHeight={1.6}
        />
      </div>
    </div>
  )
}

/** 关键事件（永不折叠）：类型文字标签 + 时间 + 原文。 */
function TraceKeyEventRow({ activity, ticketId, now }: { activity: Activity; ticketId: string; now: number }) {
  const tone = processEventTone(activity.type as string)
  const color = tone === 'ok' ? 'var(--af-ok)' : tone === 'danger' ? 'var(--af-danger)' : tone === 'warn' ? 'var(--af-warn)' : 'var(--af-text-2)'
  return (
    <div
      className="af-trace-talk"
      style={{ ...traceTalkGrid, borderLeftColor: color, ...(tone === 'danger' ? { background: 'var(--af-danger-soft)' } : null) }}
    >
      <span style={{ fontSize: 12, fontWeight: 600, lineHeight: '18px', color, whiteSpace: 'nowrap' }}>
        {processEventLabel(activity.type as string)}
      </span>
      <TraceTime at={activity.at} now={now} />
      <div className="af-trace-talk-body" style={{ minWidth: 0 }}>
        <RichText text={activity.text || ''} ticketId={ticketId} style={{ fontSize: 12, lineHeight: 1.5 }} />
      </div>
    </div>
  )
}

/** 一般系统事件组（默认折叠）：组头显示条数与时间范围，展开后逐条可读。 */
function TraceEventGroupRow(props: {
  group: Extract<ProcessTimelineEntry, { kind: 'event-group' }>
  ticketId: string
  now: number
  open: boolean
  onToggle: () => void
}) {
  const { group, ticketId, now, open, onToggle } = props
  const listId = `af-trace-evg-${group.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  const newest = group.items[0]!
  const oldest = group.items[group.items.length - 1]!
  const range = group.items.length > 1
    ? `${traceClockText(oldest.at, now)} – ${traceClockText(newest.at, now)}`
    : traceClockText(newest.at, now)
  const rangeTitle = group.items.length > 1
    ? `${traceFullTime(oldest.at)} – ${traceFullTime(newest.at)}`
    : traceFullTime(newest.at)
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={onToggle}
        style={{
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, width: '100%', minHeight: 28,
          padding: '0 8px', border: 0, background: 'transparent', color: 'var(--af-text-2)',
          fontSize: 12, cursor: 'pointer', textAlign: 'left', borderRadius: 8,
        }}
      >
        <span aria-hidden="true" style={{ fontSize: 12, lineHeight: '18px' }}>{open ? '▾' : '▸'}</span>
        <span>流程变化 <b style={{ fontWeight: 600, color: 'var(--af-text)' }}>{group.items.length}</b> 条</span>
        <span title={rangeTitle} style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{range}</span>
      </button>
      {open && (
        <ul id={listId} style={{ margin: '4px 0 0', padding: '0 0 0 8px', listStyle: 'none', borderLeft: '2px solid var(--af-border-soft)' }}>
          {group.items.map((item) => (
            <li
              key={item.id}
              className="af-trace-talk"
              style={{ ...traceTalkGrid, padding: '4px 8px', borderLeft: 'none', borderRadius: 0 }}
            >
              <TraceTime at={item.at} now={now} />
              <span style={{ fontSize: 12, fontWeight: 600, lineHeight: '18px', color: 'var(--af-text-2)', whiteSpace: 'nowrap' }}>
                {processEventLabel(item.activity.type as string)}
              </span>
              <div className="af-trace-talk-body" style={{ minWidth: 0 }}>
                <RichText text={item.activity.text || ''} ticketId={ticketId} style={{ fontSize: 12, lineHeight: 1.5 }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function Detail(props: {
  ticket: Ticket
  project?: Project
  workflows?: WorkflowDef[]
  roleLabel?: Record<string, string>
  /** #131：服务端已过滤的 canonical 用户待办（本轮 pending）；详情徽标 / 父任务发现只读这里。 */
  userTodos?: UserMessageRecord[]
  activities: Activity[]
  service?: ServiceLike
  onChanged: () => Promise<void>
  onClose: () => void
  onError: (msg: string) => void
  /** M20：同项目的任务，用来找父任务 / 子任务。 */
  relatedTickets?: Ticket[]
  /** M20：点父任务 / 子任务时打开对应详情。 */
  onOpenTicket?: (id: string) => void
  /** #131：父任务“去收件箱处理”入口：切到收件箱并落到「待你回复」筛选。 */
  onOpenPendingReplies?: () => void
  /** #150：远程预览 unpaired「登录后可用」→ 切到既有「多设备共享」页面。 */
  onOpenSharing?: () => void
  deviceNames?: Record<string, string>
  localDeviceId?: string
  /** #16 open_round：展开并滚到该轮卡片（seq 变化即触发；ticketId 防止换票后误滚同名轮次）。 */
  roundFocus?: { ticketId?: string; node: string; round: number; seq: number } | null
  /** #131：收件箱主操作直达处理区（data-focus 锚点；高亮 1.6s）。 */
  focusRequest?: { ticketId: string; focus: string; seq: number } | null
  /** #49：运行账本快照；详情页据此展示该票待手动确认的 unknown 副作用（原顶部横幅迁入）。 */
  runtime?: RuntimeView | null
  /** 副作用确认成功后刷新运行账本与任务状态。 */
  onRuntimeChanged?: () => void
}) {
  const { ticket, project, workflows = [], roleLabel = {}, userTodos = [], activities, service, onChanged, onClose, onError, relatedTickets = [], onOpenTicket, onOpenPendingReplies, deviceNames = {}, localDeviceId, roundFocus, focusRequest = null, runtime = null, onRuntimeChanged, onOpenSharing } = props
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(ticket.title)
  const [description, setDescription] = useState(ticket.description)
  // 执行记录：每一轮子代理一份（历史轮次 + 最新一轮），各自读一份 transcript；运行中的轮次每 2.5s 刷新。
  const [rounds, setRounds] = useState<NodeRoundView[]>([])
  const [executionRecords, setExecutionRecords] = useState<Ticket['executionRecords']>([])
  const [ticketActivities, setTicketActivities] = useState<Activity[]>([])
  const shownActivities = ticketActivities.length ? ticketActivities : activities
  // #131 过程记录只读：历史 = 全量活动 + 执行记录；不重放 inbox 留言正文（用户消息只作为当前待办 / 处理区摘要）。
  const traceTree = useMemo(() => buildTaskTrace({
    ticket,
    executionRecords: executionRecords ?? [],
    rounds,
    messages: [],
    activities: shownActivities,
  }), [ticket, executionRecords, rounds, shownActivities])
  const [roundsLoaded, setRoundsLoaded] = useState(false)
  const [stopStatus, setStopStatus] = useState<StopStatus | null>(null)
  const [executionStatus, setExecutionStatus] = useState<TicketExecutionStatus | null>(null)
  const [redispatchBusy, setRedispatchBusy] = useState(false)
  const [redispatchNotice, setRedispatchNotice] = useState('')
  const [requestDispatchBusy, setRequestDispatchBusy] = useState(false)
  const [requestDispatchNotice, setRequestDispatchNotice] = useState('')
  const [waitReasonBusy, setWaitReasonBusy] = useState(false)
  const [continueBusy, setContinueBusy] = useState(false)
  const [continueNotice, setContinueNotice] = useState('')
  const [transcripts, setTranscripts] = useState<Record<string, Transcript>>({})
  // 会话读取失败冷却（60s）到期后用它触发一次可见轮次重试，不依赖别的刷新顺带重试。
  const [transcriptRetryVersion, setTranscriptRetryVersion] = useState(0)
  const traceTimeline = useMemo(() => {
    const roundActivityAt: Record<string, number> = {}
    for (const [key, transcript] of Object.entries(transcripts)) {
      const at = Math.max(
        transcript.updatedAt ?? 0,
        ...transcript.items.map((item) => item.at ?? 0),
      )
      if (at > 0) roundActivityAt[key] = at
    }
    return buildTaskTimeline(traceTree, {
      rounds,
      executionRecords: executionRecords ?? [],
      roundActivityAt,
    })
  }, [traceTree, rounds, executionRecords, transcripts])

  // 长票的执行记录 / 轮次可能有几百条：默认只渲染最近一页，更早的按需加载。
  const [traceLimit, setTraceLimit] = useState(TRACE_PAGE_SIZE)
  // #155 · P2：只看 AI 自决（默认关闭）；开启时同一容器只留 ai_decision 行，不改行样式 / 排序。
  const [aiOnly, setAiOnly] = useState(false)
  const aiDecisionCount = useMemo(
    () => traceTimeline.filter((row) => row.kind === 'event' && row.activity.type === 'ai_decision').length,
    [traceTimeline],
  )
  const traceTimelineView = useMemo(
    () => (aiOnly ? traceTimeline.filter((row) => row.kind === 'event' && row.activity.type === 'ai_decision') : traceTimeline),
    [traceTimeline, aiOnly],
  )
  useEffect(() => {
    if (aiDecisionCount === 0) setAiOnly(false)
  }, [aiDecisionCount])
  const focusedTraceIndex = roundFocus && (!roundFocus.ticketId || roundFocus.ticketId === ticket.id)
    ? traceTimeline.findIndex((row) => (
        row.kind === 'round' && row.round.nodeId === roundFocus.node && row.round.round === roundFocus.round
      ))
    : -1
  const tracePageView = useMemo(
    () => tracePage(traceTimelineView, traceLimitForIndex(focusedTraceIndex, traceLimit)),
    [traceTimelineView, focusedTraceIndex, traceLimit],
  )
  const visibleTraceTimeline = tracePageView.visible
  const visibleRoundViews = useMemo(
    () => visibleTraceTimeline.flatMap((row) => (row.kind === 'round' ? [row.round] : [])),
    [visibleTraceTimeline],
  )
  // 稳定签名：transcript 加载回来只改 transcripts，不改可见轮次集合，effect 不会反复重跑。
  const visibleTranscriptKey = useMemo(
    () => visibleTranscriptSignature(visibleRoundViews),
    [visibleRoundViews],
  )
  // #156 过程记录：日期分隔 + 一般事件相邻分组（只做呈现层聚合，不改分页语义）。
  const tracePageEntries = useMemo(() => groupProcessTimeline(visibleTraceTimeline), [visibleTraceTimeline])
  const traceCounts = useMemo(() => summarizeProcessTimeline(traceTimeline), [traceTimeline])
  const traceRoundRows = useMemo(
    () => traceTimeline.filter((row): row is Extract<TaskTraceTimelineItem, { kind: 'round' }> => row.kind === 'round'),
    [traceTimeline],
  )
  const newestRoundRow = traceRoundRows[0]
  const latestRoundKey = newestRoundRow ? roundKey(newestRoundRow.round.nodeId, newestRoundRow.round.round) : null
  // 每一轮的工作步骤默认折叠；回复正文直接展示，符合 DSH 会话的阅读顺序。
  const [stepsOpen, setStepsOpen] = useState<Record<string, boolean>>({})
  const [sessionIds, setSessionIds] = useState<Record<string, string>>({})
  const [readErrors, setReadErrors] = useState<Record<string, string>>({})
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  // #156：长文折叠 / 一般事件组各自独立——「全部展开 / 全部收起」只动轮次折叠。
  const [clampOpen, setClampOpen] = useState<Record<string, boolean>>({})
  const [groupOpen, setGroupOpen] = useState<Record<string, boolean>>({})
  // #156 默认折叠策略：最新一轮 + 运行中 / 卡住的轮次默认展开；其它已结束轮次默认收起。
  // folded[key] 只在用户手动操作或 open_round 深链后写入；undefined = 走默认策略（2s 轮询不会覆盖用户状态）。
  const roundDefaultExpanded = (r: NodeRoundView) => {
    const flags = traceRoundFlags(r)
    return roundKey(r.nodeId, r.round) === latestRoundKey || flags.isRunning || flags.isStuck
  }
  const roundHidden = (r: NodeRoundView) => {
    const key = roundKey(r.nodeId, r.round)
    return folded[key] ?? !roundDefaultExpanded(r)
  }
  const allRoundsExpanded = traceRoundRows.length > 0 && traceRoundRows.every((row) => !roundHidden(row.round))
  const allRoundsCollapsed = traceRoundRows.length > 0 && traceRoundRows.every((row) => roundHidden(row.round))
  const setAllRoundsHidden = (hidden: boolean) => {
    setFolded((m) => {
      const next = { ...m }
      for (const row of traceRoundRows) next[roundKey(row.round.nodeId, row.round.round)] = hidden
      return next
    })
  }
  const toggleClamp = (key: string) => setClampOpen((m) => ({ ...m, [key]: !m[key] }))
  const toggleGroup = (key: string) => setGroupOpen((m) => ({ ...m, [key]: !m[key] }))
  const scrolledRoundSeqRef = useRef(-1)
  useEffect(() => {
    if (!roundFocus || (roundFocus.ticketId && roundFocus.ticketId !== ticket.id)) return
    const key = roundKey(roundFocus.node, roundFocus.round)
    setFolded((m) => (m[key] === false ? m : { ...m, [key]: false }))
  }, [roundFocus?.seq])
  useEffect(() => {
    if (!roundFocus || (roundFocus.ticketId && roundFocus.ticketId !== ticket.id)) return
    if (scrolledRoundSeqRef.current === roundFocus.seq) return
    const key = roundKey(roundFocus.node, roundFocus.round)
    // 轮次列表是异步拉的：等目标轮次出现后再滚（同 seq 只滚一次）。
    if (!rounds.some((r) => roundKey(r.nodeId, r.round) === key)) return
    scrolledRoundSeqRef.current = roundFocus.seq
    const frame = requestAnimationFrame(() => {
      const card = Array.from(document.querySelectorAll<HTMLElement>('[data-round-key]'))
        .find((node) => node.dataset.roundKey === key)
      if (!card) return
      const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      card.scrollIntoView({ block: 'start', behavior: reduceMotion ? 'auto' : 'smooth' })
      // #156：open_round 深链命中的轮次强制定位后，沿用宿主 1.6s 高亮语义。
      highlightAnchor(card)
    })
    return () => cancelAnimationFrame(frame)
  }, [roundFocus?.seq, rounds])
  const loadedRef = useRef<Set<string>>(new Set())
  // 会话读取调度器跨 effect 重跑共享：排队中 / 在途去重 + 全局最多 3 并发（#115 D-1）。
  const transcriptSchedulerRef = useRef<TranscriptScheduler<NodeRoundView> | null>(null)
  const loadTranscriptRef = useRef<(view: NodeRoundView) => Promise<void>>(async () => {})
  // 读取失败的轮次 60 秒内不自动重试。否则详情每 2 秒轮询会把已删除/远端会话
  // 反复打成本机 not found，既刷满问题账本，也持续占用宿主日志读取。
  const transcriptRetryRef = useRef<Map<string, number>>(new Map())
  const snapshotRequestedRef = useRef(false)
  const ticketRef = useRef(ticket.id)
  ticketRef.current = ticket.id
  const runningKey = rounds
    .filter((r) => !r.finishedAt && !r.remote && r.live !== false)
    .map((r) => roundKey(r.nodeId, r.round))
    .join(',')
  const [check, setCheck] = useState<MergeCheckView | null>(null)
  const [mergeResult, setMergeResult] = useState<{ merged: boolean; summary: string; conflictFiles: string[] } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [envBusy, setEnvBusy] = useState(false)
  const [bindBusy, setBindBusy] = useState(false)
  const [bindNotice, setBindNotice] = useState('')
  const currentSessionId = service?.currentSession?.()
  const boundToCurrent = !!currentSessionId && (ticket.sessionId === currentSessionId || (ticket.sessionAliases ?? []).includes(currentSessionId))
  const sessionBridge = sessionBridgePolicy(ticket, localDeviceId ?? ticket.executionDeviceId)
  // 回复任务：统一投给任务 main；host 会自动带上任务 / 节点上下文。
  // 未发送的回复按 ticket 存 localStorage，离开详情再回来不丢。
  const [initialReplyDraft] = useState(() => loadReplyDraft(ticket.id))
  const [replyText, setReplyText] = useState(initialReplyDraft?.text ?? '')
  const [replyBusy, setReplyBusy] = useState(false)
  const [replyError, setReplyError] = useState('')
  const [replyNotice, setReplyNotice] = useState('')
  const replyRef = useRef<HTMLTextAreaElement>(null)
  // #131：focus 锚点高亮（1.6s，尊重 reduced-motion）。
  const appliedFocusSeqRef = useRef(-1)
  const highlightAnchor = (node: HTMLElement) => {
    node.setAttribute('data-focus-highlight', '1')
    setTimeout(() => node.removeAttribute('data-focus-highlight'), 1600)
  }
  /** 状态条“去处理”：直达当前用户待办对应的处理区（无锚点时退回回复框）。 */
  const gotoFocus = (focus: string | undefined) => {
    if (!focus || focus === 'reply') {
      replyRef.current?.focus()
      return
    }
    const node = document.querySelector<HTMLElement>(`[data-focus="${focus.replace(/[^a-zA-Z0-9_-]/g, '')}"]`)
    if (!node) {
      replyRef.current?.focus()
      return
    }
    node.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    node.focus?.({ preventScroll: true })
    highlightAnchor(node)
  }
  useEffect(() => {
    if (!focusRequest || focusRequest.ticketId !== ticket.id) return
    if (appliedFocusSeqRef.current === focusRequest.seq) return
    const focus = focusRequest.focus.replace(/[^a-zA-Z0-9_-]/g, '')
    let raf = 0
    // 等详情正文渲染出锚点（从收件箱进入时详情可能刚打开）。
    let tries = 0
    const find = (): HTMLElement | null => document.querySelector<HTMLElement>(`[data-focus="${focus}"]`)
    const apply = () => {
      const node = find()
      if (!node) {
        if (++tries < 30) raf = requestAnimationFrame(apply)
        return
      }
      appliedFocusSeqRef.current = focusRequest.seq
      node.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
      node.focus?.({ preventScroll: true })
      if (focus === 'reply' && replyRef.current) replyRef.current.focus({ preventScroll: true })
      highlightAnchor(node)
    }
    raf = requestAnimationFrame(apply)
    return () => cancelAnimationFrame(raf)
  }, [focusRequest?.seq, focusRequest?.ticketId, focusRequest?.focus, ticket.id])
  /** 正在回复某条 agent 留言。 */
  const [replyQuote, setReplyQuote] = useState<{ id: string; title: string } | null>(initialReplyDraft?.quote ?? null)
  /** 回复直投目标：留言来自仍在运行的节点子代理时直投它，否则回退 main。 */
  const [replyNode, setReplyNode] = useState<{ nodeId: string; round: number } | null>(initialReplyDraft?.node ?? null)
  const [attachments, setAttachments] = useState<Array<{ name: string; path: string }>>(initialReplyDraft?.attachments ?? [])
  const fileRef = useRef<HTMLInputElement>(null)
  const draftTicketRef = useRef<string | null>(null)
  useEffect(() => {
    // 切换任务时先读新票的草稿；同一票内状态变化则落盘。
    if (draftTicketRef.current !== ticket.id) {
      draftTicketRef.current = ticket.id
      const draft = loadReplyDraft(ticket.id)
      setReplyText(draft?.text ?? '')
      setReplyQuote(draft?.quote ?? null)
      setReplyNode(draft?.node ?? null)
      setAttachments(draft?.attachments ?? [])
      setReplyError('')
      return
    }
    const draft = { text: replyText, attachments, quote: replyQuote, node: replyNode, savedAt: Date.now() }
    if (isEmptyReplyDraft(draft)) clearReplyDraft(ticket.id)
    else saveReplyDraft(ticket.id, draft)
  }, [ticket.id, replyText, attachments, replyQuote, replyNode])

  // 正文里的本地文档链接走 DSH document preview；http(s) 走右侧内置浏览器。
  const docSessionId = ticket.sessionId ?? ticket.creatorSessionId ?? service?.currentSession?.()
  const docWorkspacePath = docSessionId ? service?.workspaceFor?.(docSessionId)?.path : undefined
  useEffect(() => {
    setDocTarget({ sessionId: docSessionId, workspacePath: docWorkspacePath })
    return () => setDocTarget(undefined)
  }, [docSessionId, docWorkspacePath])
  const [docNotice, setDocNotice] = useState<(DocNotice & { id: number }) | null>(null)
  // RichText 正文链接的失败 / 信息提示走详情底部 snackbar，8 s 自动消失（D6 / R6-3）。
  useEffect(() => {
    installDocNoticeSink((notice) => setDocNotice({ ...notice, id: Date.now() }))
    return () => installDocNoticeSink(undefined)
  }, [])
  useEffect(() => {
    if (!docNotice) return
    const timer = setTimeout(() => setDocNotice(null), 8000)
    return () => clearTimeout(timer)
  }, [docNotice])

  // 执行记录里按节点回复：每个节点/轮次一个内联输入框。
  const [nodeReply, setNodeReply] = useState<{ nodeId: string; round: number } | null>(null)
  const [nodeReplyText, setNodeReplyText] = useState('')
  const [nodeReplyBusy, setNodeReplyBusy] = useState(false)
  const [nodeReplyError, setNodeReplyError] = useState('')
  // M20 子任务：详情里直接在当前任务下建子任务。
  const [subtaskTitle, setSubtaskTitle] = useState('')
  const [subtaskError, setSubtaskError] = useState('')
  const [subtaskBusy, setSubtaskBusy] = useState(false)
  // M21：迁 done 但还有后续节点时，先弹确认框（列剩余节点 + 原因）。
  const [skipAsk, setSkipAsk] = useState<{ to: string; nodes: Array<{ nodeId: string; title: string }> } | null>(null)
  // 历史轮次可能停在对齐前的旧节点上：先看票里留的旧节点名，再看当前快照。
  const nodeLabel = (id: string) => id === '__main__'
    ? '任务主会话'
    : ticket.legacyStepLabels?.[id] ?? columnLabel(ticket.workflowSteps, id)
  const targets = legalTargets(ticket)
  // gate 节点（模板 gate: true）出边必须带 verdict；详情里给一个结论选择，否则用户从 UI 过不去。
  const gate = isGateStep(ticket.workflowSteps, ticket.status)
  const currentStep = ticket.workflowSteps.find((s) => (s.id ?? s.name) === ticket.status)
  const userApproval = isUserGateTicket(ticket)
  const releaseApproval = userApproval && currentStep?.approvalKind === 'release'
  const releasePlanStep = currentStep?.requiresReleasePlan === true
  const productionReleaseStep =
    currentStep?.deploymentScope === 'production'
    || currentStep?.requiresReleaseLive === true
    || (currentStep?.requiresReleaseApproval === true && currentStep?.recoveryKind === undefined)
  const mergeCurrentStep = currentStep?.opens_pr === true
    || currentStep?.evidence === 'merge'
    || currentStep?.requiresAcceptedCommit === true
  const mergeActionAvailable = ticket.status === 'done' || mergeCurrentStep
  const recoveryKind = currentStep?.recoveryKind
  const previewStep = currentStep?.requiresPreview === true
  // #42 A6：有效模板声明无验收预览 → 不显示「部署当前分支预览」这个失败 / 重试入口。
  const noPreviewDeclared = envTemplateIsNoPreview(
    project?.envTemplate || ticket.envOverride
      ? { ...(project?.envTemplate ?? {}), ...(ticket.envOverride ?? {}) }
      : undefined,
  )
  // #150 §2.3：只有声明 staticDir 的静态票才给「部署当前分支预览」加 hover 提示（非静态票逐字不变）。
  const hasStaticPreview = envTemplateHasStaticDir(
    project?.envTemplate || ticket.envOverride
      ? { ...(project?.envTemplate ?? {}), ...(ticket.envOverride ?? {}) }
      : undefined,
  )
  const [verdict, setVerdict] = useState<'pass' | 'fail'>('pass')
  const [acceptanceNote, setAcceptanceNote] = useState('')
  const [recoveryAction, setRecoveryAction] = useState<'merge-revert' | 'release-rollback' | null>(null)
  const [recoveryReason, setRecoveryReason] = useState('')
  const [recoveryBusy, setRecoveryBusy] = useState(false)
  const [releaseTargetAsk, setReleaseTargetAsk] = useState<{
    targetId: string
    status: 'live' | 'failed'
    label: string
  } | null>(null)
  const [releaseTargetEvidence, setReleaseTargetEvidence] = useState('')
  const [releaseTargetBusy, setReleaseTargetBusy] = useState(false)
  // gate 上按结论过滤按钮：fail 只留打回边（+ 系统态），pass 不留打回边；老快照没有打回边时不过滤。
  const shownTargets = userApproval
    ? gateTargets(ticket.workflowEdges, ticket.status, targets, verdict).filter((to) =>
        ticket.workflowEdges.some(
          (e) => e.from === ticket.status && e.to === to && (verdict === 'fail' ? e.kind === 'reject' : e.kind !== 'reject'),
        ),
      )
    : gate
      ? gateTargets(ticket.workflowEdges, ticket.status, targets, verdict)
      : targets

  useEffect(() => {
    setTitle(ticket.title)
    setDescription(ticket.description)
  }, [ticket.id, ticket.title, ticket.description])

  useEffect(() => {
    setRecoveryAction(null)
    setRecoveryReason('')
    setReleaseTargetAsk(null)
    setReleaseTargetEvidence('')
  }, [ticket.id])

  const save = async () => {
    const r = await command({ op: 'ticket.update', input: { ticketId: ticket.id, patch: { title, description } } })
    if (!r.ok) return onError(r.error?.message ?? '保存失败')
    setEditing(false)
    await onChanged()
  }

  const loadTranscript = async (view: NodeRoundView) => {
    if (!view.sessionId || view.remote) return
    const key = roundKey(view.nodeId, view.round)
    const retryAt = transcriptRetryRef.current.get(key) ?? 0
    if (retryAt > Date.now()) return
    const forTicket = ticket.id
    const r = await command<{ sessionId: string; transcript: Transcript }>({
      op: 'ticket.readNodeSession',
      input: { ticketId: forTicket, nodeId: view.nodeId, round: view.round },
    })
    if (ticketRef.current !== forTicket) return
    if (!r.ok) {
      setReadErrors((m) => ({ ...m, [key]: r.error?.message ?? '读取失败' }))
      transcriptRetryRef.current.set(key, Date.now() + 60_000)
      // 冷却结束后由懒加载 effect 重试这一轮（N1）。
      setTranscriptRetryVersion((v) => v + 1)
      return
    }
    transcriptRetryRef.current.delete(key)
    loadedRef.current.add(key)
    setReadErrors((m) => {
      const next = { ...m }
      delete next[key]
      return next
    })
    if (!r.result) return
    setTranscripts((m) => ({ ...m, [key]: r.result!.transcript }))
    setSessionIds((m) => ({ ...m, [key]: r.result!.sessionId }))
  }
  // 调度器的 run 通过 ref 取最新渲染的 loadTranscript（它闭包了当前 ticket / command）。
  loadTranscriptRef.current = loadTranscript
  if (!transcriptSchedulerRef.current) {
    transcriptSchedulerRef.current = createTranscriptScheduler<NodeRoundView>({
      concurrency: TRANSCRIPT_CONCURRENCY,
      run: (view) => loadTranscriptRef.current(view),
    })
  }

  // 换票：丢弃上一张票尚未开始的读取（在途请求在 loadTranscript 里按 ticketRef 丢弃结果，
  // 仍计入并发直到结算）；组件卸载时同样清空队列。
  useEffect(() => {
    const scheduler = transcriptSchedulerRef.current
    return () => {
      scheduler?.clearQueue()
    }
  }, [ticket.id])

  // 只预读当前可见（已渲染）轮次的会话；更早的轮次点「加载更早」后才读。
  // 依赖稳定签名（而不是 visibleRoundViews 数组引用）：transcript 更新导致的重渲染不会重跑；
  // 队列与并发由共享调度器持有，所以重复入队 / 翻页 / 运行中刷新合计也不会超过 3 并发。
  useEffect(() => {
    // 换票那一刻 rounds 还是上一张票的；等换票 effect 复位后再读，避免串票。
    if (roundsOwnerRef.current !== ticket.id) return
    const scheduler = transcriptSchedulerRef.current
    if (!scheduler) return
    const now = Date.now()
    let retryAt = 0
    const jobs: Array<{ key: string; view: NodeRoundView }> = []
    for (const view of visibleRoundViews) {
      if (!isReadableRound(view)) continue
      const key = roundKey(view.nodeId, view.round)
      if (loadedRef.current.has(key)) continue
      const wait = transcriptRetryRef.current.get(key) ?? 0
      if (wait > now) {
        retryAt = retryAt ? Math.min(retryAt, wait) : wait
        continue
      }
      jobs.push({ key: `${ticket.id}:${key}`, view })
    }
    scheduler.enqueue(jobs)
    if (!retryAt) return
    // 60s 冷却到期后重试一次，瞬时失败的可见轮次不必等别的刷新或重新打开。
    const timer = setTimeout(() => setTranscriptRetryVersion((v) => v + 1), Math.max(0, retryAt - now) + 50)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.id, visibleTranscriptKey, transcriptRetryVersion])

  // #156 读取失败行「重试」：用户明确点击时跳过 60s 冷却，立刻重排一次该轮读取；
  // 自动重试仍按 transcriptRetryRef 的冷却节奏（沿用原逻辑）。
  const retryTranscriptRead = (view: NodeRoundView) => {
    const key = roundKey(view.nodeId, view.round)
    transcriptRetryRef.current.delete(key)
    transcriptSchedulerRef.current?.enqueue([{ key: `${ticket.id}:${key}`, view }])
  }

  const interrupt = async (nodeId: string) => {
    const r = await command({ op: 'ticket.interruptNode', input: { ticketId: ticket.id, nodeId } })
    if (!r.ok) return onError(r.error?.message ?? '中断失败')
    await onChanged()
  }

  // 会话已经不在宿主里、但这一轮没有 finishedAt：手动标记结束，任务才能继续流转。
  const finishRound = async (nodeId: string) => {
    const r = await command({ op: 'ticket.finishNode', input: { ticketId: ticket.id, nodeId } })
    if (!r.ok) return onError(r.error?.message ?? '标记结束失败')
    await onChanged()
  }

  const continueExecution = async () => {
    if (continueBusy) return
    setContinueBusy(true)
    setContinueNotice('')
    try {
      // 防跳出兜底：右侧主视图若停在未绑定工作台的会话（普通会话 / 子代理会话），
      // 一旦后端投递消息触发 sessions.list 刷新，DSH 宿主 selectionChanged() 会直接退出工作台。
      // 所以发消息前先切回这张票已绑定工作台的创建者 main 会话。
      const cur = service?.currentSession?.()
      // 某些工作台客户端注册缺少 entry name 时，ownsSession 会抛
      // “Workbench registration requires a client package entry name.”。
      // 这时不让它阻断“继续执行”，按“已归属”处理，命令仍正常发后端。
      const owned = (id?: string | null) => {
        if (!id) return false
        if (!service?.ownsSession) return true
        try {
          return service.ownsSession(id)
        } catch {
          return true
        }
      }
      const curOwned = owned(cur)
      const home = ticket.sessionId ?? ticket.creatorSessionId
      const homeOwned = owned(home)
      if (service && home && homeOwned && !curOwned) {
        // 与 selectTicket 提交侧共用同一套归档 / 未知会话守卫（#16 §3.3）。
        showTicketSessionGuarded(service, ticket.number, home, onError)
      }
      const r = await command<{ via: 'subagent' | 'main_fallback'; nodeId: string; sessionId: string; fallbackReason?: string }>({
        op: 'ticket.continueNode',
        input: { ticketId: ticket.id, ...(stopStatus?.nodeId ? { nodeId: stopStatus.nodeId } : {}) },
      })
      if (!r.ok || !r.result) {
        onError(r.error?.message ?? '继续执行失败')
        return
      }
      setContinueNotice(
        r.result.via === 'subagent'
          ? '已继续执行原来的子代理'
          : '原会话无法直接恢复，已转交主会话继续执行',
      )
      await onChanged()
    } finally {
      setContinueBusy(false)
    }
  }

  const createSubtask = async () => {
    const title = subtaskTitle.trim()
    if (!title || subtaskBusy) return
    setSubtaskBusy(true)
    setSubtaskError('')
    try {
      const r = await command({ op: 'ticket.create', input: { projectId: ticket.projectId, parentId: ticket.id, title, actor: 'user' } })
      if (!r.ok) {
        setSubtaskError(r.error?.message ?? '新建子任务失败')
        return
      }
      setSubtaskTitle('')
      await onChanged()
    } finally {
      setSubtaskBusy(false)
    }
  }

  const moveTo = async (to: string, skip?: { reason: string }) => {
    const r = releaseApproval
      ? await command({
          op: 'ticket.decideReleaseApproval',
          input: { ticketId: ticket.id, decision: verdict, to, note: acceptanceNote.trim() || undefined },
        })
      : userApproval
      ? await command({
          op: 'ticket.decideAcceptance',
          input: { ticketId: ticket.id, decision: verdict, to, note: acceptanceNote.trim() || undefined },
        })
      : await command({
          op: 'ticket.move',
          input: {
            ticketId: ticket.id,
            to,
            actor: 'user',
            ...(gate ? { verdict } : {}),
            ...(skip ? { skipRemaining: true, skipReason: skip.reason } : {}),
          },
        })
    if (!r.ok) onError(r.error?.message ?? '迁移失败')
    await onChanged()
  }

  const deployPreview = async () => {
    const r = await command({ op: 'ticket.deployPreview', input: { ticketId: ticket.id } })
    if (!r.ok) return onError(r.error?.message ?? '验收预览准备失败')
    await onChanged()
  }

  const prepareRelease = async () => {
    const r = await command({ op: 'ticket.prepareRelease', input: { ticketId: ticket.id } })
    if (!r.ok) return onError(r.error?.message ?? '生成发布计划失败')
    await onChanged()
  }

  const executeRelease = async () => {
    if (!window.confirm('将按用户已批准的计划更新真实服务器 / App 发布渠道，确认继续？')) return
    const r = await command({ op: 'ticket.executeRelease', input: { ticketId: ticket.id } })
    if (!r.ok) return onError(r.error?.message ?? '执行正式发布失败')
    await onChanged()
  }

  const openReleaseTargetConfirm = (targetId: string, status: 'live' | 'failed', label: string) => {
    setReleaseTargetAsk({ targetId, status, label })
    setReleaseTargetEvidence('')
  }

  const confirmReleaseTarget = async () => {
    if (!releaseTargetAsk || releaseTargetBusy) return
    const evidence = releaseTargetEvidence.trim()
    if (!evidence) return onError(releaseTargetAsk.status === 'live' ? '请填写商店链接或发布证据' : '请填写失败原因')
    setReleaseTargetBusy(true)
    try {
      const r = await command({
        op: 'ticket.confirmReleaseTarget',
        input: {
          ticketId: ticket.id,
          targetId: releaseTargetAsk.targetId,
          status: releaseTargetAsk.status,
          evidence,
        },
      })
      if (!r.ok) return onError(r.error?.message ?? '确认发布目标失败')
      setReleaseTargetAsk(null)
      setReleaseTargetEvidence('')
      await onChanged()
    } finally {
      setReleaseTargetBusy(false)
    }
  }

  const submitRecovery = async () => {
    if (!recoveryAction || recoveryBusy) return
    const reason = recoveryReason.trim()
    if (!reason) return onError(recoveryAction === 'merge-revert' ? '请填写撤销合并原因' : '请填写正式发布回滚原因')
    setRecoveryBusy(true)
    try {
      const r =
        recoveryAction === 'merge-revert'
          ? await command({ op: 'ticket.revertMerge', input: { ticketId: ticket.id, reason } })
          : await command({ op: 'ticket.rollbackRelease', input: { ticketId: ticket.id, reason } })
      if (!r.ok) {
        return onError(r.error?.message ?? (recoveryAction === 'merge-revert' ? '撤销合并失败' : '回滚正式发布失败'))
      }
      setRecoveryAction(null)
      setRecoveryReason('')
      await onChanged()
    } finally {
      setRecoveryBusy(false)
    }
  }

  const moveWithSkipCheck = (to: string) => {
    if (to === 'done') {
      const nodes = remainingSteps(ticket)
      if (nodes.length) {
        setSkipAsk({ to, nodes })
        return
      }
    }
    void moveTo(to)
  }

  const sendReply = async () => {
    const text = replyText.trim()
    if (!text || replyBusy) return
    setReplyBusy(true)
    setReplyError('')
    setReplyNotice('')
    try {
      const r = await command({
        op: 'ticket.reply',
        input: {
          ticketId: ticket.id,
          text,
          target: replyNode ? 'node' : 'ticket',
          ...(replyNode ? { nodeId: replyNode.nodeId, round: replyNode.round } : {}),
          ...(replyQuote ? { replyTo: replyQuote.id } : {}),
          ...(attachments.length ? { attachments } : {}),
        },
      })
      if (!r.ok) {
        setReplyError(r.error?.message ?? '回复失败')
        return
      }
      setReplyText('')
      setReplyQuote(null)
      setReplyNode(null)
      setAttachments([])
      clearReplyDraft(ticket.id)
      if (replyRef.current) replyRef.current.style.height = 'auto'
      await onChanged()
    } finally {
      setReplyBusy(false)
    }
  }

  const sendNodeReply = async () => {
    if (!nodeReply) return
    const text = nodeReplyText.trim()
    if (!text || nodeReplyBusy) return
    setNodeReplyBusy(true)
    setNodeReplyError('')
    setReplyNotice('')
    try {
      const r = await command({
        op: 'ticket.reply',
        input: { ticketId: ticket.id, text, target: 'node', nodeId: nodeReply.nodeId, round: nodeReply.round },
      })
      if (!r.ok) {
        setNodeReplyError(r.error?.message ?? '回复失败')
        return
      }
      setNodeReplyText('')
      setNodeReply(null)
      await onChanged()
    } finally {
      setNodeReplyBusy(false)
    }
  }
  // #116：底部回复框 / 节点轮次回复框统一走 IME 保护；Shift+Enter 仍换行。
  const replyEnter = useEnterSubmit(() => void sendReply(), { allowShiftNewline: true, enabled: !replyBusy })
  const nodeReplyEnter = useEnterSubmit(() => void sendNodeReply(), { allowShiftNewline: true, enabled: !nodeReplyBusy })

  // 回复框：默认一行高，内容多了向下长（最多 ~6 行），发送后回到一行。
  const fitReply = (el: HTMLTextAreaElement) => {
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`
  }
  // 草稿恢复时内容可能已经有好几行，自动把输入框撑到对应高度。
  useEffect(() => {
    if (replyRef.current) fitReply(replyRef.current)
  }, [replyText])

  // 打开详情 / 任务有更新（新一轮派发、回写）时重拉轮次列表；
  // 有未结束轮次时每 2s 拉一次，空闲时降到 10s，避免长期轮询几百条执行记录。
  // 会话内容由可见轮次按需读取（见上面的可见轮次 effect），不再给每个历史轮次并发打 readNodeSession。
  const roundsRef = useRef(rounds)
  roundsRef.current = rounds
  // rounds 这份数据当前属于哪张票：换票瞬间旧 rounds 还在 state 里，
  // 新票的懒加载 / 运行中轮次读取必须等它被复位后再生效，避免把旧轮次读成新票的数据。
  const roundsOwnerRef = useRef(ticket.id)
  const roundsLoadedRef = useRef(roundsLoaded)
  roundsLoadedRef.current = roundsLoaded
  useEffect(() => {
    let alive = true
    let busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      if (busy || document.hidden) return
      busy = true
      try {
        const r = await command<{
          rounds: NodeRoundView[]
          executionRecords?: Ticket['executionRecords']
          activities?: Activity[]
          stopStatus?: StopStatus
          executionStatus?: TicketExecutionStatus
        }>({
          op: 'ticket.nodeRounds',
          input: { ticketId: ticket.id, snapshotRequest: !snapshotRequestedRef.current },
        })
        if (!alive || !r.ok || !r.result) return
        roundsOwnerRef.current = ticket.id
        snapshotRequestedRef.current = true
        const list = r.result.rounds
        setRounds((previous) => JSON.stringify(previous) === JSON.stringify(list) ? previous : list)
        setExecutionRecords((previous) => (
          JSON.stringify(previous) === JSON.stringify(r.result!.executionRecords ?? [])
            ? previous
            : r.result!.executionRecords ?? []
        ))
        if (r.result.activities) {
          setTicketActivities((previous) => (
            JSON.stringify(previous) === JSON.stringify(r.result!.activities)
              ? previous
              : r.result!.activities!
          ))
        }
        setStopStatus((previous) => (
          JSON.stringify(previous) === JSON.stringify(r.result!.stopStatus ?? null)
            ? previous
            : r.result!.stopStatus ?? null
        ))
        setExecutionStatus((previous) => (
          JSON.stringify(previous) === JSON.stringify(r.result!.executionStatus ?? null)
            ? previous
            : r.result!.executionStatus ?? null
        ))
        roundsRef.current = list
        roundsLoadedRef.current = true
        setRoundsLoaded(true)
      } catch {
        // 轮询期间的瞬时断开保持旧内容，下一轮继续；首次进入会由下一次轮询补齐。
      } finally {
        busy = false
      }
    }
    // 每轮结束后再决定下一次间隔：有未结束轮次 2s，空闲 10s。
    const schedule = () => {
      if (!alive) return
      const open = !roundsLoadedRef.current || roundsRef.current.some((r) => (
        !r.finishedAt && !r.supersededAt && !r.interruptedAt && !r.remote && r.live !== false
      ))
      timer = setTimeout(() => {
        void run().finally(schedule)
      }, open ? 2000 : 10000)
    }
    void run().finally(schedule)
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.id, ticket.updatedAt])

  // 换了一张票：清掉上一张的输出缓存。回复草稿不在这里清：
  // 上面的草稿 effect 会按 ticket.id 读取新票的草稿并覆盖回复状态。
  useEffect(() => {
    setRounds([])
    setExecutionRecords([])
    setTicketActivities([])
    setTranscripts({})
    setSessionIds({})
    setReadErrors({})
    setFolded({})
    setClampOpen({})
    setGroupOpen({})
    setStepsOpen({})
    setNodeReply(null)
    setNodeReplyText('')
    setNodeReplyError('')
    setTraceLimit(TRACE_PAGE_SIZE)
    // 新票第一次 nodeRounds 失败 / 未返回时按运行中的 2s 间隔重试，而不是沿用上一张票的 10s（N2）。
    setRoundsLoaded(false)
    roundsLoadedRef.current = false
    roundsRef.current = []
    roundsOwnerRef.current = ticket.id
    loadedRef.current = new Set()
    transcriptRetryRef.current = new Map()
    snapshotRequestedRef.current = false
  }, [ticket.id])

  // 运行中的轮次：每 2.5s 读一次输出并滚到底；已完成的轮次不打断用户往上翻。
  // 读取同样走共享调度器：与可见轮次懒加载合计不超过 3 并发，在途轮次不会重复发起。
  useEffect(() => {
    if (!runningKey) return
    const tick = () => {
      if (document.hidden) return
      if (roundsOwnerRef.current !== ticket.id) return
      const scheduler = transcriptSchedulerRef.current
      if (!scheduler) return
      const keys = new Set(runningKey.split(','))
      scheduler.enqueue(
        roundsRef.current
          .filter((x) => keys.has(roundKey(x.nodeId, x.round)))
          .map((x) => ({ key: `${ticket.id}:${roundKey(x.nodeId, x.round)}`, view: x })),
      )
    }
    tick()
    const timer = setInterval(tick, 2500)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.id, runningKey])

  const runCheck = async () => {
    setMergeResult(null)
    const r = await command<MergeCheckView>({ op: 'ticket.mergeCheck', input: { ticketId: ticket.id } })
    if (!r.ok) return onError(r.error?.message ?? '检查失败')
    setCheck(r.result!)
  }

  const runMerge = async () => {
    const r = await command<{ merged: boolean; summary: string; conflictFiles: string[] }>({
      op: 'ticket.merge',
      input: { ticketId: ticket.id, mode: 'no-ff' },
    })
    if (!r.ok) return onError(r.error?.message ?? '合并失败')
    setMergeResult(r.result!)
    setCheck(null)
    await onChanged()
  }

  const runAbort = async () => {
    const r = await command<{ summary: string }>({ op: 'ticket.mergeAbort', input: { ticketId: ticket.id } })
    if (!r.ok) return onError(r.error?.message ?? '回滚失败')
    setMergeResult(null)
    await onChanged()
  }

  const template = workflows.find((w) => w.templateId === ticket.workflowId)
  const [remapTo, setRemapTo] = useState('')

  const prepareEnv = async () => {
    // #161 D6：本工作区 setup 命令属于环境操作，直接执行并留痕；不再让用户为它二次确认。
    setEnvBusy(true)
    const r = await command<{ setup?: { ok: boolean; skipped: boolean } }>({
      op: 'ticket.prepareWorktree',
      input: { ticketId: ticket.id },
    })
    setEnvBusy(false)
    if (!r.ok) return onError(r.error?.message ?? '准备环境失败')
    await onChanged()
  }

  const redispatch = async () => {
    if (redispatchBusy) return
    setRedispatchBusy(true)
    setRedispatchNotice('')
    try {
      const r = await command({
        op: 'ticket.redispatch',
        input: { ticketId: ticket.id, nodeId: ticket.status },
      })
      if (!r.ok) return onError(r.error?.message ?? '重新派发失败')
      setRedispatchNotice('已请主会话根据上一轮上下文重新选择执行模式并派发；若 1 分钟内仍没有新轮次，请检查主会话。')
      await onChanged()
    } finally {
      setRedispatchBusy(false)
    }
  }

  const requestDispatch = async () => {
    if (requestDispatchBusy) return
    setRequestDispatchBusy(true)
    setRequestDispatchNotice('')
    try {
      const r = await command({
        op: 'ticket.requestDispatch',
        input: { ticketId: ticket.id, nodeId: ticket.status },
      })
      if (!r.ok) return onError(r.error?.message ?? '请求派发失败')
      setRequestDispatchNotice('已请主会话安排当前节点执行；若 1 分钟内仍没有新轮次，请检查主会话。')
      await onChanged()
    } finally {
      setRequestDispatchBusy(false)
    }
  }

  const markWaitingForUser = async () => {
    if (waitReasonBusy) return
    setWaitReasonBusy(true)
    try {
      const r = await command({
        op: 'ticket.setWaitReason',
        input: {
          ticketId: ticket.id,
          reason: 'waiting_human',
          note: '你手动标记为等待回复：main 表示需要你确认或回复',
        },
      })
      if (!r.ok) return onError(r.error?.message ?? '标记失败')
      await onChanged()
    } finally {
      setWaitReasonBusy(false)
    }
  }

  const roleText = ticket.assigneeRole ? roleLabel[ticket.assigneeRole] ?? ticket.assigneeRole : '未指定角色'
  // 这张票用的流程模板：和项目默认模板不同时，看板列会和其它票不一样（比如简易看板的「进行中」）。
  const workflowName = workflows.find((w) => w.templateId === ticket.workflowId)?.name ?? ticket.workflowId
  const nonDefaultWorkflow = !!project?.defaultWorkflowId && ticket.workflowId !== project.defaultWorkflowId
  // M20 父子关系：父任务链接、子任务列表、完成进度。
  const parentTicket = ticket.parentId ? relatedTickets.find((t) => t.id === ticket.parentId) : undefined
  // #85：全部未归档子任务（不受列表页搜索词过滤），与状态标签 hover 共用同一排序。
  const childTickets = sortSubtasks(relatedTickets, ticket.id)
  // #106：子任务待用户回复的消息（并集判定）——父任务详情直接展示正文 + 就地回复。
  // #131：详情入口再 fail-closed 一次（main/log / 非 pending / 缺字段不进徽标与父任务入口）。
  const safeUserTodos = useMemo(() => userTodosFrom(userTodos), [userTodos])
  const ticketUserTodos = useMemo(() => safeUserTodos.filter((t) => t.ticketId === ticket.id).sort((a, b) => (todoTime(b) - todoTime(a))), [safeUserTodos, ticket.id])
  const [ackBusyId, setAckBusyId] = useState<string | null>(null)
  // #131 UI §6.3：user.confirm 处理区——确认 / 需要调整（原因必填）；沿用既有 ticket.reply 投递给任务 main。
  const [confirmAdjustId, setConfirmAdjustId] = useState<string | null>(null)
  const [confirmReason, setConfirmReason] = useState('')
  const [confirmBusyId, setConfirmBusyId] = useState<string | null>(null)
  // #131 审查 r2 N9：已确认 / 报错都绑定「事实 id + 消息 revision」（confirmFactKey），重开（revision+1）后旧状态不残留。
  const [confirmError, setConfirmError] = useState<{ key: string; text: string } | null>(null)
  const [confirmDone, setConfirmDone] = useState<Record<string, 'confirmed' | 'adjusted'>>({})
  /** #131 DG-2：发布结果必须由用户显式 ack → #130 用户渠道接口关闭；不做本地乐观删除，失败保留并提示。 */
  const acknowledgeRelease = async (todoId: string) => {
    if (ackBusyId) return
    setAckBusyId(todoId)
    try {
      const r = await command({ op: 'inbox.ack', input: { id: todoId } })
      if (!r.ok) return onError(r.error?.message ?? '确认失败，事项仍待你处理')
      await onChanged()
    } finally {
      setAckBusyId(null)
    }
  }
  // #131：确认 / 需要调整走既有 ticket.reply（replyTo=事实 id 仅标已读）；不做本地关闭，成功后显示结果态。
  const sendConfirmReply = async (todoId: string, revision: number | undefined, kind: 'confirm' | 'adjust') => {
    if (confirmBusyId) return
    const key = confirmFactKey(todoId, revision)
    setConfirmBusyId(todoId)
    setConfirmError(null)
    try {
      // #131 审查 r2 N8：!ok 与抛异常都在 runConfirmReply 内转为就地报错；失败时 confirmReason / 展开态保持不变。
      const outcome = await runConfirmReply(kind, confirmReason, (text) =>
        command({ op: 'ticket.reply', input: { ticketId: ticket.id, text, target: 'ticket', replyTo: todoId } }))
      if (!outcome.ok) {
        setConfirmError({ key, text: outcome.text })
        return
      }
      setConfirmDone((m) => ({ ...m, [key]: kind === 'confirm' ? 'confirmed' : 'adjusted' }))
      setConfirmAdjustId(null)
      setConfirmReason('')
      await onChanged()
    } catch (e) {
      // 提交已成功但刷新失败：明确告知，不把已提交误报成未提交。
      setConfirmError({ key, text: `已提交，但刷新任务状态失败：${e instanceof Error && e.message ? e.message : String(e)}` })
    } finally {
      setConfirmBusyId(null)
    }
  }
  // #131：父任务“待你回复”单条入口只数子任务的 user pending user.question（事实 id 去重），不再展示正文/内嵌回复框。
  const pendingReplyCount = useMemo(() => pendingUserQuestions(ticket.id, relatedTickets, safeUserTodos).length, [ticket.id, relatedTickets, safeUserTodos])
  const doneChildren = childTickets.filter((t) => t.status === 'done' || t.status === 'cancelled').length
  // #30：父任务子任务进度摘要（x/y 完成 · 分桶）与集成状态。
  const childrenProgress = childTickets.length ? childProgress(childTickets) : undefined
  // #85：详情里的子任务运行状态与列表页同源（tickets.executionStatuses）。打开详情后 panel 的
  // 轮询会暂停，这里按子任务 ids 单独按同一 2s 节奏刷新；单次 op 最多 100 个 ids，多了分批。
  const childStatusIdsKey = childTickets
    .filter((c) => c.status !== 'done' && c.status !== 'cancelled')
    .map((c) => c.id)
    .join(',')
  const [childExecutionStatuses, setChildExecutionStatuses] = useState<Record<string, TicketExecutionStatus>>({})
  useEffect(() => {
    if (!childStatusIdsKey) {
      setChildExecutionStatuses((previous) => (Object.keys(previous).length ? {} : previous))
      return
    }
    let alive = true
    let busy = false
    const ids = childStatusIdsKey.split(',')
    const tick = async () => {
      if (busy || document.hidden) return
      busy = true
      try {
        const merged: Record<string, TicketExecutionStatus> = {}
        let ok = true
        for (let index = 0; index < ids.length; index += 100) {
          const r = await command<Record<string, TicketExecutionStatus>>({
            op: 'tickets.executionStatuses',
            input: { ticketIds: ids.slice(index, index + 100) },
          })
          if (!alive) return
          if (!r.ok || !r.result) {
            ok = false
            continue
          }
          Object.assign(merged, r.result)
        }
        if (alive && ok) {
          setChildExecutionStatuses((previous) => (
            JSON.stringify(previous) === JSON.stringify(merged) ? previous : merged
          ))
        }
      } catch {
        // 下一轮再试
      } finally {
        busy = false
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), 2000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [childStatusIdsKey])
  const integrationLine = (() => {
    const integration = ticket.integration
    if (!integration || !childTickets.length) return undefined
    if (integration.status === 'conflict' && integration.conflict) {
      // M2：冲突所在仓库（关联仓库冲突收尾要带 repositoryId）；旧记录没有 repositoryId → 主仓库。
      const repositoryId = integration.conflict.repositoryId ?? 'primary'
      const repoLabel = repositoryId === 'primary'
        ? '主仓库'
        : `仓库 ${project?.repositories?.find((item) => item.id === repositoryId)?.name ?? repositoryId}`
      const concludeArgs = repositoryId === 'primary' ? 'concludeMerge=true' : `concludeMerge=true, repositoryId=${repositoryId}`
      return { color: 'var(--af-danger)', text: `集成冲突：#${integration.conflict.number}（${repoLabel} · ${integration.conflict.files.slice(0, 5).join(', ') || integration.conflict.branch}）· 在本任务该仓库 worktree 解决后用 alflow_commit_worktree(${concludeArgs}) 收尾` }
    }
    if (integration.status === 'deferred') {
      return { color: 'var(--af-warn)', text: `待集成：${integration.deferredReason ?? '父任务 worktree 有未提交改动'}` }
    }
    // merged[] 每个「子任务 × 仓库」一条，按子任务去重计数；skipped 分「已在父分支」和其它原因（父任务无代码交付 / 分支不存在）——
    // 后两类是「没并入」：主行只给数量，明细（哪个子任务、为什么）放 hover。
    const mergedChildren = new Set(integration.merged.map((m) => m.ticketId)).size
    const contained = integration.skipped.filter((s) => s.reason === INTEGRATION_SKIP_CONTAINED).length
    const notMerged = integration.skipped.filter((s) => s.reason !== INTEGRATION_SKIP_CONTAINED)
    const parts = [`已并入 ${mergedChildren} 个子任务分支`]
    if (contained) parts.push(`${contained} 个已在父分支`)
    if (notMerged.length) parts.push(`${notMerged.length} 个未并入`)
    const detail = notMerged.map((s) => `#${s.number}：${s.reason}`).join('\n')
    return {
      color: notMerged.length && !mergedChildren ? 'var(--af-warn)' : 'var(--af-ok)',
      text: `集成：${parts.join(' · ')}${integration.head ? ` · HEAD ${integration.head.slice(0, 8)}` : ''}`,
      ...(detail ? { detail } : {}),
    }
  })()
  // 顶栏的「执行」状态：和任务所在节点（进行中 / 需求评审…）分开，节点是流程位置，不代表还有子代理在跑。
  const open = rounds.filter((r) => !r.finishedAt && !r.supersededAt && !r.interruptedAt)
  const stuckCount = open.filter((r) => r.state === 'stuck').length
  const endedCount = open.filter((r) => r.state === 'ended_no_result').length
  const runningCount = open.filter((r) => r.live !== false && r.state !== 'stuck' && r.state !== 'ended_no_result').length
  const waitingCount = open.filter((r) => r.bindPending || !r.sessionId).length
  const stoppedCount = open.filter((r) => r.live === false).length
  const openChildren = childTickets.filter((c) => c.status !== 'done' && c.status !== 'cancelled')
  // #131：徽标只由用户待办事实推导；main-only 消息 / result 活动 / 子代理 questions 不再产生“待用户反馈”。
  const userBadge = userTodoBadgeForTicket(safeUserTodos, ticket.id)
  const userBadgeColor = userBadge
    ? (() => {
        const tone = userBadge.todo.messageType
        if (tone === 'user.acceptance' || tone === 'user.release_approval') return 'var(--af-warn)'
        if (tone === 'user.release_result') return 'var(--af-ok)'
        return 'var(--af-accent)'
      })()
    : undefined
  const exec = userBadge
    ? { text: userBadge.label, color: userBadgeColor! }
    : executionStatus
    ? {
        text: `${executionStatus.label}${executionStatus.deviceName ? ` · ${executionStatus.deviceName}` : ''}`,
        color: EXEC_STYLE[executionStatus.kind].color,
      }
    : stopStatus
      ? { text: stopStatus.label, color: STOP_STYLE[stopStatus.kind].color }
      : stuckCount
        ? { text: '异常阻塞', color: 'var(--af-danger)' }
        : runningCount
          ? { text: '执行中', color: 'var(--af-accent)' }
          : waitingCount
            ? { text: '异常阻塞', color: 'var(--af-danger)' }
            : stoppedCount || endedCount
              ? { text: '已停止', color: 'var(--af-warn)' }
            : openChildren.length
              ? { text: '等待子任务完成', color: 'var(--af-text-2)' }
            : waitReasonOf(ticket)
              ? { text: waitReasonOf(ticket)!, color: 'var(--af-warn)' }
              : ticket.autoAdvance
                ? { text: '等待派发', color: 'var(--af-warn)' }
              : rounds.length
                ? ticket.status === 'done' || ticket.status === 'cancelled'
                  ? { text: '已结束', color: 'var(--af-ok)' }
                  : { text: '等待流转', color: 'var(--af-ok)' }
                : { text: '未派发', color: 'rgba(127,127,127,0.7)' }
  // #106 顶栏执行状态标签的原生 hover：有子任务等待回复时追加「#N 标题：消息摘要（共 N 条）」。
  const execTitle = runningCount
    ? '有子代理正在运行'
    : stoppedCount
      ? sessionBridge.readOnly
        ? '有轮次的会话已经结束但还没有提交结果；当前任务仅支持查看和回复'
        : '有轮次的会话已经结束但还没有提交结果，可在「过程记录」里标记结束'
      : ticket.autoAdvance
        ? '当前节点通过后已进入下一节点，等待 main 安排执行；超时只标记不通知'
        : exec.text === '等待流转'
          ? '这一轮已完成，任务还停在当前节点；可以由 main 流转，也可以在详情里手动操作'
          : '当前没有子代理在运行'
  const traceNow = Date.now()
  const traceEntryAt = (entry: ProcessTimelineEntry) => entry.kind === 'item' ? entry.item.at : entry.items[0]!.at

  const renderTraceRow = (row: TaskTraceTimelineItem) => {
    if (row.kind === 'message') return null
    if (row.kind === 'record') {
      return (
        <ExecutionRecordCard
          record={row.record}
          ticketId={ticket.id}
          deviceNames={deviceNames}
          role={row.main ? 'main' : nodeLabel(row.nodeId ?? '')}
          now={traceNow}
          expanded={clampOpen['record:' + row.record.id] === true}
          onToggle={() => toggleClamp('record:' + row.record.id)}
        />
      )
    }
    if (row.kind === 'interaction') {
      return (
        <TraceTalkRow
          activity={row.activity}
          ticketId={ticket.id}
          nodeText={row.nodeId ? nodeLabel(row.nodeId) : undefined}
          now={traceNow}
          expanded={clampOpen['interaction:' + row.activity.id] === true}
          onToggle={() => toggleClamp('interaction:' + row.activity.id)}
        />
      )
    }
    if (row.kind === 'event') {
      if (isAiDecisionActivity(row.activity)) {
        return <AiDecisionRow activity={row.activity} nodeLabel={nodeLabel} />
      }
      return <TraceKeyEventRow activity={row.activity} ticketId={ticket.id} now={traceNow} />
    }

    const r = row.round
    const key = roundKey(r.nodeId, r.round)
    const tr = transcripts[key]
    const stored = newestFirst((executionRecords ?? [])
      .filter((record) => (
        (record.nodeId ?? ticket.status) === r.nodeId &&
        (record.round === undefined || record.round === r.round)
      )))
    const digestBody: TranscriptItem[] = stored.map((record) => ({
      kind: record.kind,
      at: record.at,
      text: record.text,
    }))
    const flags = traceRoundFlags(r)
    const isRemote = flags.isRemote
    const { isRecordOnly, isSuperseded, isInterrupted, isStuck, isUnbound, isRunning, isStopped } = flags
    let roundDeviceName: string | undefined
    // 本机会话在就展示完整会话（含工具过程）；其它设备只拿得到轻量执行记录。
    const orderedItems = !isRemote && tr?.items.length ? newestFirst(tr.items) : digestBody
    const body = keyOutputItems(orderedItems)
    const processBody = processStepItems(orderedItems)
    const loadingSession = !isRemote && !!r.sessionId && !tr && digestBody.length === 0 && !readErrors[key]
    const stepsVisible = stepsOpen[key] === true
    const stepsSummary = processBody.length
      ? isRunning
        ? runningStepText(processBody[0])
        : [processStepSummary(processBody), tr?.errors ? tr.errors + ' 个错误' : ''].filter(Boolean).join(' · ')
      : ''
    const statusLabel = isSuperseded
      ? '已取代'
      : isInterrupted
        ? '已中断'
        : isStuck
          ? '卡住'
          : isRecordOnly
            ? (r.finishedAt ? '已完成' : '历史记录')
          : isRemote
            ? isRunning
              ? '运行中'
              : r.finishedAt
                ? '已完成'
                : '历史记录'
            : isUnbound
              ? '正在启动'
              : isRunning
                ? '运行中'
                : isStopped
                  ? '已停止'
                  : '已完成'
    const statusColor = roundStatusColor({
      ticketStatus: ticket.status,
      isStuck,
      isSuperseded,
      isInterrupted,
      isStopped,
      isRunning,
      isUnbound,
      isRecordOnly,
    })
    const hidden = roundHidden(r)
    const usageText = usageLine(r.usage)
    const durationText = traceDurationText(r.startedAt, r.finishedAt)
    const bodyId = 'af-round-body-' + key.replace(/[^a-zA-Z0-9_-]/g, '-')
    const summaryClampKey = 'round:' + key + ':summary'
    const replyOpen = nodeReply?.nodeId === r.nodeId && nodeReply.round === r.round
    return (
      <article
        data-round-key={key}
        style={{ border: '1px solid var(--af-border)', borderLeft: '3px solid ' + statusColor, borderRadius: 8, padding: '10px 12px', background: 'var(--af-surface)', minWidth: 0 }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 8px', minHeight: 28 }}>
          <button
            type="button"
            aria-expanded={!hidden}
            aria-controls={bodyId}
            title="点击收起 / 展开这一轮"
            onClick={() => {
              // #16 F2：展开态点击本地收起；折叠态走 ui.navigate(open_round) 展开（契约动作）。
              if (!hidden) {
                setFolded((m) => ({ ...m, [key]: true }))
                return
              }
              void navigateFromUi({ action: 'open_round', ticket: ticket.id, node: r.nodeId, round: r.round })
            }}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 28, minWidth: 0, padding: '0 4px', marginLeft: -4, border: 0, background: 'transparent', color: 'inherit', fontFamily: 'inherit', cursor: 'pointer', textAlign: 'left', borderRadius: 8 }}
          >
            <span aria-hidden="true" style={{ width: 12, flexShrink: 0, fontSize: 12, lineHeight: '18px', color: 'var(--af-text-2)', textAlign: 'center' }}>{hidden ? '▸' : '▾'}</span>
            {/* 状态放最前面：节点名可能是「进行中」，不加标识会被读成「还在跑」。 */}
            <span
              style={{ display: 'inline-flex', alignItems: 'center', height: 20, padding: '0 6px', fontSize: 12, fontWeight: 600, lineHeight: 1, whiteSpace: 'nowrap', color: statusColor, border: '1px solid currentColor', borderRadius: 4 }}
              title={
                isStuck
                  ? sessionBridge.readOnly
                    ? '子代理卡住：' + (r.stuckReason ?? '长时间没有进展') + '；当前任务仅支持查看和回复'
                    : '子代理卡住：' + (r.stuckReason ?? '长时间没有进展') + '；可以中断或查看会话后决定'
                  : isRecordOnly
                    ? '这一轮保留了执行记录内容'
                  : isStopped
                    ? sessionBridge.readOnly
                      ? '会话已经结束，但这一轮没有提交结果；当前任务仅支持查看和回复'
                      : '会话已经结束，但这一轮没有提交结果；标记结束后任务才能继续流转'
                    : isRunning
                      ? isRemote
                        ? '来自「' + roundDeviceName + '」的执行正在进行'
                        : '子代理正在运行'
                      : isUnbound
                        ? '子代理正在启动'
                        : isSuperseded
                          ? '这一轮已被新一轮或任务终态取代'
                          : isInterrupted
                            ? '这一轮被中断，等待续跑或人工处理'
                            : isRemote
                              ? '由「' + roundDeviceName + '」执行'
                              : '这一轮已完成'
              }
            >
              {statusLabel}
            </span>
            {isRunning && <LoadingSpinner label="正在执行" size={12} />}
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: 650 }} title="节点是流程位置（看板的列），不是执行状态；执行状态看最前面的徽章">
              {nodeLabel(r.nodeId)}
            </span>
            <span style={{ fontSize: 12, color: 'var(--af-text-2)', whiteSpace: 'nowrap' }}>第 {r.round} 轮</span>
          </button>
          {r.latest && r.finishedAt && ticket.status === r.nodeId && ticket.status !== 'done' && ticket.status !== 'cancelled' && (
            <span
              style={{ fontSize: 12, color: 'var(--af-text-2)', border: '1px solid var(--af-border-soft)', borderRadius: 4, padding: '0 4px', whiteSpace: 'nowrap' }}
              title="这一轮已完成，任务还停在这个节点；可以由 main 流转，也可以在详情里手动操作"
            >
              待流转
            </span>
          )}
          <span style={{ flex: 1, minWidth: 4 }} />
          <TraceTime at={row.at} now={traceNow} note="这一轮的最后活动时刻" />
          <button
            type="button"
            style={{ ...traceActionBtn, color: replyOpen ? 'var(--af-accent)' : undefined }}
            title="针对这个节点回复：消息会发给任务 main，并带上任务 / 节点 / 轮次"
            onClick={() => {
              setFolded((m) => (m[key] === false ? m : { ...m, [key]: false }))
              setNodeReply({ nodeId: r.nodeId, round: r.round })
              setNodeReplyText('')
              setNodeReplyError('')
            }}
          >
            回复
          </button>
          {(isRunning || isStuck) && r.sessionId && !isRemote && !sessionBridge.readOnly && (
            <button type="button" style={traceActionBtn} onClick={() => void interrupt(r.nodeId)}>
              中断
            </button>
          )}
          {isStopped && !sessionBridge.readOnly && (
            <button
              type="button"
              style={traceActionBtn}
              title="会话已经结束但没有提交结果：标记这一轮结束（不会改任务状态）"
              onClick={() => void finishRound(r.nodeId)}
            >
              标记结束
            </button>
          )}
        </div>
        {!hidden && (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 10px', marginTop: 4, fontSize: 12, color: 'var(--af-text-2)' }}>
              {r.agentName && <span title="执行这一轮的子代理">{r.agentName}</span>}
              {r.reused && <span title={'复用第 ' + (r.reusedFromRound ?? '?') + ' 轮子代理'}>复用第 {r.reusedFromRound ?? '?'} 轮</span>}
              {isRemote && <span>来自「{roundDeviceName}」</span>}
              {durationText && <span>用时 {durationText}</span>}
              {usageText && <span title="本轮 token 用量：输入 / 缓存命中 / 输出">{usageText}</span>}
            </div>
            <div id={bodyId} style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {processBody.length > 0 && (
                <StepDisclosure
                  title="工作步骤"
                  summary={stepsSummary}
                  open={stepsVisible}
                  onToggle={() => setStepsOpen((m) => ({ ...m, [key]: !stepsVisible }))}
                >
                  <div style={{ maxHeight: 320, overflow: 'auto', padding: '1px 0 3px' }}>
                    {processBody.map((it, i) => (
                      <ProcessItemRow key={i} item={it} ticketId={ticket.id} />
                    ))}
                    {tr?.dropped ? (
                      <div style={{ fontSize: 12, color: 'var(--af-text-2)', padding: '4px 2px' }}>较早的步骤已省略</div>
                    ) : null}
                  </div>
                </StepDisclosure>
              )}
              {r.summary && (
                <TraceClampText
                  clampKey={summaryClampKey}
                  text={r.summary}
                  ticketId={ticket.id}
                  expanded={clampOpen[summaryClampKey] === true}
                  onToggle={() => toggleClamp(summaryClampKey)}
                  fontSize={14}
                  lineHeight={1.65}
                />
              )}
              {body.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxWidth: 960 }}>
                  {body.map((it, i) => {
                    const bodyKey = 'round:' + key + ':body:' + i
                    return (
                      <TraceClampText
                        key={i}
                        clampKey={bodyKey}
                        text={it.text}
                        ticketId={ticket.id}
                        expanded={clampOpen[bodyKey] === true}
                        onToggle={() => toggleClamp(bodyKey)}
                        fontSize={14}
                        lineHeight={1.65}
                      />
                    )
                  })}
                </div>
              )}
              {loadingSession && (
                <div style={{ fontSize: 12, color: 'var(--af-text-2)' }}>
                  <LoadingSpinner label="正在载入会话…" />
                </div>
              )}
              {!loadingSession && body.length === 0 && !r.summary && (
                isRunning ? (
                  <div style={{ fontSize: 12, color: 'var(--af-text-2)' }}>
                    <LoadingSpinner label={isRemote ? '正在等待「' + roundDeviceName + '」的输出…' : '正在等待回复…'} />
                  </div>
                ) : isRemote && processBody.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--af-text-2)' }}>还没有收到这一轮的会话内容。</div>
                ) : processBody.length > 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--af-text-2)' }}>这一轮没有文字回复。</div>
                ) : (!!tr || digestBody.length > 0) ? (
                  <div style={{ fontSize: 12, color: 'var(--af-text-2)' }}>本轮没有可显示的回复。</div>
                ) : null
              )}
              {!r.sessionId && !isRemote && digestBody.length === 0 && !r.summary && (
                <div style={{ fontSize: 12, color: 'var(--af-text-2)' }}>这一轮没有可查看的会话内容。</div>
              )}
              {readErrors[key] && (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 8px', padding: '6px 10px', borderLeft: '2px solid var(--af-danger)', borderRadius: '0 8px 8px 0', background: 'var(--af-danger-soft)', color: 'var(--af-danger)', fontSize: 12 }}>
                  <span style={{ fontWeight: 600 }}>错误 ·</span>
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{readErrors[key]}</span>
                  <button type="button" style={{ ...traceActionBtn, color: 'var(--af-danger)' }} onClick={() => retryTranscriptRead(r)}>
                    重试
                  </button>
                </div>
              )}
            </div>
          </>
        )}
        {hidden && (
          <div style={{ marginTop: 4, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', fontSize: 13, lineHeight: 1.5, color: 'var(--af-text-2)' }}>
            {r.summary ? summaryLine(r.summary, 400) || '（这一轮没有文字回复）' : '（这一轮没有文字回复）'}
          </div>
        )}
        {replyOpen && (
          <div style={{ marginTop: 8, display: 'flex', gap: 6, alignItems: 'flex-start', borderTop: '1px dashed var(--af-border)', paddingTop: 8 }}>
            <textarea
              value={nodeReplyText}
              rows={2}
              placeholder={'回复「' + nodeLabel(r.nodeId) + '」第 ' + r.round + ' 轮…'}
              onChange={(e) => setNodeReplyText(e.target.value)}
              {...nodeReplyEnter}
              style={{ flex: 1, fontSize: 14, lineHeight: 1.55, padding: '8px 10px', borderRadius: 10, boxSizing: 'border-box', resize: 'vertical', minHeight: 48 }}
            />
            <button type="button" style={{ ...traceActionBtn, alignSelf: 'flex-end' }} disabled={nodeReplyBusy || !nodeReplyText.trim()} onClick={() => void sendNodeReply()}>
              {nodeReplyBusy ? '发送中…' : '发送'}
            </button>
          </div>
        )}
        {replyOpen && nodeReplyError && (
          <div style={{ color: 'var(--af-danger)', fontSize: 12, marginTop: 4 }}>{nodeReplyError}</div>
        )}
      </article>
    )
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', containerType: 'inline-size' }}>
      <style>{`@container (max-width: 880px){.af-detail-grid{grid-template-columns:minmax(0,1fr) !important}.af-detail-side{order:-1}}
        @container (max-width: 560px){.af-trace-talk{grid-template-columns:auto 1fr !important}.af-trace-talk>.af-trace-talk-body{grid-column:1 / -1}.af-trace-head{align-items:center}}
        .af-trace button:focus-visible, .af-trace textarea:focus-visible{outline:2px solid var(--af-accent);outline-offset:2px}`}</style>
      <style>{`
        @keyframes af-rec-spin { to { transform: rotate(360deg) } }
        .af-rec-spinner { animation: af-rec-spin .75s linear infinite; box-sizing: border-box }
        [data-focus-highlight] { outline: 2px solid var(--af-accent) !important; outline-offset: 2px; border-radius: 8px; }
        @media (prefers-reduced-motion: reduce) { .af-rec-spinner { animation: none } [data-focus-highlight] { outline-offset: 0 } }
      `}</style>

      {/* 顶栏 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, rowGap: 6, flexWrap: 'wrap', flexShrink: 0, paddingBottom: 10, borderBottom: '1px solid var(--af-border-soft)' }}>
        <button type="button" style={ghostBtn} onClick={onClose} title="返回看板（Esc）">
          ← 返回
        </button>
        <span style={{ fontSize: 12, opacity: 0.6, whiteSpace: 'nowrap' }}>#{ticket.number}</span>
        {ticket.archived && <span style={{ fontSize: 11, opacity: 0.7, border: '1px solid var(--af-border)', borderRadius: 6, padding: '1px 6px', whiteSpace: 'nowrap' }}>已归档</span>}
        <span style={{ fontSize: 13, opacity: 0.82, whiteSpace: 'nowrap' }}>
          节点：{SYSTEM_LABEL[ticket.status] ?? columnLabel(ticket.workflowSteps, ticket.status)} · {roleText}
        </span>
        {/* #120：done 票的完成方式 / 上线版本号紧凑标签（老票没有完成方式数据时不显示）。 */}
        <CompletionTag ticket={ticket} workflows={workflows} />
        <span
          style={{ fontSize: 12, opacity: nonDefaultWorkflow ? 0.9 : 0.55, color: nonDefaultWorkflow ? 'var(--af-warn)' : undefined, whiteSpace: 'nowrap' }}
          title={
            nonDefaultWorkflow
              ? `这张票用的是「${workflowName}」，和项目默认模板不同；所以它的节点列和其它票不一样。新建任务时不要指定 workflowId 就会跟项目默认。`
              : `流程模板：${workflowName}`
          }
        >
          流程：{workflowName}
        </span>
        {roundsLoaded && (
          <span
            style={{ fontSize: 11, color: exec.color, border: '1px solid currentColor', borderRadius: 6, padding: '1px 7px', whiteSpace: 'nowrap' }}
            title={execTitle}
          >
            {exec.text}
          </span>
        )}
        {(ticket.execMode === 'plan' || ticket.execMode === 'goal') && (
          <span
            style={{ fontSize: 11, color: 'var(--af-accent)', border: '1px solid currentColor', borderRadius: 6, padding: '1px 7px', whiteSpace: 'nowrap' }}
            title="执行模式由 main 根据任务上下文和会话能力显式选择；系统不会根据节点名称自动猜测"
          >
            {MODE_LABEL[ticket.execMode]}
          </span>
        )}
        <span style={{ flex: 1 }} />
        {sessionBridge.readOnly ? (
          <span
            title="任务已经移交或由其他设备执行；这里只展示会话内容并允许回复，不提供会话绑定或直接控制"
            style={{ fontSize: 12, opacity: 0.8, border: '1px solid var(--af-border-soft)', background: 'var(--af-surface-2)', borderRadius: 999, padding: '2px 10px', whiteSpace: 'nowrap' }}
          >
            {sessionBridge.transferred ? '任务已移交' : '其他设备执行'} · 仅查看和回复
          </span>
        ) : (
          <>
            <span
              title="这张票的 owner 会话拥有全部写权限；其它会话只读，可发消息"
              style={{ fontSize: 12, opacity: 0.8, border: '1px solid var(--af-border-soft)', background: 'var(--af-surface-2)', borderRadius: 999, padding: '2px 10px', whiteSpace: 'nowrap' }}
            >
              票 owner：{ticket.sessionId ? (boundToCurrent ? '当前会话' : '已绑定') : '孤儿 · 可改绑'}
            </span>
            <button
              type="button"
              style={{ ...ghostBtn, ...(bindBusy || boundToCurrent || !currentSessionId ? { opacity: 0.55, cursor: 'default' } : {}) }}
              disabled={bindBusy || boundToCurrent || !currentSessionId}
              title="把这张票改绑给当前会话（需要确认；原 owner 将失去写权限）"
              onClick={() => {
                const sid = service?.currentSession?.()
                if (!sid) return onError('当前会话不可用，无法改绑。')
                if (!window.confirm('确定把这张票改绑给当前会话？原 owner 会话将失去写权限（仍可读取与发消息）。')) return
                setBindBusy(true)
                setBindNotice('')
                void command({ op: 'ticket.rebind', input: { ticketId: ticket.id, sessionId: sid } })
                  .then((r) => {
                    if (!r.ok) {
                      onError(r.error?.message ?? '改绑失败')
                      return
                    }
                    setBindNotice('已改绑给当前会话')
                    window.setTimeout(() => setBindNotice(''), 2000)
                    void onChanged()
                  })
                  .catch((error) => onError(String(error)))
                  .finally(() => setBindBusy(false))
              }}
            >
              {bindBusy ? '改绑中…' : boundToCurrent ? '当前会话已验证' : '改绑给当前会话'}
            </button>
            {bindNotice && <span style={{ fontSize: 12, color: 'var(--af-ok)' }}>{bindNotice}</span>}
          </>
        )}
        <select
          value={ticket.priority}
          aria-label="优先级"
          onChange={(e) =>
            void command({ op: 'ticket.update', input: { ticketId: ticket.id, patch: { priority: e.target.value as Ticket['priority'] } } }).then(onChanged)
          }
          style={{ fontSize: 13, padding: '4px 8px' }}
        >
          {(['none', 'low', 'medium', 'high', 'urgent'] as const).map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABEL[p]}
            </option>
          ))}
        </select>
        <button type="button" style={ghostBtn} onClick={() => void command({ op: 'ticket.archive', input: { ticketId: ticket.id, archived: !ticket.archived } }).then(onChanged)}>
          {ticket.archived ? '恢复' : '归档'}
        </button>
        {!confirmDelete ? (
          <button type="button" style={ghostBtn} onClick={() => setConfirmDelete(true)}>
            删除
          </button>
        ) : (
          <button
            type="button"
            style={{ ...btn, color: 'var(--af-danger)', border: '1px solid var(--af-danger)', background: 'var(--af-danger-soft)' }}
            onClick={() => void command({ op: 'ticket.delete', input: { ticketId: ticket.id } }).then((r) => (r.ok ? onClose() : onError(r.error?.message ?? '删除失败')))}
          >
            确认删除
          </button>
        )}
      </div>

      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', paddingRight: 4 }}>
        {/* #49：未委派 / 委派失败的 unknown 副作用在这里手动确认（面板顶部横幅已移除）。 */}
        <div data-focus="effect-confirm" id="focus-effect-confirm" tabIndex={-1} style={{ outline: 'none' }}>
          <EffectConfirmationPanel
            runtime={runtime}
            ticketId={ticket.id}
            onChanged={() => {
              void onChanged()
              onRuntimeChanged?.()
            }}
            onError={onError}
          />
        </div>
        {stopStatus && (
          <div
            data-stop-status={stopStatus.kind}
            style={{
              background: STOP_STYLE[stopStatus.kind].bg,
              border: `1px solid ${STOP_STYLE[stopStatus.kind].border}`,
              borderRadius: 10,
              padding: '9px 12px',
              marginTop: 10,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: '1 1 260px' }}>
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: STOP_STYLE[stopStatus.kind].color,
                  flexShrink: 0,
                }}
              />
              <strong style={{ fontSize: 13, color: STOP_STYLE[stopStatus.kind].color, whiteSpace: 'nowrap' }}>{stopStatus.label}</strong>
              <span style={{ fontSize: 13, opacity: 0.88, overflowWrap: 'anywhere' }}>{stopStatus.detail}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {stopStatus.kind === 'waiting_feedback' && (
                <button
                  type="button"
                  style={{ ...btn, background: 'var(--af-accent)', color: '#fff', border: '1px solid var(--af-accent)', fontWeight: 600 }}
                  onClick={() => {
                    if (stopStatus.feedbackInboxId && (!stopStatus.feedbackFocus || stopStatus.feedbackFocus === 'reply')) {
                      setReplyQuote({ id: stopStatus.feedbackInboxId, title: stopStatus.feedbackTitle || '留言' })
                    }
                    gotoFocus(stopStatus.feedbackFocus)
                  }}
                >
                  {stopStatus.feedbackFocus && stopStatus.feedbackFocus !== 'reply' ? '去处理' : '去回复'}
                </button>
              )}
              {stopStatus.canContinue && !sessionBridge.readOnly && (
                <button
                  type="button"
                  disabled={continueBusy}
                  style={
                    stopStatus.kind === 'waiting_feedback'
                      ? ghostBtn
                      : { ...btn, background: 'var(--af-accent)', color: '#fff', border: '1px solid var(--af-accent)', fontWeight: 600 }
                  }
                  title="继续原来的子代理；原会话无法直接恢复时会自动转交主会话"
                  onClick={() => void continueExecution()}
                >
                  {continueBusy ? '发送中…' : '继续执行'}
                </button>
              )}
            </div>
          </div>
        )}
        {continueNotice && !sessionBridge.readOnly && (
          <div
            role="status"
            onClick={() => setContinueNotice('')}
            style={{
              background: 'var(--af-accent-soft)',
              color: 'var(--af-accent)',
              borderRadius: 8,
              padding: '6px 10px',
              fontSize: 13,
              marginTop: 8,
              cursor: 'pointer',
            }}
          >
            {continueNotice}
          </div>
        )}
        {(executionStatus?.kind === 'waiting_dispatch' || executionStatus?.kind === 'not_started') && (
          <div
            style={{
              background: 'var(--af-warn-soft)',
              color: 'var(--af-warn)',
              borderRadius: 10,
              padding: '8px 12px',
              fontSize: 13,
              marginTop: 8,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <span style={{ minWidth: 0 }}>
              {executionStatus.reasonCode === 'plan_mode_limited' ? (
                <>
                  <strong>计划模式受限</strong> · 子代理已给出计划，但无法退出计划模式
                  {sessionBridge.readOnly ? '；当前任务仅支持查看和回复。' : '，需要 main 重新选择执行模式并派发。'}
                  {redispatchNotice && <span style={{ display: 'block', fontSize: 12, marginTop: 4 }}>{redispatchNotice}</span>}
                </>
              ) : (
                <>
                  <strong>当前节点还没有子代理</strong>
                  {sessionBridge.readOnly
                    ? ' · 当前任务仅支持查看会话和回复消息。'
                    : executionStatus.kind === 'not_started'
                      ? ' · 可以请求派发；如果 main 已经在等你反馈，点右侧「标记等待反馈」。'
                      : ' · 已自动流转，等待编排会话派发。'}
                  {requestDispatchNotice && <span style={{ display: 'block', fontSize: 12, marginTop: 4 }}>{requestDispatchNotice}</span>}
                </>
              )}
            </span>
            {sessionBridge.readOnly ? (
              <span style={{ fontSize: 12, flexShrink: 0, opacity: 0.72 }}>仅查看状态 · 可通过下方回复框发送消息</span>
            ) : (
              <span style={{ display: 'inline-flex', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  style={btn}
                  disabled={redispatchBusy || requestDispatchBusy}
                  onClick={() => void (executionStatus.reasonCode === 'plan_mode_limited' ? redispatch() : requestDispatch())}
                >
                  {redispatchBusy || requestDispatchBusy
                    ? '处理中…'
                    : executionStatus.reasonCode === 'plan_mode_limited'
                      ? '请求重新派发'
                      : '请求派发'}
                </button>
                <button
                  type="button"
                  style={{ ...btn, background: 'transparent' }}
                  disabled={waitReasonBusy}
                  onClick={() => void markWaitingForUser()}
                  title="main 在聊天里说需要用户反馈时，手动把工作台状态同步为等待用户反馈"
                >
                  {waitReasonBusy ? '标记中…' : '标记等待反馈'}
                </button>
              </span>
            )}
          </div>
        )}

        {/* 标题 / 描述 */}
        <div style={{ padding: '12px 0 4px' }}>
          {editing ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input value={title} onChange={(e) => setTitle(e.target.value)} style={{ padding: '7px 10px', fontSize: 16 }} />
              <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={5} style={{ padding: '8px 10px', fontSize: 14 }} />
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" style={btn} onClick={() => void save()}>
                  保存
                </button>
                <button type="button" style={btn} onClick={() => setEditing(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : (
            <div
              onClick={(event) => {
                // 链接 / 图片自己处理点击，不要因为点文档进入编辑模式。
                if ((event.target as HTMLElement).closest('a, img')) return
                setEditing(true)
              }}
              style={{ cursor: 'text' }}
              title="点击编辑标题 / 描述"
            >
              <strong style={{ fontSize: 20, lineHeight: 1.35, overflowWrap: 'anywhere' }}>{ticket.title}</strong>
              {ticket.description ? (
                <div style={{ opacity: 0.9, margin: '8px 0 0', maxWidth: 960 }}>
                  <RichText text={ticket.description} ticketId={ticket.id} style={{ fontSize: 14 }} />
                </div>
              ) : (
                <div style={{ fontSize: 13, opacity: 0.45, marginTop: 6 }}>点击补充描述…</div>
              )}
            </div>
          )}
        </div>
        {/* #155：blocked 四要素卡（详情顶部、过程记录上方）；旧 blocked 数据走回退文案。 */}
        {ticket.status === 'blocked' && (
          <BlockedReportCard
            ticket={ticket}
            activities={shownActivities}
            nodeLabel={nodeLabel}
            onReply={() => replyRef.current?.focus()}
            onViewTrace={() => {
              document.getElementById('af-detail-task-trace')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
            }}
          />
        )}
        {/* #131：本票的用户待办摘要（canonical whatUserMustDo / detail 各展示一次）；操作仍落在下方既有处理控件。 */}
        {ticketUserTodos.length > 0 && (
          <div data-testid="user-todo-summary" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
            {ticketUserTodos.map((todo) => {
              const meta = messageTypeLabel(todo.messageType)
              const focus = todo.action.target.surface === 'ticket' ? todo.action.target.focus : undefined
              const confirmKey = confirmFactKey(todo.id, todo.revision)
              return (
                <div
                  key={todo.id}
                  data-user-todo={todo.id}
                  data-message-type={todo.messageType}
                  data-focus={todo.messageType === 'user.confirm' ? 'confirm' : undefined}
                  id={todo.messageType === 'user.confirm' ? 'focus-confirm' : undefined}
                  tabIndex={todo.messageType === 'user.confirm' ? -1 : undefined}
                  style={{ border: '1px solid var(--af-border-soft)', borderRadius: 10, padding: '9px 12px', background: 'var(--af-surface-2)', display: 'flex', flexDirection: 'column', gap: 6, outline: 'none' }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 11, fontWeight: 600, color: meta.tone === 'warn' ? 'var(--af-warn)' : meta.tone === 'ok' ? 'var(--af-ok)' : meta.tone === 'danger' ? 'var(--af-danger)' : 'var(--af-accent)' }}>{meta.label}</span>
                    <span style={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>{todo.title}</span>
                    {!todo.read && <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--af-accent)' }} aria-label="未读" />}
                  </div>
                  <div style={{ fontSize: 13, lineHeight: '19px', overflowWrap: 'anywhere' }}>
                    <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--af-accent)', marginRight: 6 }}>需要你</span>
                    {todo.whatUserMustDo}
                  </div>
                  {todo.detail && <div style={{ fontSize: 12, lineHeight: '18px', opacity: 0.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{todo.detail}</div>}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    {focus && todo.messageType !== 'user.confirm' && (
                      <button type="button" style={{ ...btn, fontSize: 11, padding: '2px 8px' }} onClick={() => gotoFocus(focus)}>
                        {todo.action.label}
                      </button>
                    )}
                    {todo.messageType === 'user.confirm' && (confirmDone[confirmKey] ? (
                      <span role="status" style={{ fontSize: 12, color: 'var(--af-ok)', fontWeight: 600 }}>
                        {confirmDone[confirmKey] === 'confirmed' ? '已确认' : '已说明需要调整'}
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid="confirm-accept"
                          disabled={confirmBusyId === todo.id}
                          style={{ ...btn, background: 'var(--af-accent)', color: '#fff', border: '1px solid var(--af-accent)', fontWeight: 600, fontSize: 11, padding: '2px 8px' }}
                          onClick={() => void sendConfirmReply(todo.id, todo.revision, 'confirm')}
                        >
                          {confirmBusyId === todo.id ? '提交中…' : '确认'}
                        </button>
                        <button
                          type="button"
                          data-testid="confirm-adjust"
                          disabled={confirmBusyId === todo.id}
                          style={{ ...btn, fontSize: 11, padding: '2px 8px' }}
                          onClick={() => {
                            setConfirmError(null)
                            setConfirmAdjustId((cur) => (cur === confirmKey ? null : confirmKey))
                            setConfirmReason('')
                          }}
                        >
                          需要调整
                        </button>
                      </>
                    ))}
                    {todo.messageType === 'user.release_result' && (
                      <button
                        type="button"
                        data-testid="release-result-ack"
                        disabled={ackBusyId === todo.id}
                        style={{ ...btn, background: 'var(--af-accent)', color: '#fff', border: '1px solid var(--af-accent)', fontWeight: 600, fontSize: 11, padding: '2px 8px' }}
                        onClick={() => void acknowledgeRelease(todo.id)}
                      >
                        {ackBusyId === todo.id ? '确认中…' : '知道了'}
                      </button>
                    )}
                  </div>
                  {todo.messageType === 'user.confirm' && confirmAdjustId === confirmKey && !confirmDone[confirmKey] && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <textarea
                        value={confirmReason}
                        onChange={(e) => setConfirmReason(e.target.value)}
                        placeholder="请写明需要调整什么"
                        aria-label="需要调整什么"
                        rows={2}
                        style={{ padding: '6px 8px', fontSize: 12 }}
                      />
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          data-testid="confirm-adjust-submit"
                          disabled={confirmBusyId === todo.id}
                          style={{ ...btn, fontSize: 11, padding: '2px 8px' }}
                          onClick={() => void sendConfirmReply(todo.id, todo.revision, 'adjust')}
                        >
                          {confirmBusyId === todo.id ? '提交中…' : '提交调整'}
                        </button>
                        <button
                          type="button"
                          style={{ ...btn, fontSize: 11, padding: '2px 8px', background: 'transparent' }}
                          onClick={() => {
                            setConfirmAdjustId(null)
                            setConfirmReason('')
                            setConfirmError(null)
                          }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                  {confirmError?.key === confirmKey && (
                    <div role="alert" style={{ fontSize: 12, color: 'var(--af-danger)' }}>{confirmError.text}</div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* #131：父任务只保留单条入口（#106 发现能力保留）；正文与回复框统一在收件箱/子任务处理区，不重复展示。 */}
        {pendingReplyCount > 0 && (
          <div
            data-pending-replies
            data-pending-replies-count={pendingReplyCount}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              marginTop: 10,
              padding: '8px 12px',
              borderRadius: 10,
              border: '1px solid var(--af-border-soft)',
              background: 'var(--af-surface-2)',
              fontSize: 13,
            }}
          >
            <span>子任务有 {pendingReplyCount} 项待你回复</span>
            <button
              type="button"
              data-testid="open-pending-replies"
              onClick={() => onOpenPendingReplies?.()}
              style={{ ...btn, border: 0, background: 'transparent', color: 'var(--af-accent)', fontWeight: 600, padding: '2px 4px' }}
            >
              去收件箱处理 →
            </button>
          </div>
        )}
        {childTickets.length > 0 && (
          <Section
            title="子任务"
            right={
              <span style={{ fontSize: 11, color: 'var(--af-text-2)' }}>
                {childrenProgress?.text ?? `子任务 ${doneChildren}/${childTickets.length} 完成`}
              </span>
            }
          >
            {integrationLine && (
              <div
                style={{ fontSize: 11, color: integrationLine.color, marginBottom: 6, overflowWrap: 'anywhere' }}
                title={integrationLine.detail ?? integrationLine.text}
              >
                {integrationLine.text}
              </div>
            )}
            <SubtaskList subtasks={childTickets} executionStatuses={childExecutionStatuses} onOpenTicket={onOpenTicket} />
          </Section>
        )}

        <div className="af-detail-grid" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 0, alignItems: 'start' }}>
          {/* 主列 */}
          <div style={{ minWidth: 0 }}>
            <div data-focus="deliverable" id="focus-deliverable" tabIndex={-1} style={{ outline: 'none' }}>
              {ticket.parentId ? (
                <SubtaskDelivery ticket={ticket} parent={parentTicket} onOpenParent={parentTicket ? () => onOpenTicket?.(parentTicket.id) : undefined} />
              ) : (
                <DeliverySection ticket={ticket} project={project} deviceNames={deviceNames} onChanged={onChanged} onError={onError} />
              )}
            </div>

            <section className="af-trace" style={{ borderTop: '1px solid var(--af-border-soft)', paddingTop: 10, marginTop: 12 }}>
              <div className="af-trace-head" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '6px 8px', marginBottom: 10 }}>
                <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650, lineHeight: 1.4 }}>过程记录</h2>
                <span style={{ fontSize: 12, color: 'var(--af-text-2)' }}>按时间倒序 · 只读</span>
                <span style={{ flex: 1, minWidth: 8 }} />
                <div role="group" aria-label="折叠控制" style={{ display: 'inline-flex', border: '1px solid var(--af-border)', borderRadius: 8, overflow: 'hidden' }}>
                  <button
                    type="button"
                    aria-pressed={allRoundsExpanded}
                    onClick={() => setAllRoundsHidden(false)}
                    style={{ ...traceSegmentBtn, ...(allRoundsExpanded ? traceSegmentActive : null) }}
                  >
                    全部展开
                  </button>
                  <button
                    type="button"
                    aria-pressed={allRoundsCollapsed}
                    onClick={() => setAllRoundsHidden(true)}
                    style={{ ...traceSegmentBtn, borderLeft: '1px solid var(--af-border)', ...(allRoundsCollapsed ? traceSegmentActive : null) }}
                  >
                    全部收起
                  </button>
                </div>
                <span title={traceCounts.detail} style={{ fontSize: 12, color: 'var(--af-text-2)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }} {...(aiDecisionCount > 0 ? { 'data-testid': 'ai-decision-count' } : {})}>
                  共 {traceCounts.total} 条{aiDecisionCount > 0 ? ` · ${aiDecisionCount} 条 AI 自决` : ''}
                </span>
                {aiDecisionCount > 0 && (
                  <button
                    type="button"
                    data-testid="ai-decision-filter"
                    aria-pressed={aiOnly}
                    onClick={() => setAiOnly((value) => !value)}
                    style={{
                      border: 0,
                      background: 'transparent',
                      color: aiOnly ? 'var(--af-accent)' : 'var(--af-text-2)',
                      fontSize: 10,
                      padding: '2px 4px',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    只看 AI 自决
                  </button>
                )}
              </div>
              <div id="af-detail-task-trace" role="region" aria-label="过程记录">
              {aiOnly && (
                <div role="status" style={{ fontSize: 11, color: 'var(--af-text-2)', marginBottom: 6 }}>
                  只看 AI 自决 · 显示 {aiDecisionCount} / {traceTimeline.length} 条{' '}
                  <button
                    type="button"
                    onClick={() => setAiOnly(false)}
                    style={{ border: 0, background: 'transparent', color: 'var(--af-accent)', fontSize: 11, cursor: 'pointer', padding: '2px 4px' }}
                  >
                    恢复全部
                  </button>
                </div>
              )}
              {(ticket.skippedSteps ?? []).length > 0 && (
                <div style={{ background: 'var(--af-warn-soft)', color: 'var(--af-warn)', borderRadius: 4, padding: 6, fontSize: 12, marginBottom: 8 }}>
                  跳过：{(ticket.skippedSteps ?? []).map((s) => s.title).join('、')}
                  {ticket.skippedSteps?.at(-1)?.reason ? '（原因：' + ticket.skippedSteps.at(-1)?.reason + '）' : ''}
                </div>
              )}
              {ticket.deployedAt && (
                <div style={{ color: 'var(--af-ok)', fontSize: 12, marginBottom: 6 }}>
                  部署 · {new Date(ticket.deployedAt).toLocaleString('zh-CN', { hour12: false })}
                  {shownActivities.filter((a) => a.type === 'deploy').at(-1)?.text ? ' · ' + shownActivities.filter((a) => a.type === 'deploy').at(-1)?.text : ''}
                </div>
              )}
              {traceTimeline.length === 0 ? (
                <div style={{ border: '1px dashed var(--af-border)', borderRadius: 8, padding: '24px 12px', textAlign: 'center', color: 'var(--af-text-2)', fontSize: 12 }}>
                  <strong style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--af-text)' }}>还没有过程记录</strong>
                  <span style={{ display: 'block', marginTop: 4 }}>任务开始执行后，这里会按时间倒序显示每一轮的结果、对话和流程变化。</span>
                </div>
              ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {tracePageEntries.map((entry, entryIndex) => {
                const anchorAt = traceEntryAt(entry)
                const previous = entryIndex > 0 ? tracePageEntries[entryIndex - 1] : undefined
                const showDay = !previous || traceDateKey(anchorAt) !== traceDateKey(traceEntryAt(previous))
                const entryKey = entry.kind === 'item' ? entry.item.id : entry.id
                return (
                  <Fragment key={entryKey}>
                    {showDay && (
                      <div
                        role="separator"
                        aria-label={traceDayLabel(anchorAt, traceNow)}
                        style={{ display: 'flex', alignItems: 'center', gap: 8, height: 24, margin: '4px 0 0', position: 'sticky', top: 0, zIndex: 5, background: 'var(--af-surface)', fontSize: 12, fontWeight: 600, lineHeight: '24px', color: 'var(--af-text-2)' }}
                      >
                        <span>{traceDayLabel(anchorAt, traceNow)}</span>
                        <span aria-hidden="true" style={{ flex: 1, height: 1, background: 'var(--af-border-soft)' }} />
                      </div>
                    )}
                    {entry.kind === 'event-group' ? (
                      <TraceEventGroupRow
                        group={entry}
                        ticketId={ticket.id}
                        now={traceNow}
                        open={groupOpen[entry.id] === true}
                        onToggle={() => toggleGroup(entry.id)}
                      />
                    ) : (
                      renderTraceRow(entry.item)
                    )}
                  </Fragment>
                )
              })}
              {tracePageView.hidden > 0 && (
                <div style={{ display: 'flex', justifyContent: 'center', padding: '2px 0' }}>
                  <button
                    type="button"
                    style={{ ...traceActionBtn, height: 32 }}
                    title={'默认只渲染最近 ' + TRACE_PAGE_SIZE + ' 条；更早的执行记录和轮次按需加载。'}
                    onClick={() => setTraceLimit(tracePageView.nextLimit)}
                  >
                    加载更早的 {Math.min(TRACE_PAGE_SIZE, tracePageView.hidden)} 条（还剩 {tracePageView.hidden} 条）
                  </button>
                </div>
              )}
              </div>
              )}
              </div>
            </section>

          </div>

          {/* 任务正文下面的横向折叠区（默认收起），用 order:-1 排到回复 / 执行记录之前 */}
          <div className="af-detail-side" style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start', marginTop: 4, order: -1 }}>
            <Section title="关联任务" collapsible>
              <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {parentTicket ? (
                  <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    ↳ 父任务{' '}
                    <span
                      style={{ color: 'var(--af-accent)', cursor: onOpenTicket ? 'pointer' : 'default' }}
                      onClick={() => onOpenTicket?.(parentTicket.id)}
                      title="点击打开父任务"
                    >
                      #{parentTicket.number} {parentTicket.title}
                    </span>
                  </div>
                ) : (
                  <div style={{ opacity: 0.5 }}>顶层任务</div>
                )}
                {childTickets.length > 0 && (
                  <div style={{ opacity: 0.7 }}>{childrenProgress?.text ?? `子任务 ${doneChildren}/${childTickets.length} 完成`}</div>
                )}
                <div style={{ display: 'flex', gap: 4, marginTop: 2 }}>
                  <input
                    value={subtaskTitle}
                    onChange={(e) => setSubtaskTitle(e.target.value)}
                    placeholder="新子任务标题"
                    aria-label="新子任务标题"
                    style={{ fontSize: 12, padding: 3, flex: 1, minWidth: 0 }}
                  />
                  <button type="button" style={btn} disabled={subtaskBusy || !subtaskTitle.trim()} onClick={() => void createSubtask()}>
                    {subtaskBusy ? '创建中…' : '新建子任务'}
                  </button>
                </div>
                {subtaskError && <div style={{ color: 'var(--af-danger)' }}>{subtaskError}</div>}
              </div>
            </Section>

            <Section title="流转" collapsible>
              <div
                data-focus={userApproval ? (releaseApproval ? 'release-approval' : 'acceptance') : undefined}
                id={userApproval ? (releaseApproval ? 'focus-release-approval' : 'focus-acceptance') : undefined}
                tabIndex={userApproval ? -1 : undefined}
                style={{ display: 'flex', gap: 4, flexWrap: 'wrap', fontSize: 12, outline: 'none' }}
              >
                {previewStep && !noPreviewDeclared && (
                  <button
                    type="button"
                    style={moveBtn}
                    title={hasStaticPreview ? '本机预览，供 QA / 宿主验收；不会上传' : undefined}
                    onClick={() => void deployPreview()}
                  >
                    部署当前分支预览
                  </button>
                )}
                {releasePlanStep && (
                  <button type="button" style={moveBtn} onClick={() => void prepareRelease()}>
                    生成正式发布计划
                  </button>
                )}
                {productionReleaseStep && (
                  <button type="button" style={moveBtn} onClick={() => void executeRelease()}>
                    执行已批准发布
                  </button>
                )}
                {recoveryKind === 'merge-revert' && (
                  <button
                    type="button"
                    style={moveBtn}
                    onClick={() => {
                      setRecoveryAction('merge-revert')
                      setRecoveryReason('')
                    }}
                  >
                    撤销共享 main 合并
                  </button>
                )}
                {recoveryKind === 'release-rollback' && (
                  <button
                    type="button"
                    style={moveBtn}
                    onClick={() => {
                      setRecoveryAction('release-rollback')
                      setRecoveryReason('')
                    }}
                  >
                    回滚正式发布
                  </button>
                )}
                {gate && targets.length > 0 && (
                  <select
                    value={verdict}
                    aria-label="审查结论"
                    onChange={(e) => setVerdict(e.target.value as 'pass' | 'fail')}
                    style={{ fontSize: 12, padding: 2 }}
                    title="gate 节点：流转时要带审查结论（pass / fail）"
                  >
                    <option value="pass">结论：通过</option>
                    <option value="fail">结论：不通过</option>
                  </select>
                )}
                {shownTargets.map((to) => (
                  <button
                    key={to}
                    type="button"
                    style={moveBtn}
                    onClick={() => void moveWithSkipCheck(to)}
                  >
                    → {SYSTEM_LABEL[to] ?? columnLabel(ticket.workflowSteps, to)}
                  </button>
                ))}
                {shownTargets.length === 0 && <span style={{ fontSize: 12, opacity: 0.5 }}>终态，不能再流转</span>}
              </div>
              {recoveryAction && (
                <div
                  style={{
                    marginTop: 8,
                    padding: 10,
                    border: '1px solid var(--af-warn)',
                    borderRadius: 8,
                    background: 'var(--af-warn-soft)',
                    fontSize: 12,
                    lineHeight: 1.55,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    {recoveryAction === 'merge-revert' ? '撤销已进入共享 main 的合并' : '回滚正式环境发布'}
                  </div>
                  <div style={{ opacity: 0.82, margin: '3px 0 6px' }}>
                    {recoveryAction === 'merge-revert'
                      ? '将以 git revert 生成新的撤销提交并推送到 main，不重写共享历史。撤销后任务进入 blocked，可关联后续修复。'
                      : '将逐项执行本次正式发布目标的 rollbackCommand，并重新验证服务器结果。App 不能保证回滚已安装版本；无法可靠回滚的目标会明确标为未支持或暂停。'}
                  </div>
                  <textarea
                    value={recoveryReason}
                    onChange={(event) => setRecoveryReason(event.target.value)}
                    placeholder={
                      recoveryAction === 'merge-revert'
                        ? '必填：为什么需要撤销这次合并'
                        : '必填：回滚原因、影响范围和后续处理'
                    }
                    aria-label={recoveryAction === 'merge-revert' ? '撤销合并原因' : '正式发布回滚原因'}
                    style={{ width: '100%', minHeight: 58, fontSize: 12, padding: 6, boxSizing: 'border-box' }}
                  />
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    <button type="button" style={moveBtn} disabled={recoveryBusy || !recoveryReason.trim()} onClick={() => void submitRecovery()}>
                      {recoveryBusy ? '处理中…' : '确认执行'}
                    </button>
                    <button
                      type="button"
                      style={ghostBtn}
                      disabled={recoveryBusy}
                      onClick={() => {
                        setRecoveryAction(null)
                        setRecoveryReason('')
                      }}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}
              {userApproval && (
                <div style={{ marginTop: 6, fontSize: 12 }}>
                  <div style={{ opacity: 0.75, marginBottom: 4 }}>
                    这里只能由你本人确认；确认会绑定当前预览版本，之后有新提交会自动判定过期。
                  </div>
                  {/* #30：验收对象是集成结果——正常路径显示父任务 QA 报告；没有 QA 节点的兜底路径才提示「父任务未单独测试」。 */}
                  {childTickets.length > 0 && (
                    <div
                      data-testid="integration-evidence"
                      style={{ marginTop: 4, padding: '6px 10px', border: '1px solid var(--af-border-soft)', borderRadius: 8, fontSize: 11, lineHeight: 1.6 }}
                    >
                      <div>
                        集成自 {childTickets.length} 个子任务（{childrenProgress?.text}）
                        {ticket.integration?.head ? ` · 预览 commit ${ticket.integration.head.slice(0, 12)}` : ''}
                      </div>
                      {ticket.functionalTest?.verdict === 'pass' ? (
                        <div style={{ color: 'var(--af-ok)' }}>
                          父任务 QA 通过{ticket.functionalTest.summary ? `：${ticket.functionalTest.summary.replace(/\s+/g, ' ').slice(0, 160)}` : ''}
                        </div>
                      ) : (
                        <div style={{ color: 'var(--af-warn)' }}>父任务未单独测试 · 证据来自 {doneChildren} 个已完成的子任务</div>
                      )}
                    </div>
                  )}
                  <textarea
                    value={acceptanceNote}
                    onChange={(e) => setAcceptanceNote(e.target.value)}
                    placeholder="验收备注（不通过时写明需要修改什么）"
                    aria-label="用户验收备注"
                    style={{ width: '100%', minHeight: 54, fontSize: 12, padding: 6 }}
                  />
                </div>
              )}
              {ticket.release?.plan && (
                <div data-focus="release-record" id="focus-release-record" tabIndex={-1} style={{ marginTop: 8, padding: 8, border: '1px solid var(--af-border-soft)', borderRadius: 8, fontSize: 11, lineHeight: 1.6, outline: 'none' }}>
                  <div style={{ fontWeight: 600 }}>
                    正式发布计划 · {ticket.release.plan.commit.slice(0, 12)}
                    {ticket.release.approval && ` · ${ticket.release.approval.decision === 'approved' ? '用户已批准' : '用户已拒绝'}`}
                  </div>
                  {ticket.release.plan.targets.map((target) => {
                    const execution = ticket.release?.execution?.targets.find((x) => x.targetId === target.targetId)
                    return (
                      <div key={target.targetId} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span>
                          {target.label}
                          {target.versionName ? ` · ${target.versionName}(${target.versionCode ?? '-'})` : ''}
                          {target.artifactHash ? ` · ${target.artifactHash.slice(0, 10)}` : ''}
                          {execution ? ` · ${execution.status}` : ''}
                        </span>
                        {productionReleaseStep && (execution?.status === 'submitted' || execution?.status === 'waiting_external') && (
                          <>
                            <button type="button" style={moveBtn} onClick={() => openReleaseTargetConfirm(target.targetId, 'live', target.label)}>确认已发布</button>
                            <button type="button" style={moveBtn} onClick={() => openReleaseTargetConfirm(target.targetId, 'failed', target.label)}>标记失败</button>
                          </>
                        )}
                      </div>
                    )
                  })}
                  {releaseTargetAsk && (
                    <div style={{ marginTop: 6, padding: 8, border: '1px solid var(--af-border-soft)', borderRadius: 6 }}>
                      <div style={{ fontWeight: 600 }}>
                        {releaseTargetAsk.status === 'live' ? '确认已发布' : '标记发布失败'} · {releaseTargetAsk.label}
                      </div>
                      <textarea
                        value={releaseTargetEvidence}
                        onChange={(event) => setReleaseTargetEvidence(event.target.value)}
                        placeholder={releaseTargetAsk.status === 'live' ? '必填：商店链接或发布证据' : '必填：失败原因'}
                        aria-label={releaseTargetAsk.status === 'live' ? '发布证据' : '发布失败原因'}
                        style={{ width: '100%', minHeight: 46, fontSize: 12, padding: 6, marginTop: 4, boxSizing: 'border-box' }}
                      />
                      <div style={{ display: 'flex', gap: 6, marginTop: 5 }}>
                        <button
                          type="button"
                          style={moveBtn}
                          disabled={releaseTargetBusy || !releaseTargetEvidence.trim()}
                          onClick={() => void confirmReleaseTarget()}
                        >
                          {releaseTargetBusy ? '提交中…' : '确认'}
                        </button>
                        <button
                          type="button"
                          style={ghostBtn}
                          disabled={releaseTargetBusy}
                          onClick={() => {
                            setReleaseTargetAsk(null)
                            setReleaseTargetEvidence('')
                          }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {ticket.release?.rollback && (
                <div style={{ marginTop: 8, padding: 8, border: '1px solid var(--af-border-soft)', borderRadius: 8, fontSize: 11, lineHeight: 1.6 }}>
                  <div style={{ fontWeight: 600 }}>正式发布回滚 · {ticket.release.rollback.status}</div>
                  {ticket.release.rollback.targets.map((target) => (
                    <div key={target.targetId}>
                      {target.targetId} · {target.status}
                      {target.detail ? ` · ${target.detail}` : ''}
                      {target.error ? ` · ${target.error}` : ''}
                    </div>
                  ))}
                </div>
              )}
              {(ticket.env?.preview || ticket.functionalTest || ticket.acceptance) && (
                <div style={{ marginTop: 6, fontSize: 11, opacity: 0.75, lineHeight: 1.55 }}>
                  {ticket.env?.preview && (
                    <div>
                      当前预览：{ticket.env.preview.branch} @{' '}
                      {ticket.env.preview.commits
                        ? Object.entries(ticket.env.preview.commits).map(([id, sha], index) => (
                            <span key={id}>{index > 0 ? ' · ' : ''}{repositoryDisplayName(id, project?.repositories)} {sha.slice(0, 12)}</span>
                          ))
                        : ticket.env.preview.commit.slice(0, 12)}
                    </div>
                  )}
                  {ticket.functionalTest && (
                    <div>
                      功能测试：{ticket.functionalTest.verdict === 'pass' ? '通过' : '不通过'} @ {ticket.functionalTest.commit.slice(0, 12)}
                    </div>
                  )}
                  {ticket.acceptance && (
                    <div>
                      {ticket.acceptance.decidedBy === 'main' ? 'main 代用户确认' : '用户确认'}：
                      {ticket.acceptance.decision === 'accepted' ? '通过' : '不通过'} @ {ticket.acceptance.commit.slice(0, 12)}
                    </div>
                  )}
                </div>
              )}
              {ticket.needsMapping && (
                <div style={{ background: 'var(--af-warn-soft)', color: 'var(--af-warn)', borderRadius: 4, padding: 6, fontSize: 12, marginTop: 8 }}>
                  <div>流程模板已改版，当前节点「{ticket.status}」不存在，请映射到新节点：</div>
                  <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                    <select value={remapTo} onChange={(e) => setRemapTo(e.target.value)} style={{ flex: 1, fontSize: 12, padding: 2 }}>
                      <option value="">选择新节点…</option>
                      {(template?.steps ?? []).map((s) => (
                        <option key={s.id ?? s.name} value={s.id ?? s.name}>
                          {s.title || s.name || s.id}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      style={btn}
                      disabled={!remapTo}
                      onClick={() =>
                        void command({ op: 'ticket.remap', input: { ticketId: ticket.id, to: remapTo } }).then(async (r) => {
                          if (!r.ok) onError(r.error?.message ?? '映射失败')
                          setRemapTo('')
                          await onChanged()
                        })
                      }
                    >
                      映射
                    </button>
                  </div>
                </div>
              )}
            </Section>

            <Section
              title="环境"
              collapsible
              right={
                <button type="button" style={btn} disabled={envBusy} onClick={() => void prepareEnv()}>
                  {envBusy ? '准备中…' : ticket.worktree ? '重新准备' : '准备环境'}
                </button>
              }
            >
              {ticket.worktree ? (
                <div style={{ fontSize: 12, opacity: 0.8, overflowWrap: 'anywhere', ...mono }}>
                  {ticket.worktree.branch}
                  <br />
                  {ticket.worktree.path}
                </div>
              ) : (
                <div style={{ fontSize: 12, opacity: 0.5 }}>还没有准备工作区</div>
              )}
              {ticket.worktree?.setupHash && (
                <div style={{ fontSize: 11, opacity: 0.55, marginTop: 2 }}>环境 {ticket.worktree.setupFailed ? '初始化失败' : '就绪'}</div>
              )}
              {ticket.worktree?.setupFailed && (
                <div style={{ background: 'var(--af-danger-soft)', color: 'var(--af-danger)', borderRadius: 4, padding: 6, fontSize: 12, marginTop: 4 }}>
                  环境初始化失败，派发已被拒绝。修复项目环境命令后重新准备。
                </div>
              )}
            </Section>

            <Section title="测试环境" collapsible>
              <TicketEnvSection ticket={ticket} project={project} onChanged={onChanged} activities={shownActivities} onOpenSharing={onOpenSharing} />
            </Section>

            <Section title="合并到主仓" collapsible>
              {ticket.parentId ? (
                // #30：子任务不单独合并——分支随父任务一起合入主干。
                <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ opacity: 0.8 }}>{childDeliveryLabel(ticket, parentTicket).replace(/^完成 · /, ticket.status === 'done' ? '完成 · ' : '')}</div>
                  <div style={{ opacity: 0.6 }}>子任务不单独合并：分支先并入父任务分支，再随父任务一起合入主干（一次合并、一个回滚点）。</div>
                  {parentTicket && (
                    <button type="button" style={btn} onClick={() => onOpenTicket?.(parentTicket.id)}>
                      打开父任务 #{parentTicket.number}
                    </button>
                  )}
                </div>
              ) : (<>
              {!check && !mergeResult && (
                <button
                  type="button"
                  style={btn}
                  onClick={() => void runCheck()}
                  disabled={!mergeActionAvailable}
                  title={
                    !mergeActionAvailable
                      ? '任务进入代码合并节点或 done 后才能合并'
                      : '检查是否可以合入主干并推送'
                  }
                >
                  合并检查
                </button>
              )}
              {check && (
                <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ color: check.reasons.length ? 'var(--af-danger)' : 'var(--af-ok)', fontWeight: 600 }}>{check.ok ? '可以合并' : '有阻塞项'}</div>
                  {check.reasons.map((r) => (
                    <div key={r} style={{ color: 'var(--af-danger)' }}>
                      · {r}
                    </div>
                  ))}
                  {check.warnings.map((w) => (
                    <div key={w} style={{ color: 'var(--af-warn)' }}>
                      · {w}
                    </div>
                  ))}
                  <div style={{ opacity: 0.7 }}>
                    {check.commits.length} 个提交 · 领先 {check.ahead} · 落后 {check.behind}
                  </div>
                  {!!check.children?.length && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 8, borderLeft: '2px solid var(--af-border-soft)' }}>
                      <div style={{ opacity: 0.7 }}>子任务分支（{check.children.length}）</div>
                      {check.children.map((child) => (
                        <div key={child.ticketId} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', ...mono, fontSize: 11 }}>
                          <span>#{child.number}</span>
                          <span style={{ color: child.status === 'done' ? 'var(--af-ok)' : 'var(--af-warn)' }}>{child.status === 'done' ? CHILD_BUCKET_LABEL.done : child.status === 'blocked' ? CHILD_BUCKET_LABEL.blocked : '进行中'}</span>
                          {child.branch && <span style={{ opacity: 0.7 }}>{child.branch}</span>}
                          <span style={{ color: child.contained ? 'var(--af-ok)' : child.conflictFiles.length ? 'var(--af-danger)' : 'var(--af-warn)' }}>
                            {child.contained ? '已并入父分支' : child.conflictFiles.length ? `预演冲突：${child.conflictFiles.join(', ')}` : '待并入父分支'}
                          </span>
                          {child.onMain && <span style={{ opacity: 0.6 }}>已在 main</span>}
                          {child.qaVerdict && <span style={{ opacity: 0.7 }}>QA {child.qaVerdict}</span>}
                          {child.worktreeDirty && <span style={{ color: 'var(--af-warn)' }}>worktree 有改动</span>}
                        </div>
                      ))}
                    </div>
                  )}
                  {check.commits.slice(0, 5).map((c) => (
                    <div key={c} style={{ ...mono, fontSize: 11, opacity: 0.7, overflowWrap: 'anywhere' }}>
                      {c}
                    </div>
                  ))}
                  {check.diffStat && <pre style={{ fontSize: 10, opacity: 0.6, margin: 0, whiteSpace: 'pre-wrap' }}>{check.diffStat}</pre>}
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button type="button" style={btn} disabled={check.reasons.length > 0} onClick={() => void runMerge()}>
                      确认合并并推送主干（--no-ff）
                    </button>
                    <button type="button" style={btn} onClick={() => setCheck(null)}>
                      取消
                    </button>
                  </div>
                </div>
              )}
              {mergeResult && (
                <div style={{ fontSize: 12 }}>
                  <div style={{ color: mergeResult.merged ? 'var(--af-ok)' : 'var(--af-danger)', fontWeight: 600 }}>{mergeResult.merged ? '合并成功' : '合并中止'}</div>
                  <div style={{ opacity: 0.8, whiteSpace: 'pre-wrap' }}>{mergeResult.summary}</div>
                  {mergeResult.conflictFiles.length > 0 && <div>冲突文件：{mergeResult.conflictFiles.join(', ')}</div>}
                  {mergeResult.merged && (
                    <button type="button" style={{ ...btn, background: 'transparent', color: 'var(--af-danger)', marginTop: 4 }} onClick={() => void runAbort()}>
                      回滚到备份 ref
                    </button>
                  )}
                </div>
              )}
              {ticket.mergedAt && !mergeResult && <div style={{ fontSize: 12, opacity: 0.7 }}>已合并 · {new Date(ticket.mergedAt).toLocaleString()}</div>}
              </>)}
            </Section>
          </div>
        </div>
      </div>
      {/* 吸底回复框：DSH 同款圆角卡片（28px 圆角 / 14px 字号 / 发丝边），统一发给创建这张票的 main。 */}
      <div style={{ flexShrink: 0, background: 'transparent', padding: '10px 2px 4px' }}>
        <div
          data-focus="reply"
          id="focus-reply"
          tabIndex={-1}
          style={{
            outline: 'none',
            borderRadius: 'var(--af-radius-panel, 28px)',
            background: 'var(--af-surface-2)',
            border: '1px solid var(--af-border-soft)',
            boxShadow: 'var(--af-shadow-soft)',
            padding: '10px 10px 10px 16px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {(replyQuote || attachments.length > 0) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', paddingTop: 4, paddingLeft: 2 }}>
          {replyQuote && (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12,
                background: 'var(--af-accent-soft)',
                color: 'var(--af-accent)',
                borderRadius: 999,
                padding: '2px 10px',
                maxWidth: 420,
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>回复留言：{replyQuote.title}</span>
              <button type="button" aria-label="取消引用" onClick={() => setReplyQuote(null)} style={{ border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }}>
                ×
              </button>
            </span>
          )}
          {replyNode && (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11,
                background: 'rgba(127,127,127,0.10)',
                color: 'var(--af-text-2)',
                borderRadius: 999,
                padding: '2px 8px',
                maxWidth: 260,
              }}
              title="这条回复会直接投给该节点仍在运行的子代理；子代理已结束则自动回退 main"
            >
              直投节点：{nodeLabel(replyNode.nodeId)}
              <button type="button" aria-label="取消直投" onClick={() => setReplyNode(null)} style={{ border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }}>
                ×
              </button>
            </span>
          )}
          {attachments.map((a) => (
            <span
              key={a.path}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12,
                border: '1px solid var(--af-border)',
                borderRadius: 999,
                padding: '2px 10px',
                maxWidth: 260,
              }}
              title={a.path}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</span>
              <button type="button" aria-label="移除附件" onClick={() => setAttachments((list) => list.filter((x) => x.path !== a.path))} style={{ border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }}>
                ×
              </button>
            </span>
          ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end' }}>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              const next = files
                .map((f) => ({ name: f.name, path: localPathForFile(f) || (f as File & { path?: string }).path || '' }))
                .filter((a) => !!a.path)
              if (next.length < files.length) setReplyError('当前环境拿不到文件路径，附件没有加入；可以把文件放进任务工作区再写路径。')
              if (next.length) {
                setAttachments((list) => {
                  const seen = new Set(list.map((a) => a.path))
                  return [...list, ...next.filter((a) => !seen.has(a.path))]
                })
              }
              e.target.value = ''
            }}
          />
          <button
            type="button"
            title="添加附件（图片 / 文件，按路径交给 main 读取）"
            aria-label="添加附件"
            onClick={() => fileRef.current?.click()}
            style={{
              width: 32,
              height: 32,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 0,
              border: 0,
              borderRadius: '50%',
              background: 'transparent',
              color: 'var(--af-text-2)',
              cursor: 'pointer',
              marginBottom: 2,
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m21.4 11.05-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.66 5.66l-9.2 9.2a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </button>
          <textarea
            ref={replyRef}
            className="af-composer-ta"
            value={replyText}
            rows={1}
            placeholder="输入消息…"
            onChange={(e) => {
              setReplyText(e.target.value)
              fitReply(e.target)
            }}
            {...replyEnter}
            style={{ flex: 1, padding: '4px 0', fontSize: 14, lineHeight: '24px', minHeight: 32, boxSizing: 'border-box', resize: 'none', overflow: 'auto', border: 0, borderRadius: 0, outline: 0, background: 'transparent', color: 'var(--af-text)' }}
          />
          <button
            type="button"
            aria-label="发送"
            title="发送（Enter 发送，Shift+Enter 换行）"
            disabled={replyBusy || !replyText.trim()}
            onClick={() => void sendReply()}
            style={{
              width: 32,
              height: 32,
              padding: 0,
              border: 0,
              borderRadius: '50%',
              background: 'var(--af-accent)',
              color: '#fff',
              cursor: 'pointer',
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: 2,
              opacity: replyBusy || !replyText.trim() ? 0.45 : 1,
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
          </div>
        </div>
        {replyError && <div style={{ color: 'var(--af-danger)', fontSize: 12, marginTop: 6, paddingLeft: 6 }}>{replyError}</div>}
        {replyNotice && (
          <div role="status" style={{ color: 'var(--af-text-2)', fontSize: 12, marginTop: 6, paddingLeft: 6 }}>
            {replyNotice}
          </div>
        )}
      </div>
      {docNotice && (
        <div
          role={docNotice.tone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          style={{
            position: 'fixed',
            left: 0,
            right: 0,
            bottom: 18,
            display: 'flex',
            justifyContent: 'center',
            pointerEvents: 'none',
            zIndex: 50,
          }}
        >
          <div
            style={{
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              maxWidth: 'min(720px, calc(100vw - 32px))',
              padding: '8px 12px',
              background: 'var(--af-surface)',
              color: docNotice.tone === 'error' ? 'var(--af-danger)' : 'var(--af-text)',
              border: '1px solid var(--af-border)',
              borderRadius: 'var(--af-radius-md)',
              boxShadow: 'var(--af-shadow-soft)',
              fontSize: 12,
              lineHeight: '18px',
            }}
          >
            <span style={{ minWidth: 0 }}>{docNotice.text}</span>
            {docNotice.retryable && (
              <button
                type="button"
                style={{ ...btn, padding: '2px 8px', fontSize: 12, background: 'var(--af-accent-soft)', border: '1px solid var(--af-accent)', color: 'var(--af-accent)' }}
                onClick={() => {
                  setDocNotice(null)
                  docNotice.retry()
                }}
              >
                重试
              </button>
            )}
            <button type="button" aria-label="关闭提示" style={{ ...btn, padding: '2px 6px', fontSize: 12, background: 'transparent', border: 0, color: 'var(--af-text-2)' }} onClick={() => setDocNotice(null)}>
              关闭
            </button>
          </div>
        </div>
      )}
      <SkipRemainingDialog
        ask={skipAsk}
        onConfirm={(reason) => {
          const to = skipAsk?.to
          setSkipAsk(null)
          if (to) void moveTo(to, { reason })
        }}
        onCancel={() => setSkipAsk(null)}
      />
    </div>
  )
}
