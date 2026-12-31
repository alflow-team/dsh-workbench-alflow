// 宿主堆内存调节器（#157）。
//
// 背景：DSH 宿主的 V8 堆上限约 4 GB。2026-12-31 16:07 宿主在堆 3.75 GB 时
// `Scavenger: semi-space copy Allocation failed - JavaScript heap out of memory` 退出，
// 工作台随后一直连不上本地宿主。堆快照显示 1.2 GB 基线里 659 MB 是 live agent 的
// 会话日志、214 MB 是会话投影缓存，AlFlow 的冷恢复探测 / 会话读取 / 恢复波次继续放大。
//
// 1.32.0 只加了一处 2.5 GB 软阈值（会话读取 / 回填 / 实时快照），既不覆盖冷恢复物化，
// 也没有分级与日志。这里把阈值升级成有级别的调节器：
//   normal    < 1.8 GB  一切照旧
//   elevated  ≥ 1.8 GB  停止大型历史会话读取 / 回填 / 实时快照，清空 AlFlow 自己的会话缓存，
//                       释放 AlFlow 冷恢复出来且已空闲的 agent（只保留最近 1 个）
//   critical  ≥ 2.4 GB  再停止冷恢复探测与运行恢复波次、停止释放全部空闲 agent
// 阈值留出到 4 GB 的余量：单次大会话读取可以瞬间吃掉几百 MB。
//
// 这里只负责「分级 + 读数缓存 + 越级日志」；具体闸门由各调用方按级别决定，避免散落魔数。

export type HostMemoryLevel = 'normal' | 'elevated' | 'critical'

export interface HostMemorySample {
  heapUsed: number
  heapTotal: number
  rss: number
  external: number
}

export interface HostMemoryReading extends HostMemorySample {
  level: HostMemoryLevel
  at: number
}

/** elevated 阈值：1.8 GB。 */
export const HOST_MEMORY_ELEVATED_BYTES = 1_800 * 1024 * 1024
/** critical 阈值：2.4 GB（1.32.0 的 2.5 GB 软阈值上调前的一档，给单次大读取留余量）。 */
export const HOST_MEMORY_CRITICAL_BYTES = 2_400 * 1024 * 1024
/** 读数缓存窗口：堆读数本身有开销，1 秒内的调用复用同一读数。 */
export const HOST_MEMORY_CACHE_MS = 1_000

const MB = 1024 * 1024

export function hostMemoryLevel(
  heapUsed: number,
  elevatedBytes: number = HOST_MEMORY_ELEVATED_BYTES,
  criticalBytes: number = HOST_MEMORY_CRITICAL_BYTES,
): HostMemoryLevel {
  if (!Number.isFinite(heapUsed) || heapUsed < 0) return 'normal'
  if (heapUsed >= criticalBytes) return 'critical'
  if (heapUsed >= elevatedBytes) return 'elevated'
  return 'normal'
}

export function formatHostMemory(sample: HostMemorySample): string {
  return `heapUsed ${(sample.heapUsed / MB).toFixed(0)} MB / heapTotal ${(sample.heapTotal / MB).toFixed(0)} MB / rss ${(sample.rss / MB).toFixed(0)} MB`
}

export interface HostMemoryGovernor {
  /** 当前读数（默认复用 1 秒内的缓存；force=true 立即重采）。 */
  read(force?: boolean): HostMemoryReading
  level(): HostMemoryLevel
  isElevated(): boolean
  isCritical(): boolean
  /** 大型历史会话读取 / 轮次回填 / 实时快照：只有 normal 允许。 */
  allowsHeavyRead(): boolean
  /** 冷恢复（把会话日志物化成 live agent）与运行恢复波次：critical 拒绝。 */
  allowsColdRecovery(): boolean
  describe(): string
}

