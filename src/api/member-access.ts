/**
 * What a member's web session may call.
 *
 * An allowlist, checked in the /api/* middleware before any handler runs: a
 * route that is not named here is for owners, so a new one is closed to members
 * until somebody opens it. The handlers check the mailbox again
 * (assertMailboxAccess); neither check relies on the other.
 */
import { mailboxStub } from "../lib/mailbox-stub";

/** Answers trimmed to the member's mailboxes, or about the caller alone. */
const OPEN = new Set([
	"GET /api/me",
	"POST /api/account/password",
	"GET /api/mailboxes",
	"GET /api/aliases",
]);

/** Reading and answering mail. Not here: settings, API keys, templates, suppressions. */
const MAIL =
	/^\/api\/mailboxes\/([^/]+)\/(?:threads|counts|messages|bulk-actions|purge|search|drafts|ws)(?:\/|$)/;

const DRAFT = /^\/api\/mailboxes\/([^/]+)\/drafts\/([^/]+)/;

function decode(segment: string): string | null {
	try {
		return decodeURIComponent(segment);
	} catch {
		return null;
	}
}

export function memberMayCall(
	method: string,
	path: string,
	mailboxIds: readonly string[],
): boolean {
	if (OPEN.has(`${method.toUpperCase()} ${path}`)) return true;
	const mailboxId = decode(MAIL.exec(path)?.[1] ?? "");
	return Boolean(mailboxId) && mailboxIds.includes(mailboxId!);
}

/**
 * An agent's draft goes out, or changes hands, only by an owner's decision
 * (AGENTS.md, "Outbound sending"). A member reads it and nothing else: editing
 * it would take it over and cancel the approval the owner was asked for.
 *
 * Checking before the handler runs is enough: a draft can stop being an agent's
 * but never become one.
 */
export async function touchesAgentDraft(env: Env, method: string, path: string): Promise<boolean> {
	if (method.toUpperCase() === "GET") return false;
	const match = DRAFT.exec(path);
	const mailboxId = decode(match?.[1] ?? "");
	const draftId = decode(match?.[2] ?? "");
	if (!mailboxId || !draftId) return false;
	const response = await mailboxStub(env, mailboxId).fetch(
		`https://mailbox-do/drafts/${encodeURIComponent(draftId)}`,
	);
	// No such draft: the handler answers that.
	if (!response.ok) return false;
	const { draft } = (await response.json()) as { draft?: { origin?: string } | null };
	return draft?.origin === "mcp";
}
