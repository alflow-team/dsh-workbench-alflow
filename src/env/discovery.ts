// 本机设备发现：只产出候选，不直接登记。用户确认后由 DeviceRegistry.upsert 写入交付设备表。
import { defaultEmulatorPath } from './avd'
import type { DeviceInput } from './devices'
import { defaultSimctlPath } from './ios'
import {
  adbDevices,
  defaultAdbPath,
  defaultMumuTool,
  isRealAdbSerial,
  mumuInfo,
} from './mumu'
import type { EnvRuntime } from './runtime'

export type LocalDeviceCandidate = DeviceInput & {
  candidateId: string
  online: boolean
}

export interface LocalDeviceDiscoveryDiagnostic {
  source: 'adb' | 'emulator' | 'mumu' | 'ios'
  message: string
  path?: string
}

export interface LocalDeviceDiscoveryResult {
  candidates: LocalDeviceCandidate[]
  diagnostics: LocalDeviceDiscoveryDiagnostic[]
}

export interface DiscoverLocalDevicesOptions {
  preferredAdbPaths?: readonly string[]
}

function lines(value: string): string[] {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

function shortSerial(serial: string): string {
  return serial.length > 16 ? `${serial.slice(0, 8)}…${serial.slice(-4)}` : serial
}

function putCandidate(
  out: Map<string, LocalDeviceCandidate>,
  candidate: LocalDeviceCandidate,
): void {
  const existing = [...out.values()].find((item) => (
    item.kind === candidate.kind
    && (
      (!!item.udid && item.udid === candidate.udid)
      || (!!item.serial && item.serial === candidate.serial)
      || (candidate.kind === 'mumu' && item.instanceIndex !== undefined && item.instanceIndex === candidate.instanceIndex)
      || (candidate.kind === 'avd' && !!item.avdName && item.avdName === candidate.avdName)
    )
  ))
  if (existing) {
    out.set(existing.candidateId, {
      ...existing,
      ...candidate,
      label: candidate.label || existing.label,
      online: existing.online || candidate.online,
      candidateId: existing.candidateId,
    })
    return
  }
  out.set(candidate.candidateId, candidate)
}

async function androidModel(rt: EnvRuntime, adb: string, serial: string): Promise<string | undefined> {
  const result = await rt.exec(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], { timeoutMs: 5_000 })
  if (result.code !== 0) return undefined
  const model = lines(result.stdout)[0]
  return model && !/^unknown$/i.test(model) ? model : undefined
}

async function runningAvdName(rt: EnvRuntime, adb: string, serial: string): Promise<string | undefined> {
  const result = await rt.exec(adb, ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 5_000 })
  if (result.code !== 0) return undefined
  return lines(result.stdout).find((line) => line !== 'OK')
}

export async function discoverLocalDevicesDetailed(
  rt: EnvRuntime,
  options: DiscoverLocalDevicesOptions = {},
): Promise<LocalDeviceDiscoveryResult> {
  const found = new Map<string, LocalDeviceCandidate>()
  const diagnostics: LocalDeviceDiscoveryDiagnostic[] = []
  const adb = defaultAdbPath({ preferred: options.preferredAdbPaths })

  let connected: Awaited<ReturnType<typeof adbDevices>> = []
  try {
    connected = await adbDevices(rt, adb)
  } catch (error) {
    diagnostics.push({
      source: 'adb',
      path: adb,
      message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
    })
    // adb 未安装 / 不可用不阻塞 iOS、MuMu 等其他来源。
  }

  for (const device of connected) {
    if (isRealAdbSerial(device)) {
      const model = device.state === 'device' ? await androidModel(rt, adb, device.serial).catch(() => undefined) : undefined
      putCandidate(found, {
        candidateId: `real:${device.serial}`,
        kind: 'real',
        label: model || `Android 真机 ${shortSerial(device.serial)}`,
        serial: device.serial,
        shared: true,
        online: device.state === 'device',
      })
      continue
    }
    if (device.serial.startsWith('emulator-')) {
      const avdName = await runningAvdName(rt, adb, device.serial).catch(() => undefined)
      if (avdName) {
        putCandidate(found, {
          candidateId: `avd:${avdName}`,
          kind: 'avd',
          label: avdName,
          serial: device.serial,
          avdName,
          shared: true,
          online: device.state === 'device',
        })
      }
    }
  }

  try {
    const listed = await rt.exec(defaultEmulatorPath(), ['-list-avds'], { timeoutMs: 10_000 })
    if (listed.code === 0) {
      for (const name of lines(listed.stdout)) {
        putCandidate(found, {
          candidateId: `avd:${name}`,
          kind: 'avd',
          label: name,
          avdName: name,
          shared: true,
          online: false,
        })
      }
    }
  } catch {
    // 没装 Android Emulator 时忽略。
  }

  const mumuTool = defaultMumuTool()
  const mumuLimit = Math.max(0, Math.min(15, Number(process.env.ALFLOW_MUMU_DISCOVER_MAX_INDEX ?? 7) || 7))
  const mumuInfos = await Promise.all(
    Array.from({ length: mumuLimit + 1 }, (_, index) => mumuInfo(rt, mumuTool, index).catch(() => undefined)),
  )
  for (let index = 0; index <= mumuLimit; index += 1) {
    const info = mumuInfos[index]
    if (!info || /^(unknown|not[_ ]?found|missing|error)$/i.test(info.state)) continue
    const online = info.state === 'running'
    putCandidate(found, {
      candidateId: `mumu:${index}`,
      kind: 'mumu',
      label: info.name || `MuMu 实例 ${index}`,
      instanceIndex: index,
      ...(info.adbPort !== undefined ? { adbPort: info.adbPort } : {}),
      shared: true,
      online,
    })
  }

  try {
    const rtResult = await rt.exec(defaultSimctlPath(), ['simctl', 'list', 'devices', 'available', '-j'], { timeoutMs: 15_000 })
    if (rtResult.code === 0) {
      const parsed = JSON.parse(rtResult.stdout) as {
        devices?: Record<string, Array<{ udid?: unknown; name?: unknown; state?: unknown; isAvailable?: unknown }>>
      }
      for (const devices of Object.values(parsed.devices ?? {})) {
        if (!Array.isArray(devices)) continue
        for (const device of devices) {
          if (device.isAvailable === false || typeof device.udid !== 'string' || !device.udid) continue
          putCandidate(found, {
            candidateId: `ios-simulator:${device.udid}`,
            kind: 'ios-simulator',
            label: typeof device.name === 'string' && device.name.trim() ? device.name.trim() : `iOS 模拟器 ${device.udid.slice(0, 8)}`,
            udid: device.udid,
            shared: true,
            online: device.state === 'Booted',
          })
        }
      }
    }
  } catch {
    // 非 macOS 或未安装 Xcode 时忽略。
  }

  return {
    candidates: [...found.values()].sort((left, right) => (
    Number(right.online) - Number(left.online)
    || left.kind.localeCompare(right.kind)
    || (left.label ?? left.candidateId).localeCompare(right.label ?? right.candidateId)
    )),
    diagnostics,
  }
}

export async function discoverLocalDevices(
  rt: EnvRuntime,
  options: DiscoverLocalDevicesOptions = {},
): Promise<LocalDeviceCandidate[]> {
  return (await discoverLocalDevicesDetailed(rt, options)).candidates
}
