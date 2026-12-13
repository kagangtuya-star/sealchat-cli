import fs from 'node:fs'
import path from 'node:path'
import { CHANNEL_APP_THREE_VERSION, validateManifest } from '../../sdk/src/manifest'
import type { ChannelAppManifestV1 } from '../../sdk/src/types'
import { dependencyPackageDir, packageRoot } from './paths'

export const SDK_IMPORT = '@sealchat/channel-app-sdk'
const THREE_IMPORTS = ['three', 'sealchat:three']

export function readProjectManifest(projectDir: string): ChannelAppManifestV1 {
  const file = path.join(projectDir, 'manifest.json')
  if (!fs.existsSync(file)) throw new Error(`${file} not found`)
  return validateManifest(JSON.parse(fs.readFileSync(file, 'utf8')))
}

function threeModulePath(): string {
  const dir = dependencyPackageDir('three')
  const version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
  if (version !== CHANNEL_APP_THREE_VERSION) {
    throw new Error(`@sealchat/cli resolved three ${version}; Channel Apps pin ${CHANNEL_APP_THREE_VERSION}`)
  }
  return path.join(dir, 'build/three.module.js')
}

export function sealchatChannelApp(options: { projectDir: string }): any {
  const manifest = readProjectManifest(options.projectDir)
  const builtinThree = manifest.builtins?.three === CHANNEL_APP_THREE_VERSION
  let command: 'build' | 'serve' = 'build'

  return {
    name: 'sealchat-channel-app',
    enforce: 'pre',
    config(_config: unknown, env: { command: 'build' | 'serve' }) {
      command = env.command
      return {
        base: './',
        resolve: {
          alias: [
            { find: SDK_IMPORT, replacement: path.join(packageRoot, 'packages/sdk/src/index.ts') },
            { find: /^vue$/, replacement: path.join(dependencyPackageDir('vue'), 'dist/vue.runtime.esm-bundler.js') },
          ],
        },
        build: {
          modulePreload: { polyfill: false },
          rollupOptions: builtinThree ? { external: THREE_IMPORTS } : {},
        },
        server: {
          fs: {
            allow: [options.projectDir, path.join(packageRoot, 'packages/sdk'), dependencyPackageDir('three')],
          },
        },
        define: {
          __VUE_OPTIONS_API__: 'true',
          __VUE_PROD_DEVTOOLS__: 'false',
          __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
        },
      }
    },
    resolveId(source: string) {
      if (!THREE_IMPORTS.includes(source)) return null
      if (!builtinThree) {
        if (source === 'sealchat:three') {
          this.error('import "sealchat:three" requires builtins.three in manifest.json')
        }
        return null
      }
      return command === 'build' ? { id: source, external: true } : threeModulePath()
    },
    load(id: string) {
      if (/(^|[\\/])\.sealchat-dev([\\/]|$)/i.test(id)) this.error('Dev Host attachment storage cannot be imported')
      if (/^node:/.test(id)) this.error(`Channel App frontend cannot import ${id}`)
      return null
    },
    generateBundle(_options: unknown, bundle: Record<string, any>) {
      for (const [name, chunk] of Object.entries(bundle)) {
        if (chunk.type !== 'chunk') continue
        for (const imported of chunk.imports as string[]) {
          if (imported.startsWith('node:')) {
            this.error(`${name} imports ${imported}; Node modules are not available to Channel Apps`)
          }
        }
      }
    },
  }
}
