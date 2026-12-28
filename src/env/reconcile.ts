// P1-6 孤儿监听对账：端口池内 LISTEN 但没有活跃租约持有的进程，cwd 在 alflow 管理目录下才按进程组回收；
// 其它一律只告警。宁可漏杀不可误杀。纯逻辑，runtime 注入，便于单测。
import type { Project, Ticket } from '../domain/types'
import { HOLDING_STATUSES } from './queue'
import { portPoolOf } from './template'
import type { EnvRuntime } from './runtime'

export interface ReconcileProject {
  id: string
  envTemplate?: Project['envTemplate']
  worktreesRoot?: string
  repoPath?: string
}

export interface ListenerInfo {
  port: number
  pid: number
  cwd?: string
}

export interface ReconcileResult {
  /** 已按进程组回收的孤儿进程。 */
  reclaimed: ListenerInfo[]
  /** 只告警、未回收的监听进程。 */
  warned: Array<ListenerInfo & { reason: string }>
  /** 对账覆盖的端口池范围。 */
  pool: number[]
}

/** 宿主数据目录下的默认 worktrees 根；任何项目都可能把 worktree 放在这里。 */
export const MANAGED_SEGMENT = '.alflow-worktrees'

/**
 * #9 S-4：判断进程 cwd 是否在 alflow 管理目录内。
 * 1) 显式管理根之下（roots）→ 是；
 * 2) 路径里含 `.alflow-worktrees` 段时，**段后 1～2 段内必须出现已知项目 id**
 *    （<root>/.alflow-worktrees/<项目 id>/… 或 <root>/.alflow-worktrees/<设备 / 槽位>/<项目 id>/…）。
 *
 * 旧实现「只要含 `.alflow-worktrees` 段就算管理目录」过宽：别的项目、别的设备、只是碰巧叫这个名字的目录
 * 都会被当成管理目录，对账可能按进程组误杀。宁可漏杀不可误杀——段后没有已知项目 id 一律只告警。
 * projectIds 为空（调用方没有项目清单）时不做段匹配。
 */
export function isUnderManagedRoot(
  cwd: string | undefined,
  roots: readonly string[],
  projectIds: readonly string[] = [],
): boolean {
  if (!cwd) return false
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  if (roots.some((root) => {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
    return !!r && (normalized === r || normalized.startsWith(`${r}/`))
  })) return true
  if (!projectIds.length) return false
  const ids = new Set(projectIds)
  const segments = normalized.split('/')
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] !== MANAGED_SEGMENT) continue
    // 段后 1～2 段内必须出现已知项目 id；再往后不认（那是别的设备的目录布局）。
    for (const offset of [1, 2]) {
      const candidate = segments[index + offset]
      if (candidate && ids.has(candidate)) return true
    }
  }
  return false
}

/** 汇总所有项目端口池里的端口（去重排序）。 */
export function poolPortsOf(projects: readonly ReconcileProject[]): number[] {
  const out = new Set<number>()
  for (const project of projects) {
    if (!project.envTemplate) continue
    const pool = portPoolOf(project.envTemplate)
    for (let port = pool.from; port < pool.from + pool.count; port += 1) out.add(port)
  }
  return [...out].sort((a, b) => a - b)
}

/** 活跃租约（waiting / provisioning / active）持有的端口：对账绝不动它们。 */
export function heldPortsOf(tickets: readonly Pick<Ticket, 'env'>[]): Set<number> {
  const held = new Set<number>()
  for (const ticket of tickets) {
    const lease = ticket.env
    if (!lease || !HOLDING_STATUSES.includes(lease.status)) continue
    for (const service of lease.services ?? []) held.add(service.port)
  }
  return held
}

export async function reconcileOrphanListeners(input: {
  runtime: EnvRuntime
  projects: readonly ReconcileProject[]
  tickets: readonly Pick<Ticket, 'env'>[]
  managedRoots: readonly string[]
  /**
   * #9 P2-1：worktree 顶层符号链接指向、但被白名单挡掉的目录。命中它的监听只告警（reason 写明白名单），
   * 绝不按进程组回收——agent 不能靠 `ln -s <任意外部目录>` 把宿主对账引到用户自己的目录上。
   */
  untrustedRoots?: readonly string[]
  mode: 'report' | 'reclaim'
}): Promise<ReconcileResult> {
  const result: ReconcileResult = { reclaimed: [], warned: [], pool: poolPortsOf(input.projects) }
  const listListeners = input.runtime.listListeners
  if (!listListeners) return result
  const listeners: ListenerInfo[] = await listListeners.call(input.runtime).catch(() => [] as ListenerInfo[])
  const pool = new Set(result.pool)
  const held = heldPortsOf(input.tickets)
  const projectIds = input.projects.map((project) => project.id)
  const untrusted = (input.untrustedRoots ?? [])
    .map((root) => root.replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter((root) => !!root)
  const seen = new Set<number>()
  for (const listener of listeners) {
    if (!pool.has(listener.port) || held.has(listener.port)) continue
    const key = listener.pid * 100_000 + listener.port
    if (seen.has(key)) continue
    seen.add(key)
    const cwd = listener.cwd ?? await input.runtime.processCwd?.(listener.pid).catch(() => undefined)
    const info: ListenerInfo = { port: listener.port, pid: listener.pid, ...(cwd ? { cwd } : {}) }
    if (!isUnderManagedRoot(cwd, input.managedRoots, projectIds)) {
      const normalized = cwd?.replace(/\\/g, '/').replace(/\/+$/, '')
      const untrustedHit = !!normalized && untrusted.some((root) => normalized === root || normalized.startsWith(`${root}/`))
      result.warned.push({
        ...info,
        reason: !cwd
          ? '无法读取进程 cwd，只告警不回收'
          : untrustedHit
            // #9 P2-1：链接目标不在白名单（worktrees 根的父目录 / repoPath/.dsh-worktrees / 宿主数据目录）内。
            ? 'cwd 位于 worktree 符号链接指向的目录，但该目标不在允许范围（worktrees 根的父目录 / repoPath/.dsh-worktrees / 宿主数据目录）内，只告警不回收'
            : 'cwd 不在 alflow 管理目录，只告警不回收',
      })
      continue
    }
    if (input.mode === 'report') {
      result.warned.push({ ...info, reason: '对账处于 report 模式，只告警不回收' })
      continue
    }
    const killed = await input.runtime.kill(listener.pid).catch(() => false)
    if (!killed) {
      result.warned.push({ ...info, reason: 'kill 未确认进程已退出（返回 false），不记为已回收' })
      continue
    }
    // #9 第 9 项：kill 返回 true 也不等于进程真的退出了（POSIX 实现超时后仍返回 true）。
    // 复查监听表：同一个 pid 还在监听就只告警、不记「已回收」，免得账本与实际进程状态不一致。
    const remaining = await listListeners.call(input.runtime).catch(() => undefined)
    if (!remaining) {
      result.warned.push({ ...info, reason: 'kill 后无法复查监听状态，不记为已回收' })
      continue
    }
    if (remaining.some((item) => item.pid === listener.pid)) {
      result.warned.push({ ...info, reason: 'kill 后进程仍在监听，不记为已回收' })
      continue
    }
    result.reclaimed.push(info)
  }
  return result
}
