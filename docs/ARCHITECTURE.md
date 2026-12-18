# Reccado Architecture

## Status

- Status: Tier A architecture plus an MCP endpoint (scoped read/draft/send-request/control-plane; approval only for irreversible actions) and the
  transactional API MVP are implemented in this repository; the rest of Tier B (EmailAgent,
  Vectorize/RAG, AI Gateway, long Workflow sagas) remains roadmap-only.
- Date: 2026-08-19 (updated from 2026-07-01 for the MCP endpoint and transactional API MVP).
- Source of truth: this repository's current docs and code (`README.md`, `docs/OPERATIONS.md`,
  `SECURITY.md`, `src/*`). Historical validation evidence lives in
  `docs/validation/PHASE0_VALIDATION.md` and `docs/validation/PHASE1_VALIDATION.md`.
- Scope: architecture/ADR context for the current product shape. This file is not a task list or a
  release checklist.

## Project Goal

Build a self-hosted, Cloudflare-maximalist inbox for Santi's app domains.

Tier A is a useful mailbox product without AI: receive, read, search, label, and send mail
across multiple domains.

Tier B adds Agents, MCP, and RAG on top for demos, reliability-audit material, and
agent-in-production learning. Tier B must not redefine Tier A's data model.

Current repo status:

- Tier A is the implemented product surface today: inbound Email Routing, mailbox Durable Objects,
  R2 raw storage, Queue ingest, D1 cross-mailbox index, realtime UI, and human-confirmed outbound
  send.
- An MCP endpoint (`/mcp`, OAuth 2.1 bearer tokens plus the owner registry) ships read, draft,
  send-request and control-plane tools behind fine-grained `resource:action` scopes (no `admin`); every send
  and a short list of irreversible / exfiltrating control-plane kinds need owner approval, inline
  through form elicitation or on `/approve/:id` with the owner web session (Telegram only
  notifies); all other writes apply directly and are undoable via `restore`. See `src/mcp/*`,
  `docs/plans/mcp-v2.md` and `SECURITY.md`.
- A transactional REST API MVP (`/v1/.../transactional/...`) ships scoped, mailbox-bound API keys
  for operator-authorized programmatic sends; see `docs/plans/transactional-api.md`,
  `src/do/transactional-*`, and `docs/OPERATIONS.md`.
- Tier B capabilities named in this document (`McpAgent`, Vectorize/RAG, AI Gateway model path,
  long Workflow sagas, EmailAgent drafting) are architectural roadmap items, not shipped features
  in the current repo.

## Non-Goals

- Do not build a general ESP, campaign tool, or Gmail replacement.
- Do not make the AI agent an autonomous sender.
- Do not use D1 as the authoritative mailbox database.
- Do not put Workflows in the normal inbound hot path.
- Do not choose Astro or Next.js for the app shell.
- Do not copy or redistribute mailflare code.
- Do not let this side project displace the current agent-reliability sales work.

## System Context and Constraints

The system receives email for Cloudflare-managed domains and exposes a web inbox, realtime
updates, mailbox search, outbound sending, and optional MCP/agent tools.

Cloudflare primitives in the base architecture:

- Workers for HTTP, API, Email Routing handlers, queue consumers, and framework runtime.
- Durable Objects with SQLite for per-mailbox state, local scheduling, and realtime.
- R2 for raw MIME, attachments, and export artifacts.
- Queues plus DLQ for production inbound ingest.
- D1 for cross-mailbox and control-plane indexes.
- Email Routing for inbound mail.
- Email Service / `send_email` binding for outbound mail.
- Better Auth (in-worker issuer) for private UI auth.
- Hibernatable WebSockets for cheap realtime connections.
- Workflows for long, recoverable sagas once those sagas exist.
- Tier B: Agents SDK, `McpAgent`, OAuth Provider, Workers AI, Vectorize, and AI Gateway.

Key constraints:

