import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import migrationInitial from "../../migrations/d1/0001_initial.sql?raw";
import migrationMessageIndex from "../../migrations/d1/0002_message_index.sql?raw";
import migrationOwnerColumn from "../../migrations/d1/0003_mailbox_owner.sql?raw";
import migrationTelegram from "../../migrations/d1/0004_telegram.sql?raw";
import migrationOutbound from "../../migrations/d1/0005_outbound_status_approval.sql?raw";
import migrationApprovals from "../../migrations/d1/0022_approvals.sql?raw";
import migrationAudit from "../../migrations/d1/0025_outbound_audit.sql?raw";
import migrationApprovalMeta from "../../migrations/d1/0026_approval_metadata.sql?raw";
import migrationPendingUnique from "../../migrations/d1/0028_approval_pending_unique.sql?raw";
import migrationDeliveryEvents from "../../migrations/d1/0033_delivery_events.sql?raw";
import { authMailSender } from "../../src/lib/auth-mail";
import { createMcpEventsExtension } from "../../src/mcp/events";
import { applyMigrations } from "../helpers/migrations";

const db = env.INDEX_DB;
const OWNER_ID = "events-owner";
const EMAIL = "events-owner@example.com";

beforeAll(async () => {
	await applyMigrations(
		db,
		migrationInitial,
		migrationMessageIndex,
		migrationOwnerColumn,
		migrationTelegram,
		migrationOutbound,
		migrationApprovals,
		migrationAudit,
		migrationApprovalMeta,
		migrationPendingUnique,
		migrationDeliveryEvents,
	);
});

function authWith(scopes: string[]) {
	return {
		userId: OWNER_ID,
		email: EMAIL,
		owners: [EMAIL],
		scopes: new Set(scopes),
		oauthClientId: "events-client",
		tokenSub: OWNER_ID,
		tokenJti: "events-jti",
	};
}

function handlerFor(scopes: string[], options: { checkIntervalMs?: number } = {}) {
	const auth = authWith(scopes);
	return createMcpHandler(
		(context) =>
			new McpServer(
				{ name: "events-test", version: "1.0.0" },
				{
					extensions:
						context.era === "modern" ? [createMcpEventsExtension(env as Env, auth, options)] : [],
				},
			),
		{ legacy: "stateless" },
	);
}

type RpcResult = { result?: Record<string, unknown>; error?: { code: number; message: string } };

async function callMethod(
	handler: ReturnType<typeof handlerFor>,
	method: string,
	params: Record<string, unknown> = {},
): Promise<RpcResult> {
	const response = await handler.fetch(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2026-07-28",
				"mcp-method": method,
				...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...params,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
	);
	if (response.status !== 200)
		return { error: { code: response.status, message: await response.text() } };
	const text = await response.text();
	const data = text.startsWith("event:") ? text.match(/^data: (.+)$/m)?.[1] : text;
	return JSON.parse(data ?? "{}") as RpcResult;
}

async function insertMailbox(mailboxId: string, owner: string | null) {
	const now = new Date().toISOString();
	await db
		.prepare(
			`INSERT INTO mailboxes (mailbox_id, primary_address, display_name, status, owner_email, created_at, updated_at)
			 VALUES (?, ?, NULL, 'active', ?, ?, ?)`,
		)
		.bind(mailboxId, `${mailboxId}@example.com`, owner, now, now)
		.run();
}

async function insertMessage(
	mailboxId: string,
	messageId: string,
	receivedAt: string,
	state = "inbox",
	overrides: { from?: string; subject?: string; snippet?: string } = {},
) {
	await db
		.prepare(
			`INSERT INTO message_index
			 (mailbox_id, message_local_id, thread_id, rfc_message_id, subject, from_addr, to_json, snippet,
			  received_at, has_attachments, labels_json, state, raw_r2_key, raw_sha256, updated_at)
			 VALUES (?, ?, ?, NULL, ?, ?, '[]', ?, ?, 0, '[]', ?, ?, ?, ?)`,
		)
		.bind(
			mailboxId,
			messageId,
			`thread-${messageId}`,
			overrides.subject ?? `Asunto ${messageId}`,
			overrides.from ?? "sender@example.net",
			overrides.snippet ?? "secreto que no debe salir",
			receivedAt,
			state,
			`raw/${messageId}`,
			messageId,
			receivedAt,
		)
		.run();
}

