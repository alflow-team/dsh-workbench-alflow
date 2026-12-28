// 自动化页展示（#18）：名称 / 下次触发 / 启停 / 绑定哪套流程；技术细节只在 hover 里。
import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AutomationListView, type AutomationItem, type AutomationState } from '../client/automation'

const workflowIds = ['t', 't2']
const workflowNames = new Map([['t', '标准流程'], ['t2', '发版流程']])

const item = (over: Partial<AutomationItem>): AutomationItem => ({
  id: 'sched-1',
  title: '每周发版班车',
  status: 'active',
  bound: false,
  ...over,
})

const render = (state: AutomationState | null, over: Record<string, unknown> = {}) => renderToStaticMarkup(
  React.createElement(AutomationListView, {
    state,
    projectId: 'p1',
    workflowIds,
    workflowNames,
    onToggle: () => undefined,
    onBind: () => undefined,
    onRefresh: () => undefined,
    ...over,
  }),
)

describe('自动化页', () => {
  it('读取中 / 宿主不支持 / 没有定时任务时只给一句状态', () => {
    expect(render(null)).toContain('读取中')
    expect(render({ supported: false, automations: [] })).toContain('当前宿主没有定时任务接口')
    expect(render({ supported: true, automations: [] })).toContain('宿主里还没有定时任务')
  })

  it('每条显示名称、下次触发、启停按钮和绑定流程；prompt 预览 / 任务 id / 上次触发只在 hover', () => {
    const active = item({
      id: 'sched-1',
      title: '每周发版班车',
      promptPreview: '建一张发版票',
      promptTruncated: false,
      scheduledAt: '2026-12-27T02:00:00.000Z',
      lastDeliveredAt: '2026-12-20T02:00:00.000Z',
      status: 'active',
      bound: true,
      workflowId: 't2',
    })
    const html = render({ supported: true, automations: [active] })
    expect(html).toContain('每周发版班车')
    expect(html).toContain(new Date('2026-12-27T02:00:00.000Z').toLocaleString())
    expect(html).toContain('已启用')
    expect(html).toContain('暂停')
    // 绑定下拉：已绑到具体流程 → 选中它；其它选项是「不绑定 / 项目默认流程 / 各流程」。
    expect(html).toContain('aria-label="每周发版班车 绑定流程"')
    expect(html).toContain('<option value="t2" selected="">发版流程</option>')
    expect(html).toContain('项目默认流程')
    expect(html).toContain('不绑定')
    // 技术细节只在 title（hover）里，主行不堆解释性文字；绑定条目有「查看全文」。
    expect(html).toContain('prompt 预览：建一张发版票')
    expect(html).toContain('任务 id：sched-1')
    expect(html).toContain('上次触发：')
    expect(html).toContain('查看全文')
    expect(html).not.toContain('>建一张发版票<')
  })

  it('暂停的给「启用」；已结束的不给启停按钮；未绑定 / 绑到默认流程 / 绑到未登记流程都能区分', () => {
    const paused = item({ id: 'a', title: '暂停的', status: 'paused', bound: true })
    const ended = item({ id: 'b', title: '已结束的', status: 'ended', bound: false })
    const gone = item({ id: 'c', title: '模板已删的', status: 'active', bound: true, workflowId: 'gone' })
    const html = render({ supported: true, automations: [paused, ended, gone] })
    expect(html).toContain('已暂停')
    expect(html).toContain('启用')
    expect(html).toContain('已结束')
    // 绑到项目默认流程（没有具体 workflowId）
    expect(html).toContain('<option value="__default__" selected="">项目默认流程</option>')
    // 未绑定
    expect(html).toContain('<option value="__none__" selected="">不绑定</option>')
    // 绑定的流程已不在登记列表里：仍显示出来，不会变成空白下拉。
    expect(html).toContain('（未登记）')
  })

  it('未绑定条目的 hover 不含 prompt；绑定条目才有摘录与「查看全文」', () => {
    const html = render({
      supported: true,
      automations: [
        item({ id: 'u', bound: false }),
        item({ id: 'b', bound: true, promptPreview: '预览', promptTruncated: true }),
      ],
    })
    const unboundPart = html.split('id="')[0]
    expect(html).toContain('prompt 预览：预览…')
    expect(html).toContain('查看全文')
    expect(html.match(/查看全文/g)?.length).toBe(1)
    // 未绑定条目的 title 里没有 prompt 相关文字（整页只出现一次预览）。
    expect((html.match(/prompt 预览：/g) ?? []).length).toBe(1)
  })

  it('读取失败显示错误态（不显示列表），刷新按钮仍在', () => {
    const html = render({ supported: true, automations: [], error: '宿主断开' })
    expect(html).toContain('读取失败：宿主断开')
    expect(html).toContain('刷新')
    expect(html).not.toContain('宿主里还没有定时任务')
  })
})
