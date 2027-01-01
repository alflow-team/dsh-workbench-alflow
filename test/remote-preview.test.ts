// #150 S2：远程预览态机（PRD §5.2 v1.5 转移表逐行）+ 文案表 + 禁用词 lint。
import { describe, expect, it } from 'vitest'
import type { RemotePreviewRecord } from '../src/domain/types'
import { normalizeRemotePreview } from '../src/store/json-store'
import {
  REMOTE_PREVIEW_MAX_RETRIES,
  REMOTE_PREVIEW_RETRY_DELAY_MS,
  remotePreviewBasePath,
  remotePreviewCleanedOtherTicketIds,
  remotePreviewCountdown,
  remotePreviewExpiry,
  remotePreviewHasBannedWord,
  remotePreviewIsDue,
  remotePreviewMainText,
  remotePreviewMB,
  remotePreviewNoticeText,
  remotePreviewOnBodySent,
  remotePreviewOnBuildFail,
  remotePreviewOnBuildOk,
  remotePreviewOnCleaned,
  remotePreviewOnExpire,
  remotePreviewOnPaired,
  remotePreviewOnResponse,
  remotePreviewOnUnpaired,
  remotePreviewOnUploadIncompatible,
  remotePreviewOnWaitingResolved,
  remotePreviewStart,
  remotePreviewToneColor,
  remotePreviewView,
} from '../src/domain/remote-preview'

const NOW = 1_800_000_000_000
const MIN = 60_000
const HOUR = 60 * MIN

const rec = (state: RemotePreviewRecord['state'], over: Partial<RemotePreviewRecord> = {}): RemotePreviewRecord => ({ state, ...over })
const ok200 = (over: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  url: 'https://alflow.cn/sync/preview/acc/tkt/site/',
  expiresAt: NOW + 24 * HOUR,
  ...over,
})

