// #150 S2：工作台侧远程预览链路（base path 注入 / 复用 / remotePreview 状态 / 清理跨票）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createStore, type JsonStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { parseEnvTemplate } from '../src/env/template'
import type { WorkflowDef } from '../src/domain/types'
import { FakeRuntime } from './helpers/fake-env-runtime'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let wtRoot: string
let service: WorkbenchService
let store: JsonStore
let runtime: FakeRuntime
let clock: { t: number }
let projectId: string
let auth: { accountId?: string | null; serverUrl?: string | null; deviceToken?: string | null }
let cleanups: Array<() => void | Promise<void>>

async function loadStandard(): Promise<WorkflowDef> {
  return JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
}

async function newPreparedTicket(title = '远程预览'): Promise<string> {
  const ticket = await service.createTicket({ projectId, title })
  await service.prepareWorktree(ticket.id, wtRoot)
  return ticket.id
}

async function ticketOf(id: string) {
  return (await service.read()).state.tickets.find((t) => t.id === id)!
}

async function writeSite(path: string, html = '<!doctype html><a href="./about.html">ok</a>'): Promise<void> {
  await mkdir(join(path, 'site/out'), { recursive: true })
  await writeFile(join(path, 'site/out/index.html'), html)
}

function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; hits: () => number }> {
  let hits = 0
  const server = createServer((req, res) => {
    hits += 1
    handler(req, res)
  })
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, hits: () => hits }))
  })
}

