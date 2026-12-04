import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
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
  'output-dir': {type: 'string'}, 'per-run-usd': {type: 'string'}, 'enable-model-calls': {type: 'boolean'}}});
const budget = Number(values['per-run-usd']);
if (!values.config || !values.manifest || !values['eval-dir'] || !values['output-dir'] || !(budget > 0) || !Number.isFinite(budget)) {
  throw new Error('Supply --config, --manifest, --eval-dir, --output-dir and a positive --per-run-usd.');
}
async function load(path, max = 8 * 1024 * 1024) {
  const entry = await stat(path);
  if (!entry.isFile() || entry.size > max) throw new Error(`Invalid evaluation JSON file at ${path}.`);
  return JSON.parse(await readFile(path, 'utf8'));
}
const location = resolve(values.manifest);
const manifest = await load(location);
const roles = ['simple', 'complex', 'fast_classifier', 'advanced_classifier'];
const sourceConfig = await loadConfigFile(resolve(values.config));
for (const role of roles) {
  const group = manifest.model_groups?.[role];
  if (typeof group !== 'string' || !Object.hasOwn(sourceConfig.llm.model_chain, group) || !sourceConfig.llm.model_chain[group].length) {
    throw new Error(`Set model_groups.${role} to a nonempty group in the evaluation configuration.`);
  }
}
if (!Array.isArray(manifest.fixtures) || !manifest.fixtures.length || manifest.fixtures.length > 1024) throw new Error('Provide 1–1024 fixed Git fixtures.');
const seen = new Set();
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8', windowsHide: true,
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
  const diff = git(repo, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', `${fixed.base}..${fixed.head}`, '--');
  if (comparableText(diff) !== comparableText(fixture.diff)) throw new Error(`Recorded patch differs from the fixed Git source for ${fixed.id}.`);
  const paths = git(repo, 'diff', '--name-only', '-z', `${fixed.base}..${fixed.head}`, '--').split('\0').filter(Boolean).sort();
  if (JSON.stringify(paths) !== JSON.stringify([...fixture.changedFiles].sort())) throw new Error(`Changed paths differ from the fixture for ${fixed.id}.`);
  fixtures.push({expected, repo, base: fixed.base, head: fixed.head, workspaceId: `holdout-${fixed.id}`});
}
const replayable = fixtures.filter(fixture => fixture.repo);
if (!values['enable-model-calls']) {
  console.log(JSON.stringify({valid: true, fixtures: fixtures.length, replayable: replayable.length,
    plannedRuns: replayable.length * 4, configuredTotalRunBudgetUsd: replayable.length * 4 * budget}));
  process.exit(0);
}
const output = resolve(values['output-dir']);
await mkdir(output, {recursive: true});
const scratch = await mkdtemp(join(output, 'capture-'));
const workspaces = join(scratch, 'workspaces');
for (const fixture of replayable) {
  const clone = join(workspaces, fixture.workspaceId, 'source', 'eval_fixture');
  await mkdir(dirname(clone), {recursive: true});
  const format = fixture.head.length === 64 ? 'sha256' : 'sha1';
  execFileSync('git', ['init', '-q', `--object-format=${format}`, clone], {windowsHide: true, timeout: 30_000, env: gitEnv});
  execFileSync('git', ['-C', fixture.repo, 'pack-objects', '--quiet', '--revs', join(clone, '.git/objects/pack/pack')], {
    input: `${fixture.base}\n${fixture.head}\n`, windowsHide: true, timeout: 120_000, env: gitEnv,
  });
  git(clone, 'update-ref', 'refs/heads/holdout-base', fixture.base);
  git(clone, 'update-ref', 'refs/heads/holdout-head', fixture.head);
}
const baseSystemPrompt = await loadSystemPromptTemplate(resolve('prompts/system/code-reviewer.system.md'));
const rubricVersion = `pi-routing-${ROUTING_ASSESSMENT_VERSION}`;
const lanes = ['simple', 'complex', 'fast_classifier', 'advanced_classifier'];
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
    for (const fixture of replayable) {
      const id = fixture.expected.example.id;
      const caseOutcome = outcomes.get(id);
      const runId = randomUUID();
      const start = performance.now();
      let assessed;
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
                classifierAssessmentEvidence(evidence.content)), async record(label) { if (label.state === 'decisive') assessed = label.requiredTier; } }}};
          } } : {}),
        });
        const validSkip = result.status === 'skipped' && ['lgtm', 'no_reviewable_code'].includes(result.outputState.skipReason);
        if (!result.agentResult || (result.status !== 'dry_run' && !validSkip) || result.headSha !== fixture.head || result.dispatchCount !== 0) {
          throw new Error('The held-out review did not settle through the built-in worker at the admitted head.');
        }
        const decision = routed ? lookup.get(namespace, runId) : undefined;
        const assigned = decision?.decision_json ? JSON.parse(decision.decision_json).classification.tier : undefined;
        caseOutcome[lane] = {assigned, assessed, review: {modelIdentity: `${result.model.providerId}/${result.model.modelId}`, status: 'completed',
          problems: result.outputState.problems.map(({file, line, severity, category, message}) => ({file, line, severity, category, message}))}};
      } catch (error) {
        console.warn(JSON.stringify({fixture: id, lane, errorType: error?.name ?? 'Error'}));
        caseOutcome[lane] = {review: {modelIdentity: modelChain, status: 'failed', problems: []}};
      }
      const review = caseOutcome[lane].review;
      review.durationMs = Math.round(performance.now() - start);
      const receipts = (await ledger.readRun({workspaceId: fixture.workspaceId, runId})).map(row => row.receipt);
      if (receipts.some(receipt => receipt === null)) continue;
      const sent = receipts.filter(receipt => receipt.state !== 'not_sent');
      review.requests = sent.length;
      if (sent.every(receipt => receipt.pricing === 'catalog' && receipt.estimatedCostUsd !== undefined)) {
        review.costUsd = sent.reduce((sum, receipt) => sum + receipt.estimatedCostUsd, 0);
      }
    }
  } finally { await closeServerApp(app); }
}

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
  const priced = captures.results.filter(item => {
    const reviews = Object.values(item.reviews);
    return eligibleIds.has(item.exampleId) && reviews.length === 3 && reviews.every(review =>
      review.requests > 0 && review.costUsd !== undefined && review.costUsd <= budget);
  });
  const checks = { minimumIndependentCases: unique.length >= 100, minimumCasesPerTier: simple >= 30 && complex >= 30,
    completeComparisons: comparable.length === eligible.length,
    completeAssignments: eligible.every(item => item.assigned === 'simple' || item.assigned === 'complex'),
    reconciledWithinBudget: priced.length === eligible.length,
    criticalRecall: critical > 0 ? criticalFound === critical : null,
    complexMissRate: missedComplexRate === null ? null : missedComplexRate <= 0.05 };
  return { ready: Object.values(checks).every(passed => passed === true), checks,
    observed: { eligibleCases: eligible.length, comparableCases: comparable.length, pricedCases: priced.length,
      independentCases: unique.length, simple, complex, critical, criticalFound, missedComplexRate } };
}

