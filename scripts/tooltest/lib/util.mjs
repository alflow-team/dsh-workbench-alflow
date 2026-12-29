// 工具测试环境运行器：零依赖的通用小工具。
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'

export class TooltestError extends Error {
  constructor(message, code = 'TOOLTEST_ERROR', details = undefined) {
    // 错误文本会被写进 state/history.json 并打印到 stderr：落盘 / 输出前统一掩码。
    super(maskSecrets(String(message)))
    this.name = 'TooltestError'
    this.code = code
    this.details = details
  }
}

export const nowIso = () => new Date().toISOString()

/**
 * 掩码错误 / 日志文本里的凭据形态内容（实例登录 token、Bearer）。
 * 只影响输出文本，不改变任何被记录的数据。
 */
export function maskSecrets(value) {
  if (typeof value !== 'string' || value === '') return value
  return value
    .replace(/([?&]token=)[^\s&"']+/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/(["']?token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{16,}/g, '$1***')
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export async function sha256File(file) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hash.digest('hex')
}

export function expandHome(value) {
  if (typeof value !== 'string') return value
  if (value === '~') return process.env.HOME || process.env.USERPROFILE || value
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(process.env.HOME || process.env.USERPROFILE || '~', value.slice(2))
  }
  return value
}

/** 解析路径里已存在的最长前缀（解析符号链接），不存在的那截原样拼回。 */
export function realResolve(value) {
  let current = path.resolve(value)
  const tail = []
  for (;;) {
    try {
      const real = fs.realpathSync(current)
      return tail.length ? path.join(real, ...tail.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(value)
      tail.push(path.basename(current))
      current = parent
    }
  }
}

export function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * buildId 是实例内部目录名：只允许 [A-Za-z0-9._-]，且不得含 `..` / 以 `.` 开头。
 * 任何来自 history / 参数的 buildId 在派生路径之前都要过这里（拒绝时的错误文本不含可执行路径）。
 */
export function validateBuildId(buildId) {
  const shown = String(buildId).slice(0, 80)
  if (
    typeof buildId !== 'string'
    || buildId.length === 0
    || buildId.length > 200
    || !/^[A-Za-z0-9._-]+$/.test(buildId)
    || buildId.includes('..')
    || buildId.startsWith('.')
  ) {
    throw new TooltestError(
      `非法 buildId：${JSON.stringify(shown)}。只允许 [A-Za-z0-9._-]、不得含 ..、不得以 . 开头；已中止，未写入或删除任何内容。`,
      'BUILD_ID_INVALID',
    )
  }
  return buildId
}

/**
 * 所有由 buildId / artifactPath 派生的目标路径必须严格位于实例 root 之内（含符号链接解析）。
 * 越界（篡改的 history、手滑的参数）→ PATH_ESCAPE，调用方在 rm / 读 / 写之前调用它。
 */
export function assertInsideRoot(root, target, label = '路径') {
  const realRoot = realResolve(root)
  const resolved = path.resolve(target)
  const real = realResolve(resolved)
  if (!isInside(real, realRoot) || real === realRoot) {
    throw new TooltestError(
      `拒绝越界路径：${label} 解析到实例 root 之外（${resolved}）。已中止，未写入或删除任何内容。`,
      'PATH_ESCAPE',
    )
  }
  return resolved
}

/** 只让当前用户可读写的目录（root / state / logs 等）。已存在也会 chmod 收紧。 */
export async function secureDir(dir) {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  try {
    await fsp.chmod(dir, 0o700)
  } catch {
    /* Windows 或不支持 chmod 的文件系统：忽略 */
  }
}

export function exists(p) {
  try {
    fs.statSync(p)
    return true
  } catch {
    return false
  }
}

export async function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT' && fallback !== undefined) return fallback
    throw error
  }
}

/** 原子落地 JSON：写临时文件 → rename。读方永远看不到半截内容。 */
export async function atomicWriteJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await fsp.rename(tmp, file)
  try {
    await fsp.chmod(file, 0o600)
  } catch {
    /* 不支持 chmod 的文件系统：忽略 */
  }
}

/** 只支持 * 的简单 glob，足够匹配 dsh-workbench-alflow-*.tgz。 */
export function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*')
  return new RegExp(`^${escaped}$`)
}

export async function listFiles(dir) {
  const out = []
  const walk = async (current) => {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) out.push(full)
      else if (entry.isSymbolicLink()) out.push(full)
    }
  }
  await walk(dir)
  return out
}

/** 对目录内容取一个总体指纹：相对路径 + 内容 sha256，按路径排序。用于快照源只读证明。 */
export async function hashTree(dir) {
  const files = await listFiles(dir)
  const rows = []
  let bytes = 0
  for (const file of files.sort()) {
    const stat = await fsp.lstat(file)
    if (stat.isSymbolicLink()) {
      rows.push(`${path.relative(dir, file)}\tlink:${await fsp.readlink(file)}`)
      continue
    }
    const hash = await sha256File(file)
    bytes += stat.size
    rows.push(`${path.relative(dir, file)}\t${hash}`)
  }
  return { files: rows.length, bytes, hash: sha256(rows.join('\n')) }
}

