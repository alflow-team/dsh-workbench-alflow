import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

// 强制开源版变体：私有仓库里 src/variant.ts 是 full，开源版 overlay 里是 oss。
// 同一份用例在两个仓库里都必须跑通。
vi.mock('../src/variant', () => ({ WORKBENCH_VARIANT: 'oss' }))

const { AutoUpdateManager } = await import('../src/runtime/auto-update')
const { HotUpdateManager, sha256File } = await import('../src/runtime/hot-update')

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
  const root = await temp(`alflow-oss-auto-${version}-`)
  const packageRoot = join(root, 'installed')
  await put(join(packageRoot, 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version }))
  await put(join(packageRoot, 'dsh/server.js'), `export const marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'lib/client.js'), `window.marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'roles/default.json'), '{"marker":"old"}\n')
  await put(join(packageRoot, 'templates/software-dev.json'), '{"marker":"old"}\n')
  return { root, packageRoot }
}

async function candidate(version: string, marker: string): Promise<string> {
  const base = await temp('alflow-oss-candidate-')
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
  manifests: unknown[]
  packages?: Record<string, Buffer>
}): Promise<{ feedUrl: string; requests: string[] }> {
  const requests: string[] = []
  let served = 0
  const server: Server = createServer((request, response) => {
    const url = request.url ?? ''
    requests.push(url)
    if (url === '/workbench/update.json') {
      const manifest = input.manifests[Math.min(served, input.manifests.length - 1)]
      served += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(manifest))
      return
    }
    const body = input.packages?.[url]
    if (body) {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) })
      response.end(body)
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())))
  const address = server.address() as AddressInfo
  return { feedUrl: `http://127.0.0.1:${address.port}/workbench/update.json`, requests }
}

function fullManifest(version: string, sha256: string): Record<string, unknown> {
  return {
    packageName: 'dsh-workbench-alflow',
    version,
    tgzUrl: 'packages/dsh-workbench-alflow.tgz',
    sha256,
    summary: '完整版更新',
  }
}

