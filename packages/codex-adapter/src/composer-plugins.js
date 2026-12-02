function pluginEnabled(plugin) {
  return plugin?.installed === true && plugin.enabled === true
    && (plugin.availability === undefined || plugin.availability === "AVAILABLE")
    && plugin.disabledReason == null;
}

async function readEach(entries, read) {
  const values = [];
  for (let start = 0; start < entries.length; start += 8) {
    const batch = await Promise.allSettled(entries.slice(start, start + 8).map(read));
    for (const result of batch) {
      if (result.status === "fulfilled" && result.value) values.push(result.value);
    }
  }
  return values;
}

/** Reads installed metadata and passively observed MCP connections. */
async function readComposerPlugins(request, { cwd, matchesPlugin, threadId, includeUnconfirmed, hasMcpEvidence, confirmsMcp }) {
  const inventory = await request("plugin/installed", { cwds: [cwd] });
  const candidates = new Map();
  const readAllCandidates = !matchesPlugin || hasMcpEvidence();
  for (const market of inventory.marketplaces) {
    if (typeof market?.name !== "string") continue;
    for (const plugin of Array.isArray(market.plugins) ? market.plugins : []) {
      if (!pluginEnabled(plugin) || typeof plugin.name !== "string" || !plugin.name
          || typeof plugin.id !== "string" || !plugin.id) continue;
      // An unqualified startup update needs the complete ownership inventory,
      // including potential name collisions with plugins other than the selection.
      if (!readAllCandidates && !matchesPlugin(plugin.id)) continue;
      candidates.set(plugin.id, { market, plugin });
    }
  }

  const details = await readEach([...candidates.values()], async ({ market, plugin }) => {
    const source = market.path ? { marketplacePath: market.path } : { remoteMarketplaceName: market.name };
    const { plugin: detail } = await request("plugin/read", { ...source, pluginName: plugin.name });
    if (detail?.summary?.id !== plugin.id || !pluginEnabled(detail.summary)
        || !Array.isArray(detail.apps) || !Array.isArray(detail.mcpServers)
        || !detail.mcpServers.every(name => typeof name === "string" && name)) return null;
    return { plugin, detail };
  });
  const owners = new Map();
  for (const { plugin, detail } of details) {
    for (const name of new Set(detail.mcpServers)) {
      const ids = owners.get(name) ?? new Set();
      ids.add(plugin.id);
      owners.set(name, ids);
    }
  }
  const completeInventory = readAllCandidates && details.length === candidates.size && !inventory.marketplaceLoadErrors?.length;
  let configRead;
  const readConfig = () => configRead ??= request("config/read", { includeLayers: false, cwd }).then(({ config }) => config);
  const installedApps = new Map();
  return readEach(details, async ({ plugin, detail }) => {
    if (matchesPlugin && !matchesPlugin(plugin.id)) return null;
    const mcpRequired = detail.mcpServers.length > 0;
    let mcpConnected = false;
    if (mcpRequired && hasMcpEvidence()) {
      const config = await readConfig();
      if (config && config.features?.plugins !== false) {
        mcpConnected = detail.mcpServers.every(name => name !== "codex_apps"
          && !Object.hasOwn(config.mcp_servers ?? {}, name)
          && confirmsMcp(plugin.id, name, completeInventory && owners.get(name)?.size === 1));
      }
    }
    if (mcpRequired && !mcpConnected && !includeUnconfirmed) return null;
    if ((!mcpRequired || mcpConnected) && detail.apps.length) {
      const config = await readConfig();
      if (!config || config.features?.apps === false || detail.apps.some(app =>
        typeof app?.id !== "string" || (config.apps?.[app.id]?.enabled ?? config.apps?._default?.enabled) === false
      )) return null;
      const forceRefresh = !includeUnconfirmed && !mcpRequired;
      if (!installedApps.has(forceRefresh)) {
        installedApps.set(forceRefresh, request("app/installed", {
          ...(threadId ? { threadId } : {}), forceRefresh,
        }).then(({ apps }) => new Set(apps.filter(app => app?.enabled === true && app.callable === true)
          .map(app => app.id))));
      }
      const callable = await installedApps.get(forceRefresh);
      if (!detail.apps.every(app => callable.has(app.id))) return null;
    }
    // Connection state may have changed while checking external app readiness.
    if (mcpConnected && !detail.mcpServers.every(name =>
      confirmsMcp(plugin.id, name, completeInventory && owners.get(name)?.size === 1))) {
      mcpConnected = false;
      if (!includeUnconfirmed) return null;
    }
    const ui = detail.summary.interface ?? plugin.interface;
    return {
      id: plugin.id,
      displayName: ui?.displayName || plugin.name,
      description: ui?.shortDescription || detail.description || ui?.longDescription || "",
      externalAppsReady: detail.apps.length > 0 && (!mcpRequired || mcpConnected),
      ...(mcpRequired && { mcpStatus: mcpConnected ? "connected" : "unconfirmed" }),
    };
  });
}

module.exports = { readComposerPlugins };
