// M30：收件箱标签的共享映射（列表 / 详情横幅 / 单测共用）。
// Record<InboxType, string> 会在新增类型时被 tsc 强制补全；之前详情横幅写死了
// 「task_timeout ? 节点超时 : 停滞」，env_ready / user_action_required / agent_message 全被标成「停滞」。
import type { CSSProperties } from 'react'
import {
  AGENT_MESSAGE_KIND_LABEL,
  type AgentMessageKind,
  type InboxEvent,
  type InboxType,
} from '../src/domain/types'

export const INBOX_TYPE_LABEL: Partial<Record<InboxType, string>> = {
  task_timeout: '节点超时',
  task_stuck: '停滞',
  user_action_required: '需用户决策',
  disk_usage: '磁盘水位',
  env_ready: '测试环境就绪',
  env_failed: '测试环境失败',
  agent_message: 'Agent 留言',
}

export function inboxTypeLabel(event: Pick<InboxEvent, 'type'>): string {
  return INBOX_TYPE_LABEL[event.type] ?? '提醒'
}

/** 留言意图标签（请评价 / 请确认 / 进展）；非 agent_message 或没有 kind 时返回 undefined，UI 不渲染。 */
export function agentMessageKindLabel(kind?: AgentMessageKind): string | undefined {
  return kind ? AGENT_MESSAGE_KIND_LABEL[kind] : undefined
}

/** 来源文案：main → 「来自 main」；节点子代理 → 「来自 product_manager」；解析不到 → 「来自 agent」。 */
export function inboxSourceLabel(actor: string): string {
  return `来自 ${actor || 'agent'}`
}

/** #58：同 dedupeKey 合并次数徽标（count ≥ 2 才显示）。 */
export function inboxCountLabel(event: Pick<InboxEvent, 'count'>): string | undefined {
  return typeof event.count === 'number' && event.count >= 2 ? `×${event.count}` : undefined
}

/** #58：最后一次合并时间比首次发生晚超过 60 秒才显示「最近 …」。 */
export function inboxRecentLabel(event: Pick<InboxEvent, 'createdAt' | 'lastAt'>): string | undefined {
  if (typeof event.lastAt !== 'number' || event.lastAt - event.createdAt <= 60_000) return undefined
  return `最近 ${new Date(event.lastAt).toLocaleString()}`
}

/** 详情横幅标题：agent_message 显示「Agent 留言 · 请评价 · <title>」，其它类型用类型标签。 */
export function inboxBannerHeadline(event: InboxEvent): string {
  if (event.type !== 'agent_message') return inboxTypeLabel(event)
  return [INBOX_TYPE_LABEL.agent_message, agentMessageKindLabel(event.kind), event.title].filter(Boolean).join(' · ')
}

/**
 * 详情横幅正文最多 2 行（PRD §7.2）：160 字仍可能把横幅撑到 3+ 行，这里再按行截断；
 * 完整正文在收件箱行里看。放成常量便于单测锁定。
 */
export const INBOX_BANNER_CLAMP: CSSProperties = {
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
}

/** 详情横幅正文：留言最多 160 字（完整正文在收件箱行里看），其它类型原样。 */
export function inboxBannerDetail(event: InboxEvent, max = 160): string {
  const detail = event.detail ?? ''
  const chars = [...detail]
  return event.type !== 'agent_message' || chars.length <= max ? detail : `${chars.slice(0, max).join('')}…`
}
