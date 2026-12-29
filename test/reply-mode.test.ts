// 任务详情回复 + 执行期自动调起 plan / 目标模式。
// 平台服务全部用假实现：不碰真机、不起真进程，断言的是「走哪条通道、投递方式、写了什么活动」。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { ServiceError, WorkbenchService } from '../src/domain/service'
import { applySessionMode, goalObjective, readSessionMode, sendSessionReply } from '../src/host/agent-session'
import { applyModeToTicket, modeStatus, replyToTicket, setModeAndApply, syncTicketModes } from '../src/host/ticket-session'
import type { AgentLike, AgentsLike, CommandResultLike, CommandsLike, GoalViewLike, GoalsLike, SessionControllerLike, SubagentsLike } from '../src/host/platform-services'
import type { HostLike } from '../src/host/platform-services'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-reply',
  name: 'reply flow',
  version: '1',
  steps: [
    { id: 'spec', title: '需求', assigneeRole: 'product_manager', action: '写 PRD' },
    { id: 'impl', title: '实现', assigneeRole: 'developer', action: '写代码' },
  ],
  edges: [{ from: 'spec', to: 'impl', label: 'PRD 完成', rules: 'PRD 完整' }],
}

function fakeAgent(id: string, status: 'idle' | 'running'): AgentLike & { steers: string[]; followups: string[] } {
  return {
    id,
    status,
    steers: [],
    followups: [],
    steer(message) {
      this.steers.push(message.content[0]?.text ?? '')
    },
    followup(message) {
      this.followups.push(message.content[0]?.text ?? '')
    },
  }
}

function fakeAgents(map: Record<string, AgentLike>): AgentsLike & { get(id: string): AgentLike | undefined } {
  return { get: (id: string) => map[id] }
}

class FakeGoals implements GoalsLike {
  current?: GoalViewLike
  calls: string[] = []
  get(): GoalViewLike | undefined {
    return this.current
  }
  create(_agent: AgentLike, request: { objective: string; maxGoalRounds?: number }): GoalViewLike {
    this.calls.push('create')
    this.current = { id: 'g1', revision: 1, objective: request.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: request.maxGoalRounds ?? 8, activation: 'armed' }
    return this.current
  }
  edit(_agent: AgentLike, ref: { id: string; revision: number }, request: { objective?: string; maxGoalRounds?: number }): GoalViewLike {
    this.calls.push('edit')
    if (!this.current || this.current.revision !== ref.revision) throw new Error('GOAL_STALE_REVISION')
    this.current = { ...this.current, revision: ref.revision + 1, ...(request.objective ? { objective: request.objective } : {}), ...(request.maxGoalRounds ? { maxGoalRounds: request.maxGoalRounds } : {}) }
    return this.current
  }
  pause(_agent: AgentLike, ref: { id: string; revision: number }): GoalViewLike {
    this.calls.push('pause')
    if (!this.current || this.current.revision !== ref.revision) throw new Error('GOAL_STALE_REVISION')
    this.current = { ...this.current, revision: ref.revision + 1, phase: 'paused', activation: 'disarmed' }
    return this.current
  }
  resume(_agent: AgentLike, ref: { id: string; revision: number }): GoalViewLike {
    this.calls.push('resume')
    if (!this.current || this.current.revision !== ref.revision) throw new Error('GOAL_STALE_REVISION')
    if (this.current.roundsStarted >= this.current.maxGoalRounds) throw new Error('GOAL_INVALID_TRANSITION: 额度用完')
    this.current = { ...this.current, revision: ref.revision + 1, phase: 'active', activation: 'armed' }
    return this.current
  }
  clear(_agent: AgentLike, ref: { id: string; revision: number }): unknown {
    this.calls.push('clear')
    if (!this.current || this.current.revision !== ref.revision) throw new Error('GOAL_STALE_REVISION')
    this.current = undefined
    return { id: ref.id, revision: ref.revision + 1 }
  }
}

class FakeCommands implements CommandsLike {
  lines: string[] = []
  outcome: CommandResultLike | undefined = { commandId: 'c1', result: { kind: 'success', text: 'Plan mode on.' } }
  async execute(_agent: AgentLike, line: string): Promise<CommandResultLike | undefined> {
    this.lines.push(line)
    return this.outcome
  }
}

