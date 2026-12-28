// 流程画布布局（纯函数）：按正向边分层、打回边不参与、保存坐标优先、包围盒含节点尺寸。
import { describe, expect, it } from 'vitest'
import { LAYOUT, autoLayout, contentBounds, layoutSteps } from '../src/domain/workflow-layout'
import type { WorkflowDef } from '../src/domain/types'

const def = (steps: WorkflowDef['steps'], edges: WorkflowDef['edges']): WorkflowDef => ({
  templateId: 't-layout',
  name: '布局',
  version: '1',
  steps,
  edges,
})

describe('autoLayout', () => {
  it('按正向边分层：a→b→c 从左到右，同层纵向对齐', () => {
    const p = autoLayout([{ id: 'a' }, { id: 'b' }, { id: 'c' }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }])
    expect(p.a!.x).toBeLessThan(p.b!.x)
    expect(p.b!.x).toBeLessThan(p.c!.x)
    expect(p.a!.y).toBe(p.b!.y)
    expect(p.b!.y).toBe(p.c!.y)
  })

  it('分支节点落在同一层、不同行', () => {
    const p = autoLayout([{ id: 'a' }, { id: 'b' }, { id: 'c' }], [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }])
    expect(p.b!.x).toBe(p.c!.x)
    expect(p.b!.y).not.toBe(p.c!.y)
    expect(p.a!.x).toBeLessThan(p.b!.x)
  })

  it('打回边不参与分层，不会把节点算回上一层', () => {
    const p = autoLayout(
      [{ id: 'a' }, { id: 'b' }],
      [{ from: 'a', to: 'b' }, { from: 'b', to: 'a', kind: 'reject' }],
    )
    expect(p.a!.x).toBeLessThan(p.b!.x)
  })

  it('环 / 不可达节点也有坐标，不会重叠在原点', () => {
    const p = autoLayout([{ id: 'a' }, { id: 'b' }, { id: 'c' }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }])
    const xs = Object.values(p).map((v) => v.x)
    expect(new Set(xs).size).toBeGreaterThan(1)
    expect(Object.values(p).every((v) => Number.isFinite(v.x) && Number.isFinite(v.y))).toBe(true)
  })
})

describe('layoutSteps / contentBounds', () => {
  it('有保存坐标时优先用坐标，缺失的节点补自动位', () => {
    const p = layoutSteps(def([{ id: 'a', x: 10, y: 20 }, { id: 'b' }], [{ from: 'a', to: 'b' }]))
    expect(p.a).toEqual({ x: 10, y: 20 })
    expect(p.b).toBeTruthy()
  })

  it('包围盒包含节点尺寸与边距', () => {
    const b = contentBounds(def([{ id: 'a', x: 0, y: 0 }], []), 10)
    expect(b.w).toBeGreaterThanOrEqual(LAYOUT.nodeW + 20)
    expect(b.h).toBeGreaterThanOrEqual(LAYOUT.nodeH + 20)
    expect(b.x).toBeLessThanOrEqual(-10)
  })
})
