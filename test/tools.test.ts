import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, allowMergeNodeSession, limitSurface, orchestratorSessionIds, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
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

const flow: WorkflowDef = {
  templateId: 't-gate',
  name: 'gate flow',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'review', title: '评审', gate: true },
    { id: 'ship', title: '发布' },
  ],
  edges: [
    { from: 'spec', to: 'review', rules: '写完送审' },
    { from: 'review', to: 'ship', label: '通过', rules: '评审通过才能发布' },
    { from: 'review', to: 'spec', label: '打回', rules: '评审不通过打回' },
  ],
}

let root: string
let service: WorkbenchService
let tools: FakeTools
let mainSessions: Set<string>
let projectId: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

/** 宿主显式授权（面板 session.claimMain）的测试等价：service 授权登记 + 同步 guard 的内存集合。 */
const hostSetMain = async (sessionId: string, pid: string = projectId) => {
  const project = await service.setMainSession(pid, sessionId, { hostAuthorized: true })
  mainSessions.add(sessionId)
  return project
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-tools-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-gate' })
  projectId = project.id
  tools = new FakeTools()
  mainSessions = new Set()
  registerAlflowTools(tools, service, mainSessions)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('注册', () => {
  it('全部 88 个工具注册（P0-3 新增 alflow_commit_worktree；#18 新增多流程 / 完成方式 / 发版回写 / 自动化 5 个；#130 新增 alflow_list_main_queue），远程验收已从产品入口移除', () => {
    expect([...tools.registered.keys()].sort()).toEqual([...ALFLOW_TOOLS].sort())
    expect(ALFLOW_TOOLS).not.toContain('alflow_request_remote_acceptance')
    expect(ALFLOW_TOOLS).toContain('alflow_notify_user')
  })

  it('hostRunsWorkQueue：alflow_dispatch 只排持久工作项，不再让模型二次调用 subagent / bind', async () => {
    const queuedTools = new FakeTools()
    const queuedSessions = new Set(['main-queue'])
    registerAlflowTools(queuedTools, service, queuedSessions, undefined, { hostRunsWorkQueue: true })
    const ticket = await service.createTicket({ projectId, title: '宿主接管派发', creatorSessionId: 'main-queue' })
    const dispatch = queuedTools.registered.get('alflow_dispatch')!
    const first = await dispatch.execute({ ticketId: ticket.id, nodeId: 'spec' }, exec('main-queue'))
    expect(first).toMatchObject({ ok: true, queued: true })
    expect(first.note).toContain('宿主已接管')
    expect(first.launch).toBeUndefined()
    const second = await dispatch.execute({ ticketId: ticket.id, nodeId: 'spec' }, exec('main-queue'))
    // P0-1：queued=false 带阻塞项（itemId / state / availableAt / suggestedAction），不再笼统回复「宿主会继续处理」。
    expect(second).toMatchObject({ ok: true, queued: false })
    expect(second.blocked).toMatchObject({ state: 'pending', kind: 'dispatch' })
    expect(second.blocked.itemId).toEqual(first.itemId)
    expect(second.blocked.suggestedAction).toContain('force=true')
    expect(second.note).toContain('未排入新工作项')
    expect(second.note).not.toContain('宿主会继续处理')
  })

  it('alflow_install_workbench_update 只转交插件内热更新器，不触碰 DSH 安装器', async () => {
    const hot = new FakeTools()
    const calls: unknown[] = []
    const sessions = new Set(['main-1'])
    registerAlflowTools(hot, service, sessions, undefined, {
      runtimeUpdate: async (input) => {
        calls.push(input)
        return {
          ok: true,
          application: 'applied',
          version: '9.9.9',
          packageHash: 'abc',
          stagedAt: '',
          installed: ['lib/client.js'],
          warnings: [],
        }
      },
    })
    const update = hot.registered.get('alflow_install_workbench_update')!
    expect(hot.guardFn?.({ name: update.name, agent: { sessionId: 'child-1' } })).toContain('只能由')
    const result = await update.execute({ tgzPath: '/tmp/new.tgz', expectedSha256: 'abc' }, exec('main-1'))
    expect(result).toMatchObject({ ok: true, update: { application: 'applied' } })
    expect(calls).toEqual([{ tgzPath: '/tmp/new.tgz', expectedSha256: 'abc' }])
  })

  it('#41 alflow_install_workbench_update：依赖变更被拒时 ok=false 且带结构化 error.code；已写入待重启时 ok=true + nextStep=restart', async () => {
    let next: 'dependency-change' | 'restart' = 'dependency-change'
    const hot = new FakeTools()
    registerAlflowTools(hot, service, new Set(['main-1']), undefined, {
      runtimeUpdate: async () => next === 'dependency-change'
        ? {
            ok: false,
            application: 'failed',
            version: '9.9.9',
            packageHash: 'abc',
            stagedAt: '',
            installed: [],
            warnings: [],
            restartReason: 'dependency-change',
            errorCode: 'update_dependency_change',
            error: '请在插件目录安装依赖。',
          }
        : {
            ok: true,
            application: 'restart-required',
            version: '9.9.9',
            packageHash: 'abc',
            stagedAt: '',
            installed: ['dsh/server.js'],
            warnings: [],
            restartReason: 'runtime-change',
            nextStep: 'restart',
          },
    })
    const update = hot.registered.get('alflow_install_workbench_update')!
    const refused = await update.execute({ tgzPath: '/tmp/new.tgz' }, exec('main-1'))
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'update_dependency_change', message: '请在插件目录安装依赖。' },
    })
    next = 'restart'
    const written = await update.execute({ tgzPath: '/tmp/new.tgz' }, exec('main-1'))
    expect(written).toMatchObject({ ok: true, update: { application: 'restart-required', nextStep: 'restart' } })
    expect(written).not.toHaveProperty('error')
  })

})

