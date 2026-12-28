// M13 独占资源（真机 / 线上）的持有者与 FIFO 等待队列。纯函数，领域层与测试共用。
import type { EnvExclusiveResource, EnvLease, EnvLeaseStatus, Ticket } from '../domain/types'

export const EXCLUSIVE_RESOURCES: EnvExclusiveResource[] = ['real-device', 'online']
/** 这些状态算「占着资源」：预留中、已就绪、拆除中。 */
export const HOLDING_STATUSES: EnvLeaseStatus[] = ['provisioning', 'active', 'releasing']

export function holdsResource(lease: EnvLease | undefined, resource: EnvExclusiveResource): boolean {
  if (!lease || !HOLDING_STATUSES.includes(lease.status)) return false
  return resource === 'real-device' ? lease.device?.kind === 'real' : !!lease.online
}

export function waitsFor(lease: EnvLease | undefined, resource: EnvExclusiveResource): number | undefined {
  if (!lease || lease.status !== 'waiting') return undefined
  return lease.queue?.find((q) => q.resource === resource)?.requestedAt
}

export function holderOf(tickets: Ticket[], resource: EnvExclusiveResource, exceptTicketId?: string): Ticket | undefined {
  return tickets.find((t) => t.id !== exceptTicketId && holdsResource(t.env, resource))
}

export interface Waiter {
  ticket: Ticket
  requestedAt: number
}

/** FIFO：按申请时间排。 */
export function waitingTickets(tickets: Ticket[], resource: EnvExclusiveResource): Waiter[] {
  const out: Waiter[] = []
  for (const ticket of tickets) {
    const requestedAt = waitsFor(ticket.env, resource)
    if (requestedAt !== undefined) out.push({ ticket, requestedAt })
  }
  return out.sort((a, b) => a.requestedAt - b.requestedAt || a.ticket.number - b.ticket.number)
}

export function queuePosition(tickets: Ticket[], ticketId: string, resource: EnvExclusiveResource): number | undefined {
  const index = waitingTickets(tickets, resource).findIndex((w) => w.ticket.id === ticketId)
  return index < 0 ? undefined : index + 1
}

export function resourceLabel(resource: EnvExclusiveResource): string {
  return resource === 'real-device' ? '真机' : '线上环境'
}
