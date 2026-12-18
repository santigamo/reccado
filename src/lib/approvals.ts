/**
 * Human approval of an agent-originated action: the owner approves either inline via an MCP
 * client's form elicitation or on the web at `/approve/:id` / the inbox approvals pane.
 *
 * The mailbox Durable Object remains the send authority. This module mints an
 * unguessable intent, renders only the frozen snapshot, and — after an owner
 * approval bound to that exact intent (id + payload_hash) — consumes the row once and hands the DO
 * a short-lived proof. No other caller can make an `mcp` draft send.
 *
 * Exported for the next task (the MCP `send` tool), which must not grow a second
 * copy of this:
 * - `createIntent`
 * - `getIntentStatus`
 * - `buildApprovalUrl`
 * - `notifyIntentCreated` lives in `src/telegram/notify.ts` and calls `buildApprovalUrl`.
 */

import {
	type ApprovalRow,
	consumeApproval,
	getApproval,
	getOutboundSendByIntentId,
	insertApprovalIntent,
	insertOpsEvent,
	listDomains,
	type OutboundSendRow,
} from "../db/d1";
import { AdminError } from "./admin/errors";
import {
	canonicalJson,
	controlPlaneKind,
	hashPayload,
	MCP_INTENT_TTL_MS,
	ownerForUser,
} from "./control-plane-intents";
import { ControlPlaneRefusal, renderWithSafetyNet } from "./control-plane-registry";
import { base64url, hmacSha256, timingSafeEqual } from "./crypto";
import { domainFromAddress } from "./email-headers";
import { getSendingFeedbackStatus } from "./feedback-liveness";
import { mailboxStub } from "./mailbox-stub";
import { confirmDraftSend } from "./outbound-send";
import { wrapOutgoingHtml } from "./rich-text";
import { classifySensitive } from "./sensitive-mail";

export { registerControlPlaneKind, requestControlPlaneChange } from "./control-plane-intents";

const MCP_TTL_MS = MCP_INTENT_TTL_MS;
const PROOF_TTL_MS = 60 * 1000;

export type IntentStatusName =
	"pending" | "approved" | "sent" | "denied" | "expired" | "stale" | "executed" | "failed";

/**
 * `text` (default) is a short line, `pre` is long/verbatim content shown in a scrollable
 * monospace block (never rendered as HTML), `list` is newline-separated items.
 */
export type IntentFieldFormat = "text" | "pre" | "list";
export type IntentField = { label: string; value: string; format?: IntentFieldFormat };
/** `address` names the recipient a per-recipient warning is about (send warnings only). */
export type IntentWarning = { code: string; message: string; address?: string };

export type IntentStatus = {
	status: IntentStatusName;
	send: {
		status: string;
		providerMessageId: string | null;
		errorCode: string | null;
	} | null;
	deliveryFeedback: { domain: string | null; state: string } | null;
	result?: {
		items: Array<{
			status: "executed" | "failed" | "not_run";
			result?: unknown;
			errorCode?: string;
			/** A kind's reasoned refusal (`ControlPlaneRefusal.detail`): why, and what to do. */
			detail?: Record<string, unknown>;
		}>;
	} | null;
};

export type IntentView = {
	id: string;
	kind: string;
	status: IntentStatusName;
	title: string;
	fields: IntentField[];
	warnings: IntentWarning[];
	payloadHash: string | null;
	expiresAt: string | null;
};

/** Where the owner approved: the web session on `/approve/:id` or an inline MCP client form. Telegram only notifies. */
export type ApprovalChannel = "web" | "mcp_client";

export type McpApprovalProof = {
	intentId: string;
	payloadHash: string;
	exp: number;
	sig: string;
};

export type FrozenSend = {
	payloadHash: string;
	stale: boolean;
	snapshot: Record<string, unknown>;
	seenAddresses: string[];
};

function randomId(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return base64url(bytes);
}

/**
 * HMAC key for the proof the DO checks. The auth secret wins when it is
 * configured. Tests leave that secret unset, so the local debug token is the
 * key only in that case — a configured auth secret is never interchangeable
 * with the debug token.
 */
export function approvalProofSecret(env: {
	BETTER_AUTH_SECRET?: string;
	PHASE0_DEBUG_TOKEN?: string;
}): string | null {
	const auth = env.BETTER_AUTH_SECRET?.trim();
	if (auth && auth.length >= 32) return auth;
	if (!auth) {
		const debug = env.PHASE0_DEBUG_TOKEN?.trim();
		if (debug && debug.length >= 16) return `debug:${debug}`;
	}
	return null;
}

function proofMessage(input: {
	intentId: string;
	mailboxId: string;
	draftId: string;
	payloadHash: string;
	exp: number;
}): string {
	return [
		"mcp-approval.v1",
		"passkey",
		input.intentId,
		input.mailboxId,
		input.draftId,
		input.payloadHash,
		String(input.exp),
	].join("\n");
}

