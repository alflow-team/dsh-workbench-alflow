// #112 R0：建票即定路线 + 对账驱动推进的纯函数层（不读 store、不碰 IO）。
// - applyRouteToEdges：按路线在票快照的边上打 selected 标记（可逆、不删边、reject 边不参与）。
// - routeStops：沿 selected 正向边从入口走出的路线节点序列。
// - inferRoute：存量票 / 建票未带路线时按现状推断一次。
// - resolveRejectTarget：gate 不通过 / blocked 时沿路线打回的三级退化链。
// - humanGateOf：人工门禁的结构化判定（对账下零动作；snapshot 归入 waiting_user）。
import { isFinalStatus, isSystemState, KEEP_CURRENT } from './system-states'
import { stepRequiresEnv } from './types'
import type {
  Activity,
  Store,
  Ticket,
  TicketRoute,
  WorkflowEdge,
  WorkflowStepDef,
} from './types'

export type TicketRouteInput = Pick<TicketRoute, 'uiDesign' | 'devKind'>
export type TicketDevKind = TicketRoute['devKind']

const DEV_KINDS: readonly TicketDevKind[] = ['backend', 'frontend', 'fullstack']

/** 路线输入的形状校验（缺字段 / 非法枚举 → invalid_route 由调用方转成 422）。 */
export function parseRouteInput(raw: unknown): TicketRouteInput | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (typeof value.uiDesign !== 'boolean') return undefined
  if (typeof value.devKind !== 'string' || !(DEV_KINDS as readonly string[]).includes(value.devKind)) return undefined
  return { uiDesign: value.uiDesign, devKind: value.devKind as TicketDevKind }
}

export function formatRoute(route: Pick<TicketRoute, 'uiDesign' | 'devKind' | 'source'> | undefined | null): string {
  if (!route) return '无'
  return `{uiDesign:${route.uiDesign ? 'true' : 'false'},devKind:${route.devKind},source:${route.source}}`
}

/** 路线节点序列（沿 selected 正向边从入口走；收敛保证唯一去向）。取不到路线返回 []。 */
export function routeStops(
  ticket: Pick<Ticket, 'route' | 'workflowSteps' | 'workflowEdges'>,
): string[] {
  if (!ticket.route) return []
  const entry = findEntry(ticket.workflowSteps, ticket.workflowEdges)
  if (!entry) return []
  const stops: string[] = []
  const seen = new Set<string>()
  let current: string | undefined = entry
  while (current && !seen.has(current)) {
    stops.push(current)
    seen.add(current)
    const next = ticket.workflowEdges.filter((edge) =>
      edge.from === current
      && edge.kind !== 'reject'
      && edge.selected === true
      && !seen.has(edge.to),
    )
    if (next.length !== 1) break
    current = next[0]!.to
  }
  return stops
}

/** 入口节点：优先 isStart，否则没有正向入边的第一个节点（与 workflow.findStartStep 同口径，避免循环依赖）。 */
function findEntry(steps: WorkflowStepDef[], edges: WorkflowEdge[]): string | undefined {
  const idOf = (step: WorkflowStepDef) => step.id ?? step.name ?? step.title
  const incoming = new Set(edges.filter((edge) => edge.kind !== 'reject' && edge.to).map((edge) => edge.to))
  const start = steps.find((step) => step.isStart === true)
    ?? steps.find((step) => {
      const stepId = idOf(step)
      return !!stepId && !incoming.has(stepId)
    })
  return (start && idOf(start)) || undefined
}

/**
 * #112 R0：按路线重新收敛票快照上的正向边。
 * 规则（确定性，可重复执行）：
 * 1. 清掉所有 selected；
 * 2. 只有一个正向边的节点：选它（线性节点天然唯一去向）；
 * 3. 多个正向边的节点：req-review / ui-design / dev-frontend(fullstack) 按路线选唯一一条；
 *    其它多正向边（未知拓扑）不标记 → R1 归入 decision；
 * 4. fullstack 顺序执行：dev-frontend → dev-backend（模板没有这条边时在票快照里合成，id 固定可追溯），
 *    且 dev-frontend 不再直接去 code-review；
 * 5. reject 边不参与收敛（保留、不标记）。
 */
