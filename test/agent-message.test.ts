// #130 统一消息写入后的 notifyUser 契约：
// main 的 review/feedback → user.review/user.confirm（必填 whatUserMustDo/action）；
// 节点子代理留言 → main.child_question（不直接打扰用户）；info → log.progress；
// 条件关闭不改 read、main 本地 read 不碰 user；旧档按新迁移规则补齐；store 重启字段不丢。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-msg',
  name: 'msg',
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
let projectId: string
let ticketId: string

const TITLE = '需求评审完成，请验收 PRD'
const MESSAGE = 'PRD 在 docs/09；请重点看 §8 验收标准。'
const WHAT = '查看 PRD 并回复验收意见'
const ACTION = { label: '回复', target: { focus: 'reply' } }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-msg-'))
  clock = 1_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-msg' })
  projectId = project.id
  ticketId = (await service.createTicket({ creatorSessionId: 'proj-main', projectId, title: '发留言' })).id
  // #130：review/feedback 只有 main 能直接给用户；节点/匿名调用落 main 队列。
  await service.bindSession(ticketId, 'main-s', { hostAuthorized: true })
})
afterEach(async () => {
  // host 的异步落盘可能还在飞行，rm 加重试避免 ENOTEMPTY
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

const notify = (
  over: Record<string, unknown> = {},
  sessionId = 'main-s',
) => service.notifyUser(ticketId, { title: TITLE, message: MESSAGE, kind: 'review', whatUserMustDo: WHAT, action: ACTION, ...over }, sessionId)

const ticketNow = async () => (await service.read()).state.tickets[0]!
const rawInbox = async () => (await service.read()).state.inbox ?? []

describe('notifyUser 落库（AC61 → #130 main 用户留言）', () => {
  it('写一条 user.review + 一条 comment 活动；返回 deduped / unreadCount', async () => {
    const r = await notify()
    expect(r.deduped).toBe(false)
    expect(r.unreadCount).toBe(1)
    expect(r.inbox).toMatchObject({
      type: 'agent_message',
      messageType: 'user.review',
      recipient: 'user',
      status: 'pending',
      ticketId,
      ticketNumber: 1,
      projectId,
      title: TITLE,
      detail: MESSAGE,
      kind: 'review',
      actor: 'main',
      nodeId: 'spec',
      read: false,
      whatUserMustDo: WHAT,
    })
    expect(r.inbox.factKey).toBe(`ticket:${ticketId}:review:spec`)
    expect(r.inbox.action).toMatchObject({ kind: 'reply', label: '回复', target: { surface: 'ticket', ticketId, focus: 'reply' } })
    expect(r.inbox.createdAt).toBe(clock)
    expect(r.activity).toMatchObject({ type: 'comment', actor: 'main' })
    expect(r.activity?.text).toContain('📨')
    expect(r.activity?.text).toContain(TITLE)
    expect(await service.listInbox()).toHaveLength(1)
    // 不是 main 队列消息
    expect(await service.listInbox({ recipient: 'main' })).toEqual([])
  })

  it('非阻塞：status / version / waitReason / updatedAt 都不变，不写 transition / result 活动', async () => {
    const before = await ticketNow()
    // 时钟往前走：如果 notifyUser 改了 updatedAt，这里会露出来。
    clock += 5_000
    await notify()
    const after = await ticketNow()
    for (const key of ['status', 'version', 'waitReason', 'assigneeRole', 'updatedAt'] as const) {
      expect(after[key]).toEqual(before[key])
    }
    expect(after.updatedAt).toBe(1_000_000)
    const activities = (await service.read()).state.activities
    expect(activities.filter((a) => a.type === 'transition' || a.type === 'result')).toEqual([])
    // #55：bindSession 自动继承编排会话会写一条「编排会话继承」评论；notifyUser 只多写一条评论。
    expect(activities.filter((a) => a.type === 'comment' && !a.text.startsWith('编排会话继承'))).toHaveLength(1)
  })

  it('节点子代理 review 不直接到用户：落 main.child_question；info 只留痕 log.progress', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    const node = await notify({ title: '请转达用户', message: '看下登录页' }, 'child-1')
    expect(node.inbox).toMatchObject({
      messageType: 'main.child_question', recipient: 'main', status: 'pending', actor: 'dev-agent', nodeId: 'dev',
    })
    expect(await service.listInbox()).toEqual([])
    const info = await notify({ title: '进展', message: '做了一半', kind: 'info' })
    expect(info.inbox).toMatchObject({ messageType: 'log.progress', recipient: 'log', status: 'resolved' })
    expect(await service.listInbox()).toEqual([])
  })

  it('节点子代理 review 不直接到用户：落 main.child_question；info 只留痕 log.progress', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    const node = await notify({ title: '请转达用户', message: '看下登录页' }, 'child-1')
    expect(node.inbox).toMatchObject({
      messageType: 'main.child_question', recipient: 'main', status: 'pending', actor: 'dev-agent', nodeId: 'dev',
    })
    expect(await service.listInbox()).toEqual([])
    const info = await notify({ title: '进展', message: '做了一半', kind: 'info' })
    expect(info.inbox).toMatchObject({ messageType: 'log.progress', recipient: 'log', status: 'resolved' })
    expect(await service.listInbox()).toEqual([])
  })
})

