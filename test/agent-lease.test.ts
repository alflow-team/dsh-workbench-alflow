// #157：冷恢复 agent 租约与内存压力下的 LRU 释放。
import { describe, expect, it, vi } from 'vitest'
import { createAgentLeaseRegistry } from '../src/host/agent-lease'

describe('createAgentLeaseRegistry', () => {
  it('引用计数：活动租约期间不释放，释放后才可以', async () => {
    let clock = 0
    const registry = createAgentLeaseRegistry({ now: () => clock })
    const release = registry.acquire('s1', 'probe', { materialized: true })
    clock += 10
    const disposed: string[] = []
    const result = await registry.releaseIdle({
      maxKeep: 0,
      isIdle: () => true,
      dispose: async (id) => { disposed.push(id); return true },
    })
    expect(result).toEqual([])
    expect(disposed).toEqual([])
    release()
    const after = await registry.releaseIdle({
      maxKeep: 0,
      isIdle: () => true,
      dispose: async (id) => { disposed.push(id); return true },
    })
    expect(after).toEqual(['s1'])
    expect(registry.size()).toBe(0)
  })

  it('只释放 AlFlow 自己物化的 agent', async () => {
    const registry = createAgentLeaseRegistry()
    registry.acquire('owned', 'recovery', { materialized: true })()
    registry.acquire('borrowed', 'work')()
    const released = await registry.releaseIdle({
      maxKeep: 0,
      isIdle: () => true,
      dispose: async () => true,
    })
    expect(released).toEqual(['owned'])
    expect(registry.entries().map((entry) => entry.sessionId)).toEqual(['borrowed'])
  })

  it('按最近使用时间 LRU：保留 maxKeep 个最新的空闲 agent', async () => {
    let clock = 0
    const registry = createAgentLeaseRegistry({ now: () => (clock += 1) })
    for (const id of ['a', 'b', 'c', 'd']) registry.acquire(id, 'probe', { materialized: true })()
    const released = await registry.releaseIdle({
      maxKeep: 2,
      isIdle: () => true,
      dispose: async () => true,
    })
    // a、b 最旧 → 释放；c、d 保留。
    expect(released.sort()).toEqual(['a', 'b'])
    expect(registry.entries().map((entry) => entry.sessionId).sort()).toEqual(['c', 'd'])
  })

  it('宿主仍在跑的 agent 不释放', async () => {
    const registry = createAgentLeaseRegistry()
    registry.acquire('busy', 'recovery', { materialized: true })()
    const dispose = vi.fn(async () => true)
    const released = await registry.releaseIdle({
      maxKeep: 0,
      isIdle: () => false,
      dispose,
    })
    expect(released).toEqual([])
    expect(dispose).not.toHaveBeenCalled()
    expect(registry.size()).toBe(1)
  })

  it('dispose 抛错时保留记录，下一轮再试', async () => {
    const registry = createAgentLeaseRegistry()
    registry.acquire('s1', 'probe', { materialized: true })()
    const released = await registry.releaseIdle({
      maxKeep: 0,
      isIdle: () => true,
      dispose: async () => { throw new Error('宿主拒绝') },
    })
    expect(released).toEqual([])
    expect(registry.size()).toBe(1)
    const second = await registry.releaseIdle({
      maxKeep: 0,
      isIdle: () => true,
      dispose: async () => true,
    })
    expect(second).toEqual(['s1'])
  })

  it('dispose 返回 false（不是本控制器持有的 handle）时忘掉记录但不计入释放', async () => {
    const registry = createAgentLeaseRegistry()
    registry.acquire('s1', 'probe', { materialized: true })()
    const released = await registry.releaseIdle({
      maxKeep: 0,
      isIdle: () => true,
      dispose: async () => false,
    })
    expect(released).toEqual([])
    expect(registry.size()).toBe(0)
  })

  it('释放函数幂等，forget 后不再跟踪', () => {
    const registry = createAgentLeaseRegistry()
    const release = registry.acquire('s1', 'probe', { materialized: true })
    release()
    release()
    expect(registry.entries()[0]!.active).toBe(0)
    registry.forget('s1')
    expect(registry.size()).toBe(0)
    expect(registry.acquire('', 'probe')).toBeTypeOf('function')
  })
})

describe('pickDisposeOwned', () => {
  it('优先用 sessionController.disposeOwned', async () => {
    const { pickDisposeOwned } = await import('../src/host/agent-lease')
    const calls: string[] = []
    const dispose = pickDisposeOwned({
      disposeOwned: async (id) => { calls.push(`outer:${id}`); return true },
      agents: { disposeOwned: async (id) => { calls.push(`inner:${id}`); return true } },
    })
    expect(await dispose!('s1')).toBe(true)
    expect(calls).toEqual(['outer:s1'])
  })

  it('回退到内部 agent 控制器的 disposeOwned', async () => {
    const { pickDisposeOwned } = await import('../src/host/agent-lease')
    const calls: string[] = []
    const dispose = pickDisposeOwned({ agents: { disposeOwned: async (id) => { calls.push(id); return false } } })
    expect(await dispose!('s2')).toBe(false)
    expect(calls).toEqual(['s2'])
  })

  it('两种形状都没有时返回 undefined（不假装能释放）', async () => {
    const { pickDisposeOwned } = await import('../src/host/agent-lease')
    expect(pickDisposeOwned(undefined)).toBeUndefined()
    expect(pickDisposeOwned({})).toBeUndefined()
    expect(pickDisposeOwned({ agents: {} })).toBeUndefined()
  })
})
