export type ComposerCapabilityKind = 'skill' | 'plugin';

export interface ComposerCapability {
  id: string;
  kind: ComposerCapabilityKind;
  name: string;
  description: string;
  enabled: true;
  externalAppsReady?: true;
  mcpStatus?: 'connected' | 'unconfirmed';
  cues?: string[];
}

// The reference travels with the draft and dispatch fingerprint. It contains
// no runtime path, and Core resolves it against the selected project at send.
const selectionPrefix = /^\[([^\[\]\r\n]{1,256})\]\(orquesta-capability:(skill|plugin):([a-f0-9]{32})\)[ \t]?/u;

export function readComposerSelection(draft: string) {
  const match = selectionPrefix.exec(draft);
  if (!match) return null;
  return {
    label: match[1],
    kind: match[2] as ComposerCapabilityKind,
    id: match[3],
    prefix: match[0],
    text: draft.slice(match[0].length),
  };
}

export function selectComposerCapability(text: string, capability: ComposerCapability): string {
  const label = capability.name.replace(/[\[\]\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 256) || capability.kind;
  return `[${label}](orquesta-capability:${capability.kind}:${capability.id}) ${text}`;
}
