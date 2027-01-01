// 列表 / 看板 / 详情共用的执行状态：防止「列表待推进、详情待用户反馈」和
// 「测试 summary 里的 0 failed 被当成异常停止」这类回归。
import { describe, expect, it } from 'vitest'
import { classifyStopStatus, deriveExecutionStatus } from '../src/host/stop-status'
import type { NodeRoundView } from '../src/host/rounds'
import type { InboxEvent, Ticket, WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-exec-flow',
  name: 'exec flow',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审' },
    { id: 'ui-design', title: 'UI/UX 设计' },
    { id: 'code-review', title: '代码审查' },
    { id: 'qa-testing', title: '质量验收' },
    { id: 'merge', title: '代码合并', opens_pr: true, evidence: 'merge', requiresAcceptedCommit: true },
    { id: 'user-acceptance', title: '待用户验收', gate: true, assigneeRole: '' },
  ],
  edges: [],
}

function ticket(patch: Partial<Ticket> = {}): Ticket {
  return {
    id: 't-1',
    number: 87,
    projectId: 'p-1',
    title: '执行状态测试',
    description: '',
    status: 'ui-design',
    priority: 'medium',
    labels: [],
    workflowId: flow.templateId,
    workflowSteps: flow.steps,
    workflowEdges: flow.edges,
    version: 1,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    ...patch,
  }
}

function round(nodeId: string, patch: Partial<NodeRoundView> = {}): NodeRoundView {
  return {
    nodeId,
    agentName: `t-1-${nodeId}-1`,
    sessionId: `session-${nodeId}`,
    startedAt: 1000,
    round: 1,
    latest: true,
    live: false,
    ...patch,
  }
}

const staleFeedback: InboxEvent = {
  id: 'in-old',
  type: 'agent_message',
  kind: 'review',
  projectId: 'p-1',
  ticketId: 't-1',
  title: '需求评审完成：宠物图鉴 PRD 请验收',
  detail: '旧节点留言',
  actor: 't-87-req-review-1',
  read: false,
  createdAt: 2000,
  nodeId: 'req-review',
}

