import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleAuthRequest } from "#/api/better-auth";
import { createApiApp } from "#/api/hono";
import type { AppUser } from "#/api/user-routes";
import { insertAlias, insertDomain, insertMailbox } from "#/db/d1";
import { mailboxStub } from "#/lib/mailbox-stub";
import worker from "#/server";
import migrationInitial from "../../migrations/d1/0001_initial.sql?raw";
import migrationMessageIndex from "../../migrations/d1/0002_message_index.sql?raw";
import migrationMailboxOwner from "../../migrations/d1/0003_mailbox_owner.sql?raw";
import migrationRuntimeConfig from "../../migrations/d1/0009_runtime_config.sql?raw";
import migrationOwnerRegistry from "../../migrations/d1/0012_owner_registry.sql?raw";
import migrationBetterAuth from "../../migrations/d1/0016_better_auth.sql?raw";
import migrationBetterAuthMcp from "../../migrations/d1/0017_better_auth_mcp.sql?raw";
import migrationBetterAuthMcpFkFix from "../../migrations/d1/0018_better_auth_mcp_fk_fix.sql?raw";
import migrationTwoFactor from "../../migrations/d1/0019_two_factor.sql?raw";
import migrationAuthUpgrade from "../../migrations/d1/0021_better_auth_1_7_20.sql?raw";
import migrationMembers from "../../migrations/d1/0036_members.sql?raw";
import { applyMigrations } from "../helpers/migrations";

const db = (env as Env).INDEX_DB;
const ORIGIN = "https://example.com";
const OWNER = "owner@example.com";
const ANA = "ana@example.com";
const BOOT = "boot@example.com";

const authEnv = {
	...env,
	BETTER_AUTH_SECRET: "test-secret-0123456789-0123456789-0123",
	OWNER_BOOTSTRAP_EMAILS: BOOT,
} as Env;

beforeAll(async () => {
	await applyMigrations(
		db,
		migrationInitial,
		migrationMessageIndex,
		migrationMailboxOwner,
		migrationRuntimeConfig,
		migrationOwnerRegistry,
		migrationBetterAuth,
		migrationBetterAuthMcp,
		migrationBetterAuthMcpFkFix,
		migrationTwoFactor,
		migrationAuthUpgrade,
		migrationMembers,
	);
});

beforeEach(async () => {
	for (const table of [
		"member_access",
		"members",
		"routing_rules",
		"aliases",
		"mailboxes",
		"domains",
		"owner_identities",
		"oauthAccessToken",
		"oauthRefreshToken",
		"oauthConsent",
		"session",
		"verification",
		"rateLimit",
		"ops_events",
	]) {
		await db.prepare(`DELETE FROM "${table}"`).run();
	}
});

async function call(
	method: string,
	path: string,
	opts: { cookie?: string; body?: unknown; origin?: string | null; env?: Env; base?: string } = {},
): Promise<Response> {
	const base = opts.base ?? ORIGIN;
	const origin = opts.origin === undefined ? base : opts.origin;
	const ctx = createExecutionContext();
	const response = await worker.fetch(
		new Request(`${base}${path}`, {
			method,
			headers: {
				"content-type": "application/json",
				...(origin ? { origin } : {}),
				...(opts.cookie ? { cookie: opts.cookie } : {}),
			},
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
		}),
		opts.env ?? authEnv,
		ctx,
	);
	await waitOnExecutionContext(ctx);
	return response;
}

const cookiesOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0]!)
		.join("; ");

async function ownerSession(): Promise<string> {
	const code = crypto.randomUUID();
	await db
		.prepare(
			`INSERT INTO owner_pairing_codes (code, created_at, expires_at, issued_by) VALUES (?, ?, ?, 'manual')`,
		)
		.bind(code, new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString())
		.run();
	const response = await call("POST", "/api/auth/pairing", { body: { email: OWNER, code } });
	expect(response.status).toBe(200);
	return cookiesOf(response);
}

/** Asks for a sign-in code as the login page does; null when no mail went out. */
async function requestCode(email: string): Promise<string | null> {
	const sent: string[] = [];
	await handleAuthRequest(
		new Request(`${ORIGIN}/api/auth/email-otp/send-verification-otp`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: ORIGIN },
			body: JSON.stringify({ email, type: "sign-in" }),
		}),
		authEnv,
		{ mailSender: { sendMail: async (message) => void sent.push(message.text) } },
	);
	for (let waited = 0; sent.length === 0 && waited < 500; waited += 25) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return sent[0]?.match(/\b(\d{6})\b/)?.[1] ?? null;
}

