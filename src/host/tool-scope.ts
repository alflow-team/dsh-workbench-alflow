// 节点子代理的工具可见性：57 个 alflow_* 工具全量下发时，单是 schema 就有 30KB+，
// 而节点子代理只需要回写、留言、读上下文这几类。平台 ToolRuntime 支持 per-scope
// restrict，agent/created 时（第一轮请求前）裁剪，bind 时再兜底一次。
import type { AgentLike, AgentsLike, SessionControllerLike } from './platform-services'
import type { Ticket, WorkflowStepDef } from '../domain/types'
import { isReleaseDeployNode } from '../domain/workflow'

export { isReleaseDeployNode }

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
  // 设备 / 安装 / 更新类任务：只读探测当前设备的 DSH 运行时版本与 profile 状态。
  'alflow_probe_runtime',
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

/** 发版节点子代理额外需要的工具：补录合并、副作用登记 / 结账、上线记账。 */
export const RELEASE_NODE_TOOLS = [
  'alflow_record_merge',
  'alflow_record_deploy',
] as const

/** release-flow 的发版节点 id：备货 / 发布准备 / 上线部署（回滚另按 recoveryKind 判，同样只认 release-flow）。 */
const RELEASE_FLOW_NODE_IDS = new Set(['stocking', 'release-plan', 'production-deploy'])

function isMergeStep(step: WorkflowStepDef | undefined): boolean {
  return !!step && (step.opens_pr === true || step.evidence === 'merge' || step.requiresAcceptedCommit === true)
}

/** 当前节点是否合并节点（按票上的 workflow 快照判断）。 */
export function isMergeNode(ticket: Pick<Ticket, 'workflowSteps'> | undefined, nodeId: string | undefined): boolean {
  if (!ticket || !nodeId) return false
  return isMergeStep(ticket.workflowSteps?.find((s) => s.id === nodeId || s.name === nodeId || s.title === nodeId))
}

/**
 * 当前节点是否发版节点（#106）：
 * - 只认 workflowId === 'release-flow' 的票：
 *   - stocking / release-plan / production-deploy，或
 *   - 节点 recoveryKind === 'release-rollback'（回滚正式发布）。
 * 其它流程（req-flow / software-dev-standard 等）即使有同名节点 / recoveryKind=release-rollback 也不算。
 */
export function isReleaseNode(
  ticket: (Pick<Ticket, 'workflowSteps'> & { workflowId?: Ticket['workflowId'] }) | undefined,
  nodeId: string | undefined,
): boolean {
  if (!ticket || !nodeId) return false
  if (ticket.workflowId !== 'release-flow') return false
  const step = ticket.workflowSteps?.find((s) => s.id === nodeId || s.name === nodeId || s.title === nodeId)
  if (step?.recoveryKind === 'release-rollback') return true
  const id = step?.id ?? nodeId
  if (RELEASE_FLOW_NODE_IDS.has(id)) return true
  // 老票 / 简化输入没有 workflowSteps 快照时，release-flow 的固定回滚节点 id 仍按 recoveryKind 语义认。
  return step === undefined && id === 'release-rollback'
}

/** 节点子代理的工具集：普通节点只读+回写；合并节点 / 发版节点额外给对应的工具。 */
export function nodeAgentTools(
  ticket: (Pick<Ticket, 'workflowSteps'> & { workflowId?: Ticket['workflowId'] }) | undefined,
  nodeId: string | undefined,
): readonly string[] {
  const extra: string[] = []
  if (isMergeNode(ticket, nodeId)) extra.push(...MERGE_NODE_TOOLS)
  if (isReleaseNode(ticket, nodeId)) extra.push(...RELEASE_NODE_TOOLS)
  if (extra.length === 0) return NODE_AGENT_TOOLS
  return [...new Set<string>([...NODE_AGENT_TOOLS, ...extra])]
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
