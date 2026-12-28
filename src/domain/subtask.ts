// 子任务统一交付（#30）：交付节点判定、子任务终点、父任务进度摘要、
// 自动推进目标与交付文案——纯函数、无 IO，host / 工具 / 客户端共用。
//
// 规则口径：
// - 交付单元 = 父任务及其全部未归档子任务；子任务只是工作拆分（D31）。
// - 交付节点只按节点字段判定，不写死节点 id / 标题（§3.1）。
// - 子任务走到质量门禁通过且后面只剩交付节点 → 宿主自动收口为 done（§3.2）。
// - 父任务自动推进目标 = 第一个质量验收节点（D32 修订）；没有才到用户验收 / 合并节点（§3.4）。

import type { Ticket, WorkflowStepDef } from './types'
import { findStep, findStartStep, outgoingEdges, stepIdOf } from './workflow'
import { isFinalStatus } from './system-states'

/** 交付节点（parent-only step）：只应由父任务执行的流程节点（§3.1）。 */
export function isDeliveryStep(step: WorkflowStepDef | null | undefined): boolean {
  if (!step) return false
  if (step.approvalBy === 'user' && step.approvalKind !== 'release') return true
  if (step.awaitingRelease === true) return true
  if (step.evidence === 'merge' || step.evidence === 'deploy' || step.evidence === 'release') return true
  if (step.deploymentScope) return true
  if (step.recoveryKind) return true
  if (step.requiresAcceptedCommit) return true
  if (step.requiresStagingRegression || step.requiresReleasePlan || step.requiresReleaseApproval || step.requiresReleaseLive) return true
  return false
}

/** 票的某个节点是否交付节点。 */
export function isDeliveryNode(ticket: Pick<Ticket, 'workflowSteps'>, nodeId: string): boolean {
  return isDeliveryStep(findStep(ticket.workflowSteps, nodeId))
}

/** 父任务已进入交付阶段：当前节点是交付节点，或已终态（done / cancelled）。 */
export function parentInDelivery(ticket: Pick<Ticket, 'status' | 'workflowSteps'>): boolean {
  return isFinalStatus(ticket.status) || isDeliveryNode(ticket, ticket.status)
}

/** 质量验收节点：evidence=qa 且不是交付节点（排除测试服务器回归 / 正式环境验证）。 */
export function isQaStep(step: WorkflowStepDef | null | undefined): boolean {
  return !!step && step.evidence === 'qa' && !isDeliveryStep(step)
}

/** 用户验收节点（approvalBy=user 且不是发布审批）。 */
export function isUserAcceptanceStep(step: WorkflowStepDef | null | undefined): boolean {
  return !!step && step.approvalBy === 'user' && step.approvalKind !== 'release'
}

/** 从入口沿正向边（非打回）广度优先的节点顺序；找不到入口时退回模板顺序。 */
export function orderedFromEntry(ticket: Pick<Ticket, 'workflowSteps' | 'workflowEdges'>): string[] {
  const entry = findStartStep(ticket.workflowSteps, ticket.workflowEdges)
  if (!entry) return ticket.workflowSteps.map(stepIdOf).filter(Boolean)
  const out: string[] = []
  const seen = new Set<string>()
  const queue = [stepIdOf(entry)]
  while (queue.length) {
    const id = queue.shift()!
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    for (const edge of outgoingEdges(id, ticket.workflowEdges)) {
      if (edge.kind === 'reject') continue
      if (findStep(ticket.workflowSteps, edge.to)) queue.push(edge.to)
    }
  }
  for (const step of ticket.workflowSteps) {
    const id = stepIdOf(step)
    if (id && !seen.has(id)) out.push(id)
  }
  return out
}

/**
 * 父任务自动推进的目标节点（§3.4 + D32 修订）：
 * 1. 第一个质量验收节点（evidence=qa 且非交付节点）——由测试子代理对集成结果跑一轮 QA；
 * 2. 没有则第一个用户验收节点（兜底路径，门禁按 §3.5 用集成记录放行）；
 * 3. 都没有则第一个合并节点；再没有 → 不推进（返回 undefined）。
 */
