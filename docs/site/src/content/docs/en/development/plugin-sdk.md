---
title: Plugin SDK and Platform Architecture
description: Build, pack, test, and register external plugins with the standalone @aicr/plugin-sdk package, covering core platform boundaries and protocol samples.
---

The AICodeReviewer plugin platform defines standard ports for model providers, VCS adapters, triggers, review policies, tools, knowledge bases, session context compactors, output deliveries, authentication, storage, sandboxes, and telemetry. External repositories only need to install the standalone `@aicr/plugin-sdk` package to compile and test plugins without depending on host internals.

## SDK subpaths and boundaries

`@aicr/plugin-sdk` publishes one package with explicit subpath exports and only `zod` as a runtime dependency, keeping host and container internals out of the public contract:

| Subpath | Purpose |
| --- | --- |
| `@aicr/plugin-sdk` | Plugin manifest `definePlugin`, port identifiers `Port`, instance and call context, and result/error contracts |
| `@aicr/plugin-sdk/browser` | Browser-safe metadata and dashboard form contracts with zero `node:*` imports for UI and dashboard extensions |
| `@aicr/plugin-sdk/mcp` | Tool declarations, tool execution events, and governed MCP protocol contracts |
| `@aicr/plugin-sdk/resources` | Bilingual locale parity check `validateBilingualParity` and single-pass safe template renderer `renderSafeSinglePass` |
| `@aicr/plugin-sdk/testing` | Standalone plugin test harness helpers for verifying manifests, permissions, and port contracts in blank projects |

The source contract exposes optional `RevisionSet.headAuthor` and
`RevisionSet.hasVisibleChanges`. Supply these fields only when the source can
verify the author and the affected files in the authorized view. The P4 adapter
uses the submitted changelist. Omitting these fields preserves existing behavior.

## Authoring a standalone plugin

This HTTP entry point uses the restricted egress approved for one channel. Put the manifest in `aicr.plugin.json`, declare the `output` contribution `webhook` and bind `channel` to the approved channel ID. The host supplies the report, applies the current budget and freezes the request before dispatch. Expose `reconcile` only if the binding supports a status query.

```typescript
import { definePlugin, Port, type BindingId, type ContributionId } from "@aicr/plugin-sdk";
import type { Delivery } from "@aicr/plugin-sdk/contracts/output";

export default definePlugin<{ channel: BindingId }>({
  async activate(ctx) {
    const id = ctx.config.channel;
    const egress = ctx.use(Port.Egress, id);
    const delivery: Delivery = {
      prepare(input, call) {
        return egress.prepare({
          resultRef: input.resultRef, destination: id, credential: id,
          template: "review-report" as BindingId, method: "POST",
        }, call);
      },
      send(intent, call) {
        return egress.dispatch({ intentId: intent.id, digest: intent.digest }, call);
      },
    };
    const status = egress.status?.bind(egress);
    if (status) delivery.reconcile = (intent, call) =>
      status({ intentId: intent.id, digest: intent.digest }, call);
    ctx.provide(Port.Output, "webhook" as ContributionId, delivery);
  },
});
```

## Model endpoints

When mounting `aicr.model.providers` directly, each protocol contributes one
`modelProvider` port ID. If multiple `providers` entries share a `kind`, give each
a distinct `bindingRef`. Pass this alias to `capabilities` and in
`ModelRequest.bindingRef` for validation, streaming and completion. Keep
`modelRef` set to the upstream model ID. Missing or unknown aliases fail before
any request is sent. A single endpoint per protocol still works without an alias.

## Result and delivery hooks

Declare each operation and phase in the manifest's `hooks` array. Include the requested permissions in the manifest and the installation approval for that workspace. Register handlers during `activate` using the SDK's `Hook` constants. Each operation pairs a `before` check with a read-only `after` outcome.

| Operation | Host action |
| --- | --- |
| `result.validate` | Validate the candidate report and select supported relationships. |
| `result.commit` | Commit the report and enqueue the approved destinations together. |
| `delivery.prepare` | Compute the presentation and freeze one intent, without sending. |
| `delivery.send` | Dispatch the stored intent once. Uploads and separate images have their own attempts. |
| `delivery.reconcile` | Query the original intent after an uncertain write if the destination supports it. |

This separate policy plugin needs `operation: "delivery.prepare"` and `phase: "before"`. It reduces the WeCom limit without changing the destination or report.

```typescript
import { Decision, definePlugin, Hook } from "@aicr/plugin-sdk";

export default definePlugin({
  async activate(ctx) {
    ctx.on(Hook.DeliveryPrepareBefore, async (input) => {
      if (input.channel !== "wecom" || input.maxMessages !== 2) {
        return { action: Decision.Pass };
      }
      return { action: Decision.Patch, expectedDigest: input.digest, changes: { maxMessages: 1 } };
    });
  },
});
```

