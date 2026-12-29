// 看板 / 列表界面接线（#18）：看板只画所选流程的列和票；列表显示全部票，表头只有「任务」一列（#48 去流程列，#52 去完成方式列）。
// 服务端静态渲染（renderToStaticMarkup）：交互（切换 / 筛选）由 client-columns.test.ts 的纯函数覆盖。
import { afterEach, describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Kanban } from '../client/kanban'
import type { Project, Ticket, WorkflowDef } from '../src/domain/types'

const standard: WorkflowDef = {
  templateId: 't',
  name: '标准流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }, { id: 'review', title: '评审' }],
  edges: [{ from: 'dev', to: 'review' }],
}
const release: WorkflowDef = {
  templateId: 't2',
  name: '发版流程',
  version: '1',
  steps: [{ id: 'wait', title: '待发版' }],
  edges: [],
  completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
}
const project = {
  id: 'p',
  name: 'P',
  defaultWorkflowId: 't',
  workflowIds: ['t', 't2'],
  createdAt: 1,
  archived: false,
} as Project

const ticket = (over: Partial<Ticket>): Ticket => ({
  id: 'id',
  projectId: 'p',
  number: 1,
  title: 'x',
  description: '',
  status: 'dev',
  priority: 'none',
  workflowId: 't',
  workflowSteps: standard.steps,
  workflowEdges: standard.edges,
  labels: [],
  version: 1,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const onStandard = ticket({ id: 'a', number: 1, title: '标准票', status: 'dev' })
const onReview = ticket({ id: 'a2', number: 4, title: '评审中的标准票', status: 'review' })
const onRelease = ticket({
  id: 'b',
  number: 2,
  title: '发版票',
  status: 'done',
  workflowId: 't2',
  workflowSteps: release.steps,
  workflowEdges: release.edges,
  completion: { modeId: 'released', modeName: '已上线', version: '1.36.31', at: 1 },
})
const waiting = ticket({
  id: 'c',
  number: 3,
  title: '等发版的票',
  status: 'wait',
  workflowId: 't2',
  workflowSteps: release.steps,
  workflowEdges: release.edges,
})

const render = (tickets: Ticket[], over: Record<string, unknown> = {}) => renderToStaticMarkup(
  React.createElement(Kanban, {
    tickets,
    workflows: [standard, release],
    project,
    selectedId: '',
    onSelect: () => undefined,
    onMove: () => undefined,
    ...over,
  }),
)

/** 静态渲染读不到 localStorage：给一个最小桩，让组件能按记住的视图渲染。 */
function withLocalStorage(values: Record<string, string>, run: () => void): void {
  const stub = {
    getItem: (key: string) => values[key] ?? null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }
  Object.defineProperty(globalThis, 'localStorage', { value: stub, configurable: true, writable: true })
  try {
    run()
  } finally {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage')
})

/** 取一张票的列表行 HTML，并拆出它的直接子元素（按标签配对深度，不依赖 DOM 库）。 */
function listRowChildren(html: string, id: string): string[] {
  const at = html.indexOf(`data-alflow-ticket="${id}"`)
  if (at < 0) throw new Error(`找不到列表行：${id}`)
  const openEnd = html.indexOf('>', at) + 1
  let rowEnd = -1
  let depth = 1
  const div = /<(\/?)div\b[^>]*>/g
  div.lastIndex = openEnd
  for (let m = div.exec(html); m; m = div.exec(html)) {
    depth += m[1] ? -1 : 1
    if (depth === 0) { rowEnd = m.index; break }
  }
  if (rowEnd < 0) throw new Error(`列表行没有闭合：${id}`)
  const inner = html.slice(openEnd, rowEnd)
  const children: string[] = []
  let childDepth = 0
  let start = 0
  const tag = /<(\/?)([a-zA-Z][\w-]*)[^>]*>/g
  for (let m = tag.exec(inner); m; m = tag.exec(inner)) {
    if (m[1] === '/') {
      childDepth -= 1
      if (childDepth === 0) children.push(inner.slice(start, tag.lastIndex))
    } else if (childDepth === 0) {
      start = m.index
      childDepth = 1
      if (m[0].endsWith('/>')) { children.push(inner.slice(start, tag.lastIndex)); childDepth = 0 }
    } else if (!m[0].endsWith('/>')) childDepth += 1
  }
  return children
}

describe('看板按流程切换', () => {
  it('默认画项目默认流程的列和票；另一套流程的列和票不混进来', () => {
    // AC9：空列不渲染——评审列要有一张票才出现。
    const html = render([onStandard, onReview, onRelease, waiting])
    expect(html).toContain('标准票')
    expect(html).toContain('开发')
    expect(html).toContain('评审')
    // 另一套流程的节点名和票都不出现在看板上，只提示还有几张在其它流程。
    expect(html).not.toContain('待发版')
    expect(html).not.toContain('发版票')
    expect(html).not.toContain('等发版的票')
    expect(html).toContain('其它流程 2 张')
    // 多流程项目才出现切换器。
    expect(html).toContain('aria-label="看板流程"')
  })

  it('只登记了一套流程的老项目不出现切换器', () => {
    const html = render([onStandard], { project: { ...project, workflowIds: undefined } })
    expect(html).toContain('标准票')
    expect(html).not.toContain('aria-label="看板流程"')
  })

  it('记住的流程失效（项目不再登记）时回落到默认流程', () => {
    withLocalStorage({ 'alflow.boardWorkflow.p': 'gone' }, () => {
      const html = render([onStandard, onRelease])
      expect(html).toContain('标准票')
      expect(html).not.toContain('发版票')
    })
  })

  it('记住的流程仍登记时按它画列和票', () => {
    withLocalStorage({ 'alflow.boardWorkflow.p': 't2' }, () => {
      const html = render([onStandard, onRelease, waiting])
      expect(html).toContain('发版票')
      expect(html).toContain('等发版的票')
      expect(html).not.toContain('标准票')
      expect(html).toContain('待发版')
    })
  })
})

describe('列表：全部票 + 只有「任务」一列表头（不再渲染流程列 / 完成方式列）', () => {
  it('两套流程的票都在；表头只有 1 个 span「任务」；行 = 编号 → 标题 → 徽标组（最后一个子元素、margin-left:auto）；列表区无「完成方式」；筛选只有「全部流程」和「全部节点」', () => {
    withLocalStorage({ 'alflow.kanbanView': 'list' }, () => {
      const html = render([onStandard, onRelease, waiting])
      expect(html).toContain('标准票')
      expect(html).toContain('发版票')
      expect(html).toContain('等发版的票')
      // 流程列与完成方式列都已删除：表头只剩「任务」一列；行内不再有额外单元格。
      const head = html.match(/<div[^>]*data-alflow-list-head[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? ''
      expect(head.match(/<span[^>]*>/g)).toHaveLength(1)
      expect(head).toContain('>任务</span>')
      expect(head).not.toContain('完成方式')
      expect(head).not.toContain('流程')
      expect(html).not.toContain('width:132px')
      expect(html).not.toContain('width:96px')
      expect(html).not.toContain('完成方式')
      // 行直接子元素只有 3 个：编号 → 标题（flex:1/minWidth:0 单行省略）→ 徽标组；徽标组在最后且自带 margin-left:auto。
      const row = listRowChildren(html, 'a')
      expect(row).toHaveLength(3)
      expect(row[0]).toContain('#1<')
      expect(row[1]).toContain('标准票')
      expect(row[1]).toContain('display:flex;align-items:center;flex:1;min-width:0')
      expect(row[2]).toBe(row[row.length - 1])
      expect(row[2]).toContain('margin-left:auto')
      expect(row[2]).toContain('justify-content:flex-end')
      // 流程名只在「按流程筛选」的 option 里出现一次（原流程列会带 title + 文本）。
      expect(html.match(/>标准流程</g)).toHaveLength(1)
      expect(html.match(/>发版流程</g)).toHaveLength(1)
      expect(html).toContain('<option value="t">标准流程</option>')
      expect(html).toContain('<option value="t2">发版流程</option>')
      expect(html).not.toContain('title="标准流程"')
      expect(html).not.toContain('title="发版流程"')
      // #120：完成方式不再占一列，但 done 票的「已上线 · 上线版本号」作为紧凑标签放进行内徽标组（第三个直接子元素），
      // 不再有 132px 的列占位 / 表头列（上面的 width:132px / 完成方式 断言保持不变）。
      expect(html).toContain('已上线 · 1.36.31')
      const releaseRow = listRowChildren(html, 'b')
      expect(releaseRow).toHaveLength(3)
      expect(releaseRow[2]).toContain('data-alflow-completion-tag')
      expect(releaseRow[2]).toContain('已上线 · 1.36.31')
      // 两个筛选：流程 + 当前节点；没有软件发版专用筛选。
      expect(html).toContain('全部流程')
      expect(html).toContain('全部节点')
      expect(html).toContain('aria-label="按当前节点筛选"')
      expect(html).not.toContain('全部完成方式')
      expect(html).not.toContain('按完成方式筛选')
      expect(html).not.toContain('type="checkbox"')
      // 「待发版」只作为发版流程自己的节点名出现（数据），不再有同名勾选框。
      expect(html).toContain('<option value="wait">待发版</option>')
      // 列表不出现看板的流程切换器。
      expect(html).not.toContain('aria-label="看板流程"')
    })
  })
})

describe('#30 看板默认只显示顶层任务（AC86）', () => {
  const flow: WorkflowDef = {
    ...standard,
    steps: [...standard.steps, { id: 'qa', title: '质量验收' }, { id: 'ua', title: '待用户验收', approvalBy: 'user' }],
    edges: [...standard.edges, { from: 'review', to: 'qa' }, { from: 'qa', to: 'ua' }],
  }
  const parent = ticket({ id: 'p', number: 10, title: '移动端 H5 页面', status: 'dev', workflowSteps: flow.steps, workflowEdges: flow.edges })
  const childDone = ticket({ id: 'c1', number: 11, title: '子任务 A 已完成', status: 'done', parentId: 'p', workflowSteps: flow.steps, workflowEdges: flow.edges })
  const childBlocked = ticket({ id: 'c2', number: 12, title: '子任务 B 阻塞', status: 'blocked', parentId: 'p', workflowSteps: flow.steps, workflowEdges: flow.edges })

  it('默认只有顶层卡；子任务进度并入运行徽标「子任务阻塞 · 1/2 完成 · 1 阻塞」；没有 ↳ 父任务 标签', () => {
    const html = render([parent, childDone, childBlocked], { workflows: [flow] })
    expect(html).toContain('移动端 H5 页面')
    expect(html).not.toContain('子任务 A 已完成')
    expect(html).not.toContain('子任务 B 阻塞')
    expect(html).toContain('子任务阻塞 · 1/2 完成 · 1 阻塞')
    expect(html).not.toContain('↳ 父任务')
    expect(html.match(/data-alflow-ticket="/g)).toHaveLength(1)
  })

  it('打开「显示子任务」或搜索中 → 子卡片出现，仍不带 ↳ 父任务 标签；done 子卡的交付文案在 hover 列表里派生', () => {
    const html = render([parent, childDone, childBlocked], { workflows: [flow], showSubtasks: true })
    expect(html).toContain('子任务 A 已完成')
    expect(html).toContain('子任务 B 阻塞')
    expect(html).not.toContain('↳ 父任务')
    expect(html.match(/data-alflow-ticket="/g)).toHaveLength(3)
    const revealed = render([parent, childDone, childBlocked], { workflows: [flow], revealSubtasks: true })
    expect(revealed.match(/data-alflow-ticket="/g)).toHaveLength(3)
  })

  it('AC9：看板空列不渲染；拖拽时才显示被拖卡片的合法目标列', () => {
    const html = render([parent, childDone], { workflows: [flow] })
    // 只有「开发」列有可见卡片；评审 / 质量验收 / 待用户验收 / 阻塞 / 完成 / 取消 列都不出现。
    expect(html).toContain('data-alflow-column="dev"')
    for (const col of ['review', 'qa', 'ua', 'blocked', 'done', 'cancelled']) expect(html).not.toContain(`data-alflow-column="${col}"`)
    // 有一张卡在评审列时评审列出现，其余空列仍隐藏。
    const review = ticket({ id: 'r', number: 13, title: '评审中的票', status: 'review', workflowSteps: flow.steps, workflowEdges: flow.edges })
    const html2 = render([parent, review], { workflows: [flow] })
    expect(html2).toContain('data-alflow-column="dev"')
    expect(html2).toContain('data-alflow-column="review"')
    expect(html2).not.toContain('data-alflow-column="ua"')
    expect(html2).not.toContain('data-alflow-column="done"')
  })
})

describe('AC9：卡片 / 列表行只保留运行徽标 + 执行设备徽标，靠右对齐', () => {
  const busy = ticket({
    id: 'busy',
    number: 20,
    title: '一张标签很多的长标题任务，用来确认标题有空间显示且截断时 hover 才显示完整标题',
    priority: 'high',
    assigneeRole: 'product_manager',
    needsMapping: true,
    sideEffectHold: true,
    executionDeviceId: 'dev-1',
    nodeSessions: { dev: { round: 1, agentName: 'dev', sessionId: 's1', startedAt: 1 } },
  })

  it('列表行不再出现优先级 / 角色 / 待映射 / 副作用锁定 / 流程 标签，只有运行徽标与执行设备徽标', () => {
    withLocalStorage({ 'alflow.kanbanView': 'list' }, () => {
      const html = render([busy], { deviceNames: { 'dev-1': 'Mac mini' } })
      expect(html).toContain('运行中')
      // 去掉流程列与完成方式列后，标题区仍是 flex:1 + minWidth:0 的单行省略容器；
      // 徽标组 marginLeft:auto 是行的最后一个直接子元素，直接贴住行右边缘。
      const row = listRowChildren(html, 'busy')
      expect(row).toHaveLength(3)
      expect(row[0]).toContain('#20<')
      expect(row[1]).toContain('display:flex;align-items:center;flex:1;min-width:0')
      expect(row[2]).toBe(row[row.length - 1])
      expect(row[2]).toContain('justify-content:flex-end;gap:4px;margin-left:auto;flex-shrink:0')
      expect(row[2]).toContain('运行中')
      expect(html).not.toContain('完成方式')
      expect(html).not.toContain('>高<')
      expect(html).not.toContain('产品经理')
      expect(html).not.toContain('待映射')
      expect(html).not.toContain('副作用锁定')
      expect(html).not.toContain('流程：')
      // 标题完整渲染（截断由 CSS 处理，hover 浮层只在交互时出现）。
      expect(html).toContain('一张标签很多的长标题任务')
    })
  })

  it('看板卡片同样只保留两类徽标，靠右对齐；不带 ↳ 父任务', () => {
    const html = render([busy, ticket({ id: 'kid', number: 21, title: '子', parentId: 'busy', status: 'done' })], {
      deviceNames: { 'dev-1': 'Mac mini' },
      showSubtasks: true,
    })
    expect(html).not.toContain('>高<')
    expect(html).not.toContain('待映射')
    expect(html).not.toContain('副作用锁定')
    expect(html).not.toContain('↳ 父任务')
    expect(html).not.toContain('流程：')
  })
})
