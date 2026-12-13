import fs from 'node:fs'
import path from 'node:path'
import { readScenario } from '../../dev-runtime/src/scenario'
import { readProjectManifest } from './vitePlugin'

// Both the browser and headless runner use the same scenario and source trees.
export function readWorkspace(root: string, scenarioFile?: string) {
  const scenario = readScenario(scenarioFile || path.join(root, 'dev/scenario.json'))
  const projects = new Map<string, string>()
  for (const world of scenario.worlds) {
    for (const app of world.apps || []) {
      if (typeof app.manifest !== 'string' || path.basename(app.manifest) !== 'manifest.json')
        throw new Error('Workspace apps require a path to manifest.json')
      const dir = fs.realpathSync(path.dirname(path.resolve(root, app.manifest)))
      const relative = path.relative(fs.realpathSync(root), dir)
      if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) throw new Error('Workspace app outside project root')
      const manifest = readProjectManifest(dir)
      if (projects.has(manifest.id) && projects.get(manifest.id) !== dir) throw new Error(`Conflicting projects for ${manifest.id}`)
      projects.set(manifest.id, dir)
      app.manifest = manifest
    }
  }
  if (!projects.size) throw new Error('Workspace has no apps')
  return { scenario, projects }
}
