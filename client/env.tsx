// M13 测试环境（01 §20）：
// - EnvTemplatePanel：项目级模板（端口池 / 服务 / 独立库 / 设备 / 线上）+ 运行状态（池占用、独占持有者与排队、各票租约）。
//   配置用结构化表单，JSON 只作为折叠的「高级」入口，避免一个 12 行文本框把所有字段堆在一起。
// - TicketEnvSection：任务级租约（只读），挂在详情折叠区。
import { useEffect, useState } from 'react'
import { command, type Activity, type EnvLease, type EnvTemplate, type Project, type Ticket } from './api'
import { DEFAULT_ENV_PORT_POOL, type EnvDbDef, type EnvDeviceDef, type EnvOnlineDef, type EnvServiceDef } from '../src/domain/types'
import { envTemplateIsNoPreview, parseEnvTemplate } from '../src/env/template'
import { repositoryDisplayName } from '../src/domain/preview-commits'
import { previewOverrideSummary } from '../src/domain/preview-overrides'
import { RemotePreviewControl } from './remote-preview'
import { remotePreviewStaticService } from '../src/domain/remote-preview'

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

type ExclusiveResource = 'real-device' | 'online'

interface EnvStatusView {
  template?: EnvTemplate
  pool: { from: number; count: number; used: number[] }
  exclusive: Record<ExclusiveResource, { holder?: { ticketId: string; number: number; since: number }; waiters: { ticketId: string; number: number; requestedAt: number }[] }>
  devices: {
    id: string
    kind: 'real' | 'mumu' | 'avd' | 'ios-simulator'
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
    registeredAt: number
    lastSeenAt: number
    online: boolean
  }[]
  leases: {
    ticketId: string
    number: number
    title: string
    status: string
    keep: boolean
    ports: number[]
    db?: string
    device?: { kind: string; serial?: string; udid?: string; avdName?: string }
    online?: string
    queue?: string[]
    error?: string
  }[]
  lease?: EnvLease
  /** P2-13：HEAD 与预览 commit 的对比；stale=true 表示预览滞后于当前分支。 #42 C2：逐仓库 staleRepositories。 */
  preview?: { runId: string; previewCommit: string; headCommit: string; stale: boolean; staleRepositories?: string[] }
  /** #42 D2：本票预览类 main override 次数（从活动派生）。 */
  previewOverrideCount?: number
  previewOverride?: { count: number; lastAt?: number; codes: string[] }
  /** #150 S2：远程预览控件是否可渲染（staticDir 产物存在）+ 账号是否已配对。 */
  remotePreview?: { eligible: boolean; paired: boolean; siteKey?: string }
}

/** #42 C5：预览的按仓库 commit 展示（主仓在前；旧记录无 commits 时只显示主仓 commit）。 */
export function previewCommitView(
  preview: { commit: string; commits?: Record<string, string> } | undefined,
  repositories?: readonly { id: string; name?: string }[],
  staleRepositories: readonly string[] = [],
): Array<{ id: string; label: string; commit: string; stale: boolean }> {
  if (!preview) return []
  const commits = preview.commits ?? { primary: preview.commit }
  const ids = Object.keys(commits).sort((a, b) => (a === 'primary' ? -1 : b === 'primary' ? 1 : a < b ? -1 : a > b ? 1 : 0))
  return ids.map((id) => ({
    id,
    label: repositoryDisplayName(id, repositories),
    commit: commits[id] ?? '',
    stale: staleRepositories.includes(id),
  }))
}

const RESOURCE_LABEL: Record<ExclusiveResource, string> = { 'real-device': '真机', online: '线上环境' }
const STATUS_LABEL: Record<string, string> = {
  waiting: '排队中',
  provisioning: '开通中',
  active: '就绪',
  releasing: '拆除中',
  failed: '失败',
  released: '已释放',
}
const DB_KIND_LABEL: Record<'none' | 'command' | 'sqlite', string> = { none: '不使用', command: '外部命令', sqlite: 'SQLite' }
const DEVICE_KIND_LABEL: Record<'none' | 'mumu' | 'real' | 'avd' | 'ios-simulator', string> = {
  none: '不使用',
  mumu: 'MuMu 实例',
  real: '真机',
  avd: 'Android AVD',
  'ios-simulator': 'iOS 模拟器',
}
/** 主行只显示设备名；括号里的技术细节 / 共享状态 / 登录态全部放到 hover 提示。 */
const cleanLabel = (label: string) => label.replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim()

/** 模板示例：让用户照着改，不至于从零猜字段。 */
export const SAMPLE: EnvTemplate = {
  portPool: { from: 8700, count: 20 },
  services: [{ name: 'web', start: 'npm run dev -- --port ${PORT}', health: 'http://127.0.0.1:${PORT}/' }],
  db: {
    kind: 'command',
    namePattern: 'alflow_t${TICKET_NUMBER}',
    create: 'createdb ${DB_NAME}',
    drop: 'dropdb ${DB_NAME}',
    dsnPattern: 'postgres://localhost:5432/${DB_NAME}',
  },
  device: { kind: 'mumu', baseIndex: 0, apk: 'android/app/build/outputs/apk/debug/app-debug.apk' },
  online: { name: 'production', baseUrl: 'https://example.com' },
}

