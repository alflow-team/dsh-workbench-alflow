// #150 S2：远程预览控件 UI（单控件 / 色阶 / a11y / 附属文本链）。
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { RemotePreviewRecord, Ticket } from '../src/domain/types'
import { envTemplateHasStaticDir } from '../src/domain/remote-preview'
import { RemotePreviewControl } from '../client/remote-preview'
import { TicketEnvSection } from '../client/env'

const NOW = 1_800_000_000_000
const HOUR = 60 * 60_000

function html(rec: RemotePreviewRecord | undefined, paired = true): string {
  const ticket = { id: 't1', number: 153, remotePreview: rec } as unknown as Ticket
  return renderToStaticMarkup(
    createElement(RemotePreviewControl, { ticket, paired, onChanged: async () => undefined, nowProvider: () => NOW }),
  )
}

const readyRemote: RemotePreviewRecord = {
  state: 'ready', readyMode: 'remote', expiresAt: NOW + 24 * HOUR,
  url: 'https://alflow.cn/sync/preview/acc/t1/site/', runId: 'run-1', sizeBytes: 123456,
}

describe('RemotePreviewControl 渲染', () => {
  it('idle → 生成预览，主行一句 tips（首句写结果）', () => {
    const out = html({ state: 'idle' })
    expect(out).toContain('data-state="idle"')
    expect(out).toContain('生成预览')
    expect(out).toContain('手机可看 · 构建并上传，24 小时内有效')
    expect(out).toContain('role="status"')
    expect(out).toContain('aria-live="polite"')
  })

  it('状态变更后 10s 内 tips 高亮，过 10s 去掉（PRD §5.2）', () => {
    expect(html({ state: 'idle', changedAt: NOW - 5000 })).toContain('data-highlight="true"')
    expect(html({ state: 'idle', changedAt: NOW - 10_000 })).not.toContain('data-highlight="true"')
  })

  it('building 进度态：aria-busy + aria-disabled（不是 disabled），有秒数', () => {
    const out = html({ state: 'building', phase: 'build', since: NOW - 2000 })
    expect(out).toContain('aria-busy="true"')
    expect(out).toContain('aria-disabled="true"')
    expect(out).not.toContain('disabled=""')
    expect(out).toContain('构建中…')
    expect(out).toContain('构建 · 2s')
    expect(out).toContain('data-tone="busy"')
  })

  it('uploading：按钮底 2px 比例进度条 + 字节比例', () => {
    const out = html({ state: 'uploading', sent: 1024 * 1024, total: 2 * 1024 * 1024, since: NOW })
    expect(out).toContain('上传中…')
    expect(out).toContain('1.0 / 2.0 MB')
    expect(out).toContain('width:50%')
    expect(out).toContain('height:2px')
  })

  it('limited：aria-disabled 不可点 + 倒计时', () => {
    const out = html({ state: 'limited', retryAt: NOW + 65_000 })
    expect(out).toContain('aria-disabled="true"')
    expect(out).toContain('稍后再试')
    expect(out).toContain('01:05 后自动重试')
    expect(out).toContain('data-tone="muted"')
  })

  it('ready(remote)：打开预览 + 复制链接（唯一附属文本链）+ hover 详情含 URL / runId', () => {
    const out = html(readyRemote)
    expect(out).toContain('打开预览')
    expect(out).toContain('手机可看 · 24 小时后过期')
    expect(out).toContain('data-testid="remote-preview-copy"')
    expect(out).toContain('复制链接')
    expect(out).toContain('https://alflow.cn/sync/preview/acc/t1/site/')
    expect(out).toContain('run-1')
    expect(out).toContain('data-tone="ok"')
    expect((out.match(/<button/g) ?? []).length).toBe(2)
  })

  it('中-1：非 http(s) 的 url 不渲染复制链接（客户端守卫）', () => {
    const out = html({ ...readyRemote, url: 'javascript:alert(1)' })
    expect(out).not.toContain('data-testid="remote-preview-copy"')
  })

  it('ready(local)：黄 + 仅本机可见；不出现复制链接', () => {
    for (const readyReason of ['storage', 'incompatible', 'too_large'] as const) {
      const out = html({ state: 'ready', readyMode: 'local', readyReason, sizeBytes: 12.4 * 1024 * 1024, max: 10 * 1024 * 1024 })
      expect(out).toContain('data-tone="warn"')
      expect(out).toContain('仅本机可见')
      expect(out).not.toContain('remote-preview-copy')
      expect((out.match(/<button/g) ?? []).length).toBe(1)
    }
  })

  it('notice 胶囊（10s 后由 UI 移除）；不顶掉主行 tips', () => {
    const out = html({ ...readyRemote, notice: { count: 2, tickets: [{ ticketId: 'a', number: 12 }, { ticketId: 'b', number: 15 }] } })
    expect(out).toContain('remote-preview-notice')
    expect(out).toContain('已自动清理 2 个旧预览（#12、#15）')
    expect(out).toContain('手机可看 · 24 小时后过期')
  })

  it('色阶五档：文字永远 --af-text；语义色只在边框底色', () => {
    for (const rec of [
      { state: 'idle' } as RemotePreviewRecord,
      { state: 'building', since: NOW } as RemotePreviewRecord,
      readyRemote,
      { state: 'ready', readyMode: 'local', readyReason: 'incompatible' } as RemotePreviewRecord,
      { state: 'failed', failedReason: 'server' } as RemotePreviewRecord,
      { state: 'limited', retryAt: NOW + 1000 } as RemotePreviewRecord,
    ]) {
      const out = html(rec)
      expect(/color:var\(--af-text(?:-2)?\)/.test(out)).toBe(true)
      expect(out).not.toContain('color:var(--af-ok')
      expect(out).not.toContain('color:var(--af-warn')
    }
  })

  it('unpaired（paired=false）：登录后可用，而非记录里的 ready', () => {
    const out = html(readyRemote, false)
    expect(out).toContain('data-state="unpaired"')
    expect(out).toContain('登录后可用')
    expect(out).toContain('先在「多设备共享」登录账号')
  })

  it('failed(build) 的 error 只取首行 / 截断；invalid_query 用口语，不出错误码', () => {
    const build = html({ state: 'failed', failedReason: 'build', error: '第一行错误\n第二行堆栈' })
    expect(build).toContain('构建失败 · 第一行错误')
    expect(build).not.toContain('第二行')
    const invalid = html({ state: 'failed', failedReason: 'invalid_query' })
    expect(invalid).toContain('服务器没认出这个站点名')
    expect(invalid).not.toContain('invalid_query')
  })
})

describe('AC-15：没有 staticDir 时不渲染远程预览节点', () => {
  it('envTemplateHasStaticDir 只在 service 声明 staticDir 时 true', () => {
    expect(envTemplateHasStaticDir(undefined)).toBe(false)
    expect(envTemplateHasStaticDir({ services: [{ name: 'web', start: 'x' }] })).toBe(false)
    expect(envTemplateHasStaticDir({ services: [{ name: 'site', start: 'x', staticDir: 'site/out' }] })).toBe(true)
  })

  it('TicketEnvSection 无 staticDir 时不出现 remote-preview 节点', () => {
    const ticket = { id: 't1', number: 1, title: 'x', description: '', status: 'executing', workflowSteps: [], workflowEdges: [], createdAt: 1, updatedAt: 1 } as unknown as Ticket
    const out = renderToStaticMarkup(
      createElement(TicketEnvSection, {
        ticket,
        project: { id: 'p1', name: 'p', envTemplate: { services: [{ name: 'web', start: 'x' }] } } as never,
        onChanged: async () => undefined,
      }),
    )
    expect(out).not.toContain('remote-preview')
  })
})
