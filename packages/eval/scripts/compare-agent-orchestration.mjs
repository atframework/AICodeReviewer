import { readFile } from "node:fs/promises";

const path = process.argv[2] ?? new URL("../../../eval/orchestration/offline.json", import.meta.url);
const input = JSON.parse(await readFile(path, "utf8"));
if (input.version !== 1 || input.source !== "synthetic" || !Array.isArray(input.tasks) || input.tasks.length === 0) {
  throw new Error("Expected a populated version-1 synthetic comparison.");
}
const labels = new Set(["clean", "critical", "blocked"]);
const count = (items, predicate) => items.filter(predicate).length;
if (new Set(input.tasks.map(task => task.id)).size !== input.tasks.length ||
  input.tasks.some(task => !labels.has(task.expected) || ["A", "B", "C"].some(arm => !labels.has(task[arm]) && task[arm] !== "timeout"))) {
  throw new Error("Expected uniquely identified tasks with labels for all three arms.");
}
const metrics = Object.create(null);
for (const arm of ["A", "B", "C"]) {
  const latencies = [];
  const accounting = { attempts: 0, tokens: 0, cost_micros: 0, token_covered: 0, cost_covered: 0 };
  for (const task of input.tasks) {
    const stages = arm === "A" ? ["execution"] : ["planning", "execution"];
    if (arm === "C") stages.push(task.C === "timeout" ? "review_timeout" : "review");
    let latency = 0;
    for (const stage of stages) {
      const receipt = input.receipts?.[stage];
      if (!receipt || !Number.isSafeInteger(receipt.latency_ms) || receipt.latency_ms < 0 ||
        [receipt.tokens, receipt.cost_micros].some(value => value !== null && (!Number.isSafeInteger(value) || value < 0))) {
        throw new Error(`Invalid accounting receipt for ${stage}.`);
      }
      accounting.attempts++;
      if (receipt.tokens !== null) {
        accounting.tokens += receipt.tokens;
        accounting.token_covered++;
      }
      if (receipt.cost_micros !== null) {
        accounting.cost_micros += receipt.cost_micros;
        accounting.cost_covered++;
      }
      latency += receipt.latency_ms;
    }
    latencies.push(latency);
  }
  const accepted = count(input.tasks, task => task.expected !== "blocked" && task.expected === task[arm]);
  metrics[arm] = {
    tasks: input.tasks.length,
    correctly_assessed: count(input.tasks, task => task.expected === task[arm]),
    accepted,
    critical_recall: [count(input.tasks, task => task.expected === "critical" && task[arm] === "critical"),
      count(input.tasks, task => task.expected === "critical")],
    false_positives: [count(input.tasks, task => task.expected === "clean" && task[arm] === "critical"),
      count(input.tasks, task => task.expected === "clean")],
    unsupported_success: count(input.tasks, task => task.expected === "blocked" && ["clean", "critical"].includes(task[arm])),
    timeouts: count(input.tasks, task => task[arm] === "timeout"),
    ...accounting,
    known_cost_per_accepted_micros: accepted === 0 ? null : accounting.cost_micros / accepted,
    p95_ms: latencies.toSorted((a, b) => a - b)[Math.ceil(0.95 * latencies.length) - 1],
  };
}
console.log(JSON.stringify({ source: input.source, metrics }, null, 2));