export function applyRouteToEdges(
  ticketId: string,
  _steps: WorkflowStepDef[],
  edges: WorkflowEdge[],
  route: TicketRouteInput,
): WorkflowEdge[] {
  const synthPrefix = `route:${ticketId}:`
  // 去掉上一次合成边，避免重复改路线后堆积；其余边保留并清 selected。
  const result: WorkflowEdge[] = edges
    .filter((edge) => !(typeof edge.id === 'string' && edge.id.startsWith(synthPrefix)))
    .map((edge) => {
      const copy: WorkflowEdge = { ...edge }
      delete copy.selected
      return copy
    })
  const forwards = new Map<string, WorkflowEdge[]>()
  for (const edge of result) {
    if (edge.kind === 'reject') continue
    const list = forwards.get(edge.from) ?? []
    list.push(edge)
    forwards.set(edge.from, list)
  }
  // 1/2：清空后先选「唯一正向边」。
  for (const list of forwards.values()) {
    if (list.length === 1) list[0]!.selected = true
  }
  const select = (from: string, to: string): void => {
    const list = forwards.get(from) ?? []
    const found = list.find((edge) => edge.to === to)
    if (found) {
      for (const edge of list) delete edge.selected
      found.selected = true
      return
    }
    // fullstack 合成 dev-frontend → dev-backend。
    if (from === 'dev-frontend' && to === 'dev-backend') {
      for (const edge of list) delete edge.selected
      const synthesized: WorkflowEdge = {
        id: `${synthPrefix}dev-frontend>dev-backend`,
        from: 'dev-frontend',
        to: 'dev-backend',
        kind: 'forward',
        label: '路线：前端完成后进入后端',
        selected: true,
      }
      result.push(synthesized)
      const next = forwards.get(from) ?? []
      next.push(synthesized)
      forwards.set(from, next)
    }
  }
  // 3：需求评审按路线选边（uiDesign 优先进入设计；纯后端直达后端；纯前端 / fullstack 无设计时直达前端）。
  if (forwards.has('req-review')) {
    const target = route.uiDesign
      ? 'ui-design'
      : route.devKind === 'backend'
        ? 'dev-backend'
        : 'dev-frontend'
    select('req-review', target)
  }
  // 3：设计节点按 devKind 选边（fullstack 顺序执行 → 先前端）。
  if (forwards.has('ui-design')) {
    select('ui-design', route.devKind === 'backend' ? 'dev-backend' : 'dev-frontend')
  }
  // 4：fullstack 的前端之后是后端；其它路线里 dev-frontend 若不在路线上则不选（避免跑到 code-review 抢唯一去向）。
  if (route.devKind === 'fullstack' && forwards.has('dev-frontend')) {
    select('dev-frontend', 'dev-backend')
  }
  return result
}

/** 沿来路打回 → 路线上一站 → 兜底 decision 的三级退化链。 */
export interface RejectResolution {
  targetNodeId?: string
  rule: 'origin' | 'route' | 'none'
  from?: string
  /** 当前节点的 reject 候选边（审计用）。 */
  candidates: string[]
  reason: string
}

/**
 * #112 R3：gate fail / blocked（非人工）的打回去向。
 * 1. 来路优先：最近一次进入当前节点的 transition.from 是本节点的一条 reject 边目标时，打回 from；
 * 2. 路线上一站：审查 / 安全审查 / QA 按 devKind 回 dev-*；其它节点回路线序列前一站；
 * 3. 兜底：无目标，给出候选 reject 边 + 原因，由 R1 生成 decision。
 */
export function resolveRejectTarget(
  ticket: Pick<Ticket, 'id' | 'route' | 'status' | 'workflowSteps' | 'workflowEdges' | 'title' | 'description' | 'nodeSessions' | 'nodeHistory' | 'createdAt'>,
  activities: readonly Activity[],
): RejectResolution {
  const nodeId = ticket.status
  const rejectTargets = ticket.workflowEdges
    .filter((edge) => edge.from === nodeId && edge.kind === 'reject')
    .map((edge) => edge.to)
  const candidates = [...new Set(rejectTargets)]
  const label = (target: string) => `${nodeId} → ${target}`
  const route = ticket.route ?? inferRoute(ticket, activities)
  const stops = ticket.route ? routeStops(ticket) : []
  const isUsable = (id: string | undefined): id is string => (
    !!id && id !== nodeId && !isSystemState(id) && !isFinalStatus(id)
  )
  const step = ticket.workflowSteps.find((candidate) => (candidate.id ?? candidate.name) === nodeId)
  // 1. 来路：最近的 to === 当前节点 的 transition 的 from；且当前节点确实有到 from 的打回边。
  const froms = activities
    .filter((a) => a.ticketId === ticket.id && a.type === 'transition' && a.to === nodeId && isUsable(a.from))
    .sort((a, b) => b.at - a.at)
  const from = froms[0]?.from
  if (from && rejectTargets.includes(from) && (stops.length === 0 || stops.includes(from))) {
    return {
      targetNodeId: from,
      rule: 'origin',
      from,
      candidates,
      reason: `按来路打回：由 ${from} 进入本节点（${label(from)}；候选打回边：${candidates.join(' / ') || '无'}）`,
    }
  }
  // 2. 路线上一站：审查 / 安全审查 / QA 按 devKind，回最后一个开发节点。
  const devTarget = route.devKind === 'frontend' ? 'dev-frontend' : 'dev-backend'
  const isReviewLike = nodeId === 'code-review' || nodeId === 'security-review' || nodeId === 'qa-testing'
    || step?.evidence === 'review' || step?.evidence === 'qa'
  if (rejectTargets.includes(devTarget) && isReviewLike && isUsable(devTarget)) {
    const ruleName = stops.length ? '沿路线打回' : '沿路线打回（按 devKind 推断路线）'
    return {
      targetNodeId: devTarget,
      rule: 'route',
      candidates,
      reason: `${ruleName}：${nodeId} 的路线上一站为 ${devTarget}（devKind=${route.devKind}；候选打回边：${candidates.join(' / ') || '无'}）`,
    }
  }
  if (stops.length) {
    const index = stops.indexOf(nodeId)
    const previous = index > 0 ? stops[index - 1] : undefined
    if (previous && rejectTargets.includes(previous) && isUsable(previous)) {
      return {
        targetNodeId: previous,
        rule: 'route',
        candidates,
        reason: `沿路线打回：${nodeId} 的路线上一站为 ${previous}（候选打回边：${candidates.join(' / ') || '无'}）`,
      }
    }
  }
  // 3. 兜底。
  return {
    rule: 'none',
    candidates,
    reason: `无法沿路线打回：${stops.length ? '路线上一站不是合法打回边 / 来路不在路线上' : '取不到路线序列'}；候选：${candidates.join(' / ') || '无'}`,
  }
}