describe('参数校验与错误码（AC63 → #130）', () => {
  const bad: Array<[string, Record<string, unknown>, string, number]> = [
    ['kind 不在枚举（blocked）', { kind: 'blocked' }, 'invalid_kind', 422],
    ['kind 为空', { kind: '' }, 'invalid_kind', 422],
    ['title 为空', { title: '   ' }, 'empty_title', 422],
    ['title 41 字', { title: '字'.repeat(41) }, 'title_too_long', 422],
    ['message 为空', { message: '  ' }, 'empty_message', 422],
    ['message 1001 字', { message: '字'.repeat(1001) }, 'message_too_long', 422],
  ]
  for (const [name, over, code, status] of bad) {
    it(name, async () => {
      await expect(notify(over)).rejects.toMatchObject({ code, status })
    })
  }

  it('边界值：title 40 字 / message 1000 字可以写入', async () => {
    const r = await notify({ title: '字'.repeat(40), message: '字'.repeat(1000) })
    expect(r.inbox.title).toHaveLength(40)
    expect(r.inbox.detail).toHaveLength(1000)
  })

  it('review/feedback 缺 whatUserMustDo 或 action → 422', async () => {
    await expect(service.notifyUser(ticketId, { title: TITLE, message: MESSAGE, kind: 'review', action: ACTION }, 'main-s'))
      .rejects.toMatchObject({ code: 'what_user_must_do_required', status: 422 })
    await expect(service.notifyUser(ticketId, { title: TITLE, message: MESSAGE, kind: 'review', whatUserMustDo: WHAT }, 'main-s'))
      .rejects.toMatchObject({ code: 'action_required', status: 422 })
  })

  it('任务不存在 → 404；已归档任务 / 项目 → 422', async () => {
    await expect(service.notifyUser('nope', { title: TITLE, message: MESSAGE, kind: 'review', whatUserMustDo: WHAT, action: ACTION })).rejects.toMatchObject({
      code: 'ticket_not_found',
      status: 404,
    })
    await service.setTicketArchived(ticketId, true)
    await expect(notify()).rejects.toMatchObject({ code: 'ticket_archived', status: 422 })
    await service.setTicketArchived(ticketId, false)
    await service.setProjectArchived(projectId, true)
    await expect(notify()).rejects.toMatchObject({ code: 'project_archived', status: 422 })
  })

  it('校验顺序：kind 先于 title / message / 任务存在', async () => {
    await expect(service.notifyUser('nope', { title: '', message: '', kind: 'blocked' })).rejects.toMatchObject({ code: 'invalid_kind' })
    await expect(service.notifyUser('nope', { title: '', message: '', kind: 'review' })).rejects.toMatchObject({ code: 'empty_title' })
  })
})

