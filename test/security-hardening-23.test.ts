// #23 工作台加固：权限归属 ——
// M-S1 自封 main / N3-1 parent-only 信封 / R3-2 自助绑票 / L-S6 发版票身份 / L-S3 自动化 setActive / N3-9 归档项目。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { isIntakeBlockedTool, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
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

const plainFlow: WorkflowDef = {
  templateId: 't-plain',
  name: '普通流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }],
  edges: [],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let mainSessions: Set<string>
let projectP: string
let projectQ: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const ptcExec = () => ({ parent: { tool: 'run_code' }, signal: new AbortController().signal })
const tool = (name: string, registry: FakeTools = tools) => {
  const t = registry.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}
const ticketOf = async (id: string) => (await service.read()).state.tickets.find((t) => t.id === id)!
const hostWithAgents = (agents: unknown) => ({ get: (name: string) => (name === 'agents' ? agents : undefined) })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-hardening-23-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(releaseFlow)
  await service.importWorkflow(plainFlow)
  projectP = (await service.createProject({ name: 'P', defaultWorkflowId: 't-release' })).id
  projectQ = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-release' })).id
  await service.setProjectWorkflows({ projectId: projectP, workflowIds: ['t-release', 't-plain'] })
  await service.setProjectWorkflows({ projectId: projectQ, workflowIds: ['t-release'] })
  await service.setMainSession(projectP, 'main-p', { hostAuthorized: true })
  await service.setMainSession(projectQ, 'main-q', { hostAuthorized: true })
  tools = new FakeTools()
  mainSessions = new Set(['main-p', 'main-q', 'bound-q', 'fresh-session', 'another-session'])
  registerAlflowTools(tools, service, mainSessions)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('M-S1：alflow_claim_main 不能自助自封 main', () => {
  it('未记录在 nodeSessions / nodeHistory 的会话调用 claim_main 被拒（main_session_unauthorized），mainSessionId 不变', async () => {
    const r = await tool('alflow_claim_main').execute({ projectId: projectP }, exec('unrecorded-session'))
    expect(r).toMatchObject({ ok: false, error: { code: 'main_session_unauthorized' } })
    expect((await service.read()).state.projects.find((p) => p.id === projectP)?.mainSessionId).toBe('main-p')
  })

  it('已是项目 main 的会话（幂等）还可以通过；宿主显式授权（service hostAuthorized）可以换 main', async () => {
    const ok = await tool('alflow_claim_main').execute({ projectId: projectP }, exec('main-p'))
    expect(ok.ok).toBe(true)
    expect(ok.project.mainSessionId).toBe('main-p')
    // 宿主面板命令路径：session.claimMain → service.setMainSession(..., { hostAuthorized: true })
    await service.setMainSession(projectP, 'host-granted', { hostAuthorized: true })
    expect((await service.read()).state.projects.find((p) => p.id === projectP)?.mainSessionId).toBe('host-granted')
  })

  it('子代理 origin 的会话（store 里没有记录）即使经 currentInitiator 解析出身份也被拒（subagent_session）', async () => {
    const subHost = hostWithAgents({
      currentInitiator: () => ({ id: 'unrecorded-child', session: { header: { origin: 'subagent', parentSession: 'main-p' } } }),
      get: () => undefined,
    })
    const subTools = new FakeTools()
    registerAlflowTools(subTools, service, mainSessions, subHost as never)
    const r = await tool('alflow_claim_main', subTools).execute({ projectId: projectP }, ptcExec())
    expect(r).toMatchObject({ ok: false, error: { code: 'subagent_session' } })
    expect((await service.read()).state.projects.find((p) => p.id === projectP)?.mainSessionId).toBe('main-p')
  })

  it('执行信封的 agent header 标了 subagent origin：同样被拒', async () => {
    const childExec = {
      agent: { sessionId: 'unrecorded-child-2', session: { header: { origin: 'subagent', parentSession: 'main-p' } } },
      signal: new AbortController().signal,
    }
    const r = await tool('alflow_claim_main').execute({ projectId: projectP }, childExec)
    expect(r).toMatchObject({ ok: false, error: { code: 'subagent_session' } })
  })
})

describe('N3-1：只带 parent、不带 agent 的信封不再按 main 放行', () => {
  const setupRelease = async () => {
    const release = await service.createTicket({ projectId: projectP, title: '发版票', workflowId: 't-release' })
    const member = await service.createTicket({ projectId: projectP, title: '待发版成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: member.id, to: 'release-wait', actor: 'main' })
    return { release, member }
  }

  it('guard 拒绝 parent-only 信封；工具 execute 按 release_caller_unidentified 拒绝', async () => {
    const { release, member } = await setupRelease()
    expect(tools.guardFn!({ name: 'alflow_record_release', parent: 'tok' })).toMatch(/main 会话/)
    expect(tools.guardFn!({ name: 'alflow_move_ticket', parent: { tool: 'run_code' } })).toMatch(/main 会话/)
    const r = await tool('alflow_record_release').execute(
      { releaseTicketId: release.id, version: '1.0.0', ticketIds: [member.id] },
      ptcExec(),
    )
    expect(r).toMatchObject({ ok: false, error: { code: 'release_caller_unidentified' } })
    expect((await ticketOf(member.id)).status).toBe('release-wait')
    expect((await ticketOf(member.id)).releaseRecord).toBeUndefined()
  })

  it('宿主 currentInitiator 能解析出真实 main 时，parent-only 的 PTC 嵌套调用照常放行', async () => {
    const { release, member } = await setupRelease()
    const ptcHost = hostWithAgents({ currentInitiator: () => ({ id: 'main-p' }), get: () => undefined })
    const ptcTools = new FakeTools()
    registerAlflowTools(ptcTools, service, mainSessions, ptcHost as never)
    expect(ptcTools.guardFn!({ name: 'alflow_record_release', parent: 'tok' })).toBeUndefined()
    const r = await tool('alflow_record_release', ptcTools).execute(
      { releaseTicketId: release.id, version: '1.0.0', ticketIds: [member.id] },
      ptcExec(),
    )
    expect(r.ok).toBe(true)
    expect((await ticketOf(member.id)).status).toBe('done')
  })
})

describe('R3-2：绑票校验项目归属与原绑定，跨项目 / 抢占冲突被拒', () => {
  it('别的项目的 main / 绑在别的项目票上的会话 claim 本项目的票 → claim_ticket_project_mismatch，票不改绑', async () => {
    const pTicket = await service.createTicket({ projectId: projectP, title: 'P 的票', workflowId: 't-release' })
    const qTicket = await service.createTicket({ projectId: projectQ, title: 'Q 的票', workflowId: 't-release' })
    await service.bindSession(qTicket.id, 'bound-q', { hostAuthorized: true })

    for (const sessionId of ['main-q', 'bound-q']) {
      const r = await tool('alflow_claim_ticket').execute({ ticketId: pTicket.id }, exec(sessionId))
      expect(r, sessionId).toMatchObject({ ok: false, error: { code: 'claim_ticket_project_mismatch' } })
    }
    expect((await ticketOf(pTicket.id)).sessionId).toBe('main-p')
    expect((await ticketOf(qTicket.id)).sessionId).toBe('bound-q')
  })

  it('票已经绑给了其他编排会话 → ticket_already_bound；项目 main 仍可收回本项目的票', async () => {
    const ticket = await service.createTicket({ projectId: projectP, title: 'P 的票', workflowId: 't-release' })
    await service.bindSession(ticket.id, 'bound-p', { hostAuthorized: true })
    expect((await ticketOf(ticket.id)).sessionId).toBe('bound-p')

    mainSessions.add('bound-p')
    const blocked = await tool('alflow_claim_ticket').execute({ ticketId: ticket.id }, exec('another-session'))
    expect(blocked).toMatchObject({ ok: false, error: { code: 'ticket_already_bound' } })
    expect((await ticketOf(ticket.id)).sessionId).toBe('bound-p')

    // 项目 main 是协调者：可以收回本项目内的票。
    const reclaimed = await tool('alflow_claim_ticket').execute({ ticketId: ticket.id }, exec('main-p'))
    expect(reclaimed.ok).toBe(true)
    expect((await ticketOf(ticket.id)).sessionId).toBe('main-p')
  })

  it('同一会话再 claim 同项目的另一张票 → session_already_bound', async () => {
    const first = await service.createTicket({ projectId: projectP, title: '第一张', workflowId: 't-release' })
    const second = await service.createTicket({ projectId: projectP, title: '第二张', workflowId: 't-release' })
    await service.bindSession(first.id, 'bound-p', { hostAuthorized: true })
    mainSessions.add('bound-p')
    // 第二张票清掉默认绑定，让「原绑定冲突」不先命中，只命中「一个会话一张票」。
    await store.update((state) => {
      const t = state.tickets.find((item) => item.id === second.id)!
      delete (t as { sessionId?: string }).sessionId
    })
    const r = await tool('alflow_claim_ticket').execute({ ticketId: second.id }, exec('bound-p'))
    expect(r).toMatchObject({ ok: false, error: { code: 'session_already_bound' } })
    expect((await ticketOf(second.id)).sessionId).toBeUndefined()
  })
})

describe('L-S6：发版票身份校验', () => {
  it('普通流程的票当发版票 → release_ticket_not_release_flow，不写任何东西；发版流程的票正常', async () => {
    const plainRelease = await service.createTicket({ projectId: projectP, title: '普通票', workflowId: 't-plain' })
    const member = await service.createTicket({ projectId: projectP, title: '待发版成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: member.id, to: 'release-wait', actor: 'main' })

    await expect(
      service.recordReleaseCompletion({ releaseTicketId: plainRelease.id, version: '1.0.0', ticketIds: [member.id], actor: 'main' }),
    ).rejects.toMatchObject({ code: 'release_ticket_not_release_flow' })
    const denied = await tool('alflow_record_release').execute(
      { releaseTicketId: plainRelease.id, version: '1.0.0', ticketIds: [member.id] },
      exec('main-p'),
    )
    expect(denied).toMatchObject({ ok: false, error: { code: 'release_ticket_not_release_flow' } })
    expect((await ticketOf(member.id)).status).toBe('release-wait')
    expect((await ticketOf(member.id)).releaseRecord).toBeUndefined()
    expect((await ticketOf(member.id)).completion).toBeUndefined()

    const ok = await service.recordReleaseCompletion({
      releaseTicketId: (await service.createTicket({ projectId: projectP, title: '发版票', workflowId: 't-release' })).id,
      version: '1.0.0',
      ticketIds: [member.id],
      actor: 'main',
    })
    expect(ok.updated).toHaveLength(1)
  })
})

describe('N3-9：归档项目不再算可导入模板的编排会话', () => {
  it('归档项目的 main 与其绑票会话调用 importWorkflow → workflow_caller_not_orchestrator', async () => {
    const qTicket = await service.createTicket({ projectId: projectQ, title: 'Q 票', workflowId: 't-release' })
    await service.bindSession(qTicket.id, 'bound-q', { hostAuthorized: true })
    await service.setProjectArchived(projectQ, true)

    const fresh: WorkflowDef = { templateId: 't-fresh-after-archive', name: '新模板', version: '1', steps: [{ id: 'a', title: 'A' }], edges: [] }
    for (const actorSessionId of ['main-q', 'bound-q']) {
      await expect(service.importWorkflow(fresh, { actorSessionId })).rejects.toMatchObject({
        code: 'workflow_caller_not_orchestrator',
      })
    }
    expect((await service.read()).state.workflows.some((w) => w.templateId === 't-fresh-after-archive')).toBe(false)
  })
})


// ── 安全审查 r1 跟进（第 7 轮）：B1 真实模板发版票身份 / B2 归档项目跨项目绑票 / B3 caller fail-closed ──

const realTemplate = async (file: string): Promise<WorkflowDef> =>
  JSON.parse(await readFile(new URL(`./fixtures/t23/${file}`, import.meta.url), 'utf8')) as WorkflowDef

describe('B1：发版票身份只认显式 kind（真实模板）', () => {
  it('真实 req-flow / software-dev-standard 的票带发版节点也不能当发版票；release-flow 标了 kind=release 才允许', async () => {
    const reqFlow = await realTemplate('req-flow.json')
    const releaseReal = await realTemplate('release-flow.json')
    const sdFlow = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
    await service.importWorkflow(reqFlow)
    await service.importWorkflow(releaseReal)
    await service.importWorkflow(sdFlow)

    const project = (await service.createProject({ name: '真实模板项目', defaultWorkflowId: 'req-flow' })).id
    await service.setProjectWorkflows({ projectId: project, workflowIds: ['req-flow', 'release-flow', 'software-dev-standard'] })
    await service.setMainSession(project, 'main-real', { hostAuthorized: true })

    const reqTicket = await service.createTicket({ projectId: project, title: '需求票', workflowId: 'req-flow' })
    const sdTicket = await service.createTicket({ projectId: project, title: '标准开发票', workflowId: 'software-dev-standard' })
    // 旧判据（awaitingRelease / approvalKind='release' 节点）在真实普通模板上确实命中——所以才会被绕过。
    expect(reqTicket.workflowSteps.some((step) => step.awaitingRelease === true)).toBe(true)
    expect(sdTicket.workflowSteps.some((step) => step.approvalKind === 'release')).toBe(true)
    expect(reqTicket.releaseTicket).toBeUndefined()
    expect(sdTicket.releaseTicket).toBeUndefined()

    for (const releaseTicket of [reqTicket, sdTicket]) {
      await expect(service.recordReleaseCompletion({
        releaseTicketId: releaseTicket.id, version: '1.0.0', ticketIds: [sdTicket.id], actor: 'main',
      })).rejects.toMatchObject({ code: 'release_ticket_not_release_flow' })
    }
    // 拒绝是整体不写：成员票状态、发布记录、完成方式都不变。
    const sdAfterDenied = await ticketOf(sdTicket.id)
    expect(sdAfterDenied.status).toBe(sdTicket.status)
    expect(sdAfterDenied.releaseRecord).toBeUndefined()
    expect(sdAfterDenied.completion).toBeUndefined()

    // 真实的 release-flow 模板在没标 kind 之前也不是发版票（必须显式标记，不按名称 / 节点猜）。
    const unmarkedRelease = await service.createTicket({ projectId: project, title: '未标发版票', workflowId: 'release-flow' })
    expect(unmarkedRelease.releaseTicket).toBeUndefined()
    await expect(service.recordReleaseCompletion({
      releaseTicketId: unmarkedRelease.id, version: '1.0.0', ticketIds: [reqTicket.id], actor: 'main',
    })).rejects.toMatchObject({ code: 'release_ticket_not_release_flow' })

    // 补标口径：importWorkflow(overwrite:true) 带上 kind:'release'；之后新建的票才带显式发版标记。
    await service.importWorkflow({ ...releaseReal, kind: 'release' }, { overwrite: true })
    const markedRelease = await service.createTicket({ projectId: project, title: '发版票', workflowId: 'release-flow' })
    expect(markedRelease.releaseTicket).toBe(true)

    // 成员票（req-flow）到待发版节点；用标了 kind 的 release-flow 票当发版票 → 正常回写。
    await store.update((state) => {
      state.tickets.find((t) => t.id === reqTicket.id)!.status = 'pending-release'
    })
    const ok = await service.recordReleaseCompletion({
      releaseTicketId: markedRelease.id, version: '1.0.0', ticketIds: [reqTicket.id], actor: 'main',
    })
    expect(ok.updated.map((u) => u.ticketId)).toEqual([reqTicket.id])
    expect((await ticketOf(reqTicket.id)).status).toBe('done')
    expect((await ticketOf(reqTicket.id)).releaseRecord?.releaseTicketId).toBe(markedRelease.id)
  })

  it('alflow_import_workflow 透传 kind（补标口径）；非法 kind 被导入边界拒绝', async () => {
    const base = {
      templateId: 't-kind-check', name: '类别检查流程', version: '1',
      steps: [{ id: 'a', title: 'A' }], edges: [],
    }
    const imported = await tool('alflow_import_workflow').execute(
      { workflow: { ...base, kind: 'release' } },
      exec('main-p'),
    )
    expect(imported.ok).toBe(true)
    expect((await service.read()).state.workflows.find((w) => w.templateId === 't-kind-check')?.kind).toBe('release')

    const bad = await tool('alflow_import_workflow').execute(
      { workflow: { ...base, templateId: 't-kind-bad', kind: 'not-a-kind' } },
      exec('main-p'),
    )
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_workflow' } })
    expect((await service.read()).state.workflows.some((w) => w.templateId === 't-kind-bad')).toBe(false)
  })

  it('换流程迁入 kind=release 的流程 → releaseTicket=true；迁出 → 去掉（发版票身份随流程快照走）', async () => {
    const ticket = await service.createTicket({ projectId: projectP, title: '待迁入发版流程', workflowId: 't-plain' })
    expect(ticket.releaseTicket).toBeUndefined()
    const migrated = await service.migrateTicketWorkflow(ticket.id, { targetWorkflowId: 't-release', targetNodeId: 'release-wait' })
    expect(migrated.ticket.releaseTicket).toBe(true)
    const back = await service.migrateTicketWorkflow(ticket.id, { targetWorkflowId: 't-plain', targetNodeId: 'dev' })
    expect(back.ticket.releaseTicket).toBeUndefined()
  })
})

describe('B2：归档项目 / 归档票的会话仍占用原归属，不能跨项目绑票', () => {
  it('归档项目的 main 与绑在归档票上的会话 claim 另一项目的未绑定票 → claim_ticket_project_mismatch，不改绑', async () => {
    const pTicket = await service.createTicket({ projectId: projectP, title: 'P 未绑定票', workflowId: 't-release' })
    await store.update((state) => {
      delete state.tickets.find((t) => t.id === pTicket.id)!.sessionId
    })
    const qTicket = await service.createTicket({ projectId: projectQ, title: 'Q 归档票', workflowId: 't-release' })
    await store.update((state) => {
      const q = state.tickets.find((t) => t.id === qTicket.id)!
      q.sessionId = 'bound-q'
      q.archived = true
    })
    await service.setProjectArchived(projectQ, true)

    for (const sessionId of ['main-q', 'bound-q']) {
      const r = await tool('alflow_claim_ticket').execute({ ticketId: pTicket.id }, exec(sessionId))
      expect(r, sessionId).toMatchObject({ ok: false, error: { code: 'claim_ticket_project_mismatch' } })
    }
    expect((await ticketOf(pTicket.id)).sessionId).toBeUndefined()
  })
})

describe('B3：alflow_merge overrideReason 与 alflow_deploy_preview 按宿主身份解析并 fail-closed', () => {
  it('alflow_merge：parent-only 信封 + overrideReason 解析不出调用方 → main_override_forbidden；currentInitiator 解析出 main → 放行到业务错误', async () => {
    const ticket = await service.createTicket({ projectId: projectP, title: '合并票', workflowId: 't-release' })
    const reason = '用户明确要求覆盖合并策略（测试）'
    const denied = await tool('alflow_merge').execute({ ticketId: ticket.id, overrideReason: reason, confirm: true }, ptcExec())
    expect(denied).toMatchObject({ ok: false, error: { code: 'main_override_forbidden' } })

    // 解析出身份但不是 main（未绑定会话）→ 同样拒绝
    const notMain = await tool('alflow_merge').execute({ ticketId: ticket.id, overrideReason: reason, confirm: true }, exec('unbound-stranger'))
    expect(notMain).toMatchObject({ ok: false, error: { code: 'main_override_forbidden' } })

    // 宿主 currentInitiator 解析出 main-p：override 授权门通过（没有 worktree → 业务错误，不是 main_override_forbidden）
    const ptcHost = hostWithAgents({ currentInitiator: () => ({ id: 'main-p' }), get: () => undefined })
    const ptcTools = new FakeTools()
    registerAlflowTools(ptcTools, service, mainSessions, ptcHost as never)
    const passed = await tool('alflow_merge', ptcTools).execute({ ticketId: ticket.id, overrideReason: reason, confirm: true }, ptcExec())
    expect(passed.ok).toBe(false)
    expect(passed.error?.code).not.toBe('main_override_forbidden')
  })

  it('alflow_deploy_preview：解析不出调用方 → preview_caller_unidentified；非 main 未绑定 / 非当前节点会话 → preview_node_only', async () => {
    const previewFlow: WorkflowDef = {
      templateId: 't-preview-qa',
      name: '预览流程',
      version: '1',
      steps: [{ id: 'qa', title: '质量验收', requiresPreview: true }],
      edges: [],
    }
    await service.importWorkflow(previewFlow)
    await service.setProjectWorkflows({ projectId: projectP, workflowIds: ['t-release', 't-plain', 't-preview-qa'] })
    const ticket = await service.createTicket({ projectId: projectP, title: '预览票', workflowId: 't-preview-qa' })

    const unidentified = await tool('alflow_deploy_preview').execute({ ticketId: ticket.id }, ptcExec())
    expect(unidentified).toMatchObject({ ok: false, error: { code: 'preview_caller_unidentified' } })

    const stranger = await tool('alflow_deploy_preview').execute({ ticketId: ticket.id }, exec('unbound-stranger'))
    expect(stranger).toMatchObject({ ok: false, error: { code: 'preview_node_only' } })

    // 绑定在本票当前节点上的子会话：通过权限门（没配环境模板 → env_template_missing 业务错误）
    await store.update((state) => {
      const t = state.tickets.find((item) => item.id === ticket.id)!
      t.nodeSessions = {
        qa: { agentName: 'qa-agent', sessionId: '', startedAt: Date.now(), round: 1, bindPending: true },
      }
    })
    await service.bindNodeChild(ticket.id, 'qa', 'node-qa-session')
    const child = await tool('alflow_deploy_preview').execute({ ticketId: ticket.id }, exec('node-qa-session'))
    expect(child.ok).toBe(false)
    expect(child.error?.code).not.toBe('preview_node_only')
    expect(child.error?.code).not.toBe('preview_caller_unidentified')

    // 解析出 main：同样通过权限门
    const byMain = await tool('alflow_deploy_preview').execute({ ticketId: ticket.id }, exec('main-p'))
    expect(byMain.ok).toBe(false)
    expect(byMain.error?.code).not.toBe('preview_node_only')
    expect(byMain.error?.code).not.toBe('preview_caller_unidentified')
  })
})

describe('低-4：ticket.bindCreator 面板路径复用 bindSession 校验', () => {
  it('首次写 sessionId 时跨项目会话被拒；宿主授权可绑定未绑定票', async () => {
    const qTicket = await service.createTicket({ projectId: projectQ, title: 'Q 已绑票', workflowId: 't-release' })
    await service.bindSession(qTicket.id, 'bound-q', { hostAuthorized: true })
    const ticket = await service.createTicket({ projectId: projectP, title: '待绑定票', workflowId: 't-release' })
    await store.update((state) => {
      delete state.tickets.find((t) => t.id === ticket.id)!.sessionId
    })
    await expect(service.bindCreator(ticket.id, 'bound-q')).rejects.toMatchObject({ code: 'claim_ticket_project_mismatch' })
    expect((await ticketOf(ticket.id)).sessionId).toBeUndefined()

    const ok = await service.bindCreator(ticket.id, 'fresh-session', 'user', { hostAuthorized: true })
    expect(ok.sessionId).toBe('fresh-session')
    expect(ok.creatorSessionId).toBe('fresh-session')
  })
})

// ── 代码审查 r4 跟进（第 8 轮）：阻断-1 create_ticket / create_subtask 项目归属 / 低-1 同项目归档占用 / SR-M2 edit_workflow ──

describe('阻断-1：create_ticket / create_subtask 校验项目归属（B2 闭环）', () => {
  it('别的项目 main（含归档项目）跨项目 create_ticket → ticket_caller_project_mismatch，不建票', async () => {
    const count = (await service.read()).state.tickets.length
    const byMainP = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectQ, title: '越权建票' }, exec('main-p'))
    expect(byMainP).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect((await service.read()).state.tickets.length).toBe(count)

    // 归档项目的 main 仍占用原归属（B2 原场景）：不能再借 create_ticket 拿到另一个项目的编排权限。
    await service.setProjectArchived(projectP, true)
    const byArchived = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectQ, title: '归档项目越权建票' }, exec('main-p'))
    expect(byArchived).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect((await service.read()).state.tickets.length).toBe(count)
  })

  it('绑定了别的项目票的会话跨项目 create_ticket / create_subtask → ticket_caller_project_mismatch，不写', async () => {
    const qTicket = await service.createTicket({ projectId: projectQ, title: 'Q 票', workflowId: 't-release' })
    await service.bindSession(qTicket.id, 'bound-q', { hostAuthorized: true })
    const pParent = await service.createTicket({ projectId: projectP, title: 'P 父任务', workflowId: 't-plain' })

    const create = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectP, title: '越权建票' }, exec('bound-q'))
    expect(create).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    const sub = await tool('alflow_create_subtask').execute({ parentTicketId: pParent.id, title: '越权子任务' }, exec('bound-q'))
    expect(sub).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })

    const after = (await service.read()).state.tickets
    expect(after.some((t) => t.title === '越权建票')).toBe(false)
    expect(after.some((t) => t.parentId === pParent.id)).toBe(false)
  })

  it('别的项目 main 跨项目 create_subtask 被拒；本项目 main 与本项目绑票会话仍可建子任务', async () => {
    const parent = await service.createTicket({ projectId: projectP, title: 'P 父任务', workflowId: 't-plain' })
    const denied = await tool('alflow_create_subtask').execute({ parentTicketId: parent.id, title: '跨项目子任务' }, exec('main-q'))
    expect(denied).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect((await service.read()).state.tickets.some((t) => t.parentId === parent.id)).toBe(false)

    const ok = await tool('alflow_create_subtask').execute({ parentTicketId: parent.id, title: '本项目子任务' }, exec('main-p'))
    expect(ok.ok).toBe(true)
    expect(ok.ticket.parentId).toBe(parent.id)

    // 绑定了本项目票的编排会话同样可以建子任务（同项目）。
    const otherP = await service.createTicket({ projectId: projectP, title: 'P 另一票', workflowId: 't-plain' })
    await service.bindSession(otherP.id, 'bound-p', { hostAuthorized: true })
    const okBound = await tool('alflow_create_subtask').execute({ parentTicketId: parent.id, title: '绑票会话子任务' }, exec('bound-p'))
    expect(okBound.ok).toBe(true)
  })

  it('解析不出调用会话 → ticket_caller_unidentified（create_ticket / create_subtask 都不写）', async () => {
    const before = (await service.read()).state.tickets.length
    const create = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectP, title: '无身份建票' }, ptcExec())
    expect(create).toMatchObject({ ok: false, error: { code: 'ticket_caller_unidentified' } })
    expect((await service.read()).state.tickets.length).toBe(before)

    const parent = await service.createTicket({ projectId: projectP, title: '父任务', workflowId: 't-plain' })
    const sub = await tool('alflow_create_subtask').execute({ parentTicketId: parent.id, title: '无身份子任务' }, ptcExec())
    expect(sub).toMatchObject({ ok: false, error: { code: 'ticket_caller_unidentified' } })
    expect((await service.read()).state.tickets.some((t) => t.parentId === parent.id)).toBe(false)
  })

  it('PTC resolveRoot 语义不变：子代理 initiator 归属父会话；父会话属于目标项目才放行', async () => {
    const ptcHost = hostWithAgents({
      currentInitiator: () => ({ id: 'ptc-child', session: { header: { origin: 'subagent', parentSession: 'main-p' } } }),
      get: () => undefined,
    })
    const ptcTools = new FakeTools()
    registerAlflowTools(ptcTools, service, mainSessions, ptcHost as never)
    const ok = await tool('alflow_create_ticket', ptcTools).execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectP, title: 'PTC 归父会话' }, ptcExec())
    expect(ok.ok).toBe(true)
    expect(ok.ticket.creatorSessionId).toBe('main-p')

    const denied = await tool('alflow_create_ticket', ptcTools).execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectQ, title: 'PTC 跨项目' }, ptcExec())
    expect(denied).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
  })

  it('服务层纵深：createTicket 传 creatorSessionId 时跨项目占用被拒；同项目已绑票会话仍可再建票', async () => {
    await expect(service.createTicket({ projectId: projectQ, title: '服务层跨项目', creatorSessionId: 'main-p' }))
      .rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })

    const qTicket = await service.createTicket({ projectId: projectQ, title: 'Q 票', workflowId: 't-release' })
    await service.bindSession(qTicket.id, 'bound-q', { hostAuthorized: true })
    await expect(service.createTicket({ projectId: projectP, title: '服务层跨项目绑票会话', creatorSessionId: 'bound-q' }))
      .rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })

    // 同项目：已绑票的会话再建票保持原行为（不引入「一会话一票」）。
    const another = await service.createTicket({ projectId: projectQ, title: '同项目再建', creatorSessionId: 'bound-q' })
    expect(another.sessionId).toBe('bound-q')
  })
})

