import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// Routing is advisory. Owner approval, request identity and invocation state
// remain the authority of the existing workspace transport.
const supported = new Set(['groq', 'cloudflare']);
const textClasses = new Set(['bounded_copy_edit', 'bounded_editorial_variants']);
const safeInputs = new Set(['public_source', 'synthetic']);
const minimumCases = 5;
const minimumFirstPass = 0.8;
const minimumSavings = 0.15;
const maxQuotaAgeMs = 5 * 60 * 1000;
const credits = value => Number.isFinite(value) && value >= 0;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function verifiedArtifact(artifact, task) {
  return artifact?.qualityPassed === true && hash(artifact.resultSha256) &&
    artifact.sourceSha256 === task.sourceSha256 && artifact.acceptanceSha256 === task.acceptanceSha256;
}

function evaluate(provider, task, now) {
  const view = {provider: provider.provider, model: provider.model};
  const reject = reason => ({...view, eligible: false, reason});
  if (!supported.has(provider.provider) || typeof provider.model !== 'string' || !provider.model.trim()) {
    return reject('adapter_not_enrolled_for_selector');
  }
  if (provider.ready !== true || provider.verifiedFree !== true || provider.paidFallback !== false) {
    return reject('free_execution_unverified');
  }
  const quota = provider.quota;
  if (!quota || quota.available !== true || !Number.isSafeInteger(quota.observedAt) ||
      quota.observedAt > now || now - quota.observedAt > maxQuotaAgeMs ||
      !Number.isSafeInteger(quota.validUntil) || quota.validUntil <= now) {
    return reject('quota_unavailable_or_stale');
  }
  const scope = provider.evidence;
  if (!Array.isArray(scope) || scope.length > 20) return reject('invalid_evidence_window');
  const sample = scope.filter(row => row?.taskClass === task.taskClass);
  if (sample.length < minimumCases) return reject('too_few_matched_cases');
  if (new Set(sample.map(row => row.caseId)).size !== sample.length || sample.some(row =>
    !id(row.caseId) || row.provider !== provider.provider || row.model !== provider.model ||
    row.baselineQualified !== true || row.complete !== true || row.incurringCashUsd !== 0 ||
    typeof row.firstPassPassed !== 'boolean' || typeof row.finalQualified !== 'boolean' ||
    (row.firstPassPassed && !row.finalQualified) || !credits(row.baselineRecurringCredits) ||
    row.baselineRecurringCredits === 0 || !credits(row.assistedRecurringCredits))) {
    return reject('incomparable_or_incomplete_evidence');
  }
  const firstPass = sample.filter(row => row.firstPassPassed).length / sample.length;
  const totals = sample.reduce((sum, row) => ({
    native: sum.native + row.baselineRecurringCredits,
    // Keep the cost of a failed attempt. Add the matched native work as a
    // conservative fallback scenario, never as fabricated observed usage.
    assisted: sum.assisted + row.assistedRecurringCredits +
      (row.finalQualified ? 0 : row.baselineRecurringCredits),
  }), {native: 0, assisted: 0});
  const projectedSavings = 1 - totals.assisted / totals.native;
  const scored = {...view, caseCount: sample.length, firstPass, projectedSavings,
    failedCases: sample.filter(row => !row.finalQualified).length};
  if (firstPass < minimumFirstPass) return {...scored, eligible: false, reason: 'first_pass_below_floor'};
  if (!Number.isFinite(projectedSavings) || projectedSavings < minimumSavings) {
    return {...scored, eligible: false, reason: 'recurring_savings_below_floor'};
  }
  return {...scored, eligible: true, reason: 'matched_quality_and_cost_evidence'};
}

export function selectProvider(input, now = Date.now()) {
  const task = input?.task;
  if (!task || !hash(task.sourceSha256) || !hash(task.acceptanceSha256) ||
      !Number.isSafeInteger(now) || !Array.isArray(input.providers) || input.providers.length > 8) {
    throw new Error('invalid_selector_input');
  }
  const decision = (path, reason, candidates = [], extra = {}) => ({
    v: 1, path, reason, candidates, sourceSha256: task.sourceSha256,
    acceptanceSha256: task.acceptanceSha256, taskClass: task.taskClass,
    dispatchAuthorized: false, ...extra,
  });
  switch (input.previousAttempt ?? 'none') {
    case 'uncertain':
    case 'pending': return decision('recover', 'resolve_original_attempt');
    case 'passed': return decision('recover', 'retrieve_qualified_original_answer');
    case 'quality_failed': return decision('native', 'free_attempt_failed_review', [], {fallbackApprovalRequired: true});
    case 'none': break;
    default: throw new Error('invalid_previous_attempt_state');
  }
  if (verifiedArtifact(input.saved, task)) return decision('reuse', 'verified_matching_result');
  if (verifiedArtifact(input.rules, task)) return decision('rules', 'verified_deterministic_result');
  if (!textClasses.has(task.taskClass) || !safeInputs.has(task.provenance) || task.completeSource !== true) {
    return decision('native', 'scope_needs_native');
  }
  const candidates = input.providers.map(row => evaluate(row ?? {}, task, now));
  const ranked = candidates.filter(row => row.eligible).sort((a, b) =>
    b.projectedSavings - a.projectedSavings || b.firstPass - a.firstPass ||
    a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  const chosen = ranked[0];
  return chosen ? decision('free-provider', chosen.reason, candidates, {
    provider: chosen.provider, model: chosen.model, exactApprovalRequired: true,
  }) : decision('native', 'no_qualified_free_path', candidates);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node tools/provider-selector.mjs reviewed-input.json');
    const bytes = await readFile(process.argv[2]);
    if (bytes.length > 128 * 1024) throw new Error('selector_input_too_large');
    console.log(JSON.stringify(selectProvider(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
