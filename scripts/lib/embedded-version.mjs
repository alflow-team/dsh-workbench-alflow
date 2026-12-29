/**
 * 从构建产物中读取构建时内联的版本字面量。
 *
 * host 入口（dsh/server.ts）用 `declare const __WORKBENCH_VERSION__` +
 * build.mjs 的 esbuild define 把 package.json.version 内联为
 * `var WORKBENCH_VERSION = "x.y.z"`。check-package 与 verify-release-tgz
 * 共用这个解析器，保证「产物内嵌版本 === 包版本」可被机器校验（#133）。
 */
export function embeddedVersionLiterals(source, name = 'WORKBENCH_VERSION') {
  const pattern = new RegExp(`\\b(?:var|let|const)\\s+${name}\\d*\\s*=\\s*["']([^"']+)["']`, 'g')
  return [...source.matchAll(pattern)].map((match) => match[1])
}
