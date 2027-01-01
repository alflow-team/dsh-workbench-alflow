// #161 流程模板按工作区隔离 / 零模板引导 / 运行中调整反馈 —— 前端纯函数与静态渲染。
import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Project, Ticket, WorkflowDef, WorkflowStepDef } from '../src/domain/types'
import { WorkflowEditor } from '../client/editor'
import { Kanban } from '../client/kanban'
import {
  availableWorkflowIds,
  describeWorkflowOperation,
  flowPageMode,
  isProtectedFlowStep,
  ticketBarCopy,
  waitingAtProtectedSteps,
  waitingAtUserGates,
  workflowAdjustSummary,
  workflowReady,
  workflowScopeInfo,
} from '../client/workflow-scope'
import { newTaskSeedText, workflowAiSeedText, WORKFLOW_BUILDER_SKILL } from '../client/platform'

const accept: WorkflowStepDef = { id: 'accept', title: '验收', approvalBy: 'user', approvalKind: 'acceptance', gate: true }
const start: WorkflowStepDef = { id: 'start', title: '开始', isStart: true }
const flow: WorkflowDef = {
  templateId: 'w1',
  name: '官网改版流程',
  version: '1',
  revision: 3,
  steps: [start, accept],
  edges: [{ from: 'start', to: 'accept' }],
}
const ticket = (id: string, status: string, workflowId = 'w1'): Ticket => ({ id, number: Number(id.replace(/\D/g, '')) || 1, title: `任务 ${id}`, projectId: 'p1', status, workflowId, archived: false } as unknown as Ticket)
const project: Project = { id: 'p1', name: '项目一', workspaceId: 'ws-1', createdAt: 1, archived: false }

describe('#161 scope 文案与作用域', () => {
  it('真实工作区显示「本工作区」，无 workspaceId 的独立兜底项目显示「仅本项目」，不出现技术名', () => {
    expect(workflowScopeInfo({ workspaceId: 'ws-1' })).toMatchObject({ kind: 'workspace', label: '本工作区', where: '工作区' })
    expect(workflowScopeInfo({})).toMatchObject({ kind: 'project', label: '仅本项目', where: '项目' })
    // 没有项目（正在看工作区）按本工作区展示，不退化成 legacy 名字。
    expect(workflowScopeInfo(undefined)).toMatchObject({ kind: 'workspace', label: '本工作区' })
    const text = JSON.stringify(workflowScopeInfo({}))
    expect(text).not.toContain('legacy')
    expect(text).not.toContain('workspaceId')
  })

  it('可用流程 = 已登记且本作用域存在；不再回退到未登记模板', () => {
    expect(availableWorkflowIds({ defaultWorkflowId: 'gone', workflowIds: ['w1', 'gone'] }, [flow])).toEqual(['w1'])
    expect(availableWorkflowIds({ defaultWorkflowId: 'gone' }, [flow])).toEqual([])
    expect(availableWorkflowIds({}, [flow])).toEqual([])
    expect(availableWorkflowIds({ automations: [{ scheduleId: 's1', workflowId: 'w1' }] }, [flow])).toEqual(['w1'])
    expect(workflowReady({}, [flow])).toBe(false)
    expect(workflowReady({ workflowIds: ['w1'] }, [flow])).toBe(true)
    expect(workflowReady({ defaultWorkflowId: 'w1' }, [flow])).toBe(true)
    // 没有项目时看本工作区是否有模板（首页 / 未绑定项目不误判为零流程）。
    expect(workflowReady(undefined, [flow])).toBe(true)
    expect(workflowReady(undefined, [])).toBe(false)
  })

  it('流程页三态：零模板 / 项目待选 / 就绪', () => {
    expect(flowPageMode(project, [])).toBe('empty')
    expect(flowPageMode(project, [flow])).toBe('candidates')
    expect(flowPageMode({ ...project, defaultWorkflowId: 'w1' }, [flow])).toBe('ready')
    expect(flowPageMode(project, [flow])).toBe('candidates')
  })

  it('看板新建任务文案：零流程不阻断、引导 AI 设计；就绪恢复「新建任务」', () => {
    const zero = ticketBarCopy(false)
    expect(zero.cta).toBe('让 AI 帮我设计流程并创建任务')
    expect(zero.placeholder).toBe('说说要做什么，AI 会先设计流程再建任务')
    expect(zero.helper).toContain('流程由 AI 按你的任务设计')
    expect(zero.emptyHint).toBe('先说一句想做什么，AI 就能按任务设计流程。')
    const ready = ticketBarCopy(true)
    expect(ready.cta).toBe('新建任务')
    expect(ready.helper).toBe('')
    expect(zero.cta).not.toContain('禁止')
  })
})

