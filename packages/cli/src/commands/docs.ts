import fs from 'node:fs'
import path from 'node:path'
import { packageRoot } from '../../../app-tools/src/paths'
import { getBoolFlag, getStringFlag, type ParsedArgs } from '../args'
import { printOutput } from '../output'

const USAGE = `sealchat docs <command>

Progressive-disclosure documentation & skills browser (reads only what you need).

Commands:
  index                        List all developer docs by category (compact summary)
  search <keyword>             Search doc titles, tags, summaries, and headings
  read <docId>                 Read a doc's outline, or a specific --section / --lines
  skills                       List all bundled AI Agent skills
  skill <skillName>            Read a skill's SKILL.md (or --ref <relativePath>)

Options:
  --category <name>            Filter index by category (channel-app|mcp|workbench|theater|extension|theme|integration)
  --section <heading>          Read only the matching markdown section (substring match)
  --lines <start:end>          Read a specific 1-based line range (e.g. 1:80)
  --full                       Read the entire document (use sparingly)
  --ref <path>                 Read a reference file inside a skill directory
  --json                       Output structured JSON`

interface DocHeading {
  level: number
  title: string
  line: number
}

interface CatalogDoc {
  id: string
  title: string
  category: string
  tags: string[]
  summary: string
  file: string
  upstreamPath: string
  bytes: number
  lines: number
  headings: DocHeading[]
}

interface DocsCatalog {
  schemaVersion: number
  generatedAt: string
  upstreamCommit: string | null
  docs: CatalogDoc[]
}

