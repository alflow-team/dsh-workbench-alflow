// 轮次结果推导：从子会话原始事件里判断这一轮到底算完成、失败、阻塞还是未知。
// 不再把「最后一条 assistant 消息有没有 ALFLOW_RESULT」当成唯一信号：
// 1) 任意一轮的 ALFLOW_RESULT（优先最后一次 turn/start 之后）；
// 2) goal/change 的终态；
// 3) turn/end 的 reason；
// 4) 都没有 → unknown，交给 main/用户决定。
import { parseAlflowResult, textOfContent, type ParsedResult } from '../domain/result-parse'
import { isRateLimitSignal, rateLimitSignalOf } from '../domain/rate-limit'
import { addUsage } from '../domain/usage'
import type { RoundUsage } from '../domain/types'

export type RoundStatus = 'completed' | 'failed' | 'blocked' | 'unknown'
export type RoundOutcomeSource = 'result' | 'goal' | 'turn' | 'unknown'

export interface RoundOutcome {
  status: RoundStatus
  summary: string
  verdict?: 'pass' | 'fail'
  outputs?: string[]
  questions?: string[]
  source: RoundOutcomeSource
  goalPhase?: string
  turnEndReason?: string
  error?: string
  /** 平台 / 运行时中断（Harness 重启、会话被释放、workspace context 失活），不是 agent 自己失败。 */
  runtimeInterrupted?: boolean
  /** sentinel 与 goal 冲突；调用方应人工确认，不自动结算。 */
  conflict?: boolean
  /** 是否在任意一轮找到了 sentinel（即使最后一条消息没有）。 */
  hasSentinel?: boolean
  /** 找到了早期轮次的 sentinel，但因为 goal 还没完成 / 已被新 turn 超越而没有采用。 */
  earlySentinel?: boolean
  /** #80：本轮结束的结构化信号（turn/end reason.error 或 llm/retry failure）表明是 429 / 限流。 */
  rateLimit?: boolean
}

export interface RoundEvent {
  type?: string
  seq?: number
  time?: number
  data?: unknown
  message?: unknown
  isError?: boolean
}

export interface AssistantText {
  text: string
  seq?: number
  at?: number
  /** 是否在最后一次 turn/start 之后。 */
  afterLastTurnStart: boolean
}

/** 从子会话原始事件汇总 token 用量：只认 assistant/message 上报的 usage。 */
export function usageOf(events: RoundEvent[] | undefined): RoundUsage | undefined {
  let out: RoundUsage | undefined
  for (const e of events ?? []) {
    if (e.type !== 'assistant/message') continue
    const usage = (e.data as { usage?: unknown } | undefined)?.usage
    if (!usage || typeof usage !== 'object') continue
    const u = usage as Record<string, unknown>
    const num = (key: string) => {
      const v = u[key]
      return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
    }
    out = addUsage(out, {
      inputTokens: num('inputTokens'),
      outputTokens: num('outputTokens'),
      cacheReadTokens: num('cacheReadTokens'),
      cacheWriteTokens: num('cacheWriteTokens'),
      reasoningTokens: num('reasoningTokens'),
      totalTokens: num('totalTokens'),
    })
  }
  return out
}

/** 兼容 content blocks / {content} / {text} / 纯字符串。 */
export function eventMessageText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return textOfContent(value)
  if (value && typeof value === 'object') {
    const m = value as { content?: unknown; text?: unknown }
    if (typeof m.text === 'string') return m.text
    if (m.content !== undefined) return textOfContent(m.content)
  }
  return ''
}

/** 所有非空 assistant 文本；afterLastTurnStart 用于区分「本轮」与「上一轮」。 */
export function assistantTexts(events: RoundEvent[] | undefined): AssistantText[] {
  const out: AssistantText[] = []
  const list = events ?? []
  let lastTurnStart = -1
  // 先找最后一个 turn/start，再判断每条消息是不是「本轮」；否则第一轮的 sentinel 会被误当成最后一轮。
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.type === 'turn/start') lastTurnStart = i
  }
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!
    if (e.type !== 'assistant/message') continue
    const m = (e.data as { message?: unknown } | undefined)?.message ?? e.message
    const msg = m as { role?: string; content?: unknown } | undefined
    if (msg?.role !== 'assistant') continue
    const text = eventMessageText(msg.content)
    if (text.trim()) out.push({ text, seq: e.seq, at: e.time, afterLastTurnStart: lastTurnStart >= 0 && i > lastTurnStart })
  }
  return out
}

