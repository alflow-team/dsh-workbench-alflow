// 工具测试环境配置：读取、校验、派生路径、隔离护栏。
import fs from 'node:fs'
import path from 'node:path'
import { TooltestError, expandHome, isInside, realResolve } from './util.mjs'

export const CONFIG_FILENAME = 'tooltest.config.json'
export const SUPPORTED_ADAPTERS = new Set(['dsh-plugin', 'http-app'])

// 运行器必须控制的隔离边界：instance.env 不允许覆盖这些键。
export const RESERVED_INSTANCE_ENV_KEYS = [
  'DSH_HOME',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_INSTALL_DIR',
  'ALFLOW_WORKBENCH_AUTO_UPDATE',
]

function fail(message) {
  throw new TooltestError(`tooltest 配置无效：${message}`, 'CONFIG_INVALID')
}

function needString(value, where) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${where} 必须是非空字符串`)
  return value
}

export function findConfigPath({ cwd, configArg, env = process.env }) {
  if (configArg) {
    const absolute = path.resolve(cwd, configArg)
    if (!fs.existsSync(absolute)) {
      throw new TooltestError(`找不到配置文件：${absolute}`, 'CONFIG_NOT_FOUND')
    }
    return absolute
  }
  if (env.ALFLOW_TOOLTEST_CONFIG) {
    const absolute = path.resolve(cwd, env.ALFLOW_TOOLTEST_CONFIG)
    if (!fs.existsSync(absolute)) {
      throw new TooltestError(`ALFLOW_TOOLTEST_CONFIG 指向的配置不存在：${absolute}`, 'CONFIG_NOT_FOUND')
    }
    return absolute
  }
  let dir = path.resolve(cwd)
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, CONFIG_FILENAME)
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new TooltestError(
    `找不到 ${CONFIG_FILENAME}。请用 --config <path> 指定，或设置 ALFLOW_TOOLTEST_CONFIG；`
      + '仓库根目录默认使用 tooltest.config.json。',
    'CONFIG_NOT_FOUND',
  )
}

function protectedList(config) {
  const configured = config.guard?.protectedPaths
  if (configured !== undefined && !Array.isArray(configured)) fail('guard.protectedPaths 必须是数组')
  const defaults = [
    '~/.dsh',
    '~/.dsh/profiles/desktop',
    '~/.dsh/alflow-workbench',
    // 插件侧 homedir 兜底（local-docs / repos）同样不能被实例写穿。
    '~/.alflow-workbench',
    '~/alflow/repos',
  ]
  // 默认护栏是硬底线：配置只能追加，不能把 ~/.dsh / desktop / alflow-workbench 移除。
  const list = [...new Set([...defaults, ...(configured ?? [])])]
  return list.map((item) => realResolve(expandHome(needString(item, 'guard.protectedPaths[]'))))
}

/** loopback（本机）host：默认只允许这些；其它 host 必须显式 allowRemote。 */
export function isLoopbackHost(host) {
  const value = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return (
    value === 'localhost'
    || value === '::1'
    || value === '0:0:0:0:0:0:0:1'
    || /^127(?:\.\d{1,3}){3}$/.test(value)
  )
}

function guardPath(target, guarded, label) {
  const resolved = realResolve(target)
  for (const area of guarded) {
    if (isInside(resolved, area)) {
      throw new TooltestError(
        `隔离护栏：${label} 指向受保护路径（${resolved} 位于 ${area} 内）。`
          + '测试实例必须在 ~/.dsh 之外使用自己的 root / DSH_HOME / profile / 数据目录；本次未写入任何文件。',
        'GUARD_PROTECTED_PATH',
      )
    }
    if (isInside(area, resolved) && resolved !== area) {
      throw new TooltestError(
        `隔离护栏：${label}（${resolved}）包含受保护路径 ${area}，clean / prune 可能误删 live 数据。`
          + '请把实例 root 放到一个独立目录（默认 ~/.alflow-tooltest/<name>）。本次未写入任何文件。',
        'GUARD_PROTECTED_PATH',
      )
    }
  }
  const home = realResolve(process.env.HOME || '')
  if (home && resolved === home) {
    throw new TooltestError(`隔离护栏：${label} 不能是用户主目录（${home}）。`, 'GUARD_PROTECTED_PATH')
  }
  if (resolved === path.parse(resolved).root) {
    throw new TooltestError(`隔离护栏：${label} 不能是文件系统根。`, 'GUARD_PROTECTED_PATH')
  }
}

export function loadConfig(configPath, { overrides = {} } = {}) {
  const absolute = path.resolve(configPath)
  const baseDir = path.dirname(absolute)
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(absolute, 'utf8'))
  } catch (error) {
    throw new TooltestError(`读取配置失败（${absolute}）：${error.message}`, 'CONFIG_INVALID')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('顶层必须是对象')
  if (raw.schemaVersion !== 1) fail('schemaVersion 必须是 1')
  needString(raw.name, 'name')
  needString(raw.adapter, 'adapter')
  if (!SUPPORTED_ADAPTERS.has(raw.adapter)) {
    fail(`adapter 必须是 ${[...SUPPORTED_ADAPTERS].join(' | ')}（当前：${raw.adapter}）`)
  }

  const build = raw.build
  if (!build || typeof build !== 'object') fail('缺少 build')
  needString(build.cwd, 'build.cwd')
  needString(build.command, 'build.command')
  needString(build.pack, 'build.pack')
  needString(build.artifact, 'build.artifact')
  if (build.install !== undefined) needString(build.install, 'build.install')
  if (build.timeoutMs !== undefined && !(Number.isFinite(build.timeoutMs) && build.timeoutMs > 0)) {
    fail('build.timeoutMs 必须是正数')
  }

  const instance = raw.instance
  if (!instance || typeof instance !== 'object') fail('缺少 instance')
  needString(instance.root, 'instance.root')
  needString(instance.dshHome, 'instance.dshHome')
  needString(instance.profile, 'instance.profile')
  needString(instance.host, 'instance.host')
  if (!Number.isInteger(instance.port) || instance.port <= 0 || instance.port > 65535) {
    fail('instance.port 必须是 1–65535 的整数')
  }
  if (instance.env !== undefined && (typeof instance.env !== 'object' || Array.isArray(instance.env))) {
    fail('instance.env 必须是对象')
  }
  for (const key of Object.keys(instance.env ?? {})) {
    if (RESERVED_INSTANCE_ENV_KEYS.includes(key)) {
      fail(
        `instance.env 不能设置保留键 ${key}（${RESERVED_INSTANCE_ENV_KEYS.join(' / ')} 由运行器固定注入，覆盖会破坏隔离边界）`,
      )
    }
  }
  if (raw.guard !== undefined && (typeof raw.guard !== 'object' || raw.guard === null || Array.isArray(raw.guard))) {
    fail('guard 必须是对象')
  }
  if (raw.snapshot !== undefined) {
    if (!raw.snapshot || typeof raw.snapshot !== 'object' || Array.isArray(raw.snapshot)) {
      fail('snapshot 必须是对象')
    }
    if (raw.snapshot.exclude !== undefined) {
      if (!Array.isArray(raw.snapshot.exclude)) fail('snapshot.exclude 必须是字符串数组')
      for (const item of raw.snapshot.exclude) needString(item, 'snapshot.exclude[]')
    }
  }
  // dataDir 是相对 DSH_HOME 的数据根：必须是 DSH_HOME 内的非空子目录（空串 / '.' / '..' / 绝对路径都会删到 DSH_HOME 本身）。
  // 缺省（undefined）才用默认值；显式 null 不回退默认值 → CONFIG_INVALID（N4）。
  const dataDirInput = instance.dataDir === undefined ? 'alflow-workbench' : instance.dataDir
  if (typeof dataDirInput !== 'string' || dataDirInput.trim() === '') {
    fail('instance.dataDir 必须是非空字符串')
  }
  if (path.isAbsolute(dataDirInput) || dataDirInput.startsWith('~')) {
    fail('instance.dataDir 必须是 DSH_HOME 内的相对路径，不能是绝对路径')
  }
  if (dataDirInput.split(/[\\/]+/).includes('..')) {
    fail('instance.dataDir 不能包含 ..')
  }

  const overridesRoot = overrides.root ? path.resolve(overrides.root) : undefined
  const rootInput = overridesRoot ?? path.resolve(baseDir, expandHome(instance.root))
  const root = realResolve(rootInput)
  const dshHome = realResolve(path.resolve(root, expandHome(instance.dshHome)))
  const profileDir = path.join(dshHome, 'profiles', instance.profile)
  const stateDir = path.join(root, 'state')
  const buildsDir = path.join(root, 'builds')
  const logsDir = path.join(root, 'logs')
  const snapshotDir = path.join(root, 'snapshot')
  const dataDirPath = path.resolve(dshHome, dataDirInput)
  if (!isInside(dataDirPath, dshHome) || dataDirPath === dshHome) {
    fail('instance.dataDir 必须是 DSH_HOME 内的子目录（不能指向 DSH_HOME 本身）')
  }
  const dataDir = path.relative(dshHome, dataDirPath)

  const port = overrides.port ?? instance.port
  if (!Number.isInteger(port) || port <= 0 || port > 65535) fail('--port 必须是 1–65535 的整数')
  const host = overrides.host ?? instance.host
  const allowRemote = overrides.allowRemote === true || instance.allowRemote === true
  if (!allowRemote && !isLoopbackHost(host)) {
    fail(
      `instance.host=${host} 不是 loopback。实例持有快照副本与登录 token，默认只允许本机访问；`
        + '确需暴露到局域网请显式设置 instance.allowRemote: true（或传 --allow-remote）并在文档确认风险。',
    )
  }

  const config = {
    ...raw,
    build: {
      ...build,
      // 相对路径：--tgz 模式相对配置目录；--ref 模式相对干净检出目录。
      cwdRel: build.cwd,
    },
    instance: { ...instance, root, host, port, dshHome, profileDir, dataDir, allowRemote },
  }

  const guarded = protectedList(raw)
  for (const [label, target] of [
    ['instance.root', root],
    ['instance.dshHome', dshHome],
    ['instance.profileDir', profileDir],
    ['state 目录', stateDir],
    ['builds 目录', buildsDir],
    ['logs 目录', logsDir],
    ['snapshot 目录', snapshotDir],
    ['data 目录', dataDirPath],
  ]) {
    guardPath(target, guarded, label)
  }
  for (const envValue of Object.values(instance.env ?? {})) {
    if (typeof envValue !== 'string') fail('instance.env 的值必须是字符串')
  }

  return {
    configPath: absolute,
    baseDir,
    raw,
    config,
    paths: { root, dshHome, profileDir, stateDir, buildsDir, logsDir, snapshotDir, dataDir: dataDirPath },
    guarded,
    overrides,
  }
}

export function makeContext(loaded, io = {}) {
  const { config, paths } = loaded
  const log = io.stdout ?? ((line) => process.stdout.write(`${line}\n`))
  const warn = io.stderr ?? ((line) => process.stderr.write(`${line}\n`))
  return {
    loaded,
    config,
    paths,
    baseDir: loaded.baseDir,
    name: config.name,
    adapterName: config.adapter,
    log,
    warn,
    env: io.env ?? process.env,
    cwd: io.cwd ?? process.cwd(),
  }
}
