/**
 * 疑似密钥 / 凭据文件的文件名规则（按 basename，不区分大小写）。
 * 与同步服务 `sync/src/secret-names.ts` 同名同实现（两包没有共享库）；
 * 两边测试各放一张相同的用例表逐条对照（#21 AC-07 / AC-17）。
 *
 * 规则以仓库既有 `isSecretPath`（git/commit-worktree.ts）为底，不做 `secret` / `credential` 的泛子串匹配——
 * 那会误伤 `store/secrets.ts`、`credential*.ts` 这类正常源码；这两个词只在配置类扩展名（或没有扩展名）上才算。
 */
const CONFIG_EXTENSIONS = new Set(['json', 'yaml', 'yml', 'toml', 'env', 'ini', 'cfg', 'conf', 'properties', 'secret'])
const ENV_SUFFIX = /\.env$/i
const CERTIFICATE_EXTENSION = /\.(pem|key|p12|pfx|jks|keystore)$/i
const SSH_KEY_PREFIX = /^id_(rsa|dsa|ecdsa|ed25519)/i
const LOCAL_CREDENTIAL = /^(\.netrc|\.pgpass|\.npmrc)$/i
const NPMRC_SUFFIX = /\.npmrc$/i
const SECRET_WORDS = /secret|credential/i

/**
 * Windows 文件名别名归一化（#21 安全审查 P2-3）：Windows 会忽略文件名尾部的点和空格（`server.pem.` 就是 `server.pem`），
 * `:` 之后是 NTFS 备用数据流（`server.pem::$DATA` 读的是 `server.pem` 的默认流）。不归一化的话后缀类规则会被绕过。
 * 归一化只是多查一遍、不替代原始名：POSIX 上 `:` 与尾部点是合法文件名字符，字面名本身命中规则的文件
 * （`x:.env`、`prod:credentials.json`）不能因为剥掉 `:.*$` 之后变成 `x` / `prod` 就被放过（代码审查第 3 轮 N-1）。
 * 所以 `secretFileNameRule` 对原始名与归一化名各算一次、任一命中即拒——相对不归一化只会多拒、不会放过。
 * 8.3 短名（`CREDE~1.JSON`）在规则层无法展开，由宿主侧对解析后的 realpath 再查一次规则兜住
 * （`fs.promises.realpath` 在 Windows 返回长名）。
 */
function comparableName(basename: string): string {
  return basename.trim().replace(/:.*$/, '').replace(/[. ]+$/, '').trim()
}

/** 返回命中的规则说明（用作 denied / forbidden 的 reason，客户端原样显示）；未命中返回 undefined。 */
export function secretFileNameRule(basename: string): string | undefined {
  return ruleFor(comparableName(basename)) ?? ruleFor(basename.trim())
}

function ruleFor(name: string): string | undefined {
  if (!name) return undefined
  if (name.toLowerCase().startsWith('.env') || ENV_SUFFIX.test(name)) return '环境变量文件（.env*）'
  if (CERTIFICATE_EXTENSION.test(name)) return '证书或私钥（.pem .key .p12 .pfx .jks .keystore）'
  if (SSH_KEY_PREFIX.test(name)) return 'SSH 私钥（id_rsa*）'
  if (LOCAL_CREDENTIAL.test(name) || NPMRC_SUFFIX.test(name)) return '登录凭据文件（.netrc / .pgpass / .npmrc）'
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  const stem = dot > 0 ? name.slice(0, dot) : name
  // 词干含 secret / credential：配置类扩展名或没有扩展名才算（`secrets.ts`、`secret-export.ts`、`notes-secret.md` 放行）；
  // `*.secret` 本身就是密钥扩展名。
  if (extension === 'secret') return '疑似凭据配置（*.secret）'
  if (SECRET_WORDS.test(stem) && (!extension || CONFIG_EXTENSIONS.has(extension))) {
    return '疑似凭据配置（文件名含 secret / credential）'
  }
  return undefined
}

export function isSecretFileName(basename: string): boolean {
  return secretFileNameRule(basename) !== undefined
}

/** 从 href / 路径取 basename：统一分隔符、去掉 query / fragment。 */
export function baseNameOf(href: string): string {
  const normalized = href.replace(/\\/g, '/').replace(/[?#].*$/, '').replace(/\/+$/, '')
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/** 按 href 判断是否疑似密钥文件；返回命中的规则说明或 undefined。 */
export function secretHrefRule(href: string): string | undefined {
  return secretFileNameRule(baseNameOf(href))
}