/**
 * #40 F3：assistant 文本 + send_message 入参，按事件先后排列（两者可能都没有 seq / time，所以不排序、按索引归并）。
 * 子代理按 DSH 约定「用 send_message 把结果发给父代理、随后结束」时，结果块只在工具入参里，assistant 正文可能没有。
 * 事件形状（DSH SessionEvent）：`tool/call: { turn, step, callId, name, arguments: string(JSON) }`；兼容 arguments 为对象。
 */
export function resultTexts(events: RoundEvent[] | undefined): AssistantText[] {
  const out: AssistantText[] = []
  const list = events ?? []
  let lastTurnStart = -1
  for (let i = 0; i < list.length; i++) if (list[i]?.type === 'turn/start') lastTurnStart = i
  const push = (e: RoundEvent, i: number, text: string) => {
    if (text.trim()) out.push({ text, seq: e.seq, at: e.time, afterLastTurnStart: lastTurnStart >= 0 && i > lastTurnStart })
  }
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!
    if (e.type === 'assistant/message') {
      const m = (e.data as { message?: unknown } | undefined)?.message ?? e.message
      const msg = m as { role?: string; content?: unknown } | undefined
      if (msg?.role === 'assistant') push(e, i, eventMessageText(msg.content))
    } else if (e.type === 'tool/call') {
      push(e, i, sendEventMessage(e))
    }
  }
  return out
}

/** tool/call 事件里 send_message 的 message 入参文本；不是 send_message / 解析不出 → 空串。 */
function sendEventMessage(e: RoundEvent): string {
  const d = e.data as { name?: unknown; arguments?: unknown; args?: unknown; input?: unknown } | undefined
  if (d?.name !== 'send_message') return ''
  let args: unknown = d.arguments ?? d.args ?? d.input
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      args = undefined
    }
  }
  const message = (args as { message?: unknown } | undefined)?.message
  return typeof message === 'string' ? message : ''
}

/** 最后一条非空 assistant 文本。 */
export function lastAssistantText(events: RoundEvent[] | undefined): string {
  const texts = assistantTexts(events)
  return texts.at(-1)?.text ?? ''
}

/** 最后一次 goal/change 的 phase / operation / objective。 */
export function lastGoal(events: RoundEvent[] | undefined): { phase: string; operation?: string; objective?: string } | undefined {
  let out: { phase: string; operation?: string; objective?: string } | undefined
  for (const e of events ?? []) {
    if (e.type !== 'goal/change') continue
    const d = e.data as { operation?: unknown; goal?: { phase?: unknown; objective?: unknown } } | undefined
    const phase = typeof d?.goal?.phase === 'string' ? d.goal.phase : ''
    if (!phase) continue
    out = {
      phase,
      ...(typeof d?.operation === 'string' ? { operation: d.operation } : {}),
      ...(typeof d?.goal?.objective === 'string' ? { objective: d.goal.objective } : {}),
    }
  }
  return out
}

/** 最后一次 turn/end 的 reason / error（含结构化 code / status，供 #80 限流识别）。 */
export function lastTurnEnd(events: RoundEvent[] | undefined): {
  kind?: string
  error?: string
  turn?: number
  code?: string | number
  status?: number
  statusCode?: number
} | undefined {
  let out: {
    kind?: string
    error?: string
    turn?: number
    code?: string | number
    status?: number
    statusCode?: number
  } | undefined
  for (const e of events ?? []) {
    if (e.type !== 'turn/end') continue
    const d = e.data as {
      turn?: unknown
      reason?: { kind?: unknown; error?: { message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown } }
    } | undefined
    const err = d?.reason?.error
    out = {
      ...(typeof d?.reason?.kind === 'string' ? { kind: d.reason.kind } : {}),
      ...(typeof err?.message === 'string' ? { error: err.message } : {}),
      ...(typeof d?.turn === 'number' ? { turn: d.turn } : {}),
      ...(typeof err?.code === 'string' || typeof err?.code === 'number' ? { code: err.code } : {}),
      ...(typeof err?.status === 'number' ? { status: err.status } : {}),
      ...(typeof err?.statusCode === 'number' ? { statusCode: err.statusCode } : {}),
    }
  }
  return out
}

/**
 * #80：从原始事件读**结构化**限流信号（不扫 assistant 文本）。
 * - 最后一条 turn/end 的 reason.error：真实样本 2026-12-28 `{ code: 'RATE_LIMIT', status: 429, message: '429: {...}' }`；
 * - 最后一次 turn/start 之后、turn/end 之前的 llm/retry / llm/error 事件的 failure / error 字段。
 */
