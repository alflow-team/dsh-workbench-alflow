// 只读快照：深拷贝 live 数据根 → 脱敏 → 可应用到测试实例数据目录。
// 对源目录只做读取（hashTree 前后比对证明没有写入），写操作只发生在实例 root 之内。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteJson, expandHome, isInside, listFiles, nowIso, sha256, sha256File, TooltestError } from './util.mjs'

export const DEFAULT_EXCLUDES = [
  'sync',
  'device.json',
  'devices.json',
  'secrets.json',
  'env',
  'handoffs',
  'runtime',
  'backups',
  'cache',
  'index.json.bak',
]

// 身份 / 同步目录不可被 snapshot.exclude 配置移除：默认排除项与配置项取并集（配置只能追加）。
const FORCED_EXCLUDES = ['sync', 'device.json', 'devices.json', 'secrets.json']

// 绝对路径型字段：repoPath / repoRoot / worktreeRoot / worktreePath / worktreesRoot / workspacePath / workspaceRoot …
const PATH_KEY_RE = /^(repo|worktree|workspace)[A-Za-z]*(Path|Root)$/

// 非 worktree 命名、但值同样可能是 live 绝对路径的显式键（事故现场 cwd、产物 artifactPath）。
const EXPLICIT_PATH_KEYS = new Set(['cwd', 'artifactPath'])

// outputs[] / evidence[] 里的绝对路径元素（产出 / 证据文件）同样改写；相对路径与说明文字保持原样。
const PATH_ARRAY_KEYS = new Set(['outputs', 'evidence'])

// 需要脱敏的 JSON 数据文件：主文件 + 产品回退读取的 .json.bak。
// json-store 的 readWithBak 在主文件解析失败时回退读 .bak：.bak 若保留 live 路径，会借回退路径回到实例状态。
const JSON_DATA_FILE_RE = /\.json(?:\.bak)?$/

function looksLikeAbsolutePath(value) {
  return value.startsWith('/') || value.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(value)
}

async function digestTree(dir) {
  const map = new Map()
  for (const file of (await listFiles(dir)).sort()) {
    const rel = path.relative(dir, file)
    const stat = await fsp.lstat(file)
    if (stat.isSymbolicLink()) map.set(rel, `link:${await fsp.readlink(file)}`)
    else map.set(rel, await sha256File(file))
  }
  const rows = [...map.entries()].map(([rel, hash]) => `${rel}\t${hash}`).join('\n')
  return { map, hash: sha256(rows), files: map.size }
}

function isExcluded(relPath, excludes) {
  const rel = relPath.split(path.sep).join('/')
  for (const item of excludes) {
    const clean = item.replace(/\/$/, '')
    if (rel === clean || rel.startsWith(`${clean}/`)) return true
  }
  return false
}

function redactPath(value, sandboxDir, stats) {
  stats.paths.add(value)
  stats.redactions += 1
  return path.join(sandboxDir, sha256(value).slice(0, 10))
}

/**
 * 递归脱敏一份 JSON（副本，不碰源）。
 * - 路径型键名（任何对象层级）→ <snapshot>/sandbox/<hash>；
 * - 票的 worktree.path / repositoryWorktrees.*.path / handoffReadiness.repositories[].{path,worktreePath}
 *   没有通用的路径键名，按结构显式改写；
 * - envLease / lease / leases 整条删除（设备 / 同步身份不进入快照）。
 */
export function redactJsonTree(root, sandboxDir, stats = { redactions: 0, paths: new Set() }) {
  function redactAbsoluteString(value) {
    if (typeof value !== 'string' || value.trim() === '') return null
    if (!looksLikeAbsolutePath(value)) return null
    return redactPath(value, sandboxDir, stats)
  }

  function walkPathArray(items) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (typeof item === 'string') {
        const next = redactAbsoluteString(item)
        if (next !== null) items[i] = next
      } else if (item && typeof item === 'object') {
        walk(item)
      }
    }
  }

  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (!node || typeof node !== 'object') return
    // 仓库描述（handoffReadiness.repositories[]）：有 worktreePath 字段时它的 path 也是 live 路径。
    const repoDescriptor = typeof node.worktreePath === 'string' && typeof node.path === 'string'
    for (const key of Object.keys(node)) {
      const value = node[key]
      if (typeof value === 'string') {
        if (PATH_KEY_RE.test(key) && value.trim() !== '') {
          node[key] = redactPath(value, sandboxDir, stats)
          continue
        }
        if (EXPLICIT_PATH_KEYS.has(key)) {
          const next = redactAbsoluteString(value)
          if (next !== null) {
            node[key] = next
            continue
          }
        }
        if (repoDescriptor && key === 'path' && value.trim() !== '') {
          node[key] = redactPath(value, sandboxDir, stats)
          continue
        }
        continue
      }
      if (!value || typeof value !== 'object') continue
      if (key === 'worktree' && !Array.isArray(value)) {
        if (typeof value.path === 'string' && value.path.trim() !== '') {
          value.path = redactPath(value.path, sandboxDir, stats)
        }
        walk(value)
        continue
      }
      if (key === 'repositoryWorktrees' && !Array.isArray(value)) {
        for (const item of Object.values(value)) {
          if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim() !== '') {
            item.path = redactPath(item.path, sandboxDir, stats)
          }
        }
        walk(value)
        continue
      }
      if (Array.isArray(value) && PATH_ARRAY_KEYS.has(key)) {
        walkPathArray(value)
        continue
      }
      if (key === 'envLease' || key === 'lease' || key === 'leases') {
        delete node[key]
        stats.redactions += 1
        continue
      }
      walk(value)
    }
  }
  walk(root)
  return stats
}