describe('agent-session：回复投递', () => {
  it('跨设备命令重放时复用同一个平台 requestId', async () => {
    const requestIds: string[] = []
    const sessionController: SessionControllerLike = {
      prompt: async (request) => {
        requestIds.push(request.requestId)
        return { accepted: true }
      },
    }
    await sendSessionReply({
      sessionId: 'main-1',
      kind: 'ticket',
      text: '继续',
      services: { sessionController },
      requestId: 'remote-command-1',
    })
    await sendSessionReply({
      sessionId: 'main-1',
      kind: 'ticket',
      text: '继续',
      services: { sessionController },
      requestId: 'remote-command-1',
    })
    expect(requestIds).toEqual(['remote-command-1', 'remote-command-1'])
  })

  it('节点子代理走 subagents.prompt，运行中 steer、空闲 queue', async () => {
    const prompts: Array<{ childSessionId: string; delivery: string; text: string }> = []
    const subagents: SubagentsLike = {
      prompt: async (request) => {
        prompts.push({ childSessionId: request.childSessionId, delivery: request.delivery, text: request.content[0]?.text ?? '' })
        return { messageId: 'm1' }
      },
    }
    const running = fakeAgent('child-1', 'running')
    const r1 = await sendSessionReply({ sessionId: 'child-1', kind: 'node', text: '先别改接口', services: { subagents, agents: fakeAgents({ 'child-1': running }) } })
    expect(r1).toMatchObject({ via: 'subagents', method: 'steer', messageId: 'm1' })
    const idle = fakeAgent('child-1', 'idle')
    const r2 = await sendSessionReply({ sessionId: 'child-1', kind: 'node', text: '继续', services: { subagents, agents: fakeAgents({ 'child-1': idle }) } })
    expect(r2.method).toBe('queue')
    expect(prompts).toEqual([
      { childSessionId: 'child-1', delivery: 'steer', text: '先别改接口' },
      { childSessionId: 'child-1', delivery: 'queue', text: '继续' },
    ])
  })

  it('subagents.prompt 失败（一次性子代理）但会话还常驻：退到 agent.steer', async () => {
    const subagents: SubagentsLike = {
      prompt: async () => {
        throw new Error('subagent/not-resumable')
      },
    }
    const agent = fakeAgent('child-1', 'running')
    const r = await sendSessionReply({ sessionId: 'child-1', kind: 'node', text: '改一下', services: { subagents, agents: fakeAgents({ 'child-1': agent }) } })
    expect(r.via).toBe('agents')
    expect(agent.steers).toEqual(['改一下'])
  })

  it('子代理不常驻且没有投递通道：agent_not_live', async () => {
    await expect(sendSessionReply({ sessionId: 'child-1', kind: 'node', text: '在吗', services: {} })).rejects.toMatchObject({ code: 'agent_not_live' })
  })

  it('任务会话走 sessionController.prompt（会话不常驻也能投）', async () => {
    const sent: Array<{ sessionId: string; mode: string; text: string }> = []
    const signals: unknown[] = []
    const sessionController: SessionControllerLike = {
      prompt: async (request, signal) => {
        sent.push({ sessionId: request.sessionId, mode: request.mode, text: request.content[0]?.text ?? '' })
        signals.push(signal)
        return { accepted: true }
      },
    }
    const r = await sendSessionReply({ sessionId: 'main-1', kind: 'ticket', text: '先做登录', services: { sessionController } })
    expect(r).toMatchObject({ via: 'sessionController', method: 'queue' })
    expect(sent).toEqual([{ sessionId: 'main-1', mode: 'queue', text: '先做登录' }])
    // 宿主面第二个参数是 AbortSignal（source 由平台自己按 requestId 构造）。
    expect(typeof (signals[0] as AbortSignal).throwIfAborted).toBe('function')
  })

  it('sessionController 抛错：会话常驻就退到 agent 句柄，不常驻就如实报错', async () => {
    const logs: string[] = []
    const sessionController: SessionControllerLike = {
      prompt: async () => {
        throw new Error('session "child-1" is owned by subagent routing')
      },
    }
    const live = fakeAgent('main-1', 'running')
    const r = await sendSessionReply({ sessionId: 'main-1', kind: 'ticket', text: 'A', services: { sessionController, agents: fakeAgents({ 'main-1': live }), log: (m) => logs.push(m) } })
    expect(r.via).toBe('agents')
    expect(live.steers).toEqual(['A'])
    expect(logs.join('\n')).toContain('会话通道投递失败')
    await expect(sendSessionReply({ sessionId: 'main-1', kind: 'ticket', text: 'A', services: { sessionController } })).rejects.toMatchObject({ code: 'delivery_failed' })
  })

  it('没有 sessionController 时退到 agent 句柄：运行中 steer、空闲 followup', async () => {
    const running = fakeAgent('main-1', 'running')
    await sendSessionReply({ sessionId: 'main-1', kind: 'ticket', text: 'A', services: { agents: fakeAgents({ 'main-1': running }) } })
    expect(running.steers).toEqual(['A'])
    const idle = fakeAgent('main-1', 'idle')
    await sendSessionReply({ sessionId: 'main-1', kind: 'ticket', text: 'B', services: { agents: fakeAgents({ 'main-1': idle }) } })
    expect(idle.followups).toEqual(['B'])
  })

  it('空回复直接拒绝', async () => {
    await expect(sendSessionReply({ sessionId: 'main-1', kind: 'ticket', text: '   ', services: {} })).rejects.toMatchObject({ code: 'empty_reply' })
  })
})

