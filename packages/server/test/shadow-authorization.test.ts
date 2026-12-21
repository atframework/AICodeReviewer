import { expect, it, vi } from "vitest";
import { allowsPatchSource } from "../src/bootstrap.js";
import { shadowRequestGuard } from "../src/review-route-shadow-runtime.js";

it("authorizes only the exact enabled legacy binding, even on the second shared repository", () => {
  const match = vi.fn(() => false);
  const route = vi.fn(() => ({ kind: "route_denied" }));
  const trigger = { name: "shared", kind: "github", enabled: true };
  const binding = (repo: string) => ({ enabled: true, source_repo: { trigger: "shared", repo } });
  const instances = { first: binding("org/a"), second: binding("org/b") };
  const generation = { config: { triggers: [trigger], workspaces: { instances } },
    workspaceRuntime: { isMatchReferenced: match, resolveForSource: route } };
  const allowed = (repoRef = "org/b", provider = "github") => allowsPatchSource(
    generation as unknown as Parameters<typeof allowsPatchSource>[0],
    { workspaceId: "second", triggerName: "shared", repoRef, provider } as Parameters<typeof allowsPatchSource>[1]);
  expect(allowed()).toBe(true);
  expect(allowed("org/a")).toBe(false);
  expect(allowed("org/b", "gitlab")).toBe(false);
  trigger.enabled = false;
  expect(allowed()).toBe(false);
  trigger.enabled = true;
  instances.second.enabled = false;
  expect(allowed()).toBe(false);
  instances.second.enabled = true;
  match.mockReturnValue(true);
  expect(allowed()).toBe(false);
  expect(route).toHaveBeenCalledOnce();
});

it("distinguishes physical request limits from model and monetary denials", () => {
  const model = { providerId: "test", modelId: "free", providerKind: "openai_compatible" as const,
    maxInputTokens: 100, maxOutputTokens: 20, costInputPerMTok: 0, costOutputPerMTok: 0 };
  const primary = { ...model, modelId: "primary" };
  const guard = shadowRequestGuard(1, primary);
  expect(guard.admit(primary)).toBe("same_model");
  expect(guard.admit({ ...model, costInputPerMTok: 1 })).toBe("shadow_budget");
  for (let i = 0; i < 8; i++) expect(guard.admit(model)).toBeUndefined();
  expect(guard.admit(model)).toBe("shadow_request_limit");
  expect(guard.costMicros).toBe(0);
  expect(guard.count).toBe(8);
});
