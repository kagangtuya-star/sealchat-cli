// Scenario JSON -> DevServer fixture. Scenarios hold fake users and roles
// only; they never contain real tokens or production messages.
import fs from 'node:fs'
import path from 'node:path'
import type { ChannelAppManifestV1 } from '../../sdk/src/types'
import { type DevServer, type WorldRole } from './server'

export interface ScenarioFile {
  worlds: Array<{
    id: string
    name?: string
    channels: Array<{ id: string; name?: string; managers?: string[]; readers?: string[] }>
    roles?: Record<string, WorldRole>
    apps?: Array<{ manifest: string | ChannelAppManifestV1; templateRef?: string; approve?: string[] | 'all'; enabled?: boolean; config?: Record<string, unknown>; secrets?: Record<string, string>; instances?: Array<{ id?: string; scope?: 'world' | 'channel'; channelId?: string; name?: string }> }>
  }>
  users?: Record<string, string>
  clients?: Array<{ id?: string; userId: string; worldId: string; channelId: string }>
}

export function loadScenario(server: DevServer, scenario: ScenarioFile, baseDir: string) {
  for (const [id, displayName] of Object.entries(scenario.users || {})) server.user(id, displayName)
  for (const spec of scenario.worlds) {
    const world = server.createWorld({ id: spec.id, name: spec.name })
    for (const channel of spec.channels) world.createChannel(channel)
    for (const [userId, role] of Object.entries(spec.roles || {})) world.setRole(userId, role)
    for (const channel of spec.channels) {
      if (channel.readers) world.readers.set(channel.id, new Set(channel.readers))
      for (const userId of channel.managers || []) world.setChannelManager(userId, channel.id, true)
    }
    for (const appSpec of spec.apps || []) {
      const manifest = typeof appSpec.manifest === 'string'
        ? JSON.parse(fs.readFileSync(path.resolve(baseDir, appSpec.manifest), 'utf8'))
        : appSpec.manifest
      const app = world.installApp(manifest, { approve: appSpec.approve ?? 'all', enabled: appSpec.enabled, config: appSpec.config, secrets: appSpec.secrets })
      app.templateRef = appSpec.templateRef || ''
      const instances = appSpec.instances || [{ scope: 'world' as const }]
      for (const [index, instance] of instances.entries()) {
        const channel = world.channels.get(instance.channelId || spec.channels[0].id)
        if (!channel) throw new Error(`scenario: unknown channel ${instance.channelId}`)
        const id = instance.id || `dev-${app.appId}-${index}`
        if (world.instances.has(id)) throw new Error(`scenario: duplicate instance ${id}`)
        channel.installInstance(app, { scope: instance.scope || 'world', id, name: instance.name })
      }
    }
  }
  for (const spec of scenario.clients || []) {
    const channel = server.worlds.get(spec.worldId)?.channels.get(spec.channelId)
    if (!channel) throw new Error(`scenario: unknown channel ${spec.worldId}/${spec.channelId}`)
    channel.connect({ userId: spec.userId, clientId: spec.id })
  }
}

export const readScenario = (file: string): ScenarioFile => JSON.parse(fs.readFileSync(file, 'utf8'))
