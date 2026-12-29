// 通用工具测试环境运行器：配置驱动 + 适配器边界 + 单一真相记录。
// 核心不知道 dsh-workbench-alflow 的名字 / 路径（都在 config + 适配器里）。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { findConfigPath, loadConfig, makeContext, isLoopbackHost } from './config.mjs'
import {
  atomicWriteJson, exists, formatTable, globToRegExp, nowIso, parseArgv, readJson, sha256, TooltestError, extractTarBuffer,
  assertInsideRoot, validateBuildId, maskSecrets,
} from './util.mjs'
import {
  clearInstance, newRecordId, readInstance, readState, recordAttempt, resolveRollbackTarget,
  selectPrunableBuilds, writeInstance,
} from './state.mjs'
import { acquireLock, isPidAlive } from './lock.mjs'
import { assertPortFree, isPortListening, spawnDetached, stopTrackedProcess, waitForPortClosed } from './processes.mjs'
import { run, runBuffer, runShell, tail, describeFailure } from './exec.mjs'
import { createSnapshot } from './snapshot.mjs'
import * as dshPlugin from '../adapters/dsh-plugin.mjs'
import * as httpApp from '../adapters/http-app.mjs'

export const ADAPTERS = { 'dsh-plugin': dshPlugin, 'http-app': httpApp }

const HELP = `tooltest — 通用工具测试环境运行器（隔离实例部署 / 验证 / 回滚）

用法：node scripts/tooltest/cli.mjs <command> [options]
（在 workbench/ 下也可以：npm run tooltest -- <command> [options]）

命令：
  init                     首次初始化实例目录 + DSH_HOME / profile
  up                       确保实例已启动且健康（幂等）
  deploy [--ref <commit>]  从干净检出构建 → 安装 → 重启 → 验证 → 切 current（默认 --ref HEAD）
  deploy --tgz <path>      用现成 tgz（记录 sha256）
  status [--json]          实例 pid / 端口 / profile / DSH_HOME / current / 健康
  history [--json]         部署记录（含失败记录）
  verify [--json]          对 current 重新做健康检查 + 版本 / 指纹回读
  rollback [buildId]       回上一版（或指定 buildId）
  down                     停实例、释放端口
  prune [--keep <n>]       按保留策略删旧构建（默认最近 3 个成功构建，不删 current）
  clean                    停实例并删除实例根目录（只删配置里记录的 root）
  snapshot [--source <dir>] [--no-apply]
                           从 live 数据根做只读快照 + 脱敏并应用到实例数据目录
  help                     显示本帮助

通用选项：
  --config <path>          指定 tooltest.config.json（默认向上查找）
  --root <dir>             覆盖 instance.root（受隔离护栏约束）
  --port <n>               覆盖 instance.port（冲突就报错，不自动换端口）
  --host <host>            覆盖 instance.host
  --json                   status / verify / history 输出机器可读 JSON

退出码：0 成功；1 失败（错误信息含原因与下一步）。
`

function withLock(ctx, command, fn) {
  return (async () => {
    // 锁本身会写 <root>/state/lock.json：先做归属检查，保证对非 tooltest 的既有目录「零写入」。
    assertRootOwnershipBeforeWrite(ctx)
    const release = await acquireLock(ctx, { command })
    try {
      return await fn()
    } finally {
      await release()
    }
  })()
}

function expectedOf(record) {
  if (!record) return {}
  return {
    packageName: record.packageName,
    version: record.version,
    fingerprint: record.fingerprint,
    fingerprintFile: record.fingerprintFile,
  }
}

function currentRecordOf(state) {
  if (!state.current) return null
  return state.history.find((row) => row.id === state.current.recordId)
    ?? [...state.history].reverse().find((row) => row.buildId === state.current.buildId)
    ?? null
}

export async function runTooltest(argv, io = {}) {
  const out = io.stdout ?? ((line) => process.stdout.write(`${line}\n`))
  const err = io.stderr ?? ((line) => process.stderr.write(`${line}\n`))
  try {
    const { positional, flags } = parseArgv(argv)
    const command = positional[0] ?? 'help'
    if (command === 'help' || flags.help) {
      out(HELP)
      return 0
    }
    const cwd = io.cwd ?? process.cwd()
    const env = io.env ?? process.env
    const configPath = findConfigPath({ cwd, configArg: typeof flags.config === 'string' ? flags.config : undefined, env })
    let port
    if (flags.port !== undefined) {
      port = Number(flags.port)
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new TooltestError('--port 必须是 1–65535 的整数', 'CONFIG_INVALID')
      }
    }
    const loaded = loadConfig(configPath, {
      overrides: {
        root: typeof flags.root === 'string' ? path.resolve(cwd, flags.root) : undefined,
        port,
        host: typeof flags.host === 'string' ? flags.host : undefined,
        allowRemote: flags['allow-remote'] === true,
      },
    })
    const ctx = makeContext(loaded, { stdout: out, stderr: err, env, cwd })
    ctx.readInstance = () => readInstance(ctx.paths)
    ctx.debug = Boolean(flags.debug)
    if (!isLoopbackHost(ctx.config.instance.host)) {
      err(`[tooltest] 警告：实例监听非 loopback 地址 ${ctx.config.instance.host}（allowRemote 已开启）——实例持有快照副本与登录 token，请只在可信局域网使用。`)
    }
    const adapter = ADAPTERS[ctx.adapterName]
    // 参数级拒绝必须发生在取锁（会写 <root>/state）之前：非法 --commit 零写入。
    if (command === 'deploy') assertValidTgzCommit(flags)

    switch (command) {
      case 'init': return await withLock(ctx, command, () => cmdInit(ctx, adapter))
      case 'up': return await withLock(ctx, command, () => cmdUp(ctx, adapter))
      case 'deploy': return await withLock(ctx, command, () => cmdDeploy(ctx, adapter, flags))
      case 'rollback': return await withLock(ctx, command, () => cmdRollback(ctx, adapter, flags, positional.slice(1)))
      case 'down': return await withLock(ctx, command, () => cmdDown(ctx))
      case 'clean': return await withLock(ctx, command, () => cmdClean(ctx))
      case 'prune': return await withLock(ctx, command, () => cmdPrune(ctx, flags))
      case 'snapshot': return await withLock(ctx, command, () => cmdSnapshot(ctx, adapter, flags))
      case 'status': return cmdStatus(ctx, adapter, flags)
      case 'history': return cmdHistory(ctx, flags)
      case 'verify': return cmdVerify(ctx, adapter, flags)
      default:
        throw new TooltestError(`未知命令：${command}。运行 \`tooltest help\` 看可用命令。`, 'UNKNOWN_COMMAND')
    }
  } catch (error) {
    if (error instanceof TooltestError) {
      err(`[tooltest] 失败：${maskSecrets(error.message)}`)
      err(`[tooltest] code: ${error.code}`)
    } else {
      err(`[tooltest] 未预期错误：${maskSecrets(String(error?.stack ?? error))}`)
    }
    return 1
  }
}

