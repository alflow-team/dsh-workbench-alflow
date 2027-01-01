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
  it('注册 DSH 原生 kebab-case skill；main 使用降噪后的独立澄清 skill，正文不再塞进客户端种子消息', async () => {
    expect(roleSkillName('product_manager')).toBe('alflow-role-product-manager')
    const definitions = await buildRoleSkillDefinitions([
      role({ role: 'main', label: 'main', isSystem: true, systemPrompt: '旧正文' }),
      role({ role: 'developer', label: '研发部', description: '实现代码', systemPrompt: '研发角色正文' }),
    ], rolesDir)

    const main = definitions.find((item) => item.name === MAIN_ROLE_SKILL_NAME)
    // #162：只问真正需要用户决策的问题；有倾向 / 可判断的按默认并简短说明；只保留一次复述确认。
    expect(main?.content).toContain('这次想做什么')
    expect(main?.content).toContain('没有清晰答案')
    expect(main?.content).toContain('多个方向各有利弊')
    expect(main?.content).toContain('真正需要用户决策')
    expect(main?.content).toContain('按默认')
    expect(main?.content).toContain('简短说明')
    expect(main?.content).toContain('不逐项确认')
    expect(main?.content).toContain('2～3 句')
    expect(main?.content).toContain('用户确认后不再重复确认')
    expect(main?.content).toContain('未得到用户明确确认前，不创建任务、不派发、不推进流程')
    // 旧的强制数量与逐维问卷口径必须移除。
    expect(main?.content).not.toContain('每轮只问最关键的 2～4 个问题')
    expect(main?.content).not.toMatch(/每轮[^。\n]*2～4/)
    expect(main?.content).not.toContain('反复澄清')
    expect(main?.content).not.toContain('围绕下面这些维度逐个确认')
    expect(main?.content).not.toBe('旧正文')
    const developer = definitions.find((item) => item.name === 'alflow-role-developer')
    expect(developer?.content.startsWith('研发角色正文')).toBe(true)
    expect(developer).toMatchObject({
      description: '实现代码',
      invocation: { modelInvocable: true, userInvocable: true },
    })
    // #164：main 与每个角色 skill 都含任务引用输出规范（链接 + 卡片 + 示例）。
    expect(main?.content).toContain('alflow://ticket/161')
    expect(main?.content).toContain('alflow-ticket')
    expect(developer?.content).toContain('alflow://ticket/161')
    expect(developer?.content).toContain('alflow-ticket')
    expect((developer?.content?.split('<!-- alflow-task-references -->').length ?? 0) - 1).toBe(1)
  })

  it('#161 建模板 skill（alflow-workflow-builder）随同一 scoped provider 注册：AlFlow scope 可见，普通 scope 不可见', async () => {
    let provider: RuntimeSkillProviderLike | undefined
    const alflowAgent = { id: 'alflow-main', session: { header: { id: 'alflow-main', cwd: '/work/alflow' } } }
    const bridge = installRoleSkills({
      registry: {
        registerProvider(create) {
          provider = create({ invalidate: () => undefined })
          return () => undefined
        },
      },
      roles: { list: async () => [] },
      rolesDir,
      builderSkillPath: fileURLToPath(new URL('../roles/skills/workflow-builder.md', import.meta.url)),
      isScopeVisible: (options) => options.scope === alflowAgent,
    })
    await bridge.refresh()
    const candidates = await provider!.list({ scope: alflowAgent, cwd: '/work/alflow' })
    const builder = candidates.find((item) => item.name === 'alflow-workflow-builder')
    expect(builder).toBeTruthy()
    expect(builder).toMatchObject({ source: 'custom', provider: 'alflow-role' })
    // list() 只返回候选（不含正文）；正文经 provider.get 读取。
    const loaded = await provider!.get(builder!, { scope: alflowAgent, cwd: '/work/alflow' })
    // skill 正文覆盖建流程主路径（校验 → 导入 → 登记默认）与直写铁律。
    expect(loaded?.content).toContain('alflow_validate_workflow')
    expect(loaded?.content).toContain('alflow_import_workflow')
    expect(loaded?.content).toContain('alflow_set_project_workflows')
    // 非 AlFlow scope 不暴露建模板 skill。
    expect(await provider!.list({ cwd: '/work/other' })).toEqual([])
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
    const firstContent = await provider!.get(candidates[0]!, { scope: alflowAgent })
    expect(firstContent?.content.startsWith('v1')).toBe(true)
    expect(firstContent?.content).toContain('alflow://ticket/161')
    expect(await provider!.get(candidates[0]!, { scope: ordinaryAgent })).toBeUndefined()

    content = 'v2'
    await bridge.refresh()
    expect(invalidate).toHaveBeenCalledTimes(2)
    const updated = await provider!.list({ scope: alflowAgent })
    const updatedContent = await provider!.get(updated[0]!, { scope: alflowAgent })
    expect(updatedContent?.content.startsWith('v2')).toBe(true)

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
