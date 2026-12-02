"use strict";

const { createHash } = require("node:crypto");

// A conversation is not a fabricated TaskIntent. File provenance remains explicit,
// while reading other relevant project material is deliberately unrestricted.
function compileConversationContext({ projectId, agentId, sources }) {
  if (!projectId || !agentId || !Array.isArray(sources)) throw new Error("conversation_context_invalid");
  const ordered = [...sources].sort((a, b) => a.priority - b.priority);
  const seen = new Set();
  const manifest = ordered.map(source => {
    if (!source.path || typeof source.text !== "string" || seen.has(source.path)) {
      throw new Error("conversation_context_source_invalid");
    }
    seen.add(source.path);
    return { path: source.path, sha256: createHash("sha256").update(source.text).digest("hex"),
      bytes: Buffer.byteLength(source.text) };
  });
  const text = ordered.map(source => `--- ${source.path} ---\n${source.text}`).join("\n\n");
  const revision = createHash("sha256").update(JSON.stringify({ projectId, agentId, manifest })).digest("hex");
  return { revision, manifest, text, bytes: Buffer.byteLength(text) };
}

module.exports = { compileConversationContext };
