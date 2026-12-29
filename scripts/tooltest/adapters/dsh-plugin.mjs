// dsh-plugin 适配器：把 dsh plugin tgz 安装进隔离 profile，起独立 DSH 实例并回读验证。
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import path from 'node:path'
import { run, tail } from '../lib/exec.mjs'
import { readJson, atomicWriteJson, readTarGz, sha256, TooltestError, isInside, nowIso, expandHome, secureDir } from '../lib/util.mjs'

export const name = 'dsh-plugin'

const DEFAULT_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-desktop-host',
]

export function dshBinCandidates(ctx) {
  const out = []
  if (ctx.config.instance.dshBin) out.push(ctx.config.instance.dshBin)
  if (ctx.env.DSH_CLI) out.push(ctx.env.DSH_CLI)
  if (ctx.env.DSH_BIN) out.push(ctx.env.DSH_BIN)
  for (const dir of String(ctx.env.PATH ?? '').split(path.delimiter)) {
    if (dir) out.push(path.join(dir, 'dsh'))
  }
  if (process.platform === 'darwin') {
    out.push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
    out.push(path.join(process.env.HOME ?? '', 'Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'))
  }
  // 从 DSH_INSTALL_DIR（app.asar 内的 @deepseek-ai/dsh）向上找一个 runtime/cli/bin/dsh
  if (ctx.env.DSH_INSTALL_DIR) {
    let dir = path.resolve(ctx.env.DSH_INSTALL_DIR)
    for (let i = 0; i < 8; i += 1) {
      out.push(path.join(dir, 'runtime', 'cli', 'bin', 'dsh'))
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return [...new Set(out.filter(Boolean))]
}

export function resolveDshBin(ctx) {
  for (const candidate of dshBinCandidates(ctx)) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      /* next */
    }
  }
  throw new TooltestError(
    '找不到 DSH CLI 可执行文件。设置环境变量 DSH_CLI=<dsh 路径>，或在 tooltest.config.json 的 instance.dshBin 写绝对路径。'
      + '（macOS 默认位置：/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh）',
    'DSH_NOT_FOUND',
  )
}

export function dshEnv(ctx) {
  // 继承的 DSH_* 不能把实例带回 live：显式剔除，再由运行器固定注入隔离值。
  const inherited = { ...ctx.env }
  for (const key of ['DSH_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR']) delete inherited[key]
  const extra = {}
  for (const [key, value] of Object.entries(ctx.config.instance.env ?? {})) {
    extra[key] = expandHome(String(value))
  }
  return {
    ...inherited,
    ...extra,
    DSH_HOME: ctx.paths.dshHome,
    ALFLOW_WORKBENCH_AUTO_UPDATE: 'off',
    // 部署期 pnpm 的 store 必须落在实例 root 内（否则会复用 live 的全局 store / 写到 /tmp）。
    npm_config_store_dir: path.join(ctx.paths.root, '.pnpm-store'),
    NO_UPDATE_NOTIFIER: '1',
    npm_config_update_notifier: 'false',
  }
}

export async function initProfile(ctx) {
  const { paths, config } = ctx
  await secureDir(paths.dshHome)
  await secureDir(path.join(paths.dshHome, 'profiles'))
  await secureDir(path.join(paths.dshHome, 'profiles', config.instance.profile))
  const profileDir = paths.profileDir
  const pkgFile = path.join(profileDir, 'package.json')
  if (!fs.existsSync(pkgFile)) {
    await atomicWriteJson(pkgFile, {
      name: `dsh-profile-${config.instance.profile}`,
      private: true,
      dependencies: {},
      dsh: {
        profile: {
          bundles: config.instance.bundles ?? DEFAULT_BUNDLES,
        },
      },
    })
  }
  for (const file of ['cordis.yml', 'cordis.patch.yml']) {
    const target = path.join(profileDir, file)
    if (!fs.existsSync(target)) await fsp.writeFile(target, '[]\n', 'utf8')
  }
  await secureDir(paths.logsDir)
  await secureDir(paths.buildsDir)
  await secureDir(paths.stateDir)
}

/** 部署后 profile 的 pnpm-lock.yaml 指纹（供 history 审计）；不存在返回 null（http-app 没有锁）。 */
export async function installLockDigest(ctx) {
  const file = path.join(ctx.paths.profileDir, 'pnpm-lock.yaml')
  try {
    return { file: 'pnpm-lock.yaml', sha256: sha256(await fsp.readFile(file)) }
  } catch {
    return null
  }
}

// ── artifact 解析 / 指纹 ─────────────────────────────────────────────────────

