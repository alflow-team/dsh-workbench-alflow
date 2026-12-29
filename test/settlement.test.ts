// D3 兜底结算：ALFLOW_RESULT 解析 + subagent/end 宽限期兜底 + 启动补扫 + service 幂等 / 按短名绑定 / 缺结果提醒。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { parseAlflowResult, textOfContent } from '../src/domain/result-parse'
import { createSettlementWatcher, sessionFinished, type SubagentEndInfo } from '../src/host/settlement'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = { templateId: 't-d3', name: 'd3', version: '1', steps: [{ id: 'impl', title: '实现', assigneeRole: 'developer' }], edges: [] }
const gateFlow: WorkflowDef = {
  templateId: 't-gate',
  name: 'gate',
  version: '1',
  steps: [{ id: 'review', title: '审查', assigneeRole: 'marker_reviewer', gate: true }],
  edges: [{ from: 'review', to: 'done', label: '审查通过' }],
}

let root: string
let service: WorkbenchService
let ticketId: string
let gateTicketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-d3-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-d3' })
  // #23 r6：dispatch 写 ticket.sessionId 前要求调用方属于本票项目——这些用例的 main-1 是项目 main。
  await service.setMainSession(p.id, 'main-1', { hostAuthorized: true })
  ticketId = (await service.createTicket({ projectId: p.id, title: '票' })).id
  await service.importWorkflow(gateFlow)
  const gp = await service.createProject({ name: 'G', defaultWorkflowId: 't-gate' })
  await service.setMainSession(gp.id, 'main-1', { hostAuthorized: true })
  gateTicketId = (await service.createTicket({ projectId: gp.id, title: '门禁票' })).id
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const dispatchAndBind = async () => {
  await service.dispatch({ ticketId, nodeId: 'impl', orchestratorSessionId: 'main-1' })
  await service.bindNodeChild(ticketId, 'impl', 'child-1')
}
// #130：结果缺失/需回写提醒归 main 队列，不再进用户收件箱。
const mainQueue = async () => service.listMainQueue()

/** 真实计时器：轮询到条件成立（宽限期用 20ms，整体仍很快）。 */
async function until(cond: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('until 超时')
}

describe('parseAlflowResult', () => {
  it('围栏 / 裸 JSON / 后面带文字都能解析', () => {
    expect(parseAlflowResult('做完了\n<<<ALFLOW_RESULT>>>\n```json\n{"status":"completed","summary":"ok"}\n```\n谢谢')).toEqual({ status: 'completed', summary: 'ok' })
    // 真机子代理会在 JSON 后面再补一个闭合标记：最后一个标记后面是空的，要回退到上一个标记
    expect(parseAlflowResult('正文\n<<<ALFLOW_RESULT>>>\n{"status":"completed","summary":"首尾标记"}\n<<<ALFLOW_RESULT>>>')).toEqual({ status: 'completed', summary: '首尾标记' })
    // 只有标记没有 JSON：不能死循环
    expect(parseAlflowResult('<<<ALFLOW_RESULT>>>')).toBeUndefined()
    expect(parseAlflowResult('<<<ALFLOW_RESULT>>>\n<<<ALFLOW_RESULT>>>')).toBeUndefined()
    expect(parseAlflowResult('<<<ALFLOW_RESULT>>> {"status":"failed","summary":"挂了","verdict":"fail","outputs":["a.ts"],"questions":["q1"]}')).toEqual({
      status: 'failed',
      summary: '挂了',
      verdict: 'fail',
      outputs: ['a.ts'],
      questions: ['q1'],
    })
    expect(parseAlflowResult('x <<<ALFLOW_RESULT>>> {"summary":"{\\"a\\":1}"} 尾巴')?.summary).toBe('{"a":1}')
  })
  it('字段收敛：非法 status → completed，非法 verdict 丢弃，非字符串 outputs 过滤，空 summary 用 marker 前正文', () => {
    expect(parseAlflowResult('正文结论\n<<<ALFLOW_RESULT>>> {"status":"weird","verdict":"maybe","outputs":["a",1],"summary":"  "}')).toEqual({
      status: 'completed',
      summary: '正文结论',
      outputs: ['a'],
    })
  })
  it('没有 marker / 没有平衡 JSON / 不是对象 → undefined', () => {
    expect(parseAlflowResult('没有块')).toBeUndefined()
    expect(parseAlflowResult('<<<ALFLOW_RESULT>>> 不是 json')).toBeUndefined()
    expect(parseAlflowResult('<<<ALFLOW_RESULT>>> {"status":"completed"')).toBeUndefined()
    expect(parseAlflowResult('<<<ALFLOW_RESULT>>> [1,2]')).toBeUndefined()
  })
  it('textOfContent：字符串 / text 块 / output_text 块', () => {
    expect(textOfContent('hi')).toBe('hi')
    expect(textOfContent([{ type: 'text', text: 'a' }, { type: 'output_text', text: 'b' }, { type: 'tool_use' }])).toBe('a\nb\n')
    expect(textOfContent(undefined)).toBe('')
  })
})

