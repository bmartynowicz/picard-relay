# Provider selection pilot

The selector recommends a route before preparing a provider request. It produces
one JSON decision bound to the source and acceptance hashes, with the reason and
the evidence for each candidate. It makes no network calls and grants no dispatch
authority. The existing approval and invocation workflow remains the execution
boundary.

## Run the selector

```sh
node tools/provider-selector.mjs reviewed-input.json
```

Use task metadata from a reviewed, frozen job, current provider quota and
enrollment evidence, and complete matched-comparison receipts. The command
accepts this shape. Missing observations may be omitted by leaving out a
candidate; a receipt with unknown cost or quality does not qualify it.

```text
task: taskClass, provenance, completeSource, sourceSha256, acceptanceSha256
previousAttempt: none | pending | uncertain | passed | quality_failed
saved, rules (optional): sourceSha256, acceptanceSha256, resultSha256, qualityPassed
providers[]: provider, model, ready, verifiedFree, paidFallback,
  quota: available, observedAt, validUntil (timestamps are Unix milliseconds)
  evidence[]: caseId, taskClass, provider, model, complete, baselineQualified,
    firstPassPassed, finalQualified, baselineRecurringCredits,
    assistedRecurringCredits, incurringCashUsd
```

For optional artifacts, validate the result bytes and checks yourself before
recording the observed verdict. Only attach owner-scoped artifacts for the same
exact source and acceptance contract. For comparisons, use a verified matched
native run and include every prep, approval, review, repair, and coordination
step. Account for one-time setup separately and retain it in reporting.

The decision order is recover an existing attempt, reuse an exact qualified
result, apply a verified deterministic rule, consider a free provider, then use
native. The first provider candidates are the existing Groq and Cloudflare
adapters, for bounded public or synthetic copy edits and editorial variants.
Unknown or stale quota, unverified Free enrollment and paid fallback make a
provider ineligible. Five complete matched cases, at least 80% first-pass
qualification and at least 15% projected recurring savings qualify a candidate.
These are pilot guardrails, not general statistical guarantees. For the
projection, a failed final draft carries the cost of the attempt plus a
conservative fallback estimate from the matched baseline. The original measured
receipts stay intact. A pending or uncertain attempt requires recovery. A failed
review can recommend native; the response still grants no approval for it.

## Test effectiveness before enabling the route

1. Verify the offline path with quota expiry, failed quality, duplicate or
   incomplete receipts, uncertainty, and paid fallback fixtures. Confirm that
   both lanes use identical frozen source, acceptance rules and automation.
2. Use the prepared public release-copy Board task as the first live pair. Pin
   one approved model and comparison input, use one bounded review per output,
   and record the provider call, usage, quality and full workflow costs in
   hosted Savings. Use the owner-approved limit and the enrolled Free account.
   Advance to the cohort once the paid-fallback and accounting checks pass.
3. Preselect five distinct representative jobs for qualification and five more
   for evaluation. Freeze each job before the drafts and score against the same
   objective requirements and a source-backed review. Use blind judging where
   it fits the workflow. Keep every attempted case, including timeouts, failed
   answers and authorized fallback. Compare with equally automated Codex.
4. Enable the route for this one task class only if the evaluation cases have
   no unresolved material quality defects, at least four of five are cheaper
   on recurring estimated Codex credits, and total recurring use is at least
   15% lower. Require complete cost coverage and zero new cash charges. Show
   setup, first-pass rate, provider tokens, fallback and latency separately.
   Use a subscription allowance read only when it can be attributed to the
   comparison. An estimated credit improvement alone does not measure quota.
5. Qualify, merge and install the signed runtime only after the effectiveness
   evidence is reviewed. Verify the installed identity, old comparisons and
   new route/quality/cost evidence in hosted Savings. Keep native as the safe
   choice whenever the selected path loses eligibility. Disable the route if
   quality or measured recurring costs regress.

The selector CLI is the offline policy implementation. Live orchestration and
hosted routing evidence require the approved pilot and runtime integration.
GitHub Actions checks pinned public project code. Oracle provides hosting and
can run bounded enrolled CPU work. Neither is a chat generation adapter.
