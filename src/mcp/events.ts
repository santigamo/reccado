import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { getApproval, listMailboxesByOwner } from "../db/d1";
import { getIntentStatus, type IntentStatusName } from "../lib/approvals";
import { isInstanceAuthSender } from "../lib/auth-mail";
import { classifySensitive, redactSensitive } from "../lib/sensitive-mail";
import type { McpSendAuth } from "./types";

const MAIL_POLL_MS = 10_000;
const APPROVAL_POLL_MS = 5_000;
const DELIVERY_POLL_MS = 10_000;

const INTENT_STATUSES = new Set<IntentStatusName>([
	"pending",
	"approved",
	"sent",
	"denied",
	"expired",
	"stale",
	"executed",
	"failed",
]);

const MAIL_PAYLOAD = z.object({
	mailboxId: z.string(),
	messageId: z.string(),
	threadId: z.string(),
	fromAddr: z.string(),
	subject: z.string().nullable(),
	receivedAt: z.string(),
	hasAttachments: z.boolean(),
});

const APPROVAL_PAYLOAD = z.object({
	intentId: z.string(),
	kind: z.string(),
	status: z.string(),
	expiresAt: z.string(),
});

const DELIVERY_PAYLOAD = z.object({
	intentId: z.string(),
	mailboxId: z.string(),
	providerMessageId: z.string(),
	eventType: z.string(),
	deliveryStatus: z.string(),
	recipient: z.string(),
	occurredAt: z.string(),
});

type MailCursor = [receivedAt: string, mailboxId: string, messageId: string];

function parseMailCursor(raw: string): MailCursor {
	try {
		const value: unknown = JSON.parse(raw);
		if (
			Array.isArray(value) &&
			value.length === 3 &&
			value.every((part) => typeof part === "string")
		)
			return value as MailCursor;
	} catch {
		// Fall through to the shared error.
	}
	throw new EventsError("invalidParams", "Invalid mail cursor");
}

function mailCursorString(cursor: MailCursor): string {
	return JSON.stringify(cursor);
}

function parseDeliveryCursor(raw: string): number {
	if (!/^(0|[1-9]\d*)$/.test(raw))
		throw new EventsError("invalidParams", "Invalid delivery cursor");
	const value = Number(raw);
	if (!Number.isSafeInteger(value))
		throw new EventsError("invalidParams", "Invalid delivery cursor");
	return value;
}

function canUseApprovalEvents(auth: McpSendAuth): boolean {
	const scopes = [
		"mail:send",
		"config:read",
		"mailboxes:write",
		"templates:write",
		"routing:write",
		"domains:write",
		"keys:write",
		"suppressions:write",
	];
	return scopes.some((scope) => auth.scopes.has(scope));
}

function canUseDeliveryEvents(auth: McpSendAuth): boolean {
	return auth.scopes.has("mail:send") || auth.scopes.has("mail:read");
}