export function pickParentAdvanceTarget(ticket: Pick<Ticket, 'workflowSteps' | 'workflowEdges'>): string | undefined {
  const ordered = orderedFromEntry(ticket)
  return ordered.find((id) => isQaStep(findStep(ticket.workflowSteps, id)))
    ?? ordered.find((id) => isUserAcceptanceStep(findStep(ticket.workflowSteps, id)))
    ?? ordered.find((id) => findStep(ticket.workflowSteps, id)?.evidence === 'merge')
}

/**
 * R1 子任务终点判定：子任务在 nodeId 的轮次结算为 completed（gate 必须是 pass），
 * 且从该节点出发的所有非打回出边只通向交付节点或 done → 返回收口原因；否则 undefined（行为不变）。
 */
export function subtaskCloseReason(
  ticket: Pick<Ticket, 'parentId' | 'status' | 'workflowSteps' | 'workflowEdges'>,
  nodeId: string,
  result: { status: string; verdict?: 'pass' | 'fail' },
): string | undefined {
  if (!ticket.parentId || isFinalStatus(ticket.status)) return undefined
  const step = findStep(ticket.workflowSteps, nodeId)
  if (!step || result.status !== 'completed') return undefined
  const needsVerdict = step.gate === true || step.evidence === 'review' || step.evidence === 'qa'
  if (needsVerdict ? result.verdict !== 'pass' : result.verdict === 'fail') return undefined
  const forward = outgoingEdges(nodeId, ticket.workflowEdges).filter((edge) => edge.kind !== 'reject')
  if (!forward.length) return undefined
  const onlyDelivery = forward.every((edge) => edge.to === 'done' || isDeliveryStep(findStep(ticket.workflowSteps, edge.to)))
  if (!onlyDelivery) return undefined
  return '子任务交付收口：质量门禁通过，随父任务统一验收 / 合并 / 发版'
}

/** 未归档子任务（按编号升序）。 */
export function unarchivedChildren<T extends Pick<Ticket, 'parentId' | 'archived' | 'number'>>(tickets: T[], parentId: string): T[] {
  return tickets.filter((t) => t.parentId === parentId && !t.archived).sort((a, b) => a.number - b.number)
}

/** 用户 gate：节点声明 approvalBy=user，或没有执行角色的 gate（与客户端 isUserGateTicket 同口径）。 */
export function isUserGateTicket(ticket: Pick<Ticket, 'status' | 'workflowSteps'>): boolean {
  const step = findStep(ticket.workflowSteps, ticket.status)
  return step?.approvalBy === 'user' || (step?.gate === true && !step.assigneeRole)
}

/** 有未回复的开放问题（当前节点或未绑定节点）。 */
export function hasOpenQuestion(ticket: Pick<Ticket, 'status' | 'openQuestions'>): boolean {
  return !!ticket.openQuestions?.some((q) => !q.resolvedAt && !q.repliedAt && (!q.nodeId || q.nodeId === ticket.status))
}

export type ChildBucket = 'cancelled' | 'done' | 'blocked' | 'waiting' | 'running'

export const CHILD_BUCKET_LABEL: Record<ChildBucket, string> = {
  cancelled: '取消',
  done: '完成',
  blocked: '阻塞',
  waiting: '等待回复',
  running: '进行中',
}

/**
 * 子任务分桶（§4.2，按顺序取第一个命中）：
 * 取消 → 完成 → 阻塞（status=blocked 或当前节点最近一轮已结算且 fail 待返工）→ 等待回复（用户 gate / waiting_human / 未回复问题）→ 进行中。
 */
