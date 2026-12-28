import { describe, expect, it } from 'vitest'
import type { Store } from '../src/domain/types'
import { repairUnboundCurrentRounds, sessionPrefixFromActivities } from '../src/host/unbound-repair'

describe('unbound child repair', () => {
  it('从派发后的活动留痕提取真实会话前缀', () => {
    const prefix = sessionPrefixFromActivities([
      { id: 'a1', projectId: 'p1', ticketId: 't1', type: 'dispatch', actor: 'main', text: '派发', at: 1000 },
      {
        id: 'a2', projectId: 'p1', ticketId: 't1', type: 'comment', actor: 'host',
        text: '角色模型已生效（测试部/tester，会话 3f8ba646，via model.select）', at: 1200,
      },
    ], 't1', { startedAt: 1000 })
    expect(prefix).toBe('3f8ba646')
  })

  it('只在 subagent catalog 里唯一命中时回填，不创建 Agent、不重发任务', async () => {
    const state = {
      projects: [{ id: 'p1', name: 'P', archived: false }],
      tickets: [{
        id: 't112',
        projectId: 'p1',
        number: 112,
        title: '宝箱预取',
        description: '',
        status: 'nmx4by5o8',
        priority: 'medium',
        labels: [],
        workflowId: 'flow',
        workflowSteps: [{ id: 'nmx4by5o8', title: '安全审查', assigneeRole: 'tester' }],
        workflowEdges: [],
        version: 1,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
        sessionId: 'session-main',
        needsMapping: false,
        nodeSessions: {
          nmx4by5o8: {
            agentName: 't-112-nmx4by5o8-2',
            sessionId: '',
            bindPending: true,
            startedAt: 1000,
            round: 2,
            state: 'running' as const,
          },
        },
      }],
      activities: [{
        id: 'a1',
        projectId: 'p1',
        ticketId: 't112',
        type: 'comment' as const,
        actor: 'host',
        text: '角色模型已生效（会话 3f8ba646，via model.select）',
        at: 1100,
      }],
      inbox: [],
    } as unknown as Store
    const bound: Array<[string, string, string]> = []
    const subagents = {
      async listDescendants() {
        return [
          { id: '3f8ba646-09eb-416a-9029-0c6b1ab52f57', kind: 'child' as const },
          { id: 'ffffffff-0000-0000-0000-000000000000', kind: 'child' as const },
        ]
      },
    }
    const repaired = await repairUnboundCurrentRounds({
      service: {
        async read() { return { revision: 1, state } },
        async bindNodeChild(ticketId, nodeId, childSessionId) {
          bound.push([ticketId, nodeId, childSessionId])
          state.tickets[0]!.nodeSessions!.nmx4by5o8!.sessionId = childSessionId
          delete state.tickets[0]!.nodeSessions!.nmx4by5o8!.bindPending
          return state.tickets[0]!
        },
      },
      subagents,
    })
    expect(repaired).toEqual({ inspected: 1, bound: 1 })
    expect(bound).toEqual([['t112', 'nmx4by5o8', '3f8ba646-09eb-416a-9029-0c6b1ab52f57']])
  })
})
