import assert from 'node:assert/strict';
import {test} from 'node:test';
import {selectProvider} from '../tools/provider-selector.mjs';

const now = 1_796_138_000_000;
const task = {taskClass: 'bounded_editorial_variants', provenance: 'public_source', completeSource: true,
  sourceSha256: 'a'.repeat(64), acceptanceSha256: 'b'.repeat(64)};

function route(provider = 'cloudflare', assistedRecurringCredits = 0.5) {
  const model = provider === 'cloudflare' ? '@cf/openai/gpt-oss-120b' : 'openai/gpt-oss-20b';
  return {provider, model, ready: true, verifiedFree: true, paidFallback: false,
    quota: {available: true, observedAt: now - 2_000, validUntil: now + 60_000},
    evidence: Array.from({length: 5}, (_, i) => ({caseId: `copy-${i}`, taskClass: task.taskClass, provider, model,
      complete: true, baselineQualified: true, finalQualified: true, firstPassPassed: true,
      baselineRecurringCredits: 1, assistedRecurringCredits, incurringCashUsd: 0}))};
}

test('matched saved output and local rules outrank inference', () => {
  const artifact = {sourceSha256: task.sourceSha256, acceptanceSha256: task.acceptanceSha256,
    resultSha256: 'c'.repeat(64), qualityPassed: true};
  assert.equal(selectProvider({task, providers: [route()], rules: artifact}, now).path, 'rules');
  assert.equal(selectProvider({task, providers: [route()], rules: artifact, saved: artifact}, now).path, 'reuse');
  assert.equal(selectProvider({task, providers: [], saved: {...artifact, acceptanceSha256: 'd'.repeat(64)}}, now).path, 'native');
});

test('rank qualified providers by matched workflow cost and keep dispatch outside the decision', () => {
  const decision = selectProvider({task, providers: [route('groq', 0.65), route()]}, now);
  assert.equal(decision.path, 'free-provider');
  assert.equal(decision.provider, 'cloudflare');
  assert.equal(decision.exactApprovalRequired, true);
  assert.equal(decision.dispatchAuthorized, false);
  assert.deepEqual(decision.candidates.map(row => row.caseCount), [5, 5]);
});

test('include wasted draft and native fallback in the forecast', () => {
  const cloudy = route('cloudflare', 0.7);
  Object.assign(cloudy.evidence[0], {firstPassPassed: false, finalQualified: false});
  const decision = selectProvider({task, providers: [cloudy]}, now);
  assert.equal(decision.path, 'native');
  assert.equal(decision.candidates[0].reason, 'recurring_savings_below_floor');
  assert.equal(decision.candidates[0].firstPass, 0.8);
  assert.ok(Math.abs(decision.candidates[0].projectedSavings - 0.1) < 1e-12);
});

test('reject unavailable, stale, costly, mismatched or sparse evidence', () => {
  for (const invalidate of [
    row => {row.paidFallback = true;},
    row => {row.quota.observedAt = now - 301_000;},
    row => {row.quota.available = false;},
    row => {row.evidence[0].incurringCashUsd = null;},
    row => {row.evidence[0].complete = false;},
    row => {row.evidence[0].model = 'different';},
    row => {row.evidence[1].caseId = row.evidence[0].caseId;},
    row => {row.evidence.pop();},
  ]) {
    const provider = route();
    invalidate(provider);
    assert.equal(selectProvider({task, providers: [provider]}, now).path, 'native');
  }
});

test('private or incomplete input and unqualified task classes remain native', () => {
  for (const field of [{provenance: 'private'}, {completeSource: false}, {taskClass: 'code_patch'}]) {
    assert.equal(selectProvider({task: {...task, ...field}, providers: [route()]}, now).path, 'native');
  }
});

test('pending, uncertain and failed original attempts never lead to another automatic provider call', () => {
  for (const previousAttempt of ['pending', 'uncertain', 'passed']) {
    assert.equal(selectProvider({task, providers: [route()], previousAttempt}, now).path, 'recover');
  }
  const failure = selectProvider({task, providers: [route()], previousAttempt: 'quality_failed'}, now);
  assert.equal(failure.path, 'native');
  assert.equal(failure.fallbackApprovalRequired, true);
  assert.equal(failure.dispatchAuthorized, false);
});
