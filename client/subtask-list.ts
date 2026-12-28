// #85 子任务展示：详情页完整子任务列表与状态标签 hover 共用的一套排序 / 节点名 / 运行态文案。
import type { Ticket } from '../src/domain/types'
import type { TicketExecutionStatus } from '../src/host/stop-status'
import { SYSTEM_LABEL, columnLabel, isUserGateTicket } from './api'

/** 等待回复 → 等待环境 → 待派发 → 进行中 → 已完成 → 已取消；同档按 #number 升序。 */
export function childStatusRank(child: Ticket): number {
  if (isUserGateTicket(child) || child.waitReason === 'waiting_human') return 0
  if (child.waitReason === 'waiting_env' || child.env?.status === 'waiting' || child.env?.status === 'provisioning') return 1
  if (child.waitReason === 'no_agent') return 2
  if (child.status === 'done') return 4
  if (child.status === 'cancelled') return 5
  return 3
}

/** 全部未归档子任务，沿用既有排序（未完成优先，同档 #number 升序）；不截断、不分组。 */
export function sortSubtasks(tickets: Ticket[], parentId: string): Ticket[] {
  return tickets
    .filter((ticket) => ticket.parentId === parentId && !ticket.archived)
    .sort((left, right) => {
      return childStatusRank(left) - childStatusRank(right) || left.number - right.number
    })
}

/** 子任务当前节点 / 状态节点标签：系统态优先，其余沿用流程节点 title → name → id。 */
export function subtaskNodeLabel(child: Ticket): string {
  return SYSTEM_LABEL[child.status] ?? columnLabel(child.workflowSteps, child.status)
}

export type SubtaskRunBadge = {
  label: string
  kind: TicketExecutionStatus['kind'] | 'done' | 'cancelled'
}

/**
 * 运行状态标签与列表 / 看板同源：非终态直接用服务端 executionStatuses 的 label（运行中 / 等待回复 /
 * 等待子任务完成 / 待派发 …）；终态服务端不返回，由客户端补「已完成 / 已取消」。
 * 缺数据就返回 undefined（只显示节点标签），不拿 childStatusText 的「进行中」冒充。
 */
export function subtaskRunBadge(child: Ticket, execution?: TicketExecutionStatus): SubtaskRunBadge | undefined {
  if (child.status === 'done') return { label: '已完成', kind: 'done' }
  if (child.status === 'cancelled') return { label: '已取消', kind: 'cancelled' }
  if (!execution) return undefined
  return { label: execution.label, kind: execution.kind }
}
