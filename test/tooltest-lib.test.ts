import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
// @ts-ignore — 纯 ESM 运行器没有类型声明
import { createTarGz, readTarGz, globToRegExp, realResolve, maskSecrets, validateBuildId, assertInsideRoot, TooltestError } from '../scripts/tooltest/lib/util.mjs'
// @ts-ignore
import { loadConfig } from '../scripts/tooltest/lib/config.mjs'
// @ts-ignore
import { resolveRollbackTarget, selectPrunableBuilds } from '../scripts/tooltest/lib/state.mjs'
// @ts-ignore
import { sanitizeSyncState } from '../scripts/tooltest/lib/snapshot.mjs'
// @ts-ignore
import { dshEnv } from '../scripts/tooltest/adapters/dsh-plugin.mjs'

describe('tooltest 工具函数', () => {
  it('createTarGz / readTarGz 往返，能读 npm 包的 package/ 前缀', () => {
    const tgz = createTarGz({
      'package/package.json': JSON.stringify({ name: 'x', version: '1.0.0' }),
      'package/server.mjs': 'export {}\n',
    })
    const entries = readTarGz(tgz)
    expect([...entries.keys()].sort()).toEqual(['package/package.json', 'package/server.mjs'])
    expect(JSON.parse(entries.get('package/package.json').toString()).version).toBe('1.0.0')
  })

  it('globToRegExp 只支持 * 且不跨目录', () => {
    const re = globToRegExp('dsh-workbench-alflow-*.tgz')
    expect(re.test('dsh-workbench-alflow-1.36.41.tgz')).toBe(true)
    expect(re.test('other-1.0.0.tgz')).toBe(false)
    expect(re.test('a/b.tgz')).toBe(false)
  })

  it('selectPrunableBuilds：最近 N 个成功构建 + current 永不删', () => {
    const history = [
      { buildId: 'a', status: 'superseded', action: 'deploy', createdAt: '2026-01-01T00:00:00.000Z' },
      { buildId: 'b', status: 'superseded', action: 'deploy', createdAt: '2026-01-02T00:00:00.000Z' },
      { buildId: 'c', status: 'current', action: 'deploy', createdAt: '2026-01-03T00:00:00.000Z' },
    ]
    expect(selectPrunableBuilds(history, { buildId: 'c' }, 2)).toEqual(['a'])
    // 即使 retain=1 把 current 放在更早的位置也不删
    expect(selectPrunableBuilds(history, { buildId: 'a' }, 1)).toEqual(['b'])
  })

  it('resolveRollbackTarget：默认回 previousBuildId；指定 buildId 不存在时报错', () => {
    const history = [
      { id: 'r1', buildId: 'a', status: 'superseded', action: 'deploy' },
      { id: 'r2', buildId: 'b', status: 'current', action: 'deploy', previousBuildId: 'a' },
    ]
    const current = { buildId: 'b', recordId: 'r2', previousBuildId: 'a' }
    expect(resolveRollbackTarget(history, current, undefined).buildId).toBe('a')
    expect(resolveRollbackTarget(history, current, 'a').buildId).toBe('a')
    expect(() => resolveRollbackTarget(history, current, 'zzz')).toThrow(/不存在/)
    expect(() => resolveRollbackTarget(history, current, 'b')).toThrow(/已经是/)
  })
})