/**
 * 同步 / 设备身份字段：任何 JSON 数据文件（index.json、index.json.bak、backups/index.json …）
 * 里只要出现 state.settings.sync* / state.devices / state.syncState / state.onlineLeases 就清洗。
 * 不能只认 rel === 'index.json'（产品 readWithBak 会回退读 .bak，备份目录也是同构数据）。
 */
function isSyncBearingState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false
  const settings = state.settings
  const settingsHasSync = Boolean(
    settings
    && typeof settings === 'object'
    && !Array.isArray(settings)
    && ('syncEnabled' in settings || 'syncServerUrl' in settings || 'syncProjectIds' in settings),
  )
  return settingsHasSync || 'devices' in state || 'syncState' in state || 'onlineLeases' in state
}

/** 就地清洗一份已解析的 JSON 里所有带同步字段的 state；返回是否改动。 */
export function sanitizeSyncState(raw, stats = undefined) {
  let touched = false
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    const state = node.state
    if (isSyncBearingState(state)) {
      for (const key of ['devices', 'syncState', 'onlineLeases']) {
        if (Object.prototype.hasOwnProperty.call(state, key)) {
          delete state[key]
          touched = true
        }
      }
      const settings = state.settings
      if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
        if (settings.syncEnabled !== false) {
          settings.syncEnabled = false
          touched = true
        }
        if (settings.syncServerUrl !== '') {
          settings.syncServerUrl = ''
          touched = true
        }
        if (!Array.isArray(settings.syncProjectIds) || settings.syncProjectIds.length > 0) {
          settings.syncProjectIds = []
          touched = true
        }
      }
    }
    for (const value of Object.values(node)) visit(value)
  }
  visit(raw)
  if (touched && stats) stats.redactions += 1
  return touched
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 自由文本（描述 / 活动 / 命令字符串）里的 live 路径无法按键脱敏：
 * 报告残留的「文件数 / 次数」，写入 snapshot.json 并打印，供操作者审阅。
 */
async function scanResidualLivePaths(dir, prefixes) {
  const emptyByFileKind = () => ({
    json: { files: 0, occurrences: 0 },
    jsonBak: { files: 0, occurrences: 0 },
    other: { files: 0, occurrences: 0 },
  })
  if (prefixes.length === 0) {
    return { files: 0, occurrences: 0, topFiles: [], byFileKind: emptyByFileKind() }
  }
  const re = new RegExp(prefixes.map(escapeRegExp).join('|'), 'g')
  let files = 0
  let occurrences = 0
  const perFile = []
  const byFileKind = emptyByFileKind()
  for (const file of await listFiles(dir)) {
    const stat = await fsp.lstat(file)
    if (!stat.isFile()) continue
    const buf = await fsp.readFile(file)
    if (buf.includes(0)) continue // 二进制文件不计
    const matches = buf.toString('utf8').match(re)
    if (matches && matches.length > 0) {
      files += 1
      occurrences += matches.length
      const rel = path.relative(dir, file).split(path.sep).join('/')
      const kind = rel.endsWith('.json.bak') ? 'jsonBak' : rel.endsWith('.json') ? 'json' : 'other'
      byFileKind[kind].files += 1
      byFileKind[kind].occurrences += matches.length
      perFile.push({ file: rel, occurrences: matches.length, kind })
    }
  }
  perFile.sort((a, b) => b.occurrences - a.occurrences)
  return { files, occurrences, topFiles: perFile.slice(0, 10), byFileKind }
}

