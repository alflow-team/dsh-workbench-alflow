// #40：节点子代理回写被拒（record_actor_unbound）与重复派发——F0 拒绝留证 / F1 血缘认领 / F2 结束事件纠绑 / F3 结果块解析 / F4 中断后不重派。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { createSettlementWatcher, type SubagentEndInfo } from '../src/host/settlement'
import { deriveRoundOutcome, resultFromEvents } from '../src/host/round-outcome'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentsLike, SubagentsLike } from '../src/host/platform-services'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const tool = definition as { name: string; execute(args: any, exec: any): Promise<any> }
    this.registered.set(tool.name, tool)
  }
  guard(guard: (execution: GuardExecution) => string | undefined) {
    this.guardFn = guard
    return () => undefined
  }
}

const flow: WorkflowDef = {
  templateId: 't-wb',
  name: 'wb',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'ship', title: '完成' },
  ],
  edges: [{ from: 'dev', to: 'ship' }],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let projectId: string
let ticketId: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const anonymous = () => ({ signal: new AbortController().signal }) as any
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}
const ticketNow = async () => (await service.snapshot()).state.tickets.find((t) => t.id === ticketId)!
const hostComments = async (marker = 'record_actor_unbound') =>
  (await service.snapshot()).state.activities.filter(
    (a) => a.ticketId === ticketId && a.type === 'comment' && a.actor === 'host' && a.text.includes(marker),
  )

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-wb-identity-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-wb' })).id
  await service.setMainSession(projectId, 'main-session-0001', { hostAuthorized: true })
  ticketId = (await service.createTicket({ projectId, title: '票' })).id
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-session-0001']))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('#40 F0 拒绝留证', () => {
  it('record_actor_unbound 写一条 host comment：调用方前缀 + 解析来源 + 绑定前缀；权限判定不变', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'child-aaaaaaaa-1')
    const r = await tool('alflow_record_node_result').execute(
      { ticketId, nodeId: 'dev', status: 'completed', summary: 'x' },
      exec('stranger-session-9999'),
    )
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('record_actor_unbound')
    const comments = await hostComments()
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ actor: 'host', nodeId: 'dev', round: 1 })
    expect(comments[0]!.text).toContain('调用方会话 stranger（解析来源 agent.sessionId）')
    expect(comments[0]!.text).toContain('child-aa（已绑定）')
    // 留证不放宽权限：轮次仍未结算。
    expect((await ticketNow()).nodeSessions?.['dev']?.finishedAt).toBeUndefined()
  })

  it('匿名调用来源记 none；本轮未绑定时记「尚未绑定会话」', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    const r = await tool('alflow_record_result').execute(
      { ticketId, nodeId: 'dev', status: 'completed', summary: 'x' },
      anonymous(),
    )
    expect(r.error.code).toBe('record_actor_unbound')
    const comments = await hostComments()
    expect(comments).toHaveLength(1)
    expect(comments[0]!.text).toContain('调用方会话 无（解析来源 none）')
    expect(comments[0]!.text).toContain('本轮尚未绑定会话')
  })

  it('同一轮重复拒绝不重复记录；换一个调用方才再记一条', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'child-aaaaaaaa-1')
    for (let i = 0; i < 3; i++) {
      await tool('alflow_record_node_result').execute({ ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('stranger-aaaa'))
    }
    expect(await hostComments()).toHaveLength(1)
    await tool('alflow_record_node_result').execute({ ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('otherxx-bbbb'))
    expect(await hostComments()).toHaveLength(2)
  })

  it('record_ticket_mismatch（绑定在别的票 / 节点）不留 unbound 证据', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'child-aaaaaaaa-1')
    const other = await service.createTicket({ projectId, title: '另一张' })
    const r = await tool('alflow_record_node_result').execute(
      { ticketId: other.id, nodeId: 'dev', status: 'completed', summary: 'x' },
      exec('child-aaaaaaaa-1'),
    )
    expect(r.error.code).toBe('record_ticket_mismatch')
    expect(await hostComments()).toHaveLength(0)
    expect((await service.snapshot()).state.activities.filter((a) => a.ticketId === other.id && a.actor === 'host' && a.type === 'comment')).toHaveLength(0)
  })

  it('留证活动落盘 / 同步白名单不丢 nodeId 与 round，且不含完整会话 id', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'child-aaaaaaaa-1')
    await tool('alflow_record_node_result').execute(
      { ticketId, nodeId: 'dev', status: 'completed', summary: 'x' },
      exec('stranger-session-9999'),
    )
    const reloaded = sanitizeStore(JSON.parse(JSON.stringify((await service.read()).state)))
    const comment = reloaded.activities.find((a) => a.ticketId === ticketId && a.actor === 'host' && a.type === 'comment')!
    expect(comment.nodeId).toBe('dev')
    expect(comment.round).toBe(1)
    expect(comment.text).not.toContain('stranger-session-9999')
    expect(comment.text).not.toContain('child-aaaaaaaa-1')
  })
})