describe('#161 运行中调整的只读摘要', () => {
  it('识别受保护节点（用户验收 / 待发版 / 部署语义），普通节点不算', () => {
    expect(isProtectedFlowStep(accept)).toBe(true)
    expect(isProtectedFlowStep({ id: 'x', title: '待发版', awaitingRelease: true })).toBe(true)
    expect(isProtectedFlowStep({ id: 'y', title: '部署', evidence: 'deploy' })).toBe(true)
    expect(isProtectedFlowStep({ id: 'z', title: '发版审批', requiresReleasePlan: true })).toBe(true)
    expect(isProtectedFlowStep(start)).toBe(false)
    expect(isProtectedFlowStep({ id: 'dev', title: '开发', assigneeRole: 'developer' })).toBe(false)
  })

  it('停在用户验收节点的在途任务用于内联提示；已归档 / 终态不计', () => {
    const tickets = [
      ticket('t1', 'accept'),
      ticket('t2', 'accept'),
      ticket('t3', 'start'),
      { ...ticket('t4', 'accept'), archived: true } as Ticket,
      ticket('t5', 'accept', 'other'),
    ]
    const gates = waitingAtUserGates(tickets, 'w1', [start, accept])
    expect(gates).toHaveLength(1)
    expect(gates[0]).toMatchObject({ stepId: 'accept', title: '验收' })
    expect(gates[0]!.tickets.map((t) => t.id)).toEqual(['t1', 't2'])
  })

  it('受保护节点不只看验收：发版审批 / 待发版 / 部署语义上的在途任务同样能定位到票', () => {
    const releaseGate: WorkflowStepDef = { id: 'release-approval', title: '发布审批', approvalBy: 'user', approvalKind: 'release' }
    const awaiting: WorkflowStepDef = { id: 'awaiting-release', title: '待发版', awaitingRelease: true }
    const tickets = [ticket('t1', 'release-approval'), ticket('t2', 'awaiting-release'), ticket('t3', 'start')]
    const gates = waitingAtProtectedSteps(tickets, 'w1', [start, accept, releaseGate, awaiting])
    expect(gates.map((g) => g.stepId)).toEqual(['release-approval', 'awaiting-release'])
    expect(gates[0]).toMatchObject({ title: '发布审批', acceptance: false })
    expect(gates[0]!.tickets.map((t) => t.id)).toEqual(['t1'])
  })

  it('保存成功摘要：能刷新的在途任务与停在验收节点保持原位的任务分开计数', () => {
    const tickets = [ticket('t1', 'start'), ticket('t2', 'accept'), ticket('t3', 'done'), ticket('t4', 'blocked')]
    const summary = workflowAdjustSummary(tickets, 'w1', [start, accept])
    expect(summary.refreshed.map((t) => t.id)).toEqual(['t1', 't4'])
    expect(summary.kept.map((t) => t.id)).toEqual(['t2'])
  })

  it('查看差异：本地操作翻成可定位的中文摘要', () => {
    expect(describeWorkflowOperation({ op: 'remove_step', step_id: 'dev' })).toBe('删除节点 dev')
    expect(describeWorkflowOperation({ op: 'add_edge', from: 'dev', to: 'qa' })).toBe('新增连线 dev → qa')
    expect(describeWorkflowOperation({ op: 'update_step', step_id: 'qa', fields: { gate: true } })).toContain('修改节点 qa')
    expect(describeWorkflowOperation({ op: 'rename_workflow', name: '新流程' })).toBe('流程改名为「新流程」')
  })
})