// ── 代码审查 r6 跟进（第 9 轮）：多项目 main 误拒 / dispatch & autoAdvance 写 ticket.sessionId 归属 ──

describe('阻断-1（r6）：同一会话同时是多个项目的 main，create_ticket 不再误拒', () => {
  it('同时是 P、Q 的 main → 两个项目都能建票（服务层 + 工具层）；只属于单项目的 main 跨项目仍被拒', async () => {
    await service.setMainSession(projectQ, 'main-p', { hostAuthorized: true })

    const byServiceP = await service.createTicket({ projectId: projectP, title: 'P 服务层建票', creatorSessionId: 'main-p' })
    const byServiceQ = await service.createTicket({ projectId: projectQ, title: 'Q 服务层建票', creatorSessionId: 'main-p' })
    expect(byServiceP.sessionId).toBe('main-p')
    expect(byServiceQ.sessionId).toBe('main-p')

    const byToolP = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectP, title: 'P 工具建票' }, exec('main-p'))
    expect(byToolP.ok).toBe(true)
    const byToolQ = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectQ, title: 'Q 工具建票' }, exec('main-p'))
    expect(byToolQ.ok).toBe(true)

    // 只属于一个项目的 main 跨项目仍被拒（阻断-1 原有口径未放宽）。
    const denied = await tool('alflow_create_ticket').execute({ route: { uiDesign: false, devKind: 'backend' }, projectId: projectQ, title: '单项目 main 跨项目' }, exec('main-q'))
    expect(denied).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect((await service.read()).state.tickets.some((t) => t.title === '单项目 main 跨项目')).toBe(false)
  })
})

