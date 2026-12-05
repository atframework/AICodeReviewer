import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const packages = '../..';
const { appConfigSchema, createReviewEvent, loadConfigFile, loadSystemPromptTemplate } = await import(`${packages}/core/dist/index.js`);
const { bootstrapServerApp, closeServerApp, runReviewOrchestration } = await import(`${packages}/server/dist/index.js`);
const { createReviewModelRequestStore } = await import(`${packages}/store/dist/index.js`);
const { classifierAssessmentEvidence, createRoutingAssessmentEvidence, ROUTING_ASSESSMENT_VERSION } = await import(`${packages}/server/dist/review-route-assessment.js`);
const { buildReviewClassificationInput } = await import(`${packages}/server/dist/review-task-classifier.js`);
const { compareRoutingHoldout, parseRoutingHoldoutCaptures, problemMatchesExpected, routingHoldoutFingerprint, validateEvalExample } =
  await import(`${packages}/eval/dist/index.js`);

const { values } = parseArgs({options: {config: {type: 'string'}, manifest: {type: 'string'}, 'eval-dir': {type: 'string'},
  'output-dir': {type: 'string'}, 'per-run-usd': {type: 'string'}, 'max-total-usd': {type: 'string'},
  workers: {type: 'string'}, lane: {type: 'string'}, 'merge-capture': {type: 'string'},
  'replay-capture': {type: 'string', multiple: true}, 'require-release-ready': {type: 'boolean'}, 'enable-model-calls': {type: 'boolean'}}});
