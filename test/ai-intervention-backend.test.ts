// #155 · AI 介入频率：后端宿主侧判定 / 审计 / blocked 四要素。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { blockedFailureDetail, blockedFailureTitle, judgeAiIntervention, normalizeBlockedReportInput } from '../src/domain/ai-intervention-gate'
import { buildAiInterventionHint } from '../src/domain/launch'
import { classifyStopStatus, deriveExecutionStatus } from '../src/host/stop-status'
import { roundViews } from '../src/host/rounds'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-ai-intervention',
  name: 'ai intervention flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'review', title: '评审' },
  ],
  edges: [{ from: 'dev', to: 'review' }],
}

let root: string
let service: WorkbenchService
let projectId: string
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-ai-intervention-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-ai-intervention' })).id
  ticketId = (await service.createTicket({ projectId, title: 'AI 介入频率', creatorSessionId: 'main-1' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const readTicket = async () => (await service.read()).state.tickets.find((t) => t.id === ticketId)!
const readState = async () => (await service.read()).state
const aiDecisions = async () => (await readState()).activities.filter((a) => a.ticketId === ticketId && a.type === 'ai_decision')

const validReport = {
  where: 'dev 节点缺审核材料',
  tried: [{ attempt: '查找上游产出', outcome: '上游没有可用的审核材料', evidence: 'docs 目录无对应文件' }],
  why: '缺少必要输入，无法自行补齐',
  whatYouMustDo: '请补充审核材料后回复我继续',
}

describe('#155 · 全局 AI 介入频率设置', () => {
  it('默认有疑必问；非法值 422 不改；null 恢复默认', async () => {
    expect((await service.getSettings()).aiIntervention).toBeUndefined()
    await service.updateSettings({ aiIntervention: 'autonomous' })
    expect((await service.getSettings()).aiIntervention).toBe('autonomous')
    await expect(service.updateSettings({ aiIntervention: 'sometimes' as never })).rejects.toMatchObject({ code: 'invalid_ai_intervention' })
    expect((await service.getSettings()).aiIntervention).toBe('autonomous')
    await service.updateSettings({ aiIntervention: null })
    expect((await service.getSettings()).aiIntervention).toBeUndefined()
  })

  it('改档不回溯：已存在的 waiting_human / openQuestion 保持', async () => {
    await service.askUser(ticketId, '旧问题：回调地址用哪个？')
    await service.updateSettings({ aiIntervention: 'autonomous' })
    const ticket = await readTicket()
    expect(ticket.waitReason).toBe('waiting_human')
    expect(ticket.openQuestions?.length).toBe(1)
    const pending = (await readState()).inbox!.filter((e) => e.ticketId === ticketId && e.messageType === 'user.question' && (e.status ?? 'pending') === 'pending')
    expect(pending.length).toBe(1)
  })
})

describe('#155 · 共享判定函数 judgeAiIntervention', () => {
  it('全自动一律自决（含关键决策四类）；key_only 只对关键决策问；有疑必问始终问', () => {
    expect(judgeAiIntervention('autonomous', undefined).action).toBe('self_decide')
    expect(judgeAiIntervention('autonomous', { keyDecision: true, keyCategory: 'K2' }).action).toBe('self_decide')
    expect(judgeAiIntervention('key_only', { keyDecision: true, keyCategory: 'K1' }).action).toBe('ask')
    expect(judgeAiIntervention('key_only', { keyDecision: false }).action).toBe('self_decide')
    // 拿不准 → 保守按关键决策问用户（PRD §4.2 硬规则 3）
    expect(judgeAiIntervention('key_only', undefined).action).toBe('ask')
    expect(judgeAiIntervention('ask_on_doubt', { keyDecision: false }).action).toBe('ask')
    expect(judgeAiIntervention(undefined, { keyDecision: false }).action).toBe('ask')
  })

  it('构建的提示词带当前档位与规则', () => {
    expect(buildAiInterventionHint('autonomous')).toContain('全自动')
    expect(buildAiInterventionHint('autonomous')).toContain('人工确认 gate')
    expect(buildAiInterventionHint('key_only')).toContain('K1')
    expect(buildAiInterventionHint('ask_on_doubt')).toContain('有实质疑问')
  })
})

describe('#155 · S1 alflow_ask_user', () => {
  it('全自动：不写 waiting_human / openQuestion / user.question，写 ai_decision 审计', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.updateSettings({ aiIntervention: 'autonomous' })
    const r = await service.askUser(ticketId, '登录回调地址用哪个？', 'main', undefined, {
      decision: '沿用 README 约定的测试服回调地址',
      rationale: 'README 已写明测试服地址，可逆且可改',
    })
    expect(r.suppressed).toBe(true)
    expect(r.tier).toBe('autonomous')
    const ticket = await readTicket()
    expect(ticket.waitReason).toBeUndefined()
    expect(ticket.openQuestions?.length ?? 0).toBe(0)
    const state = await readState()
    expect(state.inbox!.filter((e) => e.ticketId === ticketId && e.messageType === 'user.question').length).toBe(0)
    const decision = (await aiDecisions())[0]!
    expect(decision.aiDecision).toMatchObject({
      source: 'ask_user',
      request: '登录回调地址用哪个？',
      decision: '沿用 README 约定的测试服回调地址',
      tier: 'autonomous',
    })
    expect(decision.aiDecision?.rationale).toContain('README')
    expect(decision.nodeId).toBe('dev')
    expect(decision.round).toBe(1)
    const events = await service.queryEvents({ ticketId, type: 'ai_decision' })
    expect(events.events.length).toBe(1)
    expect(events.events[0]).toMatchObject({ type: 'ai_decision', nodeId: 'dev' })
    expect(events.events[0]!.aiDecision).toMatchObject({ source: 'ask_user', tier: 'autonomous' })
  })

  it('关键决策才问：非关键自决，关键才问；未分类按关键保守问', async () => {
    await service.updateSettings({ aiIntervention: 'key_only' })
    const auto = await service.askUser(ticketId, '目录叫什么名字？', 'main', undefined, {
      keyDecision: false, decision: '用 domain 目录', rationale: '惯例内、可回滚',
    })
    expect(auto.suppressed).toBe(true)
    expect((await readTicket()).waitReason).toBeUndefined()
    const key = await service.askUser(ticketId, '是否把范围扩大？', 'main', undefined, { keyDecision: true, keyCategory: 'K1' })
    expect(key.suppressed).toBeUndefined()
    expect((await readTicket()).waitReason).toBe('waiting_human')
    expect((await readTicket()).openQuestions?.[0]?.question).toBe('是否把范围扩大？')
    expect((await readState()).inbox!.some((e) => e.ticketId === ticketId && e.messageType === 'user.question')).toBe(true)
  })

  it('有疑必问 / 缺省：照旧进入等待；非法分类 422', async () => {
    const r = await service.askUser(ticketId, '有实质疑问：你希望用哪个登录方式？')
    expect(r.suppressed).toBeUndefined()
    expect((await readTicket()).waitReason).toBe('waiting_human')
    await expect(service.askUser(ticketId, '坏分类', 'main', undefined, { keyCategory: 'K9' })).rejects.toMatchObject({
      code: 'invalid_ai_decision_classification',
    })
  })
})

describe('#155 · S5 alflow_notify_user review / feedback', () => {
  const review = { title: '请确认方案', message: '请确认方向是否 OK', kind: 'review', whatUserMustDo: '确认方向', action: { label: '回复', target: { focus: 'reply' } } }

  it('全自动：review 降级为进展记录，不产生 user.review 待办，写 ai_decision', async () => {
    await service.updateSettings({ aiIntervention: 'autonomous' })
    const r = await service.notifyUser(ticketId, { ...review, decision: '按现有方案继续', rationale: 'PRD 已确认方向' }, 'main-1')
    expect(r.downgraded).toBe(true)
    const state = await readState()
    expect(state.inbox!.filter((e) => e.ticketId === ticketId && (e.messageType === 'user.review' || e.messageType === 'user.confirm')).length).toBe(0)
    expect(state.inbox!.some((e) => e.ticketId === ticketId && e.messageType === 'log.progress')).toBe(true)
    const decision = (await aiDecisions())[0]!
    expect(decision.aiDecision).toMatchObject({ source: 'review', tier: 'autonomous', decision: '按现有方案继续' })
  })

  it('关键决策才问：非关键降级、关键照旧；有疑必问照旧', async () => {
    await service.updateSettings({ aiIntervention: 'key_only' })
    const low = await service.notifyUser(ticketId, { ...review, keyDecision: false, decision: '沿用当前方案', rationale: '可回滚' }, 'main-1')
    expect(low.downgraded).toBe(true)
    const high = await service.notifyUser(ticketId, { ...review, keyDecision: true, keyCategory: 'K1' }, 'main-1')
    expect(high.downgraded).toBeUndefined()
    expect((await readState()).inbox!.some((e) => e.ticketId === ticketId && e.messageType === 'user.review')).toBe(true)
  })
})

describe('#155 · S3 openQuestion (update_task_context)', () => {
  it('全自动：openQuestion 不落 blocking openQuestions，改写 ai_decision', async () => {
    await service.updateSettings({ aiIntervention: 'autonomous' })
    await service.updateTaskContext(ticketId, { openQuestion: { question: '用哪种测试框架？', decision: '沿用现有 vitest', rationale: '仓库已是 vitest' } }, 'main')
    const ticket = await readTicket()
    expect(ticket.openQuestions?.length ?? 0).toBe(0)
    const decision = (await aiDecisions())[0]!
    expect(decision.aiDecision).toMatchObject({ source: 'open_question', tier: 'autonomous' })
  })

  it('关键决策才问：关键 openQuestion 照旧入列表；非法分类 422', async () => {
    await service.updateSettings({ aiIntervention: 'key_only' })
    await service.updateTaskContext(ticketId, { openQuestion: { question: '是否改验收标准？', keyDecision: true, keyCategory: 'K1' } }, 'main')
    expect((await readTicket()).openQuestions?.[0]?.question).toBe('是否改验收标准？')
    await expect(service.updateTaskContext(ticketId, { openQuestion: { question: 'x', keyCategory: 'K9' } }, 'main')).rejects.toMatchObject({
      code: 'invalid_ai_decision_classification',
    })
  })
})

describe('#155 · S2 节点 questions 的档位判定', () => {
  it('全自动：questions 不生成等用户的 decision，改写 orchestration + ai_decision', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.updateSettings({ aiIntervention: 'autonomous' })
    await service.recordResult({
      ticketId, nodeId: 'dev', status: 'blocked', summary: '有问题',
      questions: ['用什么数据库？'],
      questionIntervention: { keyDecision: true, keyCategory: 'K3', decision: '沿用现有 sqlite', rationale: '仓库已经使用 sqlite' },
    }, { source: 'main' })
    const state = await readState()
    const decision = state.obligations!.find((o) => o.ticketId === ticketId && o.kind === 'decision')
    expect(decision?.decisionKind).toBe('orchestration')
    expect((await aiDecisions())[0]!.aiDecision).toMatchObject({ source: 'questions', tier: 'autonomous' })
    expect((await readTicket()).waitReason).toBeUndefined()
  })

  it('关键决策才问：关键 questions 仍走 user decision；非关键走 orchestration + 审计', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.updateSettings({ aiIntervention: 'key_only' })
    await service.recordResult({
      ticketId, nodeId: 'dev', status: 'blocked', summary: '问范围',
      questions: ['是否扩大交付范围？'],
      questionIntervention: { keyDecision: true, keyCategory: 'K1' },
    }, { source: 'main' })
    let state = await readState()
    let decision = state.obligations!.find((o) => o.ticketId === ticketId && o.kind === 'decision')
    expect(decision?.decisionKind).toBe('user')
    expect(await aiDecisions()).toHaveLength(0)

    // 换一张新票验证非关键 questions 的同节点判定
    const other = await service.createTicket({ projectId, title: '非关键 questions' })
    await service.dispatch({ ticketId: other.id, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.recordResult({ ticketId: other.id, nodeId: 'dev', status: 'blocked', summary: '非关键问题', questions: ['内部函数怎么命名？'], questionIntervention: { keyDecision: false, decision: '用 camelCase', rationale: '惯例' } }, { source: 'main' })
    const otherState = await readState()
    const otherDecision = otherState.obligations!.find((o) => o.ticketId === other.id && o.kind === 'decision')
    expect(otherDecision?.decisionKind).toBe('orchestration')
    expect(otherState.activities.some((a) => a.ticketId === other.id && a.type === 'ai_decision')).toBe(true)
  })
})

describe('#155 · blocked 四要素（三档一致）', () => {
  it('normalizeBlockedReportInput：缺字段 / tried 空 / 无结果证据 都不通过', () => {
    expect(normalizeBlockedReportInput(undefined)).toMatchObject({ ok: false, code: 'blocked_report_required' })
    expect(normalizeBlockedReportInput({ ...validReport, tried: [] })).toMatchObject({ ok: false, code: 'blocked_report_incomplete' })
    expect(normalizeBlockedReportInput({ ...validReport, where: ' ' })).toMatchObject({ ok: false, code: 'blocked_report_incomplete' })
    expect(normalizeBlockedReportInput({ ...validReport, tried: [{ attempt: '只试了一下' }] })).toMatchObject({ ok: false, code: 'blocked_report_incomplete' })
    expect(normalizeBlockedReportInput(validReport)).toMatchObject({ ok: true })
  })

  it('moveTicket broken report → 422 零副作用；合法 → 落四要素 + blocked 收件箱', async () => {
    await expect(service.moveTicket({ ticketId, to: 'blocked', actor: 'main', reason: '卡住' })).rejects.toMatchObject({ code: 'blocked_report_required' })
    expect((await readTicket()).status).toBe('dev')
    await expect(service.moveTicket({ ticketId, to: 'blocked', actor: 'main', reason: '卡住', blockedReport: { ...validReport, tried: [] } })).rejects.toMatchObject({ code: 'blocked_report_incomplete' })
    expect((await readTicket()).status).toBe('dev')
    const moved = await service.moveTicket({ ticketId, to: 'blocked', actor: 'main', reason: '卡住', blockedReport: validReport })
    expect(moved.ticket.status).toBe('blocked')
    expect(moved.ticket.blockedReport?.where).toBe(validReport.where)
    expect(moved.ticket.blockedReport?.tried.length).toBe(1)
    expect(moved.ticket.blockedReport?.at).toBeDefined()
    expect(moved.ticket.blockedReport?.nodeId).toBe('dev')
    const state = await readState()
    const msg = state.inbox!.find((e) => e.ticketId === ticketId && e.messageType === 'user.blocking_failure')
    expect(msg?.whatUserMustDo).toContain('请补充审核材料')
    expect(msg?.action?.label).toBe('查看阻塞原因')
  })

  it('全自动下 blocked 仍然 blocked（档位不自决 blocked）', async () => {
    await service.updateSettings({ aiIntervention: 'autonomous' })
    const moved = await service.moveTicket({ ticketId, to: 'blocked', actor: 'main', reason: '卡住', blockedReport: validReport })
    expect(moved.ticket.status).toBe('blocked')
    expect(moved.ticket.blockedReport?.why).toBe(validReport.why)
  })

  it('recordResult blocked + blockedReport → 票置 blocked 并展示四要素', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'blocked', summary: '解不了', blockedReport: validReport }, { source: 'main' })
    const ticket = await readTicket()
    expect(ticket.status).toBe('blocked')
    expect(ticket.blockedFrom).toBe('dev')
    expect(ticket.blockedReport?.whatYouMustDo).toBe(validReport.whatYouMustDo)
    const state = await readState()
    expect(state.inbox!.some((e) => e.ticketId === ticketId && e.messageType === 'user.blocking_failure')).toBe(true)
  })
})

