/** "Always show images": the owner's list. Owner web session only, like every /api route. */
import type { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/errors";
import { domainOf, isSharedDomain, normalizeBlockPattern } from "../lib/spam";
import { assertMailboxAccess } from "./auth";
import type { ApiBindings } from "./hono";

const trustSchema = z.object({ pattern: z.string().max(320) });

export function registerImageSenderRoutes(api: Hono<ApiBindings>): void {
	api.get("/api/image-senders", async (c) => {
		assertMailboxAccess(c.get("auth")!, "*", c.env);
		const rows = await c.env.INDEX_DB.prepare("SELECT pattern FROM trusted_image_senders").all<{
			pattern: string;
		}>();
		return c.json({ patterns: rows.results.map((row) => row.pattern) });
	});

	api.post("/api/image-senders", async (c) => {
		assertMailboxAccess(c.get("auth")!, "*", c.env);
		const pattern = normalizeBlockPattern(trustSchema.parse(await c.req.json()).pattern);
		if (!pattern) throw new AppError("Not an address or @domain", "invalid_pattern", 400);
		// Trusting a shared provider would trust everybody who has an account there.
		if (pattern.startsWith("@") && isSharedDomain(domainOf(pattern))) {
			throw new AppError("Trust one address at this provider", "shared_domain", 400);
		}
		await c.env.INDEX_DB.prepare(
			"INSERT OR IGNORE INTO trusted_image_senders (pattern, created_at) VALUES (?, ?)",
		)
			.bind(pattern, new Date().toISOString())
			.run();
		return c.json({ pattern });
	});
}