export function createMcpEventsExtension(
	env: Env,
	auth: McpSendAuth,
	options: { checkIntervalMs?: number } = {},
): EventsExtension {
	const events = new EventsExtension({
		...(options.checkIntervalMs !== undefined ? { checkIntervalMs: options.checkIntervalMs } : {}),
	});
	if (auth.scopes.has("mail:read")) {
		events.registerEvent("mail.received", {
			description:
				"New inbound mail in an owned mailbox (metadata only; use read_message for content). Cursor-based; starts from now when no cursor is supplied.",
			inputSchema: z.object({
				mailboxId: z
					.string()
					.min(1)
					.optional()
					.describe("Limit to this owned mailbox; omit to watch all active owned mailboxes."),
			}),
			payloadSchema: MAIL_PAYLOAD,
			check: async (ctx, args, cursor) => {
				const owned = await listMailboxesByOwner(env.INDEX_DB, auth.email);
				let mailboxIds: string[];
				if (args.mailboxId) {
					if (!owned.some((mailbox) => mailbox.mailbox_id === args.mailboxId))
						throw new EventsError("notFound", "Mailbox not found");
					mailboxIds = [args.mailboxId];
				} else {
					mailboxIds = owned.map((mailbox) => mailbox.mailbox_id);
				}
				if (cursor === null) {
					let latest: MailCursor | null = null;
					if (mailboxIds.length > 0) {
						const placeholders = mailboxIds.map(() => "?").join(",");
						const row = await env.INDEX_DB.prepare(
							`SELECT received_at, mailbox_id, message_local_id
							 FROM message_index
							 WHERE mailbox_id IN (${placeholders}) AND state NOT IN ('sent', 'draft')
							 ORDER BY received_at DESC, mailbox_id DESC, message_local_id DESC
							 LIMIT 1`,
						)
							.bind(...mailboxIds)
							.first<{ received_at: string; mailbox_id: string; message_local_id: string }>();
						if (row) latest = [row.received_at, row.mailbox_id, row.message_local_id];
					}
					return {
						events: [],
						cursor: mailCursorString(latest ?? [new Date().toISOString(), "", ""]),
						nextPollMs: MAIL_POLL_MS,
					};
				}
				const from = parseMailCursor(cursor);
				const maxEvents = Math.min(Math.max(ctx.maxEvents ?? 100, 1), 1_000);
				if (mailboxIds.length === 0) return { events: [], cursor, nextPollMs: MAIL_POLL_MS };
				const placeholders = mailboxIds.map(() => "?").join(",");
				const result = await env.INDEX_DB.prepare(
					`SELECT mailbox_id, message_local_id, thread_id, from_addr, subject, snippet, received_at, has_attachments
					 FROM message_index
					 WHERE mailbox_id IN (${placeholders})
					   AND state NOT IN ('sent', 'draft')
					   AND labels_json NOT LIKE '%"spam"%'
					   AND (
					     received_at > ?
					     OR (received_at = ? AND (mailbox_id > ? OR (mailbox_id = ? AND message_local_id > ?)))
					   )
					 ORDER BY received_at ASC, mailbox_id ASC, message_local_id ASC
					 LIMIT ?`,
				)
					.bind(...mailboxIds, from[0], from[0], from[1], from[1], from[2], maxEvents + 1)
					.all<{
						mailbox_id: string;
						message_local_id: string;
						thread_id: string;
						from_addr: string;
						subject: string | null;
						snippet: string | null;
						received_at: string;
						has_attachments: number;
					}>();
				const rows = result.results ?? [];
				const hasMore = rows.length > maxEvents;
				const page = rows.slice(0, maxEvents);
				const last = page.at(-1);
				const nextCursor = last
					? mailCursorString([last.received_at, last.mailbox_id, last.message_local_id])
					: cursor;
				const sensitiveAllowed = auth.scopes.has("mail:read:sensitive");
				const events = page.flatMap((row) => {
					// This instance's authentication mail is invisible to MCP regardless of scope.
					if (isInstanceAuthSender(env, row.from_addr)) return [];
					let fromAddr = row.from_addr;
					let subject = row.subject;
					if (!sensitiveAllowed) {
						const kind = classifySensitive({
							from: row.from_addr,
							subject: row.subject,
							text: row.snippet,
						}).kind;
						if (kind) {
							fromAddr = redactSensitive(row.from_addr, kind).text;
							subject = row.subject === null ? null : redactSensitive(row.subject, kind).text;
						}
					}
					return [
						{
							eventId: `${row.mailbox_id}:${row.message_local_id}`,
							timestamp: row.received_at,
							data: {
								mailboxId: row.mailbox_id,
								messageId: row.message_local_id,
								threadId: row.thread_id,
								fromAddr,
								subject,
								receivedAt: row.received_at,
								hasAttachments: Boolean(row.has_attachments),
							},
						},
					];
				});
				return {
					events,
					cursor: nextCursor,
					hasMore,
					nextPollMs: MAIL_POLL_MS,
				};
			},
		});
	}
	if (canUseApprovalEvents(auth)) {
		events.registerEvent("approval.updated", {
			description:
				"State transition of an approval intent owned by this token's principal (pending, approved, executed, sent, failed, denied, expired, stale).",
			inputSchema: z.object({
				intentId: z.string().min(1).describe("The intentId returned by send or an admin tool."),
			}),
			payloadSchema: APPROVAL_PAYLOAD,
			check: async (_ctx, args, cursor) => {
				const row = await getApproval(env.INDEX_DB, args.intentId);
				if (row?.origin !== "mcp" || !auth.tokenSub || (row.token_sub ?? null) !== auth.tokenSub)
					throw new EventsError("notFound", "Intent not found");
				const current = (await getIntentStatus(env, row.token)).status;
				if (cursor === null) return { events: [], cursor: current, nextPollMs: APPROVAL_POLL_MS };
				if (!INTENT_STATUSES.has(cursor as IntentStatusName))
					throw new EventsError("invalidParams", "Invalid approval cursor");
				if (cursor === current) return { events: [], cursor, nextPollMs: APPROVAL_POLL_MS };
				return {
					events: [
						{
							eventId: `${row.token}:${current}`,
							timestamp: new Date().toISOString(),
							data: {
								intentId: row.token,
								kind: row.kind,
								status: current,
								expiresAt: row.expires_at,
							},
						},
					],
					cursor: current,
					nextPollMs: APPROVAL_POLL_MS,
				};
			},
		});
	}
	if (canUseDeliveryEvents(auth)) {
		events.registerEvent("send.delivery", {
			description:
				"Provider delivery events for an approved MCP send (delivered, deferred, bounced, rejected, complained, failed). Absence of an event does not prove delivery.",
			inputSchema: z.object({
				intentId: z
					.string()
					.min(1)
					.describe("The intentId of a send intent owned by this principal."),
			}),
			payloadSchema: DELIVERY_PAYLOAD,
			check: async (ctx, args, cursor) => {
				const row = await getApproval(env.INDEX_DB, args.intentId);
				if (
					row?.kind !== "send" ||
					row.origin !== "mcp" ||
					!auth.tokenSub ||
					(row.token_sub ?? null) !== auth.tokenSub ||
					!row.mailbox_id
				)
					throw new EventsError("notFound", "Intent not found");
				if (cursor === null) {
					const latest = await env.INDEX_DB.prepare(
						"SELECT COALESCE(MAX(id), 0) AS id FROM delivery_events WHERE mailbox_id = ?",
					)
						.bind(row.mailbox_id)
						.first<{ id: number }>();
					return {
						events: [],
						cursor: String(latest?.id ?? 0),
						nextPollMs: DELIVERY_POLL_MS,
					};
				}
				const after = parseDeliveryCursor(cursor);
				const maxEvents = Math.min(Math.max(ctx.maxEvents ?? 100, 1), 1_000);
				const result = await env.INDEX_DB.prepare(
					`SELECT d.id, d.event_id, d.provider_message_id, d.event_type, d.delivery_status,
					        d.recipient, d.occurred_at
					 FROM delivery_events d
					 JOIN outbound_sends o
					   ON o.mailbox_id = d.mailbox_id
					  AND TRIM(o.provider_message_id, '<>') = TRIM(d.provider_message_id, '<>')
					 WHERE o.intent_id = ? AND d.mailbox_id = ? AND d.id > ?
					 ORDER BY d.id ASC
					 LIMIT ?`,
				)
					.bind(row.token, row.mailbox_id, after, maxEvents + 1)
					.all<{
						id: number;
						event_id: string;
						provider_message_id: string;
						event_type: string;
						delivery_status: string;
						recipient: string;
						occurred_at: string;
					}>();
				const rows = result.results ?? [];
				const hasMore = rows.length > maxEvents;
				const page = rows.slice(0, maxEvents);
				const last = page.at(-1);
				return {
					events: page.map((event) => ({
						eventId: event.event_id,
						timestamp: event.occurred_at,
						data: {
							intentId: row.token,
							mailboxId: row.mailbox_id!,
							providerMessageId: event.provider_message_id,
							eventType: event.event_type,
							deliveryStatus: event.delivery_status,
							recipient: event.recipient,
							occurredAt: event.occurred_at,
						},
					})),
					cursor: last ? String(last.id) : cursor,
					hasMore,
					nextPollMs: DELIVERY_POLL_MS,
				};
			},
		});
	}
	return events;
}
