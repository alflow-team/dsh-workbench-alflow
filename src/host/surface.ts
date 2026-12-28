// 把平台 sessionQuery.readSurface 的事件日志解析成「人能读的子代理输出」。
// 真机形状（2026-12-04）：{ session, events: [{ type, seq, time, data }] }，
// type ∈ system/message | user/message | assistant/message | tool/result；
// assistant 的 content blocks：reasoning / text / tool-call（name=run_code，arguments={code}）；
// tool/result 的 content 是一段文本，bash 结果是 JSON（含 exitCode / stdout）。
// 也兼容 { messages: [{ role, content }] }（平台其它版本 / 单测）。

export interface TranscriptItem {
  kind: 'task' | 'text' | 'reasoning' | 'tool' | 'result'
  at?: number
  text: string
  tool?: string
  isError?: boolean
  exitCode?: number | null
}

export interface Transcript {
  items: TranscriptItem[]
  /** 最后一段 assistant 文字（没有则空）。 */
  lastText: string
  /** 最新一条可见动作（文字或工具调用），给看板卡片用。 */
  lastLine: string
  toolCalls: number
  errors: number
  /** 超过上限被丢掉的旧条数（只保留最近 MAX_ITEMS 条）。 */
  dropped: number
  updatedAt?: number
}

/** 看板卡片上的运行中节点（tickets.liveNodes 的返回项）。 */
export interface LiveNode {
  agentName: string
  round: number
  sessionId: string
  running: boolean
  /** 轮次状态：running / stuck / unbound / ...；老数据没有。 */
  state?: string
  /** 已派发但未绑定真实 session id。 */
  bindPending?: boolean
  stuckReason?: string
  /** 结构化停止/等待分类（waiting_feedback / waiting_env / error_blocked / stopped）。 */
  stopKind?: 'waiting_feedback' | 'waiting_env' | 'error_blocked' | 'stopped'
  stopLabel?: string
  stopDetail?: string
  lastLine: string
  lastText: string
  toolCalls: number
  errors: number
  updatedAt?: number
  error?: string
}

// 一轮输出的保留上限：工具结果最容易长（测试跑一遍几百行），所以给到 8000 字符；超出部分标「…(+N)」并在界面上提示打开会话看完整内容。
const MAX_ITEMS = 500
const MAX_TEXT = 6000
const MAX_RESULT = 8000

type Ev = { type?: string; time?: number; data?: unknown; message?: unknown; isError?: boolean }

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…(+${s.length - max})` : s
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return content ? [content] : []
  if (Array.isArray(content)) {
    const out: string[] = []
    for (const b of content) {
      const t = (b as { text?: unknown } | null)?.text
      if (typeof t === 'string' && t) out.push(t)
    }
    return out
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return [(content as { text: string }).text]
  }
  return []
}

/**
 * 从工具调用的 arguments 里提取一句人话：
 * 优先 arguments.description；再从 run_code 的 code 里找 tools.xxx({ description })；否则 tools.xxx(；否则代码第一行。
 */
export function toolSummary(name: string | undefined, args: unknown): string {
  const raw = typeof args === 'string' ? args : args && typeof args === 'object' ? JSON.stringify(args) : ''
  let code = raw
  if (raw.trim().startsWith('{')) {
    try {
      const o = JSON.parse(raw) as { code?: unknown; command?: unknown; description?: unknown }
      if (typeof o.code === 'string') code = o.code
      else if (typeof o.command === 'string') code = o.command
      if (typeof o.description === 'string' && o.description.trim()) return clip(o.description.trim(), 160)
    } catch {}
  }
  const desc = code.match(/description:\s*["'`]([^"'`\n]+)["'`]/)
  if (desc) return clip(desc[1] ?? '', 160)
  const inner = code.match(/tools\.([A-Za-z0-9_]+)\s*\(/)
  if (inner) return `${name && name !== 'run_code' ? `${name} · ` : ''}${inner[1]}(…)`
  const line = code
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('//'))
  return clip(line ?? raw, 160)
}

/** 工具结果文本：平台 bash 结果是 JSON（含 exitCode / stdout），抽成「输出」+ exitCode；其它原样。 */
export function resultSummary(text: string): { text: string; exitCode?: number | null } {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      const o = JSON.parse(trimmed) as { exitCode?: unknown; stdout?: unknown; stderr?: unknown; output?: unknown }
      if (o.exitCode !== undefined || o.stdout !== undefined || o.stderr !== undefined) {
        const pick = (v: unknown): string => {
          if (typeof v === 'string') return v
          if (v && typeof v === 'object' && typeof (v as { text?: unknown }).text === 'string') return (v as { text: string }).text
          return ''
        }
        const out = [pick(o.stdout), pick(o.stderr), pick(o.output)].filter(Boolean).join('\n')
        return { text: clip(out || trimmed, MAX_RESULT), exitCode: typeof o.exitCode === 'number' ? o.exitCode : null }
      }
    } catch {}
  }
  return { text: clip(text, MAX_RESULT) }
}