describe('#155 · orchestration 等待不再冒充「待用户反馈」', () => {
  it('waiting_human 没有未决用户问题/人工 gate 时，不再判 waiting_feedback', () => {
    const ticket = {
      id: 't1', number: 1, title: 't', description: '', status: 'dev', priority: 'none', projectId: 'p1',
      workflowSteps: flow.steps, workflowEdges: flow.edges, createdAt: 1, updatedAt: 2, version: 1,
      waitReason: 'waiting_human',
    } as never
    expect(classifyStopStatus({ ticket, rounds: [], unreadInbox: [] })?.kind).not.toBe('waiting_feedback')
  })
})

describe('#155 · B1 回归：节点 questions 的 user decision obligation 恢复「待用户反馈」', () => {
  it('key_only + 命中 K1：decisionKind=user → classifyStopStatus / deriveExecutionStatus 仍 waiting_feedback', async () => {
    await service.updateSettings({ aiIntervention: 'key_only' })
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.recordResult({
      ticketId, nodeId: 'dev', status: 'blocked', summary: '有疑问',
      questions: ['是否扩大交付范围？'],
      questionIntervention: { keyDecision: true, keyCategory: 'K1' },
    }, { source: 'main' })
    await service.setWaitReason(ticketId, 'waiting_human', '子代理提出问题，等待用户回复', 'host')
    const state = await readState()
    const ticket = state.tickets.find((t) => t.id === ticketId)!
    const rounds = roundViews(ticket)
    expect(state.obligations!.some((o) => o.ticketId === ticketId && o.kind === 'decision' && o.decisionKind === 'user')).toBe(true)
    expect(classifyStopStatus({ ticket, rounds, unreadInbox: [], obligations: state.obligations })?.kind).toBe('waiting_feedback')
    expect(deriveExecutionStatus({ ticket, rounds, unreadInbox: [], obligations: state.obligations })?.kind).toBe('waiting_feedback')
  })

  it('有疑必问（默认）的 questions 同样 → waiting_feedback（AC-11 / AC-16 基线）', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'blocked', summary: '有疑问', questions: ['用哪个端口？'] }, { source: 'main' })
    await service.setWaitReason(ticketId, 'waiting_human', '子代理提出问题，等待用户回复', 'host')
    const state = await readState()
    const ticket = state.tickets.find((t) => t.id === ticketId)!
    const rounds = roundViews(ticket)
    expect(state.obligations!.find((o) => o.ticketId === ticketId && o.kind === 'decision')?.decisionKind).toBe('user')
    expect(deriveExecutionStatus({ ticket, rounds, unreadInbox: [], obligations: state.obligations })?.kind).toBe('waiting_feedback')
  })

  it('全自动：questions 生成 decisionKind=orchestration，waiting_human 不判 waiting_feedback', async () => {
    await service.updateSettings({ aiIntervention: 'autonomous' })
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'blocked', summary: '有疑问', questions: ['用哪个数据库？'] }, { source: 'main' })
    await service.setWaitReason(ticketId, 'waiting_human', '等待编排会话处理', 'host')
    const state = await readState()
    const ticket = state.tickets.find((t) => t.id === ticketId)!
    const rounds = roundViews(ticket)
    expect(state.obligations!.find((o) => o.ticketId === ticketId && o.kind === 'decision')?.decisionKind).toBe('orchestration')
    expect(classifyStopStatus({ ticket, rounds, unreadInbox: [], obligations: state.obligations })?.kind).not.toBe('waiting_feedback')
  })
})

