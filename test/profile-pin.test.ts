import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createProfileSync,
  sanitizePnpmOutput,
  type ProfileChangeResult,
  type ProfilePluginManagerLike,
} from '../src/runtime/profile-pin'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'alflow-profile-sync-'))
  roots.push(dir)
  return dir
}

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
}

const input = (profileDir: string, tgzPath: string, verify: () => Promise<void> = async () => undefined) => ({
  packageName: 'dsh-workbench-alflow',
  version: '1.1.0',
  tgzPath,
  profileDir,
  verify,
})

const baseProfileFiles = {
  manifest: `${JSON.stringify({
    name: 'test-profile',
    private: true,
    dependencies: {
      'dsh-dutybot': 'file:/tmp/dsh-dutybot-0.1.1.tgz',
      'dsh-workbench-alflow': 'file:/tmp/old/dsh-workbench-alflow-1.0.0.tgz',
    },
  }, null, 2)}\n`,
  lock: [
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    dependencies:',
    '      dsh-dutybot:',
    '        specifier: file:/tmp/dsh-dutybot-0.1.1.tgz',
    '        version: file:/tmp/dsh-dutybot-0.1.1.tgz',
    '      dsh-workbench-alflow:',
    '        specifier: file:/tmp/old/dsh-workbench-alflow-1.0.0.tgz',
    '        version: file:/tmp/old/dsh-workbench-alflow-1.0.0.tgz',
    '',
  ].join('\n'),
}

