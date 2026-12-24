import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleAuthRequest } from "#/api/better-auth";
import type { AppUser } from "#/api/user-routes";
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
	);
});

beforeEach(async () => {
	for (const table of [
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
			body: { email: " Ana@Example.com ", name: "Ana" },
		});
		expect(added.status).toBe(201);
		expect(await added.json()).toEqual({ email: ANA, created: true });
		expect((await users(cookie)).find((u) => u.email === ANA)).toMatchObject({
			name: "Ana",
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
		const body = { email: ANA };
		expect((await call("POST", "/api/users", { cookie, body })).status).toBe(201);
		const again = await call("POST", "/api/users", { cookie, body });
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({ email: ANA, created: false });
		const bad = await call("POST", "/api/users", { cookie, body: { email: "ana" } });
		expect(bad.status).toBe(400);
	});

	it("needs a signed-in user and a matching Origin", async () => {
		const cookie = await ownerSession();
		const body = { email: ANA };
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
		expect((await call("POST", "/api/users", { ...local, body: { email: ANA } })).status).toBe(201);
		expect((await call("GET", "/api/me", local)).status).toBe(200);
	});
});

describe("removing a user", () => {
	it("ends their session at once, closes the gate, and disconnects their agents", async () => {
		const cookie = await ownerSession();
		await call("POST", "/api/users", { cookie, body: { email: ANA } });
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
