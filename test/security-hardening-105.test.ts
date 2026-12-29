// #105 安全审查 H2：票级主工具「票所属项目」归属校验。
// 覆盖：跨项目 B 绑票会话 / B main 对 A 票的票级主工具全拒且零写入；本项目 main / 绑本项目票放行；
// OSS 导出不含闭源的 alflow_takeover_ticket（下方 @oss-exclude 块），矩阵按已注册工具数自适应（完整版 27 / OSS 26）。
// 覆盖参数（overrideReason / userQuote / attestation / onBehalfOf / skipRemaining / force）不能绕过；
// 节点子代理合法路径与跨项目子代理；归档票绑定会话；M1 换 main 回归；L1 发版票子任务回归；record_release 回归。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { isReleaseTicket } from '../src/domain/completion'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { Ticket, WorkflowDef } from '../src/domain/types'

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
  templateId: 't-h105',
  name: 'H105 流程',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'merge', title: '代码合并', opens_pr: true },
    { id: 'qa', title: '质量验收', requiresPreview: true },
    { id: 'ship', title: '完成' },
  ],
  edges: [
    { from: 'dev', to: 'merge' },
    { from: 'merge', to: 'qa' },
    { from: 'qa', to: 'ship' },
  ],
}

const releaseFlow: WorkflowDef = {
  templateId: 't-h105-release',
  name: 'H105 发版流程',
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
let projectA: string
let projectB: string
let targetA: Ticket
let otherA: Ticket
let archivedA: Ticket
let ticketB: Ticket
let mergeA: Ticket
let previewA: Ticket
let devNodeA: Ticket
let mergeB: Ticket
let previewB: Ticket
let releaseTicket: Ticket
let memberTicket: Ticket

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const ptcExec = () => ({ parent: { tool: 'run_code' }, signal: new AbortController().signal })
const tool = (name: string) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}
const ticketOf = async (id: string) => (await service.read()).state.tickets.find((t) => t.id === id)!
const stateJson = async () => JSON.stringify((await service.read()).state)

