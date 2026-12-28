import type {
  ExecutionRecord,
  ExecutionRecordKind,
  RemoteExecutionStatus,
  Ticket,
  TicketExecutionKind,
} from './types'
import { isFinalStatus } from './system-states'

export const EXECUTION_RECORD_LIMIT = 300
export const EXECUTION_RECORD_TEXT_MAX = 1600

const EXECUTION_RECORD_KINDS = new Set<ExecutionRecordKind>(['text', 'reasoning'])
const EXECUTION_STATUS_KINDS = new Set<TicketExecutionKind>([
  'running',
  'waiting_feedback',
  'waiting_env',
  'waiting_children',
  'waiting_advance',
  'waiting_dispatch',
  'not_started',
  'error_blocked',
  'stopped',
])

function safeText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text) return undefined
  return text.length > max ? text.slice(0, max) : text
}

function safeId(value: unknown): string | undefined {
  return safeText(value, 160)
}

function safeInteger(value: unknown, min = 0): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : undefined
}

export function normalizeExecutionRecord(value: unknown): ExecutionRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  try {
    const raw = value as Record<string, unknown>
    const id = safeId(raw.id)
    const kind = EXECUTION_RECORD_KINDS.has(raw.kind as ExecutionRecordKind)
      ? raw.kind as ExecutionRecordKind
      : undefined
    const text = safeText(raw.text, EXECUTION_RECORD_TEXT_MAX)
    const at = safeInteger(raw.at)
    if (!id || !kind || !text || at === undefined) return undefined
    const nodeId = safeId(raw.nodeId)
    const round = safeInteger(raw.round)
    const sourceDeviceId = safeId(raw.sourceDeviceId)
    const sourceDeviceName = safeText(raw.sourceDeviceName, 120)
    return {
      id,
      kind,
      text,
      at,
      ...(nodeId ? { nodeId } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
      ...(sourceDeviceName ? { sourceDeviceName } : {}),
    }
  } catch {
    // #39：失效的 store 路径 Proxy 读属性会抛 “Reflect.get called on non-object”。
    // 归一化只做防御：读不出来的记录视作无效项跳过，绝不让坏数据打断同步。
    return undefined
  }
}

export function normalizeRemoteExecutionStatus(value: unknown): RemoteExecutionStatus | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const deviceId = safeId(raw.deviceId)
  const deviceName = safeText(raw.deviceName, 120)
  const kind = EXECUTION_STATUS_KINDS.has(raw.kind as TicketExecutionKind)
    ? raw.kind as TicketExecutionKind
    : undefined
  const label = safeText(raw.label, 80)
  const detail = safeText(raw.detail, 300)
  const updatedAt = safeInteger(raw.updatedAt)
  if (!deviceId || !deviceName || !kind || !label || !detail || updatedAt === undefined) return undefined
  const reasonCode = raw.reasonCode === 'plan_mode_limited' ? raw.reasonCode : undefined
  const nodeId = safeId(raw.nodeId)
  const round = safeInteger(raw.round)
  return {
    deviceId,
    deviceName,
    kind,
    label,
    detail,
    updatedAt,
    ...(reasonCode ? { reasonCode } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(round !== undefined ? { round } : {}),
  }
}

export interface InvalidExecutionRecordDetail {
  ticketId?: string
  invalidCount: number
  /** 仅用于留痕的样例（最多 5 个）：null / undefined / string / number / unreadable 等。 */
  samples: string[]
}

function invalidRecordSample(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value !== 'object') return typeof value
  return 'invalid-object'
}

/**
 * 幂等追加本地执行记录。调用方不修改 ticket.updatedAt：这个字段只属于设备本地，
 * 不应触发共享票面的同步版本变化。
 *
 * #39 防御：
 * - ticket.executionRecords 里混进 null / undefined / 原始值（或读属性会抛错的失效 Proxy）时跳过并清理，
 *   绝不抛错；无效项通过 onInvalid 交给宿主写 warning incident。
 * - 逐项 normalize 后写回**全新的纯对象**，绝不把 store 的路径 Proxy 再写回下一个快照。
 *   同一个 store.update 里连续 append 时，旧数组下标代理会指向已经移动 / 不存在的项
 *   （json-store 的 Proxy 按 index 路径取值缓存），Reflect.get(undefined, prop) 会抛 TypeError。
 */
