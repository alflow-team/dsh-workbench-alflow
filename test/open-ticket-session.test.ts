// #163：alflow_open_ticket_session（#66 在 #142 owner 模型下重落）。
// 覆盖 PRD §7 B-10–B-12：目录 / 权限 / 幂等 / 新会话副作用 / 种子 / 失败路径 / 并发 / 自动化不改绑。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import {
  ALFLOW_TOOLS,
  HOST_CONFIRM_ONLY_TOOLS,
  OPEN_TO_ALL,
  isIntakeBlockedTool,
  registerAlflowTools,
  syncAutomationSessions,
  type GuardExecution,
  type ToolRuntimeLike,
} from '../src/tools'
import { openTicketSession, ticketSessionSeedText } from '../src/host/open-ticket-session'
import type { HostServices } from '../src/tools'
import type { SessionControllerLike } from '../src/host/platform-services'
import type { Project, Ticket, WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; description: string; execute(args: any, exec: any): Promise<any> }
type CreateRequest = NonNullable<Parameters<NonNullable<SessionControllerLike['create']>>[0]>
type PromptRequest = Parameters<NonNullable<SessionControllerLike['prompt']>>[0]

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(guard: (execution: GuardExecution) => string | undefined) {
    this.guardFn = guard
    return () => undefined
  }
}

interface ControllerFake extends SessionControllerLike {
  createCalls: CreateRequest[]
  promptCalls: PromptRequest[]
  renameCalls: Array<{ sessionId: string; title: string }>
  create: NonNullable<SessionControllerLike['create']>
  prompt: NonNullable<SessionControllerLike['prompt']>
  rename: NonNullable<SessionControllerLike['rename']>
  resolveAgent: NonNullable<SessionControllerLike['resolveAgent']>
}

function makeController(): ControllerFake {
  const createCalls: CreateRequest[] = []
  const promptCalls: PromptRequest[] = []
  const renameCalls: Array<{ sessionId: string; title: string }> = []
  let sequence = 0
  const prompt: NonNullable<SessionControllerLike['prompt']> = async (request) => {
    promptCalls.push(request)
    return { accepted: true }
  }
  const rename: NonNullable<SessionControllerLike['rename']> = async (request) => {
    renameCalls.push(request)
    return { ok: true }
  }
  const create: NonNullable<SessionControllerLike['create']> = async (request) => {
    createCalls.push(request)
    sequence += 1
    return { sessionId: `session-new-${String(sequence).padStart(8, '0')}` }
  }
  const resolveAgent: NonNullable<SessionControllerLike['resolveAgent']> = async () => ({ agent: {} as never })
  return {
    createCalls,
    promptCalls,
    renameCalls,
    create,
    prompt,
    rename,
    resolveAgent,
    list: async () => [],
  } as unknown as ControllerFake
}

const flow: WorkflowDef = {
  templateId: 't-66',
  name: 't66 flow',
  version: '1',
  steps: [
    { id: 'todo', title: '待办' },
    { id: 'dev', title: '后端开发' },
    { id: 'ship', title: '发布' },
  ],
  edges: [
    { from: 'todo', to: 'dev', rules: '开始' },
    { from: 'dev', to: 'ship', rules: '完成开发' },
  ],
}

const OWNER = 'session-99990001-0000-4000-8000-000000000066'
const AUTO = 'session-a1b2c3d4-0000-4000-8000-000000000066'
const AUTO2 = 'session-b2c3d4e5-0000-4000-8000-000000000066'
const OTHER = 'session-c3d4e5f6-0000-4000-8000-000000000066'
const short = (sessionId: string) => sessionId.replace(/^session-/, '').slice(0, 8)

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let otherProjectId: string
let tools: FakeTools
let catalog: Array<{ id: string; target?: { kind?: string; sessionId?: string } }>
let subagents: {
  startActivation: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  interrupt: ReturnType<typeof vi.fn>
  interruptByParent: ReturnType<typeof vi.fn>
  interruptByUser: ReturnType<typeof vi.fn>
}

