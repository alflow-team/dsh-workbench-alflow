// #150 S2：流式 tar 上传（计数 Transform + http.request + 早到响应 abort）。
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import {
  listPreviewArtifactEntries,
  remotePreviewUploadUrl,
  uploadPreviewTar,
} from '../src/domain/remote-preview-upload'

const run = promisify(execFile)
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'alflow-remote-upload-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; server: ReturnType<typeof createServer> }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { port: (server.address() as AddressInfo).port, server }
}

describe('tar 清单（P-7）', () => {
  it('排除 symlink / hardlink / .DS_Store，留下普通文件并统计总量', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'index.html'), '<h1>hi</h1>')
    await writeFile(join(dir, 'a.txt'), 'abc')
    await writeFile(join(dir, '.DS_Store'), 'junk')
    await symlink(join(dir, 'index.html'), join(dir, 'link.html'))
    await writeFile(join(dir, 'h1.txt'), 'h')
    await link(join(dir, 'h1.txt'), join(dir, 'h2.txt'))
    const listing = await listPreviewArtifactEntries(dir)
    expect(listing.entries).toEqual(['a.txt', 'index.html'])
    expect(listing.totalBytes).toBe(3 + 11)
    expect(listing.skipped).toBe(4)
  })

  it('中-2：点文件 / 点目录不进清单（.well-known 与 .nojekyll 例外放行）', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'index.html'), '<h1>hi</h1>')
    await writeFile(join(dir, '.env'), 'SECRET=1')
    await writeFile(join(dir, '.nojekyll'), '')
    await mkdir(join(dir, '.well-known'))
    await writeFile(join(dir, '.well-known', 'security.txt'), 'x')
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main')
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(dir, 'node_modules', 'pkg', 'a.js'), 'x')
    await mkdir(join(dir, '.hidden'))
    await writeFile(join(dir, '.hidden', 'x.html'), 'x')
    const listing = await listPreviewArtifactEntries(dir)
    expect(listing.entries).toEqual(['.nojekyll', '.well-known/security.txt', 'index.html'])
    expect(listing.skipped).toBe(4)
  })
})

describe('uploadPreviewTar', () => {
  it('POST 到 upload URL：Bearer / query / tar body / 进度 / onBodySent 都对', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'index.html'), '<h1>hello</h1>')
    await writeFile(join(dir, 'assets.js'), 'console.log(1)'.repeat(100))
    let received = Buffer.alloc(0)
    let seenUrl = ''
    let seenAuth = ''
    let seenType = ''
    const { port } = await serve((req, res) => {
      seenUrl = req.url ?? ''
      seenAuth = String(req.headers.authorization ?? '')
      seenType = String(req.headers['content-type'] ?? '')
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        received = Buffer.concat(chunks)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ runId: 'r1', url: 'https://alflow.cn/sync/preview/a/t/site/', expiresAt: Date.now() + 86400000 }))
      })
    })
    const uploadUrl = remotePreviewUploadUrl(`http://127.0.0.1:${port}/sync`, { ticket: 'tkt', n: 153, site: 'site', commit: 'abcdef1234567' })
    expect(uploadUrl).toBe(`http://127.0.0.1:${port}/sync/api/preview/upload?ticket=tkt&n=153&site=site&commit=abcdef1234567`)
    const progress: number[] = []
    let bodySent = 0
    const result = await uploadPreviewTar({
      dir,
      uploadUrl,
      token: 'device-token-secret',
      onProgress: (sent) => progress.push(sent),
      onBodySent: () => { bodySent += 1 },
      timeoutMs: 20_000,
    })
    expect(result).toMatchObject({ status: 200, earlyResponse: false })
    expect(result.bodyText).toContain('runId')
    expect(seenAuth).toBe('Bearer device-token-secret')
    expect(seenType).toBe('application/x-tar')
    expect(seenUrl).toContain('ticket=tkt')
    expect(seenUrl).toContain('site=site')
    expect(seenUrl).toContain('commit=abcdef1234567')
    expect(progress.length).toBeGreaterThan(0)
    expect(bodySent).toBe(1)
    expect(result.bytesSent).toBe(received.length)
    expect(result.total).toBe(14 + 'console.log(1)'.repeat(100).length)
    const tarPath = join(dir, '..', 'uploaded.tar')
    await writeFile(tarPath, received)
    cleanups.push(() => rm(tarPath, { force: true }))
    const { stdout: listing } = await run('tar', ['-tf', tarPath])
    const names = listing.split('\n').filter(Boolean).sort()
    expect(names).toEqual(['assets.js', 'index.html'])
    const { stdout: verbose } = await run('tar', ['-tvf', tarPath])
    expect(verbose.split('\n').filter(Boolean).every((line) => line.startsWith('-'))).toBe(true)
  })

  it('响应早到（body 未发完）→ 以 response 事件为准 abort 写入，仍立即返回 413', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'index.html'), 'x')
    await writeFile(join(dir, 'big.bin'), Buffer.alloc(8 * 1024 * 1024, 1))
    let closed = false
    const { port } = await serve((req, res) => {
      req.on('close', () => { closed = true })
      req.resume()
      res.writeHead(413, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'too_large', max: 1024 }))
    })
    const uploadUrl = remotePreviewUploadUrl(`http://127.0.0.1:${port}/sync`, { ticket: 'tkt', n: 153, site: 'site', commit: 'abcdef1234567' })
    const started = Date.now()
    const result = await uploadPreviewTar({ dir, uploadUrl, token: 't', timeoutMs: 20_000 })
    expect(result.status).toBe(413)
    expect(result.earlyResponse).toBe(true)
    expect(result.bodyText).toContain('too_large')
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result.bytesSent).toBeLessThan(result.total)
  })

  it('连接失败 → networkError（不抛异常）', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'index.html'), 'x')
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    await new Promise<void>((resolve) => server.close(() => resolve()))
    const uploadUrl = remotePreviewUploadUrl(`http://127.0.0.1:${port}/sync`, { ticket: 'tkt', n: 153, site: 'site', commit: 'abcdef1234567' })
    const result = await uploadPreviewTar({ dir, uploadUrl, token: 't', timeoutMs: 10_000 })
    expect(result.networkError).toBe(true)
    expect(result.status).toBeUndefined()
  })
})
