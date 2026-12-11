#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = path.join(repoRoot, 'sync-manifest.json')
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '__pycache__', '.generated', '.vite', '.backend'])
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db'])

function argValue(args, name) {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function copyTree(src, dst, hashes, relBase) {
  if (!fs.existsSync(src)) throw new Error(`Upstream path not found: ${src}`)
  const stat = fs.statSync(src)
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
    hashes[path.relative(relBase, dst).split(path.sep).join('/')] = sha256File(dst)
    return
  }
  fs.rmSync(dst, { recursive: true, force: true })
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
    if (entry.isFile() && SKIP_FILES.has(entry.name)) continue
    if (entry.isSymbolicLink()) continue
    copyTree(path.join(src, entry.name), path.join(dst, entry.name), hashes, relBase)
  }
}

function extractHeadings(markdown) {
  const headings = []
  let inFence = false
  const lines = markdown.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^```|^~~~/.test(line.trim())) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = /^(#{1,3})\s+(.+?)\s*$/.exec(line)
    if (m) {
      headings.push({ level: m[1].length, title: m[2].replace(/\s+#+$/, ''), line: i + 1 })
    }
  }
  return headings
}

function normalizeTemplatePackageJson(templateDir, templateId) {
  const pkgPath = path.join(templateDir, 'package.json')
  const pkg = fs.existsSync(pkgPath)
    ? JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    : { name: `sealchat-app-${templateId}`, private: true, version: '0.1.0', type: 'module' }
  pkg.scripts = {
    dev: 'sealchat app dev .',
    validate: 'sealchat app validate .',
    test: 'sealchat app test .',
    build: 'sealchat app build .',
    pack: 'sealchat app pack .',
    deploy: 'sealchat app deploy .',
  }
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
}

function detectGitCommit(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

async function resolveUpstreamDir(args) {
  const githubRepo = argValue(args, '--github')
  if (githubRepo) {
    const repo = githubRepo === 'default' ? manifest.githubRepo : githubRepo
    const ref = argValue(args, '--ref') || manifest.githubRef || 'main'
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealchat-sync-'))
    const url = `https://codeload.github.com/${repo}/tar.gz/${encodeURIComponent(ref)}`
    console.log(`Downloading ${url} ...`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${res.status}`)
    const tgz = path.join(tmpDir, 'upstream.tar.gz')
    fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()))
    execFileSync('tar', ['-xzf', tgz, '-C', tmpDir], { stdio: 'inherit' })
    const dirs = fs.readdirSync(tmpDir, { withFileTypes: true }).filter((d) => d.isDirectory())
    if (!dirs.length) throw new Error('Extracted tarball had no root directory')
    return { dir: path.join(tmpDir, dirs[0].name), sourceLabel: `github:${repo}@${ref}`, commit: null, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) }
  }
  const sourceArg = argValue(args, '--source') || manifest.defaultUpstream
  const dir = path.resolve(repoRoot, sourceArg)
  if (!fs.existsSync(dir)) {
    throw new Error(`Upstream directory not found: ${dir}. Pass --source <path> or --github ${manifest.githubRepo}`)
  }
  return { dir, sourceLabel: `local:${path.basename(dir)}`, commit: detectGitCommit(dir), cleanup: () => {} }
}

async function main() {
  const args = process.argv.slice(2)
  const upstream = await resolveUpstreamDir(args)
  const hashes = {}
  try {
    for (const item of manifest.packages || []) {
      copyTree(path.join(upstream.dir, item.from), path.join(repoRoot, item.to), hashes, repoRoot)
      console.log(`synced package: ${item.from} -> ${item.to}`)
    }
    for (const item of manifest.templates || []) {
      const dst = path.join(repoRoot, item.to)
      copyTree(path.join(upstream.dir, item.from), dst, hashes, repoRoot)
      normalizeTemplatePackageJson(dst, item.id)
      const pkgRel = path.relative(repoRoot, path.join(dst, 'package.json')).split(path.sep).join('/')
      hashes[pkgRel] = sha256File(path.join(dst, 'package.json'))
      console.log(`synced template: ${item.from} -> ${item.to}`)
    }
    for (const item of manifest.skills || []) {
      copyTree(path.join(upstream.dir, item.from), path.join(repoRoot, item.to), hashes, repoRoot)
      console.log(`synced skill: ${item.from} -> ${item.to}`)
    }

    const catalogDocs = []
    for (const doc of manifest.docs || []) {
      const src = path.join(upstream.dir, doc.from)
      const dst = path.join(repoRoot, doc.to)
      if (!fs.existsSync(src)) {
        console.warn(`warning: missing upstream doc ${doc.from}, skipping`)
        continue
      }
      copyTree(src, dst, hashes, repoRoot)
      const text = fs.readFileSync(dst, 'utf8')
      const headings = extractHeadings(text)
      const title = headings.find((h) => h.level === 1)?.title || doc.id
      catalogDocs.push({
        id: doc.id,
        title,
        category: doc.category,
        tags: doc.tags || [],
        summary: doc.summary,
        file: doc.to,
        upstreamPath: doc.from,
        bytes: Buffer.byteLength(text, 'utf8'),
        lines: text.split(/\r?\n/).length,
        headings,
      })
      console.log(`synced doc: ${doc.from} -> ${doc.to}`)
    }

    const catalog = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      upstreamCommit: upstream.commit,
      docs: catalogDocs,
    }
    fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(repoRoot, 'docs/catalog.json'), `${JSON.stringify(catalog, null, 2)}\n`)

    const lock = {
      schemaVersion: 1,
      syncedAt: new Date().toISOString(),
      source: upstream.sourceLabel,
      upstreamCommit: upstream.commit,
      fileCount: Object.keys(hashes).length,
      files: Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b))),
    }
    fs.writeFileSync(path.join(repoRoot, 'sync-lock.json'), `${JSON.stringify(lock, null, 2)}\n`)
    console.log(`\nSync complete: ${catalogDocs.length} docs indexed, ${lock.fileCount} files recorded in sync-lock.json.`)
  } finally {
    upstream.cleanup()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