// ---------- F1 / F2 ----------

/** 平台目录桩：root 的后代；agents 控制哪些会话「存活」。 */
const platform = (descendants: string[] | Array<{ id: string; kind?: string }>, alive: string[], root = 'main-session-0001') => {
  const entries = (descendants as Array<string | { id: string; kind?: string }>).map((d) => (typeof d === 'string' ? { id: d } : d))
  const host = {
    get(name: string): unknown {
      if (name === 'subagents') {
        return { listDescendants: async (rootId: string) => (rootId === root ? entries : []) }
      }
      if (name === 'agents') {
        const agents: AgentsLike = { get: (id: string) => (alive.includes(id) ? { id, status: 'running', steer() {}, followup() {} } : undefined) }
        return agents
      }
      return undefined
    },
  }
  return host
}
/** 把 platform() 桩拆成 settlement 依赖（agents / subagents）。 */
const servicesOf = (host: { get(name: string): unknown }, withAgents = true) =>
  ({ ...(withAgents ? { agents: host.get('agents') as AgentsLike } : {}), subagents: host.get('subagents') as never })
const registerWith = (host: unknown) => {
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-session-0001']), host as never)
}
const currentRef = async () => (await ticketNow()).nodeSessions?.['dev']!
const RESULT = '做完了\n<<<ALFLOW_RESULT>>> {"status":"completed","summary":"真实子代理完成"}'
const until = async (cond: () => Promise<boolean> | boolean, timeoutMs = 3000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('until 超时')
}

