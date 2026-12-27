import { statfs } from "node:fs/promises";
import type { ServerResponse } from "node:http";

import type { MountedRouteSummary } from "../http/plugin-http-router.js";

export interface HealthHandlerOptions {
  readonly schemaVersion: "platform-v1";
  readonly configLoaded: () => boolean;
  readonly configuredWorkspaces: () => readonly string[];
  readonly registeredPlugins: () => readonly string[];
  readonly mountedRoutes: () => readonly MountedRouteSummary[];
  readonly isDraining: () => boolean;
  readonly dataDir: string;
}

async function storageAvailable(dataDir: string): Promise<boolean> {
  try {
    // Only blocks available to the service user count. Some mounts do not report inode totals.
    const fs = await statfs(dataDir);
    return fs.bavail > 0 && (fs.files <= 0 || fs.ffree > 0);
  } catch {
    return false;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

/**
 * Thin `/healthz` and `/readyz` HTTP endpoints for the plugin-platform host.
 */
export function createHealthHandler(options: HealthHandlerOptions): (pathname: string, res: ServerResponse) => Promise<boolean> {
  return async (pathname, res) => {
    if (pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        mode: "plugin-platform",
        schemaVersion: options.schemaVersion,
        emptyDbBoot: true,
        legacyImporterLoaded: false,
        draining: options.isDraining(),
        configLoaded: options.configLoaded(),
        configuredWorkspaces: options.configuredWorkspaces(),
        registeredPlugins: options.registeredPlugins(),
        mountedRoutes: options.mountedRoutes().map((r) => `${r.method} ${r.path}`),
      });
      return true;
    }
    if (pathname === "/readyz") {
      const available = await storageAvailable(options.dataDir);
      const ready = available && !options.isDraining();
      sendJson(res, ready ? 200 : 503, {
        ready,
        ...(!available ? { code: "storage_unavailable" } : {}),
        mode: "plugin-platform",
        schemaVersion: options.schemaVersion,
        mountedRouteCount: options.mountedRoutes().length,
      });
      return true;
    }
    return false;
  };
}