export const poolText = (pool: EnvStatusView['pool']): string => {
  const range = `${pool.from}–${pool.from + pool.count - 1}`
  return pool.used.length ? `${range}，已占用 ${pool.used.join('、')}` : `${range}，全部空闲`
}

export const exclusiveText = (slot: EnvStatusView['exclusive'][ExclusiveResource]): string => {
  const holder = slot.holder ? `#${slot.holder.number} 占用中` : '空闲'
  const waiters = slot.waiters.length ? `，排队 ${slot.waiters.map((w) => `#${w.number}`).join('、')}` : ''
  return holder + waiters
}

interface ServiceDraft {
  name: string
  start: string
  health: string
  port: string
  healthTimeoutSec: string
  /** #150：静态产物目录（相对 worktree）；空 = 该服务没有静态产物。 */
  staticDir: string
}

/** 表单草稿：所有输入都按字符串保存，保存时再转成 EnvTemplate。 */
export interface EnvDraft {
  enabled: boolean
  portFrom: string
  portCount: string
  services: ServiceDraft[]
  dbKind: 'none' | 'command' | 'sqlite'
  dbNamePattern: string
  dbCreate: string
  dbDrop: string
  dbInit: string
  dbDsnPattern: string
  dbPathPattern: string
  deviceKind: 'none' | 'mumu' | 'real' | 'avd' | 'ios-simulator'
  deviceId: string
  deviceLabel: string
  deviceBaseIndex: string
  deviceShared: boolean
  deviceSerial: string
  deviceAvdName: string
  deviceUdid: string
  deviceAdbPort: string
  deviceAdbPath: string
  deviceMumuTool: string
  deviceEmulatorPath: string
  deviceSimctlPath: string
  devicePackageName: string
  deviceApk: string
  deviceAppPath: string
  deviceBundleId: string
  deviceReverse: boolean
  onlineEnabled: boolean
  onlineName: string
  onlineBaseUrl: string
  onlineSecretKeys: string
  onlineNotes: string
}

export function draftFromTemplate(template?: EnvTemplate): EnvDraft {
  const enabled =
    !!template &&
    (!!template.services?.length || !!template.db || (!!template.device && template.device.kind !== 'none') || !!template.online)
  return {
    enabled,
    portFrom: String(template?.portPool?.from ?? DEFAULT_ENV_PORT_POOL.from),
    portCount: String(template?.portPool?.count ?? DEFAULT_ENV_PORT_POOL.count),
    services: (template?.services ?? []).map((s) => ({
      name: s.name,
      start: s.start,
      health: s.health ?? '',
      port: s.port === undefined ? '' : String(s.port),
      healthTimeoutSec: s.healthTimeoutSec === undefined ? '' : String(s.healthTimeoutSec),
      staticDir: s.staticDir ?? '',
    })),
    dbKind: template?.db?.kind ?? 'none',
    dbNamePattern: template?.db?.namePattern ?? '',
    dbCreate: template?.db?.create ?? '',
    dbDrop: template?.db?.drop ?? '',
    dbInit: (template?.db?.init ?? []).join('\n'),
    dbDsnPattern: template?.db?.dsnPattern ?? '',
    dbPathPattern: template?.db?.pathPattern ?? '',
    deviceKind: template?.device?.kind ?? 'none',
    deviceId: template?.device?.deviceId ?? '',
    deviceLabel: template?.device?.label ?? '',
    deviceBaseIndex: template?.device?.baseIndex === undefined ? '' : String(template.device.baseIndex),
    deviceShared: template?.device?.shared !== false,
    deviceSerial: template?.device?.serial ?? '',
    deviceAvdName: template?.device?.avdName ?? '',
    deviceUdid: template?.device?.udid ?? '',
    deviceAdbPort: template?.device?.adbPort === undefined ? '' : String(template.device.adbPort),
    deviceAdbPath: template?.device?.adbPath ?? '',
    deviceMumuTool: template?.device?.mumuTool ?? '',
    deviceEmulatorPath: template?.device?.emulatorPath ?? '',
    deviceSimctlPath: template?.device?.simctlPath ?? '',
    devicePackageName: template?.device?.packageName ?? '',
    deviceApk: template?.device?.apk ?? '',
    deviceAppPath: template?.device?.appPath ?? '',
    deviceBundleId: template?.device?.bundleId ?? '',
    deviceReverse: template?.device?.reverse !== false,
    onlineEnabled: !!template?.online,
    onlineName: template?.online?.name ?? '',
    onlineBaseUrl: template?.online?.baseUrl ?? '',
    onlineSecretKeys: (template?.online?.secretKeys ?? []).join(', '),
    onlineNotes: template?.online?.notes ?? '',
  }
}