function loadCatalog(): DocsCatalog {
  const localCatalog = path.resolve(process.cwd(), 'docs/catalog.json')
  const file = fs.existsSync(localCatalog) ? localCatalog : path.join(packageRoot, 'docs/catalog.json')
  if (!fs.existsSync(file)) throw new Error('docs/catalog.json not found')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function resolveDocFile(relPath: string): string {
  const localPath = path.resolve(process.cwd(), relPath)
  if (fs.existsSync(localPath)) return localPath
  const pkgPath = path.join(packageRoot, relPath)
  if (fs.existsSync(pkgPath)) return pkgPath
  throw new Error(`Document file not found: ${relPath}`)
}

function listSkills(): Array<{ name: string; description: string; path: string; references: string[] }> {
  const dirs = [path.resolve(process.cwd(), '.agents/skills'), path.join(packageRoot, 'skills')]
  const seen = new Map<string, { name: string; description: string; path: string; references: string[] }>()
  for (const base of dirs) {
    if (!fs.existsSync(base)) continue
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || seen.has(entry.name)) continue
      const skillFile = path.join(base, entry.name, 'SKILL.md')
      if (!fs.existsSync(skillFile)) continue
      const text = fs.readFileSync(skillFile, 'utf8')
      const desc = extractSkillDescription(text)
      const refsDir = path.join(base, entry.name, 'references')
      const references = fs.existsSync(refsDir)
        ? fs.readdirSync(refsDir).filter((f) => f.endsWith('.md')).sort()
        : []
      seen.set(entry.name, { name: entry.name, description: desc, path: skillFile, references })
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function extractSkillDescription(markdown: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (fm) {
    const lines = fm[1].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const m = /^description:\s*(.*)$/.exec(lines[i])
      if (!m) continue
      const inline = m[1].trim()
      if (inline && inline !== '>' && inline !== '>-' && inline !== '|' && inline !== '|-') {
        return inline.replace(/^["']|["']$/g, '')
      }
      const block: string[] = []
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s+/.test(lines[j])) block.push(lines[j].trim())
        else break
      }
      if (block.length) return block.join(' ')
    }
  }
  const heading = /^#\s+(.+)$/m.exec(markdown)
  return heading ? heading[1].trim() : ''
}

function extractSection(markdown: string, query: string): { heading: string; startLine: number; endLine: number; content: string } | null {
  const lines = markdown.split(/\r?\n/)
  const needle = query.toLowerCase()
  let startIdx = -1
  let level = 0
  let matchedHeading = ''
  let inFence = false

  for (let i = 0; i < lines.length; i++) {
    if (/^```|^~~~/.test(lines[i].trim())) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i])
    if (!m) continue
    if (startIdx < 0) {
      if (m[2].toLowerCase().includes(needle)) {
        startIdx = i
        level = m[1].length
        matchedHeading = m[2]
      }
    } else if (m[1].length <= level) {
      return {
        heading: matchedHeading,
        startLine: startIdx + 1,
        endLine: i,
        content: lines.slice(startIdx, i).join('\n'),
      }
    }
  }
  if (startIdx >= 0) {
    return {
      heading: matchedHeading,
      startLine: startIdx + 1,
      endLine: lines.length,
      content: lines.slice(startIdx).join('\n'),
    }
  }
  return null
}

export async function runDocsCommand(parsed: ParsedArgs): Promise<void> {
  const [sub, ...rest] = parsed.positionals
  const json = getBoolFlag(parsed.flags, 'json')

  if (!sub || sub === 'help' || getBoolFlag(parsed.flags, 'help', 'h')) {
    console.log(USAGE)
    return
  }

  switch (sub) {
    case 'index':
    case 'list': {
      const catalog = loadCatalog()
      const category = getStringFlag(parsed.flags, 'category')
      const docs = category ? catalog.docs.filter((d) => d.category === category) : catalog.docs
      const compact = docs.map((d) => ({
        id: d.id,
        category: d.category,
        title: d.title,
        lines: d.lines,
        summary: d.summary,
        tags: d.tags,
      }))
      printOutput({ upstreamCommit: catalog.upstreamCommit, count: compact.length, docs: compact }, {
        json,
        text: compact
          .map((d) => `[${d.category}] ${d.id} (${d.lines} lines) — ${d.summary}`)
          .join('\n'),
      })
      return
    }

    case 'search': {
      const query = rest.join(' ').trim()
      if (!query) throw new Error('Usage: sealchat docs search <keyword>')
      const needle = query.toLowerCase()
      const catalog = loadCatalog()
      const hits: Array<{ id: string; category: string; title: string; summary: string; matchedHeadings: DocHeading[] }> = []

      for (const doc of catalog.docs) {
        const matchedHeadings = doc.headings.filter((h) => h.title.toLowerCase().includes(needle))
        const metaMatch =
          doc.id.toLowerCase().includes(needle) ||
          doc.title.toLowerCase().includes(needle) ||
          doc.summary.toLowerCase().includes(needle) ||
          doc.tags.some((t) => t.toLowerCase().includes(needle))
        if (metaMatch || matchedHeadings.length > 0) {
          hits.push({
            id: doc.id,
            category: doc.category,
            title: doc.title,
            summary: doc.summary,
            matchedHeadings: matchedHeadings.slice(0, 8),
          })
        }
      }

      printOutput({ query, count: hits.length, hits }, {
        json,
        text: hits.length
          ? hits
              .map((h) => {
                const sections = h.matchedHeadings.length
                  ? `\n    sections: ${h.matchedHeadings.map((s) => `"${s.title}" (L${s.line})`).join(', ')}`
                  : ''
                return `[${h.category}] ${h.id}: ${h.summary}${sections}`
              })
              .join('\n')
          : `No docs matched "${query}". Run \`sealchat docs index\` to browse all docs.`,
      })
      return
    }

    case 'read': {
      const docId = rest[0]
      if (!docId) throw new Error('Usage: sealchat docs read <docId> [--section <heading> | --lines start:end | --full]')
      const catalog = loadCatalog()
      const doc = catalog.docs.find((d) => d.id === docId)
      if (!doc) {
        throw new Error(`Unknown docId "${docId}". Available: ${catalog.docs.map((d) => d.id).join(', ')}`)
      }
      const filePath = resolveDocFile(doc.file)
      const content = fs.readFileSync(filePath, 'utf8')
      const section = getStringFlag(parsed.flags, 'section')
      const linesFlag = getStringFlag(parsed.flags, 'lines')
      const full = getBoolFlag(parsed.flags, 'full')

      if (section) {
        const found = extractSection(content, section)
        if (!found) {
          throw new Error(
            `Section "${section}" not found in ${docId}. Headings:\n${doc.headings.map((h) => `  L${h.line}: ${h.title}`).join('\n')}`,
          )
        }
        printOutput({ id: doc.id, ...found }, { json, text: found.content })
        return
      }

      if (linesFlag) {
        const [s, e] = linesFlag.split(':').map((n) => Number(n))
        const all = content.split(/\r?\n/)
        const start = Math.max(1, Number.isFinite(s) ? s : 1)
        const end = Math.min(all.length, Number.isFinite(e) ? e : start + 120)
        const slice = all.slice(start - 1, end).join('\n')
        printOutput({ id: doc.id, startLine: start, endLine: end, totalLines: all.length, content: slice }, {
          json,
          text: slice,
        })
        return
      }

      if (full) {
        printOutput({ id: doc.id, title: doc.title, lines: doc.lines, content }, { json, text: content })
        return
      }

      // Default progressive-disclosure mode: return outline + summary so agents pick a section!
      const outline = doc.headings.map((h) => `${'  '.repeat(h.level - 1)}- L${h.line}: ${h.title}`).join('\n')
      printOutput(
        {
          id: doc.id,
          title: doc.title,
          category: doc.category,
          summary: doc.summary,
          lines: doc.lines,
          bytes: doc.bytes,
          headings: doc.headings,
          hint: `Use \`sealchat docs read ${doc.id} --section "<heading>"\` or \`--lines 1:120\` to read a specific part.`,
        },
        {
          json,
          text: [
            `# ${doc.title} (${doc.id}, ${doc.lines} lines)`,
            doc.summary,
            '',
            'Outline (pass --section "<heading>" or --lines start:end to read):',
            outline,
          ].join('\n'),
        },
      )
      return
    }

    case 'skills': {
      const skills = listSkills()
      printOutput({ count: skills.length, skills }, {
        json,
        text: skills
          .map((s) => `- ${s.name}: ${s.description}${s.references.length ? ` (refs: ${s.references.join(', ')})` : ''}`)
          .join('\n'),
      })
      return
    }

    case 'skill': {
      const name = rest[0]
      if (!name) throw new Error('Usage: sealchat docs skill <skillName> [--ref <file>]')
      const skills = listSkills()
      const found = skills.find((s) => s.name === name)
      if (!found) throw new Error(`Unknown skill "${name}". Available: ${skills.map((s) => s.name).join(', ')}`)
      const ref = getStringFlag(parsed.flags, 'ref')
      const target = ref ? path.resolve(path.dirname(found.path), 'references', ref) : found.path
      if (!target.startsWith(path.dirname(found.path)) || !fs.existsSync(target)) {
        throw new Error(`Skill reference not found: ${ref}`)
      }
      const content = fs.readFileSync(target, 'utf8')
      printOutput({ name: found.name, file: path.basename(target), content }, { json, text: content })
      return
    }

    default:
      throw new Error(`Unknown docs command: ${sub}. Run \`sealchat docs --help\`.`)
  }
}
