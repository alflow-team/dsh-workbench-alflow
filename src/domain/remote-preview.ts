// #150 S2：远程预览的纯态机 + 文案表 + 基路径工具。
// 同时被 host（service）与浏览器 client 引用：不能 import node: 模块。
import type { EnvServiceDef, EnvTemplate, RemotePreviewCleanedTicket, RemotePreviewRecord, RemotePreviewState } from './types'

export const REMOTE_PREVIEW_RETRY_DELAY_MS = 10 * 60_000
export const REMOTE_PREVIEW_MAX_RETRIES = 3
export const REMOTE_PREVIEW_SLOW_MS = 3_000

/** 中-1：远程预览链接只接受 http(s)——同步来的 javascript: / file: 不能直达 window.open。 */
export function remotePreviewIsHttpUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** 固定预览链接的 base path：`/sync/preview/<account>/<ticketId>/<site_key>`（不带尾斜杠）。 */
export function remotePreviewBasePath(accountId: string | null | undefined, ticketId: string, siteKey: string): string | undefined {
  if (!accountId) return undefined
  return `/sync/preview/${accountId}/${ticketId}/${siteKey}`
}

/** 多个 service 声明 staticDir 时取第一个（PM 默认 P-8）；site_key = 该 service 的 name。 */
export function remotePreviewStaticService(template: EnvTemplate | undefined): EnvServiceDef | undefined {
  return template?.services?.find((s) => typeof s.staticDir === 'string' && s.staticDir.trim() !== '')
}

/** 模板是否声明了 staticDir（没有 → 不渲染任何远程预览节点，AC-15）。 */
export function envTemplateHasStaticDir(template: EnvTemplate | undefined): boolean {
  return remotePreviewStaticService(template) !== undefined
}

/** 第一次进入 idle 的初始记录。 */
export function remotePreviewIdle(now: number): RemotePreviewRecord {
  return { state: 'idle', since: now, changedAt: now }
}

export function remotePreviewOnPaired(rec: RemotePreviewRecord | undefined, now: number): RemotePreviewRecord {
  if (!rec || rec.state === 'unpaired') return remotePreviewIdle(now)
  return rec
}

/** 任意状态 → unpaired（设备解绑）。 */
export function remotePreviewOnUnpaired(rec: RemotePreviewRecord | undefined, now: number): RemotePreviewRecord {
  return { state: 'unpaired', since: now, changedAt: now }
}

/** 状态变了就更新 changedAt（tips 高亮 10s 的依据）。 */
function changed(rec: RemotePreviewRecord, next: RemotePreviewRecord, now: number): RemotePreviewRecord {
  return { ...next, changedAt: rec.state === next.state ? rec.changedAt ?? now : now }
}

function clearRetry(rec: RemotePreviewRecord): RemotePreviewRecord {
  const out = { ...rec }
  delete out.retryAt
  delete out.retryCount
  return out
}

/** M1：离开上一轮（expired / ready）时清掉远程链接与到期时刻，避免降级分支继承旧 expiresAt。 */
function clearRemote(rec: RemotePreviewRecord): RemotePreviewRecord {
  const out = { ...rec }
  delete out.expiresAt
  delete out.url
  delete out.runId
  return out
}

function withFailure(rec: RemotePreviewRecord, now: number, reason: NonNullable<RemotePreviewRecord['failedReason']>, error?: string): RemotePreviewRecord {
  const next: RemotePreviewRecord = { ...clearRetry(rec), state: 'failed', failedReason: reason, since: now }
  delete next.readyMode
  delete next.readyReason
  delete next.expiresAt
  delete next.error
  delete next.phase
  if (reason === 'build') next.error = firstLine(error) || '构建失败'
  return changed(rec, next, now)
}

function firstLine(value: string | undefined): string {
  const line = (value ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? ''
  // L2：主行最多 40 字，URL / HTTP 状态码不进主行（错误全文在「步骤日志」与 hover）。
  const cleaned = line
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b(?:400|401|403|404|413|429|5\d\d)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || remotePreviewHasBannedWord(cleaned)) return ''
  return cleaned.length > 40 ? `${cleaned.slice(0, 39)}…` : cleaned
}

export interface RemotePreviewStartResult {
  record: RemotePreviewRecord
  /** build = 重新构建（含申请环境）；upload = 复用现有产物只重传。 */
  action: 'build' | 'upload' | 'none'
}

