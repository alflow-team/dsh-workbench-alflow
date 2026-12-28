// P1-8 派发前认领：main 手动兜底起的子代理（名字 t-<票号>-…、cwd = 本票 worktree）已经在跑时，
// 宿主不再另开一个，而是把唯一命中的那个绑定到当前节点；多条命中不猜，交给 main 决策。
import type { WorkbenchService } from '../domain/service'
import type { Ticket } from '../domain/types'
import { sep } from 'node:path'
import { agentIsRunning, type AgentsLike, type SubagentsLike } from './platform-services'
import { knownSessionIds } from './rounds'
import { readServiceSnapshot, type ReadableWorkbenchService } from './read-service'

export interface ClaimChildResult {
  bound: boolean
  sessionId: string
  ambiguous: boolean
  candidates: number
  names: string[]
}

/**
 * 在父会话 catalog 里找「同票存活且未绑定」的子代理。
 * 命中规则（任一）：name 以 `t-<票号>-<节点>-` 开头（审查 F8：宿主命名是 t-<票号>-<节点>-<轮次>，
 * 只按票号前缀会命中同票其它节点存活但未绑定的子代理）；cwd 等于本票 worktree，或落在本票任一关联仓库
 * worktree 之内（审查 R2-6：嵌套布局下子仓库 worktree 在 <主 worktree>/<mountPath>，在子仓库里工作的兜底子代理
 * 的 cwd 不等于主 worktree）；name 等于本轮 agentName。
 */
export async function claimExistingChild(deps: {
  service: ReadableWorkbenchService & Pick<WorkbenchService, 'bindNodeChild'>
  subagents?: SubagentsLike
  agents?: AgentsLike
  ticket?: Ticket
  nodeId: string
  now: number
  log?: (message: string) => void
  warn?: (message: string) => void
}): Promise<ClaimChildResult | undefined> {
  const { ticket, nodeId } = deps
  if (!ticket?.sessionId || !deps.subagents) return undefined
  const nodePrefix = `t-${ticket.number}-${nodeId}-`
  let entries: Array<{ id: string; name?: string; label?: string; kind?: string }> = []
  try {
    if (typeof deps.subagents.listDescendants === 'function') {
      entries = await deps.subagents.listDescendants(ticket.sessionId)
    } else if (typeof deps.subagents.listChildren === 'function') {
      entries = await deps.subagents.listChildren(ticket.sessionId)
    }
  } catch (error) {
    deps.warn?.(`认领前读取子代理目录失败：#${ticket.number} ${nodeId}：${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  const { state } = await readServiceSnapshot(deps.service)
  const taken = knownSessionIds(state.tickets)
  const current = ticket.nodeSessions?.[nodeId]
  const candidates = entries.filter((entry): entry is { id: string; name?: string } => {
    if (!entry?.id || entry.kind === 'diagnostic') return false
    if (taken.has(entry.id)) return false
    const agent = deps.agents?.get(entry.id)
    // 有 agents 服务时只认存活会话；没有服务时无法判断，按存活处理交给 bind 兜底。
    if (deps.agents && !agentIsRunning(agent)) return false
    const cwd = agent?.session?.header?.cwd
    const name = entry.name ?? entry.label ?? ''
    const inRepositoryWorktree = !!cwd && Object.values(ticket.repositoryWorktrees ?? {}).some(
      (worktree) => !!worktree?.path && (cwd === worktree.path || cwd.startsWith(worktree.path + sep)),
    )
    return name.startsWith(nodePrefix)
      || (!!ticket.worktree?.path && cwd === ticket.worktree.path)
      || inRepositoryWorktree
      || (!!current?.agentName && name === current.agentName)
  })
  const names = candidates.map((c) => c.name ?? c.id.slice(0, 8))
  if (candidates.length === 0) return undefined
  if (candidates.length > 1) {
    deps.log?.(`认领前发现多个未绑定子代理：#${ticket.number} ${nodeId} matches=${candidates.length}`)
    return { bound: false, sessionId: '', ambiguous: true, candidates: candidates.length, names }
  }
  const pick = candidates[0]!
  await deps.service.bindNodeChild(ticket.id, nodeId, pick.id)
  return { bound: true, sessionId: pick.id, ambiguous: false, candidates: 1, names }
}
