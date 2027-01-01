// #161 流程模板按工作区隔离：前端只读派生。
//
// 边界：模板作用域的过滤 / 归属校验由 state API 与命令层保证，UI 不自行聚合其它作用域模板。
// 这里只做三件事：
// 1) 把「项目是否属于真实工作区」翻译成用户能看懂的 scope 文案（本工作区 / 仅本项目）；
// 2) 判定项目是否有可用流程（已登记且在本作用域存在），供看板 / 流程页选择正常态或零流程引导；
// 3) 给「运行中调整」提供受保护节点 / 进行中任务的只读摘要（最终以服务端拒绝为准）。
import type { Project, Ticket, WorkflowDef, WorkflowStepDef } from '../src/domain/types'
import type { WorkflowOperation } from '../src/domain/workflow-edit'

export type WorkflowScopeKind = 'workspace' | 'project'

export interface WorkflowScopeInfo {
  kind: WorkflowScopeKind
  /** 主文案：本工作区 / 仅本项目（不显示 workspaceId / alflow-legacy 等技术名）。 */
  label: string
  /** 用于「这个{where}」的短词：工作区 / 项目。 */
  where: '工作区' | '项目'
  /** hover 说明边界。 */
  title: string
}

/**
 * 作用域展示口径（设计 36 §4.1）：
 * - 项目带 workspaceId（真实工作区）→ 本工作区；
 * - 项目无 workspaceId（独立兜底作用域）→ 仅本项目；
 * - 没有项目但正在看某个工作区 → 本工作区（不展示其它项目的数据）。
 */
export function workflowScopeInfo(project?: Pick<Project, 'workspaceId'>): WorkflowScopeInfo {
  if (project && !project.workspaceId) {
    return {
      kind: 'project',
      label: '仅本项目',
      where: '项目',
      title: '这个项目没有工作区归属，模板按项目独立保存，不与其他项目共用。',
    }
  }
  return {
    kind: 'workspace',
    label: '本工作区',
    where: '工作区',
    title: '模板只属于当前工作区；其他工作区看不到，也不能修改。',
  }
}

/**
 * 项目已登记的流程 id（默认流程 + workflowIds + 自动化绑定），只保留本作用域真实存在的模板。
 * 与 `projectWorkflowIds` 不同：不回退到 `workflows[0]` / 别的模板——无登记就是无可用流程，
 * 由看板 / 流程页走 AI 设计引导，而不是悄悄拿一套未登记模板建票。
 */
export function availableWorkflowIds(
  project: Pick<Project, 'defaultWorkflowId' | 'workflowIds' | 'automations'> | undefined,
  workflows: WorkflowDef[],
): string[] {
  if (!project) return []
  const known = new Set(workflows.map((w) => w.templateId))
  const ids = [
    project.defaultWorkflowId,
    ...(project.workflowIds ?? []),
    ...(project.automations ?? []).map((a) => a.workflowId),
  ]
  return [...new Set(ids.filter((id): id is string => !!id && known.has(id)))]
}

/** 项目是否已经可用建票：至少有一套「已登记且在本作用域存在」的流程。没有项目时看本工作区是否有模板。 */
export function workflowReady(
  project: Pick<Project, 'defaultWorkflowId' | 'workflowIds' | 'automations'> | undefined,
  workflows: WorkflowDef[],
): boolean {
  if (!project) return workflows.length > 0
  return availableWorkflowIds(project, workflows).length > 0
}

export type FlowPageMode =
  /** 本工作区 / 本兜底项目一套模板都没有。 */
  | 'empty'
  /** 本工作区有模板，但当前项目没有登记任何可用流程。 */
  | 'candidates'
  /** 正常编辑态。 */
  | 'ready'

export function flowPageMode(
  project: Pick<Project, 'defaultWorkflowId' | 'workflowIds' | 'automations'> | undefined,
  workflows: WorkflowDef[],
): FlowPageMode {
  if (workflows.length === 0) return 'empty'
  if (project && !workflowReady(project, workflows)) return 'candidates'
  return 'ready'
}

/** 看板「新建任务」在不同流程状态下的主行文案（设计 36 §5）。 */
export function ticketBarCopy(ready: boolean): {
  placeholder: string
  cta: string
  helper: string
  emptyHint: string
} {
  if (ready) {
    return {
      placeholder: '描述要做什么，回车创建任务',
      cta: '新建任务',
      helper: '',
      emptyHint: '',
    }
  }
  return {
    placeholder: '说说要做什么，AI 会先设计流程再建任务',
    cta: '让 AI 帮我设计流程并创建任务',
    helper: '流程由 AI 按你的任务设计，不需要你手动配置；之后也能随时调整。',
    emptyHint: '先说一句想做什么，AI 就能按任务设计流程。',
  }
}

