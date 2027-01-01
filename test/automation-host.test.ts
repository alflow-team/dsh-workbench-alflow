// 自动化入口对宿主 schedule 的调用与兜底（#18 I-1）：catalog() 异常进错误态、启停失败用显式白名单。
import { describe, expect, it } from 'vitest'
import { readAutomationPrompt, readProjectAutomations, setAutomationActive, type ScheduleLike } from '../src/host/automation'

const ctxWith = (schedule?: unknown) => ({ get: (name: string) => (name === 'schedule' ? schedule : undefined) })

describe('自动化：读取宿主定时任务', () => {
  it('宿主没有 schedule 服务 → supported=false', async () => {
    expect(await readProjectAutomations(ctxWith(undefined), undefined)).toEqual({ supported: false, automations: [] })
    expect(await readProjectAutomations(ctxWith({}), undefined)).toEqual({ supported: false, automations: [] })
  })

  it('catalog() 抛异常 → 返回错误态（supported 仍为 true），不把异常抛给 30s 轮询', async () => {
    const schedule: ScheduleLike = {
      catalog: async () => {
        throw new Error('宿主断开')
      },
    }
    const result = await readProjectAutomations(ctxWith(schedule), { automations: [{ scheduleId: 's1' }] })
    expect(result).toEqual({ supported: true, automations: [], error: '宿主断开' })
  })

  it('正常读取：合并项目绑定（bound / 流程 / 上次触发）', async () => {
    const schedule: ScheduleLike = {
      catalog: async () => [
        {
          id: 's1',
          title: '每周发版班车',
          prompt: '建一张发版票',
          scheduledAt: '2026-12-27T02:00:00.000Z',
          status: 'active',
          lastDelivery: { deliveredAt: '2026-12-20T02:00:00.000Z' },
        },
        { id: 's2', status: 'paused' },
      ],
    }
    const result = await readProjectAutomations(ctxWith(schedule), {
      automations: [{ scheduleId: 's1', workflowId: 't-b', title: '旧名' }],
    })
    expect(result.supported).toBe(true)
    expect(result.error).toBeUndefined()
    // #24 FR-13：绑定条目只带 200 字 promptPreview，不再返回 prompt 全文；未绑定条目没有任何 prompt 字段。
    expect(result.automations[0]).toEqual({
      id: 's1',
      title: '每周发版班车',
      promptPreview: '建一张发版票',
      promptTruncated: false,
      scheduledAt: '2026-12-27T02:00:00.000Z',
      status: 'active',
      bound: true,
      workflowId: 't-b',
      // #163：每条带自动化会话登记状态（绑定但未登记会话 → pending）。
      sessionRegistered: false,
      sessionPending: true,
      lastDeliveredAt: '2026-12-20T02:00:00.000Z',
    })
    expect(result.automations[1]).toEqual({
      id: 's2',
      title: 's2',
      status: 'paused',
      bound: false,
      sessionRegistered: false,
      sessionPending: false,
    })
    expect('prompt' in result.automations[0]!).toBe(false)
    expect('prompt' in result.automations[1]!).toBe(false)
    expect('promptPreview' in result.automations[1]!).toBe(false)
  })
})

