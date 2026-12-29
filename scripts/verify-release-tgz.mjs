#!/usr/bin/env node
/**
 * #133 发布产物门禁：对 npm pack 产物解包校验，通过后才允许上传 update.json。
 *
 *   node scripts/verify-release-tgz.mjs [tgz 路径] [--json]
 *
 * 省略路径时使用 `dsh-workbench-alflow-<package.json.version>.tgz`。
 * 校验项：
 *  - 包名 / 包版本 === 当前 workbench/package.json 的 name / version；
 *  - dsh/server.js 内嵌 WORKBENCH_VERSION 字面量存在且 === 包版本；
 *  - lib/client.js 若内嵌版本同样必须一致；
 *  - THIRD_PARTY_NOTICES.md 与 licenses/ 存在且非空；
 *  - 输出 tgz 的绝对路径与 sha256（上传 update.json 直接用这个值）。
 *
 * 任一失败非零退出。历史上 1.36.48 只改 package.json、复用未重新 build 的
 * server.js（内嵌 1.36.47），check 通过但装完永远提示更新——这个脚本能拦住它。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { embeddedVersionLiterals } from './lib/embedded-version.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const json = args.includes('--json')
const requested = args.find((arg) => !arg.startsWith('--'))
const expected = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const tgzPath = resolve(requested ?? join(root, `${expected.name}-${expected.version}.tgz`))

const errors = []
const need = (condition, message) => {
  if (!condition) errors.push(message)
}
const exists = async (path) => stat(path).then((info) => info.isFile()).catch(() => false)
const nonEmpty = async (path) => stat(path).then((info) => info.isFile() && info.size > 0).catch(() => false)

async function countFiles(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    let count = 0
    for (const entry of entries) {
      if (entry.isDirectory()) count += await countFiles(join(dir, entry.name))
      else if (entry.isFile()) count += 1
    }
    return count
  } catch {
    return 0
  }
}

const tgzExists = await exists(tgzPath)
if (!tgzExists) {
  console.error(`release tgz 校验失败：找不到 ${tgzPath}`)
  process.exit(1)
}
const bytes = await readFile(tgzPath)
const digest = createHash('sha256').update(bytes).digest('hex')
console.log(`tgz: ${tgzPath}`)
console.log(`sha256: ${digest}`)

const work = await mkdtemp(join(tmpdir(), 'alflow-verify-tgz-'))
try {
  let unpacked = true
  try {
    execFileSync('tar', ['-xzf', tgzPath, '-C', work], { stdio: 'pipe' })
  } catch (error) {
    unpacked = false
    const detail = error instanceof Error ? error.message : String(error)
    errors.push(`解包失败（${detail}）`)
  }
  // 解包失败时仍走下面的统一失败出口，保证 finally 清理临时目录（process.exit 不会）。
  let packed
  let serverVersions = []
  let expectedVersion = expected.version
  if (unpacked) {
    const pkgRoot = join(work, 'package')
    try {
      packed = JSON.parse(await readFile(join(pkgRoot, 'package.json'), 'utf8'))
    } catch (error) {
      packed = undefined
      errors.push(`解包后缺少 package/package.json：${error instanceof Error ? error.message : String(error)}`)
    }
    if (packed) {
      need(packed.name === expected.name, `包名不匹配：包内 ${packed.name ?? '缺少'}，期望 ${expected.name}`)
      need(packed.version === expected.version, `包版本不匹配：包内 ${packed.version ?? '缺少'}，当前 package.json 是 ${expected.version}（tgz 与源码版本不一致）`)
    }
    expectedVersion = packed?.version ?? expected.version

    const serverPath = join(pkgRoot, 'dsh/server.js')
    const server = await readFile(serverPath, 'utf8').catch(() => '')
    need(server.length > 0, '缺少 dsh/server.js')
    serverVersions = embeddedVersionLiterals(server)
    need(serverVersions.length > 0, 'dsh/server.js 缺少内嵌版本字面量 WORKBENCH_VERSION（打包前没有重新 build）')
    for (const embedded of new Set(serverVersions)) {
      need(
        embedded === expectedVersion,
        `dsh/server.js 内嵌版本 ${embedded} ≠ 包版本 ${expectedVersion}：这是复用未重新 build 的 server.js 的发布事故包`,
      )
    }

    const clientPath = join(pkgRoot, 'lib/client.js')
    const client = await readFile(clientPath, 'utf8').catch(() => '')
    need(client.length > 0, '缺少 lib/client.js')
    for (const embedded of new Set(embeddedVersionLiterals(client))) {
      need(embedded === expectedVersion, `lib/client.js 内嵌版本 ${embedded} ≠ 包版本 ${expectedVersion}`)
    }

    need(await nonEmpty(join(pkgRoot, 'THIRD_PARTY_NOTICES.md')), '缺少 THIRD_PARTY_NOTICES.md（或为空）')
    need(await countFiles(join(pkgRoot, 'licenses')) > 0, '缺少 licenses/ 或目录为空')
  }

  if (errors.length > 0) {
    console.error(`release tgz 校验失败：${basename(tgzPath)}`)
    for (const error of errors) console.error(`  - ${error}`)
    if (json) console.log(JSON.stringify({ ok: false, tgz: tgzPath, sha256: digest, errors }, null, 2))
    process.exitCode = 1
  } else {
    if (json) {
      console.log(JSON.stringify({
        ok: true,
        tgz: tgzPath,
        sha256: digest,
        name: packed?.name,
        version: expectedVersion,
        embeddedVersion: serverVersions[0],
      }, null, 2))
    } else {
      console.log(`release tgz 校验通过：${packed?.name}@${expectedVersion}`)
      console.log(`server.js 内嵌版本：${serverVersions.join(', ')}`)
    }
  }
} finally {
  await rm(work, { recursive: true, force: true }).catch(() => undefined)
}
