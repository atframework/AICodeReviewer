import {
  createSdkError,
  ErrorCode,
  Port,
  SDK_VERSION,
  type PortName,
} from "@aicr/plugin-sdk";
import { HttpRequestBody } from "@aicr/plugin-sdk/contracts/ingress";
import {
  isSdkVersionCompatible,
  parseLockfile,
  parseManifest,
  type PluginLockEntry,
  type PluginLockfile,
  type PluginManifest,
} from "@aicr/plugin-sdk/manifest";
import { WIRE_PROTOCOL_VERSION } from "@aicr/plugin-sdk/transport";

export interface PluginArtifactCandidate {
  readonly manifest: PluginManifest;
  readonly digest: string;
  readonly workspaceId: string;
  readonly instanceId: string;
  readonly priority?: number;
  readonly before?: readonly string[];
  readonly after?: readonly string[];
}

export interface LockValidationResult {
  readonly valid: boolean;
  readonly lockfile: PluginLockfile;
  readonly matchedEntries: ReadonlyMap<string, PluginLockEntry>;
}

/**
 * Validate a set of candidate plugin artifacts against the deployment lockfile:
 * checks artifact digest, plugin version, SDK semver range, wire protocol
 * compatibility, permission allowlist, and workspace authorization.
 */
export function validateLock(
  rawLockfile: unknown,
  candidates: readonly PluginArtifactCandidate[],
  currentSdkVersion: string = SDK_VERSION,
): LockValidationResult {
  const lockfile = parseLockfile(rawLockfile);
  const byPluginKey = new Map<string, PluginLockEntry>();
  for (const entry of lockfile.plugins) {
    const key = `${entry.pluginId}@${entry.version}`;
    if (byPluginKey.has(key)) throw createSdkError(ErrorCode.DuplicateRegistration, "errors.plugin_lock_entry_duplicate", { args: { key } });
    byPluginKey.set(key, entry);
  }

  const matchedEntries = new Map<string, PluginLockEntry>();

  for (const candidate of candidates) {
    const manifest = parseManifest(candidate.manifest);
    if (!isSdkVersionCompatible(manifest.sdk, currentSdkVersion)) {
      throw createSdkError(ErrorCode.VersionMismatch, "errors.sdk_version_incompatible", {
        args: { pluginId: manifest.id, required: manifest.sdk, current: currentSdkVersion },
      });
    }
    if (!manifest.wire.includes(WIRE_PROTOCOL_VERSION)) {
      throw createSdkError(ErrorCode.VersionMismatch, "errors.wire_version_incompatible", {
        args: { pluginId: manifest.id, supported: manifest.wire.join(","), host: WIRE_PROTOCOL_VERSION },
      });
    }

    const lockEntry = byPluginKey.get(`${manifest.id}@${manifest.version}`);
    if (!lockEntry) {
      throw createSdkError(ErrorCode.Denied, "errors.plugin_not_in_lockfile", {
        args: { pluginId: manifest.id, version: manifest.version },
      });
    }
    if (lockEntry.digest !== candidate.digest) {
      throw createSdkError(ErrorCode.VersionMismatch, "errors.plugin_digest_mismatch", {
        args: { pluginId: manifest.id, expected: lockEntry.digest, actual: candidate.digest },
      });
    }

    if (
      lockEntry.allowedWorkspaces.length > 0 &&
      !lockEntry.allowedWorkspaces.includes("*") &&
      !lockEntry.allowedWorkspaces.includes(candidate.workspaceId)
    ) {
      throw createSdkError(ErrorCode.Denied, "errors.workspace_not_authorized", {
        args: { pluginId: manifest.id, workspaceId: candidate.workspaceId },
      });
    }

    const allowedPermissions = new Set(lockEntry.allowedPermissions);
    if (manifest.requires.some(({ port }) => port === Port.RequestBodyReader) && !manifest.permissions.includes(HttpRequestBody.Permission)) {
      throw createSdkError(ErrorCode.Denied, "errors.request_body_permission_not_declared", { args: { pluginId: manifest.id } });
    }
    for (const hook of manifest.hooks) {
      if (hook.permissions.some((permission) => !manifest.permissions.includes(permission))) {
        throw createSdkError(ErrorCode.Denied, "errors.hook_permission_not_declared", { args: { pluginId: manifest.id, operation: hook.operation } });
      }
    }
    for (const permission of manifest.permissions) {
      if (!allowedPermissions.has(permission)) {
        throw createSdkError(ErrorCode.Denied, "errors.permission_not_approved", {
          args: { pluginId: manifest.id, permission },
        });
      }
    }

    matchedEntries.set(`${candidate.workspaceId}/${candidate.instanceId}`, lockEntry);
  }

  return { valid: true, lockfile, matchedEntries };
}