export async function createSnapshot(ctx, { source, apply = true } = {}) {
  const snapshotConfig = ctx.config.snapshot ?? {}
  const sourceValue = source ?? snapshotConfig.source
  if (!sourceValue) {
    throw new TooltestError('没有配置 snapshot.source，也没有传 --source', 'SNAPSHOT_NO_SOURCE')
  }
  const src = path.resolve(ctx.baseDir, expandHome(String(sourceValue)))
  try {
    const stat = await fsp.stat(src)
    if (!stat.isDirectory()) throw new Error('not a directory')
  } catch {
    throw new TooltestError(`快照源目录不存在或不是目录：${src}`, 'SNAPSHOT_NO_SOURCE')
  }
  // 默认排除项永远生效：配置只能追加，不能把身份 / 同步 / 历史 / 缓存数据复制进测试实例。
  const excludes = [...new Set([...FORCED_EXCLUDES, ...DEFAULT_EXCLUDES, ...(snapshotConfig.exclude ?? [])])]
  const staging = path.join(ctx.paths.snapshotDir, 'data')
  const metaFile = path.join(ctx.paths.snapshotDir, 'snapshot.json')
  await fsp.mkdir(ctx.paths.snapshotDir, { recursive: true })

  const before = await digestTree(src)

  await fsp.rm(staging, { recursive: true, force: true })
  await fsp.cp(src, staging, {
    recursive: true,
    // 符号链接可能指向 live 根之外：不复制（snapshot 只收普通文件 / 目录）。
    filter: (from) => {
      const rel = path.relative(src, from)
      if (!rel) return true
      if (isExcluded(rel, excludes)) return false
      try {
        if (fs.lstatSync(from).isSymbolicLink()) return false
      } catch {
        return false
      }
      return true
    },
  })

  const sandboxDir = path.join(ctx.paths.snapshotDir, 'sandbox')
  await fsp.mkdir(sandboxDir, { recursive: true })

  const stats = { redactions: 0, paths: new Set() }
  const skippedJson = []
  const jsonFiles = { json: 0, jsonBak: 0 }
  // 脱敏范围 = staging 里的全部 JSON 数据文件（.json 与产品回退读取的 .json.bak）：
  // index.json、tickets/**、incidents/** 等，副本，不碰源。
  for (const file of await listFiles(staging)) {
    if (!JSON_DATA_FILE_RE.test(file)) continue
    const stat = await fsp.lstat(file)
    if (!stat.isFile()) continue
    const rel = path.relative(staging, file).split(path.sep).join('/')
    if (rel.endsWith('.json.bak')) jsonFiles.jsonBak += 1
    else jsonFiles.json += 1
    let raw
    try {
      raw = JSON.parse(await fsp.readFile(file, 'utf8'))
    } catch {
      skippedJson.push(rel)
      continue
    }
    // 任意 JSON 数据文件：带同步 / 设备身份字段的 state 全部清洗（含 .json.bak 与 backups/ 副本）。
    sanitizeSyncState(raw, stats)
    redactJsonTree(raw, sandboxDir, stats)
    await fsp.writeFile(file, `${JSON.stringify(raw)}\n`, 'utf8')
  }
  if (skippedJson.length > 0) {
    ctx.warn(`[tooltest] 快照里有 ${skippedJson.length} 个 JSON 文件无法解析、未脱敏（已跳过，不计入正常数据）：${skippedJson.slice(0, 5).join(', ')}`)
  }

  // 自由文本里的 live 路径：脱敏后仍可能残留 → 如实计数，不伪造「全零」。
  const livePrefixes = [...new Set([src, ...stats.paths].filter((value) => typeof value === 'string' && value.length > 1))]
    .sort((a, b) => b.length - a.length)
  const residual = await scanResidualLivePaths(staging, livePrefixes)

  const after = await digestTree(src)
  const changed = []
  for (const [rel, hash] of before.map) if (after.map.get(rel) !== hash) changed.push(rel)
  for (const rel of after.map.keys()) if (!before.map.has(rel)) changed.push(rel)
  const unchanged = before.hash === after.hash

  const info = {
    source: src,
    createdAt: nowIso(),
    unchanged,
    sourceHashBefore: before.hash,
    sourceHashAfter: after.hash,
    filesBefore: before.files,
    filesAfter: after.files,
    changedFiles: changed.slice(0, 50),
    changedCount: changed.length,
    excluded: excludes,
    redactions: stats.redactions,
    redactedPathValues: stats.paths.size,
    jsonFiles,
    skippedJson,
    residualLivePaths: residual,
    staging,
    applied: false,
    dataDir: ctx.paths.dataDir,
  }

  if (apply) {
    const instance = await ctx.readInstance()
    if (instance?.pid) {
      throw new TooltestError('测试实例正在运行。先执行 down，再 snapshot（快照要替换实例数据目录）。', 'SNAPSHOT_INSTANCE_RUNNING')
    }
    // dataDir 必须严格位于 DSH_HOME 内的子目录：等于 DSH_HOME 会整目录删掉实例 profile。
    if (path.resolve(ctx.paths.dataDir) === path.resolve(ctx.paths.dshHome) || !isInside(ctx.paths.dataDir, ctx.paths.dshHome)) {
      throw new TooltestError('数据目录不在实例 DSH_HOME 内（或等于 DSH_HOME），拒绝应用快照。', 'GUARD_PROTECTED_PATH')
    }
    await fsp.rm(ctx.paths.dataDir, { recursive: true, force: true })
    await fsp.cp(staging, ctx.paths.dataDir, { recursive: true })
    info.applied = true
  }
  await atomicWriteJson(metaFile, info)
  return info
}
