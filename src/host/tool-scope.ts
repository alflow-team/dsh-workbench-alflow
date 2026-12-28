// 节点子代理的工具可见性：57 个 alflow_* 工具全量下发时，单是 schema 就有 30KB+，
// 而节点子代理只需要回写、留言、读上下文这几类。平台 ToolRuntime 支持 per-scope
// restrict，agent/created 时（第一轮请求前）裁剪，bind 时再兜底一次。
import type { AgentLike, AgentsLike, SessionControllerLike } from './platform-services'
import type { Ticket, WorkflowStepDef } from '../domain/types'

/** 节点子代理可见（且可调用）的 alflow 工具；main 不受限。 */
export const NODE_AGENT_TOOLS = [
  'alflow_list_projects',
  'alflow_record_node_result',
  'alflow_record_activity',
  'alflow_record_user_reply',
  'alflow_notify_user',
  'alflow_ask_user',
  'alflow_read_node_session',
  'alflow_list_tickets',
  'alflow_get_workflow',
  'alflow_list_roles',
  'alflow_list_inbox',
  'alflow_list_devices',
  'alflow_env_status',
  // P0-3：节点子代理在所属 worktree 提交（宿主代提交）。
  'alflow_commit_worktree',
  // P1-4：节点子代理可读本票活动事件（只读，工具内限定本票）。
  'alflow_query_events',
] as const

/** 合并节点子代理额外需要的工具：检查、合并、补录合并记录。 */
export const MERGE_NODE_TOOLS = [
  'alflow_merge_check',
  'alflow_merge',
  'alflow_record_merge',
] as const

function isMergeStep(step: WorkflowStepDef | undefined): boolean {
  return !!step && (step.opens_pr === true || step.evidence === 'merge' || step.requiresAcceptedCommit === true)
}

/** 当前节点是否合并节点（按票上的 workflow 快照判断）。 */
export function isMergeNode(ticket: Pick<Ticket, 'workflowSteps'> | undefined, nodeId: string | undefined): boolean {
  if (!ticket || !nodeId) return false
  return isMergeStep(ticket.workflowSteps?.find((s) => s.id === nodeId || s.name === nodeId || s.title === nodeId))
}

/** 节点子代理的工具集：普通节点只读+回写；合并节点额外给合并工具。 */
export function nodeAgentTools(ticket: Pick<Ticket, 'workflowSteps'> | undefined, nodeId: string | undefined): readonly string[] {
  return isMergeNode(ticket, nodeId) ? [...NODE_AGENT_TOOLS, ...MERGE_NODE_TOOLS] : NODE_AGENT_TOOLS
}

export function restrictToolsForAgent(
  agent: AgentLike | undefined,
  log?: (message: string) => void,
  tools: readonly string[] = NODE_AGENT_TOOLS,
): boolean {
  const restrict = agent?.ctx?.tools?.restrict
  if (typeof restrict !== 'function') return false
  try {
    restrict({ allow: tools })
    return true
  } catch (error) {
    log?.(`子代理工具裁剪失败（继续执行）：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

export async function restrictToolsForSession(
  sessionId: string | undefined,
  services: { agents?: AgentsLike; sessionController?: SessionControllerLike },
  log?: (message: string) => void,
  tools: readonly string[] = NODE_AGENT_TOOLS,
): Promise<boolean> {
  if (!sessionId) return false
  let agent = services.agents?.get(sessionId)
  if (!agent && typeof services.sessionController?.resolveAgent === 'function') {
    try {
      agent = (await services.sessionController.resolveAgent(sessionId))?.agent
    } catch {
      agent = undefined
    }
  }
  return restrictToolsForAgent(agent, log, tools)
}