export function isRateLimitedRound(events: RoundEvent[] | undefined): boolean {
  const list = events ?? []
  let lastTurnEnd = -1
  let lastTurnStart = -1
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.type === 'turn/end') lastTurnEnd = i
    if (list[i]?.type === 'turn/start') lastTurnStart = i
  }
  if (lastTurnEnd >= 0) {
    const d = list[lastTurnEnd]!.data as { reason?: { kind?: unknown; error?: unknown } } | undefined
    if (d?.reason?.kind === 'error' && isRateLimitSignal(rateLimitSignalOf(d.reason.error))) return true
  }
  // 平台重试事件：shape 为 { retryId, retry, failure: { message, code: 'RATE_LIMIT', status: 429 } }。
  // 审查 r4 N3（Minor，不阻塞）未收窄：本轮曾出现 429 重试即判限流，方向偏保守；否则「429 重试后模型继续产出但
  // 没写 sentinel」的轮次会退回 unknown → 缺结果 → 立即可用 recover（重新打开 429 空转面）。
  for (let i = list.length - 1; i > lastTurnStart; i--) {
    const e = list[i]!
    if (e.type !== 'llm/retry' && e.type !== 'llm/error') continue
    const d = e.data as { failure?: unknown; error?: unknown } | undefined
    if (isRateLimitSignal(rateLimitSignalOf(d?.failure ?? d?.error))) return true
  }
  return false
}

/**
 * 平台 / 运行时中断：DSH Harness 重启、子代理会话被释放、workspace context 失活。
 * 这类失败不应按 agent 的 failed 结果结算，而应标记 interrupted 让续跑接管。
 */
export function isRuntimeTurnEnd(turn: { kind?: string; error?: string } | undefined): boolean {
  if (!turn) return false
  if (turn.kind === 'aborted' || turn.kind === 'disposed') return true
  return /inactive context|workspaceRegistry|disposed|aborted/i.test(turn.error ?? '')
}

/**
 * 卡住判定：最后一个事件已经很久没动，且形状像是「turn 没结束 / job 没 settle / 工具没返回」。
 * 只看最后事件年龄 + 事件形状，不靠票的 startedAt，避免把长构建误判成卡住（阈值由调用方给）。
 */
export function stuckReasonOf(events: RoundEvent[] | undefined, now: number, thresholdMs: number): string | undefined {
  const last = events?.at(-1)
  if (!last || typeof last.time !== 'number') return undefined
  const age = now - last.time
  if (age < thresholdMs) return undefined
  const type = last.type ?? ''
  // 模型重试期间不算卡住：平台会持续产生 llm/retry 事件，等它自己恢复 / 报错。
  if (type === 'llm/retry' || type === 'llm/retry-started') return undefined
  if (type === 'turn/start') return `turn 已开始 ${Math.round(age / 1000)}s 未结束`
  // job 在后台跑，之后还会继续产生别的事件；不能只看最后一个事件是不是 job/registered。
  for (let i = (events ?? []).length - 1; i >= 0; i--) {
    const e = events![i]!
    if (e.type !== 'job/registered' || typeof e.time !== 'number') continue
    const jobId = (e.data as { jobId?: unknown } | undefined)?.jobId
    const settled = (events ?? []).some(
      (x) => x.type === 'job/settled' && (x.data as { jobId?: unknown } | undefined)?.jobId === jobId,
    )
    if (!settled) {
      return `job ${typeof jobId === 'string' ? jobId : ''} 已注册 ${Math.round((now - e.time) / 1000)}s 未结束`
    }
  }
  if (type === 'tool/call' || type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
    return `工具调用 ${Math.round(age / 1000)}s 未返回`
  }
  return undefined
}

/**
 * 从事件里找 sentinel：优先最后一次 turn/start 之后；没有再回退到更早轮次。
 * 返回 parsed 与 hasSentinel；hasSentinel=true 但 parsed 为空时表示有标记但 JSON 坏了。
 */
export function resultFromEvents(
  events: RoundEvent[] | undefined,
  fallbackText?: string,
): { parsed?: ParsedResult; hasSentinel: boolean; fromCurrentTurn: boolean } {
  // #40 F3：assistant 文本与 send_message 入参按事件顺序合并后同一套优先级（最后一次 turn/start 之后 → 回退文本 → 更早）。
  const texts = resultTexts(events)
  const current = texts.filter((t) => t.afterLastTurnStart)
  for (let i = current.length - 1; i >= 0; i--) {
    const parsed = parseAlflowResult(current[i]!.text)
    if (parsed) return { parsed, hasSentinel: true, fromCurrentTurn: true }
  }
  if (fallbackText) {
    const parsed = parseAlflowResult(fallbackText)
    if (parsed) return { parsed, hasSentinel: true, fromCurrentTurn: true }
  }
  for (let i = texts.length - 1; i >= 0; i--) {
    const parsed = parseAlflowResult(texts[i]!.text)
    if (parsed) return { parsed, hasSentinel: true, fromCurrentTurn: false }
  }
  const hasSentinel = texts.some((t) => t.text.includes('ALFLOW_RESULT')) || !!fallbackText?.includes('ALFLOW_RESULT')
  return { hasSentinel, fromCurrentTurn: false }
}

