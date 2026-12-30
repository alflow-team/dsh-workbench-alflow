import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { AutoUpdateManager, type WorkbenchUpdateFeed } from '../src/runtime/auto-update'
import { HotUpdateManager, sha256File, type HotUpdateProfileSync } from '../src/runtime/hot-update'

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

async function candidate(version: string, marker: string): Promise<string> {
  const base = await temp('alflow-auto-prof-candidate-')
  const packageDir = join(base, 'package')
  await put(join(packageDir, 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version }))
  await put(join(packageDir, 'dsh/server.js'), `export const marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageDir, 'lib/client.js'), `window.marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageDir, 'roles/default.json'), `{"marker":${JSON.stringify(marker)}}\n`)
  await put(join(packageDir, 'templates/software-dev.json'), `{"marker":${JSON.stringify(marker)}}\n`)
  const tgz = join(base, `dsh-workbench-alflow-${version}.tgz`)
  await execFileAsync('tar', ['-czf', tgz, '-C', base, 'package'])
  return tgz
}

async function feedServer(input: { version: string; tgz: Buffer; sha256: string }): Promise<string> {
  const server: Server = createServer((request, response) => {
    if (request.url === '/workbench/update.json') {
      const feed: WorkbenchUpdateFeed = {
        packageName: 'dsh-workbench-alflow',
        version: input.version,
        tgzUrl: 'packages/dsh-workbench-alflow.tgz',
        sha256: input.sha256,
      }
      // 开源版只认 oss 字段（同一份清单）：给开源变体也提供 oss，这个用例才能两种变体都跑。
      ;(feed as unknown as Record<string, unknown>).oss = {
        tgzUrl: `packages/oss/dsh-workbench-alflow-${input.version}.tgz`,
        sha256: input.sha256,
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

async function extractPackageTo(tgzPath: string, destination: string): Promise<void> {
  const base = await temp('alflow-auto-prof-extract-')
  await execFileAsync('tar', ['-xzf', tgzPath, '-C', base])
  await rm(destination, { recursive: true, force: true })
  await mkdir(dirname(destination), { recursive: true })
  await cp(join(base, 'package'), destination, { recursive: true })
}

function lockfileFor(tgzPath: string, version: string): string {
  return [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      dsh-workbench-alflow:',
    `        specifier: file:${tgzPath}`,
    `        version: file:${tgzPath}`,
    '',
    'packages:',
    '',
    `  dsh-workbench-alflow@file:${tgzPath}:`,
    `    version: ${version}`,
    '',
  ].join('\n')
}

async function profileFixture(version: string): Promise<{
  root: string
  profileDir: string
  importsDir: string
  packageRoot: string
  profile: HotUpdateProfileSync
  installs: Array<{ tgzPath: string; version: string }>
}> {
  const root = await temp(`alflow-auto-prof-${version}-`)
  const profileDir = join(root, 'profile')
  const importsDir = join(root, 'imports')
  const packageRoot = join(profileDir, 'node_modules', 'dsh-workbench-alflow')
  const source = await temp('alflow-auto-prof-old-')
  const tgz = await candidate(version, 'old')
  const sourceDir = join(source, 'package')
  await put(join(sourceDir, 'roles/default.json'), '{"marker":"old"}\n')
  await put(join(sourceDir, 'templates/software-dev.json'), '{"marker":"old"}\n')
  const importedTgz = join(importsDir, `dsh-workbench-alflow-${version}.tgz`)
  await mkdir(importsDir, { recursive: true })
  await cp(tgz, importedTgz)
  await extractPackageTo(importedTgz, packageRoot)
  await put(join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies: { 'dsh-workbench-alflow': `file:${importedTgz}` },
  }, null, 2)}\n`)
  await put(join(profileDir, 'pnpm-lock.yaml'), lockfileFor(importedTgz, version))
  const installs: Array<{ tgzPath: string; version: string }> = []
  const profile: HotUpdateProfileSync = {
    profileDir,
    importsDir,
    async install(input) {
      installs.push({ tgzPath: input.tgzPath, version: input.version })
      const manifestPath = join(profileDir, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
      manifest.dependencies['dsh-workbench-alflow'] = `file:${input.tgzPath}`
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      await writeFile(join(profileDir, 'pnpm-lock.yaml'), lockfileFor(input.tgzPath, input.version), 'utf8')
      return { ok: true }
    },
  }
  return { root, profileDir, importsDir, packageRoot, profile, installs }
}

async function installWorkbenchFromProfile(profileDir: string, packageRoot: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  const spec = manifest.dependencies['dsh-workbench-alflow'] ?? ''
  expect(spec.startsWith('file:')).toBe(true)
  await extractPackageTo(spec.slice('file:'.length), packageRoot)
}

describe('AutoUpdateManager × profile 依赖同步', () => {
  it('自动更新安装后 profile 清单 / lockfile / imports 一起指向新版本，之后 pnpm install 不降级', async () => {
    const { root, profileDir, importsDir, packageRoot, profile, installs } = await profileFixture('1.0.0')
    const source = await temp('alflow-auto-prof-new-')
    const tgz = await candidate('1.1.0', 'new')
    await put(join(source, 'package', 'roles/default.json'), '{"marker":"new"}\n')
    const feedUrl = await feedServer({
      version: '1.1.0',
      tgz: await readFile(tgz),
      sha256: await sha256File(tgz),
    })
    const hotUpdates = new HotUpdateManager(root, packageRoot, profile)
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.0.0',
      feedUrl,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.checkNow({ force: true })
    expect(auto.status().phase).toBe('available')
    await auto.confirmUpdate()
    expect(auto.status()).toMatchObject({ phase: 'restart-choice', version: '1.1.0' })
    await auto.chooseRestart('now')
    expect(auto.status()).toMatchObject({ phase: 'restarting', version: '1.1.0' })
    const newTgz = join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz')
    expect(installs).toEqual([{ tgzPath: newTgz, version: '1.1.0' }])
    const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(manifest.dependencies['dsh-workbench-alflow']).toBe(`file:${newTgz}`)
    expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain('dsh-workbench-alflow-1.1.0.tgz')
    // 下一次 profile install（例如安装 dsh-dutybot）必须从新清单重装，而不是回到 1.0.0。
    const withOther = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    withOther.dependencies['dsh-dutybot'] = 'file:/tmp/dsh-dutybot-0.1.1.tgz'
    await writeFile(join(profileDir, 'package.json'), `${JSON.stringify(withOther, null, 2)}\n`, 'utf8')
    await installWorkbenchFromProfile(profileDir, packageRoot)
    expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))).toMatchObject({ version: '1.1.0' })
    expect((await hotUpdates.current())?.state).toBe('installed')
  })

  it('#133 profile 未注入时自动更新状态带 warning，不静默当作已同步', async () => {
    const { root, packageRoot } = await profileFixture('1.0.0')
    const tgz = await candidate('1.1.0', 'new')
    const feedUrl = await feedServer({
      version: '1.1.0',
      tgz: await readFile(tgz),
      sha256: await sha256File(tgz),
    })
    // 不传 profile：等价于 DSH 没有注入 profileContext.dir。
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.0.0',
      feedUrl,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.checkNow({ force: true })
    await auto.confirmUpdate()
    const status = await auto.chooseRestart('now')
    expect(status).toMatchObject({ phase: 'restarting', version: '1.1.0' })
    expect(status.warnings?.join('\n')).toContain('profile 上下文未注入')
    const current = await hotUpdates.current()
    expect(current).toMatchObject({ state: 'installed', profileSynced: false })
    expect(current?.profileTgz).toBeUndefined()
    expect(current?.warnings?.join('\n')).toContain('profile 上下文未注入')
  })

  it('磁盘 node_modules 已是候选版本、运行版本更旧时仍能下载并进入重启选择（旧实现会拒绝同版本）', async () => {
    const { root, packageRoot } = await profileFixture('1.1.0')
    const source = await temp('alflow-auto-prof-recover-')
    const tgz = await candidate('1.1.0', 'recover')
    await put(join(source, 'package', 'roles/default.json'), '{"marker":"recover"}\n')
    const feedUrl = await feedServer({
      version: '1.1.0',
      tgz: await readFile(tgz),
      sha256: await sha256File(tgz),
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
    await auto.checkNow({ force: true })
    expect(auto.status().phase).toBe('available')
    const confirmed = await auto.confirmUpdate()
    expect(confirmed).toMatchObject({ phase: 'restart-choice', version: '1.1.0' })
    expect(confirmed.error).toBeUndefined()
    expect((await hotUpdates.current())?.state).toBe('staged')
  })

  it('current.json 声称 applied 但运行版本仍旧时不报告 updated', async () => {
    const { root, packageRoot } = await profileFixture('1.0.0')
    const source = await temp('alflow-auto-prof-applied-')
    const tgz = await candidate('1.1.0', 'new')
    await put(join(source, 'package', 'roles/default.json'), '{"marker":"new"}\n')
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const staged = await hotUpdates.stage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
    await writeFile(hotUpdates.currentPath, JSON.stringify({ ...staged, state: 'applied', appliedAt: 100 }, null, 2))
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.0.0',
      initialDelayMs: 60_000,
      tickIntervalMs: 60_000,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.start()
    expect(auto.status().phase).not.toBe('updated')
    expect(auto.status()).toMatchObject({
      phase: 'error',
      version: '1.1.0',
      restartRequired: true,
    })
  })

  it('installed 且运行版本已到目标，但磁盘版本 / profile 不一致时 recoverInstalledState 不报告 updated', async () => {
    const { root, packageRoot } = await profileFixture('1.0.0')
    const source = await temp('alflow-auto-prof-installed-')
    const tgz = await candidate('1.1.0', 'new')
    await put(join(source, 'package', 'roles/default.json'), '{"marker":"new"}\n')
    const hotUpdates = new HotUpdateManager(root, packageRoot)
    const staged = await hotUpdates.stage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
    // current.json 说 1.1.0 已安装，但磁盘 node_modules 仍是 1.0.0（真实降级后的状态）。
    await writeFile(hotUpdates.currentPath, JSON.stringify({ ...staged, state: 'installed', updatedAt: 100 }, null, 2))
    const auto = new AutoUpdateManager({
      hotUpdates,
      currentVersion: '1.1.0',
      initialDelayMs: 60_000,
      tickIntervalMs: 60_000,
      hasActiveWork: () => false,
      log: () => undefined,
    })
    cleanups.push(async () => auto.dispose())
    await auto.start()
    expect(auto.status().phase).not.toBe('updated')
    expect(auto.status()).toMatchObject({
      phase: 'error',
      version: '1.1.0',
      error: expect.stringContaining('磁盘版本或 profile 依赖'),
    })
    // markApplied 因为磁盘版本不符没有把清单改成 applied。
    expect((await hotUpdates.current())?.state).toBe('installed')
  })
})

describe('HotUpdateManager.probe', () => {
  it('legacy profile：返回安装版本 / 运行版本 / pin 状态', async () => {
    const { root, packageRoot, profile } = await profileFixture('1.0.0')
    const hotUpdates = new HotUpdateManager(root, packageRoot, profile)
    const snapshot = await hotUpdates.probe({ runningVersion: '0.9.0' })
    expect(snapshot).toMatchObject({
      profileMode: 'legacy',
      installedVersion: '1.0.0',
      runningVersion: '0.9.0',
      profilePinOk: true,
      reachable: true,
      source: 'probe',
    })
  })

  it('generation profile：识别 generation，不按 legacy tgz 规则判 pin 失败', async () => {
    const { root, packageRoot, profile, profileDir } = await profileFixture('1.0.0')
    const manifestPath = join(profileDir, 'package.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, any>
    manifest.dependencies = { 'dsh-workbench-alflow': '1.0.0' }
    manifest.pnpm = {
      overrides: { 'dsh-workbench-alflow': 'link:../.generations/live/dsh-workbench-alflow' },
    }
    manifest.dsh = {
      desktop: {
        generationProjection: {
          plugins: { 'dsh-workbench-alflow': { generationId: 'g1' } },
        },
      },
    }
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    const hotUpdates = new HotUpdateManager(root, packageRoot, profile)
    const snapshot = await hotUpdates.probe({ runningVersion: '1.0.0' })
    expect(snapshot.profileMode).toBe('generation')
    expect(snapshot.profilePinOk).toBe(true)
  })
})
