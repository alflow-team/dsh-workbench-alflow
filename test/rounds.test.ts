// 节点轮次（详情「执行记录」）：历史 + 最新轮次的视图、老票丢失轮次的找回。
import { describe, expect, it } from 'vitest'
import {
  backfillRounds,
  mergeExecutionRecordRounds,
  missingRounds,
  parseDispatchActivity,
  roundViews,
  settlementFor,
  type NodeRoundView,
} from '../src/host/rounds'
import type { Activity, NodeRound, Ticket } from '../src/domain/types'
import { WORKBENCH_VARIANT } from '../src/variant'

const isOss = WORKBENCH_VARIANT === 'oss'

const base = {
  agentName: 't-1-dev-2',
  sessionId: 's2',
  startedAt: 2000,
  round: 2,
}

const ticket = (over: Partial<Ticket> = {}): Ticket =>
  ({
    id: 't1',
    projectId: 'p',
    number: 1,
    title: 'x',
    description: '',
    status: 'dev',
    priority: 'none',
    workflowId: 'wf',
    workflowSteps: [{ id: 'dev' }],
    workflowEdges: [],
    labels: [],
    version: 1,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    sessionId: 'parent-1',
    nodeSessions: { dev: base },
    ...over,
  }) as Ticket

const act = (over: Partial<Activity>): Activity => ({ id: Math.random().toString(36).slice(2), type: 'comment', actor: 'main', text: '', at: 1, ...over }) as Activity
const activities: Activity[] = [
  act({ id: 'd1', ticketId: 't1', type: 'dispatch', to: 'dev', text: '派发节点 dev 第 1 轮（t-1-dev-1）', at: 1000 }),
  act({ id: 'r1', ticketId: 't1', type: 'result', from: 'dev', text: '[completed] 第一轮结论', actor: 't-1-dev-1', at: 1500 }),
  act({ id: 'd2', ticketId: 't1', type: 'dispatch', to: 'dev', text: '派发节点 dev 第 2 轮（t-1-dev-2）', at: 2000 }),
  act({ id: 'dx', ticketId: 'other', type: 'dispatch', to: 'dev', text: '派发节点 dev 第 1 轮（t-9-dev-1）', at: 1000 }),
]

describe('parseDispatchActivity', () => {
  it('解析「派发节点 <id> 第 N 轮（<agentName>）」；非派发 / 格式不符返回 undefined', () => {
    expect(parseDispatchActivity(activities[0]!)).toEqual({ nodeId: 'dev', round: 1, agentName: 't-1-dev-1', at: 1000 })
    expect(parseDispatchActivity(act({ type: 'result', from: 'dev' }))).toBeUndefined()
    expect(parseDispatchActivity(act({ type: 'dispatch', to: 'dev', text: '随便写的' }))).toBeUndefined()
  })
})

describe('roundViews / missingRounds', () => {
  it('历史 + 最新按开始时间排，最新一轮标 latest', () => {
    const history: NodeRound[] = [{ nodeId: 'dev', agentName: 't-1-dev-1', sessionId: 's1', startedAt: 1000, finishedAt: 1500, round: 1, summary: '第一轮' }]
    const views = roundViews(ticket({ nodeHistory: history }))
    expect(views.map((v) => [v.nodeId, v.round, v.latest])).toEqual([
      ['dev', 1, false],
      ['dev', 2, true],
    ])
    expect(views[0]).toMatchObject({ sessionId: 's1', finishedAt: 1500, summary: '第一轮' })
  })

  it('活动流里有、票里没有的轮次才算缺失；别的票的活动不算；历史里有了就不再缺', () => {
    expect(missingRounds(ticket(), activities).map((m) => [m.nodeId, m.round, m.agentName])).toEqual([['dev', 1, 't-1-dev-1']])
    expect(
      missingRounds(
        ticket({ nodeHistory: [{ nodeId: 'dev', agentName: 't-1-dev-1', sessionId: 's1', startedAt: 1000, round: 1 }] }),
        activities,
      ),
    ).toEqual([])
  })
})

