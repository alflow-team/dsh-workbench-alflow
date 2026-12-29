// 最小 HTTP 工具：只做 /health 与 / 两个路由；版本从安装后的 package.json 回读。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'))
const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT)
if (!Number.isInteger(port) || port <= 0) {
  console.error('missing PORT')
  process.exit(1)
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://${host}:${port}`)
  if (url.pathname === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true, name: pkg.name, version: pkg.version, buildId: process.env.TOOLTEST_BUILD_ID ?? null }))
    return
  }
  if (url.pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end(`${pkg.name} ${pkg.version}\n`)
    return
  }
  response.writeHead(404)
  response.end('not found')
})

server.listen(port, host, () => {
  console.log(`mini-http-tool ${pkg.version} listening on http://${host}:${port}`)
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