describe('事实键幂等、合并更新与上限', () => {
  it('同票同节点同 kind 同内容：deduped=true、同 id、不写活动', async () => {
    const first = await notify()
    const again = await notify()
    expect(again.deduped).toBe(true)
    expect(again.merged).toBe(false)
    expect(again.inbox.id).toBe(first.inbox.id)
    expect(again.activity).toBeUndefined()
    expect(again.unreadCount).toBe(1)
    expect(await service.listInbox()).toHaveLength(1)
    // #55：bindSession 自动继承编排会话会写一条「编排会话继承」评论；notifyUser 只多写一条评论。
    expect((await service.read()).state.activities.filter((a) => a.type === 'comment' && !a.text.startsWith('编排会话继承'))).toHaveLength(1)
  })

  it('同 kind 改正文 → 同 id 合并、revision 递增；改 kind → 新 user.confirm；已读后同内容不重新提醒', async () => {
    const first = await notify()
    const changed = await notify({ message: 'PRD 已更新，请重新查看 §8。' })
    expect(changed.deduped).toBe(false)
    expect(changed.merged).toBe(true)
    expect(changed.inbox.id).toBe(first.inbox.id)
    expect(changed.inbox.revision).toBe(2)
    expect(changed.inbox.detail).toBe('PRD 已更新，请重新查看 §8。')
    expect(changed.inbox.read).toBe(false)

    const otherKind = await notify({ kind: 'feedback', whatUserMustDo: '确认是否按此继续', action: { label: '去确认', target: { focus: 'confirm' } } })
    expect(otherKind.inbox.messageType).toBe('user.confirm')
    expect(otherKind.inbox.id).not.toBe(first.inbox.id)

    expect(await service.markUserInboxRead('all')).toEqual({ marked: 2, rejected: 0 })
    expect(await service.listInbox()).toEqual([])
    const afterRead = await notify({ message: 'PRD 已更新，请重新查看 §8。' })
    expect(afterRead.deduped).toBe(true)
    expect(afterRead.inbox.id).toBe(first.inbox.id)
    expect(afterRead.inbox.read).toBe(true)
    expect(afterRead.unreadCount).toBe(0)
  })

  it('每票 5 条未读上限：第 6 条 429；用户读掉一条后可以再发', async () => {
    // 直接经统一写入造 5 条其它节点的 user.review（模拟历史/其它来源堆积的未读）。
    for (let index = 0; index < 5; index++) {
      await service.pushMessage({
        messageType: 'user.review',
        factKey: `seed-review-${index}`,
        ticketId,
        ticketNumber: 1,
        projectId,
        nodeId: `other-${index}`,
        title: `旧待办 ${index}`,
        detail: `m${index}`,
        actor: 'host',
        whatUserMustDo: '查看并回复',
        action: { label: '回复', target: { focus: 'reply' } },
      })
    }
    await expect(notify()).rejects.toMatchObject({ code: 'inbox_quota_exceeded', status: 429 })
    const firstId = (await service.listInbox({ unreadOnly: false }))[0]!.id
    expect(await service.markUserInboxRead([firstId])).toEqual({ marked: 1, rejected: 0 })
    const accepted = await notify()
    expect(accepted.inbox.messageType).toBe('user.review')
    expect(await service.listInbox()).toHaveLength(5)
  })

  it('host 自动续跑只留 log.auto_resume，不占用户未读额度、不参与 main 留言幂等', async () => {
    const resumed = await service.notifyAutoResume({ ticketId, nodeId: 'spec', round: 1, count: 1, reason: 'gone', detail: 'host 自动续跑留言' })
    expect(resumed.created).toBe(true)
    const host = (await rawInbox()).find((e) => e.messageType === 'log.auto_resume')!
    expect(host).toBeDefined()
    expect(host).toMatchObject({ recipient: 'log', status: 'resolved' })
    expect((await service.listInbox({ recipient: 'log', scope: 'all' })).filter((e) => e.messageType === 'log.auto_resume'))
      .toEqual([expect.objectContaining({ messageType: 'log.auto_resume' })])

    // 用与 host 留言完全相同的标题 / 正文由 main 发 review：不复用 log 事实，也不占用户额度。
    const third = await notify({ title: host.title!, message: host.detail })
    expect(third.deduped).toBe(false)
    expect(third.inbox.id).not.toBe(host.id)
    expect(third.inbox.actor).toBe('main')
    expect(third.unreadCount).toBe(1)
    // 同内容重复只命中用户留言自身幂等
    const fourth = await notify({ title: host.title!, message: host.detail })
    expect(fourth.deduped).toBe(true)
    // 再改正文：合并同一条，仍只占 1 条用户未读
    const fifth = await notify({ title: host.title!, message: `${host.detail}（补充）` })
    expect(fifth.merged).toBe(true)
    expect(fifth.unreadCount).toBe(1)
    expect(await service.listInbox()).toHaveLength(1)
  })

  it('actor 解析：匿名 → main.child_question；编排会话 / 项目 main → user；节点会话 → main.child_question + nodeId；已归档轮次不能留言', async () => {
    const anon = await service.notifyUser(ticketId, { title: '匿名', message: 'a', kind: 'review', whatUserMustDo: WHAT, action: ACTION })
    expect(anon.inbox).toMatchObject({ actor: 'agent', messageType: 'main.child_question', recipient: 'main', status: 'pending' })
    expect(anon.inbox.nodeId).toBe('spec')

    const main = await notify({ title: '主线', message: 'b' })
    expect(main.inbox).toMatchObject({ actor: 'main', messageType: 'user.review', recipient: 'user' })

    // #142：改绑 / 换 owner 后旧创建者不是 owner，只能发给当前 owner（落 main 队列，不直接打扰用户）。
    expect((await notify({ title: '旧创建者', message: 'c' }, 'proj-main')).inbox).toMatchObject({
      actor: 'agent', messageType: 'main.child_question', recipient: 'main',
    })

    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    expect((await notify({ title: '本节点', message: 'd' }, 'child-1')).inbox).toMatchObject({
      actor: 'dev-agent', nodeId: 'dev', messageType: 'main.child_question', recipient: 'main',
    })

    // 同一节点再派发一轮：上一轮的会话 id 进 nodeHistory。归属仍能解析（节点 + 代理名），
    // 但已归档轮次的会话不能再留言 / 回写（PRD §3.4 / §3.5，审查 F2：之前被当成未绑定会话放行）。
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-2', round: 2 })
    expect(await service.sessionRoundBinding('child-1')).toMatchObject({ ticketId, nodeId: 'dev', agentName: 'dev-agent', round: 1, superseded: true })
    await expect(notify({ title: '上一轮', message: 'e' }, 'child-1')).rejects.toMatchObject({ code: 'round_superseded', status: 409 })
    expect((await notify({ title: '本轮', message: 'e' }, 'child-2')).inbox).toMatchObject({ actor: 'dev-agent', nodeId: 'dev', messageType: 'main.child_question' })

    expect((await notify({ title: '陌生会话', message: 'f' }, 'other-session')).inbox).toMatchObject({
      actor: 'agent', messageType: 'main.child_question', recipient: 'main',
    })
  })
})