describe('sessionFinished', () => {
  it('有 turn/* 事件：最后一个必须是 turn/end', () => {
    expect(sessionFinished([{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'assistant/message' }])).toBe(true)
    expect(sessionFinished([{ type: 'turn/end' }, { type: 'turn/start' }])).toBe(false)
  })

  it('原始日志没有 turn/* 事件（真机）：最后一条是 assistant 消息才算结束，tool/result 在最后说明还在跑', () => {
    expect(sessionFinished([{ type: 'user/message' }, { type: 'assistant/message' }])).toBe(true)
    expect(sessionFinished([{ type: 'assistant/message' }, { type: 'tool/result' }])).toBe(false)
    expect(sessionFinished([{ type: 'assistant/message' }])).toBe(true)
    expect(sessionFinished([])).toBe(false)
    expect(sessionFinished(undefined)).toBe(false)
  })
})

describe('service：兜底回写幂等 / 未回写列表 / 按短名绑定 / 缺结果提醒', () => {
  it('fallback 回写标 source=fallback；已回写再 fallback 跳过；main 显式回写可覆盖', async () => {
    await dispatchAndBind()
    const r = await service.recordResult({ ticketId, nodeId: 'impl', status: 'completed', summary: '兜底结论' }, { source: 'fallback' })
    expect(r.skipped).toBeUndefined()
    const st = (await service.read()).state
    expect(st.activities.at(-1)).toMatchObject({ type: 'result', actor: 'host', source: 'fallback' })
    expect(st.activities.at(-1)!.text).toContain('[兜底]')
    expect(await service.listUnsettledNodeSessions()).toEqual([])
    const again = await service.recordResult({ ticketId, nodeId: 'impl', status: 'failed', summary: '再来' }, { source: 'fallback' })
    expect(again.skipped).toBe(true)
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.summary).toBe('兜底结论')
    const main = await service.recordResult({ ticketId, nodeId: 'impl', status: 'failed', summary: 'main 的结论' })
    expect(main.skipped).toBeUndefined()
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.summary).toBe('main 的结论')
  })

  it('recordResult 落盘 token 用量；重复回写按字段取最大值', async () => {
    await dispatchAndBind()
    await service.recordResult(
      { ticketId, nodeId: 'impl', status: 'completed', summary: '第一次', usage: { inputTokens: 100, outputTokens: 10 } },
      { source: 'fallback' },
    )
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.usage).toEqual({ inputTokens: 100, outputTokens: 10 })
    await service.recordResult({
      ticketId,
      nodeId: 'impl',
      status: 'failed',
      summary: '第二次',
      usage: { inputTokens: 120, outputTokens: 5, cacheReadTokens: 80 },
    })
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.usage).toEqual({
      inputTokens: 120,
      outputTokens: 10,
      cacheReadTokens: 80,
    })
  })

  it('listUnsettledNodeSessions 按 olderThanMs 过滤；按短名绑定只填空 sessionId', async () => {
    const d = await service.dispatch({ ticketId, nodeId: 'impl', orchestratorSessionId: 'main-1' })
    expect(await service.listUnsettledNodeSessions()).toEqual([]) // 还没 bind
    expect(await service.bindNodeChildByAgentName(d.agentName, 'child-9')).toBe(true)
    expect(await service.bindNodeChildByAgentName(d.agentName, 'child-10')).toBe(false) // 已绑定
    expect((await service.listUnsettledNodeSessions())[0]).toMatchObject({ ticketId, nodeId: 'impl', ref: { sessionId: 'child-9' } })
    expect(await service.listUnsettledNodeSessions({ olderThanMs: 60_000 })).toEqual([]) // 刚派发，不够老
    expect(await service.bindNodeChildByAgentName('no-such-name', 'child-x')).toBe(false)
  })

  it('bindNodeChildByAgentName 带 parentSessionId：跨项目同名短名只绑对应 main 的票', async () => {
    await service.dispatch({ ticketId, nodeId: 'impl', orchestratorSessionId: 'main-1' })
    const p2 = await service.createProject({ name: 'P2', defaultWorkflowId: 't-d3' })
    await service.setMainSession(p2.id, 'main-2', { hostAuthorized: true })
    const t2 = await service.createTicket({ projectId: p2.id, title: '第二项目票' })
    await service.dispatch({ ticketId: t2.id, nodeId: 'impl', orchestratorSessionId: 'main-2' })
    expect(await service.bindNodeChildByAgentName('t-1-impl-1', 'child-2', 'main-2')).toBe(true)
    const state = (await service.read()).state
    expect(state.tickets.find((t) => t.id === t2.id)!.nodeSessions!.impl!.sessionId).toBe('child-2')
    expect(state.tickets.find((t) => t.id === ticketId)!.nodeSessions!.impl!.sessionId).toBe('')
  })

  it('notifyResultMissing 同 fact 幂等（main 队列不按 read 隐藏）；不同 round/reason 新增', async () => {
    const a = await service.notifyResultMissing(ticketId, 'impl', 't-1-impl-1')
    expect(a).toMatchObject({ type: 'user_action_required', messageType: 'main.result_missing', recipient: 'main', status: 'pending', ticketId, ticketNumber: 1, read: false })
    expect(a!.detail).toContain('t-1-impl-1')
    const same = await service.notifyResultMissing(ticketId, 'impl')
    expect(same?.id).toBe(a!.id)
    await service.markInboxRead([a!.id])
    // 同一 ticket + node + round + reason：跨已读状态仍只留一条，避免 60s sweep 重复刷。
    expect((await service.notifyResultMissing(ticketId, 'impl'))?.id).toBe(a!.id)
    expect(await mainQueue()).toHaveLength(1)
    expect(await service.listInbox()).toEqual([])
    // 不同 round / reason 才允许新增一条。
    const b = await service.notifyResultMissing(ticketId, 'impl', undefined, { round: 2, reason: 'agent_yielded' })
    expect(b).toMatchObject({ type: 'user_action_required', messageType: 'main.result_missing', recipient: 'main', round: 2, status: 'pending' })
    expect(b!.id).not.toBe(a!.id)
    expect(b!.factKey).toContain(':agent_yielded')
  })
})