describe('agent-session：执行模式', () => {
  const agent = fakeAgent('child-1', 'running')

  it('plan：走 /plan 命令；命令不存在或报错都算失败', async () => {
    const commands = new FakeCommands()
    const ok = await applySessionMode({ agent, mode: 'plan', objective: 'x', services: { commands } })
    expect(ok).toMatchObject({ mode: 'plan', ok: true })
    expect(commands.lines).toEqual(['/plan'])
    commands.outcome = undefined
    expect(await applySessionMode({ agent, mode: 'plan', objective: 'x', services: { commands } })).toMatchObject({ ok: false, result: 'plan_unavailable' })
    commands.outcome = { commandId: 'c2', result: { kind: 'error', text: '评审通道不可用' } }
    expect(await applySessionMode({ agent, mode: 'plan', objective: 'x', services: { commands } })).toMatchObject({ ok: false, result: 'plan_rejected', error: '评审通道不可用' })
    expect(await applySessionMode({ agent, mode: 'plan', objective: 'x', services: {} })).toMatchObject({ ok: false, result: 'plan_unavailable' })
  })

  it('goal：没有就 create；同目标暂停 / 阻塞就 resume；额度用完先抬上限', async () => {
    const goals = new FakeGoals()
    const first = await applySessionMode({ agent, mode: 'goal', objective: '做完登录页', services: { goals } })
    expect(first).toMatchObject({ ok: true, result: 'created:1' })
    // 已 active + armed：幂等，不再动。
    expect((await applySessionMode({ agent, mode: 'goal', objective: '做完登录页', services: { goals } })).result).toBe('already:1')
    // 暂停后同目标：resume。
    goals.pause(agent, { id: 'g1', revision: 1 })
    expect((await applySessionMode({ agent, mode: 'goal', objective: '做完登录页', services: { goals } })).result).toBe('resumed:3')
    // 额度用完：先 edit 抬上限再 resume。
    goals.current = { ...goals.current!, roundsStarted: 8, maxGoalRounds: 8, phase: 'paused', activation: 'disarmed' }
    goals.calls = []
    const bumped = await applySessionMode({ agent, mode: 'goal', objective: '做完登录页', services: { goals } })
    expect(bumped.ok).toBe(true)
    expect(goals.calls).toEqual(['edit', 'resume'])
    expect(bumped.result.startsWith('edited+resumed')).toBe(true)
  })

  it('goal：目标变了先 clear 再 create；已完成的直接替换', async () => {
    const goals = new FakeGoals()
    await applySessionMode({ agent, mode: 'goal', objective: '旧目标', services: { goals } })
    goals.calls = []
    const replaced = await applySessionMode({ agent, mode: 'goal', objective: '新目标', services: { goals } })
    expect(replaced.ok).toBe(true)
    expect(goals.calls).toEqual(['clear', 'create'])
    expect(goals.current?.objective).toBe('新目标')
    goals.current = { ...goals.current!, phase: 'complete', activation: 'disarmed' }
    goals.calls = []
    await applySessionMode({ agent, mode: 'goal', objective: '再一个', services: { goals } })
    expect(goals.calls).toEqual(['create'])
  })

  it('goal：宿主没有 goals 或目标为空都算失败', async () => {
    expect(await applySessionMode({ agent, mode: 'goal', objective: 'x', services: {} })).toMatchObject({ ok: false, result: 'goal_unavailable' })
    expect(await applySessionMode({ agent, mode: 'goal', objective: '  ', services: { goals: new FakeGoals() } })).toMatchObject({ ok: false, result: 'goal_invalid_objective' })
  })

  it('default：/plan off + 暂停还在跑的目标', async () => {
    const commands = new FakeCommands()
    const goals = new FakeGoals()
    await applySessionMode({ agent, mode: 'goal', objective: '做完登录页', services: { goals } })
    const off = await applySessionMode({ agent, mode: 'default', objective: '', services: { commands, goals } })
    expect(off).toMatchObject({ ok: true, result: 'plan-off+goal-paused' })
    expect(commands.lines).toEqual(['/plan off'])
    expect(goals.current?.phase).toBe('paused')
  })

  it('互斥：goal 先关掉 plan，plan 暂停还在跑的目标', async () => {
    const commands = new FakeCommands()
    const goals = new FakeGoals()
    const toGoal = await applySessionMode({ agent, mode: 'goal', objective: '做完登录页', services: { commands, goals } })
    expect(commands.lines).toEqual(['/plan off'])
    expect(toGoal).toMatchObject({ ok: true, result: 'plan-off+created:1' })
    const toPlan = await applySessionMode({ agent, mode: 'plan', objective: 'x', services: { commands, goals } })
    expect(commands.lines).toEqual(['/plan off', '/plan'])
    expect(toPlan.ok).toBe(true)
    expect(toPlan.result).toContain('goal-paused')
    expect(goals.current?.phase).toBe('paused')
    // 目标已经不在跑：再切 plan 不重复暂停。
    const again = await applySessionMode({ agent, mode: 'plan', objective: 'x', services: { commands, goals } })
    expect(again.result).not.toContain('goal-paused')
  })

  it('互斥：宿主没有 commands 时 goal 结果不被污染；/plan off 报错时不 arm 目标', async () => {
    const goals = new FakeGoals()
    expect((await applySessionMode({ agent, mode: 'goal', objective: 'x', services: { goals } })).result).toBe('created:1')
    const commands = new FakeCommands()
    commands.outcome = { commandId: 'c9', result: { kind: 'error', text: '评审通道不可用' } }
    const rejected = await applySessionMode({ agent, mode: 'goal', objective: 'y', services: { commands, goals } })
    expect(rejected).toMatchObject({ ok: false, result: 'plan_rejected', error: '评审通道不可用' })
    expect(goals.calls).toEqual(['create'])
  })

  it('互斥：plan 调起失败时不动目标', async () => {
    const commands = new FakeCommands()
    commands.outcome = undefined
    const goals = new FakeGoals()
    await applySessionMode({ agent, mode: 'goal', objective: 'x', services: { goals } })
    const failed = await applySessionMode({ agent, mode: 'plan', objective: 'x', services: { commands, goals } })
    expect(failed).toMatchObject({ ok: false, result: 'plan_unavailable' })
    expect(goals.current?.phase).toBe('active')
  })

  it('读状态：plan 读会话日志最后一次 plan/mode，goal 读 ctx.goals', async () => {
    const goals = new FakeGoals()
    await applySessionMode({ agent, mode: 'goal', objective: '做完登录页', services: { goals } })
    const state = await readSessionMode({
      sessionId: 'child-1',
      agent,
      goals,
      readSession: async () => ({ events: [{ type: 'plan/mode', data: { active: true } }, { type: 'plan/mode', data: { active: false } }] }),
    })
    expect(state.plan).toEqual({ active: false })
    expect(state.goal?.objective).toBe('做完登录页')
    const broken = await readSessionMode({
      sessionId: 'child-1',
      readSession: async () => {
        throw new Error('读不到')
      },
    })
    expect(broken).toMatchObject({ live: false, plan: null, goal: null })
  })
})

