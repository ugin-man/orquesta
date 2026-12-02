import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ComposerCapability } from '../shared/composer-capability';

export interface ComposerSkill {
  name: string;
  path: string;
  description: string;
  pluginId?: string;
}

export interface ComposerPlugin {
  id: string;
  displayName: string;
  description: string;
  externalAppsReady: boolean;
  mcpStatus?: ComposerCapability['mcpStatus'];
}

export type ComposerInput = { type: 'skill' | 'mention'; name: string; path: string };

function capabilityId(rootPath: string, kind: ComposerCapability['kind'], identity: string) {
  const scope = path.resolve(rootPath);
  return createHash('sha256').update(JSON.stringify([scope, kind, identity])).digest('hex').slice(0, 32);
}

export function composerSkillId(rootPath: string, skill: ComposerSkill) {
  return capabilityId(rootPath, 'skill', JSON.stringify([skill.name, skill.path]));
}

export function composerPluginId(rootPath: string, pluginId: string) {
  return capabilityId(rootPath, 'plugin', pluginId);
}

export function composerCatalog(rootPath: string, skills: ComposerSkill[], plugins: ComposerPlugin[]) {
  const pluginById = new Map(plugins.map(plugin => [plugin.id, plugin]));
  const entries = new Map<string, { capability: ComposerCapability; input: ComposerInput }>();
  const add = (id: string, input: ComposerInput, name: string, description: string, plugin?: ComposerPlugin) => {
    const kind = input.type === 'skill' ? 'skill' : 'plugin';
    entries.set(id, {
      capability: {
        id, kind, name: name.slice(0, 256), description: description.slice(0, 2_000), enabled: true,
        ...(plugin?.externalAppsReady && { externalAppsReady: true }),
        ...(plugin?.mcpStatus && { mcpStatus: plugin.mcpStatus }),
      },
      input,
    });
  };
  for (const skill of skills) {
    const owner = skill.pluginId ? pluginById.get(skill.pluginId) : undefined;
    if (skill.pluginId && !owner) continue;
    add(composerSkillId(rootPath, skill), { type: 'skill', name: skill.name, path: skill.path },
      skill.name, skill.description, owner);
  }
  for (const plugin of plugins) {
    add(composerPluginId(rootPath, plugin.id), { type: 'mention', name: plugin.displayName, path: `plugin://${plugin.id}` },
      plugin.displayName, plugin.description, plugin);
  }
  return [...entries.values()];
}

export class ComposerCapabilityUnavailableError extends Error {
  readonly code = 'COMPOSER_CAPABILITY_UNAVAILABLE';

  constructor() {
    super('The selected capability is no longer available in this conversation.');
  }
}
