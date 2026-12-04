import { describe, expect, it } from "vitest";
import { assertConfigSecretPolicy } from "../src/config-secret-policy.js";
import { createConfigSecretSealing, openConfigSecretLiterals, sealConfigSecretLiterals } from "../src/config-secret-sealing.js";
import { applyConfigChangeset, buildEffectiveConfigView, mergeConfigSources } from "../src/config-source.js";

describe("OTLP metrics credentials", () => {
  const headersPath = ["observability", "review_metrics", "otlp", "headers"];
  const endpoint = "https://collector.example.invalid/v1/metrics";
  const headers = { Authorization: { value: "Bearer fixture", bound_endpoint: endpoint } };
  const file = { observability: { review_metrics: { otlp: { endpoint, headers } } } };

  it("retains a masked literal while its row stays present and keeps an explicit empty override", () => {
    const kept = applyConfigChangeset({}, [{ op: "set", path: headersPath, value: { Authorization: { bound_endpoint: endpoint } } }], { file });
    expect(kept.globals).toEqual({ observability: { review_metrics: { otlp: { headers } } } });
    const cleared = applyConfigChangeset(kept, [{ op: "set", path: headersPath, value: {} }], { file });
    expect(cleared.globals).toEqual({ observability: { review_metrics: { otlp: { headers: {} } } } });
    for (const fileConfig of [file, {}]) {
      const merged = mergeConfigSources({ file: fileConfig, database: cleared });
      expect(buildEffectiveConfigView(merged, merged.document)).toContainEqual(expect.objectContaining({
        path: headersPath.join("."), source: "database", effectiveValue: {}, editable: true,
      }));
    }
  });

  it("binds deployment grants and sealed values to the configured destination", () => {
    const other = "https://other.example.invalid/v1/metrics";
    const env = { observability: { review_metrics: { otlp: { endpoint, headers: { Authorization: { env: "OTLP_AUTH" } } } } } };
    const movedEnv = { observability: { review_metrics: { otlp: { ...env.observability.review_metrics.otlp, endpoint: other } } } };
    expect(() => assertConfigSecretPolicy(env, {}, movedEnv)).toThrow(/destination.*authorized/u);
    const sealing = createConfigSecretSealing(Buffer.alloc(32, 41));
    const sealed = sealConfigSecretLiterals(file, sealing);
    expect(JSON.stringify(sealed)).not.toContain("Bearer fixture");
    expect(openConfigSecretLiterals(sealed, sealing)).toEqual(file);
    sealed.observability.review_metrics.otlp.headers.Authorization.bound_endpoint = other;
    expect(() => openConfigSecretLiterals(sealed, sealing)).toThrow(/failed authentication/u);
  });
});
