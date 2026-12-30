import { execFile } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HotUpdateManager,
  renameWithRetry,
  sha256File,
  type HotUpdateHmr,
  type HotUpdateProfileSync,
} from '../src/runtime/hot-update'

const execFileAsync = promisify(execFile)
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

async function temp(prefix: string): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix))
  roots.push(value)
  return value
}

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
}

async function fixture(version: string, marker: string): Promise<{ root: string; packageRoot: string }> {
  const root = await temp(`alflow-hot-${version}-`)
  const packageRoot = join(root, 'installed')
  await put(join(packageRoot, 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version }))
  await put(join(packageRoot, 'dsh/server.js'), `export const marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'lib/client.js'), `window.marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'roles/default.json'), `{"marker":${JSON.stringify(marker)}}\n`)
  await put(join(packageRoot, 'roles/skills/main.md'), `old ${marker}\n`)
  await put(join(packageRoot, 'templates/software-dev.json'), `{"marker":${JSON.stringify(marker)}}\n`)
  return { root, packageRoot }
}

async function packCandidate(
  base: string,
  version: string,
  marker: string,
  dependencies: Record<string, string> = {},
  runtimeMarker = marker,
): Promise<string> {
  const packageDir = join(base, 'package')
  await put(join(packageDir, 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version, dependencies }))
  await put(join(packageDir, 'dsh/server.js'), `export const marker = ${JSON.stringify(runtimeMarker)}\n`)
  await put(join(packageDir, 'lib/client.js'), `window.marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageDir, 'roles/default.json'), `{"marker":${JSON.stringify(runtimeMarker)}}\n`)
  await put(join(packageDir, 'roles/skills/main.md'), `${runtimeMarker} ${runtimeMarker}\n`)
  await put(join(packageDir, 'templates/software-dev.json'), `{"marker":${JSON.stringify(runtimeMarker)}}\n`)
  const tgz = join(base, `candidate-${version}.tgz`)
  await execFileAsync('tar', ['-czf', tgz, '-C', base, 'package'])
  return tgz
}

function fakeHmr(): HotUpdateHmr & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
      calls.push('exclusive')
      return operation()
    },
    async reconcileProfile() {
      calls.push('reconcile')
      return { warnings: [], pending: [] }
    },
  }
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

async function extractPackageTo(tgzPath: string, destination: string): Promise<void> {
  const base = await temp('alflow-hot-extract-')
  await execFileAsync('tar', ['-xzf', tgzPath, '-C', base])
  await rm(destination, { recursive: true, force: true })
  await mkdir(dirname(destination), { recursive: true })
  await cp(join(base, 'package'), destination, { recursive: true })
}

/**
 * 模拟一个真实 DSH profile：package.json / pnpm-lock.yaml 固定本地 tgz，
 * node_modules 里是旧版工作台。install 桩模拟 pnpm add：同时改写
 * package.json 与 pnpm-lock.yaml，并记录调用。
 */
async function profileFixture(version = '1.0.0', marker = 'old'): Promise<{
  root: string
  profileDir: string
  importsDir: string
  packageRoot: string
  profile: HotUpdateProfileSync
  state: {
    failNext: boolean
    skipLock: boolean
    throwAfterWrite: boolean
    corruptInstalledVersion?: string
    verifyCalls: number
    verifyHeldLock: boolean
    installs: Array<{ tgzPath: string; version: string }>
  }
}> {
  const root = await temp(`alflow-hot-profile-${version}-`)
  const profileDir = join(root, 'profile')
  const importsDir = join(root, 'imports')
  const packageRoot = join(profileDir, 'node_modules', 'dsh-workbench-alflow')
  const source = join(root, 'old-source')
  const tgz = await packCandidate(source, version, marker)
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
  const state = {
    failNext: false,
    skipLock: false,
    throwAfterWrite: false,
    corruptInstalledVersion: undefined as string | undefined,
    verifyCalls: 0,
    verifyHeldLock: false,
    installs: [] as Array<{ tgzPath: string; version: string }>,
  }
  const profile: HotUpdateProfileSync = {
    profileDir,
    importsDir,
    async install(input) {
      state.installs.push({ tgzPath: input.tgzPath, version: input.version })
      if (state.failNext) return { ok: false, error: 'disk full' }
      const manifestPath = join(profileDir, 'package.json')
      const lockPath = join(profileDir, 'pnpm-lock.yaml')
      // 模拟真实安装器：在写锁内快照，校验失败也在同一把锁内恢复。
      const manifestBefore = await readFile(manifestPath, 'utf8')
      let lockBefore: string | undefined
      try {
        lockBefore = await readFile(lockPath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const lockHeld = true
      try {
        const manifest = JSON.parse(manifestBefore) as { dependencies: Record<string, string> }
        manifest.dependencies['dsh-workbench-alflow'] = `file:${input.tgzPath}`
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
        // 真实 pnpm add 会同时更新 importer 与 packages/snapshots 里的本地 tgz 记录。
        if (!state.skipLock) await writeFile(lockPath, lockfileFor(input.tgzPath, input.version), 'utf8')
        if (state.corruptInstalledVersion !== undefined) {
          await writeFile(join(packageRoot, 'package.json'), `${JSON.stringify({
            name: 'dsh-workbench-alflow',
            version: state.corruptInstalledVersion,
          }, null, 2)}\n`, 'utf8')
        }
        if (state.throwAfterWrite) throw new Error('installer crashed after writing profile files')
        state.verifyCalls += 1
        await input.verify()
        state.verifyHeldLock = lockHeld
        return { ok: true }
      } catch (error) {
        await writeFile(manifestPath, manifestBefore, 'utf8')
        if (lockBefore === undefined) await rm(lockPath, { force: true })
        else await writeFile(lockPath, lockBefore, 'utf8')
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
  return { root, profileDir, importsDir, packageRoot, profile, state }
}

/**
 * 模拟 DSH Desktop / NEXT 的 generation-managed profile：package.json 是版本号依赖，
 * pnpm.overrides link 到 .generations/live，并由 generationProjection 登记。
 */
async function generationProfileFixture(version = '1.0.0', marker = 'old'): Promise<{
  root: string
  profileDir: string
  packageRoot: string
  profile: HotUpdateProfileSync
  state: {
    failNext: boolean
    installs: Array<{ tgzPath: string; version: string; expectedHash?: string }>
  }
}> {
  const root = await temp(`alflow-hot-generation-${version}-`)
  const profileDir = join(root, 'profile')
  const packageRoot = join(root, 'installed')
  await put(join(packageRoot, 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version }))
  await put(join(packageRoot, 'dsh/server.js'), `export const marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'lib/client.js'), `window.marker = ${JSON.stringify(marker)}\n`)
  await put(join(packageRoot, 'roles/default.json'), `{"marker":${JSON.stringify(marker)}}\n`)
  await put(join(packageRoot, 'roles/skills/main.md'), `old ${marker}\n`)
  await put(join(packageRoot, 'templates/software-dev.json'), `{"marker":${JSON.stringify(marker)}}\n`)
  const generationId = `dsh-workbench-alflow+${version}+abc123`
  await put(join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies: { 'dsh-workbench-alflow': version },
    pnpm: {
      overrides: {
        'dsh-workbench-alflow': `link:../.generations/live/${generationId}/node_modules/dsh-workbench-alflow`,
      },
    },
    dsh: {
      desktop: {
        generationProjection: {
          version: 1,
          plugins: {
            'dsh-workbench-alflow': { generationId, visibleVersion: version },
          },
        },
      },
    },
  }, null, 2)}\n`)
  const state = {
    failNext: false,
    installs: [] as Array<{ tgzPath: string; version: string; expectedHash?: string }>,
  }
  const profile: HotUpdateProfileSync = {
    profileDir,
    async install() {
      throw new Error('generation profile 不应走旧式 file:*.tgz install')
    },
    async installGeneration(input) {
      state.installs.push({
        tgzPath: input.tgzPath,
        version: input.version,
        ...(input.expectedHash === undefined ? {} : { expectedHash: input.expectedHash }),
      })
      return state.failNext ? { ok: false, error: 'generation backend failed' } : { ok: true }
    },
  }
  return { root, profileDir, packageRoot, profile, state }
}

/** 模拟下一次 pnpm install / 安装别的插件：按 profile 清单重新装工作台。 */
async function installWorkbenchFromProfile(profileDir: string, packageRoot: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  const spec = manifest.dependencies['dsh-workbench-alflow'] ?? ''
  expect(spec.startsWith('file:')).toBe(true)
  await extractPackageTo(spec.slice('file:'.length), packageRoot)
  await rm(join(profileDir, 'node_modules', '.modules.yaml'), { force: true })
}

describe('HotUpdateManager', () => {
  it('Windows 原子替换遇到短暂 EPERM 会退避重试，第三次成功后不丢更新', async () => {
    let attempts = 0
    const delays: number[] = []
    await renameWithRetry('current.json.tmp', 'current.json', {
      renameFile: async () => {
        attempts += 1
        if (attempts < 3) {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
        }
      },
      wait: async (milliseconds) => {
        delays.push(milliseconds)
      },
    })
    expect(attempts).toBe(3)
    expect(delays).toEqual([25, 50])
  })

  it('#41 AC-B1-1 Host 代码或运行时资源变化时不走 HMR，当场把新包写盘并要求重启一次', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new')
    const hmr = fakeHmr()
    const manager = new HotUpdateManager(root, packageRoot)
    const result = await manager.installFromPackage({
      tgzPath: tgz,
      expectedSha256: await sha256File(tgz),
      hmr,
      now: () => 100,
    })
    expect(result).toMatchObject({
      ok: true,
      application: 'restart-required',
      restartReason: 'runtime-change',
      nextStep: 'restart',
      version: '1.1.0',
    })
    expect(result.error).toBeUndefined()
    expect(result.installed).toEqual([
      'lib/client.js',
      'roles/default.json',
      'roles/skills/main.md',
      'templates/software-dev.json',
      'package.json',
      'dsh/server.js',
    ])
    expect(hmr.calls).toEqual([])
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('new')
    expect(await readFile(join(packageRoot, 'lib/client.js'), 'utf8')).toContain('new')
    expect(await readFile(join(packageRoot, 'roles/skills/main.md'), 'utf8')).toContain('new new')
    // 磁盘产物 = 暂存包
    for (const path of result.installed) {
      expect(await readFile(join(packageRoot, path), 'utf8')).toBe(await readFile(join(manager.updateRoot, (await manager.current())!.id, 'package', path), 'utf8'))
    }
    expect(await manager.current()).toMatchObject({ state: 'installed', restartReason: 'runtime-change', installed: result.installed })
    // 重启后：运行版本 = 清单版本 → applied（带 appliedAt）
    expect(await manager.markApplied('1.1.0', { now: () => 140, runningVersion: '1.1.0' })).toMatchObject({ state: 'applied', appliedAt: 140 })
  })

  it('#133 profile 未注入时安装不静默：结果 / 清单都带 warning，profileSynced=false', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new')
    const manager = new HotUpdateManager(root, packageRoot)
    const result = await manager.installFromPackage({ tgzPath: tgz })
    expect(result.ok).toBe(true)
    expect(result.warnings.join('\n')).toContain('profile 上下文未注入')
    const current = await manager.current()
    expect(current).toMatchObject({ state: 'installed', profileSynced: false })
    expect(current?.profileTgz).toBeUndefined()
    expect(current?.warnings?.join('\n')).toContain('profile 上下文未注入')
  })

  it('只有浏览器客户端变化时可以原地应用，不覆盖仍在运行的 Host', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new-client', {}, 'old')
    const hmr = fakeHmr()
    const manager = new HotUpdateManager(root, packageRoot)
    const result = await manager.installFromPackage({
      tgzPath: tgz,
      expectedSha256: await sha256File(tgz),
      hmr,
      now: () => 100,
    })
    expect(result).toMatchObject({ ok: true, application: 'applied', version: '1.1.0' })
    expect(result.installed).toEqual(['lib/client.js', 'package.json'])
    expect(hmr.calls).toEqual(['exclusive', 'reconcile'])
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    expect(await readFile(join(packageRoot, 'lib/client.js'), 'utf8')).toContain('new-client')
    expect(await readFile(join(packageRoot, 'package.json'), 'utf8')).toContain('1.1.0')
    expect((await manager.current())?.state).toBe('applied')
  })

  it('DSH 没有暴露 HMR 时同样为重启写盘，而不是只暂存', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new-client', {}, 'old')
    const manager = new HotUpdateManager(root, packageRoot)
    const result = await manager.installFromPackage({ tgzPath: tgz })
    expect(result).toMatchObject({ ok: true, application: 'restart-required', restartReason: 'no-hmr', nextStep: 'restart' })
    expect(await readFile(join(packageRoot, 'lib/client.js'), 'utf8')).toContain('new-client')
    expect((await manager.current())?.state).toBe('installed')
  })

  it('rejects a changed checksum and does not stage code', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new')
    await expect(new HotUpdateManager(root, packageRoot).installFromPackage({
      tgzPath: tgz,
      expectedSha256: '0'.repeat(64),
    })).rejects.toThrow(/SHA-256/)
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
  })

  it('rejects a same or older version', async () => {
    const { root, packageRoot } = await fixture('2.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.9.9', 'new')
    await expect(new HotUpdateManager(root, packageRoot).stage({ tgzPath: tgz })).rejects.toThrow(/必须高于/)
  })

  it('does not overwrite when runtime dependencies changed and no install was performed', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new', { 'new-runtime-dep': '1.0.0' })
    const manager = new HotUpdateManager(root, packageRoot)
    const result = await manager.installFromPackage({
      tgzPath: tgz,
      hmr: fakeHmr(),
      now: () => 100,
    })
    expect(result).toMatchObject({
      ok: false,
      application: 'failed',
      restartReason: 'dependency-change',
      errorCode: 'update_dependency_change',
      installed: [],
    })
    expect(result.error).toContain('依赖')
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    expect(await readFile(join(packageRoot, 'lib/client.js'), 'utf8')).toContain('old')
    expect(await manager.current()).toMatchObject({
      state: 'staged',
      restartReason: 'dependency-change',
      blockedReason: expect.stringContaining('依赖'),
    })
  })

  it('installs for restart without HMR, then marks applied after the new host reports its version', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new')
    const manager = new HotUpdateManager(root, packageRoot)
    const staged = await manager.stage({ tgzPath: tgz, expectedSha256: await sha256File(tgz), now: () => 100 })
    const result = await manager.installForRestart(staged, { now: () => 120 })
    expect(result).toMatchObject({
      ok: true,
      application: 'restart-required',
      restartReason: 'auto-update',
      version: '1.1.0',
    })
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('new')
    expect((await manager.current())?.state).toBe('installed')
    expect((await manager.markApplied('1.1.0', { now: () => 140, runningVersion: '1.1.0' }))?.state).toBe('applied')
    expect((await manager.current())?.state).toBe('applied')
  })

  it('refuses an automatic restart install when runtime dependencies changed', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new', { 'new-runtime-dep': '1.0.0' })
    const manager = new HotUpdateManager(root, packageRoot)
    const staged = await manager.stage({ tgzPath: tgz })
    const result = await manager.installForRestart(staged)
    expect(result).toMatchObject({
      ok: false,
      application: 'failed',
      restartReason: 'dependency-change',
      errorCode: 'update_dependency_change',
    })
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    expect(await manager.current()).toMatchObject({ state: 'staged', restartReason: 'dependency-change' })
  })

  it('#41 AC-B1-7 HMR reconcile 仍要求重启：回滚热替换后转入写盘，最终 installed 而不是 failed', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new-client', {}, 'old')
    const hmr = fakeHmr()
    hmr.reconcileProfile = async () => ({ warnings: ['profile 需要重启'], pending: [], restartReason: 'host-entry' })
    const manager = new HotUpdateManager(root, packageRoot)
    const result = await manager.installFromPackage({ tgzPath: tgz, hmr, now: () => 100 })
    expect(result).toMatchObject({
      ok: true,
      application: 'restart-required',
      restartReason: 'hmr:host-entry',
      nextStep: 'restart',
    })
    expect(result.warnings).toContain('profile 需要重启')
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    expect(await readFile(join(packageRoot, 'lib/client.js'), 'utf8')).toContain('new-client')
    expect(await readFile(join(packageRoot, 'roles/skills/main.md'), 'utf8')).toContain('old old')
    expect(await manager.current()).toMatchObject({ state: 'installed', restartReason: 'hmr:host-entry' })
  })

  it('#41 AC-B1-8 安装中途抛错：文件恢复为安装前内容、状态 failed、带错误码', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new')
    const manager = new HotUpdateManager(root, packageRoot)
    const staged = await manager.stage({ tgzPath: tgz, now: () => 100 })
    // 排在 client.js / roles 之后、package.json / server.js 之前的产物读不到 → 前面已复制的要回滚。
    await chmod(join(staged.stageDir, 'package', 'templates', 'software-dev.json'), 0o000)
    const result = await manager.installForRestart(staged, { now: () => 120 })
    expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
    for (const [path, marker] of [
      ['lib/client.js', 'old'],
      ['roles/default.json', 'old'],
      ['roles/skills/main.md', 'old old'],
      ['package.json', '1.0.0'],
      ['dsh/server.js', 'old'],
    ] as const) {
      expect(await readFile(join(packageRoot, path), 'utf8')).toContain(marker)
    }
    expect(await manager.current()).toMatchObject({ state: 'failed' })
    await chmod(join(staged.stageDir, 'package', 'templates', 'software-dev.json'), 0o600)
  })

  describe('#41 启动对账 reconcileOnStartup', () => {
    it('AC-B1-4 遗留 staged（依赖一致、包完好）→ 安装并置 installed，提示需再重启；重复执行结果一致', async () => {
      const { root, packageRoot } = await fixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot)
      const staged = await manager.stage({ tgzPath: tgz, now: () => 100 })
      expect(staged.state).toBe('staged')
      // 修复前写下的 staged 条目：没有任何 restartReason
      const logs: string[] = []
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200, log: (line) => logs.push(line) })
      expect(report.action).toBe('installed')
      expect(report.notice).toMatchObject({ code: 'update_restart_again', actionRequired: true })
      expect(await manager.current()).toMatchObject({ state: 'installed', version: '1.1.0' })
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('new')
      expect(logs.join('\n')).toContain('再完整重启一次')
      // 幂等：旧进程仍是 1.0.0，再次对账只是继续提示重启，不重复覆盖
      const again = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 260 })
      expect(again.action).toBe('restart-required')
      expect(again.notice?.code).toBe('update_restart_again')
      expect(await manager.current()).toMatchObject({ state: 'installed', installed: (await manager.current())?.installed })
      // 重启后运行版本 = 清单版本 → applied
      const done = await manager.reconcileOnStartup({ runningVersion: '1.1.0', now: () => 300 })
      expect(done.action).toBe('applied')
      expect(done.notice).toBeUndefined()
      expect(await manager.current()).toMatchObject({ state: 'applied', appliedAt: 300 })
    })

    it('AC-B1-4 崩溃恢复：清单停在 installing、产物只复制了一半 → 重新完整安装', async () => {
      const { root, packageRoot } = await fixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot)
      const staged = await manager.stage({ tgzPath: tgz, now: () => 100 })
      await writeFile(join(packageRoot, 'lib/client.js'), 'window.marker = "half-written"\n', 'utf8')
      await writeFile(manager.currentPath, JSON.stringify({ ...staged, state: 'installing' }, null, 2))
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report.action).toBe('installed')
      expect(await readFile(join(packageRoot, 'lib/client.js'), 'utf8')).toContain('new')
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('new')
      expect(await manager.current()).toMatchObject({ state: 'installed' })
    })

    it('AC-B1-5 暂存目录缺失 → failed + update_staged_corrupt，不碰插件目录', async () => {
      const { root, packageRoot } = await fixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot)
      await manager.stage({ tgzPath: tgz, now: () => 100 })
      await rm(join(manager.updateRoot, (await manager.current())!.id, 'package'), { recursive: true, force: true })
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report.action).toBe('corrupt')
      expect(report.notice).toMatchObject({ code: 'update_staged_corrupt', actionRequired: true })
      expect(await manager.current()).toMatchObject({ state: 'failed' })
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    })

    it('AC-B1-5 tgz 被改写、SHA-256 不符 → failed + update_staged_corrupt', async () => {
      const { root, packageRoot } = await fixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot)
      await manager.stage({ tgzPath: tgz, now: () => 100 })
      await writeFile(tgz, 'tampered')
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report.action).toBe('corrupt')
      expect(await manager.current()).toMatchObject({ state: 'failed', error: expect.stringContaining('SHA-256') })
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    })

    it('遗留 staged 但依赖签名不一致 → 保持 staged、写 dependency-change、incident 需用户处理', async () => {
      const { root, packageRoot } = await fixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new', { 'new-runtime-dep': '1.0.0' })
      const manager = new HotUpdateManager(root, packageRoot)
      await manager.stage({ tgzPath: tgz, now: () => 100 })
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report.action).toBe('dependency-change')
      expect(report.notice).toMatchObject({ code: 'update_dependency_change', actionRequired: true })
      expect(await manager.current()).toMatchObject({ state: 'staged', restartReason: 'dependency-change' })
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    })

    it('暂存版本不高于运行版本（已手工装过）→ 标记 applied，绝不降级覆盖', async () => {
      const { root, packageRoot } = await fixture('1.1.0', 'running')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'stale')
      const manager = new HotUpdateManager(root, packageRoot)
      // 绕过 stage 的版本比较，直接伪造一条修复前遗留的清单
      await mkdir(manager.updateRoot, { recursive: true })
      const fake = join(manager.updateRoot, 'legacy')
      await mkdir(join(fake, 'package'), { recursive: true })
      await put(join(fake, 'package', 'package.json'), JSON.stringify({ name: 'dsh-workbench-alflow', version: '1.1.0' }))
      await put(join(fake, 'package', 'dsh/server.js'), 'stale')
      await writeFile(manager.currentPath, JSON.stringify({
        id: 'legacy', packageName: 'dsh-workbench-alflow', version: '1.1.0', packageHash: 'x', packagePath: '',
        stageDir: fake, state: 'staged', requestedAt: 1, updatedAt: 1,
      }))
      const report = await manager.reconcileOnStartup({ runningVersion: '1.1.0', now: () => 200 })
      expect(report.action).toBe('superseded')
      expect(report.notice).toBeUndefined()
      expect(await manager.current()).toMatchObject({ state: 'applied' })
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('running')
    })

    it('旧 applied 清单被旁路安装的新版本取代 → 清单版本归一到实际运行版本，后续对账不再显示旧版', async () => {
      const { root, packageRoot } = await fixture('1.1.0', 'running')
      const manager = new HotUpdateManager(root, packageRoot)
      await mkdir(manager.updateRoot, { recursive: true })
      await writeFile(manager.currentPath, JSON.stringify({
        id: 'old-auto-update', packageName: 'dsh-workbench-alflow', version: '1.0.0', packageHash: 'old-hash', packagePath: '',
        stageDir: '', state: 'applied', requestedAt: 1, updatedAt: 2, appliedAt: 2,
        warnings: ['启动对账：运行版本 1.1.0 已高于 1.0.0。'],
      }))
      const logs: string[] = []
      const report = await manager.reconcileOnStartup({ runningVersion: '1.1.0', now: () => 300, log: (line) => logs.push(line) })
      expect(report).toMatchObject({ action: 'applied', version: '1.1.0' })
      expect(logs.join('\n')).toContain('已归一到实际运行版本 1.1.0')
      expect(await manager.current()).toMatchObject({
        version: '1.1.0', state: 'applied', warnings: [expect.stringContaining('旧清单 1.0.0 已被手动/旁路安装的运行版本 1.1.0 取代')],
      })
      expect(await manager.verifyApplied('1.1.0', '1.1.0')).toBe(true)
      expect(await manager.reconcileOnStartup({ runningVersion: '1.1.0', now: () => 400 })).toMatchObject({ action: 'none', version: '1.1.0' })
    })

    it('清单为 failed → 不重试、不回滚，只刷新 incident；没有清单 → none', async () => {
      const { root, packageRoot } = await fixture('1.0.0', 'old')
      const manager = new HotUpdateManager(root, packageRoot)
      expect((await manager.reconcileOnStartup({ runningVersion: '1.0.0' })).action).toBe('none')
      await mkdir(manager.updateRoot, { recursive: true })
      await writeFile(manager.currentPath, JSON.stringify({
        id: 'f', packageName: 'dsh-workbench-alflow', version: '1.1.0', packageHash: 'x', packagePath: '',
        stageDir: join(manager.updateRoot, 'missing'), state: 'failed', requestedAt: 1, updatedAt: 1, error: 'disk full',
      }))
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report.action).toBe('failed')
      expect(report.notice).toMatchObject({ code: 'update_install_failed', actionRequired: true })
      expect(report.notice?.message).toContain('disk full')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })
  })

  describe('profile 依赖同步（自更新不降级）', () => {
    it('安装时同时固定 package.json / pnpm-lock.yaml / imports；之后安装别的插件再 pnpm install 仍是新版本', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      expect(result).toMatchObject({ ok: true, application: 'restart-required', version: '1.1.0' })
      const newTgz = join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz')
      expect(state.installs).toEqual([{ tgzPath: newTgz, version: '1.1.0' }])
      expect(state.verifyCalls).toBe(1)
      expect(state.verifyHeldLock).toBe(true)
      const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      expect(manifest.dependencies['dsh-workbench-alflow']).toBe(`file:${newTgz}`)
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain('dsh-workbench-alflow-1.1.0.tgz')
      expect(await readFile(newTgz)).toEqual(await readFile(tgz))
      expect(await manager.current()).toMatchObject({
        state: 'installed',
        profileSynced: true,
        profileTgz: newTgz,
      })
      // 模拟“安装另一个插件”触发 profile pnpm install：清单已固定 1.1.0，不会回退到旧版。
      const manifestPath = join(profileDir, 'package.json')
      const withOther = JSON.parse(await readFile(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
      withOther.dependencies['dsh-dutybot'] = 'file:/tmp/dsh-dutybot-0.1.1.tgz'
      await writeFile(manifestPath, `${JSON.stringify(withOther, null, 2)}\n`, 'utf8')
      await installWorkbenchFromProfile(profileDir, packageRoot)
      expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))).toMatchObject({ version: '1.1.0' })
      expect((await manager.reconcileOnStartup({ runningVersion: '1.1.0', now: () => 200 })).action).toBe('applied')
      expect((await manager.current())?.state).toBe('applied')
    })

    it('profile 安装失败：回滚 package.json / pnpm-lock.yaml / imports 与插件文件，并标记 failed', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const manifestBefore = await readFile(join(profileDir, 'package.json'), 'utf8')
      const lockBefore = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
      state.failNext = true
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('profile 依赖更新失败')
      expect(await readFile(join(profileDir, 'package.json'), 'utf8')).toBe(manifestBefore)
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
      await expect(readFile(join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz'))).rejects.toThrow()
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
      expect(await readFile(join(packageRoot, 'package.json'), 'utf8')).toContain('1.0.0')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('安装器只改清单没改 lockfile 也不能算成功：校验失败同样回滚', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const manifestBefore = await readFile(join(profileDir, 'package.json'), 'utf8')
      const lockBefore = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
      state.skipLock = true
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('pnpm-lock.yaml')
      expect(state.installs).toHaveLength(1)
      expect(await readFile(join(profileDir, 'package.json'), 'utf8')).toBe(manifestBefore)
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
      await expect(readFile(join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz'))).rejects.toThrow()
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('reconcile：applied 且磁盘已是新版，但 profile 仍固定旧 tgz → 修复 pin 并撤销 applied', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const staged = await manager.stage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      // 复现事故：node_modules 被原地写成新版、current.json 写了 applied，但 profile 清单还是旧 tgz。
      await extractPackageTo(tgz, packageRoot)
      await writeFile(manager.currentPath, JSON.stringify({
        ...staged,
        state: 'applied',
        appliedAt: 100,
        updatedAt: 100,
      }, null, 2))
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report).toMatchObject({
        action: 'restart-required',
        version: '1.1.0',
        notice: { code: 'update_restart_again', actionRequired: true },
      })
      const newTgz = join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz')
      expect(state.installs).toEqual([{ tgzPath: newTgz, version: '1.1.0' }])
      const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      expect(manifest.dependencies['dsh-workbench-alflow']).toBe(`file:${newTgz}`)
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain('dsh-workbench-alflow-1.1.0.tgz')
      expect((await manager.current())?.state).toBe('installed')
      expect((await manager.current())?.state).not.toBe('applied')
      // 之后任何一次 profile install 都从新清单重装，不会再降级。
      await installWorkbenchFromProfile(profileDir, packageRoot)
      expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))).toMatchObject({ version: '1.1.0' })
      // 真正重启到新版本之后才 applied。
      const done = await manager.reconcileOnStartup({ runningVersion: '1.1.0', now: () => 300 })
      expect(done.action).toBe('applied')
      expect((await manager.current())?.state).toBe('applied')
    })

    it('reconcile：profile 修复失败时报告明确错误，绝不保持 applied', async () => {
      const { root, profileDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const staged = await manager.stage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      await extractPackageTo(tgz, packageRoot)
      await writeFile(manager.currentPath, JSON.stringify({ ...staged, state: 'applied', appliedAt: 100 }, null, 2))
      const lockBefore = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
      state.failNext = true
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report.action).toBe('failed')
      expect(report.notice).toMatchObject({ code: 'update_install_failed', severity: 'error', actionRequired: true })
      expect(report.notice?.message).toContain('profile')
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
      expect((await manager.current())?.state).toBe('failed')
      expect((await manager.current())?.state).not.toBe('applied')
    })

    it('自愈复用 imports tgz 前核对 SHA-256：被篡改的本地包不会被使用', async () => {
      const { root, importsDir, packageRoot, profile } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const staged = await manager.stage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      await extractPackageTo(tgz, packageRoot)
      const newTgz = join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz')
      await cp(tgz, newTgz)
      await writeFile(newTgz, Buffer.concat([await readFile(newTgz), Buffer.from('tampered')]))
      await rm(join(staged.stageDir, 'package'), { recursive: true, force: true })
      await writeFile(manager.currentPath, JSON.stringify({
        ...staged,
        state: 'applied',
        packagePath: join(root, 'missing.tgz'),
        appliedAt: 100,
      }, null, 2))
      const report = await manager.reconcileOnStartup({ runningVersion: '1.0.0', now: () => 200 })
      expect(report.action).toBe('failed')
      expect(report.notice?.code).toBe('update_install_failed')
      expect(report.notice?.message).toContain('1.1.0')
      expect((await manager.current())?.state).toBe('failed')
      expect((await manager.current())?.state).not.toBe('applied')
    })

    it('stage 允许磁盘已是候选版本、运行版本更旧；仍拒绝真实降级和同版本运行', async () => {
      const { root, packageRoot, profile } = await profileFixture('1.1.0', 'disk-new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const same = await packCandidate(await temp('alflow-hot-source-'), '1.1.0', 'recover')
      const staged = await manager.stage({ tgzPath: same, runningVersion: '1.0.0', now: () => 100 })
      expect(staged).toMatchObject({ version: '1.1.0', state: 'staged' })
      const recovered = await manager.installFromPackage({
        tgzPath: same,
        runningVersion: '1.0.0',
        now: () => 100,
      })
      expect(recovered).toMatchObject({ ok: true, application: 'restart-required', version: '1.1.0' })
      const older = await packCandidate(await temp('alflow-hot-source-'), '1.0.5', 'older')
      await expect(manager.stage({ tgzPath: older, runningVersion: '1.0.0' }))
        .rejects.toThrow(/不得低于已安装版本/)
      const runningSame = await packCandidate(await temp('alflow-hot-source-'), '1.1.0', 'same')
      await expect(manager.stage({ tgzPath: runningSame, runningVersion: '1.1.0' }))
        .rejects.toThrow(/必须高于当前运行版本/)
    })

    it('只有客户端变化的原地 HMR 更新也会同步 profile 依赖', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new-client', {}, 'old')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const hmr = fakeHmr()
      const result = await manager.installFromPackage({
        tgzPath: tgz,
        runningVersion: '1.0.0',
        hmr,
        now: () => 100,
      })
      expect(result).toMatchObject({ ok: true, application: 'applied', version: '1.1.0' })
      // profile 依赖同步走的不是 installBundle / HMR：只有最初那次客户端热替换，
      // 不应再额外 reconcile / reload。
      expect(hmr.calls).toEqual(['exclusive', 'reconcile'])
      expect(state.installs).toHaveLength(1)
      const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      expect(manifest.dependencies['dsh-workbench-alflow']).toBe(`file:${join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz')}`)
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toContain('dsh-workbench-alflow-1.1.0.tgz')
      expect(await manager.current()).toMatchObject({
        state: 'applied',
        profileSynced: true,
        profileTgz: join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz'),
      })
    })

    it('profile 依赖是 link: 等非 file:*.tgz 安装时明确失败，不改写 profile 也不静默成功', async () => {
      const { root, profileDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const manifestPath = join(profileDir, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
      manifest.dependencies['dsh-workbench-alflow'] = 'link:../../dev/dsh-workbench-alflow'
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      const manifestBefore = await readFile(manifestPath, 'utf8')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('file:*.tgz')
      expect(state.installs).toHaveLength(0)
      expect(await readFile(manifestPath, 'utf8')).toBe(manifestBefore)
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('generation-managed profile：走 installGeneration，不再按 file:*.tgz 规则拒绝', async () => {
      const { root, packageRoot, profile, state } = await generationProfileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      expect(result).toMatchObject({ ok: true, application: 'restart-required', version: '1.1.0' })
      expect(state.installs).toEqual([{
        tgzPath: tgz,
        version: '1.1.0',
        expectedHash: await sha256File(tgz),
      }])
      expect(await manager.current()).toMatchObject({
        state: 'installed',
        profileSynced: true,
        profileTgz: tgz,
      })
      // 重启后 runningVersion 已是新版：generation profile 的 pin 检查放行，
      // 启动对账应把 installed 收口为 applied。
      expect((await manager.reconcileOnStartup({ runningVersion: '1.1.0', now: () => 200 })).action).toBe('applied')
      expect((await manager.current())?.state).toBe('applied')
    })

    it('generation-managed profile：installGeneration 失败时回滚并标记 failed', async () => {
      const { root, packageRoot, profile, state } = await generationProfileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      state.failNext = true
      const result = await manager.installFromPackage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('profile 依赖更新失败')
      expect(result.error).toContain('generation backend failed')
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('generation-managed profile：宿主缺少 installBundle 时明确失败，不回退旧式 pnpm add', async () => {
      const { root, profileDir, packageRoot } = await generationProfileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, {
        profileDir,
        async install() {
          throw new Error('不应回退旧式 install')
        },
      })
      const result = await manager.installFromPackage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('installBundle')
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    })

    it('profile 缺失工作台依赖时同样明确失败（不猜测安装方式）', async () => {
      const { root, profileDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const manifestPath = join(profileDir, 'package.json')
      await writeFile(manifestPath, `${JSON.stringify({ name: 'dsh-profile-test', private: true, dependencies: {} }, null, 2)}\n`)
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('没有声明')
      expect(state.installs).toHaveLength(0)
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('缺少 pnpm-lock.yaml 时拒绝把安装标为成功', async () => {
      const { root, profileDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      await rm(join(profileDir, 'pnpm-lock.yaml'))
      state.skipLock = true
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('pnpm-lock.yaml')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('lockfile 只在无关位置出现目标 tgz 不算锁定：根 importer 的 specifier / version 必须指向目标', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const oldTgz = join(importsDir, 'dsh-workbench-alflow-1.0.0.tgz')
      const newTgz = join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz')
      state.skipLock = true
      await writeFile(join(profileDir, 'pnpm-lock.yaml'), [
        `# mentions ${newTgz} so a substring check would be fooled`,
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      dsh-workbench-alflow:',
        `        specifier: file:${oldTgz}`,
        `        version: file:${oldTgz}`,
        'packages:',
        `  dsh-workbench-alflow@file:${newTgz}:`,
        '    version: 1.1.0',
        '',
      ].join('\n'), 'utf8')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('根 importer')
      expect(result.error).toContain('specifier')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('安装器声称成功但 node_modules 版本不对：拒绝成功并回滚', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      state.corruptInstalledVersion = '0.0.0'
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('node_modules')
      expect(JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))).toMatchObject({ version: '1.0.0' })
      await expect(readFile(join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz'))).rejects.toThrow()
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('安装器写入后抛错：package.json / pnpm-lock.yaml / imports tgz 与插件文件全部回滚', async () => {
      const { root, profileDir, importsDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      state.throwAfterWrite = true
      const manifestBefore = await readFile(join(profileDir, 'package.json'), 'utf8')
      const lockBefore = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(result.error).toContain('installer crashed')
      expect(await readFile(join(profileDir, 'package.json'), 'utf8')).toBe(manifestBefore)
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
      await expect(readFile(join(importsDir, 'dsh-workbench-alflow-1.1.0.tgz'))).rejects.toThrow()
      expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('校验失败时锁内回滚只恢复本次安装：其它已安装插件的 manifest / lockfile 条目保留', async () => {
      const { root, profileDir, packageRoot, profile, state } = await profileFixture('1.0.0', 'old')
      const manifestPath = join(profileDir, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
      manifest.dependencies['dsh-dutybot'] = 'file:/tmp/dsh-dutybot-0.1.1.tgz'
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      const manifestBefore = await readFile(manifestPath, 'utf8')
      const lockBefore = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
      state.corruptInstalledVersion = '0.0.0'
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      const result = await manager.installFromPackage({ tgzPath: tgz, runningVersion: '1.0.0', now: () => 100 })
      expect(result).toMatchObject({ ok: false, application: 'failed', errorCode: 'update_install_failed' })
      expect(state.verifyCalls).toBeGreaterThan(0)
      expect(await readFile(manifestPath, 'utf8')).toBe(manifestBefore)
      expect(JSON.parse(await readFile(manifestPath, 'utf8')).dependencies['dsh-dutybot']).toBe('file:/tmp/dsh-dutybot-0.1.1.tgz')
      expect(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
      expect(await manager.current()).toMatchObject({ state: 'failed' })
    })

    it('markApplied 必须同时满足 running = 目标、磁盘版本 = 目标、profile pin 一致', async () => {
      const { root, profileDir, importsDir, packageRoot, profile } = await profileFixture('1.0.0', 'old')
      const source = await temp('alflow-hot-source-')
      const tgz = await packCandidate(source, '1.1.0', 'new')
      const manager = new HotUpdateManager(root, packageRoot, profile)
      await manager.installFromPackage({
        tgzPath: tgz,
        expectedSha256: await sha256File(tgz),
        runningVersion: '1.0.0',
        now: () => 100,
      })
      // 运行版本不符：不标 applied。
      expect((await manager.markApplied('1.1.0', { now: () => 110, runningVersion: '1.0.0' }))?.state).toBe('installed')
      // 磁盘版本不符：不标 applied。
      const diskManifest = await readFile(join(packageRoot, 'package.json'), 'utf8')
      await writeFile(join(packageRoot, 'package.json'), `${JSON.stringify({ name: 'dsh-workbench-alflow', version: '1.0.0' })}\n`)
      expect((await manager.markApplied('1.1.0', { now: () => 120, runningVersion: '1.1.0' }))?.state).toBe('installed')
      await writeFile(join(packageRoot, 'package.json'), diskManifest)
      // profile pin 不符（旧 tgz）：不标 applied。
      const profileManifestPath = join(profileDir, 'package.json')
      const profileManifest = await readFile(profileManifestPath, 'utf8')
      const oldProfileManifest = JSON.parse(profileManifest) as { dependencies: Record<string, string> }
      oldProfileManifest.dependencies['dsh-workbench-alflow'] = `file:${join(importsDir, 'dsh-workbench-alflow-1.0.0.tgz')}`
      await writeFile(profileManifestPath, `${JSON.stringify(oldProfileManifest, null, 2)}\n`)
      expect((await manager.markApplied('1.1.0', { now: () => 130, runningVersion: '1.1.0' }))?.state).toBe('installed')
      await writeFile(profileManifestPath, profileManifest)
      expect(await manager.verifyApplied('1.1.0', '1.0.0')).toBe(false)
      expect(await manager.verifyApplied('1.1.0', '1.1.0')).toBe(true)
      expect((await manager.markApplied('1.1.0', { now: () => 140, runningVersion: '1.1.0' }))?.state).toBe('applied')
      expect(await manager.verifyApplied('1.1.0', '1.1.0')).toBe(true)
    })
  })
})
