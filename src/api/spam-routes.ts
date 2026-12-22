/**
 * "Mark as spam" and "Not spam". Owner web session only, like every /api route.
 * A block is deployment-wide, so both sweep every mailbox.
 */
import type { Hono } from "hono";
import { z } from "zod";
import { insertOpsEvent, listDomains, listMailboxes } from "../db/d1";
import { AppError } from "../lib/errors";
import { mailboxStub } from "../lib/mailbox-stub";
import { blockRefusal, normalizeBlockPattern, patternsFor } from "../lib/spam";
import { assertMailboxAccess } from "./auth";
import type { ApiBindings } from "./hono";

const blockSchema = z.object({ pattern: z.string().max(320) });

function requirePattern(value: string): string {
	const pattern = normalizeBlockPattern(value);
	if (!pattern) throw new AppError("Not an address or @domain", "invalid_pattern", 400);
	return pattern;
}

/** Idempotent, so a request that failed half way is simply sent again. */
async function sweep(
	env: Env,
	change: { pattern: string; spam: boolean; keep?: string[] },
): Promise<number> {
	let changed = 0;
	for (const mailbox of await listMailboxes(env.INDEX_DB)) {
		const response = await mailboxStub(env, mailbox.mailbox_id).fetch("https://mailbox-do/spam", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(change),
		});
		if (!response.ok) throw new AppError("Could not update a mailbox", "spam_sweep_failed", 502);
		changed += ((await response.json()) as { changed: number }).changed;
	}
	return changed;
}

async function record(env: Env, eventType: string, pattern: string): Promise<void> {
	await insertOpsEvent(env.INDEX_DB, {
		id: crypto.randomUUID(),
		event_type: eventType,
		severity: "info",
		subject: pattern,
		payload_json: JSON.stringify({ pattern }),
	});
}

export function registerSpamRoutes(api: Hono<ApiBindings>): void {
	api.post("/api/blocked-senders", async (c) => {
		assertMailboxAccess(c.get("auth")!, "*", c.env);
		const pattern = requirePattern(blockSchema.parse(await c.req.json()).pattern);
		const domains = await listDomains(c.env.INDEX_DB);
		const refusal = blockRefusal(
			pattern,
			domains.map((row) => row.domain),
		);
		if (refusal) throw new AppError("This sender cannot be blocked", refusal, 400);
		await c.env.INDEX_DB.prepare(
			"INSERT OR IGNORE INTO blocked_senders (pattern, created_at) VALUES (?, ?)",
		)
			.bind(pattern, new Date().toISOString())
			.run();
		await record(c.env, "spam.sender_blocked", pattern);
		return c.json({ pattern, moved: await sweep(c.env, { pattern, spam: true }) });
	});

	// `?pattern=` removes exactly that block (undo); `?address=` removes whatever
	// blocks that address, its domain included ("Not spam").
	api.delete("/api/blocked-senders", async (c) => {
		assertMailboxAccess(c.get("auth")!, "*", c.env);
		const address = c.req.query("address");
		const targets = address
			? patternsFor(requirePattern(address))
			: [requirePattern(c.req.query("pattern") ?? "")];
		const removed: string[] = [];
		for (const target of targets) {
			const result = await c.env.INDEX_DB.prepare("DELETE FROM blocked_senders WHERE pattern = ?")
				.bind(target)
				.run();
			if (result.meta.changes) {
				removed.push(target);
				await record(c.env, "spam.sender_unblocked", target);
			}
		}
		const remaining = await c.env.INDEX_DB.prepare("SELECT pattern FROM blocked_senders").all<{
			pattern: string;
		}>();
		const keep = remaining.results.map((row) => row.pattern);
		// With nothing left to remove, still bring this sender's mail back.
		let restored = 0;
		for (const pattern of removed.length > 0 ? removed : [targets[0]!]) {
			restored += await sweep(c.env, { pattern, spam: false, keep });
		}
		return c.json({ removed, restored });
	});
}
