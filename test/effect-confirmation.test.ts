// #35 副作用「结果待确认」改由任务 agent 自行核实解除（验收标准见 AC-R / AC-T / AC-UI）
// - AC-R：恢复波次把 unknown effect 交给该票 main 会话（去重 / 退避 / 兜底），运行时 unknown 附在工具返回里；
// - AC-T：alflow_confirm_side_effect 工具（权限、幂等、两本账、全部 kind）；
// - AC-UI：问题中心事件语义、收件箱、详情页确认区三态（#49 起不再是顶部横幅）、面板命令 decidedBy=user。
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, isIntakeBlockedTool, registerAlflowTools, type GuardExecution, type ToolRuntimeLike, type WorkbenchToolOptions } from '../src/tools'
import { RuntimeStore } from '../src/runtime/store'
import {
  EFFECT_DELEGATION_BACKOFF_MS,
  buildEffectConfirmationControl,
  effectDelegationDecision,
  recoverRuns,
} from '../src/runtime/recovery'
import { CONSERVATIVE_OUTCOME, createToolEffectWatcher, redactCommand } from '../src/runtime/effects'
import type { RuntimeEffect, RuntimeEffectKind, RuntimeRun } from '../src/runtime/types'
import { createHostRuntimeRecovery } from '../src/host/runtime-recovery'
import { EffectConfirmationPanel } from '../client/runtime-banner'
import type { RuntimeView } from '../client/api'
import type { Project, Ticket, WorkflowDef } from '../src/domain/types'

const confirmFlow: WorkflowDef = {
  templateId: 't-confirm',
  name: '确认流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }],
  edges: [],
}

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })))
})
async function tmp(prefix: string): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix))
  roots.push(value)
  return value
}
const runtimeStore = async (prefix = 'alflow-effect-confirm-') => new RuntimeStore(await tmp(prefix))

async function unknownEffect(
  store: RuntimeStore,
  run: Pick<RuntimeRun, 'id' | 'sessionId'>,
  input: { kind?: RuntimeEffectKind; ticketId?: string; toolName?: string; summary?: string } = {},
): Promise<RuntimeEffect> {
  const ticketId = input.ticketId ?? 't1'
  const effect = await store.startEffect({
    sessionId: run.sessionId,
    callId: `call-${input.kind ?? 'merge'}-${Math.random().toString(16).slice(2)}`,
    runId: run.id,
    ticketId,
    now: 2,
    intent: {
      kind: input.kind ?? 'merge',
      toolName: input.toolName ?? 'alflow_merge',
      summary: input.summary ?? `alflow_merge ticket=${ticketId}`,
      argumentsHash: 'hash',
      target: ticketId,
    },
  })
  await store.finishEffect(effect.id, { state: 'unknown', now: 3 })
  return effect
}

