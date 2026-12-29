import { afterEach, describe, expect, it, vi } from 'vitest'
import { command, fetchState, hostFailureInfo, HostRequestError, readJsonResponse } from '../client/api'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('客户端宿主请求', () => {
  it('看板请求携带项目和 revision，未变化时接受轻量响应', async () => {
    const fetchMock = vi.fn(async () => Response.json({
      ok: true,
      revision: 42,
      projectId: 'p1',
      unchanged: true,
    }))
    vi.stubGlobal('fetch', fetchMock)
    const response = await fetchState({ projectId: 'p1', workspaceId: 'w1', revision: 42 })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/alflow/state?view=board&projectId=p1&revision=42',
      { cache: 'no-store' },
    )
    expect(response).toMatchObject({ ok: true, revision: 42, projectId: 'p1', unchanged: true })
  })

  it('空响应不再暴露 Unexpected end of JSON input，而是提示宿主断开', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
    await expect(fetchState()).rejects.toThrow('本地 DSH 宿主已断开')
    await expect(command({ op: 'tickets' })).rejects.toThrow('本地 DSH 宿主已断开')
  })

  it('把接口去重后的 workflow 快照还原到每张票，调用方仍拿到完整 Ticket', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ok: true,
      revision: 7,
      state: {
        projects: [],
        tickets: [{ id: 't1', workflowSnapshotId: 'wf-1' }],
        activities: [],
        workflows: [],
        roles: [],
        workflowSnapshots: {
          'wf-1': {
            steps: [{ id: 'dev', title: '开发' }],
            edges: [{ from: 'dev', to: 'done' }],
          },
        },
      },
    })))
    const response = await fetchState({ projectId: 'p1' })
    const ticket = response.state?.tickets[0] as unknown as {
      workflowSteps: unknown[]
      workflowEdges: unknown[]
      workflowSnapshotId?: string
    }
    expect(ticket.workflowSteps).toEqual([{ id: 'dev', title: '开发' }])
    expect(ticket.workflowEdges).toEqual([{ from: 'dev', to: 'done' }])
    expect(ticket).not.toHaveProperty('workflowSnapshotId')
    expect(response.state).not.toHaveProperty('workflowSnapshots')
  })

  it('非 JSON 响应给出可执行的重启提示', async () => {
    await expect(readJsonResponse(new Response('<html>proxy error</html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    }), '读取工作台')).rejects.toThrow('完整重启 DSH Desktop')
  })

  it('401 纯文本 unauthorized 归为登录态暂不可用，可自动重连，不提示重启', async () => {
    const error = await readJsonResponse(
      new Response('unauthorized', { status: 401, headers: { 'content-type': 'text/plain' } }),
      '读取工作台',
    ).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(HostRequestError)
    expect(error).toMatchObject({ kind: 'auth', status: 401, retryable: true })
    expect((error as Error).message).toContain('401')
    expect((error as Error).message).not.toContain('重启')
  })

  it('503 authentication unavailable 归为宿主暂不可用，可自动重连', async () => {
    const error = await readJsonResponse(
      new Response('authentication unavailable', { status: 503 }),
      '读取工作台',
    ).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ kind: 'unavailable', status: 503, retryable: true })
  })

  it('ok:false 的业务信封仍返回给调用方，由 fetchState 判失败', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ok: false,
      error: { code: 'unauthorized', message: '宿主登录态失效。' },
    }, { status: 401 })))
    await expect(fetchState()).rejects.toMatchObject({ kind: 'auth', retryable: true })
  })

  it('成功的响应但缺少 state 时不返回空看板数据', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, revision: 1 })))
    await expect(fetchState()).rejects.toMatchObject({ kind: 'protocol', retryable: true })
  })

  it('fetch 自身拒绝（宿主进程不在 / 切网）归类为可重连的网络失败', () => {
    expect(hostFailureInfo(new TypeError('Failed to fetch'))).toMatchObject({ kind: 'network', retryable: true })
  })

})
