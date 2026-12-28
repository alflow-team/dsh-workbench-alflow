// 插件图标契约：workbench/icon.svg 必须是官网 logo-mark.svg 的字节一致副本，并满足 DSH 宿主的插件图标规则。
// 宿主（dsh-app-boot package-meta）规则：package-root 插件读 package.json 顶层 icon（优先于 <specifier>/icon 导出）；
// 必须是相对路径、realpath 不越出 manifest 所在目录、扩展名白名单、普通文件、≤256 KiB。
// 解析失败时宿主只保留标题 / 描述、不回退默认图 —— 图标会静默消失，所以下面每条都是护栏，不是形式检查。
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const MAX_ICON_BYTES = 256 * 1024
const ICON_EXTENSIONS = ['.svg', '.png', '.jpg', '.jpeg', '.webp']
// 官网 site/public/site-media/logo-mark.svg（#2）的 SHA-256：要求字节一致，不重画、不压缩、不改属性。
const SITE_LOGO_MARK_SHA256 = '49c0d2d8f08897f81f2e4e0ae4d3ca54cc2763790101b5f4e866ccba19d6b428'

interface Manifest {
  name: string
  version: string
  private: boolean
  type: string
  license: string
  main: string
  icon?: string
  exports: Record<string, string>
  files: string[]
  dependencies: Record<string, string>
  dsh: { bundle: { patch: string }; client: { platform: string; inject: string[] } }
}

