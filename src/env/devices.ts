// 设备注册表：真机 / MuMu / AVD / iOS 模拟器都登记在同一张表里。
// 连接（online）只表示设备当前可见，不代表被任务占用；占用关系仍然只看租约表。
// 系统不做自动发现：设备由 agent 调 alflow_register_device 显式登记一次，之后复用。
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export type DeviceKind = 'real' | 'mumu' | 'avd' | 'ios-simulator'

export interface DeviceRecord {
  id: string
  kind: DeviceKind
  label?: string
  /** real / mumu / avd 的 adb serial。 */
  serial?: string
  /** ios-simulator 的 UDID。 */
  udid?: string
  /** mumu 实例 index。 */
  instanceIndex?: number
  /** avd 名称。 */
  avdName?: string
  /** mumu / avd 的 adb 端口。 */
  adbPort?: number
  /** true/缺省 = 复用；false = 每票 clone / 只读实例。 */
  shared?: boolean
  packageName?: string
  /** Android APK（相对 worktree）。 */
  apk?: string
  /** iOS .app（相对 worktree）。 */
  appPath?: string
  /** iOS bundle id。 */
  bundleId?: string
  registeredAt: number
  lastSeenAt: number
  online: boolean
}

export type DeviceInput = Omit<DeviceRecord, 'id' | 'registeredAt' | 'lastSeenAt' | 'online'> & { id?: string }

/** 同一台本机设备的稳定身份匹配：不同系统提供的最强锚点不同。 */
export function sameDeviceIdentity(
  left: Pick<DeviceRecord, 'kind' | 'serial' | 'udid' | 'instanceIndex' | 'avdName'>,
  right: Pick<DeviceInput, 'kind' | 'serial' | 'udid' | 'instanceIndex' | 'avdName'>,
): boolean {
  if (left.kind !== right.kind) return false
  if (left.udid && right.udid) return left.udid === right.udid
  if (left.kind === 'mumu' && left.instanceIndex !== undefined && right.instanceIndex !== undefined) {
    return left.instanceIndex === right.instanceIndex
  }
  if (left.kind === 'avd' && left.avdName && right.avdName) return left.avdName === right.avdName
  if (left.serial && right.serial) return left.serial === right.serial
  return false
}

interface DeviceFile {
  devices?: unknown
}

const KINDS: DeviceKind[] = ['real', 'mumu', 'avd', 'ios-simulator']

function text(v: unknown, max = 200): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
}

function int(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined
}

function normalizeRecord(item: unknown): DeviceRecord | undefined {
  const d = item as Record<string, unknown>
  const serial = text(d?.serial, 120)
  // 兼容 1.19.x 的旧真机记录：只有 serial，没有 id/kind。
  const id = text(d?.id, 120) ?? (serial ? `legacy-${serial.replace(/[^A-Za-z0-9._-]/g, '_')}` : undefined)
  const kind = (text(d?.kind, 40) ?? 'real') as DeviceKind
  if (!id || !KINDS.includes(kind)) return undefined
  const record: DeviceRecord = {
    id,
    kind,
    ...(text(d.label, 120) ? { label: text(d.label, 120) } : {}),
    ...(serial ? { serial } : {}),
    ...(text(d.udid, 120) ? { udid: text(d.udid, 120) } : {}),
    ...(int(d.instanceIndex) !== undefined ? { instanceIndex: int(d.instanceIndex) } : {}),
    ...(text(d.avdName, 120) ? { avdName: text(d.avdName, 120) } : {}),
    ...(int(d.adbPort) !== undefined ? { adbPort: int(d.adbPort) } : {}),
    ...(typeof d.shared === 'boolean' ? { shared: d.shared } : {}),
    ...(text(d.packageName, 200) ? { packageName: text(d.packageName, 200) } : {}),
    ...(text(d.apk, 400) ? { apk: text(d.apk, 400) } : {}),
    ...(text(d.appPath, 400) ? { appPath: text(d.appPath, 400) } : {}),
    ...(text(d.bundleId, 200) ? { bundleId: text(d.bundleId, 200) } : {}),
    registeredAt: typeof d.registeredAt === 'number' && Number.isFinite(d.registeredAt) ? d.registeredAt : Date.now(),
    lastSeenAt: typeof d.lastSeenAt === 'number' && Number.isFinite(d.lastSeenAt) ? d.lastSeenAt : 0,
    // 在线状态是运行期事实，重启后以第一次扫描为准。
    online: false,
  }
  return record
}

