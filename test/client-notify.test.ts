// M12-E D6：系统通知的候选筛选与增量去重（纯函数）；pending 打开票据的语义。
import { describe, expect, it, vi } from 'vitest'

// #16：通知点击不再走 window 事件 / pending，而是统一 navigateFromUi(open_ticket)。
const navigateFromUi = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../client/navigation', () => ({ navigateFromUi }))
import { diffNotifications, notificationCandidates, requestOpenTicket } from '../client/notify'
import type { Activity, InboxEvent, Ticket } from '../src/domain/types'

const inboxEvent = (over: Partial<InboxEvent> & { id: string }): InboxEvent => ({
  type: 'task_stuck',
  ticketId: 't1',
  ticketNumber: 7,
  actor: 'host',
  detail: '需求评审停留 31 分钟',
  createdAt: 1,
  read: false,
  ...over,
})

const result = (id: string, ticketId?: string): Activity => ({
  id,
  ticketId,
  type: 'result',
  from: 'impl',
  actor: 'dev',
  text: '[pass] 实现完成',
  at: 2,
})

const ticket = (id: string, number: number): Ticket => ({
  id,
  projectId: 'p',
  number,
  title: '登录页',
  description: '',
  status: 'spec',
  priority: 'none',
  workflowId: 't',
  workflowSteps: [{ id: 'spec' }],
  workflowEdges: [],
  labels: [],
  version: 1,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
})

describe('系统通知候选（D6）', () => {
  it('M31：收件箱事件（含历史 task_stuck / task_timeout）不再发系统通知，只发 result', () => {
    const items = notificationCandidates({
      inbox: [
        inboxEvent({ id: 'a', type: 'task_stuck', ticketNumber: 7 }),
        inboxEvent({ id: 'b', type: 'task_timeout', detail: '节点超时 2 天' }),
        inboxEvent({ id: 'c', type: 'user_action_required' }),
        inboxEvent({ id: 'd', type: 'disk_usage', ticketId: undefined, projectId: 'p' }),
      ],
      activities: [result('r1', 't1'), result('r2', undefined), { ...result('r3', 't1'), type: 'comment' }],
      tickets: [ticket('t1', 7)],
    })
    expect(items.map((i) => i.key)).toEqual(['result:r1'])
    expect(items[0]).toMatchObject({ title: '子代理完成', body: '#7 登录页 · [pass] 实现完成', ticketId: 't1' })
  })
})

describe('系统通知增量', () => {
  const state = { inbox: [inboxEvent({ id: 'a' })], activities: [result('r1', 't1')], tickets: [ticket('t1', 7)] }

  it('首次只播种不发（不补发历史事件）；收件箱事件不进候选', () => {
    const seen = new Set<string>()
    expect(diffNotifications(seen, state, true)).toEqual([])
    expect([...seen].sort()).toEqual(['result:r1'])
  })

  it('之后只发新出现的 result；同一事件不重复', () => {
    const seen = new Set<string>()
    diffNotifications(seen, state, true)
    const next = {
      inbox: [inboxEvent({ id: 'a', read: true }), inboxEvent({ id: 'b', type: 'task_timeout' })],
      activities: [result('r1', 't1'), result('r2', 't1')],
      tickets: [ticket('t1', 7)],
    }
    const fresh = diffNotifications(seen, next, false)
    expect(fresh.map((i) => i.key)).toEqual(['result:r2'])
    expect(diffNotifications(seen, next, false)).toEqual([])
  })
})

describe('通知点击 → ui.navigate(open_ticket)', () => {
  it('走统一导航入口，不再发 window 事件 / 记 pending', () => {
    navigateFromUi.mockClear()
    requestOpenTicket('t9')
    expect(navigateFromUi).toHaveBeenCalledWith({ action: 'open_ticket', ticket: 't9' })
  })
})