- Queue payloads must be metadata only. Raw MIME can be too large for Queue messages.
- Raw MIME and attachments belong in R2, not Durable Object SQLite.
- One mailbox maps to one Durable Object, giving private storage and compute locality.
- Durable Object Alarms are good for light mailbox-local work, but they are not a full Queue.
- D1 is rebuildable/control-plane state, not the trunk.
- Realtime should terminate at mailbox Durable Objects through hibernatable WebSockets.
- Workflows should be lazy: use them for imports, exports, reindexing, backups, and approval
  waits, not for normal receive-and-index ingest.

## Legal Boundary

The legal and technical base is Cloudflare `agentic-inbox`, which is Apache 2.0.

`mailflare` is source-available with a restrictive license. It can inform architecture
patterns only: Email Routing to Queue, queue-based parsing/retries, D1 control-plane indexes,
provisioning flows, and Workflow-shaped long jobs.

Do not copy mailflare source code, schema, text, or file structure. Reimplement any adopted
pattern from first principles.

## Final Architectural Verdict

- Durable Object plus SQLite per mailbox is the source of truth.
- R2 stores raw MIME, attachments, imports, exports, and other large blobs.
- Queue plus DLQ is recommended for production ingest.
- Durable Object plus Alarms is acceptable only as a v0 ultraminimal alternative.
- D1 is a cross-mailbox/control-plane index, not mailbox storage.
- Hibernatable WebSockets provide realtime inbox updates.
- Workflows stay lazy until a real long saga exists.
- Agents, MCP, and RAG are Tier B and sit above the mailbox core.

The mailbox Durable Object is the only component allowed to decide canonical mailbox state.
Other components may request changes, cache summaries, or orchestrate work.

## Component Responsibilities and Data Ownership

| Component              | Responsibility                                                  | Owns                    |
| ---------------------- | --------------------------------------------------------------- | ----------------------- |
| TanStack Start UI      | Inbox, compose, settings, admin screens                         | Client state only       |
| API Worker / Hono      | Auth checks, API shape, DO routing                              | No durable mailbox data |
| Email handler          | Validate inbound, write MIME to R2, enqueue metadata            | No parsed mail state    |
| Queue                  | Retryable ingest transport and DLQ                              | In-flight events only   |
| Mailbox Durable Object | Mailbox behavior, ingest, rules, outbox, realtime               | Canonical mailbox state |
| DO SQLite              | Messages, threads, labels, read state, drafts, FTS, idempotency | Per-mailbox tables      |
| R2                     | Raw MIME, attachments, imports, exports                         | Blob content            |
| D1                     | Domains, aliases, mailbox registry, global summaries            | Rebuildable indexes     |
| Workflows              | Durable orchestration for long jobs                             | Saga progress only      |
| Access/OAuth           | Identity and authorization envelope                             | Auth context            |
| Agents/MCP/RAG         | Drafting, search tools, semantic layer                          | Tier B derived state    |

## Inbound Email Flow

1. Cloudflare Email Routing receives mail for a configured domain.
2. The Email Routing Worker validates recipient domain, alias, and mailbox routing.
3. The handler computes stable metadata: mailbox ID, R2 key, message ID, hash, sender,
   recipients, and timestamp.
4. The handler writes the raw MIME body to R2.
5. The handler enqueues a small metadata event to Queue.
6. The Queue consumer routes the event to the target mailbox Durable Object.
7. The Durable Object checks idempotency before processing.
8. The Durable Object reads MIME from R2 and parses headers, body, references, and attachments.
9. The Durable Object writes normalized rows, FTS data, labels, threads, and attachment
   references to SQLite.
10. The Durable Object updates D1 with thin cross-mailbox summaries if needed.
11. The Durable Object emits realtime updates to connected clients.
12. Failures retry through Queue; terminal failures land in DLQ for inspection and replay.

For a personal v0, steps 5 through 7 can be replaced by a DO-local `pending_jobs` table plus
an Alarm loop. That keeps infrastructure smaller but moves retry, backoff, poison-message,
and DLQ behavior into application code.

