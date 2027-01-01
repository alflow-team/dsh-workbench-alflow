// #102 审查 B2 回归：superseded 轮次补 finishedAt 后，critical_node_not_completed / deploy_node_required 不能被静默放开。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const criticalFlow: WorkflowDef = {
  templateId: 't-guard-critical',
  name: 'critical guard',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'crit', title: '关键实现', assigneeRole: 'developer', critical: true },
    { id: 'next', title: '下一步' },
  ],
  edges: [
    { from: 'dev', to: 'crit' },
    { from: 'crit', to: 'next' },
    { from: 'next', to: 'done' },
  ],
}

const deployFlow: WorkflowDef = {
  templateId: 't-guard-deploy',
  name: 'critical deploy guard',
  version: '1',
  steps: [
    { id: 'deploy', title: '部署', assigneeRole: 'ops', critical: true, independent: true, evidence: 'deploy', requiredRoles: ['ops'] },
  ],
  edges: [],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-superseded-guards-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(criticalFlow)
  await service.importWorkflow(deployFlow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-guard-critical' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const getTicket = async (id: string) => (await service.read()).state.tickets.find((t) => t.id === id)!

describe('#102 审查 B2 · superseded 轮次不放开关键节点门禁', () => {
  it('critical 非 gate 节点轮次被取代后，不带 override 流转仍 critical_node_not_completed；带 override 放行', async () => {
    const t = await service.createTicket({ projectId, title: '关键节点票' })
    await service.moveTicket({ ticketId: t.id, to: 'crit', actor: 'main' })
    await service.dispatch({ ticketId: t.id, nodeId: 'crit', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(t.id, 'crit', 'child-crit')
    await service.moveTicket({
      ticketId: t.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'main', reason: '先阻塞',
      mainOverrideReason: '先阻塞，待环境就绪后重新派发',
    })
    const superseded = (await getTicket(t.id)).nodeSessions!.crit!
    expect(superseded.state).toBe('superseded')
    expect(superseded.finishedAt).toBe(superseded.supersededAt)
    expect(superseded.resultStatus).toBeUndefined()
    expect(superseded.verdict).toBeUndefined()
    await service.moveTicket({ ticketId: t.id, to: 'crit', actor: 'main' })

    await expect(service.moveTicket({ ticketId: t.id, to: 'next', actor: 'main' })).rejects.toMatchObject({
      code: 'critical_node_not_completed',
    })
    const moved = await service.moveTicket({
      ticketId: t.id, to: 'next', actor: 'main',
      mainOverrideReason: '关键节点轮次被取代且没有结果，确认直接推进（测试）',
    })
    expect(moved.ticket.status).toBe('next')
  })

  it('critical deploy 节点轮次被取代后，recordDeploy 仍需 override（deploy_node_required）', async () => {
    const p = await service.createProject({ name: 'D', defaultWorkflowId: 't-guard-deploy' })
    const t = await service.createTicket({ projectId: p.id, title: '关键部署' })
    await service.dispatch({ ticketId: t.id, nodeId: 'deploy', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(t.id, 'deploy', 'child-deploy')
    await service.moveTicket({
      ticketId: t.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'main', reason: '等环境',
      mainOverrideReason: '先阻塞等环境就绪',
    })
    const superseded = (await getTicket(t.id)).nodeSessions!.deploy!
    expect(superseded.state).toBe('superseded')
    expect(superseded.finishedAt).toBe(superseded.supersededAt)
    await service.moveTicket({ ticketId: t.id, to: 'deploy', actor: 'main' })
    await expect(service.recordDeploy(t.id, 'main 直接部署')).rejects.toMatchObject({ code: 'deploy_node_required' })
    await expect(
      // #86 S5：rev 必须是 7–40 位 hex（原 'abc123' 只有 6 位，会先报 rev_invalid）；这里用合法长度继续验证 repo_not_set。
      service.recordDeploy(t.id, 'main 直接部署', 'main', { mainOverrideReason: '轮次被取代，确认已按用户要求部署（测试）', rev: 'abc1234' }),
    ).rejects.toMatchObject({ code: 'repo_not_set' })
  })
})
