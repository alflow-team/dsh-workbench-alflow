// #150 S2 AC-16 / D14：上传前兼容扫描。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  remotePreviewArtifactExists,
  remotePreviewCssRootRefs,
  remotePreviewHtmlRootRefs,
  scanRemotePreviewArtifacts,
} from '../src/domain/remote-preview-scan'

const BP = '/sync/preview/acc/tkt/site'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alflow-remote-scan-'))
  await writeFile(join(dir, 'index.html'), '<html><body><a href="./about.html">ok</a></body></html>')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('D14 兼容扫描', () => {
  it('干净产物 → ok（相对引用、外链、data: 都放行）', async () => {
    await writeFile(join(dir, 'about.html'), '<a href="./index.html">x</a><img src="data:image/png;base64,AAA">')
    const scan = await scanRemotePreviewArtifacts(dir, BP)
    expect(scan).toMatchObject({ ok: true, incompatible: false, hasIndex: true, files: 2 })
  })

  it('任意属性 href="/x" → incompatible', async () => {
    await writeFile(join(dir, 'index.html'), '<a href="/x">x</a>')
    const scan = await scanRemotePreviewArtifacts(dir, BP)
    expect(scan).toMatchObject({ ok: false, incompatible: true })
    expect(scan.reasons.join('\n')).toContain('/x')
  })

  it('srcset="/y 2x" / poster / content 也扫描', () => {
    expect(remotePreviewHtmlRootRefs('<img srcset="/y 2x">', BP)).toEqual(['/y'])
    expect(remotePreviewHtmlRootRefs('<video poster="/p.png"></video>', BP)).toEqual(['/p.png'])
    expect(remotePreviewHtmlRootRefs('<meta content="/c">', BP)).toEqual(['/c'])
  })

  it('CSS url(/…) 与内联 style / <style> → incompatible', () => {
    expect(remotePreviewCssRootRefs('body{background:url(/bg.png)}', BP)).toEqual(['/bg.png'])
    expect(remotePreviewCssRootRefs("body{background:url('/bg.png')}", BP)).toEqual(['/bg.png'])
    expect(remotePreviewHtmlRootRefs('<div style="background:url(/x.png)"></div>', BP)).toEqual(['/x.png'])
    expect(remotePreviewHtmlRootRefs('<style>a{background:url(/y.png)}</style>', BP)).toEqual(['/y.png'])
  })

  it('以 base path 或 /sync/ 开头 → 放行', () => {
    expect(remotePreviewHtmlRootRefs(`<link href="${BP}/style.css">`, BP)).toEqual([])
    expect(remotePreviewHtmlRootRefs('<script src="/sync/relay/a.js"></script>', BP)).toEqual([])
    expect(remotePreviewCssRootRefs(`body{background:url(${BP}/bg.png)}`, BP)).toEqual([])
  })

  it('没有 base path 时 /sync/ 仍放行，其他根绝对引用仍判不兼容', () => {
    expect(remotePreviewHtmlRootRefs('<script src="/sync/a.js"></script>', undefined)).toEqual([])
    expect(remotePreviewHtmlRootRefs('<script src="/a.js"></script>', undefined)).toEqual(['/a.js'])
  })

  it('顶层含 _runs/ → incompatible', async () => {
    await mkdir(join(dir, '_runs'))
    const scan = await scanRemotePreviewArtifacts(dir, BP)
    expect(scan.incompatible).toBe(true)
    expect(scan.reasons.join('\n')).toContain('_runs')
  })

  it('没有 index.html → hasIndex=false（不渲染控件）', async () => {
    await rm(join(dir, 'index.html'))
    expect(await remotePreviewArtifactExists(dir)).toBe(false)
    const scan = await scanRemotePreviewArtifacts(dir, BP)
    expect(scan).toMatchObject({ ok: false, incompatible: false, hasIndex: false })
  })

  it('CSS 文件里的 url(/…) 也扫描', async () => {
    await writeFile(join(dir, 'site.css'), 'x{background:url(/assets/a.png)}')
    const scan = await scanRemotePreviewArtifacts(dir, BP)
    expect(scan.incompatible).toBe(true)
    expect(scan.reasons.join('\n')).toContain('site.css')
  })

  it('L1：<script> 正文 / 注释不当作属性命中；协议相对 //cdn 放行；script 开标签 src 仍扫', () => {
    expect(remotePreviewHtmlRootRefs('<script>var BASE = "/assets"; if (a && "x=y") {}</script>', BP)).toEqual([])
    expect(remotePreviewHtmlRootRefs('<!-- <a href="/old">x</a> -->', BP)).toEqual([])
    expect(remotePreviewHtmlRootRefs('<link href="//cdn.example.com/x.css">', BP)).toEqual([])
    expect(remotePreviewCssRootRefs('a{background:url(//cdn.example.com/bg.png)}', BP)).toEqual([])
    expect(remotePreviewHtmlRootRefs('<script src="/a.js"></script>', BP)).toEqual(['/a.js'])
    expect(remotePreviewHtmlRootRefs('<img src="/real.png">', BP)).toEqual(['/real.png'])
  })
})
