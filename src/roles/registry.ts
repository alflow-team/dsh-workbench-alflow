// 角色注册表：内置角色来自随包的 roles/default.json（只读），自定义角色持久化到数据目录 roles/user.json。
// 角色 systemPrompt 是数据：注入 TaskEnvelope.context.rolePrompt，再由 domain/launch 拼成子代理 prompt 的开头段落
//（平台 subagent 的 system prompt 插件层改不了，见 01 §19 D10）。

import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { renameWithRetry } from '../utils/rename-retry'

export interface RoleModelConfig {
  /** 模型提供方 id（与 DSH modelCatalog 的 group.id 一致） */
  provider: string
  /** 模型 id（与 DSH modelCatalog 的 model.id 一致） */
  model: string
  /** 可选思考档位（如 low / medium / high） */
  effort?: string
}

export interface RoleDef {
  /** 角色 id，也是模板里 assigneeRole 的取值，如 developer */
  role: string
  label: string
  description: string
  aliases: string[]
  isSystem: boolean
  projectTypeId: string
  systemPrompt: string
  permissions: string[]
  /** 该角色默认使用的大模型配置；未配置时跟随 DSH 当前默认模型。 */
  model?: RoleModelConfig
  /** 同任务、同角色、同节点再次派发时，默认建议新开子代理（false/缺省 = 建议复用）。 */
  newChildDefault?: boolean
}

export interface ProjectTypeDef {
  id: string
  name: string
  description: string
}

interface BuiltinFile {
  version?: string
  projectTypes: { id: string; name: string; description: string; roles: Record<string, unknown>[] }[]
  systemRoles?: Record<string, unknown>[]
}

interface UserFile {
  version: 1
  roles: RoleDef[]
  /** 按角色 id 覆盖大模型（内置角色与自定义角色通用）。 */
  roleModels?: Record<string, RoleModelConfig>
  /** 按角色 id 覆盖「再次派发默认新开」（内置角色与自定义角色通用）。 */
  roleExecutions?: Record<string, boolean>
  /** 内置角色的覆盖层：只存用户改过的字段，升级时不会被包内 default.json 覆盖。 */
  roleOverrides?: Record<string, RoleOverride>
}

export type RoleOverride = Partial<Pick<RoleDef, 'label' | 'description' | 'aliases' | 'systemPrompt' | 'permissions'>>

export interface SharedRoleState {
  roles: RoleDef[]
  roleOverrides: Record<string, RoleOverride>
}

const text = (v: unknown, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : '')
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => text(x, 120)).filter(Boolean) : [])

export function normalizeRoleModel(raw: unknown): RoleModelConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const provider = text(o.provider, 120).trim()
  const model = text(o.model, 160).trim()
  if (!provider || !model) return undefined
  const effort = text(o.effort, 60).trim()
  return { provider, model, ...(effort ? { effort } : {}) }
}

function normalizeRole(raw: Record<string, unknown>, projectTypeId: string, isSystem: boolean): RoleDef | null {
  const role = text(raw.role, 60).trim()
  if (!role || !/^[a-z0-9_-]+$/i.test(role)) return null
  const model = normalizeRoleModel(raw.model)
  return {
    role,
    label: text(raw.label, 60).trim() || role,
    description: text(raw.description, 500),
    aliases: list(raw.aliases),
    isSystem,
    projectTypeId,
    systemPrompt: text(raw.systemPrompt, 12_000),
    permissions: list(raw.permissions),
    ...(model ? { model } : {}),
    ...(typeof raw.newChildDefault === 'boolean' ? { newChildDefault: raw.newChildDefault } : {}),
  }
}

export class RoleRegistry {
  private constructor(
    readonly projectTypes: ProjectTypeDef[],
    private readonly builtin: RoleDef[],
    private readonly userFile: string,
    private user: RoleDef[] = [],
    private roleModels: Record<string, RoleModelConfig> = {},
    private roleExecutions: Record<string, boolean> = {},
    private roleOverrides: Record<string, RoleOverride> = {},
  ) {}