// ── 初始化 / 启动 ─────────────────────────────────────────────────────────────

const MARKER_FILENAME = '.tooltest-instance.json'

// Finder / Windows 资源管理器留下的元数据文件：不算「外部内容」，不影响空目录 / 归属判断（N3）。
const OS_JUNK_ENTRIES = new Set(['.DS_Store', 'Thumbs.db'])

// <root>/state 里 tooltest 自己会写的条目（N2：state-only 例外只容忍这些，state 里有外部文件仍拒绝）。
const STATE_OWNED_FILES = new Set(['lock.json', 'current.json', 'history.json', 'instance.json', 'http-app-installed.json'])

function isOsJunk(name) {
  return OS_JUNK_ENTRIES.has(name)
}

/** <root>/state 里的条目是否全部是 tooltest 自己写的（用于「上次取锁后崩溃只留下 state」的例外）。 */
function stateOwnedByTooltest(stateDir) {
  let entries
  try {
    entries = fs.readdirSync(stateDir)
  } catch {
    return false
  }
  for (const name of entries) {
    if (isOsJunk(name)) continue
    const full = path.join(stateDir, name)
    let stat
    try {
      stat = fs.lstatSync(full)
    } catch {
      return false
    }
    if (stat.isSymbolicLink()) return false
    if (STATE_OWNED_FILES.has(name)) {
      if (!stat.isFile()) return false
      continue
    }
    if (name === 'installed') {
      if (!stat.isDirectory()) return false
      let children
      try {
        children = fs.readdirSync(full)
      } catch {
        return false
      }
      for (const child of children) {
        if (isOsJunk(child)) continue
        try {
          if (!fs.lstatSync(path.join(full, child)).isDirectory()) return false
        } catch {
          return false
        }
      }
      continue
    }
    return false
  }
  return true
}

/** 空目录（忽略 OS 元数据），或只有上次崩溃留下的 <root>/state 且其中都是 tooltest 自己的文件。 */
function isEmptyOrTooltestStateOnly(ctx, entries) {
  const real = entries.filter((name) => !isOsJunk(name))
  if (real.length === 0) return true
  return real.length === 1 && real[0] === 'state' && stateOwnedByTooltest(ctx.paths.stateDir)
}

/** build.env 里形如 {root}/.npm-cache 的顶层缓存名：只在 init 写 marker 时登记一次（N5）。 */
function buildEnvOwnedRootEntries(ctx) {
  const names = new Set()
  for (const value of Object.values(ctx.config.build?.env ?? {})) {
    for (const match of String(value).matchAll(/\{root\}[\\/]+([^\\/"'\s]+)/g)) {
      const name = match[1]
      if (name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')) names.add(name)
    }
  }
  return [...names].sort()
}

/** root 下允许 tooltest 自己拥有的顶层条目（clean 只删这些；其它条目一律拒绝）。 */
function ownedRootEntries(ctx, marker) {
  // .pnpm-store 是运行器固定指定的部署期 store（dshEnv 的 npm_config_store_dir），属于 tooltest 自己的条目。
  const names = new Set([MARKER_FILENAME, '.pnpm-store'])
  for (const dir of [ctx.paths.stateDir, ctx.paths.buildsDir, ctx.paths.logsDir, ctx.paths.snapshotDir, ctx.paths.dshHome]) {
    const rel = path.relative(ctx.paths.root, dir)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) names.add(rel.split(path.sep)[0])
  }
  // N5：build.env 的 {root}/<name> 不算天然自有 —— 只认 init 时登记进 marker 的条目；
  // marker 之后被改配置追加的路径不会「认领」root 里已有的外部目录。
  const registered = Array.isArray(marker?.ownedRootEntries) ? marker.ownedRootEntries : []
  for (const name of registered) {
    if (typeof name === 'string' && name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')) {
      names.add(name)
    }
  }
  return names
}

function readMarker(ctx) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ctx.paths.root, MARKER_FILENAME), 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  } catch {
    return null
  }
}

function foreignRootEntries(ctx, entries, marker) {
  const owned = ownedRootEntries(ctx, marker)
  return entries.filter((name) => !owned.has(name) && !isOsJunk(name))
}

/** 任何写操作（含建锁）之前：root 必须不存在 / 为空，或带有合法且同名的 tooltest marker。 */
function assertRootOwnershipBeforeWrite(ctx) {
  if (!fs.existsSync(ctx.paths.root)) return
  let entries
  try {
    entries = fs.readdirSync(ctx.paths.root)
  } catch (error) {
    throw new TooltestError(
      `无法读取实例根目录 ${ctx.paths.root}（${error?.code ?? error?.message}）。root 必须是目录。`,
      'ROOT_NOT_READABLE',
    )
  }
  const markerFile = path.join(ctx.paths.root, MARKER_FILENAME)
  if (!fs.existsSync(markerFile)) {
    // 空目录（忽略 .DS_Store），或只有上次取锁崩溃留下的 <root>/state 且其中都是 tooltest 自己的文件
    // → 仍视为全新 root。state 里有任何外部文件 → ROOT_NOT_OWNED（零写入）。
    if (isEmptyOrTooltestStateOnly(ctx, entries)) return
    throw new TooltestError(
      `拒绝写入：${ctx.paths.root} 已存在且非空，但没有 ${MARKER_FILENAME} 标记（不是 tooltest 的专用目录）。`
        + '请换一个空的独立目录作为 root（默认 ~/.alflow-tooltest/<name>）；本次未写入任何文件。',
      'ROOT_NOT_OWNED',
    )
  }
  const marker = readMarker(ctx)
  if (!marker || marker.tool !== 'alflow-tooltest') {
    throw new TooltestError(
      `拒绝写入：${ctx.paths.root} 的 ${MARKER_FILENAME} 不是有效的 tooltest 标记（tool !== alflow-tooltest）。本次未写入任何文件。`,
      'ROOT_NOT_OWNED',
    )
  }
  if (marker.name !== ctx.name) {
    throw new TooltestError(
      `拒绝写入：${ctx.paths.root} 是另一个 tooltest 实例的 root（marker name=${marker.name}，当前配置 name=${ctx.name}）。`
        + '不要复用别人的 root；换一个独立目录。本次未写入任何文件。',
      'ROOT_OWNER_MISMATCH',
    )
  }
}

