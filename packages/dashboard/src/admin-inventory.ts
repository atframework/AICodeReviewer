import { createSdkError, digestStructured, ErrorCode } from "@aicr/plugin-sdk";
import type { AdminContributionView, AdminMountedRouteView } from "@aicr/plugin-sdk/browser";

type Plugin = AdminContributionView;
type Route = AdminMountedRouteView;

export interface InventoryEntry {
  key: string;
  pluginId: string;
  version: string;
  kind: string;
  status: string;
  workspace: string;
  instanceCount: number;
  routes: number;
  summary: string;
}

export interface RouteEntry extends Route {
  owner?: string;
  plugin?: string;
}

export interface InventoryPage {
  total: number;
  start: number;
  next?: string;
  previous?: string;
  plugins?: InventoryEntry[];
  routes?: RouteEntry[];
}

const pluginKey = (p: Plugin) => [p.pluginId, p.manifestId, p.version, p.instanceId,
  p.workspaceUid, p.installationId].map((value) => value ?? "");
const routeKey = (r: Route) => [r.scope, r.workspaceId ?? "", r.instanceId ?? "", r.method, r.path, r.contributionId];
const instanceKey = (workspace: string, instance: string) => JSON.stringify([workspace, instance]);

/** Both input sets have independently passed the user's workspace and resource checks. */
export function inventoryPage(input: {
  kind: "routes" | "plugins";
  query: URLSearchParams;
  principal: string;
  workspace: string;
  generation: string | null;
  plugins: readonly Plugin[];
  routes: readonly Route[];
}): InventoryPage | { plugin: Plugin } {
  const { query, kind } = input;
  const limit = Number(query.get("limit") ?? 20);
  if (![20, 50, 100].includes(limit)) throw createSdkError(ErrorCode.InvalidContract, "errors.inventory_page_size");
  const search = (query.get("q") ?? "").trim().toLowerCase();
  const status = query.get("status") ?? "";
  const type = query.get("type") ?? "";
  const owner = query.get("owner") ?? "";
  const detail = query.get("detail");
  const contains = (values: readonly string[]) => !search || values.some((v) => v.toLowerCase().includes(search));

  const byTrigger = new Map<string, string>();
  const byInstance = new Map<string, string>();
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  const instances = new Map<string, Set<string>>();
  const plugins = input.plugins.map((plugin) => {
    const key = digestStructured(pluginKey(plugin));
    names.set(key, plugin.pluginId);
    if (plugin.workspaceUid && plugin.instanceId) byInstance.set(instanceKey(plugin.workspaceUid, plugin.instanceId), key);
    else for (const id of plugin.provides ?? []) if (id.startsWith("trigger:")) byTrigger.set(id.slice(8), key);
    return { key, plugin };
  });
  if (detail !== null) {
    const item = plugins.find((entry) => entry.key === detail);
    if (!item || kind !== "plugins") throw createSdkError(ErrorCode.NotFound, "errors.inventory_plugin_not_found");
    return { plugin: item.plugin };
  }
  const routes = input.routes.map((r): RouteEntry => {
    const key = (r.workspaceId && r.instanceId ? byInstance.get(instanceKey(r.workspaceId, r.instanceId)) : undefined)
      ?? byTrigger.get(r.contributionId);
    if (!key) return r;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (r.workspaceId && r.instanceId) {
      if (!instances.has(key)) instances.set(key, new Set());
      instances.get(key)!.add(instanceKey(r.workspaceId, r.instanceId));
    }
    return { ...r, owner: key, plugin: names.get(key)! };
  });

  // Rebuild against the latest ACL on every request. A cursor only locates
  // an offset in one ordered, authorized result and never grants access.
  function page<T>(items: T[]): Pick<InventoryPage, "total" | "start" | "next" | "previous"> & { items: T[] } {
    const version = digestStructured([input.principal, input.workspace, input.generation, query.get("workspace") ?? "",
      kind, search, type, status, owner, limit, items]);
    const cursor = (offset: number) => String(offset) + "." + version;
    const token = query.get("cursor");
    const start = Number(token?.split(".")[0] ?? 0);
    if (token && (!Number.isSafeInteger(start) || start < 0 || start >= items.length ||
      start % limit !== 0 || token !== cursor(start))) {
      throw createSdkError(ErrorCode.Conflict, "errors.inventory_stale");
    }
    return { start, total: items.length, items: items.slice(start, start + limit),
      ...(start + limit < items.length ? { next: cursor(start + limit) } : {}),
      ...(start > 0 ? { previous: cursor(start - limit) } : {}) };
  }
  // Avoid locale-dependent ordering for mixed-language deployments.
  const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
  if (kind === "routes") {
    const rows = routes.filter((r) => (!owner || owner === r.owner) && (!type || type === r.method) &&
      (!status || status === r.scope) && contains([...routeKey(r), r.plugin ?? "", r.authMode ?? ""]));
    rows.sort((a, b) => compare(JSON.stringify(routeKey(a)), JSON.stringify(routeKey(b))));
    const { items, ...meta } = page(rows);
    return { ...meta, routes: items };
  }
  const rows: InventoryEntry[] = [];
  for (const { key, plugin: p } of plugins) {
    if (owner && owner !== key || type && type !== p.kind || status && status !== p.status) continue;
    const provides = p.provides ?? [];
    if (!contains([...pluginKey(p), ...provides, ...(p.mountedWorkspaces ?? []), ...p.fields.map((f) => f.key)])) continue;
    rows.push({ key, pluginId: p.pluginId, version: p.version, kind: p.kind ?? "", status: p.status ?? "",
      workspace: p.workspaceUid ?? "", instanceCount: p.instanceId ? 1 : instances.get(key)?.size ?? 0,
      routes: counts.get(key) ?? 0, summary: provides.slice(0, 4).join(" · ").slice(0, 200) });
  }
  rows.sort((a, b) => Number(b.workspace === input.workspace) - Number(a.workspace === input.workspace) ||
    compare(a.pluginId, b.pluginId) || compare(a.version, b.version) || compare(a.key, b.key));
  const { items, ...meta } = page(rows);
  return { ...meta, plugins: items };
}
