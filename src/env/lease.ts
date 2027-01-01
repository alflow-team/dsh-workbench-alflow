// M13 租约的结构收敛：磁盘 / 导入文档里的坏数据变成合法租约，绝不带着坏数据落盘。
import type { EnvDeviceLease, EnvFailureCategory, EnvFailureInfo, EnvLease, EnvLeaseStatus, EnvQueueEntry, EnvRetryState, EnvServiceLease, EnvStep } from '../domain/types'
import { isUnsafeRepositoryKey } from '../domain/preview-commits'

const STATUSES: EnvLeaseStatus[] = ['waiting', 'provisioning', 'active', 'releasing', 'failed', 'released']
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const text = (v: unknown, max = 500): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
const int = (v: unknown): number | undefined => (Number.isSafeInteger(v) ? (v as number) : undefined)

/** #42 C1：env.preview 的按仓库 commit 快照（repositoryId → sha）；坏数据直接丢，不让它落盘。 */
function normalizeRepositoryCommits(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 20)) {
    const id = text(key, 120)
    const sha = text(value, 80)
    // #118 SR-1：__proto__ / constructor / prototype 不能作为 map 键（普通对象上赋值会丢键 / 污染原型），
    // 这类坏键直接丢弃；主仓键 primary 正常保留（见 preview-commits 的保留命名空间说明）。
    if (id && sha && !isUnsafeRepositoryKey(id)) out[id] = sha
  }
  return Object.keys(out).length ? out : undefined
}

