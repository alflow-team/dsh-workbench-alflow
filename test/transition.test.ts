import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { legalTargets } from '../src/domain/transition'
import type { WorkflowDef } from '../src/domain/types'

// 一个带 gate 的最小流程：spec → review →(pass) done 节点 / review →(fail) spec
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
    { from: 'spec', to: 'review', rules: '需求写完就送审' },
    { from: 'review', to: 'ship', label: '通过', rules: '评审通过才能发布' },
    { from: 'review', to: 'spec', label: '打回', rules: '评审不通过打回' },
  ],
}

let root: string
let service: WorkbenchService
let clock: number

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-flow-'))
  clock = 1_000
  service = new WorkbenchService(createStore(root), () => clock++)
  await service.importWorkflow(flow)
  await service.createProject({ name: 'P', defaultWorkflowId: 't-gate' })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function newTicket() {
  const { state } = await service.read()
  return service.createTicket({ projectId: state.projects[0]!.id, title: '票' })
}

// gate 显式声明打回边（kind=reject）的流程：spec → review(gate) →(pass) ship / review →(fail, reject) spec
const flowReject: WorkflowDef = {
  templateId: 't-gate-reject',
  name: 'gate flow (reject)',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'review', title: '评审', gate: true },
    { id: 'ship', title: '发布' },
  ],
  edges: [
    { from: 'spec', to: 'review' },
    { from: 'review', to: 'ship', label: '通过' },
    { from: 'review', to: 'spec', label: '打回', kind: 'reject' },
  ],
}

async function newRejectTicket() {
  // 一个项目一个流程：要测 reject 模板就建一个默认模板是它的项目，不能在建票时换模板。
  const project = await service.createProject({ name: 'P-reject', defaultWorkflowId: 't-gate-reject' })
  return service.createTicket({ projectId: project.id, title: '票' })
}

describe('gate 打回方向校验（edge.kind = reject）', () => {
  beforeEach(async () => {
    await service.importWorkflow(flowReject)
  })

  it('fail 只能走打回边：走正向边返回 fail_requires_reject，状态不变', async () => {
    const ticket = await newRejectTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'orchestrator', verdict: 'fail' }),
    ).rejects.toMatchObject({ code: 'fail_requires_reject' })
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === ticket.id)!.status).toBe('review')
  })

  it('fail 走打回边 ok', async () => {
    const ticket = await newRejectTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    const back = await service.moveTicket({ ticketId: ticket.id, to: 'spec', actor: 'orchestrator', verdict: 'fail' })
    expect(back.ticket.status).toBe('spec')
  })

  it('pass 不能走打回边：返回 pass_on_reject', async () => {
    const ticket = await newRejectTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'spec', actor: 'orchestrator', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'pass_on_reject' })
  })

  it('fail 时系统态（阻塞 / 取消）不受打回边限制', async () => {
    const ticket = await newRejectTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    const cancelled = await service.moveTicket({ ticketId: ticket.id, to: 'cancelled', actor: 'orchestrator', verdict: 'fail' })
    expect(cancelled.ticket.status).toBe('cancelled')
  })

  it('打回/正向流转都按节点变化条件关闭旧 review 留言，不改写 read', async () => {
    const ticket = await newRejectTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    await service.bindSession(ticket.id, 'main-s', { hostAuthorized: true })
    const { inbox } = await service.notifyUser(ticket.id, {
      title: '请验收', message: '看一眼', kind: 'review',
      whatUserMustDo: '查看并回复', action: { label: '回复', target: { focus: 'reply' } },
    }, 'main-s')

    await service.moveTicket({ ticketId: ticket.id, to: 'spec', actor: 'main', verdict: 'fail', reason: '不通过' })
    let state = (await service.read()).state
    expect(state.inbox!.find((e) => e.id === inbox.id)).toMatchObject({ status: 'resolved', read: false })
    expect((await service.listInbox()).filter((e) => e.ticketId === ticket.id)).toEqual([])

    // 正向流转同样只关闭事实，不改用户读状态（重开后仍为未读）。
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    const { inbox: second } = await service.notifyUser(ticket.id, {
      title: '再看一眼', message: '正文', kind: 'review',
      whatUserMustDo: '查看并回复', action: { label: '回复', target: { focus: 'reply' } },
    }, 'main-s')
    expect(second).toMatchObject({ status: 'pending', read: false })
    await service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'main', verdict: 'pass' })
    state = (await service.read()).state
    expect(state.inbox!.find((e) => e.id === second.id)).toMatchObject({ status: 'resolved', read: false })
  })

  it('老快照没有 kind=reject：fail 仍可走正向边（向后兼容，不强行拦截）', async () => {
    const ticket = await newTicket() // 用默认的 flow（打回边没有 kind）
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'orchestrator', verdict: 'fail' })
    expect(moved.ticket.status).toBe('ship')
  })
})

