const path = require("node:path");

function comparableCwd(cwd) {
  if (typeof cwd !== "string") return null;
  const windows = /^(?:[a-z]:|\\\\)/i.test(cwd);
  const paths = windows ? path.win32 : path;
  if (!paths.isAbsolute(cwd)) return null;
  if (!windows) return paths.resolve(cwd);
  const normalized = cwd.replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\/u, '');
  return paths.resolve(normalized).toLowerCase();
}

/** Stores only live evidence from the current provider connection. */
function createComposerMcpConnections(onChange) {
  const threads = new Map();

  function forget(threadId) {
    const thread = threads.get(threadId);
    if (threads.delete(threadId) && thread.ready.size) onChange(threadId);
  }

  return {
    bind(threadId, cwd) {
      const root = comparableCwd(cwd);
      if (threads.get(threadId)?.root === root) return;
      forget(threadId);
      if (root) threads.set(threadId, { root, ready: new Map() });
    },
    forget,
    clear() { threads.clear(); },
    invalidate() {
      for (const [id, thread] of threads) {
        if (!thread.ready.size) continue;
        thread.ready.clear();
        onChange(id);
      }
    },
    observe(threadId, server, ready, pluginId) {
      const servers = threads.get(threadId)?.ready;
      if (!servers || typeof server !== "string" || !server || server.length > 1024) return;
      if (!ready) {
        if (servers.delete(server)) onChange(threadId);
        return;
      }
      const previous = servers.get(server);
      // The startup event identifies the server by name. A completed tool call
      // identifies its actual owner (null means a non-plugin server).
      if (previous && (pluginId === undefined || (previous.owner === pluginId && !previous.inferred))) return;
      if (servers.size >= 256 && !previous) return;
      servers.set(server, { owner: pluginId });
      onChange(threadId);
    },
    hasEvidence(threadId, cwd) {
      const thread = threads.get(threadId);
      return Boolean(thread?.ready.size && thread.root === comparableCwd(cwd));
    },
    confirms(threadId, cwd, pluginId, server, uniqueOwner) {
      const thread = threads.get(threadId);
      if (!thread || thread.root !== comparableCwd(cwd)) return false;
      const evidence = thread.ready.get(server);
      if (!evidence) return false;
      if (evidence.owner !== undefined) {
        return evidence.owner === pluginId && (!evidence.inferred || uniqueOwner);
      }
      // Bind an unqualified startup observation only to an unambiguous owner.
      // Do not reassign it to another plugin on a later catalog refresh.
      if (!uniqueOwner) return false;
      evidence.owner = pluginId;
      evidence.inferred = true;
      return true;
    },
  };
}

module.exports = { createComposerMcpConnections };