/**
 * 推导一轮的结果。调用方拿到 unknown 时不要猜，通知 main / 用户。
 * sentinel 与 goal 冲突时返回 conflict=true；状态保留 sentinel 的值，由调用方决定是否自动结算。
 */
export function deriveRoundOutcome(events: RoundEvent[] | undefined, fallbackText?: string): RoundOutcome {
  const goal = lastGoal(events)
  const turn = lastTurnEnd(events)
  const lastText = lastAssistantText(events) || fallbackText?.trim() || ''
  const rateLimited = isRateLimitedRound(events)
  const { parsed, hasSentinel, fromCurrentTurn } = resultFromEvents(events, fallbackText)
  // 早期轮次的 sentinel 只是中间产出：只有 goal 已经 complete 时才能当最终结果；
  // 否则新 turn 已经开始，必须按 goal / turn 重新判断，不能把「做到一半」结算成完成。
  const useParsed = !!parsed && (fromCurrentTurn || goal?.phase === 'complete')
  const earlySentinel = !!parsed && !useParsed

  if (parsed && useParsed) {
    const conflict =
      !!goal &&
      ((goal.phase === 'complete' && parsed.status !== 'completed') ||
        (goal.phase === 'blocked' && parsed.status === 'completed') ||
        (goal.phase === 'failed' && parsed.status === 'completed'))
    return {
      status: parsed.status,
      summary: parsed.summary,
      ...(parsed.verdict ? { verdict: parsed.verdict } : {}),
      ...(parsed.outputs ? { outputs: parsed.outputs } : {}),
      ...(parsed.questions ? { questions: parsed.questions } : {}),
      source: 'result',
      ...(goal ? { goalPhase: goal.phase } : {}),
      ...(turn?.kind ? { turnEndReason: turn.kind } : {}),
      ...(conflict ? { conflict: true } : {}),
      ...(rateLimited && parsed.status !== 'completed' ? { rateLimit: true } : {}),
      hasSentinel,
      ...(earlySentinel ? { earlySentinel: true } : {}),
    }
  }

  if (goal) {
    if (goal.phase === 'complete') {
      return {
        status: 'completed',
        summary: lastText || goal.objective || '子代理目标已完成。',
        source: 'goal',
        goalPhase: goal.phase,
        ...(turn?.kind ? { turnEndReason: turn.kind } : {}),
        hasSentinel,
        ...(earlySentinel ? { earlySentinel: true } : {}),
      }
    }
    // #80 审查 r4/r5 B1：goal 未完成（blocked / active / paused / failed）+ 结构化 429 时，本轮的真实结论是
    // 「被限流打死」。必须在 goal 分支之前归一为 failed+rateLimit —— 否则 goal blocked / turn completed + goal active
    // 会产出 blocked 走缺结果路径（user_action_required + 立即可用的 recover），429 退避与 3 次熔断在 goal 模式票上失效。
    if (rateLimited) {
      return {
        status: 'failed',
        summary: turn?.error ? `执行出错：${turn.error}` : lastText || '子代理本轮因账号限流（429）未产出结果。',
        source: 'turn',
        ...(goal.phase ? { goalPhase: goal.phase } : {}),
        ...(turn?.kind ? { turnEndReason: turn.kind } : {}),
        ...(turn?.error ? { error: turn.error } : {}),
        ...(isRuntimeTurnEnd(turn) ? { runtimeInterrupted: true } : {}),
        rateLimit: true,
        hasSentinel,
        ...(earlySentinel ? { earlySentinel: true } : {}),
      }
    }
    if (goal.phase === 'blocked') {
      return {
        status: 'blocked',
        summary: lastText || '子代理目标被阻塞。',
        source: 'goal',
        goalPhase: goal.phase,
        ...(turn?.kind ? { turnEndReason: turn.kind } : {}),
        hasSentinel,
        ...(earlySentinel ? { earlySentinel: true } : {}),
      }
    }
    if (goal.phase === 'failed') {
      return {
        status: 'failed',
        summary: lastText || '子代理目标失败。',
        source: 'goal',
        goalPhase: goal.phase,
        ...(turn?.kind ? { turnEndReason: turn.kind } : {}),
        hasSentinel,
        ...(earlySentinel ? { earlySentinel: true } : {}),
      }
    }
  }

  if (turn?.kind === 'error') {
    const runtimeInterrupted = isRuntimeTurnEnd(turn)
    return {
      status: 'failed',
      summary: turn.error ? `执行出错：${turn.error}` : lastText || '子代理本轮执行出错。',
      source: 'turn',
      ...(turn.kind ? { turnEndReason: turn.kind } : {}),
      ...(turn.error ? { error: turn.error } : {}),
      ...(runtimeInterrupted ? { runtimeInterrupted: true } : {}),
      ...(rateLimited ? { rateLimit: true } : {}),
      hasSentinel,
      ...(earlySentinel ? { earlySentinel: true } : {}),
    }
  }

  if (turn?.kind === 'aborted' || turn?.kind === 'disposed') {
    return {
      status: 'failed',
      summary: `运行时中断：子代理会话被释放（${turn.kind}）`,
      source: 'turn',
      turnEndReason: turn.kind,
      runtimeInterrupted: true,
      // #80 审查 r2 M1：会话释放 / aborted 也可能是 429 打死的；结构化信号不能在这里丢掉，
      // 由 settlement 先按限流退避 / 熔断（不直接 auto-resume 重派）。
      ...(rateLimited ? { rateLimit: true } : {}),
      hasSentinel,
      ...(earlySentinel ? { earlySentinel: true } : {}),
    }
  }

  if (turn?.kind === 'completed' && goal && (goal.phase === 'active' || goal.phase === 'paused')) {
    return {
      status: 'blocked',
      summary: lastText || '子代理已结束，但目标还没有完成。',
      source: 'turn',
      goalPhase: goal.phase,
      turnEndReason: turn.kind,
      ...(rateLimited ? { rateLimit: true } : {}),
      hasSentinel,
      ...(earlySentinel ? { earlySentinel: true } : {}),
    }
  }

  if (rateLimited) {
    // #80 审查 r2 M1：turn/start + llm/retry(429) + turn/end(completed) 且没有 goal / sentinel 时，
    // 本轮的唯一结论就是「被限流打死」——按 failed 结算，进入独立退避 / 熔断，不能停在 unknown
    // 再走缺结果提醒（那样会立即生成可用的 recover 重派）。
    const interrupted = isRuntimeTurnEnd(turn)
    return {
      status: 'failed',
      summary: turn?.error ? `执行出错：${turn.error}` : lastText || '子代理本轮因账号限流（429）未产出结果。',
      source: 'turn',
      ...(turn?.kind ? { turnEndReason: turn.kind } : {}),
      ...(turn?.error ? { error: turn.error } : {}),
      ...(interrupted ? { runtimeInterrupted: true } : {}),
      rateLimit: true,
      hasSentinel,
      ...(earlySentinel ? { earlySentinel: true } : {}),
    }
  }

  return {
    status: 'unknown',
    summary: lastText || '子代理已结束，但没有可识别的结果。',
    source: 'unknown',
    ...(goal ? { goalPhase: goal.phase } : {}),
    ...(turn?.kind ? { turnEndReason: turn.kind } : {}),
    hasSentinel,
    ...(earlySentinel ? { earlySentinel: true } : {}),
  }
}

/**
 * #148 F2：把「一个 RoundOutcome 能否自动结算」的判定收成一份。
 * settlement watcher 的自动回写与 worker recover 前的兜底结算（service.settleRoundFromSessionIfPossible）共用，
 * 避免两处对 gate 缺 verdict / sentinel 冲突 / 结构化 429 的口径分叉。
 */
export function autoSettleOf(outcome: RoundOutcome, gate = false): {
  gateMissingVerdict: boolean
  rateLimitAutoFailed: boolean
  autoStatus?: 'completed' | 'failed'
  autoSettle: boolean
} {
  const gateMissingVerdict = gate && outcome.status === 'completed' && !outcome.verdict
  const rateLimitAutoFailed = outcome.rateLimit === true && !outcome.hasSentinel && !gateMissingVerdict
  const autoStatus = rateLimitAutoFailed
    ? 'failed'
    : outcome.status === 'completed' || outcome.status === 'failed'
      ? outcome.status
      : undefined
  const autoSettle = !!autoStatus && !gateMissingVerdict && (rateLimitAutoFailed || !outcome.conflict)
  return { gateMissingVerdict, rateLimitAutoFailed, ...(autoStatus ? { autoStatus } : {}), autoSettle }
}