describe('createProfileSync', () => {
  it('用 pluginManager.change + runPnpm 在写锁内安装并校验；不调用 installBundle / HMR reload', async () => {
    let lockHeld = false
    let runLockHeld = false
    let verifyLockHeld = false
    let verifyCalls = 0
    let installBundleCalls = 0
    let reconcileCalls = 0
    const runCalls: Array<{ args: readonly string[]; expected: unknown }> = []
    let changeCall: { request: unknown; reason: string; identity: unknown } | undefined
    const raw = {
      async change(
        operation: (result: ProfileChangeResult) => Promise<string | void>,
        request: { stage: string; target: string; enabled?: boolean },
        reason: string,
        identity?: { target?: string | null; version?: string },
      ) {
        changeCall = { request, reason, identity }
        const result: ProfileChangeResult & { changed: boolean } = {
          changed: false,
          application: 'applied',
          stage: request.stage,
          target: request.target,
          ...(request.enabled === undefined ? {} : { enabled: request.enabled }),
        }
        lockHeld = true
        try {
          const outcome = await operation(result)
          if (outcome !== undefined) result.application = outcome
        } finally {
          lockHeld = false
        }
        return result
      },
      async runPnpm(args: readonly string[], _signal?: AbortSignal, _requestId?: string, expected?: unknown) {
        runLockHeld = lockHeld
        if (!lockHeld) throw new Error('runPnpm 必须在 pluginManager 的写锁内执行')
        runCalls.push({ args, expected })
        return { exitCode: 0 }
      },
      installBundle() {
        installBundleCalls += 1
        throw new Error('installBundle 不应被调用（会触发 HMR reload）')
      },
      reconcileProfile() {
        reconcileCalls += 1
        throw new Error('profile sync 不应触发 HMR reconcile')
      },
    }
    const pluginManager = raw as unknown as ProfilePluginManagerLike
    const profileDir = await temp()
    await put(join(profileDir, 'package.json'), baseProfileFiles.manifest)
    await put(join(profileDir, 'pnpm-lock.yaml'), baseProfileFiles.lock)
    const profilePin = createProfileSync({ profileDir, getPluginManager: () => pluginManager })
    const result = await profilePin.install(input(profileDir, '/Users/example/.dsh/imports/dsh-workbench-alflow-1.1.0.tgz', async () => {
      verifyCalls += 1
      verifyLockHeld = lockHeld
    }))
    expect(result).toEqual({ ok: true })
    expect(changeCall).toEqual({
      request: { stage: 'install', target: 'dsh-workbench-alflow', enabled: false },
      reason: 'install',
      identity: { target: 'dsh-workbench-alflow', version: '1.1.0' },
    })
    expect(runCalls).toEqual([{
      args: ['add', 'file:/Users/example/.dsh/imports/dsh-workbench-alflow-1.1.0.tgz'],
      expected: { name: 'dsh-workbench-alflow', version: '1.1.0' },
    }])
    expect(runLockHeld).toBe(true)
    expect(verifyCalls).toBe(1)
    expect(verifyLockHeld).toBe(true)
    expect(installBundleCalls).toBe(0)
    expect(reconcileCalls).toBe(0)
    // Contract: the DSH manager fixture exposes the locked entry points.
    expect(typeof raw.change).toBe('function')
    expect(typeof raw.runPnpm).toBe('function')
  })

  it('pluginManager 尚未激活（getter 返回 undefined）时失败关闭，不调用任何 pnpm', async () => {
    const profileDir = await temp()
    let resolutions = 0
    const profilePin = createProfileSync({
      profileDir,
      getPluginManager: () => {
        resolutions += 1
        return undefined
      },
    })
    const result = await profilePin.install(input(profileDir, '/tmp/dsh-workbench-alflow-1.1.0.tgz'))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('pluginManager')
    expect(result.error).toContain('pnpm')
    expect(resolutions).toBe(1)
  })

  it('每次安装都重新解析 pluginManager：稍后出现的 manager 会被采用', async () => {
    const profileDir = await temp()
    await put(join(profileDir, 'package.json'), baseProfileFiles.manifest)
    await put(join(profileDir, 'pnpm-lock.yaml'), baseProfileFiles.lock)
    let manager: ProfilePluginManagerLike | undefined
    let changeCalls = 0
    const live: ProfilePluginManagerLike = {
      async change(operation, request) {
        changeCalls += 1
        const result: ProfileChangeResult = { application: 'applied', stage: request.stage, target: request.target }
        const outcome = await operation(result)
        if (outcome !== undefined) result.application = outcome
        return result
      },
      async runPnpm() {
        return { exitCode: 0 }
      },
    }
    const profilePin = createProfileSync({ profileDir, getPluginManager: () => manager })
    const first = await profilePin.install(input(profileDir, '/tmp/dsh-workbench-alflow-1.1.0.tgz'))
    expect(first.ok).toBe(false)
    expect(first.error).toContain('pluginManager')
    manager = live
    const second = await profilePin.install(input(profileDir, '/tmp/dsh-workbench-alflow-1.1.0.tgz'))
    expect(second).toEqual({ ok: true })
    expect(changeCalls).toBe(1)
  })

  it('pluginManager 缺少 change/runPnpm 时显式失败，不调用 installBundle', async () => {
    const profileDir = await temp()
    let installBundleCalls = 0
    const raw = {
      installBundle() {
        installBundleCalls += 1
        return { application: 'applied' }
      },
    }
    const profilePin = createProfileSync({
      profileDir,
      getPluginManager: () => raw as unknown as ProfilePluginManagerLike,
    })
    const result = await profilePin.install(input(profileDir, '/tmp/dsh-workbench-alflow-1.1.0.tgz'))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('change/runPnpm')
    expect(installBundleCalls).toBe(0)
  })

  it('校验失败在写锁内回滚 package.json / lockfile，并保留其它已安装插件条目', async () => {
    const profileDir = await temp()
    const manifestPath = join(profileDir, 'package.json')
    const lockPath = join(profileDir, 'pnpm-lock.yaml')
    await put(manifestPath, baseProfileFiles.manifest)
    await put(lockPath, baseProfileFiles.lock)
    let lockHeld = false
    let verifyLockHeld = false
    let rollbackObservedLockHeld = false
    let manifestSeenAfterOperation = ''
    let lockSeenAfterOperation = ''
    const raw = {
      async change(
        operation: (result: ProfileChangeResult) => Promise<string | void>,
        request: { stage: string; target: string },
      ) {
        const result: ProfileChangeResult = { application: 'applied', stage: request.stage, target: request.target }
        lockHeld = true
        try {
          const outcome = await operation(result)
          if (outcome !== undefined) result.application = outcome
        } catch (error) {
          result.application = 'failed'
          result.error = { code: 'operation-error', diagnostic: error instanceof Error ? error.message : String(error) }
        } finally {
          // Still inside the simulated lock: observe what the installer left behind.
          rollbackObservedLockHeld = lockHeld
          manifestSeenAfterOperation = await readFile(manifestPath, 'utf8')
          lockSeenAfterOperation = await readFile(lockPath, 'utf8')
          lockHeld = false
        }
        return result
      },
      async runPnpm(args: readonly string[]) {
        if (!lockHeld) throw new Error('runPnpm 必须在写锁内执行')
        // Simulate pnpm add: rewrite the workbench dependency while preserving
        // the other plugin entry that was installed before this operation.
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
          dependencies: Record<string, string>
        }
        manifest.dependencies['dsh-workbench-alflow'] = 'file:/Users/example/.dsh/imports/dsh-workbench-alflow-1.1.0.tgz'
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
        await writeFile(lockPath, `${baseProfileFiles.lock.replaceAll('1.0.0', '1.1.0')}`, 'utf8')
        expect(args).toEqual(['add', 'file:/Users/example/.dsh/imports/dsh-workbench-alflow-1.1.0.tgz'])
        return { exitCode: 0 }
      },
    }
    const profilePin = createProfileSync({
      profileDir,
      getPluginManager: () => raw as unknown as ProfilePluginManagerLike,
    })
    const result = await profilePin.install(input(
      profileDir,
      '/Users/example/.dsh/imports/dsh-workbench-alflow-1.1.0.tgz',
      async () => {
        verifyLockHeld = lockHeld
        throw new Error('verify failed inside lock')
      },
    ))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('verify failed inside lock')
    expect(verifyLockHeld).toBe(true)
    expect(rollbackObservedLockHeld).toBe(true)
    // Restored before the lock was released, with the other plugin intact.
    expect(manifestSeenAfterOperation).toBe(baseProfileFiles.manifest)
    expect(lockSeenAfterOperation).toBe(baseProfileFiles.lock)
    expect(JSON.parse(await readFile(manifestPath, 'utf8')).dependencies['dsh-dutybot'])
      .toBe('file:/tmp/dsh-dutybot-0.1.1.tgz')
    expect(await readFile(manifestPath, 'utf8')).toBe(baseProfileFiles.manifest)
    expect(await readFile(lockPath, 'utf8')).toBe(baseProfileFiles.lock)
  })

  it('change/runPnpm 报错时清理并限制输出，不回退 pnpm / installBundle', async () => {
    const profileDir = await temp()
    await put(join(profileDir, 'package.json'), baseProfileFiles.manifest)
    await put(join(profileDir, 'pnpm-lock.yaml'), baseProfileFiles.lock)
    let installBundleCalls = 0
    const pluginManager: ProfilePluginManagerLike = {
      async change(operation, request) {
        const result: ProfileChangeResult = { application: 'applied', stage: request.stage, target: request.target }
        try {
          const outcome = await operation(result)
          if (outcome !== undefined) result.application = outcome
        } catch (error) {
          result.application = 'failed'
          result.error = { code: 'operation-error', diagnostic: error instanceof Error ? error.message : String(error) }
        }
        return result
      },
      async runPnpm() {
        return {
          exitCode: 1,
          output: '\u001b[31mfatal\u001b[0m https://user:secret@example.test/pkg token=abc123 ' + 'x'.repeat(5000),
        }
      },
    }
    const raw = { ...pluginManager, installBundle() { installBundleCalls += 1 } }
    const profilePin = createProfileSync({
      profileDir,
      getPluginManager: () => raw as unknown as ProfilePluginManagerLike,
    })
    const result = await profilePin.install(input(profileDir, '/tmp/dsh-workbench-alflow-1.1.0.tgz'))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('pnpm add 失败')
    expect(result.error).not.toContain('\u001b[')
    expect(result.error).not.toContain('user:secret@')
    expect(result.error).not.toContain('abc123')
    expect(result.error?.length ?? 0).toBeLessThan(2400)
    expect(installBundleCalls).toBe(0)
  })

  it('change 返回 applied（例如误用 installBundle 的重载结果）时拒绝当作成功', async () => {
    const profileDir = await temp()
    const pluginManager: ProfilePluginManagerLike = {
      async change() {
        return { application: 'applied' }
      },
      async runPnpm() {
        return { exitCode: 0 }
      },
    }
    const profilePin = createProfileSync({ profileDir, getPluginManager: () => pluginManager })
    const result = await profilePin.install(input(profileDir, '/tmp/dsh-workbench-alflow-1.1.0.tgz'))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('非预期状态')
  })

  it('generation profile：installGeneration 调 pluginManager.installBundle（replace=true），不走 change/runPnpm', async () => {
    const profileDir = await temp()
    const calls: Array<{ spec: string; options: unknown }> = []
    const raw = {
      async installBundle(spec: string, options?: unknown) {
        calls.push({ spec, options })
        return { application: 'restart-required', bundle: 'dsh-workbench-alflow', version: '1.1.0' }
      },
      async change() {
        throw new Error('generation 安装不应调用 change')
      },
      async runPnpm() {
        throw new Error('generation 安装不应调用 runPnpm')
      },
    }
    const profilePin = createProfileSync({
      profileDir,
      getPluginManager: () => raw as unknown as ProfilePluginManagerLike,
    })
    const result = await profilePin.installGeneration!({
      packageName: 'dsh-workbench-alflow',
      version: '1.1.0',
      tgzPath: '/tmp/dsh-workbench-alflow-1.1.0.tgz',
      profileDir,
    })
    expect(result).toEqual({ ok: true })
    expect(calls).toEqual([{
      spec: 'file:/tmp/dsh-workbench-alflow-1.1.0.tgz',
      options: { expectedName: 'dsh-workbench-alflow', expectedVersion: '1.1.0', replace: true },
    }])
  })

  it('generation profile：缺少 installBundle 时明确失败，不回退 pnpm add', async () => {
    const profileDir = await temp()
    let runPnpmCalls = 0
    const profilePin = createProfileSync({
      profileDir,
      getPluginManager: () => ({
        async change() {
          return { application: 'applied' }
        },
        async runPnpm() {
          runPnpmCalls += 1
          return { exitCode: 0 }
        },
      }) as unknown as ProfilePluginManagerLike,
    })
    const result = await profilePin.installGeneration!({
      packageName: 'dsh-workbench-alflow',
      version: '1.1.0',
      tgzPath: '/tmp/dsh-workbench-alflow-1.1.0.tgz',
      profileDir,
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('installBundle')
    expect(runPnpmCalls).toBe(0)
  })

  it('generation profile：installBundle 返回 failed/cancelled 或版本不匹配时拒绝成功', async () => {
    const profileDir = await temp()
    let outcome: { application: string; bundle?: string; version?: string } = {
      application: 'failed',
    }
    const profilePin = createProfileSync({
      profileDir,
      getPluginManager: () => ({
        async installBundle() {
          return outcome
        },
      }) as unknown as ProfilePluginManagerLike,
    })
    const input = {
      packageName: 'dsh-workbench-alflow',
      version: '1.1.0',
      tgzPath: '/tmp/dsh-workbench-alflow-1.1.0.tgz',
      profileDir,
    }
    const failed = await profilePin.installGeneration!(input)
    expect(failed.ok).toBe(false)
    expect(failed.error).toContain('failed')
    outcome = { application: 'restart-required', bundle: 'other-package', version: '1.1.0' }
    const wrongBundle = await profilePin.installGeneration!(input)
    expect(wrongBundle.ok).toBe(false)
    expect(wrongBundle.error).toContain('包不匹配')
    outcome = { application: 'restart-required', bundle: 'dsh-workbench-alflow', version: '9.9.9' }
    const wrongVersion = await profilePin.installGeneration!(input)
    expect(wrongVersion.ok).toBe(false)
    expect(wrongVersion.error).toContain('版本不匹配')
  })
})

describe('sanitizePnpmOutput', () => {
  it('去除 ANSI / 控制字符、脱敏凭证并限制长度', () => {
    const raw = '\u001b[31merror\u001b[0m https://user:pass@host/x token=abc password=xyz '
      + 'Bearer abc.def ' + 'y'.repeat(4000) + '\u0000'
    const clean = sanitizePnpmOutput(raw)
    expect(clean).toContain('error')
    expect(clean).not.toContain('\u001b[')
    expect(clean).not.toContain('user:pass@')
    expect(clean).not.toContain('token=abc')
    expect(clean).not.toContain('password=xyz')
    expect(clean).not.toContain('abc.def')
    expect(clean).not.toContain('\u0000')
    expect(clean.length).toBeLessThanOrEqual(2001)
  })
})
