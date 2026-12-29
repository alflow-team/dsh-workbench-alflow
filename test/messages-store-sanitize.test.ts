// #130 代码审查 F3：sanitizeStore 对 canonical 消息按注册表/写入侧同尺子清洗（落盘/重启不丢字段、不 fail-open）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, emptyStore, sanitizeStore } from '../src/store/json-store'
import type { InboxEvent } from '../src/domain/types'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'alflow-msg-sanitize-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }) })

const base = {
  ticketId: 't1', projectId: 'p1', actor: 'host', createdAt: 1000, updatedAt: 1000, read: false, revision: 1,
  source: { actor: 'host', producer: 'test' },
}
const pendingUser = (over: Record<string, unknown>) => ({
  ...base, recipient: 'user', status: 'pending', read: false, ...over,
})
const pendingMain = (over: Record<string, unknown>) => ({
  ...base, recipient: 'main', status: 'pending', read: false, ...over,
})
const action = (label: string, focus: string) => ({ label, target: { focus } })

const sanitizeInbox = (inbox: unknown[]): InboxEvent[] =>
  sanitizeStore({ ...emptyStore(), inbox }).inbox as InboxEvent[]

describe('#130 审查 F3：sanitizeStore canonical 字段往返', () => {
  it('user 事实保留 title/detail/mergedCount/nodeId/action/whatUserMustDo/factKey（不限 legacy type）', () => {
    const entries: Array<Record<string, any>> = [
      pendingUser({
        type: 'user_action_required', messageType: 'user.acceptance', title: '验收标题', detail: '验收正文',
        factKey: 'ticket:t1:acceptance', nodeId: 'review', mergedCount: 3, resolveCondition: 'acceptance.decided',
        whatUserMustDo: '验收当前交付物或打回', action: action('去验收', 'acceptance'),
      }),
      pendingUser({
        type: 'user_action_required', messageType: 'user.question', title: '问题标题', detail: '等待用户决策：选 A 还是 B',
        factKey: 'ticket:t1:question:q1', nodeId: 'dev', resolveCondition: 'question.answered',
        whatUserMustDo: '回答这个问题', action: action('回复', 'reply'),
      }),
      pendingUser({
        type: 'user_action_required', messageType: 'user.release_approval', title: '审批标题', detail: '审批正文',
        factKey: 'ticket:t1:release-approval:plan-1', nodeId: 'release-approval', resolveCondition: 'release.approval_decided',
        whatUserMustDo: '审批当前发布计划', action: action('去审批', 'release-approval'),
      }),
      pendingUser({
        type: 'user_action_required', messageType: 'user.effect_confirm', title: '确认标题', detail: '副作用正文',
        factKey: 'effect:e1', nodeId: 'dev', resolveCondition: 'effect.confirmed',
        whatUserMustDo: '确认副作用结果', action: action('确认结果', 'effect-confirm'),
      }),
    ]
    const out = sanitizeInbox(entries)
    expect(out).toHaveLength(4)
    for (const [index, title] of ['验收标题', '问题标题', '审批标题', '确认标题'].entries()) {
      expect(out[index]!.title).toBe(title)
      expect(out[index]!.recipient).toBe('user')
      expect(out[index]!.status).toBe('pending')
      expect(out[index]!.whatUserMustDo).toBeTruthy()
      expect(out[index]!.action?.label).toBe(entries[index]!.action.label)
      expect(out[index]!.nodeId).toBe(entries[index]!.nodeId)
    }
    expect(out[0]!.mergedCount).toBe(3)
    expect(out[0]!.factKey).toBe('ticket:t1:acceptance')
    expect(out[0]!.resolveCondition).toBe('acceptance.decided')
    expect(out[0]!.detail).toBe('验收正文')
  })

  it('main 事实保留 title / 2000 字 detail / nodeId / round / reason；factKey 201–240 字符不被截断', () => {
    const longFactKey = `ticket:t1:result-missing:review:latest:${'x'.repeat(180)}`
    expect(longFactKey.length).toBeGreaterThan(200)
    const longDetail = '长'.repeat(1500)
    const out = sanitizeInbox([
      pendingMain({
        type: 'user_action_required', messageType: 'main.result_missing', title: '子代理结束但未回写结果',
        detail: longDetail, factKey: longFactKey, nodeId: 'review', round: 2, reason: 'missing_result',
        resolveCondition: 'result.recorded',
      }),
      pendingMain({
        type: 'user_action_required', messageType: 'main.status_conflict', title: '状态漂移',
        detail: '两台设备间来回覆盖', factKey: 'ticket:t1:status-conflict', resolveCondition: 'status.stable',
      }),
      pendingMain({
        type: 'disk_usage', messageType: 'main.disk_usage', title: 'worktree 占用超过阈值',
        detail: '占用 3.2GB', factKey: 'project:p1:disk-usage', resolveCondition: 'disk.cleared',
      }),
    ])
    expect(out).toHaveLength(3)
    expect(out[0]!.title).toBe('子代理结束但未回写结果')
    expect(out[0]!.detail).toBe(longDetail)
    expect(out[0]!.factKey).toBe(longFactKey)
    expect(out[0]!.factKey!.length).toBe(longFactKey.length)
    expect(out[0]!.nodeId).toBe('review')
    expect(out[0]!.round).toBe(2)
    expect(out[0]!.reason).toBe('missing_result')
    expect(out[1]!.title).toBe('状态漂移')
    expect(out[1]!.status).toBe('pending')
    expect(out[2]!.title).toBe('worktree 占用超过阈值')
    expect(out[2]!.recipient).toBe('main')
  })

  it('非法 status / action / resolveCondition fail-closed 到 log.unknown_legacy，不默认 pending', () => {
    const out = sanitizeInbox([
      pendingUser({
        type: 'user_action_required', messageType: 'user.question', title: '状态非法', status: 'bogus',
        factKey: 'ticket:t1:question:bad-status', resolveCondition: 'question.answered',
        whatUserMustDo: '回答这个问题', action: action('回复', 'reply'),
      }),
      pendingUser({
        type: 'user_action_required', messageType: 'user.confirm', title: '动作非法',
        factKey: 'ticket:t1:confirm:dev', resolveCondition: 'user.replied',
        whatUserMustDo: '确认是否按此继续', action: action('去审批', 'release-approval'),
      }),
      pendingUser({
        type: 'user_action_required', messageType: 'user.acceptance', title: '条件非法',
        factKey: 'ticket:t1:acceptance:bad-cond', resolveCondition: 'user.replied',
        whatUserMustDo: '验收当前交付物或打回', action: action('去验收', 'acceptance'),
      }),
      pendingUser({
        type: 'user_action_required', messageType: 'user.review', title: '缺 user 字段',
        factKey: 'ticket:t1:review:dev', resolveCondition: 'user.replied',
      }),
    ])
    expect(out).toHaveLength(4)
    for (const e of out) {
      expect(e.recipient).toBe('log')
      expect(e.status).toBe('resolved')
      expect(e.messageType).toBe('log.unknown_legacy')
      expect(e.resolveCondition).toBe('log.recorded')
      expect(e.degradedMessageType).toBeTruthy()
      expect(e.whatUserMustDo).toBeUndefined()
      expect(e.action).toBeUndefined()
      expect(e.resolutionReason).toBe('invalid_canonical_fields')
    }
    expect(out.map((e) => e.degradedMessageType)).toEqual(['user.question', 'user.confirm', 'user.acceptance', 'user.review'])
    // 用户态筛选不会把这些退化记录当成待办。
    expect(out.filter((e) => e.recipient === 'user' && e.status === 'pending')).toEqual([])
  })

  it('user detail 上限 1000、main/log 上限 2000；非法枚举以外的长度按码点截断', () => {
    const out = sanitizeInbox([
      pendingUser({
        type: 'user_action_required', messageType: 'user.question', detail: '字'.repeat(1500),
        factKey: 'ticket:t1:question:long-detail', resolveCondition: 'question.answered',
        whatUserMustDo: '回答这个问题', action: action('回复', 'reply'),
      }),
      pendingMain({
        type: 'disk_usage', messageType: 'main.disk_usage', detail: '字'.repeat(2500),
        factKey: 'project:p1:disk-usage', resolveCondition: 'disk.cleared',
      }),
    ])
    expect([...out[0]!.detail].length).toBe(1000)
    expect([...out[1]!.detail].length).toBe(2000)
  })

  it('store.update 落盘 + 重新打开：title/mergedCount/factKey 等不丢（每次 update 都会 sanitize）', async () => {
    const store = createStore(root)
    const longFactKey = `ticket:t1:${'f'.repeat(210)}`
    await store.update((state) => {
      state.inbox = [pendingUser({
        id: 'msg_acceptance', type: 'user_action_required', messageType: 'user.acceptance', title: '等待你验收',
        detail: '验收正文', factKey: 'ticket:t1:acceptance', nodeId: 'review', mergedCount: 2,
        resolveCondition: 'acceptance.decided', whatUserMustDo: '验收当前交付物或打回', action: action('去验收', 'acceptance'),
      }) as InboxEvent, pendingMain({
        id: 'msg_missing', type: 'user_action_required', messageType: 'main.result_missing', title: '子代理结束但未回写结果',
        detail: '长'.repeat(1500), factKey: longFactKey, nodeId: 'review',
        resolveCondition: 'result.recorded',
      }) as InboxEvent]
    })
    for (const current of [await store.snapshot(), await createStore(root).snapshot()]) {
      const acc = current.state.inbox!.find((e) => e.messageType === 'user.acceptance')!
      expect(acc.title).toBe('等待你验收')
      expect(acc.mergedCount).toBe(2)
      expect(acc.nodeId).toBe('review')
      expect(acc.action?.label).toBe('去验收')
      expect(acc.status).toBe('pending')
      const missing = current.state.inbox!.find((e) => e.messageType === 'main.result_missing')!
      expect(missing.title).toBe('子代理结束但未回写结果')
      expect(missing.factKey).toBe(longFactKey)
      expect(missing.detail.length).toBe(1500)
    }
  })

  it('N8：降级记录再次 sanitize 幂等，degradedMessageType / degradedFrom 审计字段不丢', () => {
    const first = sanitizeInbox([
      pendingUser({
        type: 'user_action_required', messageType: 'user.question', title: '状态非法', status: 'bogus',
        factKey: 'ticket:t1:question:bad-status', resolveCondition: 'question.answered',
        whatUserMustDo: '回答这个问题', action: action('回复', 'reply'),
      }),
    ])
    expect(first[0]!.messageType).toBe('log.unknown_legacy')
    expect(first[0]!.degradedMessageType).toBe('user.question')
    const second = sanitizeInbox(first)
    expect(second[0]!.messageType).toBe('log.unknown_legacy')
    expect(second[0]!.recipient).toBe('log')
    expect(second[0]!.status).toBe('resolved')
    expect(second[0]!.degradedMessageType).toBe('user.question')
    expect(second[0]!.resolutionReason).toBe('invalid_canonical_fields')
    const third = sanitizeInbox(second)
    expect(third[0]!.degradedMessageType).toBe('user.question')

    // legacy 未知类型（无 canonical messageType）的 degradedFrom 往返同样保留，且仍是 task_stuck 退化事件
    const legacyFirst = sanitizeInbox([{ ...base, id: 'legacy-1', type: 'mystery_legacy_type', detail: 'x', read: false }])
    expect(legacyFirst[0]!.degradedFrom).toBe('mystery_legacy_type')
    const legacySecond = sanitizeInbox(legacyFirst)
    expect(legacySecond[0]!.degradedFrom).toBe('mystery_legacy_type')
    expect(legacySecond[0]!.type).toBe('task_stuck')
  })
})
