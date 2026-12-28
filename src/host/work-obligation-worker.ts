// 宿主持久工作项 worker：机械动作（派发、推进、返工）由宿主直接执行，
// 不再依赖 main 在某个聊天 turn 里「记得」调用工具。所有状态先落 Store，
// 进程重启后从 pending / 过期 leased 工作项继续。
import { randomUUID } from 'node:crypto'
import { ServiceError, type WorkbenchService } from '../domain/service'
import { isDeliveryStep } from '../domain/subtask'
import { isFinalStatus } from '../domain/system-states'
import { RECOVER_BACKOFF_MS, STALE_RUNNING_EXPIRE_MS, type Ticket, type WorkObligation } from '../domain/types'
import { findStep } from '../domain/workflow'
import type { AgentsLike, SessionControllerLike, SubagentsLike } from './platform-services'
import { agentIsRunning } from './platform-services'
import { startNodeSubagent } from './subagent-dispatch'
import { repairUnboundCurrentRounds } from './unbound-repair'
import { readServiceSnapshot, type ReadableWorkbenchService } from './read-service'

/** 宿主推进遇到这些结构化业务门禁时转成决策/等待，不用错误文案正则猜状态。 */
const WAITING_GATE_CODES = new Set([
  'preview_not_current',
  'functional_test_not_current',
  'functional_test_not_passed',
  'record_merge_required',
  'merge_not_on_main',
  'merge_record_mismatch',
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
    | 'notifyResultMissing'
    | 'setWaitReason'
     | 'markNodeEndedNoResult'
     | 'closeSubtask'
     | 'advanceParentIfReady'
     | 'settleParentDelivery'
    | 'earlierSettledRoundThisVisit'
    > & Partial<Pick<WorkbenchService, 'comment'>>
  getAgents: () => AgentsLike | undefined
  getSessionController: () => SessionControllerLike | undefined
  getSubagents: () => SubagentsLike | undefined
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
  let firstRun = deps.beforeFirstRun
  let running = false
  let disposed = false
  const timers = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>()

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

  const execute = async (item: WorkObligation): Promise<'done' | 'waiting' | 'waiting-env'> => {
    const ticket = await currentTicket(item)
    if (ticket && !ticket.archived && !isFinalStatus(ticket.status) && ticket.status !== item.nodeId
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
      await deps.service.notifyResultMissing(item.ticketId, item.nodeId, ref?.agentName, {
        ...(ref?.round !== undefined ? { round: ref.round } : {}),
        reason: 'decision_required',
        detail: `需要处理：${item.reason}`,
        reopenRead: true,
      })
      await deps.service.setWaitReason(
        item.ticketId,
        'waiting_human',
        `等待用户处理：${item.reason}`,
        'host',
        { dedupeExisting: true },
      )
      log(`工作项等待用户：#${ticket.number} ${item.nodeId} · ${item.reason}`)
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
      const move = () => deps.service.moveTicket({
        ticketId: item.ticketId,
        to: item.targetNodeId!,
        actor: 'host',
        reason: item.reason,
        ...(item.verdict ? { verdict: item.verdict } : {}),
      })
      try {
        await move()
      } catch (firstError) {
        const message = firstError instanceof Error ? firstError.message : String(firstError)
        const errorCode = firstError instanceof ServiceError ? firstError.code : ''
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
              reopenRead: true,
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
          await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
            reason: 'decision_required',
            detail: message,
            reopenRead: true,
          })
          await deps.service.setWaitReason(item.ticketId, 'waiting_human', message, 'host', { dedupeExisting: true })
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
          reopenRead: true,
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
      if (!running && ref.state === 'running' && now() - ref.startedAt >= staleRunningExpireMs) {
        // P0-1 陈旧 running：有 sessionId 但代理已不存活、超过阈值 → ended_no_result，走 recover / decision，
        // 不再静默 done 把票卡死。
        await deps.service.markNodeEndedNoResult(item.ticketId, item.nodeId, {
          round: ref.round,
          reason: '子代理会话已不存活且长时间没有进展',
          hostDispatchError: '子代理会话已不存活超过阈值，按 ended_no_result 处理',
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
        reopenRead: true,
      })
      await deps.service.setWaitReason(item.ticketId, 'waiting_human', `节点 ${item.nodeId} 存在多个未绑定子代理，等待 main 处理`, 'host', { dedupeExisting: true })
      return 'waiting'
    }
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
      })
      // #30：子任务全部完成的父任务由宿主集成子分支并自动推进到质量验收（幂等重算，环境等待 / 集成冲突时留待下次）。
      await deps.service.settleParentDelivery({ limit: 1, ...(self ? { localDeviceId: self } : {}) }).catch((error) =>
        warn(`父任务自动推进重算失败：${error instanceof Error ? error.message : String(error)}`),
      )
      for (let index = 0; index < maxItems; index++) {
        if (disposed) break
        const item = await deps.service.claimWorkObligation(workerId, { now: now(), leaseMs })
        if (!item) break
        try {
          const outcome = await execute(item)
          if (outcome === 'done') await deps.service.completeWorkObligation(item.id, now())
          else await deps.service.waitWorkObligation(item.id, now(), {
            manualOnly: outcome === 'waiting-env',
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // P0-1 退避：dispatch / recover 失败按 1 分钟 → 5 分钟 → 15 分钟退避；第 4 次仍失败转人工。
          const isDispatch = item.kind === 'dispatch' || item.kind === 'recover'
          const attemptsLimit = isDispatch ? DISPATCH_MAX_ATTEMPTS : maxAttempts
          const backoffMs = recoverBackoffMs(item, attemptsLimit)
          await deps.service.failWorkObligation(item.id, message, {
            now: now(),
            maxAttempts: attemptsLimit,
            ...(backoffMs !== undefined ? { availableAt: now() + backoffMs } : { retryMs: 15_000 }),
          })
          warn(`工作项失败：#${item.ticketId} ${item.kind} ${item.nodeId}（第 ${item.attempts} 次）：${message}`)
          if (item.attempts >= attemptsLimit) {
            await deps.service.notifyResultMissing(item.ticketId, item.nodeId, undefined, {
              reason: 'decision_required',
              detail: isDispatch
                ? `节点 ${item.nodeId} 的子代理连续 ${item.attempts} 次启动 / 执行失败：${message}\n建议：alflow_dispatch(force=true) 重派，或为该角色换模型（alflow_set_role_model）。`
                : `自动执行连续失败 ${item.attempts} 次：${message}`,
              reopenRead: true,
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
        processed++
      }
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
