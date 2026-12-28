// 项目 secrets：单独文件 <root>/secrets.json（0600），不进 state.json，导出不含，日志只允许出现 key。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { renameWithRetry } from '../utils/rename-retry'

export class SecretError extends Error {
  constructor(message: string, readonly code = 'secret_error', readonly status = 400) {
    super(message)
    this.name = 'SecretError'
  }
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_VALUE = 4000

export interface SecretStore {
  /** 某项目全部 secrets（值）。只在注入 .env / 子进程环境时调用，不要把结果写日志。 */
  get(projectId: string): Promise<Record<string, string>>
  /** 某项目 secrets 的 key 列表。 */
  keys(projectId: string): Promise<string[]>
  /** 设置/合并某项目的 secrets；value 为 null 表示删除该 key。 */
  set(projectId: string, values: Record<string, string | null>): Promise<string[]>
  delete(projectId: string): Promise<void>
}

export function createSecretStore(root: string): SecretStore {
  const file = join(root, 'secrets.json')
  const lock = randomUUID()
  let chain: Promise<unknown> = Promise.resolve()
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task)
    chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
  const load = async (): Promise<Record<string, Record<string, string>>> => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { projects?: Record<string, Record<string, string>> }
      return parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {}
    } catch {
      return {}
    }
  }
  const persist = async (projects: Record<string, Record<string, string>>) => {
    await mkdir(root, { recursive: true })
    const tmp = `${file}.${process.pid}.${lock}.tmp`
    await writeFile(tmp, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, { mode: 0o600 })
    await renameWithRetry(tmp, file)
  }
  return {
    get(projectId) {
      return serialize(async () => ({ ...(await load())[projectId] ?? {} }))
    },
    keys(projectId) {
      return serialize(async () => Object.keys((await load())[projectId] ?? {}).sort())
    },
    set(projectId, values) {
      return serialize(async () => {
        const all = await load()
        const current = { ...(all[projectId] ?? {}) }
        for (const [k, v] of Object.entries(values)) {
          if (!KEY_RE.test(k)) throw new SecretError(`secret key 非法（只允许字母数字下划线，且不以数字开头）：${k}`)
          if (v === null) delete current[k]
          else current[k] = String(v).slice(0, MAX_VALUE)
        }
        all[projectId] = current
        await persist(all)
        return Object.keys(current).sort()
      })
    },
    delete(projectId) {
      return serialize(async () => {
        const all = await load()
        delete all[projectId]
        await persist(all)
      })
    },
  }
}