describe('远程预览转移表（PRD §5.2 每条一例）', () => {
  it('unpaired + 设备配对完成 → idle', () => {
    expect(remotePreviewOnPaired(rec('unpaired'), NOW).state).toBe('idle')
  })

  it('idle + click → building', () => {
    const r = remotePreviewStart(rec('idle'), { now: NOW, hasArtifact: false })
    expect(r.action).toBe('build')
    expect(r.record).toMatchObject({ state: 'building', phase: 'build', since: NOW })
  })

  it('building + ok + D14 通过（服务已起） → uploading', () => {
    expect(remotePreviewOnBuildOk(rec('building'), { now: NOW, incompatible: false, envWaiting: false }).state).toBe('uploading')
  })

  it('building + ok + D14 通过 + 本机 waiting → uploading（远程不依赖本机）', () => {
    expect(remotePreviewOnBuildOk(rec('building'), { now: NOW, incompatible: false, envWaiting: true }).state).toBe('uploading')
  })

  it('building + fail → failed(build)（错误只取本地首行）', () => {
    const next = remotePreviewOnBuildFail(rec('building'), NOW, '第一行错误\n第二行堆栈')
    expect(next).toMatchObject({ state: 'failed', failedReason: 'build', error: '第一行错误' })
  })

  it('building + ok + D14 不通过（服务已起） → ready(local, incompatible)', () => {
    const next = remotePreviewOnBuildOk(rec('building'), { now: NOW, incompatible: true, envWaiting: false })
    expect(next).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'incompatible' })
  })

  it('building + ok + D14 不通过 + 本机 waiting → waiting', () => {
    const next = remotePreviewOnBuildOk(rec('building'), { now: NOW, incompatible: true, envWaiting: true })
    expect(next).toMatchObject({ state: 'waiting', waitingFor: 'incompatible' })
  })

  it('uploading + body sent → deploying', () => {
    expect(remotePreviewOnBodySent(rec('uploading'), NOW).state).toBe('deploying')
  })

  it('uploading + 早到响应（body 未发完）→ 按下行映射且状态为 ready(local, too_large)', () => {
    const next = remotePreviewOnResponse(rec('uploading'), { now: NOW, status: 413, body: { error: 'too_large', max: 10 } })
    expect(next).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'too_large', max: 10 })
  })

  it('uploading + 网络错误 → failed(network)', () => {
    expect(remotePreviewOnResponse(rec('uploading'), { now: NOW, networkError: true }).failedReason).toBe('network')
  })

  it('deploying + 200 → ready(remote)（记录 url / runId / expiresAt）', () => {
    const next = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 200, body: ok200() })
    expect(next).toMatchObject({
      state: 'ready', readyMode: 'remote', url: 'https://alflow.cn/sync/preview/acc/tkt/site/',
      runId: 'run-1', expiresAt: NOW + 24 * HOUR,
    })
    expect(next.readyReason).toBeUndefined()
  })

  it('deploying + 200 degrade(storage) → ready(local, storage) 且启动 10 分钟自动重试', () => {
    const next = remotePreviewOnResponse(rec('deploying', { retryCount: 0 }), { now: NOW, status: 200, body: { degrade: true, reason: 'storage', used: 9, quota: 20 } })
    expect(next).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'storage', retryAt: NOW + REMOTE_PREVIEW_RETRY_DELAY_MS })
  })

  it('deploying + 200 degrade(active) → ready(local, active)', () => {
    const next = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 200, body: { degrade: true, reason: 'active' } })
    expect(next).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'active' })
  })

  it('deploying + 200 degrade + 本机 waiting → waiting', () => {
    const next = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 200, body: { degrade: true, reason: 'storage' }, envWaiting: true })
    expect(next).toMatchObject({ state: 'waiting', waitingFor: 'storage' })
  })

  it('deploying + 401 → unpaired', () => {
    expect(remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 401, body: { error: 'missing_token' } }).state).toBe('unpaired')
  })

  it('deploying + 400 → failed(invalid_query)', () => {
    const next = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 400, body: { error: 'invalid_query' } })
    expect(next).toMatchObject({ state: 'failed', failedReason: 'invalid_query' })
  })

  it('deploying + 413 → ready(local, too_large)；env waiting → waiting', () => {
    const a = remotePreviewOnResponse(rec('deploying', { total: 12345 }), { now: NOW, status: 413, body: { error: 'too_large', max: 10 } })
    expect(a).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'too_large', max: 10, sizeBytes: 12345 })
    const b = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 413, body: undefined, envWaiting: true })
    expect(b).toMatchObject({ state: 'waiting', waitingFor: 'too_large' })
  })

  it('deploying + 429 → limited（retryAt 按 retryAfterSeconds 记录）', () => {
    const next = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 429, body: { error: 'limited', retryAfterSeconds: 90 } })
    expect(next).toMatchObject({ state: 'limited', retryAt: NOW + 90_000 })
    expect(remotePreviewIsDue(next, NOW + 90_000)).toBe('limited')
  })

  it('deploying + 5xx → failed(server)；网络错误 → failed(network)', () => {
    expect(remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 503 }).failedReason).toBe('server')
    expect(remotePreviewOnResponse(rec('deploying'), { now: NOW, networkError: true }).failedReason).toBe('network')
  })

  it('ready(local, storage|active) + 自动重试计时到（≤3 次）→ uploading（只在实际发起时 +1）', () => {
    const r = rec('ready', { readyMode: 'local', readyReason: 'storage', retryCount: 0, retryAt: NOW - 1 })
    expect(remotePreviewIsDue(r, NOW)).toBe('retry')
    const started = remotePreviewStart(r, { now: NOW, hasArtifact: true, trigger: 'auto' })
    expect(started.action).toBe('upload')
    expect(started.record).toMatchObject({ state: 'uploading', retryCount: 1 })
    expect(started.record.retryAt).toBeUndefined()
  })

  it('自动重试 3 次仍失败 → 保持黄、不再自动重试；按钮改「重新上传」→ uploading', () => {
    const exhausted = rec('ready', { readyMode: 'local', readyReason: 'storage', retryCount: REMOTE_PREVIEW_MAX_RETRIES, retryAt: NOW - 1 })
    expect(remotePreviewIsDue(exhausted, NOW)).toBeUndefined()
    expect(remotePreviewStart(exhausted, { now: NOW, hasArtifact: true, trigger: 'auto' }).action).toBe('none')
    const view = remotePreviewView(exhausted, { now: NOW })
    expect(view.button).toBe('重新上传')
    expect(view.tips).toContain('已自动重试 3 次')
    const clicked = remotePreviewStart(exhausted, { now: NOW, hasArtifact: true, trigger: 'click' })
    expect(clicked.action).toBe('upload')
    expect(clicked.record.retryCount).toBe(0)
    const again = remotePreviewOnResponse(rec('uploading', { retryCount: 3 }), { now: NOW, status: 200, body: { degrade: true, reason: 'storage' } })
    expect(again.retryAt).toBeUndefined()
    expect(again.state).toBe('ready')
    expect(remotePreviewView(again, { now: NOW }).tips).toContain('已自动重试 3 次')
  })

  it('waiting + 本机 env.status → active → uploading（waitingFor=upload）', () => {
    expect(remotePreviewOnWaitingResolved(rec('waiting', { waitingFor: 'upload' }), NOW, 'active').state).toBe('uploading')
    expect(remotePreviewOnWaitingResolved(rec('waiting', { waitingFor: 'incompatible' }), NOW, 'active')).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'incompatible' })
  })

  it('waiting + 本机 env.status → failed → failed(build)', () => {
    expect(remotePreviewOnWaitingResolved(rec('waiting', { waitingFor: 'upload' }), NOW, 'failed')).toMatchObject({ state: 'failed', failedReason: 'build' })
  })

  it('ready + 本地计时到 expiresAt → expired', () => {
    const r = rec('ready', { readyMode: 'remote', expiresAt: NOW - 1 })
    expect(remotePreviewIsDue(r, NOW)).toBe('expire')
    expect(remotePreviewOnExpire(r, NOW).state).toBe('expired')
  })

  it('ready + cleaned.tickets 含本票（其他视角）→ expired', () => {
    expect(remotePreviewOnCleaned(rec('ready', { readyMode: 'remote' }), NOW).state).toBe('expired')
    const cleaned = { count: 2, tickets: [{ ticketId: 'self', number: 153 }, { ticketId: 'other', number: 150 }] }
    expect(remotePreviewCleanedOtherTicketIds({ state: 'ready', notice: cleaned }, 'self')).toEqual(['other'])
  })

  it('expired + click（产物在）→ uploading（全程无 building）；产物缺失 → building', () => {
    const a = remotePreviewStart(rec('expired', { url: 'u' }), { now: NOW, hasArtifact: true })
    expect(a.action).toBe('upload')
    expect(a.record.state).toBe('uploading')
    const b = remotePreviewStart(rec('expired'), { now: NOW, hasArtifact: false })
    expect(b.action).toBe('build')
    expect(b.record.state).toBe('building')
  })

  it('failed + click：build / invalid_query → building；network/server 产物在 → uploading', () => {
    expect(remotePreviewStart(rec('failed', { failedReason: 'build' }), { now: NOW, hasArtifact: true }).action).toBe('build')
    expect(remotePreviewStart(rec('failed', { failedReason: 'invalid_query' }), { now: NOW, hasArtifact: true }).action).toBe('build')
    expect(remotePreviewStart(rec('failed', { failedReason: 'network' }), { now: NOW, hasArtifact: true }).record.state).toBe('uploading')
    expect(remotePreviewStart(rec('failed', { failedReason: 'server' }), { now: NOW, hasArtifact: false }).record.state).toBe('building')
  })

  it('limited + 计时到 0 → 自动 uploading（产物在）或 building', () => {
    const limited = rec('limited', { retryAt: NOW - 1 })
    expect(remotePreviewStart(limited, { now: NOW, hasArtifact: true, trigger: 'limited' }).record.state).toBe('uploading')
    expect(remotePreviewStart(limited, { now: NOW, hasArtifact: false, trigger: 'limited' }).record.state).toBe('building')
    expect(remotePreviewStart(limited, { now: NOW, hasArtifact: true, trigger: 'click' }).action).toBe('none')
  })

  it('任意状态 + 设备解绑 → unpaired', () => {
    for (const s of ['idle', 'building', 'uploading', 'deploying', 'waiting', 'ready', 'expired', 'limited', 'failed'] as const) {
      expect(remotePreviewOnUnpaired(rec(s), NOW).state).toBe('unpaired')
    }
  })

  it('unpaired 时 view 永远显示 unpaired（即使记录还是 ready）', () => {
    const v = remotePreviewView(rec('ready', { readyMode: 'remote', expiresAt: NOW + HOUR }), { now: NOW, paired: false })
    expect(v.state).toBe('unpaired')
    expect(v.button).toBe('登录后可用')
  })

  it('200 的 cleaned → notice；本票不进 expired（M24）', () => {
    const next = remotePreviewOnResponse(rec('deploying'), {
      now: NOW, status: 200,
      body: ok200({ cleaned: { count: 2, tickets: [{ ticketId: 'self', number: 153 }, { ticketId: 'other', number: 150 }] } }),
    })
    expect(next.notice).toEqual({ count: 2, tickets: [{ ticketId: 'self', number: 153 }, { ticketId: 'other', number: 150 }] })
    expect(next.state).toBe('ready')
    const text = remotePreviewNoticeText(next.notice)
    expect(text).toBe('已自动清理 2 个旧预览（#153、#150）')
    expect(remotePreviewView(next, { now: NOW }).notice).toBe(text)
  })
})