A `before` handler can pass or deny. Only `delivery.prepare.before` can patch these inputs. Use the current digest and lower `maxBodyBytes` or `maxMessages` to a positive integer, lower `maxImageBytes` to zero or more, or restrict `formats` to a distinct subset of the offered formats. An empty list disables diagrams. An invalid patch cannot change a frozen intent.

Correlate attempts using `operationId` and `attemptId`. An observer must check `outcome.state` and, on successful dispatch execution, the returned receipt state. A provider can still report `unknown`. Observers cannot authorize a retry. [Inspect attempts or try a policy](/en/start/dashboard/#diagnose-hooks) before changing a live installation.

### Local diagram renderer

`@aicr/plugin-sdk/contracts/diagram` defines `ReportDiagram.render`. The built-in `aicr.output.review-diagram` plugin contributes `review-diagram` on `Port.ReportDiagram` (`report.diagram`). The host selects and filters labels first. The renderer receives no source lines, network credentials or destinations. It returns one fenced Mermaid block, plain ASCII, a transparent PNG or `none` with a reason. The host decides [how to present the result](/en/configuration/outputs/#review-diagrams). Generic HTTP, script and externally bound output plugins keep their original payload contracts.

Domain scoring plugins only implement `score` on the `Scorer` port; sampling, holdout isolation, paired evaluation, and cost attribution remain managed by the host.

## Packing and local verification

From the repository root, pack the SDK and run the standalone consumer test, typecheck, and plugin-platform suites:

```bash
pnpm --filter @aicr/plugin-sdk pack --pack-destination build/tmp
node node_modules/typescript/bin/tsc -b tsconfig.json --pretty false
node node_modules/vitest/vitest.mjs run packages/plugin-sdk/test packages/plugin-host/test packages/dashboard/test
```

## Runtime isolation and plugin data lifecycle

- **Execution modes**: Built-in and admin-reviewed plugins may run in-process inside `@aicr/plugin-host`; unreviewed third-party plugins run over the isolated Wire v1 worker or remote protocol so host memory and secrets stay isolated.
- **Layered config and diff preview**: Platform settings support global defaults plus per-workspace overrides. Publishing changes requires a permission-diff preview and supports single-step version rollback. See `example/config.plugin-platform.yaml` for a commented reference.
- **Data migration and uninstall purge**: Plugins declare private datasets and version migrations through the SDK. Uninstalling starts a default 7-day retention window, after which unattended cleanup deletes data across every backend and verifies deletion so backup restores do not resurrect removed payloads.
- **Skill optimization boundary**: Skill self-improvement produces modification suggestions and new skill drafts with isolated replay and diff export. The Admin API returns `405` on direct apply attempts; maintainers edit and commit skill sources before re-verification.

In Admin, load a workspace to preview and uninstall an approved trigger without private datasets, hooks, or dependent instances. The API under `/api/admin/workspaces/{id}/plugin-data` stores the receipt and blocks any further callback admission for that installation. Uninstall requires `plugin-data:uninstall`; reading the receipt requires `plugin-data:read`.

Uninstall and background cleanup can shorten a key's lifetime concurrently. Uninstall reuses a receipt only when cleanup has confirmed the same deadline for the same job, installation and revocation. Changes to ownership, revocation or deadline still raise a conflict.

## Protocol verification samples

For local checks, you can let the platform request an HTTP port from the OS. It retries if the OS assigns a port that browsers or Node Fetch block. An explicit port stays unchanged.

For the nine additional backends scoped as protocol verification samples in the first release, `plugins/samples/protocol-samples` provides runnable SDK implementations covering contract shape, permission boundaries, error semantics, and isolation behavior:

| Category | Sample backends | Verification scope |
| --- | --- | --- |
| Authentication | LDAP, SAML, OIDC | Auth challenges, callback verification, replay protection, revocation, and logout |
| Telemetry and prompts | Langfuse | Separate permissions for OTLP trace export vs prompt fetch and payload isolation |
| Object storage | S3, RustFS | `BlobStore` conditional writes, range reads, multi-version deletion, and orphan cleanup |
| Execution sandbox | Restricted process sandbox | Capability probing, startup refusal when isolation is unmet, and minimal I/O bounds |
| Extended knowledge | SAG2, GraphRAG | Version pinning, ACL filtering, multi-hop/graph retrieval, external scoring, and source withdrawal |

These samples verify SDK protocol compatibility only and are not production integrations for specific commercial deployments.