export function inspectArtifact(ctx, tgzPath) {
  const entries = readTarGz(tgzPath)
  const pkgEntry = entries.get('package/package.json') ?? entries.get('package.json')
  if (!pkgEntry) {
    throw new TooltestError(`artifact 不是合法 npm 包（缺 package/package.json）：${tgzPath}`, 'ARTIFACT_INVALID')
  }
  let pkg
  try {
    pkg = JSON.parse(pkgEntry.toString('utf8'))
  } catch (error) {
    throw new TooltestError(`artifact 里 package.json 读不了：${error.message}`, 'ARTIFACT_INVALID')
  }
  if (!pkg.name || !pkg.version) {
    throw new TooltestError('artifact package.json 缺 name / version', 'ARTIFACT_INVALID')
  }
  if (!pkg.dsh?.bundle?.patch) {
    throw new TooltestError(`artifact ${pkg.name}@${pkg.version} 没有 dsh.bundle.patch，不是 DSH 插件包`, 'ARTIFACT_INVALID')
  }
  const fingerprintFile = ctx.config.adapterConfig?.fingerprintFile ?? 'dsh/server.js'
  const fpEntry = entries.get(`package/${fingerprintFile}`)
  if (!fpEntry) {
    throw new TooltestError(`artifact 缺少指纹文件 package/${fingerprintFile}`, 'ARTIFACT_INVALID')
  }
  return {
    packageName: pkg.name,
    version: pkg.version,
    fingerprintFile,
    fingerprint: sha256(fpEntry),
    artifactSha256: sha256(fs.readFileSync(tgzPath)),
    bytes: fs.statSync(tgzPath).size,
  }
}

export async function installedFingerprint(ctx, info) {
  const target = path.join(ctx.paths.profileDir, 'node_modules', info.packageName, info.fingerprintFile)
  try {
    return sha256(await fsp.readFile(target))
  } catch (error) {
    throw new TooltestError(`回读安装后的指纹文件失败：${target}：${error.message}`, 'FINGERPRINT_MISSING')
  }
}

export async function installedVersion(ctx, packageName) {
  const pkgFile = path.join(ctx.paths.profileDir, 'node_modules', packageName, 'package.json')
  try {
    const pkg = JSON.parse(await fsp.readFile(pkgFile, 'utf8'))
    return pkg.version ?? null
  } catch {
    return null
  }
}

// ── 安装 / 启动 / 停止 ──────────────────────────────────────────────────────

export async function installArtifact(ctx, { tgzPath }) {
  const dshBin = resolveDshBin(ctx)
  const result = await run(dshBin, ['plugin', '--profile', ctx.config.instance.profile, 'add', tgzPath], {
    cwd: ctx.paths.root,
    env: dshEnv(ctx),
    timeoutMs: ctx.config.build?.installTimeoutMs ?? 600_000,
  })
  if (result.code !== 0) {
    throw new TooltestError(
      `安装 artifact 到实例 profile 失败（dsh plugin add）。${tail(result.stderr || result.stdout)}`,
      'INSTALL_FAILED',
    )
  }
}

export function instanceSpawnSpec(ctx) {
  const { config, paths } = ctx
  const dshBin = resolveDshBin(ctx)
  const logFile = path.join(paths.logsDir, 'instance.log')
  return {
    command: dshBin,
    args: [
      '--profile', config.instance.profile,
      '--host', config.instance.host,
      '--port', String(config.instance.port),
      '--no-open',
    ],
    cwd: paths.root,
    env: dshEnv(ctx),
    logFile,
    // ps 命令校验（ps 可用时）用来确认 stop 只停自己的进程。
    marker: `--profile ${config.instance.profile}`,
  }
}

// ── 健康检查 / 回读 ─────────────────────────────────────────────────────────

function parseDshUrl(logText) {
  const matches = [...logText.matchAll(/dsh web:\s+(http:\/\/\S+)/g)]
  if (matches.length === 0) return null
  const raw = matches[matches.length - 1][1].trim()
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

async function loginDsh(baseUrl, token) {
  const url = `${baseUrl}/?token=${encodeURIComponent(token)}`
  const response = await fetch(url, { redirect: 'manual' })
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : [])
  const pairs = setCookies.map((value) => value.split(';')[0].trim()).filter(Boolean)
  if (pairs.length === 0) {
    throw new TooltestError(`向测试实例换取登录 cookie 失败（HTTP ${response.status}）`, 'HEALTH_AUTH_FAILED')
  }
  return pairs.join('; ')
}

async function readMeta(baseUrl, cookie) {
  const response = await fetch(`${baseUrl}/api/alflow/meta`, { headers: { cookie } })
  if (!response.ok) throw new TooltestError(`/api/alflow/meta 返回 HTTP ${response.status}`, 'HEALTH_META_FAILED')
  return response.json()
}

/**
 * 一次完整回读：meta 200 + plugin 名 + 数据根在实例内 + 页面列了插件 client 且能取到。
 * 这是「看板可渲染」的可自动化证据：DSH 的右侧栏 slot 由这份 client 模块注册（S0 spike 已用真实浏览器截图验证）。
 */
