// 关键节点：不可跳过、指定角色、独立执行（main 不能代签）、deploy 证据由子代理回写。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { validateWorkflow } from '../src/domain/workflow'
import type { WorkflowDef } from '../src/domain/types'

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string

const criticalFlow: WorkflowDef = {
  templateId: 't-critical',
  name: 'critical',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    {
      id: 'review',
      title: '审查',
      assigneeRole: 'marker_reviewer',
      gate: true,
      critical: true,
      independent: true,
      evidence: 'review',
      requiredRoles: ['marker_reviewer'],
    },
  ],
  edges: [
    { from: 'dev', to: 'review' },
    { from: 'review', to: 'done' },
    { from: 'dev', to: 'done' },
  ],
}

const deployFlow: WorkflowDef = {
  templateId: 't-critical-deploy',
  name: 'critical deploy',
  version: '1',
  steps: [
    {
      id: 'deploy',
      title: '部署',
      assigneeRole: 'ops',
      critical: true,
      independent: true,
      evidence: 'deploy',
      requiredRoles: ['ops'],
    },
  ],
  edges: [],
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-critical-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(criticalFlow)
  await service.importWorkflow(deployFlow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-critical' })
  projectId = p.id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('关键节点配置校验', () => {
  it('critical + skippable / 无角色 / requiredRoles 不匹配都会被拒绝', () => {
    expect(
      validateWorkflow({
        steps: [{ id: 'a', title: 'A', assigneeRole: 'developer', critical: true, skippable: true }],
        edges: [],
      }).errors.join(),
    ).toMatch(/不能设为可跳过/)
    expect(validateWorkflow({ steps: [{ id: 'a', title: 'A', critical: true }], edges: [] }).errors.join()).toMatch(/必须指定负责角色/)
    expect(
      validateWorkflow({
        steps: [{ id: 'a', title: 'A', assigneeRole: 'developer', requiredRoles: ['marker_reviewer'] }],
        edges: [],
      }).errors.join(),
    ).toMatch(/不在 requiredRoles/)
  })
})

describe('关键节点流转', () => {
  it('未执行不能离开；skipRemaining 也不能跳过', async () => {
    const t = await service.createTicket({ projectId, title: '关键节点票' })
    await service.moveTicket({ ticketId: t.id, to: 'review', actor: 'main' })
    await expect(service.moveTicket({ ticketId: t.id, to: 'done', actor: 'main' })).rejects.toMatchObject({
      code: 'critical_node_not_completed',
    })
    const t2 = await service.createTicket({ projectId, title: '跳过票' })
    await expect(
      service.moveTicket({ ticketId: t2.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '想跳过' }),
    ).rejects.toMatchObject({ code: 'critical_node_not_skippable' })
  })

  it('main 不能代签 independent 节点；绑定子会话可以回写，随后可流转', async () => {
    const t = await service.createTicket({ projectId, title: '独立审查' })
    await service.moveTicket({ ticketId: t.id, to: 'review', actor: 'main' })
    const d = await service.dispatch({ ticketId: t.id, nodeId: 'review', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(t.id, 'review', 'child-review')
    await expect(
      service.recordResult(
        { ticketId: t.id, nodeId: 'review', status: 'completed', summary: 'main 代签', verdict: 'pass' },
        { source: 'main', actorSessionId: 'main-1' },
      ),
    ).rejects.toMatchObject({ code: 'self_review_not_allowed' })
    const r = await service.recordResult(
      { ticketId: t.id, nodeId: 'review', status: 'completed', summary: '审查通过', verdict: 'pass' },
      { source: 'node', actorSessionId: 'child-review' },
    )
    expect(r.skipped).toBeUndefined()
    const moved = await service.moveTicket({ ticketId: t.id, to: 'done', actor: 'main' })
    expect(moved.ticket.status).toBe('done')
    expect(d.agentName).toContain('review')
  })

  it('dispatch 的 requiredRoles 不匹配时拒绝', async () => {
    const p = await service.createProject({ name: 'Bad', defaultWorkflowId: 't-critical' })
    const t = await service.createTicket({ projectId: p.id, title: '坏角色' })
    await service.moveTicket({ ticketId: t.id, to: 'review', actor: 'main' })
    // 直接把票快照里的角色改坏，模拟旧模板/手工编辑绕过 import 校验。
    await store.update((state) => {
      const current = state.tickets.find((x) => x.id === t.id)!
      current.workflowSteps.find((x) => x.id === 'review')!.assigneeRole = 'developer'
    })
    await expect(service.dispatch({ ticketId: t.id, nodeId: 'review', orchestratorSessionId: 'main-1' })).rejects.toMatchObject({
      code: 'node_role_mismatch',
    })
  })
})

describe('关键部署节点', () => {
  it('main 不能直接 recordDeploy；部署子代理回写 rev 后才算部署', async () => {
    const p = await service.createProject({ name: 'D', defaultWorkflowId: 't-critical-deploy' })
    const t = await service.createTicket({ projectId: p.id, title: '关键部署' })
    await expect(service.recordDeploy(t.id, 'main 直接部署')).rejects.toMatchObject({ code: 'deploy_node_required' })
    await service.dispatch({ ticketId: t.id, nodeId: 'deploy', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(t.id, 'deploy', 'child-deploy')
    await service.recordResult(
      { ticketId: t.id, nodeId: 'deploy', status: 'completed', summary: '部署完成', rev: 'abc123', branch: 'main' },
      { source: 'node', actorSessionId: 'child-deploy' },
    )
    const after = (await service.read()).state.tickets.find((x) => x.id === t.id)!
    expect(after.deployedRev).toBe('abc123')
    expect(after.deployedBranch).toBe('main')
  })
})
