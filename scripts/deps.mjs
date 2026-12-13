// Shared by standalone acceptance scripts and bundled tests under dist/.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

let dir = path.dirname(fileURLToPath(import.meta.url))
while (!fs.existsSync(path.join(dir, 'sync-manifest.json'))) {
  if (dir === path.dirname(dir)) throw Error('Cannot locate sealchat-cli checkout')
  dir = path.dirname(dir)
}
export const toolRoot = dir
export const repoRoot = path.resolve(process.env.SEALCHAT_REPO_DIR || path.join(dir, '../..'))
export const loadToolDependency = createRequire(path.join(dir, 'package.json'))
export const importToolDependency = name => import(name)