const hostFor = (controller: SessionControllerLike | undefined): HostServices => ({
  get(name: string) {
    if (name === 'sessionController') return controller
    if (name === 'subagents') return subagents
    if (name === 'schedule') return { catalog: async () => catalog }
    if (name === 'agents') return { get: () => undefined, currentInitiator: () => undefined }
    return undefined
  },
})

function register(controller?: SessionControllerLike): FakeTools {
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(), hostFor(controller), {})
  return tools
}

const tool = (): AnyTool => {
  const found = tools.registered.get('alflow_open_ticket_session')
  if (!found) throw new Error('alflow_open_ticket_session 未注册')
  return found
}

const exec = (sessionId?: string, extra: Record<string, unknown> = {}) => ({
  agent: sessionId ? { sessionId } : undefined,
  signal: new AbortController().signal,
  ...extra,
})

async function readTicket(id: string): Promise<Ticket> {
  return (await service.snapshot()).state.tickets.find((item) => item.id === id)!
}

async function ownedTicket(title = '开独立会话', owner = OWNER): Promise<Ticket> {
  return service.createTicket({ projectId, title, creatorSessionId: owner, autoDispatch: false })
}

async function ownerlessTicket(title = '无主票'): Promise<Ticket> {
  return service.createTicket({ projectId, title })
}

async function setProject(patch: Partial<Project>): Promise<void> {
  await store.update((state) => {
    Object.assign(state.projects.find((item) => item.id === projectId)!, patch)
  })
}

