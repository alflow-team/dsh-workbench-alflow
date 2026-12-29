import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  TRANSCRIPT_CONCURRENCY,
  createTranscriptScheduler,
  isReadableRound,
  visibleTranscriptSignature,
  type TranscriptRoundLike,
} from '../client/transcript-queue'

function view(round: number, patch: Partial<TranscriptRoundLike> = {}): TranscriptRoundLike {
  return {
    nodeId: 'dev-backend',
    round,
    sessionId: `session-${round}`,
    finishedAt: round,
    ...patch,
  }
}

const keyOf = (item: TranscriptRoundLike) => `${item.nodeId}#${item.round}`

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时')
    await sleep(2)
  }
}

function deferred() {
  let resolve: () => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('轮次会话读取调度器（#115 D-1）', () => {
  it('46 个可见可读轮次：恰好 46 次读取、并发峰值不超过 3', async () => {
    const views = Array.from({ length: 46 }, (_, index) => view(index + 1))
    const called: number[] = []
    let active = 0
    let peak = 0
    const scheduler = createTranscriptScheduler<TranscriptRoundLike>({
      concurrency: TRANSCRIPT_CONCURRENCY,
      run: async (item) => {
        called.push(item.round)
        active += 1
        peak = Math.max(peak, active)
        await sleep(2)
        active -= 1
      },
    })
    scheduler.enqueue(views.map((item) => ({ key: keyOf(item), view: item })))
    await waitUntil(() => called.length === views.length)
    await waitUntil(() => scheduler.active() === 0)
    expect(called).toHaveLength(46)
    expect(new Set(called).size).toBe(46)
    expect(peak).toBe(3)
    expect(peak).toBeLessThanOrEqual(TRANSCRIPT_CONCURRENCY)
    expect(scheduler.pending()).toBe(0)
    expect(scheduler.inFlight()).toBe(0)
  })

  it('排队中 / 在途的轮次重复入队不重复调用（effect 重跑场景）', async () => {
    const views = Array.from({ length: 8 }, (_, index) => view(index + 1))
    const loaded = new Set<string>()
    let calls = 0
    let peak = 0
    let active = 0
    const gates = views.map(() => deferred())
    const scheduler = createTranscriptScheduler<TranscriptRoundLike>({
      run: async (item) => {
        calls += 1
        active += 1
        peak = Math.max(peak, active)
        try {
          await gates[item.round - 1]!.promise
        } finally {
          active -= 1
          loaded.add(keyOf(item))
        }
      },
    })
    // 与组件一致：已加载的轮次不再入队；排队中 / 在途的由调度器去重。
    const rerun = () => scheduler.enqueue(
      views
        .filter((item) => !loaded.has(keyOf(item)))
        .map((item) => ({ key: keyOf(item), view: item })),
    )
    // 第一次入队；紧接着模拟 effect 因重渲染连续重跑，把同一批可见轮次重复入队。
    rerun()
    rerun()
    rerun()
    expect(calls).toBe(3)
    expect(scheduler.pending()).toBe(5)
    // 放行前 3 个，后续每次完成都以“effect 重跑”的方式重复入队整批。
    for (let index = 0; index < views.length; index += 1) {
      rerun()
      gates[index]!.resolve()
      await waitUntil(() => calls >= Math.min(index + 4, views.length) || scheduler.pending() === 0)
    }
    await waitUntil(() => scheduler.active() === 0 && scheduler.pending() === 0)
    expect(calls).toBe(8)
    expect(peak).toBeLessThanOrEqual(3)
    expect(scheduler.inFlight()).toBe(0)
  })

  it('模拟翻页：可见轮次从 20 追加到 46，同时重复入队不产生重复读取且并发 ≤3', async () => {
    const views = Array.from({ length: 46 }, (_, index) => view(index + 1))
    const loaded = new Set<string>()
    const called = new Map<number, number>()
    let active = 0
    let peak = 0
    const scheduler = createTranscriptScheduler<TranscriptRoundLike>({
      concurrency: TRANSCRIPT_CONCURRENCY,
      run: async (item) => {
        called.set(item.round, (called.get(item.round) ?? 0) + 1)
        active += 1
        peak = Math.max(peak, active)
        await sleep(2)
        active -= 1
        loaded.add(keyOf(item))
      },
    })
    // 与组件一致：每次“effect 重跑”都用当前可见集合入队，已加载的轮次被 loadedRef 过滤。
    const rerun = (visible: TranscriptRoundLike[]) => {
      scheduler.enqueue(
        visible
          .filter((item) => !loaded.has(keyOf(item)))
          .map((item) => ({ key: keyOf(item), view: item })),
      )
    }
    rerun(views.slice(0, 20))
    // 首屏读取过程中连续重渲染 / 重跑，再逐页追加可见轮次（每次重跑都带上全部可见轮次）。
    for (let visible = 20; visible <= 46; visible += 5) {
      rerun(views.slice(0, Math.min(visible, 46)))
      await sleep(1)
      rerun(views.slice(0, Math.min(visible, 46)))
      rerun(views.slice(0, Math.min(visible, 46)))
    }
    rerun(views)
    await waitUntil(() => loaded.size === 46)
    await waitUntil(() => scheduler.active() === 0)
    expect(loaded.size).toBe(46)
    expect(called.size).toBe(46)
    expect([...called.values()].every((count) => count === 1)).toBe(true)
    expect(peak).toBeLessThanOrEqual(3)
    expect(scheduler.pending()).toBe(0)
  })

  it('clearQueue 丢弃尚未开始的任务；在途请求仍占并发，结算后才启动新任务', async () => {
    const gates = new Map<string, ReturnType<typeof deferred>>()
    const started: string[] = []
    let active = 0
    let peak = 0
    const scheduler = createTranscriptScheduler<TranscriptRoundLike>({
      concurrency: 3,
      run: async (item) => {
        const key = keyOf(item)
        started.push(key)
        active += 1
        peak = Math.max(peak, active)
        try {
          await gates.get(key)!.promise
        } finally {
          active -= 1
        }
      },
    })
    const first = ['a#1', 'a#2', 'a#3', 'a#4', 'a#5', 'a#6']
    for (const key of first) gates.set(key, deferred())
    for (const key of ['b#1', 'b#2', 'b#3']) gates.set(key, deferred())
    const make = (key: string) => ({ key, view: { nodeId: key.split('#')[0]!, round: Number(key.split('#')[1]) } })
    scheduler.enqueue(first.map(make))
    expect(started).toEqual(['a#1', 'a#2', 'a#3'])
    expect(scheduler.pending()).toBe(3)
    // 换票 / 关闭详情：未开始的 a#4–a#6 丢弃，已在途的 3 个仍在。
    scheduler.clearQueue()
    expect(scheduler.pending()).toBe(0)
    expect(scheduler.active()).toBe(3)
    scheduler.enqueue(['b#1', 'b#2', 'b#3'].map(make))
    expect(started).toEqual(['a#1', 'a#2', 'a#3'])
    // 在途的 a 结算一个，才轮到 b 的第一个；并发峰值始终 ≤3。
    gates.get('a#1')!.resolve()
    await waitUntil(() => started.length === 4)
    expect(started[3]).toBe('b#1')
    expect(peak).toBeLessThanOrEqual(3)
    scheduler.clearQueue()
    for (const key of ['b#1', 'b#2', 'b#3']) gates.get(key)!.resolve()
    for (const key of ['a#2', 'a#3']) gates.get(key)!.resolve()
    await waitUntil(() => scheduler.active() === 0)
    expect(started).not.toContain('a#4')
    expect(started).not.toContain('a#5')
    expect(started).not.toContain('a#6')
    expect(scheduler.inFlight()).toBe(0)
    expect(scheduler.pending()).toBe(0)
  })

  it('失败任务走 onError、不阻断队列，结算后可重新入队重试', async () => {
    const errors: unknown[] = []
    let attempts = 0
    const scheduler = createTranscriptScheduler<TranscriptRoundLike>({
      concurrency: 2,
      run: async (item) => {
        attempts += 1
        if (item.round === 1 && attempts === 1) throw new Error('读取失败')
        await sleep(1)
      },
      onError: (error) => errors.push(error),
    })
    const views = [view(1), view(2), view(3)]
    scheduler.enqueue(views.map((item) => ({ key: keyOf(item), view: item })))
    await waitUntil(() => scheduler.active() === 0 && scheduler.pending() === 0)
    expect(errors).toHaveLength(1)
    expect(scheduler.inFlight()).toBe(0)
    // 冷却期满后重新入队失败的轮次会再次读取（在途集合已移除该 key）。
    scheduler.enqueue([{ key: keyOf(views[0]!), view: views[0]! }])
    await waitUntil(() => scheduler.active() === 0 && scheduler.pending() === 0)
    expect(attempts).toBe(4)
    expect(errors).toHaveLength(1)
  })
})

describe('可见轮次稳定签名', () => {
  it('只把可自动预读的本地已结束轮次算进去', () => {
    expect(isReadableRound(view(1))).toBe(true)
    expect(isReadableRound(view(1, { finishedAt: undefined, live: false }))).toBe(true)
    expect(isReadableRound(view(1, { finishedAt: undefined, live: true }))).toBe(false)
    expect(isReadableRound(view(1, { finishedAt: undefined }))).toBe(false)
    expect(isReadableRound(view(1, { remote: true }))).toBe(false)
    expect(isReadableRound(view(1, { sessionId: '' }))).toBe(false)
  })

  it('内容相同的新数组引用签名不变（transcript 更新不会让 effect 重跑）；可读集合变化才变', () => {
    const first = [view(1), view(2), view(3, { finishedAt: undefined, live: true })]
    const second = [view(1), view(2), view(3, { finishedAt: undefined, live: true })]
    expect(second).not.toBe(first)
    expect(visibleTranscriptSignature(second)).toBe(visibleTranscriptSignature(first))
    expect(visibleTranscriptSignature(first)).toBe('dev-backend#1|dev-backend#2')
    // 运行中的轮次结束 → 进入可读集合 → 签名变化，effect 才会重新入队。
    const finished = [view(1), view(2), view(3)]
    expect(visibleTranscriptSignature(finished)).not.toBe(visibleTranscriptSignature(first))
    // 翻页追加更多可见轮次 → 签名变化。
    expect(visibleTranscriptSignature([view(1), view(2)]))
      .not.toBe(visibleTranscriptSignature([view(1), view(2), view(3)]))
    expect(visibleTranscriptSignature([])).toBe('')
  })
})

describe('详情页接线回归（#115 D-1 / N1 / N2）', () => {
  const source = readFileSync(new URL('../client/detail.tsx', import.meta.url), 'utf8')

  it('懒加载 effect 依赖稳定签名而不是可见轮次数组引用', () => {
    expect(source).toContain('visibleTranscriptSignature(visibleRoundViews)')
    expect(source).toContain('[ticket.id, visibleTranscriptKey, transcriptRetryVersion]')
    expect(source).not.toContain('[ticket.id, visibleRoundViews]')
  })

  it('读取走共享调度器（跨 effect 重跑限并发），换票清空排队并复位 roundsLoaded', () => {
    expect(source).toContain('createTranscriptScheduler<NodeRoundView>')
    expect(source).toContain('scheduler.enqueue(')
    expect(source).toContain('scheduler?.clearQueue()')
    expect(source).toContain('roundsOwnerRef.current = ticket.id')
    expect(source).toContain('setRoundsLoaded(false)')
    expect(source).toContain('roundsLoadedRef.current = false')
    // 旧实现每个 effect 各自起 worker，已被共享调度器取代。
    expect(source).not.toContain('Array.from({ length: Math.min(3, queue.length) }')
  })

  it('失败轮次冷却后由 effect 定时重试（N1）', () => {
    expect(source).toContain('setTranscriptRetryVersion((v) => v + 1)')
    expect(source).toContain('transcriptRetryRef.current.set(key, Date.now() + 60_000)')
  })
})
