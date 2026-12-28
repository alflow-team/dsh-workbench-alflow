// 把 DSH session/event 里的可见对话提炼成执行记录。
// 只取 assistant 的文字 / 思考块；工具调用、工具结果、系统消息和原始命令都不跨设备传输。
import { createHash } from 'node:crypto'
import { RESULT_MARKER } from '../domain/result-parse'
import { EXECUTION_RECORD_TEXT_MAX } from '../domain/execution-records'
import type { ExecutionRecord, ExecutionRecordKind } from '../domain/types'
import { eventMessageText, type RoundEvent } from './round-outcome'

export interface ExecutionDigestChunk {
  id: string
  kind: ExecutionRecordKind
  text: string
  at: number
}

export type DigestSessionEvent = RoundEvent & {
  seq?: number
  data?: unknown
  message?: unknown
}

function stableId(parts: unknown[]): string {
  const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
  return `exec-${hash}`
}

function cleanVisibleText(text: string, kind: ExecutionRecordKind): string {
  let value = text.trim()
  if (!value) return ''
  if (kind === 'text') {
    const marker = value.indexOf(RESULT_MARKER)
    if (marker >= 0) value = value.slice(0, marker).trim()
  }
  if (!value) return ''
  return value.length > EXECUTION_RECORD_TEXT_MAX
    ? `${value.slice(0, EXECUTION_RECORD_TEXT_MAX - 1)}…`
    : value
}

function blocksOf(event: DigestSessionEvent): Array<{ kind: ExecutionRecordKind; text: string }> {
  const data = (event.data ?? {}) as {
    message?: { content?: unknown }
    content?: unknown
  }
  const message = (data.message ?? event.message ?? data) as { role?: unknown; content?: unknown }
  if (message.role !== undefined && message.role !== 'assistant') return []
  const content = message.content ?? data.content
  if (typeof content === 'string') {
    const text = cleanVisibleText(content, 'text')
    return text ? [{ kind: 'text', text }] : []
  }
  if (!Array.isArray(content)) return []
  const out: Array<{ kind: ExecutionRecordKind; text: string }> = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const item = block as { type?: unknown; text?: unknown }
    const kind = item.type === 'text' ? 'text' : item.type === 'reasoning' ? 'reasoning' : undefined
    if (!kind || typeof item.text !== 'string') continue
    const text = cleanVisibleText(item.text, kind)
    if (text) out.push({ kind, text })
  }
  return out
}

/** 一个 session/event 只提炼可见 assistant 块，输出稳定 id 供实时与快照路径幂等去重。 */
export function extractExecutionChunks(
  sessionId: string,
  event: DigestSessionEvent,
  fallbackAt = Date.now(),
): ExecutionDigestChunk[] {
  if (event?.type !== 'assistant/message') return []
  const at = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : fallbackAt
  return blocksOf(event).map((block, index) => ({
    id: stableId([sessionId, event.seq ?? null, event.time ?? null, index, block.kind, block.text]),
    ...block,
    at,
  }))
}

/** 从完整事件日志回填同一套提炼记录；与实时 session/event 路径使用同一个 id 算法。 */
export function executionRecordsFromEvents(input: {
  events: unknown
  sessionId: string
  ticketId: string
  nodeId?: string
  round?: number
  sourceDeviceId?: string
  sourceDeviceName?: string
}): ExecutionRecord[] {
  const events = (Array.isArray(input.events) ? input.events : []) as DigestSessionEvent[]
  return events.flatMap((event) => extractExecutionChunks(input.sessionId, event).map((chunk) => ({
    ...chunk,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.round !== undefined ? { round: input.round } : {}),
    ...(input.sourceDeviceId ? { sourceDeviceId: input.sourceDeviceId } : {}),
    ...(input.sourceDeviceName ? { sourceDeviceName: input.sourceDeviceName } : {}),
  })))
}

/**
 * 从一个共享 main 会话里只取指定票的可见输出：以 `任务：#N「…」` 为用户分段边界，
 * 下一条 AlFlow 用户回复到来前，该票的 assistant 文字 / 思考归给这张票。
 */
export function mainExecutionRecordsFromEvents(input: {
  events: unknown
  sessionId: string
  ticketNumber: number
  ticketId: string
  sourceDeviceId?: string
  sourceDeviceName?: string
}): ExecutionRecord[] {
  const events = (Array.isArray(input.events) ? input.events : []) as DigestSessionEvent[]
  let currentTicketNumber: number | undefined
  const out: ExecutionRecord[] = []
  for (const event of events) {
    const number = ticketNumberFromUserEvent(event)
    if (event.type === 'user/message' && number !== undefined) currentTicketNumber = number
    if (currentTicketNumber !== input.ticketNumber) continue
    for (const chunk of extractExecutionChunks(input.sessionId, event)) {
      out.push({
        ...chunk,
        ...(input.sourceDeviceId ? { sourceDeviceId: input.sourceDeviceId } : {}),
        ...(input.sourceDeviceName ? { sourceDeviceName: input.sourceDeviceName } : {}),
      })
    }
  }
  return out
}

/** AlFlow 主动投给 main 的任务回复带 `任务：#N「…」`，用于把随后 assistant 文本归到正确票。 */
export function ticketNumberFromUserEvent(event: DigestSessionEvent): number | undefined {
  if (event?.type !== 'user/message') return undefined
  const data = event.data as { message?: unknown; content?: unknown } | undefined
  const message = data?.message as { content?: unknown } | undefined
  const text = eventMessageText(message?.content ?? data?.content)
  const match = text.match(/任务：#(\d+)[「"]/)
  if (!match) return undefined
  const number = Number(match[1])
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}

/** 没有显式分段时，只在文本明确提到一张或多张票号时作为归属提示。 */
export function ticketNumbersInText(text: string): number[] {
  return [...new Set(
    [...text.matchAll(/(?:^|[^\w])#(\d+)\b/g)]
      .map((match) => Number(match[1]))
      .filter((value) => Number.isSafeInteger(value) && value > 0),
  )]
}

/** 给实时状态补一条立即可见的边界状态；最终状态仍由宿主统一状态机校正。 */
export function digestStatusHint(event: DigestSessionEvent, now = Date.now()): {
  kind: 'running' | 'error_blocked'
  label: string
  detail: string
  updatedAt: number
} | undefined {
  if (event?.type === 'turn/start') {
    return { kind: 'running', label: '运行中', detail: '会话已开始执行', updatedAt: now }
  }
  if (event?.type === 'assistant/message') {
    const first = blocksOf(event).at(-1)?.text.split('\n').find((line) => line.trim())?.trim()
    return { kind: 'running', label: '运行中', detail: first?.slice(0, 180) || '正在输出执行进展', updatedAt: now }
  }
  if (event?.type === 'turn/end') {
    const reason = (event.data as { reason?: { kind?: unknown; error?: { message?: unknown } } } | undefined)?.reason
    if (reason?.kind === 'error') {
      const message = typeof reason.error?.message === 'string' ? reason.error.message.trim() : ''
      return {
        kind: 'error_blocked',
        label: '执行出错',
        detail: message ? `会话执行出错：${message.slice(0, 180)}` : '会话执行出错',
        updatedAt: now,
      }
    }
  }
  return undefined
}
