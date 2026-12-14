import { describe, expect, it } from "vitest";
import {
	DRAFT_UPLOAD_TTL_MS,
	signDraftUploadToken,
	verifyDraftUploadToken,
} from "../../src/lib/draft-upload-token";
import { readBodyCapped } from "../../src/lib/read-capped";

const SECRET = "s".repeat(40);
const NOW = 1_800_000_000_000;
const claim = { mailboxId: "mbx_1", draftId: "draft_1", grantId: "grant_1", exp: NOW + 60_000 };

describe("draft upload tokens", () => {
	it("verifies a token it signed and returns its claim", async () => {
		const token = await signDraftUploadToken(SECRET, claim);
		expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
		expect(await verifyDraftUploadToken(SECRET, token, NOW)).toEqual(claim);
	});

	it("refuses another secret, a changed payload, a changed MAC and junk", async () => {
		const token = await signDraftUploadToken(SECRET, claim);
		const [payload, mac] = token.split(".") as [string, string];
		const other = await signDraftUploadToken(SECRET, { ...claim, mailboxId: "mbx_2" });
		expect(await verifyDraftUploadToken("t".repeat(40), token, NOW)).toBeNull();
		expect(await verifyDraftUploadToken(SECRET, `${other.split(".")[0]}.${mac}`, NOW)).toBeNull();
		expect(await verifyDraftUploadToken(SECRET, `${payload}.${mac.slice(0, -1)}A`, NOW)).toBeNull();
		for (const junk of ["", ".", "a.b", `${token}.x`, `${payload}.`])
			expect(await verifyDraftUploadToken(SECRET, junk, NOW)).toBeNull();
	});

	it("refuses an expired token, and one that claims an expiry too far ahead", async () => {
		const expired = await signDraftUploadToken(SECRET, { ...claim, exp: NOW - 1 });
		const far = await signDraftUploadToken(SECRET, {
			...claim,
			exp: NOW + 3 * DRAFT_UPLOAD_TTL_MS,
		});
		expect(await verifyDraftUploadToken(SECRET, expired, NOW)).toBeNull();
		expect(await verifyDraftUploadToken(SECRET, far, NOW)).toBeNull();
	});
});

describe("readBodyCapped", () => {
	function stream(...chunks: number[]) {
		return new ReadableStream<Uint8Array>({
			start(controller) {
				for (const size of chunks) controller.enqueue(new Uint8Array(size).fill(7));
				controller.close();
			},
		});
	}

	it("returns the whole body up to the cap, and null past it", async () => {
		expect((await readBodyCapped(stream(3, 4), 7))?.byteLength).toBe(7);
		expect(await readBodyCapped(stream(3, 5), 7)).toBeNull();
		expect((await readBodyCapped(null, 7))?.byteLength).toBe(0);
	});
});