describe('建票', () => {
  it('显式指定的模板不存在时报错，不静默换模板', async () => {
    const { state } = await service.read()
    await expect(
      service.createTicket({ projectId: state.projects[0]!.id, title: 'x', workflowId: 'no-such-template' }),
    ).rejects.toMatchObject({ code: 'workflow_not_found' })
  })

  it('落入口节点，带模板快照，写 created 活动', async () => {
    const ticket = await newTicket()
    expect(ticket.status).toBe('spec')
    expect(ticket.workflowSteps).toHaveLength(3)
    expect(ticket.number).toBe(1)
    const { state } = await service.read()
    expect(state.activities.at(-1)).toMatchObject({ ticketId: ticket.id, type: 'created', to: 'spec' })
  })

  it('同项目编号递增', async () => {
    await newTicket()
    const second = await newTicket()
    expect(second.number).toBe(2)
  })
})

describe('迁移', () => {
  it('合法目标 = 出边 + 系统态', async () => {
    const ticket = await newTicket()
    expect(await service.legalTargets(ticket.id)).toEqual(['review', 'blocked', 'done', 'cancelled'])
  })

  it('正向边可走，version +1，写 transition 活动', async () => {
    const ticket = await newTicket()
    const { ticket: moved, activity } = await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user', reason: '送审' })
    expect(moved.version).toBe(2)
    expect(activity).toMatchObject({ type: 'transition', from: 'spec', to: 'review', actor: 'user' })
  })

  it('gate 节点的出边必须带 verdict', async () => {
    const ticket = await newTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'orchestrator' })).rejects.toMatchObject({
      code: 'verdict_required',
    })
    const pass = await service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'orchestrator', verdict: 'pass' })
    expect(pass.ticket.status).toBe('ship')
  })

  it('M28 gate 流转省略 verdict 时，自动取最近一次 record_result 的判定', async () => {
    const ticket = await newTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'review' })
    await service.recordResult({ ticketId: ticket.id, nodeId: 'review', status: 'completed', summary: '评审通过', verdict: 'pass' })
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'main' })
    expect(moved.ticket.status).toBe('ship')
  })

  it('逆向边（打回）可走', async () => {
    const ticket = await newTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    const back = await service.moveTicket({ ticketId: ticket.id, to: 'spec', actor: 'orchestrator', verdict: 'fail' })
    expect(back.ticket.status).toBe('spec')
  })

  it('没有边的目标被拒绝，且状态不变', async () => {
    const ticket = await newTicket()
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'user' })).rejects.toMatchObject({
      code: 'no_edge',
    })
    expect((await service.read()).state.tickets[0]?.status).toBe('spec')
  })

  it('进 blocked 记 blockedFrom，只能回原节点或取消', async () => {
    const ticket = await newTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    const blocked = await service.moveTicket({ ticketId: ticket.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'user', reason: '缺信息' })
    expect(blocked.ticket.blockedFrom).toBe('review')
    expect(await service.legalTargets(ticket.id)).toEqual(['review', 'cancelled'])
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'spec', actor: 'user' })).rejects.toMatchObject({
      code: 'blocked_recovery_only',
    })
    const recovered = await service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user' })
    expect(recovered.ticket.blockedFrom).toBeUndefined()
  })

  it('done / cancelled 是终态，不能再迁出', async () => {
    const ticket = await newTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'done', actor: 'user', skipRemaining: true, skipReason: '测试' })
    expect(await service.legalTargets(ticket.id)).toEqual([])
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'spec', actor: 'user' })).rejects.toMatchObject({
      code: 'final_status',
    })
  })

  it('__KEEP_CURRENT__ 不能作为目标', async () => {
    const ticket = await newTicket()
    await expect(service.moveTicket({ ticketId: ticket.id, to: '__KEEP_CURRENT__', actor: 'user' })).rejects.toMatchObject({
      code: 'sentinel_target',
    })
  })

  it('version 不一致返回 409', async () => {
    const ticket = await newTicket()
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user', expectedVersion: 99 }),
    ).rejects.toMatchObject({ code: 'version_conflict', status: 409 })
  })

  it('非法 verdict 被拒绝', async () => {
    const ticket = await newTicket()
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'review', actor: 'user', verdict: 'maybe' as 'pass' }),
    ).rejects.toMatchObject({ code: 'invalid_verdict' })
  })

  it('非法迁移被拒后不写活动', async () => {
    const ticket = await newTicket()
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'user' })).rejects.toBeTruthy()
    const { state } = await service.read()
    expect(state.activities.filter((a) => a.type === 'transition')).toHaveLength(0)
  })
})

describe('legalTargets（纯函数）', () => {
  it('终态返回空', () => {
    expect(legalTargets({ status: 'done', workflowSteps: [], workflowEdges: [] })).toEqual([])
  })
})