async function ensureInitialized(ctx, adapter) {
  const markerFile = path.join(ctx.paths.root, MARKER_FILENAME)
  if (fs.existsSync(ctx.paths.root)) {
    let entries
    try {
      entries = await fsp.readdir(ctx.paths.root)
    } catch (error) {
      throw new TooltestError(
        `无法读取实例根目录 ${ctx.paths.root}（${error?.code ?? error?.message}）。root 必须是目录。`,
        'ROOT_NOT_READABLE',
      )
    }
    if (!fs.existsSync(markerFile)) {
      // 护栏拒绝不了「任意一个既有目录」：没有 marker 且非空 → 不写 marker / state，直接拒绝。
      // 例外只限：本次 withLock 刚建的 <root>/state/lock.json（且 state 里没有别人的文件）。
      if (!isEmptyOrTooltestStateOnly(ctx, entries)) {
        throw new TooltestError(
          `拒绝初始化：${ctx.paths.root} 已存在且非空，但没有 ${MARKER_FILENAME} 标记（不是 tooltest 的专用目录）。`
            + '请换一个空的独立目录作为 root（默认 ~/.alflow-tooltest/<name>）；本次未写入任何文件。',
          'ROOT_NOT_OWNED',
        )
      }
    } else {
      const marker = readMarker(ctx)
      if (!marker || marker.tool !== 'alflow-tooltest') {
        throw new TooltestError(
          `拒绝初始化：${ctx.paths.root} 的 ${MARKER_FILENAME} 不是有效的 tooltest 标记（tool !== alflow-tooltest）。本次未写入任何文件。`,
          'ROOT_NOT_OWNED',
        )
      }
      if (marker.name !== ctx.name) {
        throw new TooltestError(
          `拒绝初始化：${ctx.paths.root} 是另一个 tooltest 实例的 root（marker name=${marker.name}，当前配置 name=${ctx.name}）。`
            + '不要复用别人的 root；换一个独立目录。本次未写入任何文件。',
          'ROOT_OWNER_MISMATCH',
        )
      }
      const foreign = foreignRootEntries(ctx, entries, marker)
      if (foreign.length > 0) {
        ctx.warn(`[tooltest] 注意：root 下有非 tooltest 自己的条目（${foreign.slice(0, 5).join(', ')}），clean 会拒绝清理；请先把它们移走。`)
      }
    }
  }
  try {
    await fsp.mkdir(ctx.paths.root, { recursive: true })
  } catch (error) {
    throw new TooltestError(
      `无法创建实例根目录 ${ctx.paths.root}（${error?.code ?? error?.message}）。`
        + '如果在受限沙箱里（用户主目录不可写），用 --root <可写目录> 覆盖实例根目录（仍需在 ~/.dsh 之外）。',
      'ROOT_NOT_WRITABLE',
    )
  }
  // 快照副本 / token 日志都在 root 下：只让当前用户可读写（已存在的 root 也收紧）。
  try {
    await fsp.chmod(ctx.paths.root, 0o700)
  } catch {
    /* 不支持 chmod 的文件系统：忽略 */
  }
  if (!fs.existsSync(markerFile)) {
    // ownedRootEntries：init 时把 build.env 的 {root}/<name> 缓存目录登记进 marker，之后改配置不能认领已有外部目录。
    await atomicWriteJson(markerFile, {
      tool: 'alflow-tooltest',
      name: ctx.name,
      createdAt: nowIso(),
      ownedRootEntries: buildEnvOwnedRootEntries(ctx),
    })
  }
  await adapter.initProfile(ctx)
}

async function ensureStopped(ctx) {
  const instance = await readInstance(ctx.paths)
  if (!instance) return
  const result = await stopTrackedProcess(instance, { log: (line) => ctx.log(line) })
  ctx.log(`[tooltest] ${result.note}`)
  if (!result.stopped) throw new TooltestError(`停止实例失败：${result.note}`, 'STOP_FAILED')
  await clearInstance(ctx.paths)
  await waitForPortClosed(ctx.config.instance.host, ctx.config.instance.port)
}

async function startInstance(ctx, adapter, buildId) {
  const spec = await adapter.instanceSpawnSpec(ctx)
  // 每次启动前清空实例日志：里面含本次 dsh web 登录 token，避免历次 token 长期留存。
  try {
    await fsp.writeFile(spec.logFile, '', { mode: 0o600 })
    await fsp.chmod(spec.logFile, 0o600)
  } catch {
    /* 目录还不存在 / 不支持 chmod：spawn 时会再建 */
  }
  assertPortFreePrecheck(ctx)
  await assertPortFree(ctx.config.instance.host, ctx.config.instance.port)
  const { pid, startedAt } = await spawnDetached({
    command: spec.command,
    args: spec.args,
    cwd: spec.cwd,
    env: spec.env,
    logFile: spec.logFile,
  })
  const instance = {
    pid,
    startedAt,
    host: ctx.config.instance.host,
    port: ctx.config.instance.port,
    profile: ctx.config.instance.profile,
    dshHome: ctx.paths.dshHome,
    profileDir: ctx.paths.profileDir,
    logFile: spec.logFile,
    command: spec.marker ?? spec.command,
    buildId: buildId ?? null,
    startedBy: 'tooltest',
  }
  await writeInstance(ctx.paths, instance)
  return instance
}