async function signIn(email: string): Promise<string> {
	const otp = await requestCode(email);
	expect(otp).toMatch(/^\d{6}$/);
	const response = await call("POST", "/api/auth/sign-in/email-otp", { body: { email, otp } });
	expect(response.status).toBe(200);
	return cookiesOf(response);
}

async function users(cookie: string): Promise<AppUser[]> {
	const response = await call("GET", "/api/users", { cookie });
	expect(response.status).toBe(200);
	return ((await response.json()) as { users: AppUser[] }).users;
}

describe("adding a user", () => {
	it("opens the sign-in gate for that address and nobody else", async () => {
		const cookie = await ownerSession();
		expect(await requestCode(ANA)).toBeNull();

		const added = await call("POST", "/api/users", {
			cookie,
			body: { email: " Ana@Example.com ", name: "Ana", role: "admin" },
		});
		expect(added.status).toBe(201);
		expect(await added.json()).toEqual({ email: ANA, created: true });
		expect((await users(cookie)).find((u) => u.email === ANA)).toMatchObject({
			name: "Ana",
			role: "admin",
			signed_in: false,
			is_you: false,
		});

		const ana = await signIn(ANA);
		const me = await call("GET", "/api/me", { cookie: ana });
		expect(await me.json()).toMatchObject({ email: ANA });
		expect((await call("GET", "/api/mailboxes", { cookie: ana })).status).toBe(200);
		expect((await users(cookie)).find((u) => u.email === ANA)).toMatchObject({ signed_in: true });
		expect(await requestCode("stranger@example.com")).toBeNull();

		const event = await db
			.prepare(`SELECT subject, payload_json FROM ops_events WHERE event_type = 'owner.user_added'`)
			.first<{ subject: string; payload_json: string }>();
		expect(event?.subject).toBe(ANA);
		expect(JSON.parse(event!.payload_json)).toMatchObject({ by: OWNER });
	});

	it("is a no-op for someone who already has access, and refuses a non-address", async () => {
		const cookie = await ownerSession();
		const body = { email: ANA, role: "admin" };
		expect((await call("POST", "/api/users", { cookie, body })).status).toBe(201);
		const again = await call("POST", "/api/users", { cookie, body });
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({ email: ANA, created: false });
		const bad = await call("POST", "/api/users", { cookie, body: { email: "ana", role: "admin" } });
		expect(bad.status).toBe(400);
		// Full access is never a default.
		const roleless = await call("POST", "/api/users", { cookie, body: { email: "b@example.com" } });
		expect(roleless.status).toBe(400);
	});

	it("needs a signed-in user and a matching Origin", async () => {
		const cookie = await ownerSession();
		const body = { email: ANA, role: "admin" };
		expect((await call("GET", "/api/users")).status).toBe(401);
		expect((await call("POST", "/api/users", { body })).status).toBe(401);
		expect((await call("POST", "/api/users", { cookie, body, origin: null })).status).toBe(403);
		expect(
			(await call("POST", "/api/users", { cookie, body, origin: "https://evil.example" })).status,
		).toBe(403);
		expect((await users(cookie)).map((u) => u.email)).not.toContain(ANA);
	});

	it("does not lock out the localhost bypass identity", async () => {
		const local = {
			env: { ...env, BETTER_AUTH_SECRET: "", OWNER_BOOTSTRAP_EMAILS: "" } as Env,
			base: "http://localhost",
		};
		const body = { email: ANA, role: "admin" };
		expect((await call("POST", "/api/users", { ...local, body })).status).toBe(201);
		expect((await call("GET", "/api/me", local)).status).toBe(200);
	});
});

