import { describe, expect, it } from 'vitest'
import { listChildCatalog, readChildSurface, resolveChildByCatalog } from '../src/host/child-session'

describe('child-session 解析', () => {
  const catalog = {
    // catalog 投影：只有 id + 描述性 label，没有短名。
    listChildren: async () => [{ id: 'uuid-a', label: '开发节点子代理' }],
  }
  // 真机：catalog 投影只剩 label；短名 cr-node 只在父会话原始日志的 subagent/catalog 事件里。
  const log = {
    readSession: async () => ({
      events: [
        { type: 'session' },
        { type: 'subagent/catalog', data: { version: 3, childId: 'uuid-c', label: '代码审查节点子代理', name: 'cr-node' } },
        { type: 'subagent/catalog', data: { version: 3, childId: 'uuid-b', label: '需求评审子代理', name: 'pm-req-review' } },
      ],
    }),
  }

  it('label 和真实 id 都能解析；解析不到返回 undefined', async () => {
    expect(await resolveChildByCatalog('开发节点子代理', 'parent', { subagents: catalog })).toBe('uuid-a')
    expect(await resolveChildByCatalog('uuid-a', 'parent', { subagents: catalog })).toBe('uuid-a')
    expect(await resolveChildByCatalog('nope', 'parent', { subagents: catalog })).toBeUndefined()
    expect(await resolveChildByCatalog('cr-node', undefined, { subagents: catalog })).toBeUndefined()
    expect(await resolveChildByCatalog('cr-node', 'parent', undefined)).toBeUndefined()
  })

  it('短名只在原始 subagent/catalog 事件里：readSession 解析 name，并与 listChildren 合并去重', async () => {
    expect(await resolveChildByCatalog('cr-node', 'parent', { query: log })).toBe('uuid-c')
    expect(await resolveChildByCatalog('pm-req-review', 'parent', { query: log })).toBe('uuid-b')
    expect(await resolveChildByCatalog('开发节点子代理', 'parent', { query: log, subagents: catalog })).toBe('uuid-a')
    expect(await resolveChildByCatalog('cr-node', 'parent', { query: log, subagents: catalog })).toBe('uuid-c')
    const merged = await listChildCatalog('parent', { query: log, subagents: catalog })
    expect(merged.map((c) => c.id).sort()).toEqual(['uuid-a', 'uuid-b', 'uuid-c'])
    expect(merged.find((c) => c.id === 'uuid-b')?.name).toBe('pm-req-review')
  })

  it('catalog 读失败不抛，按解析不到处理', async () => {
    const broken = { listChildren: async () => { throw new Error('boom') } }
    expect(await resolveChildByCatalog('cr-node', 'parent', { subagents: broken })).toBeUndefined()
    const brokenLog = { readSession: async () => { throw new Error('boom') } }
    expect(await resolveChildByCatalog('cr-node', 'parent', { query: brokenLog })).toBeUndefined()
  })

  it('readSurface：直接命中不查 catalog；失败后按 label 解析再读，并标记需回写', async () => {
    const readIds: string[] = []
    const query = {
      readSession: log.readSession,
      readSurface: async (id: string) => {
        readIds.push(id)
        if (id === 'cr-node') throw new Error('session not found')
        return { id }
      },
    }
    const a = await readChildSurface({ child: 'uuid-c', parentSessionId: 'parent', query, subagents: catalog })
    expect(a).toEqual({ sessionId: 'uuid-c', surface: { id: 'uuid-c' }, resolvedFromLabel: false })
    const b = await readChildSurface({ child: 'cr-node', parentSessionId: 'parent', query, subagents: catalog })
    expect(b.sessionId).toBe('uuid-c')
    expect(b.resolvedFromLabel).toBe(true)
    expect(readIds).toEqual(['uuid-c', 'cr-node', 'uuid-c'])
  })

  it('readSurface 两次都失败时抛原始错误，不吞掉', async () => {
    const query = { readSurface: async () => { throw new Error('session not found') } }
    await expect(readChildSurface({ child: 'nope', parentSessionId: 'parent', query, subagents: catalog })).rejects.toThrow('session not found')
  })
})