function assertPortFreePrecheck(ctx) {
  const file = path.join(ctx.paths.stateDir, 'instance.json')
  if (fs.existsSync(file)) return
}

async function activateBuild(ctx, adapter, { buildId, tgzPath, expected }) {
  await ensureStopped(ctx)
  await adapter.installArtifact(ctx, { tgzPath, buildId })
  await startInstance(ctx, adapter, buildId)
  return adapter.waitForReady(ctx, expected, {
    timeoutMs: ctx.config.health?.timeoutMs ?? 120_000,
    intervalMs: ctx.config.health?.intervalMs ?? 500,
  })
}

async function restorePrevious(ctx, adapter, previousRecord) {
  if (!previousRecord?.artifactPath) return false
  let previousTgz
  try {
    validateBuildId(previousRecord.buildId)
    previousTgz = assertInsideRoot(
      ctx.paths.root,
      path.join(ctx.paths.root, previousRecord.artifactPath),
      `上一版 artifactPath（${previousRecord.buildId}）`,
    )
  } catch (error) {
    ctx.warn(`[tooltest] 拒绝自动退回上一版：${error.message}`)
    return false
  }
  if (!fs.existsSync(previousTgz)) return false
  try {
    await activateBuild(ctx, adapter, {
      buildId: previousRecord.buildId,
      tgzPath: previousTgz,
      expected: expectedOf(previousRecord),
    })
    ctx.warn(`[tooltest] 已自动退回上一版 ${previousRecord.buildId}`)
    return true
  } catch (error) {
    ctx.warn(`[tooltest] 自动退回上一版也失败：${error.message}`)
    return false
  }
}

/** 从 state 记录取 artifact 路径：buildId 与 artifactPath 都要先过校验（篡改的 history 不得派生越界路径）。 */
function artifactPathOf(ctx, record) {
  validateBuildId(record?.buildId)
  if (typeof record?.artifactPath !== 'string' || record.artifactPath === '') {
    throw new TooltestError(`构建记录 ${record?.buildId ?? '?'} 缺少 artifactPath（state 可能损坏）。`, 'STATE_CORRUPT')
  }
  return assertInsideRoot(
    ctx.paths.root,
    path.join(ctx.paths.root, record.artifactPath),
    `artifactPath（${record.buildId}）`,
  )
}

// ── init / up ────────────────────────────────────────────────────────────────

async function cmdInit(ctx, adapter) {
  await ensureInitialized(ctx, adapter)
  ctx.log(`[tooltest] 实例已初始化：${ctx.paths.root}`)
  ctx.log(`  DSH_HOME : ${ctx.paths.dshHome}`)
  ctx.log(`  profile  : ${ctx.config.instance.profile} (${ctx.paths.profileDir})`)
  ctx.log(`  port     : ${ctx.config.instance.host}:${ctx.config.instance.port}`)
  return 0
}

async function cmdUp(ctx, adapter) {
  await ensureInitialized(ctx, adapter)
  const state = await readState(ctx.paths)
  const record = currentRecordOf(state)
  if (!record) {
    throw new TooltestError(
      '测试实例还没有部署任何构建。先执行 deploy --ref <commit>（或 deploy --tgz <path>）——deploy 会自动初始化、启动并验证实例。',
      'NOT_DEPLOYED',
    )
  }
  // state（history / current）被篡改时，在动实例记录之前就拒绝（不清理、不启停）。
  const tgzPath = artifactPathOf(ctx, record)
  const existing = await readInstance(ctx.paths)
  if (existing && isPidAlive(existing.pid)) {
    try {
      const detail = await adapter.probeInstance(ctx, expectedOf(record))
      ctx.log(`[tooltest] 实例已在运行且健康（幂等）：pid ${existing.pid} http://${existing.host}:${existing.port}`)
      if (detail?.loadedVersion) ctx.log(`  loaded: ${detail.loadedVersion}  build: ${record.buildId}`)
      return 0
    } catch (error) {
      ctx.warn(`[tooltest] 实例进程还在（pid ${existing.pid}）但健康检查未通过：${error.message}`)
      throw new TooltestError('实例在运行但不健康。用 `down` 停掉后重新 `deploy`，或看 logs/instance.log。', 'INSTANCE_UNHEALTHY')
    }
  }
  if (existing) await clearInstance(ctx.paths)
  const detail = await activateBuild(ctx, adapter, {
    buildId: record.buildId,
    tgzPath,
    expected: expectedOf(record),
  })
  ctx.log(`[tooltest] 测试实例已启动：http://${ctx.config.instance.host}:${ctx.config.instance.port}`)
  ctx.log(`  build: ${record.buildId}  version: ${detail.loadedVersion ?? record.version}`)
  return 0
}

// ── deploy ───────────────────────────────────────────────────────────────────

