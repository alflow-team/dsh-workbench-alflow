// 新工具调用方归属与活动来源（#18 安全审查 M-S2）：
// - 工具层取调用会话 id 传给 service；发版回写只允许「发版票所在项目的 main 会话」或「绑定了该项目某张票的编排会话」；
// - 别的项目的 main、绑在别的项目票上的会话、解析不出会话一律拒绝，且不写任何东西；
// - 放行的写操作在活动里记来源（actorSessionId + 文本后缀），落盘与同步白名单都保留 actorSessionId。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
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

const releaseFlow: WorkflowDef = {
  templateId: 't-release',
  name: '发版流程',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'release-wait', title: '待发版', awaitingRelease: true },
  ],
  edges: [{ from: 'dev', to: 'release-wait' }],
  completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
}

// #158：真正的发版票流程（kind='release'）；t-release 作普通成员流程。
const ticketFlow: WorkflowDef = { ...releaseFlow, templateId: 't-release-ticket', name: '发版票流程', kind: 'release' }

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let projectP: string
let projectQ: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-caller-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(releaseFlow)
  await service.importWorkflow(ticketFlow)
  projectP = (await service.createProject({ name: 'P', defaultWorkflowId: 't-release' })).id
  projectQ = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-release' })).id
  await service.setProjectWorkflows({ projectId: projectP, workflowIds: ['t-release', 't-release-ticket'] })
  await service.setProjectWorkflows({ projectId: projectQ, workflowIds: ['t-release', 't-release-ticket'] })
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-p', 'main-q', 'bound-p', 'bound-q', 'stranger']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** P 项目的发版票 + 待发版成员票；bound-p 绑在 P 的另一张票上，bound-q 绑在 Q 的票上。 */
const setupRelease = async () => {
  const release = await service.createTicket({ creatorSessionId: 'main-p', projectId: projectP, title: '发版票', workflowId: 't-release-ticket', releaseVersion: '1.0.0' })
  const member = await service.createTicket({ creatorSessionId: 'main-p', projectId: projectP, title: '待发版成员', workflowId: 't-release' })
  await service.moveTicket({ ticketId: member.id, to: 'release-wait', actor: 'main' })
  const boundTicket = await service.createTicket({ creatorSessionId: 'main-p', projectId: projectP, title: 'bound-p 绑定的票', workflowId: 't-release' })
  await service.bindSession(boundTicket.id, 'bound-p', { hostAuthorized: true })
  const qTicket = await service.createTicket({ creatorSessionId: 'main-q', projectId: projectQ, title: 'bound-q 绑定的票', workflowId: 't-release' })
  await service.bindSession(qTicket.id, 'bound-q', { hostAuthorized: true })
  return { release, member, boundTicket, qTicket }
}

