import type { Activity, ExecutionRecord, InboxEvent, NodeRoundView, Ticket } from './api'

export interface TaskTraceBranch {
  id: string
  main: boolean
  nodeId?: string
  records: ExecutionRecord[]
  rounds: NodeRoundView[]
  messages: InboxEvent[]
  interactions: Activity[]
  events: Activity[]
}

export interface TaskTrace {
  main: TaskTraceBranch
  nodes: TaskTraceBranch[]
}

export type TaskTraceTimelineItem =
  | { id: string; kind: 'round'; at: number; main: false; nodeId: string; round: NodeRoundView }
  | { id: string; kind: 'record'; at: number; main: boolean; nodeId?: string; record: ExecutionRecord }
  | { id: string; kind: 'message'; at: number; main: boolean; nodeId?: string; message: InboxEvent }
  | { id: string; kind: 'interaction'; at: number; main: boolean; nodeId?: string; activity: Activity }
  | { id: string; kind: 'event'; at: number; main: boolean; nodeId?: string; activity: Activity }

/**
 * 任务轨迹默认只保留能解释执行结果的结构变化。建票、自动分配、派发/回写、
 * 模式、worktree/setup、交付验证和 host 自动注释都不在这里重复展示。
 */
const TRACE_EVENT_TYPES = new Set<Activity['type']>([
  'transition',
  'env',
  'acceptance',
  'merge',
  'deploy',
  'release',
  'takeover',
  'stop',
  // #77：宿主改绑留痕（任务级 main 活动）也要在任务轨迹里可见。
  'main',
  'error',
  'generation_stale',
  'side_effect_blocked',
  'side_effect_reconciled',
  // #155：AI 自主决策是任务轨迹里的一种行（type=ai_decision 走 event 分支，不能进互动行）。
  'ai_decision',
])

function activityTextBody(activity: Activity): string | undefined {
  const match = /^💬 main 回复：([\s\S]+)$/.exec(activity.text.trim())
  return match?.[1]?.trim()
}

function isInteractionActivity(activity: Activity): boolean {
  if (!activity.ticketId) return false
  if (activity.type === 'reply') return true
  if (activity.type !== 'comment') return false
  // #131 审查 r2 B5：过程记录保留全量历史（含 log / main 留痕）。notify_user 写的「📨 给用户留言」就是该消息
  // 在活动流里的历史来源（同页 AgentMessageCard 已删除）；不再按文案排除，也不重放 inbox 行、不计未读。
  return activity.actor === 'user' || activity.actor === 'main' || activity.actor === 'log'
}

function isTraceEvent(activity: Activity): boolean {
  return !!activity.ticketId && TRACE_EVENT_TYPES.has(activity.type)
}

function stepIdOf(step: Ticket['workflowSteps'][number]): string | undefined {
  const raw = step as unknown as { id?: unknown; name?: unknown }
  return typeof raw.id === 'string' && raw.id
    ? raw.id
    : typeof raw.name === 'string' && raw.name
      ? raw.name
      : undefined
}

/**
 * 任务轨迹是阅读模型，不合并底层存储：
 * - 执行记录和轮次是主体；
 * - main 分支归属任务级执行、对话、用户互动和必要状态变化；
 * - 节点分支归属该节点的轮次、执行记录、用户互动、Agent 留言和必要状态变化；
 * - 项目级公共记录不进入任务轨迹，dispatch/result 由轮次本身表达。
 */