export async function signMcpApprovalProof(
	secret: string,
	input: {
		intentId: string;
		mailboxId: string;
		draftId: string;
		payloadHash: string;
		exp: number;
	},
): Promise<McpApprovalProof> {
	const mac = await hmacSha256(secret, proofMessage(input));
	return {
		intentId: input.intentId,
		payloadHash: input.payloadHash,
		exp: input.exp,
		sig: base64url(mac),
	};
}

export async function verifyMcpApprovalProof(
	secret: string,
	input: McpApprovalProof & { mailboxId: string; draftId: string },
	now = Date.now(),
): Promise<boolean> {
	if (!Number.isFinite(input.exp) || input.exp <= now || input.exp > now + 2 * PROOF_TTL_MS) {
		return false;
	}
	const expected = await signMcpApprovalProof(secret, input);
	return timingSafeEqual(expected.sig, input.sig);
}

/**
 * Proof that the owner, with the owner web session on this origin, pressed Send
 * on a draft in the browser. Minted only by the web confirm-send route after the
 * session was re-read with the cookie cache off and the Origin matched; the MCP
 * facade has no code path that calls the signer. The mailbox DO accepts it in
 * place of an approval for an agent-written draft, and only when `fingerprint`
 * (the draft content the browser displayed, see `draftContentFingerprint` in the
 * mailbox DO) equals the content about to be sent. A different domain tag
 * ("owner-web-send.v1") keeps it from ever verifying as an approval proof.
 */
export type OwnerWebSendProof = {
	fingerprint: string;
	exp: number;
	sig: string;
};

function ownerWebSendMessage(input: {
	mailboxId: string;
	draftId: string;
	idempotencyKey: string;
	fingerprint: string;
	exp: number;
}): string {
	return [
		"owner-web-send.v1",
		input.mailboxId,
		input.draftId,
		input.idempotencyKey,
		input.fingerprint,
		String(input.exp),
	].join("\n");
}

export async function signOwnerWebSendProof(
	secret: string,
	input: {
		mailboxId: string;
		draftId: string;
		idempotencyKey: string;
		fingerprint: string;
		exp: number;
	},
): Promise<OwnerWebSendProof> {
	const mac = await hmacSha256(secret, ownerWebSendMessage(input));
	return { fingerprint: input.fingerprint, exp: input.exp, sig: base64url(mac) };
}

export async function verifyOwnerWebSendProof(
	secret: string,
	input: OwnerWebSendProof & { mailboxId: string; draftId: string; idempotencyKey: string },
	now = Date.now(),
): Promise<boolean> {
	if (!Number.isFinite(input.exp) || input.exp <= now || input.exp > now + 2 * PROOF_TTL_MS) {
		return false;
	}
	if (typeof input.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(input.fingerprint))
		return false;
	const expected = await signOwnerWebSendProof(secret, input);
	return timingSafeEqual(expected.sig, input.sig ?? "");
}

export function buildApprovalUrl(origin: string, intentId: string): string | null {
	const url = new URL(`/approve/${encodeURIComponent(intentId)}`, origin);
	if (url.origin !== origin || (url.protocol !== "https:" && url.hostname !== "localhost")) {
		return null;
	}
	return url.toString();
}

function bounded(value: string | null | undefined, max: number): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > max) return null;
	return trimmed;
}

export async function createIntent(
	env: Env,
	input: {
		kind: string;
		origin: "mcp" | "web" | "telegram";
		mailboxId: string;
		draftId: string;
		payloadHash: string;
		oauthClientId?: string | null;
		tokenSub?: string | null;
		tokenJti?: string | null;
	},
): Promise<{ id: string; expiresAt: string; kind: string; payloadHash: string }> {
	if (!/^[a-z][a-z0-9_]{0,31}$/.test(input.kind)) {
		throw new Error("invalid_intent_kind");
	}
	if (!/^[a-f0-9]{64}$/.test(input.payloadHash)) {
		throw new Error("invalid_payload_hash");
	}
	if (!input.mailboxId || !input.draftId) throw new Error("invalid_intent_target");
	const id = randomId();
	const expiresAt = new Date(Date.now() + MCP_TTL_MS).toISOString();
	await insertApprovalIntent(env.INDEX_DB, {
		token: id,
		kind: input.kind,
		origin: input.origin,
		mailboxId: input.mailboxId,
		draftId: input.draftId,
		payloadHash: input.payloadHash,
		expiresAt,
		oauthClientId: bounded(input.oauthClientId, 2048),
		tokenSub: bounded(input.tokenSub, 512),
		tokenJti: bounded(input.tokenJti, 512),
	});
	await recordEvent(env, id, "approval.created", {
		kind: input.kind,
		origin: input.origin,
		mailboxId: input.mailboxId,
		draftId: input.draftId,
		payloadHash: input.payloadHash,
	});
	return { id, expiresAt, kind: input.kind, payloadHash: input.payloadHash };
}

