import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { imageTrustPattern } from "#/lib/use-image-senders";
import worker from "#/server";
import migrationImageSenders from "../../migrations/d1/0035_image_senders.sql?raw";
import { applyMigrations } from "../helpers/migrations";

beforeAll(async () => {
	await applyMigrations((env as Env).INDEX_DB, migrationImageSenders);
});

async function api(init?: RequestInit): Promise<Response> {
	const ctx = createExecutionContext();
	const response = await worker.fetch(
		new Request("http://localhost/api/image-senders", init),
		env,
		ctx,
	);
	await waitOnExecutionContext(ctx);
	return response;
}

const trust = (pattern: string) =>
	api({
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ pattern }),
	});

describe("always show images", () => {
	it("trusts the domain, so a sender with a new address each time still matches", () => {
		expect(imageTrustPattern("no-reply-abc123@Mail.Example.com")).toBe("@mail.example.com");
		expect(imageTrustPattern("Ana@gmail.com")).toBe("ana@gmail.com");
	});

	it("is kept by the server", async () => {
		expect((await trust("@Mail.Example.com")).status).toBe(200);
		expect((await trust("@mail.example.com")).status).toBe(200);
		expect(await (await api()).json()).toEqual({ patterns: ["@mail.example.com"] });
	});

	it("refuses a shared provider and junk", async () => {
		expect((await trust("@gmail.com")).status).toBe(400);
		expect((await trust("nope")).status).toBe(400);
	});
});
