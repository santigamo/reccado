/**
 * PUT /mcp/uploads/:token — the other half of `manage_draft_attachments`
 * `create_upload`. The agent sends a file's raw bytes here (curl -T) instead of
 * pasting it as base64 into a tool call, so the file never passes through the
 * model.
 *
 * The token is the only credential (lib/draft-upload-token.ts): an HMAC this
 * Worker issued, naming one mailbox, one draft and one grant, valid 10 minutes.
 * A forged or expired token is refused here, before any D1 read or Durable
 * Object wake-up. The mailbox DO then takes the grant (single use: a second PUT
 * finds nothing) and storeDraftUpload re-checks, as requester "mcp", that the
 * draft is still the agent's plain draft and within the 20-file / 17 MiB limits.
 * The file goes out only with the draft, after the owner approves it, and the
 * approval page lists it.
 *
 * Outside /api (MCP never reaches /api) and outside the OAuth handler (the
 * agent's shell has the link, not the MCP client's access token). JSON only,
 * no CORS, nothing cached.
 */
import { MAX_ATTACHMENT_BYTES } from "../lib/attachment-limits";
import { approvalProofSecret } from "../lib/approvals";
import type { DraftAttachmentDto } from "../do/mailbox-draft-attachments";
import { storeDraftUpload } from "../lib/draft-attachment-upload";
import { verifyDraftUploadToken } from "../lib/draft-upload-token";
import { mailboxStub } from "../lib/mailbox-stub";
import { readBodyCapped } from "../lib/read-capped";
import { DRAFT_ATTACHMENT_ERRORS, toMcpDraftAttachment } from "./mailbox-facade";

export const DRAFT_UPLOAD_PATH_PREFIX = "/mcp/uploads/";

function json(body: unknown, status: number, extra?: Record<string, string>): Response {
	return Response.json(body, {
		status,
		headers: {
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			...extra,
		},
	});
}

export async function handleDraftUpload(request: Request, env: Env): Promise<Response> {
	const token = new URL(request.url).pathname.slice(DRAFT_UPLOAD_PATH_PREFIX.length);
	if (request.method !== "PUT") return json({ error: "method_not_allowed" }, 405, { Allow: "PUT" });
	const secret = approvalProofSecret(env);
	if (!secret) return json({ error: "upload_unavailable" }, 503);
	// Unknown, forged, expired and already-used links all read the same.
	const claim = token ? await verifyDraftUploadToken(secret, token) : null;
	if (!claim) return json({ error: "upload_not_found" }, 404);
	const declared = Number(request.headers.get("content-length") ?? "NaN");
	if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES)
		return json({ error: "attachment_too_large", maxBytes: MAX_ATTACHMENT_BYTES }, 413);

	const stub = mailboxStub(env, claim.mailboxId);
	const draftPath = `https://mailbox-do/drafts/${encodeURIComponent(claim.draftId)}/attachments`;
	const taken = await stub.fetch(`${draftPath}/upload-grants`, {
		method: "DELETE",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ grantId: claim.grantId }),
	});
	if (!taken.ok) {
		await request.body?.cancel().catch(() => undefined);
		return json({ error: "upload_not_found" }, 404);
	}
	const { grant } = (await taken.json()) as {
		grant: { filename: string; contentType: string | null };
	};

	// Read with a cap: a body sent without Content-Length (curl from stdin) is
	// chunked, so the declared size above is not the only check.
	const bytes = await readBodyCapped(request.body, MAX_ATTACHMENT_BYTES);
	if (!bytes) return json({ error: "attachment_too_large", maxBytes: MAX_ATTACHMENT_BYTES }, 413);
	if (bytes.byteLength === 0) return json({ error: "attachment_empty" }, 400);

	// The type the agent declared wins; curl --data-binary's default form type never names a file.
	const header = request.headers.get("content-type");
	const contentType =
		grant.contentType ??
		(header && !header.startsWith("application/x-www-form-urlencoded") ? header : null);
	const stored = await storeDraftUpload(env, stub, {
		mailboxId: claim.mailboxId,
		draftId: claim.draftId,
		filename: grant.filename,
		contentType,
		bytes,
		requester: "mcp",
	});
	if (!stored.ok) {
		const body = (await stored.json().catch(() => null)) as { error?: string } | null;
		const code = body?.error && DRAFT_ATTACHMENT_ERRORS.has(body.error) ? body.error : null;
		return code ? json({ error: code }, stored.status) : json({ error: "internal_error" }, 500);
	}
	const { attachment } = (await stored.json()) as { attachment: DraftAttachmentDto };
	return json({ draft_id: claim.draftId, attachment: toMcpDraftAttachment(attachment) }, 201);
}
