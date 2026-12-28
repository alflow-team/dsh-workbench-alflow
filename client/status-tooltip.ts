import type { Ticket } from '../src/domain/types'
import type { TicketExecutionStatus } from '../src/host/stop-status'
import { isUserGateTicket } from './api'

const MAX_DETAIL_LENGTH = 180
export const MAX_TOOLTIP_CHILDREN = 3

const GENERIC_DETAILS = new Set([
  '执行中',
  '状态确认中',
  '等待你的确认或回复',
  '等待确认或回复',
  '任务正在等待你的确认或回复',
  '子代理正在等待用户输入或确认',
  '当前节点尚未派发',
  '任务已被标记为阻塞',
  '子代理本轮执行出错',
  '子代理目标执行失败',
  '子代理目标已阻塞',
])

/**
 * 状态标签只承载“需要补充的原因”。标签本身已经说明的泛泛状态不重复展示；
 * 长正文在数据层先截断，真正的最大行数再由 tooltip CSS 限制。
 */
export function usefulStatusDetail(badge: TicketExecutionStatus): string | undefined {
  if (badge.kind === 'running' || badge.kind === 'waiting_children') return undefined
  const detail = badge.detail
    .replace(/^(?:等待用户决策|等待用户回复)[：:]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!detail || GENERIC_DETAILS.has(detail)) return undefined
  return detail.length > MAX_DETAIL_LENGTH
    ? `${detail.slice(0, MAX_DETAIL_LENGTH - 1)}…`
    : detail
}

export function childStatusLabel(child: Ticket): string {
  if (child.status === 'done') return '已完成'
  if (child.status === 'cancelled') return '已取消'
  if (isUserGateTicket(child) || child.waitReason === 'waiting_human') return '等待回复'
  if (child.waitReason === 'waiting_env' || child.env?.status === 'waiting' || child.env?.status === 'provisioning') {
    return '等待环境'
  }
  if (child.waitReason === 'no_agent') return '待派发'
  return '进行中'
}

function childStatusRank(child: Ticket): number {
  if (isUserGateTicket(child) || child.waitReason === 'waiting_human') return 0
  if (child.waitReason === 'waiting_env' || child.env?.status === 'waiting' || child.env?.status === 'provisioning') return 1
  if (child.waitReason === 'no_agent') return 2
  if (child.status === 'done') return 4
  if (child.status === 'cancelled') return 5
  return 3
}

/**
 * 父任务 tooltip 列出每个子任务的完成情况；未完成项优先，已完成 / 已取消排在后面。
 * 超过上限时由调用方显示剩余数量，避免浮层无限增长。
 */
export function tooltipChildren(tickets: Ticket[], parentId: string): {
  visible: Ticket[]
  remaining: number
} {
  const children = tickets
    .filter((ticket) => ticket.parentId === parentId && !ticket.archived)
    .sort((left, right) => {
      return childStatusRank(left) - childStatusRank(right) || left.number - right.number
    })
  return {
    visible: children.slice(0, MAX_TOOLTIP_CHILDREN),
    remaining: Math.max(0, children.length - MAX_TOOLTIP_CHILDREN),
  }
}
