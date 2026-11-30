# Cloudflare Workers AI

Run the Cloudflare integration from the Linux relay host. It sends one approved text proposal to Cloudflare's hosted GPT-OSS 120B. The owner console and compatible workspace clients can prepare, approve and read results through the existing authenticated workspace. The Cloudflare integration is opt-in per relay instance.

## Configure an instance

Use a dedicated **Workers Free** account and a separate relay state directory for the initial enrollment. Confirm the Workers plan on that account before enabling inference. Preserve the existing relay's database, approvals and consumed markers.

Set `BRIDGE_PROVIDER=cloudflare`, `BRIDGE_ASSISTANT_ID=cloudflare:@cf/openai/gpt-oss-120b` and `CLOUDFLARE_ENABLED=true`. Enable authenticated console, admission, signed bridge admission, reusable Board admission and workspace. Keep the public trial and badge interest disabled on this instance.

| Setting | Host file or directory |
|---|---|
| `CLOUDFLARE_API_TOKEN_FILE` | Protected file containing a token scoped to the dedicated account with Workers AI Read and Edit permissions. |
| `CLOUDFLARE_ANALYTICS_TOKEN_FILE` | Separate protected file containing a token scoped to the same account with Account Analytics Read permission. |
| `CLOUDFLARE_COST_ENROLLMENT_FILE` | Protected Workers Free enrollment record. |
| `CLOUDFLARE_MARKER_DIRECTORY` | Absolute, private 0700 directory owned by the relay process. |

The enrollment record uses version 1 and contains exactly `v`, `provider` (`cloudflare`), `model` (`@cf/openai/gpt-oss-120b`), `owner`, `accountId`, `keySha256`, `analyticsKeySha256`, `accountPlan` (`Free`), `noPaidFallback` (`true`), `verifiedAt`, `enrolledAt` and `evidenceRef`. The key digests use the trimmed token values, and timestamps are epoch milliseconds. The evidence reference identifies the account's verified Free plan. The enrollment ID is the SHA-256 of the canonical enrollment JSON.

Bind the usual root-controlled admission catalogue and legacy baseline to this assistant and enrollment ID. A fresh instance starts with an empty catalogue and an empty legacy baseline. Use `admissionConfigurationDigest` for the catalogue's configuration digest and set `BRIDGE_ADMISSION_LEGACY_BASELINE_SHA256` to the SHA-256 of the canonical baseline file including its final newline. Both files use mode 0640 in a root-owned 0750 directory, with the relay group. The [offline fixture](../experimental/runtime-control/test/cloudflare-workers-ai.test.mjs) shows the exact file shapes and bindings.

Cloudflare subscription verification is an operator step. Keep the account on Workers Free and disable this route before changing the account's plan. Workers Free enforces the hard cutoff. Picard uses the fixed account endpoint with no AI Gateway, paid fallback, automatic retry, tool execution or substitution.

## Read available quota

The relay polls Cloudflare account analytics once per minute, across all Workers AI models and callers on the account. Authenticated `GET /status` and `GET /workspace/config` return `providerQuota` with observed usage, estimated remaining neurons, the relay's more conservative remaining amount, the observation timestamp and the next UTC midnight reset. The Cloudflare tab displays the account estimate. The read-only MCP `workspace_status` tool includes the same bounded fields. Checking quota uses an analytics read and consumes no model inference.

The account estimate comes from the 10,000-neuron daily free allocation and Cloudflare's reported usage. Analytics can lag or use sampling, and other callers can use the account concurrently. The relay holds additional headroom for its requests, pauses when usage is stale, missing or too low, and treats a confirmed daily cap response as exhausted until the next UTC day. Interpret the estimate as a routing input. Cloudflare's Workers Free plan remains the billing boundary.

The offline tests use synthetic credentials and responses. Before live use, confirm the dedicated account can read the Workers AI analytics dataset and report quota. Inference acceptance requires its own exact approved request.

[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [Workers AI tokens](https://developers.cloudflare.com/workers-ai/get-started/rest-api/) · [Analytics tokens](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)