describe("removing a user", () => {
	it("ends their session at once, closes the gate, and disconnects their agents", async () => {
		const cookie = await ownerSession();
		await call("POST", "/api/users", { cookie, body: { email: ANA, role: "admin" } });
		const ana = await signIn(ANA);
		const { id } = (await db
			.prepare(`SELECT id FROM "user" WHERE email = ?`)
			.bind(ANA)
			.first<{ id: string }>())!;
		await db.batch([
			db.prepare(
				`INSERT OR IGNORE INTO "oauthClient" ("id", "clientId", "redirectUris") VALUES ('c', 'c', '[]')`,
			),
			db
				.prepare(
					`INSERT INTO "oauthRefreshToken" ("id", "token", "clientId", "userId", "scopes") VALUES ('r', 'r', 'c', ?, '')`,
				)
				.bind(id),
			db
				.prepare(
					`INSERT INTO "oauthAccessToken" ("id", "token", "clientId", "userId", "refreshId", "scopes") VALUES ('a', 'a', 'c', ?, 'r', '')`,
				)
				.bind(id),
		]);

		const removed = await call("DELETE", `/api/users/${encodeURIComponent(ANA)}`, { cookie });
		expect(removed.status).toBe(200);

		expect((await call("GET", "/api/mailboxes", { cookie: ana })).status).toBe(403);
		expect(await requestCode(ANA)).toBeNull();
		for (const table of ["session", "oauthRefreshToken", "oauthAccessToken"]) {
			const row = await db
				.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "userId" = ?`)
				.bind(id)
				.first<{ n: number }>();
			expect(row?.n, table).toBe(0);
		}
		// The one who removed them is untouched.
		expect((await users(cookie)).map((u) => u.email)).toEqual([OWNER, BOOT]);
	});

	it("refuses yourself, an address set by the secret, and an unknown one", async () => {
		const cookie = await ownerSession();
		const remove = (email: string) =>
			call("DELETE", `/api/users/${encodeURIComponent(email)}`, { cookie });
		expect((await remove(OWNER.toUpperCase())).status).toBe(409);
		expect((await remove(BOOT)).status).toBe(409);
		expect((await remove("nobody@example.com")).status).toBe(404);
		expect((await users(cookie)).find((u) => u.email === BOOT)).toMatchObject({
			from_secret: true,
		});
	});
});

const SALES = "mbx_sales";
const SUPPORT = "mbx_support";
const OTHER = "mbx_other";

/** Two mailboxes on shop.test and one on other.test. */
async function seedMailboxes(): Promise<void> {
	for (const domain of ["shop.test", "other.test"]) {
		await insertDomain(db, { id: domain, domain, zone_id: "z", status: "active" });
	}
	for (const [id, address] of [
		[SALES, "sales@shop.test"],
		[SUPPORT, "support@shop.test"],
		[OTHER, "hello@other.test"],
	] as const) {
		await insertMailbox(db, {
			mailbox_id: id,
			primary_address: address,
			display_name: null,
			status: "active",
			owner_email: OWNER,
		});
		await insertAlias(db, {
			alias_address: address,
			mailbox_id: id,
			domain_id: address.split("@")[1]!,
			status: "active",
		});
	}
}

type Access = { mailboxes?: string[]; domains?: string[] };

/** Seeds, adds ana with `access`, and signs both in. */
async function member(access: Access): Promise<{ cookie: string; ana: string }> {
	await seedMailboxes();
	const cookie = await ownerSession();
	const added = await call("POST", "/api/users", {
		cookie,
		body: { email: ANA, role: "member", ...access },
	});
	expect(added.status, await added.clone().text()).toBe(201);
	return { cookie, ana: await signIn(ANA) };
}

async function visible(cookie: string): Promise<string[]> {
	const response = await call("GET", "/api/mailboxes", { cookie });
	expect(response.status).toBe(200);
	const { mailboxes } = (await response.json()) as { mailboxes: Array<{ mailbox_id: string }> };
	return mailboxes.map((row) => row.mailbox_id).sort();
}

const setAccess = (cookie: string, body: Access & { role: string }) =>
	call("PUT", `/api/users/${encodeURIComponent(ANA)}`, { cookie, body });

describe("a member", () => {
	it("opens the mailbox they were given and no other", async () => {
		const { ana } = await member({ mailboxes: [SALES] });
		expect(await visible(ana)).toEqual([SALES]);
		expect(await (await call("GET", "/api/me", { cookie: ana })).json()).toMatchObject({
			role: "member",
		});
		const aliases = await (await call("GET", "/api/aliases", { cookie: ana })).json();
		expect(aliases).toMatchObject({ aliases: [{ alias_address: "sales@shop.test" }] });
		expect(JSON.stringify(aliases)).not.toContain("support@");

		for (const path of ["threads", "counts", "drafts", "search?q=a"]) {
			const own = await call("GET", `/api/mailboxes/${SALES}/${path}`, { cookie: ana });
			expect(own.status, path).toBe(200);
			const other = await call("GET", `/api/mailboxes/${SUPPORT}/${path}`, { cookie: ana });
			expect(other.status, path).toBe(403);
		}
	});

	it("gets every mailbox of a domain, including one created later", async () => {
		const { ana } = await member({ domains: ["shop.test"] });
		expect(await visible(ana)).toEqual([SALES, SUPPORT].sort());
		await insertMailbox(db, {
			mailbox_id: "mbx_new",
			primary_address: "new@shop.test",
			display_name: null,
			status: "active",
			owner_email: OWNER,
		});
		await insertMailbox(db, {
			mailbox_id: "mbx_sub",
			primary_address: "x@sub.shop.test",
			display_name: null,
			status: "active",
			owner_email: OWNER,
		});
		expect(await visible(ana)).toEqual([SALES, SUPPORT, "mbx_new"].sort());
	});

	it("reaches no route beyond mail, whatever is registered", async () => {
		const { ana } = await member({ mailboxes: [SALES] });
		const mail =
			/^\/api\/mailboxes\/:mailboxId\/(threads|counts|messages|bulk-actions|purge|search|drafts)(\/|$)/;
		const open = new Set([
			"GET /api/me",
			"POST /api/account/password",
			"GET /api/mailboxes",
			"GET /api/aliases",
		]);
		const routes = createApiApp()
			.routes.filter((route) => route.method !== "ALL" && route.path.startsWith("/api/"))
			.map((route) => `${route.method} ${route.path}`)
			.concat(
				// Registered in server.ts on the same app.
				"POST /api/mailboxes/:mailboxId/transactional/templates",
				"GET /api/mailboxes/:mailboxId/transactional/templates",
				"PUT /api/mailboxes/:mailboxId/transactional/templates/:templateId",
				"POST /api/mailboxes/:mailboxId/transactional/templates/:templateId/archive",
			)
			.filter((route) => route !== "GET /api/health");
		expect(routes.length).toBeGreaterThan(60);
		for (const route of new Set(routes)) {
			const [method, path] = route.split(" ") as [string, string];
			const fill = (id: string) =>
				path
					.replace(":mailboxId", id)
					.replace(":email", encodeURIComponent(OWNER))
					.replace(/:[a-zA-Z]+/g, "x");
			const body = method === "GET" || method === "DELETE" ? undefined : {};
			if (!open.has(route) && !mail.test(path)) {
				const own = await call(method, fill(SALES), { cookie: ana, body });
				expect(own.status, `${route} on their own mailbox`).toBe(403);
			}
			if (path.includes(":mailboxId")) {
				const other = await call(method, fill(OTHER), { cookie: ana, body });
				expect(other.status, `${route} on another mailbox`).toBe(403);
			}
		}
		const socket = await call("GET", `/api/mailboxes/${OTHER}/ws`, { cookie: ana });
		expect(socket.status).toBe(403);
	});

	it("writes their own drafts but cannot touch an agent's", async () => {
		const { cookie, ana } = await member({ mailboxes: [SALES] });
		const drafts = `/api/mailboxes/${SALES}/drafts`;
		const draft = { to: ["c@example.org"], subject: "Hi", bodyText: "Hello" };
		const own = await call("POST", drafts, { cookie: ana, body: draft });
		expect(own.ok).toBe(true);
		const ownId = ((await own.json()) as { id: string }).id;
		const edited = await call("PATCH", `${drafts}/${ownId}`, {
			cookie: ana,
			body: { subject: "Hi again" },
		});
		expect(edited.status).toBe(200);

		const made = await mailboxStub(env as Env, SALES).fetch("https://mailbox-do/drafts", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...draft, origin: "mcp", idempotencyKey: crypto.randomUUID() }),
		});
		const agentId = ((await made.json()) as { id: string }).id;
		expect(agentId).toBeTruthy();
		const refused = async (method: string, path: string, body?: unknown) => {
			const response = await call(method, `${drafts}/${agentId}${path}`, { cookie: ana, body });
			expect(response.status, `${method} ${path}`).toBe(403);
			expect(await response.json()).toEqual({ error: "agent_draft_owner_only" });
		};
		await refused("PATCH", "", { subject: "Mine now" });
		await refused("POST", "/request-send", {});
		await refused("POST", "/confirm-send", { idempotencyKey: "k" });
		await refused("POST", "/cancel");
		await refused("DELETE", "/attachments/x");
		// Still the agent's, and an admin can still take it over.
		const read = await call("GET", `${drafts}/${agentId}`, { cookie: ana });
		expect(await read.json()).toMatchObject({ draft: { origin: "mcp", subject: "Hi" } });
		const taken = await call("PATCH", `${drafts}/${agentId}`, {
			cookie,
			body: { subject: "Mine now" },
		});
		expect(taken.status).toBe(200);
	});

	it("never opens a mailbox where another user's sign-in code arrives", async () => {
		const { cookie, ana } = await member({ domains: ["shop.test"], mailboxes: [OTHER] });
		expect(await visible(ana)).toEqual([OTHER, SALES, SUPPORT].sort());

		// An admin whose address is an alias of a granted mailbox.
		await insertAlias(db, {
			alias_address: "boss@shop.test",
			mailbox_id: SALES,
			domain_id: "shop.test",
			status: "active",
		});
		await call("POST", "/api/users", { cookie, body: { email: "boss@shop.test", role: "admin" } });
		// Another member, caught by a catch-all rule instead.
		await db
			.prepare(
				`INSERT INTO routing_rules (id, domain_id, pattern, priority, action, mailbox_id, enabled, created_at, updated_at)
         VALUES ('r', 'other.test', '*', 1, 'store', ?, 1, '', '')`,
			)
			.bind(OTHER)
			.run();
		await call("POST", "/api/users", {
			cookie,
			body: { email: "bob@other.test", role: "member", mailboxes: [OTHER] },
		});

		expect(await visible(ana)).toEqual([SUPPORT]);
		const threads = await call("GET", `/api/mailboxes/${SALES}/threads`, { cookie: ana });
		expect(threads.status).toBe(403);
		const listed = await users(cookie);
		expect(listed.find((u) => u.email === ANA)?.withheld.sort()).toEqual([OTHER, SALES].sort());
		// Bob's own codes are his to read.
		expect(listed.find((u) => u.email === "bob@other.test")?.withheld).toEqual([]);
	});

	it("follows a change of access on the next request, in both directions", async () => {
		const { cookie, ana } = await member({ mailboxes: [SALES] });
		expect((await setAccess(cookie, { role: "member", mailboxes: [OTHER] })).status).toBe(200);
		expect(await visible(ana)).toEqual([OTHER]);
		expect((await call("GET", `/api/mailboxes/${SALES}/threads`, { cookie: ana })).status).toBe(
			403,
		);

		expect((await setAccess(cookie, { role: "admin" })).status).toBe(200);
		expect(await visible(ana)).toHaveLength(3);
		expect((await call("GET", "/api/users", { cookie: ana })).status).toBe(200);

		expect((await setAccess(cookie, { role: "member" })).status).toBe(200);
		expect(await visible(ana)).toEqual([]);
		expect((await call("GET", "/api/users", { cookie: ana })).status).toBe(403);

		const gone = await call("DELETE", `/api/users/${encodeURIComponent(ANA)}`, { cookie });
		expect(gone.status).toBe(200);
		expect((await call("GET", "/api/mailboxes", { cookie: ana })).status).toBe(403);
		expect(await requestCode(ANA)).toBeNull();
		const left = await db.prepare("SELECT COUNT(*) AS n FROM member_access").first<{ n: number }>();
		expect(left?.n).toBe(0);
	});

	it("is dropped from live updates when access changes", async () => {
		const { cookie } = await member({ mailboxes: [SALES] });
		const upgraded = await mailboxStub(env as Env, SALES).fetch(
			`https://mailbox-do/ws?mailboxId=${SALES}`,
			{ headers: { Upgrade: "websocket" } },
		);
		const socket = upgraded.webSocket!;
		const closed = new Promise<number>((resolve) => {
			socket.addEventListener("close", (event) => resolve(event.code));
		});
		socket.accept();
		await setAccess(cookie, { role: "member", mailboxes: [OTHER] });
		expect(await closed).toBe(4001);
	});

	it("cannot be given what does not exist, and nobody changes their own access", async () => {
		const { cookie } = await member({ mailboxes: [SALES] });
		const unknownMailbox = await setAccess(cookie, { role: "member", mailboxes: ["mbx_typo"] });
		expect(unknownMailbox.status).toBe(400);
		const unknownDomain = await setAccess(cookie, { role: "member", domains: ["typo.test"] });
		expect(unknownDomain.status).toBe(400);
		const self = await call("PUT", `/api/users/${encodeURIComponent(OWNER)}`, {
			cookie,
			body: { role: "member" },
		});
		expect(self.status).toBe(409);
	});

	it("is not an owner to anything that reads the owner registry", async () => {
		await member({ domains: ["shop.test"] });
		const { requireMcpOwner, resolveOwnerEmails } = await import("#/api/auth");
		const owners = await resolveOwnerEmails(authEnv);
		expect(owners).not.toContain(ANA);
		expect(() => requireMcpOwner({ userId: "x", email: ANA, owners }, authEnv)).toThrow();
	});
});
