// #55 安全审查 SR-B1：alflow_set_project_evidence_policy 必须按 M-S2 做调用方归属校验并记活动来源。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-evidence-caller',
  name: 'evidence caller flow',
  version: '1',
  steps: [{ id: 'dev', title: '开发', assigneeRole: 'developer' }],
  edges: [],
}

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

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let projectP: string
let projectQ: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const policyTool = () => {
  const tool = tools.registered.get('alflow_set_project_evidence_policy')
  if (!tool) throw new Error('alflow_set_project_evidence_policy 未注册')
  return tool
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-evidence-caller-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  projectP = (await service.createProject({ name: 'P', defaultWorkflowId: 't-evidence-caller' })).id
  projectQ = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-evidence-caller' })).id
  await service.setMainSession(projectP, 'main-p', { hostAuthorized: true })
  await service.setMainSession(projectQ, 'main-q', { hostAuthorized: true })
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-p', 'main-q', 'bound-p', 'bound-q', 'stranger']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('#55 安全审查 SR-B1：set_project_evidence_policy 调用方归属', () => {
  it('别的项目的 main 会话 → workflow_caller_project_mismatch；目标项目策略与活动零变化', async () => {
    const before = await service.read()
    const denied = await policyTool().execute({ projectId: projectQ, alternativeEvidence: 'accept' }, exec('main-p'))
    expect(denied).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const after = await service.read()
    expect(after.state.projects.find((entry) => entry.id === projectQ)?.evidencePolicy).toBeUndefined()
    expect(after.state.activities.length).toBe(before.state.activities.length)
    expect(after.state.projects.find((entry) => entry.id === projectP)?.evidencePolicy).toBeUndefined()
  })

  it('绑在别的项目票上的编排会话 → workflow_caller_project_mismatch；不写任何东西', async () => {
    const ticketP = await service.createTicket({ projectId: projectP, title: 'P 的票' })
    // 项目已登记 main（上一用例）→ 新票自动绑给 main；这里按面板显式改绑（#23 R3-2 宿主授权）。
    await service.bindSession(ticketP.id, 'bound-p', { hostAuthorized: true })
    const before = await service.read()
    const denied = await policyTool().execute({ projectId: projectQ, alternativeEvidence: 'accept' }, exec('bound-p'))
    expect(denied).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const after = await service.read()
    expect(after.state.projects.find((entry) => entry.id === projectQ)?.evidencePolicy).toBeUndefined()
    expect(after.state.activities.length).toBe(before.state.activities.length)
  })

  it('解析不出调用会话 → workflow_caller_unidentified；不写任何东西', async () => {
    const before = await service.read()
    const denied = await policyTool().execute({ projectId: projectQ, alternativeEvidence: 'accept' }, exec())
    expect(denied).toMatchObject({ ok: false, error: { code: 'workflow_caller_unidentified' } })
    const after = await service.read()
    expect(after.state.projects.find((entry) => entry.id === projectQ)?.evidencePolicy).toBeUndefined()
    expect(after.state.activities.length).toBe(before.state.activities.length)
  })

  it('本项目 main 成功并记活动来源（会话短 id + actorSessionId）；澄清阶段的会话被 guard 拒', async () => {
    const allowed = await policyTool().execute({ projectId: projectQ, alternativeEvidence: 'accept' }, exec('main-q'))
    expect(allowed).toMatchObject({ ok: true, project: { id: projectQ, evidencePolicy: { alternativeEvidence: 'accept' } } })
    const { state } = await service.read()
    const activity = state.activities.find((entry) => entry.projectId === projectQ && entry.text.includes('替代证据策略'))
    expect(activity).toMatchObject({ actor: 'main', actorSessionId: 'main-q' })
    expect(activity!.text).toContain('由项目 main 会话 main-q 发起')

    // 澄清阶段的会话必须在 guard 层被拒（INTAKE_BLOCKED_TOOLS 已收录该工具）。
    const intakeTools = new FakeTools()
    registerAlflowTools(intakeTools, service, new Set(['main-q']), undefined, { intakeSessions: new Set(['main-q']) })
    expect(intakeTools.guardFn!({ name: 'alflow_set_project_evidence_policy', agent: { sessionId: 'main-q' } } as GuardExecution))
      .toMatch(/需求澄清阶段/)
  })
})