/**
 * 用户点击 / 自动重试 / 限速到点后，这一轮该做什么。
 * - trigger=click：用户点主控件；trigger=auto：自动重试计时到；trigger=limited：限速到点。
 * - 产物在 → upload（不重新构建）；不在 → build。
 */
export function remotePreviewStart(
  rec: RemotePreviewRecord | undefined,
  input: { now: number; hasArtifact: boolean; trigger?: 'click' | 'auto' | 'limited' },
): RemotePreviewStartResult {
  const now = input.now
  const trigger = input.trigger ?? 'click'
  const current = rec ?? remotePreviewIdle(now)
  // M1：新一轮构建 / 上传开始即作废上一轮的远程链接与到期时刻，
  // 否则 expired → 重传落到 degrade / 413 / incompatible 时会继承已过去的 expiresAt。
  const cleared = clearRemote(clearRetry(current))
  const upload: RemotePreviewStartResult = {
    record: changed(current, { ...cleared, state: 'uploading', since: now, sent: 0, progressAt: now }, now),
    action: 'upload',
  }
  const build: RemotePreviewStartResult = {
    record: changed(current, { ...cleared, state: 'building', phase: 'build', since: now }, now),
    action: 'build',
  }
  if (current.state === 'unpaired' || current.state === 'building' || current.state === 'uploading' || current.state === 'deploying') {
    return { record: current, action: 'none' }
  }
  if (current.state === 'waiting' || current.state === 'limited') {
    if (trigger !== 'limited') return { record: current, action: 'none' }
    return input.hasArtifact ? upload : build
  }
  if (current.state === 'ready') {
    if (current.readyMode === 'remote') return { record: current, action: 'none' }
    if (current.readyReason === 'storage' || current.readyReason === 'active') {
      if (trigger === 'auto') {
        if ((current.retryCount ?? 0) >= REMOTE_PREVIEW_MAX_RETRIES) return { record: current, action: 'none' }
        const record = changed(current, { ...upload.record, retryCount: (current.retryCount ?? 0) + 1 }, now)
        return { record, action: 'upload' }
      }
      // 自动重试 3 次仍失败后，按钮改「重新上传」：只有重试次数耗尽时用户点击才有动作。
      if (trigger === 'click' && (current.retryCount ?? 0) >= REMOTE_PREVIEW_MAX_RETRIES) {
        return { record: changed(current, { ...upload.record, retryCount: 0 }, now), action: 'upload' }
      }
      return { record: current, action: 'none' }
    }
    return { record: current, action: 'none' }
  }
  if (current.state === 'expired') return input.hasArtifact ? upload : build
  if (current.state === 'failed') {
    if (current.failedReason === 'network' || current.failedReason === 'server') {
      return input.hasArtifact ? upload : build
    }
    return build
  }
  // idle
  return build
}

/** building 的 deployPreview 返回 ok（run.status !== 'failed'）之后。 */
export function remotePreviewOnBuildOk(
  rec: RemotePreviewRecord,
  input: { now: number; incompatible: boolean; envWaiting: boolean },
): RemotePreviewRecord {
  if (rec.state !== 'building') return rec
  const now = input.now
  const cleared = clearRemote(rec)
  if (input.incompatible && input.envWaiting) {
    return changed(rec, { ...cleared, state: 'waiting', waitingFor: 'incompatible', phase: undefined, since: now }, now)
  }
  if (input.incompatible) {
    return changed(rec, { ...cleared, state: 'ready', readyMode: 'local', readyReason: 'incompatible', phase: undefined, since: now }, now)
  }
  return changed(rec, { ...cleared, state: 'uploading', phase: undefined, since: now, sent: 0, progressAt: now }, now)
}

export function remotePreviewOnBuildFail(rec: RemotePreviewRecord, now: number, message: string): RemotePreviewRecord {
  if (rec.state !== 'building') return rec
  return withFailure(rec, now, 'build', message)
}

/** L5：expired / failed 重传前复扫 D14 未通过（产物已有但不兼容）→ ready(local, incompatible)。 */
export function remotePreviewOnUploadIncompatible(rec: RemotePreviewRecord, now: number): RemotePreviewRecord {
  if (rec.state !== 'uploading') return rec
  return changed(rec, { ...clearRemote(rec), state: 'ready', readyMode: 'local', readyReason: 'incompatible', phase: undefined, since: now }, now)
}

