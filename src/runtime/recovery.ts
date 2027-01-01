import { randomUUID } from 'node:crypto'
import type { RuntimeEffect, RuntimeRun } from './types'
import { isPreflightRecoveryError, unresolvedEffect } from './types'
import type { RuntimeStore } from './store'
import {
  CONSERVATIVE_RULE_LINES,
  EFFECT_CONFIRMATION_TOOL,
  EFFECT_VERIFICATION_ADVICE,
  autoReconcileUnknownEffects,
  type EffectProbe,
} from './effects'

export interface RecoverySummary {
  attached: string[]
  resumed: string[]
  preflightFailed: Array<{ runId: string; error: string }>
  /** 兜底（§F）：无法交给 main，只能由用户确认的 Run。 */
  waitingConfirmation: string[]
  /** #35：本波次刚把 unknown effect 交给任务 main 会话的 Run。 */
  delegated: string[]
  /** #35：仍在等 main 核实（已投递过、退避期内）的 Run。 */
  awaitingConfirmation: string[]
  failed: Array<{ runId: string; error: string }>
  skipped: string[]
  deferred: string[]
}

export interface RecoveryPlan {
  /** Hand the already-validated continuation to DSH. A rejection here is ambiguous delivery. */
  deliver: () => Promise<void>
}

export interface RecoveryDependencies {
  store: RuntimeStore
  instanceId: string
  getAgent?: (sessionId: string) => unknown
  /**
   * Validate/load the original child and return a delivery closure. Everything
   * inside this function must happen before continuation admission; thrown
   * errors are therefore safe to retry after the host is repaired.
   */
  prepareChild?: (run: RuntimeRun, control: RecoveryControl) => Promise<RecoveryPlan>
  /** Validate/load the original main Agent without waking it. */
  prepareMain?: (run: RuntimeRun, control: RecoveryControl) => Promise<RecoveryPlan>
  /** Delivery-only compatibility hooks. Prefer prepareChild/prepareMain. */
  resumeChild?: (run: RuntimeRun, control: RecoveryControl) => Promise<void>
  resumeMain?: (run: RuntimeRun, control: RecoveryControl) => Promise<void>
  /** Avoid waking ordinary main sessions that are merely non-terminal tickets. */
  shouldResumeMain?: (run: RuntimeRun) => Promise<boolean>
  onPreflightFailed?: (run: RuntimeRun, error: string) => Promise<void>
  onDeliveryFailed?: (run: RuntimeRun, error: string) => Promise<void>
  onWaitingConfirmation?: (run: RuntimeRun, effects: readonly RuntimeEffect[]) => Promise<void>
  /**
   * #35：解析这张票的 owner 会话（ticket.sessionId，缺 owner 时 creatorSessionId）与展示标题。
   * 返回 undefined / sessionId 为空 = 没有可投递的编排会话，走 §F 兜底。
   */
  resolveMain?: (run: RuntimeRun) => Promise<{ sessionId?: string; label?: string } | undefined>
  /** #35：把确认指令投给 main 会话（运行中 steer / 空闲 queue，由宿主按 sendSessionReply 规则选）。 */
  delegate?: (input: { run: RuntimeRun; sessionId: string; control: RecoveryControl }) => Promise<{ method: 'steer' | 'queue' }>
  /**
   * #35：这张票在本机 journal 里仍未结清的跨设备 sync hold（DSH 重启后 recoverActiveEffects 标出的 unknown）。
   * 有则并入同一条确认指令，由 main 用同一个工具按 targetKeys 结清。
   */
  listSyncHolds?: (ticketId: string) => Promise<Array<{ targetKey: string; type: string }>>
  /** #35：投递成功后记账（活动流 comment + host info 留言）。失败不阻断恢复。 */
  onDelegated?: (
    run: RuntimeRun,
    effects: readonly RuntimeEffect[],
    control: RecoveryControl,
    method: 'steer' | 'queue',
  ) => Promise<void>
  onRecovered?: (run: RuntimeRun, control: RecoveryControl, method: 'attached' | 'resumed') => Promise<void>
  probe?: EffectProbe
  /**
   * #53：宿主按 intent 的只读核实器（merge / push / notify / deploy）。
   * 能证实 → 宿主自动结算（decidedBy=host）；unknown → 继续走 #35 的 agent 确认路径。
   */
  verifyEffect?: (effect: RuntimeEffect) => Promise<{
    outcome: 'executed' | 'not_executed' | 'unknown'
    evidence: string
    verifier?: string
  }>
  /** #53：自动核实结算成功后写活动流（actor=host，带证据全文）。 */
  onAutoVerified?: (
    effect: RuntimeEffect,
    verdict: { outcome: 'executed' | 'not_executed'; evidence: string; verifier?: string },
  ) => Promise<void>
  now?: () => number
  autoRecovery?: boolean
  /** 单波最多加载/恢复多少个 session；其余保持原状态，留给下一波。 */
  maxResume?: number
  log?: (message: string) => void
  warn?: (message: string) => void
}

