// 打包：把 package.json 与 server.mjs 打成 npm 风格的 tgz（package/...），写进 TOOLTEST_OUT_DIR。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTarGz } from '../../lib/util.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = process.env.TOOLTEST_OUT_DIR || path.join(here, 'dist')
fs.mkdirSync(outDir, { recursive: true })
const pkgText = fs.readFileSync(path.join(here, 'package.json'), 'utf8')
const pkg = JSON.parse(pkgText)
const tb = createTarGz({
  'package/package.json': pkgText,
  'package/server.mjs': fs.readFileSync(path.join(here, 'server.mjs')),
})
const file = path.join(outDir, `${pkg.name}-${pkg.version}.tgz`)
fs.writeFileSync(file, tb)
console.log(`packed ${file}`)
