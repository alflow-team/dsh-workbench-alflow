/**
 * 构建产物：
 * - dsh/server.js   host 入口（ESM，schemastery 保持 external，运行时从 profile node_modules 解析）
 * - lib/client.js   client 单文件：window.__ModuleLoader__.load({ id, factory })
 *
 * Desktop 不会替你构建，客户端必须是已构建好的单文件。
 */
import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

await build({
  entryPoints: [`${root}/dsh/server.ts`],
  outfile: `${root}/dsh/server.js`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2022',
  external: ['@deepseek-ai/schemastery'],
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
