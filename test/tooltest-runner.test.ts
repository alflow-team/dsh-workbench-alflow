import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
// @ts-ignore — tooltest 运行器是零依赖的纯 ESM（不出现在 tsconfig 的 include 里）
import { runTooltest } from '../scripts/tooltest/lib/runner.mjs'
// @ts-ignore
import { createTarGz } from '../scripts/tooltest/lib/util.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const toolRoot = path.resolve(here, '../scripts/tooltest')
const exampleDir = path.join(toolRoot, 'examples', 'mini-http-tool')

let tmp = ''
let repo = ''
let configPath = ''

function git(args: string[]) {
  return execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'tooltest',
      GIT_AUTHOR_EMAIL: 'tooltest@example.invalid',
      GIT_COMMITTER_NAME: 'tooltest',
      GIT_COMMITTER_EMAIL: 'tooltest@example.invalid',
    },
  })
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

interface RunResult { code: number; out: string; err: string }

async function run(argv: string[], root: string, port: number): Promise<RunResult> {
  return runConfig(configPath, argv, root, port)
}

async function runConfig(configFile: string, argv: string[], root: string, port: number): Promise<RunResult> {
  const out: string[] = []
  const err: string[] = []
  const code = await runTooltest([...argv, '--config', configFile, '--root', root, '--port', String(port)], {
    cwd: tmp,
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    env: process.env,
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

function readJson<T = any>(file: string): T {
  return JSON.parse(fsSync.readFileSync(file, 'utf8'))
}

async function bumpVersion(version: string) {
  const pkgFile = path.join(repo, 'examples', 'mini-http-tool', 'package.json')
  const pkg = readJson(pkgFile)
  pkg.version = version
  await fs.writeFile(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`)
  git(['add', '-A'])
  git(['commit', '-q', '-m', `bump ${version}`])
}

async function makeTgz(version: string, dest: string): Promise<string> {
  const pkg = JSON.stringify({ name: 'mini-http-tool', version, type: 'module' })
  const server = await fs.readFile(path.join(exampleDir, 'server.mjs'), 'utf8')
  const tgz = createTarGz({
    'package/package.json': pkg,
    'package/server.mjs': server,
  })
  await fs.writeFile(dest, tgz)
  return dest
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tooltest-e2e-'))
  repo = path.join(tmp, 'repo')
  await fs.mkdir(path.join(repo, 'examples'), { recursive: true })
  await fs.cp(exampleDir, path.join(repo, 'examples', 'mini-http-tool'), { recursive: true })
  await fs.mkdir(path.join(repo, 'lib'), { recursive: true })
  await fs.copyFile(path.join(toolRoot, 'lib', 'util.mjs'), path.join(repo, 'lib', 'util.mjs'))
  configPath = path.join(repo, 'tooltest.config.json')
  await fs.writeFile(configPath, `${JSON.stringify({
    schemaVersion: 1,
    name: 'mini-http-tool',
    adapter: 'http-app',
    build: {
      repo: '.',
      cwd: 'examples/mini-http-tool',
      command: 'node build.mjs',
      pack: 'node -e "process.exit(0)"',
      artifact: 'mini-http-tool-*.tgz',
      timeoutMs: 60000,
    },
    instance: {
      root: '~/.alflow-tooltest/mini-http-tool-test',
      dshHome: 'dsh-home',
      profile: 'mini-http-tool',
      host: '127.0.0.1',
      port: 51910,
    },
    adapterConfig: { fingerprintFile: 'server.mjs', entry: 'server.mjs' },
    health: { timeoutMs: 15000, intervalMs: 100 },
    state: { retainBuilds: 2 },
    guard: { protectedPaths: ['~/.dsh'] },
  }, null, 2)}\n`)
  git(['init', '-q'])
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'init'])
})

afterAll(async () => {
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

describe('tooltest runner：第二工具示例（http-app 适配器）', () => {
  it(
    '走通 build → deploy → verify → rollback → down/up → clean（同一运行器，配置接入）',
    async () => {
      const root = path.join(tmp, 'instance-main')
      const port = await freePort()
      let r = await run(['deploy', '--ref', 'HEAD'], root, port)
      expect(r.code, r.err + r.out).toBe(0)
      expect(r.out).toContain('部署成功')

      r = await run(['status', '--json'], root, port)
      expect(r.code, r.err).toBe(0)
      let status = JSON.parse(r.out)
      expect(status.running).toBe(true)
      expect(status.current.version).toBe('0.1.0')
      expect(status.health.ok).toBe(true)
      expect(status.health.loadedVersion).toBe('0.1.0')
      expect(status.health.fingerprint.match).toBe(true)

      const historyA = JSON.parse((await run(['history', '--json'], root, port)).out) as any[]
      expect(historyA).toHaveLength(1)
      expect(historyA[0].commit).toMatch(/^[0-9a-f]{40}$/)
      expect(historyA[0].sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(historyA[0].status).toBe('current')
      expect(historyA[0].action).toBe('deploy')
      expect(historyA[0].verify.ok).toBe(true)

      r = await run(['verify', '--json'], root, port)
      expect(r.code, r.err).toBe(0)
      expect(JSON.parse(r.out).loadedVersion).toBe('0.1.0')

      // 版本 0.2.0 → build B
      await bumpVersion('0.2.0')
      r = await run(['deploy', '--ref', 'HEAD'], root, port)
      expect(r.code, r.err + r.out).toBe(0)
      let history = JSON.parse((await run(['history', '--json'], root, port)).out) as any[]
      expect(history).toHaveLength(2)
      const buildA = history[0].buildId as string
      const buildB = history[1].buildId as string
      expect(history[0].status).toBe('superseded')
      expect(history[1].status).toBe('current')
      expect(history[1].previousBuildId).toBe(buildA)
      expect(history[1].version).toBe('0.2.0')

      r = await run(['verify', '--json'], root, port)
      expect(JSON.parse(r.out).loadedVersion).toBe('0.2.0')

      // rollback 不带参数 → 上一版 A
      r = await run(['rollback'], root, port)
      expect(r.code, r.err + r.out).toBe(0)
      r = await run(['verify', '--json'], root, port)
      expect(JSON.parse(r.out).loadedVersion).toBe('0.1.0')
      history = JSON.parse((await run(['history', '--json'], root, port)).out) as any[]
      expect(history.at(-1).action).toBe('rollback')
      expect(history.at(-1).buildId).toBe(buildA)
      expect(history.at(-1).status).toBe('current')
      expect(history.at(-1).previousBuildId).toBe(buildB)
      expect(history.find((row: any) => row.buildId === buildB && row.action === 'deploy').status).toBe('rolledback')

      // rollback 指定 buildId → 切回 B
      r = await run(['rollback', buildB], root, port)
      expect(r.code, r.err + r.out).toBe(0)
      expect(JSON.parse((await run(['verify', '--json'], root, port)).out).loadedVersion).toBe('0.2.0')

      // 不存在的 buildId：报错，current 不变
      r = await run(['rollback', 'no-such-build'], root, port)
      expect(r.code).toBe(1)
      expect(r.err).toContain('不存在')
      expect(JSON.parse((await run(['verify', '--json'], root, port)).out).loadedVersion).toBe('0.2.0')

      // down → 端口释放 / 状态如实
      r = await run(['down'], root, port)
      expect(r.code, r.err).toBe(0)
      status = JSON.parse((await run(['status', '--json'], root, port)).out)
      expect(status.running).toBe(false)
      const portOpen = await new Promise<boolean>((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port })
        socket.once('connect', () => { socket.destroy(); resolve(true) })
        socket.once('error', () => resolve(false))
      })
      expect(portOpen).toBe(false)

      // up 重新起（幂等）
      r = await run(['up'], root, port)
      expect(r.code, r.err + r.out).toBe(0)
      r = await run(['up'], root, port)
      expect(r.code, r.err + r.out).toBe(0)
      expect(r.out).toContain('幂等')
      expect(JSON.parse((await run(['status', '--json'], root, port)).out).health.ok).toBe(true)

      // clean 删除实例根目录
      r = await run(['clean'], root, port)
      expect(r.code, r.err).toBe(0)
      expect(fsSync.existsSync(root)).toBe(false)
      status = JSON.parse((await run(['status', '--json'], root, port)).out)
      expect(status.running).toBe(false)
      expect(status.current).toBeNull()
    },
    120_000,
  )

  it('坏产物：deploy 非零退出、失败进 history、current 保持上一版且实例仍可用', async () => {
    const root = path.join(tmp, 'instance-fail')
    const port = await freePort()
    let r = await run(['deploy', '--ref', 'HEAD'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    const before = JSON.parse((await run(['history', '--json'], root, port)).out) as any[]
    const currentBefore = before.find((row) => row.status === 'current')?.buildId
    const versionBefore = before.find((row) => row.status === 'current')?.version

    // 构建一个 server 起不来的包（缺 PORT 时 exit 1）
    const broken = path.join(tmp, 'broken.tgz')
    await fs.writeFile(broken, createTarGz({
      'package/package.json': JSON.stringify({ name: 'mini-http-tool', version: '9.9.9', type: 'module' }),
      'package/server.mjs': 'process.exit(3)\n',
    }))
    r = await run(['deploy', '--tgz', broken], root, port)
    expect(r.code).toBe(1)

    const history = JSON.parse((await run(['history', '--json'], root, port)).out) as any[]
    const failed = history.find((row) => row.status === 'failed')
    expect(failed).toBeTruthy()
    expect(failed.error).toBeTruthy()

    // current 未变，且上一版仍可服务
    const status = JSON.parse((await run(['status', '--json'], root, port)).out)
    expect(status.current.buildId).toBe(currentBefore)
    expect(status.current.version).toBe(versionBefore)
    expect(status.health.ok).toBe(true)

    await run(['clean'], root, port)
  }, 60_000)

  it('端口被占用：up/deploy 非零退出并指明端口，不留半启动进程（不自动换端口）', async () => {
    const root = path.join(tmp, 'instance-port')
    const port = await freePort()
    let r = await run(['deploy', '--ref', 'HEAD'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    await run(['down'], root, port)

    const blocker = net.createServer()
    await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve))
    try {
      r = await run(['up'], root, port)
      expect(r.code).toBe(1)
      expect(r.err).toContain(String(port))
      expect(r.err).toContain('PORT_IN_USE')
      const status = JSON.parse((await run(['status', '--json'], root, port)).out)
      expect(status.running).toBe(false)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
    r = await run(['up'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    await run(['clean'], root, port)
  }, 30_000)

  it('锁：有存活持有者时拒绝并发变更；残留锁（死 pid）自动回收', async () => {
    const root = path.join(tmp, 'instance-lock')
    const port = await freePort()
    let r = await run(['deploy', '--ref', 'HEAD'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    const lockFile = path.join(root, 'state', 'lock.json')

    await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, command: 'deploy', token: 'x', startedAt: new Date().toISOString() }))
    r = await run(['up'], root, port)
    expect(r.code).toBe(1)
    expect(r.err).toContain('LOCKED')

    // 存活 pid + 40 分钟前的锁 → 仍拒绝（不按时间抢锁，长操作可能超过任何固定超时）
    const oldLock = JSON.stringify({
      pid: process.pid,
      command: 'deploy',
      token: 'old-but-alive',
      startedAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
    })
    await fs.writeFile(lockFile, oldLock)
    r = await run(['up'], root, port)
    expect(r.code).toBe(1)
    expect(r.err).toContain('LOCKED')
    expect(r.err).not.toContain('回收残留锁')
    expect(await fs.readFile(lockFile, 'utf8')).toBe(oldLock)

    await fs.writeFile(lockFile, JSON.stringify({ pid: 999999, command: 'deploy', token: 'x', startedAt: new Date().toISOString() }))
    r = await run(['up'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    expect(r.err).toContain('回收残留锁')

    await run(['clean'], root, port)
  }, 30_000)

  it('隔离护栏：root 指向受保护路径（含符号链接）→ 非零退出、零写入', async () => {
    const guardRoot = path.join(tmp, 'guard-live')
    await fs.mkdir(path.join(guardRoot, 'profiles'), { recursive: true })
    const link = path.join(tmp, 'guard-link')
    await fs.symlink(guardRoot, link)
    const guardConfig = path.join(tmp, 'guard-config.json')
    await fs.writeFile(guardConfig, JSON.stringify({ ...readJson(configPath), guard: { protectedPaths: [guardRoot] } }))
    const guards = [path.join(guardRoot, 'instance'), path.join(link, 'instance')]
    for (const candidate of guards) {
      const out: string[] = []
      const err: string[] = []
      const code = await runTooltest(['up', '--config', guardConfig, '--root', candidate, '--port', String(await freePort())], {
        cwd: tmp,
        stdout: (line: string) => out.push(line),
        stderr: (line: string) => err.push(line),
        env: process.env,
      })
      expect(code).toBe(1)
      expect(err.join('\n')).toContain('GUARD_PROTECTED_PATH')
    }
    // 零写入：受保护目录里没有新增任何实例文件
    expect(await fs.readdir(guardRoot)).toEqual(['profiles'])
    const linkOut: string[] = []
    const code = await runTooltest(['up', '--config', guardConfig, '--root', path.join(link, 'instance'), '--port', String(await freePort())], {
      cwd: tmp,
      stdout: (line: string) => linkOut.push(line),
      stderr: () => {},
      env: process.env,
    })
    expect(code).toBe(1)
    expect(await fs.readdir(guardRoot)).toEqual(['profiles'])
  }, 30_000)

  it('clean 只删 tooltest 自己的条目：非自有目录 / 混入外部文件 / 异名 marker 都拒绝', async () => {
    // (a) 既有非空目录没有 marker → init 拒绝，零写入
    const strayRoot = path.join(tmp, 'stray-existing-dir')
    await fs.mkdir(strayRoot, { recursive: true })
    await fs.writeFile(path.join(strayRoot, 'notes.txt'), 'keep me')
    let r = await run(['init'], strayRoot, await freePort())
    expect(r.code).toBe(1)
    expect(r.err).toContain('ROOT_NOT_OWNED')
    expect(fsSync.existsSync(path.join(strayRoot, '.tooltest-instance.json'))).toBe(false)
    expect(await fs.readFile(path.join(strayRoot, 'notes.txt'), 'utf8')).toBe('keep me')

    // (b) 已 init 的 root 里混入外部文件 → clean 拒绝，外部文件仍在；移走后 clean 成功
    const ownedRoot = path.join(tmp, 'instance-clean-owned')
    const ownedPort = await freePort()
    r = await run(['init'], ownedRoot, ownedPort)
    expect(r.code, r.err).toBe(0)
    await fs.writeFile(path.join(ownedRoot, 'notes.txt'), 'keep me too')
    r = await run(['clean'], ownedRoot, ownedPort)
    expect(r.code).toBe(1)
    expect(r.err).toContain('CLEAN_FOREIGN_CONTENT')
    expect(await fs.readFile(path.join(ownedRoot, 'notes.txt'), 'utf8')).toBe('keep me too')
    await fs.rm(path.join(ownedRoot, 'notes.txt'))
    r = await run(['clean'], ownedRoot, ownedPort)
    expect(r.code, r.err).toBe(0)
    expect(fsSync.existsSync(ownedRoot)).toBe(false)

    // (c) marker 的 name 与当前配置不一致 → 拒绝（不删别人的实例）
    const otherRoot = path.join(tmp, 'instance-clean-other-name')
    r = await run(['init'], otherRoot, await freePort())
    expect(r.code, r.err).toBe(0)
    const markerFile = path.join(otherRoot, '.tooltest-instance.json')
    const marker = readJson(markerFile)
    marker.name = 'some-other-tool'
    await fs.writeFile(markerFile, JSON.stringify(marker))
    r = await run(['clean'], otherRoot, await freePort())
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/ROOT_OWNER_MISMATCH|CLEAN_OWNER_MISMATCH/)
    expect(fsSync.existsSync(otherRoot)).toBe(true)
    await fs.rm(otherRoot, { recursive: true, force: true })
  }, 30_000)

  it('root 归属收紧：state 里的外部文件拒绝；.DS_Store 不算外部；build.env {root} 目录只认 init 登记的', async () => {
    // (a) N2：root 只有 state/，但 state 里有外部文件 → init 拒绝、零写入
    const stateForeignRoot = path.join(tmp, 'root-state-foreign')
    await fs.mkdir(path.join(stateForeignRoot, 'state'), { recursive: true })
    await fs.writeFile(path.join(stateForeignRoot, 'state', 'foreign-data.txt'), 'keep me')
    let r = await run(['init'], stateForeignRoot, await freePort())
    expect(r.code).toBe(1)
    expect(r.err).toContain('ROOT_NOT_OWNED')
    expect(fsSync.existsSync(path.join(stateForeignRoot, '.tooltest-instance.json'))).toBe(false)
    expect(await fs.readFile(path.join(stateForeignRoot, 'state', 'foreign-data.txt'), 'utf8')).toBe('keep me')

    // (b) N3：root 里只有 .DS_Store → init 成功；clean 忽略并删掉它
    const junkRoot = path.join(tmp, 'root-ds-store')
    await fs.mkdir(junkRoot, { recursive: true })
    await fs.writeFile(path.join(junkRoot, '.DS_Store'), 'junk')
    const junkPort = await freePort()
    r = await run(['init'], junkRoot, junkPort)
    expect(r.code, r.err).toBe(0)
    r = await run(['clean'], junkRoot, junkPort)
    expect(r.code, r.err).toBe(0)
    expect(fsSync.existsSync(junkRoot)).toBe(false)

    // (c) N5：init 时把 build.env 的 {root}/.npm-cache 登记进 marker；
    //     之后改配置追加 {root}/notes 也不能认领 root 里已有的外部目录
    const base = readJson(configPath)
    const envConfig = path.join(tmp, 'config-build-env.json')
    await fs.writeFile(envConfig, JSON.stringify({
      ...base,
      build: { ...base.build, env: { npm_config_cache: '{root}/.npm-cache' } },
    }))
    const envRoot = path.join(tmp, 'root-build-env')
    const envPort = await freePort()
    r = await runConfig(envConfig, ['init'], envRoot, envPort)
    expect(r.code, r.err).toBe(0)
    expect(readJson(path.join(envRoot, '.tooltest-instance.json')).ownedRootEntries).toEqual(['.npm-cache'])
    await fs.mkdir(path.join(envRoot, '.npm-cache'), { recursive: true })
    await fs.mkdir(path.join(envRoot, 'notes'), { recursive: true })
    await fs.writeFile(path.join(envRoot, 'notes', 'keep.txt'), 'keep me')

    await fs.writeFile(envConfig, JSON.stringify({
      ...base,
      build: { ...base.build, env: { npm_config_cache: '{root}/.npm-cache', EXTRA_NOTES: '{root}/notes' } },
    }))
    r = await runConfig(envConfig, ['clean'], envRoot, envPort)
    expect(r.code).toBe(1)
    expect(r.err).toContain('CLEAN_FOREIGN_CONTENT')
    expect(fsSync.existsSync(path.join(envRoot, 'notes', 'keep.txt'))).toBe(true)

    // 移走外部 notes → clean 成功（.npm-cache 是 init 时登记的自有条目，可删）
    await fs.rm(path.join(envRoot, 'notes'), { recursive: true, force: true })
    r = await runConfig(envConfig, ['clean'], envRoot, envPort)
    expect(r.code, r.err).toBe(0)
    expect(fsSync.existsSync(envRoot)).toBe(false)
  }, 30_000)

  it('保留策略 prune：只保留最近 N 个成功构建，不删 current', async () => {
    const root = path.join(tmp, 'instance-prune')
    const port = await freePort()
    const ids: string[] = []
    for (const version of ['0.3.0', '0.4.0', '0.5.0']) {
      const tgz = await makeTgz(version, path.join(tmp, `prune-${version}.tgz`))
      const r = await run(['deploy', '--tgz', tgz], root, port)
      expect(r.code, r.err + r.out).toBe(0)
    }
    const history = JSON.parse((await run(['history', '--json'], root, port)).out) as any[]
    for (const row of history) if (row.status !== 'failed') ids.push(row.buildId)
    expect(new Set(ids).size).toBe(3)

    // 重复 deploy 同一个 artifact（相同 sha）：幂等，不追加记录
    const again = await run(['deploy', '--tgz', path.join(tmp, 'prune-0.5.0.tgz')], root, port)
    expect(again.code, again.err + again.out).toBe(0)
    expect(again.out).toContain('幂等')
    expect(JSON.parse((await run(['history', '--json'], root, port)).out)).toHaveLength(3)

    let r = await run(['prune'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    const buildsDir = path.join(root, 'builds')
    const remaining = (await fs.readdir(buildsDir)).filter((name) => !name.startsWith('.'))
    expect(remaining).toHaveLength(2)
    // current 一定保留
    const status = JSON.parse((await run(['status', '--json'], root, port)).out)
    expect(remaining).toContain(status.current.buildId)
    // 被 prune 的 buildId 再 rollback → 明确报错且 current 不变
    const pruned = ids.find((id) => !remaining.includes(id))
    expect(pruned).toBeTruthy()
    r = await run(['rollback', pruned as string], root, port)
    expect(r.code).toBe(1)
    expect(JSON.parse((await run(['status', '--json'], root, port)).out).current.buildId).toBe(status.current.buildId)

    await run(['clean'], root, port)
  }, 60_000)
})

describe('tooltest snapshot：只读 + 脱敏', () => {
  it('源目录前后哈希一致；副本 syncEnabled=false、repoPath 脱敏、身份/密钥/同步目录不复制', async () => {
    const src = path.join(tmp, 'snap-source')
    await fs.mkdir(path.join(src, 'tickets'), { recursive: true })
    await fs.mkdir(path.join(src, 'sync'), { recursive: true })
    await fs.mkdir(path.join(src, 'env', 't1'), { recursive: true })
    await fs.mkdir(path.join(src, 'devices'), { recursive: true })
    await fs.writeFile(path.join(src, 'tickets', 'a.json'), JSON.stringify({ id: 'a', title: 'live ticket' }))
    await fs.writeFile(path.join(src, 'device.json'), JSON.stringify({ deviceToken: 'should-not-copy' }))
    await fs.writeFile(path.join(src, 'devices.json'), JSON.stringify([{ id: 'd' }]))
    await fs.writeFile(path.join(src, 'secrets.json'), JSON.stringify({ DEEPSEEK_API_KEY: 'should-not-copy' }))
    await fs.writeFile(path.join(src, 'sync', 'state.json'), JSON.stringify({ cursor: 1 }))
    await fs.writeFile(path.join(src, 'env', 't1', 'service.log'), 'log')
    await fs.writeFile(path.join(src, 'index.json'), JSON.stringify({
      format: 2,
      revision: 7,
      state: {
        settings: { syncEnabled: true, syncServerUrl: 'https://alflow.cn/sync', syncProjectIds: ['p1'] },
        projects: [{
          id: 'p1',
          name: 'live',
          repoPath: '/Users/example/DEV/live-repo',
          repositories: [{ id: 'primary', repoPath: '/Users/example/DEV/live-repo-2' }],
        }],
        tickets: [],
      },
    }))

    const root = path.join(tmp, 'instance-snapshot')
    const port = await freePort()
    const r = await run(['snapshot', '--source', src], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    expect(r.out).toContain('只读证明')

    const meta = readJson(path.join(root, 'snapshot', 'snapshot.json'))
    expect(meta.unchanged).toBe(true)
    expect(meta.sourceHashBefore).toBe(meta.sourceHashAfter)
    expect(meta.applied).toBe(true)
    expect(meta.redactions).toBeGreaterThan(0)

    const dataDir = path.join(root, 'dsh-home', 'alflow-workbench')
    const snapIndex = readJson(path.join(dataDir, 'index.json'))
    expect(snapIndex.state.settings.syncEnabled).toBe(false)
    expect(snapIndex.state.settings.syncProjectIds).toEqual([])
    expect(snapIndex.state.projects[0].repoPath).not.toContain('/Users/example')
    expect(snapIndex.state.projects[0].repoPath).toContain(root)
    expect(snapIndex.state.projects[0].repositories[0].repoPath).not.toContain('/Users/example')

    for (const absent of ['device.json', 'devices.json', 'secrets.json', 'sync', 'env']) {
      expect(fsSync.existsSync(path.join(dataDir, absent))).toBe(false)
    }
    expect(fsSync.existsSync(path.join(dataDir, 'tickets', 'a.json'))).toBe(true)

    // 在副本里改票 → 源不变
    const before = await fs.readFile(path.join(src, 'tickets', 'a.json'), 'utf8')
    await fs.writeFile(path.join(dataDir, 'tickets', 'a.json'), JSON.stringify({ id: 'a', title: 'mutated-in-test' }))
    expect(await fs.readFile(path.join(src, 'tickets', 'a.json'), 'utf8')).toBe(before)

    // 源目录里仍然有自己的身份文件（未被动过）
    expect(fsSync.existsSync(path.join(src, 'device.json'))).toBe(true)
    expect(fsSync.existsSync(path.join(src, 'sync', 'state.json'))).toBe(true)

    await run(['clean'], root, port)
  }, 30_000)

  it('快照脱敏覆盖所有 JSON：worktreesRoot / 票 worktree 引用改写到沙箱，自由文本残留单独计数', async () => {
    const src = path.join(tmp, 'snap-source-deep')
    await fs.mkdir(path.join(src, 'tickets'), { recursive: true })
    await fs.mkdir(path.join(src, 'incidents'), { recursive: true })
    const liveRepo = '/Users/example/DEV/live-repo'
    const liveTrees = '/Users/example/DEV/live/.alflow-worktrees'
    const liveTree = `${liveTrees}/ticket-9`
    await fs.writeFile(path.join(src, 'tickets', 'b.json'), JSON.stringify({
      id: 'b',
      ticket: {
        id: 'b',
        title: 'deep redact',
        worktree: { path: liveTree, branch: 'alflow/t-9' },
        repositoryWorktrees: { 'repo-b': { path: `${liveTree}/repo-b`, branch: 'alflow/t-9' } },
        handoffReadiness: {
          repositories: [{ id: 'primary', path: liveRepo, worktreePath: liveTree }],
        },
        description: `参考 ${liveRepo}/docs/readme.md`,
      },
      activities: [{ text: `已提交 ${liveTree}` }],
    }))
    await fs.writeFile(path.join(src, 'incidents', 'incidents-v1.json'), JSON.stringify({
      incidents: [{ id: 'i1', text: `see ${liveRepo}` }],
    }))
    await fs.writeFile(path.join(src, 'index.json'), JSON.stringify({
      format: 2,
      state: {
        settings: { syncEnabled: true, syncServerUrl: 'https://alflow.cn/sync', syncProjectIds: ['p1'] },
        projects: [{
          id: 'p1',
          repoPath: liveRepo,
          worktreesRoot: liveTrees,
          repositories: [{ id: 'primary', repoPath: liveRepo, worktreesRoot: `${liveTrees}/repo-b` }],
        }],
        tickets: [],
      },
    }))

    const root = path.join(tmp, 'instance-snapshot-deep')
    const port = await freePort()
    const r = await run(['snapshot', '--source', src], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    expect(r.out).toContain('残留 live 路径')

    const meta = readJson(path.join(root, 'snapshot', 'snapshot.json'))
    // 自由文本（描述 / 活动 / incidents）无法按键脱敏 → 如实计数（3 处）
    expect(meta.residualLivePaths.files).toBeGreaterThan(0)
    expect(meta.residualLivePaths.occurrences).toBe(3)
    expect(meta.residualLivePaths.topFiles.some((row: any) => row.file === 'tickets/b.json')).toBe(true)

    const sandbox = path.join(root, 'snapshot', 'sandbox')
    for (const base of [path.join(root, 'snapshot', 'data'), path.join(root, 'dsh-home', 'alflow-workbench')]) {
      const index = readJson(path.join(base, 'index.json'))
      expect(index.state.settings.syncEnabled).toBe(false)
      expect(index.state.projects[0].worktreesRoot).toContain(sandbox)
      expect(index.state.projects[0].worktreesRoot).not.toContain('/Users/example')
      expect(index.state.projects[0].repositories[0].worktreesRoot).toContain(sandbox)
      expect(index.state.projects[0].repositories[0].worktreesRoot).not.toContain('/Users/example')

      const ticket = readJson(path.join(base, 'tickets', 'b.json'))
      expect(ticket.ticket.worktree.path).toContain(sandbox)
      expect(ticket.ticket.worktree.path).not.toContain('/Users/example')
      expect(ticket.ticket.repositoryWorktrees['repo-b'].path).toContain(sandbox)
      expect(ticket.ticket.repositoryWorktrees['repo-b'].path).not.toContain('/Users/example')
      expect(ticket.ticket.handoffReadiness.repositories[0].path).toContain(sandbox)
      expect(ticket.ticket.handoffReadiness.repositories[0].path).not.toContain('/Users/example')
      expect(ticket.ticket.handoffReadiness.repositories[0].worktreePath).toContain(sandbox)
      expect(ticket.ticket.handoffReadiness.repositories[0].worktreePath).not.toContain('/Users/example')
      // 自由文本保留原文（已单独计数，不是结构化可执行路径）
      expect(ticket.ticket.description).toContain('/Users/example')
    }
    // 源目录未被改写
    const original = readJson(path.join(src, 'tickets', 'b.json'))
    expect(original.ticket.worktree.path).toBe(liveTree)

    await run(['clean'], root, port)
  }, 30_000)

  it('快照对 .json.bak 与 .json 一样脱敏（产品回退数据源）；cwd / artifactPath / outputs[] / evidence[] 绝对路径也改写', async () => {
    const src = path.join(tmp, 'snap-source-bak')
    await fs.mkdir(path.join(src, 'tickets'), { recursive: true })
    const liveRepo = '/Users/example/DEV/live-repo'
    const liveTrees = '/Users/example/DEV/live/.alflow-worktrees'
    const liveTree = `${liveTrees}/ticket-10`
    const ticketRecord = {
      id: 'c',
      ticket: {
        id: 'c',
        title: 'bak redact',
        worktree: { path: liveTree, branch: 'alflow/t-10' },
        repositoryWorktrees: { 'repo-c': { path: `${liveTree}/repo-c`, branch: 'alflow/t-10' } },
        handoffReadiness: {
          repositories: [{ id: 'primary', path: liveRepo, worktreePath: liveTree }],
          tools: [{ name: 'x', evidence: [`${liveRepo}/evidence.md`, 'relative/note.md'] }],
        },
        description: `见 ${liveRepo}/readme.md`,
      },
      activities: [{ text: `提交 ${liveTree}`, cwd: liveTree, outputs: [`${liveTree}/out.md`, 'docs/relative.md'] }],
      incident: { context: { cwd: liveRepo, artifactPath: `${liveTree}/app.tgz` } },
    }
    await fs.writeFile(path.join(src, 'tickets', 'c.json'), JSON.stringify(ticketRecord))
    // json-store 的 readWithBak 在主文件解析失败时回退读 .bak —— 同样必须脱敏
    await fs.writeFile(path.join(src, 'tickets', 'c.json.bak'), JSON.stringify(ticketRecord))

    const root = path.join(tmp, 'instance-snapshot-bak')
    const port = await freePort()
    const r = await run(['snapshot', '--source', src], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    expect(r.out).toContain('JSON 脱敏')
    expect(r.out).toContain('.json.bak 1 个')

    const meta = readJson(path.join(root, 'snapshot', 'snapshot.json'))
    expect(meta.unchanged).toBe(true)
    expect(meta.jsonFiles).toEqual({ json: 1, jsonBak: 1 })
    expect(meta.residualLivePaths.byFileKind.json).toEqual({ files: 1, occurrences: 2 })
    expect(meta.residualLivePaths.byFileKind.jsonBak).toEqual({ files: 1, occurrences: 2 })
    expect(meta.residualLivePaths.byFileKind.other).toEqual({ files: 0, occurrences: 0 })
    expect(meta.residualLivePaths.topFiles.every((row: any) => row.kind === 'json' || row.kind === 'jsonBak')).toBe(true)

    const sandbox = path.join(root, 'snapshot', 'sandbox')
    for (const base of [path.join(root, 'snapshot', 'data'), path.join(root, 'dsh-home', 'alflow-workbench')]) {
      for (const name of ['c.json', 'c.json.bak']) {
        const t = readJson(path.join(base, 'tickets', name))
        expect(t.ticket.worktree.path).toContain(sandbox)
        expect(t.ticket.worktree.path).not.toContain('/Users/example')
        expect(t.ticket.repositoryWorktrees['repo-c'].path).toContain(sandbox)
        expect(t.ticket.handoffReadiness.repositories[0].path).toContain(sandbox)
        expect(t.ticket.handoffReadiness.repositories[0].worktreePath).toContain(sandbox)
        expect(t.ticket.handoffReadiness.tools[0].evidence[0]).toContain(sandbox)
        expect(t.ticket.handoffReadiness.tools[0].evidence[1]).toBe('relative/note.md')
        expect(t.activities[0].cwd).toContain(sandbox)
        expect(t.activities[0].outputs[0]).toContain(sandbox)
        expect(t.activities[0].outputs[1]).toBe('docs/relative.md')
        // 自由文本保留原文（只读残留，已按 .json / .json.bak 分别计数）
        expect(t.ticket.description).toContain('/Users/example')
      }
    }

    // 源 .json.bak 未被改写（只读）
    const original = readJson(path.join(src, 'tickets', 'c.json.bak'))
    expect(original.ticket.worktree.path).toBe(liveTree)
    expect(original.activities[0].cwd).toBe(liveTree)

    await run(['clean'], root, port)
  }, 30_000)
})

describe('tooltest r4 安全修复回归（F1–F4 运行器级零写入 / 权限）', () => {
  it('F1：instance.env 保留键 → CONFIG_INVALID，root 不创建（零写入）', async () => {
    const base = readJson(configPath)
    const cfgFile = path.join(tmp, 'r4-env-reserved.json')
    const root = path.join(tmp, 'r4-env-root')
    const port = await freePort()
    for (const key of ['DSH_HOME', 'ALFLOW_WORKBENCH_AUTO_UPDATE']) {
      await fs.writeFile(cfgFile, JSON.stringify({
        ...base,
        instance: { ...base.instance, env: { [key]: key === 'DSH_HOME' ? path.join(tmp, 'live-dsh') : 'on' } },
      }))
      const r = await runConfig(cfgFile, ['init'], root, port)
      expect(r.code, key).toBe(1)
      expect(r.err).toContain('CONFIG_INVALID')
      expect(r.err).toContain('保留键')
      expect(fsSync.existsSync(root), key).toBe(false)
    }
  })

  it('F2：snapshot.exclude 只能追加（[] / [backups] 仍排除默认项）；任意 JSON 的同步字段都清洗', async () => {
    const src = path.join(tmp, 'r4-snap-src')
    await fs.mkdir(path.join(src, 'tickets'), { recursive: true })
    await fs.mkdir(path.join(src, 'env'), { recursive: true })
    await fs.mkdir(path.join(src, 'runtime'), { recursive: true })
    await fs.mkdir(path.join(src, 'backups'), { recursive: true })
    await fs.mkdir(path.join(src, 'cache'), { recursive: true })
    await fs.mkdir(path.join(src, 'handoffs'), { recursive: true })
    await fs.writeFile(path.join(src, 'env', 'service.log'), 'log')
    await fs.writeFile(path.join(src, 'runtime', 'x.bin'), 'runtime')
    await fs.writeFile(path.join(src, 'cache', 'x.json'), '{}')
    await fs.writeFile(path.join(src, 'handoffs', 'h.json'), '{}')
    const stateShape = {
      format: 2,
      revision: 3,
      state: {
        settings: { syncEnabled: true, syncServerUrl: 'https://example.com/sync', syncProjectIds: ['p1'] },
        devices: [{ id: 'd1' }],
        syncState: { token: 's' },
        onlineLeases: [{ id: 'l1' }],
      },
    }
    await fs.writeFile(path.join(src, 'index.json'), JSON.stringify(stateShape))
    await fs.writeFile(path.join(src, 'index.json.bak'), JSON.stringify(stateShape))
    await fs.writeFile(path.join(src, 'backups', 'index.json'), JSON.stringify(stateShape))
    await fs.writeFile(path.join(src, 'tickets', 'sync-shaped.json'), JSON.stringify({
      id: 'sync-shaped',
      state: {
        settings: { syncEnabled: true, syncServerUrl: 'https://example.com/sync', syncProjectIds: ['p1'] },
        devices: [{ id: 'd1' }],
        syncState: { token: 's' },
        onlineLeases: [{ id: 'l1' }],
      },
    }))

    const base = readJson(configPath)
    for (const variant of ['empty', 'backups'] as const) {
      const exclude = variant === 'empty' ? [] : ['backups']
      const cfgFile = path.join(tmp, `r4-snap-exclude-${variant}.json`)
      await fs.writeFile(cfgFile, JSON.stringify({ ...base, snapshot: { source: src, exclude } }))
      const root = path.join(tmp, `r4-snap-root-${variant}`)
      const port = await freePort()
      const r = await runConfig(cfgFile, ['snapshot', '--source', src], root, port)
      expect(r.code, `${variant}: ${r.err}${r.out}`).toBe(0)

      const dataDir = path.join(root, 'dsh-home', 'alflow-workbench')
      for (const absent of ['env', 'runtime', 'backups', 'cache', 'handoffs', 'index.json.bak']) {
        expect(fsSync.existsSync(path.join(dataDir, absent)), `${variant} ${absent}`).toBe(false)
      }
      const index = readJson(path.join(dataDir, 'index.json'))
      expect(index.state.settings.syncEnabled).toBe(false)
      expect(index.state.settings.syncServerUrl).toBe('')
      expect(index.state.settings.syncProjectIds).toEqual([])
      expect('devices' in index.state).toBe(false)
      expect('syncState' in index.state).toBe(false)
      expect('onlineLeases' in index.state).toBe(false)

      const nested = readJson(path.join(dataDir, 'tickets', 'sync-shaped.json'))
      expect(nested.state.settings.syncEnabled).toBe(false)
      expect(nested.state.settings.syncServerUrl).toBe('')
      expect(nested.state.settings.syncProjectIds).toEqual([])
      expect('devices' in nested.state).toBe(false)
      expect('syncState' in nested.state).toBe(false)
      expect('onlineLeases' in nested.state).toBe(false)

      const meta = readJson(path.join(root, 'snapshot', 'snapshot.json'))
      expect(meta.excluded).toContain('index.json.bak')
      expect(meta.excluded).toContain('backups')
      await runConfig(cfgFile, ['clean'], root, port)
    }
  }, 60_000)

  it('F3：--tgz --commit 非法 → BUILD_COMMIT_INVALID 且 root 不创建（零写入）', async () => {
    const tgz = await makeTgz('0.61.0', path.join(tmp, 'r4-commit.tgz'))
    const before = (await fs.readdir(tmp)).filter((name) => name.startsWith('pw-'))
    for (const bad of ['../../pwn-MARKER', 'a/b']) {
      const root = path.join(tmp, `r4-commit-root-${bad === 'a/b' ? 'slash' : 'dotdot'}`)
      const port = await freePort()
      const r = await run(['deploy', '--tgz', tgz, '--commit', bad], root, port)
      expect(r.code, bad).toBe(1)
      expect(r.err).toContain('BUILD_COMMIT_INVALID')
      expect(fsSync.existsSync(root), bad).toBe(false)
    }
    const after = (await fs.readdir(tmp)).filter((name) => name.startsWith('pw-'))
    expect(after).toEqual(before)
  })

  it('F3：被篡改的 history（buildId / artifactPath）→ 拒绝且不删 root 之外的哨兵；current 不变', async () => {
    const root = path.join(tmp, 'r4-tamper-root')
    const port = await freePort()
    const tgzA = await makeTgz('0.71.0', path.join(tmp, 'r4-tamper-a.tgz'))
    const tgzB = await makeTgz('0.72.0', path.join(tmp, 'r4-tamper-b.tgz'))
    let r = await run(['deploy', '--tgz', tgzA], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    r = await run(['deploy', '--tgz', tgzB], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    r = await run(['down'], root, port)
    expect(r.code).toBe(0)

    const historyFile = path.join(root, 'state', 'history.json')
    const original = readJson(historyFile) as any[]
    const currentBefore = readJson(path.join(root, 'state', 'current.json'))
    const oldIdx = original.findIndex((row) => row.status === 'superseded')
    expect(oldIdx).toBeGreaterThanOrEqual(0)

    // (a) 篡改旧记录的 buildId → prune 拒绝、不删 root 之外的哨兵目录
    const sentinelDir = path.join(tmp, 'pwn-prune')
    await fs.mkdir(sentinelDir, { recursive: true })
    await fs.writeFile(path.join(sentinelDir, 'SENTINEL.txt'), 'keep me')
    const tamperedId = original.map((row) => ({ ...row }))
    tamperedId[oldIdx] = { ...tamperedId[oldIdx], buildId: '../../pwn-prune' }
    await fs.writeFile(historyFile, JSON.stringify(tamperedId))
    r = await run(['prune', '--keep', '1'], root, port)
    expect(r.code).toBe(1)
    expect(r.err).toContain('BUILD_ID_INVALID')
    expect(fsSync.existsSync(path.join(sentinelDir, 'SENTINEL.txt'))).toBe(true)
    expect(readJson(path.join(root, 'state', 'current.json'))).toEqual(currentBefore)
    await fs.rm(sentinelDir, { recursive: true, force: true })

    // (b) 篡改 artifactPath 指向 root 之外 → rollback 拒绝（PATH_ESCAPE），外部文件还在
    const outsideTgz = path.join(tmp, 'r4-outside-evil.tgz')
    await fs.copyFile(tgzA, outsideTgz)
    const tamperedPath = original.map((row) => ({ ...row }))
    tamperedPath[oldIdx] = { ...tamperedPath[oldIdx], artifactPath: '../r4-outside-evil.tgz' }
    await fs.writeFile(historyFile, JSON.stringify(tamperedPath))
    r = await run(['rollback', original[oldIdx].buildId], root, port)
    expect(r.code).toBe(1)
    expect(r.err).toContain('PATH_ESCAPE')
    expect(fsSync.existsSync(outsideTgz)).toBe(true)
    expect(readJson(path.join(root, 'state', 'current.json'))).toEqual(currentBefore)

    // (c) rollback 点名被篡改成穿越形态的 buildId → BUILD_ID_INVALID
    const tamperedId2 = original.map((row) => ({ ...row }))
    tamperedId2[oldIdx] = { ...tamperedId2[oldIdx], buildId: '../../pwn-rollback' }
    await fs.writeFile(historyFile, JSON.stringify(tamperedId2))
    r = await run(['rollback', '../../pwn-rollback'], root, port)
    expect(r.code).toBe(1)
    expect(r.err).toContain('BUILD_ID_INVALID')

    // (d) 篡改 current 记录的 artifactPath → up 在任何启停 / 清理 state 之前拒绝
    const currentIdx = original.findIndex((row) => row.status === 'current')
    const tamperedCurrent = original.map((row) => ({ ...row }))
    tamperedCurrent[currentIdx] = { ...tamperedCurrent[currentIdx], artifactPath: '../r4-outside-evil.tgz' }
    await fs.writeFile(historyFile, JSON.stringify(tamperedCurrent))
    r = await run(['up'], root, port)
    expect(r.code).toBe(1)
    expect(r.err).toContain('PATH_ESCAPE')

    await fs.writeFile(historyFile, JSON.stringify(original))
    await fs.rm(outsideTgz, { force: true })
    r = await run(['clean'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
  }, 60_000)

  it('F4：root/state 0700、instance.log / history 0600；每次启动前轮转实例日志', async () => {
    const root = path.join(tmp, 'r4-perms-root')
    const port = await freePort()
    const tgz = await makeTgz('0.81.0', path.join(tmp, 'r4-perms.tgz'))
    let r = await run(['deploy', '--tgz', tgz], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    expect(fsSync.statSync(root).mode & 0o777).toBe(0o700)
    expect(fsSync.statSync(path.join(root, 'state')).mode & 0o777).toBe(0o700)
    expect(fsSync.statSync(path.join(root, 'state', 'history.json')).mode & 0o777).toBe(0o600)
    const logFile = path.join(root, 'logs', 'instance.log')
    expect(fsSync.statSync(logFile).mode & 0o777).toBe(0o600)

    await fs.appendFile(logFile, '\nSENTINEL-OLD-TOKEN-LINE\n')
    r = await run(['down'], root, port)
    expect(r.code, r.err).toBe(0)
    r = await run(['up'], root, port)
    expect(r.code, r.err + r.out).toBe(0)
    const text = await fs.readFile(logFile, 'utf8')
    expect(text).not.toContain('SENTINEL-OLD-TOKEN-LINE')
    await run(['clean'], root, port)
  }, 60_000)
})
