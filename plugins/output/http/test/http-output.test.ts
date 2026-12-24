import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { Port, type BindingId, type WorkspaceId } from "@aicr/plugin-sdk";
import { readAndValidateManifestFile } from "@aicr/plugin-sdk/manifest";
import { renderSafeSinglePass, validateBilingualParity } from "@aicr/plugin-sdk/resources";
import { FakeClock, RecordingReceiver, runDeliveryConformanceSuite, TestHost } from "@aicr/plugin-sdk/testing";

import httpPlugin, { Output } from "@aicr/plugin-output-http";

const PLUGIN_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("@aicr/plugin-output-http manifest, locales, templates, and conformance", () => {
  it("validates manifest, bilingual locale parity, and safe template rendering", () => {
    const validated = readAndValidateManifestFile(PLUGIN_DIR);
    expect(validated.manifest.id).toBe("aicr.output.http");
    expect(validated.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);

    const zhCn = JSON.parse(readFileSync(validated.files.localePaths["zh-CN"]!, "utf8")) as Record<string, string>;
    const en = JSON.parse(readFileSync(validated.files.localePaths["en"]!, "utf8")) as Record<string, string>;
    const parity = validateBilingualParity(zhCn, en);
    expect(parity.ok).toBe(true);

    const tpl = readFileSync(validated.files.templatePaths[0]!, "utf8");
    const rendered = renderSafeSinglePass(tpl, { runId: "r1", summary: "ok", problemCount: 0 });
    expect(JSON.parse(rendered.rendered)).toEqual({ runId: "r1", summary: "ok", problemCount: "0" });
  });

  it("passes delivery conformance both with and without egress.status capability", async () => {
    const validated = readAndValidateManifestFile(PLUGIN_DIR);

    for (const supportsStatus of [true, false]) {
      const clock = new FakeClock();
      const receiver = new RecordingReceiver(clock);
      const host = new TestHost(clock);
      host.registerBinding(Port.Egress, "ci-hook" as BindingId, receiver.createEgress({ supportsStatus }));

      await host.mount({
        manifest: validated.manifest,
        plugin: httpPlugin,
        config: {
          destination: "ci-hook" as BindingId,
          credential: "ci-cred" as BindingId,
          method: "POST",
          template: "aicr.output.http/report" as BindingId,
        },
        workspaceId: "ws-http" as WorkspaceId,
        authorizedPermissions: ["delivery.send"],
      });

      const delivery = host.resolve(Port.Output, Output.Http, "ws-http" as WorkspaceId);
      await runDeliveryConformanceSuite({
        delivery,
        receiver,
        input: { resultRef: "run-99", resultVersion: "1", target: "ci", action: "POST", policy: {} },
        expectReconcile: supportsStatus,
      });

      await host.disposeAll();
    }
  });
});