describe('mergeExecutionRecordRounds 来源设备归属', () => {
  const remoteHistory: NodeRoundView = {
    nodeId: 'code-review',
    agentName: 't-84-review1',
    sessionId: 'remote-child-session',
    startedAt: 1000,
    finishedAt: 1500,
    round: 1,
    latest: false,
    state: 'settled',
  }

  it('执行设备不是本机的任务：没有本机证据的历史轮次全部标 remote，不能只标当前最新轮次', () => {
    const rounds = mergeExecutionRecordRounds({
      rounds: [remoteHistory],
      ticket: ticket({
        executionDeviceId: 'macbook',
        executionRecords: [],
      }),
      activities: [],
      localDeviceId: 'mac-mini',
    })
    if (isOss) {
      // 开源版不标 remote：旧数据不带来源设备（安全审查 S5）。
      expect(rounds[0]?.sessionId).toBe('remote-child-session')
      expect(rounds[0]?.remote).not.toBe(true)
      expect(rounds[0]?.deviceId).toBeUndefined()
    } else {
      expect(rounds[0]).toMatchObject({
        sessionId: 'remote-child-session',
        remote: true,
        deviceId: 'macbook',
      })
    }
  })

  it('本机执行设备的任务保持本机；明确记录为本机 actor 的轮次不被任务 owner 误标远端', () => {
    const localOwner = mergeExecutionRecordRounds({
      rounds: [remoteHistory],
      ticket: ticket({ executionDeviceId: 'mac-mini', executionRecords: [] }),
      activities: [],
      localDeviceId: 'mac-mini',
    })
    expect(localOwner[0]?.remote).not.toBe(true)

    const explicitlyLocal = mergeExecutionRecordRounds({
      rounds: [remoteHistory],
      ticket: ticket({ executionDeviceId: 'mac-mini', executionRecords: [] }),
      activities: [{
        ...act({ id: 'dispatch-local', ticketId: 't1', type: 'dispatch', nodeId: 'code-review', round: 1 }),
        actorDeviceId: 'mac-mini',
      }],
      localDeviceId: 'mac-mini',
    })
    expect(explicitlyLocal[0]?.remote).not.toBe(true)
  })

  it('只有执行记录的轮次：完整版按来源设备标 remote；开源版不标 remote、不带来源设备文案、不按旧实时状态判活', () => {
    const rounds = mergeExecutionRecordRounds({
      rounds: [],
      ticket: ticket({
        executionRecords: [{
          id: 'r1',
          kind: 'text',
          text: '提炼记录',
          at: 1200,
          nodeId: 'code-review',
          round: 1,
          sourceDeviceId: 'macbook',
          sourceDeviceName: 'MacBook',
        }],
        remoteExecutionStatus: {
          deviceId: 'macbook',
          deviceName: 'MacBook',
          kind: 'running',
          label: '运行中',
          detail: '',
          nodeId: 'code-review',
          round: 1,
          updatedAt: 1300,
        },
      }),
      activities: [],
    })
    expect(rounds).toHaveLength(1)
    if (isOss) {
      expect(rounds[0]).toMatchObject({ agentName: '执行记录', remote: false })
      expect(rounds[0]?.live).toBeUndefined()
    } else {
      expect(rounds[0]).toMatchObject({ agentName: 'MacBook', remote: true, live: true })
    }
  })
})

describe('settlementFor', () => {
  it('取该轮派发之后、下一轮派发之前的最后一条 result；去掉 [兜底] / [status] 前缀', () => {
    expect(settlementFor(activities, { nodeId: 'dev', round: 1, agentName: 't-1-dev-1', at: 1000 })).toEqual({ finishedAt: 1500, summary: '第一轮结论' })
    const fallback = [...activities, act({ id: 'r1b', ticketId: 't1', type: 'result', from: 'dev', text: '[兜底] [failed/fail] 挂了', actor: 'host', at: 1600 })]
    expect(settlementFor(fallback, { nodeId: 'dev', round: 1, agentName: 't-1-dev-1', at: 1000 })).toEqual({ finishedAt: 1600, summary: '挂了' })
    // 第 2 轮之后没有 result → 没回写
    expect(settlementFor(activities, { nodeId: 'dev', round: 2, agentName: 't-1-dev-2', at: 2000 })).toBeUndefined()
  })
})

describe('backfillRounds', () => {
  // 真机形状：main 给子代理起的名字是自由文本（dev-fe-node…），不等于 agentName；对上的是「派发后几毫秒创建」这个时间关系。
  const catalog = {
    query: {
      readSession: async (id: string) => ({
        events: id === 'parent-1' ? [{ type: 'subagent/catalog', time: 1006, data: { childId: 's1', name: 'dev-fe-node' } }] : [],
      }),
    },
  }

  it('缺的轮次按派发时间到父会话 catalog 里找子会话，连同结算一起记进历史；再跑一次是 0', async () => {
    const remembered: NodeRound[] = []
    const t = ticket()
    expect(await backfillRounds({ ticket: t, activities, sources: catalog, remember: async (r) => void remembered.push(r) })).toBe(1)
    expect(remembered).toEqual([{ nodeId: 'dev', agentName: 't-1-dev-1', sessionId: 's1', startedAt: 1000, round: 1, finishedAt: 1500, summary: '第一轮结论' }])
    expect(await backfillRounds({ ticket: { ...t, nodeHistory: remembered }, activities, sources: catalog, remember: async () => undefined })).toBe(0)
  })

  it('时间对不上（子会话不是派发后 3 分钟内创建的）、已被别的票占用、catalog 里没有、任务没有编排会话 → 都跳过', async () => {
    const remembered: NodeRound[] = []
    const none = { query: { readSession: async () => ({ events: [] }) } }
    expect(await backfillRounds({ ticket: ticket(), activities, sources: none, remember: async (r) => void remembered.push(r) })).toBe(0)
    expect(await backfillRounds({ ticket: ticket({ sessionId: undefined }), activities, sources: catalog, remember: async (r) => void remembered.push(r) })).toBe(0)
    const late = { query: { readSession: async () => ({ events: [{ type: 'subagent/catalog', time: 1000 + 600_000, data: { childId: 'late', name: 'dev-fe-node' } }] }) } }
    expect(await backfillRounds({ ticket: ticket(), activities, sources: late, remember: async (r) => void remembered.push(r) })).toBe(0)
    expect(await backfillRounds({ ticket: ticket(), activities, sources: catalog, taken: ['s1'], remember: async (r) => void remembered.push(r) })).toBe(0)
    expect(remembered).toEqual([])
  })

  it('名字恰好等于 agentName 时直接用（没有时间信息也能对上）', async () => {
    const byName = { query: { readSession: async () => ({ events: [{ type: 'subagent/catalog', data: { childId: 's-named', name: 't-1-dev-1' } }] }) } }
    const remembered: NodeRound[] = []
    expect(await backfillRounds({ ticket: ticket(), activities, sources: byName, remember: async (r) => void remembered.push(r) })).toBe(1)
    expect(remembered[0]!.sessionId).toBe('s-named')
  })
})