/** 表单 → EnvTemplate；未启用或全空时返回 undefined（保存即清空模板）。 */
export function templateFromDraft(draft: EnvDraft): EnvTemplate | undefined {
  if (!draft.enabled) return undefined
  const template: EnvTemplate = {}
  const from = Number(draft.portFrom)
  const count = Number(draft.portCount)
  if (Number.isSafeInteger(from) && Number.isSafeInteger(count)) template.portPool = { from, count }

  const services: EnvServiceDef[] = []
  for (const s of draft.services) {
    const name = s.name.trim()
    const start = s.start.trim()
    if (!name || !start) continue
    const service: EnvServiceDef = { name, start }
    if (s.health.trim()) service.health = s.health.trim()
    const port = Number(s.port)
    if (s.port.trim() && Number.isSafeInteger(port)) service.port = port
    const timeout = Number(s.healthTimeoutSec)
    if (s.healthTimeoutSec.trim() && Number.isSafeInteger(timeout)) service.healthTimeoutSec = timeout
    if (s.staticDir.trim()) service.staticDir = s.staticDir.trim()
    services.push(service)
  }
  if (services.length) template.services = services

  if (draft.dbKind !== 'none') {
    const db: EnvDbDef = { kind: draft.dbKind }
    if (draft.dbNamePattern.trim()) db.namePattern = draft.dbNamePattern.trim()
    if (draft.dbDsnPattern.trim()) db.dsnPattern = draft.dbDsnPattern.trim()
    if (draft.dbKind === 'command') {
      if (draft.dbCreate.trim()) db.create = draft.dbCreate.trim()
      if (draft.dbDrop.trim()) db.drop = draft.dbDrop.trim()
      const init = draft.dbInit
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      if (init.length) db.init = init
    } else if (draft.dbPathPattern.trim()) {
      db.pathPattern = draft.dbPathPattern.trim()
    }
    template.db = db
  }

  if (draft.deviceKind !== 'none') {
    const device: EnvDeviceDef = { kind: draft.deviceKind }
    if (draft.deviceId.trim()) device.deviceId = draft.deviceId.trim()
    if (draft.deviceLabel.trim()) device.label = draft.deviceLabel.trim()
    const baseIndex = Number(draft.deviceBaseIndex)
    if (draft.deviceBaseIndex.trim() && Number.isSafeInteger(baseIndex)) device.baseIndex = baseIndex
    if (draft.deviceKind === 'mumu' || draft.deviceKind === 'avd' || draft.deviceKind === 'ios-simulator') device.shared = draft.deviceShared
    if (draft.deviceSerial.trim()) device.serial = draft.deviceSerial.trim()
    if (draft.deviceAvdName.trim()) device.avdName = draft.deviceAvdName.trim()
    if (draft.deviceUdid.trim()) device.udid = draft.deviceUdid.trim()
    const adbPort = Number(draft.deviceAdbPort)
    if (draft.deviceAdbPort.trim() && Number.isSafeInteger(adbPort)) device.adbPort = adbPort
    if (draft.deviceAdbPath.trim()) device.adbPath = draft.deviceAdbPath.trim()
    if (draft.deviceMumuTool.trim()) device.mumuTool = draft.deviceMumuTool.trim()
    if (draft.deviceEmulatorPath.trim()) device.emulatorPath = draft.deviceEmulatorPath.trim()
    if (draft.deviceSimctlPath.trim()) device.simctlPath = draft.deviceSimctlPath.trim()
    if (draft.devicePackageName.trim()) device.packageName = draft.devicePackageName.trim()
    if (draft.deviceApk.trim()) device.apk = draft.deviceApk.trim()
    if (draft.deviceAppPath.trim()) device.appPath = draft.deviceAppPath.trim()
    if (draft.deviceBundleId.trim()) device.bundleId = draft.deviceBundleId.trim()
    device.reverse = draft.deviceReverse
    template.device = device
  }

  if (draft.onlineEnabled) {
    const online: EnvOnlineDef = {}
    if (draft.onlineName.trim()) online.name = draft.onlineName.trim()
    if (draft.onlineBaseUrl.trim()) online.baseUrl = draft.onlineBaseUrl.trim()
    const keys = draft.onlineSecretKeys
      .split(/[,\n，]/)
      .map((k) => k.trim())
      .filter(Boolean)
    if (keys.length) online.secretKeys = keys
    if (draft.onlineNotes.trim()) online.notes = draft.onlineNotes.trim()
    if (Object.keys(online).length) template.online = online
  }

  // 只有端口池、没有任何服务 / 库 / 设备 / 线上环境时，等于没启用。
  if (!template.services && !template.db && !template.device && !template.online) return undefined
  return Object.keys(template).length ? template : undefined
}

function Field(props: { label: string; children: React.ReactNode; span?: boolean; style?: React.CSSProperties }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(props.span ? { flexBasis: '100%' } : { flex: '1 1 160px' }), ...props.style }}>
      <span style={labelStyle}>{props.label}</span>
      {props.children}
    </label>
  )
}

