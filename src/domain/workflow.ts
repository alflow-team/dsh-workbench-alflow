// workflow 图引擎（纯函数，无 IO）。
// stepIdOf / findStartStep / outgoingEdges / incomingEdges / findStep
// 搬自 AlFlow src/workflow-engine.ts（v7.0），去掉 drizzle/db 依赖。
// validateWorkflow 是新写的：导入模板时强制校验入口与可达性。

import type { CompletionModeDef, Ticket, WorkflowDef, WorkflowEdge, WorkflowStepDef } from './types'
import { KEEP_CURRENT, isSystemState } from './system-states'
import { isReleaseTicket, normalizeCompletionModes, validateCompletionModes } from './completion'

/** 取节点的规范 id。 */
export function stepIdOf(s: Partial<WorkflowStepDef> | null | undefined): string {
  if (!s) return ''
  return s.id || s.name || s.title || s.status || String(s.step ?? '')
}

/**
 * 找入口节点：1) isStart===true；2) 无入边的节点；3) 没有边信息时取第一个。
 */
export function findStartStep(steps: WorkflowStepDef[], edges?: WorkflowEdge[]): WorkflowStepDef | null {
  if (!Array.isArray(steps) || steps.length === 0) return null
  const marked = steps.find((s) => s.isStart === true)
  if (marked) return marked
  if (Array.isArray(edges) && edges.length > 0) {
    const targets = new Set(edges.map((e) => e.to).filter(Boolean))
    const sources = steps.filter((s) => stepIdOf(s) && !targets.has(stepIdOf(s)))
    if (sources.length > 0) return sources[0] ?? null
  }
  return steps[0] ?? null
}

export function outgoingEdges(nodeId: string, edges: WorkflowEdge[] | undefined): WorkflowEdge[] {
  return (edges || []).filter((e) => e.from === nodeId)
}

export function incomingEdges(nodeId: string, edges: WorkflowEdge[] | undefined): WorkflowEdge[] {
  return (edges || []).filter((e) => e.to === nodeId)
}

export function findStep(steps: WorkflowStepDef[] | undefined, nodeId: string): WorkflowStepDef | null {
  return (steps || []).find((s) => stepIdOf(s) === nodeId) ?? null
}

/**
 * #161：参与发版语义判定的票形状。发版身份不再按固定模板 id（release-flow）判定。
 * 调用方能拿到本机模板表时应传入 `workflows`（按 kind==='release' 派生，模板缺失 fail-closed）；
 * 纯函数调用（没有模板表）退回票上 releaseTicket 快照。
 */
export interface ReleaseNodeTicketShape extends Pick<Ticket, 'workflowSteps'> {
  workflowId?: Ticket['workflowId']
  releaseTicket?: Ticket['releaseTicket']
  parentId?: Ticket['parentId']
}

/** #161：这张票是否带发版身份（kind:'release' 流程；子任务不算）。 */
export function ticketHasReleaseIdentity(
  ticket: ReleaseNodeTicketShape | undefined,
  workflows?: readonly Pick<WorkflowDef, 'templateId' | 'kind'>[],
): boolean {
  if (!ticket) return false
  if (workflows) return isReleaseTicket({ workflowId: ticket.workflowId ?? '', parentId: ticket.parentId }, workflows)
  return ticket.releaseTicket === true
}

/**
 * #106 / #161：能代表节点子代理写上线记录（alflow_record_deploy）的发版节点。
 * 发版身份按模板 kind==='release'（或票上 releaseTicket 快照）判定，不再看固定 templateId；
 * 节点按快照字段判定：recoveryKind=release-rollback、正式部署（deploymentScope=production / evidence=deploy
 * 且不是 staging / requiresReleaseLive）或发版流程里的 production-deploy 节点。
 * 备货 / 发布准备节点虽可调 record_merge / side_effect，但不能写 deployedAt / deployedRev；
 * 非发版流程（没有 kind:'release'）即使有同名节点 / rollback 节点也不算。
 */
export function isReleaseDeployNode(
  ticket: ReleaseNodeTicketShape | undefined,
  nodeId: string | undefined,
  workflows?: readonly Pick<WorkflowDef, 'templateId' | 'kind'>[],
): boolean {
  if (!ticket || !nodeId) return false
  if (!ticketHasReleaseIdentity(ticket, workflows)) return false
  const step = (ticket.workflowSteps ?? []).find((s) => s.id === nodeId || s.name === nodeId || s.title === nodeId)
  if (step?.recoveryKind === 'release-rollback') return true
  if (step === undefined) return nodeId === 'production-deploy' || nodeId === 'release-rollback'
  if (step.approvalBy === 'user') return false
  const id = stepIdOf(step)
  if (id === 'production-deploy') return true
  if (step.deploymentScope === 'production') return true
  if (step.evidence === 'deploy' && step.deploymentScope !== 'staging') return true
  if (step.evidence === 'release') return true
  if (step.requiresReleaseLive === true) return true
  return false
}