describe('ticket-session：任务级回复与模式', () => {
  let root: string
  let service: WorkbenchService
  let ticketId: string
  let agents: Record<string, AgentLike>
  let goals: FakeGoals
  let commands: FakeCommands
  let prompts: Array<{ childSessionId: string; delivery: string; text: string }>
  let ctx: HostLike

  const deps = () => ({ service, ctx })

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-reply-'))
    service = new WorkbenchService(createStore(root))
    await service.importWorkflow(flow)
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-reply' })
    await service.setMainSession(project.id, 'main-1', { hostAuthorized: true })
    const ticket = await service.createTicket({ projectId: project.id, title: '登录页', description: '要能扫码登录' })
    ticketId = ticket.id
    await service.dispatch({ ticketId, nodeId: 'spec', orchestratorSessionId: 'main-1' })
    agents = {}
    goals = new FakeGoals()
    commands = new FakeCommands()
    prompts = []
    const services: Record<string, unknown> = {
      agents: fakeAgents(agents),
      goals,
      commands,
      sessionController: {
        prompt: async () => ({ accepted: true }),
      } satisfies SessionControllerLike,
      subagents: {
        prompt: async (request) => {
          prompts.push({ childSessionId: request.childSessionId, delivery: request.delivery, text: request.content[0]?.text ?? '' })
          return { messageId: 'm1' }
        },
        listChildren: async () => [{ id: 'uuid-spec', label: '需求节点子代理' }],
      } satisfies SubagentsLike,
      sessionQuery: {
        readSurface: async () => ({}),
        // 短名 cr-node 只在父会话原始日志的 subagent/catalog 事件里（真机事实）。
        readSession: async () => ({
          events: [
            { type: 'subagent/catalog', data: { childId: 'uuid-spec', label: '需求节点子代理', name: 'cr-node' } },
            { type: 'plan/mode', data: { active: true } },
          ],
        }),
      },
    }
    ctx = { get: (name: string) => services[name] }
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('回复任务会话：写一条 reply 活动，投到编排会话', async () => {
    const r = await replyToTicket(deps(), { ticketId, text: '先做扫码', target: 'ticket' })
    expect(r).toMatchObject({ sessionId: 'main-1', via: 'sessionController', method: 'queue' })
    const { state } = await service.read()
    const activity = state.activities.filter((a) => a.ticketId === ticketId && a.type === 'reply').at(-1)
    expect(activity?.text).toContain('回复 → main（任务会话）')
    expect(activity?.text).toContain('先做扫码')
  })

  it('同一条跨设备命令重放时只记一条 reply 活动，并保留来源设备', async () => {
    const first = await service.recordReply(ticketId, {
      text: '补测试',
      sessionId: 'main-1',
      target: 'ticket',
      method: 'steer',
      commandId: 'remote-command-1',
      actorDeviceId: 'device-b',
      actorDeviceName: 'Windows',
    })
    const second = await service.recordReply(ticketId, {
      text: '补测试',
      sessionId: 'main-1',
      target: 'ticket',
      method: 'steer',
      commandId: 'remote-command-1',
      actorDeviceId: 'device-b',
      actorDeviceName: 'Windows',
    })
    expect(second.id).toBe(first.id)
    const { state } = await service.read()
    const replies = state.activities.filter((activity) => activity.replyCommandId === 'remote-command-1')
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({
      actorDeviceId: 'device-b',
      actorDeviceName: 'Windows',
      deliveryMethod: 'steer',
    })
  })

  it('回复节点：优先直投仍在运行的子代理，带上节点 / 轮次上下文', async () => {
    await service.bindNodeChild(ticketId, 'spec', 'cr-node')
    agents['uuid-spec'] = fakeAgent('uuid-spec', 'running')
    const r = await replyToTicket(deps(), { ticketId, text: 'PRD 里加上验证码', target: 'node', nodeId: 'spec', round: 1 })
    expect(r.sessionId).toBe('cr-node')
    expect(r.via).toBe('subagents')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.text).toContain('PRD 里加上验证码')
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === ticketId)?.nodeSessions?.spec?.sessionId).toBe('cr-node')
    // 直投子代理时不能挂 pendingMainReply，否则 session-events 会把子代理的下一轮误当 main 回复。
    expect(state.tickets.find((t) => t.id === ticketId)?.pendingMainReply).toBeUndefined()
    const activity = state.activities.filter((a) => a.ticketId === ticketId && a.type === 'reply').at(-1)
    expect(activity?.text).toContain('子代理（节点「spec」 第 1 轮）')
  })

  it('没有会话 / 没有编排会话 / 空回复都给出明确错误', async () => {
    const freshProject = await service.createProject({ name: 'P2', defaultWorkflowId: 't-reply' })
    const fresh = await service.createTicket({ projectId: freshProject.id, title: '新票' })
    await expect(replyToTicket(deps(), { ticketId: fresh.id, text: 'x', target: 'ticket' })).rejects.toMatchObject({ code: 'no_orchestrator' })
    await expect(replyToTicket(deps(), { ticketId, text: '  ', target: 'ticket' })).rejects.toBeInstanceOf(ServiceError)
  })

  it('回复只投给创建这张票的 main，不退到项目当前 main', async () => {
    const { state } = await service.read()
    const project = state.projects[0]!
    await service.setMainSession(project.id, 'main-2', { hostAuthorized: true })
    agents['main-2'] = fakeAgent('main-2', 'running')
    const r = await replyToTicket(deps(), { ticketId, text: '换人了', target: 'ticket' })
    expect(r.sessionId).toBe('main-1')
  })

  it('派发会改编排会话，但不会改掉创建会话', async () => {
    // #23 r6：dispatch 只接受属于本票项目的 orchestratorSessionId——main-9 绑了本项目的另一张票。
    const project = (await service.read()).state.projects[0]!
    const other = await service.createTicket({ projectId: project.id, title: 'main-9 的票' })
    await service.bindSession(other.id, 'main-9', { hostAuthorized: true })
    await service.dispatch({ ticketId, nodeId: 'spec', orchestratorSessionId: 'main-9', force: true })
    const { state } = await service.read()
    const ticket = state.tickets.find((t) => t.id === ticketId)!
    expect(ticket.sessionId).toBe('main-9')
    expect(ticket.creatorSessionId).toBe('main-1')
    const r = await replyToTicket(deps(), { ticketId, text: '还是发给创建者', target: 'ticket' })
    expect(r.sessionId).toBe('main-1')
  })

  it('建票时用调用方会话作为创建者，而不是项目当前 main', async () => {
    const { state } = await service.read()
    const project = state.projects[0]!
    await service.setMainSession(project.id, 'main-2', { hostAuthorized: true })
    const created = await service.createTicket({ projectId: project.id, title: '工具建的票', creatorSessionId: 'main-1' })
    expect(created.creatorSessionId).toBe('main-1')
    const r = await replyToTicket(deps(), { ticketId: created.id, text: '发给创建者', target: 'ticket' })
    expect(r.sessionId).toBe('main-1')
  })

  it('PTC 模式（exec.agent 为空）建票与派发：通过 agents.currentInitiator() 拿到真实调用方会话，不被 project.mainSessionId 污染', async () => {
    const p2 = await service.createProject({ name: 'P-PTC', defaultWorkflowId: 't-reply' })
    // 模拟面板当前停在另一个无关会话（如安装插件会话），把 project.mainSessionId 顶成了 main-other
    await service.setMainSession(p2.id, 'main-other', { hostAuthorized: true })
    // #23 阻断-1 后 create_ticket 校验调用方归属：给 main-real-creator 种一张它建的票，
    // 让它成为 p2 的「绑定了该项目票的编排会话」——项目 main 仍是无关的 main-other，本用例的测试点不变。
    await service.createTicket({ projectId: p2.id, title: 'PTC 归属种子票', creatorSessionId: 'main-real-creator' })
    const reg = new Map<string, { execute(args: any, exec: any): Promise<any> }>()
    const ptcHost = {
      get(name: string) {
        if (name === 'agents') {
          return {
            get: () => undefined,
            currentInitiator: () => ({ id: 'main-real-creator', status: 'running', steer() {}, followup() {} }),
          }
        }
        return undefined
      },
    }
    registerAlflowTools(
      { register: (d: any) => reg.set(d.name, d), guard: () => () => undefined },
      service,
      new Set(['main-other', 'main-real-creator']),
      ptcHost,
    )
    const ptcExec = { parent: { tool: 'run_code' }, signal: new AbortController().signal }
    const created = await reg.get('alflow_create_ticket')!.execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: p2.id, title: 'PTC 建票' }, ptcExec)
    expect(created.ok).toBe(true)
    expect(created.ticket.creatorSessionId).toBe('main-real-creator')
    expect(created.ticket.sessionId).toBe('main-real-creator')

    const dispatched = await reg.get('alflow_dispatch')!.execute({ ticketId: created.ticket.id, nodeId: 'spec' }, ptcExec)
    expect(dispatched.ok).toBe(true)
    expect(dispatched.ticket.sessionId).toBe('main-real-creator')

    const r = await replyToTicket(deps(), { ticketId: created.ticket.id, text: 'PTC 回复验证', target: 'ticket' })
    expect(r.sessionId).toBe('main-real-creator')
  })

  it('启动修复给老票补创建者；详情也可以手动绑定', async () => {
    const p2 = await service.createProject({ name: 'P3', defaultWorkflowId: 't-reply' })
    const old = await service.createTicket({ projectId: p2.id, title: '老票' })
    await service.bindSession(old.id, 'main-7', { hostAuthorized: true })
    const repaired = await service.repairLegacyRounds()
    expect(repaired.creators).toBeGreaterThanOrEqual(1)
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === old.id)?.creatorSessionId).toBe('main-7')
    const bound = await service.bindCreator(ticketId, 'main-3')
    expect(bound.creatorSessionId).toBe('main-3')
    const boundActs = (await service.read()).state.activities.filter((a) => a.ticketId === ticketId && a.type === 'comment')
    expect(boundActs.at(-1)?.text).toBe('绑定创建者 main：main-3')
  })

  it('设置执行模式：只应用到还在跑的节点会话，已结束的会话不动', async () => {
    await service.bindNodeChild(ticketId, 'spec', 'uuid-spec')
    agents['uuid-spec'] = fakeAgent('uuid-spec', 'running')
    const r = await setModeAndApply(deps(), { ticketId, mode: 'plan' })
    expect(r.ticket.execMode).toBe('plan')
    expect(r.applied).toHaveLength(1)
    expect(r.applied[0]).toMatchObject({ sessionId: 'uuid-spec', nodeId: 'spec' })
    expect(r.applied[0]?.application.ok).toBe(true)
    expect(commands.lines).toEqual(['/plan'])
    const { state } = await service.read()
    const ticket = state.tickets.find((t) => t.id === ticketId)!
    expect(ticket.modeApplied?.['uuid-spec']?.mode).toBe('plan')
    expect(state.activities.some((a) => a.type === 'mode' && a.text.includes('Plan 模式'))).toBe(true)
    // 已结束的一轮不再应用。
    await service.recordNodeSession(ticketId, 'impl', { agentName: 't-impl-1', sessionId: 'uuid-impl', round: 1, finishedAt: Date.now() })
    expect(await applyModeToTicket(deps(), { ticketId })).toEqual([])
  })

  it('目标模式：应用 Agent 明确给出的 objective，不再套标题模板', async () => {
    await service.bindNodeChild(ticketId, 'spec', 'uuid-spec')
    agents['uuid-spec'] = fakeAgent('uuid-spec', 'idle')
    await setModeAndApply(deps(), { ticketId, mode: 'goal', objective: '把登录页做到可验收' })
    expect(goals.current?.objective).toBe('把登录页做到可验收')
  })

  it('手动「立即应用」时会话不在跑：如实记一条失败', async () => {
    await service.bindNodeChild(ticketId, 'spec', 'uuid-spec')
    const applied = await applyModeToTicket(deps(), { ticketId, force: true })
    expect(applied[0]?.application).toMatchObject({ ok: false, result: 'agent_not_live' })
  })

  it('自动巡检幂等：第二次不再重复应用；不在跑的会话跳过；没设模式的票不碰', async () => {
    await service.bindNodeChild(ticketId, 'spec', 'uuid-spec')
    agents['uuid-spec'] = fakeAgent('uuid-spec', 'running')
    await service.setTicketMode(ticketId, 'plan')
    expect(await syncTicketModes(deps())).toHaveLength(1)
    expect(commands.lines).toEqual(['/plan'])
    expect(await syncTicketModes(deps())).toEqual([])
    expect(commands.lines).toEqual(['/plan'])
    // 会话不在跑：不应用、不记活动。
    delete agents['uuid-spec']
    const before = (await service.read()).state.activities.length
    expect(await syncTicketModes(deps())).toEqual([])
    expect((await service.read()).state.activities.length).toBe(before)
  })

  it('modeStatus：各会话的 plan / goal 实际状态 + 已应用记录', async () => {
    await service.bindNodeChild(ticketId, 'spec', 'uuid-spec')
    agents['uuid-spec'] = fakeAgent('uuid-spec', 'running')
    await setModeAndApply(deps(), { ticketId, mode: 'goal', objective: '把登录页做到可验收' })
    const status = await modeStatus(deps(), { ticketId })
    expect(status.execMode).toBe('goal')
    const node = status.sessions.find((s) => s.nodeId === 'spec')!
    expect(node).toMatchObject({ sessionId: 'uuid-spec', live: true, status: 'running' })
    expect(node.plan).toEqual({ active: true })
    expect(node.goal?.objective).toContain('登录页')
    expect(node.applied?.ok).toBe(true)
    expect(status.sessions.some((s) => s.label === '任务会话')).toBe(true)
  })

  it('service：非法模式 422；同模式不写活动；回复正文为空 422', async () => {
    await expect(service.setTicketMode(ticketId, 'weird' as 'plan')).rejects.toMatchObject({ code: 'invalid_mode' })
    await service.setTicketMode(ticketId, 'plan')
    const before = (await service.read()).state.activities.length
    await service.setTicketMode(ticketId, 'plan')
    expect((await service.read()).state.activities.length).toBe(before)
    await expect(service.recordReply(ticketId, { text: ' ', sessionId: 's', target: 'ticket', method: 'queue' })).rejects.toMatchObject({ code: 'empty_reply' })
    // 换模式会清掉已应用记录，方便重新应用。
    await service.recordModeApplied(ticketId, 'uuid-spec', { mode: 'plan', at: 1, ok: true, result: 'committed' })
    const cleared = await service.setTicketMode(ticketId, 'goal', 'main', '把登录页做到可验收')
    expect(cleared.modeApplied).toBeUndefined()
  })
})

