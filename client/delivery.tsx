// 交付与部署：项目级配置（项目类型 / 部署目标 / 构建）+ 任务级交付状态条。
// 配置只放非敏感信息；authSecret 只是 secret 的引用名，值在 Secrets 里。
import { useCallback, useEffect, useRef, useState } from 'react'
import { command, executionDeviceLabel, fetchState, type DeliverableKind, type DeliveryTarget, type DeliveryTargetState, type Project, type ProjectDeliveryConfig, type Ticket } from './api'
import { childDeliveryLabel } from '../src/domain/subtask'
import { projectTypeOf } from '../src/domain/delivery'
import type { DeviceRecord } from '../src/env/devices'

const btn: React.CSSProperties = { padding: '3px 8px', fontSize: 12, whiteSpace: 'nowrap', cursor: 'pointer' }
const ghostBtn: React.CSSProperties = { ...btn, background: 'transparent', border: '1px solid var(--af-border)' }
const primaryBtn: React.CSSProperties = { ...btn, background: '#4f6ef7', color: '#fff', border: '1px solid #4f6ef7', fontWeight: 600 }
const dangerBtn: React.CSSProperties = { ...btn, background: 'transparent', border: '1px solid transparent', color: 'var(--af-danger)' }
const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }
const inputStyle: React.CSSProperties = {
  width: '100%',
  minWidth: 0,
  fontSize: 12,
  lineHeight: '18px',
  padding: '4px 7px',
  borderRadius: 6,
  boxSizing: 'border-box',
}
const labelStyle: React.CSSProperties = { display: 'block', fontSize: 10, opacity: 0.62, marginBottom: 2 }

const TARGET_KIND_LABEL: Record<DeliveryTarget['kind'], string> = { web: 'Web', android: 'Android', ios: 'iOS', backend: '后端', other: '其他' }
const DEVICE_KIND_LABEL: Record<DeviceRecord['kind'], string> = { real: '真机', mumu: 'MuMu', avd: 'AVD', 'ios-simulator': 'iOS 模拟器' }
const cleanLabel = (label: string) => label.replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim()
const TARGET_KIND_OPTIONS = Object.keys(TARGET_KIND_LABEL) as DeliveryTarget['kind'][]
const DELIVERY_STATUS_LABEL: Record<DeliveryTargetState['status'], string> = { verified: '已验证', unverified: '未验证', failed: '失败' }

/** Delivery verification is meaningful as soon as the ticket has code or checked targets, regardless of workflow naming. */
export function shouldShowDeliveryTargets(
  ticket: Pick<Ticket, 'mergedAt' | 'deployedAt' | 'delivery'>,
): boolean {
  return !!ticket.delivery?.code?.commit
    || !!ticket.mergedAt
    || !!ticket.deployedAt
    || Object.keys(ticket.delivery?.targets ?? {}).length > 0
}

/** Keep the device type visible when an auto-registered phone has no stored label. */
export function deviceDeliveryLabel(device: DeviceRecord): string {
  if (device.label) return device.label
  const identity = device.kind === 'ios-simulator'
    ? device.udid
    : device.serial || device.avdName || device.id
  return identity ? `${DEVICE_KIND_LABEL[device.kind]} · ${identity}` : DEVICE_KIND_LABEL[device.kind]
}

function deviceTransportId(device: DeviceRecord): string | undefined {
  if (device.udid) return device.udid
  if (device.serial) return device.serial
  if (device.kind === 'mumu') {
    const port = device.adbPort ?? (device.instanceIndex !== undefined ? 16384 + 32 * device.instanceIndex : undefined)
    return port !== undefined ? `127.0.0.1:${port}` : undefined
  }
  if (device.kind === 'avd') return `emulator-${device.adbPort ?? 5554}`
  return undefined
}

export function localDeliveryDeviceItems(
  devices: DeviceRecord[],
  config?: ProjectDeliveryConfig,
) {
  const androidPackage = config?.targets.find((target) => target.kind === 'android')?.packageName
  const iosBundle = config?.targets.find((target) => target.kind === 'ios')?.packageName
  // 已确认的本机设备全部显示，不再因为缺包名/路径而从交付区消失。
  return devices.map((device) => ({
    id: `device:${device.id}`,
    kind: (device.kind === 'ios-simulator' ? 'ios' : 'android') as DeliveryTarget['kind'],
    label: deviceDeliveryLabel(device),
    device,
    online: device.online,
    configured: device.kind === 'ios-simulator'
      ? !!(device.bundleId || iosBundle)
      : !!(device.packageName || androidPackage),
  }))
}

interface TargetDraft {
  id: string
  kind: DeliveryTarget['kind']
  label: string
  url: string
  healthPath: string
  versionPath: string
  deployCommand: string
  deviceSerial: string
  installCommand: string
  versionCommand: string
  packageName: string
  authSecret: string
  environment: '' | 'staging' | 'production'
  releaseMode: '' | 'immediate' | 'internal' | 'store' | 'manual'
  buildProfile: string
  channel: string
  publishCommand: string
  rollbackCommand: string
}

interface ConfigDraft {
  buildCommand: string
  buildArtifact: string
  buildVersionCommand: string
  buildManifest: string
  buildEnv: string
  buildProfiles: string
  targets: TargetDraft[]
}

interface DeviceDraft {
  id?: string
  kind: DeviceRecord['kind']
  label: string
  serial: string
  instanceIndex: string
  avdName: string
  udid: string
  shared: boolean
  packageName: string
  apk: string
  appPath: string
  bundleId: string
}

interface DetectedDevice {
  candidateId: string
  kind: DeviceRecord['kind']
  label?: string
  serial?: string
  udid?: string
  instanceIndex?: number
  avdName?: string
  adbPort?: number
  shared?: boolean
  packageName?: string
  apk?: string
  appPath?: string
  bundleId?: string
  online: boolean
  registeredDeviceId?: string
}

interface DeviceDiscoveryDiagnostic {
  source: 'adb' | 'emulator' | 'mumu' | 'ios'
  message: string
  path?: string
}

