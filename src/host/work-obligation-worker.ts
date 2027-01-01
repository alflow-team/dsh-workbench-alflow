// 宿主持久工作项 worker：机械动作（派发、推进、返工）由宿主直接执行，
// 不再依赖 main 在某个聊天 turn 里「记得」调用工具。所有状态先落 Store，
// 进程重启后从 pending / 过期 leased 工作项继续。
import { randomUUID } from 'node:crypto'
import { ServiceError, isMergeStep, type WorkbenchService } from '../domain/service'
import {
  ALTERNATIVE_EVIDENCE_DECISION_SUFFIX,
  ORPHAN_INBOX_DEDUPE_PREFIX,
  decisionKindOf,
  implicitInheritEnabled,
  isNoMainDecision,
  orchestratorCandidate,
  ticketNeedsOrchestrator,
  waitingGateDecisionKind,
  type OrchestratorReachability,
} from '../domain/orchestrator'
import { isDeliveryStep } from '../domain/subtask'
import { DEFAULT_MAX_CONCURRENT_DISPATCHES, isRateLimitError } from '../domain/rate-limit'
import { isFinalStatus } from '../domain/system-states'
import {
  ORCHESTRATOR_ORPHAN_AFTER_MS,
  ORCHESTRATOR_PROBE_INTERVAL_MS,
  RECOVER_BACKOFF_MS,
  STALE_GRACE_MS,
  STALE_RUNNING_EXPIRE_MS,
  type DecisionKind,
  type Store,
  type Ticket,
  type WorkObligation,
  type WorkObligationKind,
} from '../domain/types'
import { findStep, outgoingEdges } from '../domain/workflow'
import type { AgentsLike, SessionControllerLike, SubagentsLike } from './platform-services'
import { agentIsRunning } from './platform-services'
import { startNodeSubagent } from './subagent-dispatch'
import { repairUnboundCurrentRounds } from './unbound-repair'
import { readServiceSnapshot, type ReadableWorkbenchService } from './read-service'
import { isRateLimitedRound, type RoundEvent } from './round-outcome'
import { redactCommand } from '../runtime/effects'

/** 宿主推进遇到这些结构化业务门禁时转成决策/等待，不用错误文案正则猜状态。 */
const WAITING_GATE_CODES = new Set([
  'preview_not_current',
  'functional_test_not_current',
  'functional_test_not_passed',
  'record_merge_required',
  'merge_not_on_main',
  'merge_record_mismatch',
  // #54 R2.7：宿主自动合并前置不满足 / 集成未就绪一律转等待，不自动重试。
  'merge_precondition',
  'merge_warnings',
  'integration_conflict',
  'integration_not_ready',
  'already_merged',
  'release_plan_missing',
  'staging_regression_required',
  'release_approval_required',
  'release_not_live',
  'children_not_finished',
  'critical_node_not_completed',
  'node_round_open',
])

export interface WorkObligationWorker {
  runOnce(maxItems?: number): Promise<{ processed: number; pending: number }>
  dispose(): void
}

/** 派发 / 恢复类工作项的最大尝试次数：3 档退避各一次，第 4 次仍失败才转人工。 */
export const DISPATCH_MAX_ATTEMPTS = RECOVER_BACKOFF_MS.length + 1

/**
 * P0-1 退避表：dispatch / recover 第 1/2/3 次失败分别延后 1 / 5 / 15 分钟；其它工作项沿用 15s × attempts。
 * 超过退避表（最后一次）返回 undefined，由调用方按 maxAttempts 判 failed。
 */
export function recoverBackoffMs(item: Pick<WorkObligation, 'kind' | 'attempts'>, maxAttempts = DISPATCH_MAX_ATTEMPTS): number | undefined {
  if (item.kind !== 'dispatch' && item.kind !== 'recover') return undefined
  if (item.attempts >= maxAttempts) return undefined
  return RECOVER_BACKOFF_MS[Math.min(item.attempts, RECOVER_BACKOFF_MS.length) - 1]
}

/**
 * #80 并发闸门口径（D1）：本机 store 里所有票的 nodeSessions[*] 中「当前轮未结算且平台存活」的轮次。
 * 不计 main 会话、用户 / main 手动 subagent、其它设备的轮次、已 ended_no_result / interrupted / superseded 的轮次。
 * agents registry 不可用（undefined）时按 fail-open 返回 0：宁可放行也不把队列卡死（审查 r2 m5 的已知取舍）。
 */
export function countRunningNodeSubagents(state: Pick<Store, 'tickets'>, agents: AgentsLike | undefined): number {
  let running = 0
  for (const ticket of state.tickets) {
    for (const ref of Object.values(ticket.nodeSessions ?? {})) {
      if (ref.finishedAt || ref.supersededAt || ref.state === 'superseded' || !ref.sessionId) continue
      if (!agentIsRunning(agents?.get(ref.sessionId))) continue
      running++
    }
  }
  return running
}

