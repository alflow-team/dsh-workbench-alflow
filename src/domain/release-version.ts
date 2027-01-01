// #57 R3 建发版票前硬检查：fail-closed，不可覆盖。
// 版本比较是数值元组（1.100.0 > 1.99.0），不是字符串比较。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { RELEASE_FEED_MAX_BYTES, isReleaseFeedUrlAllowed } from './release-feed-url'

export { RELEASE_FEED_MAX_BYTES, isReleaseFeedUrlAllowed }

const execFileAsync = promisify(execFile)

export const RELEASE_VERSION_PATTERN = /^v?(\d+(?:\.\d+){2})$/
export const RELEASE_FETCH_TIMEOUT_MS = 10_000

export interface ReleaseVersionCheckResult {
  ok: boolean
  code?: 'release_check_unavailable' | 'release_version_not_higher' | 'release_version_invalid'
  source?: 'public' | 'origin'
  message?: string
  target?: string
  public?: string
  originMain?: string
}

/** 目标版本格式：可选 v 前缀 + 恰好 3 段数字（x.y.z），不接受预发布后缀。 */
export function parseReleaseVersion(value: string): number[] | undefined {
  const match = RELEASE_VERSION_PATTERN.exec(String(value ?? '').trim())
  if (!match) return undefined
  return match[1]!.split('.').map((part) => Number(part))
}

export function isReleaseVersionFormat(value: string): boolean {
  return parseReleaseVersion(value) !== undefined
}

/** 数值元组比较（不足补 0）：a > b → 正数，a === b → 0，a < b → 负数。 */
export function compareVersions(a: string, b: string): number {
  const left = parseReleaseVersion(a)
  const right = parseReleaseVersion(b)
  if (!left || !right) return Number.NaN
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** 纯比较：target 必须严格高于 public 与 origin/main。 */
export function checkReleaseVersionHigher(input: {
  target: string
  publicVersion: string
  originVersion: string
}): ReleaseVersionCheckResult {
  const target = input.target.trim()
  const originMain = input.originVersion.trim()
  if (!isReleaseVersionFormat(target)) {
    return { ok: false, code: 'release_version_invalid', message: `目标版本「${input.target}」格式不合法，应为 x.y.z（3 段数字，不接受预发布后缀）。` }
  }
  const publicVersion = input.publicVersion.trim()
  if (!isReleaseVersionFormat(publicVersion)) {
    return { ok: false, code: 'release_check_unavailable', source: 'public', message: `公网 update.json 的 version「${input.publicVersion}」不是合法版本号。` }
  }
  if (!isReleaseVersionFormat(originMain)) {
    return { ok: false, code: 'release_check_unavailable', source: 'origin', message: `origin/main 的版本文件 version「${input.originVersion}」不是合法版本号。` }
  }
  if (!(compareVersions(target, publicVersion) > 0)) {
    return {
      ok: false,
      code: 'release_version_not_higher',
      message: `目标版本 ${target} 必须严格高于公网已发布版本 ${publicVersion}。`,
      target,
      public: publicVersion,
      originMain,
    }
  }
  if (!(compareVersions(target, originMain) > 0)) {
    return {
      ok: false,
      code: 'release_version_not_higher',
      message: `目标版本 ${target} 必须严格高于 origin/main 的版本 ${originMain}。`,
      target,
      public: publicVersion,
      originMain,
    }
  }
  return { ok: true, target, public: publicVersion, originMain }
}

export interface ReleaseCheckDeps {
  /** 注入 fetch（测试 mock）。 */
  fetchImpl?: typeof fetch
  /** 注入 git 执行（测试 mock）：返回 stdout。 */
  gitShow?: (repoPath: string, versionPath: string) => Promise<string>
  timeoutMs?: number
}

async function readResponseTextLimited(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  if (!response.body) {
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > maxBytes) return { ok: false, message: `公网 update.json 响应超过 ${maxBytes} 字节上限。` }
    return { ok: true, text: new TextDecoder().decode(buffer) }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return { ok: false, message: `公网 update.json 响应超过 ${maxBytes} 字节上限。` }
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(merged) }
}

