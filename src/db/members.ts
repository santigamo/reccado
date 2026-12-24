/**
 * Members: people who can sign in and open some of the mailboxes, next to the
 * owners (db/owners.ts), who can open all of them and change settings.
 *
 * Reads on the authentication path fail closed: a missing table (the Worker was
 * deployed before migration 0036) or a D1 error reads as "not a member".
 */
import { listDomains, resolveRoutingForRecipient } from "./d1";
import { canonicalOwnerIdentity, listOwnerEmails } from "./owners";

export type MemberAccess = { mailboxes: string[]; domains: string[] };

export type Member = MemberAccess & {
	email: string;
	name: string | null;
	addedAt: string;
};

const canonical = (email: string) => canonicalOwnerIdentity("email", email);
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

export async function listMembers(db: D1Database): Promise<Member[]> {
	const [members, access] = await Promise.all([
		db
			.prepare(`SELECT email, name, added_at FROM members ORDER BY added_at, email`)
			.all<{ email: string; name: string | null; added_at: string }>(),
		db
			.prepare(`SELECT email, kind, value FROM member_access ORDER BY value`)
			.all<{ email: string; kind: "mailbox" | "domain"; value: string }>(),
	]);
	return members.results.map((row) => {
		const own = access.results.filter((entry) => entry.email === row.email);
		return {
			email: row.email,
			name: row.name,
			addedAt: row.added_at,
			mailboxes: own.filter((entry) => entry.kind === "mailbox").map((entry) => entry.value),
			domains: own.filter((entry) => entry.kind === "domain").map((entry) => entry.value),
		};
	});
}

export async function isMember(db: D1Database, email: string): Promise<boolean> {
	try {
		const row = await db
			.prepare(`SELECT 1 AS ok FROM members WHERE email = ?`)
			.bind(canonical(email))
			.first();
		return row !== null;
	} catch (error) {
		console.warn("members.unreadable", error instanceof Error ? error.message : error);
		return false;
	}
}

/**
 * The mailboxes where somebody else's sign-in code would land, keyed by the
 * mailbox, for the addresses in `emails`. Follows the same routing as inbound
 * mail (aliases, rules, catch-all), so it answers where a code really goes.
 */
export async function signInMailboxes(
	db: D1Database,
	emails: readonly string[],
): Promise<Map<string, Set<string>>> {
	const found = new Map<string, Set<string>>();
	if (emails.length === 0) return found;
	const served = new Set((await listDomains(db)).map((row) => row.domain.toLowerCase()));
	const local = [...new Set(emails.map(canonical))].filter((email) => served.has(domainOf(email)));
	await Promise.all(
		local.map(async (email) => {
			const route = await resolveRoutingForRecipient(db, email);
			if (route.action !== "store") return;
			const set = found.get(route.mailboxId) ?? new Set<string>();
			set.add(email);
			found.set(route.mailboxId, set);
		}),
	);
	return found;
}

export type EffectiveAccess = {
	/** Mailbox ids the member may open. */
	mailboxes: string[];
	/** Granted, but kept from them: another user's sign-in codes arrive there. */
	withheld: string[];
};

/**
 * What a member can open right now, or null when the address is not a member.
 *
 * A sign-in code alone opens a session, so reading a mailbox where somebody
 * else's code arrives is being able to sign in as them. Such a mailbox is
 * withheld even when it was granted, by name or through its domain.
 */
export async function resolveMemberAccess(
	db: D1Database,
	email: string,
	ownerEmails: readonly string[],
): Promise<EffectiveAccess | null> {
	const self = canonical(email);
	try {
		if (!(await isMember(db, self))) return null;
		const granted = await db
			.prepare(
				`SELECT mailbox_id FROM mailboxes m
         WHERE EXISTS (
           SELECT 1 FROM member_access a WHERE a.email = ?1 AND (
             (a.kind = 'mailbox' AND a.value = m.mailbox_id) OR
             (a.kind = 'domain' AND a.value = lower(substr(m.primary_address, instr(m.primary_address, '@') + 1)))
           )
         )`,
			)
			.bind(self)
			.all<{ mailbox_id: string }>();
		const ids = granted.results.map((row) => row.mailbox_id);
		if (ids.length === 0) return { mailboxes: [], withheld: [] };
		const members = await db.prepare(`SELECT email FROM members`).all<{ email: string }>();
		const others = [...ownerEmails, ...members.results.map((row) => row.email)]
			.map(canonical)
			.filter((other) => other !== self);
		const signIn = await signInMailboxes(db, others);
		return {
			mailboxes: ids.filter((id) => !signIn.has(id)),
			withheld: ids.filter((id) => signIn.has(id)),
		};
	} catch (error) {
		console.warn("members.access_unreadable", error instanceof Error ? error.message : error);
		return null;
	}
}

