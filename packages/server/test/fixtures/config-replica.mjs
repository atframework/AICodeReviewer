import { readFileSync } from "node:fs";

import { createTestCall, createTestScope } from "@aicr/plugin-sdk/testing";
import { createPostgresStorageBundle } from "@aicr/plugin-storage-postgres";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { createRuntimeConfig, pluginPlatformConfigSchema } from "@aicr/runtime";

const { dbPath, namespace, input, command } = JSON.parse(readFileSync(0, "utf8"));
const db = dbPath ? createSqliteStorageBundle({ dbPath })
  : createPostgresStorageBundle({ connectionString: process.env.AICR_PG_TEST_URL, namespace });
const call = createTestCall({ scope: createTestScope({ workspaceId: "a", workspaceUid: "a" }) });
const config = createRuntimeConfig({
  store: db.configStore,
  baseline: pluginPlatformConfigSchema.parse(input),
  prepare: async () => (generation) => {
    // Simulate process loss immediately after durable CAS and before local activation.
    if (command === "publish" && generation === "gen-2") process.exit(42);
  },
});
try {
  await config.refresh(call);
  const principal = { domain: "local", externalId: "ops", authStrength: "password", scopes: ["platform_admin"] };
  if (command === "publish") {
    const candidate = await config.admin.handle("preview", { payload: { language: "en" } }, principal, call);
    await config.admin.handle("publish", candidate, principal, call);
    throw new Error("crash injection was not reached");
  }
  const lease = await db.queue.claim({ holderId: "replacement", topics: ["review"], ttlMs: 10_000 }, call);
  const configAtAcceptance = await config.at(lease.job.payload.generation, call);
  await db.queue.ack(lease, call);
  process.stdout.write(JSON.stringify({
    current: config.current().plugin_platform.workspaces.a.language,
    active: config.generation(),
    pinned: configAtAcceptance.plugin_platform.workspaces.a.language,
    accepted: lease.job.payload.generation,
  }));
} finally {
  await db.close();
}
