// #74 C 段（#42 PRD C1–C5）：预览 / 功能测试 / 用户验收的按仓库 commit 快照比较。
//
// 旧记录的 `commit` 字段仍然 = 主仓 HEAD；多仓任务另存 `commits: Record<repositoryId, sha>`。
// 无 commits 的旧记录回落只比主仓（与改动前一致）；有 commits 时逐仓库比较，任一仓库不一致即 stale。
export type RepositoryCommits = Record<string, string>

/** 快照里主仓使用的保留键；关联仓库（binding id）不得占用。 */
export const PRIMARY_REPOSITORY_ID = 'primary'

/** 关联仓库 id / commits map 的保留命名空间：主仓键留给主仓，原型保留键留给 JS 对象语义。 */
export const RESERVED_REPOSITORY_IDS: readonly string[] = [PRIMARY_REPOSITORY_ID, '__proto__', 'constructor', 'prototype']

const RESERVED_REPOSITORY_ID_SET = new Set(RESERVED_REPOSITORY_IDS)
const UNSAFE_OBJECT_KEY_SET = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * #118 SR-1：关联仓库 id 不能使用 `primary`（会覆盖主仓 HEAD，主仓从此不在 commit 快照里，
 * 用户验收 / 合并门禁被绕过）或 `__proto__` / `constructor` / `prototype`（普通对象上赋值会丢键）。
 * 仓库 id 的所有入口（自动发现 / store 归一化 / handoff）必须用本函数拒绝或改名。
 */
export function isReservedRepositoryId(id: string): boolean {
  return RESERVED_REPOSITORY_ID_SET.has(id)
}

/** 是否是 JavaScript 对象上的危险键（map 键也不允许，否则会被静默丢弃）。 */
export function isUnsafeRepositoryKey(id: string): boolean {
  return UNSAFE_OBJECT_KEY_SET.has(id)
}

/**
 * commits 与当前各仓库 HEAD 不一致的仓库 id（primary 在前，其它按字典序）。
 *
 * - `commits` 为空（旧记录）：只比主仓的 `fallbackCommit`，与改动前一致；
 * - 有 `commits`：并集逐仓库比较；记录里没有 / 现在没有 / 值不同都算不一致——
 *   没被 commit 快照覆盖的仓库不能当成已验证。
 */
export function staleRepositoryIds(
  commits: RepositoryCommits | undefined,
  currentHeads: RepositoryCommits | undefined,
  fallbackCommit?: string,
): string[] {
  if (!currentHeads) return []
  if (!commits) {
    if (!currentHeads.primary) return []
    return fallbackCommit && fallbackCommit === currentHeads.primary ? [] : ['primary']
  }
  const ids = [...new Set([...Object.keys(commits), ...Object.keys(currentHeads)])]
  ids.sort((a, b) => (a === 'primary' ? -1 : b === 'primary' ? 1 : a < b ? -1 : a > b ? 1 : 0))
  const own = (map: RepositoryCommits, id: string) => Object.prototype.hasOwnProperty.call(map, id)
  // #118 SR-1：只用自有键判断；继承来的属性（含 __proto__ 上的）不算快照，缺键 / 缺值都算 stale（fail-closed）。
  return ids.filter((id) => !own(commits, id) || !own(currentHeads, id) || !commits[id] || !currentHeads[id] || commits[id] !== currentHeads[id])
}

/** commits 是否与当前各仓库 HEAD 完全一致（没有 currentHeads 视为不一致）。 */
export function commitsMatchHeads(
  commits: RepositoryCommits | undefined,
  currentHeads: RepositoryCommits | undefined,
): boolean {
  if (!currentHeads) return false
  return staleRepositoryIds(commits, currentHeads).length === 0
}

/**
 * 把仓库 id 变成给人看的名字：primary → 「主仓」，其它优先用项目登记的仓库名。
 */
export function repositoryDisplayName(
  repositoryId: string,
  repositories?: readonly { id: string; name?: string }[],
): string {
  if (repositoryId === 'primary') return '主仓'
  return repositories?.find((item) => item.id === repositoryId)?.name?.trim() || repositoryId
}