/** What agents a user connected hold: tokens before the refresh tokens they reference. */
function revokeAgents(db: D1Database, email: string): D1PreparedStatement[] {
	const ofUser = `"userId" IN (SELECT "id" FROM "user" WHERE lower("email") = ?)`;
	return ["oauthAccessToken", "oauthRefreshToken", "oauthConsent"].map((table) =>
		db.prepare(`DELETE FROM "${table}" WHERE ${ofUser}`).bind(email),
	);
}

/** Creates the member or replaces what they may open. The caller checked the values exist. */
function writeMember(
	db: D1Database,
	input: MemberAccess & { email: string; name: string | null; addedBy: string },
): D1PreparedStatement[] {
	const insert = db.prepare(
		`INSERT OR IGNORE INTO member_access (email, kind, value) VALUES (?, ?, ?)`,
	);
	return [
		db
			.prepare(
				`INSERT INTO members (email, name, added_at, added_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(email) DO NOTHING`,
			)
			.bind(input.email, input.name, new Date().toISOString(), canonical(input.addedBy)),
		db.prepare(`DELETE FROM member_access WHERE email = ?`).bind(input.email),
		...input.mailboxes.map((id) => insert.bind(input.email, "mailbox", id)),
		...input.domains.map((domain) => insert.bind(input.email, "domain", domain.toLowerCase())),
	];
}

function forgetMember(db: D1Database, email: string): D1PreparedStatement[] {
	return [
		db.prepare(`DELETE FROM member_access WHERE email = ?`).bind(email),
		db.prepare(`DELETE FROM members WHERE email = ?`).bind(email),
	];
}

const forgetOwner = (db: D1Database, email: string) =>
	db
		.prepare(`DELETE FROM owner_identities WHERE kind = 'email' AND lower(trim(identity)) = ?`)
		.bind(email);

/**
 * Makes `email` a member with exactly this access. An owner stops being one in
 * the same batch, and the agents they connected are disconnected: /mcp is for
 * owners only.
 */
export async function setMember(
	db: D1Database,
	input: MemberAccess & { email: string; name: string | null; addedBy: string },
): Promise<void> {
	const email = canonical(input.email);
	await db.batch([
		forgetOwner(db, email),
		...writeMember(db, { ...input, email }),
		...revokeAgents(db, email),
	]);
}

/** Makes `email` an owner, dropping whatever limited access it had. */
export async function setOwner(
	db: D1Database,
	input: { email: string; name: string | null },
): Promise<void> {
	const email = canonical(input.email);
	await db.batch([
		db
			.prepare(
				`INSERT INTO owner_identities (kind, identity, label, linked_at, linked_via)
         VALUES ('email', ?, ?, ?, 'web') ON CONFLICT(kind, identity) DO NOTHING`,
			)
			.bind(email, input.name, new Date().toISOString()),
		...forgetMember(db, email),
	]);
}

/**
 * Takes an address out of both lists and ends what it had open: web sessions,
 * and the refresh tokens and consents of the agents it connected.
 *
 * Being on neither list already denies, because every request reads them; the
 * rest goes so that adding the same address again later starts from a fresh
 * sign-in instead of reviving an old browser or agent. The user row, with its
 * password and second factor, stays.
 *
 * Returns false when the address was on neither list.
 */
export async function removeUser(db: D1Database, address: string): Promise<boolean> {
	const email = canonical(address);
	const known =
		(await isMember(db, email)) || (await listOwnerEmails(db)).some((row) => row.email === email);
	if (!known) return false;
	await db.batch([
		forgetOwner(db, email),
		...forgetMember(db, email),
		...revokeAgents(db, email),
		db
			.prepare(
				`DELETE FROM "session" WHERE "userId" IN (SELECT "id" FROM "user" WHERE lower("email") = ?)`,
			)
			.bind(email),
	]);
	return true;
}