/** 上传 body 发完 → deploying（等服务器响应）。 */
export function remotePreviewOnBodySent(rec: RemotePreviewRecord, now: number): RemotePreviewRecord {
  if (rec.state !== 'uploading') return rec
  return changed(rec, { ...rec, state: 'deploying', since: now }, now)
}

function cleanedFrom(raw: unknown): RemotePreviewRecord['notice'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const count = typeof o.count === 'number' && Number.isFinite(o.count) ? Math.max(0, Math.floor(o.count)) : Array.isArray(o.tickets) ? o.tickets.length : 0
  if (count <= 0) return undefined
  const tickets: RemotePreviewCleanedTicket[] = []
  for (const item of Array.isArray(o.tickets) ? o.tickets : []) {
    if (typeof item === 'string' && item) tickets.push({ ticketId: item })
    else if (item && typeof item === 'object') {
      const t = item as Record<string, unknown>
      const ticketId = typeof t.ticketId === 'string' ? t.ticketId : typeof t.id === 'string' ? t.id : ''
      if (!ticketId) continue
      const number = typeof t.number === 'number' && Number.isFinite(t.number) ? t.number : undefined
      tickets.push({ ticketId, ...(number !== undefined ? { number } : {}) })
    }
  }
  return { count, tickets }
}

/** 服务端 cleaned 里「其他票」的 id（本票永不因此进 expired）。 */
export function remotePreviewCleanedOtherTicketIds(rec: RemotePreviewRecord | undefined, selfTicketId: string): string[] {
  const ids = rec?.notice?.tickets?.map((t) => t.ticketId) ?? []
  return ids.filter((id) => id && id !== selfTicketId)
}

function expiresAtFrom(raw: unknown, now: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return now + 24 * 60 * 60_000
}

export interface RemotePreviewResponseInput {
  now: number
  status?: number
  body?: unknown
  /** 网络层失败（连接失败 / 超时 / 连接被重置）。 */
  networkError?: boolean
  /** 响应回来时本机 env 是否还在排队。 */
  envWaiting?: boolean
}

function own(obj: unknown, key: string): unknown {
  return obj && typeof obj === 'object' ? (obj as Record<string, unknown>)[key] : undefined
}

/** 上传响应映射（P-5：先按 HTTP 状态，再解析 JSON；413 的 Nginx HTML 页也一样）。 */
export function remotePreviewOnResponse(rec: RemotePreviewRecord, input: RemotePreviewResponseInput): RemotePreviewRecord {
  if (rec.state !== 'uploading' && rec.state !== 'deploying') return rec
  const now = input.now
  if (input.networkError) return withFailure(rec, now, 'network')
  const status = input.status ?? 0
  const body = input.body
  if (status === 200) {
    if (own(body, 'degrade') === true) {
      const reason = own(body, 'reason') === 'active' ? 'active' : 'storage'
      const quota = {
        ...(typeof own(body, 'used') === 'number' ? { used: own(body, 'used') as number } : {}),
        ...(typeof own(body, 'quota') === 'number' ? { quota: own(body, 'quota') as number } : {}),
      }
      if (input.envWaiting) {
        return changed(rec, { ...clearRemote(rec), state: 'waiting', waitingFor: reason, quota, since: now }, now)
      }
      const exhausted = (rec.retryCount ?? 0) >= REMOTE_PREVIEW_MAX_RETRIES
      return changed(rec, {
        ...clearRemote(rec),
        state: 'ready',
        readyMode: 'local',
        readyReason: reason,
        retryCount: rec.retryCount ?? 0,
        notice: undefined,
        quota,
        since: now,
        ...(exhausted ? {} : { retryAt: now + REMOTE_PREVIEW_RETRY_DELAY_MS }),
      }, now)
    }
    const runId = typeof own(body, 'runId') === 'string' ? (own(body, 'runId') as string) : rec.runId
    const rawUrl = typeof own(body, 'url') === 'string' ? (own(body, 'url') as string).trim() : rec.url
    // 中-1：服务端返回的 url 只认 http(s)，其它 scheme 一律按服务端失败处理（不落盘、不进 window.open）。
    const url = rawUrl && remotePreviewIsHttpUrl(rawUrl) ? rawUrl : undefined
    if (!url) return withFailure(rec, now, 'server')
    const notice = cleanedFrom(own(body, 'cleaned'))
    return changed(rec, {
      ...rec,
      state: 'ready',
      readyMode: 'remote',
      readyReason: undefined,
      url,
      ...(runId ? { runId } : {}),
      expiresAt: expiresAtFrom(own(body, 'expiresAt'), now),
      notice,
      retryCount: 0,
      retryAt: undefined,
      failedReason: undefined,
      error: undefined,
      since: now,
    }, now)
  }
  if (status === 400) return withFailure(rec, now, 'invalid_query')
  if (status === 401) return changed(rec, { state: 'unpaired', since: now }, now)
  if (status === 413) {
    const max = typeof own(body, 'max') === 'number' ? (own(body, 'max') as number) : undefined
    const sizeBytes = rec.total ?? rec.sizeBytes
    if (input.envWaiting) {
      return changed(rec, { ...clearRemote(rec), state: 'waiting', waitingFor: 'too_large', since: now, ...(max !== undefined ? { max } : {}) }, now)
    }
    return changed(rec, { ...clearRemote(rec), state: 'ready', readyMode: 'local', readyReason: 'too_large', since: now, ...(max !== undefined ? { max } : {}), ...(sizeBytes !== undefined ? { sizeBytes } : {}) }, now)
  }
  if (status === 429) {
    const seconds = typeof own(body, 'retryAfterSeconds') === 'number' && Number.isFinite(own(body, 'retryAfterSeconds') as number)
      ? Math.max(0, own(body, 'retryAfterSeconds') as number)
      : 60
    return changed(rec, { ...clearRemote(clearRetry(rec)), state: 'limited', retryAt: now + seconds * 1000, since: now }, now)
  }
  return withFailure(rec, now, 'server')
}