describe('goalObjective', () => {
  it('Agent 没有显式目标时不从标题、描述或节点名生成默认目标', () => {
    const objective = goalObjective({
      title: '登录页',
      description: '实现登录页',
      workflowSteps: [{ id: 'dev', title: '前端开发' }],
    } as never)
    expect(objective).toBe('')
  })
  it('只返回 Agent 显式填写的目标', () => {
    expect(goalObjective({
      title: '登录页',
      description: '旧描述',
      workflowSteps: [],
      execObjective: '由 main 写明的最终交付目标',
    } as never)).toBe('由 main 写明的最终交付目标')
  })
})

describe('alflow_* 工具：回复任务与执行模式', () => {
  it('两个工具都注册了，只有 main 会话能调；非法模式直接拒绝', async () => {
    const root = await mkdtemp(join(tmpdir(), 'alflow-reply-tools-'))
    try {
      const service = new WorkbenchService(createStore(root))
      await service.importWorkflow(flow)
      const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-reply' })
      await service.setMainSession(project.id, 'main-1', { hostAuthorized: true })
      const ticket = await service.createTicket({ projectId: project.id, title: '登录页' })
      await service.dispatch({ ticketId: ticket.id, nodeId: 'spec', orchestratorSessionId: 'main-1' })

      const registered = new Map<string, { name: string; execute(args: Record<string, unknown>, exec: unknown): Promise<unknown> }>()
      let guardFn: ((execution: GuardExecution) => string | undefined) | undefined
      const tools: ToolRuntimeLike = {
        register: (definition: unknown) => {
          const tool = definition as { name: string; execute(args: Record<string, unknown>, exec: unknown): Promise<unknown> }
          registered.set(tool.name, tool)
          return undefined
        },
        guard: (guard) => {
          guardFn = guard
          return () => undefined
        },
      }
      const sent: string[] = []
      const services: Record<string, unknown> = {
        agents: fakeAgents({}),
        goals: new FakeGoals(),
        commands: new FakeCommands(),
        sessionController: {
          prompt: async (request: { content: Array<{ text: string }> }) => {
            sent.push(request.content[0]?.text ?? '')
            return { accepted: true }
          },
        },
      }
      registerAlflowTools(tools, service, new Set(['main-1']), { get: (name: string) => services[name] })

      expect(ALFLOW_TOOLS).toContain('alflow_reply_ticket')
      expect(ALFLOW_TOOLS).toContain('alflow_set_ticket_mode')
      expect(registered.has('alflow_reply_ticket')).toBe(true)
      expect(registered.has('alflow_set_ticket_mode')).toBe(true)
      expect(guardFn?.({ name: 'alflow_reply_ticket', agent: { sessionId: 'other' } })).toContain('main 会话')
      expect(guardFn?.({ name: 'alflow_set_ticket_mode', agent: { sessionId: 'main-1' } })).toBeUndefined()

      const exec = { agent: { sessionId: 'main-1' }, signal: new AbortController().signal }
      const reply = (await registered.get('alflow_reply_ticket')!.execute({ ticketId: ticket.id, text: '先做扫码' }, exec)) as { ok: boolean; via: string }
      expect(reply).toMatchObject({ ok: true, via: 'sessionController' })
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain('[AlFlow 用户回复]')
      expect(sent[0]).toContain('任务：#1「登录页」')
      expect(sent[0]).toContain('先做扫码')
      const created = (await registered.get('alflow_create_ticket')!.execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: project.id, title: '工具建的票' }, exec)) as {
        ok: boolean
        ticket?: { creatorSessionId?: string }
      }
      expect(created.ok).toBe(true)
      expect(created.ticket?.creatorSessionId).toBe('main-1')
      const bad = (await registered.get('alflow_set_ticket_mode')!.execute({ ticketId: ticket.id, mode: 'weird' }, exec)) as { ok: boolean; error: { code: string } }
      expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_mode' } })
      const good = (await registered.get('alflow_set_ticket_mode')!.execute({ ticketId: ticket.id, mode: 'plan' }, exec)) as { ok: boolean; execMode: string }
      expect(good).toMatchObject({ ok: true, execMode: 'plan' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
