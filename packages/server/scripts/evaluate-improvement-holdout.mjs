import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { evaluateImprovementHoldout } from "../dist/improvement-holdout.js";

const { values } = parseArgs({ options: { fixtures: { type: "string" }, captures: { type: "string" } } });
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const fixtures = await readJson(values.fixtures ?? new URL("../../../eval/improvement/holdout.json", import.meta.url));
const responses = values.captures === undefined ? undefined : await readJson(values.captures);
process.stdout.write(JSON.stringify(evaluateImprovementHoldout(fixtures, responses), null, 2) + "\n");