async function materializeArtifact(ctx, adapter, flags) {
  const build = ctx.config.build
  if (typeof flags.tgz === 'string') {
    const tgzPath = path.resolve(ctx.cwd, flags.tgz)
    if (!fs.existsSync(tgzPath)) throw new TooltestError(`--tgz 文件不存在：${tgzPath}`, 'ARTIFACT_NOT_FOUND')
    const info = adapter.inspectArtifact(ctx, tgzPath)
    return {
      tgzPath,
      commit: typeof flags.commit === 'string' ? flags.commit : null,
      info,
      scratch: null,
    }
  }
  const ref = flags.ref === undefined || flags.ref === true ? 'HEAD' : String(flags.ref)
  const repoRoot = path.resolve(ctx.baseDir, build.repo ?? '.')
  const rev = await run('git', ['-C', repoRoot, 'rev-parse', '--verify', `${ref}^{commit}`], { cwd: repoRoot, env: ctx.env })
  if (rev.code !== 0) {
    throw new TooltestError(`git 解析 ref 失败（${ref}）：${tail(rev.stderr || rev.stdout)}`, 'BUILD_REF_INVALID')
  }
  const commit = rev.stdout.trim()
  const scratch = path.join(ctx.paths.buildsDir, `.checkout-${process.pid}-${Date.now()}`)
  try {
    await fsp.mkdir(scratch, { recursive: true })
    const archive = await runBuffer('git', ['-C', repoRoot, 'archive', '--format=tar', commit], { cwd: repoRoot, env: ctx.env })
    if (archive.code !== 0) {
      throw new TooltestError(`git archive 失败：${tail(archive.stderr)}`, 'BUILD_CHECKOUT_FAILED')
    }
    await extractTarBuffer(archive.stdout, scratch, { strip: 0 })
    const buildCwd = path.join(scratch, build.cwdRel)
    if (!fs.existsSync(buildCwd)) {
      throw new TooltestError(`构建目录不存在（checkout 内）：${buildCwd}。检查 build.cwd 配置。`, 'BUILD_CWD_MISSING')
    }
    const outDir = path.join(scratch, '.tooltest-out')
    await fsp.mkdir(outDir, { recursive: true })
    const extraEnv = {}
    for (const [key, value] of Object.entries(build.env ?? {})) {
      extraEnv[key] = String(value)
        .replaceAll('{root}', ctx.paths.root)
        .replaceAll('{outDir}', outDir)
        .replaceAll('{home}', process.env.HOME ?? '')
    }
    const env = { ...ctx.env, ...extraEnv, TOOLTEST_OUT_DIR: outDir }
    ctx.log(`[tooltest] 构建 ${commit.slice(0, 12)}（干净检出，非工作区）…`)
    if (build.install) {
      ctx.log(`  $ ${build.install}`)
      const install = await runShell(build.install, { cwd: buildCwd, env, timeoutMs: build.timeoutMs ?? 900_000 })
      if (install.code !== 0) {
        throw new TooltestError(describeFailure('构建依赖安装', install), 'BUILD_INSTALL_FAILED')
      }
    }
    ctx.log(`  $ ${build.command}`)
    const result = await runShell(build.command, { cwd: buildCwd, env, timeoutMs: build.timeoutMs ?? 900_000 })
    if (result.code !== 0) {
      throw new TooltestError(describeFailure('构建命令', result), 'BUILD_FAILED')
    }
    const packCommand = build.pack.replaceAll('{outDir}', outDir)
    ctx.log(`  $ ${packCommand}`)
    const packed = await runShell(packCommand, { cwd: buildCwd, env, timeoutMs: build.timeoutMs ?? 900_000 })
    if (packed.code !== 0) {
      throw new TooltestError(describeFailure('打包', packed), 'BUILD_PACK_FAILED')
    }
    const files = (await fsp.readdir(outDir)).filter((name) => globToRegExp(build.artifact).test(name))
    if (files.length === 0) {
      throw new TooltestError(`构建产物缺失：${outDir} 里没有匹配 ${build.artifact} 的文件`, 'ARTIFACT_NOT_FOUND')
    }
    const stats = await Promise.all(files.map(async (name) => ({ name, stat: await fsp.stat(path.join(outDir, name)) })))
    stats.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    const tgzPath = path.join(outDir, stats[0].name)
    const info = adapter.inspectArtifact(ctx, tgzPath)
    return { tgzPath, commit, info, scratch }
  } catch (error) {
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

function makeBuildId(commit, sha) {
  return `${commit ? commit.slice(0, 8) : 'tgz'}-${sha.slice(0, 8)}`
}

/** tgz 来源 commit 会进入 buildId / history：必须是合法的十六进制 SHA（拒绝时零写入）。 */
function assertValidTgzCommit(flags) {
  if (typeof flags.tgz === 'string' && flags.commit !== undefined) {
    if (typeof flags.commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(flags.commit)) {
      throw new TooltestError(
        `--commit 必须是 7–40 位小写十六进制 commit SHA（当前：${JSON.stringify(String(flags.commit)).slice(0, 60)}）。`
          + '未校验的字符串不允许参与 buildId / 路径。本次未写入任何文件。',
        'BUILD_COMMIT_INVALID',
      )
    }
  }
}

async function cmdDeploy(ctx, adapter, flags) {
  assertValidTgzCommit(flags)
  await ensureInitialized(ctx, adapter)
  const state = await readState(ctx.paths)
  const previous = currentRecordOf(state)
  const previousBuildId = state.current?.buildId ?? null

  let built
  try {
    built = await materializeArtifact(ctx, adapter, flags)
  } catch (error) {
    // 构建失败也要写失败记录（不切 current）。
    const failed = {
      id: newRecordId('d'),
      buildId: null,
      action: 'deploy',
      status: 'failed',
      commit: null,
      commitShort: null,
      version: null,
      sha256: null,
      createdAt: nowIso(),
      previousBuildId,
      verify: null,
      error: error.message,
      artifactPath: null,
    }
    await recordAttempt(ctx.paths, state, failed)
    throw error
  }

  const info = built.info
  const buildId = makeBuildId(built.commit, info.artifactSha256)
  validateBuildId(buildId)
  const makeEntry = (fields) => ({
    id: newRecordId(fields.action === 'rollback' ? 'r' : 'd'),
    buildId,
    action: 'deploy',
    commit: built.commit,
    commitShort: built.commit ? built.commit.slice(0, 12) : null,
    version: info.version,
    sha256: info.artifactSha256,
    packageName: info.packageName,
    fingerprintFile: info.fingerprintFile,
    fingerprint: info.fingerprint,
    createdAt: nowIso(),
    previousBuildId,
    verify: null,
    error: null,
    artifactPath: null,
    installLock: null,
    ...fields,
  })

  try {
    // 幂等：同一 artifact 已经是 current 且实例健康 → 不再写记录。
    if (state.current?.buildId === buildId && previous?.artifactPath) {
      const existingTgz = artifactPathOf(ctx, previous)
      if (fs.existsSync(existingTgz)) {
        try {
          await adapter.probeInstance(ctx, expectedOf(previous))
          ctx.log(`[tooltest] 该构建已是 current 且健康（幂等）：${buildId}`)
          return 0
        } catch {
          ctx.warn('[tooltest] 该构建是 current 但实例不健康，重新安装 / 启动。')
        }
      }
    }

    const destDir = assertInsideRoot(ctx.paths.root, path.join(ctx.paths.buildsDir, buildId), `builds/${buildId}`)
    await fsp.mkdir(destDir, { recursive: true })
    const artifactName = path.basename(built.tgzPath)
    const storedTgz = path.join(destDir, artifactName)
    await fsp.copyFile(built.tgzPath, storedTgz)
    const artifactPath = path.relative(ctx.paths.root, storedTgz)
    await atomicWriteJson(path.join(destDir, 'build.json'), {
      buildId,
      commit: built.commit,
      version: info.version,
      sha256: info.artifactSha256,
      artifactSha256: info.artifactSha256,
      packageName: info.packageName,
      fingerprintFile: info.fingerprintFile,
      fingerprint: info.fingerprint,
      artifactFile: artifactName,
      createdAt: nowIso(),
    })

    ctx.log(`[tooltest] 部署 ${buildId}（${info.packageName}@${info.version}, sha256 ${info.artifactSha256.slice(0, 12)}…）`)
    let detail
    try {
      detail = await activateBuild(ctx, adapter, {
        buildId,
        tgzPath: storedTgz,
        expected: expectedOf({ ...makeEntry({}), ...info }),
      })
    } catch (error) {
      const failed = makeEntry({
        status: 'failed',
        error: error.message,
        artifactPath,
      })
      await recordAttempt(ctx.paths, state, failed)
      if (previous?.artifactPath) await restorePrevious(ctx, adapter, previous)
      throw new TooltestError(
        `部署失败：${error.message}\ncurrent 保持为上一版：${previousBuildId ?? '(无)'}。失败已写入 history。`,
        error.code ?? 'DEPLOY_FAILED',
      )
    }

    const installLock = typeof adapter.installLockDigest === 'function' ? await adapter.installLockDigest(ctx) : null
    const entry = makeEntry({
      status: 'current',
      verify: detail,
      artifactPath,
      installLock,
      note: typeof flags.note === 'string' ? flags.note : null,
    })
    await recordAttempt(ctx.paths, state, entry)
    ctx.log(`[tooltest] 部署成功：current = ${buildId}`)
    ctx.log(`  version    : ${detail.loadedVersion ?? info.version}`)
    ctx.log(`  fingerprint: ${info.fingerprintFile} ${info.fingerprint.slice(0, 16)}…（安装后回读一致）`)
    ctx.log(`  instance   : http://${ctx.config.instance.host}:${ctx.config.instance.port}/`)
    return 0
  } finally {
    if (built.scratch) await fsp.rm(built.scratch, { recursive: true, force: true }).catch(() => {})
  }
}

// ── status / history / verify ────────────────────────────────────────────────

async function buildStatus(ctx, adapter) {
  const state = await readState(ctx.paths)
  const record = currentRecordOf(state)
  const instance = await readInstance(ctx.paths)
  const alive = Boolean(instance && isPidAlive(instance.pid))
  const status = {
    name: ctx.name,
    adapter: ctx.adapterName,
    root: ctx.paths.root,
    dshHome: ctx.paths.dshHome,
    profile: ctx.config.instance.profile,
    profileDir: ctx.paths.profileDir,
    host: ctx.config.instance.host,
    port: ctx.config.instance.port,
    url: `http://${ctx.config.instance.host}:${ctx.config.instance.port}/`,
    pid: instance?.pid ?? null,
    running: alive,
    current: state.current
      ? { buildId: state.current.buildId, version: state.current.version, commit: state.current.commit, sha256: state.current.sha256, updatedAt: state.current.updatedAt }
      : null,
    health: { ok: false },
  }
  if (alive) {
    try {
      const detail = await adapter.probeInstance(ctx, expectedOf(record))
      status.health = { ok: true, loadedVersion: detail.loadedVersion, fingerprint: detail.fingerprint, checkedAt: detail.checkedAt }
    } catch (error) {
      status.health = { ok: false, error: error.message }
    }
  } else if (instance) {
    status.health = { ok: false, error: `记录的 pid ${instance.pid} 已不在` }
  } else {
    status.health = { ok: false, error: '实例未启动' }
  }
  return status
}

function printStatus(ctx, s) {
  ctx.log(`实例：${s.running ? `运行中 pid ${s.pid}` : '未运行'}  ${s.url}`)
  ctx.log(`  root      : ${s.root}`)
  ctx.log(`  DSH_HOME  : ${s.dshHome}`)
  ctx.log(`  profile   : ${s.profile}  (${s.profileDir})`)
  ctx.log(`  current   : ${s.current ? `${s.current.buildId}  version ${s.current.version}  commit ${s.current.commit ?? '(tgz)'}` : '(尚未部署)'}`)
  ctx.log(`  health    : ${s.health.ok ? `ok  loadedVersion=${s.health.loadedVersion}  fingerprint=${s.health.fingerprint?.match ? 'match' : '(未比对)'}` : `失败 — ${s.health.error}`}`)
}

async function cmdStatus(ctx, adapter, flags) {
  const status = await buildStatus(ctx, adapter)
  if (flags.json) ctx.log(JSON.stringify(status, null, 2))
  else printStatus(ctx, status)
  return 0
}

async function cmdHistory(ctx, flags) {
  const state = await readState(ctx.paths)
  if (flags.json) {
    ctx.log(JSON.stringify(state.history, null, 2))
    return 0
  }
  if (state.history.length === 0) {
    ctx.log('(还没有部署记录)')
    return 0
  }
  ctx.log(formatTable(state.history, [
    { title: 'buildId', get: (row) => row.buildId ?? '(none)' },
    { title: 'action', get: (row) => row.action },
    { title: 'status', get: (row) => row.status },
    { title: 'version', get: (row) => row.version ?? '-' },
    { title: 'commit', get: (row) => row.commitShort ?? (row.commit ? row.commit.slice(0, 12) : '-') },
    { title: 'createdAt', get: (row) => row.createdAt },
    { title: 'error', get: (row) => (row.error ? String(row.error).split('\n')[0].slice(0, 80) : '') },
  ]))
  return 0
}

async function cmdVerify(ctx, adapter, flags) {
  const state = await readState(ctx.paths)
  const record = currentRecordOf(state)
  if (!record) throw new TooltestError('还没有 current 构建，先 deploy。', 'NOT_DEPLOYED')
  const instance = await readInstance(ctx.paths)
  if (!instance || !isPidAlive(instance.pid)) {
    throw new TooltestError(`实例未在运行（pid ${instance?.pid ?? '无'}）。用 up 或 deploy 启动。`, 'VERIFY_NOT_RUNNING')
  }
  if (!(await isPortListening(ctx.config.instance.host, ctx.config.instance.port))) {
    throw new TooltestError(`实例端口 ${ctx.config.instance.port} 没有在监听（pid ${instance.pid}）。`, 'VERIFY_PORT_CLOSED')
  }
  const detail = await adapter.probeInstance(ctx, expectedOf(record))
  if (flags.json) ctx.log(JSON.stringify({ ok: true, buildId: record.buildId, ...detail }, null, 2))
  else {
    ctx.log(`[tooltest] verify OK：current ${record.buildId}`)
    ctx.log(`  plugin     : ${detail.plugin}`)
    ctx.log(`  version    : ${detail.loadedVersion}${record.version && detail.loadedVersion === record.version ? ' (匹配记录)' : ''}`)
    if (detail.fingerprint) ctx.log(`  fingerprint: ${detail.fingerprint.file} ${detail.fingerprint.actual} (match=${detail.fingerprint.match})`)
    if (detail.client) ctx.log(`  client     : ${detail.client.url ?? '(n/a)'}  bytes=${detail.client.bytes}  containsNeedle=${detail.client.containsNeedle}`)
    ctx.log(`  instance   : ${detail.instanceUrl}`)
  }
  return 0
}

// ── rollback / down / prune / clean / snapshot ───────────────────────────────

async function cmdRollback(ctx, adapter, flags, args) {
  const state = await readState(ctx.paths)
  const target = resolveRollbackTarget(state.history, state.current, args[0])
  validateBuildId(target.buildId)
  if (typeof target.artifactPath !== 'string' || target.artifactPath === '') {
    throw new TooltestError(
      `回滚目标 ${target.buildId} 的 artifact 不存在（可能被 prune 清理）：(无记录)。用 history 选择其它 buildId。`,
      'ROLLBACK_ARTIFACT_MISSING',
    )
  }
  const targetTgz = assertInsideRoot(
    ctx.paths.root,
    path.join(ctx.paths.root, target.artifactPath),
    `artifactPath（${target.buildId}）`,
  )
  if (!fs.existsSync(targetTgz)) {
    throw new TooltestError(
      `回滚目标 ${target.buildId} 的 artifact 不存在（可能被 prune 清理）：${targetTgz}。用 history 选择其它 buildId。`,
      'ROLLBACK_ARTIFACT_MISSING',
    )
  }
  const from = state.current?.buildId ?? null
  ctx.log(`[tooltest] 回滚 ${from} → ${target.buildId}`)
  let detail
  try {
    detail = await activateBuild(ctx, adapter, {
      buildId: target.buildId,
      tgzPath: targetTgz,
      expected: expectedOf(target),
    })
  } catch (error) {
    const failed = {
      id: newRecordId('r'),
      buildId: target.buildId,
      action: 'rollback',
      status: 'failed',
      commit: target.commit ?? null,
      commitShort: target.commitShort ?? null,
      version: target.version ?? null,
      sha256: target.sha256 ?? null,
      packageName: target.packageName,
      fingerprintFile: target.fingerprintFile,
      fingerprint: target.fingerprint,
      createdAt: nowIso(),
      previousBuildId: from,
      verify: null,
      error: error.message,
      artifactPath: target.artifactPath ?? null,
    }
    await recordAttempt(ctx.paths, state, failed)
    // 尝试恢复原 current
    const current = currentRecordOf(state)
    if (current && current.buildId !== target.buildId) await restorePrevious(ctx, adapter, current)
    throw new TooltestError(`回滚失败：${error.message}\ncurrent 保持为 ${from}。`, error.code ?? 'ROLLBACK_FAILED')
  }
  const installLock = typeof adapter.installLockDigest === 'function' ? await adapter.installLockDigest(ctx) : null
  const entry = {
    id: newRecordId('r'),
    buildId: target.buildId,
    action: 'rollback',
    status: 'current',
    commit: target.commit ?? null,
    commitShort: target.commitShort ?? null,
    version: target.version ?? null,
    sha256: target.sha256 ?? null,
    packageName: target.packageName,
    fingerprintFile: target.fingerprintFile,
    fingerprint: target.fingerprint,
    createdAt: nowIso(),
    previousBuildId: from,
    verify: detail,
    error: null,
    artifactPath: target.artifactPath ?? null,
    installLock,
    note: typeof flags.note === 'string' ? flags.note : null,
  }
  await recordAttempt(ctx.paths, state, entry)
  ctx.log(`[tooltest] 回滚成功：current = ${target.buildId}（version ${detail.loadedVersion ?? target.version}）`)
  ctx.log(`  fingerprint: ${target.fingerprintFile} ${String(target.fingerprint).slice(0, 16)}…（回读一致）`)
  return 0
}

async function cmdDown(ctx) {
  const instance = await readInstance(ctx.paths)
  if (!instance) {
    ctx.log('[tooltest] 实例未运行（没有 instance.json）。')
    return 0
  }
  const result = await stopTrackedProcess(instance, { log: (line) => ctx.log(line) })
  if (!result.stopped) {
    throw new TooltestError(`停止实例失败：${result.note}`, 'STOP_FAILED')
  }
  await clearInstance(ctx.paths)
  const closed = await waitForPortClosed(ctx.config.instance.host, ctx.config.instance.port)
  ctx.log(`[tooltest] ${result.note}；端口 ${ctx.config.instance.port} ${closed ? '已释放' : '仍在监听（可能被别的进程占用）'}`)
  return 0
}

async function cmdPrune(ctx, flags) {
  const state = await readState(ctx.paths)
  const keep = flags.keep !== undefined ? Number(flags.keep) : (ctx.config.state?.retainBuilds ?? 3)
  if (!Number.isInteger(keep) || keep < 0) throw new TooltestError('--keep 必须是非负整数', 'PRUNE_BAD_ARG')
  const prunable = selectPrunableBuilds(state.history, state.current, keep)
  if (prunable.length === 0) {
    ctx.log(`[tooltest] 没有可清理的旧构建（保留最近 ${keep} 个成功构建 + current）。`)
    return 0
  }
  // 先全部校验再删：history 里只要有一条被篡改的 buildId，整次 prune 拒绝、一个都不删。
  const targets = prunable.map((buildId) => ({
    buildId,
    dir: assertInsideRoot(
      ctx.paths.root,
      path.join(ctx.paths.buildsDir, validateBuildId(buildId)),
      `builds/${buildId}`,
    ),
  }))
  for (const { buildId, dir } of targets) {
    if (!fs.existsSync(dir)) continue
    await fsp.rm(dir, { recursive: true, force: true })
    ctx.log(`[tooltest] 已清理旧构建：${buildId}（${dir}）`)
  }
  return 0
}

async function cmdClean(ctx) {
  if (!fs.existsSync(ctx.paths.root)) {
    ctx.log(`[tooltest] 实例根目录不存在，无需清理：${ctx.paths.root}`)
    return 0
  }
  const markerFile = path.join(ctx.paths.root, MARKER_FILENAME)
  if (!fs.existsSync(markerFile)) {
    throw new TooltestError(
      `拒绝清理：${ctx.paths.root} 里没有 .tooltest-instance.json 标记（不是 tooltest 创建的目录？）。`
        + '请手动确认后删除，或换一个实例 root。',
      'CLEAN_NOT_OWNED',
    )
  }
  const marker = readMarker(ctx)
  if (!marker || marker.tool !== 'alflow-tooltest') {
    throw new TooltestError(
      `拒绝清理：${ctx.paths.root} 的 ${MARKER_FILENAME} 不是有效的 tooltest 标记（tool !== alflow-tooltest）。`,
      'CLEAN_NOT_OWNED',
    )
  }
  if (marker.name !== ctx.name) {
    throw new TooltestError(
      `拒绝清理：${ctx.paths.root} 是另一个 tooltest 实例的 root（marker name=${marker.name}，当前配置 name=${ctx.name}）。`,
      'CLEAN_OWNER_MISMATCH',
    )
  }
  // 只删 tooltest 自己的子目录：root 下出现任何不认识的条目就整体拒绝（连停实例都不做）。
  let entries = await fsp.readdir(ctx.paths.root)
  let foreign = foreignRootEntries(ctx, entries, marker)
  if (foreign.length > 0) {
    throw new TooltestError(
      `拒绝清理：${ctx.paths.root} 下还有非 tooltest 自己的条目（${foreign.slice(0, 10).join(', ')}）。`
        + '只删除 tooltest 自己建的东西；请先手动确认并移走这些条目。',
      'CLEAN_FOREIGN_CONTENT',
    )
  }
  const instance = await readInstance(ctx.paths)
  if (instance) {
    const result = await stopTrackedProcess(instance, { log: (line) => ctx.log(line) })
    if (!result.stopped) throw new TooltestError(`停止实例失败：${result.note}`, 'STOP_FAILED')
    await clearInstance(ctx.paths)
    await waitForPortClosed(ctx.config.instance.host, ctx.config.instance.port)
  }
  entries = await fsp.readdir(ctx.paths.root)
  foreign = foreignRootEntries(ctx, entries, marker)
  if (foreign.length > 0) {
    throw new TooltestError(
      `拒绝清理：${ctx.paths.root} 下出现非 tooltest 自己的条目（${foreign.slice(0, 10).join(', ')}），未删除任何内容。`,
      'CLEAN_FOREIGN_CONTENT',
    )
  }
  for (const name of entries) {
    await fsp.rm(path.join(ctx.paths.root, name), { recursive: true, force: true })
  }
  // 只删自己的条目；目录空了才删 root 本身。
  if ((await fsp.readdir(ctx.paths.root)).length === 0) {
    await fsp.rmdir(ctx.paths.root)
    ctx.log(`[tooltest] 已删除实例根目录：${ctx.paths.root}`)
  } else {
    ctx.warn(`[tooltest] root 里仍有未知条目，保留 root：${ctx.paths.root}`)
  }
  return 0
}

async function cmdSnapshot(ctx, adapter, flags) {
  await ensureInitialized(ctx, adapter)
  const info = await createSnapshot(ctx, {
    source: typeof flags.source === 'string' ? flags.source : undefined,
    apply: flags.apply !== false,
  })
  ctx.log(`[tooltest] 快照完成：${info.source} → ${info.staging}`)
  ctx.log(`  files: ${info.filesBefore}  redactions: ${info.redactions}  applied: ${info.applied}`)
  if (info.jsonFiles) {
    ctx.log(`  JSON 脱敏（含回退数据源）：.json ${info.jsonFiles.json} 个  .json.bak ${info.jsonFiles.jsonBak} 个`)
  }
  const residual = info.residualLivePaths
  if (residual && residual.files > 0) {
    const bk = residual.byFileKind
    const byKind = bk
      ? `（.json ${bk.json.occurrences} 处/${bk.json.files} 文件，.json.bak ${bk.jsonBak.occurrences} 处/${bk.jsonBak.files} 文件，其它 ${bk.other.occurrences} 处/${bk.other.files} 文件）`
      : ''
    ctx.log(`  残留 live 路径（脱敏后仅剩自由文本，按键脱敏覆盖不到）：${residual.occurrences} 处 / ${residual.files} 个文件${byKind}`)
    if (residual.topFiles?.length) {
      ctx.log(`  最多的文件：${residual.topFiles.slice(0, 5).map((row) => `${row.file}(${row.occurrences})`).join(', ')}`)
    }
    ctx.log('  注意：快照票只读——不要在实例里对快照票执行 worktree / 合并 / 预览 / 清理。')
  }
  ctx.log(`  source hash before: ${info.sourceHashBefore}`)
  ctx.log(`  source hash after : ${info.sourceHashAfter}`)
  if (info.unchanged) ctx.log('  只读证明：源目录前后哈希一致 ✓')
  else {
    ctx.warn(`  ⚠ 源目录在该窗口内发生了变化（${info.changedCount} 个文件，可能是 live 进程正在写入）：${info.changedFiles.slice(0, 10).join(', ')}`)
    ctx.warn('  快照过程本身只读；变化的文件全部来自源目录上的其它写入者。')
  }
  return 0
}

export { HELP }