export async function probeInstance(ctx, expected = {}) {
  const { config, paths } = ctx
  const host = config.instance.host
  const port = config.instance.port
  const baseUrl = `http://${host}:${port}`
  const logFile = path.join(paths.logsDir, 'instance.log')
  let logText = ''
  try {
    logText = await fsp.readFile(logFile, 'utf8')
  } catch {
    /* no log yet */
  }
  const url = parseDshUrl(logText)
  if (!url) throw new TooltestError('实例日志里还没有 dsh web 地址（尚未就绪）', 'HEALTH_NOT_READY')
  const token = url.searchParams.get('token')
  if (!token) throw new TooltestError('实例日志的 dsh web 地址里没有 token', 'HEALTH_NOT_READY')
  const cookie = await loginDsh(baseUrl, token)

  const meta = await readMeta(baseUrl, cookie)
  const expectPlugin = config.adapterConfig?.expectPlugin ?? config.name
  if (meta.plugin !== expectPlugin) {
    throw new TooltestError(`实例 /api/alflow/meta 的 plugin 是 ${meta.plugin}，期望 ${expectPlugin}`, 'HEALTH_PLUGIN_MISMATCH')
  }
  if (meta.root && !isInside(meta.root, paths.dshHome)) {
    throw new TooltestError(`实例数据根不在实例 DSH_HOME 内：${meta.root}`, 'HEALTH_NOT_ISOLATED')
  }

  const pageResponse = await fetch(`${baseUrl}/`, { headers: { cookie } })
  const html = await pageResponse.text()
  const clientScript = config.adapterConfig?.clientScript ?? `${expectPlugin}/client.js`
  if (!html.includes(clientScript)) {
    throw new TooltestError(`实例首页没有加载插件 client 模块（${clientScript}）—— 看板不会渲染`, 'HEALTH_CLIENT_MISSING')
  }
  // 从首页的 plugins/??... 预加载链接里找出**包含这个 client**的那条并实际取一次。
  // （首页有多条合并 bundle 链接，不能拿第一条；S0 实测含插件的 bundle 在第二条。）
  const links = [...html.matchAll(/href="([^"]*plugins\/\?\?[^"]*?)"/g)].map((m) => m[1].replaceAll('&amp;', '&'))
  const href = links.find((link) => link.includes(clientScript))
  if (!href) {
    throw new TooltestError(`首页没有引用插件 client 的预加载链接（${clientScript}）—— 看板不会渲染`, 'HEALTH_CLIENT_MISSING')
  }
  const clientUrl = new URL(href, `${baseUrl}/`).toString()
  const clientResponse = await fetch(clientUrl, { headers: { cookie } })
  const text = await clientResponse.text()
  const needle = config.adapterConfig?.clientNeedle ?? 'AlFlow'
  const client = {
    url: clientUrl.split('?')[0],
    status: clientResponse.status,
    bytes: Buffer.byteLength(text),
    containsNeedle: text.includes(needle),
  }
  if (clientResponse.status !== 200) {
    throw new TooltestError(`插件 client 模块取不到（HTTP ${clientResponse.status}）`, 'HEALTH_CLIENT_FAILED')
  }
  if (!client.containsNeedle) {
    throw new TooltestError(`插件 client 模块里没有找到预期内容（${needle}）`, 'HEALTH_CLIENT_FAILED')
  }

  let loadedVersion = null
  let fingerprintActual = null
  if (expected.packageName && expected.fingerprintFile) {
    loadedVersion = await installedVersion(ctx, expected.packageName)
    fingerprintActual = await installedFingerprint(ctx, expected)
    if (expected.fingerprint && fingerprintActual !== expected.fingerprint) {
      throw new TooltestError(
        `安装后关键文件指纹不符：${expected.fingerprintFile} 期望 ${expected.fingerprint}，实际 ${fingerprintActual}`,
        'HEALTH_FINGERPRINT_MISMATCH',
      )
    }
    if (expected.version && loadedVersion !== expected.version) {
      throw new TooltestError(`安装后回读版本不符：期望 ${expected.version}，实际 ${loadedVersion}`, 'HEALTH_VERSION_MISMATCH')
    }
  }

  return {
    ok: true,
    checkedAt: nowIso(),
    plugin: meta.plugin,
    dataRoot: meta.root,
    revision: meta.revision,
    loadedVersion,
    fingerprint: expected.fingerprint
      ? { file: expected.fingerprintFile, expected: expected.fingerprint, actual: fingerprintActual, match: true }
      : null,
    client,
    metaUrl: `${baseUrl}/api/alflow/meta`,
    instanceUrl: baseUrl,
  }
}

/** 轮询等待实例就绪。调用方保证进程已启动。 */
export async function waitForReady(ctx, expected, { timeoutMs = 120_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  for (;;) {
    try {
      return await probeInstance(ctx, expected)
    } catch (error) {
      lastError = error
      // 端口都没起来 / 还没就绪 → 继续等；其它确定性失败也继续等到超时以给出日志。
      if (Date.now() > deadline) {
        let logTail = ''
        try {
          logTail = tail(await fsp.readFile(path.join(ctx.paths.logsDir, 'instance.log'), 'utf8'), 3000)
        } catch {
          /* ignore */
        }
        throw new TooltestError(
          `等待测试实例就绪超时（${Math.round(timeoutMs / 1000)}s）：${lastError?.message ?? 'unknown'}\n--- 实例日志尾部 ---\n${logTail}`,
          'HEALTH_TIMEOUT',
        )
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
  }
}

export async function isInstanceHealthy(ctx) {
  try {
    await probeInstance(ctx, {})
    return true
  } catch {
    return false
  }
}
