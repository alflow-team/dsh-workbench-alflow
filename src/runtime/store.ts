import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { renameWithRetry } from '../utils/rename-retry'
import type {
  EffectDecidedBy,
  EffectDelegation,
  RuntimeCheckpoint,
  RuntimeEffect,
  RuntimeEffectIntent,
  RuntimeEffectResult,
  RuntimeEffectState,
  RuntimeOwner,
  RuntimeRun,
  RuntimeRunInput,
  RuntimeState,
} from './types'
import {
  RUNTIME_OWNER_LEASE_MS,
  childRunId,
  isPreflightRecoveryError,
  mainRunId,
  unresolvedEffect,
} from './types'

const STATE_FILE = 'runs-v1.json'
const LOCK_FILE = 'runs-v1.lock'
const LOCK_WAIT_MS = 5_000
const LOCK_STALE_MS = 30_000
const RETENTION_MS = 30 * 24 * 60 * 60_000

type RuntimeStateMutator<T> = (state: RuntimeState) => T | Promise<T>

function emptyState(): RuntimeState {
  return { version: 1, revision: 0, runs: {}, effects: {} }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function finiteInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function normalizeCheckpoint(value: unknown, sessionId: string, now: number): RuntimeCheckpoint {
  const raw = recordOf(value) ?? {}
  const seq = finiteInteger(raw.seq)
  const turn = finiteInteger(raw.turn)
  const step = finiteInteger(raw.step)
  const lastEventType = optionalString(raw.lastEventType)
  const lastToolCallId = optionalString(raw.lastToolCallId)
  const lastAssistantText = typeof raw.lastAssistantText === 'string' ? raw.lastAssistantText.slice(-8_000) : undefined
  const updatedAt = finiteInteger(raw.updatedAt) ?? now
  return {
    sessionId,
    ...(seq === undefined ? {} : { seq }),
    ...(turn === undefined ? {} : { turn }),
    ...(step === undefined ? {} : { step }),
    ...(lastEventType === undefined ? {} : { lastEventType }),
    ...(raw.turnOpen === true || raw.turnOpen === false ? { turnOpen: raw.turnOpen } : {}),
    ...(lastToolCallId === undefined ? {} : { lastToolCallId }),
    ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
    updatedAt,
  }
}

function normalizeOwner(value: unknown): RuntimeOwner | undefined {
  const raw = recordOf(value)
  const instanceId = optionalString(raw?.instanceId)
  const pid = finiteInteger(raw?.pid)
  const epoch = finiteInteger(raw?.epoch)
  const leaseUntil = finiteInteger(raw?.leaseUntil)
  if (!instanceId || !pid || !epoch || !leaseUntil) return undefined
  return { instanceId, pid, epoch, leaseUntil }
}

function normalizeRun(value: unknown, fallbackId: string): RuntimeRun | undefined {
  const raw = recordOf(value)
  if (!raw) return undefined
  const kind = raw.kind === 'main' || raw.kind === 'child' ? raw.kind : undefined
  const ticketId = optionalString(raw.ticketId)
  const sessionId = optionalString(raw.sessionId)
  if (!kind || !ticketId || !sessionId) return undefined
  const now = finiteInteger(raw.updatedAt) ?? Date.now()
  const phase = [
    'active', 'interrupted', 'preflight_failed', 'recovering', 'waiting_confirmation',
    'recovery_failed', 'completed', 'cancelled',
  ].includes(String(raw.phase))
    ? raw.phase as RuntimeRun['phase']
    : 'interrupted'
  const nodeId = optionalString(raw.nodeId)
  const round = finiteInteger(raw.round)
  const parentRunId = optionalString(raw.parentRunId)
  const createdAt = finiteInteger(raw.createdAt) ?? now
  const completedAt = finiteInteger(raw.completedAt)
  const recovery = recordOf(raw.recovery) ?? {}
  return {
    id: optionalString(raw.id) ?? fallbackId,
    kind,
    ticketId,
    ...(nodeId ? { nodeId } : {}),
    ...(round ? { round } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    sessionId,
    phase,
    checkpoint: normalizeCheckpoint(raw.checkpoint, sessionId, now),
    recovery: {
      attempts: finiteInteger(recovery.attempts) ?? 0,
      ...(finiteInteger(recovery.silentAttempts) !== undefined
        ? { silentAttempts: finiteInteger(recovery.silentAttempts)! }
        : {}),
      ...(optionalString(recovery.reason) ? { reason: recovery.reason as NonNullable<RuntimeRun['recovery']['reason']> } : {}),
      ...(finiteInteger(recovery.requestedAt) !== undefined ? { requestedAt: finiteInteger(recovery.requestedAt)! } : {}),
      ...(optionalString(recovery.operationId) ? { operationId: optionalString(recovery.operationId)! } : {}),
      ...(finiteInteger(recovery.deliveryStartedAt) !== undefined
        ? { deliveryStartedAt: finiteInteger(recovery.deliveryStartedAt)! }
        : {}),
      ...(finiteInteger(recovery.preflightFailures) !== undefined
        ? { preflightFailures: finiteInteger(recovery.preflightFailures)! }
        : {}),
      ...(optionalString(recovery.lastPreflightError)
        ? { lastPreflightError: optionalString(recovery.lastPreflightError) }
        : {}),
      ...(finiteInteger(recovery.lastPreflightAt) !== undefined
        ? { lastPreflightAt: finiteInteger(recovery.lastPreflightAt)! }
        : {}),
      ...(optionalString(recovery.lastError) ? { lastError: optionalString(recovery.lastError) } : {}),
      ...(finiteInteger(recovery.lastErrorAt) !== undefined ? { lastErrorAt: finiteInteger(recovery.lastErrorAt)! } : {}),
    },
    ...(normalizeOwner(raw.owner) ? { owner: normalizeOwner(raw.owner) } : {}),
    createdAt,
    updatedAt: now,
    ...(completedAt === undefined ? {} : { completedAt }),
  }
}

function normalizeEffect(value: unknown, fallbackId: string): RuntimeEffect | undefined {
  const raw = recordOf(value)
  const intentRaw = recordOf(raw?.intent)
  const sessionId = optionalString(raw?.sessionId)
  const callId = optionalString(raw?.callId)
  const kind = intentRaw?.kind
  const toolName = optionalString(intentRaw?.toolName)
  const summary = optionalString(intentRaw?.summary)
  const argumentsHash = optionalString(intentRaw?.argumentsHash)
  if (!raw || !sessionId || !callId || !toolName || !summary || !argumentsHash
    || !['commit', 'push', 'merge', 'pr', 'deploy', 'notify', 'other'].includes(String(kind))) return undefined
  const state = ['started', 'committed', 'unknown', 'reconciled'].includes(String(raw.state))
    ? raw.state as RuntimeEffectState
    : 'unknown'
  const now = finiteInteger(raw.updatedAt) ?? Date.now()
  const cwd = optionalString(intentRaw?.cwd)
  const headBefore = optionalString(intentRaw?.headBefore)
  const branch = optionalString(intentRaw?.branch)
  const target = optionalString(intentRaw?.target)
  const jobId = optionalString(intentRaw?.jobId)
  const mode = optionalString(intentRaw?.mode)
  // #53 审查 B-2：notify 自动核实靠 messageHash；落盘读回必须保留，否则重启后核实器只能 unknown。
  const messageHash = optionalString(intentRaw?.messageHash)
  const intent: RuntimeEffectIntent = {
    kind: kind as RuntimeEffectIntent['kind'],
    toolName,
    summary: summary.slice(0, 500),
    argumentsHash,
    ...(cwd ? { cwd } : {}),
    ...(headBefore ? { headBefore } : {}),
    ...(branch ? { branch } : {}),
    ...(target ? { target } : {}),
    ...(jobId ? { jobId } : {}),
    ...(mode === 'squash' || mode === 'no-ff' ? { mode } : {}),
    ...(messageHash ? { messageHash } : {}),
  }
  const resultRaw = recordOf(raw.result)
  const result: RuntimeEffectResult | undefined = resultRaw
    ? {
        ...(resultRaw.exitCode === null || typeof resultRaw.exitCode === 'number' ? { exitCode: resultRaw.exitCode as number | null } : {}),
        ...(optionalString(resultRaw.error) ? { error: optionalString(resultRaw.error) } : {}),
        ...(optionalString(resultRaw.headAfter) ? { headAfter: optionalString(resultRaw.headAfter) } : {}),
        ...(optionalString(resultRaw.remoteHead) ? { remoteHead: optionalString(resultRaw.remoteHead) } : {}),
        ...(optionalString(resultRaw.detail) ? { detail: optionalString(resultRaw.detail) } : {}),
      }
    : undefined
  const confirmationRaw = recordOf(raw.confirmation)
  const decidedBy = optionalString(confirmationRaw?.decidedBy)
  const confirmationVerifier = optionalString(confirmationRaw?.verifier)
  const confirmation = confirmationRaw && optionalString(confirmationRaw.outcome)
    && optionalString(confirmationRaw.evidence) && finiteInteger(confirmationRaw.confirmedAt) !== undefined
    ? {
        outcome: confirmationRaw.outcome as 'executed' | 'not_executed' | 'unknown_local',
        evidence: optionalString(confirmationRaw.evidence)!,
        confirmedAt: finiteInteger(confirmationRaw.confirmedAt)!,
        ...(decidedBy === 'main' || decidedBy === 'user' || decidedBy === 'host' ? { decidedBy: decidedBy as EffectDecidedBy } : {}),
        ...(confirmationVerifier ? { verifier: confirmationVerifier } : {}),
      }
    : undefined
  const delegationRaw = recordOf(raw.delegation)
  const delegationMethod = optionalString(delegationRaw?.method)
  const delegation = delegationRaw && optionalString(delegationRaw.requestId) && optionalString(delegationRaw.sessionId)
    && (delegationMethod === 'steer' || delegationMethod === 'queue')
    && finiteInteger(delegationRaw.deliveredAt) !== undefined
    && finiteInteger(delegationRaw.attempts) !== undefined
  && optionalString(delegationRaw.signature)
    ? {
        requestId: optionalString(delegationRaw.requestId)!,
        sessionId: optionalString(delegationRaw.sessionId)!,
        method: delegationMethod as 'steer' | 'queue',
        deliveredAt: finiteInteger(delegationRaw.deliveredAt)!,
        attempts: finiteInteger(delegationRaw.attempts)!,
        signature: optionalString(delegationRaw.signature)!,
        ...(delegationRaw.failed === true ? { failed: true } : {}),
      }
    : undefined
  return {
    id: optionalString(raw.id) ?? fallbackId,
    ...(optionalString(raw.runId) ? { runId: optionalString(raw.runId)! } : {}),
    ...(optionalString(raw.ticketId) ? { ticketId: optionalString(raw.ticketId)! } : {}),
    sessionId,
    callId,
    state,
    intent,
    ...(result ? { result } : {}),
    ...(confirmation ? { confirmation } : {}),
    ...(delegation ? { delegation } : {}),
    startedAt: finiteInteger(raw.startedAt) ?? now,
    updatedAt: now,
    ...(finiteInteger(raw.settledAt) === undefined ? {} : { settledAt: finiteInteger(raw.settledAt)! }),
  }
}

export function normalizeRuntimeState(value: unknown): RuntimeState {
  const raw = recordOf(value)
  if (!raw || raw.version !== 1) throw new Error('不支持的工作台运行状态版本。')
  const revision = finiteInteger(raw.revision) ?? 0
  const runsRaw = recordOf(raw.runs) ?? {}
  const effectsRaw = recordOf(raw.effects) ?? {}
  const runs: Record<string, RuntimeRun> = {}
  const effects: Record<string, RuntimeEffect> = {}
  for (const [id, item] of Object.entries(runsRaw)) {
    const run = normalizeRun(item, id)
    if (run) runs[run.id] = run
  }
  for (const [id, item] of Object.entries(effectsRaw)) {
    const effect = normalizeEffect(item, id)
    if (effect) effects[effect.id] = effect
  }
  return { version: 1, revision, runs, effects }
}

async function atomicWrite(path: string, text: string): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await renameWithRetry(temporary, path)
    try {
      const directory = await open(dir, 'r')
      try { await directory.sync() } finally { await directory.close() }
    } catch {
      // Windows cannot fsync a directory. The file itself was flushed before rename.
    }
  } finally {
    await handle?.close().catch(() => undefined)
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function readState(path: string): Promise<RuntimeState> {
  try {
    return normalizeRuntimeState(JSON.parse(await readFile(path, 'utf8')) as unknown)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
    throw error
  }
}

async function wait(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Crash-safe, cross-plugin-generation Run and side-effect state.
 *
 * Every mutation takes a file lock, reads the latest state, fsyncs a complete
 * replacement, then publishes it by rename. A plugin HMR overlap therefore
 * cannot overwrite a newer manifest with an in-memory snapshot.
 */
export class RuntimeStore {
  readonly root: string
  readonly path: string
  private readonly lockPath: string
  private tail: Promise<unknown> = Promise.resolve()

  constructor(root: string) {
    this.root = join(root, 'runtime')
    this.path = join(this.root, STATE_FILE)
    this.lockPath = join(this.root, LOCK_FILE)
  }

  read(): Promise<RuntimeState> {
    return readState(this.path)
  }

  update<T>(mutator: RuntimeStateMutator<T>): Promise<T> {
    const operation = this.tail.then(() => this.withFileLock(async () => {
      const state = await readState(this.path)
      const result = await mutator(state)
      state.revision += 1
      await atomicWrite(this.path, `${JSON.stringify(state)}\n`)
      return result
    }))
    this.tail = operation.catch(() => undefined)
    return operation
  }

  async ensureRun(input: RuntimeRunInput): Promise<RuntimeRun> {
    const id = input.kind === 'main'
      ? mainRunId(input.ticketId)
      : childRunId(input.ticketId, input.nodeId ?? '', input.round ?? 0, input.sessionId)
    return this.update((state) => {
      const existing = state.runs[id]
      if (existing) {
        existing.sessionId = input.sessionId
        existing.checkpoint.sessionId = input.sessionId
        if (!existing.owner && existing.phase === 'active') existing.phase = 'interrupted'
        existing.updatedAt = input.now
        return structuredClone(existing)
      }
      const run: RuntimeRun = {
        id,
        kind: input.kind,
        ticketId: input.ticketId,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.round ? { round: input.round } : {}),
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        sessionId: input.sessionId,
        phase: 'interrupted',
        checkpoint: { sessionId: input.sessionId, updatedAt: input.now },
        recovery: { attempts: 0 },
        createdAt: input.now,
        updatedAt: input.now,
      }
      state.runs[id] = run
      return structuredClone(run)
    })
  }

  async setRunPhase(
    runId: string,
    phase: RuntimeRun['phase'],
    now: number,
    detail?: { completed?: boolean; error?: string },
  ): Promise<RuntimeRun | undefined> {
    return this.update((state) => {
      const run = state.runs[runId]
      if (!run || run.phase === 'cancelled') return undefined
      run.phase = phase
      if (detail?.completed) run.completedAt = now
      if (detail?.error) {
        run.recovery.lastError = detail.error.slice(0, 1_000)
        run.recovery.lastErrorAt = now
      }
      run.updatedAt = now
      return structuredClone(run)
    })
  }

  async checkpoint(
    sessionId: string,
    patch: Partial<RuntimeCheckpoint>,
    now: number,
    options?: { recoveryStarted?: boolean },
  ): Promise<RuntimeRun[]> {
    return this.update((state) => {
      const matching = Object.values(state.runs).filter((run) => (
        run.sessionId === sessionId && run.phase !== 'completed' && run.phase !== 'cancelled'
      ))
      if (matching.length === 0) return []
      // 一个历史 main 会话可能关联多张旧票的 Run。turn/start 只能属于其中一个当前任务，
      // 不能把同 session 的所有历史 Run 一起标成 active；turn/end 则关闭所有仍打开的重复残留。
      const children = matching.filter((run) => run.kind === 'child')
      const mains = matching.filter((run) => run.kind === 'main')
      let selectedMains = mains
      if (mains.length > 1) {
        const latest = (runs: RuntimeRun[]) => [...runs].sort((a, b) => (
          b.updatedAt - a.updatedAt || (b.owner?.epoch ?? 0) - (a.owner?.epoch ?? 0) || b.createdAt - a.createdAt
        ))[0]
        if (patch.turnOpen === false) {
          const open = mains.filter((run) => run.phase === 'active' || run.checkpoint.turnOpen === true)
          selectedMains = open.length > 0 ? open : []
        } else {
          const recovering = mains.filter((run) => run.phase === 'recovering')
          const open = mains.filter((run) => run.phase === 'active' && run.checkpoint.turnOpen === true)
          const active = mains.filter((run) => run.phase === 'active')
          const chosen = latest(recovering.length > 0 ? recovering : open.length > 0 ? open : active.length > 0 ? active : mains)
          selectedMains = chosen ? [chosen] : []
        }
      }
      const targets = new Set<RuntimeRun>([...selectedMains, ...children])
      const changed: RuntimeRun[] = []
      for (const run of targets) {
        run.checkpoint = normalizeCheckpoint({ ...run.checkpoint, ...patch, sessionId, updatedAt: now }, sessionId, now)
        // A new turn/start is durable proof that the reserved continuation
        // actually reached the Agent. Re-arm future crash recovery only after
        // this proof arrives, never merely because delivery returned.
        if ((patch.lastEventType === 'turn/start' || options?.recoveryStarted === true) && run.recovery.attempts > 0) {
          run.recovery = { attempts: 0 }
        }
        if (patch.turnOpen === true) run.phase = run.phase === 'waiting_confirmation' ? run.phase : 'active'
        if (patch.turnOpen === false && run.phase === 'active') run.phase = 'interrupted'
        run.updatedAt = now
        changed.push(structuredClone(run))
      }
      return changed
    })
  }

  async claim(runId: string, instanceId: string, now: number, pid = process.pid): Promise<RuntimeRun | undefined> {
    return this.update((state) => {
      const run = state.runs[runId]
      if (!run || run.phase === 'completed' || run.phase === 'cancelled') return undefined
      const epoch = (run.owner?.epoch ?? 0) + 1
      run.owner = { instanceId, pid, epoch, leaseUntil: now + RUNTIME_OWNER_LEASE_MS }
      run.phase = 'active'
      run.updatedAt = now
      return structuredClone(run)
    })
  }

  async heartbeat(instanceId: string, now: number): Promise<number> {
    const operation = this.tail.then(() => this.withFileLock(async () => {
      const state = await readState(this.path)
      let count = 0
      let changed = false
      for (const run of Object.values(state.runs)) {
        if (run.owner?.instanceId !== instanceId) continue
        // 只给真正执行中 / 恢复中的 Run 续租。completed、interrupted、空闲的 active 残留
        // 都不应被 heartbeat 永久保活；没有变化时不重写整个 JSON 账本。
        if (run.phase !== 'active' && run.phase !== 'recovering') continue
        count += 1
        const leaseUntil = now + RUNTIME_OWNER_LEASE_MS
        if (run.owner.leaseUntil !== leaseUntil) {
          run.owner.leaseUntil = leaseUntil
          changed = true
        }
      }
      if (!changed) return count
      state.revision += 1
      await atomicWrite(this.path, `${JSON.stringify(state)}\n`)
      return count
    }))
    this.tail = operation.catch(() => undefined)
    return operation
  }

  async beginRecovery(
    runId: string,
    input: { instanceId: string; operationId: string; reason: NonNullable<RuntimeRun['recovery']['reason']>; now: number },
  ): Promise<{ claimed: boolean; run?: RuntimeRun; unresolved: RuntimeEffect[] }> {
    return this.update((state) => {
      const run = state.runs[runId]
      if (!run || ['completed', 'cancelled'].includes(run.phase)) {
        return { claimed: false, unresolved: [] }
      }
      const unresolved = Object.values(state.effects)
        .filter((effect) => effect.sessionId === run.sessionId && unresolvedEffect(effect))
        .map((effect) => structuredClone(effect))
      if (unresolved.length > 0) {
        run.phase = 'waiting_confirmation'
        run.updatedAt = input.now
        return { claimed: false, run: structuredClone(run), unresolved }
      }
      // Old builds reserved recovery by incrementing `attempts` and writing a
      // visible follow-up before settling. If such an open Run has no error
      // and no silent attempt marker, let it migrate exactly once to the new
      // content-free continuation. A crash after this reservation still
      // blocks automatic retry because `silentAttempts` is now 1.
      const legacyOpenAttempt = run.recovery.attempts >= 1
        && (run.recovery.silentAttempts ?? 0) === 0
        && run.checkpoint.turnOpen === true
        && !run.recovery.lastError
      if (run.recovery.attempts >= 1 && !legacyOpenAttempt) {
        run.phase = 'recovery_failed'
        run.updatedAt = input.now
        return { claimed: false, run: structuredClone(run), unresolved: [] }
      }
      const epoch = (run.owner?.epoch ?? 0) + 1
      run.owner = {
        instanceId: input.instanceId,
        pid: process.pid,
        epoch,
        leaseUntil: input.now + RUNTIME_OWNER_LEASE_MS,
      }
      run.phase = 'recovering'
      run.recovery = {
        ...run.recovery,
        attempts: run.recovery.attempts + 1,
        silentAttempts: (run.recovery.silentAttempts ?? 0) + 1,
        reason: input.reason,
        requestedAt: input.now,
        operationId: input.operationId,
        deliveryStartedAt: input.now,
      }
      run.updatedAt = input.now
      return { claimed: true, run: structuredClone(run), unresolved: [] }
    })
  }

  /**
   * Record a failure that happened before any continuation was handed to DSH.
   * It is retryable and does not consume the one-shot delivery reservation.
   */
  async recordPreflightFailure(runId: string, error: string, now: number): Promise<RuntimeRun | undefined> {
    return this.update((state) => {
      const run = state.runs[runId]
      if (!run || ['completed', 'cancelled'].includes(run.phase)) return undefined
      run.phase = 'preflight_failed'
      run.recovery = {
        ...run.recovery,
        preflightFailures: (run.recovery.preflightFailures ?? 0) + 1,
        lastPreflightError: error.slice(0, 1_000),
        lastPreflightAt: now,
      }
      delete run.recovery.lastError
      delete run.recovery.lastErrorAt
      delete run.recovery.deliveryStartedAt
      delete run.owner
      run.updatedAt = now
      return structuredClone(run)
    })
  }

  /**
   * One-time migration for old `recovery_failed` rows whose stored message
   * proves the failure happened in preflight. Genuine unknown-delivery rows do
   * not match and remain permanently latched.
   */
  async rearmLegacyPreflightRecovery(runId: string, now: number): Promise<RuntimeRun | undefined> {
    return this.update((state) => {
      const run = state.runs[runId]
      if (!run || run.phase !== 'recovery_failed' || !isPreflightRecoveryError(run.recovery.lastError)) {
        return run ? structuredClone(run) : undefined
      }
      const lastError = run.recovery.lastError
      const lastErrorAt = run.recovery.lastErrorAt ?? now
      run.phase = 'preflight_failed'
      run.recovery = {
        ...run.recovery,
        attempts: 0,
        silentAttempts: 0,
        preflightFailures: (run.recovery.preflightFailures ?? 0) + 1,
        lastPreflightError: lastError,
        lastPreflightAt: lastErrorAt,
      }
      delete run.recovery.lastError
      delete run.recovery.lastErrorAt
      delete run.recovery.operationId
      delete run.recovery.deliveryStartedAt
      delete run.owner
      run.updatedAt = now
      return structuredClone(run)
    })
  }

  async recoverySettled(
    runId: string,
    input: { ok: boolean; error?: string; now: number; pendingConfirmation?: boolean },
  ): Promise<RuntimeRun | undefined> {
    return this.update((state) => {
      const run = state.runs[runId]
      if (!run) return undefined
      run.phase = input.pendingConfirmation
        ? 'waiting_confirmation'
        : input.ok
          ? 'active'
          : 'recovery_failed'
      if (input.error) {
        run.recovery.lastError = input.error.slice(0, 1_000)
        run.recovery.lastErrorAt = input.now
      }
      run.updatedAt = input.now
      return structuredClone(run)
    })
  }

  async startEffect(input: {
    sessionId: string
    callId: string
    intent: RuntimeEffectIntent
    now: number
    runId?: string
    ticketId?: string
  }): Promise<RuntimeEffect> {
    const id = `${input.sessionId}:${input.callId}`
    return this.update((state) => {
      const existing = state.effects[id]
      if (existing) return structuredClone(existing)
      const effect: RuntimeEffect = {
        id,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.ticketId ? { ticketId: input.ticketId } : {}),
        sessionId: input.sessionId,
        callId: input.callId,
        state: 'started',
        intent: input.intent,
        startedAt: input.now,
        updatedAt: input.now,
      }
      state.effects[id] = effect
      return structuredClone(effect)
    })
  }

  async finishEffect(
    id: string,
    input: {
      state: Exclude<RuntimeEffectState, 'started'>
      result?: RuntimeEffectResult
      confirmation?: RuntimeEffect['confirmation']
      now: number
    },
  ): Promise<RuntimeEffect | undefined> {
    return this.update((state) => {
      const effect = state.effects[id]
      if (!effect || effect.state === 'reconciled') return effect ? structuredClone(effect) : undefined
      effect.state = input.state
      if (input.result) effect.result = input.result
      if (input.confirmation) effect.confirmation = input.confirmation
      effect.updatedAt = input.now
      if (input.state === 'committed' || input.state === 'reconciled') effect.settledAt = input.now
      return structuredClone(effect)
    })
  }

  async updateEffect(
    id: string,
    mutator: (effect: RuntimeEffect) => void,
    now: number,
  ): Promise<RuntimeEffect | undefined> {
    return this.update((state) => {
      const effect = state.effects[id]
      if (!effect) return undefined
      mutator(effect)
      effect.updatedAt = now
      if (effect.state === 'committed' || effect.state === 'reconciled') effect.settledAt ??= now
      return structuredClone(effect)
    })
  }

  async confirmEffect(
    id: string,
    input: { outcome: 'executed' | 'not_executed'; evidence: string; decidedBy?: EffectDecidedBy; verifier?: string; now: number },
  ): Promise<RuntimeEffect | undefined> {
    return (await this.settleEffect(id, input)).effect
  }

  /**
   * #35：结清一条 unknown effect。对已结清且结论一致的记录幂等返回 `alreadySettled`，
   * 不改写证据、不再写第二条活动；结论不一致或状态不是 unknown 时返回 undefined。
   */
  async settleEffect(
    id: string,
    input: { outcome: 'executed' | 'not_executed'; evidence: string; decidedBy?: EffectDecidedBy; verifier?: string; now: number },
  ): Promise<{ effect?: RuntimeEffect; alreadySettled: boolean }> {
    return this.update((state) => {
      const effect = state.effects[id]
      if (!effect) return { alreadySettled: false }
      if (effect.state !== 'unknown') {
        const same = effect.state === 'reconciled'
          && effect.confirmation?.outcome === input.outcome
          && (input.decidedBy === undefined || effect.confirmation.decidedBy === input.decidedBy)
        return same ? { effect: structuredClone(effect), alreadySettled: true } : { alreadySettled: false }
      }
      effect.state = 'reconciled'
      effect.confirmation = {
        outcome: input.outcome,
        evidence: input.evidence,
        confirmedAt: input.now,
        ...(input.decidedBy ? { decidedBy: input.decidedBy } : {}),
        ...(input.verifier ? { verifier: input.verifier } : {}),
      }
      delete effect.delegation
      effect.updatedAt = input.now
      effect.settledAt = input.now
      const run = effect.runId ? state.runs[effect.runId] : undefined
      if (run?.phase === 'waiting_confirmation') {
        const remaining = Object.values(state.effects).some((candidate) =>
          candidate.runId === run.id
          && candidate.id !== effect.id
          && unresolvedEffect(candidate))
        if (!remaining) run.phase = 'interrupted'
        run.updatedAt = input.now
      }
      return { effect: structuredClone(effect), alreadySettled: false }
    })
  }

  /** #35：记录宿主已把哪些 unknown effect 交给任务 main 会话核实。 */
  async delegateEffects(
    effectIds: readonly string[],
    delegation: EffectDelegation,
    now: number,
  ): Promise<RuntimeEffect[]> {
    return this.update((state) => {
      const delegated: RuntimeEffect[] = []
      for (const id of effectIds) {
        const effect = state.effects[id]
        if (!effect || !unresolvedEffect(effect)) continue
        effect.delegation = structuredClone(delegation)
        effect.updatedAt = now
        delegated.push(structuredClone(effect))
      }
      return delegated
    })
  }

  /**
   * #35：把已有委派记录标成 failed（投递耗尽转用户兜底）。没有委派记录的 effect 不动；
   * attempts / signature 保留，下一波次 decision 仍是 exhausted，不会重新开始投递。
   */
  async failEffectDelegations(effectIds: readonly string[], now: number): Promise<void> {
    await this.update((state) => {
      for (const id of effectIds) {
        const effect = state.effects[id]
        if (!effect?.delegation) continue
        effect.delegation.failed = true
        effect.updatedAt = now
      }
    })
  }

  async completeByTicket(ticketId: string, now: number): Promise<void> {
    await this.update((state) => {
      for (const run of Object.values(state.runs)) {
        if (run.ticketId !== ticketId || run.phase === 'cancelled') continue
        run.phase = 'completed'
        run.completedAt = now
        run.updatedAt = now
      }
    })
  }

  /** Drop only old terminal data. Open/recoverable state is retained indefinitely. */
  async prune(now: number): Promise<void> {
    const current = await this.read()
    const hasExpired = Object.values(current.effects).some((effect) => (
      (effect.state === 'committed' || effect.state === 'reconciled')
      && effect.settledAt !== undefined && now - effect.settledAt > RETENTION_MS
    )) || Object.values(current.runs).some((run) => (
      (run.phase === 'completed' || run.phase === 'cancelled')
      && run.completedAt !== undefined && now - run.completedAt > RETENTION_MS
    ))
    if (!hasExpired) return
    await this.update((state) => {
      const oldEffects = Object.values(state.effects)
        .filter((effect) => (effect.state === 'committed' || effect.state === 'reconciled')
          && effect.settledAt !== undefined && now - effect.settledAt > RETENTION_MS)
        .sort((a, b) => (b.settledAt ?? 0) - (a.settledAt ?? 0))
      for (const effect of oldEffects) delete state.effects[effect.id]
      for (const run of Object.values(state.runs)) {
        if ((run.phase === 'completed' || run.phase === 'cancelled')
          && run.completedAt !== undefined && now - run.completedAt > RETENTION_MS) {
          delete state.runs[run.id]
        }
      }
    })
  }

  private async withFileLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const deadline = Date.now() + LOCK_WAIT_MS
    let acquired = false
    while (!acquired) {
      try {
        const handle = await open(this.lockPath, 'wx', 0o600)
        await handle.writeFile(`${process.pid}:${Date.now()}\n`, 'utf8')
        await handle.close()
        acquired = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const stale = await stat(this.lockPath)
          .then((value) => Date.now() - value.mtimeMs > LOCK_STALE_MS)
          .catch(() => false)
        if (stale) {
          await rm(this.lockPath, { force: true }).catch(() => undefined)
          continue
        }
        if (Date.now() >= deadline) throw new Error('工作台运行状态锁等待超时。')
        await wait(25)
      }
    }
    try {
      return await operation()
    } finally {
      await rm(this.lockPath, { force: true }).catch(() => undefined)
    }
  }
}

export function runtimeStorePath(root: string): string {
  return join(root, 'runtime', STATE_FILE)
}
