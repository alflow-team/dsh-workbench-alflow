// AlFlow 角色 skill：作为 DSH skill provider 按 Agent scope 暴露。
// 不能再用全局 skills.register：DSH 会把全局 catalog 注入每一个 Agent，包括
// 非 AlFlow 工作区的普通会话。provider 只对 AlFlow scope 返回候选，其他 scope 为空。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RoleDef, RoleRegistry } from '../roles/registry'
import { MAIN_INTAKE_SKILL } from './intake-seed'
import { TASK_REFERENCE_SPEC, TASK_REFERENCE_SPEC_MARKER } from '../domain/task-reference-spec'

/** 种子文本与 skill 注册共用同一份 skill 名字面量（#162）。 */
export const MAIN_ROLE_SKILL_NAME = MAIN_INTAKE_SKILL
export const ALFLOW_ROLE_SKILL_PROVIDER = 'alflow-role'
export const ALFLOW_ROLE_SKILL_RANK = 250
export const WORKFLOW_BUILDER_SKILL_NAME = 'alflow-workflow-builder'

export interface RuntimeSkillRegistrationLike {
  name: string
  description: string
  whenToUse?: string
  content: string
  source?: string
  provider?: string
  invocation?: { modelInvocable: boolean; userInvocable: boolean }
}

export interface RuntimeSkillLookupOptionsLike {
  cwd?: string
  scope?: unknown
  signal?: AbortSignal
}

export interface RuntimeSkillCandidateLike extends Omit<RuntimeSkillRegistrationLike, 'content'> {
  source: string
  provider: string
  rank: number
  locator: unknown
}

export interface RuntimeSkillProviderLike {
  name: string
  list(options: RuntimeSkillLookupOptionsLike): Promise<readonly RuntimeSkillCandidateLike[]>
  get(
    candidate: RuntimeSkillCandidateLike,
    options: RuntimeSkillLookupOptionsLike,
  ): Promise<RuntimeSkillRegistrationLike | undefined>
}

export interface RuntimeSkillProviderControlLike {
  invalidate(): void
}

export interface RuntimeSkillRegistryLike {
  registerProvider?(
    create: (control: RuntimeSkillProviderControlLike) => RuntimeSkillProviderLike,
  ): () => void
}

export interface RoleSkillDefinition extends RuntimeSkillRegistrationLike {
  role: string
}

/** role id → DSH 要求的 kebab-case skill 名。 */
export function roleSkillName(role: string): string {
  const normalized = role.trim().toLowerCase().replace(/_/g, '-').replace(/[^a-z0-9-]/g, '-')
  return `alflow-role-${normalized || 'unknown'}`
}

/**
 * 每个角色优先读 roles/skills/<role>.md；没有专门文件时以角色 systemPrompt 为正文。
 * 角色专有 skill 文件允许把交互流程从角色元数据里拆出来，改 skill 不用改客户端。
 */
export async function buildRoleSkillDefinitions(
  roles: RoleDef[],
  rolesDir: string,
): Promise<RoleSkillDefinition[]> {
  const definitions: RoleSkillDefinition[] = []
  for (const role of roles) {
    const dedicated = await readFile(join(rolesDir, 'skills', `${role.role}.md`), 'utf8').catch(() => '')
    const body = (dedicated.trim() || role.systemPrompt.trim())
    if (!body) continue
    // #164 任务引用输出规范：统一追加，角色专用 skill 已自带时去重（单一来源，避免各角色漂移）。
    const content = body.includes(TASK_REFERENCE_SPEC_MARKER) ? body : `${body}\n\n${TASK_REFERENCE_SPEC}`
    definitions.push({
      role: role.role,
      name: roleSkillName(role.role),
      description: role.description.trim() || `${role.label} 的 AlFlow 角色说明`,
      whenToUse: `当当前 AlFlow 会话或任务承担「${role.label}」职责时加载。`,
      content,
      source: 'custom',
      provider: ALFLOW_ROLE_SKILL_PROVIDER,
      invocation: { modelInvocable: true, userInvocable: true },
    })
  }
  return definitions
}

/**
 * 注册 scoped provider 并支持角色变更后的刷新。
 *
 * DSH 的 provider.list() 运行时收到的是带 `scope` 的 SkillViewOptions（公开类型
 * 只声明 lookup 字段，registry 会把同一个对象原样传下来）。拿不到 scope 时不
 * 回退为全局可见，避免旧宿主再次泄漏；cwd 可作为项目工作区的补充判断。
 */