const budget = Number(values['per-run-usd']);
const totalBudget = values['max-total-usd'] === undefined ? undefined : Number(values['max-total-usd']);
const workers = Number(values.workers ?? 1);
const strategies = ['simple', 'complex', 'fast_classifier', 'advanced_classifier'];
const routedLanes = [['fast', 'fast_classifier'], ['advanced', 'advanced_classifier']];
if (values.lane && !strategies.includes(values.lane)) throw new Error('Choose a valid lane to replay.');
if (values.lane && values['require-release-ready']) throw new Error('Release validation requires all four lanes.');
const merge = values['merge-capture'];
const replayCaptures = values['replay-capture'] ?? [];
if ((merge && (values.lane || values['enable-model-calls'] || !replayCaptures.length)) || (!merge && replayCaptures.length)) {
  throw new Error('Supply --merge-capture with one or more --replay-capture lane=directory arguments in offline mode.');
}
const lanes = values.lane ? [values.lane] : strategies;
if (!values.config || !values.manifest || !values['eval-dir'] || !values['output-dir'] || !(budget > 0) || !Number.isFinite(budget)) {
  throw new Error('Supply --config, --manifest, --eval-dir, --output-dir and a positive --per-run-usd.');
}
if (totalBudget !== undefined && (!Number.isFinite(totalBudget) || totalBudget <= 0)) {
  throw new Error('Supply a positive --max-total-usd.');
}
if (!Number.isSafeInteger(workers) || workers < 1 || workers > 4) throw new Error('Set --workers to an integer from 1 to 4.');
if (values['require-release-ready'] && totalBudget === undefined) throw new Error('Release validation needs --max-total-usd.');
async function load(path, max = 8 * 1024 * 1024) {
  const entry = await stat(path);
  if (!entry.isFile() || entry.size > max) throw new Error(`Invalid evaluation JSON file at ${path}.`);
  return JSON.parse(await readFile(path, 'utf8'));
}
const location = resolve(values.manifest);
const manifest = await load(location);
const sourceConfig = await loadConfigFile(resolve(values.config));
for (const role of strategies) {
  const group = manifest.model_groups?.[role];
  if (typeof group !== 'string' || !Object.hasOwn(sourceConfig.llm.model_chain, group) || !sourceConfig.llm.model_chain[group].length) {
    throw new Error(`Set model_groups.${role} to a nonempty group in the evaluation configuration.`);
  }
}
if (!Array.isArray(manifest.fixtures) || !manifest.fixtures.length || manifest.fixtures.length > 1024) throw new Error('Provide 1–1024 fixed Git fixtures.');
const seen = new Set();
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
const gitOptions = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
const git = (repo, ...args) => execFileSync('git', [...gitOptions, '-C', repo, ...args], {encoding: 'utf8', windowsHide: true,
  timeout: 30_000, maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv});
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const testId = /^[a-z0-9][a-z0-9_-]{0,59}$/u;
const fixtures = [];
const comparableText = value => value.replaceAll('\r\n', '\n').trimEnd();
for (const fixed of manifest.fixtures) {
  if (!testId.test(fixed?.id ?? '') || seen.has(fixed.id)) throw new Error('Fixture IDs must be safe and unique.');
  seen.add(fixed.id);
}
const evalDir = resolve(values['eval-dir']);
const entries = (await readdir(evalDir)).filter(name => name.endsWith('.json')).sort();
if (entries.length !== seen.size || entries.some(name => !seen.has(name.slice(0, -5)))) {
  throw new Error('The manifest and evaluation directory must contain the same fixture IDs.');
}
const fixedById = new Map(manifest.fixtures.map(fixed => [fixed.id, fixed]));
for (const file of entries) {
  const fixed = fixedById.get(file.slice(0, -5));
  const fixture = await load(join(evalDir, file));
  if (!validateEvalExample(fixture).valid || fixture.id !== fixed.id || !fixture.routing) throw new Error(`Invalid routing fixture ${fixed.id}.`);
  const expected = {example: fixture, ...fixture.routing, sourceFingerprint: routingHoldoutFingerprint(fixture)};
  if (!expected.replayable) { fixtures.push({expected}); continue; }
  if (typeof fixed.repository !== 'string' || !oid.test(fixed.base) || !oid.test(fixed.head)) {
    throw new Error(`Fixture ${fixed.id} requires a local Git repository and two full commit IDs.`);
  }
  const repo = resolve(dirname(location), fixed.repository);
  if (git(repo, 'rev-parse', '--verify', `${fixed.base}^{commit}`).trim() !== fixed.base ||
    git(repo, 'rev-parse', '--verify', `${fixed.head}^{commit}`).trim() !== fixed.head) throw new Error(`Unavailable fixture revision for ${fixed.id}.`);
  const diff = git(repo, 'diff', '--abbrev=7', '--no-ext-diff', '--no-textconv', '--no-color', `${fixed.base}..${fixed.head}`, '--');
  if (comparableText(diff) !== comparableText(fixture.diff)) throw new Error(`Recorded patch differs from the fixed Git source for ${fixed.id}.`);
  const paths = git(repo, 'diff', '--name-only', '-z', `${fixed.base}..${fixed.head}`, '--').split('\0').filter(Boolean).sort();
  if (JSON.stringify(paths) !== JSON.stringify([...fixture.changedFiles].sort())) throw new Error(`Changed paths differ from the fixture for ${fixed.id}.`);
  fixtures.push({expected, repo, base: fixed.base, head: fixed.head, workspaceId: `holdout-${fixed.id}`});
}
const replayable = fixtures.filter(fixture => fixture.repo);
const plannedRuns = replayable.length * lanes.length;
const configuredTotalRunBudgetUsd = plannedRuns * budget;
if (totalBudget !== undefined && configuredTotalRunBudgetUsd - totalBudget > Number.EPSILON * Math.max(1, totalBudget)) {
  throw new Error('The planned runs exceed --max-total-usd.');
}
if (values['require-release-ready']) {
  const independent = new Map(replayable.map(item => [`${item.base}:${item.head}`, item.expected]));
  const unique = Array.from(independent.values());
  const simple = unique.filter(item => item.requiredTier === 'simple').length;
  const complex = unique.length - simple;
  if (unique.length !== fixtures.length || unique.length < 100 || simple < 30 || complex < 30 ||
    unique.some(item => item.example.expectedProblems === undefined) ||
    !unique.some(item => item.example.expectedProblems.some(problem => problem.severity === 'high' || problem.severity === 'critical'))) {
    throw new Error('Release validation needs unique replayable cases, at least 100 total and 30 per tier, verified expectations and at least one critical finding.');
  }
}
if (!values['enable-model-calls'] && !merge) {
  console.log(JSON.stringify({valid: true, fixtures: fixtures.length, replayable: replayable.length,
    plannedRuns, configuredTotalRunBudgetUsd}));
  process.exit(0);
}
const output = resolve(values['output-dir']);
await mkdir(output, {recursive: true});
const scratch = await mkdtemp(join(output, 'capture-'));
if (merge) {
  const ready = await mergeCaptures();
  await new Promise(done => process.stdout.write(`${JSON.stringify({captureDirectory: scratch, fixtures: fixtures.length, ready})}\n`, done));
  process.exit(ready ? 0 : 1);
}