describe('条件关闭与用户读状态（#130 取代旧「自动标已读」）', () => {
  it('节点流转关闭 user.question（status 关闭），read 仍为 false，不产生 task_stuck', async () => {
    await service.askUser(ticketId, '请决定 A 还是 B')
    const before = (await rawInbox()).find((e) => e.messageType === 'user.question')!
    expect(before).toMatchObject({ recipient: 'user', status: 'pending', read: false })
    await service.moveTicket({ ticketId, to: 'dev', actor: 'u' })
    const events = await rawInbox()
    const question = events.find((e) => e.id === before.id)!
    expect(question).toMatchObject({ status: 'resolved', read: false })
    expect(question.resolvedAt).toBeDefined()
    // 默认用户收件箱只返回 user pending
    expect(await service.listInbox()).toEqual([])
    expect(events.some((e) => e.type === 'task_stuck')).toBe(false)
  })

  it('回写结果不吞掉 main 队列的节点留言（仍为 pending，read 未变）', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    const noted = await notify({ title: '开发完成，请验收', message: '看下登录页。' }, 'child-1')
    expect(noted.inbox.messageType).toBe('main.child_question')
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '做完了' })
    const queue = await service.listMainQueue({ ticketId })
    const found = queue.find((e) => e.id === noted.inbox.id)
    expect(found).toMatchObject({ recipient: 'main', status: 'pending', read: false })
  })

  it('手动结束轮次不改写用户读状态，也不吞掉 main.child_question', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    const noted = await notify({ title: '请转达', message: '看下登录页。' }, 'child-1')
    await service.finishNodeRound(ticketId, 'dev', '手动结束')
    const after = (await rawInbox()).find((e) => e.id === noted.inbox.id)
    expect(after).toMatchObject({ recipient: 'main', status: 'pending', read: false })
  })

  it('迁移/巡检不替代用户读：user.review 不被 TTL 关闭；main 不能代用户标已读，用户读仍可清掉', async () => {
    const noted = await notify()
    const migrated = await service.migrateInbox({ now: clock + 8 * 86_400_000 })
    expect(migrated.report.totalLegacy).toBe(0)
    expect(migrated.read).toBe(0)
    expect((await rawInbox()).find((e) => e.id === noted.inbox.id)).toMatchObject({ status: 'pending', read: false })
    expect(await service.markInboxRead('all')).toEqual({ marked: 0, rejected: 0, skipped: 0 })
    expect(await service.listInbox()).toHaveLength(1)
    expect(await service.markUserInboxRead('all')).toEqual({ marked: 1, rejected: 0 })
    expect(await service.listInbox()).toEqual([])
  })
})