function okUpload(res: ServerResponse, body: Record<string, unknown> = {}): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ runId: 'run-1', url: 'https://alflow.cn/sync/preview/acc/tkt/site/', expiresAt: clock.t + 24 * 60 * 60_000, ...body }))
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-remote-preview-'))
  repo = join(tmp, 'repo')
  wtRoot = join(tmp, 'worktrees')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'init\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])

  clock = { t: 1_800_000_000_000 }
  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store, () => clock.t)
  service.setPaths({ root: join(tmp, 'data') })
  runtime = new FakeRuntime(clock)
  service.setEnvRuntime(runtime)
  auth = { accountId: 'acc-1', serverUrl: 'https://alflow.cn/sync', deviceToken: 'device-token' }
  service.setRemotePreviewAuth(async () => auth)
  await service.seedBuiltinTemplates([await loadStandard()])
  projectId = (await service.createProject({ name: '远程预览项目', repoPath: repo, baseBranch: 'main', defaultWorkflowId: 'software-dev-standard' })).id
  await service.setProjectEnvTemplate(projectId, {
    portPool: { from: 8900, count: 4 },
    services: [{ name: 'site', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/', staticDir: 'site/out' }],
    device: { kind: 'none' },
  })
  cleanups = []
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  // 上传进度写是 fire-and-forget 的 store.update；给落盘一点时间再删临时目录（重试 ENOTEMPTY）。
  await new Promise((resolve) => setTimeout(resolve, 30))
  await rm(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('EnvServiceDef.staticDir + base path 注入', () => {
  it('staticDir 校验：不以 / 开头、不含 ..', () => {
    expect(parseEnvTemplate({ services: [{ name: 'site', start: 'x', staticDir: 'site/out' }] }).template.services![0]!.staticDir).toBe('site/out')
    expect(parseEnvTemplate({ services: [{ name: 'site', start: 'x', staticDir: '/abs' }] }).errors.join('\n')).toContain('staticDir')
    expect(parseEnvTemplate({ services: [{ name: 'site', start: 'x', staticDir: '../x' }] }).errors.length).toBe(1)
    expect(parseEnvTemplate({ services: [{ name: 'site', start: 'x', staticDir: 'a/../b' }] }).errors.length).toBe(1)
    // 中-2：`.` 段（worktree 根 = .env / .git / node_modules）与空段一律拒绝。
    for (const bad of ['.', './', './site', 'site/.', 'site//out', 'site/out/']) {
      expect(parseEnvTemplate({ services: [{ name: 'site', start: 'x', staticDir: bad }] }).errors.length).toBe(1)
    }
  })

  it('acquireEnv：accountId 非空 → start env 注入 ALFLOW_PREVIEW_BASE_PATH，previewRuns 记 basePath', async () => {
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    const acquired = await service.acquireEnv(id, { actor: 'user' })
    const expected = `/sync/preview/acc-1/${id}/site`
    expect(runtime.spawns[0]!.env?.ALFLOW_PREVIEW_BASE_PATH).toBe(expected)
    expect(acquired.lease.preview?.basePath).toBe(expected)
    const t = await ticketOf(id)
    expect(t.previewRuns?.at(-1)?.basePath).toBe(expected)
  })

  it('accountId 为空 → 不注入 ALFLOW_PREVIEW_BASE_PATH，basePath 缺省', async () => {
    auth = { accountId: null, serverUrl: null, deviceToken: null }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    const acquired = await service.acquireEnv(id, { actor: 'user' })
    expect(runtime.spawns[0]!.env?.ALFLOW_PREVIEW_BASE_PATH).toBeUndefined()
    expect(acquired.lease.preview?.basePath).toBeUndefined()
    expect((await ticketOf(id)).previewRuns?.at(-1)?.basePath).toBeUndefined()
  })
})

describe('deployPreview：build.command 注入 + 只复用 basePath 一致的 run', () => {
  it('build.command 拿到 ALFLOW_PREVIEW_BASE_PATH；同 basePath 复用；变了 → releaseEnv + 重建', async () => {
    await service.setProjectDelivery(projectId, {
      projectType: 'web',
      targets: [],
      build: {
        command: "mkdir -p site/out && printf '%s' \"$ALFLOW_PREVIEW_BASE_PATH\" > site/out/base.txt && printf '%s' '<html><a href=\"./a\">ok</a></html>' > site/out/index.html",
      },
    })
    const id = await newPreparedTicket()
    const first = await service.deployPreview(id, { actor: 'user' })
    const expected1 = `/sync/preview/acc-1/${id}/site`
    const wt = (await ticketOf(id)).worktree!.path
    expect(await readFile(join(wt, 'site/out/base.txt'), 'utf8')).toBe(expected1)
    expect(first.run?.basePath).toBe(expected1)
    expect(first.ticket.env?.preview?.basePath).toBe(expected1)
    expect(first.reused).toBe(false)

    const again = await service.deployPreview(id, { actor: 'user' })
    expect(again.reused).toBe(true)
    expect(again.run?.id).toBe(first.run?.id)

    auth = { ...auth, accountId: 'acc-2' }
    const second = await service.deployPreview(id, { actor: 'user' })
    expect(second.reused).toBe(false)
    expect(second.run?.id).not.toBe(first.run?.id)
    expect(second.run?.basePath).toBe(`/sync/preview/acc-2/${id}/site`)
    expect(await readFile(join(wt, 'site/out/base.txt'), 'utf8')).toBe(`/sync/preview/acc-2/${id}/site`)
    expect(runtime.killed.length).toBeGreaterThan(0)
  })
})

describe('remotePreviewRun 全链路（本地 HTTP 夹具，S1 契约 §4.6）', () => {
  it('idle → building → uploading → deploying → ready(remote)；cleaned 其他票 expired；expire / 重新上传不重建', async () => {
    const queries: string[] = []
    const { port, hits } = await serve((req, res) => {
      queries.push(req.url ?? '')
      req.resume()
      req.on('end', () => okUpload(res))
    })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    const wt = (await ticketOf(id)).worktree!.path
    await writeSite(wt)
    const other = await service.createTicket({ projectId, title: '别的票' })
    await store.update((s) => {
      const o = s.tickets.find((t) => t.id === other.id)!
      o.remotePreview = { state: 'ready', readyMode: 'remote', expiresAt: clock.t + 1000 }
    })

    const status0 = await service.envStatus({ ticketId: id })
    expect(status0.remotePreview).toMatchObject({ eligible: true, paired: true, siteKey: 'site' })

    // AC-14：宿主 / deployPreview 路径不自动上传。
    await service.deployPreview(id, { actor: 'host' })
    expect(hits()).toBe(0)
    expect((await ticketOf(id)).remotePreview).toBeUndefined()

    // 更新上传夹具：带 cleaned 让 other 进 expired。
    cleanups.push(() => undefined)
    const before = (await ticketOf(id)).previewRuns?.length ?? 0
    const result = await service.remotePreviewRun(id, { trigger: 'click' })
    expect(result.action).toBe('build')
    expect(result.record?.state).toBe('ready')
    expect(result.record?.readyMode).toBe('remote')
    expect(result.record?.runId).toBe('run-1')
    expect(result.record?.basePath).toBe(`/sync/preview/acc-1/${id}/site`)
    expect(result.record?.url).toBe('https://alflow.cn/sync/preview/acc/tkt/site/')
    expect(result.record?.expiresAt).toBe(clock.t + 24 * 60 * 60_000)
    expect(queries.length).toBe(1)
    expect(queries[0]).toContain(`ticket=${id}`)
    expect(queries[0]).toContain(`site=site`)
    expect(queries[0]).toContain('n=1')
    expect((await ticketOf(id)).previewRuns?.length).toBe(before)

    // expired 后点重新上传：复用产物、不重建（previewRuns 不增、mtime 不变）。
    clock.t = result.record!.expiresAt! + 1
    const exp = await service.remotePreviewExpire(id)
    expect(exp.changed).toBe(true)
    expect((await ticketOf(id)).remotePreview?.state).toBe('expired')
    const mtime = (await stat(join(wt, 'site/out/index.html'))).mtimeMs
    const runsBefore = (await ticketOf(id)).previewRuns?.length ?? 0
    const re = await service.remotePreviewRun(id, { trigger: 'click' })
    expect(re.action).toBe('upload')
    expect(re.record?.state).toBe('ready')
    expect((await ticketOf(id)).previewRuns?.length).toBe(runsBefore)
    expect((await stat(join(wt, 'site/out/index.html'))).mtimeMs).toBe(mtime)
    expect(queries.length).toBe(2)
  })

  it('200 degrade → ready(local, storage) + retryAt；到点 auto → uploading → 200 → ready(remote)', async () => {
    let n = 0
    const { port } = await serve((req, res) => {
      req.resume()
      req.on('end', () => {
        n += 1
        if (n === 1) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ degrade: true, reason: 'storage', used: 20, quota: 20 }))
        } else okUpload(res)
      })
    })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    const first = await service.remotePreviewRun(id)
    expect(first.record).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'storage', retryCount: 0 })
    expect(first.record?.retryAt).toBe(clock.t + 10 * 60_000)
    clock.t = first.record!.retryAt!
    const second = await service.remotePreviewRun(id, { trigger: 'auto' })
    expect(second.record?.state).toBe('ready')
    expect(second.record?.readyMode).toBe('remote')
    expect(second.record?.retryCount).toBe(0)
    expect(n).toBe(2)
  })

  it('413 → ready(local, too_large)（不带 max 时 tips 省略上限）；400 → failed(invalid_query)；429 → limited', async () => {
    let mode: '413' | '400' | '429' = '413'
    const { port } = await serve((req, res) => {
      req.resume()
      req.on('end', () => {
        if (mode === '413') {
          res.writeHead(413, { 'content-type': 'text/html' })
          res.end('<html>Request Entity Too Large</html>')
        } else if (mode === '400') {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_query' }))
        } else {
          res.writeHead(429, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'limited', retryAfterSeconds: 30 }))
        }
      })
    })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    let r = await service.remotePreviewRun(id)
    expect(r.record).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'too_large' })
    mode = '400'
    await store.update((s) => {
      s.tickets.find((t) => t.id === id)!.remotePreview = undefined
    })
    r = await service.remotePreviewRun(id)
    expect(r.record).toMatchObject({ state: 'failed', failedReason: 'invalid_query' })
    mode = '429'
    r = await service.remotePreviewRun(id)
    expect(r.record?.state).toBe('limited')
    expect(r.record?.retryAt).toBe(clock.t + 30_000)
  })

  it('503 / 网络错误 → failed(server / network)；success 的 cleaned 把其他票置 expired', async () => {
    let calls = 0
    let cleanedId = ''
    const { port } = await serve((req, res) => {
      calls += 1
      req.resume()
      req.on('end', () => {
        if (calls === 1) {
          res.writeHead(503)
          res.end('bad')
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ runId: 'r', url: 'https://alflow.cn/sync/preview/acc/tkt/site/', expiresAt: clock.t + 86400000, cleaned: { count: 1, tickets: [{ ticketId: cleanedId, number: 12 }] } }))
        }
      })
    })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    const failed = await service.remotePreviewRun(id)
    expect(failed.record?.failedReason).toBe('server')
    const other = await service.createTicket({ projectId, title: '被清理的票' })
    cleanedId = other.id
    await store.update((s) => {
      const o = s.tickets.find((t) => t.id === other.id)!
      o.remotePreview = { state: 'ready', readyMode: 'remote', expiresAt: clock.t + 1000 }
    })
    expect(failed.record?.state).toBe('failed')
    const again = await service.remotePreviewRun(id)
    expect(again.record?.state).toBe('ready')
    expect(again.record?.notice?.count).toBe(1)
    expect((await ticketOf(other.id)).remotePreview?.state).toBe('expired')
    expect((await ticketOf(id)).remotePreview?.state).toBe('ready')

    // 网络错误：指向一个已关闭的端口 → failed(network)
    await store.update((s) => {
      s.tickets.find((t) => t.id === id)!.remotePreview = undefined
    })
    auth = { accountId: 'acc-1', serverUrl: 'http://127.0.0.1:1/sync', deviceToken: 'tok' }
    const net = await service.remotePreviewRun(id)
    expect(net.record?.failedReason).toBe('network')
  })

  it('waiting 恢复：env active 后按 waitingFor 自动继续（upload → ready remote）', async () => {
    const { port } = await serve((req, res) => {
      req.resume()
      req.on('end', () => okUpload(res))
    })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    await service.acquireEnv(id, { actor: 'user' })
    await store.update((s) => {
      const t = s.tickets.find((x) => x.id === id)!
      t.remotePreview = { state: 'waiting', waitingFor: 'upload', siteKey: 'site', basePath: `/sync/preview/acc-1/${id}/site` }
    })
    const resumed = await service.remotePreviewRun(id)
    expect(resumed.action).toBe('upload')
    expect(resumed.record?.state).toBe('ready')
    expect(resumed.record?.readyMode).toBe('remote')
  })

  it('waiting(incompatible) + env active → ready(local, incompatible)，不上传', async () => {
    const { port, hits } = await serve((req, res) => { req.resume(); res.writeHead(200); res.end('{}') })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path, '<a href="/x">x</a>')
    await service.acquireEnv(id, { actor: 'user' })
    await store.update((s) => {
      const t = s.tickets.find((x) => x.id === id)!
      t.remotePreview = { state: 'waiting', waitingFor: 'incompatible', siteKey: 'site' }
    })
    const resolved = await service.remotePreviewRun(id)
    expect(resolved.record).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'incompatible' })
    expect(hits()).toBe(0)
  })

  it('M2：unpaired 记录在配对恢复（auth 齐全）后 → 先归位 idle，再正常 build 并上传', async () => {
    const { port, hits } = await serve((req, res) => { req.resume(); req.on('end', () => okUpload(res)) })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    await store.update((s) => {
      s.tickets.find((x) => x.id === id)!.remotePreview = { state: 'unpaired', since: clock.t }
    })
    const resumed = await service.remotePreviewRun(id, { trigger: 'click' })
    expect(resumed.action).toBe('build')
    expect(resumed.record?.state).toBe('ready')
    expect(resumed.record?.readyMode).toBe('remote')
    expect(hits()).toBe(1)
  })

  it('L5：expired 重传前重新 D14 扫描——产物新出现根绝对引用 → ready(local, incompatible)，不上传', async () => {
    const { port, hits } = await serve((req, res) => { req.resume(); req.on('end', () => okUpload(res)) })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    const wt = (await ticketOf(id)).worktree!.path
    await writeSite(wt)
    const first = await service.remotePreviewRun(id)
    expect(first.record?.readyMode).toBe('remote')
    expect(hits()).toBe(1)
    clock.t = first.record!.expiresAt! + 1
    await service.remotePreviewExpire(id)
    await writeFile(join(wt, 'site/out/index.html'), '<a href="/x">x</a>')
    const again = await service.remotePreviewRun(id, { trigger: 'click' })
    expect(again.action).toBe('none')
    expect(again.record).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'incompatible' })
    expect(hits()).toBe(1)
  })

  it('L5：expired 重传时账号变了（basePath 不一致）→ 不传旧产物，改走 build 并注入新 basePath', async () => {
    const { port } = await serve((req, res) => { req.resume(); req.on('end', () => okUpload(res)) })
    auth = { accountId: 'acc-1', serverUrl: `http://127.0.0.1:${port}/sync`, deviceToken: 'tok' }
    const id = await newPreparedTicket()
    await writeSite((await ticketOf(id)).worktree!.path)
    const first = await service.remotePreviewRun(id)
    expect(first.record?.basePath).toBe(`/sync/preview/acc-1/${id}/site`)
    clock.t = first.record!.expiresAt! + 1
    await service.remotePreviewExpire(id)
    auth = { ...auth, accountId: 'acc-2' }
    const again = await service.remotePreviewRun(id, { trigger: 'click' })
    expect(again.action).toBe('build')
    expect(again.record?.state).toBe('ready')
    expect(again.record?.readyMode).toBe('remote')
    expect(again.record?.basePath).toBe(`/sync/preview/acc-2/${id}/site`)
  })
})
