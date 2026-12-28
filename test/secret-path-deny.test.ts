// util.open / util.image / util.resolvePath 的绝对路径分支必须过密钥文件名规则（安全审查 S1）。
//
// 完整版里同一个 href 走跨设备文档拉取链路，命中 `.env*` / 证书私钥 / id_rsa* / 凭据文件即被拒；
// 开源版没有那条链路，openDocHref() 改走宿主 util.resolvePath → resolveTicketFile()，不能比完整版更宽。
// 命中规则一律按「不存在」返回 404（不确认文件是否存在），符号链接按 realpath 再判一次。
// 本文件不 import 任何闭源模块，两个变体都真实执行同一条宿主命令路径。
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apply } from '../dsh/server'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }
type CommandBody = {
  ok?: boolean
  result?: { path?: string; dataUrl?: string }
  error?: { code?: string; message?: string }
}

/** 命中密钥文件名规则的绝对路径（文件真实存在，deny 不能靠「文件不存在」蒙混过去）。 */
const DENIED = [
  '.env',
  '.env.local',
  'id_rsa',
  'server.pem',
  'credentials.json',
  'secrets.json',
  '.npmrc',
  'prod.secret',
]
/** 规则不该误伤的名字：secret / credential 只在配置类扩展名（或没有扩展名）上才算。 */
const ALLOWED = ['notes.md', 'secret-notes.md', 'secrets.ts', 'diagram.png']

let hostRoot: string
let dir: string
let routes: Map<string, Route>

async function command(op: string, input: Record<string, unknown>): Promise<{ status: number; body: CommandBody }> {
  const route = routes.get('/api/alflow/command')
  if (!route) throw new Error('路由未注册：/api/alflow/command')
  const response = await route.fetch(new Request('http://localhost/api/alflow/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, input }),
  }))
  return { status: response.status, body: (await response.json()) as CommandBody }
}

beforeEach(async () => {
  hostRoot = await mkdtemp(join(tmpdir(), 'alflow-secret-deny-host-'))
  dir = await realpath(await mkdtemp(join(tmpdir(), 'alflow-secret-deny-')))
  routes = new Map()
  const ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
  }
  apply(ctx as never, { root: hostRoot })
  // 等内置模板异步灌入完成。
  await new Promise((resolve) => setTimeout(resolve, 50))
  for (const name of [...DENIED, ...ALLOWED, '.env.png', 'id_rsa.png']) {
    await writeFile(join(dir, name), 'x')
  }
  // 朴素名字的符号链接指向密钥文件：realpath 之后必须仍然 denied。
  await symlink(join(dir, '.env'), join(dir, 'link-to-secret.md'))
})

afterEach(async () => {
  // 宿主的异步灌模板 / 记账可能在 rm 的同时往 hostRoot 里写文件（Linux CI 上偶发 ENOTEMPTY）→
  // fs.rm 的 maxRetries 会对 ENOTEMPTY 线性退避重试。
  await rm(dir, { recursive: true, force: true })
  await rm(hostRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('util.resolvePath：绝对路径的密钥文件名规则', () => {
  it.each(DENIED)('密钥命名文件 %s → 404 file_not_found', async (name) => {
    const outcome = await command('util.resolvePath', { path: join(dir, name) })
    expect(outcome.status).toBe(404)
    expect(outcome.body.ok).toBe(false)
    expect(outcome.body.error?.code).toBe('file_not_found')
    expect(outcome.body.result?.path).toBeUndefined()
  })

  it('符号链接指向密钥文件 → 按 realpath 判，404 file_not_found', async () => {
    const outcome = await command('util.resolvePath', { path: join(dir, 'link-to-secret.md') })
    expect(outcome.status).toBe(404)
    expect(outcome.body.error?.code).toBe('file_not_found')
  })

  it.each(ALLOWED)('非密钥命名文件 %s → 正常解析', async (name) => {
    const outcome = await command('util.resolvePath', { path: join(dir, name) })
    expect(outcome.status).toBe(200)
    expect(outcome.body.ok).toBe(true)
    expect(outcome.body.result?.path).toBe(join(dir, name))
  })
})

describe('util.open：密钥命名文件不交给系统应用', () => {
  it.each(DENIED)('密钥命名文件 %s → 404 file_not_found（不启动系统应用）', async (name) => {
    const outcome = await command('util.open', { path: join(dir, name) })
    expect(outcome.status).toBe(404)
    expect(outcome.body.error?.code).toBe('file_not_found')
  })
})

describe('util.image：图片后缀的密钥命名文件同样拒绝', () => {
  it.each(['.env.png', 'id_rsa.png'])('%s → 404 image_not_found', async (name) => {
    const outcome = await command('util.image', { path: join(dir, name) })
    expect(outcome.status).toBe(404)
    expect(outcome.body.error?.code).toBe('image_not_found')
    expect(outcome.body.result?.dataUrl).toBeUndefined()
  })
})
