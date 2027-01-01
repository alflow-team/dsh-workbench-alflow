// M13 测试环境模板：解析 / 校验 / 变量渲染（01 §20.2）。
// 只替换我们自己认识的 ${VAR}；命令里 shell 自己的 ${VAR} 原样保留，避免把用户的脚本改坏。
import {
  DEFAULT_ENV_PORT_POOL,
  type EnvDbDef,
  type EnvDeviceDef,
  type EnvOnlineDef,
  type EnvServiceDef,
  type EnvTemplate,
} from '../domain/types'

export const TEMPLATE_VARS = [
  'TICKET_NUMBER',
  'TICKET_ID',
  'PROJECT_ID',
  'WORKTREE',
  'PORT',
  'SERVICE_NAME',
  'DB_NAME',
  'DEVICE_SERIAL',
  'ADB_PORT',
  'ONLINE_NAME',
  'ONLINE_BASE_URL',
] as const

export type TemplateVarName = (typeof TEMPLATE_VARS)[number]
export type TemplateVars = Partial<Record<TemplateVarName, string | number>> & Record<string, string | number | undefined>

/** 关联仓库 worktree 的稳定模板变量名，例如 example-workbench → REPO_WORKTREE_EXAMPLE_WORKBENCH。 */
export function repositoryWorktreeVar(relativePath: string): string {
  const key = relativePath
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .join('_')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return `REPO_WORKTREE_${key || 'REPOSITORY'}`
}

/** 渲染模板：未知变量原样保留（shell 自己的 ${VAR} 不能被我们吃掉）。 */
export function renderTemplate(text: string, vars: TemplateVars): string {
  return text.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (whole, name: string) => {
    const value = vars[name as TemplateVarName]
    // 除内置变量外，也允许环境层注入动态变量（如关联仓库 REPO_WORKTREE_*）。
    // 不在 vars 里的 ${SHELL_VAR} 仍原样保留，交给 shell 自己展开。
    return value === undefined || value === null ? whole : String(value)
  })
}

export function portPoolOf(template?: EnvTemplate): { from: number; count: number } {
  const pool = template?.portPool
  if (!pool) return { ...DEFAULT_ENV_PORT_POOL }
  return { from: pool.from, count: pool.count }
}

/**
 * 模板里的命令 / 文件是否必须落在 worktree 里执行。
 * 没有这些资源时（例如只申请设备或线上），不准备 worktree 也能开通。
 */
export function envTemplateNeedsWorktree(template?: EnvTemplate): boolean {
  if (!template) return false
  return !!(template.services?.length || template.db || template.device?.apk || template.device?.appPath)
}

/**
 * #42 A1：合并后的有效模板是否显式声明「无验收预览」——没有服务 / 库 / 设备 / 线上任何可申请资源。
 *
 * 任务级覆盖 `{ services: [], device: { kind: 'none' } }` 会以 `services: []` 覆盖项目模板的
 * services（`envTemplateFor` 按顶层浅合并）；本函数判断合并结果，不区分声明来自项目还是任务。
 * 没有模板（undefined）不算声明无预览——保持既有「没配模板」的行为。
 */
export function envTemplateIsNoPreview(template?: EnvTemplate): boolean {
  if (!template) return false
  const device = template.device
  const hasDevice = !!device && device.kind !== 'none'
  return !template.services?.length && !template.db && !hasDevice && !template.online
}

