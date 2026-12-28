// 富文本渲染：Markdown 子集 + 防 XSS + 图片/链接安全。
import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RichText } from '../client/rich-text'

const render = (text: string) => renderToStaticMarkup(React.createElement(RichText, { text }))

describe('RichText', () => {
  it('段落 / 加粗 / 行内代码 / 链接 / 列表 / 表格 / 代码块', () => {
    const html = render('**加粗** 和 `code` 以及 [链接](https://example.com)\n\n- 一\n- 二\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n\n```js\nconst a = 1\n```')
    expect(html).toContain('<strong>加粗</strong>')
    expect(html).toContain('<code')
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('<ul')
    expect(html).toContain('<table')
    expect(html).toContain('<th')
    expect(html).toContain('const a = 1')
  })

  it('不注入原始 HTML，javascript: 链接不可点', () => {
    const html = render('<img src=x onerror=alert(1)> [坏链接](javascript:alert(1))')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('href="javascript:')
  })

  it('图片：远程直出 <img>，本地路径先显示加载占位（运行时经 util.image 转 data URL）', () => {
    expect(render('![远图](https://example.com/a.png)')).toContain('<img')
    expect(render('![本地图](/tmp/a.png)')).toContain('图片加载中')
    expect(render('/tmp/a.png')).toContain('图片加载中')
    // 相对路径（design/...）也要识别，且 JSON 数组里的多个路径不能被引号/逗号粘成一张
    expect(render('见 design/pet-game/shots/v120-owner-1-new-room.png')).toContain('图片加载中')
    expect((render('"design/pet-game/a.png","design/pet-game/b.png"').match(/图片加载中/g) ?? []).length).toBe(2)
  })

  it('本地文件路径 / Markdown 文件链接可点，图片有放大提示', () => {
    const html = render('报告见 [PDF](/tmp/report.pdf) 和 /tmp/evidence/a.log 以及 ~/Documents/notes.md')
    expect(html).toContain('href="/tmp/report.pdf"')
    expect(html).toContain('href="/tmp/evidence/a.log"')
    expect(html).toContain('href="~/Documents/notes.md"')
    expect(render('![远图](https://example.com/a.png)')).toContain('title="点击放大"')
  })

  it('中文目录的相对路径文档也能识别成链接（不进入编辑态）', () => {
    const html = render('PRD 见 docs/product/PRD-宠物养成系统.md，证据 docs/evidence/t86/README.md，另见 PRD-问答宝箱.md 和 README.md')
    expect(html).toContain('href="docs/product/PRD-宠物养成系统.md"')
    expect(html).toContain('href="docs/evidence/t86/README.md"')
    expect(html).toContain('href="PRD-问答宝箱.md"')
    expect(html).toContain('href="README.md"')
  })
})