/** 从入口出发可达的节点集合。 */
export function reachableFrom(entryId: string, edges: WorkflowEdge[]): Set<string> {
  const seen = new Set<string>()
  const queue = [entryId]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (seen.has(current)) continue
    seen.add(current)
    for (const edge of outgoingEdges(current, edges)) {
      if (edge.to && !seen.has(edge.to)) queue.push(edge.to)
    }
  }
  return seen
}

export interface ValidationResult {
  ok: boolean
  errors: string[]
  entryId?: string
}

/**
 * 导入前校验：节点非空、id 唯一、边不悬空、入口存在、所有节点从入口可达。
 * 环是合法的（逆向边就是环），不拒绝。
 */
export function validateWorkflow(
  def: Pick<WorkflowDef, 'steps' | 'edges'> & { completionModes?: CompletionModeDef[] },
): ValidationResult {
  const errors: string[] = []
  const steps = def.steps ?? []
  const edges = def.edges ?? []

  if (steps.length === 0) {
    return { ok: false, errors: ['模板没有任何节点'] }
  }

  const ids = new Set<string>()
  for (const step of steps) {
    const id = stepIdOf(step)
    if (!id) {
      errors.push(`节点缺少 id：${JSON.stringify(step).slice(0, 80)}`)
      continue
    }
    if (ids.has(id)) errors.push(`节点 id 重复：${id}`)
    // 节点 id 与系统态撞名会让「节点」和「终态」语义混淆（simple-kanban 旧版的 done 就是这种情况），导入时拒绝。
    if (isSystemState(id) || id === KEEP_CURRENT) {
      errors.push(`节点 id 不能与系统态同名：${id}（blocked / done / cancelled / __KEEP_CURRENT__ 是保留值）`)
    }
    if (step.critical && step.skippable === true) {
      errors.push(`关键节点不能设为可跳过：${id}`)
    }
    if (step.critical && !step.assigneeRole && !step.requiredRoles?.length) {
      errors.push(`关键节点必须指定负责角色或 requiredRoles：${id}`)
    }
    if (step.independent && !step.assigneeRole && !step.requiredRoles?.length) {
      errors.push(`独立执行节点必须指定负责角色或 requiredRoles：${id}`)
    }
    if (step.requiredRoles?.length && step.assigneeRole && !step.requiredRoles.includes(step.assigneeRole)) {
      errors.push(`节点 ${id} 的负责角色 ${step.assigneeRole} 不在 requiredRoles 内`)
    }
    ids.add(id)
  }

  for (const edge of edges) {
    if (!ids.has(edge.from)) errors.push(`边的起点不存在：${edge.from} → ${edge.to}`)
    // 终点可以是节点，也可以是系统态（blocked / done / cancelled）。
    if (!ids.has(edge.to) && !isSystemState(edge.to)) {
      errors.push(`边的终点不存在：${edge.from} → ${edge.to}`)
    }
    if (edge.kind !== undefined && edge.kind !== 'forward' && edge.kind !== 'reject') {
      errors.push(`边的 kind 只能是 forward / reject：${edge.from} → ${edge.to}（${String(edge.kind)}）`)
    }
  }

  // blocked 不是普通节点：解除阻塞时只能回到 blockedFrom（进入 blocked 前的节点）。
  // 如果该节点没有其它可工作的出口，恢复后只能再次进入 blocked，形成死胡同。
  const blockedSources = new Set(
    edges
      .filter((edge) => ids.has(edge.from) && edge.to === 'blocked')
      .map((edge) => edge.from),
  )
  for (const source of blockedSources) {
    const hasProductiveExit = edges.some(
      (edge) =>
        edge.from === source &&
        (edge.to === 'done' || (ids.has(edge.to) && edge.to !== source)),
    )
    if (!hasProductiveExit) {
      errors.push(
        `节点 ${source} 没有通往其他节点或 done 的恢复出口；进入 blocked 后解除阻塞只能回到 ${source}，无法继续正常流程。请为 ${source} 增加恢复边`,
      )
    }
  }

  const entry = findStartStep(steps, edges)
  const entryId = entry ? stepIdOf(entry) : ''
  if (!entryId) {
    errors.push('找不到入口节点（isStart 或无入边）')
  } else if (edges.length > 0) {
    const reachable = reachableFrom(entryId, edges)
    for (const id of ids) {
      if (!reachable.has(id)) errors.push(`节点从入口不可达：${id}`)
    }
  }

  // 完成方式声明（可选）：id / 名称非空、id 唯一；没声明就是「不接受完成方式」。
  if (def.completionModes !== undefined) {
    const modes = validateCompletionModes(def.completionModes)
    for (const error of modes.errors) errors.push(error)
  }

  return { ok: errors.length === 0, errors, entryId: entryId || undefined }
}

/** 给任务用的模板快照。 */
export function snapshotWorkflow(def: WorkflowDef): {
  workflowId: string
  steps: WorkflowStepDef[]
  edges: WorkflowEdge[]
  completionModes: CompletionModeDef[]
} {
  return {
    workflowId: def.templateId,
    steps: structuredClone(def.steps),
    edges: structuredClone(def.edges),
    completionModes: structuredClone(normalizeCompletionModes(def.completionModes)),
  }
}