const tick = () => Date.now()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-hardening-105-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  await service.importWorkflow(releaseFlow)
  projectA = (await service.createProject({ name: 'A', defaultWorkflowId: 't-h105' })).id
  projectB = (await service.createProject({ name: 'B', defaultWorkflowId: 't-h105' })).id
  await service.setProjectWorkflows({ projectId: projectA, workflowIds: ['t-h105', 't-h105-release'] })
  await service.setProjectWorkflows({ projectId: projectB, workflowIds: ['t-h105', 't-h105-release'] })
  await service.setMainSession(projectA, 'main-a', { hostAuthorized: true })
  await service.setMainSession(projectB, 'main-b', { hostAuthorized: true })

  otherA = await service.createTicket({ projectId: projectA, title: 'A 绑定用票' })
  await service.bindSession(otherA.id, 'bound-a', { hostAuthorized: true })
  archivedA = await service.createTicket({ projectId: projectA, title: 'A 归档票' })
  await service.bindSession(archivedA.id, 'bound-a-archived', { hostAuthorized: true })
  ticketB = await service.createTicket({ projectId: projectB, title: 'B 绑定用票' })
  await service.bindSession(ticketB.id, 'bound-b', { hostAuthorized: true })
  targetA = await service.createTicket({ projectId: projectA, title: 'A 目标票' })

  mergeA = await service.createTicket({ projectId: projectA, title: 'A 合并票' })
  previewA = await service.createTicket({ projectId: projectA, title: 'A 预览票' })
  devNodeA = await service.createTicket({ projectId: projectA, title: 'A 开发票' })
  mergeB = await service.createTicket({ projectId: projectB, title: 'B 合并票' })
  previewB = await service.createTicket({ projectId: projectB, title: 'B 预览票' })

  releaseTicket = await service.createTicket({ projectId: projectA, title: 'A 发版票', workflowId: 't-h105-release' })
  memberTicket = await service.createTicket({ projectId: projectA, title: 'A 发版成员', workflowId: 't-h105-release' })

  const now = tick()
  await store.update((state) => {
    state.tickets.find((t) => t.id === archivedA.id)!.archived = true
    state.tickets.find((t) => t.id === mergeA.id)!.status = 'merge'
    state.tickets.find((t) => t.id === mergeA.id)!.nodeSessions = {
      merge: { agentName: 't-105-merge-1', sessionId: 'node-merge-a', startedAt: now, round: 1, state: 'running' },
    }
    state.tickets.find((t) => t.id === previewA.id)!.status = 'qa'
    state.tickets.find((t) => t.id === previewA.id)!.nodeSessions = {
      qa: { agentName: 't-105-qa-1', sessionId: 'node-qa-a', startedAt: now, round: 1, state: 'running' },
    }
    state.tickets.find((t) => t.id === devNodeA.id)!.nodeSessions = {
      dev: { agentName: 't-105-dev-1', sessionId: 'node-dev-a', startedAt: now, round: 1, state: 'running' },
    }
    state.tickets.find((t) => t.id === mergeB.id)!.status = 'merge'
    state.tickets.find((t) => t.id === mergeB.id)!.nodeSessions = {
      merge: { agentName: 't-105-merge-b-1', sessionId: 'node-merge-b', startedAt: now, round: 1, state: 'running' },
    }
    state.tickets.find((t) => t.id === previewB.id)!.status = 'qa'
    state.tickets.find((t) => t.id === previewB.id)!.nodeSessions = {
      qa: { agentName: 't-105-qa-b-1', sessionId: 'node-qa-b', startedAt: now, round: 1, state: 'running' },
    }
    state.tickets.find((t) => t.id === memberTicket.id)!.status = 'release-wait'
  })

  tools = new FakeTools()
  registerAlflowTools(
    tools,
    service,
    new Set([
      'main-a',
      'main-b',
      'bound-a',
      'bound-b',
      'bound-a-archived',
      'node-merge-a',
      'node-qa-a',
      'node-dev-a',
      'node-merge-b',
      'node-qa-b',
    ]),
  )
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** 票级主工具参数表（#105 PRD §4.1；完整版 27 项，其中 alflow_takeover_ticket 仅闭源，OSS 导出后为 26 项）。 */
const cases = (): Array<{ name: string; args: Record<string, unknown> }> => [
  { name: 'alflow_move_ticket', args: { ticketId: targetA.id, to: 'blocked', reason: 'x' } },
  { name: 'alflow_prepare_worktree', args: { ticketId: targetA.id } },
  { name: 'alflow_merge_check', args: { ticketId: targetA.id } },
  { name: 'alflow_merge', args: { ticketId: targetA.id } },
  { name: 'alflow_record_merge', args: { ticketId: targetA.id, commit: 'b'.repeat(40) } },
  { name: 'alflow_record_deploy', args: { ticketId: targetA.id, summary: 'x', rev: 'a'.repeat(40) } },
  { name: 'alflow_prepare_release', args: { ticketId: targetA.id } },
  { name: 'alflow_execute_release', args: { ticketId: targetA.id } },
  { name: 'alflow_verify_delivery', args: { ticketId: targetA.id } },
  { name: 'alflow_merge_abort', args: { ticketId: targetA.id } },
  { name: 'alflow_revert_merge', args: { ticketId: targetA.id, reason: 'x' } },
  { name: 'alflow_rollback_release', args: { ticketId: targetA.id, reason: 'x' } },
  { name: 'alflow_record_build', args: { ticketId: targetA.id } },
  { name: 'alflow_deploy_check', args: { ticketId: targetA.id } },
  { name: 'alflow_deploy_preview', args: { ticketId: targetA.id } },
  { name: 'alflow_set_ticket_parent', args: { ticketId: targetA.id, parentId: '' } },
  { name: 'alflow_set_ticket_mode', args: { ticketId: targetA.id, mode: 'default' } },
  { name: 'alflow_dispatch', args: { ticketId: targetA.id, nodeId: 'no-such-node' } },
  { name: 'alflow_interrupt_node', args: { ticketId: targetA.id, nodeId: 'dev' } },
  { name: 'alflow_reply_ticket', args: { ticketId: targetA.id, text: 'x', target: 'node', nodeId: 'dev' } },
  { name: 'alflow_bind_node_child', args: { ticketId: targetA.id, nodeId: 'dev', childSessionId: 'child-x' } },
  { name: 'alflow_record_result', args: { ticketId: targetA.id, nodeId: 'dev', status: 'completed', summary: 'x' } },
  { name: 'alflow_record_node_result', args: { ticketId: targetA.id, nodeId: 'dev', status: 'completed', summary: 'x' } },
  { name: 'alflow_commit_worktree', args: { ticketId: targetA.id, message: 'x' } },
  { name: 'alflow_acquire_env', args: { ticketId: targetA.id } },
  { name: 'alflow_release_env', args: { ticketId: targetA.id } },
]

