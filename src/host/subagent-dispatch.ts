// 事务化派发：宿主直接调用 DSH 的公开 startActivation，并立即回填真实
// child sessionId。main 不参与这次启动，所以不会和 main 正在执行的 turn
// 抢工具管线，也不会把宿主动作写进 main 的 session 日志。
import type { WorkbenchService } from '../domain/service'
import type { Ticket } from '../domain/types'
import type { AgentsLike, SessionControllerLike, SubagentsLike } from './platform-services'
import { claimExistingChild } from './claim-child'
import type { ReadableWorkbenchService } from './read-service'

export interface StartedNodeSubagent {
  ticket: Ticket
  agentName: string
  childSessionId: string
  /** P1-8：绑定的是父会话 catalog 里已存在的子代理（main 手动兜底起的），没有新开。 */
  claimed?: boolean
}

/** P1-8：多个未绑定的存活子代理，宿主不猜、不新开，交给 main 决定。 */
export interface ClaimAmbiguous {
  ambiguous: true
  candidates: number
  names: string[]
}

async function findParentAgent(
  sessionId: string,
  agents: AgentsLike | undefined,
  controller: SessionControllerLike | undefined,
) {
  const live = agents?.get(sessionId)
  if (live) return live
  if (typeof controller?.resolveAgent !== 'function') return undefined
  const resolved = await controller.resolveAgent(sessionId)
  if (resolved.error) throw resolved.error
  return resolved.agent
}

export async function startNodeSubagent(input: {
  service: ReadableWorkbenchService & Pick<WorkbenchService, 'read' | 'dispatch' | 'bindNodeChild'>
  subagents?: SubagentsLike
  agents?: AgentsLike
  sessionController?: SessionControllerLike
  ticketId: string
  nodeId: string
  extraBrief?: string
  execMode?: 'default' | 'plan' | 'goal'
  execObjective?: string
  force?: boolean
  signal?: AbortSignal
  /** P1-8：派发前先在父会话 catalog 里认领同票存活且未绑定的子代理；缺省开启。 */
  claimExisting?: boolean
  now?: () => number
  log?: (message: string) => void
  warn?: (message: string) => void
}): Promise<StartedNodeSubagent | ClaimAmbiguous> {
  const beforeDispatch = await input.service.read()
  const beforeTicket = beforeDispatch.state.tickets.find((ticket) => ticket.id === input.ticketId)
  const beforeProject = beforeDispatch.state.projects.find((project) => project.id === beforeTicket?.projectId)
  if (beforeProject?.repoPath && !beforeTicket?.worktree?.path) {
    throw new Error('该项目的任务必须先在 ticket worktree 内执行；拒绝把节点子代理启动在项目主 checkout')
  }
  const dispatched = await input.service.dispatch({
    ticketId: input.ticketId,
    nodeId: input.nodeId,
    actor: 'host',
    force: input.force !== false,
    // dispatch() 生成的空轮次就是持久化的派发意图。崩溃重试必须沿用它，
    // 不能递增成 round=2，否则同一个节点会出现两个可执行子代理。
    recoverUnbound: true,
    ...(input.extraBrief ? { extraBrief: input.extraBrief } : {}),
    ...(input.execMode !== undefined ? { execMode: input.execMode } : {}),
    ...(input.execObjective ? { execObjective: input.execObjective } : {}),
  })
  const mainSessionId = dispatched.ticket.sessionId
  if (!mainSessionId) throw new Error('任务没有编排会话，无法启动子代理')
  // P1-8 派发前认领：轮次已由 dispatch() 落盘，这里 catalog 唯一命中就直接绑定、不再新开；
  // 多条命中不猜，返回 ambiguous 由 worker 转成 decision 项。
  if (input.claimExisting !== false) {
    const claimed = await claimExistingChild({
      service: input.service,
      subagents: input.subagents,
      agents: input.agents,
      ticket: dispatched.ticket,
      nodeId: input.nodeId,
      now: input.now?.() ?? Date.now(),
      log: input.log,
      warn: input.warn,
    }).catch((error) => {
      input.warn?.(`认领已有子代理失败（继续新开）：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    })
    if (claimed?.bound) {
      return { ticket: dispatched.ticket, agentName: dispatched.agentName, childSessionId: claimed.sessionId, claimed: true }
    }
    if (claimed?.ambiguous) {
      return { ambiguous: true, candidates: claimed.candidates, names: claimed.names }
    }
  }
  let parent: Awaited<ReturnType<typeof findParentAgent>>
  try {
    parent = await findParentAgent(mainSessionId, input.agents, input.sessionController)
  } catch (error) {
    // #55 R4-1：平台冷恢复失败（session not found 等）与「拿不到 live Agent」统一前缀，
    // 宿主据此把派发项归类为 orchestrator_unreachable（建议 claim 接管），而不是笼统的退避。
    throw new Error(`无法加载编排会话 ${mainSessionId.slice(0, 8)}：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parent) throw new Error(`无法加载编排会话 ${mainSessionId.slice(0, 8)} 的 live Agent`)

  if (typeof input.subagents?.startActivation !== 'function') {
    throw new Error('当前 DSH 宿主没有公开的 subagents.startActivation，无法安全派发')
  }
  const signal = input.signal ?? AbortSignal.timeout(90_000)
  const authorName = `#${dispatched.ticket.number} ${dispatched.launch.persona}`
  const activationInput = {
    provider: 'spawn',
    parent,
    name: dispatched.agentName,
    label: authorName,
    ...(dispatched.ticket.worktree?.path ? { cwd: dispatched.ticket.worktree.path } : {}),
    prompt: [{ type: 'text' as const, text: dispatched.launch.prompt }],
    signal,
    delivery: 'parent' as const,
  }

  let childSessionId = ''
  let activationError: unknown
  try {
    const activation = await input.subagents.startActivation(activationInput)
    childSessionId = activation.childId
    // `result` 是平台给整棵子代理树的结算 promise；调用方通过父级通知取结果，
    // 这里只挂上错误观察，防止后台拒绝变成 unhandledRejection。
    void activation.result?.catch(() => undefined)
  } catch (error) {
    activationError = error
  }

  if (!childSessionId) {
    // startActivation 用 requested name 做同父目录占用；崩溃后重试会返回
    // DUPLICATE_AGENT_NAME。这个错误说明「上一个调用已经创建了 child」，从 catalog
    // 找回同一个 sessionId 后绑定即可，不能再递增轮次或换名重建。
    const descendants = input.subagents.listDescendants
      ? await input.subagents.listDescendants(mainSessionId)
      : input.subagents.listChildren
        ? await input.subagents.listChildren(mainSessionId)
        : []
    const existing = descendants.find((entry) =>
      (!('kind' in entry) || entry.kind !== 'diagnostic')
      && 'name' in entry
      && entry.name === dispatched.agentName)
    if (!existing?.id) {
      const detail = activationError instanceof Error
        ? activationError.message
        : String(activationError ?? '平台未返回 childId')
      throw new Error(`startActivation 未创建可绑定的子代理：${detail.slice(0, 500)}`)
    }
    childSessionId = existing.id
  }

  const ticket = await input.service.bindNodeChild(input.ticketId, input.nodeId, childSessionId)
  return { ticket, agentName: dispatched.agentName, childSessionId }
}