describe('中-1（r6）：dispatch 写 ticket.sessionId 前校验调用方属于本票项目', () => {
  it('别的项目 main 调 dispatch 不改 ticket.sessionId；本项目 main / 绑票会话仍可写', async () => {
    const t = await service.createTicket({ projectId: projectQ, title: 'Q 待派发票', workflowId: 't-release', autoDispatch: false })
    expect(t.sessionId).toBe('main-q')

    await service.dispatch({ ticketId: t.id, nodeId: 'dev', orchestratorSessionId: 'main-p' })
    expect((await ticketOf(t.id)).sessionId).toBe('main-q')

    // 票上没有 sessionId 时：别的项目 main 也不写，回落到项目 main。
    await store.update((state) => {
      delete (state.tickets.find((x) => x.id === t.id) as { sessionId?: string }).sessionId
    })
    await service.dispatch({ ticketId: t.id, nodeId: 'dev', orchestratorSessionId: 'main-p', force: true })
    expect((await ticketOf(t.id)).sessionId).toBe('main-q')

    // 属于本票项目的绑票编排会话照常写入（bound-q 绑的是本项目的另一张票）。
    const otherQ = await service.createTicket({ projectId: projectQ, title: 'Q 另一票', autoDispatch: false })
    await service.bindSession(otherQ.id, 'bound-q', { hostAuthorized: true })
    await service.dispatch({ ticketId: t.id, nodeId: 'dev', orchestratorSessionId: 'bound-q', force: true })
    expect((await ticketOf(t.id)).sessionId).toBe('bound-q')
  })
})

