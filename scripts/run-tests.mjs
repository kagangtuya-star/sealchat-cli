#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testsDir = path.join(repoRoot, 'tests')
const outDir = path.join(repoRoot, 'dist/tests')
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const entries = fs
  .readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()

if (!entries.length) {
  console.error('No test files found in tests/')
  process.exit(1)
}

const builtFiles = []
for (const entry of entries) {
  const outfile = path.join(outDir, entry.replace(/\.ts$/, '.mjs'))
  await esbuild.build({
    entryPoints: [path.join(testsDir, entry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    packages: 'external',
    sourcemap: 'inline',
    logLevel: 'warning',
  })
  builtFiles.push(outfile)
}

const res = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...builtFiles], {
  cwd: repoRoot,
  stdio: 'inherit',
})
process.exit(res.status ?? 1)