export function normalizeEnvLease(raw: unknown): EnvLease | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const status = STATUSES.includes(o.status as EnvLeaseStatus) ? (o.status as EnvLeaseStatus) : undefined
  const requestedAt = num(o.requestedAt)
  if (!status || requestedAt === undefined) return undefined
  const lease: EnvLease = { status, requestedAt }
  if (o.request && typeof o.request === 'object' && !Array.isArray(o.request)) {
    const r = o.request as Record<string, unknown>
    const device = r.device === 'mumu' || r.device === 'real' || r.device === 'none' ? r.device : undefined
    if (device) lease.request = { device, online: r.online === true }
  }
  const acquiredAt = num(o.acquiredAt)
  if (acquiredAt !== undefined) lease.acquiredAt = acquiredAt
  const releasedAt = num(o.releasedAt)
  if (releasedAt !== undefined) lease.releasedAt = releasedAt
  const lastActiveAt = num(o.lastActiveAt)
  if (lastActiveAt !== undefined) lease.lastActiveAt = lastActiveAt
  if (o.keep === true) lease.keep = true
  const error = text(o.error, 1000)
  if (error) lease.error = error
  if (o.failure && typeof o.failure === 'object' && !Array.isArray(o.failure)) {
    const f = o.failure as Record<string, unknown>
    const categories: EnvFailureCategory[] = ['template_command', 'service_health', 'resource', 'timeout']
    const step = text(f.step, 120)
    if (categories.includes(f.category as EnvFailureCategory) && step) {
      const info: EnvFailureInfo = { category: f.category as EnvFailureCategory, step }
      const logTail = text(f.logTail, 2000)
      if (logTail) info.logTail = logTail
      const summary = text(f.summary, 1000)
      if (summary) info.summary = summary
      lease.failure = info
    }
  }
  if (o.retry && typeof o.retry === 'object' && !Array.isArray(o.retry)) {
    const r = o.retry as Record<string, unknown>
    const attempts = int(r.attempts)
    if (attempts !== undefined && attempts >= 0) {
      const retry: EnvRetryState = { attempts }
      const nextRetryAt = num(r.nextRetryAt)
      if (nextRetryAt !== undefined) retry.nextRetryAt = nextRetryAt
      const brokeAt = num(r.brokeAt)
      if (brokeAt !== undefined) retry.brokeAt = brokeAt
      const lastError = text(r.lastError, 1000)
      if (lastError) retry.lastError = lastError
      lease.retry = retry
    }
  }
  const requestedBy = text(o.requestedBy, 120)
  if (requestedBy) lease.requestedBy = requestedBy
  if (o.preview && typeof o.preview === 'object' && !Array.isArray(o.preview)) {
    const p = o.preview as Record<string, unknown>
    const runId = text(p.runId, 120)
    const branch = text(p.branch, 300)
    const commit = text(p.commit, 80)
    const startedAt = num(p.startedAt)
    if (runId && branch && commit && startedAt !== undefined) {
      lease.preview = {
        runId,
        branch,
        commit,
        ...(normalizeRepositoryCommits(p.commits) ? { commits: normalizeRepositoryCommits(p.commits) } : {}),
        startedAt,
        ...(text(p.artifactHash, 128) ? { artifactHash: text(p.artifactHash, 128) } : {}),
        ...(text(p.basePath, 500) ? { basePath: text(p.basePath, 500) } : {}),
        ...(num(p.readyAt) !== undefined ? { readyAt: num(p.readyAt) } : {}),
      }
    }
  }

  const normalizeServices = (raw: unknown): EnvServiceLease[] => {
    const services: EnvServiceLease[] = []
    for (const item of Array.isArray(raw) ? raw : []) {
      const s = (item ?? {}) as Record<string, unknown>
      const name = text(s.name, 32)
      const port = int(s.port)
      if (!name || port === undefined) continue
      services.push({
        name,
        port,
        ...(text(s.url, 300) ? { url: text(s.url, 300) } : {}),
        ...(int(s.pid) !== undefined ? { pid: int(s.pid) } : {}),
        ...(typeof s.healthy === 'boolean' ? { healthy: s.healthy } : {}),
      })
    }
    return services
  }

  if (Array.isArray(o.services)) {
    const services = normalizeServices(o.services)
    if (services.length) lease.services = services
  }
  // P1-6：已停掉的服务进程保留在历史里（审计 / LISTEN ↔ 租约对账），最多 20 条。
  if (Array.isArray(o.stoppedServices)) {
    const stopped = normalizeServices(o.stoppedServices).slice(-20)
    if (stopped.length) lease.stoppedServices = stopped
  }

  if (o.db && typeof o.db === 'object' && !Array.isArray(o.db)) {
    const d = o.db as Record<string, unknown>
    const name = text(d.name, 63)
    if (name && (d.kind === 'command' || d.kind === 'sqlite')) {
      lease.db = {
        kind: d.kind,
        name,
        ...(text(d.dsn, 500) ? { dsn: text(d.dsn, 500) } : {}),
        ...(text(d.path, 400) ? { path: text(d.path, 400) } : {}),
        ...(d.orphaned === true ? { orphaned: true } : {}),
        ...(d.reused === true ? { reused: true } : {}),
      }
    }
  }

  if (o.device && typeof o.device === 'object' && !Array.isArray(o.device)) {
    const d = o.device as Record<string, unknown>
    const serial = text(d.serial, 64)
    const kind = d.kind
    if ((kind === 'mumu' || kind === 'real' || kind === 'avd' || kind === 'ios-simulator') && (serial || kind === 'ios-simulator')) {
      const device: EnvDeviceLease = { kind, ...(serial ? { serial } : {}) }
      const adbPort = int(d.adbPort)
      if (adbPort !== undefined) device.adbPort = adbPort
      const instanceIndex = int(d.instanceIndex)
      if (instanceIndex !== undefined) device.instanceIndex = instanceIndex
      const emulatorPort = int(d.emulatorPort)
      if (emulatorPort !== undefined) device.emulatorPort = emulatorPort
      const pid = int(d.pid)
      if (pid !== undefined) device.pid = pid
      if (typeof d.shared === 'boolean') device.shared = d.shared
      const udid = text(d.udid, 120)
      if (udid) device.udid = udid
      const avdName = text(d.avdName, 120)
      if (avdName) device.avdName = avdName
      const packageName = text(d.packageName, 200)
      if (packageName) device.packageName = packageName
      const bundleId = text(d.bundleId, 200)
      if (bundleId) device.bundleId = bundleId
      const apk = text(d.apk, 400)
      if (apk) device.apk = apk
      const appPath = text(d.appPath, 400)
      if (appPath) device.appPath = appPath
      if (Array.isArray(d.reversePorts)) {
        const ports = d.reversePorts.map((p) => int(p)).filter((p): p is number => p !== undefined)
        if (ports.length) device.reversePorts = ports
      }
      lease.device = device
    }
  }

  if (o.online && typeof o.online === 'object' && !Array.isArray(o.online)) {
    const d = o.online as Record<string, unknown>
    const name = text(d.name, 32)
    const heldAt = num(d.heldAt)
    if (name && heldAt !== undefined) {
      lease.online = { name, heldAt, ...(text(d.baseUrl, 500) ? { baseUrl: text(d.baseUrl, 500) } : {}) }
    }
  }

  if (Array.isArray(o.queue)) {
    const queue: EnvQueueEntry[] = []
    for (const item of o.queue) {
      const q = (item ?? {}) as Record<string, unknown>
      const requestedAt = num(q.requestedAt)
      if ((q.resource === 'real-device' || q.resource === 'online') && requestedAt !== undefined) {
        queue.push({ resource: q.resource, requestedAt })
      }
    }
    if (queue.length) lease.queue = queue
  }

  if (Array.isArray(o.steps)) {
    const steps: EnvStep[] = []
    for (const item of o.steps.slice(-50)) {
      const s = (item ?? {}) as Record<string, unknown>
      const name = text(s.name, 80)
      const at = num(s.at)
      if (!name || at === undefined) continue
      steps.push({ name, at, ok: s.ok === true, ...(text(s.detail, 2000) ? { detail: text(s.detail, 2000) } : {}) })
    }
    if (steps.length) lease.steps = steps
  }

  return lease
}
