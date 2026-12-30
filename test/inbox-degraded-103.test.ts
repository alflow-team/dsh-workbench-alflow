// #103 ② 插件侧：未知收件箱类型「退化来源标记」+ migrateInbox 豁免 + 扩展类型已读能力位声明。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-inbox-103',
  name: 'inbox-103',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'dev', title: '开发' },
  ],
  edges: [{ from: 'spec', to: 'dev' }],
}

let root: string
let clock: number
let service: WorkbenchService

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-inbox-103-'))
  clock = 1_700_000_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  await service.importWorkflow(flow)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

async function seededProject() {
  const project = await service.createProject({ name: '退化项目', defaultWorkflowId: flow.templateId })
  const ticket = await service.createTicket({ projectId: project.id, title: '退化票' })
  return { project, ticket }
}


describe('#103 ② sanitizeStore 退化来源标记', () => {
  it('AC-12 未知类型 → task_stuck + degradedFrom（≤40）；sanitize 往返不丢；已知类型不带该字段', async () => {
    const { project, ticket } = await seededProject()
    const base = (await service.read()).state
    const event = (id: string, extra: Record<string, unknown>) => ({
      id,
      ticketId: ticket.id,
      ticketNumber: ticket.number,
      projectId: project.id,
      actor: 'host',
      detail: 'x',
      createdAt: clock,
      read: false,
      ...extra,
    })
    const clean = sanitizeStore({
      ...base,
      inbox: [
        event('unknown', { type: 'future_type' }),
        event('known-stuck', { type: 'task_stuck' }),
        event('known-other', { type: 'user_action_required', degradedFrom: 'future_type' }),
        event('long', { type: `future_${'x'.repeat(60)}` }),
      ],
    })
    const byId = Object.fromEntries((clean.inbox ?? []).map((item) => [item.id, item]))
    expect(byId.unknown).toMatchObject({ type: 'task_stuck', degradedFrom: 'future_type', read: false })
    expect(byId['known-stuck']).not.toHaveProperty('degradedFrom')
    expect(byId['known-other']).not.toHaveProperty('degradedFrom')
    expect(byId.long?.degradedFrom).toHaveLength(40)
    expect(byId.long?.degradedFrom?.startsWith('future_')).toBe(true)

    // 往返：退化事件已落成 task_stuck，再次 sanitize 仍须保留来源类型，否则重启后豁免失效。
    const again = sanitizeStore(JSON.parse(JSON.stringify(clean)) as unknown)
    const roundTripped = (again.inbox ?? []).find((item) => item.id === 'unknown')
    expect(roundTripped).toMatchObject({ type: 'task_stuck', degradedFrom: 'future_type', read: false })
  })
})

describe('#103 ② migrateInbox 豁免退化事件', () => {
  it('AC-13/AC-16 退化事件保留 degradedFrom 并 fail-closed 到 log；task_stuck/timeout 与 main_changed 同口径只留痕', async () => {
    const { project, ticket } = await seededProject()
    const store = (service as any).store
    await store.update((state: any) => {
      state.inbox = [
        { id: 'degraded', type: 'future_type', projectId: project.id, actor: 'host', detail: '未知类型退化', createdAt: clock, read: false },
        { id: 'real-stuck', type: 'task_stuck', ticketId: ticket.id, ticketNumber: ticket.number, projectId: project.id, actor: 'host', detail: 'x', createdAt: clock, read: false },
        { id: 'real-timeout', type: 'task_timeout', ticketId: ticket.id, ticketNumber: ticket.number, projectId: project.id, actor: 'host', detail: 'x', createdAt: clock, read: false },
        { id: 'mc', type: 'main_changed', projectId: project.id, actor: 'host', detail: 'main 会话被替换', createdAt: clock, read: false },
      ]
    })
    // store.update 的 sanitize 已把未知类型退化成 task_stuck 并记录来源。
    const before = Object.fromEntries(((await service.read()).state.inbox ?? []).map((item) => [item.id, item]))
    expect(before.degraded).toMatchObject({ type: 'task_stuck', degradedFrom: 'future_type', read: false })
    // #142：main_changed 已从 InboxType 删除；旧记录在 sanitize 时按未知类型退化为 task_stuck + degradedFrom 留痕。
    expect(before.mc).toMatchObject({ type: 'task_stuck', degradedFrom: 'main_changed', read: false })

    const result = await service.migrateInbox({ now: clock })
    // #130：迁移不改 read（历史 read 保持）；所有不可成为用户待办的旧记录转 log 关闭。
    expect(result.read).toBe(0)
    expect(result.report).toMatchObject({ totalLegacy: 4, keptUser: 0, movedToLog: 4, unknown: 4 })
    const after = Object.fromEntries((await service.listInbox({ recipient: 'all', scope: 'all' })).map((item) => [item.id, item]))
    expect(after.degraded).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log', status: 'resolved', degradedFrom: 'future_type', read: false })
    expect(after['real-stuck']).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log', status: 'resolved', read: false })
    expect(after['real-timeout']).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log', status: 'resolved', read: false })
    expect(after.mc).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log', status: 'resolved', degradedFrom: 'main_changed', read: false })
    expect(await service.listInbox()).toEqual([])
    expect(await service.listMainQueue()).toEqual([])
  })

  it('AC-14 归档项目 / 孤儿票 / 过期退化事件：仍保留 degradedFrom，全部 fail-closed 到 log，不改 read', async () => {
    const { project } = await seededProject()
    const archived = await service.createProject({ name: '归档项目', defaultWorkflowId: flow.templateId })
    const archivedTicket = await service.createTicket({ projectId: archived.id, title: '归档票' })
    await service.setProjectArchived(archived.id, true)
    const store = (service as any).store
    await store.update((state: any) => {
      state.inbox = [
        { id: 'degraded-archived', type: 'future_type', projectId: archived.id, ticketId: archivedTicket.id, ticketNumber: archivedTicket.number, actor: 'host', detail: 'x', createdAt: clock, read: false },
        { id: 'degraded-orphan', type: 'future_type', projectId: project.id, ticketId: 'deleted-ticket', ticketNumber: 99, actor: 'host', detail: 'x', createdAt: clock, read: false },
        { id: 'degraded-expired', type: 'future_type', projectId: project.id, actor: 'host', detail: 'x', createdAt: clock - 8 * 86_400_000, read: false },
        { id: 'degraded-fresh', type: 'future_type', projectId: project.id, actor: 'host', detail: 'x', createdAt: clock, read: false },
      ]
    })
    const result = await service.migrateInbox({ now: clock })
    expect(result.read).toBe(0)
    expect(result.report).toMatchObject({ totalLegacy: 4, keptUser: 0, movedToLog: 4, unknown: 4 })
    const after = Object.fromEntries((await service.listInbox({ recipient: 'all', scope: 'all' })).map((item) => [item.id, item]))
    for (const id of ['degraded-archived', 'degraded-orphan', 'degraded-expired', 'degraded-fresh']) {
      expect(after[id]).toMatchObject({
        messageType: 'log.unknown_legacy', recipient: 'log', status: 'resolved',
        degradedFrom: 'future_type', read: false,
      })
    }
    expect(await service.listInbox()).toEqual([])
  })
})
