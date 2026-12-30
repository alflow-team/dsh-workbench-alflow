import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RuntimeStore, runtimeStorePath } from '../src/runtime/store'
import { mainRunId } from '../src/runtime/types'
import { syncRuntimeRuns } from '../src/runtime/tickets'

const roots: string[] = []
async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'alflow-runtime-store-'))
  roots.push(value)
  return value
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

describe('RuntimeStore', () => {
  it('persists a Run across plugin instances and monotonically fences owners', async () => {
    const dir = await root()
    const first = new RuntimeStore(dir)
    const run = await first.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 's1', now: 100 })
    expect(run).toMatchObject({ id: mainRunId('t1'), phase: 'interrupted', recovery: { attempts: 0 } })

    const claimed = await first.claim(run.id, 'instance-a', 200, 10)
    expect(claimed?.owner).toMatchObject({ instanceId: 'instance-a', pid: 10, epoch: 1 })
    await first.checkpoint('s1', { seq: 8, turn: 2, step: 1, turnOpen: true, lastEventType: 'step/start' }, 201)

    const second = new RuntimeStore(dir)
    const loaded = (await second.read()).runs[run.id]
    expect(loaded?.checkpoint).toMatchObject({ seq: 8, turn: 2, step: 1, turnOpen: true })
    expect(loaded?.phase).toBe('active')
    const reclaimed = await second.claim(run.id, 'instance-b', 300, 20)
    expect(reclaimed?.owner).toMatchObject({ instanceId: 'instance-b', epoch: 2 })
  })

  it('keeps an unknown effect blocking until explicit confirmation releases the Run', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 's1', now: 100 })
    await store.setRunPhase(run.id, 'waiting_confirmation', 110)
    const effect = await store.startEffect({
      sessionId: 's1',
      callId: 'c1',
      runId: run.id,
      ticketId: 't1',
      now: 120,
      intent: {
        kind: 'deploy',
        toolName: 'bash',
        summary: 'kubectl apply -f deploy.yml',
        argumentsHash: 'hash',
      },
    })
    await store.finishEffect(effect.id, { state: 'unknown', now: 130, result: { detail: '进程消失' } })
    expect((await store.read()).runs[run.id]?.phase).toBe('waiting_confirmation')

    await store.confirmEffect(effect.id, { outcome: 'executed', evidence: '集群页面显示新版本', now: 140 })
    const state = await store.read()
    expect(state.effects[effect.id]).toMatchObject({
      state: 'reconciled',
      confirmation: { outcome: 'executed', evidence: '集群页面显示新版本' },
    })
    expect(state.runs[run.id]?.phase).toBe('interrupted')
  })

  it('re-arms crash recovery only after a new turn/start proves delivery', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 's1', now: 100 })
    await store.checkpoint('s1', { turnOpen: true, lastEventType: 'step/start' }, 110)
    const reserved = await store.beginRecovery(run.id, {
      instanceId: 'plugin-a',
      operationId: 'op-1',
      reason: 'restart',
      now: 120,
    })
    expect(reserved.claimed).toBe(true)
    expect(reserved.run?.recovery).toMatchObject({ attempts: 1, silentAttempts: 1 })
    await store.recoverySettled(run.id, { ok: true, now: 130 })
    expect((await store.read()).runs[run.id]?.recovery.attempts).toBe(1)

    await store.checkpoint('s1', { lastEventType: 'turn/start', turnOpen: true }, 140)
    expect((await store.read()).runs[run.id]?.recovery).toEqual({ attempts: 0 })
  })

  it('keeps preflight failures retryable and reserves the one-shot attempt only at delivery', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const run = await store.ensureRun({ kind: 'child', ticketId: 't1', nodeId: 'qa', round: 1, sessionId: 'child-1', now: 100 })
    await store.recordPreflightFailure(run.id, 'SessionFormatError: outside an open turn', 120)
    expect((await store.read()).runs[run.id]).toMatchObject({
      phase: 'preflight_failed',
      recovery: {
        attempts: 0,
        preflightFailures: 1,
        lastPreflightError: expect.stringContaining('SessionFormatError'),
      },
    })
    expect((await store.read()).runs[run.id]?.recovery.deliveryStartedAt).toBeUndefined()

    const reserved = await store.beginRecovery(run.id, {
      instanceId: 'plugin-a',
      operationId: 'op-1',
      reason: 'restart',
      now: 140,
    })
    expect(reserved.claimed).toBe(true)
    expect(reserved.run?.recovery).toMatchObject({ attempts: 1, deliveryStartedAt: 140 })
  })

  it('re-arms only legacy failures that prove delivery never started', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const preflight = await store.ensureRun({ kind: 'child', ticketId: 't1', nodeId: 'qa', sessionId: 'child-1', now: 100 })
    await store.beginRecovery(preflight.id, { instanceId: 'old', operationId: 'op-1', reason: 'restart', now: 110 })
    await store.recoverySettled(preflight.id, {
      ok: false,
      error: '无法先加载子代理树 root session-main：stored log is corrupt: outside an open turn',
      now: 120,
    })
    const migrated = await store.rearmLegacyPreflightRecovery(preflight.id, 130)
    expect(migrated).toMatchObject({
      phase: 'preflight_failed',
      recovery: { attempts: 0, silentAttempts: 0, lastPreflightError: expect.stringContaining('stored log is corrupt') },
    })

    const unknown = await store.ensureRun({ kind: 'child', ticketId: 't2', nodeId: 'qa', sessionId: 'child-2', now: 100 })
    await store.beginRecovery(unknown.id, { instanceId: 'old', operationId: 'op-2', reason: 'restart', now: 110 })
    await store.recoverySettled(unknown.id, { ok: false, error: 'RPC response lost after handover', now: 120 })
    expect((await store.rearmLegacyPreflightRecovery(unknown.id, 130))?.phase).toBe('recovery_failed')
  })

  it('closes an old child Run when the ticket has already moved to a newer round', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const parent = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 100 })
    const old = await store.ensureRun({
      kind: 'child', ticketId: 't1', nodeId: 'qa', round: 1,
      parentRunId: parent.id, sessionId: 'child-old', now: 110,
    })
    await syncRuntimeRuns({
      store,
      now: 200,
      tickets: [{
        id: 't1', status: 'qa', sessionId: 'main-1', archived: false,
        nodeSessions: { qa: { sessionId: 'child-new', round: 2 } },
      }],
    })
    expect((await store.read()).runs[old.id]).toMatchObject({ phase: 'completed', completedAt: 200 })
    expect((await store.read()).runs['child:t1:qa:2:child-new']).toMatchObject({ phase: 'interrupted' })
  })

  it('heartbeat only renews active/recovering Runs and does not rewrite the ledger when nothing is running', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const active = await store.ensureRun({ kind: 'main', ticketId: 't-active', sessionId: 's-active', now: 100 })
    const closed = await store.ensureRun({ kind: 'main', ticketId: 't-closed', sessionId: 's-closed', now: 100 })
    await store.claim(active.id, 'plugin-a', 200, 10)
    await store.checkpoint('s-active', { turnOpen: true, lastEventType: 'step/start' }, 201)
    await store.claim(closed.id, 'plugin-a', 200, 10)
    await store.checkpoint('s-closed', { turnOpen: false, lastEventType: 'turn/end' }, 201)
    const before = await store.read()
    const closedLease = before.runs[closed.id]!.owner!.leaseUntil

    expect(await store.heartbeat('plugin-a', 1_000)).toBe(1)
    const after = await store.read()
    expect(after.runs[active.id]!.owner!.leaseUntil).toBeGreaterThan(closedLease)
    expect(after.runs[closed.id]!.owner!.leaseUntil).toBe(closedLease)
    expect(after.revision).toBe(before.revision + 1)

    // No active/recovering Run owned by this instance: return 0 without an atomic rewrite.
    await store.setRunPhase(active.id, 'completed', 1_001, { completed: true })
    const revisionBeforeIdle = (await store.read()).revision
    expect(await store.heartbeat('plugin-a', 1_010)).toBe(0)
    expect((await store.read()).revision).toBe(revisionBeforeIdle)
  })

  it('keeps only the current main Run active when several legacy Runs share one session', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const old = await store.ensureRun({ kind: 'main', ticketId: 't-old', sessionId: 'shared', now: 100 })
    const current = await store.ensureRun({ kind: 'main', ticketId: 't-new', sessionId: 'shared', now: 200 })
    await store.claim(old.id, 'old-plugin', 210, 10)
    await store.claim(current.id, 'old-plugin', 220, 10)

    await store.checkpoint('shared', { turnOpen: true, lastEventType: 'step/start', turn: 2 }, 300)
    let state = await store.read()
    expect(state.runs[current.id]).toMatchObject({ phase: 'active', checkpoint: { turnOpen: true, turn: 2 } })
    expect(state.runs[old.id]!.checkpoint.turn).not.toBe(2)

    await store.checkpoint('shared', { turnOpen: false, lastEventType: 'turn/end', turn: 2 }, 400)
    state = await store.read()
    expect(state.runs[current.id]).toMatchObject({ phase: 'interrupted', checkpoint: { turnOpen: false } })
  })

  it('prune is a no-op without expired terminal data and removes only terminal records past retention', async () => {
    const dir = await root()
    const store = new RuntimeStore(dir)
    const dayMs = 24 * 60 * 60_000
    const old = await store.ensureRun({ kind: 'child', ticketId: 't-old', nodeId: 'dev', round: 1, sessionId: 'child-old', now: 1 })
    const recent = await store.ensureRun({ kind: 'child', ticketId: 't-recent', nodeId: 'dev', round: 1, sessionId: 'child-recent', now: 2 })
    await store.setRunPhase(old.id, 'completed', 10, { completed: true })
    await store.setRunPhase(recent.id, 'completed', 10 + 20 * dayMs, { completed: true })
    const before = (await store.read()).revision
    await store.prune(20 + dayMs)
    expect((await store.read()).revision).toBe(before)
    await store.prune(10 + 30 * dayMs + 1)
    const pruned = await store.read()
    expect(pruned.runs[old.id]).toBeUndefined()
    expect(pruned.runs[recent.id]).toBeDefined()
    expect(pruned.revision).toBe(before + 1)
  })

  it('fails closed when the durable state file is corrupt', async () => {
    const dir = await root()
    const path = runtimeStorePath(dir)
    await import('node:fs/promises').then(({ mkdir }) => mkdir(join(dir, 'runtime'), { recursive: true }))
    await writeFile(path, '{"version":1,"runs":', 'utf8')
    await expect(new RuntimeStore(dir).read()).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('{"version":1,"runs":')
  })
})