export function buildTaskTrace(input: {
  ticket: Pick<Ticket, 'id' | 'workflowSteps'>
  executionRecords: readonly ExecutionRecord[]
  rounds: readonly NodeRoundView[]
  messages: readonly InboxEvent[]
  activities: readonly Activity[]
}): TaskTrace {
  const workflowOrder = input.ticket.workflowSteps.map(stepIdOf).filter((id): id is string => !!id)
  const known = new Set(workflowOrder)
  const main: TaskTraceBranch = {
    id: 'main',
    main: true,
    records: [],
    rounds: [],
    messages: [],
    interactions: [],
    events: [],
  }
  const nodes = new Map<string, TaskTraceBranch>()
  const ensureNode = (nodeId: string): TaskTraceBranch => {
    const existing = nodes.get(nodeId)
    if (existing) return existing
    const branch: TaskTraceBranch = {
      id: `node:${nodeId}`,
      main: false,
      nodeId,
      records: [],
      rounds: [],
      messages: [],
      interactions: [],
      events: [],
    }
    nodes.set(nodeId, branch)
    return branch
  }
  for (const record of input.executionRecords) {
    const nodeId = record.nodeId && record.nodeId !== '__main__' ? record.nodeId : undefined
    const branch = nodeId ? ensureNode(nodeId) : main
    branch.records.push(record)
  }
  for (const round of input.rounds) ensureNode(round.nodeId).rounds.push(round)
  for (const message of input.messages) {
    if (message.ticketId && message.ticketId !== input.ticket.id) continue
    const branch = message.nodeId ? ensureNode(message.nodeId) : main
    branch.messages.push(message)
  }
  for (const activity of input.activities) {
    if (!activity.ticketId) continue
    let nodeId: string | undefined
    if (activity.nodeId) nodeId = activity.nodeId
    else if (activity.type === 'reply' && activity.to && known.has(activity.to)) nodeId = activity.to
    else if (activity.from) nodeId = activity.from
    else if (activity.to) nodeId = activity.to
    const branch = nodeId ? ensureNode(nodeId) : main
    if (isInteractionActivity(activity)) {
      const body = activityTextBody(activity)
      const duplicatedByRecord = !!body && branch.records.some((record) => (
        record.kind === 'text' && record.text.includes(body)
      ))
      if (!duplicatedByRecord) branch.interactions.push(activity)
    } else if (isTraceEvent(activity)) {
      branch.events.push(activity)
    }
  }
  const order = new Map(workflowOrder.map((id, index) => [id, index]))
  return {
    main,
    nodes: [...nodes.values()].sort((left, right) => (
      (order.get(left.nodeId ?? '') ?? Number.MAX_SAFE_INTEGER)
      - (order.get(right.nodeId ?? '') ?? Number.MAX_SAFE_INTEGER)
      || (left.nodeId ?? '').localeCompare(right.nodeId ?? '')
    )),
  }
}

function roundKey(nodeId: string, round: number): string {
  return `${nodeId}:${round}`
}

/**
 * 把按归属整理好的轨迹摊平成单一时间流。main、各角色轮次、Agent 留言、
 * 用户互动和必要状态变化都作为同级条目，按时间倒序排列；main 不再单独聚合。
 */
export function buildTaskTimeline(
  trace: TaskTrace,
  options: {
    rounds: readonly NodeRoundView[]
    executionRecords: readonly ExecutionRecord[]
    roundActivityAt?: Readonly<Record<string, number>>
  },
): TaskTraceTimelineItem[] {
  const rows: Array<{ item: TaskTraceTimelineItem; index: number }> = []
  const push = (item: TaskTraceTimelineItem) => {
    rows.push({ item, index: rows.length })
  }
  const consumedRecords = new Set<string>()
  const roundMap = new Map(options.rounds.map((round) => [roundKey(round.nodeId, round.round), round]))

  for (const branch of trace.nodes) {
    const nodeId = branch.nodeId ?? ''
    for (const round of branch.rounds) {
      const key = roundKey(round.nodeId, round.round)
      const matching = options.executionRecords.filter((record) => (
        (record.nodeId ?? '') === round.nodeId
        && (record.round === undefined || record.round === round.round)
      ))
      for (const record of matching) consumedRecords.add(record.id)
      const at = Math.max(
        round.startedAt ?? 0,
        round.finishedAt ?? 0,
        options.roundActivityAt?.[key] ?? 0,
        ...matching.map((record) => record.at),
      )
      push({
        id: `round:${nodeId}:${round.round}`,
        kind: 'round',
        at,
        main: false,
        nodeId,
        round: roundMap.get(key) ?? round,
      })
    }
  }

  for (const branch of [trace.main, ...trace.nodes]) {
    for (const record of branch.records) {
      if (consumedRecords.has(record.id)) continue
      const nodeId = record.nodeId && record.nodeId !== '__main__' ? record.nodeId : undefined
      push({
        id: `record:${record.id}`,
        kind: 'record',
        at: record.at,
        main: !nodeId,
        ...(nodeId ? { nodeId } : {}),
        record,
      })
    }
    for (const message of branch.messages) {
      push({
        id: `message:${message.id}`,
        kind: 'message',
        at: message.createdAt,
        main: branch.main,
        ...(branch.nodeId ? { nodeId: branch.nodeId } : {}),
        message,
      })
    }
    for (const activity of branch.interactions) {
      push({
        id: `interaction:${activity.id}`,
        kind: 'interaction',
        at: activity.at,
        main: branch.main,
        ...(branch.nodeId ? { nodeId: branch.nodeId } : {}),
        activity,
      })
    }
    for (const activity of branch.events) {
      push({
        id: `event:${activity.id}`,
        kind: 'event',
        at: activity.at,
        main: branch.main,
        ...(branch.nodeId ? { nodeId: branch.nodeId } : {}),
        activity,
      })
    }
  }

  return rows
    .sort((left, right) => right.item.at - left.item.at || left.index - right.index)
    .map(({ item }) => item)
}