describe('#35 AC-R：恢复波次把 unknown effect 交给 main 会话，而不是交给用户', () => {
  it('AC-R-01/02 main Run 的 unknown merge：投递确认指令（含上下文、建议、规则 D），不写 user_action_required，Run 不停在 waiting_confirmation', async () => {
    const store = await runtimeStore('alflow-effect-wave-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await unknownEffect(store, run)
    const deliveries: Array<{ sessionId: string; text: string; source: string }> = []
    const fallbacks: string[] = []
    const delegatedNotes: string[] = []
    const result = await recoverRuns({
      store,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resolveMain: async () => ({ sessionId: 'main-1', label: '#2「合并 Star 按钮」' }),
      delegate: async ({ sessionId, control }) => {
        deliveries.push({ sessionId, text: control.text, source: control.source })
        return { method: 'queue' as const }
      },
      listSyncHolds: async () => [],
      onDelegated: async (_run, effects) => { delegatedNotes.push(effects.map((item) => item.id).join(',')) },
      onWaitingConfirmation: async () => { fallbacks.push('user') },
      resumeChild: async () => { throw new Error('no child') },
      resumeMain: async () => { throw new Error('main 由确认指令唤醒，不再发空恢复') },
      autoRecovery: true,
      now: () => 1_000,
    })
    expect(fallbacks).toEqual([])
    expect(result.waitingConfirmation).toEqual([])
    expect(result.delegated).toEqual([run.id])
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({ sessionId: 'main-1', source: 'alflow-effect-confirmation' })
    const text = deliveries[0]!.text
    expect(text).toContain('[AlFlow host effect confirmation]')
    expect(text).toContain('这不是用户发来的新消息')
    expect(text).toContain(`任务：t1 · #2「合并 Star 按钮」`)
    expect(text).toContain(`effectId=${effect.id}`)
    expect(text).toContain('kind=merge')
    expect(text).toContain('tool=alflow_merge')
    expect(text).toContain(`target=t1`)
    expect(text).toContain('alflow_merge_check')
    expect(text).toContain('git ls-remote')
    expect(text).toContain('refs/alflow/pre-merge/*')
    expect(text).toContain('alflow_confirm_side_effect')
    expect(text).toContain('不要询问用户')
    expect(text).toContain('merge / push / pr / deploy / notify → 已执行')
    expect(delegatedNotes).toEqual([effect.id])
    const after = await store.read()
    expect(after.effects[effect.id]?.delegation).toEqual(expect.objectContaining({ sessionId: 'main-1', method: 'queue', attempts: 1 }))
    expect(after.runs[run.id]?.phase).toBe('interrupted')
  })

  it('AC-R-03 同一 unknown 集合连续 3 个波次只投递 1 次；AC-R-04 15 分钟退避重投，第 3 次后转用户兜底', async () => {
    const store = await runtimeStore('alflow-effect-backoff-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await unknownEffect(store, run)
    let clock = 1_000
    let deliveries = 0
    const fallbacks: string[] = []
    const deps = {
      store,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resolveMain: async () => ({ sessionId: 'main-1' }),
      delegate: async () => { deliveries += 1; return { method: 'queue' as const } },
      onWaitingConfirmation: async () => { fallbacks.push('user') },
      resumeChild: async () => undefined,
      resumeMain: async () => undefined,
      autoRecovery: true,
      now: () => clock,
    }
    const first = await recoverRuns(deps)
    const second = await recoverRuns(deps)
    const third = await recoverRuns(deps)
    expect(deliveries).toBe(1)
    expect(first.delegated).toEqual([run.id])
    expect(second.awaitingConfirmation).toEqual([run.id])
    expect(third.awaitingConfirmation).toEqual([run.id])
    expect(fallbacks).toEqual([])

    clock += EFFECT_DELEGATION_BACKOFF_MS + 60_000
    await recoverRuns(deps)
    expect(deliveries).toBe(2)
    expect((await store.read()).effects[effect.id]?.delegation).toEqual(expect.objectContaining({ attempts: 2 }))

    clock += EFFECT_DELEGATION_BACKOFF_MS + 60_000
    await recoverRuns(deps)
    expect(deliveries).toBe(3)
    expect((await store.read()).effects[effect.id]?.delegation).toEqual(expect.objectContaining({ attempts: 3 }))
    expect(fallbacks).toEqual([])

    clock += EFFECT_DELEGATION_BACKOFF_MS + 60_000
    const exhausted = await recoverRuns(deps)
    expect(deliveries).toBe(3)
    expect(fallbacks).toEqual(['user'])
    expect(exhausted.waitingConfirmation).toEqual([run.id])
    expect((await store.read()).runs[run.id]?.phase).toBe('waiting_confirmation')
    // M1：转用户兜底后不能再显示「已交由 agent 核实」——委派记录标 failed；且下一波次仍是兜底，不会重新投递。
    expect((await store.read()).effects[effect.id]?.delegation).toMatchObject({ attempts: 3, failed: true })
    const again = await recoverRuns(deps)
    expect(deliveries).toBe(3)
    expect(again.waitingConfirmation).toEqual([run.id])
    expect(fallbacks).toEqual(['user', 'user'])
  })

  it('AC-R-05 子 Run 的 unknown effect：子 Run 仍停住，确认指令投给该票 main 会话', async () => {
    const store = await runtimeStore('alflow-effect-child-')
    const parent = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const child = await store.ensureRun({
      kind: 'child', ticketId: 't1', nodeId: 'merge', round: 1, parentRunId: parent.id, sessionId: 'child-1', now: 2,
    })
    const effect = await unknownEffect(store, child, { toolName: 'alflow_merge', summary: 'alflow_merge ticket=t1 node=merge' })
    const targets: string[] = []
    const result = await recoverRuns({
      store,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resolveMain: async () => ({ sessionId: 'main-1' }),
      delegate: async ({ sessionId, control }) => {
        targets.push(`${sessionId}:${control.runId}`)
        return { method: 'steer' as const }
      },
      resumeChild: async () => { throw new Error('确认前不能恢复子 Run') },
      resumeMain: async () => { throw new Error('不能唤醒父 Run') },
      autoRecovery: true,
      now: () => 1_000,
    })
    expect(targets).toEqual([`main-1:${child.id}`])
    expect(result.delegated).toEqual([child.id])
    expect(result.waitingConfirmation).toEqual([])
    const after = await store.read()
    expect(after.runs[child.id]?.phase).toBe('waiting_confirmation')
    expect(after.effects[effect.id]?.delegation).toEqual(expect.objectContaining({ sessionId: 'main-1', method: 'steer' }))
    expect(after.runs[parent.id]?.phase).not.toBe('waiting_confirmation')
  })

  it('AC-R-06 main 确认后下一波次正常恢复子 Run，且不重复派发同轮', async () => {
    const store = await runtimeStore('alflow-effect-resume-')
    const parent = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const child = await store.ensureRun({
      kind: 'child', ticketId: 't1', nodeId: 'merge', round: 2, parentRunId: parent.id, sessionId: 'child-1', now: 2,
    })
    const effect = await unknownEffect(store, child)
    const resumed: string[] = []
    const deps = {
      store,
      instanceId: 'plugin-b',
      getAgent: (id: string) => id === 'main-1' ? { status: 'idle' } : undefined,
      resolveMain: async () => ({ sessionId: 'main-1' }),
      delegate: async () => ({ method: 'queue' as const }),
      resumeChild: async (run: RuntimeRun, control: { source: string }) => { resumed.push(`${run.id}:${control.source}`) },
      resumeMain: async () => { throw new Error('父 Run 不应被唤醒') },
      shouldResumeMain: async () => false,
      autoRecovery: true,
      now: () => 1_000,
    }
    await recoverRuns(deps)
    expect(resumed).toEqual([])

    const settled = await store.settleEffect(effect.id, { outcome: 'executed', evidence: 'ls-remote origin/main = 8b1b43', decidedBy: 'main', now: 2_000 })
    expect(settled.effect).toMatchObject({ state: 'reconciled', confirmation: { outcome: 'executed', decidedBy: 'main' } })
    const wave = await recoverRuns(deps)
    expect(wave.resumed).toEqual([child.id])
    expect(wave.waitingConfirmation).toEqual([])
    expect(resumed).toEqual([`${child.id}:alflow-recovery`])
    expect((await store.read()).runs[child.id]?.phase).toBe('active')
  })

  it('AC-R-08 没有编排会话 / 投递失败：保持现状兜底（waiting_confirmation + 通知用户）', async () => {
    const store = await runtimeStore('alflow-effect-fallback-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await unknownEffect(store, run)
    const fallbacks: string[] = []
    let clock = 1_000
    const base = {
      store,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      onWaitingConfirmation: async (_run: RuntimeRun, effects: readonly RuntimeEffect[]) => { fallbacks.push(effects[0]!.id) },
      resumeChild: async () => undefined,
      resumeMain: async () => undefined,
      autoRecovery: true,
      now: () => clock,
    }
    const noSession = await recoverRuns({ ...base, resolveMain: async () => ({}) })
    expect(noSession.waitingConfirmation).toEqual([run.id])
    expect(fallbacks).toEqual([effect.id])
    expect((await store.read()).effects[effect.id]?.delegation).toBeUndefined()

    const failed = await recoverRuns({
      ...base,
      resolveMain: async () => ({ sessionId: 'main-1' }),
      delegate: async () => { throw new Error('agent_not_live: stored session corrupt') },
    })
    expect(failed.waitingConfirmation).toEqual([run.id])
    expect(fallbacks).toEqual([effect.id, effect.id])
    expect((await store.read()).runs[run.id]?.phase).toBe('waiting_confirmation')
    // L1：投递失败也计一次（attempts=1, failed），退避期内每波次仍走用户兜底。
    expect((await store.read()).effects[effect.id]?.delegation).toMatchObject({ sessionId: 'main-1', attempts: 1, failed: true })
    clock += 60_000
    const backoff = await recoverRuns({
      ...base,
      resolveMain: async () => ({ sessionId: 'main-1' }),
      delegate: async () => { throw new Error('agent_not_live') },
    })
    expect(backoff.waitingConfirmation).toEqual([run.id])
    expect(fallbacks).toEqual([effect.id, effect.id, effect.id])
  })

  it('AC-R-12 旧数据：已处于 waiting_confirmation 且无 delegation 的 effect，下一波次投递一次', async () => {
    const store = await runtimeStore('alflow-effect-legacy-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await unknownEffect(store, run)
    await store.setRunPhase(run.id, 'waiting_confirmation', 4)
    let deliveries = 0
    const result = await recoverRuns({
      store,
      instanceId: 'plugin-b',
      getAgent: () => undefined,
      resolveMain: async () => ({ sessionId: 'main-1' }),
      delegate: async () => { deliveries += 1; return { method: 'queue' as const } },
      resumeChild: async () => undefined,
      resumeMain: async () => undefined,
      autoRecovery: true,
      now: () => 1_000,
    })
    expect(deliveries).toBe(1)
    expect(result.delegated).toEqual([run.id])
    expect((await store.read()).effects[effect.id]?.delegation).toEqual(expect.objectContaining({ attempts: 1 }))
  })

  it('main 会话正在运行时不插 steer（确认指令已附在它的工具返回里），照常附着', async () => {
    const store = await runtimeStore('alflow-effect-busy-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    await unknownEffect(store, run)
    let deliveries = 0
    const result = await recoverRuns({
      store,
      instanceId: 'plugin-b',
      getAgent: (id) => id === 'main-1' ? { status: 'running' } : undefined,
      resolveMain: async () => ({ sessionId: 'main-1' }),
      delegate: async () => { deliveries += 1; return { method: 'steer' as const } },
      resumeChild: async () => undefined,
      resumeMain: async () => undefined,
      autoRecovery: true,
      now: () => 1_000,
    })
    expect(deliveries).toBe(0)
    expect(result.attached).toEqual([run.id])
  })

  it('集合签名变化立刻重投；退避按最近一次投递计算', () => {
    const delegated = (id: string, deliveredAt: number, signature: string, attempts = 1): RuntimeEffect['delegation'] =>
      ({ requestId: `op-${id}`, sessionId: 'main-1', method: 'queue', deliveredAt, attempts, signature })
    const a = { id: 'a', delegation: delegated('a', 1_000, 'a') } as RuntimeEffect
    expect(effectDelegationDecision([a], 2_000)).toEqual({ action: 'backoff' })
    expect(effectDelegationDecision([a], 1_000 + EFFECT_DELEGATION_BACKOFF_MS)).toEqual({ action: 'deliver', attempts: 2, signature: 'a' })
    const b = { id: 'b' } as RuntimeEffect
    expect(effectDelegationDecision([a, b], 2_000)).toEqual({ action: 'deliver', attempts: 1, signature: 'a|b' })
    const exhausted = { id: 'a', delegation: delegated('a', 1_000, 'a', 3) } as RuntimeEffect
    expect(effectDelegationDecision([exhausted], 9_999_999)).toEqual({ action: 'exhausted' })
    expect(effectDelegationDecision([], 0)).toEqual({ action: 'deliver', attempts: 1, signature: '' })
  })

  it('确认指令模板：规则 D 全文 + 跨设备 sync hold 并入同一条指令', () => {
    const run = {
      id: 'main:t1', kind: 'main', ticketId: 't1', sessionId: 'main-1', phase: 'interrupted',
      checkpoint: { sessionId: 'main-1', updatedAt: 1 }, recovery: { attempts: 0 }, createdAt: 1, updatedAt: 2,
    } satisfies RuntimeRun
    const effect = {
      id: 'e1', sessionId: 'main-1', callId: 'c', state: 'unknown', startedAt: 5, updatedAt: 6,
      intent: { kind: 'deploy', toolName: 'bash', summary: 'kubectl apply', argumentsHash: 'h', cwd: '/repo' },
    } satisfies RuntimeEffect
    const control = buildEffectConfirmationControl(run, [effect], 'op-1', {
      ticketLabel: '#2「x」',
      extraLines: ['- sync hold · type=merge · targetKey=merge:p1'],
    })
    expect(control).toMatchObject({ operationId: 'op-1', runId: 'main:t1', source: 'alflow-effect-confirmation' })
    expect(control.text).toContain('kind=deploy')
    expect(control.text).toContain('cwd=/repo')
    expect(control.text).toContain('alflow_verify_delivery')
    expect(control.text).toContain('commit / other / acceptance → 未执行')
    expect(control.text).toContain('targetKey=merge:p1')
    expect(control.text).toContain('确认只解除阻塞；是否回滚、是否重做由你按流程决定')
  })
})

describe('#35 AC-R-09/10/11 运行时 unknown：确认指令直接附在工具返回里', () => {
  it('工具抛错 → unknown：错误文本带 effectId + 工具名 + 规则 D，secret 已脱敏；同目标再操作被拦并指向 alflow_confirm_side_effect；确认后放行', async () => {
    const store = await runtimeStore('alflow-effect-watch-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const unknowns: string[] = []
    const watcher = createToolEffectWatcher({
      store,
      now: () => 5,
      probe: { inspectGit: async () => undefined, readRemoteHead: async () => undefined },
      resolveRun: async () => ({ id: run.id, ticketId: 't1' }),
      onUnknown: (effect) => { unknowns.push(effect.id) },
    })
    const exec = {
      callId: 'push-1',
      name: 'bash',
      arguments: { command: 'git push --token sekret-token https://oauth:oops@repo.example/x.git origin main' },
      agent: { id: 'main-1' },
    }
    let firstError: Error | undefined
    try {
      await watcher.wrap(exec, async () => { throw new Error('DSH exited before tool result') })
    } catch (error) {
      firstError = error as Error
    }
    expect(firstError?.message).toContain('DSH exited before tool result')
    expect(firstError?.message).toContain('[AlFlow host effect confirmation]')
    expect(firstError?.message).toContain('alflow_confirm_side_effect')
    expect(firstError?.message).toContain('不要询问用户')
    expect(unknowns).toHaveLength(1)
    const effect = (await store.read()).effects[unknowns[0]!]!
    expect(firstError?.message).toContain(`effectId=${effect.id}`)
    expect(effect.intent.summary).toContain('***')
    expect(effect.intent.summary).not.toContain('sekret-token')
    expect(effect.intent.summary).not.toContain('oops')
    expect(firstError?.message).not.toContain('sekret-token')
    expect(effect.ticketId).toBe('t1')
    expect(effect.runId).toBe(run.id)

    let blocked: Error | undefined
    let ran = 0
    try {
      await watcher.wrap({ ...exec, callId: 'push-2' }, async () => { ran += 1; return {} })
    } catch (error) {
      blocked = error as Error
    }
    expect(ran).toBe(0)
    expect(blocked?.message).toContain('alflow_confirm_side_effect')
    expect(blocked?.message).toContain(`effectId=${effect.id}`)
    expect(blocked?.message).not.toContain('请先在工作台确认')

    await store.settleEffect(effect.id, { outcome: 'executed', evidence: 'ls-remote origin/main = 8b1b43', decidedBy: 'main', now: 10 })
    const result = await watcher.wrap({ ...exec, callId: 'push-3' }, async () => { ran += 1; return { value: { exitCode: 0 } } })
    expect(ran).toBe(1)
    expect(result).toEqual({ value: { exitCode: 0 } })
  })

  it('工具返回错误（非抛出）→ unknown：结果里追加提示段，不改写原始错误信息', async () => {
    const store = await runtimeStore('alflow-effect-watch-')
    await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const watcher = createToolEffectWatcher({
      store,
      now: () => 5,
      resolveRun: async () => ({ id: 'main:t1', ticketId: 't1' }),
    })
    const result = await watcher.wrap(
      { callId: 'merge-1', name: 'alflow_merge', arguments: { ticketId: 't1' }, agent: { id: 'main-1' } },
      async () => ({ isError: true, error: { message: 'host disconnected' } }),
    )
    expect(result.error?.message).toContain('host disconnected')
    expect(result.error?.message).toContain('alflow_confirm_side_effect')
    expect(result.error?.message).toContain('merge / push / pr / deploy / notify → 已执行')
    const effects = Object.values((await store.read()).effects)
    expect(effects).toHaveLength(1)
    expect(effects[0]).toMatchObject({ state: 'unknown', intent: { kind: 'merge', toolName: 'alflow_merge', target: 't1' } })
  })
})

describe('#35 运行账本 store：settleEffect 幂等与 delegation', () => {
  it('结论一致的重复确认返回 alreadySettled；结论不一致返回 undefined；结清后 delegation 清除', async () => {
    const store = await runtimeStore('alflow-effect-store-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await unknownEffect(store, run)
    await store.setRunPhase(run.id, 'waiting_confirmation', 4)
    const delegated = await store.delegateEffects([effect.id], {
      requestId: 'op', sessionId: 'main-1', method: 'queue', deliveredAt: 5, attempts: 1, signature: effect.id,
    }, 5)
    expect(delegated).toHaveLength(1)
    const first = await store.settleEffect(effect.id, { outcome: 'executed', evidence: 'ls-remote', decidedBy: 'main', now: 10 })
    expect(first).toMatchObject({ alreadySettled: false, effect: { state: 'reconciled', confirmation: { outcome: 'executed', decidedBy: 'main' } } })
    expect(first.effect?.delegation).toBeUndefined()
    expect(first.effect?.settledAt).toBe(10)
    expect((await store.read()).runs[run.id]?.phase).toBe('interrupted')

    const again = await store.settleEffect(effect.id, { outcome: 'executed', evidence: 'another', decidedBy: 'main', now: 20 })
    expect(again.alreadySettled).toBe(true)
    expect(again.effect?.confirmation?.evidence).toBe('ls-remote')
    const conflict = await store.settleEffect(effect.id, { outcome: 'not_executed', evidence: 'x', decidedBy: 'main', now: 30 })
    expect(conflict).toEqual({ alreadySettled: false })
    expect((await store.read()).effects[effect.id]?.settledAt).toBe(10)
    expect(await store.settleEffect('missing', { outcome: 'executed', evidence: 'x', now: 30 })).toEqual({ alreadySettled: false })
  })

  it('delegateEffects 只给仍是 unknown 的 effect 记账；旧记录无 decidedBy 时 confirmEffect 仍兼容', async () => {
    const store = await runtimeStore('alflow-effect-store-')
    const run = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const effect = await unknownEffect(store, run)
    expect(await store.delegateEffects(['nope'], { requestId: 'op', sessionId: 'm', method: 'queue', deliveredAt: 1, attempts: 1, signature: '' }, 1)).toEqual([])
    const confirmed = await store.confirmEffect(effect.id, { outcome: 'not_executed', evidence: 'panel', now: 9 })
    expect(confirmed).toMatchObject({ state: 'reconciled', confirmation: { outcome: 'not_executed', evidence: 'panel' } })
    expect(confirmed?.confirmation?.decidedBy).toBeUndefined()
  })
})

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }
class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(_guard: (execution: GuardExecution) => string | undefined) {
    return () => undefined
  }
}

describe('#35 AC-T：alflow_confirm_side_effect 工具层端到端（真实 service + 运行账本 + 宿主确认通道）', () => {
  let root: string
  let jsonStore: ReturnType<typeof createStore>
  let service: WorkbenchService
  let tools: FakeTools
  let projectP: string
  let ledger: RuntimeStore
  let recovery: ReturnType<typeof createHostRuntimeRecovery>
  let clock: number
  /** #142：finish_side_effect 普通会话按 operationId 解析所属票后校验 owner；测试里指向一张 MAIN 拥有的票。 */
  let finishOwnerTicketId: string | undefined
  const MAIN = 'main-p'

  beforeEach(async () => {
    root = await tmp('alflow-effect-tool-')
    jsonStore = createStore(root)
    service = new WorkbenchService(jsonStore)
    await service.importWorkflow(confirmFlow)
    projectP = (await service.createProject({ name: 'P', defaultWorkflowId: 't-confirm' })).id
    ledger = new RuntimeStore(await tmp('alflow-effect-tool-ledger-'))
    clock = 1_000
    const agent = { id: MAIN, status: 'idle', steer() {}, followup() {} }
    const ctx = {
      get: (name: string) => name === 'agents'
        ? { get: (id: string) => id === MAIN ? agent : undefined, currentInitiator: () => undefined }
        : undefined,
    }
    recovery = createHostRuntimeRecovery({
      ctx: ctx as never,
      service,
      store: ledger,
      bootAfterMs: null,
      heartbeatMs: null,
      now: () => ++clock,
    })
    tools = new FakeTools()
    const toolOptions: WorkbenchToolOptions = {
      runtimeConfirm: (input) => recovery.confirmSideEffect(input),
    }
    registerAlflowTools(tools, service, new Set([MAIN, 'main-q', 'bound-other']), undefined, toolOptions)
  })

  afterEach(() => { recovery?.dispose() })

  const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
  const call = (name: string, args: Record<string, unknown>, sessionId?: string) => {
    const tool = tools.registered.get(name)
    if (!tool) throw new Error(`tool not registered: ${name}`)
    return tool.execute(args, exec(sessionId))
  }
  const confirm = (args: Record<string, unknown>, sessionId = MAIN) => call('alflow_confirm_side_effect', args, sessionId)

  async function setup(input: { kind?: RuntimeEffectKind; title?: string } = {}) {
    const ticket = await service.createTicket({ creatorSessionId: MAIN, projectId: projectP, title: input.title ?? '#2 合并 Star 按钮' })
    const run = await ledger.ensureRun({ kind: 'main', ticketId: ticket.id, sessionId: MAIN, now: 1 })
    const effect = await unknownEffect(ledger, run, { kind: input.kind, ticketId: ticket.id })
    await ledger.setRunPhase(run.id, 'waiting_confirmation', 4)
    return { ticket, run, effect }
  }
  const effectOf = async (id: string) => (await ledger.read()).effects[id]
  const activities = async (ticketId: string) => (await service.read()).state.activities.filter((item) => item.ticketId === ticketId)

  it('AC-T-01 工具表含 alflow_confirm_side_effect', () => {
    expect(ALFLOW_TOOLS).toContain('alflow_confirm_side_effect')
    expect(tools.registered.has('alflow_confirm_side_effect')).toBe(true)
  })

  it('AC-T-02/03/04 main 确认已执行：effect 结清、审计 decidedBy=main、活动流含证据、Run 离开 waiting_confirmation、同目标合并放行', async () => {
    const { ticket, run, effect } = await setup()
    const watcher = createToolEffectWatcher({
      store: ledger,
      now: () => clock,
      resolveRun: async () => ({ id: run.id, ticketId: ticket.id }),
    })
    let merges = 0
    const mergeExec = { callId: 'm', name: 'alflow_merge', arguments: { ticketId: ticket.id }, agent: { id: MAIN } }
    await expect(watcher.wrap(mergeExec, async () => { merges += 1; return {} })).rejects.toThrow('alflow_confirm_side_effect')
    expect(merges).toBe(0)

    const before = (await activities(ticket.id)).length
    const result = await confirm({
      ticketId: ticket.id,
      effectId: effect.id,
      outcome: 'executed',
      evidence: 'ls-remote origin/main = 8b1b4332；票面 mergedRev=8b1b4332 已是主干祖先',
    })
    expect(result).toMatchObject({
      ok: true,
      settled: { effects: [{ id: effect.id, state: 'reconciled' }] },
      runResumed: true,
    })
    expect(result.message).toContain('没有重试任何外部操作')
    const settled = await effectOf(effect.id)
    expect(settled).toMatchObject({
      state: 'reconciled',
      confirmation: { outcome: 'executed', decidedBy: 'main', evidence: 'ls-remote origin/main = 8b1b4332；票面 mergedRev=8b1b4332 已是主干祖先' },
    })
    expect(settled?.delegation).toBeUndefined()
    expect((await ledger.read()).runs[run.id]?.phase).not.toBe('waiting_confirmation')

    const comments = await activities(ticket.id)
    expect(comments.length).toBe(before + 1)
    const record = comments.find((item) => item.text.includes('依据：ls-remote origin/main = 8b1b4332'))!
    expect(record).toMatchObject({ type: 'comment', actor: 'main', actorSessionId: MAIN })
    expect(record.text).toContain('已执行')
    expect(record.text).toContain(`effectId：${effect.id}`)

    await watcher.wrap({ ...mergeExec, callId: 'm2' }, async () => { merges += 1; return { value: { ok: true } } })
    expect(merges).toBe(1)
  })

  it('AC-T-05 evidence 为空 / 仅空白 → evidence_required，effect 不变', async () => {
    const { ticket, effect } = await setup()
    const result = await confirm({ ticketId: ticket.id, effectId: effect.id, outcome: 'executed', evidence: '   ' })
    expect(result).toMatchObject({ ok: false, error: { code: 'evidence_required' } })
    expect(await effectOf(effect.id)).toMatchObject({ state: 'unknown' })
    expect((await call('alflow_confirm_side_effect', { ticketId: ticket.id, effectId: effect.id, outcome: 'maybe', evidence: 'x' }, MAIN)))
      .toMatchObject({ ok: false, error: { code: 'invalid_outcome' } })
  })

  it('AC-T-06 未绑定会话 / 绑定别的票的 main / 本票节点子会话 → 拒绝，账本不变', async () => {
    const { ticket, effect } = await setup()
    const other = await service.createTicket({ creatorSessionId: MAIN, projectId: projectP, title: '另一张票' })
    await service.bindSession(other.id, 'bound-other', { hostAuthorized: true })

    const unbound = await confirm({ ticketId: ticket.id, effectId: effect.id, outcome: 'executed', evidence: 'x' }, 'stranger')
    expect(unbound).toMatchObject({ ok: false, error: { code: 'ticket_not_owner' } })
    expect(unbound.error.message).toContain('只有这张票的 owner')

    const nodeChild = 'node-child'
    await jsonStore.update((state: { tickets: Ticket[] }) => {
      const target = state.tickets.find((item) => item.id === ticket.id)!
      target.nodeSessions = {
        'dev-backend': { agentName: 'dev', sessionId: nodeChild, startedAt: 1, round: 1 },
      } as Ticket['nodeSessions']
    })
    const child = await confirm({ ticketId: ticket.id, effectId: effect.id, outcome: 'executed', evidence: 'child says ok' }, nodeChild)
    expect(child).toMatchObject({ ok: false, error: { code: 'confirm_actor_forbidden' } })
    expect(child.error.message).toContain('节点子会话不能替票 owner 下结论')

    // 绑定在别的票上的编排会话：工具表登记为 main 类会话，但不是本票 owner。
    const wrongTicket = await confirm({ ticketId: ticket.id, effectId: effect.id, outcome: 'executed', evidence: 'x' }, 'main-q')
    expect(wrongTicket).toMatchObject({ ok: false, error: { code: 'ticket_not_owner' } })
    expect(wrongTicket.error.message).toContain('只有这张票的 owner')

    expect(await effectOf(effect.id)).toMatchObject({ state: 'unknown' })
    expect((await activities(ticket.id)).some((item) => item.text.includes('确认') && item.actor === 'main')).toBe(false)
    expect((await service.read()).state.tickets.find((item) => item.id === ticket.id)?.sideEffectHold).toBeFalsy()
  })

  it('AC-T-07/08/09 目标校验与幂等', async () => {
    const { ticket, effect } = await setup()
    expect(await confirm({ ticketId: ticket.id, outcome: 'executed', evidence: 'x' }))
      .toMatchObject({ ok: false, error: { code: 'confirm_target_required' } })

    const first = await confirm({ ticketId: ticket.id, effectId: effect.id, outcome: 'executed', evidence: 'ls-remote ok' })
    expect(first.ok).toBe(true)
    expect(first.alreadySettled).toBeUndefined()
    const count = (await activities(ticket.id)).length
    const again = await confirm({ ticketId: ticket.id, effectId: effect.id, outcome: 'executed', evidence: 'ls-remote ok' })
    expect(again).toMatchObject({ ok: true, alreadySettled: true, runResumed: false })
    expect((await activities(ticket.id)).length).toBe(count)
    expect(await confirm({ ticketId: ticket.id, effectId: effect.id, outcome: 'not_executed', evidence: 'changed mind' }))
      .toMatchObject({ ok: false, error: { code: 'effect_not_unknown' } })

    const { ticket: t2, effect: e2 } = await setup({ kind: 'deploy', title: '第二张' })
    const missing = await confirm({ ticketId: t2.id, effectId: e2.id, targetKeys: 'ghost:key', outcome: 'executed', evidence: 'x' })
    expect(missing).toMatchObject({ ok: false, error: { code: 'hold_not_found', missing: ['ghost:key'] } })
    expect(await effectOf(e2.id)).toMatchObject({ state: 'unknown' })
  })

})


describe('#35 AC-UI-04/08 活动流与收件箱', () => {
  let root: string
  let service: WorkbenchService
  let ticketId: string
  beforeEach(async () => {
    root = await tmp('alflow-effect-inbox-')
    service = new WorkbenchService(createStore(root))
    await service.importWorkflow(confirmFlow)
    const projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-confirm' })).id
    ticketId = (await service.createTicket({ creatorSessionId: 'MAIN', projectId, title: '#2' })).id
  })

  it('委派：comment(actor=host) + host info 留言，同票同 effect 去重，不写 user_action_required', async () => {
    const first = await service.noteEffectDelegation(ticketId, {
      effectIds: ['b', 'a'], detail: 'merge: alflow_merge ticket=t', method: 'steer', runKind: 'main',
    })
    expect(first.deduped).toBe(false)
    expect(first.activity).toMatchObject({ type: 'comment', actor: 'host' })
    expect(first.activity.text).toContain('已交由任务 main 核实')
    expect(first.activity.text).toContain('运行中插入')
    expect(first.inbox).toMatchObject({ type: 'agent_message', actor: 'host', kind: 'info', ticketId })
    expect(first.inbox?.detail).toContain('无需你操作')

    const second = await service.noteEffectDelegation(ticketId, {
      effectIds: ['a', 'b'], detail: 'merge: alflow_merge ticket=t', method: 'queue', runKind: 'main',
    })
    expect(second.deduped).toBe(true)
    const { state } = await service.read()
    expect((state.inbox ?? []).filter((item) => item.ticketId === ticketId)).toHaveLength(1)
    expect((state.inbox ?? []).some((item) => item.type === 'user_action_required')).toBe(false)
    // 活动流每次委派都留痕（恢复波次重投也会再记一条 comment），只有收件箱留言去重。
    expect(state.activities.filter((item) => item.ticketId === ticketId && item.type === 'comment' && item.actor === 'host')).toHaveLength(2)
  })

  it('main 确认：comment actor=main 含结论与证据全文；面板 / 宿主路径 actor 如实', async () => {
    const byMain = await service.recordEffectConfirmation(ticketId, {
      effectIds: ['e1'], outcome: 'executed', evidence: '证据不足，按已执行处理：远端不可达', decidedBy: 'main', actorSessionId: 'main-1', detail: 'merge: alflow_merge',
    })
    expect(byMain).toMatchObject({ type: 'comment', actor: 'main', actorSessionId: 'main-1' })
    expect(byMain.text).toBe('main确认merge: alflow_merge结果：已执行；依据：证据不足，按已执行处理：远端不可达\neffectId：e1')
    const byUser = await service.recordEffectConfirmation(ticketId, {
      effectIds: ['e1'], outcome: 'not_executed', evidence: '我看了', decidedBy: 'user', detail: 'deploy: x',
    })
    expect(byUser).toMatchObject({ actor: 'user' })
    expect(byUser.text).toContain('用户确认deploy: x结果：未执行')
    const byHost = await service.recordEffectConfirmation(ticketId, {
      effectIds: [], outcome: 'not_executed', evidence: 'HEAD 未变', decidedBy: 'host', detail: 'commit: y',
    })
    expect(byHost.actor).toBe('host')
  })
})

describe('#35 AC-UI-05/06/07 确认区三态（#49：从顶部横幅迁到任务详情页）', () => {
  const run = (phase: RuntimeView['runs'][number]['phase']): RuntimeView['runs'][number] => ({
    id: 'main:t1', kind: 'main', ticketId: 't1', sessionId: 's1', phase,
    checkpoint: { sessionId: 's1', updatedAt: 1 }, recovery: { attempts: 0 }, createdAt: 1, updatedAt: 2,
  })
  const effect = (patch: Partial<RuntimeView['effects'][number]>): RuntimeView['effects'][number] => ({
    id: 's1:call-1', runId: 'main:t1', ticketId: 't1', sessionId: 's1', callId: 'call-1', state: 'unknown',
    intent: { kind: 'merge', toolName: 'alflow_merge', summary: 'alflow_merge ticket=t1', argumentsHash: 'h' },
    startedAt: 2, updatedAt: 3, ...patch,
  })
  const delegation = { requestId: 'op', sessionId: 'main-1', method: 'queue' as const, deliveredAt: 10, attempts: 1, signature: 's1:call-1' }
  const render = (effects: RuntimeView['effects'], phase: RuntimeView['runs'][number]['phase'] = 'interrupted') =>
    renderToStaticMarkup(React.createElement(EffectConfirmationPanel, {
      runtime: { runs: [run(phase)], effects, recoveries: null },
      ticketId: 't1',
      onChanged: () => undefined,
      onError: () => undefined,
    }))

  it('AC-UI-05 有 delegation：任务 agent 核实中，详情页确认区不展示（不再有「手动确认（可选）」）', () => {
    const html = render([effect({ delegation })])
    expect(html).toBe('')
    expect(html).not.toContain('已交由任务 agent 核实')
    expect(html).not.toContain('手动确认（可选）')
  })

  it('AC-UI-08 delegation 标 failed（投递耗尽转兜底）：与无 delegation 一样显示现状文案与按钮', () => {
    const html = render([effect({ delegation: { ...delegation, attempts: 3, failed: true } })], 'waiting_confirmation')
    expect(html).toContain('请确认操作结果')
    expect(html).toContain('确认已执行')
    expect(html).toContain('确认未执行')
    expect(html).not.toContain('已交由任务 agent 核实')
    expect(html).not.toContain('data-delegated="true"')
  })

  it('AC-UI-06 无 delegation（兜底）：现状文案与按钮', () => {
    const html = render([effect({})], 'waiting_confirmation')
    expect(html).toContain('请确认操作结果')
    expect(html).toContain('DSH 在确认结果前退出了')
    expect(html).toContain('确认已执行')
    expect(html).toContain('确认未执行')
    expect(html).not.toContain('手动确认（可选）')
  })

  it('AC-UI-07 结清后（main 或用户确认）：详情页不再展示「已确认」历史行，活动流可查', () => {
    const settledAt = 1_000_000 - 10 * 60_000
    const byMain = render([effect({
      state: 'reconciled', settledAt,
      confirmation: { outcome: 'executed', evidence: 'ls-remote origin/main = 8b1b4332', confirmedAt: settledAt, decidedBy: 'main' },
    })], 'active')
    expect(byMain).toBe('')
    const byUser = render([effect({
      state: 'reconciled', settledAt,
      confirmation: { outcome: 'not_executed', evidence: '我看了', confirmedAt: settledAt },
    })], 'active')
    expect(byUser).toBe('')
  })

  it('recovering / recovery_failed / 无 unknown：不展示任何内容', () => {
    expect(render([], 'recovering')).toBe('')
    expect(render([], 'recovery_failed')).toBe('')
    expect(render([effect({ state: 'reconciled', settledAt: 999_999, confirmation: { outcome: 'unknown_local', evidence: 'x', confirmedAt: 999_999, decidedBy: 'host' } })], 'active')).toBe('')
  })
})

describe('#35 宿主接线：投递通道、兜底与面板路径', () => {
  async function fixture(input: { ticketSession?: string; projectMain?: string; live?: 'idle' | 'running'; promptFails?: boolean; child?: boolean }) {
    const root = await tmp('alflow-effect-host-')
    const store = new RuntimeStore(root)
    const ticket = {
      id: 't1', projectId: 'p1', number: 2, title: '合并 Star 按钮', description: '', status: 'merge', priority: 'medium',
      workflowId: 'flow', workflowSteps: [{ id: 'merge', title: '合并' }], workflowEdges: [], labels: [],
      ...(input.ticketSession ? { sessionId: input.ticketSession } : {}), nodeSessions: {}, version: 0, archived: false, createdAt: 1, updatedAt: 1,
    } as unknown as Ticket
    const project = { id: 'p1', name: 'P', ...(input.projectMain ? { mainSessionId: input.projectMain } : {}) } as unknown as Project
    const blocked: string[] = []
    const unknownEffectFacts: unknown[] = []
    const comments: Array<{ ticketId: string; text: string; actor: string }> = []
    const delegations: string[] = []
    const service = {
      async read() { return { revision: 1, state: { tickets: [ticket], projects: [project] } } },
      async notifyResumeBlocked(ticketId: string, _nodeId: string, message: string) { blocked.push(`${ticketId}:${message}`) },
      // #130：未委派/委派失败的 unknown effect 由 host runtime 生成 user.effect_confirm 事实。
      async syncUnknownEffectFacts(facts: unknown[]) { unknownEffectFacts.push(facts) },
      async comment(ticketId: string, text: string, actor?: string) {
        comments.push({ ticketId, text, actor: actor ?? 'user' })
        return { id: 'a', ticketId, text, actor: actor ?? 'user' }
      },
      async recordEffectConfirmation(ticketId: string, input: { detail: string; outcome: string; evidence: string; decidedBy: string }) {
        comments.push({ ticketId, text: `${input.decidedBy}确认${input.detail}结果：${input.outcome === 'executed' ? '已执行' : '未执行'}；依据：${input.evidence}`, actor: input.decidedBy })
        return { id: 'a', ticketId }
      },
      async noteEffectDelegation(ticketId: string) { delegations.push(ticketId) },
      async markNodeRunning() { return ticket },
      async markNodeRecoveryInterrupted() { return { marked: true, round: 1 } },
    } as unknown as WorkbenchService
    const prompts: Array<{ sessionId: string; mode: string; text: string }> = []
    const followups: string[] = []
    const steers: string[] = []
    const agent = {
      id: 'main-1',
      status: (input.live ?? 'idle') as 'idle' | 'running',
      steer(message: { content: Array<{ text?: string }> }) { steers.push(message.content[0]?.text ?? '') },
      followup(message: { content: Array<{ text?: string }> }) { followups.push(message.content[0]?.text ?? '') },
    }
    const services: Record<string, unknown> = {
      agents: { get: (id: string) => input.live && id === 'main-1' ? agent : undefined, currentInitiator: () => undefined },
      sessionController: {
        prompt: async (request: { sessionId: string; mode: string; content: Array<{ text?: string }> }) => {
          prompts.push({ sessionId: request.sessionId, mode: request.mode, text: request.content[0]?.text ?? '' })
          if (input.promptFails) throw new Error('stored session is corrupt')
          return { accepted: true }
        },
      },
      goals: { get: () => undefined },
      subagents: {
        prompt: async () => ({ messageId: 'visible' }),
        manager: { deliverPrompt: async () => 'silent-message' },
      },
    }
    const ctx = { get: (name: string) => services[name] }
    const parent = await store.ensureRun({ kind: 'main', ticketId: 't1', sessionId: 'main-1', now: 1 })
    const run = input.child
      ? await store.ensureRun({ kind: 'child', ticketId: 't1', nodeId: 'merge', round: 1, parentRunId: parent.id, sessionId: 'child-1', now: 2 })
      : parent
    const effect = await unknownEffect(store, run)
    let clock = 100
    const runtime = createHostRuntimeRecovery({
      ctx: ctx as never, service, store, bootAfterMs: null, heartbeatMs: null,
      now: () => ++clock,
      listSyncHolds: async () => [],
    })
    return { runtime, store, effect, run, parent, blocked, unknownEffectFacts, comments, delegations, prompts, followups, steers }
  }

  it('AC-R-07 会话空闲 → queue；运行中 → steer（与 alflow_reply_ticket 同一通道）；投递后记账', async () => {
    const idle = await fixture({ ticketSession: 'main-1' })
    const first = await idle.runtime.runOnce()
    idle.runtime.dispose()
    expect(first.delegated).toEqual([idle.run.id])
    expect(first.waitingConfirmation).toEqual([])
    expect(idle.prompts).toHaveLength(1)
    expect(idle.prompts[0]).toMatchObject({ sessionId: 'main-1', mode: 'queue' })
    expect(idle.prompts[0]!.text).toContain('[AlFlow host effect confirmation]')
    expect(idle.prompts[0]!.text).toContain(`effectId=${idle.effect.id}`)
    expect(idle.prompts[0]!.text).toContain('#2「合并 Star 按钮」')
    expect(idle.delegations).toEqual(['t1'])
    expect(idle.blocked).toEqual([])
    expect((await idle.store.read()).effects[idle.effect.id]?.delegation).toMatchObject({ sessionId: 'main-1', method: 'queue', attempts: 1 })

    // main 正在运行 + 子 Run 有 unknown：steer 到 main（会话通道成功）；兜底链第 2 优先级 project.mainSessionId。
    const running = await fixture({ ticketSession: 'main-1', projectMain: 'main-1', live: 'running', child: true })
    const second = await running.runtime.runOnce()
    running.runtime.dispose()
    expect(second.delegated).toEqual([running.run.id])
    expect(running.prompts).toHaveLength(1)
    expect(running.prompts[0]).toMatchObject({ sessionId: 'main-1', mode: 'steer' })
    expect(running.steers).toEqual([])
    expect((await running.store.read()).effects[running.effect.id]?.delegation?.method).toBe('steer')
    expect(running.blocked).toEqual([])

    // 会话通道不可用但 main 存活：退到 agent 句柄 steer，仍然交给 main 而不是用户。
    const direct = await fixture({ ticketSession: 'main-1', live: 'running', child: true, promptFails: true })
    const third = await direct.runtime.runOnce()
    direct.runtime.dispose()
    expect(third.delegated).toEqual([direct.run.id])
    expect(direct.steers).toHaveLength(1)
    expect(direct.steers[0]).toContain('alflow_confirm_side_effect')
    expect((await direct.store.read()).effects[direct.effect.id]?.delegation?.method).toBe('steer')
    expect(direct.blocked).toEqual([])
  })

  it('AC-R-08 无编排会话 / 会话无法加载且无存活 Agent → 现状兜底：notifyResumeBlocked，事件保持 actionRequired', async () => {
    const none = await fixture({})
    const result = await none.runtime.runOnce()
    none.runtime.dispose()
    expect(result.waitingConfirmation).toEqual([none.run.id])
    expect(none.prompts).toEqual([])
    expect(none.blocked).toHaveLength(1)
    expect(none.blocked[0]).toContain('t1:')
    expect(none.blocked[0]).toContain('检测到结果未确认的副作用')
    expect((await none.store.read()).runs[none.run.id]?.phase).toBe('waiting_confirmation')
    expect((await none.store.read()).effects[none.effect.id]?.delegation).toBeUndefined()

    const corrupt = await fixture({ ticketSession: 'main-1', promptFails: true })
    const failed = await corrupt.runtime.runOnce()
    corrupt.runtime.dispose()
    expect(failed.waitingConfirmation).toEqual([corrupt.run.id])
    expect(corrupt.followups).toEqual([])
    expect(corrupt.blocked).toHaveLength(1)
  })

  it('子 Run：确认指令投给 main（非子会话）；main 调用 confirmSideEffect 后活动 actor=main，子 Run 恢复且同轮不重复派发', async () => {
    const { runtime, store, effect, run, comments, prompts, delegations } = await fixture({ ticketSession: 'main-1', child: true })
    const first = await runtime.runOnce()
    expect(first.delegated).toEqual([run.id])
    expect(prompts.map((item) => item.sessionId)).toEqual(['main-1'])
    expect((await store.read()).runs[run.id]?.phase).toBe('waiting_confirmation')
    expect(delegations).toEqual(['t1'])

    const settled = await runtime.confirmSideEffect({
      effectId: effect.id, ticketId: 't1', outcome: 'executed', evidence: 'git ls-remote origin main = 8b1b4332', decidedBy: 'main', actorSessionId: 'main-1',
    })
    expect(settled.alreadySettled).toBe(false)
    expect(settled.effect).toMatchObject({ state: 'reconciled', confirmation: { outcome: 'executed', decidedBy: 'main' } })
    expect(comments).toEqual([{
      ticketId: 't1', actor: 'main',
      text: 'main确认merge: alflow_merge ticket=t1结果：已执行；依据：git ls-remote origin main = 8b1b4332',
    }])
    expect((await store.read()).runs[run.id]?.phase).toBe('active')
    expect(prompts).toHaveLength(1)
    runtime.dispose()
  })

  it('AC-UI-08 面板命令路径仍可用，decidedBy=user；重复确认返回 undefined（保持 409 语义）', async () => {
    const { runtime, store, effect } = await fixture({})
    const confirmed = await runtime.confirmEffect(effect.id, 'not_executed', '我核对了远端')
    expect(confirmed).toMatchObject({ id: effect.id, state: 'reconciled', confirmation: { outcome: 'not_executed', evidence: '我核对了远端', decidedBy: 'user' } })
    expect(await runtime.confirmEffect(effect.id, 'not_executed', '再点一次')).toBeUndefined()
    expect((await store.read()).runs['main:t1']?.phase).not.toBe('waiting_confirmation')
    runtime.dispose()
  })
})

describe('#35 审查修复：脱敏', () => {
  it('S-4 空密码 URL（用户名即令牌）也脱敏；普通 user:pass 仍脱敏；无凭据 URL 原样', () => {
    expect(redactCommand('git push https://x-access-token:@github.com/o/r.git main')).toBe('git push https://***@github.com/o/r.git main')
    expect(redactCommand('git push https://u:ghp_ABC@github.com/o/r.git main')).toBe('git push https://***@github.com/o/r.git main')
    expect(redactCommand('git push https://github.com/o/r.git main')).toBe('git push https://github.com/o/r.git main')
  })
})