const emptyDevice = (): DeviceDraft => ({
  kind: 'mumu',
  label: '',
  serial: '',
  instanceIndex: '',
  avdName: '',
  udid: '',
  shared: true,
  packageName: '',
  apk: '',
  appPath: '',
  bundleId: '',
})

const deviceFromRecord = (d: DeviceRecord): DeviceDraft => ({
  id: d.id,
  kind: d.kind,
  label: d.label ?? '',
  serial: d.serial ?? '',
  instanceIndex: d.instanceIndex === undefined ? '' : String(d.instanceIndex),
  avdName: d.avdName ?? '',
  udid: d.udid ?? '',
  shared: d.shared !== false,
  packageName: d.packageName ?? '',
  apk: d.apk ?? '',
  appPath: d.appPath ?? '',
  bundleId: d.bundleId ?? '',
})

const emptyTarget = (kind: DeliveryTarget['kind'] = 'web'): TargetDraft => ({
  id: `target-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  kind,
  label: '',
  url: '',
  healthPath: '',
  versionPath: '',
  deployCommand: '',
  deviceSerial: '',
  installCommand: '',
  versionCommand: '',
  packageName: '',
  authSecret: '',
  environment: '',
  releaseMode: '',
  buildProfile: '',
  channel: '',
  publishCommand: '',
  rollbackCommand: '',
})

export function draftFromDelivery(config?: ProjectDeliveryConfig): ConfigDraft {
  return {
    buildCommand: config?.build?.command ?? '',
    buildArtifact: config?.build?.artifact ?? '',
    buildVersionCommand: config?.build?.versionCommand ?? '',
    buildManifest: config?.build?.manifestPath ?? '',
    buildEnv: JSON.stringify(config?.build?.env ?? {}, null, 2),
    buildProfiles: JSON.stringify(config?.buildProfiles ?? {}, null, 2),
    targets: (config?.targets ?? []).map((t) => ({
      id: t.id,
      kind: t.kind,
      label: t.label ?? '',
      url: t.url ?? '',
      healthPath: t.healthPath ?? '',
      versionPath: t.versionPath ?? '',
      deployCommand: t.deployCommand ?? '',
      deviceSerial: t.deviceSerial ?? '',
      installCommand: t.installCommand ?? '',
      versionCommand: t.versionCommand ?? '',
      packageName: t.packageName ?? '',
      authSecret: t.authSecret ?? '',
      environment: t.environment ?? '',
      releaseMode: t.releaseMode ?? '',
      buildProfile: t.buildProfile ?? '',
      channel: t.channel ?? '',
      publishCommand: t.publishCommand ?? '',
      rollbackCommand: t.rollbackCommand ?? '',
    })),
  }
}

export function deliveryFromDraft(draft: ConfigDraft): ProjectDeliveryConfig {
  const targets: DeliveryTarget[] = []
  for (const t of draft.targets) {
    const target: DeliveryTarget = { id: t.id.trim() || emptyTarget(t.kind).id, kind: t.kind }
    if (t.label.trim()) target.label = t.label.trim()
    if (t.url.trim()) target.url = t.url.trim()
    if (t.healthPath.trim()) target.healthPath = t.healthPath.trim()
    if (t.versionPath.trim()) target.versionPath = t.versionPath.trim()
    if (t.deployCommand.trim()) target.deployCommand = t.deployCommand.trim()
    if (t.deviceSerial.trim()) target.deviceSerial = t.deviceSerial.trim()
    if (t.installCommand.trim()) target.installCommand = t.installCommand.trim()
    if (t.versionCommand.trim()) target.versionCommand = t.versionCommand.trim()
    if (t.packageName.trim()) target.packageName = t.packageName.trim()
    if (t.authSecret.trim()) target.authSecret = t.authSecret.trim()
    if (t.environment) target.environment = t.environment
    if (t.releaseMode) target.releaseMode = t.releaseMode
    if (t.buildProfile.trim()) target.buildProfile = t.buildProfile.trim()
    if (t.channel.trim()) target.channel = t.channel.trim()
    if (t.publishCommand.trim()) target.publishCommand = t.publishCommand.trim()
    if (t.rollbackCommand.trim()) target.rollbackCommand = t.rollbackCommand.trim()
    targets.push(target)
  }
  const deliverables = [...new Set(draft.targets.map((target) => target.kind as DeliverableKind))]
  let buildEnv: Record<string, string> | undefined
  if (draft.buildEnv.trim()) {
    try {
      const parsed = JSON.parse(draft.buildEnv) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === 'string')
        if (entries.length) buildEnv = Object.fromEntries(entries) as Record<string, string>
      }
    } catch {
      // 非法 JSON 由 save() 统一提示；这里先不写入配置。
    }
  }
  let buildProfiles: ProjectDeliveryConfig['buildProfiles']
  if (draft.buildProfiles.trim()) {
    try {
      const parsed = JSON.parse(draft.buildProfiles) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) buildProfiles = parsed as ProjectDeliveryConfig['buildProfiles']
    } catch {
      // 非法 JSON 由 save() 统一提示。
    }
  }
  return {
    projectType: projectTypeOf(deliverables),
    deliverables,
    targets,
    ...(draft.buildCommand.trim() || draft.buildArtifact.trim() || draft.buildVersionCommand.trim() || draft.buildManifest.trim() || buildEnv
      ? {
          build: {
            ...(draft.buildCommand.trim() ? { command: draft.buildCommand.trim() } : {}),
            ...(draft.buildArtifact.trim() ? { artifact: draft.buildArtifact.trim() } : {}),
            ...(draft.buildVersionCommand.trim() ? { versionCommand: draft.buildVersionCommand.trim() } : {}),
            ...(draft.buildManifest.trim() ? { manifestPath: draft.buildManifest.trim() } : {}),
            ...(buildEnv ? { env: buildEnv } : {}),
          },
        }
      : {}),
    ...(buildProfiles && Object.keys(buildProfiles).length ? { buildProfiles } : {}),
  }
}

function Field(props: { label: string; children: React.ReactNode; span?: boolean; style?: React.CSSProperties }) {
  return (
    <label
      style={{
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
        ...(props.span ? { flexBasis: '100%' } : { flex: '1 1 160px' }),
        ...props.style,
      }}
    >
      <span style={labelStyle}>{props.label}</span>
      {props.children}
    </label>
  )
}

function Group(props: { title: string; hint?: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ minWidth: 0, border: '1px solid var(--af-border-soft)', borderRadius: 8, padding: '10px 12px', background: 'var(--af-surface)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>{props.title}</span>
        {props.hint && <span style={{ fontSize: 10, opacity: 0.55 }}>{props.hint}</span>}
        {props.right && <span style={{ marginLeft: 'auto' }}>{props.right}</span>}
      </div>
      <div style={{ marginTop: 8 }}>{props.children}</div>
    </div>
  )
}

export function DeliveryConfigPanel(props: {
  projectId: string
  config?: ProjectDeliveryConfig
  onChanged: () => Promise<void>
  onError: (msg: string) => void
}) {
  const { projectId, config, onChanged, onError } = props
  const [draft, setDraft] = useState<ConfigDraft>(() => draftFromDelivery(config))
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const configKey = config ? JSON.stringify(config) : ''

  useEffect(() => {
    setDraft(draftFromDelivery(config))
    setNote('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, configKey])

  const patch = (value: Partial<ConfigDraft>) => setDraft((d) => ({ ...d, ...value }))
  const patchTarget = (index: number, value: Partial<TargetDraft>) =>
    setDraft((d) => ({ ...d, targets: d.targets.map((t, i) => (i === index ? { ...t, ...value } : t)) }))
  const addTarget = () => setDraft((d) => ({ ...d, targets: [...d.targets, emptyTarget(d.targets.at(-1)?.kind ?? 'web')] }))
  const removeTarget = (index: number) => setDraft((d) => ({ ...d, targets: d.targets.filter((_, i) => i !== index) }))
  const targetKindOptions = (current: DeliveryTarget['kind']): DeliveryTarget['kind'][] =>
    TARGET_KIND_OPTIONS.includes(current) ? TARGET_KIND_OPTIONS : [current, ...TARGET_KIND_OPTIONS]
  const [devices, setDevices] = useState<DeviceRecord[]>([])
  const [detectedDevices, setDetectedDevices] = useState<DetectedDevice[]>([])
  const [discoveryDiagnostics, setDiscoveryDiagnostics] = useState<DeviceDiscoveryDiagnostic[]>([])
  const [discovering, setDiscovering] = useState(false)
  const [deviceDraft, setDeviceDraft] = useState<DeviceDraft | null>(null)
  const loadDevices = async () => {
    setDiscovering(true)
    const r = await command<{ devices: DeviceRecord[]; candidates: DetectedDevice[]; diagnostics?: DeviceDiscoveryDiagnostic[] }>({
      op: 'device.discover',
      input: { projectId },
    })
    setDiscovering(false)
    if (r.ok && r.result) {
      setDevices(r.result.devices ?? [])
      setDetectedDevices((r.result.candidates ?? []).filter((candidate) => !candidate.registeredDeviceId))
      setDiscoveryDiagnostics(r.result.diagnostics ?? [])
    }
  }
  useEffect(() => {
    void loadDevices()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])
  const saveDevice = async () => {
    if (!deviceDraft) return
    setBusy(true)
    const r = await command<DeviceRecord>({
      op: 'device.register',
      input: {
        ...(deviceDraft.id ? { id: deviceDraft.id } : {}),
        kind: deviceDraft.kind,
        ...(deviceDraft.label.trim() ? { label: deviceDraft.label.trim() } : {}),
        ...(deviceDraft.serial.trim() ? { serial: deviceDraft.serial.trim() } : {}),
        ...(deviceDraft.instanceIndex.trim() && Number.isSafeInteger(Number(deviceDraft.instanceIndex))
          ? { instanceIndex: Number(deviceDraft.instanceIndex) }
          : {}),
        ...(deviceDraft.avdName.trim() ? { avdName: deviceDraft.avdName.trim() } : {}),
        ...(deviceDraft.udid.trim() ? { udid: deviceDraft.udid.trim() } : {}),
        shared: deviceDraft.shared,
        ...(deviceDraft.packageName.trim() ? { packageName: deviceDraft.packageName.trim() } : {}),
        ...(deviceDraft.apk.trim() ? { apk: deviceDraft.apk.trim() } : {}),
        ...(deviceDraft.appPath.trim() ? { appPath: deviceDraft.appPath.trim() } : {}),
        ...(deviceDraft.bundleId.trim() ? { bundleId: deviceDraft.bundleId.trim() } : {}),
      },
    })
    setBusy(false)
    if (!r.ok) return onError(r.error?.message ?? '保存设备失败')
    setDeviceDraft(null)
    await loadDevices()
    await onChanged()
  }
  const addDetectedDevice = async (candidate: DetectedDevice) => {
    setBusy(true)
    const r = await command({
      op: 'device.register',
      input: {
        kind: candidate.kind,
        ...(candidate.label ? { label: candidate.label } : {}),
        ...(candidate.serial ? { serial: candidate.serial } : {}),
        ...(candidate.udid ? { udid: candidate.udid } : {}),
        ...(candidate.instanceIndex !== undefined ? { instanceIndex: candidate.instanceIndex } : {}),
        ...(candidate.avdName ? { avdName: candidate.avdName } : {}),
        ...(candidate.adbPort !== undefined ? { adbPort: candidate.adbPort } : {}),
        ...(candidate.shared !== undefined ? { shared: candidate.shared } : {}),
      },
    })
    setBusy(false)
    if (!r.ok) return onError(r.error?.message ?? '添加设备失败')
    await loadDevices()
    await onChanged()
  }
  const removeDevice = async (id: string) => {
    const r = await command<{ removed: boolean }>({ op: 'device.remove', input: { id } })
    if (!r.ok) return onError(r.error?.message ?? '删除设备失败')
    await loadDevices()
    await onChanged()
  }

  const save = async () => {
    if (draft.buildEnv.trim()) {
      try {
        const parsed = JSON.parse(draft.buildEnv) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid')
      } catch {
        return onError('构建环境变量必须是 JSON 对象。')
      }
    }
    if (draft.buildProfiles.trim()) {
      try {
        const parsed = JSON.parse(draft.buildProfiles) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid')
      } catch {
        return onError('多环境构建配置 buildProfiles 必须是 JSON 对象。')
      }
    }
    setBusy(true)
    const r = await command<Project>({ op: 'project.setDelivery', input: { projectId, config: deliveryFromDraft(draft) } })
    setBusy(false)
    if (!r.ok) return onError(r.error?.message ?? '保存交付配置失败')
    setNote('交付配置已保存。')
    await onChanged()
  }

  return (
    <div style={{ minWidth: 0, width: '100%' }} data-testid="delivery-config-panel">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>交付与部署</span>
        <span style={{ fontSize: 10, padding: '1px 7px', borderRadius: 999, border: '1px solid var(--af-border)', color: 'var(--af-text-2)' }}>
          {[...new Set(draft.targets.map((target) => target.kind))].map((kind) => TARGET_KIND_LABEL[kind]).join(' / ') || '未添加目标'}
        </span>
        <span style={{ flex: 1 }} />
        <button type="button" style={primaryBtn} disabled={busy} onClick={() => void save()}>
          保存部署配置
        </button>
      </div>
      {note && <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>{note}</div>}

      <div style={{ marginTop: 8 }}>
        <Group
          title="设备"
          hint="自动检测真机、MuMu、AVD 和 iOS 模拟器；选中后加入交付设备"
          right={
            <span style={{ display: 'inline-flex', gap: 6 }}>
              <button type="button" style={ghostBtn} disabled={discovering} onClick={() => void loadDevices()}>
                {discovering ? '检测中…' : '重新检测'}
              </button>
              <button type="button" style={ghostBtn} onClick={() => setDeviceDraft(emptyDevice())}>
                手动添加
              </button>
            </span>
          }
        >
          {detectedDevices.length > 0 && (
            <div style={{ display: 'grid', gap: 5, padding: 8, marginBottom: 8, borderRadius: 7, background: 'var(--af-accent-soft)' }}>
              <span style={{ fontSize: 11, fontWeight: 600 }}>检测到 {detectedDevices.length} 台尚未登记的设备</span>
              {detectedDevices.map((device) => (
                <div key={device.candidateId} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
                  <span style={{ fontWeight: 600 }}>{device.label || DEVICE_KIND_LABEL[device.kind]}</span>
                  <span style={{ fontSize: 10, opacity: 0.6 }}>{DEVICE_KIND_LABEL[device.kind]} · {device.online ? '在线' : '已安装，未运行'}</span>
                  <span style={{ flex: 1 }} />
                  <button type="button" style={primaryBtn} disabled={busy} onClick={() => void addDetectedDevice(device)}>
                    添加为交付设备
                  </button>
                </div>
              ))}
            </div>
          )}
          {discoveryDiagnostics.some((item) => item.source === 'adb') && (
            <div style={{ marginBottom: 8, padding: '7px 8px', borderRadius: 7, background: 'var(--af-warn-soft)', fontSize: 11, lineHeight: 1.5 }}>
              Android 真机检测不可用：{discoveryDiagnostics.find((item) => item.source === 'adb')?.message}
            </div>
          )}
          {devices.length === 0 && <div style={{ fontSize: 11, opacity: 0.5 }}>还没有设备</div>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {devices.map((d) => (
              <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', borderBottom: '1px solid var(--af-border-soft)', paddingBottom: 4 }}>
                <span style={{ minWidth: 100, fontWeight: 600 }} title={d.label}>
                  {cleanLabel(d.label || d.serial || d.udid || d.avdName || d.id)}
                </span>
                <span style={{ fontSize: 10, opacity: 0.55 }}>{DEVICE_KIND_LABEL[d.kind]}</span>
                <span style={{ fontSize: 10, color: d.online ? 'var(--af-ok)' : 'var(--af-text-2)' }}>{d.online ? '在线' : '离线'}</span>
                <span style={{ ...mono, fontSize: 11, opacity: 0.6 }}>
                  {d.serial || d.udid || d.avdName || (d.instanceIndex !== undefined ? `实例 ${d.instanceIndex}` : '')}
                </span>
                <span style={{ flex: 1 }} />
                <button type="button" style={ghostBtn} onClick={() => setDeviceDraft(deviceFromRecord(d))}>
                  编辑
                </button>
                <button type="button" style={dangerBtn} onClick={() => void removeDevice(d.id)}>
                  删除
                </button>
              </div>
            ))}
          </div>
          {deviceDraft && (
            <div style={{ border: '1px solid var(--af-border-soft)', borderRadius: 6, padding: 8, marginTop: 8 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <Field label="类型">
                  <select value={deviceDraft.kind} onChange={(e) => setDeviceDraft({ ...deviceDraft, kind: e.target.value as DeviceDraft['kind'] })} style={inputStyle}>
                    {(Object.keys(DEVICE_KIND_LABEL) as DeviceDraft['kind'][]).map((kind) => (
                      <option key={kind} value={kind}>
                        {DEVICE_KIND_LABEL[kind]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="名称">
                  <input value={deviceDraft.label} onChange={(e) => setDeviceDraft({ ...deviceDraft, label: e.target.value })} style={inputStyle} placeholder="MuMu 主实例 / AVD Pixel 6" />
                </Field>
                {deviceDraft.kind === 'mumu' && (
                  <Field label="实例 index">
                    <input value={deviceDraft.instanceIndex} onChange={(e) => setDeviceDraft({ ...deviceDraft, instanceIndex: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="0" />
                  </Field>
                )}
                {deviceDraft.kind === 'avd' && (
                  <Field label="AVD 名称">
                    <input value={deviceDraft.avdName} onChange={(e) => setDeviceDraft({ ...deviceDraft, avdName: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="alflow-avd" />
                  </Field>
                )}
                {deviceDraft.kind === 'real' && (
                  <Field label="serial">
                    <input value={deviceDraft.serial} onChange={(e) => setDeviceDraft({ ...deviceDraft, serial: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="FEC..." />
                  </Field>
                )}
                {deviceDraft.kind === 'ios-simulator' && (
                  <Field label="UDID">
                    <input value={deviceDraft.udid} onChange={(e) => setDeviceDraft({ ...deviceDraft, udid: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="xcrun simctl list devices" />
                  </Field>
                )}
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }} title="共享=复用已注册实例；关闭=每票隔离">
                  <input type="checkbox" checked={deviceDraft.shared} onChange={(e) => setDeviceDraft({ ...deviceDraft, shared: e.target.checked })} />
                  共享
                </label>
                {deviceDraft.kind !== 'ios-simulator' && (
                  <>
                    <Field label="包名">
                      <input value={deviceDraft.packageName} onChange={(e) => setDeviceDraft({ ...deviceDraft, packageName: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="com.example.app" />
                    </Field>
                    <Field label="APK 路径">
                      <input value={deviceDraft.apk} onChange={(e) => setDeviceDraft({ ...deviceDraft, apk: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="android/app/build/outputs/apk/debug/app-debug.apk" />
                    </Field>
                  </>
                )}
                {deviceDraft.kind === 'ios-simulator' && (
                  <>
                    <Field label=".app 路径">
                      <input value={deviceDraft.appPath} onChange={(e) => setDeviceDraft({ ...deviceDraft, appPath: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="ios/build/.../App.app" />
                    </Field>
                    <Field label="Bundle ID">
                      <input value={deviceDraft.bundleId} onChange={(e) => setDeviceDraft({ ...deviceDraft, bundleId: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="com.example.app" />
                    </Field>
                  </>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 6 }}>
                <button type="button" style={ghostBtn} onClick={() => setDeviceDraft(null)}>
                  取消
                </button>
                <button type="button" style={primaryBtn} disabled={busy} onClick={() => void saveDevice()}>
                  保存设备
                </button>
              </div>
            </div>
          )}
        </Group>
      </div>

      <div style={{ marginTop: 8 }}>
        <Group title="构建配置" hint="交付物由部署目标自动推导；构建清单需记录提交号和版本名，设备只报版本号时用它反查对应提交">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <Field label="构建命令">
              <input value={draft.buildCommand} onChange={(e) => patch({ buildCommand: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="./gradlew assembleDebug" />
            </Field>
            <Field label="产物路径">
              <input value={draft.buildArtifact} onChange={(e) => patch({ buildArtifact: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="app/build/outputs/apk/debug/app-debug.apk" />
            </Field>
            <Field label="版本命令">
              <input value={draft.buildVersionCommand} onChange={(e) => patch({ buildVersionCommand: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="./gradlew printVersionName" />
            </Field>
            <Field label="构建清单路径" span>
              <input value={draft.buildManifest} onChange={(e) => patch({ buildManifest: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="build/alflow-build-manifest.json" />
            </Field>
            <Field label="构建环境变量（JSON）" span>
              <textarea
                value={draft.buildEnv}
                onChange={(e) => patch({ buildEnv: e.target.value })}
                rows={3}
                spellCheck={false}
                style={{ ...inputStyle, ...mono, resize: 'vertical' }}
                placeholder='{"API_BASE":"https://api.example.test","WEB_BASE":"https://web.example.test"}'
              />
            </Field>
            <Field label="多环境构建配置 buildProfiles（JSON）" span>
              <textarea
                value={draft.buildProfiles}
                onChange={(e) => patch({ buildProfiles: e.target.value })}
                rows={4}
                spellCheck={false}
                style={{ ...inputStyle, ...mono, resize: 'vertical' }}
                placeholder='{"android-staging":{"command":"...","artifact":"..."},"android-release":{"command":"...","artifact":"...apk或aab","manifestPath":"..."}}'
              />
            </Field>
          </div>
        </Group>
      </div>

      <Group
        title="部署目标"
        hint="Web / 后端填 URL、健康检查和版本接口；App 填设备 serial、安装和版本读取命令"
        right={
          <button type="button" style={ghostBtn} onClick={addTarget}>
            + 添加目标
          </button>
        }
      >
        <div style={{ marginTop: 8 }}>
          {draft.targets.length === 0 && <div style={{ fontSize: 11, opacity: 0.5 }}>还没有部署目标；添加后任务详情会显示对应的交付状态。</div>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {draft.targets.map((target, index) => (
              <div
                key={target.id}
                style={{ border: '1px solid var(--af-border-soft)', borderRadius: 6, padding: 8, display: 'flex', flexWrap: 'wrap', gap: 8 }}
              >
                <Field label="目标类型（单个目标）">
                  <select value={target.kind} onChange={(e) => patchTarget(index, { kind: e.target.value as DeliveryTarget['kind'] })} style={inputStyle}>
                    {targetKindOptions(target.kind).map((kind) => (
                      <option key={kind} value={kind}>
                        {TARGET_KIND_LABEL[kind]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="显示名称">
                  <input value={target.label} onChange={(e) => patchTarget(index, { label: e.target.value })} style={inputStyle} placeholder="预上线 / 生产 / 真机 / 模拟器" />
                </Field>
                <Field label="环境">
                  <select
                    value={target.environment}
                    onChange={(e) => patchTarget(index, { environment: e.target.value as TargetDraft['environment'] })}
                    style={inputStyle}
                  >
                    <option value="">未分类（不参与正式发布）</option>
                    <option value="staging">staging 测试服务器 / 测试设备</option>
                    <option value="production">production 正式发布目标</option>
                  </select>
                </Field>
                {target.kind === 'android' || target.kind === 'ios' ? (
                  <>
                    <Field label="设备 serial / 实例">
                      <input value={target.deviceSerial} onChange={(e) => patchTarget(index, { deviceSerial: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="127.0.0.1:16384" />
                    </Field>
                    <Field label="包名">
                      <input value={target.packageName} onChange={(e) => patchTarget(index, { packageName: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="com.example.app" />
                    </Field>
                    <Field label="安装命令" span>
                      <input value={target.installCommand} onChange={(e) => patchTarget(index, { installCommand: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="adb -s ${DEVICE_SERIAL} install -r app-debug.apk" />
                    </Field>
                    <Field label="版本读取命令" span>
                      <input value={target.versionCommand} onChange={(e) => patchTarget(index, { versionCommand: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="adb -s ${DEVICE_SERIAL} shell dumpsys package com.example.app | grep versionName" />
                    </Field>
                    <Field label="正式发布模式">
                      <select
                        value={target.releaseMode}
                        onChange={(e) => patchTarget(index, { releaseMode: e.target.value as TargetDraft['releaseMode'] })}
                        style={inputStyle}
                      >
                        <option value="">默认</option>
                        <option value="internal">内部测试分发</option>
                        <option value="store">应用商店</option>
                        <option value="manual">人工外部发布</option>
                      </select>
                    </Field>
                    <Field label="正式构建 profile">
                      <input value={target.buildProfile} onChange={(e) => patchTarget(index, { buildProfile: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="android-release" />
                    </Field>
                    <Field label="发布渠道">
                      <input value={target.channel} onChange={(e) => patchTarget(index, { channel: e.target.value })} style={inputStyle} placeholder="内部测试 / Google Play" />
                    </Field>
                    <Field label="App 发布命令（仅 host）" span>
                      <input value={target.publishCommand} onChange={(e) => patchTarget(index, { publishCommand: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="留空=外部上传后由用户确认 live" />
                    </Field>
                  </>
                ) : (
                  <>
                    <Field label="地址" span>
                      <input value={target.url} onChange={(e) => patchTarget(index, { url: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="https://staging.example.com" />
                    </Field>
                    <Field label="健康检查路径">
                      <input value={target.healthPath} onChange={(e) => patchTarget(index, { healthPath: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="/api/health" />
                    </Field>
                    <Field label="版本接口路径">
                      <input value={target.versionPath} onChange={(e) => patchTarget(index, { versionPath: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="/api/version" />
                    </Field>
                    <Field label="部署命令（host 执行）" span>
                      <input value={target.deployCommand} onChange={(e) => patchTarget(index, { deployCommand: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="deploy/staging.sh" />
                    </Field>
                    <Field label="回滚命令（host 执行）" span>
                      <input value={target.rollbackCommand} onChange={(e) => patchTarget(index, { rollbackCommand: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="deploy/rollback.sh" />
                    </Field>
                  </>
                )}
                <Field label="Secret 引用名（不是值）">
                  <input value={target.authSecret} onChange={(e) => patchTarget(index, { authSecret: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="PROD_SSH_KEY" />
                </Field>
                <div style={{ display: 'flex', justifyContent: 'flex-end', flexBasis: '100%' }}>
                  <button type="button" style={dangerBtn} onClick={() => removeTarget(index)}>
                    删除目标
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </Group>
    </div>
  )
}

function statusColor(status: DeliveryTargetState['status'] | undefined): string {
  if (status === 'verified') return 'var(--af-ok)'
  if (status === 'failed') return 'var(--af-danger)'
  return 'var(--af-text-2)'
}



/**
 * #30 子任务详情的交付区：子任务只是工作拆分，验收 / 合并 / 发版随父任务统一进行——
 * 只显示一行交付状态（待父任务合并 / 已随父任务合并 / 已随父任务 #P 发布 V / 已合入 main · 随父任务发版）+ 打开父任务，
 * 不显示独立的合并 / 发布操作与交付状态条。
 */
export function SubtaskDelivery(props: { ticket: Ticket; parent?: Ticket; onOpenParent?: () => void }) {
  const { ticket, parent, onOpenParent } = props
  const label = childDeliveryLabel(ticket, parent ? { number: parent.number, mergedRev: parent.mergedRev, releaseRecord: parent.releaseRecord } : undefined)
  return (
    <section style={{ borderTop: '1px solid var(--af-border-soft)', paddingTop: 12, marginTop: 12 }} data-testid="delivery-section">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600, opacity: 0.72 }}>交付</span>
        {parent && onOpenParent && (
          <button type="button" style={ghostBtn} onClick={onOpenParent}>
            打开父任务 #{parent.number}
          </button>
        )}
      </div>
      <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div data-testid="subtask-delivery-label">{label}</div>
        <div style={{ opacity: 0.55 }}>子任务不单独验收 / 合并 / 发版：质量门禁通过即完成，随父任务统一交付。</div>
      </div>
    </section>
  )
}

export function DeliverySection(props: {
  ticket: Ticket
  project?: Project
  deviceNames?: Record<string, string>
  onChanged: () => Promise<void>
  onError: (msg: string) => void
}) {
  const { ticket, project, deviceNames = {}, onChanged, onError } = props
  const [busy, setBusy] = useState(false)
  const [deployBusy, setDeployBusy] = useState('')
  const [deployNote, setDeployNote] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [devices, setDevices] = useState<DeviceRecord[]>([])
  const [detectedDevices, setDetectedDevices] = useState<DetectedDevice[]>([])
  const [discoveryDiagnostics, setDiscoveryDiagnostics] = useState<DeviceDiscoveryDiagnostic[]>([])
  const [deviceBusy, setDeviceBusy] = useState('')
  const autoKey = useRef('')
  const config = project?.delivery
  const delivery = ticket.delivery

  const verify = async (quiet = false) => {
    setBusy(true)
    const r = await command<Ticket>({ op: 'ticket.verifyDelivery', input: { ticketId: ticket.id, quiet } })
    setBusy(false)
    if (!r.ok) {
      if (!quiet) onError(r.error?.message ?? '验证交付状态失败')
      return
    }
    await onChanged()
  }

  const loadLocalDevices = async () => {
    const response = await command<{ devices: DeviceRecord[]; candidates: DetectedDevice[]; diagnostics?: DeviceDiscoveryDiagnostic[] }>({
      op: 'device.discover',
      input: { ...(project?.id ? { projectId: project.id } : {}) },
    })
    if (!response.ok || !response.result) return
    setDevices(response.result.devices ?? [])
    setDetectedDevices((response.result.candidates ?? []).filter((candidate) => !candidate.registeredDeviceId))
    setDiscoveryDiagnostics(response.result.diagnostics ?? [])
  }

  const addDetectedDevice = async (candidate: DetectedDevice) => {
    setDeviceBusy(candidate.candidateId)
    const response = await command({
      op: 'device.register',
      input: {
        kind: candidate.kind,
        ...(candidate.label ? { label: candidate.label } : {}),
        ...(candidate.serial ? { serial: candidate.serial } : {}),
        ...(candidate.udid ? { udid: candidate.udid } : {}),
        ...(candidate.instanceIndex !== undefined ? { instanceIndex: candidate.instanceIndex } : {}),
        ...(candidate.avdName ? { avdName: candidate.avdName } : {}),
        ...(candidate.adbPort !== undefined ? { adbPort: candidate.adbPort } : {}),
        ...(candidate.shared !== undefined ? { shared: candidate.shared } : {}),
      },
    })
    setDeviceBusy('')
    if (!response.ok) return onError(response.error?.message || '添加设备失败')
    await loadLocalDevices()
    await onChanged()
  }

  useEffect(() => {
    void loadLocalDevices()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, ticket.id])


  const requestDeploy = async (targetId: string) => {
    setDeployBusy(targetId)
    const r = await command<{ ticket: Ticket; target: DeliveryTarget; notified?: boolean }>({ op: 'ticket.requestDeploy', input: { ticketId: ticket.id, targetId } })
    setDeployBusy('')
    if (!r.ok) return onError(r.error?.message ?? '请求部署失败')
    if (r.result?.notified === false) {
      setDeployNote('已记录部署请求，但还没有送达主会话；请确认任务已绑定主会话。')
      return
    }
    setDeployNote(`已请求 agent 打包部署到「${r.result?.target.label || r.result?.target.id || targetId}」；完成后点「重新验证」。`)
    await onChanged()
  }

  // 打开详情自动验证；同一张票同一状态只跑一次，5 分钟内不重复，避免每次打开都跑 shell / HTTP。
  useEffect(() => {
    if (!config) return
    const key = `${ticket.id}:${ticket.status}`
    if (autoKey.current === key) return
    autoKey.current = key
    const latest = Math.max(
      ticket.delivery?.code?.verifiedAt ?? 0,
      ...Object.values(ticket.delivery?.targets ?? {}).map((t) => t.verifiedAt ?? 0),
    )
    // 还有“待确认”的目标时 60s 就重验一次；全部明确后 5 分钟内不重复。
    const hasUnknown = Object.values(ticket.delivery?.targets ?? {}).some((t) => t.includesTask === undefined)
    if (Date.now() - latest < (hasUnknown ? 60_000 : 5 * 60_000)) return
    void verify(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.id, ticket.status, config])

  if (!config) {
    return (
      <section style={{ borderTop: '1px solid var(--af-border-soft)', paddingTop: 12, marginTop: 12 }} data-testid="delivery-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 600, opacity: 0.72 }}>交付状态</span>
        </div>
        <div style={{ fontSize: 12, opacity: 0.5 }}>项目还没配置交付目标；在「环境 → 交付与部署」里添加后会显示在这里。</div>
      </section>
    )
  }

  // 优先用这张票实际拿到的测试环境；还没申请时回退到项目环境模板。
  const envDeviceKind =
    ticket.env?.device?.kind ??
    (project?.envTemplate?.device && project.envTemplate.device.kind !== 'none' ? project.envTemplate.device.kind : undefined)
  const envOnline = !!ticket.env?.online || !!project?.envTemplate?.online
  const hasEnvContext = !!envDeviceKind || envOnline
  const relevant = (target: DeliveryTarget): boolean => {
    if (target.kind === 'android') return !!envDeviceKind && envDeviceKind !== 'ios-simulator'
    if (target.kind === 'ios') return envDeviceKind === 'ios-simulator'
    if (target.kind === 'web' || target.kind === 'backend') return envOnline || !envDeviceKind
    return true
  }
  const visibleTargets = showAll || !hasEnvContext ? config.targets : config.targets.filter(relevant)
  const hiddenCount = config.targets.length - visibleTargets.length
  const deviceItems = localDeliveryDeviceItems(devices, config)
  const localTransportIds = new Set(deviceItems.map((item) => deviceTransportId(item.device)).filter(Boolean))
  const manualVisible = visibleTargets.filter((target) => (
    !target.deviceSerial || !localTransportIds.has(target.deviceSerial)
  ))
  const manualItems = manualVisible.map((target) => ({
    id: target.id,
    kind: target.kind,
    label: target.label || target.id,
    target,
    device: undefined,
    online: undefined,
    configured: true,
  }))
  const items = [...manualItems, ...deviceItems]

  const code = delivery?.code
  const codeText = !code ? '未验证' : code.mergedMain === true ? '已合入主干' : code.mergedMain === false ? '未合入主干' : '未提交代码'
  const codeColor = code?.mergedMain === true ? 'var(--af-ok)' : code?.mergedMain === false ? 'var(--af-danger)' : 'var(--af-text-2)'
  const hasCode = !!code?.commit || !!ticket.mergedAt || !!ticket.deployedAt
  const noCodeStage = ['req-review', 'ui-design', 'blocked', 'todo', 'cancelled'].includes(ticket.status)
  const showTargets = shouldShowDeliveryTargets(ticket)
  if (noCodeStage && !hasCode) {
    return (
      <section style={{ borderTop: '1px solid var(--af-border-soft)', paddingTop: 12, marginTop: 12 }} data-testid="delivery-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 600, opacity: 0.72 }}>交付状态</span>
        </div>
        <div style={{ fontSize: 12, opacity: 0.5 }}>本票还没有代码 / 部署产物，交付状态不适用。</div>
      </section>
    )
  }

  return (
    <section style={{ borderTop: '1px solid var(--af-border-soft)', paddingTop: 12, marginTop: 12 }} data-testid="delivery-section">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600, opacity: 0.72 }}>交付状态</span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {hiddenCount > 0 && (
            <button type="button" style={ghostBtn} onClick={() => setShowAll(true)}>
              显示全部（{config.targets.length}）
            </button>
          )}
          {showAll && hasEnvContext && (
            <button type="button" style={ghostBtn} onClick={() => setShowAll(false)}>
              只看环境相关
            </button>
          )}
          <button type="button" style={ghostBtn} disabled={busy} onClick={() => void verify()}>
            {busy ? '验证中…' : '重新验证'}
          </button>
        </div>
      </div>
      <div style={{ fontSize: 10, opacity: 0.45, marginBottom: 4 }}>
        目标来自「环境 → 交付与部署」
      </div>
      {deployNote && <div style={{ fontSize: 11, color: 'var(--af-accent)', marginBottom: 4 }}>{deployNote}</div>}
      {detectedDevices.length > 0 && (
        <div style={{ display: 'grid', gap: 5, padding: '7px 8px', marginBottom: 6, background: 'var(--af-accent-soft)', borderRadius: 8 }}>
          <span style={{ fontSize: 11, fontWeight: 600 }}>检测到本机设备，点「加入」后成为交付设备</span>
          {detectedDevices.map((device) => (
            <div key={device.candidateId} style={{ display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap', fontSize: 11 }}>
              <span style={{ fontWeight: 600 }}>{device.label || DEVICE_KIND_LABEL[device.kind]}</span>
              <span style={{ opacity: 0.65 }}>{DEVICE_KIND_LABEL[device.kind]} · {device.online ? '在线' : '已安装，未运行'}</span>
              <span style={{ flex: 1 }} />
              <button
                type="button"
                style={ghostBtn}
                disabled={deviceBusy === device.candidateId}
                onClick={() => void addDetectedDevice(device)}
              >
                {deviceBusy === device.candidateId ? '添加中…' : '添加为交付设备'}
              </button>
            </div>
          ))}
        </div>
      )}
      {discoveryDiagnostics.some((item) => item.source === 'adb') && (
        <div style={{ marginBottom: 6, padding: '6px 8px', borderRadius: 7, background: 'var(--af-warn-soft)', fontSize: 11, lineHeight: 1.45 }}>
          Android 真机检测不可用：{discoveryDiagnostics.find((item) => item.source === 'adb')?.message}
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
        <div
          style={{ display: 'grid', gridTemplateColumns: 'minmax(80px, 220px) minmax(0, 1fr)', gap: 8, alignItems: 'baseline' }}
          title={[code?.commit && `提交 ${code.commit}`, code?.dirty && '工作区有未提交改动', code?.evidence].filter(Boolean).join(' · ') || undefined}
        >
          <span style={{ opacity: 0.6, overflowWrap: 'anywhere' }}>代码</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
            <span style={{ color: codeColor, fontWeight: 600 }}>{codeText}</span>
          </div>
        </div>
        {!showTargets && <div style={{ fontSize: 11, opacity: 0.5, marginTop: 4 }}>未进入部署节点，设备 / 线上目标不适用。</div>}
        {showTargets && !hasCode && (
          <div style={{ fontSize: 11, color: 'var(--af-warn)', marginTop: 4 }}>
            还没有找到本任务的合并记录，暂时无法判断交付状态。请先合并代码，或补录实际合并结果。
          </div>
        )}
        {showTargets &&
          hasCode &&
          items.map((item) => {
          const state = delivery?.targets?.[item.id]
          const label = item.label
          // 标签里的「（adb 端口以 mumutool info 0 为准）」是给 agent 看的技术细节，主行不展示。
          const displayLabel = cleanLabel(label)
          const appTarget = item.kind === 'android' || item.kind === 'ios'
          const needsConfig = !item.configured
          const deployed = state?.includesTask
          // 主标签先看「是否包含本任务」；拿不到包含关系时回退到验证状态，
          // 不能把已经 health/version 验证过的目标一律显示成「待确认」。
          const statusText =
            needsConfig
              ? item.kind === 'ios' ? '待配置 Bundle ID' : '待配置 Android 包名'
            : deployed === true
              ? '已部署'
              : deployed === false
                ? '未部署'
                : state?.status === 'verified'
                  ? '已验证'
                  : state?.status === 'failed'
                    ? '验证失败'
                    : '待确认'
          const statusCol =
            needsConfig
              ? 'var(--af-warn)'
            : deployed === true || state?.status === 'verified'
              ? 'var(--af-ok)'
              : deployed === false || state?.status === 'failed'
                ? 'var(--af-danger)'
                : 'var(--af-warn)'
          const detail = [
            state?.version && `版本 ${state.version}`,
            state?.health && `健康 ${state.health === 'ok' ? '正常' : state.health === 'fail' ? '失败' : '未知'}`,
            state?.commit && `提交 ${state.commit.slice(0, 12)}`,
            state?.verifiedAt && `验证于 ${new Date(state.verifiedAt).toLocaleString('zh-CN', { hour12: false })}`,
            state?.evidence,
            deployed === undefined && state?.status === 'verified' ? '健康/版本已验证；是否包含本任务待确认' : '',
          ]
            .filter(Boolean)
            .join(' · ')
          const canDeploy = appTarget && !needsConfig
          return (
            <div key={item.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(80px, 220px) minmax(0, 1fr)', gap: 8, alignItems: 'baseline' }} title={detail || undefined}>
              <span style={{ opacity: 0.6, overflowWrap: 'anywhere' }} title={label}>
                {displayLabel}
                {item.device && <span style={{ marginLeft: 5, opacity: 0.75 }}>{item.online ? '在线' : '离线'}</span>}
              </span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                <span style={{ color: statusCol, fontWeight: 600 }}>{statusText}</span>
                {deployed === undefined && state?.status === 'verified' && (
                  <span style={{ fontSize: 11, opacity: 0.55 }}>包含关系待确认</span>
                )}
                {appTarget && (
                  <button
                    type="button"
                    style={ghostBtn}
                    disabled={!!deployBusy || !canDeploy}
                    title="让智能体准备代码并部署到该设备"
                    onClick={() => void requestDeploy(item.id)}
                  >
                    {deployBusy === item.id ? '已发送…' : deployed === false ? '重新打包部署' : '打包部署'}
                  </button>
                )}
              </div>
            </div>
          )
          })}
      </div>
    </section>
  )
}
