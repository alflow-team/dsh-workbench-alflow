// 自动化入口对宿主 schedule 的调用与兜底（#18 I-1）：catalog() 异常进错误态、启停失败用显式白名单。
import { describe, expect, it } from 'vitest'
import { readProjectAutomations, setAutomationActive, type ScheduleLike } from '../src/host/automation'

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
    expect(result.automations[0]).toEqual({
      id: 's1',
      title: '每周发版班车',
      prompt: '建一张发版票',
      scheduledAt: '2026-12-27T02:00:00.000Z',
      status: 'active',
      bound: true,
      workflowId: 't-b',
      lastDeliveredAt: '2026-12-20T02:00:00.000Z',
    })
    expect(result.automations[1]).toEqual({ id: 's2', title: 's2', status: 'paused', bound: false })
  })
})

describe('自动化：启停宿主定时任务', () => {
  it('失败判定用显式白名单：schedule_not_found / schedule_conflict 算失败，成功结果带 code 字段也不误判', async () => {
    const notFound = await setAutomationActive(ctxWith({ remoteEdit: async () => ({ code: 'schedule_not_found' }) }), 's1', false)
    expect(notFound).toMatchObject({ ok: false, code: 'schedule_not_found' })
    const conflict = await setAutomationActive(ctxWith({ remoteEdit: async () => ({ code: 'schedule_conflict' }) }), 's1', true)
    expect(conflict).toMatchObject({ ok: false, code: 'schedule_conflict' })
    const okWithCode = await setAutomationActive(ctxWith({ remoteEdit: async () => ({ code: 'ok', id: 's1' }) }), 's1', true)
    expect(okWithCode.ok).toBe(true)
    const plain = await setAutomationActive(ctxWith({ remoteEdit: async () => ({ id: 's1', active: true }) }), 's1', true)
    expect(plain.ok).toBe(true)
  })

  it('请求体符合宿主契约；没有 remoteEdit 时返回 schedule_unavailable', async () => {
    let seen: unknown
    await setAutomationActive(
      ctxWith({
        remoteEdit: async (request: unknown) => {
          seen = request
          return {}
        },
      }),
      's9',
      false,
    )
    expect(seen).toEqual({ id: 's9', action: 'update', patch: { active: false } })
    expect(await setAutomationActive(ctxWith({}), 's1', true)).toMatchObject({ ok: false, code: 'schedule_unavailable' })
  })
})
