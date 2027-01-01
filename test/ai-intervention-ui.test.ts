// #155 · AI 介入频率前端的纯逻辑 / 静态渲染测试。
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AiDecisionRow, aiDecisionView } from '../client/ai-decision'
import { BlockedReportCard, isBlockedReportComplete, legacyBlockedReason } from '../client/blocked-report'
import { FlowSettings } from '../client/flow-settings'
import { buildTaskTimeline, buildTaskTrace } from '../client/task-trace'
import { AI_INTERVENTION_LABEL, DEFAULT_AI_INTERVENTION, normalizeAiIntervention } from '../src/domain/ai-intervention'
import type { Activity, ExecutionRecord, NodeRoundView, Ticket } from '../client/api'
import { createStore, emptyStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function act(value: Partial<Activity> & Pick<Activity, 'id' | 'type' | 'actor' | 'text' | 'at'>): Activity {
  return { ticketId: 't1', ...value }
}

describe('#155 AI 介入频率 · 设置读值收敛', () => {
  it('缺省 / 非法值 → 有疑必问；三档互不混', () => {
    expect(DEFAULT_AI_INTERVENTION).toBe('ask_on_doubt')
    expect(normalizeAiIntervention(undefined)).toBe('ask_on_doubt')
    expect(normalizeAiIntervention(null)).toBe('ask_on_doubt')
    expect(normalizeAiIntervention('nope')).toBe('ask_on_doubt')
    expect(normalizeAiIntervention('autonomous')).toBe('autonomous')
    expect(normalizeAiIntervention('key_only')).toBe('key_only')
    expect(AI_INTERVENTION_LABEL.autonomous).toBe('全自动')
    expect(AI_INTERVENTION_LABEL.key_only).toBe('关键决策才问')
    expect(AI_INTERVENTION_LABEL.ask_on_doubt).toBe('有疑必问')
  })

  it('流程设置入口常驻显示当前档位；有疑必问为默认标签', () => {
    const html = renderToStaticMarkup(React.createElement(FlowSettings, {
      value: 'autonomous',
      onChanged: () => {},
      onError: () => {},
    }))
    expect(html).toContain('data-testid="flow-settings-entry"')
    expect(html).toContain('data-testid="flow-settings-chip"')
    expect(html).toContain('全自动')
    expect(html).toContain('aria-label="流程设置，AI 介入频率当前为全自动"')
  })

  it('弹窗文案 / testid 与设计 §9 / §12 对齐（源码级防回归）', () => {
    const src = readFileSync(new URL('../client/flow-settings.tsx', import.meta.url), 'utf8')
    for (const text of [
      '流程设置', '全局 · 本机', '对本机所有项目、流程和任务生效，不随设备同步。',
      'AI 介入频率', 'AI 遇到需要你回复的问题时，多频繁地来问你。',
      '全自动', '关键决策才问', '会来问你的四类关键决策',
      '改需求、范围或验收标准', '多个合理方案代价差很大',
      '人工确认 gate 节点始终会停下来等你确认，不受此设置影响。',
      '放弃未保存的修改？', '继续编辑', '放弃修改', '保存中…',
      '已存在的等待不受影响，仍需要你回复或由 main 重新评估。',
      'flow-settings-dialog', 'tier-option-', 'tier-detail', 'gate-note',
      'flow-settings-error', 'flow-settings-save', 'flow-settings-cancel',
      'unsaved-confirm', 'saved-toast',
    ]) expect(src).toContain(text)
  })
})

describe('#155 AI 自主决策 · 任务轨迹标记行', () => {
  const decision = act({
    id: 'd1', type: 'ai_decision', actor: 'host', at: 1000, nodeId: 'dev-frontend', round: 2, text: '已自主决定',
    aiDecision: { source: 'ask_user', request: '用哪个目录？', decision: '放到 client 目录', rationale: '与现有约定一致', tier: 'key_only' },
  })

  it('ai_decision 进入任务轨迹的 event 分支且按自身 at 参与时间倒序', () => {
    const ticket = { id: 't1', workflowSteps: [{ id: 'dev-frontend', title: '前端开发' }] } as Pick<Ticket, 'id' | 'workflowSteps'>
    const record: ExecutionRecord = { id: 'r1', nodeId: 'dev-frontend', round: 2, kind: 'text', text: '执行结果', at: 10 }
    const round: NodeRoundView = { nodeId: 'dev-frontend', round: 2, agentName: 'a', sessionId: 's', startedAt: 5, latest: true }
    const trace = buildTaskTrace({ ticket, executionRecords: [record], rounds: [round], messages: [], activities: [decision] })
    expect(trace.main.events).toEqual([])
    expect(trace.nodes[0]!.events.map((a) => a.id)).toEqual(['d1'])
    expect(trace.nodes[0]!.interactions).toEqual([])
    const timeline = buildTaskTimeline(trace, { rounds: [round], executionRecords: [record] })
    const ai = timeline.find((row) => row.id === 'event:d1')
    expect(ai?.at).toBe(1000)
    // 自身 at=1000，大于轮次卡时间（10），所以该行排在轮次卡之前——不能被轮次吞并。
    expect(timeline[0]?.id).toBe('event:d1')
  })

  it('结构化字段 → 折叠摘要 + 展开可读四字段；缺档位 / 缺字段降级', () => {
    const view = aiDecisionView(decision, () => '前端开发')
    expect(view.hasDetails).toBe(true)
    expect(view.summary).toBe('放到 client 目录')
    expect(view.meta).toBe('· 关键决策才问')
    expect(view.originLine).toBe('关键决策才问 · 来源：ask_user · 前端开发 · 第 2 轮')

    const html = renderToStaticMarkup(React.createElement(AiDecisionRow, { activity: decision, nodeLabel: () => '前端开发' }))
    expect(html).toContain('data-testid="ai-decision-row"')
    expect(html).toContain('data-testid="ai-decision-chip"')
    expect(html).toContain('AI 自主决策：AI 自己决定，没有来问你')
    expect(html).toContain('AI</span>')
    expect(html).toContain('data-testid="ai-decision-toggle"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('data-testid="ai-decision-body"')
    expect(html).not.toContain('第 2 轮')

    const noTier = aiDecisionView({ ...decision, aiDecision: { ...decision.aiDecision!, tier: undefined } }, () => '前端开发')
    expect(noTier.meta).toBe('· 来源：ask_user')

    const legacy = act({ id: 'd2', type: 'ai_decision', actor: 'host', at: 2, text: '只有文本的旧记录' })
    expect(aiDecisionView(legacy).hasDetails).toBe(false)
    const legacyHtml = renderToStaticMarkup(React.createElement(AiDecisionRow, { activity: legacy }))
    expect(legacyHtml).toContain('只有文本的旧记录')
    expect(legacyHtml).not.toContain('data-testid="ai-decision-toggle"')
    expect(legacyHtml).not.toContain('原请求')
  })

  it('AI 行样式只用虚线 accent 边框 + chip 文字 + actor AI（三重冗余）', () => {
    const html = renderToStaticMarkup(React.createElement(AiDecisionRow, { activity: decision, nodeLabel: () => '前端开发' }))
    expect(html).toContain('border-left:2px dashed var(--af-accent)')
    expect(html).toContain('◆')
    expect(html).toContain('>AI</span>')
  })
})

describe('#155 blocked 四要素卡', () => {
  const report = {
    where: 'dev-backend 轮次 2',
    tried: [{ attempt: '读取 .env.production', outcome: '文件不存在', evidence: 'ls 退出码 2' }, { attempt: '询问了默认端口', outcome: '默认端口也不对' }],
    why: '缺少生产域名，无法执行构建',
    whatYouMustDo: '请在环境变量里补上 PROD_DOMAIN',
    nodeId: 'dev-backend',
    round: 2,
    at: 1700000000000,
  }
  const ticket = {
    id: 't1', status: 'blocked', blockedFrom: 'dev-backend', blockedReport: report,
    workflowSteps: [{ id: 'dev-backend', title: '后端开发' }],
  } as unknown as Ticket

  it('四要素全部有值时显示标题 / 四个标签 / 两个动作', () => {
    expect(isBlockedReportComplete(report)).toBe(true)
    const html = renderToStaticMarkup(React.createElement(BlockedReportCard, {
      ticket, activities: [], nodeLabel: () => '后端开发', onReply: () => {}, onViewTrace: () => {},
    }))
    expect(html).toContain('data-testid="blocked-card"')
    expect(html).toContain('任务被阻塞，AI 解决不了')
    for (const label of ['卡在哪', '试过什么', '为什么解不了', '需要你做什么']) expect(html).toContain(label)
    expect(html).toContain('读取 .env.production')
    expect(html).toContain('文件不存在')
    expect(html).toContain('请在环境变量里补上 PROD_DOMAIN')
    expect(html).toContain('回复并继续')
    expect(html).toContain('查看尝试记录')
    expect(html).toContain('data-focus="deliverable"')
  })

  it('旧 blocked 没有四要素 → 回退原文，不渲染空标签块；不完整报告也回退', () => {
    const legacyTicket = { ...ticket, blockedReport: undefined } as unknown as Ticket
    const activities = [act({ id: 'tr', type: 'transition', actor: 'main', from: 'dev-backend', to: 'blocked', at: 10, text: 'dev-backend → blocked：没有权限' })]
    expect(legacyBlockedReason(activities)).toBe('dev-backend → blocked：没有权限')
    const html = renderToStaticMarkup(React.createElement(BlockedReportCard, {
      ticket: legacyTicket, activities, nodeLabel: () => '后端开发', onReply: () => {}, onViewTrace: () => {},
    }))
    expect(html).toContain('任务被阻塞')
    expect(html).toContain('这条阻塞记录没有结构化原因（历史数据）。原始记录：dev-backend → blocked：没有权限')
    expect(html).not.toContain('data-testid="blocked-where"')

    expect(isBlockedReportComplete({ ...report, tried: [] })).toBe(false)
    expect(isBlockedReportComplete({ ...report, whatYouMustDo: '  ' })).toBe(false)
  })

  it('非 blocked 状态不渲染卡片', () => {
    const html = renderToStaticMarkup(React.createElement(BlockedReportCard, {
      ticket: { ...ticket, status: 'dev-backend' } as unknown as Ticket, activities: [], nodeLabel: () => '后端开发', onReply: () => {}, onViewTrace: () => {},
    }))
    expect(html).toBe('')
  })
})


describe('#155 store 白名单：新字段落盘 / 同步往返不丢', () => {
  it('aiIntervention 合法值保留；非法值按未设置（默认有疑必问）', () => {
    expect(sanitizeStore({ settings: { aiIntervention: 'key_only' } }).settings?.aiIntervention).toBe('key_only')
    expect(sanitizeStore({ settings: { aiIntervention: 'autonomous' } }).settings?.aiIntervention).toBe('autonomous')
    expect(sanitizeStore({ settings: { aiIntervention: 'bogus' } }).settings).toBeUndefined()
  })

  it('ai_decision 活动与 aiDecision 结构化字段保留（不再被白名单改回 comment）', () => {
    const clean = sanitizeStore({
      ...emptyStore(),
      activities: [{
        id: 'a1', ticketId: 't1', type: 'ai_decision', actor: 'host', text: 'x', at: 10,
        nodeId: 'dev-frontend', round: 2,
        aiDecision: { source: 'ask_user', request: 'q', decision: 'd', rationale: 'r', tier: 'key_only' },
      }],
    })
    expect(clean.activities[0]?.type).toBe('ai_decision')
    expect(clean.activities[0]?.aiDecision).toEqual({ source: 'ask_user', request: 'q', decision: 'd', rationale: 'r', tier: 'key_only' })
  })

  it('ticket.blockedReport 结构化四要素往返保留；不完整报告被丢弃', () => {
    const baseTicket = {
      id: 't1', projectId: 'p1', number: 1, title: 't', description: '', status: 'blocked', priority: 'none',
      workflowId: 'wf', workflowSteps: [], workflowEdges: [], labels: [], version: 1, createdAt: 1, updatedAt: 2, archived: false,
      blockedFrom: 'dev-frontend',
    }
    const report = { where: 'w', tried: [{ attempt: 'a', outcome: 'o' }], why: 'y', whatYouMustDo: 'm' }
    const clean = sanitizeStore({ ...emptyStore(), tickets: [{ ...baseTicket, blockedReport: report }] })
    expect(clean.tickets[0]?.blockedReport).toMatchObject({ where: 'w', why: 'y', whatYouMustDo: 'm' })
    expect(clean.tickets[0]?.blockedReport?.tried).toHaveLength(1)
    const incomplete = sanitizeStore({ ...emptyStore(), tickets: [{ ...baseTicket, blockedReport: { ...report, tried: [] } }] })
    expect(incomplete.tickets[0]?.blockedReport).toBeUndefined()
  })
})


describe('#155 settings.update / settings.get 服务层读写', () => {
  it('默认无字段 → 有疑必问；写三档可读回；非法值 422 且不改值；null 恢复默认', async () => {
    const root = await mkdtemp(join(tmpdir(), 'alflow-ai-intervention-'))
    try {
      const service = new WorkbenchService(createStore(root))
      expect((await service.getSettings()).aiIntervention).toBeUndefined()
      expect(normalizeAiIntervention((await service.getSettings()).aiIntervention)).toBe('ask_on_doubt')
      await service.updateSettings({ aiIntervention: 'key_only' })
      expect((await service.getSettings()).aiIntervention).toBe('key_only')
      await expect(service.updateSettings({ aiIntervention: 'bogus' as never }))
        .rejects.toMatchObject({ code: 'invalid_ai_intervention', status: 422 })
      expect((await service.getSettings()).aiIntervention).toBe('key_only')
      await service.updateSettings({ aiIntervention: 'autonomous' })
      expect((await service.getSettings()).aiIntervention).toBe('autonomous')
      await service.updateSettings({ aiIntervention: null })
      expect((await service.getSettings()).aiIntervention).toBeUndefined()
      expect(JSON.parse(JSON.stringify(await service.getSettings())).aiIntervention).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('#155 与既有任务轨迹 / 动态结构的兼容', () => {
  it('task-trace.ts 必须把 ai_decision 列入 TRACE_EVENT_TYPES', () => {
    const src = readFileSync(new URL('../client/task-trace.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/TRACE_EVENT_TYPES[\s\S]*'ai_decision'/)
  })

  it('detail.tsx 的 ActivityRow 在 ai_decision 分支渲染 AiDecisionRow，头部追加计数', () => {
    const src = readFileSync(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(src).toContain("activity.type === 'ai_decision'")
    expect(src).toContain('AiDecisionRow')
    expect(src).toContain('条 AI 自决')
    expect(src).toContain('BlockedReportCard')
  })
})
