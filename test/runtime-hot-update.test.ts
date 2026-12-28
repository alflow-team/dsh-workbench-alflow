import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { HotUpdateManager, renameWithRetry, sha256File, type HotUpdateHmr } from '../src/runtime/hot-update'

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
    expect(await manager.markApplied('1.1.0', { now: () => 140 })).toMatchObject({ state: 'applied', appliedAt: 140 })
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
    expect((await manager.markApplied('1.1.0', { now: () => 140 }))?.state).toBe('applied')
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
})