/**
 * #112：存量票 / 建票未带路线时按现状推断一次。
 * 规则（PRD §2.6 ③）：去过 ui-design → uiDesign=true, fullstack；去过前端 → frontend；
 * 去过后端 / 纯后端描述 → backend；其它 → uiDesign=true, fullstack。
 */
export function inferRoute(
  ticket: Pick<Ticket, 'id' | 'status' | 'title' | 'description' | 'nodeSessions' | 'nodeHistory' | 'createdAt'>,
  activities: readonly Activity[],
): TicketRouteInput {
  const visited = visitedNodes(ticket, activities)
  const uiDesign = visited.has('ui-design')
  const frontend = visited.has('dev-frontend')
  const backend = visited.has('dev-backend')
  if (uiDesign) return { uiDesign: true, devKind: 'fullstack' }
  if (frontend && backend) return { uiDesign: false, devKind: 'fullstack' }
  if (frontend) return { uiDesign: false, devKind: 'frontend' }
  if (backend) return { uiDesign: false, devKind: 'backend' }
  const text = `${ticket.title ?? ''}\n${ticket.description ?? ''}`
  if (/(后端|服务端|接口|数据库|backend|\bapi\b)/iu.test(text)
    && !/(界面|页面|前端|UI|UX|原型|样式|视觉)/iu.test(text)) {
    return { uiDesign: false, devKind: 'backend' }
  }
  return { uiDesign: true, devKind: 'fullstack' }
}

/**
 * 推断用的访问节点集合：只统计**本票**的节点历史与 transition 活动。
 * 审查 r1 #2：三个调用点都传全仓 activities，必须在这里按 ticketId 过滤，避免别的票的路线污染本票。
 */
function visitedNodes(
  ticket: Pick<Ticket, 'id' | 'status' | 'nodeSessions' | 'nodeHistory'>,
  activities: readonly Activity[],
): Set<string> {
  const visited = new Set<string>()
  visited.add(ticket.status)
  for (const nodeId of Object.keys(ticket.nodeSessions ?? {})) visited.add(nodeId)
  for (const round of ticket.nodeHistory ?? []) if (round.nodeId) visited.add(round.nodeId)
  for (const a of activities) {
    if (a.type !== 'transition') continue
    if (a.ticketId !== ticket.id) continue
    if (a.to) visited.add(a.to)
    if (a.from) visited.add(a.from)
  }
  return visited
}

/** 推断依据（写活动 / 可审计用）。 */
export function inferRouteBasis(
  ticket: Pick<Ticket, 'id' | 'status' | 'title' | 'description' | 'nodeSessions' | 'nodeHistory'>,
  route: TicketRouteInput,
  activities: readonly Activity[] = [],
): string {
  const visited = visitedNodes(ticket, activities)
  if (visited.has('ui-design')) {
    return '历史 / 当前经过 ui-design'
  }
  if (route.devKind === 'backend') return '历史 / 当前经过 dev-backend 或任务描述为后端'
  if (route.devKind === 'frontend') return '历史 / 当前经过 dev-frontend'
  if (route.devKind === 'fullstack') return '历史同时经过 dev-frontend 与 dev-backend'
  return '无路线历史，按默认（需要界面 + 前后端）'
}

/** #112 R5：人工门禁类型（snapshot waiting_user[].gateKind）。 */
export type HumanGateKind = 'acceptance' | 'release' | 'question' | 'blocked' | 'irreversible' | 'env_failed'

