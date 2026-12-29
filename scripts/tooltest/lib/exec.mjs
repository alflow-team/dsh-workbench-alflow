// 子进程执行：构建命令 / dsh CLI / git archive，带超时与输出回传。
import { spawn } from 'node:child_process'
import { TooltestError } from './util.mjs'

export function run(command, args, { cwd, env = process.env, timeoutMs = 600_000, input = undefined, onLine = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      reject(new TooltestError(`命令超时（${Math.round(timeoutMs / 1000)}s）：${command} ${args.join(' ')}`, 'COMMAND_TIMEOUT'))
    }, timeoutMs)

    const feed = (chunk, sink) => {
      const text = chunk.toString()
      if (sink === 'out') stdout = (stdout + text).slice(-200_000)
      else stderr = (stderr + text).slice(-200_000)
      if (onLine) {
        for (const line of text.split(/\r?\n/)) if (line.trim()) onLine(line)
      }
    }
    child.stdout.on('data', (chunk) => feed(chunk, 'out'))
    child.stderr.on('data', (chunk) => feed(chunk, 'err'))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new TooltestError(`无法执行 ${command}：${error.message}`, 'COMMAND_FAILED'))
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

/** 二进制 stdout（git archive 用）。 */
export function runBuffer(command, args, { cwd, env = process.env, timeoutMs = 300_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      reject(new TooltestError(`命令超时（${Math.round(timeoutMs / 1000)}s）：${command} ${args.join(' ')}`, 'COMMAND_TIMEOUT'))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-20_000)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new TooltestError(`无法执行 ${command}：${error.message}`, 'COMMAND_FAILED'))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(chunks), stderr })
    })
  })
}

export async function runShell(command, { cwd, env = process.env, timeoutMs = 600_000, onLine = undefined } = {}) {
  const result = await run('/bin/sh', ['-c', command], { cwd, env, timeoutMs, onLine })
  return result
}

export function tail(text, limit = 4000) {
  if (!text) return ''
  return text.length > limit ? `…${text.slice(-limit)}` : text
}

export function describeFailure(label, result) {
  const code = result.code ?? result.signal ?? '?'
  return `${label}失败（exit ${code}）。\n${tail(result.stderr || '')}\n${tail(result.stdout || '')}`.trim()
}
