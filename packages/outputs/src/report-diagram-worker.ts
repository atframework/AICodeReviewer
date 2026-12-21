import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

// Only fixed local bytes enter WASM. No browser, URL loader, system fonts or external image resolver.
const [wasm, font] = await Promise.all([
  readFile(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))),
  readFile(new URL(import.meta.resolve("@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf"))),
]);
await initWasm(wasm);
const renderer = new Resvg(workerData, {
  fitTo: { mode: "zoom", value: 3 },
  font: { fontBuffers: [font], defaultFontFamily: "Noto Sans SC" },
});
const image = renderer.render();
parentPort!.postMessage(image.asPng());
