import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// dsh/server.ts 在构建时由 esbuild define 注入 package.json 版本（#133）。
// 宿主测试直接 import 源码，没有 bundler，这里必须用同样的 define，否则
// __WORKBENCH_VERSION__ 未定义会让整组 host 测试启动失败。
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }

export default defineConfig({
  define: { __WORKBENCH_VERSION__: JSON.stringify(pkg.version) },
  // dsh/ 下同时有 server.ts 和构建产物 server.js；默认解析顺序 .js 优先会测到旧产物。
  resolve: { extensions: ['.ts', '.tsx', '.js', '.mjs', '.json'] },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // #157：宿主测试跑在真实进程堆上（1000 张票的性能用例能把堆推到 1 GB 以上），
    // 内存闸门在这里会误触发并让读取类用例失败。阈值调到极大，闸门逻辑由
    // test/host-memory*.test.ts 直接覆盖；生产默认值不变。
    env: {
      ALFLOW_HOST_MEMORY_ELEVATED_MB: '1048576',
      ALFLOW_HOST_MEMORY_CRITICAL_MB: '2097152',
    },
  },
})
