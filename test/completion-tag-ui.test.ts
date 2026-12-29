// #120：看板卡片 / 列表行 / 详情页头部的 done 票完成方式紧凑标签（已上线 · 上线版本号）。
// 服务端静态渲染：看板与列表共用 Kanban，详情页用 Detail；老票（无 completion / 无 releaseRecord）不显示标签。
import { afterEach, describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Kanban } from '../client/kanban'
import { Detail } from '../client/detail'
import type { Project, Ticket, WorkflowDef } from '../src/domain/types'

const release: WorkflowDef = {
  templateId: 't2',
  name: '发版流程',
  version: '1',
  steps: [{ id: 'wait', title: '待发版' }],
  edges: [],
  completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }, { id: 'unreleased', name: '未发布' }],
}

const project = {
  id: 'p',
  name: 'P',
  defaultWorkflowId: 't2',
  workflowIds: ['t2'],
  createdAt: 1,
  archived: false,
} as Project

const ticket = (over: Partial<Ticket>): Ticket => ({
  id: 'id',
  projectId: 'p',
  number: 1,
  title: 'x',
  description: '',
  status: 'done',
  priority: 'none',
  workflowId: 't2',
  workflowSteps: release.steps,
  workflowEdges: release.edges,
  labels: [],
  version: 1,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const shipped = ticket({
  id: 'shipped',
  number: 23,
  title: '已上线的票',
  completion: { modeId: 'released', modeName: '已上线', version: '1.36.45', at: 1 },
})
const legacyDone = ticket({ id: 'legacy', number: 24, title: '老票（无完成方式）' })
const noModeName = ticket({
  id: 'mode-fallback',
  number: 25,
  title: '无 modeName 快照',
  completion: { modeId: 'released', version: '1.36.46', at: 1 },
})

const renderKanban = (tickets: Ticket[], over: Record<string, unknown> = {}) => renderToStaticMarkup(
  React.createElement(Kanban, {
    tickets,
    workflows: [release],
    project,
    selectedId: '',
    onSelect: () => undefined,
    onMove: () => undefined,
    ...over,
  }),
)

const renderDetail = (t: Ticket) => renderToStaticMarkup(React.createElement(Detail, {
  ticket: t,
  workflows: [release],
  project,
  activities: [],
  onChanged: async () => undefined,
  onClose: () => undefined,
  onError: () => undefined,
}))

function withList(run: () => void): void {
  const stub = {
    getItem: (key: string) => (key === 'alflow.kanbanView' ? 'list' : null),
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

describe('#120 完成方式紧凑标签：done 票显示「已上线 · 上线版本号」', () => {
  it('看板卡片（grid）显示标签；老票不显示', () => {
    const html = renderKanban([shipped])
    expect(html).toContain('data-alflow-completion-tag')
    expect(html).toContain('已上线 · 1.36.45')
    // 不是恢复 #52 删掉的完成方式列：没有 132px 列占位 / 表头。
    expect(html).not.toContain('width:132px')
    expect(html).not.toContain('完成方式')

    const legacyHtml = renderKanban([legacyDone])
    expect(legacyHtml).not.toContain('data-alflow-completion-tag')
    expect(legacyHtml).not.toContain('已上线')
  })

  it('列表行（list）显示标签；老票不显示', () => {
    withList(() => {
      const html = renderKanban([shipped, legacyDone])
      expect(html).toContain('已上线 · 1.36.45')
      expect(html.match(/data-alflow-completion-tag/g)).toHaveLength(1)
      expect(html).not.toContain('width:132px')
    })
    withList(() => {
      const html = renderKanban([legacyDone])
      expect(html).not.toContain('data-alflow-completion-tag')
      expect(html).not.toContain('已上线')
    })
  })

  it('详情页头部显示标签；老票不显示', () => {
    const html = renderDetail(shipped)
    expect(html).toContain('data-alflow-completion-tag')
    expect(html).toContain('已上线 · 1.36.45')

    const legacyHtml = renderDetail(legacyDone)
    expect(legacyHtml).not.toContain('data-alflow-completion-tag')
    expect(legacyHtml).not.toContain('已上线')
  })

  it('没有 modeName 快照时按票所属流程声明取名（Kanban / Detail 都传了 workflows）', () => {
    expect(renderKanban([noModeName])).toContain('已上线 · 1.36.46')
    expect(renderDetail(noModeName)).toContain('已上线 · 1.36.46')
  })

  it('done 子任务有 completion 也显示（不发明数据，没有就不显示）', () => {
    const parent = ticket({ id: 'parent', number: 30, title: '父任务', status: 'dev' })
    const child = ticket({
      id: 'child',
      number: 31,
      title: '已上线子任务',
      parentId: 'parent',
      completion: { modeId: 'released', modeName: '已上线', version: '1.36.45', at: 1 },
    })
    const html = renderKanban([parent, child], { showSubtasks: true })
    expect(html.match(/data-alflow-completion-tag/g)).toHaveLength(1)
    expect(html).toContain('已上线 · 1.36.45')
  })
})