/** waiting 的本机 env 变成 active / failed 后自动继续。 */
export function remotePreviewOnWaitingResolved(
  rec: RemotePreviewRecord,
  now: number,
  envStatus: 'active' | 'failed',
): RemotePreviewRecord {
  if (rec.state !== 'waiting') return rec
  if (envStatus === 'failed') return withFailure(rec, now, 'build', '本机预览环境排队失败')
  const waitingFor = rec.waitingFor ?? 'upload'
  const cleared = clearRemote(rec)
  if (waitingFor === 'upload') return changed(rec, { ...cleared, state: 'uploading', since: now, sent: 0, progressAt: now }, now)
  if (waitingFor === 'incompatible') {
    return changed(rec, { ...cleared, state: 'ready', readyMode: 'local', readyReason: 'incompatible', since: now }, now)
  }
  if (waitingFor === 'too_large') {
    return changed(rec, { ...cleared, state: 'ready', readyMode: 'local', readyReason: 'too_large', since: now }, now)
  }
  return changed(rec, { ...cleared, state: 'ready', readyMode: 'local', readyReason: waitingFor, since: now, retryAt: now + REMOTE_PREVIEW_RETRY_DELAY_MS }, now)
}

/** 本地计时到 expiresAt → expired。 */
export function remotePreviewOnExpire(rec: RemotePreviewRecord, now: number): RemotePreviewRecord {
  // M1：只有 ready(remote) 才有 expiresAt；ready(local) 是降级态，不该按过期判。
  if (rec.state !== 'ready' || rec.readyMode !== 'remote') return rec
  return changed(rec, { ...rec, state: 'expired', since: now }, now)
}

/** 其他票上传时 cleaned 了本票 → expired。 */
export function remotePreviewOnCleaned(rec: RemotePreviewRecord, now: number): RemotePreviewRecord {
  // M3：只从 ready 转移；在途 uploading / deploying 不能被别的票的 cleaned 吞掉。
  if (rec.state !== 'ready') return rec
  return changed(rec, { ...rec, state: 'expired', since: now }, now)
}