describe('发版回写：调用方归属（M-S2）', () => {
  it('项目 main 与绑定同项目票的编排会话可以发起；活动记来源（会话短 id + actorSessionId）', async () => {
    const { release, member, boundTicket } = await setupRelease()

    const byMain = await tool('alflow_record_release').execute(
      { releaseTicketId: release.id, version: '1.36.31', ticketIds: [member.id] },
      exec('main-p'),
    )
    expect(byMain).toMatchObject({ ok: true, updated: [{ ticketId: member.id, moved: true, completionWritten: true }] })
    expect(byMain.failed).toEqual([])

    const { state } = await service.read()
    // 成员票：流转 + 完成方式 + 发布记录三条活动都带来源。
    const memberAttributed = state.activities.filter((a) => a.ticketId === member.id && a.actorSessionId === 'main-p')
    expect(memberAttributed.length).toBeGreaterThanOrEqual(3)
    expect(memberAttributed.every((a) => a.text.includes('由票 #1 的 owner 会话 main-p 发起'))).toBe(true)
    expect(memberAttributed.some((a) => a.text.includes('完成方式：已上线 · 1.36.31'))).toBe(true)
    expect(memberAttributed.some((a) => a.text.includes('发布记录：版本 1.36.31'))).toBe(true)
    // 发版票汇总活动同样带来源。
    const summary = state.activities.find((a) => a.ticketId === release.id && a.text.includes('发版回写：版本 1.36.31'))
    expect(summary).toMatchObject({ actorSessionId: 'main-p' })
    expect(summary!.text).toContain('由票 #1 的 owner 会话 main-p 发起')

    // #142：发版回写由发版票 owner 执行；绑在同项目另一张票上的会话不是 owner → ticket_not_owner。
    const member2 = await service.createTicket({ creatorSessionId: 'main-p', projectId: projectP, title: '第二个成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: member2.id, to: 'release-wait', actor: 'main' })
    const byBound = await tool('alflow_record_release').execute(
      { releaseTicketId: release.id, version: '1.36.32', ticketIds: [member2.id] },
      exec('bound-p'),
    )
    expect(byBound).toMatchObject({ ok: false, error: { code: 'ticket_not_owner' } })
    expect(boundTicket.id).toBeTruthy()
  })

  it('别的项目的 main / 绑在别的项目票上的会话 / 解析不出会话一律拒绝，不写任何东西', async () => {
    const { release, member } = await setupRelease()
    const before = (await service.read()).state.activities.length

    for (const [session, code] of [
      ['main-q', 'ticket_not_owner'],
      ['bound-q', 'ticket_not_owner'],
      ['stranger', 'ticket_not_owner'],
      [undefined, 'release_caller_unidentified'],
    ] as const) {
      const denied = await tool('alflow_record_release').execute(
        { releaseTicketId: release.id, version: '1.36.31', ticketIds: [member.id] },
        exec(session),
      )
      expect(denied, String(session)).toMatchObject({ ok: false, error: { code } })
    }

    const { state } = await service.read()
    expect(state.activities.length).toBe(before)
    const after = state.tickets.find((t) => t.id === member.id)!
    expect(after.status).toBe('release-wait')
    expect(after.releaseRecord).toBeUndefined()
    expect(after.completion).toBeUndefined()
  })

  it('被取代轮次的会话不能发起（round_superseded 先于归属校验）', async () => {
    const { release, member } = await setupRelease()
    // 直接注入一条已取代的轮次（等价于派发后随流转被标为已取代的子会话）。
    await store.update((state) => {
      const target = state.tickets.find((t) => t.id === member.id)!
      target.nodeSessions = {
        dev: { agentName: 'developer', sessionId: 'child-1', startedAt: 1, round: 1, state: 'superseded', supersededAt: 2 },
      }
    })
    const denied = await tool('alflow_record_release').execute(
      { releaseTicketId: release.id, version: '1.36.31', ticketIds: [member.id] },
      exec('child-1'),
    )
    expect(denied).toMatchObject({ ok: false, error: { code: 'round_superseded' } })
    expect((await service.read()).state.tickets.find((t) => t.id === member.id)!.status).toBe('release-wait')
  })
})

describe('#142/#161 项目 / 全局配置写工具：本工作区会话直写并留 actorSessionId；跨项目 / 未识别拒绝；读工具仍按项目 owner 校验', () => {
  it('#161 set_project_workflows / bind_automation / import_workflow 会话直写本工作区（不再 host_confirmation_required）并记 actorSessionId；跨项目 / 未识别零写入', async () => {
    await setupRelease()
    const def = {
      templateId: 't-new',
      name: '新流程',
      version: '1',
      steps: [{ id: 'only', title: '唯一', isStart: true, assigneeRole: 'developer' }],
      edges: [{ from: 'only', to: 'done' }],
      completionModes: [{ id: 'done', name: '已完成' }],
    }
    const calls = [
      { name: 'alflow_set_project_workflows', args: { projectId: projectP, workflowIds: ['t-release'] }, scope: 'workflow' },
      { name: 'alflow_bind_automation', args: { projectId: projectP, scheduleId: 'sch-1', title: '班车' }, scope: 'automation' },
      { name: 'alflow_import_workflow', args: { workflow: def, projectId: projectP }, scope: 'workflow' },
    ]
    const before = (await service.read()).state
    // 跨项目（main-q / bound-q）、无关会话、未识别会话 → 拒绝且零写入（不再是 host_confirmation_required）。
    for (const caller of ['main-q', 'bound-q', 'stranger', undefined]) {
      for (const call of calls) {
        const r = await tools.registered.get(call.name)!.execute(call.args, exec(caller))
        expect(r, `${call.name} by ${String(caller)}`).toMatchObject({ ok: false })
        expect(r.error.code, `${call.name} by ${String(caller)}`).toBe(
          caller === undefined ? `${call.scope}_caller_unidentified` : `${call.scope}_caller_project_mismatch`,
        )
      }
    }
    const after = (await service.read()).state
    expect(after.activities.length).toBe(before.activities.length)
    expect(after.workflows.some((w) => w.templateId === 't-new')).toBe(false)

    // list_automations 是读工具，仍按目标项目 owner 校验（main-p 拥有 setupRelease 建的 P 票）。
    expect(await tool('alflow_list_automations').execute({ projectId: projectP }, exec('main-q')))
      .toMatchObject({ ok: false, error: { code: 'automation_caller_project_mismatch' } })
    expect(await tool('alflow_list_automations').execute({ projectId: projectP }, exec()))
      .toMatchObject({ ok: false, error: { code: 'automation_caller_unidentified' } })
    expect(await tool('alflow_list_automations').execute({ projectId: projectP }, exec('main-p')))
      .toMatchObject({ ok: true, supported: false })

    // 本工作区项目会话（main-p 是 P 项目票的 owner）直接执行：成功、写库并留 actorSessionId。
    expect(await tool('alflow_set_project_workflows').execute({ projectId: projectP, workflowIds: ['t-release'] }, exec('main-p')))
      .toMatchObject({ ok: true })
    expect(await tool('alflow_bind_automation').execute({ projectId: projectP, scheduleId: 'sch-1', title: '班车' }, exec('main-p')))
      .toMatchObject({ ok: true })
    const imported = await tool('alflow_import_workflow').execute({ workflow: def, projectId: projectP }, exec('main-p'))
    expect(imported).toMatchObject({ ok: true, templateId: 't-new' })
    const { state } = await service.read()
    const workflowActivities = state.activities.filter((a) => a.projectId === projectP && a.type === 'workflow' && a.actorSessionId === 'main-p')
    const texts = workflowActivities.map((a) => a.text).join('\n')
    expect(texts).toContain('项目流程登记')
    expect(texts).toContain('自动化绑定：sch-1')
    expect(texts).toContain('流程模板导入')
    expect(state.activities.some((a) => a.actorSessionId === 'main-q' || a.actorSessionId === 'bound-q')).toBe(false)
  })

  it('#161 模板导入覆盖（会话工具层 + 宿主命令）同样写审计并记 actorSessionId', async () => {
    await setupRelease()
    const scope = `project:${projectP}`
    const valid = {
      templateId: 't-overwrite-audit',
      name: '覆盖审计流程',
      version: '1',
      steps: [{ id: 'a', title: '需求', isStart: true, assigneeRole: 'developer' }],
      edges: [{ from: 'a', to: 'done' }],
      completionModes: [{ id: 'done', name: '已完成' }],
    }
    await service.importWorkflow(valid, { workspaceId: scope })
    // 会话工具层覆盖：直接执行（不再 host_confirmation_required），归属不可变。
    const overwritten = await tool('alflow_import_workflow').execute(
      { workflow: { ...valid, name: '覆盖审计流程 v2', version: '2' }, overwrite: true },
      exec('main-p'),
    )
    expect(overwritten).toMatchObject({ ok: true, overwritten: true, revision: 2 })
    const { state } = await service.read()
    const activity = state.activities.find((a) => (
      a.projectId === projectP && a.text.includes('流程模板导入覆盖：t-overwrite-audit（revision 1 → 2）')
    ))
    expect(activity?.actorSessionId).toBe('main-p')
    expect(state.workflows.find((w) => w.templateId === 't-overwrite-audit')!.workspaceId).toBe(scope)

    // 宿主命令路径（service + actorSessionId）也记来源（旧路径保持）。
    await service.setProjectWorkflows({ projectId: projectP, workflowIds: ['t-release'], actorSessionId: 'main-p' })
    const overwrittenDirect = await service.importWorkflow(
      { ...valid, name: '覆盖审计流程 v3', version: '3' },
      { overwrite: true, actorSessionId: 'main-p', workspaceId: scope },
    )
    expect(overwrittenDirect).toMatchObject({ ok: true, overwritten: true, revision: 3 })
    const direct = (await service.read()).state.activities.find((a) => (
      a.projectId === projectP && a.text.includes('流程模板导入覆盖：t-overwrite-audit（revision 2 → 3）')
    ))
    expect(direct?.actorSessionId).toBe('main-p')
  })
})

