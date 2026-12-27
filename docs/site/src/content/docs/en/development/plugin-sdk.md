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

## Authoring a standalone plugin

The example below installs only `@aicr/plugin-sdk` and implements an HTTP delivery plugin that also negotiates optional `reconcile` support:

```typescript
import {
  definePlugin,
  Port,
  type Delivery,
  type DeliveryInput,
  type StoredIntent,
  type Call,
} from "@aicr/plugin-sdk";

export const customHttpOutputPlugin = definePlugin({
  manifest: {
    id: "acme.output.webhook",
    version: "1.0.0",
    sdkRange: "^1.0.0",
    capabilities: [{ port: Port.Delivery, name: "webhook" }],
    permissions: ["egress:http"],
  },
  setup(ctx) {
    const delivery: Delivery = {
      async prepare(input: DeliveryInput, _call: Call) {
        return {
          ok: true,
          value: {
            intentId: input.deliveryKey,
            deliveryKey: input.deliveryKey,
            runId: input.runId,
            target: input.target,
            payloadHash: input.payloadHash,
            status: "prepared",
          },
        };
      },
      async send(intent: StoredIntent, _call: Call) {
        return {
          ok: true,
          value: {
            intentId: intent.intentId,
            status: "delivered",
            externalRef: `remote:${intent.deliveryKey}`,
          },
        };
      },
      async reconcile(intent: StoredIntent, _call: Call) {
        return {
          ok: true,
          value: {
            intentId: intent.intentId,
            status: "delivered",
            externalRef: `remote:${intent.deliveryKey}`,
          },
        };
      },
    };
    ctx.provide(Port.Delivery, "webhook", delivery);
  },
});
```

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