const workspaces = join(scratch, 'workspaces');
for (const fixture of replayable) {
  const clone = join(workspaces, fixture.workspaceId, 'source', 'eval_fixture');
  await mkdir(dirname(clone), {recursive: true});
  const format = fixture.head.length === 64 ? 'sha256' : 'sha1';
  execFileSync('git', [...gitOptions, 'init', '-q', `--object-format=${format}`, clone], {windowsHide: true, timeout: 30_000, env: gitEnv});
  if (gitOptions.length) git(clone, 'config', 'core.longpaths', 'true');
  const packPath = join(clone, '.git', 'holdout.pack');
  const writePack = await open(packPath, 'wx');
  try {
    execFileSync('git', [...gitOptions, '-C', fixture.repo, 'pack-objects', '--quiet', '--revs', '--stdout'], {
      input: `${fixture.base}\n${fixture.head}\n`, stdio: ['pipe', writePack.fd, 'pipe'], windowsHide: true, timeout: 120_000, env: gitEnv,
    });
  } finally { await writePack.close(); }
  const readPack = await open(packPath, 'r');
  try {
    execFileSync('git', [...gitOptions, '-C', clone, 'index-pack', '--stdin'], {
      stdio: [readPack.fd, 'pipe', 'pipe'], windowsHide: true, timeout: 120_000, env: gitEnv,
    });
  } finally { await readPack.close(); }
  await unlink(packPath);
  git(clone, 'update-ref', 'refs/heads/holdout-base', fixture.base);
  git(clone, 'update-ref', 'refs/heads/holdout-head', fixture.head);
}
const baseSystemPrompt = await loadSystemPromptTemplate(resolve('prompts/system/code-reviewer.system.md'));
const rubricVersion = `pi-routing-${ROUTING_ASSESSMENT_VERSION}-finding-match-v2`;
const outcomes = new Map(fixtures.map(({expected}) => [expected.example.id, {}]));
const namespace = 'routing-holdout';
for (const lane of lanes) {
  const routed = lane.endsWith('_classifier');
  const modelChain = manifest.model_groups[lane === 'simple' ? 'simple' : 'complex'];
  const contextDir = join(scratch, lane);
  await mkdir(contextDir);
  const storePath = join(contextDir, 'store.sqlite');
  const config = appConfigSchema.parse({
    agent: {default: 'builtin', sandbox: sourceConfig.agent.sandbox, timeout_seconds: sourceConfig.agent.timeout_seconds},
    llm: {...sourceConfig.llm, default_model_chain: modelChain, budget: {...sourceConfig.llm.budget, per_run_usd: budget},
      model_catalog: {...sourceConfig.llm.model_catalog, enabled: true, offline: true}},
    review: {skip_lgtm: false, log_thinking: false, routing: routed ? {enabled: true,
      classifier_model_chain: manifest.model_groups[lane], simple_model_chain: manifest.model_groups.simple,
      complex_model_chain: manifest.model_groups.complex} : {enabled: false}},
    storage: {database: {kind: 'sqlite', sqlite: {path: storePath}}},
    config_sources: {database: {enabled: false, namespace}},
    workspaces: {root: workspaces}, search: {tgrep: {enabled: false}},
  });
  const app = await bootstrapServerApp({config, baseSystemPrompt, baseDir: contextDir});
  try {
    const orchestration = app.reviewOrchestration;
    if (!orchestration || app.store?.kind !== 'sqlite') throw new Error('The holdout requires local SQLite and the built-in worker.');
    const lookup = app.store.sqlite.prepare('SELECT decision_json FROM review_route_decisions WHERE namespace = ? AND run_id = ?');
    const ledger = createReviewModelRequestStore(app.store, namespace);
    async function runFixture(fixture) {
      const id = fixture.expected.example.id;
      const caseOutcome = outcomes.get(id);
      const runId = randomUUID();
      const start = performance.now();
      let assessed;
      let failure;
      const reviewEvent = createReviewEvent({triggerName: 'holdout', provider: 'gitea', workspaceId: fixture.workspaceId,
        targetKind: 'manual', repoRef: 'eval/fixture', baseSha: fixture.base, headSha: fixture.head,
        reason: 'fixed held-out fixture', author: {}, changedFiles: fixture.expected.example.changedFiles});
      try {
        const review = {...orchestration};
        delete review.liveRuns;
        delete review.postRunCallback;
        delete review.onExecutionStart;
        const result = await runReviewOrchestration({reviewEvent, provider: 'gitea', eventName: 'holdout', payload: null, runId}, {
          ...review, dryRun: true, allowDirectFallback: false,
          ...(lane === 'complex' ? { async selectReviewRoute(input) {
            const evidence = buildReviewClassificationInput(input.changedPaths, input.diff);
            if (!evidence) return;
            return {modelOptions: {model: review.model, llm: review.llm}, selection: {classification: {tier: 'complex', reason: 'host_guard'},
              chain: modelChain, recovered: false, inlineAssessment: {validate: createRoutingAssessmentEvidence(input.diff,
                classifierAssessmentEvidence(evidence.content)), async record(label) {
                  if (label.state === 'decisive') assessed = label.requiredTier;
                  else console.warn(JSON.stringify({fixture: id, lane, assessmentState: label.state, assessmentReason: label.reason}));
                } }}};
          } } : {}),
        });
        const validSkip = result.status === 'skipped' && ['lgtm', 'no_reviewable_code'].includes(result.outputState.skipReason);
        if (!result.agentResult || (result.status !== 'dry_run' && !validSkip) || result.headSha !== fixture.head || result.dispatchCount !== 0) {
          const reasonCode = /^(lgtm|no_reviewable_code)\b/u.exec(result.outputState.skipReason ?? '')?.[1];
          failure = {status: result.status, agentCompleted: result.agentResult !== undefined,
            revisionMatched: result.headSha === fixture.head, dispatchCount: result.dispatchCount,
            skipReasonCode: reasonCode, skipReasonHasDetail: reasonCode !== undefined && reasonCode !== result.outputState.skipReason};
          throw new Error('The held-out review did not settle through the built-in worker at the admitted head.');
        }
        caseOutcome[lane] = {assessed, review: {modelIdentity: `${result.model.providerId}/${result.model.modelId}`, status: 'completed',
          problems: result.outputState.problems.map(({file, line, severity, category, message}) => ({file, line, severity, category, message}))}};
      } catch (error) {
        const origin = error instanceof Error && typeof error.stack === 'string'
          ? error.stack.split('\n').slice(1).map(frame =>
            /[\\/]packages[\\/]([a-z-]+[\\/](?:dist|scripts|src)[\\/][\w./\\-]+:\d+:\d+)/u.exec(frame)?.[1]).find(Boolean)
          : undefined;
        console.warn(JSON.stringify({fixture: id, lane, errorType: error?.name ?? 'Error', origin, ...failure}));
        caseOutcome[lane] = {review: {modelIdentity: modelChain, status: 'failed', problems: []}};
      }
      const decision = routed ? lookup.get(namespace, runId) : undefined;
      if (decision?.decision_json) caseOutcome[lane].assigned = JSON.parse(decision.decision_json).classification.tier;
      const review = caseOutcome[lane].review;
      review.durationMs = Math.round(performance.now() - start);
      const receipts = (await ledger.readRun({workspaceId: fixture.workspaceId, runId})).map(row => row.receipt);
      if (!receipts.some(receipt => receipt === null)) {
        const sent = receipts.filter(receipt => receipt.state !== 'not_sent');
        review.requests = sent.length;
        if (sent.every(receipt => receipt.pricing === 'catalog' && receipt.estimatedCostUsd !== undefined)) {
          review.costUsd = sent.reduce((sum, receipt) => sum + receipt.estimatedCostUsd, 0);
        }
      }
      await appendFile(join(scratch, 'progress.jsonl'), JSON.stringify({lane, fixture: id, runId,
        status: review.status, durationMs: review.durationMs, requests: review.requests, costUsd: review.costUsd}) + '\n');
    }
    let index = 0;
    let stopped = false;
    const completed = await Promise.allSettled(Array.from({length: Math.min(workers, replayable.length)}, async () => {
      while (!stopped && index < replayable.length) {
        const fixture = replayable[index++];
        try { await runFixture(fixture); }
        catch (error) { stopped = true; throw error; }
      }
    }));
    const failed = completed.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  } finally { await closeServerApp(app); }
}

