// 详情页轮次会话读取调度（#115 D-1）。
// 可见轮次懒加载与运行中轮次刷新共用一个队列：排队中 / 在途的轮次不重复发起，
// 任意时刻全局最多 3 个 ticket.readNodeSession 并发；与 React 渲染解耦，
// effect 因任意原因重跑时只是往同一个队列追加任务，不会叠加 worker。
// 单测见 test/transcript-queue.test.ts。

export const TRANSCRIPT_CONCURRENCY = 3

export interface TranscriptJob<T> {
  /** 调度去重键：同一轮在排队或读取中时只保留第一次入队。 */
  key: string
  view: T
}

export interface TranscriptScheduler<T> {
  /** 追加待读取轮次；已在排队 / 在途的 key 直接跳过。 */
  enqueue(jobs: readonly TranscriptJob<T>[]): void
  /** 丢弃尚未开始的任务（换票 / 关闭详情）；在途请求仍占并发，结算后才释放。 */
  clearQueue(): void
  /** 等待开始的任务数（诊断 / 单测用）。 */
  pending(): number
  /** 当前在途并发数。 */
  active(): number
  /** 在途 key 数。 */
  inFlight(): number
}

export interface TranscriptSchedulerOptions<T> {
  run: (view: T) => Promise<void>
  onError?: (error: unknown) => void
  concurrency?: number
}

export function createTranscriptScheduler<T>(options: TranscriptSchedulerOptions<T>): TranscriptScheduler<T> {
  const limit = Math.max(1, Math.floor(options.concurrency ?? TRANSCRIPT_CONCURRENCY))
  const queue: TranscriptJob<T>[] = []
  const queued = new Set<string>()
  const inFlight = new Set<string>()
  let active = 0

  const pump = () => {
    while (active < limit && queue.length > 0) {
      const job = queue.shift()!
      queued.delete(job.key)
      if (inFlight.has(job.key)) continue
      inFlight.add(job.key)
      active += 1
      let running: Promise<void>
      try {
        running = Promise.resolve(options.run(job.view))
      } catch (error) {
        running = Promise.reject(error)
      }
      void running
        .catch((error) => options.onError?.(error))
        .finally(() => {
          active -= 1
          inFlight.delete(job.key)
          pump()
        })
    }
  }

  return {
    enqueue(jobs) {
      let added = false
      for (const job of jobs) {
        if (queued.has(job.key) || inFlight.has(job.key)) continue
        queue.push(job)
        queued.add(job.key)
        added = true
      }
      if (added) pump()
    },
    clearQueue() {
      queue.length = 0
      queued.clear()
    },
    pending: () => queue.length,
    active: () => active,
    inFlight: () => inFlight.size,
  }
}

export interface TranscriptRoundLike {
  nodeId: string
  round: number
  sessionId?: string
  remote?: boolean
  finishedAt?: number
  live?: boolean
}

/** 可自动预读的轮次：本地有会话，且已结束或确认已不在运行。 */
export function isReadableRound(view: TranscriptRoundLike): boolean {
  if (!view.sessionId || view.remote) return false
  if (!view.finishedAt && view.live !== false) return false
  return true
}

/**
 * 可见可读轮次的稳定签名：内容不变时字符串不变。
 * 用作懒加载 effect 的依赖，transcript 更新导致的数组引用变化不会让 effect 重跑。
 */
export function visibleTranscriptSignature(views: readonly TranscriptRoundLike[]): string {
  return views.filter(isReadableRound).map((view) => `${view.nodeId}#${view.round}`).join('|')
}
