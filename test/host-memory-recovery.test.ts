// #157：内存临界时运行恢复整波推迟，不冷恢复任何会话；恢复后照常进行。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHostRuntimeRecovery } from '../src/host/runtime-recovery'
import type { WorkbenchService } from '../src/domain/service'
import { RuntimeStore } from '../src/runtime/store'
import { createAgentLeaseRegistry } from '../src/host/agent-lease'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

async function fixture(options: { critical: () => boolean; leases?: ReturnType<typeof createAgentLeaseRegistry> }) {
  const root = await mkdtemp(join(tmpdir(), 'alflow-host-memory-recovery-'))
  roots.push(root)
  const store = new RuntimeStore(root)
  const ticket = {
    id: 't1', projectId: 'p1', number: 1, title: '原始任务', description: '', status: 'dev',
    priority: 'medium', workflowId: 'flow', workflowSteps: [{ id: 'dev', title: '开发' }],
    workflowEdges: [], labels: [], sessionId: 'main-1', nodeSessions: {}, version: 0,
    archived: false, createdAt: 1, updatedAt: 1,
  }
  const service = {
    async read() { return { revision: 1, state: { tickets: [ticket] } } },
    async listStartupRecoveryCandidates() { return [{ ticketId: ticket.id, sessionId: ticket.sessionId }] },
    async notifyResumeBlocked() {},
    async markNodeRunning() { return ticket },
    async markNodeRecoveryInterrupted() { return { marked: true, round: 1 } },
  } as unknown as WorkbenchService
  const messages: Array<{ kind: string; contentCount: number }> = []
  const agent = {
    id: 'main-1',
    status: 'idle' as const,
    steer() {},
    followup(message: { source: { kind: string }; content: unknown[] }) {
      messages.push({ kind: message.source.kind, contentCount: message.content.length })
    },
  }
  const resolveAgent = vi.fn(async () => ({ agent }))
  const services: Record<string, unknown> = {
    agents: { get: () => undefined, currentInitiator: () => undefined },
    sessionController: { resolveAgent },
    goals: { get: () => undefined },
    subagents: { prompt: async () => ({ messageId: 'visible' }) },
  }
  const ctx = { get: (name: string) => services[name] }
  await store.ensureRun({ kind: 'main', ticketId: ticket.id, sessionId: 'main-1', now: 1 })
  await store.checkpoint('main-1', { turnOpen: true, lastEventType: 'step/start' }, 2)
  const runtime = createHostRuntimeRecovery({
    ctx,
    service,
    store,
    bootAfterMs: null,
    heartbeatMs: null,
    preflightRetryMs: null,
    retryAfterMs: 60_000,
    memory: { isCritical: options.critical },
    ...(options.leases ? { leases: options.leases } : {}),
    now: (() => { let clock = 100; return () => ++clock })(),
  })
  return { runtime, store, messages, resolveAgent }
}

describe('#157 运行恢复内存闸门', () => {
  it('内存临界：整波推迟，不冷恢复、不投递任何恢复控制', async () => {
    const { runtime, messages, resolveAgent } = await fixture({ critical: () => true })
    const result = await runtime.runOnce()
    runtime.dispose()
    expect(result.skipped).toEqual(['host_memory_critical'])
    expect(result.resumed).toEqual([])
    expect(resolveAgent).not.toHaveBeenCalled()
    expect(messages).toEqual([])
  })

  it('内存恢复后下一波照常冷恢复，并登记可释放的租约', async () => {
    let critical = true
    const leases = createAgentLeaseRegistry()
    const { runtime, messages, resolveAgent } = await fixture({ critical: () => critical, leases })
    const deferred = await runtime.runOnce()
    expect(deferred.skipped).toEqual(['host_memory_critical'])
    critical = false
    const result = await runtime.runOnce()
    runtime.dispose()
    expect(result.resumed).toEqual(['main:t1'])
    expect(resolveAgent).toHaveBeenCalledWith('main-1')
    expect(messages).toEqual([{ kind: 'retry', contentCount: 0 }])
    expect(leases.entries().find((entry) => entry.sessionId === 'main-1')).toMatchObject({
      purpose: 'recovery', owned: true, active: 0,
    })
  })
})
