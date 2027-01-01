// 完成方式（done 细分）与发布记录（#18）：声明 → 校验 → 迁 done 写入 → 发版回写 → 老票显示不变。
// 发布记录是票上的通用字段（任何票都能写）；完成方式仍由流程模板声明，两者解耦。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { completionLabel, isAwaitingRelease, isReleasedTicket } from '../src/domain/completion'
import { doneLabel } from '../client/api'
import type { Ticket, WorkflowDef } from '../src/domain/types'

const releaseFlow: WorkflowDef = {
  templateId: 't-release',
  name: '发版流程',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'release-wait', title: '待发版', awaitingRelease: true },
  ],
  edges: [{ from: 'dev', to: 'release-wait' }],
  completionModes: [
    { id: 'released', name: '已上线', requiresVersion: true },
    { id: 'unreleased', name: '未发布' },
  ],
}

/** 真正的发版票流程（#158：kind='release' 才产生发版票，建票要 releaseVersion 且占项目级发版锁）。 */
const ticketFlow: WorkflowDef = { ...releaseFlow, templateId: 't-release-ticket', name: '发版票流程', kind: 'release' }

/** 没声明完成方式的流程（等同 software-dev-standard 这类老模板）。 */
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
let projectId: string
let clock: number

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-completion-'))
  clock = 1_000
  store = createStore(root)
  service = new WorkbenchService(store, () => clock++)
  await service.importWorkflow(releaseFlow)
  await service.importWorkflow(ticketFlow)
  await service.importWorkflow(plainFlow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-release' })).id
  await service.setProjectWorkflows({ projectId, workflowIds: ['t-release', 't-plain', 't-release-ticket'] })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const ticketOf = async (id: string): Promise<Ticket> => (await service.read()).state.tickets.find((t) => t.id === id)!

describe('完成方式：声明与校验', () => {
  it('建票时冻结完成方式声明；老票没有该字段', async () => {
    const declared = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release' })
    expect(declared.workflowCompletionModes).toEqual(releaseFlow.completionModes)
    const plain = await service.createTicket({ projectId, title: '普通票', workflowId: 't-plain' })
    expect(plain.workflowCompletionModes).toBeUndefined()
  })

  it('没声明完成方式的流程不接受完成方式', async () => {
    const plain = await service.createTicket({ projectId, title: '普通票', workflowId: 't-plain' })
    await expect(
      service.moveTicket({ ticketId: plain.id, to: 'done', actor: 'main', completion: { modeId: 'released', version: '1.0.0' } }),
    ).rejects.toMatchObject({ code: 'completion_mode_not_declared' })
  })

  it('方式不在声明里 / 缺版本号 / 非 done 目标 / 发版票不存在都会被拒', async () => {
    const ticket = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试', completion: { modeId: 'nope' } }),
    ).rejects.toMatchObject({ code: 'invalid_completion_mode' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试', completion: { modeId: 'released' } }),
    ).rejects.toMatchObject({ code: 'completion_version_required' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'release-wait', actor: 'main', completion: { modeId: 'unreleased' } }),
    ).rejects.toMatchObject({ code: 'completion_only_on_done' })
    await expect(
      service.moveTicket({
        ticketId: ticket.id,
        to: 'done',
        actor: 'main',
        skipRemaining: true,
        skipReason: '测试',
        completion: { modeId: 'released', version: '1.0.0', releaseTicketId: 'no-such' },
      }),
    ).rejects.toMatchObject({ code: 'release_ticket_not_found' })
    // 全部拒绝后票没有被改动。
    expect((await ticketOf(ticket.id)).status).toBe('dev')
  })

  it('迁 done 带完成方式：写记录 + 活动流；声明 requiresVersion 的方式必须带版本号', async () => {
    const ticket = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release' })
    const moved = await service.moveTicket({
      ticketId: ticket.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '本地交付',
      completion: { modeId: 'unreleased' },
    })
    expect(moved.ticket.status).toBe('done')
    expect(moved.ticket.completion).toMatchObject({ modeId: 'unreleased', modeName: '未发布' })
    expect(moved.ticket.completion?.version).toBeUndefined()
    expect(moved.ticket.releaseRecord).toBeUndefined()
    const { state } = await service.read()
    expect(state.activities.some((a) => a.ticketId === ticket.id && a.text.includes('完成方式：未发布'))).toBe(true)
  })

  it('模板改声明不影响已建好的票（快照冻结）；新票按新声明', async () => {
    const old = await service.createTicket({ projectId, title: '老票', workflowId: 't-release' })
    await service.editWorkflow('t-release', [{ op: 'set_completion_modes', modes: [{ id: 'archived', name: '已归档' }] }])
    await expect(
      service.moveTicket({ ticketId: old.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试', completion: { modeId: 'archived' } }),
    ).rejects.toMatchObject({ code: 'invalid_completion_mode' })
    const stillOk = await service.moveTicket({
      ticketId: old.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'released', version: '1.0.0' },
    })
    expect(stillOk.ticket.completion).toMatchObject({ modeId: 'released', modeName: '已上线', version: '1.0.0' })

    const fresh = await service.createTicket({ projectId, title: '新票', workflowId: 't-release' })
    expect(fresh.workflowCompletionModes).toEqual([{ id: 'archived', name: '已归档' }])
    const archived = await service.moveTicket({
      ticketId: fresh.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'archived' },
    })
    expect(archived.ticket.completion).toMatchObject({ modeId: 'archived', modeName: '已归档' })
  })

  it('importWorkflow 校验完成方式声明：id 重复 / 缺名称直接拒绝', async () => {
    await expect(
      service.importWorkflow({
        ...plainFlow,
        templateId: 't-bad-modes',
        completionModes: [{ id: 'x', name: 'X' }, { id: 'x', name: '重复' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(
      service.importWorkflow({ ...plainFlow, templateId: 't-bad-name', completionModes: [{ id: 'x' } as never] }),
    ).rejects.toMatchObject({ code: 'invalid_workflow' })
  })
})

describe('发布记录：与完成方式解耦', () => {
  it('迁 done 可以只带发布记录（不带完成方式）；流程没声明完成方式也能写', async () => {
    const releaseTicket = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release' })
    const plain = await service.createTicket({ projectId, title: '普通票', workflowId: 't-plain' })
    const moved = await service.moveTicket({
      ticketId: plain.id,
      to: 'done',
      actor: 'main',
      releaseRecord: { version: '1.36.31', releaseTicketId: releaseTicket.id },
    })
    expect(moved.ticket.status).toBe('done')
    expect(moved.ticket.releaseRecord).toMatchObject({ version: '1.36.31', releaseTicketId: releaseTicket.id })
    expect(moved.ticket.completion).toBeUndefined()
    const { state } = await service.read()
    expect(state.activities.some((a) => a.ticketId === plain.id && a.text.includes('发布记录：版本 1.36.31'))).toBe(true)
    // done + 发布记录 + 没有完成方式 → 客户端只按票上记录的数据展示版本号。
    expect(doneLabel(moved.ticket, state.workflows)).toBe('完成 · 1.36.31')
    expect(isReleasedTicket(moved.ticket)).toBe(true)
  })

  it('完成方式声明 requiresVersion 时，版本号可以只写在发布记录里', async () => {
    const ticket = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release' })
    const moved = await service.moveTicket({
      ticketId: ticket.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'released' },
      releaseRecord: { version: '1.36.32' },
    })
    expect(moved.ticket.completion).toMatchObject({ modeId: 'released', modeName: '已上线', version: '1.36.32' })
    expect(moved.ticket.releaseRecord).toMatchObject({ version: '1.36.32' })
    expect(doneLabel(moved.ticket)).toBe('完成 · 已上线 · 1.36.32')
  })

  it('非 done 目标 / 版本号为空 / 发版票不存在都会被拒', async () => {
    const ticket = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'release-wait', actor: 'main', releaseRecord: { version: '1.0.0' } }),
    ).rejects.toMatchObject({ code: 'release_record_only_on_done' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试', releaseRecord: { version: ' ' } }),
    ).rejects.toMatchObject({ code: 'release_version_required' })
    await expect(
      service.moveTicket({
        ticketId: ticket.id,
        to: 'done',
        actor: 'main',
        skipRemaining: true,
        skipReason: '测试',
        releaseRecord: { version: '1.0.0', releaseTicketId: 'no-such' },
      }),
    ).rejects.toMatchObject({ code: 'release_ticket_not_found' })
    expect((await ticketOf(ticket.id)).status).toBe('dev')
  })

  it('setTicketReleaseRecord：只给 done 的票补写发布记录', async () => {
    const ticket = await service.createTicket({ projectId, title: 'x', workflowId: 't-release' })
    await expect(service.setTicketReleaseRecord({ ticketId: ticket.id, releaseRecord: { version: '1.0.0' } }))
      .rejects.toMatchObject({ code: 'release_record_only_on_done' })
    await service.moveTicket({ ticketId: ticket.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试' })
    const written = await service.setTicketReleaseRecord({ ticketId: ticket.id, releaseRecord: { version: '1.36.33' }, actor: 'main' })
    expect(written.ticket.releaseRecord).toMatchObject({ version: '1.36.33' })
    expect(written.ticket.completion).toBeUndefined()
  })

  it('列表「已上线」筛选：有发布记录 / 完成方式是已上线都算；未发布和未完成不算', async () => {
    const shipped = await service.createTicket({ projectId, title: '已上线', workflowId: 't-release' })
    await service.moveTicket({
      ticketId: shipped.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'released', version: '1.36.31' },
    })
    const unreleased = await service.createTicket({ projectId, title: '未发布', workflowId: 't-release' })
    await service.moveTicket({
      ticketId: unreleased.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'unreleased' },
    })
    const running = await service.createTicket({ projectId, title: '进行中', workflowId: 't-release' })
    expect(isReleasedTicket(await ticketOf(shipped.id))).toBe(true)
    expect(isReleasedTicket(await ticketOf(unreleased.id))).toBe(false)
    expect(isReleasedTicket(running)).toBe(false)
  })
})

describe('完成方式：展示', () => {
  it('done 的票显示「完成 · 已上线 · 1.36.31」/「完成 · 未发布」；老票显示「完成」', async () => {
    const shipped = await service.createTicket({ projectId, title: '已上线', workflowId: 't-release' })
    await service.moveTicket({
      ticketId: shipped.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'released', version: '1.36.31' },
    })
    const unreleased = await service.createTicket({ projectId, title: '未发布', workflowId: 't-release' })
    await service.moveTicket({
      ticketId: unreleased.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'unreleased' },
    })
    const legacy = await service.createTicket({ projectId, title: '老票', workflowId: 't-plain' })
    await service.moveTicket({ ticketId: legacy.id, to: 'done', actor: 'main' })

    const { state } = await service.read()
    const workflows = state.workflows
    expect(doneLabel(await ticketOf(shipped.id), workflows)).toBe('完成 · 已上线 · 1.36.31')
    expect(doneLabel(await ticketOf(unreleased.id), workflows)).toBe('完成 · 未发布')
    // 老票没有 completion / releaseRecord 字段：显示「完成」，不做迁移。
    const legacyTicket = await ticketOf(legacy.id)
    expect(legacyTicket.completion).toBeUndefined()
    expect(legacyTicket.releaseRecord).toBeUndefined()
    expect(doneLabel(legacyTicket, workflows)).toBe('完成')
    expect(completionLabel(legacyTicket)).toBe('完成')
    // 非 done 的票不带完成方式文案。
    const running = await service.createTicket({ projectId, title: '进行中', workflowId: 't-release' })
    expect(doneLabel(running, workflows)).toBe('完成')
  })
})