const gates = [];
for (const [prefix, lane] of routedLanes) {
  const results = fixtures.map(({expected}) => {
    const row = outcomes.get(expected.example.id);
    return {exampleId: expected.example.id, sourceFingerprint: expected.sourceFingerprint,
      assigned: row[lane]?.assigned, assessed: row.complex?.assessed,
      reviews: {simple: row.simple?.review, complex: row.complex?.review, routed: row[lane]?.review}};
  });
  gates.push(await saveReport(prefix, {rubricVersion, results}));
}
const failedReviews = Array.from(outcomes.values()).flatMap(row => Object.values(row)).filter(entry => entry.review.status === 'failed').length;
console.log(JSON.stringify({captureDirectory: scratch, fixtures: fixtures.length, failedReviews}));
if (failedReviews || (values['require-release-ready'] && gates.some(ready => !ready))) process.exitCode = 1;

function offlineGate(report, captures) {
  const eligible = report.cases.filter(item => item.replayable);
  const comparable = eligible.filter(item => item.outcome === 'compared' && item.reviews.every(review => review.valid));
  const byId = new Map(replayable.map(item => [item.expected.example.id, `${item.base}:${item.head}`]));
  const independent = new Map(comparable.map(item => [byId.get(item.id), item]));
  const unique = Array.from(independent.values());
  const simple = unique.filter(item => item.actual === 'simple').length;
  const complex = unique.filter(item => item.actual === 'complex').length;
  const critical = comparable.reduce((sum, item) => sum + item.critical, 0);
  const criticalFound = comparable.reduce((sum, item) => sum + item.reviews.find(review => review.policy === 'routed').matchedCritical, 0);
  const missed = unique.filter(item => item.actual === 'complex' && item.assigned === 'simple').length;
  const missedComplexRate = complex > 0 ? missed / complex : null;
  const eligibleIds = new Set(eligible.map(item => item.id));
  const accounted = captures.results.filter(item => {
    const reviews = Object.values(item.reviews);
    return eligibleIds.has(item.exampleId) && reviews.length === 3 && reviews.every(review =>
      review.requests > 0);
  });
  const priced = accounted.filter(item => Object.values(item.reviews).every(review => review.costUsd !== undefined));
  const comparableIds = new Set(comparable.map(item => item.id));
  const timed = captures.results.filter(item => comparableIds.has(item.exampleId) &&
    Object.values(item.reviews).every(review => review.durationMs !== undefined));
  const checks = { minimumIndependentCases: unique.length >= 100, minimumCasesPerTier: simple >= 30 && complex >= 30,
    completeComparisons: comparable.length === eligible.length,
    completeAssignments: eligible.every(item => item.assigned === 'simple' || item.assigned === 'complex'),
    completeRequestAccounting: accounted.length === eligible.length,
    completeLatencyEvidence: timed.length === eligible.length,
    complexMissRate: missedComplexRate === null ? null : missedComplexRate <= 0.05 };
  return { ready: Object.values(checks).every(passed => passed === true), checks,
    observed: { eligibleCases: eligible.length, comparableCases: comparable.length, pricedCases: priced.length, timedCases: timed.length,
      independentCases: unique.length, simple, complex, critical, criticalFound, missedComplexRate } };
}