describe('低-1：同项目占用判定也不排除归档票', () => {
  it('绑在归档票上的会话不能再绑同项目另一张票 → session_already_bound', async () => {
    const first = await service.createTicket({ projectId: projectP, title: '归档票', workflowId: 't-plain' })
    await service.bindSession(first.id, 'bound-p', { hostAuthorized: true })
    await store.update((state) => {
      state.tickets.find((t) => t.id === first.id)!.archived = true
    })
    const second = await service.createTicket({ projectId: projectP, title: '新票', workflowId: 't-plain' })
    await store.update((state) => {
      delete (state.tickets.find((t) => t.id === second.id) as { sessionId?: string }).sessionId
    })
    await expect(service.bindSession(second.id, 'bound-p')).rejects.toMatchObject({ code: 'session_already_bound' })
    expect((await ticketOf(second.id)).sessionId).toBeUndefined()
  })
})

describe('SR-M2：alflow_edit_workflow 按「模板登记在调用方所属项目」校验归属', () => {
  it('调用方项目没登记该模板 → workflow_caller_project_mismatch，模板不变；本项目 main / 绑票会话可以编辑', async () => {
    expect(isIntakeBlockedTool('alflow_edit_workflow')).toBe(true)
    const before = JSON.stringify((await service.read()).state.workflows.find((w) => w.templateId === 't-plain'))
    const denied = await tool('alflow_edit_workflow').execute(
      { workflowId: 't-plain', operations: [{ op: 'rename_workflow', name: '越权改名' }] },
      exec('main-q'),
    )
    expect(denied).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    expect(JSON.stringify((await service.read()).state.workflows.find((w) => w.templateId === 't-plain'))).toBe(before)

    const unidentified = await tool('alflow_edit_workflow').execute(
      { workflowId: 't-plain', operations: [{ op: 'rename_workflow', name: '匿名改名' }] },
      ptcExec(),
    )
    expect(unidentified).toMatchObject({ ok: false, error: { code: 'workflow_caller_unidentified' } })

    const ok = await tool('alflow_edit_workflow').execute(
      { workflowId: 't-plain', operations: [{ op: 'rename_workflow', name: '本项目改名' }] },
      exec('main-p'),
    )
    expect(ok.ok).toBe(true)
    expect(ok.workflow.name).toBe('本项目改名')
    const activities = (await service.read()).state.activities.filter((a) => a.type === 'workflow')
    expect(activities.at(-1)?.text).toContain('编辑流程模板')
    expect(activities.at(-1)?.text).toContain('项目 main 会话')
    expect(activities.at(-1)?.actorSessionId).toBe('main-p')

    const boundTicket = await service.createTicket({ projectId: projectP, title: 'P 绑票会话的票', workflowId: 't-plain' })
    await service.bindSession(boundTicket.id, 'bound-p', { hostAuthorized: true })
    const byBound = await tool('alflow_edit_workflow').execute(
      { workflowId: 't-plain', operations: [{ op: 'rename_workflow', name: '绑票会话改名' }] },
      exec('bound-p'),
    )
    expect(byBound.ok).toBe(true)
  })

  it('模板没登记在任何未归档项目 → 被拒；归档项目的 main 也不再算归属', async () => {
    const orphan: WorkflowDef = {
      templateId: 't-orphan', name: '孤儿模板', version: '1', steps: [{ id: 'a', title: 'A' }], edges: [],
    }
    await service.importWorkflow(orphan)
    const r = await tool('alflow_edit_workflow').execute(
      { workflowId: 't-orphan', operations: [{ op: 'rename_workflow', name: '改' }] },
      exec('main-p'),
    )
    expect(r).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })

    await service.setProjectArchived(projectP, true)
    const denied = await tool('alflow_edit_workflow').execute(
      { workflowId: 't-plain', operations: [{ op: 'rename_workflow', name: '归档项目改名' }] },
      exec('main-p'),
    )
    expect(denied).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
  })
})
