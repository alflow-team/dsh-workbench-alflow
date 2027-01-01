// #156 过程记录 UI 优化：时间 / 日期、一般事件分组、计数口径的纯函数单测 + 设计守卫。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Activity, ExecutionRecord, NodeRoundView } from '../client/api'
import type { TaskTraceTimelineItem } from '../client/task-trace'
import {
  PROCESS_GENERAL_EVENT_TYPES,
  PROCESS_KEY_EVENT_TYPES,
  TRACE_CLAMP_LINES,
  groupProcessTimeline,
  isAiDecisionActivity,
  likelyTraceClamped,
  processEventLabel,
  processEventTone,
  summarizeProcessTimeline,
  traceClockText,
  traceDateKey,
  traceDayLabel,
  traceDayOffset,
  traceDurationText,
  traceFullTime,
} from '../client/process-log'

const NOW = new Date(2026, 11, 31, 16, 55, 0).getTime()
const at = (y: number, m: number, d: number, h: number, min: number, s = 0) => new Date(y, m - 1, d, h, min, s).getTime()
const DAY = 86_400_000

function activity(id: string, type: Activity['type'], time: number, text = id): Activity {
  return { id, ticketId: 't1', type, actor: 'main', text, at: time }
}

function eventItem(id: string, type: Activity['type'], time: number, text = id): Extract<TaskTraceTimelineItem, { kind: 'event' }> {
  return { id, kind: 'event', at: time, main: false, activity: activity(id, type, time, text) }
}

function roundItem(id: string, time: number): TaskTraceTimelineItem {
  const round = { nodeId: 'dev', round: 1, agentName: 'a', sessionId: 's', startedAt: time, latest: true } as unknown as NodeRoundView
  return { id, kind: 'round', at: time, main: false, nodeId: 'dev', round }
}

function recordItem(id: string, time: number, text = id): TaskTraceTimelineItem {
  const record = { id, kind: 'text', text, at: time } as ExecutionRecord
  return { id, kind: 'record', at: time, main: false, record }
}

function interactionItem(id: string, time: number, text = id): TaskTraceTimelineItem {
  return { id, kind: 'interaction', at: time, main: false, activity: activity(id, 'comment', time, text) }
}

function entryItems(entries: ReturnType<typeof groupProcessTimeline>): TaskTraceTimelineItem[] {
  return entries.flatMap((entry) => (entry.kind === 'event-group' ? entry.items : [entry.item]))
}

describe('#156 过程记录：时间与日期（本地时区 / 24h / 分钟精度）', () => {
  it('当天 HH:mm；非当天 MM-DD HH:mm；完整秒级时间给 title / aria-label', () => {
    expect(traceClockText(at(2026, 12, 31, 16, 38, 20), NOW)).toBe('16:38')
    expect(traceClockText(at(2026, 12, 30, 18, 10, 22), NOW)).toBe('12-30 18:10')
    expect(traceClockText(at(2025, 12, 31, 16, 38, 20), NOW)).toBe('12-31 16:38')
    expect(traceFullTime(at(2026, 12, 31, 16, 38, 20))).toBe('2026-12-31 16:38:20')
  })

  it('日期分隔行：今天 · 12-31 / 昨天 · 12-30 / 更早的 MM-DD 周X', () => {
    expect(traceDayLabel(at(2026, 12, 31, 0, 1), NOW)).toBe('今天 · 12-31')
    expect(traceDayLabel(at(2026, 12, 30, 23, 59), NOW)).toBe('昨天 · 12-30')
    expect(traceDayLabel(at(2026, 12, 29, 12, 0), NOW)).toBe('12-29 周二')
  })

  it('按本地自然日切：跨午夜不串，ISO 日期键与日偏移一致', () => {
    expect(traceDateKey(at(2026, 12, 31, 23, 59, 59))).toBe('2026-12-31')
    expect(traceDateKey(at(2027, 1, 1, 0, 0, 1))).toBe('2027-01-01')
    expect(traceDayOffset(at(2026, 12, 31, 0, 0), NOW)).toBe(0)
    expect(traceDayOffset(at(2026, 12, 30, 23, 59, 59), NOW)).toBe(1)
    expect(traceDayOffset(NOW, NOW)).toBe(0)
    expect(traceDayOffset(NOW - DAY, NOW)).toBe(1)
  })

  it('用时文本：秒 / 分秒 / 小时分，缺时间不显示', () => {
    expect(traceDurationText(0, 5_000)).toBe('5 秒')
    expect(traceDurationText(0, 192_000)).toBe('3 分 12 秒')
    expect(traceDurationText(0, 3_720_000)).toBe('1 小时 2 分')
    expect(traceDurationText(undefined, 5)).toBeUndefined()
    expect(traceDurationText(0, undefined)).toBeUndefined()
  })
})

