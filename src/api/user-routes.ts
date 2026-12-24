/**
 * Who can sign in and what they can open, managed from Settings > Users.
 *
 * Two kinds. An admin is an owner email: a row in owner_identities, the same
 * record a pairing code or a manual INSERT writes, with every mailbox and every
 * setting. A member (db/members.ts) reads and answers the mail of the mailboxes
 * and domains they were given, and reaches nothing else (api/member-access.ts).
 *
 * Adding either opens the sign-in gate for that address (gateSendOtp in
 * better-auth.ts); nothing is created in better-auth until the person signs in.
 *
 * Owner web session only, re-read with the cookie cache off, and writes need a
 * matching Origin. Never expose any of this over MCP: the registry is what
 * decides who may approve an agent's request.
 */
import type { Hono } from "hono";
import { insertOpsEvent, listDomains, listMailboxes } from "../db/d1";
import {
	isMember,
	listMembers,
	type MemberAccess,
	removeUser,
	resolveMemberAccess,
	setMember,
	setOwner,
} from "../db/members";
import { linkOwnerIdentity, listOwnerEmails } from "../db/owners";
import { AppError } from "../lib/errors";
import { mailboxStub } from "../lib/mailbox-stub";
import { owner, sameOrigin } from "./approval-routes";
import { type AuthContext, parseAllowedEmails, resolveOwnerEmails } from "./auth";
import type { ApiBindings } from "./hono";
import { addUserSchema, updateUserSchema } from "./schemas";

export type AppUser = {
	email: string;
	name: string | null;
	role: "admin" | "member";
	/** What a member was given: mailbox ids and domain names. Empty for an admin. */
	mailboxes: string[];
	domains: string[];
	/** Mailbox ids given to them but kept closed: someone else's sign-in codes arrive there. */
	withheld: string[];
	added_at: string | null;
	/** False until the address has signed in for the first time. */
	signed_in: boolean;
	is_you: boolean;
	/** Named by OWNER_BOOTSTRAP_EMAILS: only a change of that secret removes it. */
	from_secret: boolean;
};

const canonical = (email: string) => email.trim().toLowerCase();

async function listUsers(env: Env, you: string): Promise<AppUser[]> {
	const [registered, members, accounts] = await Promise.all([
		listOwnerEmails(env.INDEX_DB),
		listMembers(env.INDEX_DB),
		env.INDEX_DB.prepare(`SELECT lower("email") AS email FROM "user"`).all<{ email: string }>(),
	]);
	const secret = [...new Set(parseAllowedEmails(env) ?? [])];
	const signedIn = new Set(accounts.results.map((row) => row.email));
	const known = new Set(registered.map((row) => row.email));
	const owners = [...new Set([...known, ...secret])];
	const admin = { role: "admin" as const, mailboxes: [], domains: [], withheld: [] };
	const users = [
		...registered.map((row) => ({
			...admin,
			email: row.email,
			name: row.label,
			added_at: row.linkedAt,
		})),
		...secret
			.filter((email) => !known.has(email))
			.map((email) => ({ ...admin, email, name: null, added_at: null })),
		...(await Promise.all(
			members
				// An address on both lists is an owner; that is how requireAuth reads it.
				.filter((member) => !owners.includes(member.email))
				.map(async (member) => ({
					role: "member" as const,
					email: member.email,
					name: member.name,
					added_at: member.addedAt,
					mailboxes: member.mailboxes,
					domains: member.domains,
					withheld: (await resolveMemberAccess(env.INDEX_DB, member.email, owners))?.withheld ?? [],
				})),
		)),
	];
	return users.map((user) => ({
		...user,
		signed_in: signedIn.has(user.email),
		is_you: user.email === you,
		from_secret: secret.includes(user.email),
	}));
}

/** Only what exists can be given: a typo must not wait for a mailbox to match it. */
async function requireKnownAccess(env: Env, access: MemberAccess): Promise<MemberAccess> {
	const [mailboxes, domains] = await Promise.all([
		listMailboxes(env.INDEX_DB),
		listDomains(env.INDEX_DB),
	]);
	const ids = new Set(mailboxes.map((row) => row.mailbox_id));
	const names = new Set(domains.map((row) => row.domain.toLowerCase()));
	if (access.mailboxes.some((id) => !ids.has(id))) {
		throw new AppError("That mailbox does not exist", "unknown_mailbox", 400);
	}
	if (access.domains.some((domain) => !names.has(domain))) {
		throw new AppError("That domain is not registered", "unknown_domain", 400);
	}
	return {
		mailboxes: [...new Set(access.mailboxes)],
		domains: [...new Set(access.domains)],
	};
}

