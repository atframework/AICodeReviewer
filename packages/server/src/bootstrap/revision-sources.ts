import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import { createGitRevisionSource } from "@aicr/plugin-vcs-git";
import { createP4RevisionSource, type P4StreamConfig } from "@aicr/plugin-vcs-p4";
import { createSvnRevisionSource } from "@aicr/plugin-vcs-svn";
import type { PluginPlatformConfig } from "@aicr/runtime";

export function configureRevisionSources(input: {
  readonly config?: PluginPlatformConfig;
  readonly configDir: string;
  readonly dataDir: string;
  readonly repositories?: Readonly<Record<string, string>>;
  readonly now: () => number;
}) {
  const workspaces = Object.entries(input.config?.plugin_platform.workspaces ?? {});
  const workspaceGitRepositories = Object.fromEntries(workspaces.map(([workspace, config]) => [
    workspace, Object.fromEntries(Object.entries(config.git_repositories ?? {}).map(([id, path]) => [id, resolve(input.configDir, path)])),
  ]));
  function gitRoot(workspace: string, repo: string): string | undefined {
    const repositories = input.repositories ?? (Object.hasOwn(workspaceGitRepositories, workspace) ? workspaceGitRepositories[workspace] : undefined);
    const path = repositories && Object.hasOwn(repositories, repo) ? repositories[repo] : undefined;
    return path ? resolve(path) : undefined;
  }
  const git = createGitRevisionSource({
    ...(input.repositories ? { repositories: input.repositories } : { workspaceRepositories: workspaceGitRepositories }),
    materializeRootDir: join(input.dataDir, "trees", "git"), now: input.now,
  });
  const svnRepositories = Object.fromEntries(workspaces.map(([workspace, config]) => {
    const repositories = config.svn_repositories ?? {};
    for (const id of Object.keys(repositories)) {
      if (Object.hasOwn(config.git_repositories ?? {}, id) || Object.hasOwn(input.repositories ?? {}, id)) {
        throw createSdkError(ErrorCode.Conflict, "errors.vcs_repository_duplicate", { args: { workspace, id } });
      }
    }
    return [workspace, repositories];
  }));
  const svn = createSvnRevisionSource({
    workspaceRepositories: svnRepositories, materializeRootDir: join(input.dataDir, "trees", "svn"), now: input.now,
  });
  const p4Repositories = Object.fromEntries(workspaces.map(([workspace, config]) => {
    const streams = Object.entries(config.p4_repositories ?? {}).map(([id, spec]): [string, P4StreamConfig] => {
      if (Object.hasOwn(config.git_repositories ?? {}, id) || Object.hasOwn(input.repositories ?? {}, id) ||
        Object.hasOwn(config.svn_repositories ?? {}, id)) {
        throw createSdkError(ErrorCode.Conflict, "errors.vcs_repository_duplicate", { args: { workspace, id } });
      }
      return [id, {
        depotPrefix: spec.depot_prefix, streamName: spec.stream_name, p4Port: spec.port, p4User: spec.user,
        viewMappings: spec.fixed_view?.mappings ?? [],
        ...(spec.fixed_view ? { fixedView: {
          name: spec.stream_name, client: spec.fixed_view.client, insensitive: spec.fixed_view.insensitive, mappings: spec.fixed_view.mappings,
          limits: spec.fixed_view.limits.map((limit) => ({
            pattern: limit.pattern, change: limit.change, ...(limit.label_view ? { labelView: limit.label_view } : {}),
          })),
        } } : {}),
      }];
    });
    return [workspace, Object.fromEntries(streams)];
  }));
  const p4 = createP4RevisionSource({
    workspaceRepositories: p4Repositories, materializeRootDir: join(input.dataDir, "trees", "p4"), now: input.now,
  });
  const sourceFor = (repository: string, call: Call) => {
    const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
    if (Object.hasOwn(svnRepositories, workspace) && Object.hasOwn(svnRepositories[workspace] ?? {}, repository)) return svn.source;
    if (Object.hasOwn(p4Repositories, workspace) && Object.hasOwn(p4Repositories[workspace] ?? {}, repository)) return p4.source;
    return git.source;
  };
  const source: RevisionSource = {
    resolve: (request, call) => sourceFor(request.repo, call).resolve(request, call),
    listChanges: (request, call) => sourceFor(request.repo, call).listChanges(request, call),
    diff: (request, call) => sourceFor(request.repo, call).diff(request, call),
    diffStream: (request, call) => sourceFor(request.repo, call).diffStream!(request, call),
    listTree: (request, call) => sourceFor(request.pin.repository, call).listTree(request, call),
    statMany: (request, call) => sourceFor(request.pin.repository, call).statMany(request, call),
    readMany: (request, call) => sourceFor(request.pin.repository, call).readMany(request, call),
    readRange: (request, call) => sourceFor(request.repo, call).readRange(request, call),
    fileStream: (request, call) => sourceFor(request.repo, call).fileStream!(request, call),
    materialize: (request, call) => sourceFor(request.repo, call).materialize(request, call),
    release: (tree, call) => (tree.treeId.startsWith("svn-tree-") ? svn.source : tree.treeId.startsWith("p4-tree-") ? p4.source : git.source).release(tree, call),
    async changeStatus(request, call) {
      return (await sourceFor(request.repo, call).changeStatus?.(request, call)) ?? { state: "unknown" };
    },
  };
  return {
    source,
    submittedChanges: p4.submittedChanges,
    gitRoot,
    bindingDigest(revisions: RevisionSet, call: Call) {
      const workspace = call.scope.workspaceUid ?? call.scope.workspaceId;
      const repo = revisions.repositoryId;
      const binding = revisions.kind === "svn" ? svnRepositories[workspace]?.[repo]
        : revisions.kind === "p4" ? p4Repositories[workspace]?.[repo]
          : gitRoot(workspace, repo);
      if (!binding) throw createSdkError(ErrorCode.Denied, "errors.vcs_repository_unconfigured");
      let target = binding;
      if (typeof binding === "string" && revisions.kind === "git") {
        try { target = realpathSync(binding); }
        catch (error) { throw createSdkError(ErrorCode.Denied, "errors.vcs_repository_unavailable", { cause: error }); }
      }
      return digestStructured([
        workspace, revisions.kind, repo, revisions.repositoryPath, revisions.repositoryUuid,
        target,
      ]);
    },
    toolsFor(revisions: RevisionSet) {
      return revisions.kind === "svn" ? svn.source : revisions.kind === "p4" ? p4.source : git.source;
    },
    readBody(id: string) {
      return id.startsWith("svnbody-") ? svn.readCachedBody(id, true) : id.startsWith("p4body-") ? p4.readCachedBody(id, true) : git.readCachedBody(id, true);
    },
  };
}