describe('自动化：启停宿主定时任务', () => {
  const project = { automations: [{ scheduleId: 's1' }] }

  it('L-S3：只允许启停本项目绑定过的 scheduleId；不在绑定里 → schedule_not_bound，不调用宿主', async () => {
    let called = 0
    const ctx = ctxWith({
      remoteEdit: async () => {
        called++
        return { id: 's1', status: 'active' }
      },
    })
    // 没传 project（JS 调用方绕过 TS）同样 fail-closed。
    const withoutProject = (setAutomationActive as unknown as (c: unknown, s: string, a: boolean) => Promise<{ ok: boolean; code?: string }>)
    expect(await withoutProject(ctx, 's1', true)).toMatchObject({ ok: false, code: 'schedule_not_bound' })
    expect(await setAutomationActive(ctx, 's2', true, project)).toMatchObject({ ok: false, code: 'schedule_not_bound' })
    expect(called).toBe(0)
    expect(await setAutomationActive(ctx, 's1', true, project)).toMatchObject({ ok: true })
    expect(called).toBe(1)
  })

  it('失败判定 fail-closed：结果里带任何 code 都是失败（含未知 host_unknown_error），无 code 的成功结果才算成功', async () => {
    for (const code of ['schedule_not_found', 'schedule_conflict', 'host_unknown_error']) {
      const failed = await setAutomationActive(ctxWith({ remoteEdit: async () => ({ code }) }), 's1', false, project)
      expect(failed).toMatchObject({ ok: false, code })
    }
    const plain = await setAutomationActive(ctxWith({ remoteEdit: async () => ({ id: 's1', status: 'active' }) }), 's1', true, project)
    expect(plain.ok).toBe(true)
    const flagged = await setAutomationActive(ctxWith({ remoteEdit: async () => ({ ok: false }) }), 's1', true, project)
    expect(flagged.ok).toBe(false)
  })

  it('请求体符合宿主契约；没有 remoteEdit 时返回 schedule_unavailable', async () => {
    let seen: unknown
    await setAutomationActive(
      ctxWith({
        remoteEdit: async (request: unknown) => {
          seen = request
          return { id: 's9', status: 'paused' }
        },
      }),
      's9',
      false,
      { automations: [{ scheduleId: 's9' }] },
    )
    expect(seen).toEqual({ id: 's9', action: 'update', patch: { active: false } })
    expect(await setAutomationActive(ctxWith({}), 's1', true, project)).toMatchObject({ ok: false, code: 'schedule_unavailable' })
  })
})


describe('#24 FR-13：自动化 prompt 暴露面收敛', () => {
  it('未绑定条目的返回体不含 prompt / promptPreview；绑定条目只给 ≤ 200 字预览（换行折叠）', async () => {
    const longPrompt = `第一行\n第二行\n${'x'.repeat(300)}`
    const schedule: ScheduleLike = {
      catalog: async () => [
        { id: 's1', prompt: longPrompt, status: 'active' },
        { id: 's2', prompt: '别的项目的私密 prompt', status: 'active' },
      ],
    }
    const result = await readProjectAutomations(ctxWith(schedule), { automations: [{ scheduleId: 's1' }] })
    const bound = result.automations.find((item) => item.id === 's1')!
    const unbound = result.automations.find((item) => item.id === 's2')!
    expect(bound.promptPreview?.length).toBeLessThanOrEqual(200)
    expect(bound.promptPreview).toContain('第一行 第二行')
    expect(bound.promptPreview).not.toContain('\n')
    expect(bound.promptTruncated).toBe(true)
    expect('prompt' in bound).toBe(false)
    expect('prompt' in unbound).toBe(false)
    expect('promptPreview' in unbound).toBe(false)
  })

  it('automation.prompt：只对已绑定 scheduleId 返回全文；未绑定 → schedule_not_bound', async () => {
    const schedule: ScheduleLike = {
      catalog: async () => [
        { id: 's1', prompt: '完整 prompt\n第二行', status: 'active' },
        { id: 's2', prompt: '别的项目', status: 'active' },
      ],
    }
    const project = { automations: [{ scheduleId: 's1' }] }
    expect(await readAutomationPrompt(ctxWith(schedule), project, 's2')).toMatchObject({ ok: false, code: 'schedule_not_bound' })
    const bound = await readAutomationPrompt(ctxWith(schedule), project, 's1')
    expect(bound).toMatchObject({ ok: true })
    if (bound.ok) expect(bound.prompt).toBe('完整 prompt\n第二行')
    expect(await readAutomationPrompt(ctxWith(undefined), project, 's1')).toMatchObject({ ok: false, code: 'schedule_unavailable' })
  })
})
