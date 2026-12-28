// 看板实时行（纯函数）：以票的状态为准，live 到了就补最新一行和解析后的 sessionId。
import { describe, expect, it } from 'vitest'
import { conversationToolLabel, executionDeviceLabel, hasRunningNode, keyOutputItems, newestFirst, processStepItems, processStepSummary, runningNodes, stoppedNodes, ticketStopBadge, toExecutionBadge, waitReasonOf } from '../client/api'
import type { LiveNode, TranscriptItem } from '../src/host/surface'
import type { InboxEvent, Ticket } from '../src/domain/types'

const ticket = (nodeSessions: Ticket['nodeSessions']): Ticket => ({
  id: 't1',
  projectId: 'p',
  number: 1,
  title: 'x',
  description: '',
  status: 'dev-frontend',
  priority: 'none',
  workflowId: 'wf',
  workflowSteps: [{ id: 'dev-frontend' }],
  workflowEdges: [],
  labels: [],
  version: 1,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  nodeSessions,
})

const running = { agentName: 'dev-1', sessionId: 's-dev', startedAt: 1, round: 1 }
const finished = { agentName: 'cr-1', sessionId: 's-cr', startedAt: 1, finishedAt: 2, round: 1 }

describe('runningNodes / hasRunningNode', () => {
  it('设备展示只用用户自定义名称；名称还没同步到也绝不显示设备码', () => {
    expect(executionDeviceLabel({ 'device-a': '公司的 Windows' }, 'device-a')).toBe('公司的 Windows')
    expect(executionDeviceLabel({}, 'device-a')).toBe('其他设备')
    expect(executionDeviceLabel({}, 'device-a')).not.toContain('device-a')
    expect(executionDeviceLabel({ 'device-a': '新名称' }, 'device-a', '旧名称')).toBe('新名称')
  })

  it('没有 finishedAt 的算运行中；全部完成则 false', () => {
    expect(hasRunningNode(ticket({ a: running }))).toBe(true)
    expect(hasRunningNode(ticket({ a: finished }))).toBe(false)
    expect(hasRunningNode(ticket(undefined))).toBe(false)
  })

  it('live 没到之前也按状态列出，给占位文字；按 nodeId 排序', () => {
    const rows = runningNodes(ticket({ 'ui-design': running, 'dev-frontend': { ...running, sessionId: '' } }))
    expect(rows.map(([id]) => id)).toEqual(['dev-frontend', 'ui-design'])
    expect(rows[0]![1]).toMatchObject({ agentName: 'dev-1', sessionId: '', running: true, lastLine: '正在启动子代理…' })
    expect(rows[1]![1]).toMatchObject({ sessionId: 's-dev', lastLine: '正在生成回复…' })
  })

  it('live 到了就用它的最新一行和解析后的 sessionId；已完成的节点不出现', () => {
    const live: Record<string, Record<string, LiveNode>> = {
      t1: {
        'ui-design': {
          agentName: 'dev-1',
          round: 1,
          sessionId: 'real-session-id',
          running: true,
          lastLine: 'run_code · 跑测试',
          lastText: '',
          toolCalls: 3,
          errors: 0,
        },
        'code-review': { agentName: 'cr-1', round: 1, sessionId: 's-cr', running: true, lastLine: 'x', lastText: '', toolCalls: 0, errors: 0 },
      },
    }
    const rows = runningNodes(ticket({ 'ui-design': running, 'code-review': finished }), live)
    expect(rows.map(([id]) => id)).toEqual(['ui-design'])
    expect(rows[0]![1].sessionId).toBe('real-session-id')
    expect(rows[0]![1].lastLine).toBe('run_code · 跑测试')
  })

  it('liveNodes 判定会话已经不在了（running=false）：不再显示运行行，哪怕没有 finishedAt', () => {
    const dead: LiveNode = {
      agentName: 'dev-1',
      round: 1,
      sessionId: 's-dev',
      running: false,
      lastLine: '会话已结束，未回写结果',
      lastText: '',
      toolCalls: 0,
      errors: 0,
    }
    expect(runningNodes(ticket({ 'dev-frontend': running }), { t1: { 'dev-frontend': dead } })).toEqual([])
    // 还没拿到 live 数据时保持原行为：先按状态列出来，等 liveNodes 回来说话。
    expect(runningNodes(ticket({ 'dev-frontend': running }), {})).toHaveLength(1)
  })

  it('stoppedNodes：没 finishedAt 且 liveNodes 说 running=false 的轮次，给看板卡片显示「已停止」', () => {
    const dead: LiveNode = { agentName: 'dev-1', round: 1, sessionId: 's-dev', running: false, lastLine: '会话已结束，未回写结果', lastText: '', toolCalls: 0, errors: 0 }
    const rows = stoppedNodes(ticket({ 'dev-frontend': running }), { t1: { 'dev-frontend': dead } })
    expect(rows.map(([id]) => id)).toEqual(['dev-frontend'])
    // 已完成的、还在跑的、live 还没回来的都不算「已停止」。
    expect(stoppedNodes(ticket({ 'dev-frontend': finished }), { t1: { 'dev-frontend': dead } })).toEqual([])
    expect(stoppedNodes(ticket({ 'dev-frontend': running }), { t1: { 'dev-frontend': { ...dead, running: true } } })).toEqual([])
    expect(stoppedNodes(ticket({ 'dev-frontend': running }), {})).toEqual([])
  })

  it('会话回复与工作步骤分开：只展示 text 回复，思考/工具/输出归入折叠的工作步骤', () => {
    const items: TranscriptItem[] = [
      { kind: 'task', text: '<system-reminder>…' },
      { kind: 'reasoning', text: '先看目录结构' },
      { kind: 'tool', tool: 'bash', text: 'ls' },
      { kind: 'result', text: '{"exitCode":0}', exitCode: 0 },
      { kind: 'text', text: '改完了，结论如下' },
    ]
    expect(keyOutputItems(items).map((x) => x.kind)).toEqual(['text'])
    expect(keyOutputItems(items).map((x) => x.text)).toEqual(['改完了，结论如下'])
    expect(processStepItems(items).map((x) => x.kind)).toEqual(['task', 'reasoning', 'tool', 'result'])
    expect(processStepSummary(items)).toBe('1 次工具调用 · 1 条思考')
    expect(conversationToolLabel('bash', 'ls')).toBe('运行命令')
    expect(conversationToolLabel('run_code', 'tools.read({})')).toBe('读取文件')
    expect(conversationToolLabel('unknown_tool', 'whatever')).toBe('工具调用')
  })

  it('newestFirst：执行记录按时间倒序，同时间戳保持原相对顺序', () => {
    expect(newestFirst([
      { text: '旧', at: 10 },
      { text: '同时间-1', at: 20 },
      { text: '同时间-2', at: 20 },
      { text: '新', at: 30 },
    ]).map((x) => x.text)).toEqual(['新', '同时间-1', '同时间-2', '旧'])
  })

  it('stuck / unbound / superseded：看板和等待原因不再一律显示「运行中」', () => {
    const stuck = { ...running, state: 'stuck' as const, stuckReason: 'turn 已开始 20 分钟未结束' }
    expect(runningNodes(ticket({ 'dev-frontend': stuck }))[0]![1].lastLine).toContain('卡住')
    expect(waitReasonOf(ticket({ 'dev-frontend': stuck }))).toBe('子代理长时间无进展')

    const unbound = { ...running, sessionId: '', bindPending: true }
    expect(waitReasonOf(ticket({ 'dev-frontend': unbound }))).toBe('子代理正在启动')

    const superseded = { ...running, supersededAt: 2 }
    expect(hasRunningNode(ticket({ 'dev-frontend': superseded }))).toBe(false)
    expect(runningNodes(ticket({ 'dev-frontend': superseded }))).toEqual([])
    const dead: LiveNode = {
      agentName: 'dev-1',
      round: 1,
      sessionId: 's-dev',
      running: false,
      state: 'stuck',
      stuckReason: 'turn 已开始 20 分钟未结束',
      lastLine: '',
      lastText: '',
      toolCalls: 0,
      errors: 0,
    }
    expect(stoppedNodes(ticket({ 'dev-frontend': superseded }), { t1: { 'dev-frontend': dead } })).toEqual([])
  })

  it('ended_no_result：live 说在跑就按运行中；live 没回先不判死', () => {
    const ended = { ...running, state: 'ended_no_result' as const }
    expect(hasRunningNode(ticket({ 'dev-frontend': ended }))).toBe(true)
    expect(runningNodes(ticket({ 'dev-frontend': ended }))).toEqual([])
    expect(stoppedNodes(ticket({ 'dev-frontend': ended }))).toEqual([])
    expect(ticketStopBadge(ticket({ 'dev-frontend': ended }))).toBeUndefined()
    expect(waitReasonOf(ticket({ 'dev-frontend': ended }))).toBeUndefined()

    const liveRunning = {
      t1: {
        'dev-frontend': {
          agentName: 'dev-1', round: 1, sessionId: 's-dev', running: true,
          lastLine: 'run_code · 跑测试', lastText: '', toolCalls: 3, errors: 0,
        },
      },
    }
    expect(runningNodes(ticket({ 'dev-frontend': ended }), liveRunning).map(([id]) => id)).toEqual(['dev-frontend'])
    expect(stoppedNodes(ticket({ 'dev-frontend': ended }), liveRunning)).toEqual([])
    expect(ticketStopBadge(ticket({ 'dev-frontend': ended }), liveRunning.t1)).toBeUndefined()
    expect(waitReasonOf(ticket({ 'dev-frontend': ended }), liveRunning)).toBeUndefined()

    const dead: LiveNode = {
      agentName: 'dev-1', round: 1, sessionId: 's-dev', running: false,
      state: 'ended_no_result', lastLine: '', lastText: '', toolCalls: 0, errors: 0,
    }
    const liveDead = { t1: { 'dev-frontend': dead } }
    expect(runningNodes(ticket({ 'dev-frontend': ended }), liveDead)).toEqual([])
    expect(stoppedNodes(ticket({ 'dev-frontend': ended }), liveDead).map(([id]) => id)).toEqual(['dev-frontend'])
    expect(ticketStopBadge(ticket({ 'dev-frontend': ended }), liveDead.t1)).toMatchObject({ kind: 'stopped' })
    expect(waitReasonOf(ticket({ 'dev-frontend': ended }), liveDead)).toBe('子代理已结束但未提交结果')
  })

  it('刚派发未绑定：60s 内不报异常，超过才报', () => {
    const unbound = { ...running, sessionId: '', bindPending: true, startedAt: 1_000 }
    expect(ticketStopBadge(ticket({ 'dev-frontend': unbound }), undefined, [], 1_000)).toBeUndefined()
    expect(ticketStopBadge(ticket({ 'dev-frontend': unbound }), undefined, [], 61_000)).toMatchObject({
      kind: 'error_blocked',
      label: '异常阻塞',
      detail: '子代理超过 1 分钟仍未启动',
    })
    expect(waitReasonOf(ticket({ 'dev-frontend': unbound }))).toBe('子代理正在启动')
  })

  it('ticketStopBadge：列表与看板统一区分待用户反馈 / 等待环境 / 异常阻塞 / 已停止，done 票不显示', () => {
    const feedback: InboxEvent = {
      id: 'in-1',
      type: 'agent_message',
      kind: 'feedback',
      projectId: 'p1',
      ticketId: 't1',
      title: '请选 A/B/C 方案',
      detail: '详见设计稿',
      actor: 'agent',
      read: false,
      createdAt: 1000,
    }
    expect(ticketStopBadge(ticket({}), undefined, [feedback])).toMatchObject({ kind: 'waiting_feedback', label: '待用户反馈', detail: '请选 A/B/C 方案' })
    expect(ticketStopBadge({ ...ticket({}), waitReason: 'waiting_human' })).toMatchObject({ kind: 'waiting_feedback', label: '待用户反馈' })
    expect(ticketStopBadge({
      ...ticket({}),
      waitReason: 'waiting_human',
      openQuestions: [{ id: 'q-1', question: '线上回调地址是什么？', blocking: true }],
    })).toMatchObject({
      kind: 'waiting_feedback',
      label: '待用户反馈',
      detail: '线上回调地址是什么？',
    })
    // 只有真实存在 waiting/provisioning 租约才算等待环境；裸 waitReason 是陈旧状态，不能继续显示。
    expect(ticketStopBadge({ ...ticket({}), waitReason: 'waiting_env' })).toBeUndefined()
    expect(ticketStopBadge({ ...ticket({}), env: { status: 'waiting', requestedAt: 1 } })).toMatchObject({ kind: 'waiting_env', label: '等待环境' })
    expect(ticketStopBadge({ ...ticket({}), worktree: { path: '/tmp/wt', branch: 'alflow/t-1', base: 'main', setupFailed: true } })).toMatchObject({ kind: 'error_blocked', label: '异常阻塞' })
    expect(ticketStopBadge({ ...ticket({}), status: 'blocked' })).toMatchObject({ kind: 'error_blocked', label: '异常阻塞' })

    const deadErr: LiveNode = {
      agentName: 'dev-1', round: 1, sessionId: 's-1', running: false,
      stopKind: 'error_blocked', stopLabel: '异常阻塞', stopDetail: '执行出错：400 max_tokens',
      lastLine: '', lastText: '', toolCalls: 0, errors: 1,
    }
    expect(ticketStopBadge(ticket({ 'dev-frontend': running }), { 'dev-frontend': deadErr })).toMatchObject({ kind: 'error_blocked', label: '异常阻塞', detail: '执行出错：400 max_tokens' })

    const deadStop: LiveNode = {
      agentName: 'dev-1', round: 1, sessionId: 's-1', running: false,
      stopKind: 'stopped', stopLabel: '已停止', stopDetail: 'DSH 重启中断',
      lastLine: '', lastText: '', toolCalls: 0, errors: 0,
    }
    expect(ticketStopBadge(ticket({ 'dev-frontend': running }), { 'dev-frontend': deadStop })).toMatchObject({ kind: 'stopped', label: '已停止', detail: 'DSH 重启中断' })
    expect(ticketStopBadge({ ...ticket({}), status: 'done', waitReason: 'waiting_human' })).toBeUndefined()
  })

  it('旧节点 / 旧轮次的 feedback 不再让当前节点显示待用户反馈', () => {
    const current = { ...running, startedAt: 3000 }
    const feedback: InboxEvent = {
      id: 'in-old',
      type: 'agent_message',
      kind: 'feedback',
      projectId: 'p1',
      ticketId: 't1',
      title: '底部导航栏 PRD 已出，请确认 Q1',
      detail: '旧节点留言',
      actor: 'agent',
      read: false,
      createdAt: 2000,
      nodeId: 'req-review',
    }
    expect(ticketStopBadge(ticket({ 'dev-frontend': current }), undefined, [feedback])).toBeUndefined()

    const currentFeedback = { ...feedback, id: 'in-new', nodeId: 'dev-frontend', createdAt: 4000 }
    expect(ticketStopBadge(ticket({ 'dev-frontend': current }), undefined, [currentFeedback])).toMatchObject({
      kind: 'waiting_feedback',
      detail: '底部导航栏 PRD 已出，请确认 Q1',
    })
  })

  it('toExecutionBadge：保留真实等待状态，只把 stopped/error 归入异常停止', () => {
    expect(toExecutionBadge({ kind: 'waiting_feedback', label: '待用户反馈', detail: '请选 A/B/C 方案' })).toEqual({
      kind: 'waiting_feedback',
      label: '等待回复',
      detail: '请选 A/B/C 方案',
    })
    expect(toExecutionBadge({ kind: 'waiting_env', label: '等待环境', detail: '测试环境准备中' })).toMatchObject({
      kind: 'waiting_env',
      label: '等待环境',
    })
    expect(toExecutionBadge({ kind: 'stopped', label: '已停止', detail: 'DSH 重启中断' })).toMatchObject({
      kind: 'stopped',
      label: '已停止',
    })
    expect(toExecutionBadge({ kind: 'error_blocked', label: '异常阻塞', detail: '子代理会话未绑定' })).toMatchObject({
      kind: 'error_blocked',
      label: '异常停止',
    })
    expect(toExecutionBadge(undefined)).toBeUndefined()
  })
})
