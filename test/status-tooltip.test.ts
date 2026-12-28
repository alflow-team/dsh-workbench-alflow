import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/domain/types'
import { tooltipChildren, usefulStatusDetail } from '../client/status-tooltip'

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

describe('任务状态 tooltip', () => {
  it('只保留标签之外的补充信息，重复标签或笼统兜底文案不展示', () => {
    expect(usefulStatusDetail({ kind: 'running', label: '运行中', detail: '执行中' })).toBeUndefined()
    expect(usefulStatusDetail({ kind: 'waiting_feedback', label: '等待回复', detail: '等待确认或回复' })).toBeUndefined()
    expect(usefulStatusDetail({ kind: 'not_started', label: '待派发', detail: '当前节点尚未派发' })).toBeUndefined()
    expect(usefulStatusDetail({
      kind: 'waiting_feedback',
      label: '等待回复',
      detail: '等待用户决策：登录回调地址用测试服还是正式服？',
    })).toBe('登录回调地址用测试服还是正式服？')
  })

  it('有用原因会先规范化并截断，避免 tooltip 面积跟着正文无限增长', () => {
    const detail = usefulStatusDetail({
      kind: 'error_blocked',
      label: '异常停止',
      detail: `执行出错：${'很长的错误信息'.repeat(50)}`,
    })
    expect(detail).toHaveLength(180)
    expect(detail?.endsWith('…')).toBe(true)
  })

  it('列出全部子任务：未完成项优先、超过 3 条也不截断、不返回剩余数量', () => {
    const parent = ticket('parent', 1)
    const children = [
      ticket('done', 2, { parentId: parent.id, status: 'done' }),
      ticket('run-1', 3, { parentId: parent.id }),
      ticket('env-1', 4, { parentId: parent.id, waitReason: 'waiting_env' }),
      ticket('run-2', 5, { parentId: parent.id }),
      ticket('human', 6, { parentId: parent.id, waitReason: 'waiting_human' }),
      ticket('run-3', 7, { parentId: parent.id }),
      ticket('no-agent', 8, { parentId: parent.id, waitReason: 'no_agent' }),
      ticket('cancelled', 9, { parentId: parent.id, status: 'cancelled' }),
      ticket('archived', 10, { parentId: parent.id, archived: true }),
    ]
    const result = tooltipChildren([parent, ...children], parent.id)
    expect(Array.isArray(result)).toBe(true)
    expect(result.map((item) => item.id)).toEqual([
      'human',
      'env-1',
      'no-agent',
      'run-1',
      'run-2',
      'run-3',
      'done',
      'cancelled',
    ])
  })

  it('已完成和已取消的子任务也全部保留（终态不丢、排序在同档按 #number 升序）', () => {
    const parent = ticket('parent', 1)
    const children = [
      ticket('running', 3, { parentId: parent.id }),
      ticket('done-2', 4, { parentId: parent.id, status: 'done' }),
      ticket('cancelled', 5, { parentId: parent.id, status: 'cancelled' }),
      ticket('done-1', 2, { parentId: parent.id, status: 'done' }),
    ]
    const result = tooltipChildren([parent, ...children], parent.id)
    expect(result.map((item) => item.id)).toEqual(['running', 'done-1', 'done-2', 'cancelled'])
  })

  it('状态标签 hover 不再有 3 条上限或「另 N 个子任务…」提示，标题不再单行省略', async () => {
    const kanban = await readFile(new URL('../client/kanban.tsx', import.meta.url), 'utf8')
    const tooltip = await readFile(new URL('../client/status-tooltip.ts', import.meta.url), 'utf8')
    expect(tooltip).not.toContain('MAX_TOOLTIP_CHILDREN')
    expect(kanban).not.toContain('MAX_TOOLTIP_CHILDREN')
    expect(kanban).not.toContain('remaining')
    expect(kanban).not.toContain('个子任务…')
    expect(kanban).toContain('tooltipChildren(allTickets, t.id)')
    expect(kanban).toContain('overflowY: \'auto\'')
    expect(kanban).toContain('overflowWrap: \'anywhere\'')
  })

  it('列表和看板整行不再触发状态 hover；只有 StatusBadge 自身接收鼠标事件', async () => {
    const source = await readFile(new URL('../client/kanban.tsx', import.meta.url), 'utf8')
    expect(source).not.toContain('openStatusHover')
    expect(source).not.toContain('onMouseEnter={(event) => openStatusHover')
    expect(source).toContain('<StatusBadge')
  })
})
