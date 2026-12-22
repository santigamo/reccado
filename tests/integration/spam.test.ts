import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { handleInboundQueue } from "#/cloudflare/queue-consumer";
import type { InboundEmailQueueMessage } from "#/cloudflare/types";
import { sha256Hex } from "#/lib/crypto";
import { inboundIdempotencyKey } from "#/lib/idempotency";
import { mailboxStub } from "#/lib/mailbox-stub";
import { rawEmailR2Key } from "#/lib/r2-keys";
import worker from "#/server";
import migrationInitial from "../../migrations/d1/0001_initial.sql?raw";
import migrationMessageIndex from "../../migrations/d1/0002_message_index.sql?raw";
import migrationMailboxOwner from "../../migrations/d1/0003_mailbox_owner.sql?raw";
import migrationBlockedSenders from "../../migrations/d1/0034_blocked_senders.sql?raw";
import { applyMigrations } from "../helpers/migrations";

/**
 * Mark as spam, end to end: mail already there and mail still to come from a
 * blocked sender lands in Spam, without a notice, and "Not spam" brings it back.
 */

type TestEnv = Env & { MAIL_OBJECTS: R2Bucket; INDEX_DB: D1Database };
const testEnv = env as unknown as TestEnv;
const MAILBOX_ID = "mbx_spam";

beforeAll(async () => {
	await applyMigrations(
		testEnv.INDEX_DB,
		migrationInitial,
		migrationMessageIndex,
		migrationMailboxOwner,
		migrationBlockedSenders,
	);
	const now = new Date().toISOString();
	await testEnv.INDEX_DB.prepare(
		"INSERT INTO mailboxes (mailbox_id, primary_address, display_name, status, owner_email, created_at, updated_at) VALUES (?, 'me@mine.example', NULL, 'active', 'dev@local', ?, ?)",
	)
		.bind(MAILBOX_ID, now, now)
		.run();
	await testEnv.INDEX_DB.prepare(
		"INSERT INTO domains (id, domain, zone_id, status, created_at, updated_at) VALUES ('dom_spam', 'mine.example', 'zone', 'active', ?, ?)",
	)
		.bind(now, now)
		.run();
});

/** Delivers one mail through the real consumer; returns the notices it enqueued. */
async function deliver(from: string, subject: string): Promise<number> {
	const messageId = `${crypto.randomUUID()}@test`;
	const bytes = new TextEncoder().encode(
		[
			`From: ${from}`,
			"To: me@mine.example",
			`Subject: ${subject}`,
			`Message-ID: <${messageId}>`,
			"Content-Type: text/plain; charset=utf-8",
			"",
			"hello",
			"",
		].join("\r\n"),
	);
	const rawSha256 = await sha256Hex(bytes);
	const rawR2Key = rawEmailR2Key({ mailboxId: MAILBOX_ID, receivedAt: new Date(), rawSha256 });
	await testEnv.MAIL_OBJECTS.put(rawR2Key, bytes);
	const body: InboundEmailQueueMessage = {
		schemaVersion: 1,
		eventType: "email.received.v1",
		traceId: crypto.randomUUID(),
		enqueuedAt: new Date().toISOString(),
		receivedAt: new Date().toISOString(),
		mailboxId: MAILBOX_ID,
		domain: "mine.example",
		recipient: "me@mine.example",
		sender: "envelope@test",
		rawR2Key,
		rawSha256,
		rawSize: bytes.byteLength,
		messageId,
		headers: { subject, date: null, inReplyTo: null, references: [] },
		routing: { ruleId: null, action: "store", matchedAlias: "me@mine.example" },
		idempotencyKey: inboundIdempotencyKey({ mailboxId: MAILBOX_ID, messageId, rawSha256 }),
	};
	let notices = 0;
	const message = { id: crypto.randomUUID(), attempts: 1, body, ack: vi.fn(), retry: vi.fn() };
	await handleInboundQueue(
		{ messages: [message] } as unknown as MessageBatch<InboundEmailQueueMessage>,
		{ ...testEnv, NOTIFY_QUEUE: { send: async () => void notices++ } } as unknown as Env,
		{} as ExecutionContext,
	);
	expect(message.ack).toHaveBeenCalledTimes(1);
	return notices;
}

