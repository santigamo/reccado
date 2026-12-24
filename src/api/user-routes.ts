/**
 * Who can sign in, managed from Settings > Users.
 *
 * A user here is an owner email: a row in owner_identities, the same record a
 * pairing code or a manual INSERT writes. Adding one opens the sign-in gate for
 * that address (gateSendOtp in better-auth.ts); nothing is created in
 * better-auth until the person signs in. There are no roles: every user has the
 * access the first owner has, apart from what is tied to mailboxes.owner_email.
 *
 * Owner web session only, re-read with the cookie cache off, and writes need a
 * matching Origin. Never expose any of this over MCP: the registry is what
 * decides who may approve an agent's request.
 */
import type { Hono } from "hono";
import { insertOpsEvent } from "../db/d1";
import { linkOwnerIdentity, listOwnerEmails, unlinkOwnerEmail } from "../db/owners";
import { owner, sameOrigin } from "./approval-routes";
import { parseAllowedEmails } from "./auth";
import type { ApiBindings } from "./hono";
import { addUserSchema } from "./schemas";

export type AppUser = {
	email: string;
	name: string | null;
	added_at: string | null;
	/** False until the address has signed in for the first time. */
	signed_in: boolean;
	is_you: boolean;
	/** Named by OWNER_BOOTSTRAP_EMAILS: only a change of that secret removes it. */
	from_secret: boolean;
};

async function listUsers(env: Env, you: string): Promise<AppUser[]> {
	const [registered, accounts] = await Promise.all([
		listOwnerEmails(env.INDEX_DB),
		env.INDEX_DB.prepare(`SELECT lower("email") AS email FROM "user"`).all<{ email: string }>(),
	]);
	const secret = parseAllowedEmails(env) ?? [];
	const signedIn = new Set(accounts.results.map((row) => row.email));
	const known = new Set(registered.map((row) => row.email));
	return [
		...registered.map((row) => ({ email: row.email, name: row.label, added_at: row.linkedAt })),
		...[...new Set(secret)]
			.filter((email) => !known.has(email))
			.map((email) => ({ email, name: null, added_at: null })),
	].map((user) => ({
		...user,
		signed_in: signedIn.has(user.email),
		is_you: user.email === you,
		from_secret: secret.includes(user.email),
	}));
}

export function registerUserRoutes(api: Hono<ApiBindings>): void {
	api.get("/api/users", async (c) => {
		const auth = await owner(c.req.raw, c.env);
		if (auth instanceof Response) return auth;
		return c.json({ users: await listUsers(c.env, auth.email.trim().toLowerCase()) });
	});

	api.post("/api/users", async (c) => {
		const origin = sameOrigin(c.req.raw);
		if (origin instanceof Response) return origin;
		const auth = await owner(c.req.raw, c.env);
		if (auth instanceof Response) return auth;
		const { email, name } = addUserSchema.parse(await c.req.json());
		// The localhost bypass identity is let in only while nobody is registered, so
		// the first user added in local development would lock the developer out.
		if (auth.local) {
			await linkOwnerIdentity(c.env.INDEX_DB, {
				kind: "email",
				identity: auth.email,
				linkedVia: "local-dev",
			});
		}
		const created = await linkOwnerIdentity(c.env.INDEX_DB, {
			kind: "email",
			identity: email,
			label: name || null,
			linkedVia: "web",
		});
		if (created) await record(c.env, "owner.user_added", email, auth.email);
		return c.json({ email, created }, created ? 201 : 200);
	});

	api.delete("/api/users/:email", async (c) => {
		const origin = sameOrigin(c.req.raw);
		if (origin instanceof Response) return origin;
		const auth = await owner(c.req.raw, c.env);
		if (auth instanceof Response) return auth;
		const email = c.req.param("email").trim().toLowerCase();
		// Refusing yourself also means the last user can never be removed from here.
		if (email === auth.email.trim().toLowerCase()) {
			return c.json({ error: "cannot_remove_yourself" }, 409);
		}
		if (parseAllowedEmails(c.env)?.includes(email)) {
			return c.json({ error: "set_by_secret" }, 409);
		}
		if (!(await unlinkOwnerEmail(c.env.INDEX_DB, email))) {
			return c.json({ error: "user_not_found" }, 404);
		}
		await record(c.env, "owner.user_removed", email, auth.email);
		return c.json({ email, removed: true });
	});
}

function record(env: Env, eventType: string, email: string, by: string): Promise<void> {
	return insertOpsEvent(env.INDEX_DB, {
		id: crypto.randomUUID(),
		event_type: eventType,
		severity: "info",
		subject: email,
		payload_json: JSON.stringify({ by, surface: "web" }),
	});
}
