// #131 桌面 OS 通知守卫：本轮彻底移除 notify.ts / startNotifyWatcher / view:'notify' 轮询，
// 不再有任何 OS 通知发送路径（result 活动留在过程记录，但不弹通知）。
import { readFile, readdir, access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const clientDir = fileURLToPath(new URL('../client/', import.meta.url))
const src = (name: string) => readFile(new URL(`../client/${name}`, import.meta.url), 'utf8')

describe('#131 OS 通知守卫', () => {
  it('notify.ts 已删除，客户端不再引用 startNotifyWatcher / view:notify', async () => {
    await expect(access(new URL('../client/notify.ts', import.meta.url))).rejects.toThrow()
    const files = (await readdir(clientDir)).filter((f) => /\.(ts|tsx)$/.test(f))
    for (const f of files) {
      const code = await src(f)
      expect(code, `${f} 不应再启动通知 watcher`).not.toContain('startNotifyWatcher')
      expect(code, `${f} 不应再轮询 view:notify`).not.toMatch(/view:\s*'notify'/)
    }
  })

  it('client 中不存在 new Notification / Notification( 发送路径（不留默认仍弹的旁路）', async () => {
    const files = (await readdir(clientDir)).filter((f) => /\.(ts|tsx)$/.test(f))
    for (const f of files) {
      const code = await src(f)
      expect(code, `${f} 不应再调用 Notification`).not.toMatch(/new\s+Notification\b/)
      expect(code, `${f} 不应再调用 Notification(`).not.toMatch(/\bNotification\s*\(/)
    }
  })

  it('服务端不再提供 view=notify 的轮询裁剪（result 活动仍完整保留在 state / 过程记录）', async () => {
    const server = await readFile(new URL('../dsh/server.ts', import.meta.url), 'utf8')
    expect(server).not.toContain("view === 'notify'")
    // result 活动仍是正常活动类型（过程记录可查，main 自动推进不受影响）
    expect(await src('detail.tsx')).toContain('result')
  })

  it('“子代理完成”不再是客户端通知文案；入口层不再挂通知 effect', async () => {
    const index = await src('index.tsx')
    expect(index).not.toContain('startNotifyWatcher')
    expect(index).not.toContain('子代理完成')
    const files = (await readdir(clientDir)).filter((f) => /\.(ts|tsx)$/.test(f))
    for (const f of files) {
      const code = await src(f)
      if (f === 'detail.tsx' || f === 'runtime-banner.tsx') continue // 历史过程记录 / 执行异常文案允许保留
      expect(code, `${f} 不应恢复“子代理完成”通知文案`).not.toContain('子代理完成')
    }
  })
})
