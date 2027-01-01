// 迁移规则（纯函数）。所有状态变更的唯一判定入口，host 和工具层都调它。
//
// 合法目标 = 当前节点的出边 + 系统态（blocked / done / cancelled）。
// 边上的 rules 是给编排会话看的自然语言，host 不解析；host 只校验边是否存在。
// gate 的 verdict 由编排会话判定并写进 Activity，这里只做形式校验。

import { isFinalStatus, isSystemState, KEEP_CURRENT, targetableSystemStates } from './system-states'
import { findStep, outgoingEdges, stepIdOf } from './workflow'
import { isDeliveryStep } from './subtask'
import type { Ticket } from './types'

export type Verdict = 'pass' | 'fail'

export interface TransitionRequest {
  ticketId: string
  to: string
  actor: string
  reason?: string
  /**
   * #53：宿主自动流转的语义幂等键（仅 actor=host 带）。
   * 同键已结算过 → 不再写第二条 transition 活动 / 不重复建工作项；状态被同步回退回 from 时修回 to。
   */
  transitionKey?: string
  /**
   * 迁 done 时可带的完成方式（done 细分）。必须是本票流程声明的方式；
   * 没声明完成方式的流程不接受；声明 requiresVersion 的方式必须带 version。
   */
  completion?: { modeId: string; version?: string; releaseTicketId?: string }
  /**
   * 迁 done 时可带的发布记录（版本号 + 发版票 id）。与完成方式解耦：
   * 任何票都能写；流程没声明完成方式时也照样写。
   */
  releaseRecord?: { version: string; releaseTicketId?: string }
  /** M21：迁 done 时如果还有后续正向节点，必须显式确认跳过并给原因。 */
  skipRemaining?: boolean
  skipReason?: string
  /** 编排会话对 gate 的判定；没有 gate 时可省略。 */
  verdict?: Verdict
  /** 客户端/调用方看到的版本号；不一致返回 version_conflict。 */
  expectedVersion?: number
  /** 显式允许带走当前节点未结算的轮次（中止 / 跳过 / 人工确认）；默认 false。 */
  allowOpenRound?: boolean
  /**
   * 用户验收专用。只由 WorkbenchService.decideUserAcceptance 写入；
   * 普通 ticket.move / Agent 工具没有这个入口。
   */
  userDecision?: { note?: string; overrideReason?: string }
  /** 正式发布审批专用；只由 decideReleaseApproval 写入。 */
  releaseDecision?: { note?: string; overrideReason?: string }
  /**
   * #70 C2：main 代表用户在对话里批准发布时，必须逐字引用用户原话（≤500 字）。
   * 只在离开 approvalBy=user 的 release-approval 节点时使用；缺了 → user_quote_required。
   */
  userQuote?: string
  /**
   * #70 C/E：调用方设备 id（工具层透传）——落 release.approval.deviceId 与 transition 的 actorDeviceId；
   * 不传时用 service 级 resolver（宿主注入的本机设备）。v3 起不再用于执行设备写守卫。
   */
  localDeviceId?: string
  /**
   * main 对工作流策略的显式覆盖理由。只允许 actor=main，
   * Service 会校验长度并把理由及绕过的门禁写入审计活动。
   */
  mainOverrideReason?: string
  /**
   * 发起这次流转的会话 id 与来源说明（安全审查 M-S2）。只由发版回写传入：
   * 写进本次流转、完成方式、发布记录三条活动，事后能看出是谁发起的。
   * 其它调用方不传，既有工具口径不变。
   */
  actorSessionId?: string
  originLabel?: string
  /**
   * #30 宿主自动流转（子任务收口 / 父任务自动推进）显式放行的门禁。只对 actor=host 生效，
   * 放行事实（host:<code>）写进活动；不是 main 的 overrideReason，也不是给人手工跳步用的。
   */
  hostPolicy?: { kind: 'subtask-close' | 'parent-advance' | 'env-circuit-break' | 'blocked-recovery'; bypass: string[] }
  /** #155：迁 blocked 时必须带的四要素报告（where / tried / why / whatYouMustDo）；缺字段 422。 */
  blockedReport?: unknown
}

export type TransitionError =
  | 'ticket_not_found'
  | 'ticket_archived'
  | 'unknown_target'
  | 'sentinel_target'
  | 'already_there'
  | 'final_status'
  | 'no_edge'
  | 'blocked_recovery_only'
  | 'verdict_required'
  | 'fail_requires_reject'
  | 'pass_on_reject'
  | 'invalid_verdict'
  | 'remaining_steps'
  | 'version_conflict'

export type TransitionCheck =
  | { ok: true; bypassed?: string[] }
  | { ok: false; code: TransitionError; message: string }

