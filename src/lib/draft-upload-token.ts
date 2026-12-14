/**
 * Upload links for agent drafts (`manage_draft_attachments` `create_upload`).
 *
 * The token in the link is `<payload>.<mac>`: the payload names the mailbox, the
 * draft, the grant and the expiry, and the MAC (HMAC-SHA256 over the auth secret,
 * tag "mcp-draft-upload.v1", so it never verifies as any other proof) shows this
 * Worker issued it. A forged or expired link is refused before anything is read
 * or woken: no D1 row, no Durable Object. Single use is the mailbox DO's job: the
 * grant the token names is deleted when the upload consumes it.
 */
import { base64url, base64urlDecode, hmacSha256, timingSafeEqual } from "./crypto";

const TAG = "mcp-draft-upload.v1";
export const DRAFT_UPLOAD_TTL_MS = 10 * 60 * 1000;

export type DraftUploadClaim = {
	mailboxId: string;
	draftId: string;
	grantId: string;
	/** Expiry, epoch milliseconds. */
	exp: number;
};

async function mac(secret: string, payload: string): Promise<string> {
	return base64url(await hmacSha256(secret, `${TAG}\n${payload}`));
}

export async function signDraftUploadToken(
	secret: string,
	claim: DraftUploadClaim,
): Promise<string> {
	const payload = base64url(
		new TextEncoder().encode(
			JSON.stringify({ m: claim.mailboxId, d: claim.draftId, g: claim.grantId, e: claim.exp }),
		),
	);
	return `${payload}.${await mac(secret, payload)}`;
}

/** The claim of a token this Worker issued and that has not expired; null otherwise. */
export async function verifyDraftUploadToken(
	secret: string,
	token: string,
	now = Date.now(),
): Promise<DraftUploadClaim | null> {
	const [payload, sig, extra] = token.split(".");
	if (!payload || !sig || extra !== undefined || token.length > 1024) return null;
	if (!timingSafeEqual(await mac(secret, payload), sig)) return null;
	const bytes = base64urlDecode(payload);
	if (!bytes) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
	const { m, d, g, e } = (parsed ?? {}) as Record<string, unknown>;
	if (typeof m !== "string" || typeof d !== "string" || typeof g !== "string") return null;
	if (!m || !d || !g) return null;
	if (typeof e !== "number" || !Number.isFinite(e)) return null;
	if (e <= now || e > now + 2 * DRAFT_UPLOAD_TTL_MS) return null;
	return { mailboxId: m, draftId: d, grantId: g, exp: e };
}
