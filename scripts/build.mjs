/**
 * 构建产物：
 * - dsh/server.js   host 入口（ESM，schemastery 保持 external，运行时从 profile node_modules 解析）
 * - lib/client.js   client 单文件：window.__ModuleLoader__.load({ id, factory })
 *
 * Desktop 不会替你构建，客户端必须是已构建好的单文件。
 */
import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
// #133：版本由 package.json 在构建时内联成字面量，check-package / verify-release-tgz
// 据此校验产物版本；禁止复用未重新 build 的 server.js（旧版本内嵌会永远触发更新）。
const pkg = JSON.parse(await readFile(`${root}/package.json`, 'utf8'))

await build({
  entryPoints: [`${root}/dsh/server.ts`],
  outfile: `${root}/dsh/server.js`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2022',
  external: ['@deepseek-ai/schemastery'],
  define: { __WORKBENCH_VERSION__: JSON.stringify(pkg.version) },
  sourcemap: false,
  logLevel: 'info',
})

const client = await build({
  entryPoints: [`${root}/client/index.tsx`],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'cjs',
  target: 'es2020',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
})

const code = client.outputFiles[0].text
const wrapped = `// 本文件由 scripts/build.mjs 从 client/ 生成，请勿直接修改。
window.__ModuleLoader__.load({
  id: ${JSON.stringify('dsh-workbench-alflow')},
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    ;(function (require, module, exports) {
${code}
    })(require, module, exports)
    return module.exports
  }
})
`

await mkdir(`${root}/lib`, { recursive: true })
await writeFile(`${root}/lib/client.js`, wrapped, 'utf8')
console.log(`lib/client.js ${(Buffer.byteLength(wrapped) / 1024).toFixed(1)} KiB`)