/** 未归档且未终态（看板意义上的在途任务）。 */
export function isWorkflowInTransit(ticket: Pick<Ticket, 'archived' | 'status'>): boolean {
  return !ticket.archived && ticket.status !== 'done' && ticket.status !== 'cancelled'
}

/** 用户验收节点（approvalBy=user 且语义为验收，缺省 approvalKind=acceptance）。 */
export function isUserAcceptanceStep(step: WorkflowStepDef): boolean {
  return step.approvalBy === 'user' && (step.approvalKind ?? 'acceptance') === 'acceptance'
}

/**
 * 受保护节点（只用于给出内联提示与成功摘要，最终是否拒绝以服务端为准，见 PRD F8.4）：
 * 用户决策 / 发版关键 / 部署语义 / 发版恢复节点上有在途票时，不应被删除或改写成不等价语义。
 */
export function isProtectedFlowStep(step: WorkflowStepDef): boolean {
  if (step.approvalBy === 'user') return true
  if (step.awaitingRelease || step.requiresReleasePlan || step.requiresReleaseApproval || step.requiresReleaseLive) return true
  if (step.evidence === 'deploy' || step.evidence === 'release' || step.evidence === 'merge') return true
  if (step.deploymentScope || step.recoveryKind) return true
  return false
}

export interface WaitingAtGate {
  stepId: string
  title: string
  tickets: Ticket[]
  /** true = 用户验收节点（文案「等你验收」）；false / 缺省 = 其它受保护节点（发版审批 / 待发版 / 部署语义）。 */
  acceptance?: boolean
}

function waitingAtSteps(
  tickets: Ticket[],
  workflowId: string | undefined,
  steps: WorkflowStepDef[],
  predicate: (step: WorkflowStepDef) => boolean,
): WaitingAtGate[] {
  if (!workflowId) return []
  return steps
    .filter(predicate)
    .map((step) => {
      const id = step.id ?? step.status ?? ''
      return {
        stepId: id,
        title: step.title || step.name || id,
        acceptance: isUserAcceptanceStep(step),
        tickets: tickets.filter((t) => isWorkflowInTransit(t) && t.workflowId === workflowId && t.status === id),
      }
    })
    .filter((item) => item.tickets.length > 0 && item.stepId)
}

/** 停在用户验收节点上的在途任务：用于受保护节点内联提示与「保持原位」数量。 */
export function waitingAtUserGates(tickets: Ticket[], workflowId: string | undefined, steps: WorkflowStepDef[]): WaitingAtGate[] {
  return waitingAtSteps(tickets, workflowId, steps, isUserAcceptanceStep)
}

/** 停在任意受保护节点（验收 / 发版审批 / 待发版 / 部署语义）上的在途任务：内联提示的「查看任务」定位用。 */
export function waitingAtProtectedSteps(tickets: Ticket[], workflowId: string | undefined, steps: WorkflowStepDef[]): WaitingAtGate[] {
  return waitingAtSteps(tickets, workflowId, steps, isProtectedFlowStep)
}

/** 保存成功摘要：本次调整会刷新哪些在途任务、哪些受保护节点上的任务保持原位。 */
export interface WorkflowAdjustSummary {
  refreshed: Ticket[]
  kept: Ticket[]
}

export function workflowAdjustSummary(
  tickets: Ticket[],
  workflowId: string | undefined,
  steps: WorkflowStepDef[],
): WorkflowAdjustSummary {
  if (!workflowId) return { refreshed: [], kept: [] }
  const transit = tickets.filter((t) => isWorkflowInTransit(t) && t.workflowId === workflowId)
  const keptIds = new Set(waitingAtUserGates(tickets, workflowId, steps).flatMap((g) => g.tickets.map((t) => t.id)))
  return {
    refreshed: transit.filter((t) => !keptIds.has(t.id)),
    kept: transit.filter((t) => keptIds.has(t.id)),
  }
}

/** 「查看差异」：把本地未保存操作翻成一行行的中文摘要（技术 id 不直接成了主文案，diff 里可定位）。 */
export function describeWorkflowOperation(op: WorkflowOperation): string {
  switch (op.op) {
    case 'add_step':
      return `新增节点「${op.name}」`
    case 'rename_step':
      return `节点 ${op.step_id} 改名为「${op.name}」`
    case 'update_step':
      return `修改节点 ${op.step_id}：${Object.keys(op.fields ?? {}).join('、') || '属性'}`
    case 'remove_step':
      return `删除节点 ${op.step_id}`
    case 'add_edge':
      return `新增连线 ${op.from} → ${op.to}`
    case 'update_edge':
      return `修改连线 ${op.from} → ${op.to}`
    case 'remove_edge':
      return `删除连线 ${op.from} → ${op.to}`
    case 'rename_workflow':
      return `流程改名为「${op.name}」`
    case 'set_completion_modes':
      return `修改完成方式（${op.modes.length} 项）`
    case 'set_builtin':
      return '解除内置保护'
    default:
      return '调整流程'
  }
}
