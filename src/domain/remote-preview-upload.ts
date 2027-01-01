// #150 S2：流式 tar 上传。
// Node fetch 没有上传进度、也不能以 response 事件为准中止写入；这里用 http.request + 计数 Transform。
// 不新增运行时依赖：系统 tar 从 stdin 读自有遍历生成的清单（跳过 symlink / hardlink / .DS_Store）。
import { spawn } from 'node:child_process'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Transform } from 'node:stream'

export interface PreviewArtifactListing {
  entries: string[]
  totalBytes: number
  skipped: number
}

async function walkEntries(dir: string, prefix: string, out: string[], state: { skipped: number }): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    // 中-2：点文件 / 点目录与 node_modules 不进 tar（.env / .git / node_modules 的旁路），静态站常见的两个例外放行。
    const dotSkipped = entry.name.startsWith('.') && entry.name !== '.well-known' && entry.name !== '.nojekyll'
    if (dotSkipped || (entry.name === 'node_modules' && entry.isDirectory())) {
      state.skipped += 1
      continue
    }
    if (entry.isSymbolicLink()) {
      state.skipped += 1
      continue
    }
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkEntries(abs, rel, out, state)
      continue
    }
    if (!entry.isFile()) {
      state.skipped += 1
      continue
    }
    // 硬链接（nlink > 1）可能在 tar 里变成 hardlink entry；S1 会整单拒绝 → 不进清单。
    const st = await lstat(abs).catch(() => undefined)
    if (!st || !st.isFile() || st.nlink > 1) {
      state.skipped += 1
      continue
    }
    // tar -T 按行读清单：名字里带换行的文件跳过，避免清单被截断。
    if (/[\r\n]/.test(rel)) {
      state.skipped += 1
      continue
    }
    out.push(rel)
  }
}

/** 列出要打包的静态产物（相对路径，排序稳定）。 */
export async function listPreviewArtifactEntries(dir: string): Promise<PreviewArtifactListing> {
  const out: string[] = []
  const state = { skipped: 0 }
  await walkEntries(dir, '', out, state)
  out.sort()
  let totalBytes = 0
  for (const rel of out) {
    const st = await lstat(join(dir, rel)).catch(() => undefined)
    if (st) totalBytes += st.size
  }
  return { entries: out, totalBytes, skipped: state.skipped }
}

export interface PreviewUploadOptions {
  dir: string
  /** 绝对 URL（含 query：ticket / n / site / commit）。 */
  uploadUrl: string
  token: string
  onProgress?: (sent: number, total: number) => void
  onBodySent?: () => void
  timeoutMs?: number
  signal?: AbortSignal
}

export interface PreviewUploadResult {
  status?: number
  bodyText?: string
  /** 网络层失败（连接失败 / 超时 / 连接被重置）。 */
  networkError?: boolean
  /** 响应早于请求体发完（已按 response 事件 abort 写入）。 */
  earlyResponse: boolean
  bytesSent: number
  total: number
  error?: string
}

/**
 * 流式上传 tar：系统 tar → 计数 Transform → http.request。
 * 关键：一旦 response 事件到达就停止写入（早到的 413 / 429 不能等 body 发完）。
 */
export async function uploadPreviewTar(options: PreviewUploadOptions): Promise<PreviewUploadResult> {
  const listing = await listPreviewArtifactEntries(options.dir)
  if (!listing.entries.length) {
    return { networkError: true, earlyResponse: false, bytesSent: 0, total: 0, error: '产物目录为空' }
  }
  const total = listing.totalBytes
  const url = new URL(options.uploadUrl)
  const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest

  return await new Promise<PreviewUploadResult>((resolve) => {
    let settled = false
    let responseSeen = false
    let bodyFinished = false
    let bytesSent = 0
    let earlyResponse = false
    let responseBody = ''
    let timer: NodeJS.Timeout | undefined

    const child = spawn('tar', ['-cf', '-', '-C', options.dir, '-T', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const req = requestFn(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.token}`,
        'content-type': 'application/x-tar',
        accept: 'application/json',
      },
    })

    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytesSent += chunk.length
        options.onProgress?.(bytesSent, total)
        callback(null, chunk)
      },
    })

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const finish = (result: PreviewUploadResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const abortSource = () => {
      try { counter.unpipe(req) } catch { /* ignore */ }
      try { counter.destroy() } catch { /* ignore */ }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      try { req.end() } catch { /* ignore */ }
    }
    const onAbort = () => {
      abortSource()
      try { req.destroy() } catch { /* ignore */ }
      finish({ networkError: true, earlyResponse, bytesSent, total, error: '已取消' })
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      if (settled) return
      abortSource()
      try { req.destroy() } catch { /* ignore */ }
      finish({ networkError: true, earlyResponse, bytesSent, total, error: '上传超时' })
    }, options.timeoutMs ?? 180_000)

    child.on('error', (error) => {
      if (settled) return
      finish({ networkError: true, earlyResponse, bytesSent, total, error: error.message })
    })
    child.stderr?.on('data', () => undefined)

    child.stdout.pipe(counter).pipe(req)
    child.stdin.on('error', () => undefined)
    child.stdin.end(listing.entries.join('\n') + '\n')

    req.on('finish', () => {
      if (settled) return
      bodyFinished = true
      if (!responseSeen) options.onBodySent?.()
    })

    req.on('response', (res) => {
      responseSeen = true
      if (!bodyFinished) {
        earlyResponse = true
        abortSource()
      }
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        if (responseBody.length < 1_000_000) responseBody += chunk
      })
      res.on('end', () => {
        finish({ status: res.statusCode ?? 0, bodyText: responseBody, earlyResponse, bytesSent, total })
      })
      res.on('error', (error) => {
        finish({ status: res.statusCode, bodyText: responseBody, networkError: true, earlyResponse, bytesSent, total, error: error.message })
      })
    })

    req.on('error', (error) => {
      if (responseSeen) return
      if (settled) return
      finish({ networkError: true, earlyResponse, bytesSent, total, error: error.message })
    })

    child.on('close', (code) => {
      if (settled || responseSeen) return
      if (code !== 0 && code !== null) {
        finish({ networkError: true, earlyResponse, bytesSent, total, error: `tar 退出码 ${code}` })
      }
    })
  })
}

/** 上传接口的地址（sync 服务地址默认以 /sync 结尾）。 */
export function remotePreviewUploadUrl(serverUrl: string, query: { ticket: string; n: number; site: string; commit: string }): string {
  const base = serverUrl.trim().replace(/\/+$/, '')
  const params = new URLSearchParams({
    ticket: query.ticket,
    n: String(query.n),
    site: query.site,
    commit: query.commit,
  })
  return `${base}/api/preview/upload?${params.toString()}`
}
