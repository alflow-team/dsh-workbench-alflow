import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

  it('Host 代码或运行时资源变化时拒绝原地热替换，保留旧 Host 并要求重启', async () => {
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
      ok: false,
      application: 'restart-required',
      restartReason: 'runtime-change',
      version: '1.1.0',
    })
    expect(hmr.calls).toEqual([])
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
    expect(await readFile(join(packageRoot, 'lib/client.js'), 'utf8')).toContain('old')
    expect(await readFile(join(packageRoot, 'roles/skills/main.md'), 'utf8')).toContain('old old')
    expect((await manager.current())?.state).toBe('staged')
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

  it('does not overwrite the running package when DSH HMR is unavailable', async () => {
    const { root, packageRoot } = await fixture('1.0.0', 'old')
    const source = await temp('alflow-hot-source-')
    const tgz = await packCandidate(source, '1.1.0', 'new')
    const result = await new HotUpdateManager(root, packageRoot).installFromPackage({ tgzPath: tgz })
    expect(result).toMatchObject({ ok: false, application: 'restart-required', restartReason: 'no-hmr' })
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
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
    const result = await new HotUpdateManager(root, packageRoot).installFromPackage({
      tgzPath: tgz,
      hmr: fakeHmr(),
      now: () => 100,
    })
    expect(result).toMatchObject({ ok: false, application: 'restart-required', restartReason: 'dependency-change' })
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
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
    expect(result).toMatchObject({ ok: false, application: 'restart-required', restartReason: 'dependency-change' })
    expect(await readFile(join(packageRoot, 'dsh/server.js'), 'utf8')).toContain('old')
  })
})
