// #49：工作台顶部只保留更新提示；副作用手动确认区迁到任务详情页。
import React from 'react'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { EffectConfirmationPanel, effectNeedsUserConfirmation, pendingConfirmationEffects } from '../client/runtime-banner'
import type { RuntimeView } from '../client/api'

const run = (phase: RuntimeView['runs'][number]['phase'], ticketId = 't1'): RuntimeView['runs'][number] => ({
  id: `main:${ticketId}`, kind: 'main', ticketId, sessionId: 's1', phase,
  checkpoint: { sessionId: 's1', updatedAt: 1 }, recovery: { attempts: 0 }, createdAt: 1, updatedAt: 2,
})
const effect = (patch: Partial<RuntimeView['effects'][number]> = {}): RuntimeView['effects'][number] => ({
  id: 's1:call-1', runId: 'main:t1', ticketId: 't1', sessionId: 's1', callId: 'call-1', state: 'unknown',
  intent: { kind: 'deploy', toolName: 'bash', summary: 'kubectl apply -f deploy.yml', argumentsHash: 'hash', cwd: '/repo' },
  startedAt: 2, updatedAt: 3, ...patch,
})
const delegation = { requestId: 'op', sessionId: 'main-1', method: 'queue' as const, deliveredAt: 10, attempts: 1, signature: 's1:call-1' }
const view = (effects: RuntimeView['effects'], phase: RuntimeView['runs'][number]['phase'] = 'waiting_confirmation'): RuntimeView =>
  ({ runs: [run(phase)], effects, recoveries: null })
const render = (runtime: RuntimeView | null, ticketId: string | undefined = 't1') =>
  renderToStaticMarkup(React.createElement(EffectConfirmationPanel, {
    runtime, ticketId, onChanged: () => undefined, onError: () => undefined,
  }))

describe('#49 详情页副作用确认区', () => {
  it('未委派的 unknown：展示该操作 + 「确认已执行 / 确认未执行」，按钮在填写依据前禁用', () => {
    const html = render(view([effect()]))
    expect(html).toContain('data-runtime-effect-panel')
    expect(html).toContain('请确认操作结果')
    expect(html).toContain('DSH 在确认结果前退出了')
    expect(html).toContain('kubectl apply -f deploy.yml')
    expect(html).toContain('确认已执行')
    expect(html).toContain('确认未执行')
    expect((html.match(/disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect(html).not.toContain('data-delegated="true"')
    expect(html).not.toContain('已交由任务 agent 核实')
  })

  it('AC-UI-08 delegation 标 failed（投递耗尽转兜底）：与无 delegation 一样需要用户确认', () => {
    const html = render(view([effect({ delegation: { ...delegation, attempts: 3, failed: true } })]))
    expect(html).toContain('请确认操作结果')
    expect(html).toContain('确认已执行')
    expect(html).not.toContain('已交由任务 agent 核实')
  })

  it('AC-UI-05 有 delegation（任务 agent 核实中）：详情页不展示', () => {
    expect(effectNeedsUserConfirmation(effect({ delegation }))).toBe(false)
    expect(render(view([effect({ delegation })]))).toBe('')
  })

  it('AC-UI-07 已确认历史行、「正在接回运行中任务」、active 运行：都不展示', () => {
    const settled = effect({
      state: 'reconciled', settledAt: 999_999,
      confirmation: { outcome: 'executed', evidence: 'ls-remote ok', confirmedAt: 999_999, decidedBy: 'main' },
    })
    expect(render(view([settled], 'active'))).toBe('')
    expect(render(view([], 'recovering'))).toBe('')
    expect(render(view([], 'recovery_failed'))).toBe('')
    expect(render(view([], 'active'))).toBe('')
  })

  it('只展示当前打开的票：别的票的 unknown 不出现；runtime 为空不渲染', () => {
    const runtime: RuntimeView = {
      runs: [run('waiting_confirmation', 't1'), run('waiting_confirmation', 't2')],
      effects: [effect(), effect({ id: 's2:call-9', runId: 'main:t2', ticketId: 't2', sessionId: 's2' })],
      recoveries: null,
    }
    expect(pendingConfirmationEffects(runtime, 't1').map((item) => item.id)).toEqual(['s1:call-1'])
    expect(pendingConfirmationEffects(runtime, 't2').map((item) => item.id)).toEqual(['s2:call-9'])
    expect(pendingConfirmationEffects(runtime, 't3')).toEqual([])
    expect(render(runtime, 't3')).toBe('')
    expect(render(null)).toBe('')
    expect(renderToStaticMarkup(React.createElement(EffectConfirmationPanel, { runtime: view([effect()]), ticketId: undefined, onChanged: () => undefined, onError: () => undefined }))).toBe('')
  })

  it('多项待确认时逐项列出', () => {
    const html = render(view([effect(), effect({ id: 's1:call-2', callId: 'call-2', intent: { kind: 'merge', toolName: 'alflow_merge', summary: 'alflow_merge ticket=t1', argumentsHash: 'h' } })]))
    expect((html.match(/data-runtime-effect=/g) ?? []).length).toBe(2)
    expect(html).toContain('2 项操作')
  })

  it('审查修复：无 runId / ticketId、只带 sessionId 的 unknown（resolveRun 失败写入）仍归属到同会话的票，可见并可确认', () => {
    const orphan = effect({ id: 's1:call-orphan', runId: undefined, ticketId: undefined })
    const runtime = view([orphan])
    expect(pendingConfirmationEffects(runtime, 't1').map((item) => item.id)).toEqual(['s1:call-orphan'])
    const html = render(runtime)
    expect(html).toContain('data-runtime-effect="s1:call-orphan"')
    expect(html).toContain('确认已执行')
    // 会话不属于当前票的孤儿 effect 不能串到别的票。
    expect(pendingConfirmationEffects(runtime, 't2')).toEqual([])
    const otherSession = view([effect({ id: 's9:call-x', runId: undefined, ticketId: undefined, sessionId: 's9' })])
    expect(pendingConfirmationEffects(otherSession, 't1')).toEqual([])
    expect(render(otherSession)).toBe('')
  })
})

describe('#49 面板顶部只保留更新提示', () => {
  const panel = readFileSync(new URL('../client/panel.tsx', import.meta.url), 'utf8')
  const detail = readFileSync(new URL('../client/detail.tsx', import.meta.url), 'utf8')

  it('panel.tsx 不再渲染 RuntimeBanner 与 error / navNotice / notice 行，UpdateStatusBar 保留', () => {
    expect(panel).not.toContain('<RuntimeBanner')
    expect(panel).not.toContain('runtime-banner')
    expect(panel).not.toMatch(/\{error &&/)
    expect(panel).not.toMatch(/\{navNotice &&/)
    expect(panel).not.toMatch(/\{notice &&/)
    expect(panel).toContain('<UpdateStatusBar')
    // UpdateStatusBar 与看板工具栏之间没有其它消息块。
    const top = panel.slice(panel.indexOf('<UpdateStatusBar'), panel.indexOf('{/* ② 工具栏'))
    expect(top).not.toContain('role="alert"')
    expect(top).not.toContain('role="status"')
  })

  it('detail.tsx 为当前票渲染 EffectConfirmationPanel，并把 runtime 从 panel 传下去', () => {
    expect(detail).toContain('<EffectConfirmationPanel')
    expect(panel).toContain('runtime={runtime}')
    expect(panel).toContain('onRuntimeChanged=')
  })
})
