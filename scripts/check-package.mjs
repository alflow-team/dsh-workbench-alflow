/**
 * 安装前自检：对照已验证可用的 workbench 包形状检查 package.json 与产物。
 * 任一项失败即非零退出，避免装到 Desktop 才发现 "must declare a named, versioned workbench"。
 */
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { embeddedVersionLiterals } from './lib/embedded-version.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(await readFile(`${root}/package.json`, 'utf8'))
const errors = []
const need = (cond, msg) => {
  if (!cond) errors.push(msg)
}

need(typeof pkg.name === 'string' && pkg.name.length > 0, '缺少 name')
need(typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version), 'version 必须是语义化版本')
need(pkg.type === 'module', 'type 必须是 module')
need(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch 必须指向 ./cordis.patch.yml')
need(pkg.dsh?.client?.platform === 'web', 'dsh.client.platform 必须是 web')
need(
  Array.isArray(pkg.dsh?.client?.inject)
    && pkg.dsh.client.inject.includes('dsh-desktop-workbenches')
    && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'),
  'dsh.client.inject 必须声明本地安装器识别字段与 slots',
)
need(pkg.exports?.['.'] === './dsh/server.js', 'exports["."] 必须是 ./dsh/server.js')
need(pkg.exports?.['./client'] === './lib/client.js', 'exports["./client"] 必须是 ./lib/client.js')
need(pkg.exports?.['./cordis.patch.yml'] === './cordis.patch.yml', 'exports 必须暴露 ./cordis.patch.yml')
need(pkg.main === './dsh/server.js', 'main 必须是 ./dsh/server.js')

for (const file of [
  './dsh/server.js',
  './lib/client.js',
  './cordis.patch.yml',
  './roles/skills/main.md',
  './templates/software-dev.json',
  './templates/simple-kanban.json',
]) {
  try {
    await stat(`${root}/${file}`)
  } catch {
    errors.push(`缺少文件：${file}（先跑 npm run build）`)
  }
}

const patch = await readFile(`${root}/cordis.patch.yml`, 'utf8')
need(patch.includes(`name: ${pkg.name}`), `cordis.patch.yml 的 name 必须等于 package.json 的 name（${pkg.name}）`)
need(patch.includes('dshHomePath('), 'cordis.patch.yml 必须用 dshHomePath() 指定数据目录（卸载不删数据）')

const client = await readFile(`${root}/lib/client.js`, 'utf8').catch(() => '')
need(client.includes('window.__ModuleLoader__.load('), 'lib/client.js 必须以 window.__ModuleLoader__.load 包装')
need(client.includes(`id: "${pkg.name}"`), `lib/client.js 的模块 id 必须等于 ${pkg.name}`)
need(Buffer.byteLength(client) <= 8 * 1024 * 1024, 'lib/client.js 超过 8 MiB')

// host 入口是 ESM：源码里的 require() 会被 esbuild 包成 __require，运行时在 Desktop 抛
// "Dynamic require ... is not supported"，apply() 直接失败、所有路由消失（M10-A 真机踩中）。
const server = await readFile(`${root}/dsh/server.js`, 'utf8').catch(() => '')
need(!/\b__require\(/.test(server), 'dsh/server.js 含 __require(：ESM 产物不能使用 require()，请改成静态 import')
need(server.includes('export {'), 'dsh/server.js 不是 ESM 产物（缺 export）')

// #133 发布事故门禁：产物内嵌版本必须等于 package.json.version。
// 只改 package.json 不重新 build（或复用旧 server.js）时，宿主会上报旧版本，
// 自动更新永远认为「已安装但仍在运行旧版本」。构建由 scripts/build.mjs 负责内联。
const serverVersions = embeddedVersionLiterals(server)
need(
  serverVersions.length > 0,
  'dsh/server.js 缺少内嵌版本字面量 WORKBENCH_VERSION（先跑 npm run build 重新构建）',
)
for (const embedded of new Set(serverVersions)) {
  need(
    embedded === pkg.version,
    `dsh/server.js 内嵌版本 ${embedded} 与 package.json.version ${pkg.version} 不一致：没有重新 build 就打包/复用了旧 server.js？先跑 npm run build 再 check`,
  )
}
// 客户端当前不内嵌版本；若将来内嵌，同样必须与 package.json.version 一致。
// 注意：client 构建开了 minify，将来若把版本内联进客户端，标识符会被压成短名，
// 这里按变量名 WORKBENCH_VERSION 匹配会静默漏检（fail-open）。届时须改用
// 稳定的可检索形式（如单独的 version 字面量字段）再校验，不能只依赖本段。
const clientVersions = embeddedVersionLiterals(client)
for (const embedded of new Set(clientVersions)) {
  need(
    embedded === pkg.version,
    `lib/client.js 内嵌版本 ${embedded} 与 package.json.version ${pkg.version} 不一致：先跑 npm run build 再 check`,
  )
}

// 插件图标（#12 落地 icon.svg）：声明了就必须存在、≤256 KiB、是 SVG，并且被 files 覆盖。
// 宿主解析失败会静默丢图标（不报错也不回退默认图）；漏进 files 则发布包里根本没有图标。
if (typeof pkg.icon === 'string' && pkg.icon.trim()) {
  const iconPath = pkg.icon.trim().replace(/^\.\//, '')
  const info = await stat(`${root}/${iconPath}`).catch(() => undefined)
  need(!!info, `icon 指向的文件不存在：${pkg.icon}`)
  if (info) {
    need(info.size <= 256 * 1024, `icon 超过 256 KiB（${info.size} B）`)
    const icon = await readFile(`${root}/${iconPath}`, 'utf8').catch(() => '')
    need(/<svg[\s>]/i.test(icon), `icon 必须是 SVG（${iconPath} 里找不到 <svg …>）`)
  }
  const files = Array.isArray(pkg.files) ? pkg.files.filter((entry) => typeof entry === 'string') : []
  const globToRegExp = (pattern) => new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')}$`,
  )
  const covered = files.some((entry) => {
    const normalized = entry.replace(/^\.\//, '').replace(/\/+$/, '')
    return normalized === iconPath || (normalized.includes('*') && globToRegExp(normalized).test(iconPath))
  })
  need(covered, `files 必须覆盖 icon（${iconPath}），否则发布包里没有图标`)
}

if (errors.length > 0) {
  console.error('工作台包自检失败：')
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
console.log(`工作台包自检通过：${pkg.name}@${pkg.version}`)