export function childBucket(child: Ticket): ChildBucket {
  if (child.status === 'cancelled') return 'cancelled'
  if (child.status === 'done') return 'done'
  if (child.status === 'blocked') return 'blocked'
  const ref = child.nodeSessions?.[child.status]
  if (ref?.finishedAt && !ref.supersededAt && ref.verdict === 'fail') return 'blocked'
  if (isUserGateTicket(child) || child.waitReason === 'waiting_human' || hasOpenQuestion(child)) return 'waiting'
  return 'running'
}

export interface ChildProgress {
  total: number
  done: number
  cancelled: number
  blocked: number
  waiting: number
  running: number
  /** 「7/8 完成 · 1 阻塞」：非零桶才出现。 */
  text: string
}

/** 父卡片进度摘要（§4.2）。 */
export function childProgress(children: Ticket[]): ChildProgress {
  const counts: Record<ChildBucket, number> = { cancelled: 0, done: 0, blocked: 0, waiting: 0, running: 0 }
  for (const child of children) counts[childBucket(child)]++
  const text = [`${counts.done}/${children.length} 完成`]
  for (const bucket of ['running', 'waiting', 'blocked', 'cancelled'] as ChildBucket[]) {
    if (counts[bucket]) text.push(`${counts[bucket]} ${CHILD_BUCKET_LABEL[bucket]}`)
  }
  return {
    total: children.length,
    done: counts.done,
    cancelled: counts.cancelled,
    blocked: counts.blocked,
    waiting: counts.waiting,
    running: counts.running,
    text: text.join(' · '),
  }
}

/** 全部未归档子任务都是终态（done / cancelled）。 */
export function allChildrenFinal(children: Ticket[]): boolean {
  return children.every((child) => isFinalStatus(child.status))
}

/**
 * 子任务交付文案（§4.6，按顺序）：
 * 自有发布记录 → 既有「完成 · 已随 V 发布」；自有 mergedRev 且父任务未合并 → 「完成 · 已合入 main · 随父任务发版」；
 * 父任务已合并且无发布记录 → 「完成 · 已随父任务合并」；父任务有发布记录 → 「完成 · 已随父任务 #P 发布 V」；否则 → 「完成 · 待父任务合并」。
 */
export function childDeliveryLabel(
  child: Pick<Ticket, 'status' | 'completion' | 'releaseRecord' | 'mergedRev'>,
  parent: Pick<Ticket, 'number' | 'mergedRev' | 'releaseRecord'> | undefined,
): string {
  const base = '完成'
  if (child.status !== 'done') return base
  if (child.releaseRecord) {
    const version = child.releaseRecord.version ?? child.completion?.version
    if (child.completion) {
      const name = child.completion.modeName || child.completion.modeId
      return [base, name, version].filter(Boolean).join(' · ')
    }
    return version ? `${base} · 已随 ${version} 发布` : base
  }
  if (child.mergedRev && !parent?.mergedRev) return `${base} · 已合入 main · 随父任务发版`
  if (parent?.mergedRev && !parent.releaseRecord) return `${base} · 已随父任务合并`
  if (parent?.releaseRecord) {
    return `${base} · 已随父任务 #${parent.number} 发布 ${parent.releaseRecord.version}`
  }
  return `${base} · 待父任务合并`
}

/** 流程从入口可达的节点里有质量验收节点（evidence=qa 且非交付节点）。 */
export function hasQaStep(ticket: Pick<Ticket, 'workflowSteps' | 'workflowEdges'>): boolean {
  return orderedFromEntry(ticket).some((id) => isQaStep(findStep(ticket.workflowSteps, id)))
}

/**
 * 门禁（§3.5，仅兜底路径）：流程**没有**质量验收节点时，父任务的「功能测试已通过」才可由集成记录替代——
 * integration 已完成、head 等于当前预览 commit 且等于父分支 HEAD、全部未归档子任务终态，并且父任务没有针对该
 * commit 的 QA 记录（有记录就以记录为准）。有质量验收节点的流程必须走 QA（口径与 main 约束 2 / PRD §3.5 一致）。
 */
