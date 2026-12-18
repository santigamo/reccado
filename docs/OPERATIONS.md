# Operations

Current-state operating reference for a running Reccado instance: what each binding/secret does,
how to decide a deploy is safe, what to do when something breaks, and what data exists today. For
setup/deploy steps, see the [README Deploy guide](../README.md#deploy-your-own) and
[`SKILL.md`](../SKILL.md). For the design constraints behind these procedures, see
[`ARCHITECTURE.md`](ARCHITECTURE.md).

## Operational contract

- The mailbox Durable Object is the canonical mailbox state. D1 is a rebuildable control-plane and
  cross-mailbox index, not the source of truth. This extends to transactional state: API keys,
  quotas, idempotency, and transactional request records are DO-authoritative; D1 holds only
  non-authoritative projections.
- Queue payloads stay metadata-only. Raw MIME, parsed HTML bodies that spill out of SQLite, and
  attachments live in R2.
- Inbound processing must remain idempotent across Email Routing retries, Queue retries, and any
  manual replay.
- Outbound sending from the UI, Telegram, and the MCP endpoint still requires explicit human
  confirmation through `request-send` then `confirm-send` (for MCP-originated drafts, the owner's
  inline form decision in a client that declares `elicitation.form`, or web approval at
  `/approve/:id` / the inbox when not); there is no fully automated send path on
  those surfaces. The transactional API is the one deliberate exception: an operator-created,
  mailbox-bound API key is an explicit pre-authorization, and sends made with it skip the
  per-message confirm step (see `SECURITY.md`).
- This runbook documents what exists now. Where restore, replay, retention enforcement, or alerting
  automation is not implemented, that is called out explicitly rather than implied.

## Env vars, secrets, and bindings

### Secrets and vars

| Name                           | Kind                            | Purpose                                                                                                                                                                                                                                                                                                                                           | Required?                                    |
| ------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `BETTER_AUTH_SECRET`           | secret                          | Signs sessions and **encrypts at rest** the `jwt()` signing key (`jwks`) and enrolled TOTP secrets (`twoFactor`). Unset or shorter than 32 chars = auth fails closed (`503`). Rotating it orphans that ciphertext — see the runbook row before doing so.                                                                                          | **Required**                                 |
| `OWNER_BOOTSTRAP_EMAILS`       | secret                          | Bootstrap for the D1 owner registry (`owner_identities`); the two are unioned. Both empty = auth fails closed (`503`), never open. Registration is closed: only an address in this union is ever sent a sign-in code.                                                                                                                             | Optional once an owner is registered         |
| `CLOUDFLARE_API_TOKEN`         | secret                          | Token for admin provisioning workflows. See **Provisioning a sending domain** below for the exact permissions and what each one buys.                                                                                                                                                                                                             | Optional                                     |
| `CLOUDFLARE_ACCOUNT_ID`        | secret                          | Account id. Event subscriptions are account-scoped, so provisioning needs it to create a feedback subscription.                                                                                                                                                                                                                                   | Optional                                     |
| `FEEDBACK_QUEUE_ID`            | var                             | Queue **id** (not name) that Email Sending feedback events are delivered to. Configured explicitly rather than looked up, so the provisioning token never needs to read the account's queues. Unset = provisioning skips the subscription step and reports it.                                                                                    | Optional                                     |
| `TRANSACTIONAL_API_KEY_PEPPER` | secret                          | HMAC-SHA256 pepper for transactional API key hashing. Without it, transactional key operations and the `/v1/.../transactional/...` send/status endpoints fail closed (`503`). Rotation invalidates every existing transactional key.                                                                                                              | **Required** to enable the transactional API |
| `PHASE0_DEBUG_TOKEN`           | secret                          | Gates `/api/debug/phase0/*` introspection endpoints. Unset = endpoints unreachable.                                                                                                                                                                                                                                                               | Optional                                     |
| `MAIL_FROM_ADDRESS`            | var (`wrangler.jsonc` → `vars`) | Default outbound sender; must be verified on a domain onboarded to Email Sending.                                                                                                                                                                                                                                                                 | **Required**                                 |
| `MAIL_SENDING_DOMAINS`         | var                             | Comma-separated domains verified in Email Sending. A mailbox on a listed domain replies as itself; otherwise the reply goes out as `MAIL_FROM_ADDRESS` with `Reply-To` set to the mailbox.                                                                                                                                                        | Optional                                     |
| `TELEGRAM_BOT_TOKEN`           | secret                          | Enables the Telegram bridge. Unset = `/telegram/webhook` answers 404 and no notifications are sent.                                                                                                                                                                                                                                               | Optional                                     |
| `TELEGRAM_ALLOWED_USER_IDS`    | var                             | Bootstrap only, unioned with the Telegram identities in `owner_identities`. The normal path is pairing: while no operator is linked the hourly cron mints a single-use code, you read it from D1 and send `/start <code>`. The bridge no longer refuses to start without this — it could not, since answering `/start` is how anyone gets linked. | Optional                                     |

### Bindings (`wrangler.jsonc`)

| Binding               | Type                                                         | Resource (maintainer dev example)                                    | Purpose                                                                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAILBOX_DO`          | Durable Object, class `MailboxDurableObject`, SQLite storage | n/a (per-mailbox instances)                                          | Canonical mailbox state: messages, threads, FTS, drafts, outbox, idempotency, realtime sessions.                                                                                                                                                      |
| `MAIL_OBJECTS`        | R2 bucket                                                    | `inbox-mcp-raw-dev-eu` (jurisdiction `eu`)                           | Raw inbound MIME, parsed HTML bodies, attachments, backup manifests.                                                                                                                                                                                  |
| `INBOUND_EMAIL_QUEUE` | Queue producer + consumer                                    | `inbox-mcp-inbound-dev` (DLQ: `inbox-mcp-inbound-dlq-dev`)           | Metadata-only inbound transport; `max_batch_size: 5`, `max_batch_timeout: 2`, `max_retries: 3`.                                                                                                                                                       |
| `EMAIL_EVENTS_QUEUE`  | Queue producer + consumer                                    | `inbox-mcp-email-events-dev` (DLQ: `inbox-mcp-email-events-dlq-dev`) | Cloudflare Email Sending lifecycle events (delivered/deferred/bounced/complained); `max_batch_size: 10`, `max_batch_timeout: 2`, `max_retries: 3`.                                                                                                    |
| `NOTIFY_QUEUE`        | Queue producer + consumer                                    | `inbox-mcp-notify-dev` (DLQ: `inbox-mcp-notify-dlq-dev`)             | Telegram push cards, off the ingest ack path so a Telegram outage never blocks or retries ingest; `max_batch_size: 5`, `max_batch_timeout: 1`, `max_retries: 5`.                                                                                      |
| `INDEX_DB`            | D1 database                                                  | `inbox-mcp-index-dev-eu` (jurisdiction `eu`)                         | Cross-mailbox/control-plane index (see data model below).                                                                                                                                                                                             |
| `EMAIL`               | Email Sending (`send_email`)                                 | n/a                                                                  | Outbound `env.EMAIL.send()`, only after `confirm-send` (UI/Telegram/MCP) or a validated transactional API-key send.                                                                                                                                   |
| `triggers.crons`      | Cron Trigger                                                 | `0 * * * *` (hourly, maintainer dev)                                 | Backup sweep + stale `outbound_sends` and transactional-request reconciliation + expired Telegram action sweep + Telegram webhook reconciliation (re-registers the webhook when Telegram's registered URL has drifted from this deployment's origin). |

Replace maintainer example names with your own. The verifier and migration commands are now
parameterized; self-hosters should pass their resource names by env vars/CLI args rather than
editing the repository.

## Provisioning a sending domain

`POST /api/domains/:domain/provision` (and **Settings → Domains & mailboxes**, `/settings/domains`, over it) runs the whole
sequence: register the zone, enable Email Sending, publish the DMARC policy, enable
inbound routing, subscribe to delivery feedback, create the mailbox.

**Every step is idempotent.** Re-running is the normal way to finish a domain that
stopped part way, not a recovery procedure. A blocked step never aborts the steps that
do not depend on it, and the response lists a per-step outcome — `already`, `done`,
`skipped`, `blocked`, `failed` — rather than a boolean. It answers `200` even when steps
are blocked: the request was handled, and which step is stuck is the useful part.

Two orderings are load-bearing:

- **Registration first.** The DNS gate resolves the zone from the `domains` table and
  refuses a domain nobody registered. Registration is the act that grants Reccado
  authority over a zone.
- **DMARC after Email Sending.** Enabling sending is what makes Cloudflare provision
  DKIM, SPF, MX _and its own `p=reject` DMARC record_. The ramp replaces that record, so
  running it first would have the provider overwrite it moments later.

### Token permissions

| Permission                        | Scope               | What it buys                                                                               | Without it                                                                     |
| --------------------------------- | ------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Zone · Zone · Read                | the zones you serve | Resolving a zone id by name                                                                | `register_domain` blocked                                                      |
| Zone · Email Sending · Edit       | the zones you serve | Enabling the sending subdomain                                                             | `email_sending` blocked, `dmarc` and feedback skipped                          |
| Zone · DNS · Edit                 | the zones you serve | Publishing the DMARC ramp record                                                           | `dmarc` blocked                                                                |
| Zone · Email Routing · Edit       | the zones you serve | Inbound routing                                                                            | `email_routing` blocked                                                        |
| Account · Event Subscriptions     | account             | The feedback subscription                                                                  | `feedback_subscription` blocked                                                |
| Zone · Email Routing Rules · Edit | the zones you serve | **Route it** in Settings (one `to:<address> -> Worker` rule per mailbox)                   | Route it refuses with `permission` and shows the `pnpm setup:routing` fallback |
| Zone · Zone Settings · Read       | the zones you serve | Route it checks Email Routing is on before writing (also what the settings overview reads) | Route it refuses with `permission`                                             |

**Scope the token to the zones Reccado serves, not to all zones.** Only the last row is
account-scoped; it is the one permission that cannot be bounded by zone. If you would
rather not grant it, leave it off — that step reports `blocked` with its remedy and the
rest of the run still completes. Do **not** substitute Queues · Edit: it can delete the
inbound mail queue, and provisioning never needs it.

### Routing a mailbox from Settings ("Route it")

Creating a mailbox only writes Reccado's index; Cloudflare Email Routing must separately
deliver the address to this Worker. **Settings → Domains & mailboxes** now does that itself:
**Add mailbox** asks Cloudflare to route the new address right after creating it, and the
**Route it** link in the mailboxes table (and on the Add domain _Ready_ step) does the same for
an existing one. Both call `POST /api/cloudflare/domains/:domain/routing` with
`{ "address": "<name>@<domain>" }` — owner web session only (an MCP token gets `401`; agents
cannot route, see below).

- It creates **one** literal `to:<address> -> <this Worker>` rule and nothing else. The Worker is
  `vars.WORKER_NAME`, which must equal the block's `name` in `wrangler.jsonc` (a unit test
  enforces it). The zone comes from the `domains` registry, never from the request.
- `200 already` when an enabled rule for the address, or the catch-all, already delivers to this
  Worker; `201 created` otherwise, with an `admin.cloudflare_route_created` ops event
  (`admin.cloudflare_route_failed` when Cloudflare errors).
- It **refuses without writing** — `{ ok: false, reason, message, remedy }` — when the token is
  missing or lacks the permissions above (`424`, with the `pnpm setup:routing` command as the
  fallback), Email Routing is off for the zone (`422`; turning it on rewrites MX records, so
  Route it never does), the domain is unregistered (`404`) or disabled (`422`), the address is
  not an active mailbox/alias (`422`), or a rule or the catch-all already sends the address
  somewhere else (`409`; it never edits or deletes someone's rule).
- A routing failure never undoes the mailbox. Retry is safe: every attempt reads first.
- `pnpm setup:routing` shares the Cloudflare client and rule logic (`src/lib/email-routing.ts`)
  and is still the way to set the zone's **catch-all** to the Worker (`--catch-all`), which the
  web UI deliberately does not do.
- **MCP is unchanged:** `manage_mailbox` creates the mailbox row only and never calls Cloudflare.
  Whether an agent may route an address, and under which approval kind, is an owner decision
  that has not been made.

### Why DNS write is safe enough to grant

Cloudflare has no record-level token scope, so a token that can publish a DMARC record
can also rewrite the apex, the MX records, and any TXT record a third party uses for
account recovery on the same zone. The attenuation is therefore in code, in
`src/lib/dns-gate.ts`: it is the only place in `src/` that may write DNS, it takes an
intent rather than a record, it composes the record name itself, and it resolves the
zone from the registry instead of accepting one from its caller. A source-level guard
fails the build if anything else addresses the DNS API.

That bounds what Reccado's own code can do — a new endpoint, a bug, a hurried refactor.
It does **not** bound an attacker who has read the Worker's environment; they hold the
token and the gate is irrelevant to them. Scoping the token to your zones is the control
for that, and it is a separate one.

## Data residency

Message content at rest is confined to the EU. Three stores hold it and all three are pinned:

| Store                   | How it is pinned                                                 | Verifiable locally?                             |
| ----------------------- | ---------------------------------------------------------------- | ----------------------------------------------- |
| Mailbox Durable Objects | `jurisdiction("eu")` on every resolution, via `mailboxStub()`    | **No**                                          |
| `INDEX_DB` (D1)         | Database created with `--jurisdiction eu`; fixed at creation     | Yes (`wrangler d1 list` shows the jurisdiction) |
| `MAIL_OBJECTS` (R2)     | Bucket created with `--jurisdiction eu`; declared on the binding | Yes                                             |

Two things an operator should know rather than discover.

**The Durable Object guarantee cannot be tested outside a deployed Worker.** `jurisdiction()` is not
implemented in workerd, so it throws in `pnpm dev` and in `vitest`. That is why the jurisdiction is
a declared variable rather than a constant: `MAILBOX_JURISDICTION` is `eu` in `wrangler.jsonc` for
deployed environments and `none` in `.dev.vars` locally. Any other value, **including unset**,
throws rather than falling back — a missing declaration is a loud failure on the first request
instead of a quiet one that serves unpinned data indefinitely. `tests/unit/mailbox-stub.test.ts`
asserts the committed config still declares `eu` for every deployable environment, because with
this contract a dropped variable is a total outage.

**Jurisdiction changes Durable Object id derivation.** Code that calls `MAILBOX_DO.getByName()`
directly resolves to a _different, empty_ Durable Object — it does not throw and it does not warn,
it presents as a mailbox that lost its mail. Every resolution therefore goes through
`mailboxStub()` in `src/lib/mailbox-stub.ts`, and the same test fails if a raw `getByName`, `get()`
or `idFromName()` reappears anywhere under `src/`. If you are moving a mailbox between
jurisdictions, note that the old Durable Object is not deleted, only unreferenced.

## Transactional API (current state)

The transactional API is implemented on top of the Tier A mailbox core. It is an
explicit, operator-created pre-authorization exception to the normal human-confirmed send path;
the UI, Telegram, and MCP surfaces still require `request-send` → `confirm-send`.

### Surface

- `POST /v1/mailboxes/:mailboxId/transactional/messages` — send; body
  `{ "template": "<id>", "to": "<addr>", "variables": {...} }`; requires `Authorization: Bearer
  <api-key>` and `Idempotency-Key` (mandatory).
- `GET /v1/mailboxes/:mailboxId/transactional/messages/:requestId` — request status; key must carry
  `transactional:status`.
- `/api/mailboxes/:mailboxId/transactional/api-keys` (create/list) and
  `.../api-keys/:keyId/revoke`, `.../rotate` — session-protected with an explicit mailbox-ownership
  check (D1 `mailboxes.owner_email`).
- `/api/mailboxes/:mailboxId/transactional/templates` (create/list) and
  `.../templates/:templateId/archive` — per-mailbox templates (revised in place under the same id
  via `PUT .../templates/:templateId`, not versioned); session-protected with ownership check.
- `PUT /api/mailboxes/:mailboxId/transactional/templates` — idempotent sync of a caller-owned
  list. Body `{ "templates": [{ "id", "subject", "body_text"?, "body_html"? }], "archiveMissing"?:
  false }` (max 100, unique ids); answers `200 { ok, results: [{ id, outcome, reason? }], summary }`
  with `outcome` ∈ `created|updated|unchanged|archived`. An omitted body part counts as `null`
  (the list is the full desired state). An archived id is reported (`reason: already_archived`)
  and never revived; `archiveMissing: true` archives active templates not listed (`reason:
  missing_from_sync`). The batch is validated before any write and applied in one DO transaction;
  a bad entry answers `400 { error, index, id }` and changes nothing. Session + D1 owner gated.
- Key creation accepts an optional `senderName` (the From display phrase, same validation as the
  PATCH route) and validates `recipientPolicy`: comma-separated `@domain.tld`, exact address, or
  `*` pattern with one `@`, each optionally `!`-prefixed to deny; a malformed rule is a `400`.

### Key format and auth

**A key belongs to exactly one mailbox, so the `:mailboxId` in the path is derivable rather than a
selector.** It is kept because the route names the resource it acts on, not because a key can
address more than one mailbox. When path and key disagree the request fails closed with `403
invalid_api_key` — not `key_does_not_belong_to_mailbox`, which is the obvious answer and the wrong
one: keys live in the owning mailbox's own Durable Object storage, so from another mailbox's DO the
key simply does not exist. The explicit binding check is defence in depth behind that and is
unreachable in normal operation. A caller may fold the mailbox id into its configured endpoint URL
rather than carrying it as a separate setting.

Keys are `rck_<env>_<key-id>_<secret>` (`env` ∈ `test|live`); the plaintext secret (256-bit) is
shown once at creation. Only the keyed hash
`HMAC-SHA256(TRANSACTIONAL_API_KEY_PEPPER, keyId + ":" + secret)` is stored in the mailbox DO;
keys carry scopes, a template allowlist (null/empty = nothing sendable), a recipient policy,
optional daily quota, and optional expiry. All auth decisions are DO-authoritative — D1 is never
consulted for authorization, quota, or idempotency.

**Handing a key to a product team:** deliver the plaintext out of band (a password-manager entry),
together with the host, the mailbox id, the key's sender/display name, template allowlist,
recipient policy and quota, and point them at [`INTEGRATING.md`](INTEGRATING.md), the
integrator's contract (endpoint, idempotency, every response code, templates, suppressions).

### Guarantees and current limits

- Same `(key, Idempotency-Key)` + same payload → original result; different payload → `409`.
  The request row is inserted (and quota charged) at `pending` before the provider call.
- Test keys (`environment=test`) are rejected in the production send path with
  `test_key_not_allowed_in_production_send`. Test keys work for create/list/revoke/rotate only;
  there is no simulated/test delivery sink.
- Provider outcomes: `sent`, `permanent_failure` (definitely not delivered), `unknown`
  (ambiguous — never auto-retried), `accepted` (pending), `rejected`, `idempotency_conflict`.
  A replay returns the original outcome. Raw provider error messages are never stored.
- An `unknown` is no longer a dead end. Cloudflare mints the message id itself and rejects a
  sender-supplied `Message-ID` header, so a send that throws never learns the id of a message
  that may well have gone out, and its lifecycle events arrive unattributable. When an event's
  `provider_message_id` matches nothing, the mailbox DO looks for the **one** request that is
  `unknown`, has no provider id, matches the event's sender and recipient, and was created
  within seven days before the event. Exactly one candidate resolves it; zero or more than one
  refuses and the event rides its retries out to the DLQ for a human. The candidate set is small
  by construction — every send that returned normally recorded its id and resolves on the primary
  path — so this is narrower than it first sounds, but it is inference, not a provider
  acknowledgement, and the row records which it was.
- What a terminal event proves: `delivered`, `bounced` and `complained` all require that the
  message was transmitted, so they settle an `unknown` to `sent` and let `delivery_status` carry
  the bad news separately; `rejected` and `failed` mean the provider never handed it on, so they
  settle it to `permanent_failure`. A `deferred` event settles nothing but does claim the
  provider id, so the eventual terminal event needs no correlation at all. A resolved request
  carries `resolvedVia: "envelope_correlation"` on its status response and in the D1 projection —
  treat an inferred `sent` as weaker evidence than one the provider acknowledged at send time.
- **Resolving is not retrying.** Nothing in this path sends anything; it reads an event
  describing what already happened. The rule that an `unknown` is never automatically re-sent is
  unchanged. A replay with the original `Idempotency-Key` now returns the resolved outcome
  instead of the stored `unknown`, and still does not contact the provider.
- D1 routes these events to a mailbox but never decides them: the DO repeats the candidate search
  against its own rows and answers `409` if the projection named a different request or if it
  sees a tie the projection did not.
- HTTP status carries the outcome without the body: `200` (`sent`), `202` (`accepted`),
  `502` (`permanent_failure`), `504` (`unknown`), `409` (`idempotency_conflict`), and `401`/`400`/
  `429`/`403` for rejections. Nothing undelivered answers 2xx — an integration that throws on
  non-2xx is correct by default rather than by remembering an exception.
- `variables_json` is nulled when a request reaches a terminal state (and by the stale reconciler
  for requests that never reported back). Transactional variables carry action-capable tokens, so
  the mailbox DO does not retain them past the send; `payload_hash` and status remain for
  idempotency. D1 projections never received them in the first place.
- D1 projections (`transactional_api_keys`, `transactional_request_log`) are rebuildable and
  redact the key hash, plaintext, request body, variables, payload hash, and idempotency key.
- Cloudflare Email Sending lifecycle events are consumed through the
  `inbox-mcp-email-events` Queue. Hard bounces and complaints create a mailbox-DO suppression;
  suppressed recipients are rejected before quota reservation or provider dispatch. Soft
  bounces and deferred events update delivery state without suppressing. Cloudflare's own
  account suppression list remains upstream authoritative; the DO list is the local
  application-enforcement mirror.
- Suppression lifetime follows the kind of thing the event was. A **hard bounce expires after 90
  days**: it is a fact about a mailbox at a moment in time, and mailboxes get recreated, domains
  change hands and typos get corrected, so a permanently poisoned address would be a silent denial
  of service on a recipient who is reachable again. A **complaint never expires**: it is a
  statement of intent by a person, and intent does not lapse on a timer — only an explicit,
  owner-authorized removal lifts it. Manual and provider-rejected entries are likewise permanent.
- Events for mail a person confirmed from a mailbox (request-send → confirm-send) are handled
  too. When no transactional request matches an event's `provider_message_id`, the consumer looks
  it up in D1 `outbound_sends` (trying the id as given, bare and angle-bracketed, since the
  provider result is stored verbatim) and routes the event to that mailbox's DO. The DO accepts it
  only if the id names one of its own outbound messages and the event's sender and recipient match
  that message (To, Cc or Bcc). It records the event in the same idempotent delivery-event ledger
  (`request_id` NULL), and a hard bounce or complaint adds the recipient to the suppression mirror
  and the D1 projection exactly as for a transactional send, because suppression is about the
  recipient, not the path. Mailbox sends have no delivery-status column or API field: the ledger
  keeps the event, and nothing reads a per-message delivery status today. An event that matches
  neither table still retries and then dead-letters.
- **Every sending domain needs its own Email Sending event subscription.** Enabling Email Sending
  gives a domain the ability to send; only a subscription gives it the ability to _report_. A
  domain without one emits no events for anything, so every send from it stays
  `delivery_status: null`, no `unknown` ever resolves, and no bounce or complaint ever reaches the
  suppression mirror — silently, and identically to a healthy domain whose events have not arrived
  yet. `pnpm setup:sending` creates-or-verifies it and refuses to exit 0 without one
  (`--skip-event-subscription` opts out explicitly).
- To create one by hand — wrangler ≥ 4.127.1 exposes `email.sending` as a source (earlier versions
  did not, which is why this step used to be dashboard-only):

  ```sh
  pnpm wrangler queues subscription create inbox-mcp-email-events \
    --source email.sending --zone-id <zone-id> --domain <sending-domain> \
    --events message.delivered,message.deferred,message.bounced,message.rejected,message.complained,message.failed
  ```

  Repeat per sending domain, and for the dev queue with the dev sending domain. The equivalent
  dashboard path is **Queues → `inbox-mcp-email-events` → Subscriptions → Subscribe to events →
  Email Sending**. `pnpm wrangler queues subscription list <queue> --json` shows what exists.
  **All six event types matter**: a subscription with only `message.delivered` selected passes a
  glance while suppression stays dark. The event queue has a configured DLQ; unresolved or invalid
  events are retried rather than silently acknowledged.
- Two independent checks watch this, on purpose. `pnpm doctor --env <env> --cloud` crosses two
  _live_ provider lists — enabled sending domains × subscriptions on the events queue — and fails
  on a missing subscription, a missing event type, or a destination that is not this
  environment's queue. `GET /api/health` → `dependencies.sendingFeedback` answers the different
  question of whether events actually _arrive_, from our own send log and with no Cloudflare
  credential: it names any domain that has dispatched mail older than 24h and never been answered
  (`never_observed`), or that stopped being answered (`went_dark`). Only the second catches a
  subscription pointed at the other environment's queue, a broken consumer, or a provider fault.
  `unobserved` means not enough evidence yet, and is deliberately not a fault. The read is bounded
  to the last 30 days of provider-acknowledged sends, so a domain nobody has used in a month
  simply drops out rather than staying red on stale evidence.
- **A verified Email Routing destination address never produces delivery events.** When the
  recipient is an address verified as an Email Routing destination on the same account (your own
  inbox, typically), the `send_email` binding delivers through Email Routing, and Cloudflare emits
  no Email Sending lifecycle event for it. Account analytics show such sends only as Email Routing
  `newEmail`, never under Email Sending. The mail arrives and nothing is wrong: `delivery_status`
  stays null, and feedback liveness reads `unobserved` for a domain that has sent only to such
  addresses. Liveness cannot tell these sends from others, so after 24 hours they count as silent
  and can turn the domain `never_observed` (if they are all it has sent) or `went_dark` (if one is
  its latest mature send). Check the recipients before chasing the subscription.
  `pnpm smoke:transactional --wait-delivery` reads the account's destination addresses
  (`GET /accounts/{account_id}/email/routing/addresses`, with `CLOUDFLARE_API_TOKEN` scoped to
  Account · Email Routing Addresses · Read, and `CLOUDFLARE_ACCOUNT_ID` or `wrangler whoami` for
  the account) and, when `--to` is a verified one, prints a WARN and skips the wait instead of
  failing. Without the token it says so and waits as before. To exercise delivery events, smoke
  against a recipient that is not a destination address on the account.
- `pnpm doctor --env <env> --cloud` also crosses `MAIL_SENDING_DOMAINS` — as the deploy will
  actually ship it (tracked `wrangler.jsonc` with `wrangler.generated.<env>.json` overlaid) —
  against the live Email Sending list: an entry that is not an enabled sending domain **fails**
  (a mailbox there sends as itself and Cloudflare refuses the From); an enabled domain subscribed
  to this environment's events queue but not declared **warns** (the account may host other apps;
  a mailbox there relays through `MAIL_FROM_ADDRESS`). It then resolves `_dmarc.<name>` over
  DNS-over-HTTPS for all of those names and warns on the provider's auto-created
  `v=DMARC1; p=reject;` (enforcing, no `rua`, chosen by nobody), on `p=quarantine`/`p=reject`
  without `rua`, and on zero or multiple DMARC records.
- `pnpm doctor --env <env> --cloud` also checks `cloud.telegram-topics`, which compares the forum
  topic ids in two places. One is the `tg-hq` registry: the `topics` and `chat_id` fields of the
  1Password item "Telegram - Santi HQ bot", read with `op read`, with `TG_HQ_TOPICS` /
  `TG_HQ_CHAT_ID` taking priority as they do in tg-hq. The other is D1 `telegram_topics` for the
  bound chat (`runtime_config` `telegram.chat_id`). For each D1 mapping it reports whether the
  registry records the same thread id: **pass** when it does, **warn** when the thread is missing
  from the registry, and **warn** on a thread id mismatch, meaning a mailbox-named entry such as
  `correo-imsanti` points somewhere else. It also warns on registry entries that look like mailbox
  topics (`correo-…`, `mail-…`, `inbox-…` slugs, or a "Correo …" name) but that no D1 row delivers to.
  It prints only an info line when `op` is missing, the item cannot be read, or the bound chat is
  not the registry's forum. In that last case it names the bound chat and the D1 rows already
  staged for the forum, which stay unused until the bridge is rebound there. The check is
  read-only and never calls Telegram, because the Bot API's only topic probe, `editForumTopic`,
  renames the topic. The comparison lives in `scripts/lib/telegram-topic-registry.ts`.
- A support mailbox on the zone apex that replies as itself needs Email Sending on the apex:
  `pnpm setup:sending --env <env> --domain <zone> --apex --dmarc-policy <none|quarantine|reject>
  --dmarc-rua dmarc@<zone> [--apply]`. The apex DMARC governs every sender on the domain, so the
  policy is mandatory there; see [`EMAIL-DELIVERABILITY.md`](EMAIL-DELIVERABILITY.md#sending-from-the-zone-apex).
- Owner-gated suppression administration is available at
  `/api/mailboxes/:mailboxId/suppressions` and
  `/api/mailboxes/:mailboxId/suppressions/remove`. Provider-originated
  hard-bounce/complaint entries require explicit override to remove.
- The `/v1/...` routes are the only path outside the session perimeter: JSON-only, 100 KB body cap,
  `Cache-Control: no-store`, no CORS, no cookies, no query-param credentials.

## Readiness before a deploy

Treat a deployment as ready only when all of these are true:

1. `pnpm run build`, `pnpm exec tsc --noEmit`, and `pnpm test -- --run` pass on the revision you
   intend to deploy.
2. D1 migrations for the target environment have been applied successfully.
3. `pnpm verify:cf` passes against the target environment's actual Worker/resource names, or you
   have manually run the equivalent checks with the same level of evidence.
4. An unauthenticated request to `/api/*` and `/mcp` returns `401`, not a `200` and not a redirect
   to anything. A redirect means a network-level perimeter is in front of the worker again, which
   also breaks the Telegram webhook.
5. An authenticated operator can reach `/api/health` and one mailbox read path.
6. For any change touching inbound/outbound mail, you have run the relevant smoke path
   (`pnpm smoke:email:local`, `pnpm smoke:ws`, or an authenticated dev/prod smoke) and captured the
   result.

Current limitation: there is no automated readiness endpoint that proves R2, Queue, D1, Email
Sending, and Access end-to-end in one call. Readiness is still an operator checklist plus evidence.

## Deployment and rollback

### Standard deploy

1. Apply D1 migrations for the target environment.
2. Deploy with the environment-specific command:
   - `pnpm run deploy:dev`
   - `pnpm run deploy`

   Both run `scripts/deploy.ts`: build, overlay `wrangler.generated.<env>.json` onto
   `dist/server/wrangler.json` (the generated file wins for vars, the D1 id, the sender
   allow-list and a `setup:domain` route; `wrangler.jsonc` wins for every binding and queue),
   print every value applied and every structural field ignored, re-read the file and refuse to
   deploy if it does not carry them, then `wrangler deploy --config dist/server/wrangler.json`.
   Add `--dry-run` to do all of that locally and stop at `wrangler deploy --dry-run`. Do not
   deploy with raw `wrangler deploy --env <env>`: it never reads the generated file.
3. Verify Access, `/api/health`, and at least one mailbox/API path.
4. Tail logs and Cloudflare dashboards for the first inbound message and the next cron window if
   the change touched ingest, indexing, or scheduled work.

#### Deploy order for the MCP v2 release

Apply remote D1 migrations **before** `pnpm run deploy:dev`: `0021` (Better Auth 1.7.20 account
table; login breaks if the new code runs without it), `0022` (approvals), `0024`–`0031` (passkey table (now unused),
outbound audit, approval metadata, intent payload, pending-intent uniqueness, `0029` delegated-client
policies + `approvals.approved_via`/`auto_refused`, `0030` drops `mcp_client_policies`, `0031`
offline access scope), `0032` (`mcp_tasks` durable approval tasks) and `0033` (`delivery_events`
provider lifecycle projection for MCP `send.delivery` events); there is no `0023`.
`pnpm run d1:migrate:dev` applies whatever is pending. Then:

- Existing MCP tokens carry the retired `admin` scope (or lack the new ones) and match no tool:
  reconnect and re-consent with the new scopes.
- Telegram "Send" buttons and pending sends created before `0022` carry no payload hash and fail
  closed — re-draft those replies.
- Passkeys are gone and Telegram ✅/❌ approval is gone: approve inline through form-mode
  elicitation when the client supports it (except secret-revealing kinds), or on `/approve/:id`
  with the owner web session (Telegram sends a notice with the link).
- `/mcp` only answers on hosts it knows: localhost, the deployment origin, and
  `MCP_ALLOWED_HOSTS` (comma-separated; `env.dev` sets `inbox.imsanti.dev`). A new custom domain
  must be added there.
- Authentication mail of this instance is hidden from MCP entirely, and raw MIME of unclassified
  or parse-failed messages needs `mail:read:sensitive`.

### Rollback

Use rollback when the newly deployed revision breaks availability, auth, ingest, send, or causes
unexpected data mutation.

1. Stop further exposure:
   - if the issue is auth or data safety, disable the public route / tighten Access before anything
     else;
   - if the issue is inbound processing, consider disabling or redirecting the Email Routing rule
     only if continuing to accept traffic would be worse than delaying receipt.
2. Roll the Worker back to the last known-good deployment from Cloudflare:
   - dashboard: Workers & Pages → your Worker → Deployments → promote the last known-good version;
   - CLI alternative: use Wrangler's deployment rollback/promote flow for your account's current
     version of Wrangler if you already use it operationally.
3. Re-verify Access, `/api/health`, and one mailbox/API path on the rolled-back revision.
4. If the bad deploy included D1 schema changes, do not assume schema rollback is automatic:
   - additive/widening migrations are expected to be rollback-tolerant;
   - destructive/narrowing migrations need an explicit migration plan and backup/restore evidence
     before deploy.
5. Reindex affected mailboxes from the Durable Object if the failure left D1 inconsistent:
   - `POST /api/admin/reindex`
6. Review `ops_events`, Queue backlog/DLQ, and any `outbound_sends.status='sending'` rows after the
   rollback to find work left half-finished by the failed revision.

Current limitation: there is no one-command application rollback plus data repair workflow in this
repo. Worker rollback, route changes, and any D1 repair are still operator-driven.

## SLOs, metrics, and alerting expectations

This repo does not provision alerting resources for you. Self-hosters need to wire alerts in
Cloudflare dashboards or their own observability stack. The minimum expectations for a
production-like deployment are:

### Suggested SLO targets

| Area                      | Target                                                                                      | Notes                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| API availability          | 99.9% successful authenticated `/api/health` and mailbox reads over 30d                     | Access misconfiguration that bypasses auth is a severity-1 security failure even if availability looks good. |
| Inbound ingest durability | 0 dropped accepted messages                                                                 | Duplicate delivery is acceptable; silent loss is not.                                                        |
| Inbound ingest latency    | 99% indexed/visible within 5 minutes of Email Routing acceptance                            | During D1 incidents, the Durable Object may be current before the cross-mailbox D1 index catches up.         |
| Outbound send safety      | 0 sends without explicit confirmation; 0 duplicate sends for one idempotency key            | Review stale `sending` reconciliations manually.                                                             |
| Scheduled backup sweep    | 100% of expected hourly cron runs produce either backup evidence or an investigated failure | Backup manifests are not a full mailbox restore solution by themselves.                                      |

### Minimum metrics to watch

- Worker request errors and latency.
- Queue backlog depth, consumer failures, retry count, and DLQ message count.
- D1 errors / failed queries during ingest, reindex, and admin operations.
- R2 put/get failures for raw MIME, attachments, and backup manifests.
- Access-protected route behavior for unauthenticated and authenticated health checks.
- Count of `ops_events` for parse failures, routing rejects/forwards, backup failures, and stale
  outbound-send reconciliation.

### Minimum alerts to wire

- Queue backlog above your normal envelope for more than one retry window.
- DLQ count greater than zero.
- Any unauthenticated `200` on a protected route.
- Hourly cron/backup sweep not observed within the expected window.
- Sustained D1 or R2 write failures.
- Any unexpected rise in `parse_status='failed'` or `outbound_sends.status='failed'`.

Current limitation: the product records useful events in D1, but does not ship pager rules,
email/webhook alerts, or Cloudflare Alert Policies.

## What lives where

### R2 (`MAIL_OBJECTS`) — blob storage

- Raw inbound MIME: `raw/{env}/{mailboxId}/{yyyy}/{mm}/{dd}/{receivedAtMs}-{rawSha256}.eml`
- Parsed HTML bodies too large for SQLite: `body/{env}/{mailboxId}/{messageLocalId}/html.html`
- Attachments: `attachments/{env}/{mailboxId}/{messageLocalId}/{attachmentSha256}-{safeFilename}`
- Backup manifests: `backups/{env}/{yyyy-mm-dd}/{mailboxId}.manifest.json`
- Sent message bodies: `sent/{draftId}`
- Future/export path reserved in the implementation docs: `exports/{env}/{mailboxId}/{yyyy-mm-dd}/{exportId}.ndjson`

### Mailbox Durable Object SQLite — source of truth

Tables (see `src/do/mailbox-schema-content.ts`): `schema_migrations`, `mailbox_meta`,
`ingest_events`, `threads`, `messages`, `message_headers`, `attachments`, `labels`,
`message_labels`, `contacts`, `rules`, `outbound_drafts`, `jobs`, `realtime_events`, plus the
`message_fts` FTS5 virtual table. Transactional state also lives here: `api_keys`, `api_key_events`,
`api_key_usage` (per-minute rate and daily quota counters), `templates`, and
`transactional_requests` (with the `(key_id, client_idempotency_key)` unique idempotency index and
`mailbox_meta` send markers).

### D1 (`INDEX_DB`) — rebuildable index and ops log

- Provisioning/routing catalog: `domains`, `mailboxes`, `aliases`, `routing_rules`
- Cross-mailbox message summary: `message_index`
- Ingest audit mirror: `ingest_events`
- Outbound send audit: `outbound_sends` (UI/Telegram/MCP confirm-send ledger)
- Transactional projections: `transactional_api_keys`, `transactional_request_log` (keys/requests;
  redacted; non-authoritative)
- Operational log: `ops_events`

If D1 and the Durable Object disagree, the Durable Object wins. Repair D1 with
`POST /api/admin/reindex`.

## Data lifecycle, retention, privacy, and current limitations

### What is retained today

- Raw inbound MIME is retained in R2 until an operator deletes it or an R2 lifecycle rule removes
  it.
- Attachments and oversized HTML bodies are retained in R2 on the same basis.
- Backup manifests written by cron or `POST /api/admin/backups/run` are retained in R2 until an
  operator or lifecycle rule deletes them.
- Mailbox metadata, message rows, search index entries, drafts, and send audit rows remain in the
  mailbox Durable Object / D1 until the owner deletes the message forever (below).
- **Delete forever / Empty trash** is the one deletion path, and only for messages in the Trash
  (web owner session; not reachable over MCP). Per message it removes the DO rows (message,
  attachments, headers, labels, search entry; the conversation is recounted or removed), the R2
  objects it owns (raw MIME, stored HTML body, attachments — never one another message, attachment
  or draft file still points at), and the D1 rows keyed by it (`message_index`, `telegram_links`,
  `telegram_retained`). For a sent copy it also empties the draft it was sent from. It deliberately
  keeps: the DO `ingest_events` row (marked `error_code = 'purged'`, no content) so a re-delivery of
  the same email stays deleted; D1 `ingest_events` and `outbound_sends` (ids and status, no content;
  the send audit); the `send:`/`draft_sending:` markers that make confirm-send idempotent; contacts;
  D1 `approvals` (an agent send's frozen payload, kept as the owner's approval record); and any
  backup manifests already written. Telegram messages already posted in the chat are not edited.
  Large operations run in batches of 250 from the mailbox alarm; R2/D1 cleanup is a
  `purge_message_objects` job in the DO `jobs` table that retries every 5 minutes (24 attempts,
  then `status = 'failed'` with `last_error`, visible via the DO). Each finished operation writes one
  `mailbox.messages_purged` ops event with counts only. There is no automatic Trash expiry: Trash
  is kept until the owner empties it.

### What is not automated today

- No repo-managed R2 lifecycle policy is provisioned or enforced for raw MIME, attachments, sent
  bodies, or backup manifests.
- No full mailbox restore command exists.
- No user-facing export job exists, although the architecture and implementation docs reserve an
  export format/path.
- Per-message permanent deletion exists (Delete forever / Empty trash, above), but there is no
  whole-mailbox erasure workflow, and it does not touch backup manifests already written.
- No trash-retention timer (auto-empty after N days) or legal-hold model exists.

### Operator policy you need to decide explicitly

Before claiming a production-ready deployment, set and document your own values for:

- raw MIME retention window;
- attachment retention window;
- backup-manifest retention window;
- whether sent bodies in R2 follow the same or a shorter retention period;
- who can perform mailbox export and deletion, and how those requests are audited.

Recommended current posture until full deletion/export tooling exists: keep retention conservative,
apply explicit R2 lifecycle rules in your Cloudflare account, and document that mailbox deletion or
privacy erasure is currently a manual operator procedure that must include DO state, D1 rows, and
all related R2 prefixes.

### Manual delete/export/restore reality

- **Export:** there is no supported full-fidelity mailbox export command today. `export-index`
  exists only as an internal Durable Object path used for reindex/backup manifests, not as a
  customer-ready archive/export feature.
- **Restore:** there is no automated restore path from R2 backup manifests back into Durable
  Objects. Backup manifests are operational evidence and partial recovery material, not a turnkey
  disaster-recovery workflow.
- **Delete:** single messages are deleted from the web Trash ("Delete forever", "Empty trash").
  Whole-mailbox erasure is manual. If you perform it, you must identify and remove the DO
  state plus the corresponding D1 rows and R2 prefixes, and you should capture evidence of exactly
  what was deleted.

## Failure modes and runbook

| Symptom                                                                               | Cause                                                                                                                                                                                                                                                                                        | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue backlog growing                                                                 | Mailbox DO errors on ingest, or D1 index writes failing                                                                                                                                                                                                                                      | Check Queue metrics, tail Worker logs, inspect recent `ops_events`, and determine whether data is blocked in the Queue or only the D1 index is behind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| DLQ non-empty                                                                         | Poison messages or repeated transient failures                                                                                                                                                                                                                                               | Follow the DLQ procedure below. Do not replay blindly.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R2 write failure inside `email()`                                                     | Transient R2 issue while writing raw MIME                                                                                                                                                                                                                                                    | The handler must not enqueue without a successful raw R2 write. Let Email Routing retry/reject rather than creating partial state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D1 unavailable                                                                        | D1 outage or quota exhaustion                                                                                                                                                                                                                                                                | The mailbox Durable Object remains authoritative. Restore D1 service, then reindex affected mailboxes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Durable Object parse failure                                                          | MIME parser error on malformed/unusual message                                                                                                                                                                                                                                               | Message row remains with `parse_status='failed'` and the raw R2 key preserved. Review the failure in `ops_events`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Outbound send failure                                                                 | Provider rejection, size/recipient-limit violation, or crash mid-send                                                                                                                                                                                                                        | Inspect `outbound_sends.status`, `error_code`, and provider response context. Retry only after deciding whether the same idempotency key still represents the same logical send.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `outbound_sends` row stuck at `status='sending'`                                      | Crash/interruption mid-send                                                                                                                                                                                                                                                                  | The hourly cron sweep marks stale sends `unknown` with `error_code='stale_sending_timeout_needs_review'` and an `outbound_send.stale_reconciled` ops event. Treat that as manual-review-required, not proof the message did or did not send.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Transactional request stuck at `pending`                                              | Crash mid-send in the transactional path                                                                                                                                                                                                                                                     | The hourly cron and the Access-protected `POST /api/mailboxes/:mailboxId/transactional/reconcile-stale` both run `reconcileStaleTransactionalRequests`, marking rows `unknown` / `stale_reconciled`. Those rows are then eligible for delivery-event correlation like any other `unknown`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Transactional send returns `unknown`                                                  | Provider outcome is ambiguous (may have accepted before erroring)                                                                                                                                                                                                                            | Never auto-retried. Wait before acting: if the message did leave, the delivery event resolves the row on its own and a replay with the original idempotency key returns the real outcome. A row that stays `unknown` means "most likely nothing was sent" **only if that sender domain's feedback channel is live** — on a domain with no event subscription no event ever arrives for anything, so the silence says nothing at all. Check `deliveryFeedback` on the status response (or `dependencies.sendingFeedback` in `/api/health`) first: `live` means the silence is evidence, `never_observed`/`went_dark` means it is not and the row needs the provider console, not an inference. |
| A send returns `sent` but `delivery_status` stays null forever                        | Either the event has not arrived yet, the sender's domain has no Email Sending event subscription and never will produce one, or the recipient is a verified Email Routing destination address on the account (delivered through Email Routing, which emits no event: expected, not a fault) | These are indistinguishable from the status row alone, which is why the response carries `deliveryFeedback`. `unobserved` = wait. `never_observed` = the channel, not the message: create the subscription (`pnpm setup:sending … --apply`, or the `queues subscription create` command above) and note that events are not backfilled — sends made while the domain was dark stay null forever. `went_dark` = it used to work; check the subscription's destination queue, that the events consumer is deployed, and the DLQ.                                                                                                                                                                |
| `email_events.correlation_ambiguous` or `email_events.correlation_rejected` ops event | Two ambiguous sends to the same recipient from the same sender inside the same window, or a stale D1 projection disagreeing with the DO                                                                                                                                                      | Deliberate refusal to guess. The event goes to the DLQ; decide by hand which request it belonged to using the DO rows and the provider console. Both requests stay `unknown` until then.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `transactional.unknown_resolved` ops event                                            | An ambiguous send was settled from an observed delivery event                                                                                                                                                                                                                                | Informational. Check `resolvedVia` on the request: `envelope_correlation` means inferred, not provider-acknowledged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Perimeter misconfiguration                                                            | A route reachable without the auth perimeter enforcing it                                                                                                                                                                                                                                    | Treat as a security incident. Verify with an unauthenticated request: `/api/*` and `/mcp` must answer 401, never 200. The perimeter is in the worker now, so it is observable from outside — which is the reason it was moved there.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Telegram bot token set but no cards ever arrive                                       | The bridge is configured but not yet delivering: no chat adopted (nobody sent `/start` from an allowlisted account) and/or the worker has not observed its public origin yet, so the hourly `reconcileTelegramWebhook` skips registration                                                    | `GET /api/health` → `dependencies.telegram` reports `mode: "partial"` and `missing` names exactly which of the two it is waiting for. Load the authenticated UI once on the real hostname (the origin is only recorded from a request that cleared the auth perimeter, and the landing page does not make one — open a mailbox), send `/start` from an allowlisted account, then let the next hourly cron register the webhook.                                                                                                                                                                                                                                                               |
| Telegram webhook receives nothing                                                     | Something in front of the worker is answering `/telegram/webhook` instead of the handler                                                                                                                                                                                                     | `curl -si https://<host>/telegram/webhook` must return the handler's own 401, not a redirect. A redirect means a network-level perimeter was put back in front of the worker; Telegram cannot satisfy one, so every update dies at it. Confirm with `getWebhookInfo` — `last_error_message` shows what Telegram received.                                                                                                                                                                                                                                                                                                                                                                     |
| `telegram.topic_unavailable` in `ops_events`                                          | `createForumTopic` was refused for this chat                                                                                                                                                                                                                                                 | Usually the bot lacks `can_manage_topics` in the supergroup. The bridge already fell back to plain messages and replies still work by quoting the notification, so this is degradation, not breakage. Grant the permission, or leave it — a plain chat is a supported mode, not a misconfiguration.                                                                                                                                                                                                                                                                                                                                                                                           |
| `telegram.topic_recreated` in `ops_events`                                            | The mailbox's topic was deleted in Telegram                                                                                                                                                                                                                                                  | Self-healing: the stale mapping was dropped, the topic recreated and the card re-sent once. Repeated rows for the same mailbox mean someone is deleting topics faster than mail arrives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `telegram.notify_failed` in `ops_events`                                              | Telegram API error or rate limit while pushing a card                                                                                                                                                                                                                                        | The mail is already ingested and safe — only the notification was lost. Telegram allows roughly one message per second per chat; a burst of mail is the usual cause.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Need to rotate a secret                                                               | Routine hygiene or suspected leak                                                                                                                                                                                                                                                            | Rotate with `wrangler secret put`. Rotating `TELEGRAM_BOT_TOKEN` also rotates the derived webhook secret, so the hourly cron re-registers the webhook on its next run; rotating `TRANSACTIONAL_API_KEY_PEPPER` invalidates every existing transactional key. **`BETTER_AUTH_SECRET` is not in this class — see the row below before touching it.** Mailbox IDs are random rows in D1 and depend on no secret.                                                                                                                                                                                                                                                                                 |
| `/api/*` answers `503 auth_unavailable`, reason "Failed to decrypt private key"       | `BETTER_AUTH_SECRET` was rotated, orphaning what it encrypts at rest                                                                                                                                                                                                                         | That secret encrypts the `jwt()` signing key in `jwks` and enrolled TOTP secrets in `twoFactor`, so a rotation breaks the whole web perimeter — and silently, since nothing fails until the next sign-in. Recover by deleting the orphaned rows so a fresh keypair is minted: `wrangler d1 execute <index-db> --remote --command "DELETE FROM jwks"`. Then re-enrol every authenticator: the old TOTP secrets are unrecoverable. `pnpm setup:auth` refuses to replace an existing secret for this reason; `--rotate-secret` is the deliberate override.                                                                                                                                       |
| Local large-MIME smoke fails around 1 MiB                                             | Local Email Routing tooling limit                                                                                                                                                                                                                                                            | Expected local behavior; use a smaller fixture for local smoke and do not infer a production 25 MiB failure from it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Dead-letter queues

Every queue in this Worker has a dead-letter queue, and every dead-letter queue has a consumer:
`src/cloudflare/dlq-consumer.ts` writes one `ops_events` row per dead message
(`event_type='dlq.dead_letter'`, `severity='error'`, `subject` = the queue message id, payload
`{ queue, attempts, summary }`) and acks. Before that consumer existed a message that exhausted its
retries simply expired with the Queues retention window and left no trace anywhere an operator
would look. The tombstone is the trace.

The tombstone never stores the dead message's body. `summary` is an allow-list of identifiers per
known shape, because ops events describe events, not recipients or content:

| Body                                   | `summary` keeps                                                                                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Email Sending lifecycle event          | `kind: "email_event"`, `event_type`, `event_id`, `provider_message_id`, `to_domain` (the recipient's domain, never the address), plus `schema_valid: false` when the event failed the schema |
| Inbound envelope (`email.received.v1`) | `kind: "inbound"`, `traceId`, `mailboxId`, `rawR2Key`, `rawSha256`, `rawSize`, `recipientDomain`                                                                                             |
| Notification / card refresh            | `kind: "notify"`, `eventType`, `mailboxId`, `messageLocalId`, `threadId`, card `status`                                                                                                      |
| Anything else                          | `kind: "unrecognized"`, the body's type and its top-level key names only                                                                                                                     |

Addresses, subjects, snippets, SMTP responses and bodies are never written. Any identifier
containing `@` is dropped. The content is still where it already lived: raw MIME in R2 (use
`rawR2Key`), the conversation in the mailbox DO (use `mailboxId` plus `threadId`), the event in the
provider console (use `provider_message_id`).

Two properties are deliberate:

- **No automatic redelivery.** A DLQ consumer that re-enqueues resurrects exactly the loop the DLQ
  exists to end. Replay is a human decision, made after the cause is fixed.
- **The DLQ consumers have no DLQ of their own.** If D1 is down the tombstone write is retried
  (never acked — a death cannot be recorded in a ledger that is down), and once the retries are
  spent the message is lost. That is the honest end of the chain; another hop would only move the
  silence further away.

Duplicate tombstones are possible: if an ack is lost after the insert lands, the message is
redelivered and the row is written twice. Harmless, and not worth a read per dead message to
prevent.

### What a dead message means, per queue

| Queue                               | A dead message means                                                                                                                                                           | Replay stance                                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inbox-mcp-inbound` (→ `-dlq`)      | An accepted email whose raw MIME is in R2 but which is not indexed in the DO or D1: invisible mail. The most serious of the three.                                             | Recoverable but manual. The raw object is intact and the message carries a stable idempotency key, so a re-ingest updates rather than duplicates — but there is no replay endpoint, so it is a deliberate operator action after the cause is fixed. |
| `inbox-mcp-email-events` (→ `-dlq`) | A lost Email Sending lifecycle event: a delivery/bounce/complaint that never updated `outbound_sends` or the DO suppression list. Local state now disagrees with the provider. | Do not replay stale events blindly — a bounce replayed out of order can suppress a recipient on obsolete information. Cloudflare's account suppression list is upstream authoritative; reconcile against the provider console instead.              |
| `inbox-mcp-notify` (→ `-dlq`)       | A Telegram card that never arrived. The mail itself is ingested and safe; only the push was lost.                                                                              | Usually no replay: a late notification about mail already visible in the UI has little value. Fix the bridge (token, allowlist, chat adoption) and let the next message prove it.                                                                   |

## Replay procedure

Current limitation first: there is no implemented `POST /api/admin/dlq/replay` endpoint. Replay is
still a manual Cloudflare operation plus an operator validation pass.

1. Inspect the symptom:
   - check Queue/DLQ counts in Cloudflare;
   - query `ops_events` for `event_type='dlq.dead_letter'` (via `GET /api/admin/ops-events`) — the
     rows carry the queue, attempt count and a metadata-only summary of every dead message;
   - inspect `GET /api/admin/dlq` and recent Worker logs.
2. Classify the failure:
   - poison/schema bug;
   - transient dependency failure (D1/R2/provider);
   - auth/config error;
   - malformed but acceptable email that should remain `parse_status='failed'`.
3. Fix the underlying cause before replaying anything.
4. Confirm replay safety, using the per-queue stance above:
   - verify the affected messages already have stable idempotency keys;
   - verify a successful replay would update existing records rather than create duplicate message
     rows.
5. Replay from the Cloudflare Queue/DLQ tooling you operate with today.
6. Validate the result:
   - the message becomes visible or the intended failure state is recorded;
   - no duplicate `messages` row was created;
   - `message_index` is correct, or you run `POST /api/admin/reindex`;
   - `ops_events` reflects the recovery.

If you cannot prove replay safety, do not replay. Keep the payload for investigation and treat the
issue as unresolved.

### Replaying dead inbound mail: `pnpm replay:dlq`

For the inbound queue only. The tombstone keeps `mailboxId`, `rawR2Key`, `rawSha256` and the
recipient domain but not the recipient, sender or headers, so the script rebuilds each
`email.received.v1` payload from the raw MIME in R2 (recipient from Delivered-To / X-Original-To /
To matched against the mailbox's primary address and active aliases, sender from Return-Path else
From, `receivedAt` from the timestamp in the raw key), validates it against the production schema and
pushes it onto the inbound queue. Idempotency stays the consumer's: the key is rebuilt with
`inboundIdempotencyKey`.

```sh
pnpm replay:dlq --env dev --since 2026-11-14T00:00:00Z            # dry run (default), read-only
pnpm replay:dlq --env dev --since ... --until ... --mailbox mbx_...
CLOUDFLARE_API_TOKEN=... pnpm replay:dlq --env dev --since ... --apply   # Queues:Edit token
```

The dry run prints one row per dead message (date, mailbox, subject, `PUSH` or `SKIP — reason`).
Skipped: R2 object missing, sha256 mismatch, `ingest_events` already `processed` for the key, or
`message_index` already holding that `raw_sha256` for the mailbox. `--apply` pushes oldest first,
one at a time, and polls `message_index` for up to 30 s per message. Fix the cause first; bodies are
never printed.

## Operator session from the terminal

`pnpm operator` gives an operator (or an agent acting for one) an authenticated `/api/*` session
without a browser, by automating the pairing-code rescue rung:

```bash
pnpm operator login  --env dev --host <custom-host> [--email <owner>] [--ttl 10] [--label <task>]
pnpm operator whoami --host <custom-host>
pnpm operator logout --host <custom-host>
```

What `login` does, in order:

1. Generates a 256-bit hex code (`crypto.randomBytes`) and inserts it into
   `owner_pairing_codes` with `wrangler d1 execute <INDEX_DB name> --remote [--config
   wrangler.generated.<env>.json] --env <env>` (`--local` for a `localhost` host). `issued_by` is
   `cli:<label>`, the label sanitized to `[A-Za-z0-9._:-]`. The insert is guarded by
   `EXISTS (owner_identities WHERE kind='email' AND identity=<email>)`, because the pairing
   endpoint links whatever email it is handed as an owner; `--allow-new-owner` drops the guard for
   a genuine bootstrap.
2. Spends it at `POST /api/auth/pairing` with `Origin: https://<host>`, keeps only the
   `(__Secure-)better-auth.session_token` cookie, and confirms it with `GET
   /api/auth/get-session` (email must match).
3. Writes `{ host, cookie, createdAt, label, email, expiresAt }` to
   `~/.config/reccado/sessions/<host>.json` (0600; dir 0700; `$XDG_CONFIG_HOME` honoured). A
   session file with any group/other bit, or a symlink, is refused.

If anything after the insert fails, the code is force-expired (`UPDATE ... SET expires_at = now
WHERE consumed_at IS NULL`) and any session already created is signed out. `logout` calls
`POST /api/auth/sign-out` and deletes the file regardless, reporting both outcomes.

Known tradeoff: the code is passed to the wrangler child as `--command=<sql>`, so it is briefly
visible in the local process table. It is single-use, lives minutes at most, and is spent or
expired by the same command; `--file` would avoid it but loses the affected-row count the owner
guard needs.

Scripts should import `scripts/lib/operator-session.ts`: `requireSession(host)` /
`loadSession(host)`, then `operatorFetch(session, "/api/...", init)` or `operatorJson(...)`, which
add the cookie, the `Origin` header the CSRF check requires, and a JSON content-type, and throw
`OperatorAuthError` (with the login command in its message) on a 401.

## MCP clients, scopes and approvals

**Connecting (standard).** Nothing to run on the server: the user adds `https://<host>/mcp` in
their client — `claude mcp add --transport http reccado https://<host>/mcp`, claude.ai _Settings →
Connectors → Add custom connector → URL_, or the URL in Cursor/others. The client discovers
`/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server[/api/auth]`,
identifies itself by Client ID Metadata Document (CIMD, `MCP_CIMD_ENABLED=true` in `wrangler.jsonc`)
or, as a compatibility fallback, registers on `/api/auth/oauth2/register` (open DCR, 10/hour/IP,
https or loopback redirect URIs only, see `SECURITY.md`), then the browser shows the owner login and
the consent screen, where the scopes are chosen. Registrations appear as `mcp.client_registered` ops
events; the hourly cron deletes never-consented clients after 24 h (`sweptOAuthClients` in the
`cron.backup_sweep` event); the first consent sends a Telegram "Nueva app conectada" notice.

**Scopes at consent.** `mail:read`, `mail:draft` and `config:read` are pre-ticked. `mail:send`,
`mail:read:sensitive`, `keys:write`, `routing:write` and `domains:write` start unticked and the
server drops any that were not explicitly ticked; `mailboxes:write`, `templates:write` and
`suppressions:write` are offered unticked. Example, a _product maintenance client_ (an agent that
only keeps a product's templates and API keys in shape): tick `templates:write` and `keys:write`
(plus the pre-ticked `config:read` to list), leave `mail:read` off if it should not read inbound
mail. It sees only `manage_template`, `manage_api_key`, `restore`, `reconcile_stale` and the
`config:read` tools; template edits and `api_key_revoke`/`templates` apply directly (undo with
`restore`), while key create/rotate/scopes return an approval link. To load a product's whole
template file, use `manage_template` `sync` (one atomic call for up to 100 templates; pass
`source: {url, sha256}` pointing at the JSON file, e.g. a secret gist's raw URL, instead of the
bodies) and verify with `list_config` `templates: "summary"` (hashes, no bodies). A call outside the granted scopes
returns `insufficient_scope` naming the scope.

**Revoking an app.** The owner opens `/settings/agent-access` → _Connected agents_ and presses _Revoke_
(or runs the CLI below). Access JWTs already issued stay valid until they expire (≤ 3600 s).

**Clients (optional fallback).** With an operator session (previous section), pre-register a client
instead of relying on CIMD/self-registration:

```bash
pnpm operator mcp register [--name <name>] [--callback-port <port>] [--redirect-uri <uri> ...] --host <host>
pnpm operator mcp clients  --host <host>
pnpm operator mcp revoke <client_id> --host <host>
```

`register` creates a public PKCE client (default: Claude Code, callback port `33418`) and prints the
exact `claude mcp add --transport http reccado https://<host>/mcp --client-id … --callback-port …`
command. `clients` lists registered clients. `revoke` deletes a client's access tokens, refresh
tokens, consent and registration in one D1 batch.

**Approvals (irreversible / exfiltrating only).** `send`, aliases or forward/routing rules whose
destination is outside the owner's domains, `api_key_create`, `api_key_rotate`, `api_key_scopes`,
`suppression_remove`, `domain_add`, `domain_provision`, `domain_disable` and `address_route`
(`manage_routing` `route_address`: the web "Route it" for one address) create an intent (frozen
payload + `payload_hash`). Modern clients declaring `elicitation.form` get an inline form
(summary + approve/deny) and approve without leaving the client; clients declaring only URL
elicitation get `https://<host>/approve/<id>`, and legacy/no-elicitation clients get a pending
result with `intentId` + `approvalUrl`. The owner can approve on that page signed in as the owner
(Origin check, payload hash posted back) or in the inbox approvals pane; Telegram sends a notice
with the link, with no buttons (check the bridge with `pnpm operator telegram status`). API-key
secrets are shown once on the web page and are never part of inline form approvals or tool results.
Intents expire after 1 hour, are single use, and are kept as status rows for 30 days; up to 25
live pending intents are allowed per token subject. An `intent_stale` result means the draft
changed after the request: ask for a new send. Operations are one per call; there are no batches.
There is no passkey step: approval is as strong as the owner web session or the client's
user-submitted form decision. Modern clients declaring the Tasks extension (`0032`) can receive
approval-gated calls as durable tasks (`tasks/get` polls/reconciles, `tasks/update` submits the
decision, `tasks/cancel` withdraws a pending approval; secret-revealing API-key kinds stay web-only).
Clients declaring the Events extension can subscribe with `events/poll` / `events/stream` to
`mail.received` (metadata-only inbound mail), `approval.updated` (intent states) and `send.delivery`
(provider lifecycle events projected into `delivery_events` by the email-events consumer). Both
extensions validate scope and ownership per request. The structured message resource
`reccado://mailboxes/{mailboxId}/messages/{messageId}` uses the same redaction/audit as
`read_message`; raw MIME and attachments remain resource templates with private cache hints.
`manage_template sync` and `read_thread` emit progress notifications when a progress token is
supplied, and `/mcp` publishes server instructions describing the flows.

**Direct changes, restore and reconcile.** Every other write — templates, `api_key_templates`
(a key's allow-list, edited in place), `api_key_revoke`, mailbox kinds, internal aliases/rules,
`domain_update`, `restore`, `reconcile_stale`, `update_messages` — applies immediately with its scope
and returns `{status:"applied", result, snapshotIds}`; no Telegram notice. Deletes are soft
(`disabled`/`revoked`) and record an `admin.before_snapshot` in `ops_events`. `restore` takes that ops
event id and re-enables the mailbox, domain, alias, routing rule or template (restoring a forward to
an external destination needs approval); it requires the write scope of the snapshot's resource;
each snapshot is restorable once (it writes `restored:<snapshotId>`), and archived templates are not
restorable (create them again). `reconcile_stale` runs the transactional stale-request reconciliation;
its count is the approximate D1 projection and it never resends. If the worker dies in the middle of
an approved intent, it is left approved without a final report and is not retried: read
`result_json` / `ops_events`. `api_key_scopes` issues a replacement key and revokes the old one.

## Onboarding a product

`pnpm onboard` takes one product from "has a zone" to "has a support mailbox that receives and
replies as itself, templates, and stored API keys" from a single JSON manifest. It replaces the
hand-run sequence of `setup:sending` (twice, subdomain and apex), `MAIL_SENDING_DOMAINS`, Email
Routing rules, `POST /api/domains` / `mailboxes` / `aliases`, the template sync, key creation and
the 1Password item.

```bash
pnpm operator login --env dev --host <custom-host> --email <owner>
pnpm onboard --env dev --manifest ./onboard.json [--host <custom-host>]          # dry run
pnpm onboard --env dev --manifest ./onboard.json [--host <custom-host>] --apply  # perform
pnpm operator logout --host <custom-host>
```

The manifest (validated with zod before anything runs; relative paths resolve against the
manifest's directory; placeholder example in `examples/onboard/`):

```json
{
	"zone": "example.com",
	"zoneId": "<optional; else discovered>",
	"sending": {
		"subdomain": "send",
		"apex": true,
		"dmarc": { "policy": "none", "rua": "dmarc@example.com" }
	},
	"mailbox": {
		"address": "support@example.com",
		"displayName": "Example",
		"aliases": ["privacy@example.com"]
	},
	"templates": { "file": "./templates.json", "archiveMissing": false },
	"telegram": { "topicName": "example" },
	"keys": [
		{
			"name": "preview",
			"sender": "hello@send.example.com",
			"senderName": "Example",
			"scopes": ["transactional:send", "transactional:templates:use", "transactional:status"],
			"templates": "all",
			"recipientPolicy": "me@example.org,@example.com",
			"quotaMax": 50,
			"store": {
				"onePassword": { "vault": "Private", "title": "Example Reccado API key (preview)" }
			}
		}
	]
}
```

Rules checked up front: mailbox and aliases are on the zone; each key's `sender` is on a name
the manifest provisions (`send.<zone>`, or the apex when `apex` is true); `recipientPolicy`
passes `validateRecipientPolicy`; `templates: "all"` means every id in the templates file, an
explicit list must be ids from it; each key body is run through the create route's own schema.
`sending.subdomain: false` provisions the apex only. `dmarc.policy` is required, because the
apex has no safe default.

**Dry run by default.** Each step reads current state and reports `already`, `would do: <exact
action>` or `blocked: <reason>` plus a remedy. A dry run reads only: `wrangler` list/get
commands, public DNS over DoH (so no token is needed to verify SPF/DKIM/MX/DMARC), `GET`s on the
control plane, and `op item list` / `op item get --fields` for the `key id` and
`RECCADO_ENDPOINT` fields (never the credential). It writes nothing — no Cloudflare mutation, no
API write, no generated-config write, no 1Password write. `--apply` performs the missing steps and
reports `already | done | skipped | blocked | failed` (the vocabulary of `src/lib/provision.ts`);
a step that cannot run skips only its dependents. Exit status is non-zero when anything is
blocked, failed or skipped.

| Step                            | Checks                                                                                                                                                        | `--apply` does                                                                                                                                                                                                                                                                                                                        | Depends on                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `sending:<name>`                | Email Sending enabled; SPF, provider DKIM + MX and DMARC published exactly as `setup:sending` would leave them; all 6 lifecycle events reach the events queue | runs `pnpm setup:sending … --apply` (the one owner of those upserts), then re-verifies                                                                                                                                                                                                                                                | —                                                    |
| `config:MAIL_SENDING_DOMAINS`   | a deploy would ship every provisioned name                                                                                                                    | writes `wrangler.generated.<env>.json` through `scripts/lib/sending-config.ts` (same union / default-sender / allow-list rules as `setup:sending`)                                                                                                                                                                                    | `sending:*`                                          |
| `deployed:MAIL_SENDING_DOMAINS` | the live version of the Worker carries them                                                                                                                   | nothing: **onboard never deploys**; blocked with the `deploy:dev --dry-run` command                                                                                                                                                                                                                                                   | `config`                                             |
| `routing:enable`                | Email Routing enabled and `ready` on the zone                                                                                                                 | `wrangler email routing enable`                                                                                                                                                                                                                                                                                                       | —                                                    |
| `routing:<address>`             | an enabled literal `to:<address>` → `worker:<env worker>` rule, for the mailbox and each alias                                                                | creates only missing rules; a rule with the same matcher and another action (or disabled) is **blocked, never overwritten**; the catch-all is never touched                                                                                                                                                                           | `routing:enable`                                     |
| `domain`                        | registered, active, and its `zone_id` matches the zone                                                                                                        | `POST /api/domains`                                                                                                                                                                                                                                                                                                                   | —                                                    |
| `mailbox`                       | exists, active, owned by the signed-in owner, primary alias, display name                                                                                     | `POST /api/mailboxes` / `PATCH` display name                                                                                                                                                                                                                                                                                          | `domain`                                             |
| `alias:<address>`               | routes to this mailbox and is active                                                                                                                          | `POST /api/aliases`                                                                                                                                                                                                                                                                                                                   | `mailbox`                                            |
| `templates`                     | the active templates equal the file                                                                                                                           | `PUT …/transactional/templates` (an id archived on the server is reported blocked, never revived)                                                                                                                                                                                                                                     | `mailbox`                                            |
| `telegram:topic`                | only with a `telegram` block: `GET /api/telegram/status` shows a bound forum and the mailbox mapped as asked (`topicName` stored, or `adoptThreadId`)         | `POST /api/telegram/topics` (creates the named topic, or adopts the thread); any _other_ existing mapping is **blocked, never replaced** (the remedy prints the `--replace` command); no bridge, no bound chat, not a forum, or no `can_manage_topics` for a create are blocked with a remedy. `{}` names the topic after the mailbox | `mailbox`                                            |
| `key:<name>`                    | see below                                                                                                                                                     | mint + store, or fix `senderName` / the stored endpoint                                                                                                                                                                                                                                                                               | `mailbox`, `templates`, the sender's `sending:` step |

**Keys are idempotent through the store.** Keys have no name server-side, so the 1Password item
is the idempotency key: an item (exact title, in the vault) whose `key id` is `active` on this
mailbox and whose fixed fields (sender, scopes, allowlist, policy, quota) match the manifest is
`already`. No item: `--apply` mints exactly one key, re-checking the vault immediately before, and
writes the item JSON to a 0600 file in a fresh 0700 temp dir for `op item create --template
<file> --vault <v>`, deleting it in `finally` (the secret never goes in argv; `op`'s stdin mode is
not used because `op` ignores a non-FIFO stdin and would create an empty item). The item is API_CREDENTIAL with `credential` (concealed), `RECCADO_ENDPOINT`, `key id` and notes.
If storing fails the new key is revoked on the spot. An item whose key is revoked or missing, an
item with no `key id`, two items with the same title, or a live key whose fixed fields differ from
the manifest are all `blocked` with the remedy (delete the item and re-run, or revoke and re-mint)
— a second key is never minted silently. A key with no `store` is refused: its plaintext is shown
once, and a key that cannot be stored is a lost key. The plaintext is never printed.

**Tokens.** `wrangler login` covers every read and the Routing/Sending/subscription writes. DNS
writes happen inside `setup:sending` and need `CLOUDFLARE_API_TOKEN` (Zone · DNS · Edit); a
sending step with anything DNS-shaped missing is `blocked` without it rather than enabling a
name whose provider-created `p=reject` DMARC nobody chose. The zone id for `POST /api/domains`
comes from the manifest, else from an existing `email.sending` event subscription in the zone,
else from the Cloudflare API with the token.

**After it runs.** The summary prints each step, the `RECCADO_ENDPOINT`
(`https://<host>/v1/mailboxes/<id>/transactional/messages`) and where each key is stored. When
the generated config changed (or the live Worker lacks a name), it says a deploy is required and
prints `pnpm run deploy:dev --dry-run` then `pnpm run deploy:dev`. The integrator-facing side —
what the product does with the key — is in [`docs/INTEGRATING.md`](INTEGRATING.md).

## Moving the Telegram bridge to a forum

Everything here goes through `/api/telegram/*` with the operator session: the worker calls
Telegram with its own `TELEGRAM_BOT_TOKEN`, which is write-only and never leaves it. No step
needs raw D1, a second bot, or waiting for real mail. Every mutating command is a dry run unless
`--apply` is given.

**Apply D1 migration `0020_telegram_topic_name.sql` before deploying the code that ships these
commands** (`pnpm d1:migrate:dev`, or `d1:migrate:prod`): the card path reads
`telegram_topics.topic_name`, and without the column every forum card fails and is retried by the
notification queue. `pnpm run deploy` does not apply migrations.

```bash
pnpm operator login --env dev --host <custom-host> --email <owner>

# 1. Learn the bot (@username) and what it is bound to today.
pnpm operator telegram status --host <custom-host>

# 2. In Telegram: create the supergroup, turn on Topics, add @<bot username> as an
#    administrator with "Manage Topics". Get the chat id (-100...) from any message
#    link or from /id sent in the group.

# 3. Move the binding. The dry run checks with Telegram that the chat exists, is a
#    forum, and that the bot may post there, and prints current -> new.
pnpm operator telegram rebind --host <custom-host> --chat -100XXXXXXXXXX
pnpm operator telegram rebind --host <custom-host> --chat -100XXXXXXXXXX --apply

# 4. One topic per mailbox, named as you like (independent of the display name its
#    replies are signed with), or adopt a topic that already exists.
pnpm operator telegram topic hello@example.com --host <custom-host> --name "imsanti"
pnpm operator telegram topic hello@example.com --host <custom-host> --name "imsanti" --apply
pnpm operator telegram topic billing@example.com --host <custom-host> --adopt 42 --apply

# 5. Prove it: one labelled message per mailbox, checked against where it landed.
pnpm smoke:telegram --host <custom-host>
```

What each piece does, and why it is safe:

- **`status`** (`GET /api/telegram/status`) is read-only toward Telegram: `getMe`, `getChat`,
  `getChatMember`. It reports the bot id and username, the bound chat as stored
  (`telegram.chat_id`, `telegram.chat_is_forum`) and as Telegram sees it (with a warning when the
  stored forum flag disagrees — cards follow the stored flag), the bot's status and
  `can_manage_topics`, the webhook registration/observation the cron tracks, and each active
  mailbox's topic in the bound chat. Topics are always reported **unverified**: the only Bot API
  call that addresses a topic without posting is `editForumTopic`, which _renames_ it, so
  existence is checked by the delivery test instead.
- **`rebind`** (`POST /api/telegram/rebind {chatId, dryRun?}`) is the explicit override of the
  sticky `/start` adoption. It refuses a chat Telegram does not know (404), a channel, and a chat
  where the bot is not an administrator or a member/restricted bot with send rights (409
  `bot_not_eligible`); it stores the numeric id `getChat` returns (an `@username` works as input).
  `telegram.chat_id`, `telegram.chat_is_forum` and a `telegram.rebound` ops_event (old and new
  chat ids only) are written in one D1 batch. Nothing caches the binding, so the next update and
  the next card see the new chat; orders from the old chat are ignored from then on. The old
  chat's topic mappings are kept (the key is `(chat_id, mailbox_id)`), so rebinding back finds
  them. Mail held for a quiet-hours digest of the old chat is not moved. Re-running `rebind` on the
  chat already bound re-observes its forum flag — the way to pick up Topics being switched on.
- **`topic`** (`POST /api/telegram/topics {mailboxId, name?, adoptThreadId?, replace?, dryRun?}`)
  needs a bound forum (409 `no_chat_bound` / `chat_not_forum`; the forum flag is re-read with
  `getChat`). `--name` alone creates the topic (`createForumTopic`; the bot needs
  `can_manage_topics`, else 409 `topic_create_refused` and the remedy is to create it by hand and
  adopt it). `--adopt <threadId>` records an existing thread without creating anything — it cannot
  be verified from here, so run the smoke test after. The name is stored in
  `telegram_topics.topic_name` (migration `0020`); NULL keeps the old rule (display name, else the
  address). When a mapped topic is deleted in Telegram, the next card recreates it under the stored
  name. The same request again is `already`; a _different_ existing mapping is 409
  `topic_mapping_exists` unless `--replace`, and the replaced topic is left in Telegram, unused.
  `pnpm operator telegram topics` lists every mapping in every chat. Each write leaves a
  `telegram.topic_mapped` ops_event.
- **`smoke:telegram`** (`POST /api/telegram/test {mailboxId?}`) posts one message labelled
  "Reccado · prueba de entrega" per active mailbox (or `--mailbox`) through the send path real
  cards use, and compares the `message_thread_id` Telegram returns with the mapped topic —
  Telegram answers `ok: true` and files a message under General when the thread id is missing or
  wrong. Per mailbox: `delivered_to_topic`, `fell_back_to_general`, `delivered_to_chat` (the chat
  has no topics), or `failed` with the reason (no mapping, deleted topic, other thread). It writes
  no `telegram_links` row, so replying to a test message never becomes an email reply, and it never
  creates or forgets a topic. Exit status 1 unless every message landed where a card would.

`pnpm onboard` can do step 4 for a product's mailbox with a `telegram` block in the manifest
(see [Onboarding a product](#onboarding-a-product)).

## Transactional smoke test

`pnpm smoke:transactional` exercises the transactional API on a deployed environment through the
same HTTP surface people use: the operator session (`pnpm operator login`) for `/api/*` key and
template admin, and a Bearer key for the integrator's `/v1/*` calls. It exists because the unit
and integration suites call the mailbox Durable Object directly and so could not see the create-
key 500, the missing From display name, or the wildcard policy bug.

```bash
pnpm operator login --env dev --host <custom-host>
pnpm smoke:transactional --env dev --host <custom-host> --mailbox <mbx_...> \
  --sender <address on a verified sending domain> --to <recipient> \
  [--sender-name "Reccado smoke"] [--send] [--wait-delivery <seconds>]
pnpm operator logout --host <custom-host>
```

Without `--send` it checks the session (`get-session`) and that the mailbox answers
`GET .../transactional/api-keys`, prints the plan, and exits; nothing is created or sent. With
`--send`, each step prints `PASS`/`FAIL`/`WARN` with its evidence:

1. `POST .../templates` a throwaway `smoke-<ms>` template (unique token in the subject, `{{token}}`
   in both bodies).
2. `POST .../api-keys` a LIVE key: scopes `send`, `templates:use`, `status`; allowlist = that
   template; `recipientPolicy` = exactly `--to`; `quotaMax` 5; `expiresAt` now + 1h. Asserts 201,
   a `plaintextKey` in the body, and that `GET .../api-keys` lists it active.
3. `PATCH .../api-keys/:keyId { senderName }`; asserts both the PATCH and a re-read report it.
4. `POST /v1/.../messages` to `--to`; asserts 200 `sent` with a `providerMessageId`.
5. The identical request with the same `Idempotency-Key`; asserts the same `requestId` and
   `providerMessageId` (a real second send always gets a fresh `requestId`).
6. Same key, new `Idempotency-Key`, `to` = `smoke-reject@example.invalid`; asserts 403
   `not_allowed_by_policy` with no request reserved.
7. `GET /v1/.../messages/:requestId`; prints `status`, `deliveryStatus` and `deliveryFeedback`.
   With `--wait-delivery N` it polls every 5 s for a terminal delivery event. `delivered` passes,
   `bounced`/`complained`/`rejected`/`failed` fail, and **no event is a `FAIL` only when
   `deliveryFeedback.state` is `live`**; otherwise it is a `WARN` naming the liveness state,
   because silence on a domain without a working feedback channel says nothing about the message.
8. Always, even after a failure: revoke the key and archive the template. If either fails it
   prints the ids and `curl` commands (reading the cookie from the session file) to finish by hand.

It exits non-zero if any step failed. The plaintext key lives only in memory and is redacted from
every error. What it cannot check: the From display name and SPF/DKIM/DMARC are only visible in
the delivered message, so it ends with the `providerMessageId` and a reminder to confirm those in
the recipient's mailbox. Each `--send` run sends exactly one real message and leaves a revoked key
and an archived template in the mailbox's history.

## Admin/ops endpoints

All require an authenticated, authorized Access identity:

- `GET /api/admin/ops-events` — recent operational events (rejections, forwards, conflicts,
  backups, reindexes, stale-send reconciliations, transactional request outcomes).
- `GET /api/admin/dlq` — recent ingest failures recorded in D1. This is not a direct Cloudflare
  DLQ browser.
- `POST /api/admin/reindex` — rebuild a mailbox's `message_index` rows in D1 from Durable Object
  state.
- `POST /api/admin/backups/run` — trigger the same backup-manifest export path used by the hourly
  cron sweep.
- `GET /api/telegram/status`, `POST /api/telegram/rebind`, `GET|POST /api/telegram/topics`,
  `POST /api/telegram/test` — the Telegram bridge's operator surface (owner session; POSTs behind
  the Origin check). Driven by `pnpm operator telegram ...` and `pnpm smoke:telegram`; see
  [Moving the Telegram bridge to a forum](#moving-the-telegram-bridge-to-a-forum).

Transactional key management (create/list/revoke/rotate) and template CRUD are
`/api/mailboxes/:mailboxId/transactional/*` routes behind the same Access perimeter plus a
`mailboxes.owner_email` ownership check; the external send/status endpoints are
`/v1/mailboxes/:mailboxId/transactional/*` and use API-key auth instead.

## Evidence expectations for ops changes

When you change deployment, alerting, retention, auth, routing, DLQ handling, or backup behavior,
record at least:

- exact commands run;
- Worker name / URL / route tested;
- D1/R2/Queue/DLQ resource names and IDs touched;
- authenticated and unauthenticated health-check results;
- any mailbox IDs or test addresses used;
- queue backlog/DLQ before and after, if relevant;
- reindex/backup event evidence from `ops_events`, if relevant;
- explicit `PASS` or `FAIL`, with blockers called out exactly.
