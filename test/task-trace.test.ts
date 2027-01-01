import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildTaskTimeline, buildTaskTrace } from '../client/task-trace'
import { TRACE_PAGE_SIZE, tracePage } from '../client/trace-paging'
import type { Activity, ExecutionRecord, InboxEvent, NodeRoundView, Ticket } from '../client/api'

const ticket = {
  id: 't1',
  workflowSteps: [
    { id: 'dev-backend', title: '后端开发' },
    { id: 'code-review', title: '代码审查' },
  ],
} as Pick<Ticket, 'id' | 'workflowSteps'>

function round(nodeId: string, value: number, startedAt = value): NodeRoundView {
  return {
    nodeId,
    round: value,
    agentName: `agent-${nodeId}-${value}`,
    sessionId: `session-${nodeId}-${value}`,
    startedAt,
    latest: true,
  }
}

function activity(value: Partial<Activity> & Pick<Activity, 'id' | 'type' | 'actor' | 'text' | 'at'>): Activity {
  return { ticketId: 't1', ...value }
}

function message(id: string, nodeId?: string, createdAt = 1): InboxEvent {
  return {
    id,
    ticketId: 't1',
    type: 'agent_message',
    title: id,
    detail: id,
    actor: 'agent',
    createdAt,
    read: false,
    ...(nodeId ? { nodeId } : {}),
  }
}