for (const [prefix, lane] of [['fast', 'fast_classifier'], ['advanced', 'advanced_classifier']]) {
  const results = fixtures.map(({expected}) => {
    const row = outcomes.get(expected.example.id);
    return {exampleId: expected.example.id, sourceFingerprint: expected.sourceFingerprint,
      assigned: row[lane]?.assigned, assessed: row.complex?.assessed,
      reviews: {simple: row.simple?.review, complex: row.complex?.review, routed: row[lane]?.review}};
  });
  const captures = parseRoutingHoldoutCaptures(JSON.parse(JSON.stringify({rubricVersion, results})));
  const report = compareRoutingHoldout({...captures, fixtures: fixtures.map(fixture => fixture.expected), matchesProblem: problemMatchesExpected});
  await writeFile(join(scratch, `${prefix}-captures.json`), `${JSON.stringify(captures, null, 2)}\n`, {flag: 'wx'});
  await writeFile(join(scratch, `${prefix}-report.json`), `${JSON.stringify(report, null, 2)}\n`, {flag: 'wx'});
  await writeFile(join(scratch, `${prefix}-offline-gate.json`), `${JSON.stringify(offlineGate(report, captures), null, 2)}\n`, {flag: 'wx'});
}
const failedReviews = Array.from(outcomes.values()).flatMap(row => Object.values(row)).filter(entry => entry.review.status === 'failed').length;
console.log(JSON.stringify({captureDirectory: scratch, fixtures: fixtures.length, failedReviews}));
if (failedReviews) process.exitCode = 1;
