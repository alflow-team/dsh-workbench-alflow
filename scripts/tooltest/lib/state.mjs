// 单一真相记录：current 指针 + 追加式 history（原子落地、读改写串行由锁保证）。
import fsp from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteJson, nowIso, readJson, sha256, TooltestError } from './util.mjs'

export const HISTORY_STATUSES = ['current', 'superseded', 'failed', 'rolledback']

export function stateFiles(paths) {
  return {
    current: path.join(paths.stateDir, 'current.json'),
    history: path.join(paths.stateDir, 'history.json'),
    instance: path.join(paths.stateDir, 'instance.json'),
  }
}

export async function readState(paths) {
  const files = stateFiles(paths)
  const current = await readJson(files.current, null)
  const history = await readJson(files.history, [])
  if (!Array.isArray(history)) throw new TooltestError(`history.json 损坏（不是数组）：${files.history}`, 'STATE_CORRUPT')
  return { current, history }
}

/**
 * 记录一次部署尝试（成功或失败）。
 * - 成功 deploy：旧 current → superseded；新记录 status=current；current 指针原子更新。
 * - 失败 deploy：只追加 status=failed 的记录，current 不动。
 * - 成功 rollback：原 current → rolledback；追加 status=current 的 rollback 记录。
 * history 先落、current 后落（current 是权威指针；中途崩溃时 history 最多多一条未完成记录）。
 */
export async function recordAttempt(paths, { current, history }, entry) {
  const files = stateFiles(paths)
  const nextHistory = [...history]
  let nextCurrent = current
  const now = nowIso()

  if (entry.status === 'current') {
    for (const row of nextHistory) {
      if (row.status === 'current') {
        row.status = row.action === 'rollback' ? 'superseded' : (entry.action === 'rollback' ? 'rolledback' : 'superseded')
        row.supersededAt = now
        row.supersededBy = entry.buildId
      }
    }
    nextCurrent = {
      buildId: entry.buildId,
      recordId: entry.id,
      commit: entry.commit ?? null,
      version: entry.version ?? null,
      sha256: entry.sha256 ?? null,
      updatedAt: now,
      action: entry.action,
      previousBuildId: entry.previousBuildId ?? null,
    }
  }
  nextHistory.push(entry)
  await atomicWriteJson(files.history, nextHistory)
  if (nextCurrent !== current) await atomicWriteJson(files.current, nextCurrent)
  return { current: nextCurrent, history: nextHistory }
}

export function newRecordId(prefix = 'd') {
  return `${prefix}-${Date.now().toString(36)}-${sha256(`${process.pid}:${Math.random()}:${Date.now()}`).slice(0, 6)}`
}

export async function readInstance(paths) {
  return readJson(stateFiles(paths).instance, null)
}

export async function writeInstance(paths, value) {
  await atomicWriteJson(stateFiles(paths).instance, value)
}

export async function clearInstance(paths) {
  await fsp.rm(stateFiles(paths).instance, { force: true })
}

/** 默认 rollback 目标：当前记录的 previousBuildId；没有就找最近一条 superseded/rolledback 且不是当前版的记录。 */
export function resolveRollbackTarget(history, current, wantedBuildId) {
  if (!current) {
    throw new TooltestError('还没有任何部署记录，无法回滚。先 deploy 一次。', 'ROLLBACK_NO_CURRENT')
  }
  if (wantedBuildId) {
    const found = history.find((row) => row.buildId === wantedBuildId && row.status !== 'failed')
    if (!found) {
      throw new TooltestError(
        `回滚目标 buildId=${wantedBuildId} 不存在（或从未成功部署）。用 history 查看可用 buildId。`,
        'ROLLBACK_TARGET_NOT_FOUND',
      )
    }
    if (found.buildId === current.buildId) {
      throw new TooltestError(`当前已经是 buildId=${wantedBuildId}，无需回滚。`, 'ROLLBACK_ALREADY_CURRENT')
    }
    return found
  }
  const currentRecord = history.find((row) => row.id === current.recordId)
  const previousId = currentRecord?.previousBuildId ?? current.previousBuildId
  if (previousId && previousId !== current.buildId) {
    const previous = [...history].reverse().find((row) => row.buildId === previousId && row.status !== 'failed')
    if (previous) return previous
  }
  const candidates = history.filter((row) => row.buildId !== current.buildId && (row.status === 'superseded' || row.status === 'rolledback'))
  if (candidates.length > 0) return candidates[candidates.length - 1]
  throw new TooltestError('没有可回滚的上一版（history 里只有当前这一版）。', 'ROLLBACK_NO_PREVIOUS')
}

/**
 * 保留策略：只保留最近 retainCount 个成功构建（按 createdAt）加上当前构建；
 * 返回应删除的 artifact 目录（含对应 buildId）。不删除 current。
 */
export function selectPrunableBuilds(history, current, retainCount) {
  const successes = history.filter((row) => row.status !== 'failed' && row.action === 'deploy')
  const latestByBuild = new Map()
  for (const row of [...successes].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
    latestByBuild.set(row.buildId, row)
  }
  const ordered = [...latestByBuild.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  const keep = new Set(ordered.slice(0, Math.max(0, retainCount)).map((row) => row.buildId))
  if (current?.buildId) keep.add(current.buildId)
  return ordered.filter((row) => !keep.has(row.buildId)).map((row) => row.buildId)
}
