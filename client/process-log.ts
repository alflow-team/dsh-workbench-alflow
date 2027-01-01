// #156 过程记录（任务详情信息流）的纯函数层：时间 / 日期、一般事件分组、计数。
// 只做呈现层推导，不改时间流顺序、不改 TRACE_EVENT_TYPES 集合、不新增数据字段。
import type { Activity } from './api'
import type { TaskTraceTimelineItem } from './task-trace'

/** 设计 §3.8：一般系统事件默认折叠成组。 */
export const PROCESS_GENERAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'transition',
  'env',
  'main',
  'takeover',
  'stop',
  'generation_stale',
  'side_effect_reconciled',
])

/** 设计 §3.8：关键事件永不折叠，逐条常显并带类型文字标签。 */
export const PROCESS_KEY_EVENT_TYPES: ReadonlySet<string> = new Set([
  'acceptance',
  'merge',
  'deploy',
  'release',
  'error',
  'side_effect_blocked',
])

export const PROCESS_GENERAL_EVENT_LABELS: Readonly<Record<string, string>> = {
  transition: '流转',
  env: '环境',
  main: 'main',
  takeover: '接手',
  stop: '停止',
  generation_stale: '版本过期',
  side_effect_reconciled: '副作用对账',
}

export const PROCESS_KEY_EVENT_LABELS: Readonly<Record<string, string>> = {
  acceptance: '验收',
  merge: '合并',
  deploy: '部署',
  release: '发布',
  error: '错误',
  side_effect_blocked: '副作用被拦',
}

export type ProcessEventTone = 'ok' | 'danger' | 'warn' | 'neutral'

export function processEventTone(type: string): ProcessEventTone {
  if (type === 'acceptance' || type === 'merge' || type === 'deploy' || type === 'release') return 'ok'
  if (type === 'error') return 'danger'
  if (type === 'side_effect_blocked') return 'warn'
  return 'neutral'
}

export function processEventLabel(type: string): string {
  return PROCESS_KEY_EVENT_LABELS[type] ?? PROCESS_GENERAL_EVENT_LABELS[type] ?? type
}

export function isGeneralProcessEvent(activity: Activity): boolean {
  return PROCESS_GENERAL_EVENT_TYPES.has(activity.type as string)
}

export function isKeyProcessEvent(activity: Activity): boolean {
  return PROCESS_KEY_EVENT_TYPES.has(activity.type as string)
}

/** #155 槽位：`ai_decision` 是同一时间流里的次层独立行（不进事件组、不被折叠隐藏）。 */
export function isAiDecisionActivity(activity: Activity): boolean {
  return (activity.type as string) === 'ai_decision'
}

export type ProcessEventTimelineItem = Extract<TaskTraceTimelineItem, { kind: 'event' }>

export type ProcessTimelineEntry =
  | { kind: 'item'; item: TaskTraceTimelineItem }
  | { kind: 'event-group'; id: string; items: ProcessEventTimelineItem[] }

/**
 * 在已按 at 倒序的时间流上，把相邻且连续的一般系统事件合并为一组。
 * 被轮次 / 对话 / 关键事件打断则另起一组；不做跨条目的大合并。
 */
export function groupProcessTimeline(items: readonly TaskTraceTimelineItem[]): ProcessTimelineEntry[] {
  const out: ProcessTimelineEntry[] = []
  let index = 0
  while (index < items.length) {
    const current = items[index]!
    if (current.kind === 'event' && isGeneralProcessEvent(current.activity)) {
      const group: ProcessEventTimelineItem[] = [current]
      let next = index + 1
      while (next < items.length) {
        const candidate = items[next]!
        if (candidate.kind !== 'event' || !isGeneralProcessEvent(candidate.activity)) break
        group.push(candidate)
        next += 1
      }
      out.push({ kind: 'event-group', id: `evg:${group[0]!.id}`, items: group })
      index = next
      continue
    }
    out.push({ kind: 'item', item: current })
    index += 1
  }
  return out
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function traceDateKey(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 本地自然日序号（按本地年月日，不依赖时区字符串解析）。 */
function localDayNumber(at: number): number {
  const d = new Date(at)
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000
}

/** 距今天数：0 = 今天，1 = 昨天。 */
export function traceDayOffset(at: number, now: number): number {
  return localDayNumber(now) - localDayNumber(at)
}

/** 设计 §3.3：当天 HH:mm，非当天 MM-DD HH:mm（本地时区、24h、分钟精度）。 */
export function traceClockText(at: number, now: number): string {
  const d = new Date(at)
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return traceDayOffset(at, now) === 0 ? clock : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${clock}`
}

/** 设计 §3.2：今天 · 12-31 / 昨天 · 12-30 / 12-29 周一。 */
export function traceDayLabel(at: number, now: number): string {
  const d = new Date(at)
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  const offset = traceDayOffset(at, now)
  if (offset === 0) return `今天 · ${md}`
  if (offset === 1) return `昨天 · ${md}`
  return `${md} ${WEEKDAYS[d.getDay()]!}`
}

/** 完整本地日期时间（title / aria-label）。 */
export function traceFullTime(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function traceDurationText(startedAt?: number, finishedAt?: number): string | undefined {
  if (typeof startedAt !== 'number' || typeof finishedAt !== 'number') return undefined
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) return undefined
  const seconds = Math.max(0, Math.round((finishedAt - startedAt) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`
}

export interface ProcessTraceCounts {
  total: number
  execution: number
  dialogue: number
  flow: number
  aiDecision: number
  /** 「执行 X · 对话 Y · 流程变化 Z」——title 里的分类明细。 */
  detail: string
}

/** 设计 §3.1：计数 = 时间流全量（含折叠组内条目），不再用旧「N 条执行 · M 条互动」。 */
export function summarizeProcessTimeline(items: readonly TaskTraceTimelineItem[]): ProcessTraceCounts {
  let execution = 0
  let dialogue = 0
  let flow = 0
  let aiDecision = 0
  for (const item of items) {
    if (item.kind === 'round' || item.kind === 'record') execution += 1
    else if (item.kind === 'interaction' || item.kind === 'message') dialogue += 1
    else if (item.kind === 'event') {
      if (isAiDecisionActivity(item.activity)) aiDecision += 1
      else flow += 1
    }
  }
  const parts = [`执行 ${execution}`, `对话 ${dialogue}`, `流程变化 ${flow}`]
  if (aiDecision > 0) parts.push(`AI 自决 ${aiDecision}`)
  return { total: items.length, execution, dialogue, flow, aiDecision, detail: parts.join(' · ') }
}

export const TRACE_CLAMP_LINES = 4

/**
 * SSR / 首帧尚未量到布局时的保守判断：长文本肯定会被 4 行截断。
 * 客户端 mount 后以 scrollHeight 实测为准（不截断就不出按钮）。
 */
export function likelyTraceClamped(text: string): boolean {
  if (!text) return false
  if (text.split(/\r?\n/).length > TRACE_CLAMP_LINES) return true
  return text.replace(/\s/g, '').length > 400
}

