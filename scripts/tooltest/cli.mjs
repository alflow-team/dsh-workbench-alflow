#!/usr/bin/env node
// 入口：node scripts/tooltest/cli.mjs <command> [options]
import { runTooltest } from './lib/runner.mjs'

const code = await runTooltest(process.argv.slice(2), { debug: process.env.TOOLTEST_DEBUG === '1' })
process.exitCode = code
