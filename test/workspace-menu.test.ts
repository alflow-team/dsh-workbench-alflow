import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  EMPTY_WORKSPACE_PROJECT_ACTIONS,
  ensureWorkspaceProject,
  findWorkspaceProject,
  workspaceActionFromTabParams,
  workspaceInfoFromTabParams,
  workspaceTargetForKey,
  workspaceTargetForSession,
  workspaceTabParams,
  type WorkspaceMenuTarget,
  type WorkspaceProjectApi,
} from '../client/workspace-menu'
import type { Project, StateResponse } from '../client/api'
import { pickWorkspaceProject, workspaceProjectsFor } from '../client/panel'

const target: WorkspaceMenuTarget = {
  workspaceId: 'ws-1',
  path: 'C:\\repo\\example-docs',
  displayTitle: 'example-docs',
}

const project: Project = {
  id: 'project-1',
  name: 'example-docs',
  workspaceId: 'ws-1',
  createdAt: 1,
  archived: false,
}

function state(projects: Project[]): StateResponse {
  return {
    ok: true,
    state: {
      projects,
    } as StateResponse['state'],
  }
}

function api(
  stateResponse: StateResponse,
  createResponse: Awaited<ReturnType<WorkspaceProjectApi['command']>> = { ok: true, result: project },
): WorkspaceProjectApi {
  return {
    fetchState: vi.fn(async () => stateResponse),
    command: vi.fn(async () => createResponse),
  }
}

describe('工作区菜单的 AlFlow 项目', () => {

  it('没有工作区时不会把未绑定同步项目误当成当前项目', () => {
    const unbound = { ...project, id: 'project-unbound', workspaceId: undefined }
    const other = { ...project, id: 'project-other', workspaceId: 'ws-2' }
    expect(workspaceProjectsFor([unbound, project, other], undefined)).toEqual([])
    expect(workspaceProjectsFor([unbound, project, other], 'ws-1').map((item) => item.id)).toEqual(['project-1'])
  })

  it('只认当前工作区的未归档项目', () => {
    expect(findWorkspaceProject(state([project]).state, 'ws-1')?.id).toBe('project-1')
    expect(findWorkspaceProject(state([project]).state, 'ws-2')).toBeUndefined()
    expect(findWorkspaceProject(state([{ ...project, archived: true }]).state, 'ws-1')).toBeUndefined()
  })

  it('多个项目可同时绑定一个工作区，按显式选择 / 当前任务 / 会话 / 精确路径稳定选中', () => {
    const docs = { ...project, id: 'docs', name: 'example-docs', repoPath: '/repo/example-docs' }
    const workbench = {
      ...project,
      id: 'workbench',
      name: 'AlFlow 工作台',
      repoPath: '/repo/example-docs/example-workbench',
      mainSessionId: 'session-workbench',
    }
    const projects = [docs, workbench]
    expect(pickWorkspaceProject(projects, 'ws-1', { preferredId: 'workbench' })?.id).toBe('workbench')
    expect(pickWorkspaceProject(projects, 'ws-1', { openTicketProjectId: 'workbench' })?.id).toBe('workbench')
    expect(pickWorkspaceProject(projects, 'ws-1', { currentSessionId: 'session-workbench' })?.id).toBe('workbench')
    expect(pickWorkspaceProject(projects, 'ws-1', { workspacePath: workbench.repoPath })?.id).toBe('workbench')
    expect(findWorkspaceProject(state(projects).state, 'ws-1', workbench.repoPath)?.id).toBe('workbench')
  })

  it('面板不会在挂载或热更新后自动解除已有项目绑定', () => {
    const source = readFileSync(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    expect(source).not.toContain('已把其他 ${remove.length} 个误绑项目')
    expect(source).not.toContain('这个工作区误绑定了')
    expect(source).toContain('aria-label="当前项目"')
  })

  it('已有项目时直接复用，不再创建', async () => {
    const fake = api(state([project]))
    await expect(ensureWorkspaceProject(target, fake)).resolves.toEqual({ project, created: false })
    expect(fake.command).not.toHaveBeenCalled()
  })

  it('空工作区按菜单标题创建项目并绑定工作区', async () => {
    const fake = api(state([]))
    await expect(ensureWorkspaceProject(target, fake)).resolves.toEqual({ project, created: true })
    expect(fake.command).toHaveBeenCalledWith({
      op: 'project.create',
      input: { name: 'example-docs', workspaceId: 'ws-1' },
    })
  })

  it('并发冲突时重新读取并复用另一个窗口创建的项目', async () => {
    const raced = { ...project, id: 'project-raced' }
    const fetchState = vi.fn()
      .mockResolvedValueOnce(state([]))
      .mockResolvedValueOnce(state([raced]))
    const command = vi.fn(async () => ({
      ok: false,
      error: { code: 'workspace_has_project', message: '已有项目' },
    }))
    await expect(ensureWorkspaceProject(target, { fetchState, command })).resolves.toEqual({
      project: raced,
      created: false,
    })
    expect(fetchState).toHaveBeenCalledTimes(2)
  })

  it('标签页参数可跨 DSH 导航恢复固定工作区', () => {
    const params = workspaceTabParams(target, project.id)
    expect(workspaceInfoFromTabParams(params)).toEqual({
      workspaceId: 'ws-1',
      title: 'example-docs',
      path: 'C:\\repo\\example-docs',
    })
    expect(workspaceInfoFromTabParams({})).toBeUndefined()
    expect(workspaceActionFromTabParams(
      workspaceTabParams(target, undefined, 'bind-cloud-project'),
    )).toBe('bind-cloud-project')
    expect(workspaceActionFromTabParams({ workspaceAction: 'unknown' })).toBeUndefined()
  })

  it('按当前会话找到所属工作区，供自动打开任务看板使用', () => {
    const rows = [
      { workspaceId: 'ws-1', title: '关联工作区', path: '/repo/a', sessionIds: ['session-a'] },
      { workspaceId: 'ws-2', title: '其他工作区', path: '/repo/b', sessionIds: ['session-b'] },
    ]
    expect(workspaceTargetForSession(rows, 'session-a')).toEqual({
      workspaceId: 'ws-1',
      path: '/repo/a',
      displayTitle: '关联工作区',
    })
    expect(workspaceTargetForSession(rows, 'missing')).toBeUndefined()
    expect(workspaceTargetForSession(rows, undefined)).toBeUndefined()
    expect(workspaceTargetForKey(rows, 'ws-2', '其他工作区')).toEqual({
      workspaceId: 'ws-2',
      path: '/repo/b',
      displayTitle: '其他工作区',
    })
    expect(workspaceTargetForKey(rows, 'legacy-key', '工作区 其他工作区')).toMatchObject({
      workspaceId: 'ws-2',
    })
  })

})
