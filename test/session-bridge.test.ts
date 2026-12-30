import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SESSION_CONTROL_OPERATIONS, sessionBridgePolicy } from '../src/domain/session-bridge'
import { Detail } from '../client/detail'
import { WORKBENCH_VARIANT } from '../src/variant'

const isOss = WORKBENCH_VARIANT === 'oss'

describe('任务详情会话桥接边界', () => {
  it('本机创建且从未移交的任务保留本机会话控制', () => {
    expect(sessionBridgePolicy({ executionDeviceId: 'device-a' }, 'device-a')).toEqual({
      readOnly: false,
      transferred: false,
      remoteExecutor: false,
    })
  })

  it('其他设备执行的任务只允许查看和回复', () => {
    expect(sessionBridgePolicy({ executionDeviceId: 'device-a' }, 'device-b')).toEqual({
      readOnly: true,
      transferred: false,
      remoteExecutor: true,
      reason: 'remote_executor',
    })
  })

  it('任务移交后即使当前设备就是执行设备，也不再开放会话绑定或控制（开源版没有移交概念，旧字段不拦截）', () => {
    const policy = sessionBridgePolicy({
      executionDeviceId: 'device-b',
      lastExecutionDeviceId: 'device-b',
    }, 'device-b')
    if (isOss) {
      expect(policy).toEqual({ readOnly: false, transferred: false, remoteExecutor: false })
    } else {
      expect(policy).toEqual({
        readOnly: true,
        transferred: true,
        remoteExecutor: false,
        reason: 'ticket_transferred',
      })
    }
  })

  it('共享任务缺少本机设备身份时按只读处理，避免误绑到不存在或不权威的会话', () => {
    expect(sessionBridgePolicy({ executionDeviceId: 'device-a' })).toEqual({
      readOnly: true,
      transferred: false,
      remoteExecutor: true,
      reason: 'executor_unknown',
    })
  })

  it('直接控制操作不包含会话查询和消息回复', () => {
    expect(SESSION_CONTROL_OPERATIONS.has('ticket.readNodeSession')).toBe(false)
    expect(SESSION_CONTROL_OPERATIONS.has('ticket.nodeRounds')).toBe(false)
    expect(SESSION_CONTROL_OPERATIONS.has('ticket.reply')).toBe(false)
    expect([...SESSION_CONTROL_OPERATIONS]).toEqual(expect.arrayContaining([
      'ticket.bindCreator',
      'ticket.continueNode',
      'ticket.setMode',
      'ticket.interruptNode',
      'ticket.finishNode',
    ]))
  })

  it('详情页用同一策略隐藏移交任务的绑定和控制入口，并接收本机设备身份', () => {
    const detail = readFileSync(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    const panel = readFileSync(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    expect(detail).toContain('sessionBridgePolicy(ticket, localDeviceId')
    expect(detail).toContain('sessionBridge.readOnly ? (')
    expect(detail).toContain('&& !sessionBridge.readOnly')
  })

  it('移交任务的详情实际渲染不再出现绑定操作，只保留查看和回复', () => {
    const html = renderToStaticMarkup(createElement(Detail, {
      ticket: {
        id: 't-transfer',
        projectId: 'p1',
        number: 1,
        title: '已移交任务',
        description: '',
        status: 'todo',
        priority: 'none',
        workflowId: 'simple-kanban',
        workflowSteps: [{ id: 'todo', title: '待办' }],
        workflowEdges: [],
        labels: [],
        version: 1,
        archived: false,
        createdAt: 1,
        updatedAt: 2,
        executionDeviceId: 'device-b',
        lastExecutionDeviceId: 'device-b',
      },
      activities: [],
      localDeviceId: 'device-b',
      onChanged: async () => undefined,
      onClose: () => undefined,
      onError: () => undefined,
    }))
    expect(html).toContain('placeholder="输入消息…"')
    if (isOss) {
      expect(html).not.toContain('任务已移交')
      expect(html).not.toContain('仅查看和回复')
      // #142：跨设备会话绑定入口只存在于完整版；开源版导出会移除该操作与文案。
      expect(html).not.toContain('绑定当前会话')
    } else {
      expect(html).toContain('任务已移交')
      expect(html).toContain('仅查看和回复')
      expect(html).not.toContain('绑定当前会话')
      expect(html).not.toContain('当前会话已绑定')
    }
  })
})