/** 库名：渲染后只留安全字符，截到 63（PostgreSQL 标识符上限）。 */
export function dbNameFor(def: EnvDbDef | undefined, vars: TemplateVars): string {
  const pattern = def?.namePattern?.trim() || 'alflow_t${TICKET_NUMBER}'
  const name = renderTemplate(pattern, vars).replace(/[^A-Za-z0-9_.-]/g, '_')
  return (name || 'alflow_env').slice(0, 63)
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/
const SERIAL_RE = /^[A-Za-z0-9.:_-]{1,64}$/
const isInt = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max
const str = (v: unknown, max = 2000): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
// 这个模块也被浏览器 bundle 引用，不能 import node:path；同时识别 POSIX、盘符和 UNC。
const absolutePath = (v: string): boolean => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(v)
/** 相对路径模板：不允许绝对路径与 ..（防止写到 worktree 之外）。 */
const relPath = (v: unknown): string | undefined => {
  const s = str(v, 400)
  if (!s) return undefined
  if (absolutePath(s) || s.startsWith('~') || s.split(/[\\/]/).includes('..')) return undefined
  return s
}

export interface ParsedEnvTemplate {
  /** 收敛后的模板：非法字段直接丢掉，不会带着坏数据落盘。 */
  template: EnvTemplate
  /** 被丢掉的字段与原因；setter 用它决定 422，store 收敛时忽略。 */
  errors: string[]
}

/** 解析 + 收敛 + 收集错误。纯函数，store 与 service 共用。 */
export function parseEnvTemplate(raw: unknown): ParsedEnvTemplate {
  const errors: string[] = []
  const template: EnvTemplate = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { template, errors: raw === undefined || raw === null ? [] : ['模板必须是一个对象。'] }
  }
  const o = raw as Record<string, unknown>

  if (o.portPool !== undefined) {
    const p = o.portPool as Record<string, unknown> | null
    if (!p || typeof p !== 'object') errors.push('portPool 必须是 { from, count }。')
    else if (!isInt(p.from, 1024, 65535) || !isInt(p.count, 1, 200)) errors.push('portPool.from 需在 1024–65535，count 需在 1–200。')
    else if ((p.from as number) + (p.count as number) - 1 > 65535) errors.push('portPool 超出 65535。')
    else template.portPool = { from: p.from as number, count: p.count as number }
  }

  if (o.services !== undefined) {
    if (!Array.isArray(o.services)) errors.push('services 必须是数组。')
    else {
      const seen = new Set<string>()
      const services: EnvServiceDef[] = []
      for (const [i, item] of o.services.entries()) {
        const s = (item ?? {}) as Record<string, unknown>
        const name = str(s.name, 32)
        const start = str(s.start, 4000)
        if (!name || !NAME_RE.test(name)) {
          errors.push(`services[${i}].name 非法（字母数字下划线短横，≤32）。`)
          continue
        }
        if (seen.has(name)) {
          errors.push(`services[${i}].name 重复：${name}`)
          continue
        }
        if (!start) {
          errors.push(`services[${i}].start 不能为空。`)
          continue
        }
        if (s.port !== undefined && !isInt(s.port, 1024, 65535)) {
          errors.push(`services[${i}].port 需在 1024–65535。`)
          continue
        }
        if (s.healthTimeoutSec !== undefined && !isInt(s.healthTimeoutSec, 1, 600)) {
          errors.push(`services[${i}].healthTimeoutSec 需在 1–600。`)
          continue
        }
        seen.add(name)
        // #150 D16：静态产物目录（相对 worktree）——只能声明 worktree 内的相对路径，不能以 / 开头、不能含 ..。
        let staticDir: string | undefined
        if (s.staticDir !== undefined) {
          staticDir = relPath(s.staticDir)
          // 中-2：`.` / `./` / `./site` / `site/.` 会把 worktree 根（.env / .git / node_modules）当上传目录；
          // 每段都必须是非空、非 `.` 的名字。
          if (!staticDir || staticDir.split(/[\\/]/).some((seg) => seg === '' || seg === '.')) {
            errors.push(`services[${i}].staticDir 必须是 worktree 内的相对路径（不能绝对路径 / .. / . 段）。`)
            continue
          }
        }
        services.push({
          name,
          start,
          ...(staticDir ? { staticDir } : {}),
          ...(str(s.health, 500) ? { health: str(s.health, 500) } : {}),
          ...(s.port !== undefined ? { port: s.port as number } : {}),
          ...(s.healthTimeoutSec !== undefined ? { healthTimeoutSec: s.healthTimeoutSec as number } : {}),
        })
      }
      // #42 A1：显式传入 `services: []` 要保留成空数组，合并时才能盖掉项目模板的 services
      // （任务级覆盖按顶层字段浅合并）。全部条目都不合法时仍不写入空数组，交给 errors 拒绝。
      if (services.length || o.services.length === 0) template.services = services
    }
  }

  if (o.db !== undefined) {
    const d = (o.db ?? {}) as Record<string, unknown>
    const kind = d.kind
    if (kind !== 'command' && kind !== 'sqlite') errors.push('db.kind 只能是 command 或 sqlite。')
    else {
      const db: EnvDbDef = { kind }
      const namePattern = str(d.namePattern, 200)
      if (namePattern) {
        if (/[^A-Za-z0-9_$\{\}.-]/.test(namePattern)) errors.push('db.namePattern 只能包含字母数字下划线短横点与 ${VAR}。')
        else db.namePattern = namePattern
      }
      const dsnPattern = str(d.dsnPattern, 500)
      if (dsnPattern) db.dsnPattern = dsnPattern
      if (kind === 'command') {
        const create = str(d.create, 4000)
        if (!create) errors.push('db.kind=command 时 db.create 必填。')
        else db.create = create
        const exists = str(d.exists, 4000)
        if (exists) db.exists = exists
        const drop = str(d.drop, 4000)
        if (drop) db.drop = drop
        if (d.init !== undefined) {
          if (!Array.isArray(d.init)) errors.push('db.init 必须是字符串数组。')
          else {
            const init = d.init.map((c) => str(c, 4000)).filter((c): c is string => !!c)
            if (init.length !== d.init.length) errors.push('db.init 里有空命令。')
            if (init.length > 20) errors.push('db.init 最多 20 条。')
            if (init.length) db.init = init.slice(0, 20)
          }
        }
      } else {
        const pathPattern = relPath(d.pathPattern)
        if (d.pathPattern !== undefined && !pathPattern) errors.push('db.pathPattern 必须是 worktree 内的相对路径（不能绝对路径 / ..）。')
        if (pathPattern) db.pathPattern = pathPattern
      }
      template.db = db
    }
  }

  if (o.device !== undefined) {
    const d = (o.device ?? {}) as Record<string, unknown>
    // 只写 deviceId 时 kind 可以省略，开通前由设备注册表补齐。
    const kind = d.kind ?? (d.deviceId !== undefined ? 'none' : undefined)
    if (kind !== 'mumu' && kind !== 'real' && kind !== 'avd' && kind !== 'ios-simulator' && kind !== 'none') {
      errors.push('device.kind 只能是 mumu / real / avd / ios-simulator / none。')
    }
    else {
      const device: EnvDeviceDef = { kind }
      if (d.deviceId !== undefined) {
        const id = str(d.deviceId, 120)
        if (!id) errors.push('device.deviceId 非法。')
        else device.deviceId = id
      }
      if (d.label !== undefined) {
        const label = str(d.label, 120)
        if (label) device.label = label
      }
      if (d.baseIndex !== undefined) {
        if (!isInt(d.baseIndex, 0, 63)) errors.push('device.baseIndex 需在 0–63。')
        else device.baseIndex = d.baseIndex as number
      }
      if (d.shared !== undefined) {
        if (typeof d.shared !== 'boolean') errors.push('device.shared 必须是布尔值。')
        else device.shared = d.shared
      }
      if (d.serial !== undefined) {
        const serial = str(d.serial, 64)
        if (!serial || !SERIAL_RE.test(serial)) errors.push('device.serial 非法。')
        else device.serial = serial
      }
      if (d.udid !== undefined) {
        const udid = str(d.udid, 120)
        if (!udid) errors.push('device.udid 非法。')
        else device.udid = udid
      }
      if (d.avdName !== undefined) {
        const name = str(d.avdName, 120)
        if (!name) errors.push('device.avdName 非法。')
        else device.avdName = name
      }
      if (d.adbPort !== undefined) {
        if (!isInt(d.adbPort, 1, 65535)) errors.push('device.adbPort 需在 1–65535。')
        else device.adbPort = d.adbPort as number
      }
      for (const key of ['adbPath', 'mumuTool', 'emulatorPath', 'simctlPath'] as const) {
        const value = str(d[key], 1024)
        if (d[key] !== undefined && (!value || !absolutePath(value))) errors.push(`device.${key} 必须是绝对路径。`)
        else if (value) device[key] = value
      }
      if (d.packageName !== undefined) {
        const pkg = str(d.packageName, 200)
        if (!pkg || !PACKAGE_RE.test(pkg)) errors.push('device.packageName 非法（形如 com.example.app）。')
        else device.packageName = pkg
      }
      if (d.apk !== undefined) {
        const apk = relPath(d.apk)
        if (!apk) errors.push('device.apk 必须是 worktree 内的相对路径（不能绝对路径 / ..）。')
        else device.apk = apk
      }
      if (d.appPath !== undefined) {
        const appPath = relPath(d.appPath)
        if (!appPath) errors.push('device.appPath 必须是 worktree 内的相对路径（不能绝对路径 / ..）。')
        else device.appPath = appPath
      }
      if (d.bundleId !== undefined) {
        const bundleId = str(d.bundleId, 200)
        if (!bundleId || !/^[A-Za-z0-9.-]+$/.test(bundleId)) errors.push('device.bundleId 非法。')
        else device.bundleId = bundleId
      }
      if (d.reverse !== undefined) {
        if (typeof d.reverse !== 'boolean') errors.push('device.reverse 必须是布尔值。')
        else device.reverse = d.reverse
      }
      template.device = device
    }
  }

  if (o.online !== undefined) {
    const d = (o.online ?? {}) as Record<string, unknown>
    const online: EnvOnlineDef = {}
    if (d.name !== undefined) {
      const name = str(d.name, 32)
      if (!name || !NAME_RE.test(name)) errors.push('online.name 非法（字母数字下划线短横，≤32）。')
      else online.name = name
    }
    if (d.baseUrl !== undefined) {
      const url = str(d.baseUrl, 500)
      if (!url || !/^https?:\/\//.test(url)) errors.push('online.baseUrl 必须是 http(s):// 开头。')
      else online.baseUrl = url
    }
    if (d.secretKeys !== undefined) {
      if (!Array.isArray(d.secretKeys)) errors.push('online.secretKeys 必须是字符串数组。')
      else {
        const keys = d.secretKeys.map((k) => str(k, 64)).filter((k): k is string => !!k)
        if (keys.some((k) => !KEY_RE.test(k))) errors.push('online.secretKeys 里有非法 key。')
        else if (keys.length) online.secretKeys = keys.slice(0, 20)
      }
    }
    const notes = str(d.notes, 500)
    if (notes) online.notes = notes
    template.online = online
  }

  return { template, errors }
}

/** 库名 / 路径等是否安全（不越出 worktree、不含 shell 元字符）。 */
export function isSafeDbName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(name)
}
