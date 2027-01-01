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
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-p', 'main-q', 'bound-p', 'bound-q', 'stranger']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('#161 set_project_evidence_policy：本工作区项目会话直写并留 actorSessionId（不再 host_confirmation_required）；跨项目 / 未识别拒绝', () => {
  it('#161 本工作区项目会话直写生效并记 actorSessionId；别的项目 owner / 无关 / 未识别拒绝且零变化', async () => {
    const ticketP = await service.createTicket({ creatorSessionId: 'main-p', projectId: projectP, title: 'P 的票' })
    await service.bindSession(ticketP.id, 'bound-p', { hostAuthorized: true })
    const ticketQ = await service.createTicket({ creatorSessionId: 'main-q', projectId: projectQ, title: 'Q 的票' })
    await service.bindSession(ticketQ.id, 'bound-q', { hostAuthorized: true })
    const before = await service.read()
    // 别的项目会话（main-q / bound-q）、无关会话、未识别会话：拒绝且策略与活动零变化。
    for (const caller of ['main-q', 'bound-q', 'stranger', undefined]) {
      const denied = await policyTool().execute({ projectId: projectP, alternativeEvidence: 'accept' }, exec(caller))
      expect(denied, String(caller)).toMatchObject({ ok: false })
      expect(denied.error.code, String(caller)).toBe(
        caller === undefined ? 'workflow_caller_unidentified' : 'workflow_caller_project_mismatch',
      )
    }
    const after = await service.read()
    expect(after.state.projects.find((entry) => entry.id === projectP)?.evidencePolicy).toBeUndefined()
    expect(after.state.activities.length).toBe(before.state.activities.length)

    // 本工作区项目会话（bound-p 拥有 P 票）直接写：生效并留 actorSessionId。
    const allowed = await policyTool().execute({ projectId: projectP, alternativeEvidence: 'accept' }, exec('bound-p'))
    expect(allowed).toMatchObject({ ok: true })
    const final = await service.read()
    expect(final.state.projects.find((entry) => entry.id === projectP)?.evidencePolicy).toEqual({ alternativeEvidence: 'accept' })
    const activity = final.state.activities.find((entry) => entry.projectId === projectP && entry.text.includes('替代证据策略'))
    expect(activity?.actorSessionId).toBe('bound-p')
  })

  it('宿主命令路径（service.setProjectEvidencePolicy，无会话）：策略生效并写项目活动', async () => {
    const allowed = await service.setProjectEvidencePolicy(projectQ, 'accept', { actor: 'user' })
    expect(allowed.project).toMatchObject({ id: projectQ, evidencePolicy: { alternativeEvidence: 'accept' } })
    const { state } = await service.read()
    const activity = state.activities.find((entry) => entry.projectId === projectQ && entry.text.includes('替代证据策略'))
    expect(activity).toMatchObject({ actor: 'user' })
  })

  it('澄清阶段的会话仍在 guard 层被拒（INTAKE_BLOCKED_TOOLS 收录该工具）', async () => {
    const intakeTools = new FakeTools()
    registerAlflowTools(intakeTools, service, new Set(['main-q']), undefined, { intakeSessions: new Set(['main-q']) })
    expect(intakeTools.guardFn!({ name: 'alflow_set_project_evidence_policy', agent: { sessionId: 'main-q' } } as GuardExecution))
      .toMatch(/需求澄清阶段/)
  })
})