describe('deriveExecutionStatus（列表 / 看板 / 详情同一份状态）', () => {
  it('#87：只认平台 plan 事件判定 Plan 受限，不从 summary 文案猜；旧节点留言不冒充待用户反馈', () => {
    const t = ticket({ status: 'ui-design' })
    const rounds = [
      round('req-review', { finishedAt: 1500, verdict: 'pass', summary: '[completed/pass] 需求评审通过' }),
      round('ui-design', {
        finishedAt: 2500,
        verdict: undefined,
        summary: '[blocked] 未产出设计稿：会话被切到 plan 模式，exit_plan_mode 对子代理不可用',
      }),
    ]
    expect(classifyStopStatus({ ticket: t, rounds, unreadInbox: [staleFeedback] })).toBeUndefined()
    // 只有自然语言 summary、没有平台事件时，不能凭关键词替用户判成「待重新派发」。
    expect(deriveExecutionStatus({ ticket: t, rounds, unreadInbox: [staleFeedback] })).not.toMatchObject({
      reasonCode: 'plan_mode_limited',
    })
    expect(deriveExecutionStatus({
      ticket: t,
      rounds,
      unreadInbox: [staleFeedback],
      eventsBySession: {
        'session-ui-design': [
          { type: 'plan/mode', data: { active: true } },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ],
      },
    })).toMatchObject({
      kind: 'waiting_dispatch',
      label: '待重新派发',
      reasonCode: 'plan_mode_limited',
    })
  })

  it('#90：QA 通过的 summary 里出现「0 failed」也不能判成异常停止', () => {
    const t = ticket({ status: 'qa-testing' })
    const rounds = [
      round('qa-testing', {
        finishedAt: 2500,
        verdict: 'pass',
        summary: '[completed/pass] BQ 10 passed/0 failed；RTC 231/0；变异 5/5',
      }),
    ]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'waiting_advance',
      label: '等待推进',
    })
  })

  it('#85：当前节点没有轮次，不能拿别的节点上一轮冒充「等待推进」→ 待派发', () => {
    const t = ticket({ status: 'qa-testing' })
    const rounds = [
      round('code-review', { finishedAt: 2500, verdict: 'pass', summary: '[completed/pass] 复审通过' }),
    ]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'not_started',
      label: '待派发',
    })
  })

  it('#94：merge 节点没有轮次 → 待派发', () => {
    const t = ticket({ status: 'merge' })
    const rounds = [
      round('code-review', { finishedAt: 2500, verdict: 'pass', summary: '[completed/pass] 复审通过' }),
    ]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'not_started',
      label: '待派发',
    })
  })

  it('#95：user-acceptance 是用户 gate，不派发子代理 → 等待用户验收，不是待派发', () => {
    const t = ticket({ status: 'user-acceptance' })
    const rounds = [
      round('staging-deploy', { finishedAt: 2500, verdict: 'pass', summary: '[completed/pass] 预发布验证通过' }),
    ]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'waiting_feedback',
      label: '等待用户验收',
    })
  })

  it('#94：merge 节点没有轮次但 main 已手工合入（mergedAt）→ 等待推进', () => {
    const t = ticket({ status: 'merge', mergedAt: 2600, mergedRev: 'abc123' })
    const rounds = [
      round('code-review', { finishedAt: 2500, verdict: 'pass', summary: '[completed/pass] 复审通过' }),
    ]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'waiting_advance',
      label: '等待推进',
    })
  })

  it('#96：只合并了关联仓（mergedAt / mergedRev 为空、repositoryMerges 非空）→ 等待推进；无任何合并记录 → 待派发', () => {
    const rounds = [
      round('code-review', { finishedAt: 2500, verdict: 'pass', summary: '[completed/pass] 复审通过' }),
    ]
    const secondaryOnly = ticket({
      status: 'merge',
      repositoryMerges: { 'repo-b': { mergedRev: 'abc123', mergedAt: 2600, pushed: true } },
    })
    expect(deriveExecutionStatus({ ticket: secondaryOnly, rounds })).toMatchObject({
      kind: 'waiting_advance',
      label: '等待推进',
    })
    expect(deriveExecutionStatus({ ticket: ticket({ status: 'merge' }), rounds })).toMatchObject({
      kind: 'not_started',
      label: '待派发',
    })
  })

  it('#131：没有未结束轮次时，main-only 的未读 feedback 不再让用户看到待用户反馈；canonical user 待办才算', () => {
    const t = ticket({ status: 'merge' })
    const rounds = [
      round('code-review', { finishedAt: 2500, verdict: 'pass', summary: '[completed/pass] 复审通过' }),
    ]
    const feedback: InboxEvent = {
      id: 'in-main',
      type: 'agent_message',
      kind: 'feedback',
      projectId: 'p-1',
      ticketId: 't-1',
      title: '请确认真机验收口径',
      detail: 'main 需要用户确认后再继续',
      actor: 'main',
      read: false,
      createdAt: 2600,
      nodeId: 'code-review',
    }
    expect(classifyStopStatus({ ticket: t, rounds, unreadInbox: [feedback] })?.kind).not.toBe('waiting_feedback')
    const userFact = {
      ...feedback,
      id: 'u-1',
      recipient: 'user',
      status: 'pending',
      messageType: 'user.acceptance',
      whatUserMustDo: '请验收',
      action: { label: '去验收', target: { surface: 'ticket', ticketId: 't-1', focus: 'acceptance' } },
      revision: 1,
    } as unknown as InboxEvent
    expect(classifyStopStatus({ ticket: t, rounds, unreadInbox: [userFact] })).toMatchObject({
      kind: 'waiting_feedback',
      label: '待用户反馈',
    })
  })

  it('当前节点有未结束轮次 → 运行中', () => {
    const t = ticket({ status: 'dev-frontend' })
    const rounds = [round('dev-frontend', { finishedAt: undefined, live: true })]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({ kind: 'running', label: '运行中' })
  })

  it('当前节点轮次 fail → 待返工，不再显示笼统的异常停止', () => {
    const t = ticket({ status: 'code-review' })
    const rounds = [round('code-review', { finishedAt: 2500, verdict: 'fail', summary: '[completed/fail] 复审发现 P0' })]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'error_blocked',
      label: '待返工',
      detail: '本轮未通过：复审发现 P0',
    })
  })

  it('本轮通过后提示具体下一步节点，而不是重复一句“等待下一节点”', () => {
    const t = ticket({
      status: 'code-review',
      workflowEdges: [{ from: 'code-review', to: 'qa-testing', kind: 'forward' }],
    })
    const rounds = [round('code-review', { finishedAt: 2500, verdict: 'pass' })]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'waiting_advance',
      label: '等待推进',
      detail: '「代码审查」已通过，下一步：质量验收',
    })
  })

  it('父任务依赖子任务：当前节点没派发也显示等待子任务完成，不显示待派发', () => {
    const parent = ticket({ id: 'p-1', status: 'ui-design' })
    const child = ticket({ id: 'c-1', number: 88, parentId: 'p-1', status: 'qa-testing' })
    expect(deriveExecutionStatus({ ticket: parent, rounds: [], children: [child] })).toMatchObject({
      kind: 'waiting_children',
      label: '等待子任务完成',
    })
  })

  it('父任务当前轮次已结束但有未完成子任务 → 等待子任务完成', () => {
    const parent = ticket({ id: 'p-1', status: 'ui-design' })
    const rounds = [round('ui-design', { finishedAt: 1500, verdict: 'pass' })]
    const child = ticket({ id: 'c-1', number: 88, parentId: 'p-1', status: 'qa-testing' })
    expect(deriveExecutionStatus({ ticket: parent, rounds, children: [child] })).toMatchObject({
      kind: 'waiting_children',
      label: '等待子任务完成',
    })
  })

  it('父任务当前轮次还在跑 → 运行中，不被子任务覆盖', () => {
    const parent = ticket({ id: 'p-1', status: 'ui-design' })
    const rounds = [round('ui-design', { finishedAt: undefined, live: true })]
    const child = ticket({ id: 'c-1', number: 88, parentId: 'p-1', status: 'qa-testing' })
    expect(deriveExecutionStatus({ ticket: parent, rounds, children: [child] })).toMatchObject({ kind: 'running' })
  })

  it('子任务等待用户反馈 → 父任务显示「等待回复」（#30 §4.2：沿用 waiting_feedback，并列出是哪几张子任务）', () => {
    const parent = ticket({ id: 'p-1', status: 'ui-design' })
    const child = ticket({ id: 'c-1', number: 88, parentId: 'p-1', status: 'qa-testing', waitReason: 'waiting_human' })
    expect(deriveExecutionStatus({ ticket: parent, rounds: [], children: [child] })).toMatchObject({
      kind: 'waiting_feedback',
      label: '等待回复',
      detail: '子任务等待你的回复：#88',
    })
  })

  it('#30 父卡片徽标优先级：集成冲突 > 子任务阻塞 > 待集成 > 等待子任务完成；归档子任务不计', () => {
    const parent = ticket({ id: 'p-1', status: 'ui-design' })
    const done = ticket({ id: 'c-done', number: 1, parentId: 'p-1', status: 'done' })
    const blocked = ticket({ id: 'c-blocked', number: 2, parentId: 'p-1', status: 'blocked' })
    const running = ticket({ id: 'c-run', number: 3, parentId: 'p-1', status: 'qa-testing' })
    // 子任务阻塞 → danger 徽标，列出阻塞的子任务。
    expect(deriveExecutionStatus({ ticket: parent, rounds: [], children: [done, blocked, running] })).toMatchObject({
      kind: 'error_blocked',
      label: '子任务阻塞',
      detail: expect.stringContaining('#2'),
    })
    // 待集成（父 worktree 脏）在子任务不阻塞时显示。
    const deferred = ticket({
      id: 'p-1', status: 'ui-design',
      integration: { status: 'deferred', merged: [], skipped: [], deferredReason: '父任务 worktree 有 3 个未提交文件', updatedAt: 1 },
    })
    expect(deriveExecutionStatus({ ticket: deferred, rounds: [], children: [done, running] })).toMatchObject({
      kind: 'waiting_env',
      label: '待集成',
      detail: expect.stringContaining('3 个未提交文件'),
    })
    // 集成冲突优先于一切。
    const conflict = ticket({
      id: 'p-1', status: 'ui-design',
      integration: {
        status: 'conflict', merged: [], skipped: [], updatedAt: 2,
        conflict: { ticketId: 'c-run', number: 3, branch: 'alflow/t-3', files: ['a.ts', 'b.ts'], at: 2 },
      },
    })
    expect(deriveExecutionStatus({ ticket: conflict, rounds: [], children: [done, blocked, running] })).toMatchObject({
      kind: 'error_blocked',
      label: '集成冲突',
      detail: expect.stringContaining('a.ts'),
    })
    // 归档的阻塞子任务不计入。
    const archivedBlocked = { ...blocked, archived: true }
    expect(deriveExecutionStatus({ ticket: parent, rounds: [], children: [done, running, archivedBlocked] })).toMatchObject({
      kind: 'waiting_children',
      label: '等待子任务完成',
    })
  })

  it('#110：当前 merge 已 pass，旧节点残留的 open round 不能把票顶成已停止', () => {
    const t = ticket({ status: 'merge' })
    const rounds = [
      round('merge', { startedAt: 2000, finishedAt: 3000, verdict: 'pass', live: false }),
      round('nmx4by5o8', { startedAt: 4000, finishedAt: undefined, state: 'ended_no_result', live: false }),
    ]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'waiting_advance',
      label: '等待推进',
    })
  })

  it('#106：当前 QA 兜底失败优先于旧 dev 轮次，显示真实错误而不是 DSH 重启中断', () => {
    const t = ticket({ status: 'qa-testing' })
    const rounds = [
      round('qa-testing', {
        startedAt: 2000,
        finishedAt: 3000,
        resultSource: 'fallback',
        resultStatus: 'failed',
        summary: '执行出错：429 rate_limit_exceeded',
        live: false,
      }),
      round('dev-frontend', { startedAt: 4000, finishedAt: undefined, state: 'ended_no_result', live: false }),
    ]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({
      kind: 'error_blocked',
      detail: expect.stringContaining('429 rate_limit_exceeded'),
    })
  })

  it('#84：当前节点开始前的旧 review 留言不能把 staging 失败伪装成等待回复', () => {
    const t = ticket({ status: 'staging-deploy' })
    const rounds = [round('staging-deploy', {
      startedAt: 3000,
      finishedAt: 4000,
      verdict: 'fail',
      summary: '预发布验证未通过',
      live: false,
    })]
    const stale: InboxEvent = {
      ...staleFeedback,
      id: 'old-review',
      nodeId: undefined,
      detail: '几小时前已经推进过的设计问题',
      createdAt: 2000,
    }
    expect(deriveExecutionStatus({ ticket: t, rounds, unreadInbox: [stale] })).toMatchObject({
      kind: 'error_blocked',
      detail: expect.stringContaining('预发布验证未通过'),
    })
  })

  it('true running 优先于陈旧的 ended_no_result 状态', () => {
    const t = ticket({ status: 'ui-design' })
    const rounds = [round('ui-design', {
      startedAt: 2000,
      finishedAt: undefined,
      state: 'ended_no_result',
      live: true,
    })]
    expect(deriveExecutionStatus({ ticket: t, rounds })).toMatchObject({ kind: 'running' })
  })

  it('Plan 模式已结束但尚未回写 finishedAt 时显示待重新派发，而不是已停止', () => {
    const t = ticket({ status: 'ui-design' })
    const r = round('ui-design', { startedAt: 2000, finishedAt: undefined, state: 'ended_no_result', live: false })
    expect(deriveExecutionStatus({
      ticket: t,
      rounds: [r],
      eventsBySession: {
        'session-ui-design': [
          { type: 'plan/mode', data: { active: true } },
          { type: 'turn/start' },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ] as never,
      },
    })).toMatchObject({ kind: 'waiting_dispatch', label: '待重新派发' })
  })
})