/** 当前状态下所有可作为目标的节点/系统态。 */
export function legalTargets(ticket: Pick<Ticket, 'status' | 'workflowSteps' | 'workflowEdges' | 'blockedFrom' | 'parentId'>): string[] {
  if (isFinalStatus(ticket.status)) return []
  if (ticket.status === 'blocked') {
    const back = ticket.blockedFrom && findStep(ticket.workflowSteps, ticket.blockedFrom) ? [ticket.blockedFrom] : []
    return deliveryFiltered(ticket, [...back, 'cancelled'])
  }
  const nodes = outgoingEdges(ticket.status, ticket.workflowEdges).map((e) => e.to)
  const systems = targetableSystemStates().filter((s) => s !== ticket.status)
  return deliveryFiltered(ticket, [...new Set([...nodes, ...systems])])
}

/**
 * #30：子任务不单独验收 / 合并 / 发版——交付节点不是子任务的合法目标（看板拖拽列变灰；
 * moveTicket 另有服务端门禁 subtask_delivery_via_parent，main 可带 overrideReason 应急越过）。
 */
function deliveryFiltered(ticket: Pick<Ticket, 'workflowSteps' | 'parentId'>, targets: string[]): string[] {
  if (!ticket.parentId) return targets
  return targets.filter((to) => !isDeliveryStep(findStep(ticket.workflowSteps, to)))
}

export function checkTransition(ticket: Ticket, request: TransitionRequest): TransitionCheck {
  const mainOverride = request.actor === 'main' && Boolean(request.mainOverrideReason?.trim())
  const bypassed: string[] = []
  // #30 宿主自动流转放行：只认 hostPolicy 里列出的门禁，其余策略照常。
  const hostBypass = request.actor === 'host' && request.hostPolicy ? new Set(request.hostPolicy.bypass) : undefined
  const allowHost = (code: TransitionError): boolean => {
    if (!hostBypass?.has(code)) return false
    bypassed.push(`host:${code}`)
    return true
  }
  if (request.expectedVersion !== undefined && request.expectedVersion !== ticket.version) {
    return { ok: false, code: 'version_conflict', message: '任务已被其他地方修改，请刷新后重试。' }
  }
  if (ticket.archived) return { ok: false, code: 'ticket_archived', message: '任务已归档，不能变更状态。' }

  const to = request.to
  if (!to) return { ok: false, code: 'unknown_target', message: '缺少目标状态。' }
  if (to === KEEP_CURRENT) return { ok: false, code: 'sentinel_target', message: '__KEEP_CURRENT__ 是哨兵值，不能作为目标。' }

  const isNode = findStep(ticket.workflowSteps, to) !== null
  if (!isNode && !isSystemState(to)) {
    return { ok: false, code: 'unknown_target', message: `目标状态不存在：${to}` }
  }
  if (to === ticket.status) return { ok: false, code: 'already_there', message: '任务已经处于该状态。' }

  // M21 完成门禁：还有后续正向节点时，done 必须显式跳过 + 原因（cancelled 不受限）。
  if (to === 'done' && !request.skipRemaining && !mainOverride) {
    const remaining = remainingSteps(ticket)
    if (remaining.length) {
      if (!allowHost('remaining_steps')) {
        return {
          ok: false,
          code: 'remaining_steps',
          message: `还有后续节点没走：${remaining.map((s) => s.title).join('、')}。确实不需要走完时传 skipRemaining=true 并写 skipReason。`,
        }
      }
    }
  }
  if (to === 'done' && request.skipRemaining) {
    const reason = String(request.skipReason ?? '').trim()
    if (!reason) return { ok: false, code: 'remaining_steps', message: '跳过剩余节点必须写原因（skipReason）。' }
  }

  if (isFinalStatus(ticket.status)) {
    if (mainOverride) bypassed.push('final_status')
    else return { ok: false, code: 'final_status', message: `任务已处于终态 ${ticket.status}，不能再迁移。` }
  }

  if (ticket.status === 'blocked') {
    if (to !== ticket.blockedFrom && to !== 'cancelled') {
      if (mainOverride) bypassed.push('blocked_recovery_only')
      else if (allowHost('blocked_recovery_only')) {
        // 宿主自动推进：父任务可能停在 blocked，子任务全部完成后直接推进到目标节点。
      }
      else {
        return {
          ok: false,
          code: 'blocked_recovery_only',
          message: `阻塞中只能回到 ${ticket.blockedFrom ?? '原节点'} 或取消；main 如已确认新的去向，请填写 overrideReason。`,
        }
      }
    }
  } else if (isNode) {
    const edge = outgoingEdges(ticket.status, ticket.workflowEdges).find((e) => e.to === to)
    if (!edge) {
      if (mainOverride) bypassed.push('no_edge')
      else if (allowHost('no_edge')) {
        // 宿主自动推进：目标节点与当前节点之间没有直接边。
      }
      else return { ok: false, code: 'no_edge', message: `没有从 ${ticket.status} 到 ${to} 的流转边。` }
    }
    // gate 语义由模板显式声明（step.gate），不靠 id 猜。
    const step = findStep(ticket.workflowSteps, ticket.status)
    if (step?.gate === true && edge) {
      if (request.verdict === undefined) {
        if (mainOverride) bypassed.push('verdict_required')
        else return { ok: false, code: 'verdict_required', message: `从 ${ticket.status} 流转需要 gate verdict（pass/fail）；子代理已回写结果时省略 verdict 会自动取最近一次判定，main 也可以填写 overrideReason 后显式收口。` }
      }
      // 打回边显式声明（edge.kind = reject）。老快照没有 kind、也就没有打回边：保持原来的宽松行为，不强行拦截。
      const rejectEdges = outgoingEdges(ticket.status, ticket.workflowEdges).filter((e) => e.kind === 'reject')
      if (request.verdict === 'fail' && rejectEdges.length > 0 && edge.kind !== 'reject') {
        if (mainOverride) bypassed.push('fail_requires_reject')
        else {
          return {
            ok: false,
            code: 'fail_requires_reject',
            message: `审查不通过必须走打回边（${rejectEdges.map((e) => e.label || e.to).join(' / ')}），不能走 ${edge.label || to}；main 如已综合判断确需越边流转，请填写 overrideReason。`,
          }
        }
      }
      if (request.verdict === 'pass' && edge.kind === 'reject') {
        if (mainOverride) bypassed.push('pass_on_reject')
        else return { ok: false, code: 'pass_on_reject', message: `审查通过不能走打回边 ${edge.label || to}，请选正向边；main 如已综合判断确需越边流转，请填写 overrideReason。` }
      }
    }
  }

  if (request.verdict !== undefined && request.verdict !== 'pass' && request.verdict !== 'fail') {
    return { ok: false, code: 'invalid_verdict', message: 'verdict 只能是 pass 或 fail。' }
  }

  return bypassed.length ? { ok: true, bypassed: [...new Set(bypassed)] } : { ok: true }
}