export function createHostMemoryGovernor(options: {
  sample?: () => HostMemorySample
  elevatedBytes?: number
  criticalBytes?: number
  now?: () => number
  cacheMs?: number
  log?: (message: string) => void
} = {}): HostMemoryGovernor {
  const sample = options.sample ?? (() => {
    const usage = process.memoryUsage()
    return { heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, rss: usage.rss, external: usage.external }
  })
  const elevatedBytes = options.elevatedBytes ?? HOST_MEMORY_ELEVATED_BYTES
  const criticalBytes = options.criticalBytes ?? HOST_MEMORY_CRITICAL_BYTES
  const now = options.now ?? (() => Date.now())
  const cacheMs = options.cacheMs ?? HOST_MEMORY_CACHE_MS
  const log = options.log ?? (() => undefined)
  let cached: HostMemoryReading | undefined
  let lastLevel: HostMemoryLevel | undefined

  const read = (force = false): HostMemoryReading => {
    const at = now()
    if (!force && cached && at - cached.at < cacheMs) return cached
    let measured: HostMemorySample
    try {
      measured = sample()
    } catch {
      // 读数失败不能影响宿主：退回上一次读数（没有就按 normal）。
      return cached ?? { heapUsed: 0, heapTotal: 0, rss: 0, external: 0, level: 'normal', at }
    }
    const level = hostMemoryLevel(measured.heapUsed, elevatedBytes, criticalBytes)
    cached = { ...measured, level, at }
    if (lastLevel !== undefined && level !== lastLevel) {
      // 只在越级时写一行，既能事后归因，又不会刷屏；首次读数不算越级。
      log(`宿主内存 ${lastLevel} → ${level}（${formatHostMemory(measured)}）`)
    }
    lastLevel = level
    return cached
  }

  return {
    read,
    level: () => read().level,
    isElevated: () => read().level !== 'normal',
    isCritical: () => read().level === 'critical',
    allowsHeavyRead: () => read().level === 'normal',
    allowsColdRecovery: () => read().level !== 'critical',
    describe: () => formatHostMemory(read()),
  }
}

/** 相对 V8 堆上限的兜底比例：堆上限比 4 GB 小很多时，阈值不能高过上限。 */
const CRITICAL_LIMIT_RATIO = 0.85
const ELEVATED_LIMIT_RATIO = 0.6
const BASELINE_LIMIT_BYTES = 4 * 1024 * 1024 * 1024

export interface HostMemoryThresholds {
  elevatedBytes: number
  criticalBytes: number
}

/**
 * 解析阈值：
 * 1. 环境变量 `ALFLOW_HOST_MEMORY_ELEVATED_MB` / `ALFLOW_HOST_MEMORY_CRITICAL_MB`（MB）优先，
 *    运维与测试用它覆盖（测试把阈值调到极大，宿主测试不受真实堆占用影响）；
 * 2. 否则按 V8 堆上限缩放：上限 ≥ 4 GB 时等比放大（8 GB → 3.6 / 4.8 GB），
 *    上限更小时按上限的 60% / 85% 封顶，绝不让阈值高过堆上限；
 * 3. 取不到堆上限时退回 1.8 / 2.4 GB 绝对值。
 */
export function resolveHostMemoryThresholds(options: {
  heapLimitBytes?: number
  env?: Record<string, string | undefined>
} = {}): HostMemoryThresholds {
  const env = options.env ?? {}
  const fromEnv = (name: string): number | undefined => {
    const raw = env[name]
    if (typeof raw !== 'string' || !raw.trim()) return undefined
    const mb = Number(raw)
    return Number.isFinite(mb) && mb > 0 ? Math.round(mb * MB) : undefined
  }
  const elevatedEnv = fromEnv('ALFLOW_HOST_MEMORY_ELEVATED_MB')
  const criticalEnv = fromEnv('ALFLOW_HOST_MEMORY_CRITICAL_MB')
  const limit = options.heapLimitBytes && options.heapLimitBytes > 0 ? options.heapLimitBytes : undefined
  const scale = limit ? Math.max(1, limit / BASELINE_LIMIT_BYTES) : 1
  let elevatedBytes = elevatedEnv ?? Math.round(HOST_MEMORY_ELEVATED_BYTES * scale)
  let criticalBytes = criticalEnv ?? Math.round(HOST_MEMORY_CRITICAL_BYTES * scale)
  if (limit && elevatedEnv === undefined) elevatedBytes = Math.min(elevatedBytes, Math.round(limit * ELEVATED_LIMIT_RATIO))
  if (limit && criticalEnv === undefined) criticalBytes = Math.min(criticalBytes, Math.round(limit * CRITICAL_LIMIT_RATIO))
  if (criticalBytes <= elevatedBytes) criticalBytes = elevatedBytes + 1
  return { elevatedBytes, criticalBytes }
}
