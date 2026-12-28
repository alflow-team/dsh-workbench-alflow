import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  autoReconcileUnknownEffects,
  classifyToolEffect,
  classifyToolResult,
  createToolEffectWatcher,
  inferGitCwd,
  redactCommand,
  type EffectProbe,
} from '../src/runtime/effects'
import { RuntimeStore } from '../src/runtime/store'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'alflow-runtime-effects-'))
  roots.push(value)
  return value
}

const probe: EffectProbe = {
  inspectGit: async () => ({ head: 'bbbbbbbbbbbb', branch: 'feat/x' }),
  readRemoteHead: async ({ branch }) => branch === 'feat/x' ? 'bbbbbbbbbbbb' : undefined,
}

describe('side-effect classification and durability', () => {
  it('classifies commit / push / deploy from shell tools and redacts credentials', () => {
    expect(classifyToolEffect('bash', { command: 'git add . && git commit -m done' })).toMatchObject({ kind: 'commit' })
    expect(classifyToolEffect('bash', { command: 'git push origin HEAD:feat/x' })).toMatchObject({ kind: 'push' })
    expect(classifyToolEffect('bash', {
      command: 'curl -H "Authorization: Bearer abc123" https://user:pass@example.test && kubectl apply -f deploy.yml',
    })).toMatchObject({ kind: 'deploy' })
    const redacted = redactCommand('deploy --token super-secret Authorization: Bearer abc123 https://u:p@host')
    expect(redacted).not.toContain('super-secret')
    expect(redacted).not.toContain('abc123')
    expect(redacted).not.toContain('u:p@')
  })

  it('does not classify a read-only Python heredoc that merely mentions staging-deploy', () => {
    const command = `python3 - <<'EOF'
import json, glob
for path in glob.glob('/tmp/tickets/*.json'):
    ticket = json.load(open(path))
    if 'staging-deploy' in ticket.get('nodeSessions', {}):
        print(ticket.get('number'), ticket.get('status'))
EOF`
    expect(classifyToolEffect('bash', { command })).toBeUndefined()
    expect(classifyToolEffect('bash', {
      command: 'deploy --production && echo done',
    })).toMatchObject({ kind: 'deploy' })
  })

  it('tracks the repository used by cd / git -C instead of the parent Session header', () => {
    expect(inferGitCwd("cd '/repo/wt' && git status && git commit -m x", '/repo/main')).toBe('/repo/wt')
    expect(inferGitCwd("git status && git -C '/repo/other' commit -m x", '/repo/main')).toBe('/repo/other')
    expect(inferGitCwd(
      "set -e\ncd '/repo/main' && git status\ncd '/repo/wt' && git commit -m x\ncd '/repo/main'",
      '/repo/main',
    )).toBe('/repo/wt')
  })

  it('records started before dispatch and records a foreground success as committed', async () => {
    const store = new RuntimeStore(await root())
    let head = 'aaaaaaaaaaaa'
    const watcher = createToolEffectWatcher({
      store,
      probe: {
        inspectGit: async () => ({ head, branch: 'feat/x' }),
      },
      now: () => 100,
      resolveRun: async () => ({ id: 'main:t1', ticketId: 't1' }),
    })
    const seen: string[] = []
    const result = await watcher.wrap({
      name: 'bash',
      callId: 'call-1',
      arguments: { command: 'git commit -m test' },
      agent: { id: 's1', session: { header: { cwd: '/repo' } } },
    }, async () => {
      const persisted = await store.read()
      seen.push(persisted.effects['s1:call-1']?.state ?? 'missing')
      head = 'bbbbbbbbbbbb'
      return { isError: false, value: { kind: 'foreground', exitCode: 0 } }
    })
    expect(result.isError).toBe(false)
    expect(seen).toEqual(['started'])
    expect((await store.read()).effects['s1:call-1']).toMatchObject({
      state: 'committed',
      intent: { kind: 'commit', headBefore: 'aaaaaaaaaaaa', cwd: '/repo' },
      result: { exitCode: 0, headAfter: 'bbbbbbbbbbbb' },
    })
  })

  it('does not dispatch the body when the pre-dispatch ledger cannot be persisted', async () => {
    const watcher = createToolEffectWatcher({
      store: {
        read: async () => ({ effects: {} }),
        startEffect: async () => { throw new Error('disk full') },
      } as unknown as RuntimeStore,
    })
    let dispatched = false
    await expect(watcher.wrap({
      name: 'bash',
      callId: 'call-1',
      arguments: { command: 'git push' },
      agent: { id: 's1' },
    }, async () => {
      dispatched = true
      return { isError: false }
    })).rejects.toThrow(/已阻止 bash/)
    expect(dispatched).toBe(false)
  })

  it('AC-11-1：未确认副作用只拦截同 kind 同目标；同仓库 commit / 其它仓库 push 不受影响', async () => {
    const store = new RuntimeStore(await root())
    const effect = await store.startEffect({
      sessionId: 's1',
      callId: 'old',
      now: 1,
      intent: {
        kind: 'push',
        toolName: 'bash',
        summary: 'git push origin main',
        argumentsHash: 'x',
        cwd: '/repo/a',
        target: 'origin:main',
      },
    })
    await store.finishEffect(effect.id, { state: 'unknown', now: 2 })
    const watcher = createToolEffectWatcher({
      store,
      probe: { inspectGit: async () => ({ head: 'aaaaaaaaaaaa', branch: 'main' }) },
      resolveCwd: async () => '/repo/a',
    })
    let dispatched = 0
    const run = (callId: string, command: string, cwd: string) => watcher.wrap({
      name: 'bash',
      callId,
      arguments: { command, workdir: cwd },
      agent: { id: 's1' },
    }, async () => {
      dispatched += 1
      return { isError: false, value: { exitCode: 0 } }
    })
    // 同仓库 git commit：kind 不同，放行。
    await run('c1', 'git commit -m x', '/repo/a')
    // 其它仓库的 push：cwd 不同，放行。
    await run('c2', 'git push origin main', '/repo/b')
    // 同仓库、同 remote/branch 的 push：拦截。
    await expect(run('c3', 'git push origin main', '/repo/a')).rejects.toThrow(/同.*副作用|结果未确认/)
    expect(dispatched).toBe(2)
    // 同仓库不同分支的 push：target 不同，放行。
    await run('c4', 'git push origin feature', '/repo/a')
    expect(dispatched).toBe(3)
  })

  it('immediately reconciles a failed compound commit as not executed when HEAD did not move', async () => {
    const store = new RuntimeStore(await root())
    const inspected: string[] = []
    const watcher = createToolEffectWatcher({
      store,
      probe: {
        inspectGit: async (cwd) => {
          inspected.push(cwd)
          return { head: 'aaaaaaaaaaaa', branch: 'main' }
        },
      },
      resolveCwd: async () => '/repo/main',
      now: () => 100,
    })
    await watcher.wrap({
      name: 'bash',
      callId: 'failed-commit',
      arguments: {
        command: "set -e\ncd '/repo/main' && git status\ncd '/repo/wt' && git commit -m docs",
      },
      agent: { id: 's1', session: { header: { cwd: '/repo/main' } } },
    }, async () => ({
      isError: false,
      value: { exitCode: 1 },
      content: [{ type: 'text', text: 'error: missing config key GIT_CONFIG_KEY_0' }],
    }))
    expect(inspected).toEqual(['/repo/wt', '/repo/wt'])
    expect((await store.read()).effects['s1:failed-commit']).toMatchObject({
      state: 'reconciled',
      intent: { cwd: '/repo/wt', headBefore: 'aaaaaaaaaaaa' },
      result: {
        exitCode: 1,
        headAfter: 'aaaaaaaaaaaa',
        error: expect.stringContaining('missing config key GIT_CONFIG_KEY_0'),
      },
      confirmation: {
        outcome: 'not_executed',
        evidence: expect.stringContaining('没有产生新提交'),
      },
    })
    expect(Object.values((await store.read()).effects).filter((effect) => effect.state === 'unknown')).toHaveLength(0)
  })

  it('marks a non-zero commit command as executed when it committed before a later failure', async () => {
    const store = new RuntimeStore(await root())
    let calls = 0
    const watcher = createToolEffectWatcher({
      store,
      probe: {
        inspectGit: async () => ({ head: ++calls === 1 ? 'aaaaaaaaaaaa' : 'bbbbbbbbbbbb', branch: 'main' }),
      },
      resolveCwd: async () => '/repo',
      now: () => 100,
    })
    await watcher.wrap({
      name: 'bash',
      callId: 'partial-commit',
      arguments: { command: 'git commit -m x && false' },
      agent: { id: 's1' },
    }, async () => ({ isError: false, value: { exitCode: 1 } }))
    expect((await store.read()).effects['s1:partial-commit']).toMatchObject({
      state: 'reconciled',
      result: { headAfter: 'bbbbbbbbbbbb' },
      confirmation: { outcome: 'executed' },
    })
  })

  it('requires high-risk shell actions to stay in the foreground', async () => {
    const store = new RuntimeStore(await root())
    const watcher = createToolEffectWatcher({ store })
    let dispatched = false
    await expect(watcher.wrap({
      name: 'bash',
      callId: 'bg',
      arguments: { command: 'git push origin main', run_in_background: true },
      agent: { id: 's1' },
    }, async () => {
      dispatched = true
      return { isError: false }
    })).rejects.toThrow(/必须前台执行/)
    expect(dispatched).toBe(false)
  })

  it.each([
    [{ isError: true, error: { message: 'connection reset' } }, 'unknown'],
    [{ isError: false, value: { kind: 'background', jobId: 'job-1' } }, 'unknown'],
    [{ isError: false, value: { kind: 'foreground', exitCode: 7 } }, 'unknown'],
    [{ isError: false, value: { kind: 'foreground', exitCode: 0 } }, 'committed'],
  ] as const)('classifies shell evidence conservatively: %j', (result, expected) => {
    expect(classifyToolResult('bash', result).state).toBe(expected)
  })

  it('auto-reconciles a commit from changed HEAD, but leaves deploy unknown', async () => {
    const store = new RuntimeStore(await root())
    const commit = await store.startEffect({
      sessionId: 's1',
      callId: 'c1',
      now: 100,
      intent: {
        kind: 'commit',
        toolName: 'bash',
        cwd: '/repo',
        summary: 'git commit',
        argumentsHash: 'a',
        headBefore: 'aaaaaaaaaaaa',
      },
    })
    await store.finishEffect(commit.id, { state: 'unknown', now: 101 })
    const deploy = await store.startEffect({
      sessionId: 's1',
      callId: 'c2',
      now: 100,
      intent: {
        kind: 'deploy',
        toolName: 'bash',
        cwd: '/repo',
        summary: 'kubectl apply',
        argumentsHash: 'b',
      },
    })
    await store.finishEffect(deploy.id, { state: 'unknown', now: 101 })

    const outcome = await autoReconcileUnknownEffects({
      store,
      effects: Object.values((await store.read()).effects),
      probe,
      now: () => 200,
    })
    expect(outcome.reconciled.map((effect) => effect.id)).toEqual([commit.id])
    expect(outcome.pending.map((effect) => effect.id)).toEqual([deploy.id])
    expect((await store.read()).effects[commit.id]).toMatchObject({
      state: 'reconciled',
      confirmation: { outcome: 'executed' },
    })
  })
})