export interface DependencyGraphNode {
  readonly nodeKey: string;
  readonly workspaceId: string;
  readonly instanceId: string;
  readonly manifest: PluginManifest;
  readonly priority: number;
  readonly before: readonly string[];
  readonly after: readonly string[];
}

export interface CompiledDependencyGraph {
  readonly ordered: readonly DependencyGraphNode[];
  readonly portProviders: ReadonlyMap<string, readonly DependencyGraphNode[]>;
}

/**
 * Deterministic dependency & ordering compiler:
 * 1. Rejects duplicate instance IDs and duplicate (workspace, port, contributionId) pairs.
 * 2. Validates every required port dependency is satisfied either by host-provided
 *    ports or by another plugin in the same workspace with a matching port version.
 * 3. Topologically sorts nodes (reporting full cycle chain on DependencyCycle).
 * 4. Breaks ties deterministically by priority desc, instanceId asc, pluginId asc
 *    (independent of disk scan or input order).
 */
export function compileDependencyGraph(
  nodes: readonly DependencyGraphNode[],
  hostProvidedPorts: ReadonlyMap<PortName, number> = new Map(),
): CompiledDependencyGraph {
  const instanceKeys = new Set<string>();
  const contributionKeys = new Set<string>();
  const portProviders = new Map<string, DependencyGraphNode[]>();
  const byInstanceId = new Map<string, DependencyGraphNode>();

  // Sort input canonically first so map insertion / traversal never depends on input order.
  const canonicalNodes = [...nodes].sort(
    (a, b) =>
      b.priority - a.priority ||
      a.workspaceId.localeCompare(b.workspaceId) ||
      a.instanceId.localeCompare(b.instanceId) ||
      a.manifest.id.localeCompare(b.manifest.id),
  );

  for (const node of canonicalNodes) {
    if (instanceKeys.has(node.nodeKey)) {
      throw createSdkError(ErrorCode.DuplicateRegistration, "errors.duplicate_instance", {
        args: { nodeKey: node.nodeKey },
      });
    }
    instanceKeys.add(node.nodeKey);
    byInstanceId.set(`${node.workspaceId}/${node.instanceId}`, node);

    for (const provide of node.manifest.provides) {
      const contribKey = `${node.workspaceId}:${provide.port}:${provide.id}`;
      if (contributionKeys.has(contribKey)) {
        throw createSdkError(ErrorCode.DuplicateRegistration, "errors.duplicate_contribution", {
          args: { workspaceId: node.workspaceId, port: provide.port, id: provide.id },
        });
      }
      contributionKeys.add(contribKey);
      const portKey = `${node.workspaceId}:${provide.port}`;
      const list = portProviders.get(portKey) ?? [];
      list.push(node);
      portProviders.set(portKey, list);
    }
  }

  // Build adjacency edges: A -> B means A must activate before B.
  const edges = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const node of canonicalNodes) {
    edges.set(node.nodeKey, new Set());
    inDegree.set(node.nodeKey, 0);
  }

  const addEdge = (from: string, to: string) => {
    if (from === to) {
      throw createSdkError(ErrorCode.DependencyCycle, "errors.dependency_cycle", {
        args: { chain: `${from} -> ${to}` },
      });
    }
    const targetSet = edges.get(from);
    if (targetSet && !targetSet.has(to)) {
      targetSet.add(to);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  };

  for (const node of canonicalNodes) {
    for (const req of node.manifest.requires) {
      const hostVersion = hostProvidedPorts.get(req.port);
      const providers = portProviders.get(`${node.workspaceId}:${req.port}`) ?? [];
      const matchingProviders = providers.filter((provider) =>
        provider.manifest.provides.some((p) => p.port === req.port && p.version === req.version),
      );

      if (hostVersion !== undefined) {
        if (hostVersion !== req.version) {
          throw createSdkError(ErrorCode.VersionMismatch, "errors.port_version_mismatch", {
            args: { port: req.port, required: req.version, available: hostVersion },
          });
        }
        continue;
      }

      if (matchingProviders.length === 0) {
        if (providers.length > 0) {
          throw createSdkError(ErrorCode.VersionMismatch, "errors.port_version_mismatch", {
            args: { port: req.port, required: req.version },
          });
        }
        if (!req.optional) {
          throw createSdkError(ErrorCode.DependencyMissing, "errors.dependency_missing", {
            args: { pluginId: node.manifest.id, port: req.port, version: req.version },
          });
        }
        continue;
      }

      for (const provider of matchingProviders) {
        addEdge(provider.nodeKey, node.nodeKey);
      }
    }

    for (const afterId of node.after) {
      const dep = byInstanceId.get(`${node.workspaceId}/${afterId}`);
      if (dep) addEdge(dep.nodeKey, node.nodeKey);
    }
    for (const beforeId of node.before) {
      const target = byInstanceId.get(`${node.workspaceId}/${beforeId}`);
      if (target) addEdge(node.nodeKey, target.nodeKey);
    }
  }

  // Kahn's topological sort with deterministic priority tie-breaking.
  const nodeByKey = new Map(canonicalNodes.map((n) => [n.nodeKey, n]));
  const compareReady = (aKey: string, bKey: string) => {
    const a = nodeByKey.get(aKey)!;
    const b = nodeByKey.get(bKey)!;
    return (
      b.priority - a.priority ||
      a.workspaceId.localeCompare(b.workspaceId) ||
      a.instanceId.localeCompare(b.instanceId) ||
      a.manifest.id.localeCompare(b.manifest.id)
    );
  };

  const ready = canonicalNodes
    .filter((n) => (inDegree.get(n.nodeKey) ?? 0) === 0)
    .map((n) => n.nodeKey)
    .sort(compareReady);

  const ordered: DependencyGraphNode[] = [];
  while (ready.length > 0) {
    const currentKey = ready.shift()!;
    ordered.push(nodeByKey.get(currentKey)!);
    for (const neighbor of edges.get(currentKey) ?? []) {
      const nextDeg = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, nextDeg);
      if (nextDeg === 0) {
        ready.push(neighbor);
        ready.sort(compareReady);
      }
    }
  }

  if (ordered.length !== canonicalNodes.length) {
    const cyclePath = findCyclePath(canonicalNodes.map((n) => n.nodeKey), edges);
    throw createSdkError(ErrorCode.DependencyCycle, "errors.dependency_cycle", {
      args: { chain: cyclePath.join(" -> ") },
    });
  }

  return { ordered, portProviders };
}

function findCyclePath(nodeKeys: readonly string[], edges: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (u: string): string[] | null => {
    color.set(u, 1);
    stack.push(u);
    for (const v of edges.get(u) ?? []) {
      const state = color.get(v) ?? 0;
      if (state === 1) {
        const idx = stack.indexOf(v);
        return [...stack.slice(idx), v];
      }
      if (state === 0) {
        const found = dfs(v);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(u, 2);
    return null;
  };

  for (const key of nodeKeys) {
    if ((color.get(key) ?? 0) === 0) {
      const found = dfs(key);
      if (found) return found;
    }
  }
  return nodeKeys.slice(0, 2);
}
