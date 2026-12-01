import { createMemoryConfigStore } from "@aicr/core";
import { expect, it, vi } from "vitest";
import { createAdminSession } from "../src/admin-auth.js";
import { createPiCatalogApi } from "../src/pi-catalog.js";

it("serves the official results section to Admin and retains a stale page after a source change", async () => {
  const sessions = createMemoryConfigStore();
  const auth = { sessions, config: { username: "admin", password: "fixture", sessionTtlSeconds: 60 } };
  const session = await createAdminSession(auth, "admin", "fixture");
  let clock = 0;
  let broken = false;
  const fetcher = vi.fn<typeof fetch>(async () => new Response(broken ? "<main>Changed layout</main>" : `
      <section><h3 class="packages-name"><a data-package-path="/packages/recent-only">Recent</a></h3></section>
      <section class="surface-panel packages-index-card"><h3 class="packages-name"><a data-package-path="/packages/pi-mcp-adapter">Adapter</a></h3>
      <h3 class="packages-name"><a data-package-path="/packages/@scope/review">Scoped</a></h3>
      <h3 class="packages-name"><a data-package-path="/packages/@scope/review">Duplicate</a></h3>
      <nav class="pagination packages-pagination"><a href="/packages?name=mcp&amp;page=2">Next</a></nav></section>`));
  const app = createPiCatalogApi(auth, fetcher, () => clock);
  const headers = { authorization: `Bearer ${session!.token}` };
  expect((await app.request("/catalog?name=mcp")).status).toBe(401);
  expect(fetcher).not.toHaveBeenCalled();
  const result = await app.request("/catalog?name=mcp", { headers });
  const body = await result.json();
  expect(body).toEqual({ source: "pi.dev", fetchedAt: 0, stale: false, value: { page: 1, hasNextPage: true, packages: [
    { name: "pi-mcp-adapter", url: "https://pi.dev/packages/pi-mcp-adapter" }, { name: "@scope/review", url: "https://pi.dev/packages/@scope/review" },
  ] } });
  expect(fetcher.mock.calls[0]?.[0]).toEqual(new URL("https://pi.dev/packages?name=mcp"));
  await app.request("/catalog?name=mcp", { headers });
  expect(fetcher).toHaveBeenCalledTimes(1);
  clock = 900_001;
  broken = true;
  expect(await (await app.request("/catalog?name=mcp", { headers })).json()).toEqual({ ...body, stale: true });
  expect((await app.request("/catalog?name=new", { headers })).status).toBe(503);
  await sessions.close();
});

it("distinguishes a genuine empty listing and reads scoped package details without downloading a tarball", async () => {
  const sessions = createMemoryConfigStore();
  const auth = { sessions, config: { username: "admin", password: "fixture", sessionTtlSeconds: 60 } };
  const session = await createAdminSession(auth, "admin", "fixture");
  const fetcher = vi.fn<typeof fetch>(async (input) => new URL(String(input)).host === "pi.dev" ?
    new Response('<section class="packages-index-card"><p class="packages-empty">No packages match this filter.</p></section>') :
    Response.json({ name: "@scope/review", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": {
      name: "@scope/review", version: "1.0.0", keywords: ["pi-package"], pi: { extensions: ["index.js"] },
      engines: { node: ">=22" }, peerDependencies: { "@earendil-works/pi-ai": "^1.7.0" }, dist: { integrity: "sha512-fixture" },
    } } }));
  const app = createPiCatalogApi(auth, fetcher);
  const headers = { authorization: `Bearer ${session!.token}` };
  expect(await (await app.request("/catalog?name=missing", { headers })).json()).toMatchObject({ value: { packages: [], hasNextPage: false } });
  const details = await app.request("/catalog/package?name=%40scope%2Freview", { headers });
  expect(await details.json()).toMatchObject({ source: "registry.npmjs.org", value: {
    name: "@scope/review", latest: "1.0.0", versions: ["1.0.0"], resources: ["extensions"], integrity: "sha512-fixture",
  } });
  expect((await app.request("/catalog/package?name=..%2Ffile", { headers })).status).toBe(400);
  expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
    "https://pi.dev/packages?name=missing", "https://registry.npmjs.org/%40scope%2Freview",
  ]);
  await sessions.close();
});
