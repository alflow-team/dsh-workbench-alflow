// 本机文件打开路由：扩展名 / 大小 / 宿主能力 → DSH 文档预览 或 系统外部应用；
// 以及 DSH session 作用域文件地址。
//
// 这些纯函数只服务本机打开：不需要登录、也不联网，因此独立成文件，供打开入口与文档数据层共用。

export type DocKind = 'text' | 'markdown' | 'code' | 'image' | 'pdf' | 'html' | 'office' | 'archive' | 'binary' | 'other'

/** 打开失败 / 信息级提示的统一结构（open.ts、doc-cards 等共用）。 */
export interface DocOpenFailure {
  code: string
  text: string
  retryable: boolean
}

/** 空 href 的客户端守卫（不发请求）。 */
export const INVALID_HREF_FAILURE: DocOpenFailure = { code: 'invalid_href', text: '无效路径', retryable: false }

export type OpenRoute = 'browser' | 'preview' | 'external'

export interface DocRouteInput {
  /** fetch 结果的 kind 优先，缺省用 item 的 kind，再缺省按扩展名推断。 */
  kind?: DocKind
  /** fetch 成功后的本机绝对路径。 */
  localPath: string
  bytes?: number
  /** 宿主是否提供 document preview（resourceOpener）。 */
  hasPreview: boolean
  /** 当前详情页绑定的会话：session 地址必需。 */
  sessionId?: string
}

export interface DocRouteDecision {
  route: OpenRoute
  /** 信息级提示（如：无可用会话已改用系统应用）。 */
  notice?: string
}

/** 无可用会话、已改用系统应用打开时的信息级提示（D14）。 */
export const NO_SESSION_NOTICE = '当前无可用会话，已用默认应用打开'

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'heic', 'heif', 'avif', 'tif', 'tiff'])
const OFFICE_EXT = new Set(['doc', 'docx', 'ppt', 'pptx', 'xlsx', 'xls', 'odt', 'ods', 'odp', 'pages', 'numbers'])
const ARCHIVE_EXT = new Set(['zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar'])
const BINARY_EXT = new Set([
  'apk', 'ipa', 'exe', 'dmg', 'pkg', 'bin', 'o', 'class', 'pyc', 'wasm', 'so', 'dylib', 'dll', 'db', 'sqlite', 'iso', 'img',
  'psd', 'ai', 'sketch', 'ttf', 'otf', 'woff', 'woff2', 'eot',
  'mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'm4v', 'mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'wma', 'opus',
])
/**
 * DSH code 渲染器的扩展名清单（CODE_HIGHLIGHT_EXTENSIONS）。单一来源：docKindFromHref 的 kind 推断与
 * doc-route.ts 的预览集合共用，避免两处只改一处（审查 L6）。
 */
export const CODE_EXT = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'sh', 'bash', 'zsh', 'fish', 'json', 'jsonc', 'jsonl', 'ndjson', 'ipynb',
  'py', 'pyw', 'pyi', 'rb', 'rake', 'gemspec', 'go', 'rs', 'java', 'c', 'h', 'cc', 'cpp', 'cxx', 'hh', 'hpp', 'hxx', 'cs', 'kt', 'kts',
  'swift', 'php', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'env', 'log', 'diff', 'patch', 'http', 'mdx', 'rst',
  'tex', 'sty', 'cls', 'bib', 'adoc', 'xhtml', 'css', 'scss', 'less', 'sql', 'xml', 'xsd', 'xsl', 'xslt', 'plist', 'lua', 'bat',
  'cmd', 'ps1', 'psm1', 'psd1', 'r', 'jl', 'dart', 'scala', 'clj', 'cljs', 'edn', 'erl', 'hrl', 'ex', 'exs', 'hs', 'fs', 'fsi',
  'fsx', 'vb', 'pl', 'pm', 'v', 'sv', 'svh', 'graphql', 'gql', 'proto', 'tf', 'tfvars', 'hcl', 'nix', 'vue', 'svelte', 'makefile',
  'mk', 'cmake', 'gradle', 'groovy',
])

