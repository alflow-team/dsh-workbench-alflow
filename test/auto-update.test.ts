import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AutoUpdateManager,
  bootHotUpdates,
  hasActiveRuntimeWork,
  normalizeAutoUpdateStatus,
  parseFeed,
  type AutoUpdateStatus,
  type WorkbenchUpdateFeed,
} from '../src/runtime/auto-update'
import { HotUpdateManager, sha256File, type HotUpdateNotice } from '../src/runtime/hot-update'

const execFileAsync = promisify(execFile)
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
}

async function fixture(version: string, marker: string): Promise<{ root: string; packageRoot: string }> {
  const root = await temp(`alflow-auto-${version}-`)
  const packageRoot = join(root, 'installed')
  await put(join(packageRoot, 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version }))
  await put(join(packageRoot, 'dsh/server.js'), `export const marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'lib/client.js'), `window.marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'roles/default.json'), '{"marker":"old"}\n')
  await put(join(packageRoot, 'templates/software-dev.json'), '{"marker":"old"}\n')
  return { root, packageRoot }
}

async function candidate(version: string, marker: string): Promise<string> {
  const base = await temp('alflow-auto-candidate-')
  const packageDir = join(base, 'package')
  await put(join(packageDir, 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version }))
  await put(join(packageDir, 'dsh/server.js'), `export const marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageDir, 'lib/client.js'), `window.marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageDir, 'roles/default.json'), '{"marker":"new"}\n')
  await put(join(packageDir, 'templates/software-dev.json'), '{"marker":"new"}\n')
  const tgz = join(base, `dsh-workbench-alflow-${version}.tgz`)
  await execFileAsync('tar', ['-czf', tgz, '-C', base, 'package'])
  return tgz
}

