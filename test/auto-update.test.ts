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
  DEFAULT_RESTART_WAIT_TIMEOUT_MS,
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

async function candidate(
  version: string,
  marker: string,
  dependencies?: Record<string, string>,
): Promise<string> {
  const base = await temp('alflow-auto-candidate-')
  const packageDir = join(base, 'package')
  await put(join(packageDir, 'package.json'), JSON.stringify({
    name: 'dsh-workbench-alflow',
    version,
    ...(dependencies ? { dependencies } : {}),
  }))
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
      // 开源版只认 oss 字段：同一份清单里也提供 oss（值和顶层一致）。
      ;(feed as unknown as Record<string, unknown>).oss = {
        tgzUrl: `packages/oss/dsh-workbench-alflow-${input.version}.tgz`,
        sha256: input.sha256 ?? '0'.repeat(64),
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(feed))
      return
    }
    if (request.url === '/workbench/packages/dsh-workbench-alflow.tgz' || request.url === `/workbench/packages/oss/dsh-workbench-alflow-${input.version}.tgz`) {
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
    const now = 10_000
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'active', kind: 'main', checkpoint: { turnOpen: true } } } }, now)).toBe(true)
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'active', kind: 'child', checkpoint: { turnOpen: false } } } }, now)).toBe(true)
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'recovering' } } })).toBe(true)
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'completed' }, b: { phase: 'interrupted' } } })).toBe(false)
    // 旧版本遗留的空闲 active（已 turn/end）不能把自动更新永久卡住。
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'active', kind: 'main', checkpoint: { turnOpen: false }, owner: { leaseUntil: now + 30_000 } } } }, now)).toBe(false)
    // 没有 checkpoint 的历史记录只认仍有效的 owner 租约。
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'active', owner: { leaseUntil: now + 1 } } } }, now)).toBe(true)
    expect(hasActiveRuntimeWork({ runs: { a: { phase: 'active', owner: { leaseUntil: now - 1 } } } }, now)).toBe(false)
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
    await hotUpdates.markApplied('1.1.0', { now: () => 160, runningVersion: '1.1.0' })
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

  it('#133 磁盘已安装高于运行版本：提示明确 X/Y，且不再确认或重复下载', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new')
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const staged = await hotUpdates.stage({ tgzPath, runningVersion: '1.0.0', now: () => 100 })
    await writeFile(hotUpdates.currentPath, JSON.stringify({ ...staged, state: 'installed', updatedAt: 100 }, null, 2))
    let fetched = 0
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.0.0',
      fetch: (async () => {
        fetched += 1
        throw new Error('不应触发检查 / 下载')
      }) as unknown as typeof fetch,
      initialDelayMs: 60_000,
      tickIntervalMs: 10,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.start()
    expect(auto.status()).toMatchObject({
      phase: 'error',
      version: '1.1.0',
      restartRequired: true,
      error: '已安装 1.1.0，但 DSH 仍在运行 1.0.0，请完整退出并重新打开 DSH。',
    })
    const before = auto.status()
    expect(await auto.confirmUpdate()).toEqual(before)
    expect(await auto.checkNow({ force: true })).toEqual(before)
    expect(fetched).toBe(0)
    expect((await hotUpdates.current())?.state).toBe('installed')
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
  })

  it('#133 waiting 超时先把暂存包安装到磁盘，再置 restartRequired error（一次重启生效）', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new')
    const tgz = await readFile(tgzPath)
    const feedUrl = await feedServer({ version: '1.1.0', tgz, sha256: await sha256File(tgzPath) })
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const blocking = ['#133 发版事故修复 · dev-backend', '#134 另一张票 · tester']
    const timeouts: Array<{ version: string; waitedMs: number; blockingTasks: string[] }> = []
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.0.0',
      feedUrl,
      hasActiveWork: () => true,
      describeActiveWork: async () => blocking,
      waitTimeoutMs: 120,
      onRestartTimeout: async (info) => {
        timeouts.push(info)
      },
      initialDelayMs: 60_000,
      tickIntervalMs: 10,
      checkIntervalMs: 60_000,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.start()
    await auto.checkNow({ force: true })
    await auto.confirmUpdate()
    const waiting = await auto.chooseRestart('when_idle')
    expect(waiting).toMatchObject({
      phase: 'waiting',
      version: '1.1.0',
      waitingReason: 'active_tasks',
      blockingTasks: blocking,
    })
    expect(waiting.waitingTimeoutAt! - waiting.waitingSince!).toBe(120)
    await waitFor(() => auto.status().phase === 'error', 2_000)
    const failed = auto.status()
    expect(failed).toMatchObject({
      phase: 'error',
      version: '1.1.0',
      restartRequired: true,
      blockingTasks: blocking,
    })
    expect(failed.error).toContain('已安装到磁盘')
    expect(failed.error).toContain('等待任务空闲超过')
    expect(failed.error).toContain('#133 发版事故修复 · dev-backend')
    expect(failed.error).not.toContain('结束运行中的任务后重试自动更新')
    expect(timeouts).toHaveLength(1)
    expect(timeouts[0]).toMatchObject({ version: '1.1.0', blockingTasks: blocking })
    expect(timeouts[0]!.waitedMs).toBeGreaterThanOrEqual(120)
    // #133 B1：超时后包已写盘（current.json=installed、文件为新版本），客户端「已安装 ·
    // 请完整退出并重开 DSH」与事实一致，一次完整重启即可生效。
    expect((await hotUpdates.current())?.state).toBe('installed')
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('new')
    // 超时后不再下载 / 确认，状态原地保持。
    const before = auto.status()
    expect(await auto.confirmUpdate()).toEqual(before)
    expect(await auto.checkNow({ force: true })).toEqual(before)
    // 「重试自动重启」此时只需触发原生重启桥，不会再要求先安装。
    expect(auto.retryRestart()).toMatchObject({ phase: 'restarting', version: '1.1.0' })
  })

  it('#133 waiting 超时安装失败时保留 staged、置普通可重试 error（不显示「已安装」）', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new', { 'left-pad': '1.3.0' })
    const tgz = await readFile(tgzPath)
    const feedUrl = await feedServer({ version: '1.1.0', tgz, sha256: await sha256File(tgzPath) })
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const timeouts: unknown[] = []
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.0.0',
      feedUrl,
      hasActiveWork: () => true,
      describeActiveWork: async () => ['#133 发版事故修复 · dev-backend'],
      waitTimeoutMs: 80,
      onRestartTimeout: async (info) => {
        timeouts.push(info)
      },
      initialDelayMs: 60_000,
      tickIntervalMs: 10,
      checkIntervalMs: 60_000,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.start()
    await auto.checkNow({ force: true })
    await auto.confirmUpdate()
    await auto.chooseRestart('when_idle')
    await waitFor(() => auto.status().phase === 'error', 2_000)
    const failed = auto.status()
    expect(failed).toMatchObject({ phase: 'error', version: '1.1.0' })
    // 不带 restartRequired：客户端显示「未完成 · 请重试」（confirmUpdate 可重试），
    // 不会误报「已安装」让用户点一个不安装的 retry-restart。
    expect(failed.restartRequired).toBeUndefined()
    expect(failed.error).toContain('依赖')
    expect(failed.blockingTasks).toEqual(['#133 发版事故修复 · dev-backend'])
    // 安装失败没有写盘：仍是旧版本、暂存包保留，可再次确认更新。
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    expect((await hotUpdates.current())?.state).toBe('staged')
    expect(timeouts).toHaveLength(0)
    expect(auto.retryRestart()).toMatchObject({ phase: 'error' })
    // 普通 error 不挡重试入口。
    expect((await auto.confirmUpdate()).phase).not.toBe('error')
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
