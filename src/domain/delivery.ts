// 交付配置（项目类型 / 部署目标 / 构建信息）的解析、收敛与校验。
// 只处理非敏感配置：secret 只允许写引用名，值永远不进入这份配置。
import type { DeliverableKind, DeliveryTarget, ProjectDeliveryConfig, ProjectType } from './types'
import { isReleaseFeedUrlAllowed } from './release-feed-url'

const PROJECT_TYPES: readonly ProjectType[] = ['web', 'app', 'backend', 'library', 'other']
const DELIVERABLE_KINDS: readonly DeliverableKind[] = ['web', 'android', 'ios', 'backend', 'library', 'other']
const TARGET_KINDS: readonly DeliveryTarget['kind'][] = ['web', 'android', 'ios', 'backend', 'other']
const TARGET_ENVS: readonly NonNullable<DeliveryTarget['environment']>[] = ['staging', 'production']
const RELEASE_MODES: readonly NonNullable<DeliveryTarget['releaseMode']>[] = ['immediate', 'internal', 'store', 'manual']
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/

const str = (value: unknown, max = 2000): string | undefined => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined)

function parseBuild(raw: unknown, label: string, errors: string[]): ProjectDeliveryConfig['build'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${label} 必须是一个对象。`)
    return undefined
  }
  const b = raw as Record<string, unknown>
  const command = str(b.command, 4000)
  const artifact = str(b.artifact, 500)
  const versionCommand = str(b.versionCommand, 4000)
  const manifestPath = str(b.manifestPath, 500)
  const env: Record<string, string> = {}
  if (b.env !== undefined) {
    if (!b.env || typeof b.env !== 'object' || Array.isArray(b.env)) errors.push(`${label}.env 必须是对象。`)
    else {
      for (const [key, value] of Object.entries(b.env as Record<string, unknown>)) {
        if (!KEY_RE.test(key) || typeof value !== 'string') {
          errors.push(`${label}.env.${key} 非法（key 需字母数字下划线，值需字符串）。`)
          continue
        }
        env[key] = value.slice(0, 1000)
      }
    }
  }
  if (!command && !artifact && !versionCommand && !manifestPath && !Object.keys(env).length) return undefined
  return {
    ...(command ? { command } : {}),
    ...(artifact ? { artifact } : {}),
    ...(versionCommand ? { versionCommand } : {}),
    ...(manifestPath ? { manifestPath } : {}),
    ...(Object.keys(env).length ? { env } : {}),
  }
}

const RELEASE_CHECK_KEYS = new Set(['repositoryId', 'versionPath', 'updateFeedUrl'])

/**
 * #158：建发版票版本硬检查的来源配置。B1：必须在这里解析并放进返回的 config——setProjectDelivery
 * 用 parse 结果整体替换 project.delivery，漏掉这个分支就等于这个字段永远存不进去。
 * 只接受对象；三个字段都非空、限长；repositoryId 由 create_ticket 解析不到时 fail-closed；
 * versionPath 必须是仓库内相对路径；updateFeedUrl 只接受 https: / data:application/json（L2）。
 */
function parseReleaseCheck(raw: unknown, errors: string[]): ProjectDeliveryConfig['releaseCheck'] {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('releaseCheck 必须是一个对象。')
    return undefined
  }
  const rc = raw as Record<string, unknown>
  for (const key of Object.keys(rc)) {
    if (!RELEASE_CHECK_KEYS.has(key)) errors.push(`releaseCheck 含未知字段：${key}（只接受 repositoryId / versionPath / updateFeedUrl）。`)
  }
  const parsed: NonNullable<ProjectDeliveryConfig['releaseCheck']> = {}
  const text = (value: unknown, max: number, label: string): string | undefined => {
    if (typeof value !== 'string' || !value.trim()) {
      errors.push(`releaseCheck.${label} 必须是非空字符串。`)
      return undefined
    }
    const trimmed = value.trim()
    if (trimmed.length > max) {
      errors.push(`releaseCheck.${label} 过长（≤${max} 字符）。`)
      return undefined
    }
    return trimmed
  }
  if (rc.repositoryId !== undefined) {
    const repositoryId = text(rc.repositoryId, 128, 'repositoryId')
    if (repositoryId) parsed.repositoryId = repositoryId
  }
  if (rc.versionPath !== undefined) {
    const versionPath = text(rc.versionPath, 500, 'versionPath')
    if (versionPath) {
      if (versionPath.startsWith('/') || versionPath.startsWith('\\') || /[\u0000-\u001f\u007f]/.test(versionPath) || versionPath.split(/[\\/]/).includes('..')) {
        errors.push('releaseCheck.versionPath 必须是仓库内的相对路径（不能以 / 开头、不能含 .. 或控制字符）。')
      } else parsed.versionPath = versionPath
    }
  }
  if (rc.updateFeedUrl !== undefined) {
    const updateFeedUrl = text(rc.updateFeedUrl, 500, 'updateFeedUrl')
    if (updateFeedUrl) {
      if (!isReleaseFeedUrlAllowed(updateFeedUrl)) errors.push('releaseCheck.updateFeedUrl 只接受 https:// 地址（测试 / 离线可用 data:application/json）。')
      else parsed.updateFeedUrl = updateFeedUrl
    }
  }
  return Object.keys(parsed).length ? parsed : undefined
}

/** 旧配置只有 projectType 时，映射成一个交付物；app 先按 android 处理，用户可再补 ios。 */
export function deliverableOfProjectType(type: ProjectType): DeliverableKind {
  return type === 'app' ? 'android' : type
}

/** 交付物 → 项目类型：有 android/ios 就是 app；否则取第一个可识别类型。 */
export function projectTypeOf(deliverables: readonly DeliverableKind[]): ProjectType {
  if (deliverables.includes('android') || deliverables.includes('ios')) return 'app'
  if (deliverables.includes('web')) return 'web'
  if (deliverables.includes('backend')) return 'backend'
  if (deliverables.includes('library')) return 'library'
  return 'other'
}

export interface ParsedProjectDelivery {
  /** 收敛后的配置；undefined = 未配置 / 清空。 */
  config?: ProjectDeliveryConfig
  errors: string[]
}

/** 解析 + 收敛项目交付配置；非法字段直接报错，由 service 决定是否 422。 */
export function parseProjectDelivery(raw: unknown): ParsedProjectDelivery {
  const errors: string[] = []
  if (raw === undefined || raw === null) return { errors }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['交付配置必须是一个对象。'] }

  const o = raw as Record<string, unknown>
  const rawProjectType = o.projectType
  if (rawProjectType !== undefined && !PROJECT_TYPES.includes(rawProjectType as ProjectType)) {
    errors.push('projectType 必须是 web / app / backend / library / other。')
  }
  let deliverables: DeliverableKind[] | undefined
  if (o.deliverables !== undefined) {
    if (!Array.isArray(o.deliverables)) {
      errors.push('deliverables 必须是数组。')
    } else {
      const values = o.deliverables.filter((value): value is DeliverableKind => DELIVERABLE_KINDS.includes(value as DeliverableKind))
      if (values.length !== o.deliverables.length) errors.push('deliverables 里有非法值（web / android / ios / backend / library / other）。')
      deliverables = [...new Set(values)]
    }
  }
  let targets: DeliveryTarget[] | undefined
  if (o.targets !== undefined) {
    if (!Array.isArray(o.targets)) {
      errors.push('targets 必须是数组。')
    } else {
      if (o.targets.length > 20) errors.push('targets 最多 20 个。')
      const seen = new Set<string>()
      targets = []
      for (const [i, item] of o.targets.slice(0, 20).entries()) {
        const t = (item ?? {}) as Record<string, unknown>
        const id = str(t.id, 64)
        if (!id || !ID_RE.test(id)) {
          errors.push(`targets[${i}].id 非法（字母数字开头，可含 _ . -，≤64）。`)
          continue
        }
        if (seen.has(id)) {
          errors.push(`targets[${i}].id 重复：${id}`)
          continue
        }
        const kind = t.kind
        if (!TARGET_KINDS.includes(kind as DeliveryTarget['kind'])) {
          errors.push(`targets[${i}].kind 必须是 web / android / ios / backend / other。`)
          continue
        }
        const target: DeliveryTarget = { id, kind: kind as DeliveryTarget['kind'] }
        const label = str(t.label, 80)
        if (label) target.label = label
        if (t.environment !== undefined) {
          if (!TARGET_ENVS.includes(t.environment as NonNullable<DeliveryTarget['environment']>)) {
            errors.push(`targets[${i}].environment 必须是 staging / production。`)
          } else target.environment = t.environment as DeliveryTarget['environment']
        }
        if (t.releaseMode !== undefined) {
          if (!RELEASE_MODES.includes(t.releaseMode as NonNullable<DeliveryTarget['releaseMode']>)) {
            errors.push(`targets[${i}].releaseMode 必须是 immediate / internal / store / manual。`)
          } else target.releaseMode = t.releaseMode as DeliveryTarget['releaseMode']
        }
        for (const key of ['buildProfile', 'channel'] as const) {
          const value = str(t[key], 120)
          if (value) target[key] = value
        }
        if (t.url !== undefined) {
          const url = str(t.url, 500)
          if (!url || !/^https?:\/\//.test(url)) errors.push(`targets[${i}].url 必须是 http(s):// 开头。`)
          else target.url = url
        }
        for (const key of ['healthPath', 'versionPath'] as const) {
          const value = str(t[key], 500)
          if (value === undefined) continue
          if (!value.startsWith('/') && !/^https?:\/\//.test(value)) errors.push(`targets[${i}].${key} 必须以 / 开头，或是完整 http(s) URL。`)
          else target[key] = value
        }
        for (const key of ['deployCommand', 'installCommand', 'versionCommand', 'publishCommand', 'rollbackCommand'] as const) {
          const value = str(t[key], 4000)
          if (value) target[key] = value
        }
        const deviceSerial = str(t.deviceSerial, 128)
        if (deviceSerial) target.deviceSerial = deviceSerial
        const packageName = str(t.packageName, 200)
        if (packageName !== undefined) {
          if (!PACKAGE_RE.test(packageName)) errors.push(`targets[${i}].packageName 非法（形如 com.example.app）。`)
          else target.packageName = packageName
        }
        const authSecret = str(t.authSecret, 64)
        if (authSecret !== undefined) {
          if (!KEY_RE.test(authSecret)) errors.push(`targets[${i}].authSecret 非法（只允许字母数字下划线）。`)
          else target.authSecret = authSecret
        }
        seen.add(id)
        targets.push(target)
      }
    }
  }

  // 目标是交付物的唯一事实源：有目标就从目标推导，不再让用户在项目级重复选“交付物”。
  const targetDeliverables = [...new Set((targets ?? []).map((target) => target.kind as DeliverableKind))]
  const resolvedDeliverables = targetDeliverables.length
    ? targetDeliverables
    : deliverables?.length
      ? deliverables
      : rawProjectType !== undefined && PROJECT_TYPES.includes(rawProjectType as ProjectType)
        ? [deliverableOfProjectType(rawProjectType as ProjectType)]
        : []
  if (!resolvedDeliverables.length) errors.push('targets 或 deliverables 至少配一个。')
  const projectType = projectTypeOf(resolvedDeliverables)

  const build = o.build !== undefined ? parseBuild(o.build, 'build', errors) : undefined
  let buildProfiles: ProjectDeliveryConfig['buildProfiles']
  if (o.buildProfiles !== undefined) {
    if (!o.buildProfiles || typeof o.buildProfiles !== 'object' || Array.isArray(o.buildProfiles)) {
      errors.push('buildProfiles 必须是一个对象。')
    } else {
      buildProfiles = {}
      for (const [name, value] of Object.entries(o.buildProfiles as Record<string, unknown>)) {
        if (!ID_RE.test(name)) {
          errors.push(`buildProfiles 名称非法：${name}`)
          continue
        }
        const parsed = parseBuild(value, `buildProfiles.${name}`, errors)
        if (parsed) buildProfiles[name] = parsed
      }
    }
  }

  const releaseCheck = parseReleaseCheck(o.releaseCheck, errors)

  if (errors.length) return { errors }
  return {
    config: {
      projectType,
      deliverables: resolvedDeliverables,
      targets: targets ?? [],
      ...(build ? { build } : {}),
      ...(buildProfiles && Object.keys(buildProfiles).length ? { buildProfiles } : {}),
      ...(releaseCheck ? { releaseCheck } : {}),
    },
    errors,
  }
}

/** 活动流里的一句话摘要，不包含任何 secret 值。 */
export function describeDeliveryConfig(config?: ProjectDeliveryConfig): string {
  if (!config) return '未配置'
  const parts: string[] = [config.deliverables?.length ? config.deliverables.join(' / ') : config.projectType]
  if (config.targets.length) parts.push(`${config.targets.length} 个目标`)
  if (config.build?.artifact) parts.push('构建信息已配置')
  return parts.join(' · ')
}
