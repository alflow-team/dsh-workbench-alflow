#!/usr/bin/env node
/**
 * 第三方声明对账：用 esbuild metafile 重新构建宿主入口，列出**实际被内联进 dsh/server.js 的包**，
 * 与 THIRD_PARTY_NOTICES.md 的表格逐一比对。缺项（产物里有、声明里没有）与多项（声明里有、产物里没有）
 * 都算失败；licenses/ 里必须存在每条声明指向的许可全文。
 *
 * 用法：node scripts/check-third-party-notices.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const errors = []

const result = await build({
  entryPoints: [`${root}/dsh/server.ts`],
  outfile: `${root}/dsh/.notices-check.js`,
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  target: 'es2022',
  external: ['@deepseek-ai/schemastery'],
  metafile: true,
  logLevel: 'silent',
})

const inlined = new Map()
for (const file of Object.keys(result.metafile.inputs)) {
  const match = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)
  if (!match) continue
  const name = match[1]
  if (inlined.has(name)) continue
  const manifest = JSON.parse(readFileSync(`${root}/node_modules/${name}/package.json`, 'utf8'))
  inlined.set(name, { version: manifest.version, license: manifest.license })
}

const notices = readFileSync(`${root}/THIRD_PARTY_NOTICES.md`, 'utf8')
const declared = new Map()
for (const line of notices.split('\n')) {
  const match = /^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*`([^`]+)`\s*\|$/.exec(line)
  if (!match) continue
  declared.set(match[1], { version: match[2], license: match[3], copyright: match[4], file: match[5] })
}

for (const [name, info] of inlined) {
  const entry = declared.get(name)
  if (!entry) {
    errors.push(`产物内联了未声明的包：${name}@${info.version}`)
    continue
  }
  if (entry.version !== info.version) {
    errors.push(`${name} 版本不一致：声明 ${entry.version}，实际 ${info.version}`)
  }
  if (info.license !== 'MIT') {
    errors.push(`${name} 的许可证不是 MIT（实际 ${info.license}）：需要人工确认后再声明`)
  }
  if (!existsSync(`${root}/${entry.file}`)) {
    errors.push(`${name} 的许可全文缺失：${entry.file}`)
    continue
  }
  // 许可全文里的版权行必须与表格一致（只比对第一条 Copyright 行）。
  const licenseText = readFileSync(`${root}/${entry.file}`, 'utf8')
  const copyrightLine = licenseText.split('\n').map((line) => line.trim()).find((line) => /^copyright\b/i.test(line))
  if (!copyrightLine) {
    errors.push(`${name} 的许可全文里没有版权行：${entry.file}`)
  } else if (copyrightLine !== entry.copyright.trim()) {
    errors.push(`${name} 的版权行与声明不一致：声明「${entry.copyright}」，许可全文「${copyrightLine}」`)
  }
}
for (const name of declared.keys()) {
  if (!inlined.has(name)) errors.push(`声明了但产物没有内联的包：${name}`)
}

if (errors.length > 0) {
  console.error('第三方声明对账失败：')
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
console.log(`第三方声明对账通过：${inlined.size} 个内联包全部已声明`)