```mermaid
flowchart LR
    sender(("External sender")) -->|SMTP| ER["Email Routing<br/>Worker: email handler"]
    ER -->|raw MIME bytes| R2[("R2<br/>raw MIME + attachments")]
    ER -->|metadata only, under 128 KiB| Q["Queue<br/>inbound-email"]
    Q -->|terminal failures| DLQ[("Dead Letter Queue")]
    Q --> DO["Mailbox Durable Object<br/>SQLite: messages · threads · FTS"]
    R2 -. fetch raw MIME to parse .-> DO
    DO -->|cross-mailbox index| D1[("D1<br/>domains · aliases · message_index")]
    DO -->|realtime push| WS["Hibernatable WebSocket"]
    API["Hono API Worker"] --> DO
    UI["TanStack Start UI"] -->|HTTP| API
    UI <-->|live updates| WS
```

## Outbound Email Flow

1. A user or authorized MCP/agent action creates a draft (an MCP draft is `origin='mcp'` until
   the owner edits it in the web, which takes it over as `origin='web'`; the `send` tool only
   creates an approval intent, never sends). An agent writes
   the body as plain text or as Markdown (`save_draft` `bodyMarkdown`); Markdown is rendered in
   the worker into a sanitised HTML part and a plain-text part from the same parse
   (`src/lib/markdown.ts`), and both are in the frozen payload the owner approves.
2. The mailbox Durable Object stores the draft and approval state.
3. Agent-created drafts never go out on the agent's word: the agent can never send; an
   agent-initiated send needs the hash-bound approval; the owner may send an agent-written draft
   directly with the owner web session, bound to the content they were shown (the web confirm-send
   carries the draft's `content_fingerprint`, the DO answers `draft_changed` on any difference);
   never from Telegram.
4. On approval, the Durable Object records an outbox attempt with an idempotency key.
5. Simple sends call the `send_email` binding under DO/API control.
6. Long sends with waits, retries, or policy checks use a Workflow and write results back to
   the Durable Object.
7. Sent content and attachments are stored or referenced in R2.
8. The Durable Object updates sent state, D1 summaries, and realtime clients.

Outbound mail must be auditable: who approved, what was sent, when it was sent, and what the
provider returned.

## Authentication and Security Model

- Better Auth inside the worker is the auth perimeter for a private single-operator UI: `/login`
  e-mail OTP with registration closed to the owner registry, MCP over OAuth, and the same
  pairing-code rescue Telegram uses. The issuer is observable in the worker's own code and logs —
  there is no unverifiable edge perimeter to trust.
- API routes map authenticated identities to allowed mailboxes and domains.
- Clients never choose Durable Object names directly without server-side authorization.
- Cross-mailbox D1 queries are filtered by caller permissions.
- R2 objects are private; downloads go through authorized Workers or signed access.
- Queue payloads contain metadata only, reducing sensitive content exposure in retry systems.
- Public or OSS multi-user MCP should use OAuth 2.1 style scopes per tool.
- MCP scopes are `resource:action` (`mail:read`, `mail:draft`, `mail:send`, `config:read`, `templates:write`, `keys:write`, …); there is no omnibus `admin`.
- The agent may read, draft and summarize, but it may not send, nor change the control plane,
  without the owner's approval (inline form elicitation when the client supports it, or owner web
  session on `/approve/:id` / in the inbox approvals pane; secret-revealing kinds on `/approve/:id`
  only) bound to the exact payload, for sends and the irreversible / exfiltrating control-plane
  kinds; other control-plane writes apply directly with their narrow scope and a before-snapshot
  (`restore` undoes them). The owner, in turn, may send an agent-written
  draft directly from the web composer (owner web session, bound to the content they were shown,
  `owner-web-send.v1` proof minted only by the web confirm-send route) or edit it, which takes it
  over from the agent; never from Telegram. Any human action outranks the agent's.
- Prompt-injection defenses wrap every email-to-agent path.
- Cloudflare API tokens for domain provisioning are narrow and environment-scoped.
- Secrets live in Cloudflare bindings or deployment secrets, not source files.
- Audit logs cover identity, mailbox mutations, outbound approvals, MCP calls, and agent drafts.
- The transactional API is an explicit human-created pre-authorization: an operator-issued,
  mailbox-bound API key sends template-based mail without a per-message confirm, while the
  UI/Telegram/MCP paths keep the human-confirm gate. See `SECURITY.md` and
  `docs/plans/transactional-api.md`.