describe('settlement watcher', () => {
  function harness(extra: Partial<Parameters<typeof createSettlementWatcher>[0]> = {}) {
    let handler: ((info: SubagentEndInfo) => void) | undefined
    const w = createSettlementWatcher({ service, graceMs: 20, sweepAfterMs: null, sweepEveryMs: null, on: (h) => (handler = h, () => undefined), ...extra })
    return { w, emit: (info: SubagentEndInfo) => handler!(info) }
  }

  it('真机形状：lastAssistantMessage 是完整 message 对象（{role, content}）也能解析回写', async () => {
    await dispatchAndBind()
    const { w, emit } = harness()
    emit({
      id: 'child-1',
      name: 't-1-impl-1',
      lastAssistantMessage: { role: 'assistant', content: [{ type: 'text', text: '做完了\n<<<ALFLOW_RESULT>>> {"status":"completed","summary":"真机消息对象"}' }] },
    })
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.summary).toBe('真机消息对象')
    w.dispose()
  })

  it('真机形状：事件不带文本时，按 readSurface 的事件日志（events[].data.message）解析最后一条 assistant 消息', async () => {
    await dispatchAndBind()
    const readSurface = vi.fn(async () => ({
      session: { id: 'child-1' },
      events: [
        { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '任务' }] } } },
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '中间步骤' }] } } },
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"事件日志回写"}' }] } } },
        { type: 'turn/end', data: {} },
      ],
    }))
    const { w, emit } = harness({ readSurface })
    emit({ id: 'child-1' }) // 平台没带 lastAssistantMessage
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    expect(readSurface).toHaveBeenCalledWith('child-1')
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.summary).toBe('事件日志回写')
    w.dispose()
  })

  it('周期补扫：错过 subagent/end 事件（没订阅）也能回写', async () => {
    await dispatchAndBind()
    const readSurface = vi.fn(async () => ({ events: [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"周期补扫"}' }] } } }] }))
    const readSession = vi.fn(async () => ({ events: [{ type: 'turn/start' }, { type: 'turn/end' }] }))
    const { w } = harness({ on: undefined, readSurface, readSession, graceMs: 0, sweepAfterMs: null, sweepEveryMs: 20 })
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.summary).toBe('周期补扫')
    w.dispose()
  })

  it('兜底回写顺带落盘 token 用量', async () => {
    await dispatchAndBind()
    const readSurface = vi.fn(async () => ({ events: [] }))
    const readSession = vi.fn(async () => ({
      events: [
        {
          type: 'assistant/message',
          data: {
            message: { role: 'assistant', content: [{ type: 'text', text: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"用量回写"}' }] },
            usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 600, reasoningTokens: 30, totalTokens: 1050 },
          },
        },
        { type: 'turn/end', data: {} },
      ],
    }))
    const { w } = harness({ on: undefined, readSurface, readSession, graceMs: 0, sweepAfterMs: null, sweepEveryMs: 20 })
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 600,
      reasoningTokens: 30,
      totalTokens: 1050,
    })
    w.dispose()
  })

  it('sessionFinished：原始日志没有 turn/* 事件时，最后一条是 assistant 消息才算结束', () => {
    expect(sessionFinished([{ type: 'user/message' }, { type: 'assistant/message' }])).toBe(true)
    expect(sessionFinished([{ type: 'assistant/message' }, { type: 'tool/result' }])).toBe(false)
    expect(sessionFinished([{ type: 'turn/end' }, { type: 'turn/start' }])).toBe(false)
    expect(sessionFinished([])).toBe(false)
  })

  it('dispose 会取消 subagent/end 订阅', () => {
    const unsub = vi.fn()
    const w = createSettlementWatcher({ service, on: () => unsub, sweepAfterMs: null, sweepEveryMs: null })
    w.dispose()
    expect(unsub).toHaveBeenCalledTimes(1)
  })

  it('subagent/end 带结果块：宽限期后自动回写（source=fallback）', async () => {
    await dispatchAndBind()
    const { w, emit } = harness()
    emit({ id: 'child-1', name: 't-1-impl-1', lastAssistantMessage: [{ type: 'text', text: '做完了\n<<<ALFLOW_RESULT>>> {"status":"completed","summary":"自动回写"}' }] })
    expect(await service.listUnsettledNodeSessions()).toHaveLength(1) // 宽限期内不动
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    const st = (await service.read()).state
    expect(st.tickets[0]!.nodeSessions!.impl!.summary).toBe('自动回写')
    expect(st.activities.at(-1)).toMatchObject({ type: 'result', source: 'fallback' })
    w.dispose()
  })

  it('没有结果块：记 main.result_missing 提醒（用户收件箱不出现），不回写', async () => {
    await dispatchAndBind()
    const { w, emit } = harness()
    emit({ id: 'child-1', lastAssistantMessage: [{ type: 'text', text: '我做完了但没按格式' }] })
    await until(async () => (await mainQueue()).length === 1)
    expect(await service.listUnsettledNodeSessions()).toHaveLength(1)
    expect((await mainQueue())[0]).toMatchObject({ type: 'user_action_required', messageType: 'main.result_missing', recipient: 'main', status: 'pending', ticketId })
    expect(await service.listInbox()).toEqual([])
    w.dispose()
  })

  it('M31 自动续跑已接管（interruptedAt）：不再写「请手动回写」提醒', async () => {
    await dispatchAndBind()
    await service.markNodeInterrupted(ticketId, 'impl', { reason: 'gone' })
    const { w } = harness()
    await w.settle('child-1', '没有结果块')
    expect(await service.listInbox()).toEqual([])
    expect(await service.listUnsettledNodeSessions()).toEqual([])
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.interruptedAt).toBeDefined()
    w.dispose()
  })

  it('M27 没有结果块：同一轮重复结算只记一次日志（main 队列提醒不按 read 隐藏）', async () => {
    await dispatchAndBind()
    const logs: string[] = []
    const { w, emit } = harness({ log: (m) => logs.push(m) })
    emit({ id: 'child-1', lastAssistantMessage: [{ type: 'text', text: '做完了但没按格式' }] })
    await until(async () => (await mainQueue()).length === 1)
    await service.markInboxRead('all')
    await w.settle('child-1', '还是没有结果块')
    await w.settle('child-1', '还是没有结果块')
    expect(logs.filter((m) => m.includes('没有可解析'))).toHaveLength(1)
    w.dispose()
  })

  it('goal complete 但最后一轮没有 sentinel：从 goal 自动回写，不提醒用户', async () => {
    await dispatchAndBind()
    const readSession = vi.fn(async () => ({
      events: [
        { type: 'turn/start', seq: 1, data: {} },
        { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做完了，全部验证通过' }] } } },
        { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
        { type: 'goal/change', seq: 4, data: { operation: 'complete', goal: { phase: 'complete' } } },
      ],
    }))
    const readSurface = vi.fn(async () => ({ events: [] }))
    const { w, emit } = harness({ readSession, readSurface })
    emit({ id: 'child-1' })
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    const st = (await service.read()).state
    expect(st.tickets[0]!.nodeSessions!.impl!.summary).toContain('做完了')
    expect(st.activities.at(-1)).toMatchObject({ type: 'result', source: 'fallback' })
    expect(await service.listInbox()).toEqual([])
    w.dispose()
  })

  it('gate 节点 goal complete 但没有 verdict：不自动放行，main.result_missing 通知 main 补 verdict', async () => {
    await service.dispatch({ ticketId: gateTicketId, nodeId: 'review', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(gateTicketId, 'review', 'gate-child')
    const readSession = vi.fn(async () => ({
      events: [
        { type: 'turn/start', seq: 1, data: {} },
        { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '审查做完了' }] } } },
        { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
        { type: 'goal/change', seq: 4, data: { operation: 'complete', goal: { phase: 'complete' } } },
      ],
    }))
    const notifyParent = vi.fn(async (_ticketId: string, _text: string) => undefined)
    const { w, emit } = harness({ readSession, readSurface: async () => ({ events: [] }), notifyParent })
    emit({ id: 'gate-child' })
    await until(async () => (await mainQueue()).length === 1)
    await until(async () => notifyParent.mock.calls.length > 0)
    expect((await service.read()).state.tickets.find((t) => t.id === gateTicketId)!.nodeSessions!.review!.finishedAt).toBeUndefined()
    expect(notifyParent).toHaveBeenCalled()
    expect(String(notifyParent.mock.calls[0]?.[1])).toContain('verdict')
    expect((await mainQueue())[0]).toMatchObject({
      type: 'user_action_required', messageType: 'main.result_missing', recipient: 'main', status: 'pending', nodeId: 'review',
    })
    w.dispose()
  })

  it('turn/end error：自动按 failed 回写，并通知 main 决定重试 / 收口', async () => {
    await dispatchAndBind()
    const readSession = vi.fn(async () => ({
      events: [
        { type: 'turn/start', seq: 1, data: {} },
        { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '执行失败' }] } } },
        { type: 'turn/end', seq: 3, data: { reason: { kind: 'error', error: { message: 'transport failed' } } } },
      ],
    }))
    const notifyParent = vi.fn(async (_ticketId: string, _text: string) => undefined)
    const { w, emit } = harness({ readSession, readSurface: async () => ({ events: [] }), notifyParent })
    emit({ id: 'child-1' })
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    const st = (await service.read()).state
    expect(st.tickets[0]!.nodeSessions!.impl!.summary).toContain('执行出错：transport failed')
    expect(st.tickets[0]!.nodeSessions!.impl!.state).toBe('settled')
    expect(st.activities.at(-1)).toMatchObject({ type: 'result', source: 'fallback' })
    expect(st.activities.at(-1)!.text).toContain('[failed]')
    await until(async () => notifyParent.mock.calls.length > 0)
    expect(String(notifyParent.mock.calls[0]?.[1])).toContain('failed')
    expect(String(notifyParent.mock.calls[0]?.[1])).toContain('transport failed')
    w.dispose()
  })

  it('turn/end 运行时中断：标记 interrupted + 触发续跑，不按 failed 兜底回写', async () => {
    await dispatchAndBind()
    const readSession = vi.fn(async () => ({
      events: [
        { type: 'turn/start', seq: 1, data: {} },
        {
          type: 'assistant/message',
          seq: 2,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '最后一条无关文本' }] } },
        },
        {
          type: 'turn/end',
          seq: 3,
          data: {
            reason: {
              kind: 'error',
              error: { message: 'cannot get required service "workspaceRegistry" in inactive context' },
            },
          },
        },
      ],
    }))
    const resume = vi.fn(async () => ({ outcomes: [] }))
    const { w, emit } = harness({ readSession, readSurface: async () => ({ events: [] }), resume })
    emit({ id: 'child-1' })
    await until(async () => resume.mock.calls.length === 1)
    expect(resume).toHaveBeenCalledWith({ ticketId, nodeId: 'impl' })
    const st = (await service.read()).state
    const ref = st.tickets[0]!.nodeSessions!.impl!
    expect(ref.state).toBe('interrupted')
    expect(ref.interruptedAt).toBeDefined()
    expect(ref.finishedAt).toBeUndefined()
    expect(ref.summary).toBeUndefined()
    expect(st.activities.at(-1)).toMatchObject({ type: 'comment', actor: 'host' })
    expect(st.activities.at(-1)!.text).toContain('运行时中断')
    w.dispose()
  })

  it('非 gate pass：自动流转到唯一下一节点并标记等待派发，不发消息', async () => {
    await service.importWorkflow({
      templateId: 't-auto-advance',
      name: 'auto advance',
      version: '1',
      steps: [
        { id: 'a', title: 'A', assigneeRole: 'developer' },
        { id: 'b', title: 'B', assigneeRole: 'developer' },
      ],
      edges: [{ from: 'a', to: 'b' }],
    })
    const p = await service.createProject({ name: 'Auto', defaultWorkflowId: 't-auto-advance' })
    const t = await service.createTicket({ projectId: p.id, title: 'auto pass' })
    await service.moveTicket({ ticketId: t.id, to: 'a', actor: 'u' }).catch(() => undefined)
    await service.dispatch({ ticketId: t.id, nodeId: 'a', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(t.id, 'a', 'child-auto')
    const notifyParent = vi.fn(async (_ticketId: string, _text: string) => undefined)
    const { w, emit } = harness({
      readSession: async () => ({
        events: [
          { type: 'turn/start', seq: 1, data: {} },
          {
            type: 'assistant/message',
            seq: 2,
            data: {
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"A pass","verdict":"pass"}' }],
              },
            },
          },
          { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
        ],
      }),
      readSurface: async () => ({ events: [] }),
      notifyParent,
    })
    emit({ id: 'child-auto' })
    await until(async () => (await service.read()).state.tickets.find((x) => x.id === t.id)?.status === 'b')
    const after = (await service.read()).state.tickets.find((x) => x.id === t.id)!
    expect(after.autoAdvance).toMatchObject({ fromNodeId: 'a', toNodeId: 'b' })
    expect(notifyParent).not.toHaveBeenCalled()
    // main 派发目标节点后清掉“等待派发”标记。
    await service.dispatch({ ticketId: t.id, nodeId: 'b', orchestratorSessionId: 'main-1' })
    expect((await service.read()).state.tickets.find((x) => x.id === t.id)?.autoAdvance).toBeUndefined()
    w.dispose()
  })

  it('非 gate pass 不会把唯一的 reject 边当作下一节点自动推进', async () => {
    await service.importWorkflow({
      templateId: 't-auto-advance-reject',
      name: 'auto advance reject',
      version: '1',
      steps: [
        { id: 'a', title: 'A', assigneeRole: 'developer' },
        { id: 'fallback', title: '打回目标', assigneeRole: 'developer' },
      ],
      edges: [{ from: 'a', to: 'fallback', kind: 'reject' }],
    })
    const project = await service.createProject({ name: 'Auto reject', defaultWorkflowId: 't-auto-advance-reject' })
    const ticket = await service.createTicket({ projectId: project.id, title: 'auto reject pass' })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'a', orchestratorSessionId: 'main-1' })
    const result = await service.recordResult({
      ticketId: ticket.id,
      nodeId: 'a',
      status: 'completed',
      summary: 'A pass',
      verdict: 'pass',
    })
    // 图上只有这一条节点边，但它是 reject；pass 必须留在 A，等 main 判断或显式结束。
    expect(result.ticket.status).toBe('a')
  })

  it('gate pass：不自动推进，仍由 main 流转', async () => {
    await service.moveTicket({ ticketId: gateTicketId, to: 'review', actor: 'u' }).catch(() => undefined)
    await service.dispatch({ ticketId: gateTicketId, nodeId: 'review', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(gateTicketId, 'review', 'child-gate')
    const { w, emit } = harness({
      readSession: async () => ({
        events: [
          { type: 'turn/start', seq: 1, data: {} },
          {
            type: 'assistant/message',
            seq: 2,
            data: {
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"gate pass","verdict":"pass"}' }],
              },
            },
          },
          { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
        ],
      }),
      readSurface: async () => ({ events: [] }),
    })
    emit({ id: 'child-gate' })
    await until(async () => !!(await service.read()).state.tickets.find((x) => x.id === gateTicketId)?.nodeSessions?.review?.finishedAt)
    const after = (await service.read()).state.tickets.find((x) => x.id === gateTicketId)!
    expect(after.status).toBe('review')
    expect(after.autoAdvance).toBeUndefined()
    w.dispose()
  })

  it('没有可解析结果：轮次标 ended_no_result，snapshot 默认可见，重复 sweep 只通知一次', async () => {
    await dispatchAndBind()
    const notifyParent = vi.fn(async (_ticketId: string, _text: string) => undefined)
    const { w } = harness({
      on: undefined,
      readSession: async () => ({
        events: [
          { type: 'turn/start', seq: 1, data: {} },
          { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做完了但没按格式' }] } } },
          { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
        ],
      }),
      readSurface: async () => ({ events: [] }),
      graceMs: 0,
      sweepAfterMs: null,
      sweepEveryMs: 20,
      notifyParent,
    })
    await until(async () => notifyParent.mock.calls.length > 0)
    await new Promise((r) => setTimeout(r, 100))
    expect(notifyParent.mock.calls.length).toBe(1)
    const ref = (await service.read()).state.tickets[0]!.nodeSessions!.impl!
    expect(ref.state).toBe('ended_no_result')
    const snap = await service.orchestrationSnapshot()
    expect(snap.items.map((i) => i.reason)).toContain('ended_no_result')
    expect(snap.items.find((i) => i.reason === 'ended_no_result')?.suggestedAction).toContain('alflow_record_result')
    w.dispose()
  })

  it('没有结果且无法推导：父会话通知被调用（同时落 main.result_missing）', async () => {
    await dispatchAndBind()
    const notifyParent = vi.fn(async () => undefined)
    const { w, emit } = harness({ notifyParent })
    emit({ id: 'child-1', lastAssistantMessage: [{ type: 'text', text: '我做完了但没按格式' }] })
    await until(async () => (await mainQueue()).length === 1)
    await until(async () => notifyParent.mock.calls.length > 0)
    expect(notifyParent).toHaveBeenCalled()
    w.dispose()
  })

  it('已派发但未绑定：sweep 标 unbound，通知 main + main 队列', async () => {
    await service.dispatch({ ticketId, nodeId: 'impl', orchestratorSessionId: 'main-1' })
    const notifyParent = vi.fn(async (_ticketId: string, _text: string) => undefined)
    const { w } = harness({
      on: undefined,
      readSession: async () => ({ events: [] }),
      readSurface: async () => ({ events: [] }),
      graceMs: 0,
      sweepAfterMs: null,
      sweepEveryMs: 20,
      notifyParent,
    })
    await until(async () => (await mainQueue()).length === 1)
    await until(async () => notifyParent.mock.calls.length > 0)
    expect((await mainQueue())[0]).toMatchObject({
      type: 'user_action_required', messageType: 'main.result_missing', recipient: 'main', status: 'pending', nodeId: 'impl',
    })
    expect((await mainQueue())[0]!.factKey).toContain(':unbound')
    expect(notifyParent).toHaveBeenCalled()
    expect(String(notifyParent.mock.calls[0]?.[1])).toContain('unbound')
    expect(String(notifyParent.mock.calls[0]?.[1])).toContain('AlFlow 检查点')
    w.dispose()
  })

  it('卡住检测：turn/start 长时间没结束 → stuck + 通知 main', async () => {
    await dispatchAndBind()
    const started = Date.now()
    const notifyParent = vi.fn(async (_ticketId: string, _text: string) => undefined)
    const { w } = harness({
      on: undefined,
      readSession: async () => ({ events: [{ type: 'turn/start', time: started, data: {} }] }),
      readSurface: async () => ({ events: [] }),
      graceMs: 0,
      sweepAfterMs: null,
      sweepEveryMs: 20,
      stuckMs: 0,
      now: () => started + 20 * 60_000,
      notifyParent,
    })
    await until(async () => (await mainQueue()).length === 1)
    await until(async () => notifyParent.mock.calls.length > 0)
    expect((await mainQueue())[0]).toMatchObject({
      type: 'user_action_required', messageType: 'main.result_missing', recipient: 'main', status: 'pending', nodeId: 'impl',
    })
    expect((await mainQueue())[0]!.factKey).toContain(':stuck')
    const ref = (await service.read()).state.tickets[0]!.nodeSessions!.impl!
    expect(ref.state).toBe('stuck')
    expect(ref.stuckReason).toContain('turn 已开始')
    expect(notifyParent).toHaveBeenCalled()
    expect(String(notifyParent.mock.calls[0]?.[1])).toContain('stuck')
    w.dispose()
  })

  it('main 在宽限期内回写：兜底跳过，不重复、不提醒', async () => {
    await dispatchAndBind()
    const { w, emit } = harness()
    emit({ id: 'child-1', lastAssistantMessage: [{ type: 'text', text: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"兜底"}' }] })
    await service.recordResult({ ticketId, nodeId: 'impl', status: 'completed', summary: 'main 回写' })
    await new Promise((r) => setTimeout(r, 60))
    const st = (await service.read()).state
    expect(st.tickets[0]!.nodeSessions!.impl!.summary).toBe('main 回写')
    expect(st.activities.filter((a) => a.type === 'result')).toHaveLength(1)
    expect(await service.listInbox()).toEqual([])
    w.dispose()
  })

  it('main 还没 bind：按平台短名回填 sessionId 后兜底', async () => {
    const d = await service.dispatch({ ticketId, nodeId: 'impl', orchestratorSessionId: 'main-1' })
    const { w, emit } = harness()
    emit({ id: 'real-child', name: d.agentName, lastAssistantMessage: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"按名字找到"}' })
    await until(async () => (await service.read()).state.tickets[0]!.nodeSessions!.impl!.finishedAt !== undefined)
    const ref = (await service.read()).state.tickets[0]!.nodeSessions!.impl!
    expect(ref.sessionId).toBe('real-child')
    expect(ref.summary).toBe('按名字找到')
    w.dispose()
  })

  it('dispose 取消未触发的宽限计时', async () => {
    await dispatchAndBind()
    const { w, emit } = harness()
    emit({ id: 'child-1', lastAssistantMessage: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"x"}' })
    w.dispose()
    await new Promise((r) => setTimeout(r, 60))
    expect(await service.listUnsettledNodeSessions()).toHaveLength(1)
  })

  it('启动补扫：子会话已结束（turn/end 在最后）才处理，读 surface 解析', async () => {
    await dispatchAndBind()
    const readSurface = vi.fn(async () => ({ messages: [{ role: 'assistant', text: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"补扫回写"}' }] }))
    const readSession = vi.fn(async () => ({ events: [{ type: 'turn/start' }, { type: 'turn/end' }] }))
    const { w } = harness({ readSurface, readSession, graceMs: 0, sweepAfterMs: 20 })
    await until(async () => (await service.read()).state.tickets[0]!.nodeSessions!.impl!.finishedAt !== undefined)
    expect(readSession).toHaveBeenCalledWith('child-1')
    expect(readSurface).toHaveBeenCalledWith('child-1')
    expect((await service.read()).state.tickets[0]!.nodeSessions!.impl!.summary).toBe('补扫回写')
    w.dispose()
  })

  it('启动补扫：最后一个 turn 事件是 turn/start（还在跑）→ 跳过', async () => {
    await dispatchAndBind()
    const readSurface = vi.fn()
    const readSession = vi.fn(async () => ({ events: [{ type: 'turn/end' }, { type: 'turn/start' }] }))
    const { w } = harness({ readSurface, readSession, graceMs: 0, sweepAfterMs: 20 })
    await new Promise((r) => setTimeout(r, 80))
    expect(readSession).toHaveBeenCalled()
    expect(readSurface).not.toHaveBeenCalled()
    expect(await service.listUnsettledNodeSessions()).toHaveLength(1)
    w.dispose()
  })

  it('兜底回写后，之前「子代理结束但没有可解析结果」的 main 提醒按条件关闭（不改 read）', async () => {
    await dispatchAndBind()
    const reminder = await service.notifyResultMissing(ticketId, 'impl', 't-1-impl-1')
    expect(reminder?.read).toBe(false)
    const { w, emit } = harness()
    emit({ id: 'child-1', lastAssistantMessage: '<<<ALFLOW_RESULT>>> {"status":"completed","summary":"回写"}' })
    await until(async () => (await service.listUnsettledNodeSessions()).length === 0)
    const st = (await service.read()).state
    expect(st.inbox!.find((e) => e.id === reminder!.id)).toMatchObject({ status: 'resolved', read: false })
    w.dispose()
  })
})