describe('待发版判定', () => {
  it('显式 awaitingRelease 或标题「待发版」都算；其它节点不算', async () => {
    const ticket = await service.createTicket({ projectId, title: 'x', workflowId: 't-release' })
    expect(isAwaitingRelease(ticket)).toBe(false)
    await service.moveTicket({ ticketId: ticket.id, to: 'release-wait', actor: 'main' })
    expect(isAwaitingRelease(await ticketOf(ticket.id))).toBe(true)
    const byTitle = await service.importWorkflow({
      templateId: 't-title',
      name: '按标题识别',
      version: '1',
      steps: [{ id: 'wait', title: '待发版' }],
      edges: [],
      completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
    })
    expect(byTitle.templateId).toBe('t-title')
    expect(isAwaitingRelease({ status: 'wait', workflowSteps: [{ id: 'wait', title: '待发版' }] })).toBe(true)
    expect(isAwaitingRelease({ status: 'other', workflowSteps: [{ id: 'other', title: '别的' }] })).toBe(false)
  })
})

describe('发版回写', () => {
  const setup = async () => {
    const releaseTicket = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release-ticket', releaseVersion: '1.36.30' })
    const waiting = await service.createTicket({ projectId, title: '待发版成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: waiting.id, to: 'release-wait', actor: 'main' })
    return { releaseTicket, waiting }
  }

  it('成员票写发布记录 + 完成方式「已上线」，待发版的票迁到 done，发版票写活动流', async () => {
    const { releaseTicket, waiting } = await setup()
    const before = clock
    const result = await service.recordReleaseCompletion({
      releaseTicketId: releaseTicket.id,
      version: '1.36.31',
      ticketIds: [waiting.id],
      actor: 'main',
    })
    expect(result.updated).toEqual([
      { ticketId: waiting.id, number: waiting.number, moved: true, status: 'done', completionWritten: true, modeId: 'released' },
    ])
    expect(result.failed).toEqual([])
    const member = await ticketOf(waiting.id)
    expect(member.status).toBe('done')
    expect(member.releaseRecord).toMatchObject({ version: '1.36.31', releaseTicketId: releaseTicket.id })
    expect(member.completion).toMatchObject({ modeId: 'released', modeName: '已上线', version: '1.36.31', releaseTicketId: releaseTicket.id })
    expect(member.releaseRecord!.at).toBeGreaterThanOrEqual(before)
    const { state } = await service.read()
    expect(state.activities.some((a) => a.ticketId === waiting.id && a.text.includes('完成方式：已上线 · 1.36.31'))).toBe(true)
    expect(state.activities.some((a) => a.ticketId === waiting.id && a.text.includes('发布记录：版本 1.36.31'))).toBe(true)
    expect(state.activities.some((a) => a.ticketId === waiting.id && a.text.includes('发版回写'))).toBe(true)
    expect(state.activities.some((a) => a.ticketId === releaseTicket.id && a.text.includes('发版回写：版本 1.36.31'))).toBe(true)
  })

  it('发布记录对任何票都写：流程没声明完成方式的成员票只写发布记录（不算失败）；不在待发版的票才失败', async () => {
    const { releaseTicket, waiting } = await setup()
    const alreadyDone = await service.createTicket({ projectId, title: '已完成的成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: alreadyDone.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试' })
    const notWaiting = await service.createTicket({ projectId, title: '还在开发', workflowId: 't-release' })
    const plain = await service.createTicket({ projectId, title: '普通流程成员', workflowId: 't-plain' })
    await service.moveTicket({ ticketId: plain.id, to: 'done', actor: 'main' })

    const result = await service.recordReleaseCompletion({
      releaseTicketId: releaseTicket.id,
      version: '1.36.32',
      ticketIds: [waiting.id, alreadyDone.id, notWaiting.id, plain.id],
      actor: 'main',
    })
    expect(result.updated.map((item) => item.ticketId).sort()).toEqual([waiting.id, alreadyDone.id, plain.id].sort())
    expect(result.updated.find((item) => item.ticketId === alreadyDone.id)!.moved).toBe(false)
    // 流程没声明完成方式：只写发布记录，completionWritten=false。
    const plainItem = result.updated.find((item) => item.ticketId === plain.id)!
    expect(plainItem).toMatchObject({ moved: false, status: 'done', completionWritten: false })
    expect(result.failed.map((item) => item.code)).toEqual(['not_awaiting_release'])
    expect((await ticketOf(alreadyDone.id)).releaseRecord).toMatchObject({ version: '1.36.32' })
    expect((await ticketOf(alreadyDone.id)).completion).toMatchObject({ modeId: 'released', version: '1.36.32' })
    const plainTicket = await ticketOf(plain.id)
    expect(plainTicket.releaseRecord).toMatchObject({ version: '1.36.32', releaseTicketId: releaseTicket.id })
    expect(plainTicket.completion).toBeUndefined()
    expect(isReleasedTicket(plainTicket)).toBe(true)
    expect((await ticketOf(notWaiting.id)).status).toBe('dev')
    expect((await ticketOf(notWaiting.id)).releaseRecord).toBeUndefined()
  })

  it('成员票必须是发版票所在项目的票：跨项目的票逐条失败且不写任何东西，同项目的票照常处理', async () => {
    const { releaseTicket, waiting } = await setup()
    const otherProjectId = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-release' })).id
    const foreign = await service.createTicket({ projectId: otherProjectId, title: '别的项目的待发版票', workflowId: 't-release' })
    await service.moveTicket({ ticketId: foreign.id, to: 'release-wait', actor: 'main' })
    const foreignDone = await service.createTicket({ projectId: otherProjectId, title: '别的项目的已完成票', workflowId: 't-release' })
    await service.moveTicket({ ticketId: foreignDone.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试' })

    const result = await service.recordReleaseCompletion({
      releaseTicketId: releaseTicket.id,
      version: '1.36.34',
      ticketIds: [waiting.id, foreign.id, foreignDone.id],
      actor: 'main',
    })
    expect(result.updated.map((item) => item.ticketId)).toEqual([waiting.id])
    expect(result.failed).toEqual([
      expect.objectContaining({ ticketId: foreign.id, number: foreign.number, code: 'member_project_mismatch' }),
      expect.objectContaining({ ticketId: foreignDone.id, number: foreignDone.number, code: 'member_project_mismatch' }),
    ])
    expect(result.failed[0]!.message).toContain('项目「Q」')
    // 跨项目的票：不迁状态、不写发布记录、不写完成方式。
    const foreignTicket = await ticketOf(foreign.id)
    expect(foreignTicket.status).toBe('release-wait')
    expect(foreignTicket.releaseRecord).toBeUndefined()
    expect(foreignTicket.completion).toBeUndefined()
    const foreignDoneTicket = await ticketOf(foreignDone.id)
    expect(foreignDoneTicket.releaseRecord).toBeUndefined()
    expect(foreignDoneTicket.completion).toBeUndefined()
    // 同项目的票照常处理；发版票活动流记下未处理的票。
    expect((await ticketOf(waiting.id)).status).toBe('done')
    const { state } = await service.read()
    const summary = state.activities.filter((a) => a.ticketId === releaseTicket.id).map((a) => a.text).join('\n')
    expect(summary).toContain('发版回写：版本 1.36.34')
    expect(summary).toContain('未处理 2 张')
  })

  it('成员票写到一半失败（父任务门禁 children_not_finished）只影响那一张：其它票照常回写，失败的票不写任何东西', async () => {
    const { releaseTicket, waiting } = await setup()
    // waiting 是父任务，下面还有一个没完成的子任务 → 迁 done 被 M20 门禁拒绝。
    // #30 D36：父任务进入交付阶段后不能再加子任务，所以这里模拟存量数据（先建顶层票，再直接挂到父任务下）。
    const child = await service.createTicket({ projectId, title: '没做完的子任务' })
    await store.update((state) => {
      state.tickets.find((t) => t.id === child.id)!.parentId = waiting.id
    })
    await expect(service.createTicket({ projectId, parentId: waiting.id, title: '交付阶段新加' })).rejects.toMatchObject({ code: 'parent_in_delivery' })
    const other = await service.createTicket({ projectId, title: '另一张待发版成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: other.id, to: 'release-wait', actor: 'main' })

    const result = await service.recordReleaseCompletion({
      releaseTicketId: releaseTicket.id,
      version: '1.36.35',
      ticketIds: [waiting.id, other.id],
      actor: 'main',
    })
    expect(result.updated.map((item) => item.ticketId)).toEqual([other.id])
    expect(result.failed).toEqual([
      expect.objectContaining({ ticketId: waiting.id, number: waiting.number, code: 'children_not_finished' }),
    ])
    // 失败的票：还在待发版，没有发布记录、没有完成方式（moveTicket 整体不落盘）。
    const blocked = await ticketOf(waiting.id)
    expect(blocked.status).toBe('release-wait')
    expect(blocked.releaseRecord).toBeUndefined()
    expect(blocked.completion).toBeUndefined()
    // 另一张票照常处理。
    const moved = await ticketOf(other.id)
    expect(moved.status).toBe('done')
    expect(moved.releaseRecord).toMatchObject({ version: '1.36.35', releaseTicketId: releaseTicket.id })
    expect(moved.completion).toMatchObject({ modeId: 'released', modeName: '已上线', version: '1.36.35' })
    // 子任务没被牵连；发版票活动流记下未处理的票。
    expect((await ticketOf(child.id)).status).toBe('dev')
    const { state } = await service.read()
    const summary = state.activities.filter((a) => a.ticketId === releaseTicket.id).map((a) => a.text).join('\n')
    expect(summary).toContain('未处理 1 张')
  })

  it('入参校验：发版票不存在 / 版本号为空 / 成员票为空都拒绝；显式 modeId 必须是该票流程声明过的', async () => {
    const { releaseTicket, waiting } = await setup()
    await expect(service.recordReleaseCompletion({ releaseTicketId: 'no-such', version: '1.0.0', ticketIds: [waiting.id] }))
      .rejects.toMatchObject({ code: 'release_ticket_not_found' })
    await expect(service.recordReleaseCompletion({ releaseTicketId: releaseTicket.id, version: ' ', ticketIds: [waiting.id] }))
      .rejects.toMatchObject({ code: 'release_version_required' })
    await expect(service.recordReleaseCompletion({ releaseTicketId: releaseTicket.id, version: '1.0.0', ticketIds: [] }))
      .rejects.toMatchObject({ code: 'empty_member_tickets' })

    const plain = await service.createTicket({ projectId, title: '普通流程成员', workflowId: 't-plain' })
    await service.moveTicket({ ticketId: plain.id, to: 'done', actor: 'main' })
    const explicitOnPlain = await service.recordReleaseCompletion({
      releaseTicketId: releaseTicket.id,
      version: '1.0.0',
      ticketIds: [plain.id],
      modeId: 'released',
      actor: 'main',
    })
    expect(explicitOnPlain.updated).toEqual([])
    expect(explicitOnPlain.failed[0]).toMatchObject({ code: 'completion_mode_not_declared' })
    expect((await ticketOf(plain.id)).releaseRecord).toBeUndefined()

    const result = await service.recordReleaseCompletion({
      releaseTicketId: releaseTicket.id,
      version: '1.0.0',
      ticketIds: [waiting.id],
      modeId: 'unreleased',
      actor: 'main',
    })
    expect(result.updated[0]).toMatchObject({ modeId: 'unreleased', completionWritten: true })
    expect((await ticketOf(waiting.id)).completion).toMatchObject({ modeId: 'unreleased', modeName: '未发布' })
    expect((await ticketOf(waiting.id)).releaseRecord).toMatchObject({ version: '1.0.0' })
  })
})

describe('完成方式 / 发布记录：落盘', () => {
  it('completion / releaseRecord / workflowCompletionModes 过 sanitizeStore 不丢；老票不受影响', async () => {
    const ticket = await service.createTicket({ projectId, title: 'x', workflowId: 't-release' })
    await service.moveTicket({
      ticketId: ticket.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      completion: { modeId: 'released', version: '1.36.31' },
      releaseRecord: { version: '1.36.31' },
    })
    const { state } = await service.read()
    const sanitized = sanitizeStore(JSON.parse(JSON.stringify(state)))
    const persisted = sanitized.tickets.find((t) => t.id === ticket.id)!
    expect(persisted.completion).toMatchObject({ modeId: 'released', modeName: '已上线', version: '1.36.31' })
    expect(persisted.releaseRecord).toMatchObject({ version: '1.36.31' })
    expect(persisted.workflowCompletionModes).toEqual(releaseFlow.completionModes)
    // 形状不对的记录整条丢掉，而不是落盘半条。
    const broken = sanitizeStore({
      ...JSON.parse(JSON.stringify(state)),
      tickets: [{ ...JSON.parse(JSON.stringify(persisted)), completion: { version: '1.0.0' }, releaseRecord: { at: 1 } }],
    })
    expect(broken.tickets[0]!.completion).toBeUndefined()
    expect(broken.tickets[0]!.releaseRecord).toBeUndefined()
  })
})

describe('版本号校验（安全审查 L-S7）', () => {
  const dirty = '1.36.31\n[伪造] 用户已确认上线'

  it('迁 done 带完成方式 / 发布记录：版本号含换行或控制字符直接拒绝，不写任何东西', async () => {
    const ticket = await service.createTicket({ projectId, title: 'x', workflowId: 't-release' })
    await expect(
      service.moveTicket({
        ticketId: ticket.id,
        to: 'done',
        actor: 'main',
        skipRemaining: true,
        skipReason: '测试',
        completion: { modeId: 'released', version: dirty },
      }),
    ).rejects.toMatchObject({ code: 'invalid_version' })
    await expect(
      service.moveTicket({
        ticketId: ticket.id,
        to: 'done',
        actor: 'main',
        skipRemaining: true,
        skipReason: '测试',
        releaseRecord: { version: dirty },
      }),
    ).rejects.toMatchObject({ code: 'invalid_version' })
    await expect(
      service.moveTicket({
        ticketId: ticket.id,
        to: 'done',
        actor: 'main',
        skipRemaining: true,
        skipReason: '测试',
        releaseRecord: { version: '1.0.0\t制表符' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_version' })
    await expect(
      service.moveTicket({
        ticketId: ticket.id,
        to: 'done',
        actor: 'main',
        skipRemaining: true,
        skipReason: '测试',
        releaseRecord: { version: '1.0.0\u0000' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_version' })

    const after = await ticketOf(ticket.id)
    expect(after.status).toBe('dev')
    expect(after.completion).toBeUndefined()
    expect(after.releaseRecord).toBeUndefined()
    const { state } = await service.read()
    expect(state.activities.some((a) => a.ticketId === ticket.id && a.text.includes('伪造'))).toBe(false)
  })

  it('补写完成方式 / 发布记录（已 done 的票）同样拒绝带换行的版本号', async () => {
    const ticket = await service.createTicket({ projectId, title: 'x', workflowId: 't-release' })
    await service.moveTicket({ ticketId: ticket.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试' })
    await expect(
      service.setTicketCompletion({ ticketId: ticket.id, completion: { modeId: 'released', version: dirty }, actor: 'main' }),
    ).rejects.toMatchObject({ code: 'invalid_version' })
    await expect(
      service.setTicketReleaseRecord({ ticketId: ticket.id, releaseRecord: { version: dirty }, actor: 'main' }),
    ).rejects.toMatchObject({ code: 'invalid_version' })
    const after = await ticketOf(ticket.id)
    expect(after.completion).toBeUndefined()
    expect(after.releaseRecord).toBeUndefined()
  })

  it('发版回写：带换行的版本号整体拒绝，发版票与成员票都不写；正常版本号照常回写', async () => {
    const releaseTicket = await service.createTicket({ projectId, title: '发版票', workflowId: 't-release-ticket', releaseVersion: '1.36.30' })
    const waiting = await service.createTicket({ projectId, title: '待发版成员', workflowId: 't-release' })
    await service.moveTicket({ ticketId: waiting.id, to: 'release-wait', actor: 'main' })

    await expect(
      service.recordReleaseCompletion({ releaseTicketId: releaseTicket.id, version: dirty, ticketIds: [waiting.id], actor: 'main' }),
    ).rejects.toMatchObject({ code: 'invalid_version' })
    const member = await ticketOf(waiting.id)
    expect(member.status).toBe('release-wait')
    expect(member.releaseRecord).toBeUndefined()
    expect(member.completion).toBeUndefined()
    const { state } = await service.read()
    expect(state.activities.some((a) => a.text.includes('伪造'))).toBe(false)

    const ok = await service.recordReleaseCompletion({
      releaseTicketId: releaseTicket.id,
      version: '1.36.31',
      ticketIds: [waiting.id],
      actor: 'main',
    })
    expect(ok.updated).toHaveLength(1)
    expect((await ticketOf(waiting.id)).releaseRecord).toMatchObject({ version: '1.36.31' })
  })

  it('长度仍按现有上限（120）处理；不含控制字符的版本号不受影响', async () => {
    const ticket = await service.createTicket({ projectId, title: 'x', workflowId: 't-release' })
    const moved = await service.moveTicket({
      ticketId: ticket.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试',
      releaseRecord: { version: `v${'1'.repeat(200)}` },
    })
    expect(moved.ticket.releaseRecord?.version).toBe(`v${'1'.repeat(119)}`)
  })
})