/**
 * Closes the live connections of every mailbox. An open one was authorized when
 * it was made and would go on announcing new mail, subject included. Browsers
 * connect again (useMailboxSocket), and that request is checked against the
 * access as it is now.
 */
async function dropLiveConnections(env: Env): Promise<void> {
	const mailboxes = await listMailboxes(env.INDEX_DB);
	const results = await Promise.allSettled(
		mailboxes.map((row) =>
			mailboxStub(env, row.mailbox_id).fetch("https://mailbox-do/ws/disconnect", {
				method: "POST",
			}),
		),
	);
	const failed = results.filter((result) => result.status === "rejected").length;
	if (failed > 0) console.warn("users.live_connections_not_dropped", { failed });
}

export function registerUserRoutes(api: Hono<ApiBindings>): void {
	api.get("/api/users", async (c) => {
		const auth = await owner(c.req.raw, c.env);
		if (auth instanceof Response) return auth;
		return c.json({ users: await listUsers(c.env, canonical(auth.email)) });
	});

	api.post("/api/users", async (c) => {
		const auth = await writer(c.req.raw, c.env);
		if (auth instanceof Response) return auth;
		const { email, name, role, ...asked } = addUserSchema.parse(await c.req.json());
		const existing =
			(await resolveOwnerEmails(c.env)).includes(email) || (await isMember(c.env.INDEX_DB, email));
		if (existing) return c.json({ email, created: false });

		if (role === "admin") {
			// The localhost bypass identity is let in only while nobody is registered, so
			// the first admin added in local development would lock the developer out.
			if (auth.local) {
				await linkOwnerIdentity(c.env.INDEX_DB, {
					kind: "email",
					identity: auth.email,
					linkedVia: "local-dev",
				});
			}
			await setOwner(c.env.INDEX_DB, { email, name: name || null });
			await record(c.env, "owner.user_added", email, auth, { role });
		} else {
			const access = await requireKnownAccess(c.env, asked);
			await setMember(c.env.INDEX_DB, {
				...access,
				email,
				name: name || null,
				addedBy: auth.email,
			});
			await record(c.env, "owner.user_added", email, auth, { role, ...access });
		}
		return c.json({ email, created: true }, 201);
	});

	api.put("/api/users/:email", async (c) => {
		const auth = await writer(c.req.raw, c.env);
		if (auth instanceof Response) return auth;
		const email = canonical(c.req.param("email"));
		const refused = refuseChange(c.env, auth, email);
		if (refused) return c.json({ error: refused }, 409);
		const { role, ...asked } = updateUserSchema.parse(await c.req.json());
		const user = (await listUsers(c.env, canonical(auth.email))).find((row) => row.email === email);
		if (!user) return c.json({ error: "user_not_found" }, 404);

		if (role === "admin") {
			await setOwner(c.env.INDEX_DB, { email, name: user.name });
			await record(c.env, "owner.user_changed", email, auth, { role });
		} else {
			const access = await requireKnownAccess(c.env, asked);
			await setMember(c.env.INDEX_DB, {
				...access,
				email,
				name: user.name,
				addedBy: auth.email,
			});
			await dropLiveConnections(c.env);
			await record(c.env, "owner.user_changed", email, auth, { role, ...access });
		}
		return c.json({ email, role });
	});

	api.delete("/api/users/:email", async (c) => {
		const auth = await writer(c.req.raw, c.env);
		if (auth instanceof Response) return auth;
		const email = canonical(c.req.param("email"));
		const refused = refuseChange(c.env, auth, email);
		if (refused) return c.json({ error: refused }, 409);
		if (!(await removeUser(c.env.INDEX_DB, email))) {
			return c.json({ error: "user_not_found" }, 404);
		}
		await dropLiveConnections(c.env);
		await record(c.env, "owner.user_removed", email, auth);
		return c.json({ email, removed: true });
	});
}

/** An owner, on a request that came from this origin; or the refusal to return. */
async function writer(request: Request, env: Env): Promise<AuthContext | Response> {
	const origin = sameOrigin(request);
	if (origin instanceof Response) return origin;
	return owner(request, env);
}

/** Refusing yourself also means the last admin can never be lost from here. */
function refuseChange(env: Env, auth: AuthContext, email: string): string | null {
	if (email === canonical(auth.email)) return "cannot_change_yourself";
	if (parseAllowedEmails(env)?.includes(email)) return "set_by_secret";
	return null;
}

function record(
	env: Env,
	eventType: string,
	email: string,
	auth: AuthContext,
	detail: Record<string, unknown> = {},
): Promise<void> {
	return insertOpsEvent(env.INDEX_DB, {
		id: crypto.randomUUID(),
		event_type: eventType,
		severity: "info",
		subject: email,
		payload_json: JSON.stringify({ by: auth.email, surface: "web", ...detail }),
	});
}
