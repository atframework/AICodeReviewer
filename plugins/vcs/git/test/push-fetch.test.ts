import { expect, it } from "vitest";

import { pushFetcher } from "../src/trusted-ref.js";

it("keeps a shared fetch alive until the final reader leaves", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const done = Promise.withResolvers<Buffer>();
  let sends = 0;
  const fetch = pushFetcher(async (_dir, args, signal) => {
    if (!args.includes("fetch")) return Buffer.from("origin-path");
    sends++;
    started.resolve(signal!);
    return done.promise;
  });
  const first = new AbortController();
  const second = new AbortController();
  const head = "a".repeat(40);
  const a = fetch("local", head, undefined, first.signal);
  const b = fetch("local", head, undefined, second.signal);
  const active = await started.promise;
  first.abort();
  await expect(a).rejects.toThrow(/vcs_git_cancelled/u);
  expect(active.aborted).toBe(false);
  second.abort();
  await expect(b).rejects.toThrow(/vcs_git_cancelled/u);
  expect(active.aborted).toBe(true);
  expect(sends).toBe(1);
  done.resolve(Buffer.alloc(0));
  await fetch("local", head, undefined, new AbortController().signal);
  expect(sends).toBe(2);
});
