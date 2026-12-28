import type { RuntimeRun } from './types'
import { mainRunId } from './types'
import type { RuntimeStore } from './store'

export interface RuntimeTicketView {
  id: string
  status: string
  sessionId?: string
  archived: boolean
  nodeSessions?: Record<string, {
    sessionId: string
    round: number
    finishedAt?: number
    supersededAt?: number
  }>
}

/**
 * Project the durable workflow ticket view into recovery Runs. Existing runs
 * keep their recovery phase and owner; this only creates missing identities
 * and closes Runs whose ticket/round already reached a terminal state.
 */
export async function syncRuntimeRuns(input: {
  store: RuntimeStore
  tickets: readonly RuntimeTicketView[]
  now: number
}): Promise<RuntimeRun[]> {
  const active = input.tickets.filter((ticket) => !ticket.archived)
  for (const ticket of active) {
    const terminal = ticket.status === 'done' || ticket.status === 'cancelled'
    if (terminal) {
      await input.store.completeByTicket(ticket.id, input.now)
      continue
    }
    if (!ticket.sessionId) continue
    const parent = await input.store.ensureRun({
      kind: 'main',
      ticketId: ticket.id,
      sessionId: ticket.sessionId,
      now: input.now,
    })
    const ref = ticket.nodeSessions?.[ticket.status]
    if (ref?.sessionId && !ref.finishedAt && !ref.supersededAt) {
      await input.store.ensureRun({
        kind: 'child',
        ticketId: ticket.id,
        nodeId: ticket.status,
        round: ref.round,
        parentRunId: parent.id,
        sessionId: ref.sessionId,
        now: input.now,
      })
    }
  }

  const state = await input.store.read()
  const ticketById = new Map(input.tickets.map((ticket) => [ticket.id, ticket]))
  for (const run of Object.values(state.runs)) {
    if (run.kind === 'main' || run.phase === 'completed' || run.phase === 'cancelled') continue
    const ticket = ticketById.get(run.ticketId)
    if (!ticket || ticket.archived) {
      await input.store.setRunPhase(run.id, 'cancelled', input.now, { completed: true })
      continue
    }
    const ref = run.nodeId ? ticket.nodeSessions?.[run.nodeId] : undefined
    if (ticket.status !== run.nodeId && run.nodeId) {
      await input.store.setRunPhase(run.id, 'completed', input.now, { completed: true })
    } else if (ref && run.round !== undefined && ref.round !== run.round) {
      // A newer dispatch superseded this child identity. Never resurrect an
      // older round merely because its session log is still resumable.
      await input.store.setRunPhase(run.id, 'completed', input.now, { completed: true })
    } else if (ref?.finishedAt || ref?.supersededAt) {
      await input.store.setRunPhase(run.id, 'completed', input.now, { completed: true })
    }
  }
  return Object.values((await input.store.read()).runs)
}

export function mainRunForTicket(runs: readonly RuntimeRun[], ticketId: string): RuntimeRun | undefined {
  return runs.find((run) => run.id === mainRunId(ticketId))
}
