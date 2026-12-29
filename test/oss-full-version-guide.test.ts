// #27：开源版里的完整版引导——只在开源变体出现，是面板「⋯」菜单里的一行链接，指向官网（不是登录 UI）。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const panel = readFileSync(new URL('../client/panel.tsx', import.meta.url), 'utf8')

describe('开源版的完整版引导（纯链接，不含账号界面）', () => {
  it('面板「⋯」菜单有一个只对开源变体渲染的官网链接', () => {
    expect(panel).toContain("WORKBENCH_VARIANT === 'oss'")
    expect(panel).toContain("openHref('https://alflow.cn')")
    expect(panel).toContain('需要登录 / 跨设备协作？了解完整版')
    expect(panel).toContain('使用完整版 → alflow.cn')
  })

  it('引导不引入登录入口：面板里没有账号 / 登录按钮', () => {
    expect(panel).not.toMatch(/aria-label="[^"]*登录/)
    expect(panel).not.toMatch(/>\s*登录\s*</)
  })
})
