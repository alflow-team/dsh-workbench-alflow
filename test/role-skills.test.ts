import { describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import {
  buildRoleSkillDefinitions,
  installRoleSkills,
  MAIN_ROLE_SKILL_NAME,
  roleSkillName,
  type RuntimeSkillProviderLike,
} from '../src/host/role-skills'
import type { RoleDef } from '../src/roles/registry'

const rolesDir = fileURLToPath(new URL('../roles/', import.meta.url))

const role = (overrides: Partial<RoleDef> & Pick<RoleDef, 'role' | 'label'>): RoleDef => ({
  description: '',
  aliases: [],
  isSystem: false,
  projectTypeId: 'software-development',
  systemPrompt: '',
  permissions: [],
  ...overrides,
})

describe('AlFlow 角色 skill', () => {
  it('注册 DSH 原生 kebab-case skill；main 使用独立澄清 skill，正文不再塞进客户端种子消息', async () => {
    expect(roleSkillName('product_manager')).toBe('alflow-role-product-manager')
    const definitions = await buildRoleSkillDefinitions([
      role({ role: 'main', label: 'main', isSystem: true, systemPrompt: '旧正文' }),
      role({ role: 'developer', label: '研发部', description: '实现代码', systemPrompt: '研发角色正文' }),
    ], rolesDir)

    const main = definitions.find((item) => item.name === MAIN_ROLE_SKILL_NAME)
    expect(main?.content).toContain('反复澄清')
    expect(main?.content).toContain('未得到用户明确确认前，不创建任务')
    expect(main?.content).not.toBe('旧正文')
    expect(definitions.find((item) => item.name === 'alflow-role-developer')).toMatchObject({
      content: '研发角色正文',
      description: '实现代码',
      invocation: { modelInvocable: true, userInvocable: true },
    })
  })

  it('注册 scoped provider：AlFlow scope 返回角色 skill，普通 scope 始终为空，刷新只 invalidate', async () => {
    let content = 'v1'
    let provider: RuntimeSkillProviderLike | undefined
    const unregister = vi.fn()
    const invalidate = vi.fn()
    const alflowAgent = {
      id: 'alflow-main',
      session: { header: { id: 'alflow-main', cwd: '/work/alflow' } },
    }
    const ordinaryAgent = {
      id: 'ordinary',
      session: { header: { id: 'ordinary', cwd: '/work/other' } },
    }
    const bridge = installRoleSkills({
      registry: {
        registerProvider(create) {
          provider = create({ invalidate })
          return unregister
        },
      },
      roles: {
        list: async () => [role({ role: 'custom_role', label: '自定义', description: '说明', systemPrompt: content })],
      },
      rolesDir,
      isScopeVisible: (options) => options.scope === alflowAgent,
    })
    await bridge.refresh()
    expect(provider?.name).toBe('alflow-role')
    const candidates = await provider!.list({ scope: alflowAgent, cwd: '/work/alflow' })
    expect(candidates.map((item) => item.name)).toEqual(['alflow-role-custom-role'])
    expect(candidates[0]).toMatchObject({
      source: 'custom',
      provider: 'alflow-role',
      invocation: { modelInvocable: true, userInvocable: true },
    })
    expect(await provider!.list({ scope: ordinaryAgent, cwd: '/work/other' })).toEqual([])
    // 宿主没有传 scope 时按不可见处理，绝不回退成全局可见。
    expect(await provider!.list({ cwd: '/work/other' })).toEqual([])
    expect(await provider!.get(candidates[0]!, { scope: alflowAgent })).toMatchObject({ content: 'v1' })
    expect(await provider!.get(candidates[0]!, { scope: ordinaryAgent })).toBeUndefined()

    content = 'v2'
    await bridge.refresh()
    expect(invalidate).toHaveBeenCalledTimes(2)
    const updated = await provider!.list({ scope: alflowAgent })
    expect(await provider!.get(updated[0]!, { scope: alflowAgent })).toMatchObject({ content: 'v2' })

    bridge.invalidate()
    expect(invalidate).toHaveBeenCalledTimes(3)
    bridge.dispose()
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(await provider!.list({ scope: alflowAgent })).toEqual([])
  })

  it('不支持 registerProvider 的旧宿主只告警并跳过，不回退到全局注册', async () => {
    const warn = vi.fn()
    const bridge = installRoleSkills({
      registry: {},
      roles: { list: async () => [role({ role: 'developer', label: '研发', systemPrompt: 'x' })] },
      rolesDir,
      isScopeVisible: () => true,
      warn,
    })
    await bridge.refresh()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('scoped provider'))
    expect(() => bridge.dispose()).not.toThrow()
  })

  it('可见性判断抛错时 fail closed，不泄露角色 catalog', async () => {
    let provider: RuntimeSkillProviderLike | undefined
    const warn = vi.fn()
    const bridge = installRoleSkills({
      registry: {
        registerProvider(create) {
          provider = create({ invalidate: vi.fn() })
          return vi.fn()
        },
      },
      roles: { list: async () => [role({ role: 'developer', label: '研发', systemPrompt: 'x' })] },
      rolesDir,
      isScopeVisible: () => {
        throw new Error('snapshot failed')
      },
      warn,
    })
    await bridge.refresh()
    expect(await provider!.list({ scope: { id: 'main-1' } })).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('按不可见处理'))
  })
})
