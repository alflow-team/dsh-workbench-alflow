// 流程页模板切换器 / 新建模板 / 导入登记（#28）。
// 纯函数（选项分组 / 新建导入体 / 登记入参 / 勾选联动）直接测；界面用静态渲染（renderToStaticMarkup）看字段与选项，
// 交互（切换 / 提交）由纯函数覆盖——和 kanban-ui / automation-ui 同一口径。
import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  FlowTemplateField,
  NewTemplateDialog,
  ProjectWorkflowsSection,
  TemplateRegisterChecks,
  flowTemplateGroups,
  hasTemplateChoice,
  newTemplateImportInput,
  nextRegisterChoice,
  projectWorkflowsInput,
  templateAutoRegisterInput,
} from '../client/flow-templates'
import { checkImportedWorkflow } from '../src/domain/workflow-import'
import { validateWorkflow } from '../src/domain/workflow'
import type { WorkflowDef } from '../src/domain/types'

const reqFlow: WorkflowDef = {
  templateId: 'req-flow',
  name: '需求交付流程',
  version: '1',
  revision: 3,
  steps: [
    { id: 'dev', title: '开发', isStart: true },
    { id: 'review', title: '评审' },
  ],
  edges: [{ from: 'dev', to: 'review', label: '提交评审' }],
}
const secondFlow: WorkflowDef = {
  templateId: 'second-flow',
  name: '第二套流程',
  version: '1',
  steps: [{ id: 'wait', title: '等待' }],
  edges: [],
  completionModes: [{ id: 'finished', name: '已完成', requiresVersion: true }],
}
const standard: WorkflowDef = {
  templateId: 'software-dev-standard',
  name: '标准流程',
  version: '7.2',
  builtin: true,
  steps: [{ id: 'a', title: 'A' }],
  edges: [],
}
const workflows = [reqFlow, secondFlow, standard]
const project = { id: 'p', defaultWorkflowId: 'second-flow', workflowIds: ['req-flow', 'second-flow'] }

