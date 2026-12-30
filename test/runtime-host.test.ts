import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createHostRuntimeRecovery } from '../src/host/runtime-recovery'
import type { WorkbenchService } from '../src/domain/service'
import { RuntimeStore, runtimeStorePath } from '../src/runtime/store'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

async function fixture(input: { candidate: boolean; live?: boolean; child?: boolean; preflightRetryMs?: number }) {
  const root = await mkdtemp(join(tmpdir(), 'alflow-runtime-host-'))
  roots.push(root)
  const store = new RuntimeStore(root)
  const ticket = {
    id: 't1',
    projectId: 'p1',
    number: 1,
    title: '原始用户任务：这个文本不能被重发',
    description: '',
    status: 'dev',
    priority: 'medium',
    workflowId: 'flow',
    workflowSteps: [{ id: 'dev', title: '开发' }],
    workflowEdges: [],
    labels: [],
    sessionId: 'main-1',
    nodeSessions: {},
    version: 0,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const notifications: string[] = []
  const nodeRuns: Array<[string, string, string]> = []
  const recoveryInterruptions: Array<{ ticketId: string; nodeId: string; reason: string }> = []
  const resolveGate = { fail: false }
  const service = {
    async read() { return { revision: 1, state: { tickets: [ticket] } } },
    async listStartupRecoveryCandidates() {
      return input.candidate
        ? [{ ticketId: ticket.id, sessionId: ticket.sessionId }]
        : []
    },
    async notifyResumeBlocked(_ticketId: string, _nodeId: string, message: string) {
      notifications.push(message)
    },
    async markNodeRunning(ticketId: string, nodeId: string, sessionId: string) {
      nodeRuns.push([ticketId, nodeId, sessionId])
      return ticket
    },
    async markNodeRecoveryInterrupted(ticketId: string, nodeId: string, value: { reason: string }) {
      recoveryInterruptions.push({ ticketId, nodeId, reason: value.reason })
      return { marked: true, round: 1 }
    },
  } as unknown as WorkbenchService
  const messages: Array<{ kind: string; contentCount: number }> = []
  const childDeliveries: Array<{ childSessionId: string; contentCount: number; kind: string; delivery: string }> = []
  const publicSubagentPrompts: unknown[] = []
  const agent = {
    id: 'main-1',
    status: 'idle' as const,
    steer() {},
    followup(message: { source: { kind: string }; content: unknown[] }) {
      messages.push({ kind: message.source.kind, contentCount: message.content.length })
    },
  }
  const services: Record<string, unknown> = {
    agents: { get: (id: string) => input.live && id === 'main-1' ? agent : undefined, currentInitiator: () => undefined },
    sessionController: {
      resolveAgent: async (id: string) => {
        if (resolveGate.fail && id === 'main-1') {
          return { error: new Error('stored log is corrupt: tool/ptc-dispatch-start is outside an open turn') }
        }
        return input.live
          ? { agent }
          : id === 'main-1'
            ? { agent }
            : { error: new Error('not found') }
      },
    },
    goals: { get: () => undefined },
    subagents: {
      prompt: async (...args: unknown[]) => {
        publicSubagentPrompts.push(args)
        return { messageId: 'visible-message' }
      },
      manager: {
        deliverPrompt: async (
          childSessionId: string,
          content: unknown[],
          options: { source: { kind: string }; delivery: string },
        ) => {
          childDeliveries.push({
            childSessionId,
            contentCount: content.length,
            kind: options.source.kind,
            delivery: options.delivery,
          })
          return 'silent-message'
        },
      },
    },
  }
  const ctx = { get: (name: string) => services[name] }
  if (input.candidate) {
    const parent = await store.ensureRun({ kind: 'main', ticketId: ticket.id, sessionId: 'main-1', now: 1 })
    await store.checkpoint('main-1', { turnOpen: true, lastEventType: 'step/start' }, 2)
    if (input.child) {
      await store.ensureRun({
        kind: 'child',
        ticketId: ticket.id,
        nodeId: 'dev',
        round: 1,
        parentRunId: parent.id,
        sessionId: 'child-1',
        now: 3,
      })
      await store.checkpoint('child-1', { turnOpen: true, lastEventType: 'step/start' }, 4)
    }
  }
  const runtime = createHostRuntimeRecovery({
    ctx,
    service,
    store,
    bootAfterMs: null,
    heartbeatMs: 60 * 60_000,
    preflightRetryMs: input.preflightRetryMs ?? null,
    now: (() => {
      let clock = 100
      return () => ++clock
    })(),
  })
  return {
    runtime, store, root, messages, childDeliveries, publicSubagentPrompts,
    notifications, nodeRuns, recoveryInterruptions, resolveGate,
  }
}

describe('host runtime recovery wiring', () => {
  it('cold-resumes the original main Agent with a content-free retry continuation', async () => {
    const { runtime, messages } = await fixture({ candidate: true })
    const result = await runtime.runOnce()
    runtime.dispose()
    expect(result.resumed).toEqual(['main:t1'])
    expect(messages).toHaveLength(1)
    expect(messages[0]).toEqual({ kind: 'retry', contentCount: 0 })
  })

  it('migrates an open legacy recovery_failed Run without posting recovery text', async () => {
    const { runtime, root, messages } = await fixture({ candidate: true })
    const path = runtimeStorePath(root)
    const persisted = JSON.parse(await readFile(path, 'utf8')) as {
      runs: Record<string, { phase: string; recovery: Record<string, unknown> }>
    }
    const run = persisted.runs['main:t1']
    if (!run) throw new Error('fixture Run missing')
    run.phase = 'recovery_failed'
    run.recovery = {
      attempts: 1,
      reason: 'restart',
      requestedAt: 50,
      operationId: 'legacy-operation',
    }
    await writeFile(path, JSON.stringify(persisted), 'utf8')

    const result = await runtime.runOnce()
    runtime.dispose()
    expect(result.resumed).toEqual(['main:t1'])
    expect(messages).toEqual([{ kind: 'retry', contentCount: 0 }])
  })

  it('cold-resumes the original child through the content-free manager delivery seam', async () => {
    const { runtime, root, messages, childDeliveries, publicSubagentPrompts, nodeRuns } = await fixture({ candidate: true, child: true })
    const result = await runtime.runOnce()
    runtime.dispose()
    expect(result.resumed.some((id) => id.startsWith('child:t1:dev:1'))).toBe(true)
    expect(result.attached).toEqual([])
    expect(messages).toEqual([])
    expect(publicSubagentPrompts).toEqual([])
    expect(childDeliveries).toEqual([{
      childSessionId: 'child-1',
      contentCount: 0,
      kind: 'retry',
      delivery: 'queue',
    }])
    expect(nodeRuns).toEqual([['t1', 'dev', 'child-1']])
    const persisted = JSON.parse(await readFile(runtimeStorePath(root), 'utf8')) as {
      runs: Record<string, { phase: string }>
    }
    expect(Object.values(persisted.runs).find((run) => run.phase === 'recovery_failed')).toBeUndefined()
  })

  it('auto-retries a preflight failure after DSH repairs the session and never reports it as unknown delivery', async () => {
    const {
      runtime, root, childDeliveries, recoveryInterruptions, resolveGate,
    } = await fixture({ candidate: true, child: true, live: true, preflightRetryMs: 20 })
    resolveGate.fail = true
    const first = await runtime.runOnce()
    expect(first.preflightFailed.some((item) => item.runId.startsWith('child:t1:dev:1'))).toBe(true)
    expect(first.failed).toEqual([])
    expect(recoveryInterruptions.some((item) => item.nodeId === 'dev' && item.reason.includes('预检失败'))).toBe(true)
    const persisted = JSON.parse(await readFile(runtimeStorePath(root), 'utf8')) as {
      runs: Record<string, {
        nodeId?: string
        phase: string
        recovery: { attempts: number; preflightFailures?: number }
      }>
    }
    const child = Object.values(persisted.runs).find((run) => run.nodeId === 'dev')
    expect(child).toMatchObject({ phase: 'preflight_failed', recovery: { attempts: 0, preflightFailures: 1 } })

    resolveGate.fail = false
    const deadline = Date.now() + 1_500
    while (childDeliveries.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Let the timer-triggered runOnce finish its final ledger write before
    // disposing and removing the temporary directory.
    await new Promise((resolve) => setTimeout(resolve, 100))
    runtime.dispose()
    expect(childDeliveries).toEqual([{
      childSessionId: 'child-1',
      contentCount: 0,
      kind: 'retry',
      delivery: 'queue',
    }])
    const final = JSON.parse(await readFile(runtimeStorePath(root), 'utf8')) as {
      runs: Record<string, {
        nodeId?: string
        phase: string
        recovery: { attempts: number; lastError?: string }
      }>
    }
    const settledDeadline = Date.now() + 500
    let recovered = Object.values(final.runs).find((run) => run.nodeId === 'dev')
    while (recovered?.phase !== 'active' && Date.now() < settledDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      const latest = JSON.parse(await readFile(runtimeStorePath(root), 'utf8')) as typeof final
      recovered = Object.values(latest.runs).find((run) => run.nodeId === 'dev')
    }
    expect(recovered).toMatchObject({ phase: 'active', recovery: { attempts: 1 } })
    expect(recovered?.recovery.lastError).toBeUndefined()
  })

  it('resumes a live idle main with an open durable turn via a silent retry continuation', async () => {
    const { runtime, messages } = await fixture({ candidate: true, live: true })
    const result = await runtime.runOnce()
    runtime.dispose()
    expect(result.resumed).toEqual(['main:t1'])
    expect(messages).toEqual([{ kind: 'retry', contentCount: 0 }])
  })

  it('does not cold-wake an idle ticket-backed main session without an open turn', async () => {
    const { runtime, messages } = await fixture({ candidate: true })
    // Remove the simulated interrupted turn while keeping the ticket and
    // startup-recovery candidate; a long-lived idle main must stay quiet.
    await runtime.store.checkpoint('main-1', { turnOpen: false, lastEventType: 'turn/end' }, 3)
    const result = await runtime.runOnce()
    runtime.dispose()
    expect(result.skipped).toEqual(['main:t1'])
    expect(messages).toEqual([])
  })

  it('coalesces a high-volume session event burst into one checkpoint write', async () => {
    const { runtime, store } = await fixture({ candidate: true })
    const original = store.checkpoint.bind(store)
    let writes = 0
    store.checkpoint = async (...args) => {
      writes += 1
      return original(...args)
    }
    for (let i = 1; i <= 200; i += 1) {
      await runtime.observeSessionEvent(
        { id: 'main-1' },
        { seq: i, type: 'step/start', data: { turn: 1, step: i } },
      )
    }
    await runtime.flushCheckpoints()
    runtime.dispose()
    expect(writes).toBe(1)
    const run = (await store.read()).runs['main:t1']
    expect(run?.checkpoint).toMatchObject({ seq: 200, turn: 1, step: 200, lastEventType: 'step/start' })
  })

  it('preserves turn/start recovery reset inside a coalesced checkpoint batch', async () => {
    const { runtime, store } = await fixture({ candidate: true })
    const run = (await store.read()).runs['main:t1']
    if (!run) throw new Error('fixture Run missing')
    await store.beginRecovery(run.id, {
      instanceId: 'previous-instance',
      operationId: 'previous-operation',
      reason: 'restart',
      now: 50,
    })
    await runtime.observeSessionEvent(
      { id: 'main-1' },
      { seq: 10, type: 'turn/start', data: { turn: 2, step: 0 } },
    )
    await runtime.observeSessionEvent(
      { id: 'main-1' },
      { seq: 11, type: 'step/start', data: { turn: 2, step: 1 } },
    )
    await runtime.flushCheckpoints()
    runtime.dispose()
    expect((await store.read()).runs[run.id]?.recovery).toEqual({ attempts: 0 })
  })
})