// ── tar.gz 读取（不依赖系统 tar；npm pack 产物是 package/... 的 ustar 流）─────────

function tarNumber(block, offset, size) {
  const raw = block.subarray(offset, offset + size).toString('utf8').replace(/\0/g, '').trim()
  if (!raw) return 0
  return Number.parseInt(raw, 8) || 0
}

function cString(block, offset, size) {
  const raw = block.subarray(offset, offset + size).toString('utf8')
  const end = raw.indexOf('\0')
  return end === -1 ? raw : raw.slice(0, end)
}

/** 返回 Map<entryName, Buffer>（只收普通文件；pax / GNU 长文件名已展开）。 */
export function readTarGz(file) {
  const gz = Buffer.isBuffer(file) ? file : fs.readFileSync(file)
  return readTar(zlib.gunzipSync(gz))
}

export function readTar(raw) {
  const entries = new Map()
  let offset = 0
  let paxPath = null
  let gnuLongName = null
  while (offset + 512 <= raw.length) {
    const block = raw.subarray(offset, offset + 512)
    if (block.every((byte) => byte === 0)) break
    const name = cString(block, 0, 100)
    const prefix = cString(block, 345, 155)
    const size = tarNumber(block, 124, 12)
    const type = String.fromCharCode(block[156] || 48)
    const dataStart = offset + 512
    const data = raw.subarray(dataStart, dataStart + size)
    offset = dataStart + Math.ceil(size / 512) * 512

    if (type === 'x' || type === 'g') {
      const text = data.toString('utf8')
      const match = /(?:^|\n)(\d+) path=([^\n]+)\n/.exec(text)
      if (match) paxPath = match[2].replace(/\n$/, '')
      continue
    }
    if (type === 'L') {
      gnuLongName = data.toString('utf8').replace(/\0/g, '')
      continue
    }
    if (type === '0' || type === '\0' || type === '7') {
      const fullName = paxPath || gnuLongName || (prefix ? `${prefix}/${name}` : name)
      paxPath = null
      gnuLongName = null
      entries.set(fullName.replace(/^\.\//, ''), Buffer.from(data))
      continue
    }
    paxPath = null
    gnuLongName = null
  }
  return entries
}

/** 解压 tar 到 destDir；strip 去掉首层目录（npm 包的 package/）。返回写出的文件数。 */
export async function extractTarBuffer(raw, destDir, { strip = 0 } = {}) {
  const entries = readTar(raw)
  const rootReal = path.resolve(destDir)
  let count = 0
  for (const [name, data] of entries) {
    const parts = name.split('/').filter(Boolean)
    const rel = parts.slice(strip).join('/')
    if (!rel) continue
    const target = path.resolve(rootReal, rel)
    if (!isInside(target, rootReal)) throw new TooltestError(`压缩包包含越界路径：${name}`, 'TAR_PATH_TRAVERSAL')
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, data)
    count += 1
  }
  return count
}

/** 解压 tar.gz 到 destDir；strip 默认 1（npm 包的 package/ 前缀）。 */
export async function extractTarGz(file, destDir, { strip = 1 } = {}) {
  const gz = Buffer.isBuffer(file) ? file : fs.readFileSync(file)
  return extractTarBuffer(zlib.gunzipSync(gz), destDir, { strip })
}

function tarHeader(name, size) {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

/** 生成一个最小 ustar gzip 包（只收普通文件；用于示例工具与测试 fixture）。 */
export function createTarGz(entries) {
  const parts = []
  for (const [name, value] of Object.entries(entries)) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value)
    parts.push(tarHeader(name, data.length))
    parts.push(data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad) parts.push(Buffer.alloc(pad, 0))
  }
  parts.push(Buffer.alloc(1024, 0))
  return zlib.gzipSync(Buffer.concat(parts))
}

export function parseArgv(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf('=')
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1)
      continue
    }
    if (body.startsWith('no-')) {
      flags[body.slice(3)] = false
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) flags[body] = true
    else {
      flags[body] = next
      i += 1
    }
  }
  return { positional, flags }
}

export function formatTable(rows, columns) {
  if (rows.length === 0) return '(空)'
  const widths = columns.map((col) => Math.max(col.title.length, ...rows.map((row) => String(col.get(row) ?? '').length)))
  const head = columns.map((col, i) => col.title.padEnd(widths[i])).join('  ')
  const body = rows.map((row) => columns.map((col, i) => String(col.get(row) ?? '').padEnd(widths[i])).join('  '))
  return [head, ...body].join('\n')
}