describe('#161 会话初始说明（builder skill / 无流程建票）', () => {
  it('流程空态 / 待选 / 运行中调整 / 建票 四种入口都带上 builder skill 与项目上下文', () => {
    const design = workflowAiSeedText({ mode: 'design', project })
    expect(design).toContain(WORKFLOW_BUILDER_SKILL)
    expect(design).toContain('项目一')
    expect(design).toContain('还没有可用的流程模板')
    expect(design).not.toMatch(/请先(创建|建)流程/)
    const choose = workflowAiSeedText({ mode: 'choose', project, candidateCount: 2 })
    expect(choose).toContain('2 套模板')
    expect(choose).toContain('登记为默认')
    const adjust = workflowAiSeedText({ mode: 'adjust', project, templateName: '官网改版流程', templateId: 'w1', revision: 3 })
    expect(adjust).toContain('官网改版流程')
    expect(adjust).toContain('rev 3')
    expect(adjust).toContain('运行中调整')
    const create = workflowAiSeedText({ mode: 'create', project, taskTitle: '做一版官网', assigneeRole: 'developer' })
    expect(create).toContain('做一版官网')
    expect(create).toContain('alflow_create_ticket')
    expect(create).toContain('developer')
  })

  it('没有项目时 design 入口仍可发起（按当前工作区，引导先建项目再设计流程）', () => {
    const text = workflowAiSeedText({ mode: 'design', workspaceTitle: '某工作区' })
    expect(text).toContain('某工作区')
    expect(text).toContain('alflow_create_project')
    expect(text).toContain(WORKFLOW_BUILDER_SKILL)
  })

  it('新会话默认种子仍是 /alflow-role-main；#162 起 #161 builder 引导改由宿主 agent/created 注入，不写进种子文本', () => {
    expect(newTaskSeedText('项目一')).toBe('/alflow-role-main\n\n开始一个新的 AlFlow 会话：项目「项目一」。')
    expect(newTaskSeedText('项目一')).not.toContain(WORKFLOW_BUILDER_SKILL)
  })
})

describe('#161 流程页 / 看板静态渲染', () => {
  it('真实工作区零模板：scope pill「本工作区」、空态标题与三个入口都在，无阻断文案', () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkflowEditor, {
        workflows: [],
        project: { id: 'p1', name: '项目一', workspaceId: 'ws-1' },
        onChanged: async () => undefined,
        onError: () => undefined,
      }),
    )
    expect(html).toContain('data-scope="workspace"')
    expect(html).toContain('本工作区')
    expect(html).toContain('这个工作区还没有流程模板')
    expect(html).toContain('让 AI 帮我设计流程')
    expect(html).toContain('手动新建模板')
    expect(html).toContain('导入模板 JSON')
    expect(html).toContain('建好后会只属于这个工作区')
    // 零模板不是 dead-end：空态里的入口按钮都不是禁用的。
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('请先创建流程')
    expect(html).not.toContain('请先去面板')
    expect(html).not.toContain('host_confirmation_required')
  })

  it('流程页 AI 入口真实失败时给内联可重试提示（不吞错误）', () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkflowEditor, {
        workflows: [],
        project: { id: 'p1', name: '项目一', workspaceId: 'ws-1' },
        aiError: '没有可用的工作区，无法打开设计会话。',
        onRetryAi: () => undefined,
        onChanged: async () => undefined,
        onError: () => undefined,
      }),
    )
    expect(html).toContain('这次没有打开设计会话。')
    expect(html).toContain('没有可用的工作区，无法打开设计会话。')
    expect(html).toContain('重试')
  })

  it('无 workspaceId 的独立兜底项目：显示「仅本项目」与项目口径空态', () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkflowEditor, {
        workflows: [],
        project: { id: 'legacy-p', name: '旧项目' },
        onChanged: async () => undefined,
        onError: () => undefined,
      }),
    )
    expect(html).toContain('data-scope="project"')
    expect(html).toContain('仅本项目')
    expect(html).toContain('这个项目还没有流程模板')
    expect(html).toContain('建好后会只属于这个项目')
    expect(html).not.toContain('alflow-legacy')
    expect(html).not.toContain('workspaceId')
  })

  it('本工作区有模板但项目未登记：显示待选态与候选列表，不显示假空态', () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkflowEditor, {
        workflows: [flow],
        project: { id: 'p1', name: '项目一', workspaceId: 'ws-1' },
        onChanged: async () => undefined,
        onError: () => undefined,
      }),
    )
    expect(html).toContain('这个项目还没选好流程')
    expect(html).toContain('让 AI 帮我选择流程')
    expect(html).toContain('从已有模板选择')
    expect(html).toContain('官网改版流程')
    expect(html).toContain('设为默认')
    expect(html).not.toContain('还没有流程模板')
  })

  it('看板零流程且无任务：显示空看板说明；设计失败时改成可操作提示', () => {
    const baseProps = {
      tickets: [],
      allTickets: [],
      workflows: [],
      project,
      selectedId: '',
      onSelect: () => undefined,
      onMove: () => undefined,
    }
    const html = renderToStaticMarkup(React.createElement(Kanban, baseProps))
    expect(html).toContain('还没有任务')
    expect(html).toContain('AI 会先设计一套流程')
    const failed = renderToStaticMarkup(React.createElement(Kanban, { ...baseProps, designFailed: true }))
    expect(failed).toContain('点「重试」或修改描述后，任务会自动出现在这里。')
  })
})