export function appendExecutionRecords(
  ticket: Ticket,
  incoming: ExecutionRecord[],
  onInvalid?: (detail: InvalidExecutionRecordDetail) => void,
): boolean {
  let current: unknown[] = []
  try {
    const list = ticket.executionRecords
    if (Array.isArray(list)) current = list as unknown[]
  } catch {
    current = []
  }
  const byId = new Map<string, ExecutionRecord>()
  let invalidCount = 0
  const samples: string[] = []
  const noteInvalid = (sample: string) => {
    invalidCount += 1
    if (samples.length < 5) samples.push(sample)
  }
  let length = 0
  try { length = current.length } catch { length = 0 }
  for (let index = 0; index < length; index += 1) {
    let value: unknown
    try {
      value = current[index]
    } catch {
      noteInvalid('unreadable')
      continue
    }
    let record: ExecutionRecord | undefined
    try { record = normalizeExecutionRecord(value) } catch { record = undefined }
    if (!record) {
      noteInvalid(invalidRecordSample(value))
      continue
    }
    byId.set(record.id, record)
  }
  // 清理掉无效项本身也是一次写入（否则它们会一直留在 state 里）。
  let changed = invalidCount > 0
  for (const item of incoming) {
    let record: ExecutionRecord | undefined
    try { record = normalizeExecutionRecord(item) } catch { record = undefined }
    if (!record) {
      noteInvalid(invalidRecordSample(item))
      continue
    }
    if (byId.has(record.id)) continue
    byId.set(record.id, record)
    changed = true
  }
  if (invalidCount > 0) {
    try {
      onInvalid?.({
        ...(typeof ticket.id === 'string' && ticket.id ? { ticketId: ticket.id } : {}),
        invalidCount,
        samples,
      })
    } catch {
      // incident 回调自身失败不能打断同步。
    }
  }
  if (!changed) return false
  ticket.executionRecords = [...byId.values()]
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id))
    .slice(-EXECUTION_RECORD_LIMIT)
  return true
}

export function applyRemoteExecutionStatus(ticket: Ticket, incoming: RemoteExecutionStatus): boolean {
  // #102 · B（PRD D3 b）：终态票不再接收迟到的执行状态（实时 execution.status 与 execution.snapshot 回放都走这里）。
  // 守卫按当前票态判定：票从 done 打回重开（迁回流程节点）后，新的状态能照常写入。
  if (isFinalStatus(ticket.status)) return false
  const status = normalizeRemoteExecutionStatus(incoming)
  if (!status) return false
  const current = ticket.remoteExecutionStatus
  if (current &&
    current.deviceId === status.deviceId &&
    current.kind === status.kind &&
    current.label === status.label &&
    current.detail === status.detail &&
    current.reasonCode === status.reasonCode &&
    current.deviceName === status.deviceName &&
    current.nodeId === status.nodeId &&
    current.round === status.round &&
    status.updatedAt <= current.updatedAt) {
    return false
  }
  if (current && status.updatedAt < current.updatedAt) return false
  ticket.remoteExecutionStatus = status
  return true
}

export function executionRecordsForRound(
  ticket: Pick<Ticket, 'executionRecords'>,
  nodeId?: string,
  round?: number,
): ExecutionRecord[] {
  return (ticket.executionRecords ?? []).filter((record) => (
    (!nodeId || record.nodeId === nodeId) &&
    (round === undefined || record.round === undefined || record.round === round)
  ))
}

export function latestExecutionLine(records: ExecutionRecord[]): string | undefined {
  const last = [...records].sort((left, right) => left.at - right.at).at(-1)
  if (!last) return undefined
  return last.text.split('\n').find((line) => line.trim())?.trim().slice(0, 180)
}
