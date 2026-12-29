// #80 宿主派发限流：并发闸门、429 独立退避、连续 3 次熔断的纯函数与常量。
//
// 429 识别只认**结构化信号**（HTTP status / 错误 code / turn/end 的 reason.error 字段），
// 绝不扫描 assistant 文本、ALFLOW_RESULT summary、活动流或票面描述——本票正文与子代理
// 输出里到处是「429 / 限流」，扫文本必然误判（PRD AC-R4 / AC-R5）。
import type { WorkObligation } from './types'

/** 默认并发上限（本机、AlFlow 节点子代理；不含 main / 手动 subagent / 其它设备）。 */
export const DEFAULT_MAX_CONCURRENT_DISPATCHES = 6
export const MIN_MAX_CONCURRENT_DISPATCHES = 1
export const MAX_MAX_CONCURRENT_DISPATCHES = 32

/** 429 独立退避表：第 1 / 2 / 3 / 4+ 次限流分别延后 1 / 2 / 4 / 8 分钟（与普通失败表无关）。 */
export const RATE_LIMIT_BACKOFF_MS = [60_000, 120_000, 240_000, 480_000] as const
/** 同票同节点连续 429 达到该次数即熔断（blocked + waitReason=waiting_host）。 */
export const RATE_LIMIT_CIRCUIT_STRIKES = 3
/** 熔断时关闭活跃 dispatch / recover 工作项的 closedReason。 */
export const RATE_LIMIT_CLOSED_REASON = 'rate_limited'
/** gateSkip.lastSeenAt 的低频刷新间隔（每周期刷盘太贵；running/limit 变化时立即刷新）。 */
export const GATE_SKIP_TOUCH_MS = 60_000

/** `settings.maxConcurrentDispatches` 的区间校验（1–32 的整数）；非法值 → undefined。 */
export function normalizeMaxConcurrentDispatches(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  if (value < MIN_MAX_CONCURRENT_DISPATCHES || value > MAX_MAX_CONCURRENT_DISPATCHES) return undefined
  return value
}

/** 第 n 次限流（从 1 起）的退避毫秒数；超过表长按最后一档（8 分钟）。 */
export function rateLimitBackoffMs(strike: number): number {
  const index = Math.min(Math.max(1, Math.floor(Number.isFinite(strike) ? strike : 1)), RATE_LIMIT_BACKOFF_MS.length) - 1
  return RATE_LIMIT_BACKOFF_MS[index]!
}

/** 派发工作项上的限流标记（与 WorkObligation.rateLimit 同形）。 */
export interface RateLimitMark {
  at: number
  strike: number
  retryAt: number
}

export interface RateLimitSignal {
  message?: string
  code?: string | number
  status?: number
  statusCode?: number
}

const RATE_LIMIT_CODES = new Set(['1302', 'rate_limited', 'rate_limit_exceeded', 'rate_limit'])

function numericStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^\d{3}$/u.test(value.trim())) return Number(value.trim())
  return undefined
}

/**
 * 429 / 限流的结构化识别契约（PRD F2）：
 * 1) `status` / `statusCode === 429`；
 * 2) `code` ∈ {1302, rate_limited, rate_limit_exceeded, RATE_LIMIT, rate_limit}（大小写不敏感）；
 * 3) `message` **同时**命中 `/\b429\b/` 与 `/(rate[\s_-]?limit|too many requests|quota)/i`。
 *     单独一个「429 个用例通过」不能命中（AC-R5）。
 */
export function isRateLimitSignal(input: RateLimitSignal | undefined | null): boolean {
  if (!input || typeof input !== 'object') return false
  if (numericStatus(input.status) === 429 || numericStatus(input.statusCode) === 429) return true
  if (input.code !== undefined && input.code !== null) {
    const code = String(input.code).trim().toLowerCase()
    if (code && RATE_LIMIT_CODES.has(code)) return true
  }
  const message = typeof input.message === 'string' ? input.message : ''
  if (!message) return false
  return /\b429\b/u.test(message) && /(rate[\s_-]?limit|too many requests|quota)/iu.test(message)
}

/**
 * 从任意对象里取结构化 signal 字段（只读已知字段，不看 content / text / summary 等正文）。
 * 真实 429 样本（2026-12-28 会话事件）：`{ code: 'RATE_LIMIT', status: 429, message: '429: {...}' }`。
 */
export function rateLimitSignalOf(value: unknown): RateLimitSignal | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return { message: value }
  if (typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  const message = typeof v.message === 'string' ? v.message : undefined
  const code = typeof v.code === 'string' || typeof v.code === 'number' ? v.code : undefined
  const status = numericStatus(v.status)
  const statusCode = numericStatus(v.statusCode)
  if (message === undefined && code === undefined && status === undefined && statusCode === undefined) return undefined
  return {
    ...(message !== undefined ? { message } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  }
}

/** 抛出物是否结构化限流（看自身 + cause 链，最多 4 层）；只读字段，不扫正文。 */
export function isRateLimitError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 4; depth++) {
    if (current === undefined || current === null) return false
    if (typeof current !== 'object' && typeof current !== 'string') return false
    if (seen.has(current)) return false
    seen.add(current)
    if (isRateLimitSignal(rateLimitSignalOf(current))) return true
    if (typeof current !== 'object') return false
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/** 工作项上的限流标记是否仍指向「退避中」（availableAt 未到）。 */
export function isRateLimitedItem(item: Pick<WorkObligation, 'rateLimit' | 'availableAt'>, now: number): boolean {
  return !!item.rateLimit && item.availableAt > now
}
