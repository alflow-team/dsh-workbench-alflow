// 环境面板的文案与示例模板（纯函数）：端口池占用、独占资源持有者与排队；「插入示例」给出的模板必须能通过校验。
import { describe, expect, it } from 'vitest'
import { SAMPLE, draftFromTemplate, exclusiveText, poolText, previewCommitView, templateFromDraft } from '../client/env'
import { envTemplateIsNoPreview, parseEnvTemplate } from '../src/env/template'

describe('环境面板文案', () => {
  it('端口池：范围 + 已占用；全空闲时不写占用', () => {
    expect(poolText({ from: 8700, count: 20, used: [] })).toBe('8700–8719，全部空闲')
    expect(poolText({ from: 8700, count: 20, used: [8701, 8702] })).toBe('8700–8719，已占用 8701、8702')
  })

  it('独占资源：持有者 + 排队；没人占时写空闲', () => {
    expect(exclusiveText({ waiters: [] })).toBe('空闲')
    expect(exclusiveText({ holder: { ticketId: 't1', number: 3, since: 1 }, waiters: [] })).toBe('#3 占用中')
    expect(
      exclusiveText({
        holder: { ticketId: 't1', number: 3, since: 1 },
        waiters: [
          { ticketId: 't2', number: 5, requestedAt: 2 },
          { ticketId: 't3', number: 6, requestedAt: 3 },
        ],
      }),
    ).toBe('#3 占用中，排队 #5、#6')
  })

  it('「插入示例」给出的模板能通过校验（否则用户照着改会一直 422）', () => {
    const { template, errors } = parseEnvTemplate(SAMPLE)
    expect(errors).toEqual([])
    expect(template.services?.[0]?.name).toBe('web')
    expect(template.db?.kind).toBe('command')
    expect(template.device?.kind).toBe('mumu')
    expect(template.online?.name).toBe('production')
  })

  it('结构化表单 → 模板 → 表单的往返不丢关键字段', () => {
    const first = draftFromTemplate(SAMPLE)
    expect(first.enabled).toBe(true)
    const round = templateFromDraft(first)
    expect(round?.portPool).toEqual({ from: 8700, count: 20 })
    expect(round?.services?.[0]?.name).toBe('web')
    expect(round?.services?.[0]?.health).toBe('http://127.0.0.1:${PORT}/')
    expect(round?.db?.kind).toBe('command')
    expect(round?.db?.init).toBeUndefined()
    expect(round?.device?.kind).toBe('mumu')
    expect(round?.device?.reverse).toBe(true)
    expect(round?.online?.baseUrl).toBe('https://example.com')
    expect(draftFromTemplate(round).dbKind).toBe('command')
  })

  it('未启用或全空表单保存为清空模板', () => {
    const draft = draftFromTemplate(undefined)
    expect(draft.enabled).toBe(false)
    expect(templateFromDraft(draft)).toBeUndefined()
    draft.enabled = true
    draft.services = []
    draft.dbKind = 'none'
    draft.deviceKind = 'none'
    draft.onlineEnabled = false
    expect(templateFromDraft(draft)).toBeUndefined()
  })

  it('#74 C5：预览按仓库提交展示（主仓在前）；staleRepositories 对应项标 stale；旧记录只显示主仓', () => {
    const view = previewCommitView(
      { commit: 'aaaaaaa', commits: { primary: 'aaaaaaa', 'secondary-repo': 'bbbbbbb' } },
      [{ id: 'secondary-repo', name: 'secondary-repo' }],
      ['secondary-repo'],
    )
    expect(view).toEqual([
      { id: 'primary', label: '主仓', commit: 'aaaaaaa', stale: false },
      { id: 'secondary-repo', label: 'secondary-repo', commit: 'bbbbbbb', stale: true },
    ])
    expect(previewCommitView({ commit: 'aaaaaaa' })).toEqual([
      { id: 'primary', label: '主仓', commit: 'aaaaaaa', stale: false },
    ])
  })

  it('#74 A1：envTemplateIsNoPreview 只在有效模板没有任何可申请资源时为 true', () => {
    expect(envTemplateIsNoPreview(undefined)).toBe(false)
    expect(envTemplateIsNoPreview({ services: [] })).toBe(true)
    expect(envTemplateIsNoPreview({ services: [{ name: 'web', start: 'serve --port ${PORT}' }] })).toBe(false)
    expect(envTemplateIsNoPreview({ services: [], device: { kind: 'none' } })).toBe(true)
    expect(envTemplateIsNoPreview({ services: [], device: { kind: 'mumu' } })).toBe(false)
    expect(envTemplateIsNoPreview({ services: [], db: { kind: 'sqlite' } })).toBe(false)
    expect(envTemplateIsNoPreview({ services: [], online: { name: 'production' } })).toBe(false)
  })
})