async function insertApproval(
	token: string,
	kind: string,
	extra: { mailboxId?: string; draftId?: string; decision?: string; tokenSub?: string } = {},
) {
	const now = new Date().toISOString();
	const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
	await db
		.prepare(
			`INSERT INTO approvals
			 (token, kind, mailbox_id, draft_id, created_at, expires_at, payload_hash, consumed_at, origin, token_sub, decision)
			 VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'mcp', ?, ?)`,
		)
		.bind(
			token,
			kind,
			extra.mailboxId ?? null,
			extra.draftId ?? null,
			now,
			expires,
			extra.tokenSub ?? OWNER_ID,
			extra.decision ?? null,
		)
		.run();
}

describe("MCP Events extension", () => {
	it("lists only the events the token's scopes allow", async () => {
		const handler = handlerFor(["mail:read", "mail:send", "config:read"]);
		const listed = await callMethod(handler, "events/list");
		const names = (listed.result?.events as Array<{ name: string }> | undefined)?.map(
			(event) => event.name,
		);
		expect(names).toEqual(["mail.received", "approval.updated", "send.delivery"]);

		const readOnly = await callMethod(handlerFor(["config:read"]), "events/list");
		const configNames = (readOnly.result?.events as Array<{ name: string }> | undefined)?.map(
			(event) => event.name,
		);
		expect(configNames).toEqual(["approval.updated"]);
	});

	it("polls mail.received with durable cursors, metadata only, and ownership checks", async () => {
		const mailboxId = "mbx_events_mail";
		const foreignId = "mbx_events_foreign";
		await insertMailbox(mailboxId, EMAIL);
		await insertMailbox(foreignId, "someone-else@example.com");
		const handler = handlerFor(["mail:read"]);
		const first = await callMethod(handler, "events/poll", {
			name: "mail.received",
			arguments: { mailboxId },
			cursor: null,
		});
		expect(first.error).toBeUndefined();
		const initialCursor = first.result?.cursor as string;
		expect(typeof initialCursor).toBe("string");
		expect(first.result?.events).toEqual([]);

		const receivedAt = new Date(Date.now() + 5_000).toISOString();
		await insertMessage(mailboxId, "msg_events_1", receivedAt);
		await insertMessage(mailboxId, "msg_events_sent", receivedAt, "sent");
		const polled = await callMethod(handler, "events/poll", {
			name: "mail.received",
			arguments: { mailboxId },
			cursor: initialCursor,
		});
		const events = polled.result?.events as Array<{
			eventId: string;
			timestamp: string;
			data: Record<string, unknown>;
		}>;
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			eventId: `${mailboxId}:msg_events_1`,
			timestamp: receivedAt,
			data: {
				mailboxId,
				messageId: "msg_events_1",
				threadId: "thread-msg_events_1",
				fromAddr: "sender@example.net",
				subject: "Asunto msg_events_1",
				receivedAt,
				hasAttachments: false,
			},
		});
		expect(JSON.stringify(events[0])).not.toContain("secreto");
		const next = await callMethod(handler, "events/poll", {
			name: "mail.received",
			arguments: { mailboxId },
			cursor: polled.result?.cursor as string,
		});
		expect(next.result?.events).toEqual([]);

		const foreign = await callMethod(handler, "events/poll", {
			name: "mail.received",
			arguments: { mailboxId: foreignId },
			cursor: null,
		});
		expect(foreign.error?.code).toBe(-32023);
	});

	it("hides instance auth mail and redacts sensitive subjects unless mail:read:sensitive is held", async () => {
		const mailboxId = "mbx_events_privacy";
		await insertMailbox(mailboxId, EMAIL);
		const readHandler = handlerFor(["mail:read"]);
		const sensitiveHandler = handlerFor(["mail:read", "mail:read:sensitive"]);
		const initialCursor = async (handler: ReturnType<typeof handlerFor>) => {
			const response = await callMethod(handler, "events/poll", {
				name: "mail.received",
				arguments: { mailboxId },
				cursor: null,
			});
			return response.result?.cursor as string;
		};
		const readCursor = await initialCursor(readHandler);
		const sensitiveCursor = await initialCursor(sensitiveHandler);
		const receivedAt = new Date(Date.now() + 5_000).toISOString();
		await insertMessage(mailboxId, "msg_auth_mail", receivedAt, "inbox", {
			from: authMailSender(env as Env),
			subject: "Your sign-in code is 654321",
			snippet: "654321",
		});
		await insertMessage(mailboxId, "msg_sensitive", receivedAt, "inbox", {
			from: "security@example.com",
			subject: "Tu código es 123456",
			snippet: "123456",
		});
		const readPoll = await callMethod(readHandler, "events/poll", {
			name: "mail.received",
			arguments: { mailboxId },
			cursor: readCursor,
		});
		const readEvents = readPoll.result?.events as Array<{
			eventId: string;
			data: { subject?: string };
		}>;
		expect(readEvents.map((event) => event.eventId)).toEqual([`${mailboxId}:msg_sensitive`]);
		expect(JSON.stringify(readEvents)).not.toContain("123456");
		expect(JSON.stringify(readEvents)).not.toContain("654321");
		expect(readEvents[0]?.data.subject).not.toContain("123456");

		const sensitivePoll = await callMethod(sensitiveHandler, "events/poll", {
			name: "mail.received",
			arguments: { mailboxId },
			cursor: sensitiveCursor,
		});
		const sensitiveEvents = sensitivePoll.result?.events as Array<{
			eventId: string;
			data: { subject?: string };
		}>;
		expect(sensitiveEvents.map((event) => event.eventId)).toEqual([`${mailboxId}:msg_sensitive`]);
		expect(sensitiveEvents[0]?.data.subject).toBe("Tu código es 123456");
	});

	it("polls approval.updated transitions for the owning principal", async () => {
		const token = "intent-events-approval";
		await insertApproval(token, "events_probe");
		const handler = handlerFor(["config:read"]);
		const initial = await callMethod(handler, "events/poll", {
			name: "approval.updated",
			arguments: { intentId: token },
			cursor: null,
		});
		expect(initial.error).toBeUndefined();
		expect(initial.result?.cursor).toBe("pending");
		await db
			.prepare("UPDATE approvals SET decision = 'denied', consumed_at = ? WHERE token = ?")
			.bind(new Date().toISOString(), token)
			.run();
		const changed = await callMethod(handler, "events/poll", {
			name: "approval.updated",
			arguments: { intentId: token },
			cursor: "pending",
		});
		const events = changed.result?.events as Array<{ data: Record<string, unknown> }>;
		expect(events).toHaveLength(1);
		expect(events[0]?.data).toMatchObject({
			intentId: token,
			kind: "events_probe",
			status: "denied",
		});
		expect(changed.result?.cursor).toBe("denied");
		const badCursor = await callMethod(handler, "events/poll", {
			name: "approval.updated",
			arguments: { intentId: token },
			cursor: "not-a-status",
		});
		expect(badCursor.error?.code).toBe(-32602);

		await insertApproval("intent-events-foreign", "events_probe", { tokenSub: "other-owner" });
		const foreign = await callMethod(handler, "events/poll", {
			name: "approval.updated",
			arguments: { intentId: "intent-events-foreign" },
			cursor: null,
		});
		expect(foreign.error?.code).toBe(-32023);
	});

	it("streams mail.received over events/stream when the client opens an SSE subscription", async () => {
		const mailboxId = "mbx_events_stream";
		await insertMailbox(mailboxId, EMAIL);
		const handler = handlerFor(["mail:read"], { checkIntervalMs: 25 });
		const controller = new AbortController();
		const response = await handler.fetch(
			new Request("http://localhost/mcp", {
				method: "POST",
				signal: controller.signal,
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": "2026-07-28",
					"mcp-method": "events/stream",
					"mcp-name": "mail.received",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "events/stream",
					params: {
						name: "mail.received",
						arguments: { mailboxId },
						cursor: null,
						heartbeatMs: 5_000,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			}),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/event-stream");
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		try {
			await insertMessage(
				mailboxId,
				"msg_events_stream",
				new Date(Date.now() + 5_000).toISOString(),
			);
			let buffer = "";
			const deadline = Date.now() + 3_000;
			while (!buffer.includes("notifications/events/event") && Date.now() < deadline) {
				const timeout = new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("stream timeout")), Math.max(1, deadline - Date.now())),
				);
				const chunk = await Promise.race([reader.read(), timeout]);
				if (chunk.done) break;
				buffer += decoder.decode(chunk.value, { stream: true });
			}
			expect(buffer).toContain("notifications/events/event");
			expect(buffer).toContain(`"eventId":"${mailboxId}:msg_events_stream"`);
			expect(buffer).not.toContain("secreto");
		} finally {
			controller.abort();
			await reader.cancel().catch(() => undefined);
		}
	});

	it("polls send.delivery events for an owned send intent and joins bracketed provider ids", async () => {
		const token = "intent-events-delivery";
		const mailboxId = "mbx_events_delivery";
		await insertMailbox(mailboxId, EMAIL);
		await insertApproval(token, "send", { mailboxId, draftId: "draft-events" });
		const now = new Date().toISOString();
		await db
			.prepare(
				`INSERT INTO outbound_sends
				 (id, mailbox_id, draft_id, idempotency_key, status, provider_message_id, error_code,
				  approval_mode, created_at, updated_at, intent_id)
				 VALUES (?, ?, 'draft-events', ?, 'sent', ?, NULL, 'human_confirmed', ?, ?, ?)`,
			)
			.bind(
				"send-events-row",
				mailboxId,
				"send:idem-events",
				"<delivered-events@cloudflare.email>",
				now,
				now,
				token,
			)
			.run();
		const handler = handlerFor(["mail:send"]);
		const initial = await callMethod(handler, "events/poll", {
			name: "send.delivery",
			arguments: { intentId: token },
			cursor: null,
		});
		expect(initial.error).toBeUndefined();
		expect(initial.result?.cursor).toBe("0");
		const occurredAt = new Date().toISOString();
		await db
			.prepare(
				`INSERT INTO delivery_events
				 (event_id, mailbox_id, provider_message_id, event_type, delivery_status, recipient, occurred_at, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				"evt-events-delivered",
				mailboxId,
				"delivered-events@cloudflare.email",
				"cf.email.sending.message.delivered",
				"delivered",
				"cliente@example.net",
				occurredAt,
				occurredAt,
			)
			.run();
		const polled = await callMethod(handler, "events/poll", {
			name: "send.delivery",
			arguments: { intentId: token },
			cursor: "0",
		});
		const events = polled.result?.events as Array<{
			eventId: string;
			data: Record<string, unknown>;
		}>;
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			eventId: "evt-events-delivered",
			data: {
				intentId: token,
				mailboxId,
				providerMessageId: "delivered-events@cloudflare.email",
				eventType: "cf.email.sending.message.delivered",
				deliveryStatus: "delivered",
				recipient: "cliente@example.net",
				occurredAt,
			},
		});
	});
});