function Group(props: { title: string; hint?: string; right?: React.ReactNode; children: React.ReactNode; span?: boolean }) {
  return (
    <div
      style={{
        minWidth: 0,
        maxWidth: '100%',
        ...(props.span ? { flexBasis: '100%' } : { flex: '1 1 280px' }),
        border: '1px solid var(--af-border-soft)',
        borderRadius: 8,
        padding: '10px 12px',
        background: 'var(--af-surface)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>{props.title}</span>
        {props.hint && <span style={{ fontSize: 10, opacity: 0.55 }}>{props.hint}</span>}
        {props.right && <span style={{ marginLeft: 'auto' }}>{props.right}</span>}
      </div>
      <div style={{ marginTop: 8 }}>{props.children}</div>
    </div>
  )
}

function Segmented<T extends string>(props: { value: T; options: readonly T[]; label: Record<T, string>; onChange: (value: T) => void }) {
  return (
    <div style={{ display: 'inline-flex', border: '1px solid var(--af-border)', borderRadius: 6, overflow: 'hidden' }}>
      {props.options.map((option) => (
        <button
          key={option}
          type="button"
          onClick={() => props.onChange(option)}
          style={{
            border: 'none',
            borderRight: option === props.options.at(-1) ? 'none' : '1px solid var(--af-border)',
            background: props.value === option ? 'var(--af-accent-soft)' : 'transparent',
            color: props.value === option ? 'var(--af-accent)' : 'inherit',
            padding: '3px 10px',
            fontSize: 11,
            cursor: 'pointer',
          }}
        >
          {props.label[option]}
        </button>
      ))}
    </div>
  )
}

export function EnvTemplatePanel(props: { projectId: string; template?: EnvTemplate; onChanged: () => Promise<void>; onError: (msg: string) => void }) {
  const { projectId, template, onChanged, onError } = props
  const [draft, setDraft] = useState<EnvDraft>(() => draftFromTemplate(template))
  const [status, setStatus] = useState<EnvStatusView | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [advancedText, setAdvancedText] = useState('')
  const [advancedError, setAdvancedError] = useState('')
  // 用内容签名而不是对象引用：live 刷新会换 project 对象，不能把正在编辑的草稿冲掉。
  const templateKey = template ? JSON.stringify(template) : ''

  useEffect(() => {
    setDraft(draftFromTemplate(template))
    setNote('')
    setShowAdvanced(false)
    setAdvancedError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, templateKey])

  const load = async () => {
    const r = await command<EnvStatusView>({ op: 'env.status', input: { projectId } })
    if (r.ok && r.result) setStatus(r.result)
  }
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  const save = async () => {
    const next = templateFromDraft(draft)
    setBusy(true)
    const r = await command<Project>({ op: 'project.setEnvTemplate', input: { projectId, template: next ?? {} } })
    setBusy(false)
    if (!r.ok) return onError(r.error?.message ?? '保存模板失败')
    setNote(next ? '测试环境模板已保存。' : '测试环境模板已清空。')
    await onChanged()
    await load()
  }

  const scan = async () => {
    setBusy(true)
    const r = await command<{ released: string[]; failed: string[]; promoted: string[] }>({ op: 'env.scan', input: {} })
    setBusy(false)
    if (!r.ok || !r.result) return onError(r.error?.message ?? '巡检失败')
    const { released, failed, promoted } = r.result
    setNote(`巡检完成：回收 ${released.length} 张，判失败 ${failed.length} 张，放行 ${promoted.length} 张。`)
    await onChanged()
    await load()
  }

  const patch = (value: Partial<EnvDraft>) => setDraft((d) => ({ ...d, ...value }))
  const patchService = (index: number, value: Partial<ServiceDraft>) =>
    setDraft((d) => ({ ...d, services: d.services.map((s, i) => (i === index ? { ...s, ...value } : s)) }))
  const addService = () =>
    setDraft((d) => ({ ...d, services: [...d.services, { name: '', start: '', health: '', port: '', healthTimeoutSec: '', staticDir: '' }] }))
  const removeService = (index: number) => setDraft((d) => ({ ...d, services: d.services.filter((_, i) => i !== index) }))

  const openAdvanced = () => {
    setAdvancedText(JSON.stringify(templateFromDraft(draft) ?? {}, null, 2))
    setAdvancedError('')
    setShowAdvanced(true)
  }
  const applyAdvanced = () => {
    let raw: unknown
    try {
      raw = JSON.parse(advancedText || '{}')
    } catch (error) {
      setAdvancedError(`JSON 不合法：${(error as Error).message}`)
      return
    }
    const parsed = parseEnvTemplate(raw)
    if (parsed.errors.length) {
      setAdvancedError(parsed.errors.join('；'))
      return
    }
    setDraft(draftFromTemplate(parsed.template))
    setAdvancedError('')
    setNote('已应用高级 JSON，保存后生效。')
  }

  return (
    <div style={{ minWidth: 0, width: '100%' }} data-testid="env-template-panel">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>测试环境</span>
        <span
          style={{
            fontSize: 10,
            padding: '1px 7px',
            borderRadius: 999,
            border: `1px solid ${draft.enabled ? 'var(--af-ok)' : 'var(--af-border)'}`,
            color: draft.enabled ? 'var(--af-ok)' : 'var(--af-text-2)',
          }}
        >
          {draft.enabled ? '已启用' : '未启用'}
        </span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          style={ghostBtn}
          disabled={busy}
          onClick={() => {
            setDraft(draftFromTemplate(SAMPLE))
            setNote('已载入示例，按需修改后保存。')
          }}
        >
          载入示例
        </button>
        <button
          type="button"
          style={ghostBtn}
          disabled={busy}
          onClick={() => {
            setDraft(draftFromTemplate(undefined))
            setNote('已清空，保存后生效。')
          }}
        >
          清空
        </button>
        <button type="button" style={primaryBtn} disabled={busy} onClick={() => void save()}>
          保存
        </button>
      </div>
      {note && <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>{note}</div>}

      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 8 }}>
        <input type="checkbox" checked={draft.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
        启用测试环境
      </label>

      {draft.enabled && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
          <Group title="端口池" hint="服务不填固定端口时，从池里给每个任务分配独立端口">
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <Field label="起始端口">
                <input value={draft.portFrom} onChange={(e) => patch({ portFrom: e.target.value })} style={{ ...inputStyle, ...mono }} />
              </Field>
              <Field label="数量">
                <input value={draft.portCount} onChange={(e) => patch({ portCount: e.target.value })} style={{ ...inputStyle, ...mono }} />
              </Field>
            </div>
          </Group>

          <Group
            title="服务"
            hint="每票独立端口；启动命令里的 ${PORT} 会替换成分配到的端口"
            span
            right={
              <button type="button" style={ghostBtn} onClick={addService}>
                + 添加服务
              </button>
            }
          >
            {draft.services.length === 0 && <div style={{ fontSize: 11, opacity: 0.5 }}>还没有服务；不配也可以只用数据库 / 设备 / 线上环境。</div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {draft.services.map((service, index) => (
                <div
                  key={index}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 8,
                    border: '1px solid var(--af-border-soft)',
                    borderRadius: 6,
                    padding: 8,
                  }}
                >
                  <Field label="名称">
                    <input value={service.name} onChange={(e) => patchService(index, { name: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="web" />
                  </Field>
                  <Field label="启动命令" span>
                    <input value={service.start} onChange={(e) => patchService(index, { start: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="npm run dev -- --port ${PORT}" />
                  </Field>
                  <Field label="健康检查 URL">
                    <input value={service.health} onChange={(e) => patchService(index, { health: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="http://127.0.0.1:${PORT}/" />
                  </Field>
                  <details style={{ flexBasis: '100%' }}>
                    <summary style={{ fontSize: 11, opacity: 0.6, cursor: 'pointer' }}>高级</summary>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
                      <Field label="固定端口（可选）" style={{ flex: '1 1 140px' }}>
                        <input value={service.port} onChange={(e) => patchService(index, { port: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="从池分配" />
                      </Field>
                      <Field label="健康超时（秒）" style={{ flex: '1 1 140px' }}>
                        <input value={service.healthTimeoutSec} onChange={(e) => patchService(index, { healthTimeoutSec: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="90" />
                      </Field>
                      <Field label="静态产物目录（可选）" style={{ flex: '1 1 140px' }}>
                        <input value={service.staticDir} onChange={(e) => patchService(index, { staticDir: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="site/out" />
                      </Field>
                    </div>
                  </details>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', flexBasis: '100%' }}>
                    <button type="button" style={dangerBtn} onClick={() => removeService(index)}>
                      删除服务
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </Group>

          <Group title="数据库" hint="每个任务一个独立库；外部命令负责创建和删除，SQLite 在任务工作区内建文件">
            <Segmented
              value={draft.dbKind}
              options={['none', 'command', 'sqlite'] as const}
              label={DB_KIND_LABEL}
              onChange={(dbKind) => patch({ dbKind })}
            />
            {draft.dbKind !== 'none' && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                <Field label="库名模板">
                  <input value={draft.dbNamePattern} onChange={(e) => patch({ dbNamePattern: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="alflow_t${TICKET_NUMBER}" />
                </Field>
                <Field label="DSN 模板（不含密码）">
                  <input value={draft.dbDsnPattern} onChange={(e) => patch({ dbDsnPattern: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="postgres://localhost:5432/${DB_NAME}" />
                </Field>
                {draft.dbKind === 'command' ? (
                  <>
                    <Field label="建库命令" span>
                      <input value={draft.dbCreate} onChange={(e) => patch({ dbCreate: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="createdb ${DB_NAME}" />
                    </Field>
                    <Field label="删库命令">
                      <input value={draft.dbDrop} onChange={(e) => patch({ dbDrop: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="dropdb ${DB_NAME}" />
                    </Field>
                    <Field label="初始化命令（每行一条）" span>
                      <textarea value={draft.dbInit} onChange={(e) => patch({ dbInit: e.target.value })} rows={2} style={{ ...inputStyle, ...mono, resize: 'vertical' }} placeholder="npm run migrate" />
                    </Field>
                  </>
                ) : (
                  <Field label="库文件路径（相对任务工作区）">
                    <input value={draft.dbPathPattern} onChange={(e) => patch({ dbPathPattern: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder=".alflow-env/t${TICKET_NUMBER}.db" />
                  </Field>
                )}
              </div>
            )}
          </Group>

          <Group
            title="线上环境"
            hint="共享资源，同一时间只允许一个任务占用"
            span
            right={
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11 }}>
                <input type="checkbox" checked={draft.onlineEnabled} onChange={(e) => patch({ onlineEnabled: e.target.checked })} />
                配置
              </label>
            }
          >
            {draft.onlineEnabled ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <Field label="名称">
                  <input value={draft.onlineName} onChange={(e) => patch({ onlineName: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="production" />
                </Field>
                <Field label="Base URL">
                  <input value={draft.onlineBaseUrl} onChange={(e) => patch({ onlineBaseUrl: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="https://example.com" />
                </Field>
                <Field label="Secret 引用名（逗号分隔）" span>
                  <input value={draft.onlineSecretKeys} onChange={(e) => patch({ onlineSecretKeys: e.target.value })} style={{ ...inputStyle, ...mono }} placeholder="PROD_API_TOKEN" />
                </Field>
                <Field label="备注" span>
                  <input value={draft.onlineNotes} onChange={(e) => patch({ onlineNotes: e.target.value })} style={inputStyle} placeholder="需要谁审批 / 怎么验证" />
                </Field>
              </div>
            ) : (
              <div style={{ fontSize: 11, opacity: 0.5 }}>不使用线上环境</div>
            )}
          </Group>
        </div>
      )}

      <div style={{ marginTop: 10 }}>
        <button type="button" style={ghostBtn} onClick={() => (showAdvanced ? setShowAdvanced(false) : openAdvanced())}>
          {showAdvanced ? '收起高级 JSON' : '高级 JSON'}
        </button>
        {showAdvanced && (
          <div style={{ marginTop: 6 }}>
            <textarea
              value={advancedText}
              onChange={(e) => setAdvancedText(e.target.value)}
              rows={8}
              spellCheck={false}
              style={{ width: '100%', fontSize: 12, padding: '6px 8px', borderRadius: 6, boxSizing: 'border-box', ...mono, resize: 'vertical' }}
            />
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' }}>
              <button type="button" style={btn} onClick={applyAdvanced}>
                应用 JSON
              </button>
              {advancedError && <span style={{ fontSize: 11, color: 'var(--af-danger)' }}>{advancedError}</span>}
            </div>
          </div>
        )}
      </div>

      <Group
        title="运行状态"
        hint="端口池占用、独占资源持有者与排队、各任务租约"
        span
        right={
          <button type="button" style={ghostBtn} disabled={busy} onClick={() => void scan()}>
            立即巡检
          </button>
        }
      >
        {status && (
          <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div>
              <span style={{ opacity: 0.6 }}>端口池：</span>
              <span style={mono}>{poolText(status.pool)}</span>
            </div>
            {(['real-device', 'online'] as const).map((resource) => (
              <div key={resource}>
                <span style={{ opacity: 0.6 }}>{RESOURCE_LABEL[resource]}：</span>
                {exclusiveText(status.exclusive[resource])}
              </div>
            ))}
            {status.leases.length > 0 && (
              <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 2 }}>
                {status.leases.map((l) => (
                  <div key={l.ticketId} style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap', opacity: 0.85 }}>
                    <span style={{ flexShrink: 0 }}>#{l.number}</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 220 }}>{l.title}</span>
                    <span style={{ color: l.status === 'active' ? 'var(--af-ok)' : l.status === 'failed' ? 'var(--af-danger)' : 'var(--af-warn)', flexShrink: 0 }}>
                      {STATUS_LABEL[l.status] ?? l.status}
                    </span>
                    {l.ports.length > 0 && <span style={mono}>端口 {l.ports.join('、')}</span>}
                    {l.db && <span style={mono}>库 {l.db}</span>}
                    {l.device && (
                      <span style={mono}>
                        设备 {DEVICE_KIND_LABEL[l.device.kind as keyof typeof DEVICE_KIND_LABEL] ?? l.device.kind}{' '}
                        {l.device.serial || l.device.udid || l.device.avdName || ''}
                      </span>
                    )}
                    {l.online && <span>线上 {l.online}</span>}
                    {l.queue?.length && (
                      <span style={{ color: 'var(--af-warn)' }}>
                        {l.queue.includes('real-device') && !status.exclusive['real-device'].holder
                          ? '等待真机连接'
                          : `排队等 ${l.queue.map((q) => RESOURCE_LABEL[q as ExclusiveResource] ?? q).join('、')}`}
                      </span>
                    )}
                    {l.keep && <span style={{ opacity: 0.6 }}>已保留</span>}
                    {l.error && <span style={{ color: 'var(--af-danger)' }}>{l.error}</span>}
                  </div>
                ))}
              </div>
            )}
            {status.leases.length === 0 && <div style={{ opacity: 0.5 }}>还没有任务申请测试环境</div>}
          </div>
        )}
      </Group>
    </div>
  )
}

export function TicketEnvSection(props: {
  ticket: Ticket
  project?: Project
  onChanged: () => Promise<void>
  activities?: Activity[]
  /** #150：unpaired「登录后可用」→ 切到既有「多设备共享」页签。 */
  onOpenSharing?: () => void
}) {
  const { ticket, project, onChanged, activities, onOpenSharing } = props
  const lease = ticket.env
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<EnvStatusView | null>(null)
  const [autoError, setAutoError] = useState('')
  const [templateText, setTemplateText] = useState(JSON.stringify(ticket.envOverride ?? {}, null, 2))
  const [templateError, setTemplateError] = useState('')
  const [savingTemplate, setSavingTemplate] = useState(false)
  const configured = !!(project?.envTemplate || ticket.envOverride)
  const overrideJson = JSON.stringify(ticket.envOverride ?? {})
  // #42 A6：合并后的有效模板没有服务 / 库 / 设备 / 线上 → 本票声明无验收预览（不显示失败 / 重试入口）。
  const noPreview = envTemplateIsNoPreview(
    configured ? { ...(project?.envTemplate ?? {}), ...(ticket.envOverride ?? {}) } : undefined,
  )
  // #150 S2：只有模板里第一个声明 staticDir 的 service 做远程预览（PM 默认 P-8）；无 staticDir → 完全不渲染控件。
  const mergedTemplate = configured ? { ...(project?.envTemplate ?? {}), ...(ticket.envOverride ?? {}) } : undefined
  const staticService = remotePreviewStaticService(mergedTemplate)
  const staticLease = staticService ? lease?.services?.find((s) => s.name === staticService.name) : undefined
  const localPreviewUrl = staticLease
    ? staticLease.url ?? `http://127.0.0.1:${staticLease.port}/`
    : undefined
  const previewCommits = previewCommitView(ticket.env?.preview, project?.repositories, status?.preview?.staleRepositories ?? [])
  // #42 D2：优先用详情已加载的活动流派生（与 alflow_env_status 同一口径），否则回落到环境状态里的计数。
  const overrideCount = activities ? previewOverrideSummary(activities, ticket.id).count : (status?.previewOverrideCount ?? 0)

  const load = async () => {
    const r = await command<EnvStatusView>({ op: 'env.status', input: { ticketId: ticket.id } })
    if (r.ok && r.result) setStatus(r.result)
  }
  useEffect(() => {
    // 排队中要刷新状态；有活跃预览时也要读一次，才能标出「预览滞后」。
    // #150：声明了 staticDir 的票也要读一次 env.status 才能知道产物是否存在 / 账号是否已配对。
    if (lease?.status === 'waiting' || lease?.status === 'active' || staticService) void load()
    else setStatus(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.id, lease?.status, ticket.updatedAt, staticService?.name])

  useEffect(() => {
    setTemplateText(JSON.stringify(ticket.envOverride ?? {}, null, 2))
    setTemplateError('')
  }, [ticket.id, overrideJson])

  // 手动申请：打开详情页不再自动克隆/起环境，避免“看一眼票”就占满磁盘。
  // 派发时如果项目有模板，service.dispatch 仍会按需自动申请。
  const acquire = async () => {
    if (!configured || busy) return
    if (lease && lease.status !== 'released' && lease.status !== 'failed') return
    setBusy(true)
    setAutoError('')
    const r = await command<{ waiting: boolean; lease: EnvLease }>({ op: 'env.acquire', input: { ticketId: ticket.id } })
    setBusy(false)
    if (!r.ok || !r.result) {
      setAutoError(r.error?.message ?? '自动分配测试环境失败')
      return
    }
    await onChanged()
    await load()
  }

  const position = (resource: string): string => {
    const waiters = status?.exclusive[resource as ExclusiveResource]?.waiters ?? []
    const index = waiters.findIndex((w) => w.ticketId === ticket.id)
    return index < 0 ? '' : `第 ${index + 1} 位`
  }

  const saveTemplate = async (clear = false) => {
    if (savingTemplate) return
    setTemplateError('')
    let template: unknown = {}
    if (!clear) {
      try {
        template = JSON.parse(templateText || '{}') as unknown
      } catch {
        setTemplateError('任务级模板不是合法 JSON。')
        return
      }
      const parsed = parseEnvTemplate(template)
      if (parsed.errors.length) {
        setTemplateError(parsed.errors.join('；'))
        return
      }
    }
    setSavingTemplate(true)
    const r = await command<Ticket>({ op: 'ticket.setEnvTemplate', input: { ticketId: ticket.id, template } })
    setSavingTemplate(false)
    if (!r.ok || !r.result) {
      setTemplateError(r.error?.message ?? '保存任务级环境模板失败')
      return
    }
    if (clear) setTemplateText('{}')
    await onChanged()
    await load()
  }

  return (
    <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="ticket-env">
      {!configured && <div style={{ opacity: 0.5 }}>项目和当前任务都还没配测试环境模板（环境 → 测试环境）。</div>}
      {noPreview && <div data-testid="env-no-preview" style={{ fontWeight: 600 }}>无验收预览（任务级声明）</div>}
      {overrideCount > 0 && (
        <div data-testid="preview-override-count" style={{ color: overrideCount >= 2 ? 'var(--af-warn)' : undefined }}>
          本票已 {overrideCount} 次绕过预览门禁
        </div>
      )}
      {previewCommits.length > 0 && (
        <div data-testid="preview-commits" style={{ display: 'flex', flexWrap: 'wrap', fontSize: 11 }}>
          {previewCommits.map((item, index) => (
            <span key={item.id} style={{ ...mono, color: item.stale ? 'var(--af-danger)' : undefined }}>
              {index > 0 ? ' · ' : ''}{item.label} {item.commit.slice(0, 12)}
            </span>
          ))}
        </div>
      )}

      <details data-testid="ticket-env-override">
        <summary style={{ cursor: 'pointer', opacity: 0.7 }}>
          任务级环境模板（高级）{ticket.envOverride ? ' · 已覆盖' : ''}
        </summary>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 }}>
          <div style={{ opacity: 0.6 }}>
            只填写本任务需要不同的字段，例如 services；端口池、数据库、设备和线上环境继续继承项目模板。覆盖只保存在当前设备。
          </div>
          <textarea
            aria-label="任务级环境模板 JSON"
            value={templateText}
            onChange={(event) => setTemplateText(event.target.value)}
            rows={10}
            style={{ ...inputStyle, minHeight: 180, fontFamily: mono.fontFamily }}
          />
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" style={primaryBtn} disabled={savingTemplate} onClick={() => void saveTemplate()}>
              {savingTemplate ? '保存中…' : '保存任务覆盖'}
            </button>
            {ticket.envOverride && (
              <button type="button" style={ghostBtn} disabled={savingTemplate} onClick={() => void saveTemplate(true)}>
                清除覆盖
              </button>
            )}
          </div>
          {templateError && (
            <div style={{ background: 'var(--af-danger-soft)', color: 'var(--af-danger)', borderRadius: 4, padding: 6 }}>{templateError}</div>
          )}
        </div>
      </details>

      {staticService && status?.remotePreview?.eligible && (
        <RemotePreviewControl
          ticket={ticket}
          paired={status.remotePreview.paired}
          envStatus={lease?.status}
          localUrl={localPreviewUrl}
          onChanged={onChanged}
          onOpenSharing={onOpenSharing}
        />
      )}

      {lease && !noPreview && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div>
            <span style={{ opacity: 0.6 }}>状态：</span>
            <span style={{ color: lease.status === 'active' ? 'var(--af-ok)' : lease.status === 'failed' ? 'var(--af-danger)' : 'var(--af-warn)', fontWeight: 600 }}>
              {STATUS_LABEL[lease.status] ?? lease.status}
            </span>
            {lease.keep && <span style={{ opacity: 0.6, marginLeft: 6 }}>已标记保留（不自动回收）</span>}
            {status?.preview?.stale && (
              <span
                title={`预览部署于 ${status.preview.previewCommit.slice(0, 12)}，当前 HEAD ${status.preview.headCommit.slice(0, 12)}；重新部署预览后更新`}
                style={{ color: 'var(--af-warn)', marginLeft: 6, cursor: 'help' }}
                data-testid="preview-stale"
              >
                预览滞后
              </span>
            )}
          </div>
          {(lease.services ?? []).map((s) => (
            <div key={s.name} style={mono}>
              服务 {s.name} · 端口 {s.port}
              {s.url ? ` · ${s.url}` : ''}
            </div>
          ))}
          {lease.db && (
            <div style={mono}>
              独立库 {lease.db.name}
              {lease.db.dsn ? ` · ${lease.db.dsn}` : ''}
              {lease.db.path ? ` · ${lease.db.path}` : ''}
            </div>
          )}
          {lease.device && (
            <div style={mono}>
              设备 {DEVICE_KIND_LABEL[lease.device.kind] ?? lease.device.kind} {lease.device.serial || lease.device.udid || lease.device.avdName || ''}
              {lease.device.instanceIndex !== undefined ? `（实例 ${lease.device.instanceIndex}）` : ''}
              {lease.device.reversePorts?.length ? ` · reverse ${lease.device.reversePorts.join('、')}` : ''}
            </div>
          )}
          {lease.online && (
            <div>
              线上环境 {lease.online.name}
              {lease.online.baseUrl ? ` · ${lease.online.baseUrl}` : ''}
            </div>
          )}
          {(lease.queue ?? []).map((q) => (
            <div key={q.resource} style={{ color: 'var(--af-warn)' }}>
              {q.resource === 'real-device' && !status?.exclusive['real-device'].holder
                ? '等待真机连接（设备离线；连上后自动开通）'
                : `排队等 ${RESOURCE_LABEL[q.resource]} ${position(q.resource)}`}
            </div>
          ))}
          {lease.error && (
            <div style={{ background: 'var(--af-danger-soft)', color: 'var(--af-danger)', borderRadius: 4, padding: 6 }}>{lease.error}</div>
          )}
          {(lease.steps ?? []).length > 0 && (
            <details style={{ marginTop: 2 }}>
              <summary style={{ cursor: 'pointer', opacity: 0.7 }}>步骤日志（{(lease.steps ?? []).length}）</summary>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1, marginTop: 4, maxHeight: 180, overflow: 'auto' }}>
                {(lease.steps ?? []).slice(-30).map((s, i) => (
                  <div key={`${s.at}-${i}`} style={{ fontSize: 11, opacity: 0.85 }}>
                    <span style={{ color: s.ok ? 'var(--af-ok)' : 'var(--af-danger)' }}>{s.ok ? '✓' : '✗'}</span> {s.name}
                    {s.detail ? <span style={{ opacity: 0.6 }}> · {s.detail}</span> : null}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {configured && !noPreview && (!lease || lease.status === 'released' || lease.status === 'failed') && (
        <button type="button" style={btn} disabled={busy} onClick={() => void acquire()}>
          {busy ? '申请中…' : '申请测试环境'}
        </button>
      )}
      {busy && !noPreview && <div style={{ opacity: 0.6 }}>正在申请测试环境…</div>}
      {autoError && !noPreview && (
        <div style={{ background: 'var(--af-danger-soft)', color: 'var(--af-danger)', borderRadius: 4, padding: 6 }}>{autoError}</div>
      )}
    </div>
  )
}
