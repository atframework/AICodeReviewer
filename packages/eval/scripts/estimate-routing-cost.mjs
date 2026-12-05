import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { estimateCost } from '../../llm/dist/index.js';

const { values } = parseArgs({ options: { capture: { type: 'string' }, 'provider-map': { type: 'string' }, lane: { type: 'string' } } });
if (!values.capture || !values['provider-map']) throw new Error('Supply --capture and --provider-map.');
const providerMap = JSON.parse(readFileSync(resolve(values['provider-map']), 'utf8'));
const snapshot = readFileSync(new URL('../../llm/assets/model-catalog/models-dev.json', import.meta.url));
const catalog = JSON.parse(snapshot);
const SQLite = createRequire(new URL('../../store/package.json', import.meta.url))('better-sqlite3');
const rates = new Map();
const lanes = ['simple', 'complex', 'fast_classifier', 'advanced_classifier'];
if (values.lane && !lanes.includes(values.lane)) throw new Error('Choose a valid lane to estimate.');
const reports = {};
const valid = value => Number.isFinite(value) && value >= 0;

for (const lane of values.lane ? [values.lane] : lanes) {
  const db = new SQLite(join(resolve(values.capture), lane, 'store.sqlite'), { readonly: true, fileMustExist: true });
  try {
    const totals = { requests: 0, withEstimate: 0, knownUsd: 0, estimatedUsd: null };
    const rows = db.prepare('SELECT provider_id, model_id, receipt_json FROM review_model_requests').iterate();
    for (const row of rows) {
      const receipt = JSON.parse(row.receipt_json);
      if (receipt?.state === 'not_sent') continue;
      totals.requests++;
      const source = providerMap[row.provider_id];
      const published = catalog[source]?.models?.[row.model_id]?.cost;
      const usage = receipt?.usage;
      if (!valid(published?.input) || !valid(published?.output) || !valid(usage?.promptTokens) || !valid(usage?.completionTokens)) continue;
      const pricing = { costInputPerMTok: published.input, costOutputPerMTok: published.output,
        costCacheReadPerMTok: published.cache_read, costCacheWritePerMTok: published.cache_write };
      rates.set(`${source}/${row.model_id}`, { ...pricing, source: catalog[source].doc });
      totals.knownUsd += estimateCost(usage, pricing);
      totals.withEstimate++;
    }
    if (totals.requests > 0 && totals.withEstimate === totals.requests) totals.estimatedUsd = totals.knownUsd;
    reports[lane] = totals;
  } finally { db.close(); }
}

console.log(JSON.stringify({ catalogSha256: createHash('sha256').update(snapshot).digest('hex'),
  currency: 'USD', ratesPerMillionTokens: Object.fromEntries(rates), lanes: reports }, null, 2));