export interface RecoveryControl {
  operationId: string
  runId: string
  source: 'alflow-recovery' | 'alflow-effect-confirmation'
  text: string
}

/** #35：同一 unknown effect 集合的重投间隔与上限。 */
export const EFFECT_DELEGATION_BACKOFF_MS = 15 * 60_000
export const EFFECT_DELEGATION_MAX_ATTEMPTS = 3

function delegationSignature(effects: readonly RuntimeEffect[]): string {
  return effects.map((effect) => effect.id).sort().join('|')
}

/**
 * 恢复波次会反复扫描同一批 Run；靠 effect 上的 delegation 记录去重：
 * 集合签名变了立刻重投，否则 15 分钟一次、最多 3 次，超过后交给用户兜底。
 */
export function effectDelegationDecision(
  effects: readonly RuntimeEffect[],
  now: number,
): { action: 'deliver'; attempts: number; signature: string } | { action: 'backoff' | 'exhausted' } {
  const signature = delegationSignature(effects)
  const previous = effects
    .map((effect) => effect.delegation)
    .filter((item): item is NonNullable<typeof item> => !!item)
    .sort((a, b) => b.deliveredAt - a.deliveredAt)[0]
  if (!previous || previous.signature !== signature) return { action: 'deliver', attempts: 1, signature }
  if (now - previous.deliveredAt < EFFECT_DELEGATION_BACKOFF_MS) return { action: 'backoff' }
  if (previous.attempts >= EFFECT_DELEGATION_MAX_ATTEMPTS) return { action: 'exhausted' }
  return { action: 'deliver', attempts: previous.attempts + 1, signature }
}

/**
 * #35：宿主生成的确认指令。开头标明不是用户发来的新消息；内容只有脱敏摘要，
 * 并带上按 kind 的核实建议和规则 D，保证 main 不必再问用户。
 */
export function buildEffectConfirmationControl(
  run: RuntimeRun,
  effects: readonly RuntimeEffect[],
  operationId: string = randomUUID(),
  options: { ticketLabel?: string; extraLines?: readonly string[] } = {},
): RecoveryControl {
  const items = effects.map((effect) => {
    const intent = effect.intent
    return [
      `- effectId=${effect.id} · kind=${intent.kind} · tool=${intent.toolName}`
        + `${intent.target ? ` · target=${intent.target}` : ''}${intent.cwd ? ` · cwd=${intent.cwd}` : ''}`
        + ` · 开始于 ${new Date(effect.startedAt).toISOString()}`,
      `  摘要：${intent.summary}`,
      `  建议：${EFFECT_VERIFICATION_ADVICE[intent.kind]}`,
    ].join('\n')
  })
  return {
    operationId,
    runId: run.id,
    source: 'alflow-effect-confirmation',
    text: [
      '[AlFlow host effect confirmation]',
      '这不是用户发来的新消息，也不是原任务的重发。',
      `任务：${run.ticketId}${options.ticketLabel ? ` · ${options.ticketLabel}` : ''}${run.nodeId ? ` · 节点 ${run.nodeId}` : ''}`,
      '以下外部操作在结果回写前中断，系统不会自动重试，也不会交给你的人类用户处理：',
      ...items,
      ...(options.extraLines ?? []),
      `核实后对每一条调用 ${EFFECT_CONFIRMATION_TOOL}(ticketId, effectId, outcome, evidence)。`,
      ...CONSERVATIVE_RULE_LINES,
      '确认只解除阻塞；是否回滚、是否重做由你按流程决定。',
    ].join('\n').slice(0, 6_000),
  }
}