describe('决策快照', () => {
  // #23 r6：dispatch 写 ticket.sessionId 前要求调用方属于本票项目——这些用例的 main-1 是项目 main。
  beforeEach(async () => {
    await hostSetMain('main-1')
  })

  it('alflow_orchestration_snapshot 返回未绑定轮次和 suggestedAction', async () => {
    const ticket = await service.createTicket({ projectId, title: '快照票' })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'spec', orchestratorSessionId: 'main-1' })
    const r = await tool('alflow_orchestration_snapshot').execute({}, exec('main-1'))
    expect(r.ok).toBe(true)
    expect(r.items[0]).toMatchObject({ ticketId: ticket.id, nodeId: 'spec', reason: 'unbound' })
    expect(r.items[0].suggestedAction).toContain('alflow_bind_node_child')
    expect(r.protocol.some((line: string) => line.includes('node_round_open'))).toBe(true)
  })

  it('alflow_orchestration_snapshot 默认只看当前会话所属项目', async () => {
    const p2 = await service.createProject({ name: 'P2', defaultWorkflowId: 't-gate' })
    await service.setMainSession(projectId, 'main-1', { hostAuthorized: true })
    await service.setMainSession(p2.id, 'main-2', { hostAuthorized: true })
    const t1 = await service.createTicket({ projectId, title: 'P1 票' })
    const t2 = await service.createTicket({ projectId: p2.id, title: 'P2 票' })
    await service.dispatch({ ticketId: t1.id, nodeId: 'spec', orchestratorSessionId: 'main-1' })
    await service.dispatch({ ticketId: t2.id, nodeId: 'spec', orchestratorSessionId: 'main-2' })

    const own = await tool('alflow_orchestration_snapshot').execute({}, exec('main-1'))
    expect(own.ok).toBe(true)
    expect(own.items.map((i: { ticketId: string }) => i.ticketId)).toEqual([t1.id])

    const other = await tool('alflow_orchestration_snapshot').execute({ projectId: p2.id }, exec('main-1'))
    expect(other.ok).toBe(true)
    expect(other.items.map((i: { ticketId: string }) => i.ticketId)).toEqual([t2.id])

    const pendingOwn = await tool('alflow_list_pending_results').execute({}, exec('main-1'))
    expect(pendingOwn.pending.map((i: { ticketId: string }) => i.ticketId)).toEqual([t1.id])
    const pendingOther = await tool('alflow_list_pending_results').execute({ projectId: p2.id }, exec('main-1'))
    expect(pendingOther.pending.map((i: { ticketId: string }) => i.ticketId)).toEqual([t2.id])
  })

  it('alflow_query_events 按票过滤活动，不读原始日志', async () => {
    const ticket = await service.createTicket({ projectId, title: '事件票' })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'spec', orchestratorSessionId: 'main-1' })
    const r = await tool('alflow_query_events').execute({ ticketId: ticket.id, type: 'dispatch' }, exec('main-1'))
    expect(r.ok).toBe(true)
    expect(r.events).toHaveLength(1)
    expect(r.events[0]).toMatchObject({ source: 'activity', type: 'dispatch', ticketId: ticket.id })
  })
})