export function createWorkObligationWorker(deps: {
  service: ReadableWorkbenchService & Pick<
    WorkbenchService,
    | 'syncWorkObligations'
    | 'claimWorkObligation'
    | 'completeWorkObligation'
    | 'failWorkObligation'
    | 'waitWorkObligation'
    | 'dispatch'
    | 'bindNodeChild'
    | 'prepareWorktree'
    | 'deployPreview'
    | 'moveTicket'
    | 'merge'
    | 'mergeCoverage'
    | 'recordHostMergeFailure'
    | 'notifyResultMissing'
    | 'setWaitReason'
    | 'markNodeEndedNoResult'
    | 'closeSubtask'
    | 'advanceParentIfReady'
    | 'settleParentDelivery'
    | 'earlierSettledRoundThisVisit'
    | 'applyOrchestratorOrphanMarks'
    | 'requestOrchestrationDecision'
    | 'markGateSkipped'
    | 'recordResult'
    | 'settleRoundFromSessionIfPossible'
    > & Partial<Pick<WorkbenchService, 'comment'>>
  /**
   * #54 R2.4 / AC-M11：宿主合并的同步账本封装（dsh/server.ts 注入 runMergeWithJournal，与 alflow_merge 工具共用）。
   * 缺省（纯本地模式 / 单测）直接调 service.merge，不产生账本调用。
   */
  mergeJournal?: (input: {
    ticketId: string
    mode?: 'no-ff' | 'squash'
    hostAuto?: { nodeId?: string; round?: number }
  }) => Promise<Awaited<ReturnType<WorkbenchService['merge']>>>
  getAgents: () => AgentsLike | undefined
  getSessionController: () => SessionControllerLike | undefined
  getSubagents: () => SubagentsLike | undefined
  /**
   * #157：会话存在性（不物化 agent）。返回 undefined 表示宿主不支持列举，探测回退冷恢复。
   * 有它时不再用 resolveAgent 探测 —— 冷恢复会把整段会话日志拉进宿主堆且没人释放。
   */
  sessionExists?: (sessionId: string) => Promise<boolean | undefined>
  /** #157：宿主内存调节器；critical 时不再冷恢复探测，沿用上次结论（没有就按可达）。 */
  memory?: { isCritical(): boolean; isElevated(): boolean }
  /** #157：冷恢复物化登记，供内存压力下释放。 */
  leases?: { acquire(sessionId: string, purpose: 'probe' | 'recovery' | 'work', options?: { materialized?: boolean }): () => void }
  /**
   * #80 审查 r5 B2：读子会话原始事件。有它时，陈旧 running → ended_no_result 之前先看是否结构化 429
   * （命中则 recordResult(failed, fallback, rateLimit) → 计数 / 退避 / 熔断，而不是立刻重派）。
   */
  readSession?: (sessionId: string) => Promise<{ events?: RoundEvent[] } | undefined>
  getLocalDeviceId?: () => string | undefined | Promise<string | undefined>
  now?: () => number
  bootAfterMs?: number | null
  intervalMs?: number | null
  leaseMs?: number
  maxAttempts?: number
  /**
   * P0-1：有 sessionId 但代理已不存活的 running 轮次多久判陈旧（ended_no_result）；缺省 10 分钟。
   * 审查 F5：与「未绑定超时」（settings.unboundRoundExpireMs）是两个阈值，之前误读同一个设置项。
   */
  staleRunningExpireMs?: number
  /** #148 F1：陈旧 running 判死前宽限（缺省 STALE_GRACE_MS = D3 60s + 补扫 60s）。 */
  staleGraceMs?: number
  worktreesRoot?: string
  log?: (message: string) => void
  warn?: (message: string) => void
  beforeFirstRun?: () => Promise<void>
 }): WorkObligationWorker {
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? (() => undefined)
  const warn = deps.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))
  const workerId = `host:${process.pid}:${randomUUID().slice(0, 8)}`
  const leaseMs = deps.leaseMs ?? 120_000
  const maxAttempts = deps.maxAttempts ?? 3
  const staleRunningExpireMs = deps.staleRunningExpireMs ?? STALE_RUNNING_EXPIRE_MS
  const staleGraceMs = deps.staleGraceMs ?? STALE_GRACE_MS
  let firstRun = deps.beforeFirstRun
  let running = false
  let disposed = false
  const timers = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>()
  /** #55 R1-2：本次 execute 转入等待时归谁处理；runOnce 写回工作项。 */
  let decisionKindForWait: DecisionKind | undefined
  /** #55 审查 r1：本次 execute 转入等待的停留原因（替代证据 ask：不再每 5 秒被 syncWorkObligations 复活重试）。 */
  let holdReasonForWait: WorkObligation['holdReason']
  /** #148 F2：本次 execute 以 done 收口时的 closedReason（settled = 执行前二次校验发现已结算）。 */
  let closedReasonForDone: string | undefined
  /** #80：本 tick 内已成功启动的节点子代理数（防同周期超发；runOnce 开始时重置）。 */
  let startedThisTick = 0
  /** #55 R3-1：resolveAgent 冷恢复探测结果缓存（按 sessionId，窗口 = orchestratorProbeIntervalMs）。 */
  const probeCache = new Map<string, { at: number; result: OrchestratorReachability }>()
  /** #55 R3-2：候选连续不可达的起点（进程内；重启后重新计时）。 */
  const unreachableSince = new Map<string, { since: number; sessionId: string }>()

  /**
   * #55 R3-1：候选会话可达性。agents.get 命中即 live（每周期都查，便宜）；
   * 否则在缓存窗口内复用上次 resolveAgent 的结果，窗口外才真正冷恢复一次。
   */
  let memoryCriticalLogged = false
  let memoryGateLogged = false
  const reachabilityOf = async (sessionId: string, nowMs: number, cacheMs: number): Promise<OrchestratorReachability> => {
    if (deps.getAgents()?.get(sessionId)) {
      probeCache.set(sessionId, { at: nowMs, result: 'live' })
      return 'live'
    }
    const cached = probeCache.get(sessionId)
    if (cached && nowMs - cached.at < cacheMs) return cached.result
    // #157：内存临界时不再探测。冷恢复会把整段会话日志拉进堆，正是 OOM 的放大器；
    // 沿用上次结论、没有就按可达处理，绝不能因为「没探测」就把票判成无主。
    if (deps.memory?.isCritical()) {
      if (!memoryCriticalLogged) {
        memoryCriticalLogged = true
        log('宿主内存临界：编排会话可达性暂不探测，沿用上次结论（不判无主）。')
      }
      const result = cached?.result ?? 'cold'
      probeCache.set(sessionId, { at: nowMs, result })
      return result
    }
    memoryCriticalLogged = false
    // #157：优先走会话目录（只读头信息，不物化 agent）。
    const exists = await deps.sessionExists?.(sessionId).catch((error: unknown) => {
      warn(`会话存在性检查失败，回退冷恢复探测：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    })
    if (exists !== undefined) {
      const result: OrchestratorReachability = exists ? 'cold' : 'unreachable'
      probeCache.set(sessionId, { at: nowMs, result })
      return result
    }
    const controller = deps.getSessionController()
    if (typeof controller?.resolveAgent !== 'function') {
      probeCache.set(sessionId, { at: nowMs, result: 'unreachable' })
      return 'unreachable'
    }
    // 回退路径仍然会物化 agent：登记租约，内存压力下由调节器释放。
    const release = deps.leases?.acquire(sessionId, 'probe', { materialized: true })
    let resolved: { agent?: unknown; error?: unknown } | undefined
    try {
      resolved = await controller.resolveAgent(sessionId).catch((error: unknown) => ({ error }))
    } finally {
      release?.()
    }
    const result: OrchestratorReachability = resolved && !resolved.error && resolved.agent ? 'cold' : 'unreachable'
    probeCache.set(sessionId, { at: nowMs, result })
    return result
  }

  /**
   * #55 R3-2 / R3-4：每周期把探测结果落成孤儿标记（候选为空立即标；候选不可达连续 ≥ 阈值才标），并维护项目级聚合收件箱。
   * 只探测「需要编排会话才能继续」的票；executionDeviceId ≠ 本机的票不探测、不标记。
   */
  const reconcileOrchestrators = async (self: string | undefined): Promise<void> => {
    const nowMs = now()
    const { state } = await readServiceSnapshot(deps.service)
    const orphanAfterMs = state.settings?.orchestratorOrphanAfterMs ?? ORCHESTRATOR_ORPHAN_AFTER_MS
    const probeIntervalMs = state.settings?.orchestratorProbeIntervalMs ?? ORCHESTRATOR_PROBE_INTERVAL_MS
    const implicitInherit = implicitInheritEnabled(state.settings)
    const obligations = state.obligations ?? []
    const marks: Array<{
      ticketId: string
      orphan: boolean
      reason?: 'no_session' | 'session_gone'
      sessionId?: string
      probedAt: number
    }> = []
    const seen = new Set<string>()
    // #55 审查 r1：聚合孤儿收件箱 / 孤儿标记要在票进终态、归档或不再需要编排会话时收口。
    // 只要项目里有标记或残留聚合事件，每周期都把它纳入重算（syncOrchestratorOrphanInbox 无变化时不落盘）。
    const reconcileProjects = new Set<string>()
    for (const event of state.inbox ?? []) {
      if (event.dedupeKey?.startsWith(ORPHAN_INBOX_DEDUPE_PREFIX) && event.projectId) reconcileProjects.add(event.projectId)
    }
    for (const ticket of state.tickets) {
      if (ticket.orchestratorOrphaned) reconcileProjects.add(ticket.projectId)
      if (self && ticket.executionDeviceId && ticket.executionDeviceId !== self) continue
      if (ticket.archived || isFinalStatus(ticket.status) || !ticketNeedsOrchestrator(ticket, obligations)) {
        // 票已不需要编排会话：标记要清掉，否则聚合计数一直偏大。
        if (ticket.orchestratorOrphaned) marks.push({ ticketId: ticket.id, orphan: false, probedAt: nowMs })
        continue
      }
      seen.add(ticket.id)
      const candidate = orchestratorCandidate(
        ticket,
        state.projects.find((project) => project.id === ticket.projectId),
        { implicitInherit },
      )
      if (!candidate) {
        unreachableSince.delete(ticket.id)
        marks.push({ ticketId: ticket.id, orphan: true, reason: 'no_session', probedAt: nowMs })
        continue
      }
      const reachability = await reachabilityOf(candidate, nowMs, probeIntervalMs)
      if (reachability === 'unreachable') {
        const tracked = unreachableSince.get(ticket.id)
        const since = tracked?.sessionId === candidate ? tracked.since : nowMs
        unreachableSince.set(ticket.id, { since, sessionId: candidate })
        if (nowMs - since >= orphanAfterMs) {
          marks.push({ ticketId: ticket.id, orphan: true, reason: 'session_gone', sessionId: candidate, probedAt: nowMs })
        }
      } else {
        unreachableSince.delete(ticket.id)
        // 审查 r1 提示 9：可达票只在确实挂着标记时才推「清除」，不再每周期给所有票建空 mark。
        if (ticket.orchestratorOrphaned) marks.push({ ticketId: ticket.id, orphan: false, probedAt: nowMs })
      }
    }
    for (const ticketId of [...unreachableSince.keys()]) {
      if (!seen.has(ticketId)) unreachableSince.delete(ticketId)
    }
    if (marks.length || reconcileProjects.size) {
      await deps.service.applyOrchestratorOrphanMarks({
        now: nowMs,
        marks,
        ...(reconcileProjects.size ? { projectIds: [...reconcileProjects] } : {}),
      })
    }
  }

  const currentTicket = async (item: WorkObligation) => {
    const { state } = await readServiceSnapshot(deps.service)
    return state.tickets.find((ticket) => ticket.id === item.ticketId)
  }

  const localDeviceId = async (): Promise<string | undefined> => {
    try {
      return await deps.getLocalDeviceId?.()
    } catch (error) {
      warn(`读取本机设备身份失败，本轮不启用跨设备派发保护：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  const execute = async (item: WorkObligation): Promise<'done' | 'waiting' | 'waiting-env' | 'waiting-manual'> => {
    decisionKindForWait = undefined
    holdReasonForWait = undefined
    closedReasonForDone = undefined
    const ticket = await currentTicket(item)
    // #140：工作项指向的票在本机 store 已不存在（删除 / 归档清理 / 跨设备未拉到）→ 直接关闭，
    // 不得再对它 setWaitReason。此前两张 12-22 已删票的 advance 项仍是 waiting_user，worker 每 tick
    // 对着幽灵 id 翻转 waiting_human ↔ idle，8 小时写了 2661 条 patch 进 outbox，把 flush 拖死。
    if (!ticket) {
      await deps.service.completeWorkObligation(item.id, now(), { closedReason: 'ticket_missing' })
      log(`工作项收口：#${String(item.ticketId).slice(0, 8)} ${item.nodeId} 指向的任务不存在，已关闭`)
      return 'done'
    }
    if (!ticket.archived && !isFinalStatus(ticket.status) && ticket.status !== item.nodeId
      && (item.kind === 'dispatch' || item.kind === 'recover')) {
      // #41 B2：租约期间票离开了该节点（或修复前遗留的项）——不再静默丢弃，关闭时留原因并给票写说明。
      await deps.service.completeWorkObligation(item.id, now(), { closedReason: 'node_not_current' })
      if (deps.service.comment) {
        await deps.service.comment(
          item.ticketId,
          `节点 ${item.nodeId} 的派发项未执行：任务已不在该节点（当前 ${ticket.status}）。需要重做请先打回再派发。`,
          'host',
        ).catch((error) => warn(`派发项收口评论失败：#${item.ticketId}：${error instanceof Error ? error.message : String(error)}`))
      }
      log(`派发项收口：#${ticket.number} ${item.nodeId} 未执行（任务当前在 ${ticket.status}）`)
      return 'done'
    }
    if (!ticket || ticket.archived || isFinalStatus(ticket.status) || ticket.status !== item.nodeId) return 'done'
    const self = await localDeviceId()
    if (self && ticket.executionDeviceId && ticket.executionDeviceId !== self) return 'done'

    if (item.kind === 'decision') {
      const ref = ticket.nodeSessions?.[item.nodeId]
      const kind = decisionKindOf(item)
      if (isNoMainDecision(item)) {
        // #55 R3-4：不再逐票写「没有编排会话」收件箱；项目级聚合事件由 reconcileOrchestrators 维护。
        await deps.service.setWaitReason(
          item.ticketId,
          'waiting_human',
          '等待 owner 接管（owner 失联 / 孤儿票由用户在面板「改绑给当前会话」确认后改绑）',
          'host',
          { dedupeExisting: true },
        )
        log(`工作项等待编排会话接管：#${ticket.number} ${item.nodeId}`)
        return 'waiting'
      }
      await deps.service.notifyResultMissing(item.ticketId, item.nodeId, ref?.agentName, {
        ...(ref?.round !== undefined ? { round: ref.round } : {}),
        reason: 'decision_required',
        detail: kind === 'orchestration' ? `等待编排会话处理：${item.reason}` : `需要处理：${item.reason}`,
      })
      await deps.service.setWaitReason(
        item.ticketId,
        'waiting_human',
        kind === 'orchestration' ? `等待编排会话处理：${item.reason}` : `等待用户处理：${item.reason}`,
        'host',
        { dedupeExisting: true },
      )
      log(`工作项等待${kind === 'orchestration' ? '编排会话' : '用户'}：#${ticket.number} ${item.nodeId} · ${item.reason}`)
      return 'waiting'
    }

    if (item.kind === 'advance') {
      if (!item.targetNodeId) throw new Error('advance 工作项缺少 targetNodeId')
      const sourceRef = ticket.nodeSessions?.[item.nodeId]
      const targetStep = findStep(ticket.workflowSteps, item.targetNodeId)
      // #30：子任务质量门禁通过后不再进入交付节点（用户验收 / 合并 / 待发版），直接收口为 done，再重算父任务自动推进。
      if (ticket.parentId && targetStep && isDeliveryStep(targetStep)) {
        await deps.service.closeSubtask(item.ticketId)
        // #30 安全审查 S4：父任务在别的设备上执行时不由本机重算推进（本机多半没有它的仓库 / worktree，甚至是一份陈旧副本），
        // 与 settleParentDelivery / migrateSubtaskDelivery 的 executionDeviceId 过滤一致；执行设备自己的 worker 会接手集成 + 推进。
        const parent = (await readServiceSnapshot(deps.service)).state.tickets.find((entry) => entry.id === ticket.parentId)
        if (self && parent?.executionDeviceId && parent.executionDeviceId !== self) {
          log(`子任务收口：#${ticket.number} ${item.nodeId} → done（父任务 #${parent.number} 在其它设备执行，自动推进由该设备重算）`)
          return 'done'
        }
        await deps.service.advanceParentIfReady(ticket.parentId, { source: 'child-close' }).catch((error) =>
          warn(`父任务自动推进失败：#${ticket.parentId}：${error instanceof Error ? error.message : String(error)}`),
        )
        log(`子任务收口：#${ticket.number} ${item.nodeId} → done（随父任务统一交付）`)
        return 'done'
      }
      // #54 R2 + 安全审查 SR-2：合并节点 + verdict=pass + 正向边 → 宿主先合并（严格 ok，不 force / 不 override），成功后再推进。
      // 守卫看「所有参与仓库的合并记录」（mergeCoverage），不是只看主仓库 mergedAt：
      //   全部已有记录 → 只推进不重合（AC-M6）；只有一部分（多仓库 partial）→ 不推进，等 main 补齐；都没有 → 宿主合并。
      // fail 的打回路径不合并。
      const sourceStep = findStep(ticket.workflowSteps, item.nodeId)
      const forwardEdge = outgoingEdges(item.nodeId, ticket.workflowEdges).find((edge) => edge.to === item.targetNodeId)
      const isHostMergeAdvance = isMergeStep(sourceStep) && item.verdict === 'pass' && !!forwardEdge && forwardEdge.kind !== 'reject'
      const round = sourceRef?.round
      const failHostMerge = async (detail: string): Promise<'waiting-manual'> => {
        await deps.service.recordHostMergeFailure(item.ticketId, {
          nodeId: item.nodeId,
          ...(round !== undefined ? { round } : {}),
          text: `宿主合并失败：${detail}`,
        }).catch(() => undefined)
        await deps.service.notifyResultMissing(item.ticketId, item.nodeId, sourceRef?.agentName, {
          ...(round !== undefined ? { round } : {}),
          reason: 'decision_required',
          // 「等待用户决策：」前缀让 merge 节点的周期对账跳过这张票，双重保证不自动重试。
          detail: `等待用户决策：宿主自动合并失败：${detail}`,
        })
        await deps.service.setWaitReason(
          item.ticketId,
          'waiting_human',
          `宿主自动合并失败，需要处理：${detail}`,
          'host',
          { dedupeExisting: true },
        )
        warn(`宿主合并失败：#${ticket.number} ${item.nodeId}：${detail}`)
        return 'waiting-manual'
      }
      if (isHostMergeAdvance) {
        const coverage = await deps.service.mergeCoverage(item.ticketId)
        if (coverage.allMerged) {
          // 所有参与仓库都已有合并记录（手工合并 / 上一次宿主合并完成）：只推进不重合。
        } else if (coverage.anyMerged) {
          // 多仓库 partial：主仓库已合并、关联仓库未记录。再调 service.merge 必然 merge_precondition / already_merged，
          // 本轮不自动续合并（另开跟进票），写可执行的等待文案让 main 补齐后 move_ticket。
          const missing = coverage.repositories.filter((repo) => !repo.merged)
          return await failHostMerge(
            `多仓库只完成了部分合并：${missing.map((repo) => `${repo.name}（repositoryId=${repo.repositoryId}）`).join('、')} 还没有合并记录。` +
              '请在对应仓库手工合并后调用 alflow_record_merge(repositoryId=<id>) 补录，再调用 alflow_move_ticket 推进' +
              '（或重新派发合并节点让子代理重新回写 verdict=pass）；也可以调用 alflow_merge_abort 回滚后重做。',
          )
        } else {
          const hostAuto = { nodeId: item.nodeId, ...(round !== undefined ? { round } : {}) }
          try {
            const merged = deps.mergeJournal
              ? await deps.mergeJournal({ ticketId: item.ticketId, mode: 'no-ff', hostAuto })
              : await deps.service.merge(item.ticketId, 'no-ff', { hostAuto })
            if (!merged.merged || !merged.allMerged) {
              const unfinished = merged.repositories.filter((repo) => !repo.merged)
              return await failHostMerge(
                // 安全审查 SR-3：每仓库的 git 摘要可能带 remote URL 凭据，逐个过 redactCommand 再拼文案。
                unfinished.map((repo) => `${repo.name}：${redactCommand(repo.summary)}`).join('；') || '合并未完成',
              )
            }
            log(`宿主合并：#${ticket.number} ${item.nodeId} → ${merged.ticket.mergedRev?.slice(0, 12) ?? '未知'} 并推进`)
          } catch (error) {
            // 安全审查 SR-3：git stderr / remote URL 可能带凭据，写入活动、收件箱与等待文案前先脱敏。
            return await failHostMerge(redactCommand(error instanceof Error ? error.message : String(error)))
          }
        }
      }
      const move = () => deps.service.moveTicket({
        ticketId: item.ticketId,
        to: item.targetNodeId!,
        actor: 'host',
        reason: item.reason,
        ...(item.verdict ? { verdict: item.verdict } : {}),
        transitionKey: `advance:${item.ticketId}:${ticket.status}:${item.targetNodeId}:${sourceRef?.round ?? 0}:${item.verdict ?? ''}`,
      })
      try {
        await move()
      } catch (firstError) {
        const message = firstError instanceof Error ? firstError.message : String(firstError)
        const errorCode = firstError instanceof ServiceError ? firstError.code : ''
        // #55 R2-3：QA 以替代证据 pass 但项目 / 节点未声明接受 → 落一条 orchestration 决策（纳入继承摘要），
        // 收件箱给出两条路；不再泛化成「等用户」，也不盲目重试预览。
        if (
          (errorCode === 'preview_not_current' || errorCode === 'functional_test_not_current' || errorCode === 'functional_test_not_passed')
          && ticket.functionalTest?.evidenceKind === 'alternative'
          && ticket.functionalTest.verdict === 'pass'
        ) {
          await deps.service.requestOrchestrationDecision({
            ticketId: item.ticketId,
            nodeId: item.nodeId,
            dedupeKey: `decision:${item.ticketId}:${item.nodeId}:${sourceRef?.round ?? 'latest'}${ALTERNATIVE_EVIDENCE_DECISION_SUFFIX}`,
            reason: '替代证据 pass 未被放行：项目 / 节点未声明接受替代证据',
            now: now(),
          })
          decisionKindForWait = 'orchestration'
          holdReasonForWait = 'alternative-evidence'
          await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
            reason: 'decision_required',
            detail: `等待编排会话处理：QA 以替代证据通过（${ticket.functionalTest.evidenceReason ?? '未填写原因'}），但项目 / 节点未声明接受替代证据。两条路：alflow_move_ticket(overrideReason) 放行，或 alflow_set_project_evidence_policy(accept) 声明接受（改后由宿主自动推进）。`,
          })
          await deps.service.setWaitReason(
            item.ticketId,
            'waiting_human',
            '替代证据未被放行，等待编排会话处理',
            'host',
            { dedupeExisting: true },
          )
          return 'waiting'
        }
        if (
          targetStep?.requiresPreview
          && sourceRef?.verdict === 'pass'
          && (errorCode === 'functional_test_not_current' || errorCode === 'preview_not_current')
        ) {
          try {
            const preview = await deps.service.deployPreview(item.ticketId, { actor: 'host' })
            if (preview.waiting || (preview.run && preview.run.status !== 'ready')) {
              await deps.service.setWaitReason(item.ticketId, 'waiting_env', '等待验收预览环境就绪', 'host')
              return 'waiting-env'
            }
            await move()
          } catch (previewError) {
            const detail = previewError instanceof Error ? previewError.message : String(previewError)
            await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
              reason: 'decision_required',
              detail: `进入用户验收前无法准备预览：${detail}`,
            })
            await deps.service.setWaitReason(
              item.ticketId,
              'waiting_human',
              `进入用户验收前需要处理环境：${detail}`,
              'host',
              { dedupeExisting: true },
            )
            return 'waiting'
          }
        } else if (WAITING_GATE_CODES.has(errorCode)) {
          decisionKindForWait = waitingGateDecisionKind(errorCode)
          await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
            reason: 'decision_required',
            detail: decisionKindForWait === 'orchestration' ? `等待编排会话处理：${message}` : message,
          })
          await deps.service.setWaitReason(
            item.ticketId,
            'waiting_human',
            decisionKindForWait === 'orchestration' ? `等待编排会话处理：${message}` : message,
            'host',
            { dedupeExisting: true },
          )
          return 'waiting'
        } else {
          throw firstError
        }
      }
      const moved = (await readServiceSnapshot(deps.service)).state.tickets.find((entry) => entry.id === item.ticketId)
      const movedStep = moved ? findStep(moved.workflowSteps, moved.status) : undefined
      const movedToUserGate = movedStep?.approvalBy === 'user'
        || (movedStep?.gate === true && !movedStep.assigneeRole)
      if (moved && movedStep && movedToUserGate) {
        await deps.service.notifyResultMissing(moved.id, moved.status, undefined, {
          reason: 'decision_required',
          detail: `任务已进入「${movedStep.title || movedStep.name || moved.status}」，等待你确认`,
        })
      }
      log(`宿主推进：#${ticket.number} ${item.nodeId} → ${item.targetNodeId}`)
      return 'done'
    }

    // dispatch / recover
    // 若上一个 worker 在「child 已创建、sessionId 尚未回填」时崩溃，先从 catalog 找回，
    // 避免租约到期后重复创建第二个子代理。
    await repairUnboundCurrentRounds({
      service: deps.service,
      subagents: deps.getSubagents(),
      log,
      warn,
    }).catch((error) => warn(`工作项派发前 catalog 修复失败：${error instanceof Error ? error.message : String(error)}`))
    const repairedState = await readServiceSnapshot(deps.service)
    const repairedTicket = repairedState.state.tickets.find((ticket) => ticket.id === item.ticketId)
    const repairedProject = repairedState.state.projects.find((project) => project.id === repairedTicket?.projectId)
    // 只要项目有仓库，第一个真正派发的节点就必须进入 ticket worktree。
    // 不能用节点名白名单猜测谁“不会写文件”：PM/UI 文档和自定义节点同样会改变仓库。
    if (repairedTicket && repairedProject?.repoPath && !repairedTicket.worktree) {
      try {
        await deps.service.prepareWorktree(item.ticketId, deps.worktreesRoot, {
          confirmSetup: false,
          syncBase: true,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
          reason: 'decision_required',
          detail: `派发前无法准备 worktree：${message}`,
        })
        await deps.service.setWaitReason(
          item.ticketId,
          'waiting_human',
          `派发前需要处理环境：${message}`,
          'host',
          { dedupeExisting: true },
        )
        return 'waiting'
      }
    }
    const ref = repairedTicket?.nodeSessions?.[item.nodeId]
    const live = ref?.sessionId ? deps.getAgents()?.get(ref.sessionId) : undefined
    if (ref?.sessionId && !ref.bindPending && !ref.finishedAt && !ref.supersededAt
      && ref.state !== 'superseded') {
      const running = agentIsRunning(live)
      // #148 F1：与 syncWorkObligations 同口径 —— 从 max(首次不存活, 轮次满 10min) 起再等满 STALE_GRACE_MS 才判死。
      const staleEligibleAt = ref.notRunningSince === undefined
        ? undefined
        : Math.max(ref.notRunningSince, ref.startedAt + staleRunningExpireMs)
      const staleGracePassed = staleEligibleAt !== undefined && now() - staleEligibleAt >= staleGraceMs
      if (!running && ref.state === 'running' && now() - ref.startedAt >= staleRunningExpireMs && staleGracePassed) {
        // #80 审查 r5 B2：陈旧 running 先读会话事件判定结构化 429 —— 命中就按限流失败结算
        // （计数 + 1 / 1-2-4-8 min 独立退避 / 3 次熔断），不能直接 ended_no_result → 立刻重派。
        // 读不到事件 / 非 429：保持原 ended_no_result 路径（ticket.rateLimit 纵深防御在 sync 的 recover 分支）。
        let events: RoundEvent[] | undefined
        try {
          events = (await deps.readSession?.(ref.sessionId))?.events
        } catch {
          events = undefined
        }
        if (events && isRateLimitedRound(events)) {
          try {
            await deps.service.recordResult(
              {
                ticketId: item.ticketId,
                nodeId: item.nodeId,
                round: ref.round,
                status: 'failed',
                summary: '子代理本轮因账号限流（429）未产出结果（会话已不存活，按陈旧 running 处理）。',
              },
              { source: 'fallback', rateLimit: true },
            )
            log(`陈旧 running 命中结构化 429：#${ticket.number} ${item.nodeId} → 按限流失败结算（退避 / 熔断）`)
            return 'done'
          } catch (error) {
            warn(`陈旧 running 429 结算失败：#${ticket.number} ${item.nodeId}：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        // P0-1 陈旧 running：有 sessionId 但代理已不存活、超过阈值 → ended_no_result，走 recover / decision，
        // 不再静默 done 把票卡死。
        await deps.service.markNodeEndedNoResult(item.ticketId, item.nodeId, {
          round: ref.round,
          reason: '子代理会话已不存活超过宽限期且没有回写结果',
          hostDispatchError: '子代理会话已不存活超过宽限期且没有回写结果，按 ended_no_result 处理',
          now: now(),
        }).catch(() => undefined)
        const after = (await currentTicket(item))?.nodeSessions?.[item.nodeId]
        if (after?.state === 'ended_no_result') return 'done'
      } else if (running || (ref.state !== 'ended_no_result' && ref.state !== 'interrupted')) {
        return 'done'
      }
    }
    // #40 F4：已入队的「停止 / 未绑定 → 重派」recover 项，若同节点本次进入内更早轮次已有结算结果，不再启动子代理；
    // syncWorkObligations 会按既有结算分支转 main 决策。显式 alflow_dispatch(force=true) 走 dispatch 项，不受影响。
    if (item.kind === 'recover' && /:(stopped|bind)$/u.test(item.dedupeKey)) {
      // #148 F2：recover 执行前二次校验当前轮 —— 宽限期内 D3 / main 可能已经结算；
      // 已结算 → closedReason=settled 不派发；未结算但会话事件有可解析结果块 → 先兜底结算再关闭。
      try {
        const pre = await deps.service.settleRoundFromSessionIfPossible(item.ticketId, item.nodeId, {
          ...(deps.readSession ? { readSession: deps.readSession } : {}),
        })
        if (pre.alreadySettled || pre.settled) {
          closedReasonForDone = 'settled'
          log(
            pre.alreadySettled
              ? `#${ticket.number} ${item.nodeId} 本轮已结算，关闭 recover 不派发（closedReason=settled）`
              : `#${ticket.number} ${item.nodeId} 会话事件有可解析结果块，先兜底结算再关闭 recover（不派发）`,
          )
          return 'done'
        }
      } catch (error) {
        warn(`recover 前二次校验失败：#${ticket.number} ${item.nodeId}：${error instanceof Error ? error.message : String(error)}`)
        // #148 审查 r1-②：二次校验可能在 recordResult 阶段因并发（D3 / main 同时结算）抛错。
        // 抛错后不要盲目派发：再读一次当前轮，finishedAt 已置 → 已结算 → 关闭 recover（closedReason=settled）。
        const afterRef = (await currentTicket(item))?.nodeSessions?.[item.nodeId]
        if (afterRef?.finishedAt) {
          closedReasonForDone = 'settled'
          log(`#${ticket.number} ${item.nodeId} 二次校验异常后复核：本轮已结算，关闭 recover 不派发`)
          return 'done'
        }
      }
      const earlier = await deps.service.earlierSettledRoundThisVisit(item.ticketId, item.nodeId).catch(() => undefined)
      if (earlier) {
        log(`#${ticket.number} ${item.nodeId} 本轮无结果，但第 ${earlier.round} 轮已结算：不自动重派（需要时 alflow_dispatch(force=true)）`)
        return 'done'
      }
    }
    const started = await startNodeSubagent({
      service: deps.service,
      subagents: deps.getSubagents(),
      agents: deps.getAgents(),
      sessionController: deps.getSessionController(),
      ticketId: item.ticketId,
      nodeId: item.nodeId,
      force: item.force !== false,
      extraBrief: item.extraBrief || `${item.reason}。这是宿主自动派发，请直接执行当前节点并按要求回写结果。`,
      ...(item.execMode ? { execMode: item.execMode } : {}),
      ...(item.execObjective ? { execObjective: item.execObjective } : {}),
      now,
      log,
      warn,
    })
    if ('ambiguous' in started) {
      // P1-8：多个未绑定的存活子代理，不新开；转 decision 交给 main 绑定其中一个或中断多余的。
      await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
        reason: 'decision_required',
        detail: `节点 ${item.nodeId} 有 ${started.candidates} 个未绑定的存活子代理（${started.names.join('、')}），宿主不再新开；请 alflow_bind_node_child 绑定其中一个，或中断多余的。`,
      })
      await deps.service.setWaitReason(item.ticketId, 'waiting_human', `节点 ${item.nodeId} 存在多个未绑定子代理，等待 main 处理`, 'host', { dedupeExisting: true })
      return 'waiting'
    }
    startedThisTick++
    log(`宿主派发：#${ticket.number} ${item.nodeId} → ${started.childSessionId.slice(0, 8)}（${item.kind}${started.claimed ? '，认领已有子代理' : ''}）`)
    return 'done'
  }

  const runOnce = async (maxItems = 2): Promise<{ processed: number; pending: number }> => {
    if (running || disposed) return { processed: 0, pending: 0 }
    running = true
    let processed = 0
    try {
      if (firstRun) {
        const hook = firstRun
        await hook()
        firstRun = undefined
      }
      // Reconcile on every worker pass, not only at plugin startup. Runtime
      // recovery, workflow migrations and environment repairs can turn a stale
      // waiting/done item back into actionable work without another DSH restart.
      const self = await localDeviceId()
      await deps.service.syncWorkObligations({
        now: now(),
        isRunning: (sessionId) => agentIsRunning(deps.getAgents()?.get(sessionId)),
        ...(self ? { localDeviceId: self } : {}),
        ...(deps.readSession ? { readSession: deps.readSession } : {}),
      })
      // #30：子任务全部完成的父任务由宿主集成子分支并自动推进到质量验收（幂等重算，环境等待 / 集成冲突时留待下次）。
      await deps.service.settleParentDelivery({ limit: 1, ...(self ? { localDeviceId: self } : {}) }).catch((error) =>
        warn(`父任务自动推进重算失败：${error instanceof Error ? error.message : String(error)}`),
      )
      // #55 R3：编排会话可达性对账（探测带缓存；标记 + 聚合收件箱在同一个 store 事务里落盘）。
      await reconcileOrchestrators(self).catch((error) =>
        warn(`编排会话可达性对账失败：${error instanceof Error ? error.message : String(error)}`),
      )
      // #80 并发闸门：领取 dispatch / recover 之前先数本机在跑节点子代理；达上限则本周期跳过（不领取、不计 attempts）。
      const gateState = (await readServiceSnapshot(deps.service)).state
      const dispatchLimit = gateState.settings?.maxConcurrentDispatches ?? DEFAULT_MAX_CONCURRENT_DISPATCHES
      const runningAtStart = countRunningNodeSubagents(gateState, deps.getAgents())
      startedThisTick = 0
      const gateReached = (): boolean => runningAtStart + startedThisTick >= dispatchLimit
      // #157：内存临界时不领取 dispatch / recover —— 每启动一个节点子代理都会把一整段会话日志
      // 拉进宿主堆，正是 OOM 的放大器。advance / decision 仍放行，流程不会卡死。
      const memoryCritical = deps.memory?.isCritical() === true
      if (memoryCritical && !memoryGateLogged) {
        memoryGateLogged = true
        log('宿主内存临界：本周期不领取 dispatch / recover（不启动新的节点子代理）。')
      } else if (!memoryCritical) {
        memoryGateLogged = false
      }
      const markGate = async (): Promise<void> => {
        const snapshot = await readServiceSnapshot(deps.service)
        const at = now()
        const pendingDispatch = (snapshot.state.obligations ?? [])
          .filter((item) => item.state === 'pending' && (item.kind === 'dispatch' || item.kind === 'recover') && item.availableAt <= at)
          .map((item) => item.id)
        await deps.service.markGateSkipped({
          ids: gateReached() ? pendingDispatch : [],
          running: runningAtStart + startedThisTick,
          limit: dispatchLimit,
          now: at,
        })
      }
      // 未达上限的周期也清掉上一周期遗留的 gateSkip（换上限 / 在跑数下降后 queued[] 不再误报）。
      await markGate()
      for (let index = 0; index < maxItems; index++) {
        if (disposed) break
        const gated = gateReached()
        if (gated) await markGate()
        const item = await deps.service.claimWorkObligation(workerId, {
          now: now(),
          leaseMs,
          // 达上限 / 内存临界时只允许领取不启动子代理的 advance / decision（kind 过滤在 attempts +1 之前）。
          ...(gated || memoryCritical ? { kinds: ['advance', 'decision'] as WorkObligationKind[] } : {}),
        })
        if (!item) break
        try {
          const outcome = await execute(item)
          if (outcome === 'done') {
            await deps.service.completeWorkObligation(item.id, now(), closedReasonForDone ? { closedReason: closedReasonForDone } : {})
          }
          else await deps.service.waitWorkObligation(item.id, now(), {
            // #54 D3：宿主合并失败转等待后不自动重试（manualOnly，周期对账不会把它重新激活）。
            manualOnly: outcome === 'waiting-env' || outcome === 'waiting-manual',
            ...(decisionKindForWait ? { decisionKind: decisionKindForWait } : {}),
            ...(holdReasonForWait ? { holdReason: holdReasonForWait } : {}),
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // P0-1 退避：dispatch / recover 失败按 1 分钟 → 5 分钟 → 15 分钟退避；第 4 次仍失败转人工。
          const isDispatch = item.kind === 'dispatch' || item.kind === 'recover'
          const attemptsLimit = isDispatch ? DISPATCH_MAX_ATTEMPTS : maxAttempts
          // #80：派发期 429（结构化信号）走独立退避表（1/2/4/8 分钟）+ 连续 3 次熔断；
          // 不转 waiting_human、不写 user_action_required / notifyResultMissing。
          if (isDispatch && isRateLimitError(error)) {
            const limited = await deps.service.failWorkObligation(item.id, message, {
              now: now(),
              maxAttempts: attemptsLimit,
              rateLimit: true,
            })
            warn(`工作项限流（第 ${limited.strikes ?? '?'} 次）：#${item.ticketId} ${item.kind} ${item.nodeId}：${message}`)
          } else {
            const backoffMs = recoverBackoffMs(item, attemptsLimit)
            await deps.service.failWorkObligation(item.id, message, {
              now: now(),
              maxAttempts: attemptsLimit,
              // #80 审查 r5 S1：非 429 分支显式传 false，不吃服务层的字符串兜底（advance / decision 永不限流）。
              rateLimit: false,
              ...(backoffMs !== undefined ? { availableAt: now() + backoffMs } : { retryMs: 15_000 }),
            })
            warn(`工作项失败：#${item.ticketId} ${item.kind} ${item.nodeId}（第 ${item.attempts} 次）：${message}`)
            if (item.attempts >= attemptsLimit) {
              await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
                reason: 'decision_required',
                detail: isDispatch
                  ? `节点 ${item.nodeId} 的子代理连续 ${item.attempts} 次启动 / 执行失败：${message}\n建议：alflow_dispatch(force=true) 重派，或为该角色换模型（alflow_set_role_model）。`
                  : `自动执行连续失败 ${item.attempts} 次：${message}`,
              }).catch(() => undefined)
              await deps.service.setWaitReason(
                item.ticketId,
                'waiting_human',
                isDispatch ? `子代理连续 ${item.attempts} 次失败：${message}` : `自动执行失败：${message}`,
                'host',
                { dedupeExisting: true },
              ).catch(() => undefined)
            }
          }
        }
        processed++
      }
      // 本 tick 结束后再刷一次：本周期后段才开始被闸门挡下的项也能被 queued[] 标为 concurrency_limit。
      await markGate()
      return { processed, pending: 0 }
    } finally {
      running = false
    }
  }

  const schedule = (ms: number, every: boolean): void => {
    const timer = every
      ? setInterval(() => { void runOnce().catch((error) => warn(`worker 周期失败：${error instanceof Error ? error.message : String(error)}`)) }, ms)
      : setTimeout(() => { void runOnce().catch((error) => warn(`worker 启动失败：${error instanceof Error ? error.message : String(error)}`)) }, ms)
    timer.unref?.()
    timers.add(timer)
  }
  if (deps.bootAfterMs !== null) schedule(deps.bootAfterMs ?? 3_000, false)
  if (deps.intervalMs !== null) schedule(deps.intervalMs ?? 5_000, true)

  return {
    runOnce,
    dispose() {
      disposed = true
      for (const timer of timers) {
        clearTimeout(timer as ReturnType<typeof setTimeout>)
        clearInterval(timer as ReturnType<typeof setInterval>)
      }
      timers.clear()
    },
  }
}