/** 是否已经到点（到期 / 有限自动重试 / 限速倒计时）。 */
export function remotePreviewIsDue(rec: RemotePreviewRecord | undefined, now: number): 'expire' | 'retry' | 'limited' | undefined {
  if (!rec) return undefined
  if (rec.state === 'ready' && rec.readyMode === 'remote' && rec.expiresAt !== undefined && rec.expiresAt <= now) return 'expire'
  if (rec.state === 'ready' && rec.readyMode === 'local' && (rec.readyReason === 'storage' || rec.readyReason === 'active') && rec.retryAt !== undefined && rec.retryAt <= now && (rec.retryCount ?? 0) < REMOTE_PREVIEW_MAX_RETRIES) return 'retry'
  if (rec.state === 'limited' && rec.retryAt !== undefined && rec.retryAt <= now) return 'limited'
  return undefined
}

export type RemotePreviewTone = 'default' | 'busy' | 'ok' | 'warn' | 'danger' | 'muted'

export interface RemotePreviewView {
  /** 有效状态（未配对时强行 unpaired）。 */
  state: RemotePreviewState
  button: string
  tone: RemotePreviewTone
  tips: string
  /** hover / 详情（title）文本；技术细节只在这里。 */
  detail: string
  /** aria-disabled=true 的不可点状态（不用 disabled 属性）。 */
  disabled: boolean
  /** aria-busy=true 的进度态。 */
  busy: boolean
  /** 按钮点击可以打开预览（新窗口）。 */
  opens: boolean
  /** 附属文本链「复制链接」只在 ready(remote) 出现。 */
  copyLink: boolean
  /** uploading 的 0..1 进度（确定态比例条）。 */
  progress?: number
  /** notice 胶囊（10s 后由 UI 移除）。 */
  notice?: string
  /** 是否处于「比平时慢」。 */
  slow?: boolean
}

const STATE_COPY: Record<Exclude<RemotePreviewState, 'ready'>, { button: string; tone: RemotePreviewTone; disabled: boolean; busy: boolean; detail: string }> = {
  unpaired: { button: '登录后可用', tone: 'default', disabled: false, busy: false, detail: '远程预览需要账号：上传到 alflow.cn 后，只有你自己登录后能打开' },
  idle: { button: '生成预览', tone: 'default', disabled: false, busy: false, detail: '上传后得到固定链接，24 小时后自动删除；到期后点「重新上传」即可恢复，链接不变' },
  building: { button: '构建中…', tone: 'busy', disabled: true, busy: true, detail: '子阶段：构建 → 起服务 → 排队中 · 产物目录 site/out' },
  uploading: { button: '上传中…', tone: 'busy', disabled: true, busy: true, detail: '正在上传到 alflow.cn；中断会自动重试一次' },
  deploying: { button: '部署中…', tone: 'busy', disabled: true, busy: true, detail: '服务器正在分配空间并切换到新版本' },
  waiting: { button: '排队中…', tone: 'muted', disabled: true, busy: false, detail: '本机端口池已满；排到后自动起服务并上传，不需要你操作' },
  expired: { button: '重新上传', tone: 'default', disabled: false, busy: false, detail: '预览只保留 24 小时；本机产物还在，不会重新构建' },
  limited: { button: '稍后再试', tone: 'muted', disabled: true, busy: false, detail: '一小时内上传已达 30 次；到点自动重传，不需要你再点' },
  failed: { button: '重试', tone: 'danger', disabled: false, busy: false, detail: '完整错误在「步骤日志」' },
}

/** 字节统一 X.X MB。 */
export function remotePreviewMB(bytes: number | undefined): string {
  return ((bytes ?? 0) / (1024 * 1024)).toFixed(1)
}