async function patchTicket(id: string, patch: Partial<Ticket>): Promise<void> {
  await store.update((state) => {
    Object.assign(state.tickets.find((item) => item.id === id)!, patch)
  })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-open-ticket-session-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P-66', defaultWorkflowId: 't-66' })).id
  otherProjectId = (await service.createProject({ name: 'P-other', defaultWorkflowId: 't-66' })).id
  catalog = []
  subagents = {
    startActivation: vi.fn(),
    prompt: vi.fn(),
    interrupt: vi.fn(),
    interruptByParent: vi.fn(),
    interruptByUser: vi.fn(),
  }
  // 自动化身份只在测试用例需要时登记；默认先登记 AUTO 到本项目的 schedule。
  catalog = [{ id: 'sch-auto', target: { kind: 'new_once', sessionId: AUTO } }]
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

describe('A 目录与守卫（B-10）', () => {
  it('A1 目录：ALFLOW_TOOLS 含且仅一次；不在 OPEN_TO_ALL / HOST_CONFIRM_ONLY；在 INTAKE_BLOCKED；描述含 owner 语义', () => {
    expect(ALFLOW_TOOLS.filter((n) => n === 'alflow_open_ticket_session')).toHaveLength(1)
    expect(OPEN_TO_ALL.has('alflow_open_ticket_session')).toBe(false)
    expect(HOST_CONFIRM_ONLY_TOOLS.has('alflow_open_ticket_session')).toBe(false)
    expect(isIntakeBlockedTool('alflow_open_ticket_session')).toBe(true)
    register(makeController())
    const d = tool().description
    expect(d).toContain('owner')
    expect(d).toContain('不改绑')
    expect(d).toContain('自动化')
    expect(d).toContain('不抢') // 不抢已有用户 / 编排会话（描述字样）
  })

  it('A2 已登记的自动化会话 guard 放行本工具（allowlist 内）；普通会话 guard 也放行但由 handler 判权限', async () => {
    register(makeController())
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-auto', sessionId: AUTO })
    syncAutomationSessions(new Map(), (await service.snapshot()).state)
    expect(tools.guardFn!({ name: 'alflow_open_ticket_session', agent: { sessionId: AUTO } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_open_ticket_session', agent: { sessionId: OTHER } })).toBeUndefined()
  })
})

describe('B 权限 / 幂等（B-11）', () => {
  it('B1 票 owner（含别名）默认复用可恢复 owner：不 create / 不 rename / 不 prompt', async () => {
    const controller = makeController()
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id }, exec(OWNER))
    expect(r.ok).toBe(true)
    expect(r.reused).toBe(true)
    expect(r.sessionId).toBe(OWNER)
    expect(controller.createCalls).toHaveLength(0)
    expect(controller.promptCalls).toHaveLength(0)
    expect(controller.renameCalls).toHaveLength(0)
  })

  it('B2 票 owner 传 rebind=true → 新建顶层会话并把 owner 换成新会话；旧会话不中断；场景文案含来源', async () => {
    const controller = makeController()
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(r.ok).toBe(true)
    expect(r.reused).toBe(false)
    expect(r.rebind).toBe(true)
    expect(r.previousSessionId).toBe(OWNER)
    expect(r.sessionId).not.toBe(OWNER)
    expect(r.sessionId.startsWith('session-new-')).toBe(true)
    const after = await readTicket(t.id)
    expect(after.sessionId).toBe(r.sessionId)
    expect(after.creatorSessionId).toBe(OWNER) // creatorSessionId 不做交接（#142 语义）
    // create 不传 sessionId / 不传旧会话
    expect('sessionId' in (controller.createCalls[0] as object)).toBe(false)
    const rebound = (await service.snapshot()).state.activities.find((a) => a.ticketId === t.id && a.type === 'owner_rebound')!
    expect(rebound.actor).toBe('host')
    expect(rebound.text).toContain(short(OWNER))
    expect(rebound.text).toContain(short(r.sessionId))
    expect(rebound.text).toContain('票 #')
    expect(rebound.text).not.toContain('工作台面板')
    // 未调用 subagents / interrupt
    expect(subagents.startActivation).not.toHaveBeenCalled()
    expect(subagents.interrupt).not.toHaveBeenCalled()
  })

  it('B3 非 owner 的普通会话 → open_ticket_session_forbidden，零副作用', async () => {
    const controller = makeController()
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id }, exec(OTHER))
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('open_ticket_session_forbidden')
    expect(controller.createCalls).toHaveLength(0)
    expect((await readTicket(t.id)).sessionId).toBe(OWNER)
  })

  it('B4 解析不出会话 → no_session（匿名 / 无身份 PTC 不按特权处理）', async () => {
    register(makeController())
    const t = await ownedTicket()
    const anon = await tool().execute({ ticketId: t.id }, exec())
    expect(anon.error.code).toBe('no_session')
    const ptc = await tool().execute({ ticketId: t.id }, { parent: { tool: 'run_code' }, signal: new AbortController().signal })
    expect(ptc.error.code).toBe('no_session')
  })

  it('B5 自动化会话给无 owner 票新建绑定：新顶层会话成为 owner；活动来源 = 自动化标签（非 user / 工作台面板）', async () => {
    const controller = makeController()
    register(controller)
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-auto', sessionId: AUTO })
    const t = await ownerlessTicket()
    expect(t.sessionId).toBeUndefined()
    const r = await tool().execute({ ticketId: t.id, text: '请按当前节点推进' }, exec(AUTO))
    expect(r.ok).toBe(true)
    expect(r.reused).toBe(false)
    expect(r.sessionId.startsWith('session-new-')).toBe(true)
    const after = await readTicket(t.id)
    expect(after.sessionId).toBe(r.sessionId)
    expect(after.creatorSessionId).toBeUndefined() // 不是自动化会话（service.createTicket 无 creator 时）
    const rebound = (await service.snapshot()).state.activities.find((a) => a.ticketId === t.id && a.type === 'owner_rebound')!
    expect(rebound!.actor).toBe('host')
    expect(rebound!.text).toContain(`项目自动化会话 ${short(AUTO)}`)
    expect(rebound!.text).not.toContain('工作台面板')
    expect(rebound!.text).not.toContain('user')
    // 种子 / 标题 / prompt
    expect(controller.renameCalls[0]!.title).toBe(`#${after.number} 无主票`.slice(0, 120))
    expect(controller.promptCalls[0]!.mode).toBe('queue')
    expect(controller.promptCalls[0]!.content[0]!.text).toContain('owner 会话')
    expect(controller.promptCalls[0]!.content[0]!.text).not.toContain('/alflow-role-main')
  })

  it('B6 自动化会话 + 已有可恢复 owner：只复用，不改绑；rebind=true 也不改绑、不 create / 不 prompt', async () => {
    const controller = makeController()
    register(controller)
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-auto', sessionId: AUTO })
    const t = await ownedTicket()
    for (const rebind of [undefined, true]) {
      const r = await tool().execute({ ticketId: t.id, ...(rebind ? { rebind } : {}) }, exec(AUTO))
      expect(r.ok).toBe(true)
      expect(r.reused).toBe(true)
      expect(r.rebind).toBe(false)
      expect(r.sessionId).toBe(OWNER)
    }
    expect(controller.createCalls).toHaveLength(0)
    expect(controller.promptCalls).toHaveLength(0)
    expect((await readTicket(t.id)).sessionId).toBe(OWNER)
  })

  it('B7 自动化会话 + 已有 owner 但不可恢复 → forbidden（不改绑），票面 owner 不变', async () => {
    const controller = makeController()
    controller.resolveAgent = async () => ({ error: { code: 'session/not-found' } })
    register(controller)
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-auto', sessionId: AUTO })
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id, rebind: true }, exec(AUTO))
    expect(r.error.code).toBe('open_ticket_session_forbidden')
    expect(controller.createCalls).toHaveLength(0)
    expect((await readTicket(t.id)).sessionId).toBe(OWNER)
  })

  it('B8 当前 owner 的既有 owner 不可恢复 → 新建并改绑，活动写明「原 owner 会话 … 已不可用」', async () => {
    const controller = makeController()
    controller.resolveAgent = async () => ({ error: { code: 'session/not-found' } })
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id }, exec(OWNER))
    expect(r.ok).toBe(true)
    expect(r.reused).toBe(false)
    expect(r.previousSessionId).toBe(OWNER)
    const rebound = (await service.snapshot()).state.activities.find((a) => a.ticketId === t.id && a.type === 'owner_rebound')!
    expect(rebound.text).toContain('已不可用')
    expect(rebound.text).toContain(short(OWNER))
  })

  it('B9 自动化会话对别的项目的票 → open_ticket_session_forbidden（范围不符），零副作用', async () => {
    const controller = makeController()
    register(controller)
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-auto', sessionId: AUTO })
    const otherTicket = await service.createTicket({ projectId: otherProjectId, title: '别的项目' })
    const r = await tool().execute({ ticketId: otherTicket.id }, exec(AUTO))
    expect(r.error.code).toBe('open_ticket_session_forbidden')
    expect(controller.createCalls).toHaveLength(0)
  })

  it('B10 终态 ticket_finished；不存在 / 归档 ticket_not_found', async () => {
    const controller = makeController()
    register(controller)
    const t = await ownedTicket()
    await patchTicket(t.id, { status: 'done' })
    expect((await tool().execute({ ticketId: t.id }, exec(OWNER))).error.code).toBe('ticket_finished')
    expect((await tool().execute({ ticketId: 'missing' }, exec(OWNER))).error.code).toBe('ticket_not_found')
    await patchTicket(t.id, { archived: true })
    expect((await tool().execute({ ticketId: t.id }, exec(OWNER))).error.code).toBe('ticket_not_found')
    expect(controller.createCalls).toHaveLength(0)
  })

  it('B11 text 含 /alflow-role-main 或 >8000 字 → invalid_session_prompt；8000 通过', async () => {
    const controller = makeController()
    register(controller)
    const t = await ownedTicket()
    expect((await tool().execute({ ticketId: t.id, text: '/alflow-role-main' }, exec(OWNER))).error.code).toBe('invalid_session_prompt')
    expect((await tool().execute({ ticketId: t.id, text: 'x'.repeat(8001) }, exec(OWNER))).error.code).toBe('invalid_session_prompt')
    expect(controller.createCalls).toHaveLength(0)
    const ok = await tool().execute({ ticketId: t.id, text: 'x'.repeat(8000), rebind: true }, exec(OWNER))
    expect(ok.ok).toBe(true)
  })
})

