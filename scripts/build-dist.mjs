#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import esbuild from 'esbuild'
import { build as viteBuild } from 'vite'
import vue from '@vitejs/plugin-vue'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(repoRoot, 'package.json'))
const args = process.argv.slice(2)
const hostOnly = args.includes('--host-only')
const cliOnly = args.includes('--cli-only')

function depDir(name) {
  let dir = path.dirname(require.resolve(name))
  for (;;) {
    const pkg = path.join(dir, 'package.json')
    if (fs.existsSync(pkg) && JSON.parse(fs.readFileSync(pkg, 'utf8')).name === name) return dir
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error(`Cannot locate ${name}`)
    dir = parent
  }
}

async function buildHost() {
  const outDir = path.join(repoRoot, 'dist/dev-host')
  await viteBuild({
    root: path.join(repoRoot, 'packages/dev-host'),
    base: '/__host/',
    configFile: false,
    logLevel: 'warn',
    plugins: [vue()],
    resolve: {
      alias: [{ find: /^vue$/, replacement: path.join(depDir('vue'), 'dist/vue.runtime.esm-bundler.js') }],
    },
    define: {
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
    build: { outDir, emptyOutDir: true },
  })
  console.log('built dist/dev-host')
}

async function buildCli() {
  const outDir = path.join(repoRoot, 'dist/cli')
  fs.mkdirSync(outDir, { recursive: true })
  const common = {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    packages: 'external',
    sourcemap: true,
    logLevel: 'warning',
  }
  await esbuild.build({
    ...common,
    entryPoints: [path.join(repoRoot, 'packages/cli/src/bin.ts')],
    outfile: path.join(outDir, 'bin.mjs'),
  })
  await esbuild.build({
    ...common,
    entryPoints: [path.join(repoRoot, 'packages/cli/src/index.ts')],
    outfile: path.join(outDir, 'index.mjs'),
  })
  try {
    fs.chmodSync(path.join(outDir, 'bin.mjs'), 0o755)
  } catch {
    // Windows ignores chmod
  }
  console.log('built dist/cli/{bin.mjs,index.mjs}')
}

if (!cliOnly) await buildHost()
if (!hostOnly) await buildCli()