/**
 * The model needs to know that its previous step was cut, but the person does
 * not need to send "continue". This text is host-generated and never contains
 * or replays the original task prompt.
 */
export function buildRecoveryControl(run: RuntimeRun, effects: readonly RuntimeEffect[]): RecoveryControl {
  const operationId = run.recovery.operationId ?? randomUUID()
  const checkpoint = [
    run.checkpoint.turn === undefined ? '' : `turn=${run.checkpoint.turn}`,
    run.checkpoint.step === undefined ? '' : `step=${run.checkpoint.step}`,
    run.checkpoint.lastEventType ? `last=${run.checkpoint.lastEventType}` : '',
  ].filter(Boolean).join('，')
  const reconciled = effects
    .filter((effect) => effect.state === 'reconciled' || effect.state === 'committed')
    .map((effect) => {
      const outcome = effect.confirmation?.outcome
      const evidence = effect.confirmation?.evidence ?? effect.result?.detail ?? '工具已明确返回成功'
      return `- ${effect.intent.kind}: ${outcome ?? 'committed'}；${evidence}`
    })
  const lines = [
    '[AlFlow host recovery control]',
    '这不是用户发来的新消息，也不是原任务的重发。',
    `Run：${run.id}`,
    `任务：${run.ticketId}${run.nodeId ? ` · 节点 ${run.nodeId}` : ''}${run.round ? ` · 第 ${run.round} 轮` : ''}`,
    `会话：${run.sessionId}`,
    `检查点：${checkpoint || 'DSH session log 最新状态'}`,
    '',
    '继续同一个任务和同一个 DSH session。先核对最近一步是否已经完成；不要重复已经有证据的提交、push、合并、PR、部署或通知。',
  ]
  if (reconciled.length > 0) {
    lines.push('', '宿主已经核对的副作用：', ...reconciled)
  }
  lines.push(
    '',
    '若仍有副作用结果无法确认，停止该动作并报告 unknown，不要猜。',
    '若最近动作已经完成，直接继续原任务；若尚未完成，先完成缺失步骤。不要再次创建同轮子任务。',
  )
  return {
    operationId,
    runId: run.id,
    source: 'alflow-recovery',
    text: lines.join('\n').slice(0, 6_000),
  }
}

function hasUnsettledEffects(effects: readonly RuntimeEffect[], runId: string): RuntimeEffect[] {
  return effects.filter((effect) => effect.runId === runId && unresolvedEffect(effect))
}

function agentRunning(agent: unknown): boolean {
  return (agent as { status?: unknown } | null)?.status === 'running'
}

/**
 * Recover every durable Run that has no live DSH Agent. The caller invokes
 * this only after WorkbenchService and the host Agents service are ready.
 */