export function integrationSatisfiesTest(input: {
  ticket: Pick<Ticket, 'integration' | 'functionalTest' | 'workflowSteps' | 'workflowEdges'>
  children: Ticket[]
  previewCommit: string | undefined
  head: string | undefined
}): boolean {
  const { ticket, children, previewCommit, head } = input
  if (!previewCommit || !head || previewCommit !== head) return false
  if (hasQaStep(ticket)) return false
  const integration = ticket.integration
  if (!integration || integration.status !== 'integrated' || integration.head !== head) return false
  if (!children.length || !allChildrenFinal(children)) return false
  const test = ticket.functionalTest
  if (test && test.commit === head) return test.verdict === 'pass'
  return true
}

/** 集成记录 skipped[] 的原因：子分支已是父分支祖先（详情按它区分「已在父分支」与其它未并入原因）。 */
export const INTEGRATION_SKIP_CONTAINED = '已在父分支'
/** 父任务没有仓库 / worktree（无代码交付）时，带分支的 done 子任务按此登记：没有父分支可并，集成记录要如实写明。 */
export const INTEGRATION_SKIP_NO_PARENT_REPO = '父任务无代码交付（无 worktree / 仓库），子任务分支未并入'

/** 子任务有没有可并入的分支（主仓库或任一关联仓库的 worktree）。 */
export function childHasBranch(child: Pick<Ticket, 'worktree' | 'repositoryWorktrees'>): boolean {
  return !!child.worktree?.branch || Object.values(child.repositoryWorktrees ?? {}).some((worktree) => !!worktree.branch)
}

/**
 * 父任务的集成是否还需要跑一次 R2：没有集成记录 / 不是 integrated / 有「done 且带分支」的子任务既不在 merged[]
 * 也不在 skipped[]（例如父任务已停在质量验收节点，子任务晚完成）。已 integrated 且带分支的 done 子任务都登记过 → false，
 * worker 不必每 5 秒重算。没有分支的 done 子任务（纯文档 / 无 worktree）不参与集成，不计入——否则父任务停在目标节点后
 * needsRun 永远为 true，worker 每 5 秒重算并写盘，还会占住 settle 的名额挤掉其它父任务。
 */
export function integrationNeedsRun(
  parent: Pick<Ticket, 'integration'>,
  children: Ticket[],
): boolean {
  const integration = parent.integration
  if (!integration || integration.status !== 'integrated') return true
  const seen = new Set([...integration.merged.map((m) => m.ticketId), ...integration.skipped.map((s) => s.ticketId)])
  return children.some((child) => child.status === 'done' && childHasBranch(child) && !seen.has(child.id))
}

/** 父卡片执行徽标（§4.2 优先级）：集成冲突 → 子任务阻塞 → 待集成；返回 undefined 表示交给节点徽标。 */
export function parentDeliveryBadge(
  parent: Pick<Ticket, 'integration' | 'worktree'>,
  children: Ticket[],
): { kind: 'error_blocked' | 'waiting_env'; label: string; detail: string } | undefined {
  const integration = parent.integration
  const active = children.filter((child) => !child.archived)
  if (integration?.status === 'conflict' && integration.conflict) {
    return {
      kind: 'error_blocked',
      label: '集成冲突',
      detail: `集成冲突：子任务 #${integration.conflict.number}（${integration.conflict.files.slice(0, 5).join(', ') || integration.conflict.branch}）`,
    }
  }
  const blocked = active.filter((child) => childBucket(child) === 'blocked')
  if (blocked.length) {
    return { kind: 'error_blocked', label: '子任务阻塞', detail: `阻塞：${blocked.map((child) => `#${child.number}`).join(' ')}` }
  }
  if (integration?.status === 'deferred') {
    return { kind: 'waiting_env', label: '待集成', detail: integration.deferredReason || '父任务 worktree 有未提交改动' }
  }
  return undefined
}