describe('#155 · B2 回归：合法长度的 blockedReport 不再 detail_too_long', () => {
  const hugeReport = {
    where: '卡在哪'.repeat(500),
    tried: [{ attempt: '查上游', outcome: '没有可用的上游产出', evidence: '证'.repeat(2000) }],
    why: '原因'.repeat(2000),
    whatYouMustDo: '请处理'.repeat(1000),
  }

  it('blockedFailureDetail 按码点限长 ≤1000，并注明完整四要素见 blocked 卡', () => {
    const detail = blockedFailureDetail(hugeReport)
    expect([...detail].length).toBeLessThanOrEqual(1000)
    expect(detail).toContain('卡在哪：')
    expect(detail).toContain('完整四要素见任务详情 blocked 卡')
  })

  it('moveTicket(to=blocked) 用超长合法报告仍成功：Ticket 留全文，收件箱 detail ≤1000', async () => {
    const moved = await service.moveTicket({ ticketId, to: 'blocked', actor: 'main', reason: '卡住', blockedReport: hugeReport })
    expect(moved.ticket.status).toBe('blocked')
    expect(moved.ticket.blockedReport?.why.length).toBe(4000)
    const state = await readState()
    const msg = state.inbox!.find((e) => e.ticketId === ticketId && e.messageType === 'user.blocking_failure')
    expect(msg).toBeTruthy()
    expect([...(msg!.detail ?? '')].length).toBeLessThanOrEqual(1000)
    expect(msg!.detail).toContain('完整四要素见任务详情 blocked 卡')
  })

  it('recordResult(blocked + 超长合法报告) → 仍置 blocked 并写收件箱（不再回滚）', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'blocked', summary: '解不了', blockedReport: hugeReport }, { source: 'main' })
    expect((await readTicket()).status).toBe('blocked')
    expect((await readState()).inbox!.some((e) => e.ticketId === ticketId && e.messageType === 'user.blocking_failure')).toBe(true)
  })

  it('recordResult 的 blocked 落票失败不再静默：返回值带 blockedTransitionError', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    const err = Object.assign(new Error('模拟落票失败'), { code: 'blocked_transition_failed' })
    const spy = vi.spyOn(service, 'moveTicket').mockRejectedValueOnce(err)
    try {
      const r = await service.recordResult({ ticketId, nodeId: 'dev', status: 'blocked', summary: '解不了', blockedReport: validReport }, { source: 'main' })
      expect(r.blockedTransitionError).toEqual({ code: 'blocked_transition_failed', message: '模拟落票失败' })
      expect((await readTicket()).status).toBe('dev')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('#155 · 非阻塞项回归（N3 / N6 / N8）', () => {
  it('N3：离开 blocked 时清掉 blockedReport，不留 stale 字段', async () => {
    await service.moveTicket({ ticketId, to: 'blocked', actor: 'main', reason: '卡住', blockedReport: validReport })
    expect((await readTicket()).blockedReport).toBeTruthy()
    const back = await service.moveTicket({ ticketId, to: 'dev', actor: 'main', reason: '继续' })
    expect(back.ticket.status).toBe('dev')
    expect(back.ticket.blockedReport).toBeUndefined()
  })

  it('N6：blockedFailureTitle 按码点截断，emoji 不产生半截代理对', () => {
    const title = blockedFailureTitle('🎉'.repeat(30) + 'xyz')
    expect([...title].length).toBe(37)
    expect(title.endsWith('…')).toBe(true)
  })

  it('N8：全自动下人工确认 gate 仍 waiting_feedback，且不能派发子代理', async () => {
    const gateFlow: WorkflowDef = {
      templateId: 't-ai-gate', name: 'gate flow', version: '1',
      steps: [
        { id: 'dev', title: '开发' },
        { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
      ],
      edges: [{ from: 'dev', to: 'user-acceptance' }],
    }
    await service.importWorkflow(gateFlow)
    const gateProject = await service.createProject({ name: 'GateP', defaultWorkflowId: 't-ai-gate' })
    const gateTicket = await service.createTicket({ projectId: gateProject.id, title: 'gate ticket', creatorSessionId: 'main-1' })
    await service.updateSettings({ aiIntervention: 'autonomous' })
    await service.moveTicket({ ticketId: gateTicket.id, to: 'user-acceptance', actor: 'main', reason: '进入验收', mainOverrideReason: '测试：验证全自动下人工确认 gate 仍停' })
    const state = await readState()
    const ticket = state.tickets.find((t) => t.id === gateTicket.id)!
    expect(ticket.status).toBe('user-acceptance')
    expect(deriveExecutionStatus({ ticket, rounds: roundViews(ticket), unreadInbox: [], obligations: state.obligations })?.kind).toBe('waiting_feedback')
    // 宿主派发入口（queueDispatch）仍拒绝对人工确认 gate 派发子代理：全自动不构成 override。
    await expect(service.queueDispatch({ ticketId: gateTicket.id, nodeId: 'user-acceptance', actor: 'main' })).rejects.toMatchObject({ code: 'user_gate_not_dispatchable' })
  })
})