async function feedServer(input: {
  version: string
  tgz: Buffer
  sha256?: string
  notes?: string
  summary?: string
  changes?: string[]
}): Promise<string> {
  const server: Server = createServer((request, response) => {
    if (request.url === '/workbench/update.json') {
      const feed: WorkbenchUpdateFeed = {
        packageName: 'dsh-workbench-alflow',
        version: input.version,
        tgzUrl: 'packages/dsh-workbench-alflow.tgz',
        sha256: input.sha256 ?? '0'.repeat(64),
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.changes ? { changes: input.changes } : {}),
        ...(input.notes ? { notes: input.notes } : {}),
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(feed))
      return
    }
    if (request.url === '/workbench/packages/dsh-workbench-alflow.tgz') {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(input.tgz.length),
      })
      response.end(input.tgz)
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())))
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}/workbench/update.json`
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待自动更新状态超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('AutoUpdateManager', () => {
  it('宿主启动竞态：durable runtime 里 active / recovering 的 Run 也会阻止更新重启', () => {
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'active' } } })).toBe(true)
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'recovering' } } })).toBe(true)
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'completed' }, b: { phase: 'interrupted' } } })).toBe(false)
  })





  it('does nothing when the feed is not newer than the running version', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.0.0', 'same')
    const feedUrl = await feedServer({ version: '1.0.0', tgz: await readFile(tgzPath), sha256: await sha256File(tgzPath) })
    const auto = new AutoUpdateManager({
      hotUpdates: new HotUpdateManager(root, packageRoot),
      currentVersion: '1.0.0',
      feedUrl,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.checkNow({ force: true })
    expect(auto.status().phase).toBe('idle')
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
  })

  it('reports the freshly installed version after restart, marks it applied, then returns to idle', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new')
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const staged = await hotUpdates.stage({ tgzPath })
    await hotUpdates.installForRestart(staged)
    expect((await hotUpdates.current())?.state).toBe('installed')
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.1.0',
      hasActiveWork: () => false,
      initialDelayMs: 60_000,
      tickIntervalMs: 10,
      updatedDisplayMs: 20,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.start()
    expect(auto.status()).toMatchObject({ phase: 'updated', version: '1.1.0' })
    expect((await hotUpdates.current())?.state).toBe('applied')
    await waitFor(() => auto.status().phase === 'idle')
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(auto.status().phase).toBe('idle')
  })

  it('当前已运行目标版本时，applied 记录和 process-lifetime 时间戳都不会把状态改回 restarting', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new')
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const staged = await hotUpdates.stage({ tgzPath, now: () => 100 })
    await hotUpdates.installForRestart(staged, { now: () => 150 })
    await hotUpdates.markApplied('1.1.0', { now: () => 160 })
    let now = 200

    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.1.0',
      now: () => now,
      initialDelayMs: 60_000,
      tickIntervalMs: 10,
      updatedDisplayMs: 20,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.start()
    expect(auto.status()).toMatchObject({
      phase: 'updated',
      version: '1.1.0',
    })
    expect(auto.status().restartRequestId).toBeUndefined()
    now = 221
    await waitFor(() => auto.status().phase === 'idle')
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(auto.status().phase).toBe('idle')
  })

  it('宿主状态统一收口：已运行目标版本后，不再保留重启请求、错误或重启按钮所需字段', () => {
    const malformed: AutoUpdateStatus = {
      phase: 'restarting',
      currentVersion: '1.36.27',
      version: '1.36.27',
      summary: '稳定性修复',
      changes: ['修复重启'],
      restartRequestId: 'old-request',
      restartRequired: true,
      error: '旧错误',
      updatedAt: 100,
    }
    expect(normalizeAutoUpdateStatus(malformed)).toEqual({
      phase: 'updated',
      currentVersion: '1.36.27',
      version: '1.36.27',
      summary: '稳定性修复',
      changes: ['修复重启'],
      updatedAt: 100,
    })
    expect(normalizeAutoUpdateStatus({
      ...malformed,
      phase: 'error',
    }).phase).toBe('updated')
  })








  it('完整版解析忽略 oss 字段：带 oss 与不带 oss 的解析结果完全一致', () => {
    const feedUrl = 'https://alflow.cn/sync/workbench/update.json'
    const base = {
      packageName: 'dsh-workbench-alflow',
      version: '1.36.33',
      tgzUrl: 'packages/dsh-workbench-alflow-1.36.33.tgz',
      sha256: 'A'.repeat(64),
      summary: '更新说明',
      changes: ['修复 A'],
    }
    const withoutOss = parseFeed(base, feedUrl)
    const withOss = parseFeed({
      ...base,
      oss: { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.36.33.tgz', sha256: 'b'.repeat(64) },
    }, feedUrl)
    expect(withOss).toEqual(withoutOss)
    expect(withOss.tgzUrl).toBe('https://alflow.cn/sync/workbench/packages/dsh-workbench-alflow-1.36.33.tgz')
    expect(JSON.stringify(withOss)).not.toContain('oss')
  })
})

describe('#41 宿主启动对账 bootHotUpdates', () => {
  it('AC-B1-6 自动更新开关关闭时，启动对账仍然执行并把遗留 staged 写盘；incident 提示需再重启', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const staged = await hotUpdates.stage({ tgzPath: await candidate('1.1.0', 'new'), now: () => 100 })
    expect(staged.state).toBe('staged')
    const autoUpdates = new AutoUpdateManager({ hotUpdates, currentVersion: '1.0.0', enabled: false })
    const notices: Array<HotUpdateNotice | undefined> = []
    let cleared = 0
    await bootHotUpdates({
      hotUpdates,
      autoUpdates,
      currentVersion: '1.0.0',
      onNotice: async (notice) => { notices.push(notice) },
      clearNotices: async () => { cleared++ },
      onIncident: async () => { throw new Error('不应触发') },
      log: () => undefined,
    })
    expect(await hotUpdates.current()).toMatchObject({ state: 'installed', version: '1.1.0' })
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('new')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ code: 'update_restart_again', actionRequired: true })
    expect(cleared).toBe(0)
    // 关闭自动更新：状态机不进入检查流程
    expect(autoUpdates.status().phase).toBe('idle')
  })

  it('对账没有未结问题（已重启到新版本）→ 关闭更新类 incident；对账抛错 → 转 incident，自动更新照常启动', async () => {
    const { root, packageRoot } = await fixture('1.1.0', 'new')
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    let started = 0
    const notices: HotUpdateNotice[] = []
    let cleared = 0
    const incidents: unknown[] = []
    await bootHotUpdates({
      hotUpdates,
      autoUpdates: { start: async () => { started++ } },
      currentVersion: '1.1.0',
      onNotice: async (notice) => { notices.push(notice) },
      clearNotices: async () => { cleared++ },
      onIncident: async (error) => { incidents.push(error) },
      log: () => undefined,
      warn: () => undefined,
    })
    expect(notices).toEqual([])
    expect(cleared).toBe(1)
    expect(started).toBe(1)

    await bootHotUpdates({
      hotUpdates: {
        reconcileOnStartup: async () => { throw new Error('EACCES') },
      },
      autoUpdates: { start: async () => { started++ } },
      currentVersion: '1.1.0',
      onNotice: async (notice) => { notices.push(notice) },
      clearNotices: async () => { cleared++ },
      onIncident: async (error) => { incidents.push(error) },
      log: () => undefined,
      warn: () => undefined,
    })
    expect(incidents).toHaveLength(1)
    expect(started).toBe(2)
  })
})