describe('#156 过程记录：一般事件相邻分组（F6）', () => {
  it('相邻且连续的一般事件并成一组；被轮次 / 关键事件 / 对话打断就另起一组', () => {
    const items: TaskTraceTimelineItem[] = [
      eventItem('e1', 'transition', 100),
      eventItem('e2', 'env', 99),
      roundItem('r1', 98),
      eventItem('e3', 'main', 97),
      eventItem('e4', 'error', 96),
      eventItem('e5', 'takeover', 95),
      interactionItem('i1', 94),
      eventItem('e6', 'stop', 93),
      eventItem('e7', 'side_effect_blocked', 92),
    ]
    const entries = groupProcessTimeline(items)
    expect(entries.map((entry) => entry.kind)).toEqual([
      'event-group', 'item', 'event-group', 'item', 'event-group', 'item', 'event-group', 'item',
    ])
    expect(entries[0]).toMatchObject({ kind: 'event-group', id: 'evg:e1' })
    const groupIds = (index: number) => {
      const entry = entries[index]
      return entry?.kind === 'event-group' ? entry.items.map((item) => item.id) : []
    }
    expect(groupIds(0)).toEqual(['e1', 'e2'])
    expect(groupIds(2)).toEqual(['e3'])
    expect(groupIds(4)).toEqual(['e5'])
    expect(groupIds(6)).toEqual(['e6'])
    // 分组只是在呈现层聚合：原顺序、原条目一个不少。
    expect(entryItems(entries).map((item) => item.id)).toEqual(items.map((item) => item.id))
    // 关键事件必须始终是独立 item，不能进任何折叠组。
    const groupedIds = entries.flatMap((entry) => (entry.kind === 'event-group' ? entry.items.map((item) => item.id) : []))
    expect(groupedIds).not.toContain('e4')
    expect(groupedIds).not.toContain('e7')
  })

  it('一般事件 / 关键事件类型集合与 PRD F6 一致，互不重叠', () => {
    expect([...PROCESS_GENERAL_EVENT_TYPES].sort()).toEqual(
      ['env', 'generation_stale', 'main', 'side_effect_reconciled', 'stop', 'takeover', 'transition'],
    )
    expect([...PROCESS_KEY_EVENT_TYPES].sort()).toEqual(
      ['acceptance', 'deploy', 'error', 'merge', 'release', 'side_effect_blocked'],
    )
    for (const type of PROCESS_GENERAL_EVENT_TYPES) expect(PROCESS_KEY_EVENT_TYPES.has(type)).toBe(false)
  })

  it('类型文字标签与语义色：不靠颜色单独表达', () => {
    expect(processEventLabel('acceptance')).toBe('验收')
    expect(processEventLabel('merge')).toBe('合并')
    expect(processEventLabel('deploy')).toBe('部署')
    expect(processEventLabel('release')).toBe('发布')
    expect(processEventLabel('error')).toBe('错误')
    expect(processEventLabel('side_effect_blocked')).toBe('副作用被拦')
    expect(processEventLabel('transition')).toBe('流转')
    expect(processEventLabel('generation_stale')).toBe('版本过期')
    expect(processEventLabel('side_effect_reconciled')).toBe('副作用对账')
    expect(processEventTone('acceptance')).toBe('ok')
    expect(processEventTone('error')).toBe('danger')
    expect(processEventTone('side_effect_blocked')).toBe('warn')
    expect(processEventTone('transition')).toBe('neutral')
  })

  it('#155 槽位：ai_decision 归次层独立行，不进事件组', () => {
    const ai = eventItem('ai', 'ai_decision' as Activity['type'], 50, 'AI 自主决策')
    expect(isAiDecisionActivity(ai.activity)).toBe(true)
    const entries = groupProcessTimeline([ai, eventItem('e1', 'transition', 49)])
    expect(entries.map((entry) => entry.kind)).toEqual(['item', 'event-group'])
    const first = entries[0]
    expect(first?.kind === 'item' ? first.item.id : '').toBe('ai')
  })
})

