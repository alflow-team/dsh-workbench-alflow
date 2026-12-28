import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { findStartStep, reachableFrom, validateWorkflow } from '../src/domain/workflow'
import type { WorkflowDef } from '../src/domain/types'

const load = (file: string): WorkflowDef =>
  JSON.parse(readFileSync(new URL(`../templates/${file}`, import.meta.url), 'utf8')) as WorkflowDef

describe('内置模板', () => {
  it('software-dev.json 通过校验', () => {
    const result = validateWorkflow(load('software-dev.json'))
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.entryId).toBe('req-review')
    const dev = load('software-dev.json')
    expect(dev.edges.some((e) => e.from === 'merge-revert' && e.to === 'staging-deploy')).toBe(true)
    expect(dev.edges.some((e) => e.from === 'release-rollback' && e.to === 'release-plan')).toBe(true)
  })

  it('simple-kanban.json 通过校验，入口是 todo', () => {
    const result = validateWorkflow(load('simple-kanban.json'))
    expect(result.ok).toBe(true)
    expect(result.entryId).toBe('todo')
  })

  it('打回边显式声明 kind=reject；需求调整 / 免设计 / 重新打开都是真实边', () => {
    const dev = load('software-dev.json')
    const reject = dev.edges.filter((e) => e.kind === 'reject').map((e) => `${e.from}->${e.to}`)
    expect(reject).toEqual(
      expect.arrayContaining([
        'code-review->dev-frontend',
        'code-review->dev-backend',
        'qa-testing->dev-backend',
        'qa-testing->dev-frontend',
        'user-acceptance->dev-backend',
        'user-acceptance->dev-frontend',
        'ui-design->req-review',
      ]),
    )
    expect(reject).not.toContain('staging-deploy->code-review')
    expect(dev.edges.some((e) => e.from === 'merge' && e.to === 'qa-testing')).toBe(false)
    // 需求明确的小改动可以不走过场式的 ui-design
    expect(dev.edges.some((e) => e.from === 'req-review' && e.to === 'dev-frontend')).toBe(true)
    const simple = load('simple-kanban.json')
    expect(simple.edges.some((e) => e.from === 'finished' && e.to === 'executing' && e.kind === 'reject')).toBe(true)
  })
})

describe('validateWorkflow', () => {
  const linear = {
    steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ],
  }

  it('空节点拒绝', () => {
    expect(validateWorkflow({ steps: [], edges: [] }).ok).toBe(false)
  })

  it('边的 kind 只能是 forward / reject', () => {
    const bad = { ...linear, edges: [...linear.edges, { from: 'c', to: 'a', kind: 'sideways' as never }] }
    expect(validateWorkflow(bad).errors.join('\n')).toMatch(/kind 只能是 forward \/ reject/)
  })

  it('重复 id 拒绝', () => {
    const r = validateWorkflow({ steps: [{ id: 'a' }, { id: 'a' }], edges: [] })
    expect(r.ok).toBe(false)
    expect(r.errors[0]).toMatch(/重复/)
  })

  it('悬空边拒绝', () => {
    const r = validateWorkflow({ steps: [{ id: 'a' }], edges: [{ from: 'a', to: 'ghost' }] })
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/ghost/)
  })

  it('边指向系统态是合法的（simple-kanban 就是这种）', () => {
    const r = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'b' }],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'a', to: 'cancelled' },
        { from: 'b', to: 'done' },
      ],
    })
    expect(r.ok).toBe(true)
  })

  it('显式进入 blocked 的节点必须保留可继续工作的出口', () => {
    const onlyBlocked = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'recovery' }],
      edges: [
        { from: 'a', to: 'recovery' },
        { from: 'recovery', to: 'blocked' },
      ],
    })
    expect(onlyBlocked.ok).toBe(false)
    expect(onlyBlocked.errors.join()).toMatch(/节点 recovery 没有通往其他节点或 done 的恢复出口/)
    expect(onlyBlocked.errors.join()).toMatch(/增加恢复边/)

    const selfLoopOnly = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'recovery' }],
      edges: [
        { from: 'a', to: 'recovery' },
        { from: 'recovery', to: 'recovery' },
        { from: 'recovery', to: 'blocked' },
      ],
    })
    expect(selfLoopOnly.ok).toBe(false)

    const withDownstream = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'recovery' }, { id: 'verify' }],
      edges: [
        { from: 'a', to: 'recovery' },
        { from: 'recovery', to: 'blocked' },
        { from: 'recovery', to: 'verify' },
      ],
    })
    expect(withDownstream.ok).toBe(true)

    const withDone = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'recovery' }],
      edges: [
        { from: 'a', to: 'recovery' },
        { from: 'recovery', to: 'blocked' },
        { from: 'recovery', to: 'done' },
      ],
    })
    expect(withDone.ok).toBe(true)
  })

  it('节点 id 不能与系统态同名（旧版 simple-kanban 的 done 节点就是这种撞名）', () => {
    const r = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'done' }],
      edges: [{ from: 'a', to: 'done' }],
    })
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/不能与系统态同名：done/)
    // 边的终点仍然可以是系统态
    expect(validateWorkflow({ steps: [{ id: 'a' }], edges: [{ from: 'a', to: 'done' }] }).ok).toBe(true)
  })

  it('从入口不可达的节点拒绝', () => {
    const r = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'b' }, { id: 'orphan' }],
      edges: [{ from: 'a', to: 'b' }],
    })
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/不可达：orphan/)
  })

  it('环（逆向边）是合法的', () => {
    const r = validateWorkflow({
      steps: [{ id: 'a' }, { id: 'b' }],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
      ],
    })
    expect(r.ok).toBe(true)
  })

  it('没有边信息时退回第一个节点做入口', () => {
    expect(findStartStep(linear.steps)?.id).toBe('a')
  })

  it('reachableFrom 覆盖正向与逆向', () => {
    const edges = [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
      { from: 'b', to: 'c' },
    ]
    expect([...reachableFrom('a', edges)].sort()).toEqual(['a', 'b', 'c'])
  })
})
