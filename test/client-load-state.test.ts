import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { loadFailureCopy, workbenchLoadPhase } from '../client/load-state'
import { TRACE_PAGE_SIZE, traceLimitForIndex, tracePage, tracePageLimit } from '../client/trace-paging'
import type { HostFailureInfo } from '../client/api'

const authFailure: HostFailureInfo = {
  kind: 'auth',
  message: '宿主登录态暂不可用（HTTP 401），正在自动重连。',
  retryable: true,
  status: 401,
}

describe('首次加载阶段', () => {
  it('没拿到数据时只能是加载中或加载失败，不能被当成「没有项目」', () => {
    expect(workbenchLoadPhase(false, null)).toBe('loading')
    expect(workbenchLoadPhase(false, authFailure)).toBe('failed')
  })

  it('有数据（哪怕是空项目列表）才是 ready；后续刷新失败保留旧数据', () => {
    expect(workbenchLoadPhase(true, null)).toBe('ready')
    expect(workbenchLoadPhase(true, authFailure)).toBe('ready')
  })

  it('401 文案说明数据没丢、会自动恢复，不要求重新登录或重启', () => {
    const copy = loadFailureCopy(authFailure)
    expect(copy.title).toContain('重新连接')
    expect(copy.detail).toContain('没有丢失')
    expect(copy.hint).toContain('无需重新登录')
  })

  it('宿主断开 / 网络失败说明会自动重试', () => {
    const copy = loadFailureCopy({ kind: 'network', message: '无法连接本地 DSH 宿主。', retryable: true })
    expect(copy.title).toContain('连不上')
    expect(copy.hint).toContain('自动重试')
  })

  it('非重试型失败保留原始错误，便于定位', () => {
    const copy = loadFailureCopy({ kind: 'forbidden', message: '本地 DSH 宿主拒绝了这次请求（HTTP 403）。', retryable: false })
    expect(copy.title).toBe('工作台加载失败')
    expect(copy.detail).toContain('403')
  })

  it('非重试型失败的文案与实际 5s 自动重试行为一致（N3）', () => {
    const copy = loadFailureCopy({ kind: 'forbidden', message: '拒绝请求（HTTP 403）。', retryable: false })
    expect(copy.hint).toContain('每 5 秒自动重试')
    expect(copy.hint).toContain('立即重试')
    const panel = readFileSync(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    // 失败态按钮旁的提示与轮询间隔同一口径：可重试 1.5s / 不可重试 5s。
    expect(panel).toContain("loadFailure?.retryable === false ? '每 5 秒自动重试' : '正在自动重试…'")
    expect(panel).toContain('loadFailure.retryable ? 1500 : 5000')
  })
})

describe('任务轨迹分页', () => {
  const rows = Array.from({ length: 45 }, (_, index) => index + 1)

  it('默认只渲染最近一页，更早的记录按页加载', () => {
    const first = tracePage(rows, TRACE_PAGE_SIZE)
    expect(first.visible).toHaveLength(20)
    expect(first.visible[0]).toBe(1)
    expect(first.visible.at(-1)).toBe(20)
    expect(first.hidden).toBe(25)
    expect(first.nextLimit).toBe(40)

    const second = tracePage(rows, first.nextLimit)
    expect(second.visible).toHaveLength(40)
    expect(second.hidden).toBe(5)
    expect(second.nextLimit).toBe(60)
  })

  it('少于第一页时全部渲染，不出现「加载更早」', () => {
    const page = tracePage([1, 2, 3], TRACE_PAGE_SIZE)
    expect(page.visible).toEqual([1, 2, 3])
    expect(page.hidden).toBe(0)
  })

  it('第一页下限固定为 20，避免导航到早期轮次后只渲染一条', () => {
    expect(tracePageLimit(5, 45)).toBe(20)
    expect(tracePageLimit(60, 45)).toBe(45)
    expect(tracePageLimit(Number.NaN, 45)).toBe(20)
  })

  it('open_round 导航到更早的轮次时把那一行纳入渲染范围', () => {
    expect(traceLimitForIndex(73, 20)).toBe(74)
    expect(traceLimitForIndex(-1, 20)).toBe(20)
    expect(traceLimitForIndex(3, 20)).toBe(20)
  })
})
