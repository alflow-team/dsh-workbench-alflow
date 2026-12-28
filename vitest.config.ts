import { defineConfig } from 'vitest/config'

export default defineConfig({
  // dsh/ 下同时有 server.ts 和构建产物 server.js；默认解析顺序 .js 优先会测到旧产物。
  resolve: { extensions: ['.ts', '.tsx', '.js', '.mjs', '.json'] },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
})