function eventsOf(surface: unknown): Ev[] {
  if (Array.isArray(surface)) return surface as Ev[]
  const s = surface as { events?: unknown; messages?: unknown } | null | undefined
  if (Array.isArray(s?.events)) return s!.events as Ev[]
  if (Array.isArray(s?.messages)) {
    return (s!.messages as unknown[]).map((m) => {
      const msg = m as { role?: string }
      return { type: `${msg.role ?? 'assistant'}/message`, data: { message: m } } as Ev
    })
  }
  return []
}

export function parseTranscript(surface: unknown): Transcript {
  const events = eventsOf(surface)
  const items: TranscriptItem[] = []
  let toolCalls = 0
  let errors = 0
  let updatedAt: number | undefined
  for (const e of events) {
    if (typeof e.time === 'number') updatedAt = e.time
    const type = e.type ?? ''
    const data = (e.data ?? {}) as { message?: unknown; content?: unknown }
    const message = (data.message ?? e.message ?? data) as { role?: string; content?: unknown; isError?: boolean }
    if (type.startsWith('system')) continue
    if (type.startsWith('user')) {
      const text = textBlocks(data.content ?? message.content).join('\n')
      if (text.trim()) items.push({ kind: 'task', at: e.time, text: clip(text, 600) })
      continue
    }
    if (type.startsWith('assistant')) {
      const content = message.content
      if (typeof content === 'string') {
        if (content.trim()) items.push({ kind: 'text', at: e.time, text: clip(content, MAX_TEXT) })
        continue
      }
      if (!Array.isArray(content)) continue
      for (const b of content as Array<Record<string, unknown>>) {
        const bt = String(b?.type ?? '')
        const text = typeof b.text === 'string' ? b.text : ''
        if (bt === 'text') {
          if (text.trim()) items.push({ kind: 'text', at: e.time, text: clip(text, MAX_TEXT) })
        } else if (bt === 'reasoning') {
          if (text.trim()) items.push({ kind: 'reasoning', at: e.time, text: clip(text, 600) })
        } else if (bt === 'tool-call' || bt === 'tool_call' || bt === 'tool_use') {
          toolCalls++
          const name = typeof b.name === 'string' ? b.name : typeof b.tool_name === 'string' ? b.tool_name : undefined
          items.push({ kind: 'tool', at: e.time, tool: name, text: toolSummary(name, b.arguments ?? b.input ?? b.args) })
        }
      }
      continue
    }
    if (type.startsWith('tool')) {
      const text = textBlocks(message.content ?? data.content).join('\n')
      const isError = message.isError === true || e.isError === true
      if (isError) errors++
      const r = resultSummary(text)
      items.push({ kind: 'result', at: e.time, text: r.text, isError, exitCode: r.exitCode })
    }
  }
  const dropped = Math.max(0, items.length - MAX_ITEMS)
  const kept = dropped ? items.slice(items.length - MAX_ITEMS) : items
  let lastText = ''
  let lastLine = ''
  for (let i = kept.length - 1; i >= 0; i--) {
    const it = kept[i]
    if (!it) continue
    if (!lastText && it.kind === 'text') lastText = it.text
    if (!lastLine && (it.kind === 'text' || it.kind === 'tool')) {
      lastLine = it.kind === 'tool' ? `${it.tool ?? 'tool'} · ${it.text}` : (it.text.split('\n').find((l) => l.trim()) ?? '')
    }
    if (lastText && lastLine) break
  }
  if (!lastLine) {
    const last = kept[kept.length - 1]
    if (last?.kind === 'result') lastLine = `工具结果${last.exitCode !== undefined && last.exitCode !== null ? `（exit ${last.exitCode}）` : ''}`
    else if (last?.kind === 'task') lastLine = '已领取任务'
  }
  return { items: kept, lastText: clip(lastText, 400), lastLine: clip(lastLine, 200), toolCalls, errors, dropped, updatedAt }
}
