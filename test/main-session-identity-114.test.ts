// #114：面板不再静默抢 main + 会话恢复 / rewind 后新旧会话 id 对齐。
// 覆盖：resolveSessionId 对 header / 旧 sessionId / rewind 形状的解析、shortSessionId、
// 面板源码不再自动 claimMain、显式登记与同一对话 id 对齐、creatorSessionId 兜底归属。
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService, shortSessionId } from '../src/domain/service'
import {
  registerAlflowTools,
  resolveSessionId,
  type GuardExecution,
  type ToolRuntimeLike,
} from '../src/tools'
import { claimMainForSession, reconcileMainIdentity, shortSessionIdForUi } from '../client/platform'
import type { WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }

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

const SESSION_OLD = 'session-9bc778f9-73bd-499c-aa66-22a9d09b74bd'
const SESSION_NEW = 'session-b3be24ce-3bc8-4a7c-b87f-02abb455955c'
const plainFlow: WorkflowDef = {
  templateId: 't-plain-114',
  name: '流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }],
  edges: [],
}
const otherFlow: WorkflowDef = {
  templateId: 't-other-114',
  name: '其它流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }],
  edges: [],
}

const hostWith = (initiator: unknown, agents: Record<string, unknown> = {}) => ({
  get: (name: string) => (name === 'agents'
    ? { currentInitiator: () => initiator, get: (id: string) => agents[id] }
    : undefined),
}) as never

describe('#114 resolveSessionId：以宿主 header 为准', () => {
  it('header.id 优先于包装层残留的 sessionId / id（resume 后的新形状）', () => {
    const r = resolveSessionId({
      agent: {
        sessionId: SESSION_OLD,
        id: SESSION_OLD,
        session: { id: SESSION_OLD, header: { id: SESSION_NEW } },
      },
    })
    expect(r).toMatchObject({ id: SESSION_NEW, source: 'agent.session.header.id' })
    // 旧 id 仍是同一对话的候选身份（供 claim_main 幂等 / guard 窗口期放行）。
    expect(r.ids).toContain(SESSION_OLD)
    expect(r.ids[0]).toBe(SESSION_NEW)
  })

  it('DSH rewind 子会话：规范身份是新 header.id，父会话旧 id 进候选', () => {
    const r = resolveSessionId({
      agent: {
        id: SESSION_NEW,
        session: { id: SESSION_NEW, header: { id: SESSION_NEW, origin: 'rewind', parentSession: SESSION_OLD } },
      },
    })
    expect(r).toMatchObject({ id: SESSION_NEW, source: 'agent.session.header.id' })
    expect(r.ids).toEqual(expect.arrayContaining([SESSION_NEW, SESSION_OLD]))
  })

  it('普通子代理父 id 不会被当作同一对话候选', () => {
    const r = resolveSessionId({
      agent: {
        id: 'child-1',
        session: { id: 'child-1', header: { id: 'child-1', origin: 'subagent', parentSession: SESSION_OLD } },
      },
    })
    expect(r.id).toBe('child-1')
    expect(r.ids).not.toContain(SESSION_OLD)
  })

  it('没有 exec.agent 时从宿主 currentInitiator 解析，同样 header.id 优先', () => {
    const host = hostWith({
      id: SESSION_OLD,
      session: { id: SESSION_OLD, header: { id: SESSION_NEW } },
    })
    const r = resolveSessionId({}, host)
    expect(r).toMatchObject({ id: SESSION_NEW, source: 'currentInitiator' })
    expect(r.ids).toContain(SESSION_OLD)
  })

  it('完全解析不到身份时返回 none + 空候选', () => {
    expect(resolveSessionId({})).toEqual({ source: 'none', ids: [] })
  })
})

