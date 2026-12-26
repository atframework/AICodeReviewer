import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import type { PluginHost } from "@aicr/plugin-host";
import { createSdkError, ErrorCode, Port, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import { PluginDataAction, PluginDataPermission, type AdminContributionView, type AdminMountedRouteView } from "@aicr/plugin-sdk/browser";
import { parseManifest, type PluginManifest } from "@aicr/plugin-sdk/manifest";

import type { MountedRouteSummary } from "../http/plugin-http-router.js";
import { canUninstallTrigger, type createPluginInstallations } from "./plugin-installations.js";

const require = createRequire(import.meta.url);
type Instance = Parameters<typeof canUninstallTrigger>[0];
type Context = { readonly scope: "all" | "workspace"; readonly authorizedWorkspaces: readonly string[] };

interface Inventory {
  readonly host: Pick<PluginHost, "isAuthorized">;
  readonly installations: Pick<ReturnType<typeof createPluginInstallations>, "requireActive">;
  readonly mounted: () => readonly Instance[];
  readonly routes: () => readonly MountedRouteSummary[];
  readonly shared: () => ReadonlySet<string>;
  readonly webhooks: () => ReadonlyMap<string, ReadonlySet<string>>;
}

function capabilities(manifest: PluginManifest) {
  return manifest.provides.map(({ port, id }) => port + ":" + id);
}

// Resolve package entries just like Node, including pnpm symlinks and deployed
// node_modules. Neither the current directory nor the build output depth is fixed.
function registeredPlugins() {
  const dependencies = (require("../../package.json") as { dependencies: Record<string, string> }).dependencies;
  const result: AdminContributionView[] = [];
  for (const name of Object.keys(dependencies).sort()) {
    if (!name.startsWith("@aicr/plugin-")) continue;
    let root = dirname(require.resolve(name));
    while (!existsSync(join(root, "package.json")) && dirname(root) !== root) root = dirname(root);
    const path = join(root, "aicr.plugin.json");
    // The SDK and host libraries share the prefix but are not plugins.
    if (!existsSync(path)) continue;
    const manifest = parseManifest(JSON.parse(readFileSync(path, "utf8")));
    result.push({
      pluginId: name, manifestId: manifest.id, version: manifest.version, provides: capabilities(manifest),
      kind: "builtin", status: "registered", fields: [], cards: [], actions: [],
    });
  }
  return result;
}

let catalog: readonly AdminContributionView[] | undefined;
const routeKey = (entry: Pick<MountedRouteSummary, "workspaceId" | "instanceId">) => entry.workspaceId + "/" + entry.instanceId;

function scopeFor(workspace: string, context?: Context) {
  if (!context) return new Set([workspace]);
  if (context.scope === "all") return new Set(context.authorizedWorkspaces);
  if (!context.authorizedWorkspaces.includes(workspace)) throw createSdkError(ErrorCode.Denied, "errors.plugin_workspace_denied");
  return new Set([workspace]);
}

export function createPluginInventory(input: Inventory) {
  // Only installed package manifests are immutable. Refresh authorization,
  // actual routes and installation liveness for every request, including peers.
  const builtin = catalog ??= registeredPlugins();

  async function live(instance: Instance, call: Call) {
    const { workspaceId, instanceId, installationId } = instance;
    if (!input.host.isAuthorized(workspaceId, instanceId)) return false;
    try {
      await input.installations.requireActive(installationId, {
        ...call, scope: { ...call.scope, workspaceId, workspaceUid: String(workspaceId) as WorkspaceUid },
      });
      return input.host.isAuthorized(workspaceId, instanceId);
    } catch (error) {
      if (error instanceof SdkError && (error.code === ErrorCode.NotFound || error.code === ErrorCode.Denied)) return false;
      throw error;
    }
  }

  function builtins(allowed: ReadonlySet<string>) {
    const shared = input.shared();
    const registered = input.webhooks();
    return input.routes().filter((route) => allowed.has(route.workspaceId) && !shared.has(routeKey(route)) &&
      registered.has(routeKey(route)) && input.host.isAuthorized(route.workspaceId, route.instanceId));
  }

  async function listPlugins(workspaceUid?: WorkspaceUid, call?: Call, context?: Context): Promise<readonly AdminContributionView[]> {
    if (!workspaceUid || !call) return builtin;
    const allowed = scopeFor(workspaceUid, context);
    const instances = input.mounted();
    const hosted: AdminContributionView[] = [];
    for (const instance of instances) {
      if (!allowed.has(instance.workspaceId) || !await live(instance, call)) continue;
      const { workspaceId, instanceId, installationId, manifest } = instance;
      const actions = canUninstallTrigger(instance, instances) ? [{
        id: PluginDataAction.Uninstall, labelKey: "plugins.preview_uninstall", permission: PluginDataPermission.Uninstall,
        requiresPreview: true, dangerous: true,
      }] : [];
      hosted.push({
        pluginId: manifest.id, manifestId: manifest.id, version: manifest.version, instanceId, installationId,
        kind: "hosted", status: "mounted", workspaceUid: workspaceId, mountedWorkspaces: [workspaceId],
        provides: capabilities(manifest), fields: [], cards: [], actions,
      });
    }
    const routes = builtins(allowed);
    const entries = builtin.map((item): AdminContributionView => {
      const relevant = routes.filter((route) => item.provides?.includes(Port.Trigger + ":" + route.contributionId));
      const mountedWorkspaces = [...new Set(relevant.map((route) => String(route.workspaceId)))].sort();
      return { ...item, mountedWorkspaces, status: mountedWorkspaces.length ? "mounted" : "registered" };
    });
    return [...entries, ...hosted];
  }

  async function listMountedRoutes(workspaceUid: WorkspaceUid, call: Call, context?: Context): Promise<readonly AdminMountedRouteView[]> {
    const allowed = scopeFor(workspaceUid, context);
    const direct = builtins(allowed);
    const active = new Set(direct.map(routeKey));
    const shared = input.shared();
    const installed = new Map(input.mounted().filter((spec) => allowed.has(spec.workspaceId)).map((spec) => [routeKey(spec), spec]));
    const result: AdminMountedRouteView[] = [];
    for (const route of input.routes()) {
      const key = routeKey(route);
      const isShared = shared.has(key);
      if (isShared) {
        // A shared route is mounted under an internal workspace. Only expose
        // it if a visible and non-revoked binding can actually receive events.
        if (!input.host.isAuthorized(route.workspaceId, route.instanceId) ||
            !direct.some((entry) => entry.contributionId === route.contributionId)) continue;
      } else if (!active.has(key)) {
        const spec = installed.get(key);
        if (!spec || !await live(spec, call)) continue;
      }
      result.push({
        method: route.method, path: route.path, contributionId: route.contributionId, authMode: route.authMode,
        instanceId: route.instanceId, scope: isShared ? "shared" : "workspace",
        ...(!isShared ? { workspaceId: route.workspaceId } : {}),
      });
    }
    return result;
  }

  return { registeredPlugins: () => builtin.map((item) => item.pluginId), listPlugins, listMountedRoutes };
}
