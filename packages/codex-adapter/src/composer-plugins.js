function pluginEnabled(plugin) {
  return plugin?.installed === true && plugin.enabled === true
    && (plugin.availability === undefined || plugin.availability === "AVAILABLE")
    && plugin.disabledReason == null;
}

/** Read the installed inventory and check capabilities without installing plugins or connecting accounts. */
async function readComposerPlugins(request, { cwd, matchesPlugin, threadId }) {
  const inventory = await request("plugin/installed", { cwds: [cwd] });
  const candidates = new Map();
  for (const market of inventory.marketplaces) {
    if (typeof market?.name !== "string") continue;
    for (const plugin of Array.isArray(market.plugins) ? market.plugins : []) {
      if (!pluginEnabled(plugin) || typeof plugin.name !== "string" || !plugin.name
          || typeof plugin.id !== "string" || !plugin.id || (matchesPlugin && !matchesPlugin(plugin.id))) continue;
      candidates.set(plugin.id, { market, plugin });
    }
  }

  // Read the dependency metadata only for installed, enabled entries. Pull the
  // connector runtime snapshot once, and only if a plugin declares an app.
  let appConfig;
  let installedApps;
  async function readDetail({ market, plugin }) {
    const source = market.path
      ? { marketplacePath: market.path }
      : { remoteMarketplaceName: market.name };
    const { plugin: detail } = await request("plugin/read", { ...source, pluginName: plugin.name });
    if (detail?.summary?.id !== plugin.id || !pluginEnabled(detail.summary)
        || !Array.isArray(detail.apps) || !Array.isArray(detail.mcpServers)) return null;
    // Plugin metadata describes MCP dependencies but cannot establish their
    // connection in the target conversation. Catalog discovery never starts
    // plugin-provided MCP servers to probe them.
    if (detail.mcpServers.length) return null;
    if (detail.apps.length) {
      // A threadless connector snapshot uses the App Server's own cwd.
      // Also enforce explicit app disables in the selected project's config.
      appConfig ??= request("config/read", { includeLayers: false, cwd }).then(({ config }) => config);
      const config = await appConfig;
      if (!config || config.features?.apps === false || detail.apps.some(app =>
        typeof app?.id !== "string" || (config.apps?.[app.id]?.enabled ?? config.apps?._default?.enabled) === false
      )) return null;
      installedApps ??= request("app/installed", {
        ...(threadId ? { threadId } : {}), forceRefresh: true,
      }).then(({ apps }) => new Set(apps.filter(app => app?.enabled === true && app.callable === true)
        .map(app => app.id)));
      const callable = await installedApps;
      if (!detail.apps.every(app => callable.has(app.id))) return null;
    }
    const ui = detail.summary.interface ?? plugin.interface;
    return {
      id: plugin.id,
      displayName: ui?.displayName || plugin.name,
      description: ui?.shortDescription || detail.description || ui?.longDescription || "",
      externalAppsReady: detail.apps.length > 0,
    };
  }

  const ready = [];
  const entries = [...candidates.values()];
  for (let start = 0; start < entries.length; start += 8) {
    const batch = await Promise.allSettled(entries.slice(start, start + 8).map(readDetail));
    for (const result of batch) {
      if (result.status === "fulfilled" && result.value) ready.push(result.value);
    }
  }
  return ready;
}

module.exports = { readComposerPlugins };
