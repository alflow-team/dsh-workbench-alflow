// #85 代码审查 r1 整改（P2）：状态标签 hover 的子任务清单 / 父任务进度摘要按全量项目票派生，
// 不受列表页搜索词过滤（panel 传给 Kanban 的 tickets 是 searchTickets 的结果）。
import { readFile } from 'node:fs/promises'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Project, Ticket, WorkflowDef } from '../src/domain/types'

// 静态渲染没有 hover：把 StatusBadge 换成始终展开的壳，直接暴露 children（kanban 的 childHover 清单）。
vi.mock('../client/status-badge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../client/status-badge')>()
  const { createElement } = await import('react')
  return {
    ...actual,
    // 同时带出 badge.label（父任务进度摘要就在 label 里），children 即 hover 的子任务清单。
    StatusBadge: (props: { badge?: { label: string }; children?: ReactNode }) =>
      createElement('span', { 'data-test-mock-status-badge': '' }, props.badge?.label ?? '', props.children ?? null),
  }
})

import { Kanban } from '../client/kanban'

const flow: WorkflowDef = {
  templateId: 't',
  name: '标准流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }, { id: 'review', title: '评审' }],
  edges: [{ from: 'dev', to: 'review' }],
}

const project = {
  id: 'p',
  name: 'P',
  defaultWorkflowId: 't',
  workflowIds: ['t'],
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
  workflowSteps: flow.steps,
  workflowEdges: flow.edges,
  labels: [],
  version: 1,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

describe('#85 P2：搜索词不裁状态标签 hover 的子任务清单', () => {
  it('tickets 只剩搜索命中的父任务时，hover 仍完整列出全部子任务（含已完成 / 已取消），进度也按全量票', async () => {
    const parent = ticket({ id: 'parent', number: 10, title: '父任务：子任务展示优化', status: 'dev' })
    const children = [
      ticket({ id: 'c-done', number: 11, parentId: 'parent', status: 'done', title: '子任务一：已完成' }),
      ticket({ id: 'c-ask', number: 12, parentId: 'parent', status: 'dev', waitReason: 'waiting_human', title: '子任务二：等待回复' }),
      ticket({ id: 'c-run', number: 13, parentId: 'parent', status: 'review', title: '子任务三：运行中' }),
      ticket({ id: 'c-cancel', number: 14, parentId: 'parent', status: 'cancelled', title: '子任务四：已取消' }),
    ]
    // 模拟 panel 的 searchTickets：搜索词只命中父任务，tickets 里没有子任务。
    const html = renderToStaticMarkup(createElement(Kanban, {
      tickets: [parent],
      allTickets: [parent, ...children],
      workflows: [flow],
      project,
      selectedId: '',
      onSelect: () => undefined,
      onMove: () => undefined,
    }))

    // 展示集合仍按搜索词：只画命中的父任务卡。
    expect((html.match(/data-alflow-ticket="/g) ?? []).length).toBe(1)
    // hover 清单不因搜索缺行：4 条全在，已完成的也保留。
    expect((html.match(/data-alflow-subtask-hover-row=/g) ?? []).length).toBe(4)
    for (const child of children) {
      expect(html).toContain(`data-alflow-subtask-hover-row="${child.id}"`)
      expect(html).toContain(child.title)
    }
    // 父任务进度摘要同样按全量票（1/4 完成），不是搜索过滤后的空家谱。
    expect(html).toContain('1/4 完成')

    // 接线守卫：panel 给 Kanban 传全量票；childHover / 家谱都读 allTickets。
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    const kanban = await readFile(new URL('../client/kanban.tsx', import.meta.url), 'utf8')
    expect(panel).toContain('allTickets={allTickets}')
    expect(kanban).toContain('tooltipChildren(allTickets, t.id)')
    expect(kanban).toContain('for (const t of allTickets)')
  })
})
