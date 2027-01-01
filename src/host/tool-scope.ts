// 节点子代理的工具可见性：57 个 alflow_* 工具全量下发时，单是 schema 就有 30KB+，
// 而节点子代理只需要回写、留言、读上下文这几类。平台 ToolRuntime 支持 per-scope
// restrict，agent/created 时（第一轮请求前）裁剪，bind 时再兜底一次。
import type { AgentLike, AgentsLike, SessionControllerLike } from './platform-services'
import type { Ticket, WorkflowDef, WorkflowStepDef } from '../domain/types'
import { isReleaseDeployNode, ticketHasReleaseIdentity, stepIdOf, type ReleaseNodeTicketShape } from '../domain/workflow'

export { isReleaseDeployNode, ticketHasReleaseIdentity }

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

/**
 * 合并节点子代理额外需要的工具：只有只读检查。
 * #54：合并与 push 由宿主在子代理回写 verdict=pass 后执行，alflow_merge / alflow_record_merge
 * 不再暴露给节点子代理（工具 execute 里还有第二道防线，返回 merge_reserved_by_host）。
 */
export const MERGE_NODE_TOOLS = [
  'alflow_merge_check',
] as const

/** 发版节点子代理额外需要的工具：补录合并、副作用登记 / 结账、上线记账。 */
export const RELEASE_NODE_TOOLS = [
  'alflow_record_merge',
  'alflow_record_deploy',
] as const

/** 发版流程（kind:'release'）里的发版节点 id：备货 / 发布准备 / 上线部署（回滚另按 recoveryKind 判）。 */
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
 * 当前节点是否发版节点（#106 / #161）：
 * - 先按发版身份判定：模板 kind === 'release'（调用方传 workflows）或票上 releaseTicket 快照；
 *   不再按固定 workflowId === 'release-flow'。迁移副本 / 新建任意 id 的 kind:'release' 模板同样生效。
 * - 再按节点判定：stocking / release-plan / production-deploy，或 recoveryKind === 'release-rollback'，
 *   或新模板的发布语义字段（requiresReleasePlan / requiresReleaseApproval / requiresReleaseLive /
 *   evidence=release|deploy / deploymentScope=production）。
 * 其它流程（req-flow / software-dev-standard 等，没有 kind:'release'）即使有同名节点 / rollback 节点也不算。
 */
export function isReleaseNode(
  ticket: ReleaseNodeTicketShape | undefined,
  nodeId: string | undefined,
  workflows?: readonly Pick<WorkflowDef, 'templateId' | 'kind'>[],
): boolean {
  if (!ticket || !nodeId) return false
  if (!ticketHasReleaseIdentity(ticket, workflows)) return false
  const step = ticket.workflowSteps?.find((s) => s.id === nodeId || s.name === nodeId || s.title === nodeId)
  if (step?.recoveryKind === 'release-rollback') return true
  const id = step ? stepIdOf(step) : nodeId
  if (RELEASE_FLOW_NODE_IDS.has(id)) return true
  // 老票 / 简化输入没有 workflowSteps 快照时，发版流程的固定回滚节点 id 仍按 recoveryKind 语义认。
  if (step === undefined) return id === 'release-rollback'
  if (step.requiresReleasePlan === true || step.requiresReleaseApproval === true || step.requiresReleaseLive === true) return true
  if (step.evidence === 'release' || step.evidence === 'deploy') return true
  if (step.deploymentScope === 'production') return true
  return false
}

/** 节点子代理的工具集：普通节点只读+回写；合并节点 / 发版节点额外给对应的工具。 */
export function nodeAgentTools(
  ticket: ReleaseNodeTicketShape | undefined,
  nodeId: string | undefined,
  workflows?: readonly Pick<WorkflowDef, 'templateId' | 'kind'>[],
): readonly string[] {
  const extra: string[] = []
  if (isMergeNode(ticket, nodeId)) extra.push(...MERGE_NODE_TOOLS)
  if (isReleaseNode(ticket, nodeId, workflows)) extra.push(...RELEASE_NODE_TOOLS)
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