describe('#40 F1 回写时按血缘认领当前轮', () => {
  beforeEach(async () => {
    // 第 1 轮被取代归档；第 2 轮宿主绑到了一个不是实际子代理的 id（已不存活）。
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'real-child-1111aaaa')
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001', force: true })
    await service.bindNodeChild(ticketId, 'dev', 'wrong-child-0000aaaa')
  })

  it('调用方在编排会话的后代目录里、原绑定不存活 → 改绑并按 node 回写；旧 id 进 sessionAliases', async () => {
    registerWith(platform(['real-child-2222bbbb'], []))
    const r = await tool('alflow_record_node_result').execute(
      { ticketId, nodeId: 'dev', status: 'completed', summary: '真实子代理完成' },
      exec('real-child-2222bbbb'),
    )
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.resultSource).toBe('node')
    const ref = await currentRef()
    expect(ref).toMatchObject({ round: 2, sessionId: 'real-child-2222bbbb', state: 'settled', resultSource: 'node' })
    expect(ref.sessionAliases).toEqual(['wrong-child-0000aaaa'])
    const activities = (await service.snapshot()).state.activities.filter((a) => a.ticketId === ticketId && a.type === 'comment' && a.actor === 'host')
    expect(activities.some((a) => a.text.includes('按血缘认领') && a.text.includes('wrong-ch') && a.text.includes('real-ch'))).toBe(true)
    expect(await hostComments()).toHaveLength(0)
  })

  it('alflow_record_result 同样生效', async () => {
    registerWith(platform(['real-child-2222bbbb'], []))
    const r = await tool('alflow_record_result').execute(
      { ticketId, nodeId: 'dev', status: 'completed', summary: '真实子代理完成' },
      exec('real-child-2222bbbb'),
    )
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.resultSource).toBe('node')
  })

  it('本轮还没绑定（bindPending）→ 认领补位，不产生别名', async () => {
    const t2 = (await service.createTicket({ projectId, title: '未绑定票' })).id
    await service.dispatch({ ticketId: t2, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(t2, 'dev', 't-2-dev-1') // 短名 → bindPending
    registerWith(platform(['real-child-2222bbbb'], []))
    const r = await tool('alflow_record_node_result').execute({ ticketId: t2, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('real-child-2222bbbb'))
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const ref = (await service.snapshot()).state.tickets.find((t) => t.id === t2)!.nodeSessions!.dev!
    expect(ref.sessionId).toBe('real-child-2222bbbb')
    expect(ref.bindPending).toBeUndefined()
    expect(ref.sessionAliases).toBeUndefined()
  })

  it('调用方不在目录 / 目录服务缺失 / kind=diagnostic → 不认领，仍 record_actor_unbound 并留证', async () => {
    for (const [label, descendants] of [
      ['不在目录', ['someone-else-9999']],
      ['diagnostic', [{ id: 'real-child-2222bbbb', kind: 'diagnostic' }]],
    ] as const) {
      registerWith(platform([...(descendants as unknown as Array<{ id: string; kind?: string }>)], []))
      const r = await tool('alflow_record_node_result').execute({ ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('real-child-2222bbbb'))
      expect(r.ok, label).toBe(false)
      expect(r.error.code, label).toBe('record_actor_unbound')
    }
    expect((await currentRef()).sessionId).toBe('wrong-child-0000aaaa')
    // 两次调用方前缀相同（real-ch），按（轮次, 调用方前缀, 来源, 绑定前缀）去重只记一条。
    expect(await hostComments()).toHaveLength(1)
    // 没有平台目录服务：保持拒绝。
    registerWith({ get: () => undefined })
    const r = await tool('alflow_record_node_result').execute({ ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('real-child-2222bbbb'))
    expect(r.error.code).toBe('record_actor_unbound')
    expect((await currentRef()).sessionId).toBe('wrong-child-0000aaaa')
  })

  it('原绑定会话仍存活 → 不改绑、拒绝（防止两个子代理争抢同一轮）', async () => {
    registerWith(platform(['real-child-2222bbbb'], ['wrong-child-0000aaaa']))
    const r = await tool('alflow_record_node_result').execute({ ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('real-child-2222bbbb'))
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('record_actor_unbound')
    const ref = await currentRef()
    expect(ref.sessionId).toBe('wrong-child-0000aaaa')
    expect(ref.sessionAliases).toBeUndefined()
  })

  it('调用方绑定在历史轮次（已归档）→ round_superseded，不改绑当前轮', async () => {
    registerWith(platform(['real-child-1111aaaa'], []))
    const r = await tool('alflow_record_node_result').execute({ ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('real-child-1111aaaa'))
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('round_superseded')
    expect((await currentRef()).sessionId).toBe('wrong-child-0000aaaa')
  })

  it('认领后带 round 指到别的轮次 → record_round_mismatch（既有向量不变）', async () => {
    registerWith(platform(['real-child-2222bbbb'], []))
    const r = await tool('alflow_record_node_result').execute(
      { ticketId, nodeId: 'dev', round: 1, status: 'completed', summary: 'x' },
      exec('real-child-2222bbbb'),
    )
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('record_round_mismatch')
    // 认领本身已发生（调用方确实是被取代轮次之后的那一个），但历史轮次没有被改写。
    const t = await ticketNow()
    expect(t.nodeHistory?.find((h) => h.round === 1)?.resultStatus).toBeUndefined()
    expect(t.nodeSessions?.['dev']?.finishedAt).toBeUndefined()
  })

  it('sessionAliases 落盘 / sanitize 往返不丢', async () => {
    registerWith(platform(['real-child-2222bbbb'], []))
    await tool('alflow_record_node_result').execute({ ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }, exec('real-child-2222bbbb'))
    const reloaded = sanitizeStore(JSON.parse(JSON.stringify((await service.read()).state)))
    expect(reloaded.tickets.find((t) => t.id === ticketId)!.nodeSessions!.dev!.sessionAliases).toEqual(['wrong-child-0000aaaa'])
  })
})

describe('#40 F2 结束事件按短名纠正确绑后兜底结算', () => {
  const harness = (extra: Record<string, unknown>) => {
    let handler: ((info: SubagentEndInfo) => void) | undefined
    const w = createSettlementWatcher({
      service,
      graceMs: 20,
      sweepAfterMs: null,
      sweepEveryMs: null,
      on: (h) => (handler = h, () => undefined),
      ...extra,
    })
    return { w, emit: (info: SubagentEndInfo) => handler!(info) }
  }
  const settled = async () => (await service.listUnsettledNodeSessions()).filter((x) => x.ticketId === ticketId).length === 0

  beforeEach(async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'wrong-child-0000aaaa')
  })

  it('绑定 id 错 + subagent/end.name === agentName + 原绑定不存活 → 改绑并 fallback 结算，不再 ended_no_result', async () => {
    const { w, emit } = harness(servicesOf(platform(['real-child-2222bbbb'], [])))
    emit({ id: 'real-child-2222bbbb', name: (await currentRef()).agentName, parentSessionId: 'main-session-0001', lastAssistantMessage: [{ type: 'text', text: RESULT }] })
    await until(settled)
    w.dispose()
    const ref = await currentRef()
    expect(ref).toMatchObject({ sessionId: 'real-child-2222bbbb', state: 'settled', resultSource: 'fallback', resultStatus: 'completed' })
    expect(ref.sessionAliases).toEqual(['wrong-child-0000aaaa'])
    expect(ref.hostDispatchError).toBeUndefined()
  })

  it('原绑定会话仍存活 / 短名不等 / 父会话不属于本票 → 不改绑，不结算', async () => {
    // 仍存活
    let h = harness(servicesOf(platform(['real-child-2222bbbb'], ['wrong-child-0000aaaa'])))
    h.emit({ id: 'real-child-2222bbbb', name: (await currentRef()).agentName, parentSessionId: 'main-session-0001', lastAssistantMessage: [{ type: 'text', text: RESULT }] })
    await new Promise((r) => setTimeout(r, 60))
    h.w.dispose()
    expect((await currentRef()).sessionId).toBe('wrong-child-0000aaaa')
    // 短名不等
    h = harness(servicesOf(platform(['real-child-2222bbbb'], [])))
    h.emit({ id: 'real-child-2222bbbb', name: 't-1-dev-9', parentSessionId: 'main-session-0001', lastAssistantMessage: [{ type: 'text', text: RESULT }] })
    await new Promise((r) => setTimeout(r, 60))
    h.w.dispose()
    expect((await currentRef()).sessionId).toBe('wrong-child-0000aaaa')
    // 父会话不是本票的编排会话
    h = harness(servicesOf(platform(['real-child-2222bbbb'], [])))
    h.emit({ id: 'real-child-2222bbbb', name: (await currentRef()).agentName, parentSessionId: 'someone-else-9999', lastAssistantMessage: [{ type: 'text', text: RESULT }] })
    await new Promise((r) => setTimeout(r, 60))
    h.w.dispose()
    expect((await currentRef()).sessionId).toBe('wrong-child-0000aaaa')
    expect(await currentRef()).toMatchObject({ state: 'running' })
    expect((await currentRef()).sessionAliases).toBeUndefined()
  })

  it('没有 agents 服务 → 已绑定的轮不改绑（拿不到存活证据不放宽）', async () => {
    const { w, emit } = harness(servicesOf(platform(['real-child-2222bbbb'], []), false))
    emit({ id: 'real-child-2222bbbb', name: (await currentRef()).agentName, parentSessionId: 'main-session-0001', lastAssistantMessage: [{ type: 'text', text: RESULT }] })
    await new Promise((r) => setTimeout(r, 60))
    w.dispose()
    expect((await currentRef()).sessionId).toBe('wrong-child-0000aaaa')
  })

  it('R1 对照：没有父会话、短名全库唯一 → 仍纠正绑定并 fallback 结算', async () => {
    const { w, emit } = harness(servicesOf(platform(['real-child-2222bbbb'], [])))
    emit({ id: 'real-child-2222bbbb', name: (await currentRef()).agentName, lastAssistantMessage: [{ type: 'text', text: RESULT }] })
    await until(settled)
    w.dispose()
    expect(await currentRef()).toMatchObject({ sessionId: 'real-child-2222bbbb', resultSource: 'fallback', sessionAliases: ['wrong-child-0000aaaa'] })
  })

  it('R1：两项目同号票、同 agentName、无父会话、两边绑定都不存活 → 两张票都不改绑、不结算，各留一条 warn 活动', async () => {
    const projectB = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-wb' })).id
    await service.setMainSession(projectB, 'main-session-0002', { hostAuthorized: true })
    const ticketB = (await service.createTicket({ projectId: projectB, title: 'B 的票' })).id
    expect((await service.snapshot()).state.tickets.find((t) => t.id === ticketB)?.number).toBe(1)
    await service.dispatch({ ticketId: ticketB, nodeId: 'dev', orchestratorSessionId: 'main-session-0002' })
    await service.bindNodeChild(ticketB, 'dev', 'wrong-child-b-0000bbbb')
    const refA = await currentRef()
    const refB = (await service.snapshot()).state.tickets.find((t) => t.id === ticketB)!.nodeSessions!['dev']!
    expect(refB.agentName).toBe(refA.agentName)

    // A 项目 #1 的真实子代理结束，事件缺 parentSessionId。
    const { w, emit } = harness(servicesOf(platform(['real-child-2222bbbb'], [])))
    emit({ id: 'real-child-2222bbbb', name: refA.agentName, lastAssistantMessage: [{ type: 'text', text: RESULT }] })
    await new Promise((r) => setTimeout(r, 80))
    w.dispose()

    const afterA = await currentRef()
    const afterB = (await service.snapshot()).state.tickets.find((t) => t.id === ticketB)!.nodeSessions!['dev']!
    expect(afterA).toMatchObject({ sessionId: 'wrong-child-0000aaaa', state: 'running' })
    expect(afterA.sessionAliases).toBeUndefined()
    expect(afterA.resultSource).toBeUndefined()
    expect(afterB).toMatchObject({ sessionId: 'wrong-child-b-0000bbbb', state: 'running' })
    expect(afterB.sessionAliases).toBeUndefined()
    expect(afterB.resultSource).toBeUndefined()
    const activities = (await service.snapshot()).state.activities
    const warns = activities.filter((a) => a.actor === 'host' && a.type === 'comment' && a.text.includes('跨项目会重名'))
    expect(warns.map((a) => a.ticketId).sort()).toEqual([ticketId, ticketB].sort())
    expect(warns.every((a) => a.text.includes('2 张票') && a.text.includes('real-ch'))).toBe(true)
    expect(warns[0]!.text).not.toContain('real-child-2222bbbb')
  })

  it('R1：bindNodeChildByAgentName 填空位同口径——无父会话且跨项目重名时不填；唯一命中才填', async () => {
    const projectB = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-wb' })).id
    await service.setMainSession(projectB, 'main-session-0002', { hostAuthorized: true })
    const ticketB = (await service.createTicket({ projectId: projectB, title: 'B 的票' })).id
    // beforeEach 已派发并错绑 A；这里把 A 的当前轮清回「未绑定」空位。
    await store.update((state) => {
      const ref = state.tickets.find((t) => t.id === ticketId)!.nodeSessions!['dev']!
      ref.sessionId = ''
      delete ref.sessionAliases
    })
    await service.dispatch({ ticketId: ticketB, nodeId: 'dev', orchestratorSessionId: 'main-session-0002' })
    const name = (await currentRef()).agentName
    expect(await service.bindNodeChildByAgentName(name, 'real-child-2222bbbb')).toBe(false)
    expect((await currentRef()).sessionId).toBeFalsy()
    // 给了父会话 → 只在该编排会话的票里找，照常填。
    expect(await service.bindNodeChildByAgentName(name, 'real-child-2222bbbb', 'main-session-0001')).toBe(true)
    expect((await currentRef()).sessionId).toBe('real-child-2222bbbb')
    expect(((await service.snapshot()).state.tickets.find((t) => t.id === ticketB)!.nodeSessions!['dev']!).sessionId).toBeFalsy()
  })

  it('事件丢失后补扫：绑定会话不存活且目录里同名唯一 → 纠正绑定并用真实会话事件结算', async () => {
    const events = [
      { type: 'turn/start' },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: RESULT }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const w = createSettlementWatcher({
      service,
      graceMs: 1,
      sweepAfterMs: 5,
      sweepEveryMs: null,
      agents: platform([], []).get('agents') as never,
      subagents: {
        listDescendants: async () => [{ id: 'real-child-2222bbbb', name: 't-1-dev-1', kind: 'child' as const }],
      } as never,
      readSession: async (id: string) => (id === 'real-child-2222bbbb' ? { events } : undefined),
    })
    await until(settled)
    w.dispose()
    expect(await currentRef()).toMatchObject({ sessionId: 'real-child-2222bbbb', resultSource: 'fallback', sessionAliases: ['wrong-child-0000aaaa'] })
  })
})

// ---------- F3 ----------

const send = (message: string) => ({ type: 'tool/call', data: { name: 'send_message', arguments: JSON.stringify({ agent: 'lead', message }) } })
const say = (text: string) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
const BLOCK = (summary: string, extra = '') => `<<<ALFLOW_RESULT>>> {"status":"completed","summary":"${summary}"${extra}}`

describe('#40 F3 结果块从 send_message 入参解析', () => {
  it('块只在 send_message 入参（arguments 为 JSON 字符串 / 对象）→ 解析并采用', () => {
    for (const args of [JSON.stringify({ agent: 'lead', message: BLOCK('来自 send_message') }), { agent: 'lead', message: BLOCK('来自 send_message') }]) {
      const events = [{ type: 'turn/start' }, say('做完了，结果已发给 main。'), { type: 'tool/call', data: { name: 'send_message', arguments: args } }, { type: 'turn/end' }]
      const r = resultFromEvents(events as never)
      expect(r.parsed?.summary).toBe('来自 send_message')
      expect(r).toMatchObject({ hasSentinel: true, fromCurrentTurn: true })
      expect(deriveRoundOutcome(events as never)).toMatchObject({ status: 'completed', source: 'result', summary: '来自 send_message' })
    }
  })

  it('hasSentinel 同步覆盖：块只在 send_message 里也标记 hasSentinel', () => {
    const events = [send('<<<ALFLOW_RESULT>>> 不是 json')]
    expect(resultFromEvents(events as never)).toMatchObject({ hasSentinel: true, fromCurrentTurn: false })
  })

  it('优先级：同一轮里 send_message 块在前、assistant 块更晚 → 取 assistant；反过来取 send_message', () => {
    const later = [{ type: 'turn/start' }, send(BLOCK('send 在前')), say(BLOCK('assistant 在后'))]
    expect(resultFromEvents(later as never).parsed?.summary).toBe('assistant 在后')
    const earlier = [{ type: 'turn/start' }, say(BLOCK('assistant 在前')), send(BLOCK('send 在后'))]
    expect(resultFromEvents(earlier as never).parsed?.summary).toBe('send 在后')
  })

  it('更早 turn 的 send_message 块被新 turn 超越 → 不采用（与 assistant 文本同一规则）', () => {
    const events = [{ type: 'turn/start' }, send(BLOCK('旧结果')), { type: 'turn/end' }, { type: 'turn/start' }, say('还在做')]
    const r = resultFromEvents(events as never)
    expect(r.parsed?.summary).toBe('旧结果')
    expect(r.fromCurrentTurn).toBe(false)
    expect(deriveRoundOutcome(events as never).status).toBe('unknown')
  })

  it('冲突语义不变：send_message 块与 goal 终态冲突 → conflict=true，不自动结算', () => {
    const events = [
      { type: 'turn/start' },
      send('<<<ALFLOW_RESULT>>> {"status":"failed","summary":"声明失败"}'),
      { type: 'goal/change', data: { goal: { phase: 'complete' } } },
    ]
    expect(deriveRoundOutcome(events as never)).toMatchObject({ conflict: true, hasSentinel: true })
  })

  it('非 send_message 的工具入参不解析', () => {
    const events = [{ type: 'tool/call', data: { name: 'alflow_comment', arguments: JSON.stringify({ text: BLOCK('不该解析') }) } }]
    expect(resultFromEvents(events as never).parsed).toBeUndefined()
  })

  it('兜底结算：subagent/end 的 closing message 没有块、块在 send_message 入参 → 仍 fallback 回写；gate 缺 verdict 仍不放行', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'child-1')
    let handler: ((info: SubagentEndInfo) => void) | undefined
    const events = [
      { type: 'turn/start' },
      send(BLOCK('send_message 结算')),
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '结果已发给 main。' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const w = createSettlementWatcher({
      service,
      graceMs: 20,
      sweepAfterMs: null,
      sweepEveryMs: null,
      on: (h) => (handler = h, () => undefined),
      readSession: async () => ({ events }),
    })
    handler!({ id: 'child-1', name: 't-1-dev-1', lastAssistantMessage: '结果已发给 main。' })
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    w.dispose()
    expect(await currentRef()).toMatchObject({ state: 'settled', resultSource: 'fallback', resultStatus: 'completed', summary: 'send_message 结算' })

    // gate 节点：send_message 块没有 verdict → 不自动回写，标 ended_no_result（gate_missing_verdict）
    await service.importWorkflow({
      templateId: 't-gate40',
      name: 'gate40',
      version: '1',
      steps: [{ id: 'review', title: '审查', assigneeRole: 'code_reviewer', gate: true }],
      edges: [],
    })
    const gp = (await service.createProject({ name: 'G', defaultWorkflowId: 't-gate40' })).id
    const g = (await service.createTicket({ projectId: gp, title: '门禁' })).id
    await service.dispatch({ ticketId: g, nodeId: 'review', orchestratorSessionId: 'g-main' })
    await service.bindNodeChild(g, 'review', 'gate-child')
    let gateHandler: ((info: SubagentEndInfo) => void) | undefined
    const gw = createSettlementWatcher({
      service,
      graceMs: 20,
      sweepAfterMs: null,
      sweepEveryMs: null,
      on: (h) => (gateHandler = h, () => undefined),
      readSession: async () => ({ events: [{ type: 'turn/start' }, send(BLOCK('审查完成但没给 verdict')), { type: 'turn/end' }] }),
    })
    gateHandler!({ id: 'gate-child', name: 't-2-review-1' })
    await until(async () => (await service.snapshot()).state.tickets.find((t) => t.id === g)!.nodeSessions!.review!.state === 'ended_no_result')
    gw.dispose()
    const gref = (await service.snapshot()).state.tickets.find((t) => t.id === g)!.nodeSessions!.review!
    expect(gref.finishedAt).toBeUndefined()
    expect(gref.resultSource).toBeUndefined()
  })
})

// ---------- F4 ----------

const obligationsFor = async (nodeId = 'dev') =>
  (await service.snapshot()).state.obligations?.filter((o) => o.ticketId === ticketId && o.nodeId === nodeId) ?? []
const active = (kind: string) => obligationsFor().then((items) => items.filter((o) => o.kind === kind && o.state !== 'done' && o.state !== 'failed'))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** r1 结算 → r2 派发并中断。 */
const settledThenInterrupted = async (r1: { status: 'completed' | 'failed'; summary: string }) => {
  await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
  await service.bindNodeChild(ticketId, 'dev', 'round1-child-0001')
  await service.recordResult({ ticketId, nodeId: 'dev', status: r1.status, summary: r1.summary }, { source: 'node', actorSessionId: 'round1-child-0001' })
  await sleep(5)
  await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001', force: true })
  await service.bindNodeChild(ticketId, 'dev', 'round2-child-0002')
  await service.markNodeInterrupted(ticketId, 'dev', { reason: 'mid_turn', now: Date.now(), autoResume: false })
}

describe('#40 F4 中断 / 无结果后先看更早轮次', () => {
  it('r1 已结算 → r2 中断：不产生 recover，按 r1 结果转 decision，并收掉已入队的 recover 项', async () => {
    await settledThenInterrupted({ status: 'completed', summary: '第 1 轮已完成' })
    // 模拟 F4 之前就已入队的 recover（绕过 sync 直接进 worker 的路径）。
    await store.update((state) => {
      state.obligations!.push({
        id: 'stale-recover', ticketId, nodeId: 'dev', kind: 'recover', dedupeKey: `recover:${ticketId}:dev:2:x:stopped`,
        reason: '当前子代理已停止且没有回写结果', state: 'pending', engineVersion: 1, attempts: 0, availableAt: 0, createdAt: 0, updatedAt: 0,
      } as never)
    })
    await service.syncWorkObligations({ now: Date.now(), isRunning: () => false })
    expect(await active('recover')).toHaveLength(0)
    expect((await obligationsFor()).find((o) => o.id === 'stale-recover')?.state).toBe('done')
    // L1：收掉的 recover 项带 closedReason，审计能看出为何结束。
    expect((await obligationsFor()).find((o) => o.id === 'stale-recover')?.closedReason).toBe('superseded')
    const earlierKeys = (await obligationsFor()).filter((o) => o.dedupeKey.includes(":dev:1:")).map((o) => o.dedupeKey)
    // L2：r1 结算时入队的待办已不在（模拟被消费）→ 以更早轮次重新入队时文案带实际轮次号，不写「当前轮」。
    await store.update((state) => {
      state.obligations = state.obligations!.filter((o) => !earlierKeys.includes(o.dedupeKey))
    })
    await service.syncWorkObligations({ now: Date.now(), isRunning: () => false })
    // #112 R1-5：r1 回写 completed（无 verdict）按路线唯一去向自动推进，不再落 writeback 决策。
    const advance = (await active('advance')).find((o) => o.dedupeKey.includes(':dev:1:'))
    expect(advance).toBeTruthy()
    // main 的待办已在 r1 结算时入队（同一 kind 只留一条活跃项），不会因为 r2 中断再补一条，更不会变成 recover。
    expect((await active('advance')).map((o) => o.dedupeKey).some((k) => k.includes(':dev:1:'))).toBe(true)
    const activities = (await service.snapshot()).state.activities.filter((a) => a.ticketId === ticketId && a.actor === 'host' && a.type === 'comment')
    expect(activities.some((a) => a.round === 2 && a.text.includes('第 2 轮无结果，但第 1 轮已结算，不重派'))).toBe(true)
    // 重复 sync 不重复记活动。
    await service.syncWorkObligations({ now: Date.now(), isRunning: () => false })
    expect((await service.snapshot()).state.activities.filter((a) => a.ticketId === ticketId && a.text.includes('不重派')).length).toBe(1)
  })

  it('r1 结算为 failed → 不自动重试，转 decision', async () => {
    await settledThenInterrupted({ status: 'failed', summary: '第 1 轮失败' })
    await service.syncWorkObligations({ now: Date.now(), isRunning: () => false })
    expect(await active('recover')).toHaveLength(0)
    expect((await active('decision')).map((o) => o.dedupeKey).some((k) => k.endsWith(':failed'))).toBe(true)
  })

  it('反例：该节点本次进入内没有任何已结算轮次 → #112 R4 自动结算后重新 dispatch', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'round1-child-0001')
    await service.markNodeInterrupted(ticketId, 'dev', { reason: 'mid_turn', now: Date.now(), autoResume: false })
    await service.syncWorkObligations({ now: Date.now(), isRunning: () => false })
    // #112 R4：interrupted 轮次会话不存活且无结果 → 自动结算 superseded，然后按 R1 无轮次重新 dispatch。
    expect(await active('recover')).toHaveLength(0)
    expect(await active('dispatch')).toHaveLength(1)
    expect((await service.snapshot()).state.activities.filter((a) => a.ticketId === ticketId && a.text.includes('不重派'))).toHaveLength(0)
  })

  it('反例：更早轮次属于上一次进入（之后节点被重新进入）→ 不算，仍 dispatch', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(ticketId, 'dev', 'round1-child-0001')
    const r1Started = (await currentRef()).startedAt
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '上一轮' }, { source: 'node', actorSessionId: 'round1-child-0001' })
    const reenterAt = Date.now() + 1
    await sleep(5)
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001', force: true })
    await service.bindNodeChild(ticketId, 'dev', 'round2-child-0002')
    expect(reenterAt).toBeGreaterThan(r1Started)
    expect((await currentRef()).startedAt).toBeGreaterThanOrEqual(reenterAt)
    await store.update((state) => {
      state.activities.push({ id: 'reenter', ticketId, type: 'transition', from: 'ship', to: 'dev', actor: 'main', text: '重新进入', at: reenterAt })
    })
    await service.markNodeInterrupted(ticketId, 'dev', { reason: 'mid_turn', now: Date.now(), autoResume: false })
    await service.syncWorkObligations({ now: Date.now(), isRunning: () => false })
    expect(await active('recover')).toHaveLength(0)
    expect(await active('dispatch')).toHaveLength(1)
  })

  it('worker：已入队的 recover 项不启动子代理；反例（无更早结算）照常启动', async () => {
    const activations: unknown[] = []
    const subagents: SubagentsLike = {
      listDescendants: async () => [],
      startActivation: async (spec) => {
        activations.push(spec)
        return { childId: `child-${activations.length}`, name: spec.name ?? 'x', messageId: 'm', result: Promise.resolve({}), dispose: async () => undefined }
      },
    }
    const now = () => Date.now()
    const makeWorker = () =>
      createWorkObligationWorker({
        service,
        getAgents: () => ({ get: (id: string) => ({ id, status: 'idle' as const, steer() {}, followup() {} }) }),
        getSessionController: () => ({ resolveAgent: async () => ({ agent: { id: 'main-session-0001', status: 'idle' as const, steer() {}, followup() {} } }) }) as never,
        getSubagents: () => subagents,
        now,
        bootAfterMs: null,
        intervalMs: null,
        log: () => undefined,
        warn: () => undefined,
      })
    await settledThenInterrupted({ status: 'completed', summary: '第 1 轮已完成' })
    await store.update((state) => {
      state.obligations!.push({
        id: 'stale-recover', ticketId, nodeId: 'dev', kind: 'recover', dedupeKey: `recover:${ticketId}:dev:2:x:stopped`,
        reason: '当前子代理已停止且没有回写结果', state: 'pending', engineVersion: 1, attempts: 0, availableAt: 0, createdAt: 0, updatedAt: 0,
      } as never)
    })
    const w = makeWorker()
    for (let i = 0; i < 3; i++) await w.runOnce(1)
    expect(activations).toHaveLength(0)
    expect((await obligationsFor()).find((o) => o.id === 'stale-recover')?.state).toBe('done')
    // 显式 force 重派不受影响（AC-7）：main 仍能开第 3 轮。
    const r3 = await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-session-0001', force: true })
    expect((await currentRef()).round).toBe(3)
    expect(r3.agentName).toBeTruthy()

    // 反例：另一张票，第 1 轮直接中断、没有任何结算 → worker 照常重派。
    const t2 = (await service.createTicket({ projectId, title: '无结果票' })).id
    await service.dispatch({ ticketId: t2, nodeId: 'dev', orchestratorSessionId: 'main-session-0001' })
    await service.bindNodeChild(t2, 'dev', 't2-child')
    await service.markNodeInterrupted(t2, 'dev', { reason: 'mid_turn', now: Date.now(), autoResume: false })
    for (let i = 0; i < 3; i++) await w.runOnce(1)
    expect(activations.length).toBeGreaterThanOrEqual(1)
  })
})