describe('#114 shortSessionId：去掉 session- 前缀再取 8 位', () => {
  it('活动 / 收件箱文案里是可读的 8 位 id', () => {
    expect(shortSessionId(SESSION_OLD)).toBe('9bc778f9')
    expect(shortSessionId(SESSION_NEW)).toBe('b3be24ce')
    expect(shortSessionId('main-p')).toBe('main-p')
    expect(shortSessionIdForUi(SESSION_OLD)).toBe('9bc778f9')
    expect(shortSessionIdForUi(undefined)).toBe('无')
  })

  it('main 变更活动与 main_changed 收件箱都带可读 id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'alflow-main-text-'))
    try {
      const store = createStore(root)
      const service = new WorkbenchService(store)
      const project = await service.createProject({ name: '文案项目' })
      await service.setMainSession(project.id, SESSION_OLD, { hostAuthorized: true })
      await service.setMainSession(project.id, SESSION_NEW, { hostAuthorized: true })
      const { state } = await service.read()
      const mainActivity = state.activities.find((a) => a.projectId === project.id && a.type === 'main' && a.text.includes('b3be24ce'))
      expect(mainActivity?.text).toContain('9bc778f9')
      expect(mainActivity?.text).toContain('b3be24ce')
      expect(mainActivity?.text).not.toContain('session-')
      const changed = (state.inbox ?? []).find((event) => event.type === 'main_changed' && event.projectId === project.id)
      expect(changed?.detail).toContain('9bc778f9')
      expect(changed?.detail).toContain('b3be24ce')
      expect(changed?.detail).not.toContain('session-')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('#114 面板不再静默自动 claimMain', () => {
  it('panel.tsx 不静默自动 claimMain；只请求同一对话 id 对齐 + 用户显式动作', () => {
    const panel = readFileSync(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    // 合并取舍：#131 把显式登记重做为设置页按钮（session.claimMain + 租约被占二次确认）；
    // #114 的要求是「不静默自动登记」——断言没有任何 effect / 会话切换路径调用登记函数。
    expect(panel).not.toMatch(/useEffect\([\s\S]{0,400}?claimCurrentSessionAsMain\(/)
    expect(panel).not.toContain('右侧当前会话就是这个项目的 main')
    expect(panel).toContain('设为当前会话 main…')
    expect(panel).toContain('reconcileMainIdentity')
    const platform = readFileSync(new URL('../client/platform.ts', import.meta.url), 'utf8')
    expect(platform).toContain("op: 'session.claimMain'")
    expect(platform).toContain("op: 'session.reconcileMain'")
  })

  it('claimMainForSession 是显式动作：带 force 调 session.claimMain；reconcileMainIdentity 只走对齐命令', async () => {
    const commands: Array<{ op: string; input: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { op: string; input: Record<string, unknown> }
      commands.push(body)
      if (body.op === 'session.reconcileMain') {
        return new Response(JSON.stringify({ ok: true, result: { ok: true, changed: false } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, result: { ok: true, lease: null } }), { status: 200 })
    }))
    try {
      await expect(claimMainForSession({ id: 'p1' }, SESSION_NEW, { force: true })).resolves.toEqual({ ok: true })
      expect(commands[0]).toEqual({
        op: 'session.claimMain',
        input: { projectId: 'p1', sessionId: SESSION_NEW, force: true },
      })
      await expect(reconcileMainIdentity('p1', SESSION_NEW)).resolves.toBe(false)
      expect(commands[1]).toEqual({
        op: 'session.reconcileMain',
        input: { projectId: 'p1', sessionId: SESSION_NEW },
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('#114 同一对话的新旧 id 可识别 / 对齐', () => {
  let root: string
  let store: ReturnType<typeof createStore>
  let service: WorkbenchService

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-main-114-'))
    store = createStore(root)
    service = new WorkbenchService(store)
    await service.importWorkflow(plainFlow)
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('旧 main id 上已建的票随同一对话对齐迁到新 id；旧 id 留作别名，不写 main_changed', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: plainFlow.templateId })
    await service.setMainSession(project.id, SESSION_OLD, { hostAuthorized: true })
    const ticket = await service.createTicket({ projectId: project.id, title: '旧 main 建的票', creatorSessionId: SESSION_OLD })
    expect(ticket.sessionId).toBe(SESSION_OLD)
    const inboxBefore = ((await service.read()).state.inbox ?? []).filter((e) => e.type === 'main_changed' && e.projectId === project.id).length

    // 工具层调用方形状：header.id 是恢复后的新 id，包装层残留旧 sessionId；不带 hostAuthorized，
    // 仍应凭「同一对话别名」确认成功（旧 id 被识别）。
    const claimed = await service.claimMain(project.id, SESSION_NEW, { aliases: [SESSION_OLD] })
    expect(claimed.project.mainSessionId).toBe(SESSION_NEW)
    expect(claimed.project.mainSessionAliases).toEqual(expect.arrayContaining([SESSION_OLD]))
    const { state } = await service.read()
    const migrated = state.tickets.find((t) => t.id === ticket.id)!
    expect(migrated.sessionId).toBe(SESSION_NEW)
    expect(migrated.creatorSessionId).toBe(SESSION_NEW)
    expect((state.inbox ?? []).filter((e) => e.type === 'main_changed' && e.projectId === project.id).length).toBe(inboxBefore)
    expect(state.activities.some((a) => a.projectId === project.id && a.text.includes('同一对话恢复'))).toBe(true)

    // 旧 id 再来幂等确认：识别为同一 main，不把 main 迁回旧 id。
    const again = await service.claimMain(project.id, SESSION_OLD)
    expect(again.project.mainSessionId).toBe(SESSION_NEW)
    expect(again.project.mainSessionAliases).toEqual(expect.arrayContaining([SESSION_OLD]))
  })

  it('reconcileMainIdentity 只对齐同一对话：别的会话 no-op，不换 main', async () => {
    const project = await service.createProject({ name: 'P' })
    await service.setMainSession(project.id, SESSION_OLD, { hostAuthorized: true })
    // 其它会话（非同一对话）→ no-op。
    const other = await service.reconcileMainIdentity(project.id, 'session-ffffffff-0000', [])
    expect(other.changed).toBe(false)
    expect((await service.read()).state.projects.find((p) => p.id === project.id)!.mainSessionId).toBe(SESSION_OLD)
    // 同一对话的新 id（aliases 带旧 id）→ 对齐。
    const aligned = await service.reconcileMainIdentity(project.id, SESSION_NEW, [SESSION_OLD])
    expect(aligned.changed).toBe(true)
    expect(aligned.project.mainSessionId).toBe(SESSION_NEW)
    expect(aligned.project.mainSessionAliases).toEqual(expect.arrayContaining([SESSION_OLD]))
  })

  it('guard 接受同一对话候选 id：header 新 id + 包装层旧 id，main 仍登记在旧 id 时也放行', async () => {
    const project = await service.createProject({ name: 'P' })
    await service.setMainSession(project.id, SESSION_OLD, { hostAuthorized: true })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set([SESSION_OLD]))
    const exec = {
      agent: {
        sessionId: SESSION_OLD,
        id: SESSION_OLD,
        session: { id: SESSION_OLD, header: { id: SESSION_NEW } },
      },
      signal: new AbortController().signal,
    }
    expect(tools.guardFn?.({ name: 'alflow_move_ticket', agent: exec.agent })).toBeUndefined()
    // 完全无关的会话仍被拒。
    expect(tools.guardFn?.({ name: 'alflow_move_ticket', agent: { sessionId: 'session-ffffffff-0000' } }))
      .toContain('只能由项目的 main 会话')
  })
})

describe('#114 归属兜底：本项目的票 creatorSessionId 也算合法归属', () => {
  let root: string
  let store: ReturnType<typeof createStore>
  let service: WorkbenchService
  let tools: FakeTools
  let p: string
  let q: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-creator-114-'))
    store = createStore(root)
    service = new WorkbenchService(store)
    await service.importWorkflow(plainFlow)
    p = (await service.createProject({ name: 'P', defaultWorkflowId: plainFlow.templateId })).id
    q = (await service.createProject({ name: 'Q', defaultWorkflowId: plainFlow.templateId })).id
    tools = new FakeTools()
    registerAlflowTools(tools, service, new Set([SESSION_OLD, 'main-q']))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('会话是 Q 的 main、但创建过 P 的票：P 的 main 被换掉后仍能在 P 建票（不再死锁）', async () => {
    // 该会话同时是 Q 的 main（遇到「已属于另一个项目」的 occupiedElsewhere）与 P 的票创建者。
    await service.setMainSession(q, SESSION_OLD, { hostAuthorized: true })
    await service.setMainSession(p, SESSION_OLD, { hostAuthorized: true })
    const created = await service.createTicket({ projectId: p, title: 'P 的旧票', creatorSessionId: SESSION_OLD })
    expect(created.creatorSessionId).toBe(SESSION_OLD)
    // 面板把 P 的 main 换成另一个会话，并把这张票改绑到别的会话：
    // 这样 SESSION_OLD 只剩 creatorSessionId 一条归属（命中本用例要覆盖的新分支）。
    await service.setMainSession(p, 'session-cccccccc-0000', { hostAuthorized: true })
    await service.bindSession(created.id, 'session-dddddddd-0000', { hostAuthorized: true })
    const rebound = (await service.read()).state.tickets.find((t) => t.id === created.id)!
    expect(rebound.sessionId).toBe('session-dddddddd-0000')
    expect(rebound.creatorSessionId).toBe(SESSION_OLD)

    // 服务层：creator 兜底放行；Q 的 main 仍占用另一个项目也不影响「本项目有 creator 归属」。
    const byService = await service.createTicket({ projectId: p, title: 'P 补建', creatorSessionId: SESSION_OLD })
    expect(byService.sessionId).toBe(SESSION_OLD)
    // 工具层：guard（Q 的 main 在集合里）+ assertProjectCaller（creator 兜底）都放行。
    const tool = tools.registered.get('alflow_create_ticket')!
    const byTool = await tool.execute(
      { projectId: p, title: 'P 工具补建', route: { uiDesign: false, devKind: 'backend' } },
      { agent: { sessionId: SESSION_OLD }, signal: new AbortController().signal },
    )
    expect(byTool.ok).toBe(true)
    expect(byTool.ticket.creatorSessionId).toBe(SESSION_OLD)
  })

  it('与 P 无归属关系的会话仍被拒（跨项目拒绝用例不回归）', async () => {
    await service.setMainSession(q, 'main-q', { hostAuthorized: true })
    await expect(service.createTicket({ projectId: p, title: '越权', creatorSessionId: 'main-q' }))
      .rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })
  })

  it('归档票的 creatorSessionId 不算合法归属', async () => {
    await service.setMainSession(q, SESSION_OLD, { hostAuthorized: true })
    await service.setMainSession(p, SESSION_OLD, { hostAuthorized: true })
    const created = await service.createTicket({ projectId: p, title: '将被归档', creatorSessionId: SESSION_OLD })
    await service.setMainSession(p, 'session-cccccccc-0000', { hostAuthorized: true })
    await store.update((state) => {
      const ticket = state.tickets.find((t) => t.id === created.id)!
      ticket.archived = true
    })
    await expect(service.createTicket({ projectId: p, title: '归档后越权', creatorSessionId: SESSION_OLD }))
      .rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })
  })
})

describe('#114 审查 r1：rewind 后 main 专属写工具无需面板即可自愈', () => {
  let root: string
  let store: ReturnType<typeof createStore>
  let service: WorkbenchService
  let tools: FakeTools
  let p: string

  const rewindExec = (origin = 'rewind') => ({
    agent: {
      id: SESSION_NEW,
      sessionId: SESSION_NEW,
      session: { id: SESSION_NEW, header: { id: SESSION_NEW, origin, parentSession: SESSION_OLD } },
    },
    signal: new AbortController().signal,
  })

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-rewind-114-'))
    store = createStore(root)
    service = new WorkbenchService(store)
    await service.importWorkflow(plainFlow)
    p = (await service.createProject({ name: 'P', defaultWorkflowId: plainFlow.templateId })).id
    await service.setMainSession(p, SESSION_OLD, { hostAuthorized: true })
    tools = new FakeTools()
    registerAlflowTools(tools, service, new Set([SESSION_OLD]))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('父会话旧 id 仍是 main 时，rewind 新 id 不打开面板直接 alflow_create_ticket 成功并自愈对齐', async () => {
    const before = ((await service.read()).state.inbox ?? [])
      .filter((e) => e.type === 'main_changed' && e.projectId === p).length
    const exec = rewindExec()
    // guard 先按候选 id 放行（旧 main 命中）。
    expect(tools.guardFn?.({ name: 'alflow_create_ticket', agent: exec.agent })).toBeUndefined()
    const tool = tools.registered.get('alflow_create_ticket')!
    const r = await tool.execute({ projectId: p, title: 'rewind 后建票', route: { uiDesign: false, devKind: 'backend' } }, exec)
    expect(r.ok).toBe(true)
    expect(r.ticket.sessionId).toBe(SESSION_NEW)
    expect(r.ticket.creatorSessionId).toBe(SESSION_NEW)
    const { state } = await service.read()
    const project = state.projects.find((x) => x.id === p)!
    // 工具执行前的自动对齐：规范 id、租约、别名都收敛到 header.id，旧 id 只是别名。
    expect(project.mainSessionId).toBe(SESSION_NEW)
    expect(project.mainLease?.sessionId).toBe(SESSION_NEW)
    expect(project.mainSessionAliases).toEqual(expect.arrayContaining([SESSION_OLD]))
    // 同一对话对齐：写可读 id 的项目活动，不写 main_changed 收件箱。
    expect(state.activities.some((a) =>
      a.projectId === p && a.text.includes('同一对话恢复') && a.text.includes('9bc778f9') && a.text.includes('b3be24ce'),
    )).toBe(true)
    const after = (state.inbox ?? []).filter((e) => e.type === 'main_changed' && e.projectId === p).length
    expect(after).toBe(before)
  })

  it('子代理 / 普通 fork / side 仍被 guard 与服务层拒绝，且不会对齐 main', async () => {
    const tool = tools.registered.get('alflow_create_ticket')!
    for (const origin of ['subagent', 'fork', 'side']) {
      const exec = rewindExec(origin)
      expect(tools.guardFn?.({ name: 'alflow_create_ticket', agent: exec.agent })).toContain('只能由项目的 main 会话')
      const r = await tool.execute({ projectId: p, title: '越权' }, exec)
      expect(r.ok).toBe(false)
      expect(r.error.code).toBe('ticket_caller_project_mismatch')
    }
    const { state } = await service.read()
    const project = state.projects.find((x) => x.id === p)!
    expect(project.mainSessionId).toBe(SESSION_OLD)
    expect(project.mainLease?.sessionId).toBe(SESSION_OLD)
    expect(project.mainSessionAliases ?? []).not.toContain(SESSION_NEW)
    expect(state.tickets.filter((t) => t.projectId === p)).toHaveLength(0)
  })

  it('rewind 对齐只作用于候选 id 命中的项目；跨项目写仍被拒', async () => {
    const tool = tools.registered.get('alflow_create_ticket')!
    await service.setMainSession(p, 'main-p-other', { hostAuthorized: true })
    const q = (await service.createProject({ name: 'Q', defaultWorkflowId: plainFlow.templateId })).id
    await service.setMainSession(q, SESSION_OLD, { hostAuthorized: true })
    const r = await tool.execute({ projectId: p, title: '跨项目越权' }, rewindExec())
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('ticket_caller_project_mismatch')
    const { state } = await service.read()
    // P 的 main 不变、没有建出票；只有候选 id 命中的 Q 被对齐。
    expect(state.projects.find((x) => x.id === p)!.mainSessionId).toBe('main-p-other')
    expect(state.tickets.filter((t) => t.projectId === p)).toHaveLength(0)
    expect(state.projects.find((x) => x.id === q)!.mainSessionId).toBe(SESSION_NEW)
  })
})

describe('#114 审查 r1：模板编辑认可 creatorSessionId（R4）', () => {
  let root: string
  let store: ReturnType<typeof createStore>
  let service: WorkbenchService
  let p: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-edit-creator-114-'))
    store = createStore(root)
    service = new WorkbenchService(store)
    await service.importWorkflow(plainFlow)
    await service.importWorkflow(otherFlow)
    p = (await service.createProject({ name: 'P', defaultWorkflowId: plainFlow.templateId })).id
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('main 被换掉 + 票已改绑后，创建者仍可编辑其项目登记的模板；归档票不算', async () => {
    await service.setMainSession(p, SESSION_OLD, { hostAuthorized: true })
    const created = await service.createTicket({ projectId: p, title: '创建者的票', creatorSessionId: SESSION_OLD })
    await service.setMainSession(p, 'session-cccccccc-0000', { hostAuthorized: true })
    await service.bindSession(created.id, 'session-dddddddd-0000', { hostAuthorized: true })
    // 此时 SESSION_OLD 既不是任何项目 main，也不再绑着 P 的票 → 只能走 creator 分支。
    const edited = await service.editWorkflow(
      plainFlow.templateId,
      [{ op: 'rename_workflow', name: 'P 流程改名' }],
      { actorSessionId: SESSION_OLD },
    )
    expect(edited.workflow.name).toBe('P 流程改名')
    // 归档票的 creatorSessionId 不算归属（与导入口径一致）。
    await store.update((state) => {
      const ticket = state.tickets.find((t) => t.id === created.id)!
      ticket.archived = true
    })
    await expect(service.editWorkflow(
      plainFlow.templateId,
      [{ op: 'rename_workflow', name: '归档后改名' }],
      { actorSessionId: SESSION_OLD },
    )).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
  })

  it('跨项目 main 不能编辑别的项目登记的模板（creator 兜底不放宽跨项目）', async () => {
    const q = (await service.createProject({ name: 'Q', defaultWorkflowId: otherFlow.templateId })).id
    await service.setMainSession(q, SESSION_OLD, { hostAuthorized: true })
    await expect(service.editWorkflow(
      plainFlow.templateId,
      [{ op: 'rename_workflow', name: '越权改名' }],
      { actorSessionId: SESSION_OLD },
    )).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    // 它自己项目登记的模板仍可编辑（既有 main 口径不回归）。
    const own = await service.editWorkflow(
      otherFlow.templateId,
      [{ op: 'rename_workflow', name: 'Q 流程改名' }],
      { actorSessionId: SESSION_OLD },
    )
    expect(own.workflow.name).toBe('Q 流程改名')
  })
})

describe('#114 审查 r1：别名身份（收件箱 actor / 子代理补绑）与租约到期', () => {
  let root: string
  let store: ReturnType<typeof createStore>
  let service: WorkbenchService
  let p: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-alias-114-'))
    store = createStore(root)
    service = new WorkbenchService(store)
    await service.importWorkflow(plainFlow)
    p = (await service.createProject({ name: 'P', defaultWorkflowId: plainFlow.templateId })).id
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('别名会话在收件箱记作 main，按父会话补绑 / 纠正子代理时能匹配到项目 main 下的票', async () => {
    await service.setMainSession(p, SESSION_OLD, { hostAuthorized: true })
    const ticket = await service.createTicket({ projectId: p, title: '别名票', creatorSessionId: SESSION_OLD })
    await service.reconcileMainIdentity(p, SESSION_NEW, [SESSION_OLD])

    // resolveInboxActor：旧 id（别名）仍认作 main（此前只比较 mainSessionId 会记成 agent）。
    const activity = await service.recordAgentActivity(
      ticket.id,
      { kind: 'note', title: '别名', body: '别名会话仍在项目里' },
      SESSION_OLD,
    )
    expect(activity.actor).toBe('main')

    // bindNodeChildByAgentName：父会话传的是旧 id（别名）仍能匹配本项目。
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticket.id)!
      t.nodeSessions = {
        dev: { agentName: 'dev-child-114', sessionId: '', startedAt: Date.now(), round: 1, bindPending: true },
      }
    })
    await expect(service.bindNodeChildByAgentName('dev-child-114', 'session-child-114', SESSION_OLD)).resolves.toBe(true)
    const bound = (await service.read()).state.tickets.find((x) => x.id === ticket.id)!.nodeSessions!.dev!
    expect(bound.sessionId).toBe('session-child-114')

    // adoptNodeChildSessionByAgentName：同样的父会话别名能纠正另一轮的绑定。
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticket.id)!
      t.nodeSessions = {
        ...t.nodeSessions,
        qa: { agentName: 'qa-child-114', sessionId: '', startedAt: Date.now(), round: 1, bindPending: true },
      }
    })
    const adopted = await service.adoptNodeChildSessionByAgentName({
      agentName: 'qa-child-114',
      childSessionId: 'session-qa-child-114',
      parentSessionId: SESSION_OLD,
    })
    expect(adopted.outcome).toBe('adopted')
    const adoptedRef = (await service.read()).state.tickets.find((x) => x.id === ticket.id)!.nodeSessions!.qa!
    expect(adoptedRef.sessionId).toBe('session-qa-child-114')
  })

  it('租约到期后 main 与别名都不再算合法归属（与 guard 同口径）', async () => {
    let now = 1_700_000_000_000
    const leaseRoot = await mkdtemp(join(tmpdir(), 'alflow-lease-114-'))
    try {
      const leaseStore = createStore(leaseRoot)
      const svc = new WorkbenchService(leaseStore, () => now)
      await svc.importWorkflow(plainFlow)
      const project = (await svc.createProject({ name: '租约项目', defaultWorkflowId: plainFlow.templateId })).id
      await svc.setMainSession(project, SESSION_OLD, { hostAuthorized: true })
      await svc.reconcileMainIdentity(project, SESSION_NEW, [SESSION_OLD])
      // 有效期内：规范 id 与别名都算 main。
      await expect(svc.assertProjectCaller(project, SESSION_NEW, 'ticket')).resolves.toContain('main')
      await expect(svc.assertProjectCaller(project, SESSION_OLD, 'ticket')).resolves.toContain('main')
      now += WorkbenchService.MAIN_LEASE_TTL_MS + 1
      await expect(svc.assertProjectCaller(project, SESSION_NEW, 'ticket'))
        .rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })
      await expect(svc.assertProjectCaller(project, SESSION_OLD, 'ticket'))
        .rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })
    } finally {
      await rm(leaseRoot, { recursive: true, force: true })
    }
  })
})
