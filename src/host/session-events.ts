// 平台 session/event 订阅：compaction 后给 main 注入检查点；turn/end error 立即触发结算。
// `SessionProjectionRegistry` 自己就用 ctx.on('session/event', (session, event) => ...)，
// 所以这是平台事件，不是 log-only 的 turn/end 事件名。
import type { WorkbenchService } from '../domain/service'
import { parseTranscript, type Transcript } from './surface'
import { eventMessageText } from './round-outcome'

export interface SessionEvent {
  type?: string
  data?: { reason?: { kind?: string; error?: { message?: string } } }
}

export interface SessionEventDeps {
  service: WorkbenchService
  on?: (handler: (session: unknown, event: SessionEvent) => void) => () => void
  /** turn/end error 时立即结算；settlement.settle 本身幂等。 */
  settle?: (sessionId: string) => Promise<void>
  /** compaction/summary 时给 main 注入检查点。 */
  sendCheckpoint?: (sessionId: string, text: string) => Promise<void>
  /** 读会话表层（transcript），用于取 main 对用户回复的回话。 */
  readSurface?: (sessionId: string) => Promise<unknown>
  /** 读会话原始事件（含 user/message 与 assistant/message）：按「用户回复 → 下一条用户回复」分段，精确归属 main 的回话。 */
  readSession?: (sessionId: string) => Promise<{ events?: unknown[] } | undefined>
  /** 把 main 的回话写进任务执行记录。 */
  recordMainReply?: (ticketId: string, sessionId: string, text: string, nodeId?: string) => Promise<void>
  log?: (message: string) => void
  warn?: (message: string) => void
}

export function sessionIdOf(session: unknown): string {
  const s = session as { id?: unknown; header?: { id?: unknown } } | undefined
  const id = s?.header?.id ?? s?.id
  return typeof id === 'string' ? id : ''
}

export function checkpointText(snapshot: {
  items: Array<{ ticketNumber?: number; nodeId: string; reason: string; suggestedAction: string }>
  protocol: readonly string[]
}): string {
  const lines = ['[AlFlow 检查点] 上下文已压缩，当前待处理：']
  if (!snapshot.items.length) lines.push('（无待处理项）')
  for (const i of snapshot.items) {
    lines.push(`- #${i.ticketNumber ?? '?'} ${i.nodeId}/${i.reason} → ${i.suggestedAction}`)
  }
  lines.push('协议：')
  for (const p of snapshot.protocol) lines.push(`- ${p}`)
  return lines.join('\n')
}

/** askedAt 之后最后一段 assistant 文字（没有则空）。 */
export function latestAssistantTextAfter(transcript: Transcript, askedAt: number): string {
  for (let i = transcript.items.length - 1; i >= 0; i--) {
    const item = transcript.items[i]
    if (item?.kind === 'text' && typeof item.at === 'number' && item.at >= askedAt && item.text.trim()) return item.text
  }
  return ''
}

type LogEvent = { type?: string; time?: number; data?: { message?: { role?: string; content?: unknown }; content?: unknown } }
const logText = (e: LogEvent): string => eventMessageText(e?.data?.message?.content) || eventMessageText(e?.data?.content)
/**
 * #142 代码审查 r6 B-1R：真实用户回复的投递文本第一行恒为 `[AlFlow 用户回复]`（ticket-session.ts 拼装）。
 * 必须锚定开头并排除 `[会话消息` 头：其它会话消息的原文不转义，正文里写同名标记不得冒充用户回复边界。
 */
const isAlflowUserReply = (e: LogEvent): boolean => {
  if (e?.type !== 'user/message') return false
  const text = logText(e).trimStart()
  return !text.startsWith('[会话消息') && text.startsWith('[AlFlow 用户回复]')
}

/**
 * 按票归属 main 的回话：找这条票自己的用户回复消息（header 带 `任务：#N「`），
 * 取它之后、下一条 AlFlow 用户回复之前的全部 assistant 文本。
 * 同一个 main 会话上并行的多张票（如 #59 / #62）因此各拿各的回话，不会互相串写。
 */
