// #85 子任务展示：详情页完整子任务列表（纯 helper + 组件渲染 + 数据源 / 源码接线守卫）。
import { readFile } from 'node:fs/promises'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/domain/types'
import { sortSubtasks, subtaskNodeLabel, subtaskRunBadge } from '../client/subtask-list'
import { Detail, SubtaskList } from '../client/detail'
import { tooltipLeft, tooltipTop } from '../client/status-badge'

function ticket(id: string, number: number, patch: Partial<Ticket> = {}): Ticket {
  return {
    id,
    projectId: 'p-1',
    number,
    title: `任务 ${number}`,
    description: '',
    status: 'dev',
    priority: 'none',
    workflowId: 'wf',
    workflowSteps: [],
    workflowEdges: [],
    labels: [],
    version: 1,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

const steps: Ticket['workflowSteps'] = [
  { id: 'req', title: '需求评审' },
  { id: 'dev', title: '前端开发' },
  { id: 'be', name: 'dev-backend' },
  { id: 'plain' },
]

describe('子任务展示 helper（#85）', () => {
  it('节点 / 状态节点标签：系统态优先，其余沿用 columnLabel 的 title → name → id', () => {
    expect(subtaskNodeLabel(ticket('a', 1, { status: 'blocked', workflowSteps: steps }))).toBe('阻塞')
    expect(subtaskNodeLabel(ticket('a', 1, { status: 'done', workflowSteps: steps }))).toBe('完成')
    expect(subtaskNodeLabel(ticket('a', 1, { status: 'cancelled', workflowSteps: steps }))).toBe('取消')
    expect(subtaskNodeLabel(ticket('a', 1, { status: 'req', workflowSteps: steps }))).toBe('需求评审')
    expect(subtaskNodeLabel(ticket('a', 1, { status: 'be', workflowSteps: steps }))).toBe('dev-backend')
    expect(subtaskNodeLabel(ticket('a', 1, { status: 'plain', workflowSteps: steps }))).toBe('plain')
    expect(subtaskNodeLabel(ticket('a', 1, { status: 'ghost', workflowSteps: steps }))).toBe('ghost')
  })

  it('排序：等待回复 → 等待环境 → 待派发 → 进行中 → 已完成 → 已取消，同档 #number 升序，排除归档 / 非子任务', () => {
    const children = [
      ticket('cancelled', 20, { parentId: 'parent', status: 'cancelled' }),
      ticket('done-b', 10, { parentId: 'parent', status: 'done' }),
      ticket('run-b', 8, { parentId: 'parent' }),
      ticket('done-a', 4, { parentId: 'parent', status: 'done' }),
      ticket('no-agent', 6, { parentId: 'parent', waitReason: 'no_agent' }),
      ticket('env', 5, { parentId: 'parent', waitReason: 'waiting_env' }),
      ticket('run-a', 3, { parentId: 'parent' }),
      ticket('human', 7, { parentId: 'parent', waitReason: 'waiting_human' }),
      ticket('other', 2, { parentId: 'other-parent' }),
      ticket('archived', 1, { parentId: 'parent', archived: true }),
    ]
    expect(sortSubtasks(children, 'parent').map((item) => item.id)).toEqual([
      'human',
      'env',
      'no-agent',
      'run-a',
      'run-b',
      'done-a',
      'done-b',
      'cancelled',
    ])
  })

  it('运行状态标签与列表同源：非终态用 executionStatuses 的 label，终态补已完成 / 已取消，缺数据不编造', () => {
    expect(subtaskRunBadge(ticket('d', 1, { status: 'done' }))).toEqual({ label: '已完成', kind: 'done' })
    expect(subtaskRunBadge(ticket('c', 1, { status: 'cancelled' }))).toEqual({ label: '已取消', kind: 'cancelled' })
    expect(subtaskRunBadge(ticket('w', 1), { kind: 'waiting_feedback', label: '等待回复', detail: '' })).toEqual({
      label: '等待回复',
      kind: 'waiting_feedback',
    })
    expect(subtaskRunBadge(ticket('w', 1), { kind: 'waiting_children', label: '等待子任务完成', detail: '' })).toEqual({
      label: '等待子任务完成',
      kind: 'waiting_children',
    })
    // 没拿到 executionStatuses 时不能拿 childStatusText 的「进行中」冒充。
    expect(subtaskRunBadge(ticket('w', 1))).toBeUndefined()
    // 终态优先，不被过期的运行状态覆盖成「运行中」。
    expect(subtaskRunBadge(ticket('d', 1, { status: 'done' }), { kind: 'running', label: '运行中', detail: '' })).toEqual({
      label: '已完成',
      kind: 'done',
    })
  })
})

describe('SubtaskList（详情页完整子任务列表，#85）', () => {
  it('渲染全部 25 行（不截断），每行依次是节点标签 → #N → 完整标题 → 运行状态标签', () => {
    const subtasks = Array.from({ length: 25 }, (_, i) => ticket(`c-${i}`, i + 2, {
      parentId: 'parent',
      status: i === 24 ? 'done' : 'dev',
      workflowSteps: steps,
      title: `子任务 ${i + 1}：${'很长的完整标题'.repeat(8)}`,
    }))
    const html = renderToStaticMarkup(createElement(SubtaskList, {
      subtasks,
      executionStatuses: { 'c-0': { kind: 'running', label: '运行中', detail: '执行中' } },
      onOpenTicket: () => undefined,
    }))
    expect((html.match(/data-subtask-row=/g) ?? []).length).toBe(25)
    expect((html.match(/data-subtask-node-label=/g) ?? []).length).toBe(25)
    expect(html).toContain(`子任务 1：${'很长的完整标题'.repeat(8)}`)

    const start = html.indexOf('data-subtask-row="c-0"')
    const row = html.slice(start, html.indexOf('</button>', start))
    const nodeAt = row.indexOf('data-subtask-node-label="c-0"')
    const numberAt = row.indexOf('>#2<')
    const titleAt = row.indexOf('子任务 1：')
    const runAt = row.indexOf('运行中')
    expect(nodeAt).toBeGreaterThanOrEqual(0)
    expect(numberAt).toBeGreaterThan(nodeAt)
    expect(titleAt).toBeGreaterThan(numberAt)
    expect(runAt).toBeGreaterThan(titleAt)
    expect(row).toContain('>前端开发<')

    const doneStart = html.indexOf('data-subtask-row="c-24"')
    const doneRow = html.slice(doneStart, html.indexOf('</button>', doneStart))
    expect(doneRow).toContain('>已完成<')
  })

  it('终态显示已完成 / 已取消；没有 executionStatus 的非终态不显示假的「进行中」', () => {
    const html = renderToStaticMarkup(createElement(SubtaskList, {
      subtasks: [
        ticket('done', 2, { parentId: 'p', status: 'done', title: '已完成的子任务' }),
        ticket('cancelled', 3, { parentId: 'p', status: 'cancelled', title: '已取消的子任务' }),
        ticket('waiting', 4, { parentId: 'p', waitReason: 'waiting_env', title: '等环境的子任务' }),
      ],
      executionStatuses: {},
      onOpenTicket: () => undefined,
    }))
    expect(html).toContain('已完成')
    expect(html).toContain('已取消')
    expect(html).not.toContain('进行中')
  })

  it('点击行调用 onOpenTicket(child.id)；没有 onOpenTicket 时行不可点', () => {
    type Row = { props: { onClick?: () => void; disabled?: boolean; title?: string } }
    const opened: string[] = []
    const subtasks = [
      ticket('c-1', 2, { parentId: 'p', title: 'A' }),
      ticket('c-2', 3, { parentId: 'p', title: 'B' }),
    ]
    const tree = SubtaskList({ subtasks, onOpenTicket: (id) => opened.push(id) }) as unknown as { props: { children: Row[] } }
    const row = tree.props.children.find((item) => item.props.title === '打开子任务 #3')
    expect(row?.props.disabled).toBe(false)
    row?.props.onClick?.()
    expect(opened).toEqual(['c-2'])

    const readonly = SubtaskList({ subtasks }) as unknown as { props: { children: Row[] } }
    expect(readonly.props.children.every((item) => item.props.disabled === true && item.props.onClick === undefined)).toBe(true)
  })

  it('Detail 有未归档子任务时默认渲染完整子任务小节；无子任务时不渲染', () => {
    const parent = ticket('parent', 1, { workflowSteps: steps, title: '父任务' })
    const child = ticket('child-1', 2, {
      parentId: parent.id,
      workflowSteps: steps,
      status: 'dev',
      title: '子任务一：完整标题不应被省略',
    })
    const props = {
      ticket: parent,
      activities: [],
      onChanged: async () => undefined,
      onClose: () => undefined,
      onError: () => undefined,
      onOpenTicket: () => undefined,
    }
    const html = renderToStaticMarkup(createElement(Detail, { ...props, relatedTickets: [parent, child] }))
    expect(html).toContain('data-testid="subtask-list"')
    expect(html).toContain('data-subtask-row="child-1"')
    expect(html).toContain('子任务一：完整标题不应被省略')
    expect(html).toContain('前端开发')
    // 新版小节不是折叠的 <details>，默认可见。
    expect(html.indexOf('data-testid="subtask-list"')).toBeLessThan(html.indexOf('aria-label="过程记录"'))

    const empty = renderToStaticMarkup(createElement(Detail, { ...props, relatedTickets: [parent] }))
    expect(empty).not.toContain('data-testid="subtask-list"')
  })
})

describe('子任务展示接线守卫（#85）', () => {
  it('详情页用全量票（不受搜索词过滤），删除旧胶囊与折叠明细，并在详情内轮询 executionStatuses', async () => {
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    const source = detail.slice(detail.indexOf('export function SubtaskList'), detail.indexOf('function LoadingSpinner'))
    expect(panel).toContain('relatedTickets={allTickets}')
    expect(panel).not.toContain('relatedTickets={tickets}')
    expect(detail).toContain('const childTickets = sortSubtasks(relatedTickets, ticket.id)')
    expect(detail).toContain("op: 'tickets.executionStatuses'")
    expect(detail).toContain('<SubtaskList subtasks={childTickets}')
    expect(detail).not.toContain('openChildren.map')
    expect(detail).not.toContain('childStatusText(')
    expect(detail).not.toContain('↳ #{c.number}')
    expect(detail).not.toContain('title="点击打开子任务"')
    // 行内标题可换行、不省略；节点标签在 #N 之前。
    expect(source).not.toContain('textOverflow')
    expect(source).not.toContain('lineClamp')
    expect(source).toContain("overflowWrap: 'anywhere'")
    expect(source.indexOf('data-subtask-node-label')).toBeLessThan(source.indexOf('>#{child.number}<'))
    expect(source.indexOf('>#{child.number}<')).toBeLessThan(source.indexOf("flex: '1 1 160px'"))
    // 子任务多时详情正常页面滚动：没有内层限高把行藏起来。
    expect(source).not.toContain('overflowY')
    expect(source).not.toContain('slice(')
  })

  it('hover 浮层不再固定 180 高度 / 隐藏溢出，子任务区可滚动且按实际高度校正视口位置', async () => {
    const badge = await readFile(new URL('../client/status-badge.tsx', import.meta.url), 'utf8')
    expect(badge).not.toContain('TOOLTIP_ESTIMATED_HEIGHT')
    expect(badge).toContain("maxHeight: 'calc(100vh - 16px)'")
    expect(badge).toContain("overflowY: 'auto'")
    expect(badge).toContain("maxHeight: 'min(50vh, 320px)'")
    expect(badge).toContain('tipRef')
    expect(badge).toContain('offsetHeight')
    expect(badge).toContain('anchor.bottom')
  })
})

describe('状态标签 hover 浮层定位（#85）', () => {
  it('按实际高度决定放下方 / 上方，始终在视口内（top ≥ 8）', () => {
    expect(tooltipTop({ top: 100, bottom: 120 }, 180, 900)).toBe(126)
    expect(tooltipTop({ top: 700, bottom: 720 }, 300, 800)).toBe(394)
    expect(tooltipTop({ top: 20, bottom: 40 }, 500, 400)).toBe(8)
    const tall = tooltipTop({ top: 300, bottom: 320 }, 420, 500)
    expect(tall).toBeGreaterThanOrEqual(8)
    expect(tall + 420).toBeLessThanOrEqual(500 - 8)
  })

  it('水平方向不超出视口左右边界', () => {
    expect(tooltipLeft(100, 1000)).toBe(100)
    expect(tooltipLeft(0, 1000)).toBe(8)
    expect(tooltipLeft(990, 1000)).toBe(704)
    expect(tooltipLeft(0, 200)).toBe(8)
  })
})
