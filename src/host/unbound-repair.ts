// 启动时找回「已派发、真实子代理也已经创建，但 nodeSessions 漏写 sessionId」的轮次。
// 只做确定性回填；catalog 没有真实子代理时交给持久工作项 worker 重派。
import type { WorkbenchService } from '../domain/service'
import { isFinalStatus } from '../domain/system-states'
import type { Activity, NodeSessionRef } from '../domain/types'
import { knownSessionIds } from './rounds'
import type { SubagentsLike } from './platform-services'
import { readServiceSnapshot, type ReadableWorkbenchService } from './read-service'

interface DescendantEntry {
  id: string
  name?: string
}

function lastEnteredAt(activities: readonly Activity[], ticketId: string, nodeId: string): number {
  let at = 0
  for (const activity of activities) {
    if (activity.ticketId !== ticketId || activity.type !== 'transition' || activity.to !== nodeId) continue
    at = Math.max(at, activity.at)
  }
  return at
}

/** 从当前轮开始后的活动留痕里取真实会话前缀；只接受 8+ 位十六进制。 */
export function sessionPrefixFromActivities(
  activities: readonly Activity[],
  ticketId: string,
  ref: Pick<NodeSessionRef, 'startedAt'>,
): string | undefined {
  const found: Array<{ prefix: string; distance: number }> = []
  for (const activity of activities) {
    if (activity.ticketId !== ticketId || activity.type !== 'comment') continue
    if (activity.at < ref.startedAt - 5_000 || activity.at > ref.startedAt + 5 * 60_000) continue
    const match = /(?:会话|session(?:Id)?)\s*[:：=]?\s*([0-9a-f]{8,64})\b/i.exec(activity.text ?? '')
    if (!match?.[1]) continue
    found.push({ prefix: match[1].toLowerCase(), distance: Math.abs(activity.at - ref.startedAt) })
  }
  found.sort((left, right) => left.distance - right.distance)
  return found[0]?.prefix
}

/**
 * 只处理当前节点仍未绑定的一轮。catalog 唯一命中就回填；
 * 找不到、或命中多条都不猜，留给持久工作项 worker 重派或转人工。
 */
export async function repairUnboundCurrentRounds(deps: {
  service: ReadableWorkbenchService & Pick<WorkbenchService, 'bindNodeChild'>
  subagents?: SubagentsLike
  log?: (message: string) => void
  warn?: (message: string) => void
}): Promise<{ inspected: number; bound: number }> {
  const { state } = await readServiceSnapshot(deps.service)
  const archivedProjects = new Set(state.projects.filter((project) => project.archived).map((project) => project.id))
  const taken = knownSessionIds(state.tickets)
  const descendants = new Map<string, DescendantEntry[]>()
  let inspected = 0
  let bound = 0

  for (const ticket of state.tickets) {
    if (ticket.archived || isFinalStatus(ticket.status) || archivedProjects.has(ticket.projectId) || ticket.needsMapping) continue
    const ref = ticket.nodeSessions?.[ticket.status]
    if (!ref || ref.finishedAt || ref.supersededAt || ref.interruptedAt) continue
    if (ref.sessionId && !ref.bindPending) continue
    const enteredAt = lastEnteredAt(state.activities, ticket.id, ticket.status)
    if (enteredAt && ref.startedAt < enteredAt) continue
    inspected++

    const prefix = sessionPrefixFromActivities(state.activities, ticket.id, ref)
    if (!ticket.sessionId) continue
    let entries = descendants.get(ticket.sessionId)
    if (!entries) {
      try {
        if (deps.subagents?.listDescendants) {
          entries = (await deps.subagents.listDescendants(ticket.sessionId))
            .filter((entry) => entry.kind !== 'diagnostic')
            .map((entry) => ({ id: entry.id, ...(entry.name ? { name: entry.name } : {}) }))
        } else if (deps.subagents?.listChildren) {
          entries = (await deps.subagents.listChildren(ticket.sessionId)).map((entry) => ({ id: entry.id }))
        } else {
          entries = []
        }
      } catch (error) {
        deps.warn?.(`未绑定轮次目录读取失败：#${ticket.number} ${ticket.status}：${error instanceof Error ? error.message : String(error)}`)
        entries = []
      }
      descendants.set(ticket.sessionId, entries)
    }

    const matches = entries.filter((entry) => !taken.has(entry.id) && (
      (!!prefix && entry.id.toLowerCase().startsWith(prefix))
      || (!!ref.agentName && entry.name === ref.agentName)
    ))
    if (matches.length !== 1) {
      deps.log?.(`未绑定轮次无法唯一找回：#${ticket.number} ${ticket.status} matches=${matches.length}`)
      continue
    }
    const childSessionId = matches[0]!.id
    try {
      await deps.service.bindNodeChild(ticket.id, ticket.status, childSessionId)
      taken.add(childSessionId)
      bound++
      deps.log?.(`未绑定轮次已由 catalog 找回：#${ticket.number} ${ticket.status} → ${childSessionId.slice(0, 8)}`)
    } catch (error) {
      deps.warn?.(`未绑定轮次回填失败：#${ticket.number} ${ticket.status}：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return { inspected, bound }
}
