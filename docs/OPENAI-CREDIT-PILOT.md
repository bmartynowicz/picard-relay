# OpenAI API credit pilot

Run this opt-in pilot on a separate private Linux Relay instance with its own
database, owner session state, port and private marker directory. The instance
uses one pinned text model through the OpenAI Responses API. Every request
requires the existing exact owner-console approval. The first live test uses
one synthetic brief.

## Use the regular Relay console

For two Relay instances on the same Linux host, set `BRIDGE_OPENAI_WORKSPACE_PORT`
on the regular Groq instance to the OpenAI pilot's loopback port. On the pilot,
set `BRIDGE_WORKSPACE_OWNER_ORIGIN` to the regular console's HTTPS origin.
Set `BRIDGE_WORKSPACE_LINK_KEY_FILE` on both instances to root-owned protected
files containing the same random 32-byte base64url key. The regular console
offers GPT-6 Luna in the **Provider** menu under **Requests** and shows its recent
requests there.

The regular Relay checks the active owner session and signs each linked
request before forwarding it over loopback. Each OpenAI request still requires
its exact approval. The linked
routes share the pilot's existing $5 cap, reservation directory and workspace
ledger. Keep the linked service path private to the loopback listeners.

## Owner settings in the regular Relay

Open **Settings → OpenAI settings** or use **OpenAI settings** in Requests.
The panel shows the last verified grant and expiry, the last observed monthly
project spend, the local limit and the amount reserved for past calls. Spend
is unavailable until an observation for this month arrives. A reservation
counts against the pilot even if the provider reports no charge.

After a recent owner sign-in, choose **Change limit** to set a cumulative
local ceiling in cents between the amount already reserved (minimum $0.03)
and $5. The provider project limit stays at $5. Less than $0.025 remaining
pauses new calls. A later change within the same ceiling can restore capacity.

Use **Replace key** with a key from the same OpenAI project. The key needs
model read and Responses write access. Relay sends a project-scoped
[model metadata request](https://developers.openai.com/api/reference/resources/models/methods/retrieve)
to check access before activation. It never generates an answer to test a key.
The old key stays valid at OpenAI until the owner revokes it there.
Confirm the replacement with an approved task before revoking the old key.
Each change restarts only the idle OpenAI service and preserves the ledger.
Refresh status after an interrupted save. Never submit a second change blindly.

### Operator installation on an existing linked Linux pilot

The helper and systemd units are separate host support files outside the
signed runtime. Check the service names, configuration paths, SELinux policy,
socket group and pinned Node interpreter against the host before installation.
Back up the existing helper and units. While the refresh lock is held, install
`scripts/picard-openai-credit-refresh.mjs` as root-owned executable
`/usr/local/sbin/picard-openai-credit-refresh` and the two
`deploy/picard-openai-admin*` units in `/etc/systemd/system/`. Restore file
contexts, reload systemd and enable only `picard-openai-admin.socket`.
The socket accepts one bounded command per connection. The refresh CLI
and owner changes share `/run/picard-openai-credit-refresh.lock`.
To disable owner changes, stop and disable that socket. Keep credit refresh
on the compatible helper so it preserves the chosen ceiling and key.

The regular owner endpoint `GET /workspace/openai-admin` is read-only.
The matching POST accepts one confirmed limit or key change bound to the
displayed revision. Linked requests and bearer clients cannot use this path.
Only the local credit checker can provide a billing observation. Its optional
`projectSpendMicros` is the displayed month-to-date spend on the verified
project Limits page, in millionths of a dollar. Omit it if unavailable.
Configuration changes never advance credit verification time.

## Verify the funding

In the OpenAI Platform organization receiving the subscription benefit, check
the remaining promotional credit and its expiration. Use a dedicated API
project in that organization and a restricted project key with Responses write
access. Confirm GPT-6 Luna is allowed and that the project has an enforced
spending limit appropriate for the pilot. Check the organization's auto-reload
and other callers before activation.

Picard reserves $0.025 before each outbound request and holds that full
reservation in its durable one-shot marker. The reservation allows headroom
over the pinned model's Standard rate for the bounded text input and output.
The total pilot budget is at most $5 and at most the operator-verified credit
balance. Every consumed marker counts, including failures and unknown
outcomes. The operator must recheck the model's current rate during enrollment.

The route pauses if evidence has reached 24 hours of age, the credit will
expire within the request time limit, the local cap is reached, or a billing or
uncertain outcome leaves a stop. The record is a point-in-time observation.
Organization-wide callers may draw down the same credits between checks, and
OpenAI spend enforcement can lag.

## Configure the pilot

Set `BRIDGE_PROVIDER=openai`, `BRIDGE_ASSISTANT_ID=openai:gpt-6-luna`
and `OPENAI_PILOT_ENABLED=true`. Enable the regular owner console, admission,
workspace and reusable approval ledger (`BRIDGE_ADMISSION_REUSABLE_BOARD_ENABLED=true`).
Leave signed bridge admission, measurement runs, the public trial and badge
interest disabled on this instance.

| Setting | Host file or directory |
| --- | --- |
| `OPENAI_API_KEY_FILE` | Protected file containing only the dedicated project key. |
| `OPENAI_CREDIT_ENROLLMENT_FILE` | Root-owned JSON with group read access for the relay if needed. |
| `OPENAI_PILOT_MARKER_DIRECTORY` | Absolute private directory with mode 0700, owned by the relay service account. |

The enrollment JSON contains `v` (1), `provider` (`openai`), `model`
(`gpt-6-luna`), `owner`, the exact `organizationId` and `projectId`,
`keySha256` (SHA-256 of the trimmed key), `accountPlan` (`Promotional credits`),
`noPaidFallback` (true), `verifiedAt`, `enrolledAt`, `creditExpiresAt`,
`creditBalanceMicros`, `budgetMicros`, and `evidenceRef`. Use epoch milliseconds
for timestamps and millionths of one US dollar for monetary values.
`evidenceRef` identifies the operator's private billing observation.

Use the existing root-controlled admission catalogue and baseline, bound to the
canonical enrollment hash and the configured assistant ID. On a new instance
both inventories are empty. Follow the
[synthetic enrollment fixture](../experimental/runtime-control/test/openai-credit-pilot.test.mjs)
for the file shapes and configuration digest. Preserve the workspace database
and marker directory when refreshing evidence or rotating credentials. A changed
enrollment needs a matching catalogue and baseline, and queued work needs
approval under the new enrollment. Reconcile any uncertain outcome or billing
stop before re-enabling inference. During a model change, let previously
approved work reach a terminal state and preserve its ledger and reservations.
The owner can still open completed and blocked GPT-5 mini requests with their
original model and usage. New approvals are bound to GPT-6 Luna.

## Verify one request

Check the promotional balance again, then approve one synthetic request in
the authenticated owner console. The saved result includes the provider
request ID, timestamp and token counts. Confirm project usage in OpenAI
Analytics and reconcile it with the organization's credit-grant record.
Budget reservations and token counts describe different parts of the request.
Keep the pilot private until that live check is complete.

[OpenAI API credit benefit](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions)
· [API pricing](https://developers.openai.com/api/docs/pricing)
· [OpenAI usage reporting](https://help.openai.com/en/articles/10478918-reviewing-api-usage-and-costs)