## Why Not D1 as Trunk

D1 centralizes data that should be isolated per mailbox.

The mailbox domain is object-shaped: messages, rules, threads, read state, drafts, outbox,
idempotency records, local jobs, and realtime subscribers all belong together.

Durable Objects provide compute locality, private SQLite storage, Alarms, and WebSockets in
one place. D1 does not own local compute, scheduling, or realtime sessions.

D1 remains valuable as a rebuildable cross-mailbox/control-plane index.

## Why Not Astro or Next

Next.js is rejected because OpenNext adds weight and complexity for a Workers-native app that
must export Durable Objects, Queues, Email handlers, and Cron.

Astro is strong for content sites and is now Cloudflare-adjacent, but this product is a
stateful realtime dashboard with compose flows and heavy app state. Astro's content-first and
islands model is not the primary shape.

The Cloudflare/Astro relationship does not outweigh that model mismatch.

## Why TanStack Start

TanStack Start fits an interactive React app while targeting Cloudflare Workers.

It gives the project:

- React compatibility with the agentic-inbox base.
- A full-stack app model without adopting Next/OpenNext.
- A Workers deployment path.
- Room for a custom entrypoint exporting DOs, Queues, Email handlers, and Cron.
- A natural fit with TanStack Router/Query patterns for dashboard state.

Risk: TanStack Start maturity. Pin versions, spike WebSocket routing early, and make framework
upgrades deliberate.

## Operational Notes

- Use Queue plus DLQ for production ingest from day one.
- Keep Queue messages small and metadata-only.
- Configure Queue retries, batch size, concurrency, and DLQ alerting explicitly.
- Make ingest idempotent across Email Routing retries, Queue retries, and DLQ replay.
- Keep MIME parsing out of the Email Routing handler.
- Treat D1 global indexes as eventually consistent and repairable.
- Use R2 lifecycle policies once retention rules exist.
- Use Cron for global maintenance such as backup scans or index repair.
- Use DO Alarms for light mailbox-local jobs: digest, retention, wakeups, or v0 local queues.
- Add structured logs around inbound receipt, R2 writes, Queue enqueue, DO ingest, and send.
- Test hibernatable WebSockets early; framework routing can interfere with upgrades.
- Keep Workflows out until there is a real saga.
- Route Tier B model calls through AI Gateway for observability, caching, and rate limits.

## Risks

- TanStack Start may change before 1.0.
- WebSocket upgrades through the app framework may be fragile; direct DO routing mitigates it.
- A high-volume mailbox can become a Durable Object hot spot.
- D1 index drift can confuse global search unless repair jobs exist.
- MIME parsing edge cases can consume CPU and should be measured.
- Outbound sending to arbitrary recipients may require Workers Paid and must respect limits.
- DO+Alarms as a Queue replacement can grow into custom infrastructure.
- Legal hygiene matters: mailflare is pattern-only.
- Agentic features require strict send approval, tool scopes, and prompt-injection boundaries.

## Official Sources

- agentic-inbox base: https://github.com/cloudflare/agentic-inbox
- Durable Objects SQLite storage: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
- Durable Objects WebSockets and hibernation: https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- Durable Objects limits: https://developers.cloudflare.com/durable-objects/platform/limits/
- Email Service limits: https://developers.cloudflare.com/email-service/platform/limits/
- Email Service pricing: https://developers.cloudflare.com/email-service/platform/pricing/
- Queues batching, retries, and DLQ: https://developers.cloudflare.com/queues/configuration/batching-retries/
- Workflows: https://developers.cloudflare.com/workflows/
- Agents: https://developers.cloudflare.com/agents/
- TanStack Start on Cloudflare Workers: https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/
- Cloudflare acquisition of Astro: https://www.cloudflare.com/press/press-releases/2026/cloudflare-acquires-astro-to-accelerate-the-future-of-high-performance-web-development/
