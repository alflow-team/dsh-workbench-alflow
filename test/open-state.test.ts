// #159：文档卡片打开状态控制器（同步置 / 清 loading、同 href 防重入、切票守卫、抛错清理）。
// 不依赖 React / DOM：打开实现由 run 注入，正是详情页 openDoc 使用的同一个 seam。
import { describe, expect, it } from 'vitest'
import { createDocOpenController } from '../client/open-state'
import type { OpenDocItem, OpenDocOutcome } from '../client/open'

type TestItem = OpenDocItem & { change?: string }

const itemA: TestItem = { href: 'docs/a.md', kind: 'markdown', availability: 'local' }
const itemB: TestItem = { href: 'docs/b.md', kind: 'markdown', availability: 'local' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('#159 文档卡片打开状态控制器', () => {
  it('置 loading 同步发生在打开命令之前；resolve 后先写结果再清 loading', async () => {
    const events: string[] = []
    const snapshots: Array<ReadonlySet<string>> = []
    const pending = deferred<OpenDocOutcome>()
    const runs: string[] = []
    const controller = createDocOpenController<TestItem>({
      run: (input) => {
        runs.push(input.href)
        events.push('run')
        return pending.promise
      },
      onLoading: (loading) => {
        snapshots.push(loading)
        events.push('loading:' + [...loading].join(','))
      },
      onStart: () => events.push('start'),
      onOutcome: (_ticketId, _item, outcome) => events.push('outcome:' + (outcome.ok ? 'ok' : 'fail')),
    })

    const opening = controller.open('t1', itemA)
    expect(events).toEqual(['loading:docs/a.md', 'start', 'run'])
    expect(runs).toEqual(['docs/a.md'])
    expect(controller.loadingHrefs().has(itemA.href)).toBe(true)
    expect(snapshots[0]?.has(itemA.href)).toBe(true)

    pending.resolve({ ok: true, route: 'preview' })
    await expect(opening).resolves.toEqual({ ok: true, route: 'preview' })
    // 结果先落（onOutcome），随后清 loading；最终集合为空。
    expect(events).toEqual(['loading:docs/a.md', 'start', 'run', 'outcome:ok', 'loading:'])
    expect(controller.loadingHrefs().size).toBe(0)
    expect(snapshots.at(-1)?.size).toBe(0)
  })

  it('打开实现 reject / 抛错：不向上抛，给出可重试失败结果，并清掉 loading', async () => {
    const failures: OpenDocOutcome[] = []
    const controller = createDocOpenController<TestItem>({
      run: async () => {
        throw new Error('宿主炸了')
      },
      onLoading: () => undefined,
      onOutcome: (_ticketId, _item, outcome) => failures.push(outcome),
    })

    const outcome = await controller.open('t1', itemA)
    expect(outcome).toEqual({
      ok: false,
      failure: { code: 'open_failed', text: '打开失败：宿主炸了', retryable: true },
    })
    expect(failures).toHaveLength(1)
    expect(controller.loadingHrefs().size).toBe(0)
  })

  it('同 href 加载中重复点击被忽略（只发 1 次打开）；结束后可再次打开', async () => {
    let runs = 0
    let first = deferred<OpenDocOutcome>()
    const controller = createDocOpenController<TestItem>({
      run: () => {
        runs += 1
        return first.promise
      },
      onLoading: () => undefined,
    })

    const opening = controller.open('t1', itemA)
    await expect(controller.open('t1', itemA)).resolves.toBeUndefined()
    await expect(controller.open('t1', { ...itemA })).resolves.toBeUndefined()
    expect(runs).toBe(1)
    first.resolve({ ok: true, route: 'preview' })
    await opening
    expect(controller.loadingHrefs().size).toBe(0)

    first = deferred<OpenDocOutcome>()
    const again = controller.open('t1', itemA)
    expect(runs).toBe(2)
    first.resolve({ ok: true, route: 'external' })
    await expect(again).resolves.toEqual({ ok: true, route: 'external' })
  })

  it('不同 href 可并发；各自完成后只清自己的 loading', async () => {
    const pendingA = deferred<OpenDocOutcome>()
    const pendingB = deferred<OpenDocOutcome>()
    const controller = createDocOpenController<TestItem>({
      run: (input) => (input.href === itemA.href ? pendingA.promise : pendingB.promise),
      onLoading: () => undefined,
    })

    const a = controller.open('t1', itemA)
    const b = controller.open('t1', itemB)
    expect([...controller.loadingHrefs()].sort()).toEqual(['docs/a.md', 'docs/b.md'])

    pendingA.resolve({ ok: true, route: 'preview' })
    await a
    expect([...controller.loadingHrefs()]).toEqual(['docs/b.md'])
    pendingB.resolve({ ok: true, route: 'preview' })
    await b
    expect(controller.loadingHrefs().size).toBe(0)
  })

  it('加载中切票：新票不显示旧票 loading，旧请求迟到不写新票状态', async () => {
    const snapshots: Array<ReadonlySet<string>> = []
    const outcomes: string[] = []
    const pending = deferred<OpenDocOutcome>()
    const controller = createDocOpenController<TestItem>({
      run: () => pending.promise,
      onLoading: (loading) => snapshots.push(loading),
      onOutcome: (ticketId) => outcomes.push(ticketId),
    })

    const opening = controller.open('t1', itemA)
    expect(controller.loadingHrefs().has(itemA.href)).toBe(true)
    controller.setTicket('t2')
    expect(controller.loadingHrefs().size).toBe(0)
    expect(snapshots.at(-1)?.size).toBe(0)
    expect(controller.isCurrent('t1')).toBe(false)

    pending.resolve({ ok: true, route: 'preview' })
    await opening
    // 旧票迟到：不回调 onOutcome、不把 loading 写回新票。
    expect(outcomes).toEqual([])
    expect(controller.loadingHrefs().size).toBe(0)
  })

  it('旧票请求未结束时新票打开同 href：旧结果不能清掉新票的 loading', async () => {
    const pendings = new Map<string, ReturnType<typeof deferred<OpenDocOutcome>>>()
    const outcomes: string[] = []
    const controller = createDocOpenController<TestItem>({
      run: (input) => {
        const pending = deferred<OpenDocOutcome>()
        pendings.set(input.ticketId, pending)
        return pending.promise
      },
      onLoading: () => undefined,
      onOutcome: (ticketId) => outcomes.push(ticketId),
    })

    const oldOpen = controller.open('t1', itemA)
    const newOpen = controller.open('t2', itemA)
    expect(controller.isCurrent('t2')).toBe(true)
    expect(controller.loadingHrefs().has(itemA.href)).toBe(true)

    pendings.get('t1')!.resolve({ ok: true, route: 'preview' })
    await oldOpen
    expect(outcomes).toEqual([])
    expect(controller.loadingHrefs().has(itemA.href)).toBe(true)

    pendings.get('t2')!.resolve({ ok: true, route: 'preview' })
    await newOpen
    expect(outcomes).toEqual(['t2'])
    expect(controller.loadingHrefs().size).toBe(0)
  })

  it('deleted 条目直接忽略（不置 loading、不发起打开）', async () => {
    let runs = 0
    let starts = 0
    const controller = createDocOpenController<TestItem>({
      run: async () => {
        runs += 1
        return { ok: true, route: 'preview' }
      },
      onLoading: () => undefined,
      onStart: () => {
        starts += 1
      },
    })
    await expect(controller.open('t1', { ...itemA, change: 'deleted' })).resolves.toBeUndefined()
    expect(runs).toBe(0)
    expect(starts).toBe(0)
    expect(controller.loadingHrefs().size).toBe(0)
  })
})