async function saveReport(prefix, input) {
  const captures = parseRoutingHoldoutCaptures(JSON.parse(JSON.stringify(input)));
  const report = compareRoutingHoldout({...captures, fixtures: fixtures.map(fixture => fixture.expected), matchesProblem: problemMatchesExpected});
  await writeFile(join(scratch, `${prefix}-captures.json`), `${JSON.stringify(captures, null, 2)}\n`, {flag: 'wx'});
  await writeFile(join(scratch, `${prefix}-report.json`), `${JSON.stringify(report, null, 2)}\n`, {flag: 'wx'});
  const gate = offlineGate(report, captures);
  await writeFile(join(scratch, `${prefix}-offline-gate.json`), `${JSON.stringify(gate, null, 2)}\n`, {flag: 'wx'});
  return gate.ready;
}

async function mergeCaptures() {
  const sourceDirectory = resolve(merge);
  const sources = new Map();
  for (const [prefix] of routedLanes) {
    const capture = parseRoutingHoldoutCaptures(await load(join(sourceDirectory, `${prefix}-captures.json`)));
    if (capture.results.length !== fixtures.length || capture.results.some(row => Object.keys(row.reviews).length !== 3)) {
      throw new Error('The original capture must have a result for every fixture in all four lanes.');
    }
    sources.set(prefix, capture);
  }
  const replays = [];
  for (const entry of replayCaptures) {
    const separator = entry.indexOf('=');
    const lane = entry.slice(0, separator);
    const directory = entry.slice(separator + 1);
    if (separator < 1 || !strategies.includes(lane) || !directory) throw new Error('Use --replay-capture lane=directory.');
    const replayDirectory = resolve(directory);
    if (replayDirectory === sourceDirectory) throw new Error('Replays must use a separate capture directory.');
    const policy = lane.endsWith('_classifier') ? 'routed' : lane;
    for (const [prefix, routedLane] of routedLanes) {
      if (policy === 'routed' && lane !== routedLane) continue;
      const source = sources.get(prefix);
      const replay = parseRoutingHoldoutCaptures(await load(join(replayDirectory, `${prefix}-captures.json`)));
      if (replay.rubricVersion !== source.rubricVersion) throw new Error('Replay rubric differs from the original capture.');
      const originalById = new Map(source.results.map(row => [row.exampleId, row]));
      for (const row of replay.results) {
        const original = originalById.get(row.exampleId);
        const previous = original?.reviews[policy];
        const next = row.reviews[policy];
        if (row.sourceFingerprint !== original?.sourceFingerprint || previous?.status !== 'failed' ||
            Object.keys(row.reviews).length !== 1 || next?.status !== 'completed' ||
            (policy === 'routed' && !row.assigned)) {
          throw new Error(`Replay does not match a failed result in ${lane} for ${row.exampleId}.`);
        }
        const sum = key => previous[key] === undefined || next[key] === undefined ? undefined : previous[key] + next[key];
        original.reviews[policy] = {...next, requests: sum('requests'), costUsd: sum('costUsd'), durationMs: sum('durationMs')};
        if (policy === 'routed') original.assigned ??= row.assigned;
        if (policy === 'complex') original.assessed = row.assessed;
        replays.push({report: prefix, lane, exampleId: row.exampleId, replayDirectory, previous, next,
          ...(policy === 'routed' ? {firstAssignment: original.assigned, replayAssignment: row.assigned} : {})});
      }
    }
  }
  const gates = [];
  for (const [prefix, capture] of sources) gates.push(await saveReport(prefix, capture));
  await writeFile(join(scratch, 'replays.json'), `${JSON.stringify({sourceDirectory, replays}, null, 2)}\n`, {flag: 'wx'});
  return gates.every(Boolean);
}
