import { describe, expect, it } from 'vitest'
import { interruptChild, PlatformServices } from '../src/host/platform-services'

describe('PlatformServices', () => {
  it('ctx.get 取不到（未 active）时用 strict=false 再取一次；没有 get 返回 undefined', () => {
    const lazy = { get: (name: string, strict = true) => (name === 'sessionQuery' ? (strict ? undefined : { readSurface() {} }) : undefined) }
    expect(PlatformServices.sessionQuery(lazy)).toBeDefined()
    expect(PlatformServices.subagents(lazy)).toBeUndefined()
    expect(PlatformServices.sessionQuery(undefined)).toBeUndefined()
    expect(PlatformServices.sessionQuery({ get: () => { throw new Error('not injected') } })).toBeUndefined()
  })
})

describe('interruptChild：按平台版本适配中断接口', () => {
  it('优先 interruptByParent（rc.2），再 interruptByUser（本机 Desktop），最后 interrupt(id,{kind:user})', () => {
    const calls: string[] = []
    expect(
      interruptChild(
        {
          interruptByParent: (c, p, m) => (calls.push(`parent:${c}:${p}:${m}`), { admitted: true }),
          interruptByUser: () => (calls.push('user'), { accepted: true }),
        },
        'child-1',
        'parent-1',
      ),
    ).toEqual({ admitted: true })
    expect(calls).toEqual(["parent:child-1:parent-1:continuable"])
    calls.length = 0
    expect(interruptChild({ interruptByUser: (c) => (calls.push(`user:${c}`), { accepted: true }) }, 'child-2', 'parent-2')).toEqual({ accepted: true })
    expect(calls).toEqual(['user:child-2'])
    calls.length = 0
    expect(interruptChild({ interrupt: (c, a) => (calls.push(`core:${c}:${a.kind}`), undefined) }, 'child-3')).toEqual({ accepted: true })
    expect(calls).toEqual(['core:child-3:user'])
    expect(() => interruptChild({}, 'child-4')).toThrow(/中断接口/)
  })
})