export class DeviceRegistry {
  private readonly devices = new Map<string, DeviceRecord>()
  private loaded = false

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.file, 'utf8')
      const doc = JSON.parse(raw) as DeviceFile
      if (!Array.isArray(doc.devices)) return
      const seenSerial = new Set<string>()
      for (const item of doc.devices) {
        const record = normalizeRecord(item)
        if (!record) continue
        // 旧版本把 AVD 的 emulator-<port> 当成真机自动登记过；加载时丢掉，AVD 以 avd-main 这类手动记录为准。
        if (record.kind === 'real' && record.serial?.startsWith('emulator-')) continue
        // 旧版本可能按 serial 重复登记过；同一 serial 只保留第一条。
        if (record.serial) {
          if (seenSerial.has(record.serial)) continue
          seenSerial.add(record.serial)
        }
        this.devices.set(record.id, record)
      }
    } catch {
      // 文件不存在或损坏：从空注册表开始，下次写入会重建。
    }
  }

  list(): DeviceRecord[] {
    return [...this.devices.values()].sort((a, b) => a.registeredAt - b.registeredAt)
  }

  get(id: string): DeviceRecord | undefined {
    return this.devices.get(id)
  }

  /** 按 id 或 serial 找；模板里两种写法都允许。 */
  find(idOrSerial?: string): DeviceRecord | undefined {
    if (!idOrSerial) return undefined
    return this.devices.get(idOrSerial) ?? this.list().find((d) => d.serial === idOrSerial)
  }

  isOnline(serial?: string): boolean {
    if (serial) return this.list().find((d) => d.serial === serial)?.online === true
    return this.list().some((d) => d.online)
  }

  /** 只更新已确认登记设备的在线状态，不把新检测到的设备静默加入交付列表。 */
  async syncPresence(observed: Array<DeviceInput & { online?: boolean }>, now: number): Promise<{ changed: boolean }> {
    await this.load()
    let changed = false
    for (const record of this.devices.values()) {
      const hit = observed.find((item) => sameDeviceIdentity(record, item))
      const online = hit?.online ?? false
      if (record.online !== online) {
        record.online = online
        changed = true
      }
      if (online && record.lastSeenAt !== now) {
        record.lastSeenAt = now
        changed = true
      }
    }
    if (changed) await this.save()
    return { changed }
  }

  async upsert(input: DeviceInput, now: number): Promise<DeviceRecord> {
    await this.load()
    const existing = this.list().find((record) => sameDeviceIdentity(record, input))
    const id = input.id?.trim() || existing?.id || randomUUID()
    const prev = this.devices.get(id)
    const label = input.label ?? prev?.label
    const serial = input.serial ?? prev?.serial
    const udid = input.udid ?? prev?.udid
    const instanceIndex = input.instanceIndex ?? prev?.instanceIndex
    const avdName = input.avdName ?? prev?.avdName
    const adbPort = input.adbPort ?? prev?.adbPort
    const shared = input.shared ?? prev?.shared
    const packageName = input.packageName ?? prev?.packageName
    const apk = input.apk ?? prev?.apk
    const appPath = input.appPath ?? prev?.appPath
    const bundleId = input.bundleId ?? prev?.bundleId
    const record: DeviceRecord = {
      id,
      kind: input.kind,
      ...(label !== undefined ? { label } : {}),
      ...(serial !== undefined ? { serial } : {}),
      ...(udid !== undefined ? { udid } : {}),
      ...(instanceIndex !== undefined ? { instanceIndex } : {}),
      ...(avdName !== undefined ? { avdName } : {}),
      ...(adbPort !== undefined ? { adbPort } : {}),
      ...(shared !== undefined ? { shared } : {}),
      ...(packageName !== undefined ? { packageName } : {}),
      ...(apk !== undefined ? { apk } : {}),
      ...(appPath !== undefined ? { appPath } : {}),
      ...(bundleId !== undefined ? { bundleId } : {}),
      registeredAt: prev?.registeredAt ?? now,
      lastSeenAt: prev?.lastSeenAt ?? 0,
      online: prev?.online ?? false,
    }
    this.devices.set(id, record)
    await this.save()
    return record
  }

  async remove(id: string): Promise<boolean> {
    await this.load()
    const ok = this.devices.delete(id)
    if (ok) await this.save()
    return ok
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(this.file, JSON.stringify({ devices: this.list() }, null, 2), 'utf8')
  }
}