export async function recoverRuns(deps: RecoveryDependencies): Promise<RecoverySummary> {
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? (() => undefined)
  const warn = deps.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))
  const summary: RecoverySummary = {
    attached: [],
    resumed: [],
    preflightFailed: [],
    waitingConfirmation: [],
    delegated: [],
    awaitingConfirmation: [],
    failed: [],
    skipped: [],
    deferred: [],
  }
  const maxResume = Number.isFinite(deps.maxResume)
    ? Math.max(0, Math.floor(deps.maxResume!))
    : Number.POSITIVE_INFINITY
  let resumeAttempts = 0
  const state = await deps.store.read()
  const effects = Object.values(state.effects)
  const active = Object.values(state.runs)
    .filter((run) => {
      if (run.phase === 'completed' || run.phase === 'cancelled') return false
      if (run.phase !== 'recovery_failed') return true
      // Legacy visible-message recovery left open Runs permanently latched.
      // Also reopen rows that prove the failure happened before delivery; both
      // are migrated once and then governed by the staged recovery protocol.
      return isPreflightRecoveryError(run.recovery.lastError)
        || (run.checkpoint.turnOpen === true
          && !run.recovery.lastError
          && (run.recovery.silentAttempts ?? 0) === 0)
    })
    // Children first. A directly recovered child means its parent has nothing
    // to re-dispatch and should wait for the child's normal completion.
    .sort((a, b) => Number(a.kind === 'main') - Number(b.kind === 'main') || a.createdAt - b.createdAt)
  const recoveredChildren = new Set<string>()
  const childrenNeedingParent = new Map<string, Array<{ runId: string; error: string }>>()
  const dismissedFailures = new Set<string>()

  /**
   * #35：自动对账后仍 unknown 的 effect 交给该票的 main 会话核实，而不是交给用户。
   * 返回 fallback（没有编排会话 / 投递失败 / 重投 3 次仍无结果）时才走 §F 用户兜底。
   */
  const delegateUnknown = async (
    run: RuntimeRun,
    unresolved: readonly RuntimeEffect[],
  ): Promise<'delegated' | 'backoff' | 'fallback'> => {
    if (!deps.delegate || !deps.resolveMain) return 'fallback'
    const decision = effectDelegationDecision(unresolved, now())
    // 上一次投递失败：退避期内没有指令在 main 手里，用户兜底必须一直生效（横幅 / 问题中心按 failed 识别）。
    const previouslyFailed = unresolved.some((effect) => effect.delegation?.failed)
    if (decision.action !== 'deliver') {
      if (decision.action === 'exhausted') {
        warn(`确认指令已投递 ${EFFECT_DELEGATION_MAX_ATTEMPTS} 次仍未核实，转交用户兜底：${run.id}`)
        // 兜底后不能再说「已交由 agent 核实 · 无需你操作」：把委派记录标成 failed，
        // 横幅与问题中心回到「请确认操作结果」；记录保留，后续波次仍是 exhausted，不会重新投递。
        await deps.store.failEffectDelegations(unresolved.map((effect) => effect.id), now()).catch((error: unknown) => {
          warn(`清理确认指令委派记录失败 ${run.id}：${error instanceof Error ? error.message : String(error)}`)
        })
        return 'fallback'
      }
      if (previouslyFailed) return 'fallback'
      return 'backoff'
    }
    let main: { sessionId?: string; label?: string } | undefined
    try {
      main = await deps.resolveMain(run)
    } catch (error) {
      warn(`解析任务 main 会话失败 ${run.id}：${error instanceof Error ? error.message : String(error)}`)
      return 'fallback'
    }
    if (!main?.sessionId) return 'fallback'
    const syncHolds = await deps.listSyncHolds?.(run.ticketId).catch(() => []) ?? []
    const control = buildEffectConfirmationControl(run, unresolved, randomUUID(), {
      ticketLabel: main.label,
      extraLines: syncHolds.map((hold) =>
        `- sync hold · type=${hold.type} · targetKey=${hold.targetKey}（跨设备副作用；核实后用 targetKeys=${hold.targetKey} 调用同一工具）`),
    })
    try {
      const { method } = await deps.delegate({ run, sessionId: main.sessionId, control })
      await deps.store.delegateEffects(
        unresolved.map((effect) => effect.id),
        {
          requestId: control.operationId,
          sessionId: main.sessionId,
          method,
          deliveredAt: now(),
          attempts: decision.attempts,
          signature: decision.signature,
        },
        now(),
      )
      log(`已把 ${unresolved.length} 条未确认副作用交给 main 会话核实：${run.id}（${method}，第 ${decision.attempts} 次）`)
      await deps.onDelegated?.(run, unresolved, control, method).catch((error: unknown) => {
        warn(`确认指令记账失败 ${run.id}：${error instanceof Error ? error.message : String(error)}`)
      })
      return 'delegated'
    } catch (error) {
      warn(`确认指令投递失败 ${run.id}：${error instanceof Error ? error.message : String(error)}`)
      // 失败也计一次（PRD「投递 3 次均失败」才彻底转用户兜底）；本次先走用户兜底，退避后再试。
      await deps.store.delegateEffects(
        unresolved.map((effect) => effect.id),
        {
          requestId: control.operationId,
          sessionId: main.sessionId!,
          method: 'queue',
          deliveredAt: now(),
          attempts: decision.attempts,
          signature: decision.signature,
          failed: true,
        },
        now(),
      ).catch(() => undefined)
      return 'fallback'
    }
  }

  const dismissFailedHistory = async (sessionId: string, keepRunId?: string): Promise<void> => {
    const latest = await deps.store.read()
    for (const candidate of Object.values(latest.runs)) {
      if (candidate.phase !== 'recovery_failed' || candidate.sessionId !== sessionId || candidate.id === keepRunId) continue
      await deps.store.setRunPhase(candidate.id, 'cancelled', now())
      if (!dismissedFailures.has(candidate.id)) {
        dismissedFailures.add(candidate.id)
        summary.skipped.push(candidate.id)
      }
    }
  }

  // A live Agent is definitive proof that this Session recovered outside the
  // old failed attempt. Close all historical recovery_failed rows for that
  // Session so the UI does not keep an unactionable red error forever.
  for (const run of Object.values(state.runs)) {
    if (run.phase !== 'recovery_failed') continue
    let live: unknown
    try {
      live = deps.getAgent?.(run.sessionId)
    } catch {
      live = undefined
    }
    if (live) await dismissFailedHistory(run.sessionId)
  }

  for (const original of active) {
    let run = original
    if (run.phase === 'recovery_failed' && isPreflightRecoveryError(run.recovery.lastError)) {
      run = await deps.store.rearmLegacyPreflightRecovery(run.id, now()) ?? run
    }
    // Deterministic local evidence (for example unchanged Git HEAD) can
    // settle an effect even when its Agent is still live. Previously the live
    // fast-path skipped reconciliation, leaving a failed commit hold stuck
    // until the user clicked it or the session disappeared.
    let unresolved = [
      ...hasUnsettledEffects(effects, run.id),
      ...effects.filter((effect) =>
        effect.runId === undefined
        && effect.sessionId === run.sessionId
        && unresolvedEffect(effect)),
    ]
    if (unresolved.length > 0) {
      const reconciled = await autoReconcileUnknownEffects({
        store: deps.store,
        effects: unresolved,
        probe: deps.probe,
        now,
      })
      log(`Run ${run.id} 自动对账：reconciled=${reconciled.reconciled.length}，pending=${reconciled.pending.length}`)
      unresolved = reconciled.pending
    }
    // #53：本地证据无法判定（merge / notify / deploy 等）时，用宿主只读核实器再判一次。
    // 能证实 → 当场自结算（decidedBy=host + verifier），不等 agent 确认；unknown → 保持 #35 委派。
    if (unresolved.length > 0 && deps.verifyEffect) {
      const remaining: RuntimeEffect[] = []
      for (const effect of unresolved) {
        let verdict: Awaited<ReturnType<NonNullable<typeof deps.verifyEffect>>> | undefined
        try {
          verdict = await deps.verifyEffect(effect)
        } catch (error) {
          warn(`自动核实 ${effect.id} 失败：${error instanceof Error ? error.message : String(error)}`)
        }
        if (!verdict || verdict.outcome === 'unknown') {
          remaining.push(effect)
          continue
        }
        const settled = await deps.store.settleEffect(effect.id, {
          outcome: verdict.outcome,
          evidence: verdict.evidence,
          decidedBy: 'host',
          ...(verdict.verifier ? { verifier: verdict.verifier } : {}),
          now: now(),
        })
        if (settled.effect && !settled.alreadySettled) {
          log(`宿主自动核实 ${effect.intent.kind}：${verdict.outcome}（verifier=${verdict.verifier ?? 'unknown'}）`)
          await deps.onAutoVerified?.(settled.effect, {
            outcome: verdict.outcome,
            evidence: verdict.evidence,
            ...(verdict.verifier ? { verifier: verdict.verifier } : {}),
          }).catch((error: unknown) => warn(`自动核实活动写入失败：${error instanceof Error ? error.message : String(error)}`))
        }
      }
      unresolved = remaining
    }
    const live = deps.getAgent?.(run.sessionId)
    // #35：main 会话正在运行时，确认指令已经附在它的工具返回里，不再插入 steer；
    // 其余情况（会话已死 / 空闲）一律交给该票的 main 会话核实。
    const mainBusy = !!live && run.kind === 'main' && agentRunning(live)
    if (unresolved.length > 0 && !mainBusy) {
      const outcome = await delegateUnknown(run, unresolved)
      if (outcome === 'fallback') {
        const updated = await deps.store.setRunPhase(run.id, 'waiting_confirmation', now())
        summary.waitingConfirmation.push(run.id)
        try {
          await deps.onWaitingConfirmation?.(updated ?? run, unresolved)
        } catch (error) {
          warn(`副作用确认通知写入失败：${error instanceof Error ? error.message : String(error)}`)
        }
        continue
      }
      ;(outcome === 'delegated' ? summary.delegated : summary.awaitingConfirmation).push(run.id)
      // 子 Run 仍活着就照常附着；main 已由确认指令唤醒，不再发空的恢复 continuation。
      if (!(live && run.kind === 'child')) {
        await deps.store.setRunPhase(run.id, run.kind === 'main' ? 'interrupted' : 'waiting_confirmation', now())
        continue
      }
    }
    if (live && agentRunning(live)) {
      await deps.store.claim(run.id, deps.instanceId, now())
      await dismissFailedHistory(run.sessionId, run.id)
      summary.attached.push(run.id)
      log(`重新附着到仍存活的原 Agent：${run.id}`)
      continue
    }
    if (live && run.checkpoint.turnOpen !== true) {
      // Agent 已加载但处于 idle，且没有打开的 turn：它只是常驻会话，不代表这张历史票
      // 正在执行。旧逻辑无条件 claim 成 active 并持续续租，会让自动更新永久误以为有任务在跑。
      if (run.phase !== 'interrupted') await deps.store.setRunPhase(run.id, 'interrupted', now())
      summary.skipped.push(run.id)
      continue
    }
    if (run.kind === 'main' && run.parentRunId === undefined) {
      const children = active.filter((candidate) => candidate.parentRunId === run.id || (
        candidate.kind === 'child'
        && candidate.ticketId === run.ticketId
        && (candidate.parentRunId === undefined || candidate.parentRunId === run.id)
      ))
      if (children.some((child) => recoveredChildren.has(child.id))) {
        summary.skipped.push(run.id)
        continue
      }
    }

    if (unresolved.length > 0) {
      const updated = await deps.store.setRunPhase(run.id, 'waiting_confirmation', now())
      summary.waitingConfirmation.push(run.id)
      try {
        await deps.onWaitingConfirmation?.(updated ?? run, unresolved)
      } catch (error) {
        warn(`副作用确认通知写入失败：${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    if (run.kind === 'main'
      && !childrenNeedingParent.has(run.id)
      && deps.shouldResumeMain
      && !await deps.shouldResumeMain(run)) {
      // Auto-reconciliation may have proved that an old effect never happened.
      // Do not leave the Run in waiting_confirmation after its blocker is gone,
      // even when this main session is not eligible for automatic resumption.
      if (run.phase !== 'interrupted') {
        await deps.store.setRunPhase(run.id, 'interrupted', now())
      }
      summary.skipped.push(run.id)
      continue
    }

    if (!deps.autoRecovery) {
      await deps.store.setRunPhase(run.id, 'interrupted', now())
      summary.skipped.push(run.id)
      continue
    }
    if (resumeAttempts >= maxResume) {
      summary.deferred.push(run.id)
      continue
    }
    resumeAttempts += 1

    const operationId = run.recovery.operationId && run.phase === 'recovering'
      ? run.recovery.operationId
      : randomUUID()
    const control = buildRecoveryControl(
      { ...run, recovery: { ...run.recovery, operationId } },
      Object.values((await deps.store.read()).effects),
    )

    let plan: RecoveryPlan
    try {
      if (run.kind === 'child') {
        if (deps.prepareChild) {
          plan = await deps.prepareChild(run, control)
        } else if (deps.resumeChild) {
          plan = { deliver: () => deps.resumeChild!(run, control) }
        } else {
          throw new Error('宿主没有子代理恢复准备通道')
        }
      } else if (deps.prepareMain) {
        plan = await deps.prepareMain(run, control)
      } else if (deps.resumeMain) {
        plan = { deliver: () => deps.resumeMain!(run, control) }
      } else {
        throw new Error('宿主没有主会话恢复准备通道')
      }
      if (typeof plan.deliver !== 'function') throw new Error('恢复准备阶段没有返回投递动作')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await deps.store.recordPreflightFailure(run.id, message, now())
      summary.preflightFailed.push({ runId: run.id, error: message })
      try {
        await deps.onPreflightFailed?.(run, message)
      } catch (callbackError) {
        warn(`预检失败状态同步失败 ${run.id}：${callbackError instanceof Error ? callbackError.message : String(callbackError)}`)
      }
      if (run.kind === 'child' && run.parentRunId) {
        const list = childrenNeedingParent.get(run.parentRunId) ?? []
        list.push({ runId: run.id, error: message })
        childrenNeedingParent.set(run.parentRunId, list)
      }
      warn(`自动接回 ${run.id} 预检失败：${message}（尚未投递，可重试）`)
      continue
    }

    const reserved = await deps.store.beginRecovery(run.id, {
      instanceId: deps.instanceId,
      operationId,
      reason: run.recovery.reason ?? 'restart',
      now: now(),
    })
    if (!reserved.claimed || !reserved.run) {
      if (reserved.unresolved.length > 0) {
        summary.waitingConfirmation.push(run.id)
        await deps.onWaitingConfirmation?.(reserved.run ?? run, reserved.unresolved).catch((error: unknown) => {
          warn(`副作用确认通知写入失败：${error instanceof Error ? error.message : String(error)}`)
        })
      } else {
        summary.skipped.push(run.id)
      }
      continue
    }

    const currentEffects = Object.values((await deps.store.read()).effects)
    const deliveryControl = buildRecoveryControl(reserved.run, currentEffects)
    const failedChildren = childrenNeedingParent.get(run.id) ?? []
    if (failedChildren.length > 0) {
      // The old implementation appended this diagnosis to a visible recovery
      // message on the parent. A content-free continuation cannot carry it,
      // and waking the parent blind could duplicate a child round. Keep the
      // parent parked and let the failed child remain observable for repair.
      summary.skipped.push(run.id)
      warn(`原 ChildRun 未静默恢复，主 Run 保持等待：${failedChildren.map((item) => item.runId).join('、')}`)
      continue
    }
    try {
      await plan.deliver()
      if (reserved.run.kind === 'child') recoveredChildren.add(reserved.run.id)
      const settled = await deps.store.recoverySettled(run.id, { ok: true, now: now() })
      summary.resumed.push(run.id)
      await dismissFailedHistory(run.sessionId, run.id)
      if (settled) await deps.onRecovered?.(settled, deliveryControl, 'resumed')
      log(`已自动接回 ${run.id}（${run.kind}，operation=${deliveryControl.operationId.slice(0, 8)}）`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await deps.store.recoverySettled(run.id, { ok: false, error: message, now: now() })
      summary.failed.push({ runId: run.id, error: message })
      try {
        await deps.onDeliveryFailed?.(run, message)
      } catch (callbackError) {
        warn(`投递失败状态同步失败 ${run.id}：${callbackError instanceof Error ? callbackError.message : String(callbackError)}`)
      }
      if (run.kind === 'child' && run.parentRunId) {
        const list = childrenNeedingParent.get(run.parentRunId) ?? []
        list.push({ runId: run.id, error: message })
        childrenNeedingParent.set(run.parentRunId, list)
      }
      warn(`自动接回 ${run.id} 失败：${message}`)
    }
  }
  return summary
}

export function runtimeNeedsConfirmation(state: { runs: Record<string, RuntimeRun>; effects: Record<string, RuntimeEffect> }, ticketId?: string): {
  run: RuntimeRun
  effects: RuntimeEffect[]
}[] {
  const out: Array<{ run: RuntimeRun; effects: RuntimeEffect[] }> = []
  for (const run of Object.values(state.runs)) {
    if (run.phase !== 'waiting_confirmation') continue
    if (ticketId && run.ticketId !== ticketId) continue
    const effects = Object.values(state.effects).filter((effect) =>
      effect.runId === run.id && unresolvedEffect(effect))
    if (effects.length > 0) out.push({ run, effects })
  }
  return out
}