export function installRoleSkills(input: {
  registry: RuntimeSkillRegistryLike
  roles: Pick<RoleRegistry, 'list'>
  rolesDir: string
  /** #161：建模板 skill 文件（随工作台插件提供；只对 AlFlow scope 可见）。 */
  builderSkillPath?: string
  isScopeVisible: (options: RuntimeSkillLookupOptionsLike) => boolean | Promise<boolean>
  log?: (message: string) => void
  warn?: (message: string) => void
}) {
  let disposed = false
  let generation = 0
  let definitions: RoleSkillDefinition[] = []
  let control: RuntimeSkillProviderControlLike | undefined
  let unregister: (() => void) | undefined
  let notifyVisibilityChanged = () => {
    try {
      control?.invalidate()
    } catch (error) {
      input.warn?.(`刷新角色 skill 目录失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (typeof input.registry.registerProvider !== 'function') {
    input.warn?.('当前 DSH skills 不支持 scoped provider；跳过角色 skill 注册，避免向非 AlFlow 会话全局注入')
  } else {
    try {
      unregister = input.registry.registerProvider((providerControl) => {
        control = providerControl
        const visible = async (options: RuntimeSkillLookupOptionsLike): Promise<boolean> => {
          if (disposed) return false
          if (options.signal?.aborted) return false
          try {
            return await input.isScopeVisible(options)
          } catch (error) {
            input.warn?.(`判断角色 skill 可见性失败（按不可见处理）：${error instanceof Error ? error.message : String(error)}`)
            return false
          }
        }
        return {
          name: ALFLOW_ROLE_SKILL_PROVIDER,
          async list(options) {
            if (!(await visible(options))) return []
            return definitions.map((definition) => ({
              name: definition.name,
              description: definition.description,
              ...(definition.whenToUse ? { whenToUse: definition.whenToUse } : {}),
              invocation: definition.invocation ?? { modelInvocable: true, userInvocable: true },
              source: definition.source ?? 'custom',
              provider: ALFLOW_ROLE_SKILL_PROVIDER,
              rank: ALFLOW_ROLE_SKILL_RANK,
              locator: definition,
            }))
          },
          async get(candidate, options) {
            if (!(await visible(options))) return undefined
            const definition = candidate.locator as RoleSkillDefinition | undefined
            if (!definition?.name || !definition.content) return undefined
            return {
              name: definition.name,
              description: definition.description,
              ...(definition.whenToUse ? { whenToUse: definition.whenToUse } : {}),
              content: definition.content,
              source: definition.source ?? 'custom',
              provider: ALFLOW_ROLE_SKILL_PROVIDER,
              invocation: definition.invocation ?? { modelInvocable: true, userInvocable: true },
            }
          },
        }
      })
    } catch (error) {
      input.warn?.(`注册角色 skill provider 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const refresh = async (): Promise<void> => {
    if (disposed || !unregister) return
    const current = ++generation
    const next = await buildRoleSkillDefinitions(await input.roles.list(), input.rolesDir)
    // #161：建模板 skill 与角色 skill 同一 scoped provider；非 AlFlow 会话目录里不会出现。
    if (input.builderSkillPath) {
      const builderContent = await readFile(input.builderSkillPath, 'utf8').catch(() => '')
      if (builderContent.trim()) {
        next.push({
          role: 'workflow-builder',
          name: WORKFLOW_BUILDER_SKILL_NAME,
          description: 'AlFlow 建模板 skill：按用户任务设计 / 校验 / 导入 / 登记流程，配置本工作区环境并诊断问题。',
          whenToUse: '项目首会话、项目无可用流程期间自动加载；用户要建 / 改 / 删流程或配置环境时使用。',
          content: builderContent,
          source: 'custom',
          provider: ALFLOW_ROLE_SKILL_PROVIDER,
          invocation: { modelInvocable: true, userInvocable: true },
        })
      }
    }
    if (disposed || current !== generation) return
    definitions = next
    notifyVisibilityChanged()
    input.log?.(`角色 skill 已按 AlFlow scope 注册：${definitions.length} 个`)
  }
  return {
    refresh,
    invalidate: notifyVisibilityChanged,
    dispose() {
      disposed = true
      generation += 1
      definitions = []
      try {
        unregister?.()
      } catch {}
      unregister = undefined
      control = undefined
    },
  }
}

/** 读取建模板 skill 正文（首会话 / 零流程自动注入用）。 */
export async function readWorkflowBuilderSkill(rolesDir: string): Promise<string> {
  return readFile(join(rolesDir, 'skills', 'workflow-builder.md'), 'utf8').catch(() => '')
}
