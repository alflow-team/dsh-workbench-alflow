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
  kind: 'release',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'release-wait', title: '待发版', awaitingRelease: true },
  ],
  edges: [{ from: 'dev', to: 'release-wait' }],
  completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
}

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
  projectP = (await service.createProject({ name: 'P', defaultWorkflowId: 't-release' })).id
  projectQ = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-release' })).id
  await service.setMainSession(projectP, 'main-p', { hostAuthorized: true })
  await service.setMainSession(projectQ, 'main-q', { hostAuthorized: true })
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-p', 'main-q', 'bound-p', 'bound-q', 'stranger']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** P 项目的发版票 + 待发版成员票；bound-p 绑在 P 的另一张票上，bound-q 绑在 Q 的票上。 */
const setupRelease = async () => {
  const release = await service.createTicket({ projectId: projectP, title: '发版票', workflowId: 't-release' })
  const member = await service.createTicket({ projectId: projectP, title: '待发版成员', workflowId: 't-release' })
  await service.moveTicket({ ticketId: member.id, to: 'release-wait', actor: 'main' })
  const boundTicket = await service.createTicket({ projectId: projectP, title: 'bound-p 绑定的票', workflowId: 't-release' })
  await service.bindSession(boundTicket.id, 'bound-p', { hostAuthorized: true })
  const qTicket = await service.createTicket({ projectId: projectQ, title: 'bound-q 绑定的票', workflowId: 't-release' })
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
    expect(memberAttributed.every((a) => a.text.includes('由项目 main 会话 main-p 发起'))).toBe(true)
    expect(memberAttributed.some((a) => a.text.includes('完成方式：已上线 · 1.36.31'))).toBe(true)
    expect(memberAttributed.some((a) => a.text.includes('发布记录：版本 1.36.31'))).toBe(true)
    // 发版票汇总活动同样带来源。
    const summary = state.activities.find((a) => a.ticketId === release.id && a.text.includes('发版回写：版本 1.36.31'))
    expect(summary).toMatchObject({ actorSessionId: 'main-p' })
    expect(summary!.text).toContain('由项目 main 会话 main-p 发起')

    // 绑定在同项目另一张票上的编排会话：允许，来源写「绑定在 #N 的会话」。
    const member2 = await service.createTicket({ projectId: projectP, title: '第二个成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: member2.id, to: 'release-wait', actor: 'main' })
    const byBound = await tool('alflow_record_release').execute(
      { releaseTicketId: release.id, version: '1.36.32', ticketIds: [member2.id] },
      exec('bound-p'),
    )
    expect(byBound).toMatchObject({ ok: true, updated: [{ ticketId: member2.id, moved: true }] })
    const after = await service.read()
    const boundActivity = after.state.activities.find((a) => a.ticketId === member2.id && a.text.includes('发布记录：版本 1.36.32'))
    expect(boundActivity).toMatchObject({ actorSessionId: 'bound-p' })
    expect(boundActivity!.text).toContain(`由绑定在 #${boundTicket.number} 的会话 bound-p 发起`)
  })

  it('别的项目的 main / 绑在别的项目票上的会话 / 解析不出会话一律拒绝，不写任何东西', async () => {
    const { release, member } = await setupRelease()
    const before = (await service.read()).state.activities.length

    for (const [session, code] of [
      ['main-q', 'release_caller_project_mismatch'],
      ['bound-q', 'release_caller_project_mismatch'],
      ['stranger', 'release_caller_project_mismatch'],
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

describe('其余 4 个新工具：同一口径', () => {
  it('跨项目 / 未识别会话拒绝；项目内放行并在项目活动里记来源', async () => {
    // set_project_workflows
    expect(await tool('alflow_set_project_workflows').execute({ projectId: projectP, workflowIds: ['t-release'] }, exec('main-q')))
      .toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    expect(await tool('alflow_set_project_workflows').execute({ projectId: projectP, workflowIds: ['t-release'] }, exec()))
      .toMatchObject({ ok: false, error: { code: 'workflow_caller_unidentified' } })
    expect(await tool('alflow_set_project_workflows').execute({ projectId: projectP, workflowIds: ['t-release'] }, exec('main-p')))
      .toMatchObject({ ok: true })

    // bind_automation
    expect(await tool('alflow_bind_automation').execute({ projectId: projectP, scheduleId: 'sch-1' }, exec('bound-q')))
      .toMatchObject({ ok: false, error: { code: 'automation_caller_project_mismatch' } })
    expect(await tool('alflow_bind_automation').execute({ projectId: projectP, scheduleId: 'sch-1' }, exec()))
      .toMatchObject({ ok: false, error: { code: 'automation_caller_unidentified' } })
    expect(await tool('alflow_bind_automation').execute({ projectId: projectP, scheduleId: 'sch-1', title: '班车' }, exec('main-p')))
      .toMatchObject({ ok: true, project: { automations: [{ scheduleId: 'sch-1', title: '班车' }] } })

    // list_automations（只读，同口径）
    expect(await tool('alflow_list_automations').execute({ projectId: projectP }, exec('main-q')))
      .toMatchObject({ ok: false, error: { code: 'automation_caller_project_mismatch' } })
    expect(await tool('alflow_list_automations').execute({ projectId: projectP }, exec()))
      .toMatchObject({ ok: false, error: { code: 'automation_caller_unidentified' } })
    expect(await tool('alflow_list_automations').execute({ projectId: projectP }, exec('main-p')))
      .toMatchObject({ ok: true, supported: false })

    // import_workflow：模板是全局资产，调用方至少得是某个项目的 main 或某张票的编排会话。
    const def = { templateId: 't-new', name: '新流程', version: '1', steps: [{ id: 'only', title: '唯一' }], edges: [] }
    expect(await tool('alflow_import_workflow').execute({ workflow: def }, exec('stranger')))
      .toMatchObject({ ok: false, error: { code: 'workflow_caller_not_orchestrator' } })
    expect(await tool('alflow_import_workflow').execute({ workflow: def }, exec()))
      .toMatchObject({ ok: false, error: { code: 'workflow_caller_unidentified' } })
    expect(await tool('alflow_import_workflow').execute({ workflow: def }, exec('main-q')))
      .toMatchObject({ ok: true, templateId: 't-new' })
    // 带 projectId 时还要过项目归属（模板已落盘但未登记到 P；部分写入是 L-S5，另票处理）。
    expect(await tool('alflow_import_workflow').execute({ workflow: { ...def, templateId: 't-new-2' }, projectId: projectP }, exec('main-q')))
      .toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })

    // 放行的写操作都在项目活动里记了来源；被拒的操作一条活动都没写。
    const { state } = await service.read()
    const workflowActivities = state.activities.filter((a) => a.projectId === projectP && a.type === 'workflow' && a.actorSessionId === 'main-p')
    const texts = workflowActivities.map((a) => a.text).join('\n')
    expect(texts).toContain('项目流程登记')
    expect(texts).toContain('自动化绑定：sch-1')
    expect(texts).toContain('由项目 main 会话 main-p 发起')
    expect(state.activities.some((a) => a.actorSessionId === 'main-q' || a.actorSessionId === 'bound-q')).toBe(false)
  })

  it('模板导入覆盖的项目活动也记来源', async () => {
    await service.setProjectWorkflows({ projectId: projectP, workflowIds: ['t-release'] })
    const overwritten = await tool('alflow_import_workflow').execute(
      { workflow: { ...releaseFlow, name: '发版流程 v2', version: '2' }, overwrite: true },
      exec('main-p'),
    )
    expect(overwritten).toMatchObject({ ok: true, overwritten: true, revision: 2 })
    const { state } = await service.read()
    const activity = state.activities.find((a) => a.projectId === projectP && a.text.includes('流程模板导入覆盖：t-release'))
    expect(activity).toMatchObject({ actorSessionId: 'main-p' })
    expect(activity!.text).toContain('由项目「P」main 会话 main-p 发起')
  })
})

