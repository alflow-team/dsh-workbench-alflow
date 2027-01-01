// 测试夹具：生产环境 #161 起不再 seed 内置模板；历史 host 测试仍需要全局模板做回归。
// #161 之后面板 workflow.import 必须带作用域（不再落无归属模板），所以这里模拟「升级前的旧库」：
// 经 store.import 直接写入无归属全局模板（迁移前数据），验证启动对齐 / 建票等旧路径在迁移期仍可读。
// 新语义（按工作区隔离 / 面板强制 validator）的用例不再走本夹具。
import { readFile } from 'node:fs/promises'

export async function seedLegacyTemplatesForHost(
  post: (path: string, payload: unknown) => Promise<unknown>,
): Promise<void> {
  const templates: unknown[] = []
  for (const name of ['simple-kanban.json', 'software-dev.json']) {
    templates.push(JSON.parse(await readFile(new URL(`../../templates/${name}`, import.meta.url), 'utf8')) as unknown)
  }
  const exported = await post('/api/alflow/export', {}) as {
    body?: { state?: { workflows?: unknown[] }; revision?: number }
  }
  const state = exported?.body?.state
  if (!state) return
  state.workflows = [...(state.workflows ?? []), ...templates]
  await post('/api/alflow/command', {
    op: 'store.import',
    input: { revision: exported?.body?.revision, state },
  })
}
