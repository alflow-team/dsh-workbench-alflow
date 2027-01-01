import { randomUUID } from 'node:crypto'
import type { WorkbenchService } from '../domain/service'
import type { RuntimeStore } from '../runtime/store'
import type { RuntimeCheckpoint, RuntimeEffect, RuntimeRun } from '../runtime/types'
import type { RecoveryControl, RecoveryPlan, RecoverySummary } from '../runtime/recovery'
import { EFFECT_DELEGATION_BACKOFF_MS, recoverRuns } from '../runtime/recovery'
import { createToolEffectWatcher } from '../runtime/effects'
import { syncRuntimeRuns } from '../runtime/tickets'
import { PlatformServices, type AgentLike, type HostLike } from './platform-services'
import { sessionIdOf } from './session-events'
import { sendSessionReply } from './agent-session'

interface RuntimeContext extends HostLike {
  on?(name: string, handler: (...args: unknown[]) => unknown): () => void
}

interface SessionEventLike {
  seq?: unknown
  type?: unknown
  data?: Record<string, unknown>
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function assistantText(data: Record<string, unknown> | undefined): string | undefined {
  const message = data?.message && typeof data.message === 'object'
    ? data.message as { role?: unknown; content?: unknown }
    : undefined
  if (message?.role !== 'assistant') return undefined
  const content = message.content
  if (typeof content === 'string') return content.slice(-8_000)
  if (!Array.isArray(content)) return undefined
  const text = content
    .filter((block): block is { type?: unknown; text?: unknown } => !!block && typeof block === 'object')
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('')
  return text ? text.slice(-8_000) : undefined
}

interface SilentSubagentManagerLike {
  deliverPrompt(
    childSessionId: string,
    content: [],
    options: {
      source: { kind: 'retry'; runId: string; operationId: string }
      signal: AbortSignal
      delivery: 'queue'
    },
  ): Promise<string>
}

function emptyContinuation(control: RecoveryControl) {
  return {
    id: control.operationId,
    role: 'user' as const,
    content: [] as [],
    source: {
      kind: 'retry',
      runId: control.runId,
      operationId: control.operationId,
    },
  }
}

export interface RuntimeRecoveryHost {
  instanceId: string
  store: RuntimeStore
  toolWatcher: ReturnType<typeof createToolEffectWatcher>
  observeSessionEvent(session: unknown, event: SessionEventLike): Promise<void>
  flushCheckpoints(): Promise<void>
  runOnce(): Promise<RecoverySummary>
  recoverySettled(): boolean
  /**
   * 面板按钮路径（decidedBy=user）。工具路径走 `confirmSideEffect`。
   */
  confirmEffect(effectId: string, outcome: 'executed' | 'not_executed', evidence: string): Promise<RuntimeEffect | undefined>
  /**
   * #35：结清一条 unknown effect 并写活动流；对已结清且结论一致的记录幂等返回 alreadySettled。
   */
  confirmSideEffect(input: {
    effectId: string
    outcome: 'executed' | 'not_executed'
    evidence: string
    decidedBy: 'main' | 'user'
    actorSessionId?: string
    /** 传入时校验 effect 归属这张票，不属于则不结清。 */
    ticketId?: string
  }): Promise<{ effect?: RuntimeEffect; alreadySettled: boolean; error?: { code: string; message: string } }>
  state(): Promise<{
    runs: RuntimeRun[]
    effects: RuntimeEffect[]
    recoveries: RecoverySummary | null
  }>
  dispose(): void
}

/**
 * Wiring between the plugin-owned durable runtime and DSH's public services.
 * The recovery manager never creates a new ticket or sends the original user
 * prompt: it resumes the original child/main session or marks an effect
 * unknown for confirmation.
 */
export function createHostRuntimeRecovery(input: {
  ctx: RuntimeContext
  service: WorkbenchService
  store: RuntimeStore
  bootAfterMs?: number | null
  retryAfterMs?: number
  heartbeatMs?: number | null
  /** 终态 Run / 已结清 effect 的保留期清理间隔；null 关闭定时器（测试可关闭）。 */
  pruneEveryMs?: number | null
  autoRecovery?: boolean
  /** 启动恢复每波最多加载/恢复 2 个 session，避免多个大日志同时进入 V8 旧生代。 */
  maxResumePerWave?: number
  checkpointDelayMs?: number
  /** Retry interval for retryable preflight failures; null disables the timer. */
  preflightRetryMs?: number | null
  now?: () => number
  log?: (message: string) => void
  warn?: (message: string) => void
  /** 恢复结果写入本地问题账本；回调失败不能阻断运行恢复本身。 */
  onRecoverySummary?: (summary: RecoverySummary) => void | Promise<void>
  /** #35：本机 journal 里未结清的跨设备 sync hold，随确认指令一并交给 main。 */
  listSyncHolds?: (ticketId: string) => Promise<Array<{ targetKey: string; type: string }>>
  /** #53：宿主按 intent 的只读核实器；能证实则自动结算，unknown 才走 #35。 */
  verifyEffect?: (effect: RuntimeEffect) => Promise<{
    outcome: 'executed' | 'not_executed' | 'unknown'
    evidence: string
    verifier?: string
  }>
  /** #53：自动核实结算后写活动流（actor=host，带证据）。 */
  onAutoVerified?: (
    effect: RuntimeEffect,
    verdict: { outcome: 'executed' | 'not_executed'; evidence: string; verifier?: string },
  ) => Promise<void>
  /**
   * #157：宿主内存调节器。critical 时整波推迟 —— 恢复波次要冷恢复 main / 子代理树 root，
   * 会把整段会话日志拉进宿主堆，正是 OOM 的放大器。
   */
  memory?: { isCritical(): boolean }
  /** #157：冷恢复物化登记，供内存压力下释放。 */
  leases?: { acquire(sessionId: string, purpose: 'probe' | 'recovery' | 'work', options?: { materialized?: boolean }): () => void }
}): RuntimeRecoveryHost {
  const now = input.now ?? (() => Date.now())
  const log = input.log ?? (() => undefined)
  const warn = input.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))
  const readSnapshot = () => (
    typeof input.service.snapshot === 'function' ? input.service.snapshot() : input.service.read()
  )
  const instanceId = randomUUID()
  let disposed = false
  let running = false
  let lastRecovery: RecoverySummary | null = null
  const mainDeliveredThisWave = new Set<string>()
  const sessionsWithoutRun = new Set<string>()
  const pendingCheckpoints = new Map<string, {
    patch: Partial<RuntimeCheckpoint>
    recoveryStarted: boolean
  }>()
  let checkpointTimer: ReturnType<typeof setTimeout> | undefined
  let checkpointFlush: Promise<void> | undefined
  let preflightRetryScheduled = false
  let deferredRetryScheduled = false
  let unknownWaveScheduled = false
  let delegationRetryScheduled = false
  const checkpointDelayMs = input.checkpointDelayMs ?? 250
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const intervals = new Set<ReturnType<typeof setInterval>>()

  const later = (ms: number, operation: () => Promise<void>): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!disposed) void operation().catch((error: unknown) => {
        warn(`运行恢复失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }, ms)
    timer.unref?.()
    timers.add(timer)
  }

  const resolveRun = async (sessionId: string): Promise<{ id: string; ticketId: string } | undefined> => {
    const find = async () => {
      const state = await input.store.read()
      return Object.values(state.runs)
      .filter((run) => run.sessionId === sessionId && run.phase !== 'completed' && run.phase !== 'cancelled')
      .sort((a, b) => Number(b.kind === 'child') - Number(a.kind === 'child') || b.updatedAt - a.updatedAt)
        .at(0)
    }
    let run = await find()
    if (!run) {
      // New tickets are normally visible in WorkbenchService before their first
      // risky tool call. Materialize Runs lazily so the effect is attached to
      // the right task even when the eight-second boot scan has already run.
      const { state } = await readSnapshot()
      await syncRuntimeRuns({ store: input.store, tickets: state.tickets, now: now() })
      sessionsWithoutRun.delete(sessionId)
      run = await find()
    }
    return run ? { id: run.id, ticketId: run.ticketId } : undefined
  }

  const toolWatcher = createToolEffectWatcher({
    store: input.store,
    now,
    resolveSession: () => {
      try {
        return PlatformServices.agents(input.ctx)?.currentInitiator?.()?.id
      } catch {
        return undefined
      }
    },
    resolveCwd: async (exec) => {
      const workingDirectory = PlatformServices.workingDirectory(input.ctx)
      if (!workingDirectory) return undefined
      if (exec.agent?.session && typeof workingDirectory.get === 'function') {
        try {
          const current = workingDirectory.get(exec.agent.session)
          if (current) return current
        } catch {}
      }
      if (exec.agent && typeof workingDirectory.ensure === 'function') {
        return workingDirectory.ensure(exec.agent as unknown as AgentLike, exec.signal)
      }
      return undefined
    },
    resolveRun,
    warn,
    onUnknown: () => {
      // 模型已经在工具返回里看到确认指令；给它一点时间自行核实，仍未结清再交给 main。
      if (unknownWaveScheduled || disposed) return
      unknownWaveScheduled = true
      later(UNKNOWN_EFFECT_WAVE_DELAY_MS, async () => {
        unknownWaveScheduled = false
        await runOnce()
      })
    },
  })

  const replyServices = () => ({
    agents: PlatformServices.agents(input.ctx),
    subagents: PlatformServices.subagents(input.ctx),
    sessionController: PlatformServices.sessionController(input.ctx),
    log: (message: string) => log(message),
  })

  /** #35 兜底链（#142 起无项目 main 兜底）：ticket.sessionId（→ creatorSessionId）。 */
  const resolveMain = async (run: RuntimeRun) => {
    const { state } = await readSnapshot()
    const ticket = state.tickets.find((item) => item.id === run.ticketId)
    const sessionId = ticket?.sessionId || ticket?.creatorSessionId || undefined
    const label = ticket ? `#${ticket.number}「${ticket.title}」` : undefined
    return { ...(sessionId ? { sessionId } : {}), ...(label ? { label } : {}) }
  }

  const effectDetail = (effects: readonly RuntimeEffect[]) =>
    effects.map((effect) => `${effect.intent.kind}: ${effect.intent.summary}`).join('；')

  async function prepareMain(run: RuntimeRun, control: RecoveryControl): Promise<RecoveryPlan> {
    if (mainDeliveredThisWave.has(run.sessionId)) {
      log(`同一 main session 本轮已经投递恢复控制，合并 ${run.id}`)
      return { deliver: async () => undefined }
    }
    const sameSessionRuns = Object.values((await input.store.read()).runs)
      .filter((candidate) =>
        candidate.kind === 'main'
        && candidate.sessionId === run.sessionId
        && candidate.id !== run.id
        && !['completed', 'cancelled', 'recovery_failed'].includes(candidate.phase))
    if (sameSessionRuns.length > 0) {
      control.text += [
        '',
        '同一 main session 还关联这些原 Run；不要重复派发它们已有的节点轮次：',
        ...sameSessionRuns.map((candidate) => `- ${candidate.id}（ticket=${candidate.ticketId}）`),
      ].join('\n')
    }
    const controller = PlatformServices.sessionController(input.ctx)
    if (!controller) throw new Error('宿主没有 sessionController，无法恢复主会话。')
    let agent: AgentLike | undefined
    if (typeof controller.resolveAgent === 'function') {
      // #157：冷恢复会物化 agent（整段日志进堆）；登记租约，内存压力下可释放。
      const release = input.leases?.acquire(run.sessionId, 'recovery', { materialized: true })
      try {
        const resolved = await controller.resolveAgent(run.sessionId)
        if (resolved.error) {
          const message = resolved.error instanceof Error ? resolved.error.message : String(resolved.error)
          throw new Error(`无法冷恢复主会话 ${run.sessionId.slice(0, 8)}：${message}`)
        }
        agent = resolved.agent
      } finally {
        release?.()
      }
    }
    agent ??= PlatformServices.agents(input.ctx)?.get(run.sessionId)

    if (agent) {
      // A recovered Agent already has its complete durable history. DSH has
      // no public API to reopen the pre-crash turn, so use its built-in empty
      // retry continuation: it wakes the driver without adding chat content.
      return {
        deliver: async () => {
          if (mainDeliveredThisWave.has(run.sessionId)) return
          mainDeliveredThisWave.add(run.sessionId)
          if (agent!.status === 'running') return
          agent!.followup(emptyContinuation(control))
        },
      }
    }

    // Deliberately do not fall back to sessionController.prompt: that API records
    // a visible user-role message. A missing resolveAgent is an explicit
    // platform incompatibility, not permission to fabricate a user turn.
    throw new Error('平台没有把原主会话解析为 Agent；为避免制造用户消息，未投递恢复控制。')
  }

  async function prepareChild(run: RuntimeRun, control: RecoveryControl): Promise<RecoveryPlan> {
    const subagents = PlatformServices.subagents(input.ctx)
    if (!subagents) throw new Error('宿主没有子代理冷恢复通道。')
    // DSH cold-resumes a continuable child under its subagent tree root. A
    // persisted root Session is not automatically live after restart, and
    // subagents.prompt rejects with "follow-up temporarily unavailable" unless
    // the exact root Agent is resident first. Resolve/load the parent only;
    // do not send it a prompt, so a successful child recovery stays silent on
    // the main conversation.
    const state = await input.store.read()
    const parentRun = run.parentRunId
      ? state.runs[run.parentRunId]
      : Object.values(state.runs).find((candidate) =>
          candidate.kind === 'main'
          && candidate.ticketId === run.ticketId
          && candidate.sessionId !== run.sessionId)
    if (parentRun?.sessionId && parentRun.sessionId !== run.sessionId) {
      const controller = PlatformServices.sessionController(input.ctx)
      if (typeof controller?.resolveAgent === 'function') {
        // #157：root 冷恢复同样物化 agent，登记租约。
        const release = input.leases?.acquire(parentRun.sessionId, 'recovery', { materialized: true })
        try {
          const resolved = await controller.resolveAgent(parentRun.sessionId)
          if (resolved.error || !resolved.agent) {
            const message = resolved.error instanceof Error ? resolved.error.message : String(resolved.error ?? 'agent missing')
            throw new Error(`无法先加载子代理树 root ${parentRun.sessionId.slice(0, 8)}：${message}`)
          }
        } finally {
          release?.()
        }
      }
    }
    // Public subagents.prompt always records source.kind='user' and therefore
    // creates a visible user message. The manager's delivery seam accepts the
    // same empty retry continuation used by Agent.followup(), preserving the
    // original child without posting recovery text.
    const manager = (subagents as unknown as { manager?: SilentSubagentManagerLike }).manager
    if (!manager?.deliverPrompt) {
      throw new Error('宿主不支持不新增消息的原 child 恢复；未发送任何恢复消息。')
    }
    return {
      deliver: async () => {
        await manager.deliverPrompt(run.sessionId, [], {
          source: {
            kind: 'retry',
            runId: control.runId,
            operationId: control.operationId,
          },
          delivery: 'queue',
          signal: new AbortController().signal,
        })
        // 空 continuation 已经真正进入 Agent 队列，立即把陈旧的中断态改回
        // running；否则 UI 一边显示工具在跑，一边仍标成「已停止」。
        if (run.nodeId && typeof input.service.markNodeRunning === 'function') {
          await input.service.markNodeRunning(run.ticketId, run.nodeId, run.sessionId).catch(() => undefined)
        }
      },
    }
  }

  async function shouldResumeMain(run: RuntimeRun): Promise<boolean> {
    // A non-terminal ticket with a main Session is not evidence that the main
    // Agent was executing. Cold-resuming every such ticket turns idle/long-lived
    // work queues into a burst of model turns after every restart. Only an
    // explicitly open durable turn is recoverable work.
    return run.checkpoint.turnOpen === true
  }

  const flushCheckpointBatch = async (): Promise<void> => {
    while (pendingCheckpoints.size > 0) {
      const batch = [...pendingCheckpoints]
      pendingCheckpoints.clear()
      for (const [sessionId, pending] of batch) {
        const changed = await input.store.checkpoint(sessionId, pending.patch, now(), {
          recoveryStarted: pending.recoveryStarted,
        }).catch((error: unknown) => {
          warn(`Run 检查点写入失败：${error instanceof Error ? error.message : String(error)}`)
          return []
        })
        if (changed.length > 0 || sessionsWithoutRun.has(sessionId)) continue
        const { state } = await readSnapshot()
        await syncRuntimeRuns({ store: input.store, tickets: state.tickets, now: now() })
        const created = await input.store.checkpoint(sessionId, pending.patch, now(), {
          recoveryStarted: pending.recoveryStarted,
        }).catch((error: unknown) => {
          warn(`Run 检查点写入失败：${error instanceof Error ? error.message : String(error)}`)
          return []
        })
        if (created.length > 0) sessionsWithoutRun.delete(sessionId)
        else sessionsWithoutRun.add(sessionId)
      }
    }
  }

  const flushCheckpoints = async (): Promise<void> => {
    if (checkpointTimer) {
      clearTimeout(checkpointTimer)
      checkpointTimer = undefined
    }
    if (checkpointFlush) await checkpointFlush
    if (pendingCheckpoints.size === 0) return
    checkpointFlush = flushCheckpointBatch().finally(() => {
      checkpointFlush = undefined
    })
    await checkpointFlush
    if (pendingCheckpoints.size > 0 && !disposed) scheduleCheckpointFlush()
  }

  const scheduleCheckpointFlush = (): void => {
    if (disposed || checkpointTimer || checkpointFlush) return
    checkpointTimer = setTimeout(() => {
      checkpointTimer = undefined
      void flushCheckpoints().catch((error: unknown) => {
        warn(`运行检查点批量写入失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }, checkpointDelayMs)
    checkpointTimer.unref?.()
  }

  const emptySummary = (skipped: string[]): RecoverySummary => ({
    attached: [], resumed: [], preflightFailed: [], waitingConfirmation: [], delegated: [], awaitingConfirmation: [],
    failed: [], skipped, deferred: [],
  })

  const runOnce = async (): Promise<RecoverySummary> => {
    if (running) return emptySummary(['busy'])
    if (input.memory?.isCritical()) {
      // #157：内存临界不恢复。冷恢复 main / root 会把整段会话日志拉进堆；
      // 推迟到下一轮，run 状态在 durable store 里不会丢。
      log('宿主内存临界：本轮运行恢复推迟，避免把更多会话日志拉进堆。')
      later(input.retryAfterMs ?? 60_000, async () => { await runOnce() })
      return emptySummary(['host_memory_critical'])
    }
    running = true
    mainDeliveredThisWave.clear()
    sessionsWithoutRun.clear()
    try {
      await flushCheckpoints()
      const { state } = await readSnapshot()
      await syncRuntimeRuns({ store: input.store, tickets: state.tickets, now: now() })
      const summary = await recoverRuns({
        store: input.store,
        instanceId,
        getAgent: (sessionId) => PlatformServices.agents(input.ctx)?.get(sessionId),
        prepareChild,
        prepareMain,
        shouldResumeMain,
        resolveMain,
        ...(input.listSyncHolds ? { listSyncHolds: input.listSyncHolds } : {}),
        ...(input.verifyEffect ? { verifyEffect: input.verifyEffect } : {}),
        ...(input.onAutoVerified ? { onAutoVerified: input.onAutoVerified } : {}),
        delegate: async ({ sessionId, control }) => {
          // 与 alflow_reply_ticket 同一通道：运行中 steer / 空闲 queue；sessionController 可加载持久化会话。
          return sendSessionReply({ sessionId, kind: 'ticket', text: control.text, services: replyServices(), requestId: control.operationId })
        },
        onDelegated: async (run, effects, _control, method) => {
          if (typeof input.service.noteEffectDelegation !== 'function') return
          await input.service.noteEffectDelegation(run.ticketId, {
            effectIds: effects.map((effect) => effect.id),
            detail: effectDetail(effects),
            method,
            runKind: run.kind,
            ...(run.nodeId ? { nodeId: run.nodeId } : {}),
          })
        },
        autoRecovery: input.autoRecovery !== false,
        maxResume: input.maxResumePerWave ?? 2,
        now,
        log,
        warn,
        onWaitingConfirmation: async (run, effects) => {
          const detail = effects.map((effect) =>
            `${effect.intent.kind}: ${effect.intent.summary}${effect.intent.cwd ? `（${effect.intent.cwd}）` : ''}`,
          ).join('\n')
          // #130：未委派/委派失败的 unknown effect 由 host runtime 事实驱动 user.effect_confirm
          // （恢复/确认/委派后由 reconcile 或 effect.confirmed 关闭）；不再用旧的用户运维提醒。
          await input.service.syncUnknownEffectFacts(effects.map((effect) => ({
            effectId: effect.id,
            ...(run.ticketId ? { ticketId: run.ticketId } : effect.ticketId ? { ticketId: effect.ticketId } : {}),
            summary: `${effect.intent.kind}: ${effect.intent.summary}`,
          }))).catch((error: unknown) => {
            warn(`记录 unknown 副作用消息失败（可重试）：${error instanceof Error ? error.message : String(error)}`)
          })
          await input.service.notifyResumeBlocked(
            run.ticketId,
            run.nodeId ?? run.ticketId,
            `检测到结果未确认的副作用，已阻止自动恢复。请在工作台确认“已执行”或“未执行”后再继续：\n${detail}`,
          )
        },
        onPreflightFailed: async (run, error) => {
          if (run.kind === 'child' && run.nodeId && typeof input.service.markNodeRecoveryInterrupted === 'function') {
            await input.service.markNodeRecoveryInterrupted(run.ticketId, run.nodeId, {
              round: run.round,
              sessionId: run.sessionId,
              reason: `恢复预检失败：${error}`,
              now: now(),
            })
          }
        },
        onDeliveryFailed: async (run, error) => {
          if (run.kind === 'child' && run.nodeId && typeof input.service.markNodeRecoveryInterrupted === 'function') {
            await input.service.markNodeRecoveryInterrupted(run.ticketId, run.nodeId, {
              round: run.round,
              sessionId: run.sessionId,
              reason: `恢复投递结果未知：${error}`,
              now: now(),
            })
          }
        },
        onRecovered: async (run) => {
          log(`自动接回 ${run.kind} Run ${run.id}；没有重发用户原任务`)
        },
      })
      lastRecovery = summary
      try {
        await input.onRecoverySummary?.(summary)
      } catch (error) {
        warn(`运行恢复结果记账失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (summary.resumed.length + summary.attached.length > 0) {
        log(`运行恢复完成：attached=${summary.attached.length} resumed=${summary.resumed.length} waiting=${summary.waitingConfirmation.length}`)
      }
      if (summary.preflightFailed.length > 0 && input.preflightRetryMs !== null && !preflightRetryScheduled) {
        preflightRetryScheduled = true
        later(input.preflightRetryMs ?? 60_000, async () => {
          preflightRetryScheduled = false
          await runOnce()
        })
      }
      if (summary.deferred.length > 0 && !deferredRetryScheduled && !disposed) {
        deferredRetryScheduled = true
        later(15_000, async () => {
          deferredRetryScheduled = false
          await runOnce()
        })
      }
      // #35：等 main 核实的 Run 按 15 分钟退避再扫一次（重投或转用户兜底）。
      if (summary.awaitingConfirmation.length > 0 && !delegationRetryScheduled && !disposed) {
        delegationRetryScheduled = true
        later(EFFECT_DELEGATION_BACKOFF_MS, async () => {
          delegationRetryScheduled = false
          await runOnce()
        })
      }
      return summary
    } finally {
      mainDeliveredThisWave.clear()
      running = false
    }
  }

  const observeSessionEvent = async (session: unknown, event: SessionEventLike): Promise<void> => {
    const sessionId = sessionIdOf(session)
    const type = typeof event.type === 'string' ? event.type : undefined
    if (!sessionId || !type) return
    const data = event.data ?? {}
    const turn = numberField(data.turn)
    const step = numberField(data.step)
    const seq = numberField(event.seq)
    const callId = typeof data.callId === 'string' ? data.callId : undefined
    const turnOpen = type === 'turn/start'
      ? true
      : type === 'turn/end'
        ? false
        : undefined
    const text = assistantText(data)
    const patch = {
      ...(seq === undefined ? {} : { seq }),
      ...(turn === undefined ? {} : { turn }),
      ...(step === undefined ? {} : { step }),
      lastEventType: type,
      ...(turnOpen === undefined ? {} : { turnOpen }),
      ...(callId ? { lastToolCallId: callId } : {}),
      ...(text ? { lastAssistantText: text } : {}),
    }
    const previous = pendingCheckpoints.get(sessionId)
    pendingCheckpoints.set(sessionId, {
      patch: { ...(previous?.patch ?? {}), ...patch },
      recoveryStarted: (previous?.recoveryStarted === true) || type === 'turn/start',
    })
    // session/event can replay tens of thousands of events when a large session
    // is restored. Coalesce checkpoints instead of spawning one full ledger
    // read+atomic-write per event; the latest small patch is flushed bounded.
    scheduleCheckpointFlush()
  }

  const heartbeatMs = input.heartbeatMs === undefined ? 10_000 : input.heartbeatMs
  if (heartbeatMs !== null) {
    const heartbeat = setInterval(() => {
      if (!disposed) void input.store.heartbeat(instanceId, now()).catch(() => undefined)
    }, heartbeatMs)
    heartbeat.unref?.()
    intervals.add(heartbeat)
  }

  const pruneRuntime = () => input.store.prune(now()).catch((error: unknown) => {
    warn(`运行账本过期清理失败：${error instanceof Error ? error.message : String(error)}`)
  })
  const pruneEveryMs = input.pruneEveryMs === undefined ? 24 * 60 * 60_000 : input.pruneEveryMs
  if (pruneEveryMs !== null) {
    void pruneRuntime()
    if (pruneEveryMs > 0) {
      const pruneTimer = setInterval(() => { void pruneRuntime() }, pruneEveryMs)
      pruneTimer.unref?.()
      intervals.add(pruneTimer)
    }
  }

  const bootAfterMs = input.bootAfterMs === undefined ? 8_000 : input.bootAfterMs
  if (bootAfterMs !== null) {
    later(bootAfterMs, async () => {
      const result = await runOnce()
      if (result.skipped.includes('busy') && (input.retryAfterMs ?? 90_000) > 0) {
        later(input.retryAfterMs ?? 90_000, async () => { await runOnce() })
      }
    })
  }

  const recovery: RuntimeRecoveryHost = {
    instanceId,
    store: input.store,
    toolWatcher,
    observeSessionEvent,
    flushCheckpoints,
    runOnce,
    /** True after the first startup recovery wave completed and no deferred sessions remain. */
    recoverySettled(): boolean {
      return lastRecovery !== null && lastRecovery.deferred.length === 0
    },
    /** 面板按钮路径；已结清 / 不再等待确认的 effect 返回 undefined（保持旧命令的 409 语义）。 */
    async confirmEffect(effectId, outcome, evidence) {
      const settled = await recovery.confirmSideEffect({ effectId, outcome, evidence, decidedBy: 'user' })
      if (settled.error) return undefined
      return settled.alreadySettled || !settled.effect ? undefined : settled.effect
    },
    async confirmSideEffect(request) {
      const existing = (await input.store.read()).effects[request.effectId]
      if (existing?.ticketId && request.ticketId && existing.ticketId !== request.ticketId) {
        return {
          alreadySettled: false,
          error: { code: 'effect_ticket_mismatch', message: `effect ${request.effectId} 属于任务 ${existing.ticketId}，不能用 ${request.ticketId} 确认。` },
        }
      }
      const settled = await input.store.settleEffect(request.effectId, {
        outcome: request.outcome,
        evidence: request.evidence.trim(),
        decidedBy: request.decidedBy,
        now: now(),
      })
      const effect = settled.effect
      const ticketId = existing?.ticketId
        ?? (existing?.runId ? (await input.store.read()).runs[existing.runId]?.ticketId : undefined)
      if (effect && !settled.alreadySettled && ticketId) {
        const detail = effectDetail([effect])
        // 测试 / 旧版 service 可能没有该方法：活动流写不了不能让结清本身失败。
        await (typeof input.service.recordEffectConfirmation === 'function'
          ? input.service.recordEffectConfirmation(ticketId, {
            effectIds: [effect.id],
            outcome: request.outcome,
            evidence: request.evidence,
            decidedBy: request.decidedBy,
            ...(request.actorSessionId ? { actorSessionId: request.actorSessionId } : {}),
            detail,
          })
          : Promise.resolve(undefined))
          .catch((error: unknown) => {
            warn(`副作用确认活动写入失败：${error instanceof Error ? error.message : String(error)}`)
          })
      }
      if (effect) await runOnce()
      return settled
    },
    async state() {
      const state = await input.store.read()
      return {
        runs: Object.values(state.runs).sort((a, b) => b.updatedAt - a.updatedAt),
        effects: Object.values(state.effects).sort((a, b) => b.updatedAt - a.updatedAt),
        recoveries: lastRecovery,
      }
    },
    dispose() {
      disposed = true
      if (checkpointTimer) clearTimeout(checkpointTimer)
      checkpointTimer = undefined
      pendingCheckpoints.clear()
      for (const timer of timers) clearTimeout(timer)
      for (const timer of intervals) clearInterval(timer)
      timers.clear()
      intervals.clear()
      preflightRetryScheduled = false
      deferredRetryScheduled = false
      unknownWaveScheduled = false
      delegationRetryScheduled = false
    },
  }
  return recovery
}

/**
 * #53：运行时 unknown 后延迟一个心跳周期（15s）再扫一次：宿主先用只读核实器自结算，
 * 仍 unknown 才走 #35 的 agent 委派（不再是 120s 等人）。
 */
const UNKNOWN_EFFECT_WAVE_DELAY_MS = 15_000