/** Atomically share the one live MCP send approval for a draft. */
export async function getOrCreatePendingIntent(
	env: Env,
	input: {
		kind: "send";
		origin: "mcp";
		mailboxId: string;
		draftId: string;
		payloadHash: string;
		oauthClientId?: string | null;
		tokenSub?: string | null;
		tokenJti?: string | null;
	},
): Promise<{ intent: { id: string; expiresAt: string; payloadHash: string }; created: boolean }> {
	if (!input.mailboxId || !input.draftId || !/^[a-f0-9]{64}$/.test(input.payloadHash))
		throw new Error("invalid_intent_target");
	const now = new Date().toISOString();
	const id = randomId();
	const expiresAt = new Date(Date.now() + MCP_TTL_MS).toISOString();
	await env.INDEX_DB.prepare(
		`UPDATE approvals SET consumed_at = ? WHERE kind = 'send' AND origin = 'mcp' AND mailbox_id = ? AND draft_id = ? AND consumed_at IS NULL AND decision IS NULL AND expires_at <= ?`,
	)
		.bind(now, input.mailboxId, input.draftId, now)
		.run();
	const inserted = await env.INDEX_DB.prepare(
		`INSERT INTO approvals (token, kind, origin, mailbox_id, draft_id, payload_hash, created_at, expires_at, oauth_client_id, token_sub, token_jti) VALUES (?, 'send', 'mcp', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
	)
		.bind(
			id,
			input.mailboxId,
			input.draftId,
			input.payloadHash,
			now,
			expiresAt,
			bounded(input.oauthClientId, 2048),
			bounded(input.tokenSub, 512),
			bounded(input.tokenJti, 512),
		)
		.run();
	const row = await env.INDEX_DB.prepare(
		`SELECT token, expires_at, payload_hash FROM approvals WHERE kind = 'send' AND origin = 'mcp' AND mailbox_id = ? AND draft_id = ? AND consumed_at IS NULL AND decision IS NULL`,
	)
		.bind(input.mailboxId, input.draftId)
		.first<{ token: string; expires_at: string; payload_hash: string }>();
	if (!row) throw new Error("intent_unavailable");
	const created = (inserted.meta?.changes ?? 0) === 1;
	if (created)
		await recordEvent(env, id, "approval.created", {
			kind: input.kind,
			origin: input.origin,
			mailboxId: input.mailboxId,
			draftId: input.draftId,
			payloadHash: input.payloadHash,
		});
	return {
		intent: { id: row.token, expiresAt: row.expires_at, payloadHash: row.payload_hash },
		created,
	};
}

/**
 * The owner acted on the draft themselves (took it over by editing it, or sent
 * it directly from the web): any send request still pending for it is consumed
 * without a decision, so it can never be approved afterwards and reads "stale".
 * Best effort and idempotent; the mailbox DO already refuses such a request on
 * its own (the frozen intent is stale or the draft is no longer open).
 */
export async function supersedePendingSendApprovals(
	env: Env,
	input: { mailboxId: string; draftId: string; reason: "owner_takeover" | "owner_direct_send" },
): Promise<string[]> {
	const now = new Date().toISOString();
	const result = await env.INDEX_DB.prepare(
		`UPDATE approvals SET consumed_at = ?
		 WHERE kind = 'send' AND mailbox_id = ? AND draft_id = ? AND consumed_at IS NULL AND decision IS NULL
		 RETURNING token`,
	)
		.bind(now, input.mailboxId, input.draftId)
		.all<{ token: string }>()
		.catch(() => null);
	const tokens = (result?.results ?? []).map((row) => row.token);
	for (const token of tokens)
		await recordEvent(env, token, "approval.superseded", {
			kind: "send",
			mailboxId: input.mailboxId,
			draftId: input.draftId,
			reason: input.reason,
		});
	return tokens;
}

async function recordEvent(
	env: Env,
	id: string,
	eventType: string,
	payload: Record<string, unknown>,
): Promise<void> {
	await insertOpsEvent(env.INDEX_DB, {
		id: `${eventType}:${id}`,
		event_type: eventType,
		severity: "info",
		subject: id,
		payload_json: JSON.stringify(payload),
	}).catch(() => undefined);
}

function sendOutcome(row: OutboundSendRow | null): IntentStatus["send"] {
	if (!row) return null;
	return {
		status: row.status,
		providerMessageId: row.provider_message_id,
		errorCode: row.error_code,
	};
}

async function feedbackFor(
	env: Env,
	fromAddress: string | null,
): Promise<IntentStatus["deliveryFeedback"]> {
	const domain = fromAddress ? domainFromAddress(fromAddress) : null;
	if (!domain) return { domain: null, state: "unobserved" };
	try {
		const status = await getSendingFeedbackStatus(env.INDEX_DB);
		const match = status.domains.find((item) => item.domain === domain);
		return { domain, state: match?.state ?? "unobserved" };
	} catch {
		return { domain, state: "unobserved" };
	}
}

export async function readFrozen(
	env: Env,
	mailboxId: string,
	draftId: string,
): Promise<FrozenSend | null> {
	const response = await mailboxStub(env, mailboxId).fetch(
		`https://mailbox-do/drafts/${encodeURIComponent(draftId)}/send-intent`,
	);
	if (!response.ok) return null;
	const body = (await response.json()) as {
		snapshot?: Record<string, unknown>;
		payload_hash?: string;
		stale?: boolean;
		seenAddresses?: string[];
	};
	if (!body.snapshot || typeof body.payload_hash !== "string") return null;
	return {
		snapshot: body.snapshot,
		payloadHash: body.payload_hash,
		stale: body.stale === true,
		seenAddresses: Array.isArray(body.seenAddresses)
			? body.seenAddresses.filter((value): value is string => typeof value === "string")
			: [],
	};
}

