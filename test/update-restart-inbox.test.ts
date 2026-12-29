// #133：自动更新 waiting 超时后的 host 提醒——合并 #130 后改走统一消息入口，收件人为 log
// （不进用户收件箱/同步；用户侧重启提示仍由顶部 UpdateStatusBar 展示）。文案与实际状态一致
// （已安装到磁盘，请完整重启生效），title / detail 截断上限（40 / 500），同 fact 去重。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'

let root: string
let clock: number
let service: WorkbenchService
let projectId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-update-inbox-'))
  clock = 1_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  projectId = (await service.createProject({ name: 'P' })).id
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

describe('#133 自动更新等待超时收件箱提醒', () => {
  it('写 log 留痕：说明已安装待重启（不再提不存在的结束任务后重试），detail ≤ 500 字', async () => {
    const blockingTasks = Array.from(
      { length: 20 },
      (_, index) => `#${index + 1} ${'很长的任务标题'.repeat(20)} · developer`,
    )
    const first = await service.notifyUpdateRestartTimeout({
      version: '1.36.49',
      waitedMs: 30 * 60_000,
      blockingTasks,
      projectId,
    })
    expect(first.created).toBe(true)
    expect(first.inbox).toMatchObject({
      type: 'agent_message',
      actor: 'host',
      kind: 'info',
      projectId,
      title: '工作台更新已安装，请重启 DSH 生效',
    })
    expect(first.inbox?.ticketId).toBeUndefined()
    expect(first.inbox?.title?.length).toBeLessThanOrEqual(40)
    expect(first.inbox?.detail.length).toBeLessThanOrEqual(500)
    expect(first.inbox?.detail).toContain('已安装到磁盘')
    expect(first.inbox?.detail).toContain('等 20 个任务')
    expect(first.inbox?.detail).toContain('完整退出并重新打开 DSH')
    expect(first.inbox?.detail).not.toContain('结束运行中的任务后重试自动更新')
    expect(first.inbox).toMatchObject({
      messageType: 'log.progress',
      recipient: 'log',
      status: 'resolved',
    })

    // 同标题 + 同正文的未读提醒复用同一条，不刷屏。
    const second = await service.notifyUpdateRestartTimeout({
      version: '1.36.49',
      waitedMs: 30 * 60_000,
      blockingTasks,
      projectId,
    })
    expect(second.created).toBe(false)
    expect(second.inbox?.id).toBe(first.inbox?.id)
    // #130 口径：用户收件箱不再包含 info 类 host 消息；留痕在 log 队列可查。
    expect((await service.listInbox({ unreadOnly: true })).filter((event) => event.actor === 'host')).toHaveLength(0)
    const hostMessages = (await service.listInbox({ recipient: 'log', scope: 'all', unreadOnly: false })).filter((event) => event.actor === 'host')
    expect(hostMessages).toHaveLength(1)
    // 落盘后仍能读回（无 ticketId 的事件必须带 projectId，否则 sanitizeStore 会丢弃）。
    expect(hostMessages[0]).toMatchObject({ projectId, title: '工作台更新已安装，请重启 DSH 生效', messageType: 'log.progress' })
  })
})