describe('#105 H2：票级主工具项目归属校验', () => {
  it('AC-1 / AC-5：项目 B 绑票会话对 A 票调用全部票级主工具被拒（ticket_caller_project_mismatch）且零写入', async () => {
    // 完整版 27 项；OSS 导出不含闭源 takeover，剩 26 项仍全量覆盖。
    expect(cases()).toHaveLength(tools.registered.has('alflow_takeover_ticket') ? 27 : 26)
    for (const item of cases()) {
      const before = await stateJson()
      const r = await tool(item.name).execute(item.args, exec('bound-b'))
      expect(r, item.name).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
      expect(await stateJson(), `${item.name} 拒绝后状态未变`).toBe(before)
    }
  })

  it('AC-2：项目 B main 对 A 票调用全部票级主工具全部被拒且零写入', async () => {
    for (const item of cases()) {
      const before = await stateJson()
      const r = await tool(item.name).execute(item.args, exec('main-b'))
      expect(r, item.name).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
      expect(await stateJson(), `${item.name} 拒绝后状态未变`).toBe(before)
    }
  })

  it('AC-2：解析不出调用方（parent-only PTC 信封）按新口径拒绝；record_* / commit_* 保留既有身份码，deploy_preview 保留 preview_caller_unidentified', async () => {
    const legacyCodes: Record<string, string> = {
      alflow_record_result: 'record_actor_unbound',
      alflow_record_node_result: 'record_actor_unbound',
      alflow_commit_worktree: 'commit_actor_unbound',
    }
    for (const item of cases()) {
      const r = await tool(item.name).execute(item.args, ptcExec())
      const expected =
        legacyCodes[item.name]
          ?? (item.name === 'alflow_deploy_preview' ? 'preview_caller_unidentified' : 'ticket_caller_unidentified')
      expect(r, item.name).toMatchObject({ ok: false, error: { code: expected } })
    }
  })

  it('AC-3：项目 A main 与绑定 A 任意未归档票的会话调用全部票级主工具不被归属校验拒绝', async () => {
    for (const caller of ['main-a', 'bound-a']) {
      for (const item of cases()) {
        const r = await tool(item.name).execute(item.args, exec(caller))
        const code = String(r?.error?.code ?? '')
        expect(code, `${caller} / ${item.name}`).not.toMatch(/^ticket_caller_/)
      }
    }
  })

  it('AC-4：overrideReason / userQuote / attestation / onBehalfOf / skipRemaining / force 不能绕过归属校验', async () => {
    const crossCases: Array<{ name: string; args: Record<string, unknown> }> = [
      {
        name: 'alflow_merge',
        args: { ticketId: targetA.id, overrideReason: '用户同意合并', force: true },
      },
      {
        name: 'alflow_record_deploy',
        args: {
          ticketId: targetA.id,
          summary: 'x',
          rev: 'a'.repeat(40),
          overrideReason: '用户同意部署',
        },
      },
      { name: 'alflow_prepare_release', args: { ticketId: targetA.id, overrideReason: '用户同意准备发布' } },
      {
        name: 'alflow_move_ticket',
        args: {
          ticketId: targetA.id,
          to: 'blocked',
          reason: 'x',
          overrideReason: '用户同意',
          userQuote: '可以',
          skipRemaining: true,
          skipReason: 'x',
          allowOpenRound: true,
        },
      },
      {
        name: 'alflow_record_result',
        args: {
          ticketId: targetA.id,
          nodeId: 'dev',
          status: 'completed',
          summary: 'x',
          onBehalfOf: { round: 1 },
          attestation: '这是一段足够二十个字的代签依据用于测试绕过',
          overrideReason: '用户同意',
        },
      },
      {
        name: 'alflow_record_node_result',
        args: {
          ticketId: targetA.id,
          nodeId: 'dev',
          status: 'completed',
          summary: 'x',
          onBehalfOf: { round: 1 },
          attestation: '这是一段足够二十个字的代签依据用于测试绕过',
          overrideReason: '用户同意',
        },
      },
    ]
    for (const caller of ['bound-b', 'main-b']) {
      for (const item of crossCases) {
        const before = await stateJson()
        const r = await tool(item.name).execute(item.args, exec(caller))
        expect(r, `${caller} / ${item.name}`).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
        expect(await stateJson(), `${caller} / ${item.name} 零写入`).toBe(before)
      }
    }
  })

  it('AC-6：本票合并节点 / 本票节点 / 本票当前预览节点子会话合法路径不回归', async () => {
    for (const item of [
      { name: 'alflow_merge_check', args: { ticketId: mergeA.id } },
      { name: 'alflow_merge', args: { ticketId: mergeA.id } },
      { name: 'alflow_record_merge', args: { ticketId: mergeA.id, commit: 'b'.repeat(40) } },
    ]) {
      const r = await tool(item.name).execute(item.args, exec('node-merge-a'))
      expect(String(r?.error?.code ?? ''), item.name).not.toMatch(/^ticket_caller_/)
      expect(r?.error?.code, item.name).not.toBe('main_override_forbidden')
    }
    for (const item of [
      { name: 'alflow_record_result', args: { ticketId: devNodeA.id, nodeId: 'dev', status: 'completed', summary: 'x' } },
      { name: 'alflow_record_node_result', args: { ticketId: devNodeA.id, nodeId: 'dev', status: 'completed', summary: 'x' } },
      { name: 'alflow_commit_worktree', args: { ticketId: devNodeA.id, message: 'x' } },
    ]) {
      const r = await tool(item.name).execute(item.args, exec('node-dev-a'))
      expect(String(r?.error?.code ?? ''), item.name).not.toMatch(/^ticket_caller_|^record_|^commit_/)
    }
    const preview = await tool('alflow_deploy_preview').execute({ ticketId: previewA.id }, exec('node-qa-a'))
    expect(preview.ok).toBe(false)
    expect(preview.error?.code).not.toBe('preview_node_only')
    expect(preview.error?.code).not.toBe('preview_caller_unidentified')
    expect(String(preview.error?.code ?? '')).not.toMatch(/^ticket_caller_/)
  })

  it('AC-7：跨项目节点子代理不能借用（合并三件套 / 结果回写 / 提交 / 预览）', async () => {
    const denied: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'alflow_merge_check', args: { ticketId: mergeA.id } },
      { name: 'alflow_merge', args: { ticketId: mergeA.id } },
      { name: 'alflow_record_merge', args: { ticketId: mergeA.id, commit: 'b'.repeat(40) } },
    ]
    for (const item of denied) {
      const before = await stateJson()
      const r = await tool(item.name).execute(item.args, exec('node-merge-b'))
      expect(r, item.name).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
      expect(await stateJson()).toBe(before)
    }
    for (const item of [
      { name: 'alflow_record_result', args: { ticketId: targetA.id, nodeId: 'dev', status: 'completed', summary: 'x' } },
      { name: 'alflow_record_node_result', args: { ticketId: targetA.id, nodeId: 'dev', status: 'completed', summary: 'x' } },
      { name: 'alflow_commit_worktree', args: { ticketId: targetA.id, message: 'x' } },
    ]) {
      const before = await stateJson()
      const r = await tool(item.name).execute(item.args, exec('node-qa-b'))
      expect(r, item.name).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
      expect(await stateJson()).toBe(before)
    }
    const before = await stateJson()
    const preview = await tool('alflow_deploy_preview').execute({ ticketId: previewA.id }, exec('node-qa-b'))
    expect(preview).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect(await stateJson()).toBe(before)
  })

  it('AC-8：绑定在 A 已归档票上的会话对 A 票调用被拒', async () => {
    for (const item of [
      { name: 'alflow_move_ticket', args: { ticketId: targetA.id, to: 'blocked', reason: 'x' } },
      {
        name: 'alflow_record_result',
        args: { ticketId: targetA.id, nodeId: 'dev', status: 'completed', summary: 'x' },
      },
      { name: 'alflow_commit_worktree', args: { ticketId: targetA.id, message: 'x' } },
    ]) {
      const before = await stateJson()
      const r = await tool(item.name).execute(item.args, exec('bound-a-archived'))
      expect(r, item.name).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
      expect(await stateJson()).toBe(before)
    }
  })

  it('AC-9 / AC-10：record_release 保持既有归属与发版校验；跨项目被拒且不写', async () => {
    for (const caller of ['bound-b', 'main-b']) {
      const before = await stateJson()
      const r = await tool('alflow_record_release').execute(
        { releaseTicketId: releaseTicket.id, version: '1.0.0', ticketIds: [memberTicket.id] },
        exec(caller),
      )
      expect(r, caller).toMatchObject({ ok: false, error: { code: 'release_caller_project_mismatch' } })
      expect(await stateJson()).toBe(before)
    }
    const beforeArchived = await stateJson()
    const archived = await tool('alflow_record_release').execute(
      { releaseTicketId: releaseTicket.id, version: '1.0.0', ticketIds: [memberTicket.id] },
      exec('bound-a-archived'),
    )
    expect(archived).toMatchObject({ ok: false, error: { code: 'release_caller_project_mismatch' } })
    expect(await stateJson()).toBe(beforeArchived)

    const ok = await tool('alflow_record_release').execute(
      { releaseTicketId: releaseTicket.id, version: '1.0.0', ticketIds: [memberTicket.id] },
      exec('main-a'),
    )
    expect(ok.ok).toBe(true)
    expect((await ticketOf(memberTicket.id)).releaseRecord?.version).toBe('1.0.0')
  })

  it('AC-11：换 main 后旧 main（不再属于项目、也未绑票）调用被拒', async () => {
    const projectC = (await service.createProject({ name: 'C', defaultWorkflowId: 't-h105' })).id
    await service.setMainSession(projectC, 'old-main-c', { hostAuthorized: true })
    const ticketC = await service.createTicket({ projectId: projectC, title: 'C 票' })
    await store.update((state) => {
      delete state.tickets.find((t) => t.id === ticketC.id)!.sessionId
    })
    await service.setMainSession(projectC, 'new-main-c', { hostAuthorized: true })
    const before = await stateJson()
    const r = await tool('alflow_move_ticket').execute({ ticketId: ticketC.id, to: 'blocked', reason: 'x' }, exec('old-main-c'))
    expect(r).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect(await stateJson()).toBe(before)
  })

  it('AC-12：发版票子任务不能当 releaseTicketId（release_ticket_not_release_flow）且不写', async () => {
    const subtask = await service.createTicket({
      projectId: projectA,
      parentId: releaseTicket.id,
      title: '发版子任务',
      workflowId: 't-h105-release',
    })
    const { state } = await service.read()
    expect(isReleaseTicket(subtask, state.workflows)).toBe(false)
    const before = await stateJson()
    const r = await tool('alflow_record_release').execute(
      { releaseTicketId: subtask.id, version: '1.0.0', ticketIds: [memberTicket.id] },
      exec('main-a'),
    )
    expect(r).toMatchObject({ ok: false, error: { code: 'release_ticket_not_release_flow' } })
    expect(await stateJson()).toBe(before)
  })
})
