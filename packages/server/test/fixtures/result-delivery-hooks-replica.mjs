import { once } from "node:events";

import { createPluginPlatformServer } from "../../dist/index.js";

const [{ options, at, crashAt }] = await once(process, "message");
process.on("fixture:review-hook", (hook) => {
  if (hook === crashAt) process.exit(42);
});
const platform = await createPluginPlatformServer({ ...options, now: () => at });
process.send(platform.url);