describe('C 新会话副作用与失败路径（B-12）', () => {
  it('C1 create 入参不含 sessionId；workspaceId 优先；无 workspaceId → cwd = worktree → repoPath → {}', async () => {
    const controller = makeController()
    register(controller)
    // 1) workspaceId
    // #161：真实工作区项目只能使用本工作区模板；建票要求调用会话与项目关联（项目创建者即 OWNER，无 registry resolver 时的关联凭据）。
    await service.importWorkflow({ ...flow, templateId: 't-66-ws1' }, { workspaceId: 'ws-1' })
    await setProject({ workspaceId: 'ws-1', creatorSessionId: OWNER, workflowIds: ['t-66-ws1'], defaultWorkflowId: 't-66-ws1' })
    const t = await ownedTicket()
    await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(controller.createCalls[0]).toEqual({ workspaceId: 'ws-1' })
    // 2) cwd repoPath
    await setProject({ workspaceId: undefined, repoPath: '/repo/root', workflowIds: [], defaultWorkflowId: 't-66' })
    const t2 = await ownedTicket('cwd 票')
    await tool().execute({ ticketId: t2.id, rebind: true }, exec(OWNER))
    expect(controller.createCalls[1]).toEqual({ cwd: '/repo/root' })
    // 3) cwd worktree 优先
    await patchTicket(t2.id, { worktree: { path: '/repo/worktree', branch: 'alflow/t-1' } as never })
    const t3 = await ownedTicket('worktree 票')
    await tool().execute({ ticketId: t3.id, rebind: true }, exec(OWNER))
    expect(controller.createCalls[2]).toEqual({ cwd: '/repo/root' })
    const t4 = await ownedTicket('worktree 票2')
    await patchTicket(t4.id, { worktree: { path: '/repo/wt2', branch: 'alflow/t-2' } as never })
    await tool().execute({ ticketId: t4.id, rebind: true }, exec(OWNER))
    expect(controller.createCalls[3]).toEqual({ cwd: '/repo/wt2' })
  })

  it('C2 只改目标票 owner，其它票 owner 不变；旧 owner 会话不被触碰', async () => {
    const controller = makeController()
    register(controller)
    const t1 = await ownedTicket('T1')
    const t2 = await ownedTicket('T2')
    const r = await tool().execute({ ticketId: t1.id, rebind: true }, exec(OWNER))
    expect(r.ok).toBe(true)
    expect((await readTicket(t2.id)).sessionId).toBe(OWNER)
    expect(subagents.startActivation).not.toHaveBeenCalled()
    expect(subagents.interruptByParent).not.toHaveBeenCalled()
    expect(subagents.interruptByUser).not.toHaveBeenCalled()
  })

  it('C3 无 create 能力 → session_create_unavailable，不降级为子代理', async () => {
    const controller = makeController()
    delete (controller as { create?: unknown }).create
    controller.createCalls.length = 0
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(r.error.code).toBe('session_create_unavailable')
    expect((await readTicket(t.id)).sessionId).toBe(OWNER)
    expect(subagents.startActivation).not.toHaveBeenCalled()
  })

  it('C4 create 抛错 / 返回空 sessionId → session_create_failed，无绑定 / 无活动', async () => {
    const controller = makeController()
    controller.create = async (request) => {
      controller.createCalls.push(request)
      throw new Error('boom')
    }
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(r.error.code).toBe('session_create_failed')
    const r2 = await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(r2.error.code).toBe('session_create_failed')
    expect((await readTicket(t.id)).sessionId).toBe(OWNER)
  })

  it('C5 无 prompt 能力 → session_prompt_unavailable，返回 sessionId + ticket + hint；绑定已完成', async () => {
    const controller = makeController()
    delete (controller as { prompt?: unknown }).prompt
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('session_prompt_unavailable')
    expect(r.sessionId).toBeTruthy()
    expect(r.hint).toBeTruthy()
    expect((await readTicket(t.id)).sessionId).toBe(r.sessionId)
  })

  it('C6 prompt 连续 5 次失败 → session_prompt_failed，同一 requestId 重试 5 次；返回 sessionId', async () => {
    const controller = makeController()
    controller.prompt = async (req) => {
      controller.promptCalls.push(req)
      return { accepted: false }
    }
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(r.error.code).toBe('session_prompt_failed')
    expect(r.sessionId).toBeTruthy()
    expect(controller.promptCalls).toHaveLength(5)
    expect(new Set(controller.promptCalls.map((c) => c.requestId)).size).toBe(1)
    expect((await readTicket(t.id)).sessionId).toBe(r.sessionId)
  })

  it('C7 同票并发两次（自动化绑无 owner 票）只 create / prompt 一次，后到者 reused', async () => {
    const controller = makeController()
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-auto', sessionId: AUTO })
    register(controller)
    const t = await ownerlessTicket('并发票')
    const [a, b] = await Promise.all([
      tool().execute({ ticketId: t.id }, exec(AUTO)),
      tool().execute({ ticketId: t.id }, exec(AUTO)),
    ])
    expect([a, b].filter((r) => r.ok && r.reused === false)).toHaveLength(1)
    expect([a, b].filter((r) => r.ok && r.reused === true)).toHaveLength(1)
    expect(controller.createCalls).toHaveLength(1)
    expect(controller.promptCalls).toHaveLength(1)
  })

  it('C8 平台按自动化会话 id 返回 owner（不应发生）→ bindSession 422 automation_session，票面 owner 不变', async () => {
    const controller = makeController()
    controller.create = async (request) => {
      controller.createCalls.push(request)
      return { sessionId: AUTO2 }
    }
    await service.setProjectAutomation({ projectId: otherProjectId, scheduleId: 'sch-auto2', sessionId: AUTO2 })
    register(controller)
    const t = await ownedTicket()
    const r = await tool().execute({ ticketId: t.id, rebind: true }, exec(OWNER))
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('automation_session')
    expect((await readTicket(t.id)).sessionId).toBe(OWNER)
  })

  it('C9 种子文案：身份 / 禁澄清 / 禁 claim / 行动 / 运行中轮次 / caller text；不含 /alflow-role-main', async () => {
    const t = await ownedTicket('种子票')
    const seedTicket = { ...t, workflowSteps: flow.steps.map((s) => ({ ...s })) as Ticket['workflowSteps'] }
    const text = ticketSessionSeedText(seedTicket, '补充说明', {
      projectName: 'P-66',
      statusName: '待办',
      runningNodes: [{ nodeId: 'dev', round: 2 }],
    })
    expect(text).toContain(`#${t.number}`)
    expect(text).toContain('owner 会话')
    expect(text).toContain('不要做需求澄清')
    expect(text).toContain('不要调用 alflow_claim_ticket')
    expect(text).toContain('alflow_list_tickets(full=true)')
    expect(text).toContain('节点 dev 第 2 轮子代理仍在运行，不要重复派发')
    expect(text).toContain('调用方补充说明：补充说明')
    expect(text).not.toContain('/alflow-role-main')
    expect(text).not.toContain('claim_main')
  })
})

describe('D 直接 routine（宿主 / 测试注入，不经工具层）', () => {
  it('D1 自动化会话直接调 routine：范围按根传播；无 owner 票可新建绑定', async () => {
    const controller = makeController()
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-auto', sessionId: AUTO })
    const t = await ownerlessTicket()
    const r = await openTicketSession({ service, controller }, { ticketId: t.id, callerSessionId: AUTO })
    expect(r.ok).toBe(true)
    expect((await readTicket(t.id)).sessionId).toBe((r as { sessionId: string }).sessionId)
  })

  it('D2 授权：owner 别名（sessionAliases）命中也可调', async () => {
    const controller = makeController()
    const t = await ownedTicket('别名票')
    const alias = 'session-rare0001-0000-4000-8000-000000000066'
    await patchTicket(t.id, { sessionAliases: [alias] })
    const r = await openTicketSession({ service, controller }, { ticketId: t.id, callerSessionId: alias })
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('unreachable')
    expect(r.reused).toBe(true)
    expect(r.sessionId).toBe(OWNER)
  })
})
