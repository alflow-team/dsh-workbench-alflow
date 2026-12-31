// #157：会话存在性检查走会话目录，不物化 agent。
import { describe, expect, it, vi } from 'vitest'
import { createSessionExistenceChecker } from '../src/host/session-existence'

const record = (id: string, formatStatus?: string) => ({ header: { id }, ...(formatStatus ? { formatStatus } : {}) })

describe('createSessionExistenceChecker', () => {
  it('一次列举覆盖整个目录，TTL 内多次检查不再列举', async () => {
    const listSessions = vi.fn(async () => [record('a'), record('b')])
    let clock = 0
    const checker = createSessionExistenceChecker({ query: () => ({ listSessions }), now: () => clock, ttlMs: 30_000 })
    expect(await checker.check('a')).toBe(true)
    expect(await checker.check('b')).toBe(true)
    expect(await checker.check('missing')).toBe(false)
    expect(listSessions).toHaveBeenCalledTimes(1)
    clock += 31_000
    expect(await checker.check('a')).toBe(true)
    expect(listSessions).toHaveBeenCalledTimes(2)
  })

  it('格式不是 current 的会话按不可达处理（冷恢复同样会失败）', async () => {
    const checker = createSessionExistenceChecker({
      query: () => ({ listSessions: async () => [record('ok'), record('old', 'unsupported')] }),
    })
    expect(await checker.check('ok')).toBe(true)
    expect(await checker.check('old')).toBe(false)
  })

  it('没有 listSessions 时回退 filterSessions', async () => {
    const filterSessions = vi.fn(async () => [record('a')])
    const checker = createSessionExistenceChecker({ query: () => ({ filterSessions }) })
    expect(await checker.check('a')).toBe(true)
    expect(await checker.check('b')).toBe(false)
    expect(filterSessions).toHaveBeenCalledTimes(1)
  })

  it('宿主不支持列举时返回 undefined，调用方必须回退冷恢复', async () => {
    const checker = createSessionExistenceChecker({ query: () => ({}) })
    expect(await checker.check('a')).toBeUndefined()
    expect(await checker.check('')).toBeUndefined()
  })

  it('列举失败返回 undefined，不缓存失败结果', async () => {
    let fail = true
    const listSessions = vi.fn(async () => {
      if (fail) throw new Error('目录读不了')
      return [record('a')]
    })
    const log = vi.fn()
    const checker = createSessionExistenceChecker({ query: () => ({ listSessions }), log })
    expect(await checker.check('a')).toBeUndefined()
    expect(log).toHaveBeenCalled()
    fail = false
    expect(await checker.check('a')).toBe(true)
  })

  it('invalidate 后重新列举', async () => {
    const listSessions = vi.fn(async () => [record('a')])
    const checker = createSessionExistenceChecker({ query: () => ({ listSessions }), ttlMs: 60_000 })
    expect(await checker.check('a')).toBe(true)
    checker.invalidate()
    expect(await checker.check('a')).toBe(true)
    expect(listSessions).toHaveBeenCalledTimes(2)
  })

  it('并发检查合并成一次列举', async () => {
    let resolveList: ((rows: unknown[]) => void) | undefined
    const listSessions = vi.fn(() => new Promise<unknown[]>((resolve) => { resolveList = resolve }))
    const checker = createSessionExistenceChecker({ query: () => ({ listSessions: listSessions as never }) })
    const pending = Promise.all([checker.check('a'), checker.check('b'), checker.check('c')])
    resolveList?.([record('a'), record('c')])
    expect(await pending).toEqual([true, false, true])
    expect(listSessions).toHaveBeenCalledTimes(1)
  })
})