describe('#156 过程记录：计数口径（F7 / AC-156-12）', () => {
  it('共 N 条 = 时间流全量（含折叠组内），明细给出执行 / 对话 / 流程变化', () => {
    const items: TaskTraceTimelineItem[] = [
      roundItem('r1', 100),
      recordItem('rec1', 99),
      interactionItem('i1', 98),
      eventItem('e1', 'transition', 97),
      eventItem('e2', 'acceptance', 96),
      eventItem('ai', 'ai_decision' as Activity['type'], 95),
    ]
    const counts = summarizeProcessTimeline(items)
    expect(counts.total).toBe(6)
    expect(counts.execution).toBe(2)
    expect(counts.dialogue).toBe(1)
    expect(counts.flow).toBe(2)
    expect(counts.aiDecision).toBe(1)
    expect(counts.detail).toBe('执行 2 · 对话 1 · 流程变化 2 · AI 自决 1')
    const entries = groupProcessTimeline(items)
    expect(entryItems(entries)).toHaveLength(counts.total)
  })

  it('没有 AI 自决时不显示多余明细；空时间流计数为 0', () => {
    expect(summarizeProcessTimeline([eventItem('e1', 'transition', 1)]).detail).toBe('执行 0 · 对话 0 · 流程变化 1')
    expect(summarizeProcessTimeline([])).toMatchObject({ total: 0, detail: '执行 0 · 对话 0 · 流程变化 0' })
  })
})

describe('#156 过程记录：4 行长文折叠的首帧保守判断', () => {
  it('行数 > 4 或去空白后 > 400 字视为会被截断；短文本不出现展开按钮', () => {
    expect(TRACE_CLAMP_LINES).toBe(4)
    expect(likelyTraceClamped('')).toBe(false)
    expect(likelyTraceClamped('短文本')).toBe(false)
    expect(likelyTraceClamped('一\n二\n三\n四')).toBe(false)
    expect(likelyTraceClamped('一\n二\n三\n四\n五')).toBe(true)
    expect(likelyTraceClamped('x'.repeat(400))).toBe(false)
    expect(likelyTraceClamped('x'.repeat(401))).toBe(true)
    expect(likelyTraceClamped(' '.repeat(401))).toBe(false)
  })
})

describe('#156 过程记录：界面源码守卫（命名 / a11y / 新结构）', () => {
  const source = readFileSync(new URL('../client/detail.tsx', import.meta.url), 'utf8')

  it('统一叫「过程记录」，副标题「按时间倒序 · 只读」，界面源码不再出现旧名', () => {
    expect(source).toContain('>过程记录</h2>')
    expect(source).toContain('aria-label="过程记录"')
    expect(source).toContain('按时间倒序 · 只读')
    expect(source).not.toContain('任务轨迹')
    expect(source).not.toContain('所有角色的执行内容、main 和用户互动按时间倒序混排')
  })

  it('头部有 全部展开 / 全部收起 分段控制、计数「共 N 条」，无筛选 / 搜索入口（本轮不做）', () => {
    expect(source).toContain('aria-label="折叠控制"')
    expect(source).toContain('全部展开')
    expect(source).toContain('全部收起')
    expect(source).toContain('共 {traceCounts.total} 条')
    expect(source).toContain('traceCounts.detail')
  })

  it('日期分隔行 sticky + 轮次时间带完整 title / aria-label + <time datetime>', () => {
    expect(source).toContain('traceDayLabel(')
    expect(source).toContain('traceDateKey(')
    expect(source).toContain("position: 'sticky'")
    expect(source).toContain('dateTime={new Date(at).toISOString()}')
    expect(source).toContain('这一轮的最后活动时刻')
  })

  it('4 行 ClampText 只有实际截断才出「展开全文（N 字）」；事件组可键盘展开并带 aria-controls', () => {
    expect(source).toContain('WebkitLineClamp: TRACE_CLAMP_LINES')
    expect(source).toContain('展开全文（${text.length} 字）')
    expect(source).toContain('流程变化')
    expect(source).toContain('aria-expanded={open}')
    expect(source).toContain('aria-controls={listId}')
  })
})