describe('tooltest 配置校验 / 隔离护栏', () => {
  function writeConfig(dir: string, overrides: Record<string, unknown> = {}): string {
    const file = path.join(dir, 'tooltest.config.json')
    const config = {
      schemaVersion: 1,
      name: 'x',
      adapter: 'http-app',
      build: { cwd: '.', command: 'true', pack: 'true', artifact: '*.tgz' },
      instance: { root: path.join(dir, 'instance'), dshHome: 'dsh-home', profile: 'p', host: '127.0.0.1', port: 51999 },
      guard: { protectedPaths: [path.join(dir, 'live-dsh')] },
      ...overrides,
    }
    fs.writeFileSync(file, JSON.stringify(config))
    return file
  }

  it('拒绝 root 落在受保护目录内（含符号链接解析）且不创建目录', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tooltest-cfg-'))
    try {
      const live = path.join(dir, 'live-dsh')
      await fsp.mkdir(live)
      await fsp.symlink(live, path.join(dir, 'link'))
      const file = writeConfig(dir)
      expect(() => loadConfig(file, { overrides: { root: path.join(live, 'instance') } })).toThrow(/隔离护栏/)
      expect(() => loadConfig(file, { overrides: { root: path.join(dir, 'link', 'instance') } })).toThrow(/隔离护栏/)
      await expect(fsp.readdir(live)).resolves.toEqual([])
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('拒绝不受支持的 adapter / 缺字段 / 非法端口', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tooltest-cfg2-'))
    try {
      expect(() => loadConfig(writeConfig(dir, { adapter: 'nope' }))).toThrow(/adapter/)
      expect(() => loadConfig(writeConfig(dir, { name: '' }))).toThrow(/name/)
      expect(() => loadConfig(writeConfig(dir, { instance: { root: path.join(dir, 'i'), dshHome: 'd', profile: 'p', host: '127.0.0.1', port: 70000 } }))).toThrow(/port/)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('instance.dataDir 必须是非空相对子目录（空串 / . / .. / 绝对路径 / null 被拒）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tooltest-cfg3-'))
    try {
      const instance = { root: path.join(dir, 'i'), dshHome: 'dsh-home', profile: 'p', host: '127.0.0.1', port: 51999 }
      for (const dataDir of ['', '   ', '.', './', '..', '../outside', 'a/../b', '/tmp/absolute', '~/x']) {
        expect(
          () => loadConfig(writeConfig(dir, { instance: { ...instance, dataDir } })),
          `dataDir=${JSON.stringify(dataDir)} 应被拒`,
        ).toThrow(/dataDir/)
      }
      // 显式 null 不当作缺省：否则「必须是非空字符串」的校验口径不一致（N4）
      expect(() => loadConfig(writeConfig(dir, { instance: { ...instance, dataDir: null } }))).toThrow(/dataDir/)
      expect(() => loadConfig(writeConfig(dir, { instance: { ...instance, dataDir: 123 } }))).toThrow(/dataDir/)
      expect(() => loadConfig(writeConfig(dir, { instance: { ...instance, dataDir: ['x'] } }))).toThrow(/dataDir/)
      // 只有 undefined（不写 dataDir）才走默认值
      const defaulted = loadConfig(writeConfig(dir, { instance: { ...instance } }))
      expect(defaulted.paths.dataDir).toBe(path.join(await fsp.realpath(dir), 'i', 'dsh-home', 'alflow-workbench'))
      const ok = loadConfig(writeConfig(dir, { instance: { ...instance, dataDir: 'alflow-workbench' } }))
      expect(ok.paths.dataDir).toBe(path.join(await fsp.realpath(dir), 'i', 'dsh-home', 'alflow-workbench'))
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('guard.protectedPaths 只能追加：空数组也不能移除默认的 ~/.dsh 护栏', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tooltest-cfg4-'))
    const previousHome = process.env.HOME
    try {
      process.env.HOME = dir
      await fsp.mkdir(path.join(dir, '.dsh', 'profiles', 'desktop'), { recursive: true })
      const file = writeConfig(dir, {
        guard: { protectedPaths: [] },
        instance: { root: path.join(dir, 'instance'), dshHome: 'dsh-home', profile: 'p', host: '127.0.0.1', port: 51999 },
      })
      const loaded = loadConfig(file)
      expect(loaded.guarded).toContain(await fsp.realpath(path.join(dir, '.dsh')))
      expect(loaded.guarded).toContain(await fsp.realpath(path.join(dir, '.dsh', 'profiles', 'desktop')))
      expect(() => loadConfig(file, { overrides: { root: path.join(dir, '.dsh', 'instance') } })).toThrow(/隔离护栏/)
      // 配置追加的保护路径仍然生效
      await fsp.mkdir(path.join(dir, 'extra-live'))
      const extra = writeConfig(dir, { guard: { protectedPaths: [path.join(dir, 'extra-live')] } })
      expect(loadConfig(extra).guarded).toContain(await fsp.realpath(path.join(dir, 'extra-live')))
    } finally {
      process.env.HOME = previousHome
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('realResolve 解析符号链接；不存在的尾部原样拼回', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tooltest-real-'))
    try {
      const target = path.join(dir, 'target')
      await fsp.mkdir(target)
      await fsp.symlink(target, path.join(dir, 'link'))
      expect(realResolve(path.join(dir, 'link', 'not-yet', 'x'))).toBe(path.join(await fsp.realpath(target), 'not-yet', 'x'))
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('tooltest r4 安全修复回归（F1–F3 无写入断言）', () => {
  function baseConfig(dir: string, instanceOverride: Record<string, unknown> = {}) {
    return {
      schemaVersion: 1,
      name: 'x',
      adapter: 'http-app',
      build: { cwd: '.', command: 'true', pack: 'true', artifact: '*.tgz' },
      instance: {
        root: path.join(dir, 'instance'), dshHome: 'dsh-home', profile: 'p',
        host: '127.0.0.1', port: 51999, ...instanceOverride,
      },
      guard: { protectedPaths: [path.join(dir, 'live-dsh')] },
    }
  }

  it('F1：instance.env 保留键 → CONFIG_INVALID（loadConfig 阶段拒绝、零写入）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tooltest-r4-env-'))
    try {
      for (const key of ['DSH_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR', 'ALFLOW_WORKBENCH_AUTO_UPDATE']) {
        const file = path.join(dir, `reserved-${key}.json`)
        fs.writeFileSync(file, JSON.stringify(baseConfig(dir, { env: { [key]: '~/.dsh' } })))
        expect(() => loadConfig(file), key).toThrow(/保留键/)
        expect(() => loadConfig(file), key).toThrow(/CONFIG_INVALID|instance\.env/)
      }
      // 普通 env 值允许；保留键被拒时什么目录都没建
      expect(fs.existsSync(path.join(dir, 'instance'))).toBe(false)
      const okFile = path.join(dir, 'ok.json')
      fs.writeFileSync(okFile, JSON.stringify(baseConfig(dir, { env: { SOME_FLAG: '1' } })))
      expect(loadConfig(okFile).config.instance.env.SOME_FLAG).toBe('1')
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('F1：dshEnv 剔除继承的 DSH_* 并固定隔离值与 pnpm store（值支持 ~ 展开）', () => {
    const ctx = {
      env: {
        PATH: '/bin',
        HOME: process.env.HOME,
        DSH_HOME: '/live/.dsh',
        DSH_PROFILE: 'desktop',
        DSH_PROFILE_DIR: '/live/.dsh/profiles/desktop',
        DSH_INSTALL_DIR: '/live/app/dsh',
        ALFLOW_WORKBENCH_AUTO_UPDATE: 'on',
      },
      config: { instance: { env: { FOO: '~/cache', ALFLOW_BASE: 'http://127.0.0.1:1' } } },
      paths: { dshHome: '/tmp/tooltest-inst/dsh-home', root: '/tmp/tooltest-inst' },
    }
    const env = dshEnv(ctx)
    expect(env.DSH_HOME).toBe('/tmp/tooltest-inst/dsh-home')
    expect(env.ALFLOW_WORKBENCH_AUTO_UPDATE).toBe('off')
    expect(env.DSH_PROFILE).toBeUndefined()
    expect(env.DSH_PROFILE_DIR).toBeUndefined()
    expect(env.DSH_INSTALL_DIR).toBeUndefined()
    expect(env.FOO).toBe(path.join(process.env.HOME ?? '', 'cache'))
    expect(env.ALFLOW_BASE).toBe('http://127.0.0.1:1')
    expect(env.npm_config_store_dir).toBe(path.join('/tmp/tooltest-inst', '.pnpm-store'))
    expect(env.PATH).toBe('/bin')
  })

  it('F1/F3：错误文本里的 ?token= / Bearer 被掩码；validateBuildId / assertInsideRoot 拒绝越界', () => {
    const token = 'abcDEF1234567890abcdefghijklmnopqrstuvwxyz'
    const raw = `http://127.0.0.1:51900/?token=${token}&x=1 Authorization: Bearer ${token}`
    const masked = maskSecrets(raw)
    expect(masked).not.toContain(token)
    expect(masked).toContain('token=***')
    expect(new TooltestError(`boom ${raw}`, 'X').message).not.toContain(token)

    expect(validateBuildId('5fb9ad23-1234abcd')).toBe('5fb9ad23-1234abcd')
    for (const bad of ['../../pwn', 'a/b', 'a\\b', '.hidden', '..', '.', '', 'x..y']) {
      expect(() => validateBuildId(bad), JSON.stringify(bad)).toThrow(/buildId/)
    }
    const root = path.join(os.tmpdir(), 'tooltest-assert-root')
    expect(assertInsideRoot(root, path.join(root, 'builds', 'a'), 'x')).toBe(path.join(root, 'builds', 'a'))
    expect(() => assertInsideRoot(root, path.join(root, '..', 'outside'), 'x')).toThrow(/root 之外/)
    expect(() => assertInsideRoot(root, root, 'x')).toThrow(/root 之外/)
  })

  it('F2：sanitizeSyncState 对 index.json / index.json.bak / backups/index.json 同构数据同样清洗', () => {
    const shape = () => ({
      format: 2,
      revision: 1,
      state: {
        settings: {
          syncEnabled: true,
          syncServerUrl: 'https://example.com/sync',
          syncProjectIds: ['p1'],
          diskWarnBytes: 5,
        },
        devices: [{ id: 'd' }],
        syncState: { token: 's' },
        onlineLeases: [{ id: 'l' }],
      },
    })
    for (const name of ['index.json', 'index.json.bak', 'backups/index.json']) {
      const data = shape()
      const stats = { redactions: 0, paths: new Set<string>() }
      expect(sanitizeSyncState(data, stats), name).toBe(true)
      expect(data.state.settings.syncEnabled).toBe(false)
      expect(data.state.settings.syncServerUrl).toBe('')
      expect(data.state.settings.syncProjectIds).toEqual([])
      expect(data.state.settings.diskWarnBytes).toBe(5)
      expect('devices' in data.state).toBe(false)
      expect('syncState' in data.state).toBe(false)
      expect('onlineLeases' in data.state).toBe(false)
      expect(stats.redactions).toBe(1)
    }
    const untouched = { state: { settings: { diskWarnBytes: 5 } } }
    expect(sanitizeSyncState(untouched)).toBe(false)
    expect(untouched.state.settings).toEqual({ diskWarnBytes: 5 })
  })

  it('F6/F7：host 必须 loopback（可显式 allowRemote）；默认保护列表含插件 homedir 兜底', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tooltest-r4-host-'))
    const previousHome = process.env.HOME
    try {
      const file = path.join(dir, 'host.json')
      fs.writeFileSync(file, JSON.stringify(baseConfig(dir, { host: '0.0.0.0' })))
      expect(() => loadConfig(file)).toThrow(/loopback/)
      fs.writeFileSync(file, JSON.stringify(baseConfig(dir, { host: '0.0.0.0', allowRemote: true })))
      expect(loadConfig(file).config.instance.host).toBe('0.0.0.0')
      fs.writeFileSync(file, JSON.stringify(baseConfig(dir, { host: '0.0.0.0' })))
      expect(loadConfig(file, { overrides: { allowRemote: true } }).config.instance.allowRemote).toBe(true)
      expect(() => loadConfig(file)).toThrow(/loopback/)

      process.env.HOME = dir
      const realDir = await fsp.realpath(dir)
      fs.writeFileSync(file, JSON.stringify({ ...baseConfig(dir), guard: { protectedPaths: [] } }))
      const loaded = loadConfig(file)
      expect(loaded.guarded).toContain(path.join(realDir, '.alflow-workbench'))
      expect(loaded.guarded).toContain(path.join(realDir, 'alflow', 'repos'))
    } finally {
      process.env.HOME = previousHome
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})