describe('store 持久化与旧档兼容（AC69 的本地部分）', () => {
  it('title / kind / nodeId / actor 经 store 读写不丢（重启后仍在）', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    const noted = await notify({ title: '开发完成，请验收', message: '看下登录页。' }, 'child-1')
    const reopened = new WorkbenchService(createStore(root))
    const queue = await reopened.listMainQueue()
    const event = queue.find((e) => e.id === noted.inbox.id)
    expect(event).toMatchObject({
      type: 'agent_message',
      messageType: 'main.child_question',
      recipient: 'main',
      title: '开发完成，请验收',
      nodeId: 'dev',
      actor: 'dev-agent',
      read: false,
      status: 'pending',
    })
  })

  it('旧 agent_message 缺 kind 按旧口径回退 info→log.progress；未知 task_stuck→log，均不成为用户待办', async () => {
    const store = (service as unknown as { store: { update(fn: (s: any) => void): Promise<unknown> } }).store
    await store.update((s: any) => {
      s.inbox = [
        { id: 'legacy-msg', type: 'agent_message', ticketId, ticketNumber: 1, actor: 'main', detail: '旧留言', createdAt: clock, read: false },
        { id: 'legacy-stuck', type: 'task_stuck', ticketId, ticketNumber: 1, actor: 'host', detail: '停滞', createdAt: clock, read: false },
      ]
    })
    await service.migrateInbox()
    const all = await service.listInbox({ recipient: 'all', scope: 'all' })
    const events = new Map(all.map((e) => [e.id, e]))
    expect(events.get('legacy-msg')).toMatchObject({ messageType: 'log.progress', recipient: 'log', status: 'resolved', kind: 'info' })
    expect(events.get('legacy-msg')?.title).toBeUndefined()
    expect(events.get('legacy-stuck')).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log', status: 'resolved' })
    expect(events.get('legacy-stuck')?.kind).toBeUndefined()
    expect(all.filter((e) => e.recipient === 'user' && e.status === 'pending')).toEqual([])
  })

  it('旧 agent_message 带 kind 时按新分类补齐；title 只保留在 agent_message 兼容类型上', async () => {
    const store = (service as unknown as { store: { update(fn: (s: any) => void): Promise<unknown> } }).store
    await store.update((s: any) => {
      s.inbox = [
        { id: 'msg', type: 'agent_message', ticketId, ticketNumber: 1, actor: 'main', detail: '留言', title: '标题', kind: 'feedback', nodeId: 'spec', createdAt: clock, read: false },
        { id: 'stuck', type: 'task_stuck', ticketId, ticketNumber: 1, actor: 'host', detail: '停滞', title: '不该有', kind: 'review', nodeId: 'x', createdAt: clock, read: false },
        { id: 'disk', type: 'disk_usage', projectId, actor: 'host', detail: '磁盘', title: '不该有', kind: 'info', nodeId: 'y', createdAt: clock, read: false },
      ]
    })
    await service.migrateInbox()
    const all = await service.listInbox({ recipient: 'all', scope: 'all' })
    const events = new Map(all.map((e) => [e.id, e]))
    const msg = events.get('msg')!
    expect(['user.review', 'user.confirm', 'main.child_question']).toContain(msg.messageType)
    if (msg.recipient === 'user') expect(msg).toMatchObject({ title: '标题', nodeId: 'spec', whatUserMustDo: expect.any(String) })
    else expect(msg).toMatchObject({ title: '标题', nodeId: 'spec' })
    expect(events.get('stuck')).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log' })
    expect(events.get('disk')).toMatchObject({ messageType: 'main.disk_usage', recipient: 'main' })
  })

  it('1000 字正文（emoji 占两个 UTF-16 单元）重启后不被截断', async () => {
    const message = '✅'.repeat(1000)
    const r = await notify({ title: '长正文', message })
    expect([...r.inbox.detail]).toHaveLength(1000)
    const reopened = new WorkbenchService(createStore(root))
    const [event] = await reopened.listInbox()
    expect([...(event?.detail ?? '')]).toHaveLength(1000)
  })
})