/**
 * 结构化人工门禁判定（PRD §2.5）。命中即对账零动作（只做 R5 归类 / 超时告警），
 * 绝不自动流转、不代签。只用字段，不靠文案正则猜节点语义（唯一例外是 merge 的「等待用户决策」收件箱，沿用 #55）。
 */
export function humanGateOf(
  ticket: Ticket,
  step: WorkflowStepDef | undefined | null,
  state: Pick<Store, 'inbox'>,
): { gateKind: HumanGateKind; since: number } | undefined {
  const since = ticket.updatedAt || ticket.createdAt
  if (ticket.status === 'blocked') return { gateKind: 'blocked', since }
  if (ticket.sideEffectHold === true) return { gateKind: 'irreversible', since }
  const inbox = state.inbox ?? []
  if (ticket.status === 'merge'
    && inbox.some((event) => event.ticketId === ticket.id && !event.read && event.type === 'user_action_required'
      && /^等待用户决策[:：]/u.test(event.detail ?? ''))) {
    return { gateKind: 'irreversible', since }
  }
  if (step?.awaitingRelease === true) return { gateKind: 'release', since }
  if (step?.approvalBy === 'user') {
    return { gateKind: step.approvalKind === 'release' ? 'release' : 'acceptance', since }
  }
  if (step?.gate === true && !step.assigneeRole) return { gateKind: 'acceptance', since }
  if (ticket.release?.plan && ticket.release.approval?.decision !== 'approved') {
    return { gateKind: 'release', since }
  }
  if ((step?.requiresReleaseApproval === true || step?.requiresReleaseLive === true)
    && ticket.release?.approval?.decision !== 'approved') {
    return { gateKind: 'release', since }
  }
  if (ticket.waitReason === 'waiting_human') {
    const blockingQuestion = ticket.openQuestions?.some((question) =>
      !question.resolvedAt && !question.repliedAt
      && (!question.nodeId || question.nodeId === ticket.status))
    // 宿主的已失效内部提醒不算人工门禁（#55 既有「假 waiting_human 自动清理」口径）；
    // 否则旧的派发失败 / 旧流程 merge 决策会被误当成真人等待，永远清不掉。
    const internalStale = (event: { detail?: string; type?: string }): boolean => {
      const detail = event.detail ?? ''
      if (/^自动执行连续失败/u.test(detail)) return true
      const humanStep = step?.approvalBy === 'user' || (step?.gate === true && !step.assigneeRole)
      return !humanStep
        && event.type === 'user_action_required'
        && /^需要处理：合并前缺少绑定当前 commit 的用户验收记录/u.test(detail)
    }
    const blockingAction = inbox.some((event) =>
      event.ticketId === ticket.id && !event.read && event.type === 'user_action_required'
      && (!event.nodeId || event.nodeId === ticket.status) && !internalStale(event))
    if (blockingQuestion || blockingAction) return { gateKind: 'question', since }
  }
  // P0-2 / #9 D6：环境等待只拦需要环境的节点（与原 sync 口径一致）。
  if (ticket.waitReason === 'waiting_env' && ticket.env?.status === 'failed' && stepRequiresEnv(step)) {
    return { gateKind: 'env_failed', since }
  }
  if (step && (step.requiresAcceptedCommit === true || step.opens_pr === true || step.evidence === 'merge')
    && !(ticket.mergedAt || ticket.acceptance?.decision === 'accepted')) {
    return { gateKind: 'acceptance', since }
  }
  return undefined
}

/** 人工确认 gate（所有 AI 介入频率档位下都不受设置影响，仍停下来等用户）：approvalBy=user 或无 assigneeRole 的 gate。 */
export function isHumanWorkflowGate(_ticket: Pick<Ticket, 'id'>, step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  return step.approvalBy === 'user' || (step.gate === true && !step.assigneeRole)
}

/** 路线里是否存在某个节点（含系统态排除）。 */
export function routeIncludes(ticket: Pick<Ticket, 'route' | 'workflowSteps' | 'workflowEdges'>, nodeId: string): boolean {
  return routeStops(ticket).includes(nodeId)
}

/** 当前节点是否在路线内（没有路线时返回 true，避免把老票误判成脱线）。 */
export function currentNodeOnRoute(ticket: Pick<Ticket, 'route' | 'status' | 'workflowSteps' | 'workflowEdges'>): boolean {
  if (!ticket.route) return true
  return routeStops(ticket).includes(ticket.status) || isSystemState(ticket.status) || isFinalStatus(ticket.status)
}

/** 当前节点是否还有可自动推进的下一步（未知拓扑 / 脱线时为 false，R1 归入 decision）。 */
export function isKnownRouteNode(step: WorkflowStepDef | undefined | null): boolean {
  return !!step && step.status !== KEEP_CURRENT
}