function stringField(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function stringList(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

/**
 * The only mail the page is allowed to show. Unknown keys — including anything
 * an agent might have stuffed in beside the snapshot — are dropped.
 */
export function fieldsFromSnapshot(snapshot: Record<string, unknown>): {
	fields: IntentField[];
	warnings: IntentWarning[];
	from: string | null;
	recipients: string[];
} {
	const identity = (snapshot.identity ?? {}) as Record<string, unknown>;
	const from = stringField(identity.from);
	const fromName = stringField(identity.fromName);
	const replyTo = stringField(identity.replyTo);
	const to = stringList(snapshot.to);
	const cc = stringList(snapshot.cc);
	const bcc = stringList(snapshot.bcc);
	const subject = stringField(snapshot.subject);
	const text = typeof snapshot.text === "string" ? snapshot.text : "";
	const html = typeof snapshot.html === "string" ? snapshot.html : "";
	const attachments = Array.isArray(snapshot.attachments) ? snapshot.attachments : [];
	const fields: IntentField[] = [{ label: "De", value: fromName ? `${fromName} <${from}>` : from }];
	if (replyTo) fields.push({ label: "Reply-To", value: replyTo });
	fields.push({ label: "Para", value: to.join(", ") });
	if (cc.length) fields.push({ label: "Cc", value: cc.join(", ") });
	if (bcc.length) fields.push({ label: "Cco", value: bcc.join(", ") });
	fields.push({ label: "Asunto", value: subject });
	fields.push({ label: "Mensaje", value: text });
	if (html) fields.push({ label: "HTML", value: html });
	if (attachments.length) {
		// One line per file: what the owner needs to judge it (name, type, size)
		// and the hash the approval is bound to. An agent can attach files, so
		// "2 attachments" would ask the owner to approve something they cannot see.
		const lines = attachments
			.map((item) => {
				if (!item || typeof item !== "object") return "";
				const file = item as Record<string, unknown>;
				const sha256 = stringField(file.sha256);
				if (!sha256) return "";
				// Control characters (a newline would forge a second row) never reach the page.
				const name = Array.from(stringField(file.filename), (ch) => {
					const code = ch.charCodeAt(0);
					return code < 0x20 || code === 0x7f ? " " : ch;
				})
					.join("")
					.trim();
				const type = stringField(file.contentType);
				const size = typeof file.size === "number" ? formatBytes(file.size) : "";
				return [name || "(unnamed)", type, size, `sha256 ${sha256}`].filter(Boolean).join(" · ");
			})
			.filter(Boolean);
		fields.push({
			label: "Adjuntos",
			value: lines.length ? lines.join("\n") : String(attachments.length),
		});
	}
	return { fields, warnings: [], from: from || null, recipients: [...to, ...cc, ...bcc] };
}

async function warningsForSend(
	env: Env,
	snapshot: Record<string, unknown>,
	seenAddresses: string[],
): Promise<IntentWarning[]> {
	const { from, recipients } = fieldsFromSnapshot(snapshot);
	const identity = (snapshot.identity ?? {}) as Record<string, unknown>;
	const replyTo = stringField(identity.replyTo).trim().toLowerCase();
	const warnings: IntentWarning[] = [];
	const domains = await listDomains(env.INDEX_DB).catch(() => []);
	const hosted = new Set(
		domains
			.filter((domain) => domain.status === "active")
			.map((domain) => domain.domain.toLowerCase()),
	);
	const seen = new Set(seenAddresses.map((address) => address.trim().toLowerCase()));
	for (const recipient of recipients.slice(0, 20)) {
		const address = recipient.trim().toLowerCase();
		const domain = domainFromAddress(address);
		if (domain && !hosted.has(domain)) {
			warnings.push({
				code: "external_recipient",
				message: `El destinatario ${address} está fuera de tus dominios.`,
				address,
			});
		}
		if (address && !seen.has(address)) {
			warnings.push({
				code: "never_seen_recipient",
				message: `Nunca has intercambiado correo con ${address} en este buzón.`,
				address,
			});
		}
	}
	if (replyTo && from && replyTo !== from.trim().toLowerCase()) {
		warnings.push({
			code: "reply_to_mismatch",
			message: "Reply-To no coincide con From.",
		});
	}
	const sensitive = classifySensitive({
		from,
		subject: stringField(snapshot.subject),
		text: typeof snapshot.text === "string" ? snapshot.text : null,
		html: typeof snapshot.html === "string" ? snapshot.html : null,
	});
	if (sensitive.kind) {
		warnings.push({
			code: "sensitive_content",
			message:
				"El mensaje parece contener un secreto (código, enlace de acceso o restablecimiento). Revísalo antes de enviarlo.",
		});
	}
	return warnings;
}

type RenderInput = {
	snapshot: Record<string, unknown> | null;
	warnings: IntentWarning[];
};

const renderers: Record<string, (input: RenderInput) => { title: string; fields: IntentField[] }> =
	{
		send: (input) => ({
			title: "Revisar envío",
			fields: input.snapshot ? fieldsFromSnapshot(input.snapshot).fields : [],
		}),
	};

function renderKind(kind: string, input: RenderInput): { title: string; fields: IntentField[] } {
	return (renderers[kind] ?? (() => ({ title: "Solicitud", fields: [] })))(input);
}

function expiredStatus(): IntentStatus {
	return { status: "expired", send: null, deliveryFeedback: null };
}

/**
 * What a caller already read for this request, so one render does not read the
 * D1 row or the frozen snapshot (a mailbox DO round trip) twice. `frozen`
 * undefined means "not read yet"; null means "read, and there is none".
 */
type Preloaded = { row: ApprovalRow | null; frozen?: FrozenSend | null };

export async function getIntentStatus(
	env: Env,
	id: string,
	preloaded?: Preloaded,
): Promise<IntentStatus> {
	const row = preloaded ? preloaded.row : await getApproval(env.INDEX_DB, id);
	if (!row) return expiredStatus();
	if (row.kind !== "send" && controlPlaneKind(row.kind)) {
		const stored = await controlData(env, id);
		if (row.decision === "denied") return { status: "denied", send: null, deliveryFeedback: null };
		if (stored?.result_json) {
			const result = JSON.parse(stored.result_json) as NonNullable<IntentStatus["result"]>;
			return {
				status: result.items.some((item) => item.status === "failed") ? "failed" : "executed",
				send: null,
				deliveryFeedback: null,
				result,
			};
		}
		if (row.decision === "approved")
			return { status: "approved", send: null, deliveryFeedback: null };
		if (new Date(row.expires_at).getTime() <= Date.now()) return expiredStatus();
		if (
			!stored?.payload_json ||
			!row.payload_hash ||
			!(await payloadMatches(stored.payload_json, row.payload_hash))
		)
			return { status: "stale", send: null, deliveryFeedback: null };
		return { status: "pending", send: null, deliveryFeedback: null };
	}
	const send = await getOutboundSendByIntentId(env.INDEX_DB, id).catch(() => null);
	let from: string | null = null;
	let frozen: FrozenSend | null = null;
	if (row.kind === "send" && row.mailbox_id && row.draft_id) {
		frozen =
			preloaded?.frozen !== undefined
				? preloaded.frozen
				: await readFrozen(env, row.mailbox_id, row.draft_id).catch(() => null);
		from = frozen ? fieldsFromSnapshot(frozen.snapshot).from : null;
	}
	const deliveryFeedback = await feedbackFor(env, from);
	if (row.decision === "denied") {
		return { status: "denied", send: sendOutcome(send), deliveryFeedback };
	}
	if (send?.status === "sent") {
		return { status: "sent", send: sendOutcome(send), deliveryFeedback };
	}
	if (row.decision === "approved") {
		return { status: "approved", send: sendOutcome(send), deliveryFeedback };
	}
	if (new Date(row.expires_at).getTime() <= Date.now()) {
		await recordEvent(env, row.token, "approval.expired", { kind: row.kind });
		return { status: "expired", send: sendOutcome(send), deliveryFeedback };
	}
	// Consumed without a decision: superseded by the owner (they took the draft
	// over, or sent it themselves from the web). Never approvable again.
	if (row.kind === "send" && row.consumed_at) {
		return { status: "stale", send: null, deliveryFeedback };
	}
	if (
		row.kind === "send" &&
		(!frozen || frozen.stale || !row.payload_hash || frozen.payloadHash !== row.payload_hash)
	) {
		return { status: "stale", send: null, deliveryFeedback };
	}
	return { status: "pending", send: null, deliveryFeedback };
}

export async function getIntentView(
	env: Env,
	id: string,
	actor: { userId: string },
): Promise<IntentView> {
	return (await buildView(env, id, actor.userId)).view;
}

/**
 * The same view, plus the frozen send snapshot it was rendered from (null for a
 * control-plane kind or a send whose snapshot is gone), read once. For the
 * inbox queue, which lays the snapshot out itself.
 */
export async function getIntentViewWithSnapshot(
	env: Env,
	id: string,
	actor: { userId: string },
): Promise<{ view: IntentView; frozen: FrozenSend | null }> {
	return buildView(env, id, actor.userId);
}

/**
 * The HTML part of a send request exactly as it would leave, for the owner to
 * see rendered (in the same sandboxed frame as a received message). Only for a
 * snapshot that is still the one the request was frozen with: a stale or
 * swapped draft has no preview. `expectedHash`, when given, must equal the
 * request's payload_hash, so a page renders the body of the very payload it
 * will POST back for approval. Null when there is nothing to show; the caller
 * answers 404. The body comes back unprepared: the route runs it through
 * prepareEmailHtml like any framed mail.
 */
export async function approvalPreviewHtml(
	env: Env,
	id: string,
	userId: string,
	expectedHash?: string | null,
): Promise<string | null> {
	const row = await getApproval(env.INDEX_DB, id);
	if (row?.kind !== "send" || !row.mailbox_id || !row.draft_id || !row.payload_hash) return null;
	// Multi-owner safety, as on approve: only the owner whose token created it.
	if (row.token_sub && row.token_sub !== userId) return null;
	if (expectedHash && !timingSafeEqual(expectedHash, row.payload_hash)) return null;
	const frozen = await readFrozen(env, row.mailbox_id, row.draft_id).catch(() => null);
	if (!frozen || frozen.stale || frozen.payloadHash !== row.payload_hash) return null;
	const html = frozen.snapshot.html;
	if (typeof html !== "string" || !html) return null;
	return wrapOutgoingHtml(html);
}

/**
 * The same server-rendered view for the Telegram notice. There is no web session there, so
 * control-plane fields render as the owner whose token created the intent.
 */
export async function getIntentCard(env: Env, id: string): Promise<IntentView> {
	const row = await getApproval(env.INDEX_DB, id);
	return (await buildView(env, id, row?.token_sub ?? null)).view;
}

async function buildView(
	env: Env,
	id: string,
	userId: string | null,
): Promise<{ view: IntentView; frozen: FrozenSend | null }> {
	const row = await getApproval(env.INDEX_DB, id);
	if (!row) {
		return {
			view: {
				id,
				kind: "send",
				status: "expired",
				title: "Solicitud caducada",
				fields: [],
				warnings: [],
				payloadHash: null,
				expiresAt: null,
			},
			frozen: null,
		};
	}
	// Read once; the status below is computed from the same row and snapshot.
	const frozen =
		row.kind === "send" && row.mailbox_id && row.draft_id
			? await readFrozen(env, row.mailbox_id, row.draft_id).catch(() => null)
			: null;
	const status = await getIntentStatus(env, id, { row, frozen });
	let warnings =
		row.kind === "send" && frozen
			? await warningsForSend(env, frozen.snapshot, frozen.seenAddresses)
			: [];
	let rendered = renderKind(row.kind, {
		snapshot: frozen?.snapshot ?? null,
		warnings,
	});
	const definition = controlPlaneKind(row.kind);
	if (definition && status.status === "pending") {
		try {
			if (!userId) throw new AdminError("Forbidden", "forbidden", 403);
			const data = await controlData(env, id);
			const actorAuth = await ownerForUser(env, userId);
			const payload: unknown = JSON.parse(data?.payload_json ?? "null");
			const part = await renderWithSafetyNet(
				definition,
				env,
				actorAuth,
				definition.validate(payload),
			);
			rendered = { title: part.title, fields: part.fields };
			warnings = part.warnings;
		} catch {
			status.status = "stale";
		}
	} else if (
		definition?.describeOutcome &&
		status.result?.items[0] &&
		userId &&
		(!row.token_sub || row.token_sub === userId)
	) {
		// Decided: the kind may tell the owner who could approve it what was asked and what came of it.
		try {
			const data = await controlData(env, id);
			const payload = JSON.parse(data?.payload_json ?? "null") as Record<string, unknown>;
			if (payload && typeof payload === "object")
				rendered = {
					...rendered,
					fields: definition.describeOutcome(payload, status.result.items[0]),
				};
		} catch {
			// Nothing to add: the status card still says what happened.
		}
	}
	return {
		view: {
			id: row.token,
			kind: row.kind,
			status: status.status,
			title: rendered.title,
			fields: rendered.fields,
			warnings,
			payloadHash: status.status === "pending" ? row.payload_hash : null,
			expiresAt: row.expires_at,
		},
		frozen,
	};
}

/**
 * Human approval of one intent.
 *
 * `payloadHash` is what the approver was shown (web page / inline form; the web route posts the
 * hash the page rendered). It must equal the stored hash, so an approval can never apply to a
 * payload other than the one rendered. `approver` is the owner's user id; the caller is
 * responsible for authenticating it (owner web session on the web route, or the MCP token's
 * owner principal after a user-submitted form decision in the MCP handler). The agent itself
 * has no way to approve: only an owner-authenticated web session or the client's form response
 * reaches this function.
 */
export async function approveIntent(
	env: Env,
	input: {
		id: string;
		payloadHash: string;
		channel: ApprovalChannel;
		approver: string;
	},
): Promise<IntentStatus & { error?: string; reveal?: IntentField[]; resolved?: boolean }> {
	const row = await getApproval(env.INDEX_DB, input.id);
	if (!row?.payload_hash || (row.kind === "send" && (!row.mailbox_id || !row.draft_id))) {
		return { ...expiredStatus(), error: "expired" };
	}
	if (row.consumed_at || row.decision) {
		return { ...(await getIntentStatus(env, input.id)), resolved: true };
	}
	if (new Date(row.expires_at).getTime() <= Date.now()) {
		await recordEvent(env, row.token, "approval.expired", { kind: row.kind });
		return { ...(await getIntentStatus(env, input.id)), error: "expired" };
	}
	if (!timingSafeEqual(input.payloadHash, row.payload_hash)) {
		return { status: "stale", send: null, deliveryFeedback: null, error: "stale" };
	}
	// Multi-owner safety: an MCP intent is approved only by the owner whose token created it.
	if (row.token_sub && row.token_sub !== input.approver) {
		return { ...(await getIntentStatus(env, input.id)), error: "forbidden" };
	}
	// A kind whose execute result carries a one-time secret must be approved on the web page,
	// where the owner's HTTP response can show it once; an inline MCP approval would discard it.
	if (input.channel === "mcp_client" && controlPlaneKind(row.kind)?.redact) {
		return { ...(await getIntentStatus(env, input.id)), error: "forbidden" };
	}
	// The owner a control-plane change executes as: the web approver.
	const actorUserId = input.approver;
	if (row.kind === "send") {
		const frozen = await readFrozen(env, row.mailbox_id!, row.draft_id!).catch(() => null);
		if (!frozen || frozen.stale || frozen.payloadHash !== row.payload_hash) {
			return { status: "stale", send: null, deliveryFeedback: null, error: "stale" };
		}
	} else if (controlPlaneKind(row.kind)) {
		const stored = await controlData(env, row.token);
		if (!stored?.payload_json || !(await payloadMatches(stored.payload_json, row.payload_hash)))
			return { status: "stale", send: null, deliveryFeedback: null, error: "stale" };
		try {
			if (!actorUserId) throw new AdminError("Forbidden", "forbidden", 403);
			const actor = await ownerForUser(env, actorUserId);
			const definition = controlPlaneKind(row.kind)!;
			const parsed: unknown = JSON.parse(stored.payload_json);
			await definition.render(env, actor, definition.validate(parsed));
		} catch {
			return { ...(await getIntentStatus(env, input.id)), error: "forbidden" };
		}
	} else {
		return { ...(await getIntentStatus(env, input.id)), error: "unsupported_kind" };
	}
	const won = await consumeApproval(env.INDEX_DB, row.token, "approved");
	if (!won) return { ...(await getIntentStatus(env, input.id)), resolved: true };
	await recordEvent(env, row.token, "approval.approved", {
		kind: row.kind,
		channel: input.channel,
		approver: input.approver,
		payloadHash: row.payload_hash,
		oauthClientId: row.oauth_client_id ?? null,
		tokenSub: row.token_sub ?? null,
		tokenJti: row.token_jti ?? null,
	});
	if (row.kind === "send") return dispatchSend(env, row);
	return dispatchControl(env, row, actorUserId!, {
		channel: input.channel,
		approver: input.approver,
	});
}

async function controlData(
	env: Env,
	id: string,
): Promise<{ payload_json: string | null; result_json: string | null } | null> {
	return env.INDEX_DB.prepare("SELECT payload_json, result_json FROM approvals WHERE token = ?")
		.bind(id)
		.first();
}
async function payloadMatches(json: string, hash: string): Promise<boolean> {
	try {
		return canonicalJson(JSON.parse(json)) === json && (await hashPayload(json)) === hash;
	} catch {
		return false;
	}
}
async function dispatchControl(
	env: Env,
	row: ApprovalRow,
	userId: string,
	approval: { channel: ApprovalChannel; approver: string },
): Promise<IntentStatus & { reveal?: IntentField[] }> {
	const definition = controlPlaneKind(row.kind)!;
	const stored = await controlData(env, row.token);
	if (
		!stored?.payload_json ||
		!row.payload_hash ||
		!(await payloadMatches(stored.payload_json, row.payload_hash))
	) {
		await env.INDEX_DB.prepare("UPDATE approvals SET result_json = ? WHERE token = ?")
			.bind(
				JSON.stringify({ items: [{ status: "failed", errorCode: "payload_mismatch" }] }),
				row.token,
			)
			.run();
		return getIntentStatus(env, row.token);
	}
	const parsed: unknown = JSON.parse(stored.payload_json);
	const results: NonNullable<IntentStatus["result"]>["items"] = [];
	const principal = {
		kind: row.kind,
		intent_id: row.token,
		oauth_client_id: row.oauth_client_id ?? null,
		token_sub: row.token_sub ?? null,
		token_jti: row.token_jti ?? null,
		approver_user_id: userId,
		approval_channel: approval.channel,
		approver: approval.approver,
	};
	let failed = false;
	const reveal: IntentField[] = [];
	try {
		const actor = await ownerForUser(env, userId);
		const result = await definition.execute(env, actor, definition.validate(parsed));
		// One-time secrets go only to the approving owner's HTTP response, never into result_json.
		const split = definition.redact ? definition.redact(result) : { stored: result };
		reveal.push(...(split.secrets ?? []));
		results.push({ status: "executed", result: split.stored });
	} catch (error) {
		failed = true;
		results.push({
			status: "failed",
			errorCode: error instanceof AdminError ? error.code : "execution_failed",
			...(error instanceof ControlPlaneRefusal ? { detail: error.detail } : {}),
		});
	}
	await env.INDEX_DB.prepare("UPDATE approvals SET result_json = ? WHERE token = ?")
		.bind(JSON.stringify({ items: results }), row.token)
		.run();
	// Attribution: which client/token asked for this change and which owner approved it.
	await insertOpsEvent(env.INDEX_DB, {
		id: `approval.executed:${row.token}`,
		event_type: "approval.executed",
		severity: failed ? "warning" : "info",
		subject: row.token,
		payload_json: JSON.stringify({
			...principal,
			outcomes: results.map((item) => item.status),
		}),
	}).catch(() => undefined);
	const status = await getIntentStatus(env, row.token);
	return reveal.length ? { ...status, reveal } : status;
}

async function dispatchSend(
	env: Env,
	row: ApprovalRow,
): Promise<IntentStatus & { error?: string }> {
	if (row.kind !== "send" || !row.mailbox_id || !row.draft_id || !row.payload_hash) {
		return { ...(await getIntentStatus(env, row.token)), error: "unsupported_kind" };
	}
	const result = await confirmDraftSend(env, {
		mailboxId: row.mailbox_id,
		draftId: row.draft_id,
		attemptKey: row.token,
		approvalMode: "human_confirmed",
		expectedPayloadHash: row.payload_hash,
		approval: {
			intentId: row.token,
			payloadHash: row.payload_hash,
			oauthClientId: row.oauth_client_id ?? null,
			tokenSub: row.token_sub ?? null,
			tokenJti: row.token_jti ?? null,
		},
	});
	const status = await getIntentStatus(env, row.token);
	if (result.body.error === "intent_stale") return { ...status, status: "stale", error: "stale" };
	if (result.body.sent !== true && result.body.status !== "sent") {
		return {
			...status,
			error: typeof result.body.error === "string" ? result.body.error : "not_sent",
		};
	}
	return status.status === "sent" ? status : { ...status, status: "sent" };
}

export async function denyIntent(
	env: Env,
	id: string,
	by?: { channel: ApprovalChannel; approver: string },
): Promise<IntentStatus> {
	const row = await getApproval(env.INDEX_DB, id);
	if (!row) return expiredStatus();
	if (row.consumed_at || row.decision) return getIntentStatus(env, id);
	if (new Date(row.expires_at).getTime() <= Date.now()) {
		await recordEvent(env, row.token, "approval.expired", { kind: row.kind });
		return getIntentStatus(env, id);
	}
	const won = await consumeApproval(env.INDEX_DB, id, "denied");
	if (!won) return getIntentStatus(env, id);
	await recordEvent(env, id, "approval.denied", {
		kind: row.kind,
		channel: by?.channel ?? null,
		approver: by?.approver ?? null,
	});
	return getIntentStatus(env, id);
}