describe('任务轨迹分组', () => {
  it('执行记录是主体，main 互动在根分支，节点互动在对应分支', () => {
    const executionRecords: ExecutionRecord[] = [
      { id: 'main-exec', kind: 'text', text: 'main 的完整执行结论', at: 1 },
      { id: 'backend-exec', nodeId: 'dev-backend', round: 1, kind: 'text', text: '后端的完整执行结论', at: 2 },
      { id: 'backend-reasoning', nodeId: 'dev-backend', round: 1, kind: 'reasoning', text: '后端过程思考', at: 3 },
    ]
    const trace = buildTaskTrace({
      ticket,
      executionRecords,
      rounds: [round('dev-backend', 1)],
      messages: [message('main-question'), message('backend-question', 'dev-backend')],
      activities: [
        activity({ id: 'main-reply', type: 'reply', actor: 'user', text: '回复 main', at: 1 }),
        activity({ id: 'backend-reply', type: 'reply', actor: 'user', nodeId: 'dev-backend', round: 1, text: '回复节点', at: 2 }),
        activity({ id: 'dispatch', type: 'dispatch', actor: 'main', to: 'dev-backend', text: '派发', at: 3 }),
        activity({ id: 'result', type: 'result', actor: 'dev-backend', from: 'dev-backend', text: '结果', at: 4 }),
        activity({ id: 'transition', type: 'transition', actor: 'main', from: 'dev-backend', to: 'code-review', text: '流转', at: 5 }),
      ],
    })
    expect(trace.main.records.map((item) => item.id)).toEqual(['main-exec'])
    expect(trace.nodes[0]?.records.map((item) => item.id)).toEqual(['backend-exec', 'backend-reasoning'])
    expect(trace.main.messages.map((item) => item.id)).toEqual(['main-question'])
    expect(trace.main.interactions.map((item) => item.id)).toEqual(['main-reply'])
    expect(trace.nodes.map((branch) => branch.nodeId)).toEqual(['dev-backend'])
    expect(trace.nodes[0]).toMatchObject({
      nodeId: 'dev-backend',
      rounds: [{ nodeId: 'dev-backend', round: 1 }],
    })
    expect(trace.nodes[0]?.messages.map((item) => item.id)).toEqual(['backend-question'])
    expect(trace.nodes[0]?.interactions.map((item) => item.id)).toEqual(['backend-reply'])
    expect(trace.nodes[0]?.events.map((item) => item.id)).toEqual(['transition'])
  })

  it('噪音活动和项目级公共记录不进入任务轨迹，必要结构变化保留', () => {
    const trace = buildTaskTrace({
      ticket,
      executionRecords: [],
      rounds: [round('dev-backend', 1)],
      messages: [],
      activities: [
        activity({ id: 'created', type: 'created', actor: 'user', text: '建票', at: 1 }),
        activity({ id: 'assigned', type: 'assigned', actor: 'host', text: '自动分配', at: 2 }),
        activity({ id: 'dispatch', type: 'dispatch', actor: 'main', to: 'dev-backend', text: '派发', at: 3 }),
        activity({ id: 'result', type: 'result', actor: 'host', from: 'dev-backend', text: '回写', at: 4 }),
        activity({ id: 'mode', type: 'mode', actor: 'host', text: '执行模式', at: 5 }),
        activity({ id: 'worktree', type: 'worktree', actor: 'host', text: '准备目录', at: 6 }),
        activity({ id: 'host-comment', type: 'comment', actor: 'host', text: '自动模型切换', at: 7 }),
        activity({ id: 'env', type: 'env', actor: 'host', nodeId: 'dev-backend', text: '环境就绪', at: 8 }),
        activity({ id: 'acceptance', type: 'acceptance', actor: 'user', text: '验收通过', at: 9 }),
        {
          id: 'project-only',
          projectId: 'p1',
          type: 'workflow',
          actor: 'host',
          text: '项目流程升级',
          at: 10,
        },
      ],
    })
    expect(trace.main.events.map((item) => item.id)).toEqual(['acceptance'])
    expect(trace.nodes[0]?.events.map((item) => item.id)).toEqual(['env'])
    expect(trace.nodes[0]?.events.some((item) => ['dispatch', 'result'].includes(item.type))).toBe(false)
  })

  it('B5：notify_user 的「📨 给用户留言」main 活动保留在任务轨迹互动里（不再按文案排除，也不重放 inbox）', () => {
    const trace = buildTaskTrace({
      ticket,
      executionRecords: [],
      rounds: [],
      messages: [],
      activities: [
        activity({ id: 'notify', type: 'comment', actor: 'main', text: '📨 给用户留言（待你确认）：确认方案', at: 10 }),
        activity({ id: 'log', type: 'comment', actor: 'log', text: '内部留痕：main 与 log 的历史记录', at: 11 }),
      ],
    })
    expect(trace.main.interactions.map((item) => item.id).sort()).toEqual(['log', 'notify'])
    expect(trace.main.messages).toEqual([])
  })

  it('main、各角色轮次、Agent 留言和用户互动混成一个时间倒序时间线', () => {
    const executionRecords: ExecutionRecord[] = [
      { id: 'main-exec', kind: 'text', text: 'main 输出', at: 10 },
      { id: 'backend-exec', nodeId: 'dev-backend', round: 1, kind: 'text', text: '后端输出', at: 22 },
    ]
    const rounds = [
      round('dev-backend', 1, 15),
      round('code-review', 1, 30),
    ]
    const trace = buildTaskTrace({
      ticket,
      executionRecords,
      rounds,
      messages: [
        message('main-message', undefined, 40),
        message('review-message', 'code-review', 35),
      ],
      activities: [
        activity({ id: 'main-reply', type: 'reply', actor: 'user', text: '用户回复 main', at: 38 }),
        activity({ id: 'backend-reply', type: 'reply', actor: 'user', nodeId: 'dev-backend', round: 1, text: '用户回复节点', at: 25 }),
        activity({ id: 'transition', type: 'transition', actor: 'main', from: 'dev-backend', to: 'code-review', text: '流转', at: 28 }),
      ],
    })
    const timeline = buildTaskTimeline(trace, {
      rounds,
      executionRecords,
      roundActivityAt: { 'dev-backend:1': 22 },
    })
    expect(timeline.map((item) => `${item.kind}:${item.at}`)).toEqual([
      'message:40',
      'interaction:38',
      'message:35',
      'round:30',
      'event:28',
      'interaction:25',
      'round:22',
      'record:10',
    ])
    for (let index = 1; index < timeline.length; index += 1) {
      expect(timeline[index - 1]!.at).toBeGreaterThanOrEqual(timeline[index]!.at)
    }
  })

  it('详情页使用单一时间流，不再聚合 main 或节点分支', () => {
    const source = readFileSync(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    // #156：用户可见名改为「过程记录」，旧名「任务轨迹」不再出现在界面源码里。
    expect(source).toContain('过程记录')
    expect(source).not.toContain('任务轨迹')
    expect(source).toContain('ExecutionRecordCard')
    expect(source).toContain('buildTaskTimeline')
    // 长票按页渲染：时间流仍由 traceTimeline 生成，只把当前页交给渲染（#156 再按日期 / 事件组聚合）。
    expect(source).toContain('visibleTraceTimeline')
    expect(source).toContain('tracePageEntries.map')
    expect(source).toContain('tracePage(')
    expect(source).toContain('按时间倒序 · 只读')
    expect(source).toContain('processStepItems')
    expect(source).not.toContain('根分支')
    expect(source).not.toContain('节点分支')
    expect(source).not.toContain('mainTimeline')
    expect(source).not.toContain('traceRows')
    expect(source).not.toContain("['execution', '执行记录'")
    expect(source).not.toContain("['activity', '活动'")
    expect(source).not.toContain('执行记录与活动')
    expect(source).not.toContain('function AgentMessages')
  })

  it('长票（300 条执行记录 + 87 轮）的时间流计算快于 2s，首屏只渲染一页', () => {
    const rounds = Array.from({ length: 87 }, (_, index) => round('dev-backend', index + 1, index))
    const records = Array.from({ length: 300 }, (_, index): ExecutionRecord => ({
      id: `long-${index}`,
      nodeId: 'dev-backend',
      round: (index % 87) + 1,
      kind: 'text',
      text: 'x'.repeat(200),
      at: index,
    }))
    const started = performance.now()
    const trace = buildTaskTrace({ ticket, executionRecords: records, rounds, messages: [], activities: [] })
    const timeline = buildTaskTimeline(trace, { rounds, executionRecords: records })
    const elapsed = performance.now() - started
    expect(timeline).toHaveLength(87)
    expect(tracePage(timeline, TRACE_PAGE_SIZE).visible).toHaveLength(TRACE_PAGE_SIZE)
    // 首屏渲染只处理 20 行；时间流本身的计算必须远低于 2s 的详情预算。
    expect(elapsed).toBeLessThan(2000)
  })
})
