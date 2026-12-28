import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/domain/types'
import { MAX_TOOLTIP_CHILDREN, tooltipChildren, usefulStatusDetail } from '../client/status-tooltip'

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

  it('列出每个子任务的完成情况，未完成项优先，最多 3 条并返回剩余数量', () => {
    const parent = ticket('parent', 1)
    const children = [
      ticket('done', 2, { parentId: parent.id, status: 'done' }),
      ticket('run-1', 3, { parentId: parent.id }),
      ticket('env-1', 4, { parentId: parent.id, waitReason: 'waiting_env' }),
      ticket('run-2', 5, { parentId: parent.id }),
      ticket('human', 6, { parentId: parent.id, waitReason: 'waiting_human' }),
      ticket('run-3', 7, { parentId: parent.id }),
    ]
    const result = tooltipChildren([parent, ...children], parent.id)
    expect(result.visible).toHaveLength(MAX_TOOLTIP_CHILDREN)
    expect(result.visible.map((item) => item.id)).toEqual(['human', 'env-1', 'run-1'])
    expect(result.remaining).toBe(3)
  })

  it('子任务不超过 3 个时，已完成和已取消项也全部保留', () => {
    const parent = ticket('parent', 1)
    const children = [
      ticket('done', 2, { parentId: parent.id, status: 'done' }),
      ticket('running', 3, { parentId: parent.id }),
      ticket('cancelled', 4, { parentId: parent.id, status: 'cancelled' }),
    ]
    const result = tooltipChildren([parent, ...children], parent.id)
    expect(result.visible.map((item) => item.id)).toEqual(['running', 'done', 'cancelled'])
    expect(result.remaining).toBe(0)
  })

  it('列表和看板整行不再触发状态 hover；只有 StatusBadge 自身接收鼠标事件', async () => {
    const source = await readFile(new URL('../client/kanban.tsx', import.meta.url), 'utf8')
    expect(source).not.toContain('openStatusHover')
    expect(source).not.toContain('onMouseEnter={(event) => openStatusHover')
    expect(source).toContain('<StatusBadge')
  })
})