describe('文案表（31 §4 / 31 §6）', () => {
  const views = [
    remotePreviewView(undefined, { now: NOW, paired: false }),
    remotePreviewView(rec('idle'), { now: NOW }),
    remotePreviewView(rec('building', { phase: 'build', since: NOW - 1000 }), { now: NOW }),
    remotePreviewView(rec('building', { phase: 'serve', since: NOW - 4000 }), { now: NOW }),
    remotePreviewView(rec('uploading', { sent: 1.2 * 1024 * 1024, total: 2.3 * 1024 * 1024, since: NOW }), { now: NOW }),
    remotePreviewView(rec('deploying', { since: NOW - 1000 }), { now: NOW }),
    remotePreviewView(rec('waiting', { queuePosition: 2 }), { now: NOW }),
    remotePreviewView(rec('ready', { readyMode: 'remote', expiresAt: NOW + 24 * HOUR, url: 'https://x', runId: 'run-1', sizeBytes: 123 }), { now: NOW }),
    remotePreviewView(rec('ready', { readyMode: 'local', readyReason: 'storage', retryCount: 0, retryAt: NOW + 10 * MIN }), { now: NOW }),
    remotePreviewView(rec('ready', { readyMode: 'local', readyReason: 'active' }), { now: NOW }),
    remotePreviewView(rec('ready', { readyMode: 'local', readyReason: 'incompatible' }), { now: NOW }),
    remotePreviewView(rec('ready', { readyMode: 'local', readyReason: 'too_large', sizeBytes: 12.4 * 1024 * 1024, max: 10 * 1024 * 1024 }), { now: NOW }),
    remotePreviewView(rec('expired'), { now: NOW }),
    remotePreviewView(rec('limited', { retryAt: NOW + 90_000 }), { now: NOW }),
    remotePreviewView(rec('failed', { failedReason: 'build', error: '命令退出码 1' }), { now: NOW }),
    remotePreviewView(rec('failed', { failedReason: 'network' }), { now: NOW }),
    remotePreviewView(rec('failed', { failedReason: 'server' }), { now: NOW }),
    remotePreviewView(rec('failed', { failedReason: 'invalid_query' }), { now: NOW }),
  ]

  it('主行（按钮 + tips + notice）不含禁用词、状态码、错误码、英文技术词、URL 全长', () => {
    for (const v of views) {
      const main = remotePreviewMainText(v)
      expect(remotePreviewHasBannedWord(main), main).toBe(false)
    }
    expect(remotePreviewHasBannedWord('服务器返回 413')).toBe(true)
    expect(remotePreviewHasBannedWord('invalid_query')).toBe(true)
    expect(remotePreviewHasBannedWord('读取 staticDir 失败')).toBe(true)
  })

  it('ready 首句写结果：remote 手机可看 / local 仅本机可见', () => {
    for (const v of views.filter((v) => v.state === 'ready')) {
      if (v.tone === 'ok') expect(v.tips.startsWith('手机可看')).toBe(true)
      else expect(v.tips.startsWith('仅本机可见')).toBe(true)
    }
    expect(views.find((v) => v.state === 'idle')!.tips.startsWith('手机可看')).toBe(true)
  })

  it('五档色只做边框 + 底色；文字一律 --af-text（灰态 --af-text-2）', () => {
    for (const tone of ['default', 'busy', 'ok', 'warn', 'danger', 'muted'] as const) {
      const c = remotePreviewToneColor(tone)
      expect(c.color === 'var(--af-text)' || c.color === 'var(--af-text-2)').toBe(true)
      expect(c.border).toMatch(/^var\(--af-/)
    }
  })

  it('building 子阶段 / 上传比例 / 3s 慢提示 / waiting 第 N 位', () => {
    const build = remotePreviewView(rec('building', { phase: 'serve', since: NOW - 4000 }), { now: NOW })
    expect(build.tips).toBe('起服务 · 4s · 比平时慢')
    expect(build.button).toBe('构建中…')
    const up = remotePreviewView(rec('uploading', { sent: 1024 * 1024, total: 2 * 1024 * 1024, since: NOW }), { now: NOW })
    expect(up.tips).toBe('1.0 / 2.0 MB')
    expect(up.progress).toBeCloseTo(0.5)
    expect(remotePreviewView(rec('waiting', { queuePosition: 2 }), { now: NOW }).tips).toContain('第 2 位')
    expect(remotePreviewView(rec('waiting'), { now: NOW }).tips).not.toContain('仅本机可见')
    const slowUp = remotePreviewView(rec('uploading', { sent: 1, total: 10, progressAt: NOW - 4000, since: NOW - 4000 }), { now: NOW })
    expect(slowUp.tips).toContain('比平时慢')
  })

  it('limited 不可点（aria-disabled）+ 倒计时；expired 默认色可点', () => {
    const limited = remotePreviewView(rec('limited', { retryAt: NOW + 65_000 }), { now: NOW })
    expect(limited.disabled).toBe(true)
    expect(limited.button).toBe('稍后再试')
    expect(limited.tips).toBe('01:05 后自动重试')
    expect(limited.tone).toBe('muted')
    const expired = remotePreviewView(rec('expired'), { now: NOW })
    expect(expired.disabled).toBe(false)
    expect(expired.tone).toBe('default')
    expect(expired.button).toBe('重新上传')
  })

  it('复制链接只在 ready(remote) 出现（附属文本链）', () => {
    expect(remotePreviewView(rec('ready', { readyMode: 'remote', expiresAt: NOW + HOUR }), { now: NOW }).copyLink).toBe(true)
    for (const v of views) {
      if (v.state !== 'ready' || v.tone !== 'ok') expect(v.copyLink).toBe(false)
    }
  })

  it('过期时间三档 + 绝对时间；字节 / 倒计时格式', () => {
    expect(remotePreviewExpiry(NOW + 24 * HOUR, NOW).phrase).toBe('24 小时后过期')
    expect(remotePreviewExpiry(NOW + 5 * HOUR, NOW).phrase).toBe('5 小时后过期')
    expect(remotePreviewExpiry(NOW + 29 * MIN, NOW).phrase).toBe('29 分钟后过期')
    expect(remotePreviewExpiry(NOW + 5 * HOUR, NOW).clock).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(remotePreviewMB(2.3 * 1024 * 1024)).toBe('2.3')
    expect(remotePreviewCountdown(65_000)).toBe('01:05')
    expect(remotePreviewCountdown(3 * HOUR)).toBe('180 分钟后')
  })

  it('base path 只在 accountId 非空时生成', () => {
    expect(remotePreviewBasePath('acc', 'tkt', 'site')).toBe('/sync/preview/acc/tkt/site')
    expect(remotePreviewBasePath(null, 'tkt', 'site')).toBeUndefined()
    expect(remotePreviewBasePath('', 'tkt', 'site')).toBeUndefined()
  })
})

describe('代码审查 r1 修复（M1 过期残留 / M2 重新配对 / M3 cleaned 范围 / L2 错误首行）', () => {
  it('M1：expired 重传落到 200 degrade(storage) → 无旧 expiresAt，不判 expire，10 分钟后照常自动重试', () => {
    const old = rec('expired', { expiresAt: NOW - HOUR, url: 'https://x/old', runId: 'run-old' })
    const started = remotePreviewStart(old, { now: NOW, hasArtifact: true })
    expect(started.action).toBe('upload')
    expect(started.record.expiresAt).toBeUndefined()
    expect(started.record.url).toBeUndefined()
    expect(started.record.runId).toBeUndefined()
    const degraded = remotePreviewOnResponse(started.record, { now: NOW, status: 200, body: { degrade: true, reason: 'storage', used: 20, quota: 20 } })
    expect(degraded).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'storage' })
    expect(degraded.expiresAt).toBeUndefined()
    expect(remotePreviewIsDue(degraded, NOW + 1000)).toBeUndefined()
    expect(remotePreviewIsDue(degraded, NOW + REMOTE_PREVIEW_RETRY_DELAY_MS)).toBe('retry')
  })

  it('M1：expired 重传落到 413 → ready(local, too_large)，无旧 expiresAt；点 expire 也不把它改回 expired', () => {
    const started = remotePreviewStart(rec('expired', { expiresAt: NOW - HOUR }), { now: NOW, hasArtifact: true })
    const next = remotePreviewOnResponse(started.record, { now: NOW, status: 413, body: { error: 'too_large', max: 10 } })
    expect(next).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'too_large', max: 10 })
    expect(next.expiresAt).toBeUndefined()
    expect(remotePreviewIsDue(next, NOW)).toBeUndefined()
    expect(remotePreviewOnExpire(next, NOW).state).toBe('ready')
  })

  it('M1：expired 重传 → build → D14 incompatible / waiting 也不带旧 expiresAt', () => {
    const started = remotePreviewStart(rec('expired', { expiresAt: NOW - HOUR }), { now: NOW, hasArtifact: false })
    const incompatible = remotePreviewOnBuildOk(started.record, { now: NOW, incompatible: true, envWaiting: false })
    expect(incompatible).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'incompatible' })
    expect(incompatible.expiresAt).toBeUndefined()
    expect(remotePreviewIsDue(incompatible, NOW)).toBeUndefined()
    const waiting = remotePreviewOnBuildOk(rec('building', { expiresAt: NOW - HOUR }), { now: NOW, incompatible: true, envWaiting: true })
    expect(waiting).toMatchObject({ state: 'waiting', waitingFor: 'incompatible' })
    expect(waiting.expiresAt).toBeUndefined()
  })

  it('M1：ready(local) 即使残留 expiresAt 也不判 expire；remotePreviewOnExpire 只认 ready(remote)', () => {
    const stale = rec('ready', { readyMode: 'local', readyReason: 'storage', expiresAt: NOW - 1 })
    expect(remotePreviewIsDue(stale, NOW)).toBeUndefined()
    expect(remotePreviewOnExpire(stale, NOW).state).toBe('ready')
  })

  it('M2：paired=true 时残留 unpaired 记录按 idle 渲染（可点生成预览）；未确认配对仍显示 unpaired', () => {
    const paired = remotePreviewView(rec('unpaired'), { now: NOW, paired: true })
    expect(paired.state).toBe('idle')
    expect(paired.button).toBe('生成预览')
    expect(remotePreviewView(rec('unpaired'), { now: NOW }).state).toBe('unpaired')
  })

  it('M3：cleaned 只从 ready 转 expired，在途 uploading / deploying 不被吞掉', () => {
    expect(remotePreviewOnCleaned(rec('uploading'), NOW).state).toBe('uploading')
    expect(remotePreviewOnCleaned(rec('deploying'), NOW).state).toBe('deploying')
    expect(remotePreviewOnCleaned(rec('building'), NOW).state).toBe('building')
    expect(remotePreviewOnCleaned(rec('ready', { readyMode: 'remote' }), NOW).state).toBe('expired')
  })

  it('L5：uploading 复扫 D14 不通过 → ready(local, incompatible)', () => {
    const next = remotePreviewOnUploadIncompatible(rec('uploading', { expiresAt: NOW - HOUR }), NOW)
    expect(next).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'incompatible' })
    expect(next.expiresAt).toBeUndefined()
  })

  it('L2：failed(build) 首行 ≤40 字，剥掉 URL / 状态码，主行仍无禁用词', () => {
    const raw = 'npm ERR! 404 Not Found - GET https://registry.npmjs.org/@scope/pkg - Not found ' + 'x'.repeat(120)
    const view = remotePreviewView(remotePreviewOnBuildFail(rec('building'), NOW, raw), { now: NOW })
    expect(view.tips.startsWith('构建失败 · ')).toBe(true)
    expect(view.tips.includes('http')).toBe(false)
    expect(view.tips).not.toContain('404')
    expect(view.tips.length).toBeLessThanOrEqual('构建失败 · '.length + 40)
    expect(remotePreviewHasBannedWord(remotePreviewMainText(view))).toBe(false)
  })

  it('中-1：200 的 url 只认 http(s)——javascript: / file: / data: → failed(server)，不落盘 url', () => {
    for (const bad of ['javascript:alert(document.domain)', 'file:///etc/passwd', 'data:text/html,<script>1</script>', 'not a url']) {
      const next = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 200, body: ok200({ url: bad }) })
      expect(next).toMatchObject({ state: 'failed', failedReason: 'server' })
      expect(next.url).toBeUndefined()
    }
    const http = remotePreviewOnResponse(rec('deploying'), { now: NOW, status: 200, body: ok200({ url: 'http://127.0.0.1:9/preview' }) })
    expect(http).toMatchObject({ state: 'ready', readyMode: 'remote', url: 'http://127.0.0.1:9/preview' })
  })

  it('中-1：normalizeRemotePreview 丢弃非 http(s) 的 url，保留 https 链接', () => {
    expect(normalizeRemotePreview({ state: 'ready', readyMode: 'remote', url: 'javascript:alert(1)' })?.url).toBeUndefined()
    expect(normalizeRemotePreview({ state: 'ready', readyMode: 'remote', url: 'file:///etc/passwd' })?.url).toBeUndefined()
    expect(normalizeRemotePreview({ state: 'ready', readyMode: 'remote', url: 'https://alflow.cn/x' })?.url).toBe('https://alflow.cn/x')
  })
})

