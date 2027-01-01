// M30 收件箱标签（纯函数）：类型标签 / 意图标签 / 详情横幅 / 来源；顺带锁定
// 「agent_message 不是系统通知候选」与「非 timeout 事件不再显示成停滞」两个回归点。
import { describe, expect, it } from 'vitest'
import {
  INBOX_BANNER_CLAMP,
  INBOX_TYPE_LABEL,
  agentMessageKindLabel,
  inboxBannerDetail,
  inboxBannerHeadline,
  inboxCountLabel,
  inboxRecentLabel,
  inboxSourceLabel,
  inboxTypeLabel,
} from '../client/inbox-labels'
import type { InboxEvent, InboxType } from '../src/domain/types'

const event = (type: InboxType, over: Partial<InboxEvent> = {}): InboxEvent => ({
  id: `e-${type}`,
  type,
  ticketId: 't1',
  ticketNumber: 7,
  projectId: 'p1',
  actor: 'product_manager',
  detail: '正文',
  createdAt: 1,
  read: false,
  ...over,
})

const message = (over: Partial<InboxEvent> = {}) =>
  event('agent_message', { title: '需求评审完成，请验收 PRD', kind: 'review', detail: 'PRD 在 docs/09。', ...over })

describe('类型标签（Record<InboxType, string> 强制补全）', () => {
  it('7 种现行事件都有中文标签，agent_message = Agent 留言；已废除的 main_changed 只走通用「提醒」', () => {
    expect(Object.keys(INBOX_TYPE_LABEL).sort()).toEqual(
      ['agent_message', 'disk_usage', 'env_failed', 'env_ready', 'task_stuck', 'task_timeout', 'user_action_required'].sort(),
    )
    expect(INBOX_TYPE_LABEL.agent_message).toBe('Agent 留言')
    expect((INBOX_TYPE_LABEL as Record<string, string>).main_changed).toBeUndefined()
    expect(inboxTypeLabel(message())).toBe('Agent 留言')
  })

  it('非 timeout 事件按各自标签显示（修掉详情横幅一律「停滞」的 bug）', () => {
    expect(inboxTypeLabel(event('task_stuck'))).toBe('停滞')
    expect(inboxTypeLabel(event('task_timeout'))).toBe('节点超时')
    expect(inboxTypeLabel(event('user_action_required'))).toBe('需用户决策')
    expect(inboxTypeLabel(event('env_ready'))).toBe('测试环境就绪')
    expect(inboxTypeLabel(event('env_failed'))).toBe('测试环境失败')
    expect(inboxTypeLabel(event('disk_usage'))).toBe('磁盘水位')
    expect(inboxTypeLabel('main_changed' as never)).toBe('提醒')
  })
})

describe('意图标签 / 来源', () => {
  it('review / feedback / info 分别是 请评价 / 请确认 / 进展；没有 kind 时不渲染', () => {
    expect(agentMessageKindLabel('review')).toBe('请评价')
    expect(agentMessageKindLabel('feedback')).toBe('请确认')
    expect(agentMessageKindLabel('info')).toBe('进展')
    expect(agentMessageKindLabel(undefined)).toBeUndefined()
  })

  it('来源显示 main / 子代理名 / agent', () => {
    expect(inboxSourceLabel('main')).toBe('来自 main')
    expect(inboxSourceLabel('product_manager')).toBe('来自 product_manager')
    expect(inboxSourceLabel('agent')).toBe('来自 agent')
    expect(inboxSourceLabel('')).toBe('来自 agent')
  })
})

describe('#58 合并计数徽标 / 最近时间', () => {
  it('count ≥ 2 才显示 ×N；单条 / 缺省不渲染', () => {
    expect(inboxCountLabel(event('env_failed', { count: 4 }))).toBe('×4')
    expect(inboxCountLabel(event('env_failed', { count: 1 }))).toBeUndefined()
    expect(inboxCountLabel(event('env_failed'))).toBeUndefined()
  })

  it('lastAt 比 createdAt 晚超过 60s 才显示「最近 …」', () => {
    expect(inboxRecentLabel(event('env_failed', { createdAt: 1000, lastAt: 1000 + 60_001 }))).toMatch(/^最近 /)
    expect(inboxRecentLabel(event('env_failed', { createdAt: 1000, lastAt: 1000 + 60_000 }))).toBeUndefined()
    expect(inboxRecentLabel(event('env_failed', { createdAt: 1000 }))).toBeUndefined()
  })
})

describe('详情横幅', () => {
  it('agent_message：Agent 留言 · 请评价 · <title>', () => {
    expect(inboxBannerHeadline(message())).toBe('Agent 留言 · 请评价 · 需求评审完成，请验收 PRD')
  })

  it('缺 kind / 缺 title 时降级不报错', () => {
    expect(inboxBannerHeadline(message({ kind: undefined }))).toBe('Agent 留言 · 需求评审完成，请验收 PRD')
    expect(inboxBannerHeadline(message({ title: undefined }))).toBe('Agent 留言 · 请评价')
    expect(inboxBannerHeadline(message({ title: undefined, kind: undefined }))).toBe('Agent 留言')
  })

  it('其它类型用类型标签，不再是「节点超时 ? 节点超时 : 停滞」', () => {
    expect(inboxBannerHeadline(event('task_stuck'))).toBe('停滞')
    expect(inboxBannerHeadline(event('task_timeout'))).toBe('节点超时')
    expect(inboxBannerHeadline(event('user_action_required'))).toBe('需用户决策')
    expect(inboxBannerHeadline(event('env_ready'))).toBe('测试环境就绪')
  })

  it('正文最多 2 行（PRD §7.2，line-clamp 常量供 detail.tsx 使用）', () => {
    expect(INBOX_BANNER_CLAMP).toMatchObject({
      display: '-webkit-box',
      WebkitBoxOrient: 'vertical',
      WebkitLineClamp: 2,
      overflow: 'hidden',
    })
  })

  it('正文：留言超 160 字截断加省略号；不超或非留言原样', () => {
    expect(inboxBannerDetail(message())).toBe('PRD 在 docs/09。')
    expect(inboxBannerDetail(message({ detail: '字'.repeat(160) }))).toHaveLength(160)
    const truncated = inboxBannerDetail(message({ detail: '字'.repeat(161) }))
    expect([...truncated]).toHaveLength(161)
    expect(truncated.endsWith('…')).toBe(true)
    // 其它类型（如 task_stuck 的 detail）不受 160 限制
    expect(inboxBannerDetail(event('task_stuck', { detail: '字'.repeat(300) }))).toHaveLength(300)
  })
})
