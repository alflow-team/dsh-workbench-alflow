// http-app 示例适配器：一个「构建 tgz → 解到实例目录 → 起 HTTP 进程 → /health 回读」的最小工具。
// 用途：证明运行器核心与 dsh-workbench-alflow 无关（AC-10 第二工具示例 / 自动化测试）。
// 不是同步服务、官网、移动端的生产适配器。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  extractTarGz, readJson, readTarGz, sha256, TooltestError, atomicWriteJson, isInside, nowIso,
  validateBuildId, assertInsideRoot,
} from '../lib/util.mjs'

export const name = 'http-app'

export function inspectArtifact(ctx, tgzPath) {
  const entries = readTarGz(tgzPath)
  const pkgEntry = entries.get('package/package.json') ?? entries.get('package.json')
  if (!pkgEntry) throw new TooltestError(`artifact 缺 package/package.json：${tgzPath}`, 'ARTIFACT_INVALID')
  const pkg = JSON.parse(pkgEntry.toString('utf8'))
  const fingerprintFile = ctx.config.adapterConfig?.fingerprintFile ?? 'server.mjs'
  const fp = entries.get(`package/${fingerprintFile}`) ?? entries.get(fingerprintFile)
  if (!pkg.name || !pkg.version) throw new TooltestError('artifact package.json 缺 name / version', 'ARTIFACT_INVALID')
  if (!fp) throw new TooltestError(`artifact 缺指纹文件 ${fingerprintFile}`, 'ARTIFACT_INVALID')
  return {
    packageName: pkg.name,
    version: pkg.version,
    fingerprintFile,
    fingerprint: sha256(fp),
    artifactSha256: sha256(fs.readFileSync(tgzPath)),
    bytes: fs.statSync(tgzPath).size,
  }
}

async function installedMetaFile(ctx) {
  return path.join(ctx.paths.stateDir, 'http-app-installed.json')
}

export async function initProfile(ctx) {
  await fsp.mkdir(path.join(ctx.paths.stateDir, 'installed'), { recursive: true })
  await fsp.mkdir(ctx.paths.logsDir, { recursive: true })
  await fsp.mkdir(ctx.paths.buildsDir, { recursive: true })
}

export async function installArtifact(ctx, { tgzPath, buildId }) {
  const dest = assertInsideRoot(
    ctx.paths.root,
    path.join(ctx.paths.stateDir, 'installed', validateBuildId(buildId)),
    'http-app installed/<buildId>',
  )
  await fsp.rm(dest, { recursive: true, force: true })
  await fsp.mkdir(dest, { recursive: true })
  await extractTarGz(tgzPath, dest, { strip: 1 })
  await atomicWriteJson(await installedMetaFile(ctx), { buildId, dir: dest, installedAt: nowIso() })
  return { installedDir: dest }
}

export async function installedFingerprint(ctx, info) {
  const installed = await readJson(await installedMetaFile(ctx), null)
  if (!installed) throw new TooltestError('http-app 实例还没有安装任何构建', 'FINGERPRINT_MISSING')
  const dir = assertInsideRoot(ctx.paths.root, installed.dir, 'http-app installed.dir')
  return sha256(await fsp.readFile(path.join(dir, info.fingerprintFile)))
}

export async function installedVersion(ctx, packageName) {
  const installed = await readJson(await installedMetaFile(ctx), null)
  if (!installed) return null
  const dir = assertInsideRoot(ctx.paths.root, installed.dir, 'http-app installed.dir')
  const pkg = await readJson(path.join(dir, 'package.json'), null)
  return pkg && pkg.name === packageName ? pkg.version : null
}

export async function instanceSpawnSpec(ctx) {
  const installed = await readJson(await installedMetaFile(ctx), null)
  if (!installed) throw new TooltestError('http-app 实例还没有安装任何构建，先 deploy', 'NOT_INSTALLED')
  const entry = ctx.config.adapterConfig?.entry ?? 'server.mjs'
  const dir = assertInsideRoot(ctx.paths.root, installed.dir, 'http-app installed.dir')
  const logFile = path.join(ctx.paths.logsDir, 'instance.log')
  return {
    command: process.execPath,
    args: [path.join(dir, entry)],
    cwd: dir,
    env: {
      ...ctx.env,
      PORT: String(ctx.config.instance.port),
      HOST: ctx.config.instance.host,
      TOOLTEST_BUILD_ID: installed.buildId,
    },
    logFile,
    marker: dir,
  }
}

export async function probeInstance(ctx, expected = {}) {
  const { config } = ctx
  const baseUrl = `http://${config.instance.host}:${config.instance.port}`
  const healthRes = await fetch(`${baseUrl}/health`)
  if (!healthRes.ok) throw new TooltestError(`/health 返回 HTTP ${healthRes.status}`, 'HEALTH_FAILED')
  const health = await healthRes.json()
  if (health.ok !== true) throw new TooltestError('/health 未返回 ok:true', 'HEALTH_FAILED')
  if (expected.packageName && health.name !== expected.packageName) {
    throw new TooltestError(`/health name=${health.name}，期望 ${expected.packageName}`, 'HEALTH_PLUGIN_MISMATCH')
  }

  let loadedVersion = health.version ?? null
  let fingerprint = null
  if (expected.packageName) {
    loadedVersion = await installedVersion(ctx, expected.packageName)
    const actual = await installedFingerprint(ctx, expected)
    if (expected.version && loadedVersion !== expected.version) {
      throw new TooltestError(`回读版本不符：期望 ${expected.version}，实际 ${loadedVersion}`, 'HEALTH_VERSION_MISMATCH')
    }
    if (expected.fingerprint && actual !== expected.fingerprint) {
      throw new TooltestError(`回读指纹不符：期望 ${expected.fingerprint}，实际 ${actual}`, 'HEALTH_FINGERPRINT_MISMATCH')
    }
    fingerprint = { file: expected.fingerprintFile, expected: expected.fingerprint, actual, match: true }
  }
  return {
    ok: true,
    checkedAt: nowIso(),
    plugin: health.name ?? null,
    loadedVersion,
    fingerprint,
    metaUrl: `${baseUrl}/health`,
    instanceUrl: baseUrl,
  }
}

export async function waitForReady(ctx, expected, { timeoutMs = 30_000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  for (;;) {
    try {
      return await probeInstance(ctx, expected)
    } catch (error) {
      lastError = error
      if (Date.now() > deadline) {
        throw new TooltestError(`等待 http-app 实例就绪超时：${lastError?.message ?? 'unknown'}`, 'HEALTH_TIMEOUT')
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

export { isInside }