  /** 从随包 roles/ 目录读 default.json（启动时同步读一次，小文件）。 */
  static loadBuiltinSync(rolesDir: string, userFile: string): RoleRegistry {
    const raw = JSON.parse(readFileSync(join(rolesDir, 'default.json'), 'utf8')) as BuiltinFile
    const projectTypes: ProjectTypeDef[] = []
    const roles: RoleDef[] = []
    for (const pt of raw.projectTypes ?? []) {
      const id = text(pt?.id, 60).trim()
      if (!id) continue
      projectTypes.push({ id, name: text(pt.name, 60) || id, description: text(pt.description, 500) })
      for (const r of pt.roles ?? []) {
        const def = normalizeRole(r, id, true)
        if (def) roles.push(def)
      }
    }
    for (const r of raw.systemRoles ?? []) {
      const def = normalizeRole(r, 'system', true)
      if (def) roles.push(def)
    }
    return new RoleRegistry(projectTypes, roles, userFile)
  }

  private async loadUser(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.userFile, 'utf8')) as Partial<UserFile>
      this.user = Array.isArray(parsed.roles)
        ? parsed.roles.map((r) => normalizeRole(r as unknown as Record<string, unknown>, r.projectTypeId || 'custom', false)).filter((r): r is RoleDef => r !== null)
        : []
      const models: Record<string, RoleModelConfig> = {}
      if (parsed.roleModels && typeof parsed.roleModels === 'object') {
        for (const [k, v] of Object.entries(parsed.roleModels)) {
          const key = text(k, 60).trim()
          const norm = normalizeRoleModel(v)
          if (key && norm) models[key] = norm
        }
      }
      this.roleModels = models
      const executions: Record<string, boolean> = {}
      if (parsed.roleExecutions && typeof parsed.roleExecutions === 'object') {
        for (const [k, v] of Object.entries(parsed.roleExecutions)) {
          const key = text(k, 60).trim()
          if (key && typeof v === 'boolean') executions[key] = v
        }
      }
      this.roleExecutions = executions
      const overrides: Record<string, RoleOverride> = {}
      if (parsed.roleOverrides && typeof parsed.roleOverrides === 'object') {
        for (const [k, v] of Object.entries(parsed.roleOverrides)) {
          const key = text(k, 60).trim()
          if (!key || !v || typeof v !== 'object') continue
          const o = v as Record<string, unknown>
          const override: RoleOverride = {}
          if (typeof o.label === 'string') override.label = o.label.trim().slice(0, 60)
          if (typeof o.description === 'string') override.description = o.description.slice(0, 500)
          if (Array.isArray(o.aliases)) override.aliases = list(o.aliases)
          if (typeof o.systemPrompt === 'string') override.systemPrompt = o.systemPrompt.slice(0, 12_000)
          if (Array.isArray(o.permissions)) override.permissions = list(o.permissions)
          if (Object.keys(override).length) overrides[key] = override
        }
      }
      this.roleOverrides = overrides
    } catch {
      this.user = []
      this.roleModels = {}
      this.roleExecutions = {}
      this.roleOverrides = {}
    }
  }

  private async saveUser(): Promise<void> {
    await mkdir(join(this.userFile, '..'), { recursive: true })
    const tmp = `${this.userFile}.${process.pid}.tmp`
    const payload: UserFile = {
      version: 1,
      roles: this.user,
      ...(Object.keys(this.roleModels).length ? { roleModels: this.roleModels } : {}),
      ...(Object.keys(this.roleExecutions).length ? { roleExecutions: this.roleExecutions } : {}),
      ...(Object.keys(this.roleOverrides).length ? { roleOverrides: this.roleOverrides } : {}),
    }
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    await renameWithRetry(tmp, this.userFile)
  }

  private withModel(r: RoleDef): RoleDef {
    const model = this.roleModels[r.role]
    const execution = this.roleExecutions[r.role]
    const override = this.roleOverrides[r.role]
    return {
      ...(override ? { ...r, ...override } : r),
      ...(model ? { model } : {}),
      ...(execution !== undefined ? { newChildDefault: execution } : {}),
    }
  }

  /** 跨设备共享部分：自定义角色定义和内置角色覆盖；模型与 execution 偏好跟本机 provider 绑定，不同步。 */
  async sharedState(): Promise<SharedRoleState> {
    await this.loadUser()
    return {
      roles: this.user.map((role) => {
        const { model: _model, newChildDefault: _execution, ...shared } = role
        return { ...shared, aliases: [...shared.aliases], permissions: [...shared.permissions] }
      }),
      roleOverrides: Object.fromEntries(
        Object.entries(this.roleOverrides).map(([key, value]) => [key, {
          ...value,
          ...(value.aliases ? { aliases: [...value.aliases] } : {}),
          ...(value.permissions ? { permissions: [...value.permissions] } : {}),
        }]),
      ),
    }
  }

  /** 应用远端共享角色，同时保留本机 roleModels / roleExecutions。 */
  async applyShared(raw: unknown): Promise<void> {
    await this.loadUser()
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const input = raw as { roles?: unknown; roleOverrides?: unknown }
    const roles: RoleDef[] = []
    for (const item of Array.isArray(input.roles) ? input.roles : []) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const record = { ...(item as Record<string, unknown>) }
      delete record.model
      delete record.newChildDefault
      const normalized = normalizeRole(record, text(record.projectTypeId, 60) || 'custom', false)
      if (normalized) roles.push(normalized)
    }
    const overrides: Record<string, RoleOverride> = {}
    if (input.roleOverrides && typeof input.roleOverrides === 'object' && !Array.isArray(input.roleOverrides)) {
      for (const [key, value] of Object.entries(input.roleOverrides as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const source = value as Record<string, unknown>
        const override: RoleOverride = {}
        if (typeof source.label === 'string') override.label = source.label.trim().slice(0, 60)
        if (typeof source.description === 'string') override.description = source.description.slice(0, 500)
        if (Array.isArray(source.aliases)) override.aliases = list(source.aliases)
        if (typeof source.systemPrompt === 'string') override.systemPrompt = source.systemPrompt.slice(0, 12_000)
        if (Array.isArray(source.permissions)) override.permissions = list(source.permissions)
        if (Object.keys(override).length) overrides[text(key, 60)] = override
      }
    }
    this.user = roles
    this.roleOverrides = overrides
    await this.saveUser()
  }

  /** 全部角色（内置 + 自定义），可按项目类型筛选。 */
  async list(projectTypeId?: string): Promise<RoleDef[]> {
    await this.loadUser()
    // 若老 user.json 里已有与内置同名的角色（如早期手工添加的 ui_designer），以内置为准去重，保留 roleModels 覆盖。
    const builtinIds = new Set(this.builtin.map((r) => r.role.toLowerCase()))
    const custom = this.user.filter((r) => !builtinIds.has(r.role.toLowerCase()))
    const all = [...this.builtin, ...custom].map((r) => this.withModel(r))
    return projectTypeId ? all.filter((r) => r.projectTypeId === projectTypeId) : all
  }

  /** 按 id 或别名查角色。 */
  async get(idOrAlias?: string): Promise<RoleDef | undefined> {
    if (!idOrAlias) return undefined
    const key = idOrAlias.trim().toLowerCase()
    const all = await this.list()
    return all.find((r) => r.role.toLowerCase() === key || r.aliases.some((a) => a.toLowerCase() === key))
  }

  async create(input: { role?: string; label: string; description?: string; aliases?: string[]; projectTypeId: string; systemPrompt: string; permissions?: string[]; model?: RoleModelConfig | null }): Promise<RoleDef> {
    await this.loadUser()
    const role = (input.role || input.label).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 60)
    if (!/^[a-z0-9_-]+$/.test(role)) throw new Error(`角色 id 非法：${role || '(空)'}`)
    if (await this.get(role)) throw new Error(`角色已存在：${role}`)
    const model = input.model ? normalizeRoleModel(input.model) : undefined
    const def: RoleDef = {
      role,
      label: input.label.trim().slice(0, 60) || role,
      description: (input.description ?? '').slice(0, 500),
      aliases: (input.aliases ?? []).map((a) => a.trim().slice(0, 60)).filter(Boolean),
      isSystem: false,
      projectTypeId: input.projectTypeId,
      systemPrompt: input.systemPrompt.slice(0, 12_000),
      permissions: (input.permissions ?? []).map((p) => p.trim().slice(0, 60)).filter(Boolean),
      ...(model ? { model } : {}),
    }
    this.user.push(def)
    if (model) this.roleModels[role] = model
    await this.saveUser()
    return this.withModel(def)
  }

  /**
   * 删除已知的测试角色（08 Q6：安全审查员 / 标记审查员 / M13 冒烟角色）。
   * 只动自定义角色；返回实际删掉的 role id。内置角色不受影响。
   */
  async pruneTestRoles(ids: string[]): Promise<string[]> {
    await this.loadUser()
    const drop = new Set(ids.map((x) => x.trim().toLowerCase()).filter(Boolean))
    const removed = this.user.filter((r) => drop.has(r.role.toLowerCase())).map((r) => r.role)
    if (!removed.length) return []
    this.user = this.user.filter((r) => !drop.has(r.role.toLowerCase()))
    await this.saveUser()
    return removed
  }

  async update(id: string, patch: Partial<Pick<RoleDef, 'label' | 'description' | 'aliases' | 'systemPrompt' | 'permissions' | 'projectTypeId'>> & { model?: RoleModelConfig | null }): Promise<RoleDef> {
    await this.loadUser()
    const custom = this.user.find((r) => r.role === id)
    const builtin = this.builtin.find((r) => r.role === id)
    const def = custom ?? builtin
    if (!def) throw new Error(`自定义角色不存在：${id}`)
    if (custom) {
      if (patch.label !== undefined) custom.label = patch.label.trim().slice(0, 60) || custom.label
      if (patch.description !== undefined) custom.description = patch.description.slice(0, 500)
      if (patch.aliases !== undefined) custom.aliases = patch.aliases.map((a) => a.trim().slice(0, 60)).filter(Boolean)
      if (patch.systemPrompt !== undefined) custom.systemPrompt = patch.systemPrompt.slice(0, 12_000)
      if (patch.permissions !== undefined) custom.permissions = patch.permissions.map((p) => p.trim().slice(0, 60)).filter(Boolean)
      if (patch.projectTypeId !== undefined) custom.projectTypeId = patch.projectTypeId
    } else {
      // 内置角色不改包内 default.json，只写覆盖层；升级后仍然生效。
      const override = this.roleOverrides[def.role] ?? {}
      if (patch.label !== undefined) override.label = patch.label.trim().slice(0, 60) || def.label
      if (patch.description !== undefined) override.description = patch.description.slice(0, 500)
      if (patch.aliases !== undefined) override.aliases = patch.aliases.map((a) => a.trim().slice(0, 60)).filter(Boolean)
      if (patch.systemPrompt !== undefined) override.systemPrompt = patch.systemPrompt.slice(0, 12_000)
      if (patch.permissions !== undefined) override.permissions = patch.permissions.map((p) => p.trim().slice(0, 60)).filter(Boolean)
      this.roleOverrides[def.role] = override
    }
    if (patch.model !== undefined) {
      const norm = patch.model ? normalizeRoleModel(patch.model) : undefined
      if (norm) {
        this.roleModels[def.role] = norm
        if (custom) def.model = norm
      } else {
        delete this.roleModels[def.role]
        if (custom) delete def.model
      }
    }
    await this.saveUser()
    return this.withModel(def)
  }

  /** 给任意角色（含内置角色与自定义角色）配置或清空默认大模型。 */
  async setModel(id: string, model: RoleModelConfig | null): Promise<RoleDef> {
    await this.loadUser()
    const key = id.trim()
    const target = [...this.builtin, ...this.user].find((r) => r.role === key)
    if (!target) throw new Error(`角色不存在：${id}`)
    if (model === null) {
      delete this.roleModels[target.role]
      if (!target.isSystem) delete target.model
    } else {
      const norm = normalizeRoleModel(model)
      if (!norm) throw new Error('模型配置无效：需要同时提供 provider 与 model。')
      this.roleModels[target.role] = norm
      if (!target.isSystem) target.model = norm
    }
    await this.saveUser()
    return this.withModel(target)
  }

  /** 给任意角色（含内置角色与自定义角色）配置「再次派发默认新开子代理」。 */
  async setExecution(id: string, newChildDefault: boolean): Promise<RoleDef> {
    await this.loadUser()
    const key = id.trim()
    const target = [...this.builtin, ...this.user].find((r) => r.role === key)
    if (!target) throw new Error(`角色不存在：${id}`)
    this.roleExecutions[target.role] = newChildDefault
    if (!target.isSystem) target.newChildDefault = newChildDefault
    await this.saveUser()
    return this.withModel(target)
  }

  async delete(id: string): Promise<void> {
    await this.loadUser()
    const before = this.user.length
    this.user = this.user.filter((r) => r.role !== id)
    if (this.user.length === before) {
      if ((await this.get(id))?.isSystem) throw new Error(`内置角色不能删除：${id}`)
      throw new Error(`自定义角色不存在：${id}`)
    }
    delete this.roleModels[id]
    await this.saveUser()
  }
}