async function api(path: string, init?: RequestInit): Promise<Response> {
	const ctx = createExecutionContext();
	const response = await worker.fetch(new Request(`http://localhost${path}`, init), env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

const block = (pattern: string) =>
	api("/api/blocked-senders", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ pattern }),
	});

async function subjects(query: string): Promise<string[]> {
	const response = await api(`/api/mailboxes/${MAILBOX_ID}/threads?${query}`);
	const body = (await response.json()) as { threads: Array<{ latest_subject: string }> };
	return body.threads.map((thread) => thread.latest_subject).sort();
}

/** How many messages a web search for the body every test mail shares finds. */
async function hits(query: string): Promise<number> {
	const response = await api(`/api/mailboxes/${MAILBOX_ID}/search?q=hello${query}`);
	return ((await response.json()) as { results: unknown[] }).results.length;
}

/** The listing agents get (mailbox-facade asks for `no_spam`). */
async function agentSubjects(): Promise<string[]> {
	const response = await mailboxStub(testEnv, MAILBOX_ID).fetch(
		"https://mailbox-do/threads?reports=no_spam",
	);
	const body = (await response.json()) as { threads: Array<{ latest_subject: string }> };
	return body.threads.map((thread) => thread.latest_subject).sort();
}

describe("mark as spam", { timeout: 30_000 }, () => {
	it("moves what was there, catches what comes next, and undoes both", async () => {
		expect(await deliver("SEUR <lauren@spam.test>", "old spam")).toBe(1);
		expect(await deliver("Ana <ana@friend.test>", "lunch")).toBe(1);

		const blocked = await block("Lauren@Spam.test");
		expect(await blocked.json()).toEqual({ pattern: "lauren@spam.test", moved: 1 });

		expect(await deliver("SEUR <LAUREN@spam.test>", "new spam")).toBe(0);
		expect(await subjects("state=inbox")).toEqual(["lunch"]);
		expect(await subjects("reports=spam")).toEqual(["new spam", "old spam"]);
		expect(await subjects("reports=only")).toEqual([]);
		expect(await agentSubjects()).toEqual(["lunch"]);
		expect(await hits("")).toBe(1);
		expect(await hits("&reports=spam")).toBe(2);

		const counts = (await (await api(`/api/mailboxes/${MAILBOX_ID}/counts`)).json()) as {
			counts: Record<string, { threads: number; unread: number }>;
		};
		expect(counts.counts.spam).toMatchObject({ threads: 2, unread: 0 });
		expect(counts.counts.inbox).toMatchObject({ threads: 1, unread: 1 });

		const announced = await testEnv.INDEX_DB.prepare(
			`SELECT subject FROM message_index WHERE labels_json LIKE '%"spam"%'`,
		).all<{ subject: string }>();
		expect(announced.results.map((row) => row.subject)).toEqual(["new spam"]);

		const undone = await api("/api/blocked-senders?address=lauren%40spam.test", {
			method: "DELETE",
		});
		expect(await undone.json()).toEqual({ removed: ["lauren@spam.test"], restored: 2 });
		expect(await subjects("state=inbox")).toEqual(["lunch", "new spam", "old spam"]);
		expect(await deliver("lauren@spam.test", "welcome back")).toBe(1);
	});

	it("blocks a whole domain, and unblocking it keeps a separately blocked address", async () => {
		await deliver("a@bulk.test", "from a");
		await deliver("b@bulk.test", "from b");
		await deliver("c@notbulk.test", "look-alike domain");
		await block("b@bulk.test");
		await block("@bulk.test");
		expect(await subjects("reports=spam")).toEqual(["from a", "from b"]);

		await api("/api/blocked-senders?pattern=%40bulk.test", { method: "DELETE" });
		expect(await subjects("reports=spam")).toEqual(["from b"]);
	});

	it.each([
		["@mine.example", "own_domain"],
		["me@mine.example", "own_domain"],
		["@gmail.com", "shared_domain"],
		["not-an-address", "invalid_pattern"],
	])("refuses %s", async (pattern, code) => {
		const response = await block(pattern);
		expect(response.status).toBe(400);
		expect(JSON.stringify(await response.json())).toContain(code);
	});
});
