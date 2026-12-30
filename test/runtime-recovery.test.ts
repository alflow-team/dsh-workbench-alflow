import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildRecoveryControl, recoverRuns } from '../src/runtime/recovery'
import { RuntimeStore } from '../src/runtime/store'
import type { RuntimeRun } from '../src/runtime/types'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

async function store(): Promise<RuntimeStore> {
  const dir = await mkdtemp(join(tmpdir(), 'alflow-runtime-recovery-'))
  roots.push(dir)
  return new RuntimeStore(dir)
}

describe('Run recovery', () => {
  it('reattaches a live Agent without sending any continuation', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'child', ticketId: 't1', nodeId: 'dev', round: 1, sessionId: 'child-1', now: 1 })
    let resumed = 0
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: (id) => id === 'child-1' ? { status: 'running' } : undefined,
      resumeChild: async () => { resumed += 1 },
      resumeMain: async () => { resumed += 1 },
      autoRecovery: true,
      now: () => 100,
    })
    expect(result.attached).toEqual([run.id])
    expect(resumed).toBe(0)
    expect((await state.read()).runs[run.id]).toMatchObject({
      phase: 'active',
      owner: { instanceId: 'plugin-b', epoch: 1 },
    })
  })

  it('auto-reconciles deterministic commit evidence but does not claim an idle live main with no open turn', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-live', now: 1 })
    const effect = await state.startEffect({
      sessionId: 'main-live',
      callId: 'failed-commit',
      runId: run.id,
      ticketId: 't1',
      now: 2,
      intent: {
        kind: 'commit',
        toolName: 'bash',
        cwd: '/repo',
        summary: 'git status && git commit',
        argumentsHash: 'x',
        headBefore: 'aaaa',
      },
    })
    await state.finishEffect(effect.id, { state: 'unknown', now: 3 })
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: (id) => id === 'main-live' ? { status: 'idle' } : undefined,
      resumeChild: async () => { throw new Error('must not resume child') },
      resumeMain: async () => { throw new Error('must not resume live main') },
      probe: {
        inspectGit: async () => ({ head: 'aaaa', branch: 'main' }),
      },
      autoRecovery: true,
      now: () => 100,
    })
    expect(result.attached).toEqual([])
    expect(result.skipped).toContain(run.id)
    expect((await state.read()).effects[effect.id]).toMatchObject({
      state: 'reconciled',
      confirmation: { outcome: 'not_executed' },
    })
    expect((await state.read()).runs[run.id]).toMatchObject({ phase: 'interrupted' })
  })

  it('downgrades a stale active main with an idle live Agent to interrupted instead of renewing it forever', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-live', now: 1 })
    await state.claim(run.id, 'old-plugin', 2, 99)
    await state.checkpoint('main-live', { turnOpen: false, lastEventType: 'turn/end' }, 3)
    // Re-claim after turn/end to reproduce the legacy persisted active + turnOpen=false state.
    await state.claim(run.id, 'old-plugin', 4, 99)
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: (id) => id === 'main-live' ? { status: 'idle' } : undefined,
      resumeMain: async () => { throw new Error('idle closed turn must not be resumed') },
      shouldResumeMain: async (candidate) => candidate.checkpoint.turnOpen === true,
      autoRecovery: true,
      now: () => 100,
    })
    expect(result.skipped).toContain(run.id)
    expect(result.attached).toEqual([])
    expect((await state.read()).runs[run.id]).toMatchObject({ phase: 'interrupted' })
  })

  it('clears historical recovery_failed rows once the same session is live', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'child', ticketId: 't1', nodeId: 'qa', round: 1, sessionId: 'child-live', now: 1 })
    await state.recoverySettled(run.id, { ok: false, error: 'stored session was corrupt', now: 2 })
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: (id) => id === 'child-live' ? { status: 'running' } : undefined,
      resumeChild: async () => { throw new Error('must not send a continuation') },
      resumeMain: async () => { throw new Error('must not send a continuation') },
      autoRecovery: true,
      now: () => 100,
    })
    expect(result.skipped).toContain(run.id)
    expect((await state.read()).runs[run.id]?.phase).toBe('cancelled')
  })

  it('recovers the original child session directly and does not wake its parent', async () => {
    const state = await store()
    const parent = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const child = await state.ensureRun({
      kind: 'child', ticketId: 't1', nodeId: 'dev', round: 2,
      parentRunId: parent.id, sessionId: 'child-1', now: 2,
    })
    const calls: string[] = []
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resumeChild: async (run, control) => {
        calls.push(`child:${run.sessionId}:${control.source}`)
      },
      resumeMain: async (run) => { calls.push(`main:${run.sessionId}`) },
      shouldResumeMain: async () => true,
      autoRecovery: true,
      now: () => 100,
    })
    expect(calls).toEqual(['child:child-1:alflow-recovery'])
    expect(result.resumed).toEqual([child.id])
    expect(result.skipped).toContain(parent.id)
  })

  it('limits large-session recovery per wave and defers the rest without resending user messages', async () => {
    const state = await store()
    const first = await state.ensureRun({ kind: 'child', ticketId: 't1', nodeId: 'dev', round: 1, sessionId: 'child-1', now: 1 })
    const second = await state.ensureRun({ kind: 'child', ticketId: 't2', nodeId: 'dev', round: 1, sessionId: 'child-2', now: 2 })
    const delivered: string[] = []
    const deps = {
      store: state,
      instanceId: 'plugin-b',
      getAgent: (sessionId: string) => delivered.includes(sessionId) ? { status: 'running' } : undefined,
      prepareChild: async (run: RuntimeRun) => ({
        deliver: async () => { delivered.push(run.sessionId) },
      }),
      autoRecovery: true,
      maxResume: 1,
      now: () => 100,
    }
    const firstWave = await recoverRuns(deps)
    expect(firstWave.resumed).toHaveLength(1)
    expect(firstWave.deferred).toHaveLength(1)
    expect(delivered).toHaveLength(1)
    const secondWave = await recoverRuns({ ...deps, now: () => 200 })
    expect(secondWave.resumed).toHaveLength(1)
    expect(secondWave.deferred).toEqual([])
    expect(new Set(delivered)).toEqual(new Set([first.sessionId, second.sessionId]))
  })

  it('holds an ambiguous deploy before touching either Agent', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await state.startEffect({
      sessionId: 'main-1', callId: 'deploy-1', runId: run.id, ticketId: 't1', now: 2,
      intent: { kind: 'deploy', toolName: 'bash', cwd: '/repo', summary: 'kubectl apply', argumentsHash: 'x' },
    })
    await state.finishEffect(effect.id, { state: 'unknown', now: 3 })
    let resumed = 0
    let pending: string[] = []
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resumeChild: async () => { resumed += 1 },
      resumeMain: async () => { resumed += 1 },
      onWaitingConfirmation: async (_run, effects) => { pending = effects.map((item) => item.id) },
      probe: {
        inspectGit: async () => ({ head: 'same', branch: 'main' }),
        readRemoteHead: async () => undefined,
      },
      autoRecovery: true,
      now: () => 100,
    })
    expect(resumed).toBe(0)
    expect(result.waitingConfirmation).toEqual([run.id])
    expect(pending).toEqual([effect.id])
    expect((await state.read()).runs[run.id]?.phase).toBe('waiting_confirmation')
  })

  it('auto-reconciles a proven commit and then resumes the same main session', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await state.startEffect({
      sessionId: 'main-1', callId: 'commit-1', runId: run.id, ticketId: 't1', now: 2,
      intent: {
        kind: 'commit', toolName: 'bash', cwd: '/repo', summary: 'git commit',
        argumentsHash: 'x', headBefore: 'aaaa',
      },
    })
    await state.finishEffect(effect.id, { state: 'unknown', now: 3 })
    const controls: string[] = []
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resumeChild: async () => undefined,
      resumeMain: async (_run, control) => { controls.push(control.text) },
      probe: { inspectGit: async () => ({ head: 'bbbb', branch: 'main' }) },
      autoRecovery: true,
      now: () => 100,
    })
    expect(result.resumed).toEqual([run.id])
    expect(controls[0]).toContain('commit: executed')
    expect(controls[0]).not.toContain('用户原任务')
    expect((await state.read()).effects[effect.id]?.state).toBe('reconciled')
  })

  it('auto-reconciles a proven no-op commit before skipping an ineligible main resume', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await state.startEffect({
      sessionId: 'main-1', callId: 'commit-1', runId: run.id, ticketId: 't1', now: 2,
      intent: {
        kind: 'commit', toolName: 'bash', cwd: '/repo', summary: 'git commit',
        argumentsHash: 'x', headBefore: 'aaaa',
      },
    })
    await state.finishEffect(effect.id, { state: 'unknown', now: 3 })
    await state.setRunPhase(run.id, 'waiting_confirmation', 4)

    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resumeChild: async () => undefined,
      resumeMain: async () => { throw new Error('ineligible main must not resume') },
      shouldResumeMain: async () => false,
      probe: { inspectGit: async () => ({ head: 'aaaa', branch: 'main' }) },
      autoRecovery: true,
      now: () => 100,
    })

    expect(result.skipped).toContain(run.id)
    expect(result.resumed).toEqual([])
    expect((await state.read()).effects[effect.id]).toMatchObject({
      state: 'reconciled',
      confirmation: { outcome: 'not_executed' },
    })
    expect((await state.read()).runs[run.id]?.phase).toBe('interrupted')
  })

  it('does not wake a parent with a visible message when its child cannot resume silently', async () => {
    const state = await store()
    const parent = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const child = await state.ensureRun({
      kind: 'child', ticketId: 't1', nodeId: 'dev', round: 1,
      parentRunId: parent.id, sessionId: 'child-1', now: 2,
    })
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resumeChild: async () => { throw new Error('subagent/not-resumable') },
      resumeMain: async () => {
        throw new Error('the parent must stay parked when the child failed')
      },
      autoRecovery: true,
      now: () => 100,
    })
    expect(result.failed).toMatchObject([{ runId: child.id }])
    expect(result.resumed).toEqual([])
    expect(result.skipped).toContain(parent.id)
  })

  it('never repeats a recovery operation whose first delivery outcome is unknown', async () => {
    const state = await store()
    const run = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    let attempts = 0
    const deps = {
      store: state,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resumeChild: async () => undefined,
      resumeMain: async () => {
        attempts += 1
        throw new Error('RPC response lost after handover')
      },
      autoRecovery: true,
      now: () => 100,
    }
    await recoverRuns(deps)
    await recoverRuns({ ...deps, now: () => 200 })
    expect(attempts).toBe(1)
    expect((await state.read()).runs[run.id]?.phase).toBe('recovery_failed')
  })

  it('does not consume a delivery attempt when session preflight fails, then recovers after repair', async () => {
    const state = await store()
    const parent = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const child = await state.ensureRun({
      kind: 'child', ticketId: 't1', nodeId: 'qa', round: 2,
      parentRunId: parent.id, sessionId: 'child-1', now: 2,
    })
    let repaired = false
    let deliveries = 0
    let mainPrepared = 0
    const preflightFailures: string[] = []
    const deps = {
      store: state,
      instanceId: 'plugin-b',
      getAgent: (id: string) => id === parent.sessionId ? { status: 'idle' } : undefined,
      prepareChild: async () => {
        if (!repaired) throw new Error('SessionFormatError: tool/ptc-dispatch-start is outside an open turn')
        return { deliver: async () => { deliveries += 1 } }
      },
      prepareMain: async () => {
        mainPrepared += 1
        return { deliver: async () => undefined }
      },
      shouldResumeMain: async () => true,
      onPreflightFailed: async (_run: RuntimeRun, error: string) => { preflightFailures.push(error) },
      autoRecovery: true,
      now: () => 100,
    }
    const first = await recoverRuns(deps)
    expect(first.preflightFailed).toMatchObject([{ runId: child.id, error: expect.stringContaining('SessionFormatError') }])
    expect(preflightFailures).toHaveLength(1)
    expect(deliveries).toBe(0)
    expect(mainPrepared).toBe(0)
    expect((await state.read()).runs[child.id]).toMatchObject({
      phase: 'preflight_failed',
      recovery: { attempts: 0, preflightFailures: 1 },
    })

    repaired = true
    const second = await recoverRuns({ ...deps, now: () => 200 })
    expect(second.resumed).toContain(child.id)
    expect(deliveries).toBe(1)
    expect(mainPrepared).toBe(0)
    expect((await state.read()).runs[child.id]).toMatchObject({
      phase: 'active',
      recovery: { attempts: 1, deliveryStartedAt: 200 },
    })
  })

  it('migrates an old preflight recovery_failed row and resumes the original child after repair', async () => {
    const state = await store()
    const parent = await state.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const child = await state.ensureRun({
      kind: 'child', ticketId: 't1', nodeId: 'qa', round: 2,
      parentRunId: parent.id, sessionId: 'child-1', now: 2,
    })
    await state.beginRecovery(child.id, { instanceId: 'old', operationId: 'old-op', reason: 'restart', now: 10 })
    await state.recoverySettled(child.id, {
      ok: false,
      error: '无法先加载子代理树 root session-main：stored session is corrupt: outside an open turn',
      now: 20,
    })
    let deliveries = 0
    const result = await recoverRuns({
      store: state,
      instanceId: 'plugin-new',
      getAgent: (id) => id === parent.sessionId ? { status: 'idle' } : undefined,
      prepareChild: async () => ({ deliver: async () => { deliveries += 1 } }),
      prepareMain: async () => ({ deliver: async () => undefined }),
      autoRecovery: true,
      now: () => 100,
    })
    expect(result.resumed).toContain(child.id)
    expect(deliveries).toBe(1)
    expect((await state.read()).runs[child.id]).toMatchObject({
      phase: 'active',
      recovery: { attempts: 1, preflightFailures: 1, lastPreflightError: expect.stringContaining('stored session is corrupt') },
    })
  })

  it('builds a host control envelope instead of resending the original task', () => {
    const run = {
      id: 'main:t1',
      kind: 'main',
      ticketId: 't1',
      sessionId: 'main-1',
      phase: 'recovering',
      checkpoint: { sessionId: 'main-1', turn: 3, step: 2, lastEventType: 'tool/result', updatedAt: 1 },
      recovery: { attempts: 1, operationId: 'op-1' },
      createdAt: 1,
      updatedAt: 2,
    } satisfies RuntimeRun
    const control = buildRecoveryControl(run, [])
    expect(control).toMatchObject({ operationId: 'op-1', runId: run.id, source: 'alflow-recovery' })
    expect(control.text).toContain('不是用户发来的新消息')
    expect(control.text).toContain('不要再次创建同轮子任务')
  })
})