describe('可见性 guard', () => {
  it('limitSurface 只保留最后 N 条（数组 / {events} 两种 surface）', () => {
    expect(limitSurface([1, 2, 3, 4, 5], 2)).toEqual([4, 5])
    expect(limitSurface({ id: 's', events: [1, 2, 3, 4, 5] }, 2)).toEqual({ id: 's', events: [4, 5] })
    expect(limitSurface({ id: 's', messages: [1, 2, 3, 4, 5] }, 2)).toEqual({ id: 's', messages: [4, 5] })
  })

  it('非 main 会话调用受限工具被拒绝', () => {
    expect(tools.guardFn!({ name: 'alflow_move_ticket', agent: { sessionId: 's-other' } })).toMatch(/main 会话/)
    expect(tools.guardFn!({ name: 'alflow_move_ticket' })).toMatch(/main 会话/)
  })

  it('守卫改为 ALFLOW_TOOLS 集合：适配层 alflow_ui_navigate / alflow_ticket_status 不被 AlFlow 守卫误拒', () => {
    expect(ALFLOW_TOOLS).not.toContain('alflow_ui_navigate')
    expect(ALFLOW_TOOLS).not.toContain('alflow_ticket_status')
    // 即使带 alflow_ 前缀，只要不在 ALFLOW_TOOLS 就不属于 AlFlow 守卫的权限边界。
    expect(tools.guardFn!({ name: 'alflow_ui_navigate', agent: { sessionId: 'bot-session' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_ticket_status', agent: { sessionId: 'ordinary-session' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_not_a_real_tool', agent: { sessionId: 'ordinary-session' } })).toBeUndefined()
    // AlFlow 自己注册的工具仍按原规则拒绝非 main 会话。
    expect(tools.guardFn!({ name: 'alflow_move_ticket', agent: { sessionId: 'ordinary-session' } })).toMatch(/main 会话/)
  })

  it('回归：registerAlflowTools 注册的 alflow_* 工具集合 === ALFLOW_TOOLS（集合守卫无遗漏）', () => {
    const registered = [...tools.registered.keys()].filter((name) => name.startsWith('alflow_')).sort()
    expect(registered).toEqual([...ALFLOW_TOOLS].sort())
    // 两个适配层工具不注册进 AlFlow 插件（它们由 bot adapter 单独注入）。
    expect(tools.registered.has('alflow_ui_navigate')).toBe(false)
    expect(tools.registered.has('alflow_ticket_status')).toBe(false)
  })

  it('合并节点子会话只放行合并三件套，其他 main 工具仍拒绝', () => {
    allowMergeNodeSession('child-merge')
    expect(tools.guardFn!({ name: 'alflow_merge_check', agent: { sessionId: 'child-merge' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_merge', agent: { sessionId: 'child-merge' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_record_merge', agent: { sessionId: 'child-merge' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_move_ticket', agent: { sessionId: 'child-merge' } })).toMatch(/main 会话/)
    // 普通子会话仍然不能合并
    expect(tools.guardFn!({ name: 'alflow_merge', agent: { sessionId: 's-other' } })).toMatch(/main 会话/)
  })

  it('list_projects / create_project / claim_main / ask_user / notify_user 对所有会话开放；非 alflow_ 工具不受影响', () => {
    expect(tools.guardFn!({ name: 'alflow_list_projects' })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_create_project' })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_claim_main' })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_ask_user', agent: { sessionId: 'x' } })).toBeUndefined()
    // M30：节点子代理（带自己的 sessionId）也能给用户留言，不需要是 main。
    expect(tools.guardFn!({ name: 'alflow_notify_user', agent: { sessionId: 'x' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_notify_user', parent: 'tok' })).toBeUndefined()
    // 上下文读取对节点子代理开放：launch prompt 的 TOOL_HINTS 会引导它们读全文 / 回放上游会话。
    expect(tools.guardFn!({ name: 'alflow_list_tickets', agent: { sessionId: 'x' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_read_node_session', agent: { sessionId: 'x' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'read_file', agent: { sessionId: 'x' } })).toBeUndefined()
  })

  it('登记后 main 会话放行', async () => {
    await hostSetMain('main-1')
    expect(tools.guardFn!({ name: 'alflow_list_tickets', agent: { sessionId: 'main-1' } })).toBeUndefined()
  })

  it('新会话首轮澄清门禁：禁止建票/派发/推进，但允许只读查询；本轮结束后自动放行', () => {
    const intakeTools = new FakeTools()
    const intake = new Set(['main-intake'])
    registerAlflowTools(intakeTools, service, new Set(['main-intake']), undefined, { intakeSessions: intake })
    for (const name of [
      'alflow_create_ticket',
      'alflow_create_subtask',
      'alflow_dispatch',
      'alflow_move_ticket',
      // #18 L-S4：5 个新工具按同一口径挡在澄清阶段（发版回写会直接迁 done，其余改项目配置）。
      'alflow_import_workflow',
      'alflow_set_project_workflows',
      // #33：换流程迁移会直接改票的流程快照和当前节点，按同一口径挡在澄清阶段。
      'alflow_migrate_ticket_workflow',
      'alflow_record_release',
      'alflow_list_automations',
      'alflow_bind_automation',
    ]) {
      expect(intakeTools.guardFn!({ name, agent: { sessionId: 'main-intake' } } as GuardExecution))
        .toMatch(/需求澄清阶段/)
    }
    // 只读的迁移建议不在澄清门禁里（不改任何东西）。
    expect(intakeTools.guardFn!({ name: 'alflow_suggest_workflow_migration', agent: { sessionId: 'main-intake' } })).toBeUndefined()
    expect(intakeTools.guardFn!({ name: 'alflow_list_tickets', agent: { sessionId: 'main-intake' } })).toBeUndefined()
    expect(intakeTools.guardFn!({ name: 'alflow_ask_user', agent: { sessionId: 'main-intake' } })).toBeUndefined()
    intake.delete('main-intake')
    expect(intakeTools.guardFn!({ name: 'alflow_create_ticket', agent: { sessionId: 'main-intake' } })).toBeUndefined()
    expect(intakeTools.guardFn!({ name: 'alflow_record_release', agent: { sessionId: 'main-intake' } })).toBeUndefined()
  })

  it('list_projects 把调用方登记为 main 的项目标成 current（用户说「当前项目」时不用再问）', async () => {
    await hostSetMain('main-1')
    const asMain = await tool('alflow_list_projects').execute({}, exec('main-1'))
    expect(asMain.projects.find((p: any) => p.id === projectId)).toMatchObject({ current: true })
    const asOther = await tool('alflow_list_projects').execute({}, exec('someone-else'))
    expect(asOther.projects.find((p: any) => p.id === projectId)).toMatchObject({ current: false })
    const anonymous = await tool('alflow_list_projects').execute({}, exec())
    expect(anonymous.projects.find((p: any) => p.id === projectId)).toMatchObject({ current: false })
  })

  it('N3-1：只带 parent、无 agent 的信封不按 main 放行（身份只认 agent / 宿主 currentInitiator）', () => {
    expect(tools.guardFn!({ name: 'alflow_move_ticket', parent: 'tok' })).toMatch(/main 会话/)
    expect(tools.guardFn!({ name: 'alflow_move_ticket' })).toMatch(/main 会话/)
  })

  it('一个会话一个任务：建票绑到项目 main 会话；绑了票的会话是 current 并拿到 currentTicket；orchestratorSessionIds 收齐', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: '做登录' }, exec('main-1'))
    // 票由项目 main 建出来 → 编排会话就是它
    expect(ticket.sessionId).toBe('main-1')
    expect(orchestratorSessionIds((await service.read()).state).has('main-1')).toBe(true)
    const asMain = await tool('alflow_list_projects').execute({}, exec('main-1'))
    expect(asMain.currentTicket).toMatchObject({ id: ticket.id, title: '做登录', status: 'spec' })
    expect(asMain.projects[0]).toMatchObject({ current: true, workspaceId: null })
    // 别的会话既不是 main 也没绑票 → 不是 current，也没有 currentTicket
    const other = await tool('alflow_list_projects').execute({}, exec('someone-else'))
    expect(other.currentTicket).toBeUndefined()
    expect(other.projects[0].current).toBe(false)
    // 另一个会话绑了这张票（用户切到任务会话）→ 它是这个项目的 current，拿到 currentTicket；归档的票不算
    await service.bindSession(ticket.id, 'task-session', { hostAuthorized: true })
    expect(orchestratorSessionIds((await service.read()).state).has('task-session')).toBe(true)
    const asTask = await tool('alflow_list_projects').execute({}, exec('task-session'))
    expect(asTask.projects[0].current).toBe(true)
    expect(asTask.currentTicket.id).toBe(ticket.id)
  })
})

describe('工具行为', () => {
  it('list_projects 返回 id 与 main 登记状态；create_project 建出可用项目', async () => {
    const listed = await tool('alflow_list_projects').execute({}, exec('any'))
    expect(listed.ok).toBe(true)
    expect(listed.projects).toHaveLength(1)
    expect(listed.projects[0].mainSessionId).toBeNull()
    const created = await tool('alflow_create_project').execute(
      { name: '新项目', defaultWorkflowId: 't-gate' },
      exec('any'),
    )
    expect(created.ok).toBe(true)
    expect(created.project.name).toBe('新项目')
    await hostSetMain('m', created.project.id)
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: created.project.id, title: 't' }, exec('m'))
    expect(ticket.status).toBe('spec')
  })

  it('M-S1 claim_main 只接受已是 main 的会话（幂等）；未授权自封 main 被拒，宿主显式授权才能登记', async () => {
    const denied = await tool('alflow_claim_main').execute({ projectId }, exec('main-1'))
    expect(denied.ok).toBe(false)
    expect(denied.error.code).toBe('main_session_unauthorized')
    expect((await service.read()).state.projects[0]?.mainSessionId).toBeUndefined()

    // 宿主（面板 session.claimMain）显式授权登记 → 之后工具调用幂等成功。
    await hostSetMain('main-1')
    expect((await service.read()).state.projects[0]?.mainSessionId).toBe('main-1')
    const b = await tool('alflow_claim_main').execute({ projectId }, exec('main-1'))
    expect(b.ok).toBe(true)
    expect(b.project.mainSessionId).toBe('main-1')
    expect((await service.read()).state.projects[0]?.mainSessionId).toBe('main-1')
  })

  it('claim_main 拒绝把节点子代理的会话登记成 main（「打开会话」后主视图可能停在它上面）', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 't' }, exec('main-1'))
    await service.recordNodeSession(ticket.id, 'spec', { agentName: 'child', sessionId: 'child-session', round: 1 })
    const r = await tool('alflow_claim_main').execute({ projectId }, exec('child-session'))
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('subagent_session')
    expect((await service.read()).state.projects[0]?.mainSessionId).toBe('main-1')
  })

  it('一个工作区可以绑定多个项目，更新与归档恢复不会修改绑定', async () => {
    const a = await service.createProject({ name: 'A', defaultWorkflowId: 't-gate', workspaceId: 'ws-1' })
    const b = await service.createProject({ name: 'B', workspaceId: 'ws-1' })
    expect([a.workspaceId, b.workspaceId]).toEqual(['ws-1', 'ws-1'])
    await service.setProjectArchived(a.id, true)
    const c = await service.createProject({ name: 'C', workspaceId: 'ws-1' })
    expect(c.workspaceId).toBe('ws-1')
    expect((await service.updateProject({ id: b.id, workspaceId: 'ws-1' })).workspaceId).toBe('ws-1')
    await service.setProjectArchived(a.id, false)
    expect((await service.read()).state.projects.find((project) => project.id === a.id)?.workspaceId).toBe('ws-1')
  })

  it('update_ticket 改标题 / 描述 / 优先级 / 标签，只传的字段生效', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: '占位', description: '旧描述' }, exec('main-1'))
    const r = await tool('alflow_update_ticket').execute(
      { ticketId: ticket.id, title: '待办 CLI：todo stats 命令', priority: 'high', labels: ['cli'] },
      exec('main-1'),
    )
    expect(r.ok).toBe(true)
    expect(r.ticket).toMatchObject({ title: '待办 CLI：todo stats 命令', description: '旧描述', priority: 'high', labels: ['cli'] })
    const bad = await tool('alflow_update_ticket').execute({ ticketId: 'nope', title: 'x' }, exec('main-1'))
    expect(bad.ok).toBe(false)
  })

  it('没有会话上下文时 claim_main 拒绝', async () => {
    const r = await tool('alflow_claim_main').execute({ projectId }, exec())
    expect(r.ok).toBe(false)
  })

  it('create_ticket 落入口节点，list_tickets 能查到', async () => {
    await hostSetMain('main-1')
    const created = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: '做登录' }, exec('main-1'))
    expect(created.ok).toBe(true)
    expect(created.ticket.status).toBe('spec')
    const listed = await tool('alflow_list_tickets').execute({ projectId }, exec('main-1'))
    expect(listed.count).toBe(1)
    expect(listed.tickets[0].title).toBe('做登录')
  })

  it('M28 list_tickets 默认摘要，full=true 返回完整任务', async () => {
    await hostSetMain('main-1')
    await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: '做登录', description: '详细描述' }, exec('main-1'))
    const summary = await tool('alflow_list_tickets').execute({ projectId }, exec('main-1'))
    expect(summary.tickets[0]).toMatchObject({ title: '做登录', status: 'spec' })
    expect(summary.tickets[0].description).toBeUndefined()
    const full = await tool('alflow_list_tickets').execute({ projectId, full: true }, exec('main-1'))
    expect(full.tickets[0].description).toBe('详细描述')
  })

  it('M28 claim_ticket：新会话绑定任务后 currentTicket / current 生效', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: '接手' }, exec('main-1'))
    // 新会话由宿主（面板）登记为本项目 main 后，可以 claim 本项目已有的票（R3-2 后非 main 会话不能抢占已绑定的票）。
    await hostSetMain('new-session')
    const claimed = await tool('alflow_claim_ticket').execute({ ticketId: ticket.id }, exec('new-session'))
    expect(claimed.ok).toBe(true)
    const listed = await tool('alflow_list_projects').execute({}, exec('new-session'))
    expect(listed.projects[0].current).toBe(true)
    expect(listed.currentTicket).toMatchObject({ id: ticket.id, number: ticket.number })
    expect(listed.meta.version).toBeTruthy()
  })

  it('M28 ask_user 标记等待用户决策并写收件箱；pending_results / mark_inbox_read 可用', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: '问用户' }, exec('main-1'))
    const asked = await tool('alflow_ask_user').execute({ ticketId: ticket.id, question: '要支持离线吗？' }, exec('main-1'))
    expect(asked.ok).toBe(true)
    expect(asked.inbox.type).toBe('user_action_required')
    const after = (await service.read()).state.tickets[0]!
    expect(after.waitReason).toBe('waiting_human')
    const pending = await tool('alflow_list_pending_results').execute({}, exec('main-1'))
    expect(pending.ok).toBe(true)
    expect(pending.pending).toEqual([])
    expect(pending.protocol.some((line: string) => line.includes('node_round_open'))).toBe(true)
    // #130：main 的 mark_inbox_read 不再代用户标已读（只处理 main 队列的本地记账）。
    const marked = await tool('alflow_mark_inbox_read').execute({ all: true }, exec('main-1'))
    expect(marked).toMatchObject({ ok: true, marked: 0 })
    expect((await service.read()).state.inbox![0]!.read).toBe(false)
  })

  it('M30 notify_user：写收件箱 + 活动、幂等、参数校验；节点子代理可调用且 actor 自动解析', async () => {
    // 先登记 main：建出来的票会绑到这个编排会话，actor 才能解析成 main。
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: '留言票' }, exec('main-1'))
    const args = {
      ticketId: ticket.id, title: '请验收 PRD', message: 'PRD 在 docs/09。', kind: 'review',
      whatUserMustDo: '查看 PRD 并回复验收意见',
      action: { label: '回复', target: { focus: 'reply' } },
    }
    const first = await tool('alflow_notify_user').execute(args, exec('main-1'))
    expect(first.ok).toBe(true)
    expect(first.inbox).toMatchObject({ type: 'agent_message', messageType: 'user.review', title: '请验收 PRD', kind: 'review', read: false, actor: 'main' })
    expect(first).toMatchObject({ deduped: false, unreadCount: 1 })
    expect(first.activity.type).toBe('comment')
    // 同内容再发：幂等，不重复写事件 / 活动，activity 为 null
    const again = await tool('alflow_notify_user').execute(args, exec('main-1'))
    expect(again).toMatchObject({ ok: true, deduped: true, activity: null })
    expect(again.inbox.id).toBe(first.inbox.id)
    expect((await service.read()).state.inbox).toHaveLength(1)
    // 参数不合法：结构化错误，不抛到模型层
    const bad = await tool('alflow_notify_user').execute({ ...args, kind: 'blocked' }, exec('main-1'))
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_kind' } })
    // 节点子代理也能发；actor 用子代理名，nodeId 记来源节点
    await service.recordNodeSession(ticket.id, 'spec', { agentName: 'spec-agent', sessionId: 'child-spec', round: 1 })
    const node = await tool('alflow_notify_user').execute({ ...args, title: '本节点交付完成', message: '请看一下需求稿。' }, exec('child-spec'))
    expect(node.ok).toBe(true)
    // #130：节点子代理的 notify_user 不直接打扰用户，进 main.child_question（main 队列）。
    expect(node.inbox).toMatchObject({ actor: 'spec-agent', nodeId: 'spec', messageType: 'main.child_question', recipient: 'main' })
    // 任务状态没有被留言改动
    expect((await service.read()).state.tickets[0]!.status).toBe('spec')
  })

  it('create_ticket 对不存在的模板返回 workflow_not_found', async () => {
    await hostSetMain('main-1')
    const r = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 'x', workflowId: 'nope' }, exec('main-1'))
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('workflow_not_found')
  })

  it('move_ticket：合法边、gate 需 verdict、verdict 通过', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 't' }, exec('main-1'))
    const toReview = await tool('alflow_move_ticket').execute({ ticketId: ticket.id, to: 'review' }, exec('main-1'))
    expect(toReview.ok).toBe(true)
    const noVerdict = await tool('alflow_move_ticket').execute({ ticketId: ticket.id, to: 'ship' }, exec('main-1'))
    expect(noVerdict.ok).toBe(false)
    expect(noVerdict.error.code).toBe('verdict_required')
    const pass = await tool('alflow_move_ticket').execute({ ticketId: ticket.id, to: 'ship', verdict: 'pass' }, exec('main-1'))
    expect(pass.ok).toBe(true)
    expect(pass.ticket.status).toBe('ship')
  })

  it('move_ticket：main 可用 overrideReason 代表用户跨边收口，工具结果保留覆盖审计', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 'main 直接收口' }, exec('main-1'))
    const moved = await tool('alflow_move_ticket').execute({
      ticketId: ticket.id,
      to: 'ship',
      overrideReason: '用户已在对话里明确取消中间评审，要求按现有需求直接进入发布节点。',
    }, exec('main-1'))
    expect(moved.ok).toBe(true)
    expect(moved.ticket.status).toBe('ship')
    expect(moved.activity.mainOverride).toMatchObject({
      reason: '用户已在对话里明确取消中间评审，要求按现有需求直接进入发布节点。',
      bypassed: expect.arrayContaining(['no_edge']),
    })
  })

  it('move_ticket：非法 verdict / 非法边 / 版本冲突都返回结构化错误', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 't' }, exec('main-1'))
    const bad = await tool('alflow_move_ticket').execute({ ticketId: ticket.id, to: 'review', verdict: 'maybe' }, exec('main-1'))
    expect(bad.ok).toBe(false)
    expect(bad.error.code).toBe('invalid_verdict')
    const noEdge = await tool('alflow_move_ticket').execute({ ticketId: ticket.id, to: 'ship' }, exec('main-1'))
    expect(noEdge.ok).toBe(false)
    expect(noEdge.error.code).toBe('no_edge')
    const conflict = await tool('alflow_move_ticket').execute(
      { ticketId: ticket.id, to: 'review', expectedVersion: 99 },
      exec('main-1'),
    )
    expect(conflict.ok).toBe(false)
    expect(conflict.error.code).toBe('version_conflict')
  })

  it('comment 与 ask_user 都写活动流', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 't' }, exec('main-1'))
    const c = await tool('alflow_comment').execute({ ticketId: ticket.id, text: '补充一下验收标准' }, exec('main-1'))
    expect(c.ok).toBe(true)
    expect(c.activity.type).toBe('comment')
    const q = await tool('alflow_ask_user').execute({ ticketId: ticket.id, question: '要不要先做移动端？' }, exec('main-1'))
    expect(q.ok).toBe(true)
    expect(q.activity.text).toContain('要不要先做移动端')
    expect(q.note).toMatch(/向用户提问/)
  })

  it('record_activity：Agent 主动写可读活动；reply 清掉 pendingMainReply，避免兜底重复', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 't' }, exec('main-1'))
    await service.recordReply(ticket.id, {
      text: '上线了吗？真机版本是否包含这个代码？',
      sessionId: 'main-1',
      target: 'ticket',
      method: 'queue',
    })
    const r = await tool('alflow_record_activity').execute(
      {
        ticketId: ticket.id,
        kind: 'reply',
        title: '还没上线',
        body: '**结论**：还没上线。\n\n- 修复只在分支上，没进 main\n- 真机从服务器加载脚本，所以也不包含\n\n需要你：不用操作，合并复验后我部署。',
      },
      exec('main-1'),
    )
    expect(r.ok).toBe(true)
    expect(r.activity.actor).toBe('main')
    expect(r.activity.text).toContain('回复用户 · 还没上线')
    expect(r.activity.text).toContain('修复只在分支上')
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.pendingMainReply).toBeUndefined()

    const bad = await tool('alflow_record_activity').execute(
      { ticketId: ticket.id, kind: 'wrong', title: 'x', body: 'y' },
      exec('main-1'),
    )
    expect(bad.ok).toBe(false)
    expect(bad.error.code).toBe('invalid_kind')
  })

  it('alflow_comment：Agent 主动写评论后清掉 pendingMainReply，避免兜底重复', async () => {
    await hostSetMain('main-1')
    const { ticket } = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId, title: 't' }, exec('main-1'))
    await service.recordReply(ticket.id, {
      text: '上线了吗？真机版本是否包含这个代码？',
      sessionId: 'main-1',
      target: 'ticket',
      method: 'queue',
    })
    const c = await tool('alflow_comment').execute(
      { ticketId: ticket.id, text: 'Agent 已经主动回复：还没上线。' },
      exec('main-1'),
    )
    expect(c.ok).toBe(true)
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.pendingMainReply).toBeUndefined()
  })
})