describe('流程页切换器选项', () => {
  it('项目登记的流程在前、默认流程第一；没登记的模板收在「其它模板」', () => {
    const groups = flowTemplateGroups(project, workflows)
    expect(groups.registered.map((o) => o.id)).toEqual(['second-flow', 'req-flow'])
    expect(groups.registered[0]).toMatchObject({ name: '第二套流程', isDefault: true, revision: 1 })
    expect(groups.registered[1]).toMatchObject({ name: '需求交付流程', isDefault: false, revision: 3 })
    expect(groups.others.map((o) => o.id)).toEqual(['software-dev-standard'])
    expect(hasTemplateChoice(groups)).toBe(true)
  })

  it('默认流程没写进登记列表时也排第一；老项目（没有 workflowIds）只有默认流程算登记', () => {
    expect(flowTemplateGroups({ id: 'p', defaultWorkflowId: 'req-flow', workflowIds: ['second-flow'] }, workflows).registered.map((o) => o.id))
      .toEqual(['req-flow', 'second-flow'])
    const legacy = flowTemplateGroups({ id: 'p', defaultWorkflowId: 'req-flow' }, workflows)
    expect(legacy.registered.map((o) => o.id)).toEqual(['req-flow'])
    expect(legacy.others.map((o) => o.id)).toEqual(['second-flow', 'software-dev-standard'])
  })

  it('登记了但模板已经不在的 id 不出现在任何分组；默认流程缺失时登记组为空', () => {
    const groups = flowTemplateGroups({ id: 'p', defaultWorkflowId: 'req-flow', workflowIds: ['req-flow', 'gone'] }, workflows)
    expect(groups.registered.map((o) => o.id)).toEqual(['req-flow'])
    expect(groups.others.map((o) => o.id)).toEqual(['second-flow', 'software-dev-standard'])
    const missingDefault = flowTemplateGroups({ id: 'p', defaultWorkflowId: 'gone' }, [reqFlow])
    expect(missingDefault.registered).toEqual([])
    expect(missingDefault.others.map((o) => o.id)).toEqual(['req-flow'])
  })

  it('没有项目 / 没有模板时不会崩：没有项目按第一个模板算当前流程', () => {
    expect(flowTemplateGroups(undefined, workflows).registered.map((o) => o.id)).toEqual(['req-flow'])
    const empty = flowTemplateGroups({ id: 'p' }, [])
    expect(empty).toEqual({ registered: [], others: [] })
    expect(hasTemplateChoice(empty)).toBe(false)
  })

  it('静态渲染：多套模板是分组下拉，默认流程带「（默认）」并选中当前模板', () => {
    const html = renderToStaticMarkup(
      React.createElement(FlowTemplateField, {
        groups: flowTemplateGroups(project, workflows),
        current: secondFlow,
        onChange: () => undefined,
      }),
    )
    expect(html).toContain('aria-label="流程模板"')
    expect(html).toContain('<optgroup label="项目流程">')
    expect(html).toContain('<optgroup label="其它模板">')
    expect(html).toContain('<option value="second-flow" selected="">第二套流程（默认）</option>')
    expect(html).toContain('<option value="req-flow">需求交付流程</option>')
    expect(html).toContain('<option value="software-dev-standard">标准流程</option>')
    // 登记的在前（默认第一），其它模板在后。
    expect(html.indexOf('value="second-flow"')).toBeLessThan(html.indexOf('value="req-flow"'))
    expect(html.indexOf('value="req-flow"')).toBeLessThan(html.indexOf('value="software-dev-standard"'))
  })

  it('静态渲染：只有一套模板时保持原来的静态文本，不出现下拉', () => {
    const groups = flowTemplateGroups({ id: 'p', defaultWorkflowId: 'req-flow' }, [reqFlow])
    expect(hasTemplateChoice(groups, 'req-flow')).toBe(false)
    const html = renderToStaticMarkup(
      React.createElement(FlowTemplateField, { groups, current: reqFlow, onChange: () => undefined }),
    )
    expect(html).not.toContain('<select')
    expect(html).toContain('aria-label="当前项目流程"')
    expect(html).toContain('需求交付流程（版本 3）')
  })

  it('静态渲染：单流程老项目（只登记一套、库里还有别的模板）显示自己的流程时观感不变', () => {
    const legacy = flowTemplateGroups({ id: 'p', defaultWorkflowId: 'req-flow' }, workflows)
    expect(legacy.registered.map((o) => o.id)).toEqual(['req-flow'])
    expect(hasTemplateChoice(legacy, 'req-flow')).toBe(false)
    const html = renderToStaticMarkup(
      React.createElement(FlowTemplateField, { groups: legacy, current: reqFlow, onChange: () => undefined }),
    )
    expect(html).not.toContain('<select')
    expect(html).toContain('aria-label="当前项目流程"')
    expect(html).toContain('需求交付流程（版本 3）')
  })

  it('静态渲染：单流程项目正在显示未登记的模板时出现下拉（否则切不回项目流程）', () => {
    const legacy = flowTemplateGroups({ id: 'p', defaultWorkflowId: 'req-flow' }, workflows)
    expect(hasTemplateChoice(legacy, 'software-dev-standard')).toBe(true)
    const html = renderToStaticMarkup(
      React.createElement(FlowTemplateField, { groups: legacy, current: standard, onChange: () => undefined }),
    )
    expect(html).toContain('aria-label="流程模板"')
    expect(html).toContain('<option value="req-flow">需求交付流程（默认）</option>')
    expect(html).toContain('<option value="software-dev-standard" selected="">标准流程</option>')
  })

  it('静态渲染：用户在本页切换过模板后保持下拉（keepPicker），切回项目流程也还看得到未登记的模板', () => {
    const legacy = flowTemplateGroups({ id: 'p', defaultWorkflowId: 'req-flow' }, workflows)
    const html = renderToStaticMarkup(
      React.createElement(FlowTemplateField, { groups: legacy, current: reqFlow, onChange: () => undefined, keepPicker: true }),
    )
    expect(html).toContain('aria-label="流程模板"')
    expect(html).toContain('<optgroup label="其它模板">')
    expect(html).toContain('<option value="software-dev-standard">标准流程</option>')
  })
})

describe('新建模板的导入体（workflow.import 入参）', () => {
  it('从零开始：只有一个入口节点、没有连线，不带 templateId，能过导入边界与图校验', () => {
    const def = newTemplateImportInput({ name: '  新流程  ', description: '  说明  ', start: 'blank' })
    expect(def.name).toBe('新流程')
    expect(def.description).toBe('说明')
    expect(def.version).toBe('1')
    expect('templateId' in def).toBe(false)
    expect(def.steps).toHaveLength(1)
    expect(def.steps[0]).toMatchObject({ isStart: true })
    expect(def.edges).toEqual([])
    expect(validateWorkflow(def).ok).toBe(true)
    expect(checkImportedWorkflow(def).ok).toBe(true)
  })

  it('复制当前模板：深拷贝节点 / 连线 / 完成方式，不带来源的 id / revision / builtin', () => {
    const def = newTemplateImportInput({ name: '副本', start: 'copy', source: secondFlow })
    expect(def.name).toBe('副本')
    expect('templateId' in def).toBe(false)
    expect(def).not.toHaveProperty('revision')
    expect(def).not.toHaveProperty('builtin')
    expect(def.steps).toEqual(secondFlow.steps)
    expect(def.edges).toEqual(secondFlow.edges)
    expect(def.completionModes).toEqual(secondFlow.completionModes)
    // 改副本不影响来源模板。
    def.steps[0]!.title = '改过的'
    expect(secondFlow.steps[0]!.title).toBe('等待')
    const fromBuiltin = newTemplateImportInput({ name: '标准副本', start: 'copy', source: standard })
    expect(fromBuiltin).not.toHaveProperty('builtin')
    expect(checkImportedWorkflow(fromBuiltin).ok).toBe(true)
    expect(validateWorkflow(fromBuiltin).ok).toBe(true)
  })

  it('名称为空会被导入边界拒绝（弹窗里创建按钮同样禁用）', () => {
    expect(checkImportedWorkflow(newTemplateImportInput({ name: '   ', start: 'blank' })).ok).toBe(false)
  })
})