/** 去掉 ?query / #fragment 后的小写扩展名；URL 只看路径部分（R4-2）。 */
export function docExtOf(href: string): string {
  const clean = href.trim().split(/[?#]/)[0] ?? ''
  const dot = clean.lastIndexOf('.')
  const slash = clean.lastIndexOf('/')
  return dot > slash && dot >= 0 ? clean.slice(dot + 1).toLowerCase() : ''
}

export function basenameOf(href: string): string {
  const clean = href.trim().split(/[?#]/)[0] ?? href
  const parts = clean.split('/')
  return parts[parts.length - 1] || clean
}

/** 按扩展名推断文档类型：宿主没给 kind（回退项、fetch 结果缺字段）时用。 */
export function docKindFromHref(href: string): DocKind {
  const ext = docExtOf(href)
  if (!ext) return 'other'
  if (IMAGE_EXT.has(ext)) return 'image'
  if (ext === 'pdf') return 'pdf'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'txt' || ext === 'csv' || ext === 'tsv') return 'text'
  if (OFFICE_EXT.has(ext)) return 'office'
  if (ARCHIVE_EXT.has(ext)) return 'archive'
  if (BINARY_EXT.has(ext)) return 'binary'
  if (CODE_EXT.has(ext)) return 'code'
  return 'other'
}

/** DSH 预览集合（扩展名级，镜像渲染器注册表，R4-4）。code 清单与 doc-items 共用 CODE_EXT（单一来源）。 */
const PREVIEW_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg'])
const PREVIEW_OFFICE_EXT = new Set(['doc', 'docx', 'ppt', 'pptx', 'xlsx', 'xls'])
const PREVIEW_TABLE_EXT = new Set(['csv', 'tsv'])
const PREVIEW_DOC_EXT = new Set(['md', 'markdown', 'pdf', 'html', 'htm'])
/** DSH UNVIEWABLE_BINARY_EXTENSIONS 中没有渲染器认领的条目（office 六个后缀已由 office 渲染器认领，不在其中）。 */
const UNVIEWABLE_EXT = new Set([
  'mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'm4v',
  'mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'wma', 'opus',
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar',
  'odt', 'ods', 'odp', 'pages', 'numbers',
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'class', 'pyc', 'wasm',
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  'dmg', 'iso', 'img', 'sqlite', 'db',
  'psd', 'ai', 'sketch', 'tiff', 'tif', 'heic', 'heif', 'avif',
])
/** 整文件读取、受 DSH 大小上限约束的扩展名（text / markdown / code 分页读取，不受限）。 */
const WHOLE_FILE_EXT = new Set([...PREVIEW_IMAGE_EXT, ...PREVIEW_TABLE_EXT, 'pdf', 'html', 'htm', 'xlsx', 'xls'])
/** DSH workspace-files 整文件读取上限（默认值）。 */
export const DSH_PREVIEW_MAX_BYTES = 32 * 1024 * 1024
/** DSH excel 渲染器上限（csv / tsv，默认 16 MiB）。 */
export const DSH_EXCEL_MAX_BYTES = 16 * 1024 * 1024

function previewableExt(ext: string): boolean {
  return PREVIEW_DOC_EXT.has(ext) || PREVIEW_IMAGE_EXT.has(ext) || PREVIEW_OFFICE_EXT.has(ext) || PREVIEW_TABLE_EXT.has(ext) || CODE_EXT.has(ext)
}

/**
 * 扩展名级路由（R4-4 / D15）：
 * 1. kind ∈ {archive, binary, other} → 外部（无条件）；
 * 2. 扩展名在 DSH 预览集合 → 预览；但整文件类超过 DSH 上限（csv/tsv 16 MiB，其余 32 MiB）→ 外部（M3）；
 * 3. kind ∈ {text, markdown, code} 且扩展名不在 UNVIEWABLE 表 → 纯文本兜底预览；
 * 4. 其它 → 外部。
 * 再叠加宿主能力：没有 document preview 或没有 sessionId 构造不了 session 地址 → 外部（后者附信息提示 D14）。
 */
export function routeForDoc(input: DocRouteInput): DocRouteDecision {
  const ext = docExtOf(input.localPath)
  const kind = input.kind ?? docKindFromHref(input.localPath)
  const size = input.bytes
  let route: OpenRoute
  if (kind === 'archive' || kind === 'binary' || kind === 'other') {
    route = 'external'
  } else if (previewableExt(ext)) {
    const limit = PREVIEW_TABLE_EXT.has(ext) ? DSH_EXCEL_MAX_BYTES : DSH_PREVIEW_MAX_BYTES
    route = size !== undefined && size > limit && WHOLE_FILE_EXT.has(ext) ? 'external' : 'preview'
  } else if ((kind === 'text' || kind === 'markdown' || kind === 'code') && !UNVIEWABLE_EXT.has(ext)) {
    route = 'preview'
  } else {
    route = 'external'
  }
  if (route !== 'preview') return { route }
  if (!input.sessionId) return { route: 'external', notice: NO_SESSION_NOTICE }
  if (!input.hasPreview) return { route: 'external' }
  return { route: 'preview' }
}


function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/**
 * DSH document preview 的 session 作用域地址，编码规则复刻 dsh-util-workspace-path 的 sessionFileAddress：
 * 逐段 encodeURIComponent、`:` 保留（Windows 盘符）、反斜杠转 `/`、绝对路径保留前导 `/`
 * （`/etc/hosts` → `dsh-resource://file/session/<id>//etc/hosts`，DSH 解析回 `/etc/hosts`）。
 */
export function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return `dsh-resource://file/session/${encodeSegment(sessionId)}/${normalized.split('/').map(encodeSegment).join('/')}`
}

/** 预览路径：工作区内用相对路径，工作区外（harness worktree / 缓存目录 / 旧路径）用绝对路径。 */
export function previewPathFor(absolutePath: string, workspacePath: string | undefined): string {
  const normalized = absolutePath.replace(/\\/g, '/')
  const root = workspacePath?.replace(/\\/g, '/').replace(/\/+$/, '')
  return root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized
}
