// #164 QA B1 回归：候选弹层首项聚焦（工作台 / 聊天卡片 / 原生 alflow:// 链接）、
// 原生链接 Esc 兜底、hover 卡无回归。用真实无头 Chrome 跑真实客户端组件。
// 依赖只有仓库已有的 esbuild + 本机 Chrome；找不到 Chrome 的机器跳过（不阻断全量测试）。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

function findChrome(): string | undefined {
  const localAppData = process.env.LOCALAPPDATA
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    localAppData ? join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  return candidates.find((candidate): candidate is string => !!candidate && existsSync(candidate))
}

function decodeHtml(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

interface FocusResult {
  total: number
  passed: number
  failed: number
  results: Array<{ name: string; ok: boolean; detail?: string }>
}

const chromePath = findChrome()
const harnessPath = fileURLToPath(new URL('./ticket-ref-focus.harness.tsx', import.meta.url))

describe.skipIf(!chromePath)('#164 候选弹层初始聚焦（真实 Chrome）', () => {
  it(
    '三处入口首项聚焦；原生链接焦点在触发链接时 Esc 关闭；hover 卡无回归',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'alflow-t164-focus-'))
      try {
        await build({
          entryPoints: [harnessPath],
          bundle: true,
          outfile: join(dir, 'harness.js'),
          format: 'iife',
          platform: 'browser',
          jsx: 'automatic',
          define: { 'process.env.NODE_ENV': '"production"' },
          logLevel: 'silent',
        })
        writeFileSync(join(dir, 'index.html'), [
          '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}</style></head><body>',
          '<div id="app"></div><div id="overlay-root"></div><div id="native-root"></div><pre id="result">PENDING</pre>',
          '<script src="./harness.js"></script>',
          '</body></html>',
        ].join(''))
        const run = spawnSync(
          chromePath!,
          [
            '--headless=new',
            '--disable-gpu',
            '--no-sandbox',
            '--no-first-run',
            '--no-default-browser-check',
            `--user-data-dir=${join(dir, 'profile')}`,
            '--virtual-time-budget=20000',
            '--dump-dom',
            pathToFileURL(join(dir, 'index.html')).href,
          ],
          { encoding: 'utf8', timeout: 90_000, maxBuffer: 32 * 1024 * 1024 },
        )
        if (run.error) throw run.error
        const stdout = run.stdout ?? ''
        const match = /<pre id="result">([\s\S]*?)<\/pre>/.exec(stdout)
        if (!match) {
          throw new Error(`未找到测试结果（exit=${run.status}）\nstdout=${stdout.slice(0, 1200)}\nstderr=${(run.stderr ?? '').slice(0, 1200)}`)
        }
        const parsed = JSON.parse(decodeHtml(match[1]!)) as FocusResult
        const failed = parsed.results.filter((result) => !result.ok)
        expect(failed, JSON.stringify(failed, null, 2)).toEqual([])
        expect(parsed.failed).toBe(0)
        expect(parsed.total).toBeGreaterThanOrEqual(18)
        expect(parsed.passed).toBe(parsed.total)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    120_000,
  )
})