/** 当前节点还有哪些「后续正向节点」（沿非打回边传递闭包，目标是节点而不是系统态）。 */
export function remainingSteps(ticket: Ticket): Array<{ nodeId: string; title: string }> {
  const out: Array<{ nodeId: string; title: string }> = []
  const seen = new Set<string>()
  const queue = outgoingEdges(ticket.status, ticket.workflowEdges)
    .filter((e) => e.kind !== 'reject' && findStep(ticket.workflowSteps, e.to) !== null)
    .map((e) => e.to)
  while (queue.length) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const step = findStep(ticket.workflowSteps, id)
    if (!step) continue
    out.push({ nodeId: id, title: step.title || step.name || id })
    for (const e of outgoingEdges(id, ticket.workflowEdges)) {
      if (e.kind !== 'reject' && findStep(ticket.workflowSteps, e.to) !== null) queue.push(e.to)
    }
  }
  return out
}

/**
 * 迁移后的负责角色（产品文档「自动分配流程」，01 §2 任务 / §19 D11）：
 * - 进入 cancelled → 清空；
 * - 目标是节点且节点配了 assigneeRole → 同步为该角色；
 * - 目标节点没配角色、或目标是 blocked/done 等系统态 → 保持当前角色。
 */
export function resolveAssignee(ticket: Ticket, to: string): string | undefined {
  if (to === 'cancelled') return undefined
  return findStep(ticket.workflowSteps, to)?.assigneeRole ?? ticket.assigneeRole
}

/** 迁移后的票面字段。 */
export function applyTransition(ticket: Ticket, request: TransitionRequest, now: number): Ticket {
  const next: Ticket = { ...ticket, status: request.to, version: ticket.version + 1, updatedAt: now }
  if (request.to === 'done' && request.skipRemaining) {
    const skipped = remainingSteps(ticket).map((s) => ({ nodeId: s.nodeId, title: s.title, at: now, reason: request.skipReason }))
    if (skipped.length) next.skippedSteps = [...(ticket.skippedSteps ?? []), ...skipped]
  }
  if (request.to === 'blocked') next.blockedFrom = ticket.status
  if (ticket.status === 'blocked' && request.to !== 'blocked') {
    delete next.blockedFrom
    delete next.blockedBy
  }
  const role = resolveAssignee(ticket, request.to)
  if (role) next.assigneeRole = role
  else delete next.assigneeRole
  return next
}

export function describeTransition(ticket: Ticket, request: TransitionRequest): string {
  const base = `${ticket.status} → ${request.to}`
  if (request.reason) return `${base}：${request.reason}`
  if (request.verdict) return `${base}（${request.verdict}）`
  return base
}

/** 节点显示名，给 UI 和 Activity 用。 */
export function stepLabel(steps: Ticket['workflowSteps'], id: string): string {
  const step = findStep(steps, id)
  return step?.title || step?.name || stepIdOf(step) || id
}
