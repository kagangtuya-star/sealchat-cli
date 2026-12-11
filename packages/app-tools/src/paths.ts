import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

function findPackageRoot(startDir: string): string {
  let dir = startDir
  for (;;) {
    const pkgFile = path.join(dir, 'package.json')
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
        if (pkg.name === '@sealchat/cli') return dir
      } catch {
        // ignore invalid package.json while walking up
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      throw new Error(`Cannot locate @sealchat/cli package root starting from ${startDir}`)
    }
    dir = parent
  }
}

export const packageRoot = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)))
const pkgRequire = createRequire(path.join(packageRoot, 'package.json'))

export function resolveDep(name: string): string {
  return pkgRequire.resolve(name)
}

export function dependencyPackageDir(name: string): string {
  let dir = path.dirname(resolveDep(name))
  for (;;) {
    const candidate = path.join(dir, 'package.json')
    if (fs.existsSync(candidate)) {
      try {
        if (JSON.parse(fs.readFileSync(candidate, 'utf8')).name === name) return dir
      } catch {
        // continue walking
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error(`Cannot locate package.json for dependency "${name}"`)
    dir = parent
  }
}

export function getCacheDir(projectDir: string, subdir: string): string {
  const safeBase = path.join(projectDir, '.sealchat-cache', subdir)
  try {
    fs.mkdirSync(safeBase, { recursive: true })
    return safeBase
  } catch {
    const fallback = path.join(os.tmpdir(), 'sealchat-cli-cache', subdir)
    fs.mkdirSync(fallback, { recursive: true })
    return fallback
  }
}