async function readPublicVersion(updateFeedUrl: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<{ ok: true; version: string } | { ok: false; message: string }> {
  // #158 审查 L2：协议白名单在读取侧再做一次（防旧配置 / 直接写 store 绕过配置解析）。
  if (!isReleaseFeedUrlAllowed(updateFeedUrl)) {
    return { ok: false, message: `updateFeedUrl 协议不被允许（只接受 https:// 或 data:application/json）：${Array.from(updateFeedUrl).slice(0, 120).join('')}` }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(updateFeedUrl, { signal: controller.signal })
    if (!response.ok) return { ok: false, message: `公网 update.json 返回 HTTP ${response.status}。` }
    const body = await readResponseTextLimited(response, RELEASE_FEED_MAX_BYTES)
    if (!body.ok) return { ok: false, message: body.message }
    const text = body.text
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      return { ok: false, message: '公网 update.json 不是合法 JSON。' }
    }
    const version = payload && typeof payload === 'object' ? (payload as { version?: unknown }).version : undefined
    if (typeof version !== 'string' || !version.trim()) return { ok: false, message: '公网 update.json 缺少 version。' }
    return { ok: true, version: version.trim() }
  } catch (error) {
    return { ok: false, message: `读取公网 update.json 失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    clearTimeout(timer)
  }
}

async function readOriginVersion(
  repoPath: string,
  versionPath: string,
  gitShow?: (repoPath: string, versionPath: string) => Promise<string>,
): Promise<{ ok: true; version: string } | { ok: false; message: string }> {
  try {
    const stdout = gitShow
      ? await gitShow(repoPath, versionPath)
      : await gitFetchAndShow(repoPath, versionPath)
    let payload: unknown
    try {
      payload = JSON.parse(stdout)
    } catch {
      return { ok: false, message: `origin/main 的 ${versionPath} 不是合法 JSON。` }
    }
    const version = payload && typeof payload === 'object' ? (payload as { version?: unknown }).version : undefined
    if (typeof version !== 'string' || !version.trim()) return { ok: false, message: `origin/main 的 ${versionPath} 缺少 version。` }
    return { ok: true, version: version.trim() }
  } catch (error) {
    return { ok: false, message: `读取 origin/main 的 ${versionPath} 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

async function gitFetchAndShow(repoPath: string, versionPath: string): Promise<string> {
  await execFileAsync('git', ['-C', repoPath, 'fetch', 'origin', 'main'], { timeout: 60_000 })
  const result = await execFileAsync('git', ['-C', repoPath, 'show', `origin/main:${versionPath}`], {
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return result.stdout
}

/**
 * 完整硬检查：公网 update.json → origin/main 版本文件 → 数值比较。
 * 任一步读不到 / 格式不对都返回失败（fail-closed，没有 overrideReason 入口）。
 */
export async function runReleaseVersionCheck(input: {
  target: string
  updateFeedUrl: string
  repoPath: string
  versionPath: string
  deps?: ReleaseCheckDeps
}): Promise<ReleaseVersionCheckResult> {
  const target = input.target.trim()
  if (!isReleaseVersionFormat(target)) {
    return { ok: false, code: 'release_version_invalid', message: `目标版本「${input.target}」格式不合法，应为 x.y.z（3 段数字，不接受预发布后缀）。` }
  }
  const timeoutMs = input.deps?.timeoutMs ?? RELEASE_FETCH_TIMEOUT_MS
  const fetchImpl = input.deps?.fetchImpl ?? fetch
  const publicResult = await readPublicVersion(input.updateFeedUrl, fetchImpl, timeoutMs)
  if (!publicResult.ok) {
    return { ok: false, code: 'release_check_unavailable', source: 'public', message: `${publicResult.message} 无法确认公网版本，不能建发版票。` }
  }
  const originResult = await readOriginVersion(input.repoPath, input.versionPath, input.deps?.gitShow)
  if (!originResult.ok) {
    return { ok: false, code: 'release_check_unavailable', source: 'origin', message: `${originResult.message} 无法确认 origin/main 版本，不能建发版票。` }
  }
  return checkReleaseVersionHigher({ target, publicVersion: publicResult.version, originVersion: originResult.version })
}
