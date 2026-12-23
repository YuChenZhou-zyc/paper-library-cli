#!/usr/bin/env node
import { run } from '../lib/cli.js'

run(process.argv.slice(2)).then(
  (code) => { process.exitCode = code },
  (error) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`)
    process.exitCode = 1
  },
)