export function assistantSegmentForTicket(events: unknown, ticketNumber: number, askedAt: number): string | undefined {
  const list = (Array.isArray(events) ? events : []) as LogEvent[]
  let replyIdx = -1
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!
    if (!isAlflowUserReply(e)) continue
    if (!logText(e).includes(`任务：#${ticketNumber}「`)) continue
    if (typeof e.time === 'number' && e.time < askedAt - 60_000) continue
    replyIdx = i
  }
  if (replyIdx < 0) return undefined
  const texts: string[] = []
  for (let i = replyIdx + 1; i < list.length; i++) {
    const e = list[i]!
    if (isAlflowUserReply(e)) break
    if (e?.type !== 'assistant/message') continue
    const text = logText(e).trim()
    if (text) texts.push(text)
  }
  return texts.length ? texts.join('\n\n') : undefined
}

export function createSessionEventWatcher(deps: SessionEventDeps) {
  const log = deps.log ?? (() => undefined)
  const warn = deps.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))
  let unsubscribe: (() => void) | undefined
  const readSnapshot = () => (
    typeof deps.service.snapshot === 'function' ? deps.service.snapshot() : deps.service.read()
  )

  const handler = (session: unknown, event: SessionEvent) => {
    const sessionId = sessionIdOf(session)
    if (!sessionId) return
    if (event.type === 'compaction/summary') {
      void (async () => {
        const { state } = await readSnapshot()
        // #142：按票 owner（sessionId / 别名）找到本会话负责的项目；不再有项目 main。
        const project = state.projects.find((p) => state.tickets.some((t) =>
          !t.archived
          && t.projectId === p.id
          && (t.sessionId === sessionId || (t.sessionAliases ?? []).includes(sessionId))))
        if (!project) return
        const snapshot = await deps.service.orchestrationSnapshot({ projectId: project.id, filter: 'needs_decision', limit: 8 })
        await deps.sendCheckpoint?.(sessionId, checkpointText(snapshot))
        log(`compaction/summary → 检查点已注入 owner ${sessionId.slice(0, 8)}`)
      })().catch((error) => warn(`compaction 检查点失败：${(error as Error).message}`))
      return
    }
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      setTimeout(() => void deps.settle?.(sessionId), 0)
    }
    if (event.type === 'turn/end') {
      void (async () => {
        const { state } = await readSnapshot()
        const pending = state.tickets.filter((t) => t.pendingMainReply?.sessionId === sessionId)
        if (!pending.length) return
        const logEvents = (await deps.readSession?.(sessionId))?.events
        // 拿不到原始事件时的兜底：同一个 main 上有多张票在等回话时，只把「最后一条 assistant 文本」
        // 写给最近回复的那一张，避免把一张票的回话复制到其它票（#59 / #62 串写事故）。
        const latestPending = pending.reduce((a, b) => (b.pendingMainReply!.askedAt > a.pendingMainReply!.askedAt ? b : a))
        let surface: unknown
        let transcript: Transcript | undefined
        for (const ticket of pending) {
          const watcher = ticket.pendingMainReply!
          let text: string | undefined
          if (logEvents?.length) {
            text = assistantSegmentForTicket(logEvents, ticket.number, watcher.askedAt)
          } else {
            if (ticket.id !== latestPending.id) continue
            if (surface === undefined) {
              surface = await deps.readSurface?.(sessionId)
              transcript = surface ? parseTranscript(surface) : undefined
            }
            text = transcript ? latestAssistantTextAfter(transcript, watcher.askedAt) : undefined
          }
          if (!text) continue
          await deps.recordMainReply?.(ticket.id, sessionId, text, watcher.nodeId)
          log(`main 回话已写入 #${ticket.number} 的执行记录`)
        }
      })().catch((error) => warn(`main 回话记录失败：${(error as Error).message}`))
    }
  }

  if (deps.on) unsubscribe = deps.on(handler)
  return {
    handler,
    dispose() {
      unsubscribe?.()
    },
  }
}