describe('登记到项目 / 设为默认（project.workflows 入参）', () => {
  it('两个都没勾、或没有项目 / 模板 id 时不发命令', () => {
    expect(projectWorkflowsInput(project, 'new-flow', { register: false, setDefault: false })).toBeNull()
    expect(projectWorkflowsInput(undefined, 'new-flow', { register: true, setDefault: true })).toBeNull()
    expect(projectWorkflowsInput(project, '', { register: true, setDefault: false })).toBeNull()
  })

  it('只登记：workflowIds 是原有登记 + 新模板（去重），不带 defaultWorkflowId', () => {
    expect(projectWorkflowsInput(project, 'new-flow', { register: true, setDefault: false })).toEqual({
      projectId: 'p',
      workflowIds: ['req-flow', 'second-flow', 'new-flow'],
    })
    expect(projectWorkflowsInput(project, 'req-flow', { register: true, setDefault: false })).toEqual({
      projectId: 'p',
      workflowIds: ['req-flow', 'second-flow'],
    })
  })

  it('设为默认：带 defaultWorkflowId 且包含在 workflowIds 里；只勾默认也隐含登记', () => {
    expect(projectWorkflowsInput(project, 'new-flow', { register: false, setDefault: true })).toEqual({
      projectId: 'p',
      workflowIds: ['req-flow', 'second-flow', 'new-flow'],
      defaultWorkflowId: 'new-flow',
    })
    // 老项目没有 workflowIds：登记列表只有新模板。
    expect(projectWorkflowsInput({ id: 'p', defaultWorkflowId: 'req-flow' }, 'new-flow', { register: true, setDefault: false })).toEqual({
      projectId: 'p',
      workflowIds: ['new-flow'],
    })
  })

  it('勾选联动：设为默认隐含登记；取消登记同时取消默认；默认开着时登记被锁住', () => {
    expect(nextRegisterChoice({ register: false, setDefault: false }, 'setDefault', true)).toEqual({ register: true, setDefault: true })
    expect(nextRegisterChoice({ register: true, setDefault: true }, 'setDefault', false)).toEqual({ register: true, setDefault: false })
    expect(nextRegisterChoice({ register: true, setDefault: false }, 'register', false)).toEqual({ register: false, setDefault: false })
    expect(nextRegisterChoice({ register: true, setDefault: true }, 'register', false)).toEqual({ register: true, setDefault: true })
  })

  it('R3-M1 保存前自动登记：未登记到当前项目的模板补登记（只追加、不改默认）；已登记 / 没有项目返回 null', () => {
    expect(templateAutoRegisterInput(project, workflows, 'software-dev-standard')).toEqual({
      projectId: 'p',
      workflowIds: ['req-flow', 'second-flow', 'software-dev-standard'],
    })
    // 已经登记（默认流程也隐含登记）→ 不产生额外写入，workflow.edit 直接走自己的归属校验。
    expect(templateAutoRegisterInput(project, workflows, 'req-flow')).toBeNull()
    expect(templateAutoRegisterInput({ id: 'p', defaultWorkflowId: 'req-flow' }, workflows, 'req-flow')).toBeNull()
    // 老项目只登记默认流程：自动登记时保留默认流程，再追加新模板。
    expect(templateAutoRegisterInput({ id: 'p', defaultWorkflowId: 'req-flow' }, workflows, 'software-dev-standard')).toEqual({
      projectId: 'p',
      workflowIds: ['req-flow', 'software-dev-standard'],
    })
    expect(templateAutoRegisterInput(undefined, workflows, 'software-dev-standard')).toBeNull()
    expect(templateAutoRegisterInput(project, workflows, '')).toBeNull()
  })
})