/** 过期时间三档 + 绝对时间（本地时区，24 小时制）。 */
export function remotePreviewExpiry(expiresAt: number, now: number): { phrase: string; clock: string } {
  const d = new Date(expiresAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const clock = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  const remaining = Math.max(0, expiresAt - now)
  if (remaining >= 24 * 60 * 60_000) return { phrase: '24 小时后过期', clock }
  if (remaining >= 60 * 60_000) return { phrase: `${Math.ceil(remaining / (60 * 60_000))} 小时后过期`, clock }
  return { phrase: `${Math.max(1, Math.ceil(remaining / 60_000))} 分钟后过期`, clock }
}

/** 倒计时：< 60min 用 mm:ss，否则 N 分钟后。 */
export function remotePreviewCountdown(ms: number): string {
  const remaining = Math.max(0, ms)
  if (remaining >= 60 * 60_000) return `${Math.ceil(remaining / 60_000)} 分钟后`
  const total = Math.ceil(remaining / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function remotePreviewNoticeText(notice: RemotePreviewRecord['notice'] | undefined): string {
  if (!notice || notice.count <= 0) return ''
  const numbers = notice.tickets.map((t) => (t.number !== undefined ? `#${t.number}` : '')).filter(Boolean)
  return `已自动清理 ${notice.count} 个旧预览${numbers.length ? `（${numbers.join('、')}）` : ''}`
}

const PHASE_LABEL: Record<NonNullable<RemotePreviewRecord['phase']>, string> = { build: '构建', serve: '起服务', queue: '排队中' }

const TONE_COLOR: Record<RemotePreviewTone, { border: string; background: string; color: string }> = {
  default: { border: 'var(--af-border)', background: 'transparent', color: 'var(--af-text)' },
  busy: { border: 'var(--af-accent)', background: 'var(--af-accent-soft)', color: 'var(--af-text)' },
  ok: { border: 'var(--af-ok)', background: 'var(--af-ok-soft)', color: 'var(--af-text)' },
  warn: { border: 'var(--af-warn)', background: 'var(--af-warn-soft)', color: 'var(--af-text)' },
  danger: { border: 'var(--af-danger)', background: 'var(--af-danger-soft)', color: 'var(--af-text)' },
  muted: { border: 'var(--af-border-soft)', background: 'transparent', color: 'var(--af-text-2)' },
}

/** 色阶五档只做边框 + 底色，文字一律 --af-text（灰态 --af-text-2）。 */
export function remotePreviewToneColor(tone: RemotePreviewTone): { border: string; background: string; color: string } {
  return TONE_COLOR[tone]
}

export interface RemotePreviewViewOptions {
  now: number
  /** 是否已完成设备配对（false → 任何记录都显示 unpaired）。 */
  paired?: boolean
  /** notice 是否还在 10s 展示窗口内（默认在）。 */
}

export function remotePreviewView(rec: RemotePreviewRecord | undefined, options: RemotePreviewViewOptions): RemotePreviewView {
  const now = options.now
  const unpairedView = (): RemotePreviewView => {
    const c = STATE_COPY.unpaired
    return { state: 'unpaired', button: c.button, tone: c.tone, tips: '先在「多设备共享」登录账号', detail: c.detail, disabled: false, busy: false, opens: false, copyLink: false }
  }
  if (options.paired === false) return unpairedView()
  // M2：已重新配对（paired=true）时，残留的 unpaired 记录按 idle 渲染，让用户能点回正常流程。
  if (rec?.state === 'unpaired' && options.paired !== true) return unpairedView()
  const r = rec?.state === 'unpaired' ? remotePreviewIdle(now) : rec ?? remotePreviewIdle(now)
  if (r.state !== 'ready') {
    const c = STATE_COPY[r.state]
    const base = { state: r.state, button: c.button, tone: c.tone, detail: c.detail, disabled: c.disabled, busy: c.busy, opens: false, copyLink: false }
    if (r.state === 'building') {
      const seconds = Math.max(0, Math.floor((now - (r.since ?? now)) / 1000))
      const slow = now - (r.since ?? now) > REMOTE_PREVIEW_SLOW_MS
      return { ...base, tips: `${PHASE_LABEL[r.phase ?? 'build']} · ${seconds}s${slow ? ' · 比平时慢' : ''}`, slow }
    }
    if (r.state === 'uploading') {
      const total = r.total ?? r.sizeBytes ?? 0
      const sent = r.sent ?? 0
      const slow = now - (r.progressAt ?? r.since ?? now) > REMOTE_PREVIEW_SLOW_MS
      return { ...base, tips: `${remotePreviewMB(sent)} / ${remotePreviewMB(total)} MB${slow ? ' · 比平时慢' : ''}`, progress: total > 0 ? Math.min(1, sent / total) : undefined, slow }
    }
    if (r.state === 'deploying') {
      const seconds = Math.max(0, Math.floor((now - (r.since ?? now)) / 1000))
      const slow = now - (r.since ?? now) > REMOTE_PREVIEW_SLOW_MS
      return { ...base, tips: `等待服务器响应 · ${seconds}s${slow ? ' · 比平时慢' : ''}`, slow }
    }
    if (r.state === 'waiting') {
      const pos = r.queuePosition !== undefined ? `（第 ${r.queuePosition} 位）` : ''
      return { ...base, tips: `远程空间已满，本机预览排队中${pos}，排到后自动上传` }
    }
    if (r.state === 'limited') {
      const countdown = remotePreviewCountdown((r.retryAt ?? now) - now)
      return { ...base, tips: `${countdown} 后自动重试` }
    }
    if (r.state === 'expired') return { ...base, tips: '已过期 · 重新上传后链接不变' }
    if (r.state === 'failed') {
      if (r.failedReason === 'invalid_query') return { ...base, tips: '服务器没认出这个站点名' }
      if (r.failedReason === 'network' || r.failedReason === 'server') return { ...base, tips: '服务器没响应 · 产物已保留，点击重试' }
      return { ...base, tips: `构建失败 · ${firstLine(r.error) || '重试一次'}` }
    }
    // idle
    return { ...base, tips: '手机可看 · 构建并上传，24 小时内有效' }
  }

  const notice = remotePreviewNoticeText(r.notice)
  if (r.readyMode === 'remote') {
    const expiry = remotePreviewExpiry(r.expiresAt ?? now, now)
    return {
      state: 'ready',
      button: '打开预览',
      tone: 'ok',
      tips: `手机可看 · ${expiry.phrase} · ${expiry.clock}`,
      detail: [r.url ? `链接 ${r.url}` : '', r.runId ? `版本 ${r.runId}` : '', r.sizeBytes !== undefined ? `${remotePreviewMB(r.sizeBytes)} MB` : ''].filter(Boolean).join(' · '),
      disabled: false,
      busy: false,
      opens: true,
      copyLink: true,
      ...(notice ? { notice } : {}),
    }
  }
  // ready(local)
  const storageLike = r.readyReason === 'storage' || r.readyReason === 'active'
  const exhausted = (r.retryCount ?? 0) >= REMOTE_PREVIEW_MAX_RETRIES
  let tips: string
  let button = '打开预览'
  if (r.readyReason === 'incompatible') tips = '仅本机可见 · 该站点暂不支持远程预览'
  else if (r.readyReason === 'too_large') {
    const max = r.max !== undefined ? ` ${remotePreviewMB(r.max)} MB` : ''
    tips = `仅本机可见 · 产物 ${remotePreviewMB(r.sizeBytes ?? r.total)} MB 超过单次上限${max || ' '}`
  } else {
    tips = exhausted ? '仅本机可见 · 远程空间已满，已自动重试 3 次' : '仅本机可见 · 远程空间已满，约 10 分钟后自动重试（最多 3 次）'
    if (exhausted) button = '重新上传'
  }
  let detail = '远程空间已满；约 10 分钟后自动重传一次（最多 3 次），腾出空间后自动转远程'
  if (r.readyReason === 'incompatible') detail = '产物里有指向站点根目录的绝对引用（例如 href=/x），挂到子路径会跳回现网；改站点后重新生成预览'
  else if (r.readyReason === 'too_large') detail = '单次上限按账号档位（free 10 MB）；减小产物或换档位后重新生成预览'
  else if (r.quota && (r.quota.used !== undefined || r.quota.quota !== undefined)) detail = `账号已用 ${r.quota.used ?? '?'} / ${r.quota.quota ?? '?'}（${storageLike ? '配额用满' : ''}）；约 10 分钟后自动重传一次（最多 3 次）`
  return { state: 'ready', button, tone: 'warn', tips, detail, disabled: false, busy: false, opens: true, copyLink: false, ...(notice ? { notice } : {}) }
}

/** AC-1 / D-AC-02：主行（按钮 + tips + notice）不出现状态码、错误码、英文技术词、URL。 */
export const REMOTE_PREVIEW_BANNED_PATTERNS: RegExp[] = [
  /\b(?:400|401|403|404|413|429|5\d\d)\b/,
  /\b(?:invalid_query|too_large|degrade|limited|unpaired|queued)\b/i,
  /\b(?:tar|basePath|staticDir|runId|LRU|cron|Nginx|OAuth)\b/i,
  /https?:\/\//i,
]

export function remotePreviewHasBannedWord(text: string): boolean {
  return REMOTE_PREVIEW_BANNED_PATTERNS.some((re) => re.test(text))
}

export function remotePreviewMainText(view: RemotePreviewView): string {
  return [view.button, view.tips, view.notice ?? ''].join(' ')
}
