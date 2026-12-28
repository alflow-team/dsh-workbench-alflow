// ⌘K 文本搜索（纯函数）。优先级 / 角色 / 标签筛选已按用户要求删除（1.3.0）。
import { describe, expect, it } from 'vitest'
import { searchTickets, sortByUpdatedAtDesc } from '../client/api'
import type { Ticket } from '../src/domain/types'

const ticket = (over: Partial<Ticket>): Ticket => ({
  id: over.id ?? Math.random().toString(36).slice(2),
  projectId: 'p',
  number: 1,
  title: '登录页',
  description: '支持手机号登录',
  status: 'spec',
  priority: 'none',
  workflowId: 't',
  workflowSteps: [{ id: 'spec' }],
  workflowEdges: [],
  labels: [],
  version: 1,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const list = [
  ticket({ number: 1, title: '登录页', description: '支持手机号登录' }),
  ticket({ number: 2, title: '接口鉴权', description: 'JWT 校验', priority: 'high', assigneeRole: 'developer', labels: ['后端'] }),
  ticket({ number: 3, title: '写文档', description: '' }),
]

describe('searchTickets', () => {
  it('空串 / 全空格返回全部，且是同一个数组', () => {
    expect(searchTickets(list, '')).toBe(list)
    expect(searchTickets(list, '   ')).toBe(list)
  })
  it('匹配标题 / 描述 / 编号，不区分大小写', () => {
    expect(searchTickets(list, '手机号').map((t) => t.number)).toEqual([1])
    expect(searchTickets(list, '#2').map((t) => t.number)).toEqual([2])
    expect(searchTickets(list, 'jwt').map((t) => t.number)).toEqual([2])
    expect(searchTickets(list, '不存在')).toEqual([])
  })
})

describe('列表分组排序', () => {
  it('每个状态分组内按 updatedAt 倒序，最近更新的排最上面', () => {
    const a = ticket({ number: 1, updatedAt: 10 })
    const b = ticket({ number: 2, updatedAt: 30 })
    const c = ticket({ number: 3, updatedAt: 20 })
    expect(sortByUpdatedAtDesc([a, b, c]).map((t) => t.number)).toEqual([2, 3, 1])
    // 不改原数组
    const original = [a, b, c]
    sortByUpdatedAtDesc(original)
    expect(original.map((t) => t.number)).toEqual([1, 2, 3])
  })
})