describe('新建模板弹窗 / 导入弹窗勾选（静态渲染）', () => {
  it('新建弹窗有名称、描述、起点两个选项和两个登记勾选；默认从零开始、默认登记到当前项目', () => {
    const html = renderToStaticMarkup(
      React.createElement(NewTemplateDialog, {
        source: reqFlow,
        canRegister: true,
        onCancel: () => undefined,
        onSubmit: () => undefined,
      }),
    )
    expect(html).toContain('aria-label="新建模板"')
    expect(html).toContain('placeholder="模板名称"')
    expect(html).toContain('描述')
    expect(html).toContain('从零开始')
    expect(html).toContain('复制当前模板')
    expect(html).toContain('登记到当前项目')
    expect(html).toContain('设为项目默认')
    expect(html).toContain('创建')
    expect(html).toContain('取消')
    // 从零开始默认选中，复制可选；复制来源写在 hover 里。
    expect(html).toContain('<input type="radio" name="af-new-template-start" checked=""/>')
    expect(html).toContain('title="复制「需求交付流程」的节点和连线"')
    expect(html).not.toContain('checked="" disabled=""')
    // R3-M1：有当前项目时默认勾选「登记到当前项目」（否则新建后切到新模板保存必然 403）。
    expect(html).toContain('<input type="checkbox" checked=""/>')
    expect(html.match(/type="checkbox"[^>]*checked=""/g)).toHaveLength(1)
  })

  it('没有可复制的模板 / 没有当前项目时：复制不可选，登记勾选不出现', () => {
    const html = renderToStaticMarkup(
      React.createElement(NewTemplateDialog, {
        canRegister: false,
        onCancel: () => undefined,
        onSubmit: () => undefined,
      }),
    )
    expect(html).toContain('复制当前模板')
    expect(html).toContain('name="af-new-template-start" disabled=""')
    expect(html).not.toContain('登记到当前项目')
    expect(html).not.toContain('设为项目默认')
  })

  it('登记勾选：默认都不勾；设为默认时登记勾选自动勾上并锁住', () => {
    const none = renderToStaticMarkup(
      React.createElement(TemplateRegisterChecks, {
        choice: { register: false, setDefault: false },
        onChange: () => undefined,
      }),
    )
    expect(none).toContain('登记到当前项目')
    expect(none).toContain('设为项目默认')
    expect(none).not.toContain('checked=""')

    const asDefault = renderToStaticMarkup(
      React.createElement(TemplateRegisterChecks, {
        choice: { register: true, setDefault: true },
        onChange: () => undefined,
      }),
    )
    expect(asDefault).toContain('<input type="checkbox" disabled="" checked=""/>')
    expect(asDefault.match(/type="checkbox"[^>]*checked=""/g)).toHaveLength(2)
  })
})


describe('项目设置「项目流程」区（#24 FR-14）', () => {
  it('AC-52：列出全部模板（名称 / id / 节点数）、默认行禁用、给出设为默认与在途票提示（#161 去掉内置标记）', () => {
    const tickets = [
      { id: 't1', workflowId: 'req-flow', archived: false, status: 'dev' },
      { id: 't2', workflowId: 'req-flow', archived: false, status: 'done' },
      { id: 't3', workflowId: 'second-flow', archived: false, status: 'dev' },
    ]
    const html = renderToStaticMarkup(React.createElement(ProjectWorkflowsSection, {
      project: { id: 'p', defaultWorkflowId: 'second-flow', workflowIds: ['second-flow'] },
      workflows,
      tickets: tickets as never,
      onChanged: () => undefined,
      onNotice: () => undefined,
      onError: () => undefined,
    }))
    expect(html).toContain('项目流程')
    expect(html).toContain('建票只能选登记过的流程；取消登记不影响已在该流程上的票')
    expect(html).toContain('需求交付流程')
    expect(html).toContain('req-flow')
    expect(html).toContain('2 节点')
    // #161：默认零模板、无内置 seed / 内置保护语义；面板不再显示「内置」。
    expect(html).not.toContain('内置')
    expect(html).toContain('（默认）')
    expect(html).toContain('设为默认')
    // 默认流程行勾选且禁用（默认流程始终在允许集合里）
    expect(html).toContain('aria-label="登记 第二套流程"')
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*aria-label="登记 第二套流程"/)
    // 未登记的 req-flow 有 1 张在途票（done 不算）
    expect(html).toContain('1 张在途票在此流程上')
  })

  it('AC-55 空库时给出空态文案', () => {
    const html = renderToStaticMarkup(React.createElement(ProjectWorkflowsSection, {
      project: { id: 'p' },
      workflows: [],
      tickets: [],
      onChanged: () => undefined,
      onNotice: () => undefined,
      onError: () => undefined,
    }))
    expect(html).toContain('这个工作区还没有可用模板')
    expect(html).toContain('让 AI 帮我设计')
  })
})
