// 节点停止状态分类（纯硬信号）+ 继续执行（直投子代理 + 方案 B 自动回退 main）+ 停用重启自动系统消息。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { classifyStopStatus } from '../src/host/stop-status'
import { continueTicketNode } from '../src/host/ticket-session'
import type { NodeRoundView } from '../src/host/rounds'
import type { InboxEvent, Ticket, WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-stop-flow',
  name: 'stop flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'review', title: '审查' },
  ],
  edges: [{ from: 'dev', to: 'review' }],
}

function baseTicket(patch: Partial<Ticket> = {}): Ticket {
  return {
    id: 't-1',
    number: 1,
    projectId: 'p-1',
    title: '停止状态测试',
    description: '',
    status: 'dev',
    priority: 'medium',
    labels: [],
    workflowId: 't-stop-flow',
    workflowSteps: flow.steps,
    workflowEdges: flow.edges,
    version: 1,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    ...patch,
  }
}

function openRound(patch: Partial<NodeRoundView> = {}): NodeRoundView {
  return {
    nodeId: 'dev',
    agentName: 't-1-dev-1',
    sessionId: 'child-1',
    startedAt: 1000,
    round: 1,
    latest: true,
    live: false,
    ...patch,
  }
}

describe('classifyStopStatus（纯硬信号）', () => {
  it('#131 待用户反馈：只认 canonical user pending 待办 + waiting_human/openQuestions + 平台原生等待', () => {
    const fact = {
      id: 'u-1',
      type: 'agent_message',
      projectId: 'p-1',
      ticketId: 't-1',
      title: '验收交付物',
      detail: '详情只给处理区',
      whatUserMustDo: '请验收',
      actor: 'user',
      read: false,
      createdAt: 2000,
      recipient: 'user',
      status: 'pending',
      messageType: 'user.acceptance',
      action: { label: '去验收', target: { surface: 'ticket', ticketId: 't-1', focus: 'acceptance' } },
      revision: 1,
    } as unknown as InboxEvent
    const s1 = classifyStopStatus({ ticket: baseTicket(), rounds: [openRound()], unreadInbox: [fact] })
    expect(s1).toMatchObject({ kind: 'waiting_feedback', label: '待用户反馈', detail: '有需要你处理的待办', feedbackInboxId: 'u-1', feedbackFocus: 'acceptance', canContinue: true })
    // A-7：状态条不复制 whatUserMustDo / detail 正文
    expect(s1?.detail).not.toBe('请验收')
    expect(JSON.stringify(s1)).not.toContain('详情只给处理区')

    // legacy 未读 feedback 留言不再让用户详情显示“待用户反馈”
    const legacy: InboxEvent[] = [
      {
        id: 'in-1',
        type: 'agent_message',
        kind: 'feedback',
        projectId: 'p-1',
        ticketId: 't-1',
        title: '请确认 3 个口径',
        detail: '详见 PRD',
        actor: 'agent',
        read: false,
        createdAt: 2000,
      },
    ]
    const sLegacy = classifyStopStatus({ ticket: baseTicket(), rounds: [openRound()], unreadInbox: legacy })
    expect(sLegacy?.kind).not.toBe('waiting_feedback')

    // main-only / log / 缺字段事实同样不算
    const mainFact = { ...fact, id: 'm-1', recipient: 'main' } as unknown as InboxEvent
    const missing = { ...fact, id: 'bad-1', whatUserMustDo: '' } as unknown as InboxEvent
    expect(classifyStopStatus({ ticket: baseTicket(), rounds: [openRound()], unreadInbox: [mainFact, missing] })?.kind).not.toBe('waiting_feedback')

    // #131 审查 N4：复用 canonical 准入——畸形 target（缺 focus / 缺 projectId / 非 http(s) / 非 URL）不得显示待用户反馈
    const badTargets: unknown[] = [
      { surface: 'ticket', ticketId: 't-1' },
      { surface: 'project', focus: 'main-settings' },
      { surface: 'external', url: 'javascript:alert(1)' },
      { surface: 'external', url: 'not a url' },
      { surface: 'external', url: '/relative' },
      {},
      null,
    ]
    for (const [index, target] of badTargets.entries()) {
      const malformed = { ...fact, id: `bad-target-${index}`, action: { label: '去处理', target } } as unknown as InboxEvent
      const status = classifyStopStatus({ ticket: baseTicket(), rounds: [openRound()], unreadInbox: [malformed] })
      expect(status?.kind, JSON.stringify(target)).not.toBe('waiting_feedback')
    }
    const external = {
      ...fact,
      id: 'u-external',
      action: { label: '打开通知', target: { surface: 'external', url: 'https://example.com/notice' } },
    } as unknown as InboxEvent
    expect(classifyStopStatus({ ticket: baseTicket(), rounds: [openRound()], unreadInbox: [external] })).toMatchObject({
      kind: 'waiting_feedback',
      feedbackInboxId: 'u-external',
      canContinue: true,
    })

    const s2 = classifyStopStatus({
      ticket: baseTicket({
        waitReason: 'waiting_human',
        openQuestions: [{ id: 'q-1', question: '登录回调地址用测试服还是正式服？', blocking: true }],
      }),
      rounds: [openRound()],
    })
    expect(s2).toMatchObject({ kind: 'waiting_feedback', label: '待用户反馈', detail: '任务正在等待你的确认或回复' })
    expect(s2?.feedbackTitle).toBe('登录回调地址用测试服还是正式服？')

    // 子代理 ALFLOW_RESULT.questions 归 main 队列，不再推导用户等待
    const s3 = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound()],
      eventsBySession: {
        'child-1': [
          { type: 'turn/start', time: 1000 },
          {
            type: 'assistant/message',
            data: {
              message: {
                role: 'assistant',
                content: '<<<ALFLOW_RESULT>>>\n{"status":"blocked","summary":"缺配置","questions":["线上回调地址是什么？"]}\n<<<END_ALFLOW_RESULT>>>',
              },
            },
          },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ],
      },
    })
    expect(s3?.kind).not.toBe('waiting_feedback')

    // 平台原生用户输入等待仍保留
    const s4 = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound()],
      eventsBySession: {
        'child-1': [
          { type: 'turn/start', time: 1000 },
          {
            type: 'assistant/message',
            data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'request_user_input' }] } },
          },
        ],
      },
    })
    expect(s4).toMatchObject({ kind: 'waiting_feedback', label: '待用户反馈' })
  })

  it('旧节点 / 旧轮次的未读 feedback 不应让当前节点显示待用户反馈', () => {
    const stale: InboxEvent = {
      id: 'in-old',
      type: 'agent_message',
      kind: 'feedback',
      projectId: 'p-1',
      ticketId: 't-1',
      title: '底部导航栏 PRD 已出，请确认 Q1',
      detail: '旧节点留言',
      actor: 'agent',
      read: false,
      createdAt: 2000,
      nodeId: 'review',
    }
    const current = openRound({ live: true, startedAt: 3000 })
    expect(classifyStopStatus({ ticket: baseTicket(), rounds: [current], unreadInbox: [stale] })).toBeUndefined()

    const sameNodeOld = { ...stale, id: 'in-old-2', nodeId: 'dev', createdAt: 2000 }
    expect(classifyStopStatus({ ticket: baseTicket(), rounds: [current], unreadInbox: [sameNodeOld] })).toBeUndefined()
  })

  it('用户已在会话里回复（userRepliedAt）：旧 questions / waiting_human 不再算待用户反馈', () => {
    const repliedRound = openRound({ userRepliedAt: 2000 })
    const events = {
      'child-1': [
        { type: 'turn/start', time: 1000 },
        {
          type: 'assistant/message',
          data: {
            message: {
              role: 'assistant',
              content: '<<<ALFLOW_RESULT>>>\n{"status":"blocked","summary":"缺配置","questions":["线上回调地址是什么？"]}\n<<<END_ALFLOW_RESULT>>>',
            },
          },
        },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ],
    }
    const waitHuman = classifyStopStatus({ ticket: baseTicket({ waitReason: 'waiting_human' }), rounds: [repliedRound] })
    const withQuestions = classifyStopStatus({ ticket: baseTicket(), rounds: [repliedRound], eventsBySession: events })
    expect(waitHuman?.kind).not.toBe('waiting_feedback')
    expect(withQuestions?.kind).not.toBe('waiting_feedback')
  })

  it('纯硬信号：自然语言里带问号但没有硬信号时，不误判为待用户反馈，而是已停止', () => {
    const s = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound()],
      eventsBySession: {
        'child-1': [
          { type: 'turn/start', time: 1000 },
          { type: 'assistant/message', data: { message: { role: 'assistant', content: '你觉得这个方案可以吗？请告诉我？' } } },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ],
      },
    })
    expect(s).toMatchObject({ kind: 'stopped', label: '已停止', canContinue: true })
  })

  it('等待环境：单独分类为 waiting_env', () => {
    const s1 = classifyStopStatus({ ticket: baseTicket({ waitReason: 'waiting_env' }), rounds: [] })
    expect(s1).toMatchObject({ kind: 'waiting_env', label: '等待环境', canContinue: false })

    const s2 = classifyStopStatus({
      ticket: baseTicket({ env: { status: 'waiting', requestedAt: 1000 } }),
      rounds: [],
    })
    expect(s2).toMatchObject({ kind: 'waiting_env', label: '等待环境', canContinue: false })
  })

  it('异常阻塞：turn/end error、goal failed、setupFailed、stuck、bindPending 均命中', () => {
    const sErr = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound()],
      eventsBySession: {
        'child-1': [
          { type: 'turn/start', time: 1000 },
          { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '429 rate limit' } } } },
        ],
      },
    })
    expect(sErr).toMatchObject({ kind: 'error_blocked', label: '异常阻塞', canContinue: true })
    expect(sErr?.detail).toContain('429 rate limit')

    const sGoal = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound()],
      eventsBySession: {
        'child-1': [{ type: 'goal/change', data: { goal: { phase: 'failed' } } }],
      },
    })
    expect(sGoal).toMatchObject({ kind: 'error_blocked', label: '异常阻塞' })

    const sSetup = classifyStopStatus({
      ticket: baseTicket({ worktree: { path: '/tmp/wt', branch: 'alflow/t-1', base: 'main', setupFailed: true } }),
      rounds: [],
    })
    expect(sSetup).toMatchObject({ kind: 'error_blocked', label: '异常阻塞' })

    const sUnbound = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound({ sessionId: '', bindPending: true, live: undefined })],
    })
    expect(sUnbound).toMatchObject({ kind: 'error_blocked', label: '异常阻塞' })
  })

  it('已停止：DSH 重启中断（mid-turn 无 error）、手动中断、离线均清晰归为 stopped 且可继续执行', () => {
    const sRestart = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound({ live: false })],
      eventsBySession: {
        'child-1': [
          { type: 'turn/start', time: 1000 },
          { type: 'tool/call', time: 1500 },
        ],
      },
    })
    expect(sRestart).toMatchObject({ kind: 'stopped', label: '已停止', canContinue: true })
    expect(sRestart?.detail).toContain('DSH 重启')

    const sManual = classifyStopStatus({
      ticket: baseTicket(),
      rounds: [openRound({ interruptedAt: 2000, live: false })],
    })
    expect(sManual).toMatchObject({ kind: 'stopped', label: '已停止', detail: '运行时中断，可继续执行', canContinue: true })
  })
})

