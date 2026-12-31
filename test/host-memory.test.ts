// #157：宿主内存调节器分级 / 读数缓存 / 越级日志。
import { describe, expect, it, vi } from 'vitest'
import {
  HOST_MEMORY_CRITICAL_BYTES,
  HOST_MEMORY_ELEVATED_BYTES,
  createHostMemoryGovernor,
  hostMemoryLevel,
} from '../src/host/host-memory'

const MB = 1024 * 1024

describe('hostMemoryLevel', () => {
  it('按阈值分级，边界值归入更高一级', () => {
    expect(hostMemoryLevel(0)).toBe('normal')
    expect(hostMemoryLevel(HOST_MEMORY_ELEVATED_BYTES - 1)).toBe('normal')
    expect(hostMemoryLevel(HOST_MEMORY_ELEVATED_BYTES)).toBe('elevated')
    expect(hostMemoryLevel(HOST_MEMORY_CRITICAL_BYTES - 1)).toBe('elevated')
    expect(hostMemoryLevel(HOST_MEMORY_CRITICAL_BYTES)).toBe('critical')
    expect(hostMemoryLevel(3_750 * MB)).toBe('critical')
  })

  it('非法读数按 normal 处理，不抛错', () => {
    expect(hostMemoryLevel(Number.NaN)).toBe('normal')
    expect(hostMemoryLevel(-1)).toBe('normal')
  })

  it('阈值可覆盖（测试与运维调参）', () => {
    expect(hostMemoryLevel(100, 50, 200)).toBe('elevated')
    expect(hostMemoryLevel(200, 50, 200)).toBe('critical')
  })
})

describe('createHostMemoryGovernor', () => {
  const reading = (heapUsed: number) => ({ heapUsed, heapTotal: heapUsed + 100, rss: heapUsed + 200, external: 10 })

  it('读数在缓存窗口内复用，force 立即重采', () => {
    const sample = vi.fn(() => reading(100 * MB))
    let clock = 1_000
    const governor = createHostMemoryGovernor({ sample, now: () => clock, cacheMs: 1_000 })
    governor.read()
    governor.read()
    expect(sample).toHaveBeenCalledTimes(1)
    clock += 1_500
    governor.read()
    expect(sample).toHaveBeenCalledTimes(2)
    governor.read(true)
    expect(sample).toHaveBeenCalledTimes(3)
  })

  it('闸门按级别放行：heavyRead 只在 normal，冷恢复在 critical 拒绝', () => {
    let heap = 100 * MB
    const governor = createHostMemoryGovernor({ sample: () => reading(heap), cacheMs: 0 })
    expect(governor.allowsHeavyRead()).toBe(true)
    expect(governor.allowsColdRecovery()).toBe(true)
    heap = HOST_MEMORY_ELEVATED_BYTES
    expect(governor.level()).toBe('elevated')
    expect(governor.isElevated()).toBe(true)
    expect(governor.isCritical()).toBe(false)
    expect(governor.allowsHeavyRead()).toBe(false)
    expect(governor.allowsColdRecovery()).toBe(true)
    heap = HOST_MEMORY_CRITICAL_BYTES
    expect(governor.isCritical()).toBe(true)
    expect(governor.allowsHeavyRead()).toBe(false)
    expect(governor.allowsColdRecovery()).toBe(false)
  })

  it('只在越级时写一行日志', () => {
    let heap = 100 * MB
    const log = vi.fn()
    const governor = createHostMemoryGovernor({ sample: () => reading(heap), cacheMs: 0, log })
    governor.read()
    governor.read()
    expect(log).toHaveBeenCalledTimes(0)
    heap = HOST_MEMORY_ELEVATED_BYTES
    governor.read()
    governor.read()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]![0]).toContain('normal → elevated')
    heap = HOST_MEMORY_CRITICAL_BYTES
    governor.read()
    expect(log).toHaveBeenCalledTimes(2)
    expect(log.mock.calls[1]![0]).toContain('elevated → critical')
    heap = 100 * MB
    governor.read()
    expect(log).toHaveBeenCalledTimes(3)
    expect(log.mock.calls[2]![0]).toContain('critical → normal')
  })

  it('采样失败不影响宿主：退回上一次读数，没有就按 normal', () => {
    let fail = false
    const governor = createHostMemoryGovernor({
      sample: () => {
        if (fail) throw new Error('boom')
        return reading(HOST_MEMORY_CRITICAL_BYTES)
      },
      cacheMs: 0,
    })
    expect(governor.level()).toBe('critical')
    fail = true
    expect(governor.level()).toBe('critical')
    const cold = createHostMemoryGovernor({ sample: () => { throw new Error('boom') }, cacheMs: 0 })
    expect(cold.level()).toBe('normal')
    expect(cold.allowsHeavyRead()).toBe(true)
  })

  it('describe 输出可读读数', () => {
    const governor = createHostMemoryGovernor({ sample: () => reading(1_234 * MB), cacheMs: 0 })
    expect(governor.describe()).toContain('heapUsed 1234 MB')
  })
})

describe('resolveHostMemoryThresholds', () => {
  it('堆上限 4 GB 时等于 1.8 / 2.4 GB 绝对值', async () => {
    const { resolveHostMemoryThresholds } = await import('../src/host/host-memory')
    expect(resolveHostMemoryThresholds({ heapLimitBytes: 4 * 1024 * 1024 * 1024 })).toEqual({
      elevatedBytes: HOST_MEMORY_ELEVATED_BYTES,
      criticalBytes: HOST_MEMORY_CRITICAL_BYTES,
    })
  })

  it('堆上限更大时等比放大（8 GB → 3.6 / 4.8 GB）', async () => {
    const { resolveHostMemoryThresholds } = await import('../src/host/host-memory')
    const t = resolveHostMemoryThresholds({ heapLimitBytes: 8 * 1024 * 1024 * 1024 })
    expect(t.elevatedBytes).toBe(HOST_MEMORY_ELEVATED_BYTES * 2)
    expect(t.criticalBytes).toBe(HOST_MEMORY_CRITICAL_BYTES * 2)
  })

  it('堆上限更小时按上限封顶，阈值不会高过堆上限', async () => {
    const { resolveHostMemoryThresholds } = await import('../src/host/host-memory')
    const limit = 2 * 1024 * 1024 * 1024
    const t = resolveHostMemoryThresholds({ heapLimitBytes: limit })
    expect(t.elevatedBytes).toBeLessThanOrEqual(Math.round(limit * 0.6))
    expect(t.criticalBytes).toBeLessThanOrEqual(Math.round(limit * 0.85))
    expect(t.criticalBytes).toBeGreaterThan(t.elevatedBytes)
  })

  it('环境变量优先，非法值忽略', async () => {
    const { resolveHostMemoryThresholds } = await import('../src/host/host-memory')
    const t = resolveHostMemoryThresholds({
      heapLimitBytes: 4 * 1024 * 1024 * 1024,
      env: { ALFLOW_HOST_MEMORY_ELEVATED_MB: '900', ALFLOW_HOST_MEMORY_CRITICAL_MB: 'oops' },
    })
    expect(t.elevatedBytes).toBe(900 * 1024 * 1024)
    expect(t.criticalBytes).toBe(HOST_MEMORY_CRITICAL_BYTES)
  })

  it('取不到堆上限时退回绝对值', async () => {
    const { resolveHostMemoryThresholds } = await import('../src/host/host-memory')
    expect(resolveHostMemoryThresholds({})).toEqual({
      elevatedBytes: HOST_MEMORY_ELEVATED_BYTES,
      criticalBytes: HOST_MEMORY_CRITICAL_BYTES,
    })
  })
})