const pkgDir = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Manifest
const iconField = manifest.icon ?? ''
const iconPath = resolve(pkgDir, iconField)
const iconRel = iconField.replace(/^\.\//, '')

function normalizePattern(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

/** npm files 语义：`*` 不跨目录、`**` 跨目录、`?` 单字符；命中目录即包含其下全部文件。 */
function globToRegExp(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? ''
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${out}$`)
}

function filesCover(files: readonly string[], relPath: string): boolean {
  const segments = relPath.split('/')
  const candidates: string[] = []
  for (let end = segments.length; end > 0; end -= 1) candidates.push(segments.slice(0, end).join('/'))
  return files.some((raw) => {
    const pattern = normalizePattern(raw)
    if (!pattern) return false
    const re = globToRegExp(pattern)
    return candidates.some((candidate) => re.test(candidate))
  })
}

describe('插件图标（workbench/icon.svg）', () => {
  it('顶层 icon 是相对路径，指向包内真实存在的普通文件，realpath 不越界', () => {
    expect(manifest.icon).toBe('./icon.svg')
    expect(isAbsolute(iconField)).toBe(false)
    // 绝对路径 / scheme: / URL 一律被宿主拒绝
    expect(iconField).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)

    const stat = statSync(iconPath)
    expect(stat.isFile()).toBe(true)

    const rel = relative(realpathSync(pkgDir), realpathSync(iconPath))
    expect(rel).toBe('icon.svg')
    expect(rel.startsWith('..')).toBe(false)
    expect(isAbsolute(rel)).toBe(false)
  })

  it('图标扩展名在宿主白名单内', () => {
    expect(ICON_EXTENSIONS).toContain(extname(iconPath).toLowerCase())
    expect(extname(iconPath)).toBe('.svg')
  })

  it('图标体积不超过 256 KiB（宿主对 stat.size 与读取字节双重校验）', () => {
    const bytes = readFileSync(iconPath)
    expect(statSync(iconPath).size).toBeGreaterThan(0)
    expect(statSync(iconPath).size).toBeLessThanOrEqual(MAX_ICON_BYTES)
    expect(bytes.byteLength).toBeLessThanOrEqual(MAX_ICON_BYTES)
  })

  it('files 覆盖 icon.svg（本地目录安装看不出差异，npm pack 才会暴露漏配）', () => {
    expect(filesCover(manifest.files, iconRel)).toBe(true)
    // 反向对照：把 icon.svg 从 files 去掉后必须判为未覆盖，证明上面的断言不是恒真。
    const withoutIcon = manifest.files.filter((entry) => normalizePattern(entry) !== iconRel)
    expect(filesCover(withoutIcon, iconRel)).toBe(false)
    // 图标不能靠 npm 永远打包的 package.json / README / LICENSE / main 兜底。
    expect(['package.json', 'README.md', 'LICENSE', normalizePattern(manifest.main)]).not.toContain(iconRel)
  })

  it('与官网 logo-mark.svg 字节一致，且含预期图形（蓝底圆角方块 + 折线 + 三圆点）', () => {
    const bytes = readFileSync(iconPath)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(SITE_LOGO_MARK_SHA256)

    const svg = bytes.toString('utf8')
    expect(svg).toMatch(/^<svg\b/)
    expect(svg).toContain('viewBox="0 0 28 28"')
    expect(svg).toMatch(/<rect\b[^>]*\bwidth="28"[^>]*\bheight="28"[^>]*\brx="8"[^>]*\bfill="#2f5ae0"/)
    expect(svg).toMatch(/<path\b[^>]*\bd="M8 18 L14 10 L20 18"/)
    expect(svg).toMatch(/<path\b[^>]*\bfill="none"[^>]*\bstroke="#ffffff"[^>]*\bstroke-width="1\.9"/)

    const circles = [...svg.matchAll(/<circle\b[^>]*>/g)].map((match) => match[0] ?? '')
    expect(circles).toHaveLength(3)
    for (const [cx, cy] of [
      ['8', '18'],
      ['14', '10'],
      ['20', '18'],
    ]) {
      expect(
        circles.some(
          (circle) =>
            circle.includes(`cx="${cx}"`) &&
            circle.includes(`cy="${cy}"`) &&
            circle.includes('r="2.6"') &&
            circle.includes('fill="#ffffff"'),
        ),
      ).toBe(true)
    }
  })

  it('SVG 自包含：无脚本 / 样式 / 外链 / 位图 / foreignObject / <text> / 事件属性', () => {
    const svg = readFileSync(iconPath, 'utf8')
    // xmlns 命名空间声明是唯一允许出现的 URL。
    const withoutNs = svg.replace(/\sxmlns(:[a-zA-Z0-9-]+)?="[^"]*"/g, '')
    expect(withoutNs).not.toMatch(/https?:/i)
    expect(withoutNs).not.toContain('url(')
    expect(withoutNs).not.toContain('xlink:href')
    expect(withoutNs).not.toContain('href=')
    expect(withoutNs).not.toContain('@import')
    expect(withoutNs).not.toMatch(/<script\b/i)
    expect(withoutNs).not.toMatch(/<style\b/i)
    expect(withoutNs).not.toMatch(/<image\b/i)
    expect(withoutNs).not.toMatch(/<foreignObject\b/i)
    expect(withoutNs).not.toMatch(/<text\b/i)
    expect(withoutNs).not.toMatch(/\son[a-z]+\s*=/i)

    const tags = [...new Set([...svg.matchAll(/<\/?([a-zA-Z][\w:-]*)/g)].map((match) => match[1] ?? ''))].sort()
    expect(tags).toEqual(['circle', 'path', 'rect', 'svg'])
  })

  it('manifest 只新增 icon 与 files 里的 icon.svg，其余字段与基线一致', () => {
    expect(manifest.name).toBe('dsh-workbench-alflow')
    expect(manifest.private).toBe(true)
    expect(manifest.type).toBe('module')
    expect(manifest.license).toBe('MIT')
    expect(manifest.main).toBe('./dsh/server.js')
    // 宿主 readPluginMeta 靠 exports["./package.json"] 读 manifest，不能丢。
    expect(manifest.exports).toEqual({
      '.': './dsh/server.js',
      './client': './lib/client.js',
      './package.json': './package.json',
      './cordis.patch.yml': './cordis.patch.yml',
    })
    expect(manifest.dsh).toEqual({
      bundle: { patch: './cordis.patch.yml' },
      client: { platform: 'web', inject: ['dsh-desktop-workbenches', '@deepseek-ai/dsh-client-ui-slots'] },
    })
    expect(manifest.dependencies).toEqual({
      '@deepseek-ai/dsh-tools': '0.2.0-rc.2',
      '@deepseek-ai/schemastery': '^3.18.4',
    })
    expect(manifest.files).toEqual([
      'dsh/*.js',
      'lib/',
      'templates/',
      'roles/',
      'cordis.patch.yml',
      'README.md',
      'icon.svg',
      // #27：完整版与开源版 tgz 都带第三方版权声明（宿主入口内联了 10 个 MIT 包）。
      'THIRD_PARTY_NOTICES.md',
      'licenses/',
    ])
    // 版本号不写死：发布票会升版本，本票「不升版本」由 git diff 核对，这里只要求仍是合法 semver。
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/)
  })
})