describe('continueTicketNode（直投原运行子代理 + 方案 B 自动回退 main）', () => {
  let root: string
  let service: WorkbenchService
  let projectId: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-continue-'))
    service = new WorkbenchService(createStore(root))
    await service.importWorkflow(flow)
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-stop-flow' })
    projectId = p.id
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('优先直接通过 subagents.prompt 发给原运行的子代理，并恢复轮次状态', async () => {
    const t = await service.createTicket({ projectId, title: '重启续跑', creatorSessionId: 'main-creator' })
    await service.dispatch({ ticketId: t.id, nodeId: 'dev', orchestratorSessionId: 'main-creator' })
    await service.bindNodeChild(t.id, 'dev', 'child-dev-1')

    const subPrompt = vi.fn().mockResolvedValue({ messageId: 'm1' })
    const mainPrompt = vi.fn().mockResolvedValue({ accepted: true })
    const ctx = {
      get(name: string) {
        if (name === 'subagents') return { prompt: subPrompt }
        if (name === 'sessionController') return { prompt: mainPrompt }
        if (name === 'agents') return { get: () => undefined }
        return undefined
      },
    }

    const r = await continueTicketNode({ service, ctx }, { ticketId: t.id })
    expect(r.via).toBe('subagent')
    expect(r.sessionId).toBe('child-dev-1')
    expect(subPrompt).toHaveBeenCalledTimes(1)
    expect(subPrompt.mock.calls[0]![0].childSessionId).toBe('child-dev-1')
    expect(mainPrompt).not.toHaveBeenCalled()
    expect(r.ticket.nodeSessions?.dev?.state).toBe('running')
  })

  it('方案 B：一次性子代理抛 not-resumable 时，自动回退发给创建者 main', async () => {
    const t = await service.createTicket({ projectId, title: '一次性子代理回退', creatorSessionId: 'main-creator' })
    await service.dispatch({ ticketId: t.id, nodeId: 'dev', orchestratorSessionId: 'main-creator' })
    await service.bindNodeChild(t.id, 'dev', 'child-oneshot')

    const subPrompt = vi.fn().mockRejectedValue(Object.assign(new Error('one-shot subagent'), { code: 'subagent/not-resumable' }))
    const mainPrompt = vi.fn().mockResolvedValue({ accepted: true })
    const ctx = {
      get(name: string) {
        if (name === 'subagents') return { prompt: subPrompt }
        if (name === 'sessionController') return { prompt: mainPrompt }
        if (name === 'agents') return { get: () => undefined }
        return undefined
      },
    }

    const r = await continueTicketNode({ service, ctx }, { ticketId: t.id })
    expect(r.via).toBe('main_fallback')
    expect(r.sessionId).toBe('main-creator')
    expect(r.fallbackReason).toContain('one-shot')
    expect(subPrompt).toHaveBeenCalledTimes(1)
    expect(mainPrompt).toHaveBeenCalledTimes(1)
    expect(mainPrompt.mock.calls[0]![0].sessionId).toBe('main-creator')
    expect(mainPrompt.mock.calls[0]![0].content[0].text).toContain('自动转交 main')
  })

  it('运行时中断交给 durable runtime；旧的可见恢复 watcher 关闭，闭 turn 工作改走宿主持久工作项', async () => {
    const src = await readFile(new URL('../dsh/server.ts', import.meta.url), 'utf8')
    const workerSrc = await readFile(new URL('../src/host/work-obligation-worker.ts', import.meta.url), 'utf8')
    expect(src).not.toContain('createAutoResumeWatcher(')
    expect(src).toContain('createWorkObligationWorker(')
    expect(workerSrc).toContain('deps.service.syncWorkObligations(')
    expect(src).toContain('await runtimeRecovery.runOnce()')
    expect(src).toContain('currentInitiator')
    expect(src).not.toContain('runHostSubagentStart')
    expect(src).toContain('getSubagents: () => PlatformServices.subagents(scoped)')
    expect(src).not.toContain('宿主没有 subagents 服务，无法启用自动派发 worker')
    expect(src).not.toContain('notifyParent:')
  })
})