describe('AutoUpdateManager（开源版变体：只认 oss）', () => {
  it('只有顶层 tgzUrl 的清单：不进入 available，只请求清单一次，不下载任何包', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new')
    const { feedUrl, requests } = await feedServer({
      manifests: [fullManifest('1.1.0', await sha256File(tgzPath))],
      packages: { '/workbench/packages/dsh-workbench-alflow.tgz': await readFile(tgzPath) },
    })
    const logs: string[] = []
    const auto = new AutoUpdateManager({
      hotUpdates: new HotUpdateManager(root, packageRoot),
      currentVersion: '1.0.0',
      feedUrl,
      log: (message) => logs.push(message),
    })
    cleanups.push(async () => auto.dispose())

    expect(await auto.checkNow({ force: true })).toMatchObject({ phase: 'idle', currentVersion: '1.0.0' })
    expect(auto.status().error).toBeUndefined()
    expect(requests).toEqual(['/workbench/update.json'])
    expect(logs).toEqual([])
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
  })

  it('合法 oss 且版本更高：进入 available，确认后只下载开源版产物', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new')
    const ossSha = await sha256File(tgzPath)
    const { feedUrl, requests } = await feedServer({
      manifests: [{
        ...fullManifest('1.1.0', 'f'.repeat(64)),
        summary: '开源版更新',
        changes: ['修复 A'],
        oss: { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: ossSha.toUpperCase() },
      }],
      packages: {
        '/workbench/packages/oss/dsh-workbench-alflow-1.1.0.tgz': await readFile(tgzPath),
        '/workbench/packages/dsh-workbench-alflow.tgz': Buffer.from('full-edition-package'),
      },
    })
    const auto = new AutoUpdateManager({
      hotUpdates: new HotUpdateManager(root, packageRoot),
      currentVersion: '1.0.0',
      feedUrl,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())

    expect(await auto.checkNow({ force: true })).toMatchObject({
      phase: 'available',
      version: '1.1.0',
      summary: '开源版更新',
      changes: ['修复 A'],
    })
    await auto.confirmUpdate()
    expect(auto.status().phase).toBe('restart-choice')
    expect(requests).toContain('/workbench/packages/oss/dsh-workbench-alflow-1.1.0.tgz')
    // 绝不请求顶层 tgzUrl（完整版产物）。
    expect(requests).not.toContain('/workbench/packages/dsh-workbench-alflow.tgz')
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
  })

  it('合法 oss 但版本不高于当前：保持 idle', async () => {
    const { root, packageRoot } = await fixture('1.2.0', 'old')
    const { feedUrl, requests } = await feedServer({
      manifests: [{
        ...fullManifest('1.1.0', 'f'.repeat(64)),
        oss: { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: 'a'.repeat(64) },
      }],
    })
    const auto = new AutoUpdateManager({
      hotUpdates: new HotUpdateManager(root, packageRoot),
      currentVersion: '1.2.0',
      feedUrl,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())

    expect(await auto.checkNow({ force: true })).toMatchObject({ phase: 'idle' })
    expect(requests).toEqual(['/workbench/update.json'])
  })

  it('oss 缺失 / 非法 / 缺失连续三次检查：始终 idle，无 error、无日志、无下载', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const invalidOss: unknown[] = [
      { tgzUrl: 'packages/dsh-workbench-alflow-1.1.0.tgz', sha256: 'a'.repeat(64) }, // 完整版路径
      { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz' }, // 缺 sha256
      { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: 'not-a-sha' }, // sha256 格式
      { tgzUrl: 'packages/oss/dsh-workbench-alflow-9.9.9.tgz', sha256: 'a'.repeat(64) }, // 文件名版本≠清单版本
      { tgzUrl: 'https://example.test/packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: 'a'.repeat(64) }, // 绝对 URL
      { tgzUrl: 'packages/oss/../dsh-workbench-alflow-1.1.0.tgz', sha256: 'a'.repeat(64) }, // 含 ..
      { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz?x=1', sha256: 'a'.repeat(64) }, // 查询串
      'string',
      ['array'],
      null,
    ]
    const manifests: unknown[] = [
      fullManifest('1.1.0', 'a'.repeat(64)),
      ...invalidOss.map((oss) => ({ ...fullManifest('1.1.0', 'a'.repeat(64)), oss })),
      fullManifest('1.1.0', 'a'.repeat(64)),
    ]
    const { feedUrl, requests } = await feedServer({ manifests })
    const logs: string[] = []
    const auto = new AutoUpdateManager({
      hotUpdates: new HotUpdateManager(root, packageRoot),
      currentVersion: '1.0.0',
      feedUrl,
      log: (message) => logs.push(message),
    })
    cleanups.push(async () => auto.dispose())

    for (let round = 0; round < 3; round += 1) {
      const status = await auto.checkNow({ force: true })
      expect(status.phase).toBe('idle')
      expect(status.error).toBeUndefined()
    }
    expect(logs).toEqual([])
    // 只请求过清单地址，一次都没下载过任何包（更不可能是完整版产物）。
    expect(new Set(requests)).toEqual(new Set(['/workbench/update.json']))
  })

  it('清单非法（包名不匹配 / 版本不合法）：保持 idle，只记一条日志，不请求任何包', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const { feedUrl, requests } = await feedServer({
      manifests: [
        { packageName: 'other-package', version: '1.1.0', tgzUrl: 'packages/x.tgz', sha256: 'a'.repeat(64), oss: { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: 'a'.repeat(64) } },
        { packageName: 'dsh-workbench-alflow', version: 'not-a-version', tgzUrl: 'packages/x.tgz', sha256: 'a'.repeat(64), oss: { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: 'a'.repeat(64) } },
      ],
    })
    const logs: string[] = []
    const auto = new AutoUpdateManager({
      hotUpdates: new HotUpdateManager(root, packageRoot),
      currentVersion: '1.0.0',
      feedUrl,
      log: (message) => logs.push(message),
    })
    cleanups.push(async () => auto.dispose())

    expect((await auto.checkNow({ force: true })).phase).toBe('idle')
    expect((await auto.checkNow({ force: true })).phase).toBe('idle')
    expect(logs).toHaveLength(2)
    expect(new Set(requests)).toEqual(new Set(['/workbench/update.json']))
  })

  it('oss 指向的包内版本与清单不一致：视为无更新（idle），不进入 error、不安装', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const wrong = await candidate('9.9.9', 'wrong')
    const { feedUrl, requests } = await feedServer({
      manifests: [{
        ...fullManifest('1.1.0', await sha256File(wrong)),
        oss: { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: await sha256File(wrong) },
      }],
      packages: { '/workbench/packages/oss/dsh-workbench-alflow-1.1.0.tgz': await readFile(wrong) },
    })
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.0.0',
      feedUrl,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())

    expect((await auto.checkNow({ force: true })).phase).toBe('available')
    const status = await auto.confirmUpdate()
    expect(status.phase).toBe('idle')
    expect(status.error).toBeUndefined()
    expect(await hotUpdates.current()).toBeUndefined()
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    expect(requests).toContain('/workbench/packages/oss/dsh-workbench-alflow-1.1.0.tgz')
  })

  it('任何清单输入下下载 URL 都不是顶层 tgzUrl', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const tgzPath = await candidate('1.1.0', 'new')
    const ossSha = await sha256File(tgzPath)
    const fullOnly = fullManifest('1.1.0', await sha256File(tgzPath))
    const inputs: unknown[] = [
      fullOnly,
      { ...fullOnly, oss: null },
      { ...fullOnly, oss: {} },
      { ...fullOnly, oss: { tgzUrl: 'packages/dsh-workbench-alflow-1.1.0.tgz', sha256: 'a'.repeat(64) } },
      { ...fullOnly, oss: { tgzUrl: 'packages/oss/dsh-workbench-alflow-1.1.0.tgz', sha256: ossSha } },
    ]
    const packages = {
      '/workbench/packages/dsh-workbench-alflow.tgz': await readFile(tgzPath),
      '/workbench/packages/dsh-workbench-alflow-1.1.0.tgz': await readFile(tgzPath),
      '/workbench/packages/oss/dsh-workbench-alflow-1.1.0.tgz': await readFile(tgzPath),
    }
    const downloadedOss: string[] = []
    for (const manifest of inputs) {
      const { feedUrl, requests } = await feedServer({ manifests: [manifest], packages })
      const auto = new AutoUpdateManager({
        hotUpdates: new HotUpdateManager(root, packageRoot),
        currentVersion: '1.0.0',
        feedUrl,
        hasActiveWork: () => false,
        log: () => undefined,
      })
      const status = await auto.checkNow({ force: true })
      if (status.phase === 'available') await auto.confirmUpdate()
      // 顶层 tgzUrl 是 packages/dsh-workbench-alflow.tgz（清单里唯一带完整版产物的地址）。
      expect(requests).not.toContain('/workbench/packages/dsh-workbench-alflow.tgz')
      expect(requests).not.toContain('/workbench/packages/dsh-workbench-alflow-1.1.0.tgz')
      downloadedOss.push(...requests.filter((url) => url.startsWith('/workbench/packages/oss/')))
      auto.dispose()
    }
    // 只有最后一个（合法 oss）输入会下载，且下载的是开源版产物。
    expect(downloadedOss).toEqual(['/workbench/packages/oss/dsh-workbench-alflow-1.1.0.tgz'])
  })
})
