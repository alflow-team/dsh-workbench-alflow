import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const userFlow: WorkflowDef = {
  templateId: 't-main-override-user',
  name: 'main represents user',
  version: '1',
  steps: [
    {
      id: 'user-acceptance',
      title: '待用户验收',
      isStart: true,
      gate: true,
      approvalBy: 'user',
      requiresPreview: true,
    },
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
  ],
  edges: [{ from: 'user-acceptance', to: 'req-review', kind: 'reject', label: '需求变更' }],
}

const criticalFlow: WorkflowDef = {
  templateId: 't-main-override-critical',
  name: 'main closes critical work',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', isStart: true, critical: true, assigneeRole: 'developer' },
    { id: 'review', title: '独立审查', critical: true, skippable: false, assigneeRole: 'code_reviewer' },
  ],
  edges: [{ from: 'dev', to: 'review', label: '开发完成' }],
}

let root: string
let service: WorkbenchService

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-main-override-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(userFlow)
  await service.importWorkflow(criticalFlow)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('main 代表用户覆盖工作流策略', () => {
  it('main 给出理由后可直接从待用户验收打回需求评审，并如实记录 main 身份与覆盖依据', async () => {
    const project = await service.createProject({ name: '覆盖项目', defaultWorkflowId: userFlow.templateId })
    const ticket = await service.createTicket({ projectId: project.id, title: '需求变更' })
    expect(ticket.status).toBe('user-acceptance')

    await expect(service.moveTicket({
      ticketId: ticket.id,
      to: 'req-review',
      actor: 'main',
      verdict: 'fail',
    })).rejects.toMatchObject({ code: 'user_approval_required' })

    const moved = await service.moveTicket({
      ticketId: ticket.id,
      to: 'req-review',
      actor: 'main',
      verdict: 'fail',
      mainOverrideReason: '用户明确认为场景和卖点方向需要变化，要求回到需求评审重新提炼。',
    })
    expect(moved.ticket.status).toBe('req-review')
    expect(moved.ticket.acceptance).toMatchObject({
      decision: 'rejected',
      decidedBy: 'main',
      overrideReason: '用户明确认为场景和卖点方向需要变化，要求回到需求评审重新提炼。',
    })
    expect(moved.activity).toMatchObject({
      actor: 'main',
      type: 'transition',
      mainOverride: {
        reason: '用户明确认为场景和卖点方向需要变化，要求回到需求评审重新提炼。',
        bypassed: expect.arrayContaining([
          'user_approval_required',
          'preview_not_current',
          'functional_test_not_passed',
        ]),
      },
    })
    expect(moved.activity.text).toContain('main 授权覆盖')

    const reloaded = new WorkbenchService(createStore(root))
    const persisted = (await reloaded.read()).state
    expect(persisted.tickets.find((item) => item.id === ticket.id)?.acceptance).toMatchObject({
      decidedBy: 'main',
      overrideReason: '用户明确认为场景和卖点方向需要变化，要求回到需求评审重新提炼。',
    })
    expect(persisted.activities.find((item) => item.type === 'acceptance')?.mainOverride).toMatchObject({
      reason: '用户明确认为场景和卖点方向需要变化，要求回到需求评审重新提炼。',
    })
  })

  it('只有 main 能覆盖，且理由必须有实际内容', async () => {
    const project = await service.createProject({ name: '覆盖权限', defaultWorkflowId: userFlow.templateId })
    const ticket = await service.createTicket({ projectId: project.id, title: '权限测试' })

    await expect(service.moveTicket({
      ticketId: ticket.id,
      to: 'req-review',
      actor: 'main',
      verdict: 'fail',
      mainOverrideReason: '打回',
    })).rejects.toMatchObject({ code: 'main_override_reason_too_short', status: 422 })

    await expect(service.moveTicket({
      ticketId: ticket.id,
      to: 'req-review',
      actor: 'product-agent',
      verdict: 'fail',
      mainOverrideReason: '子代理试图覆盖用户验收。',
    })).rejects.toMatchObject({ code: 'main_override_forbidden', status: 403 })

    await expect(service.moveTicket({
      ticketId: ticket.id,
      to: 'req-review',
      actor: 'user',
      verdict: 'fail',
      mainOverrideReason: '非 main 身份试图使用覆盖字段。',
    })).rejects.toMatchObject({ code: 'main_override_forbidden', status: 403 })
  })

  it('main 可凭理由收口关键节点、跳过关键审查并重新打开已完成任务', async () => {
    const project = await service.createProject({ name: '收口项目', defaultWorkflowId: criticalFlow.templateId })
    const ticket = await service.createTicket({ projectId: project.id, title: 'main 收口' })
    expect(ticket.status).toBe('dev')

    const done = await service.moveTicket({
      ticketId: ticket.id,
      to: 'done',
      actor: 'main',
      mainOverrideReason: '用户确认本次只交付本地原型，不需要独立审查，由 main 依据对话收口。',
    })
    expect(done.ticket.status).toBe('done')
    expect(done.ticket.skippedSteps).toEqual([
      expect.objectContaining({ nodeId: 'review', reason: '用户确认本次只交付本地原型，不需要独立审查，由 main 依据对话收口。' }),
    ])
    expect(done.activity.mainOverride?.bypassed).toEqual(expect.arrayContaining([
      'remaining_steps',
      'critical_node_not_completed',
      'critical_node_not_skippable',
    ]))

    const reopened = await service.moveTicket({
      ticketId: ticket.id,
      to: 'dev',
      actor: 'main',
      mainOverrideReason: '用户补充了新的验收要求，明确要求重新打开开发节点继续修改。',
    })
    expect(reopened.ticket.status).toBe('dev')
    expect(reopened.activity.mainOverride?.bypassed).toEqual(expect.arrayContaining([
      'final_status',
      'no_edge',
    ]))
  })
})
