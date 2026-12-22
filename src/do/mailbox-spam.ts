/**
 * Moving a sender's stored mail into and out of Spam. New mail is classified at
 * ingest (mailbox-ingest.ts); this covers what had already arrived.
 */
import { INSTANCE_AUTH_KIND } from "../lib/auth-mail";
import { SPAM_KIND } from "../lib/spam";

export type SpamChange = {
	/** `user@host` or `@host`. */
	pattern: string;
	spam: boolean;
	/** When unblocking: blocks still in force, whose mail stays in Spam. */
	keep?: string[];
};

function senderClause(pattern: string): { sql: string; value: string } {
	// A domain is matched on the suffix, compared as text: `_` and `%` are legal
	// in addresses and must not act as LIKE wildcards.
	return pattern.startsWith("@")
		? { sql: "substr(lower(from_addr), -length(?)) = ?", value: pattern }
		: { sql: "lower(from_addr) = ?", value: pattern };
}

const params = (clause: { value: string }) =>
	clause.value.startsWith("@") ? [clause.value, clause.value] : [clause.value];

/** Returns how many messages changed. */
export function applySpam(sql: SqlStorage, change: SpamChange): number {
	const match = senderClause(change.pattern);
	const keep = change.spam ? [] : (change.keep ?? []).map(senderClause);
	// This instance's own sign-in mail is never filed away: that would lock the
	// owner out. DMARC reports keep their own kind.
	const from = change.spam
		? `automated_kind IS NULL AND (sensitive_kind IS NULL OR sensitive_kind != '${INSTANCE_AUTH_KIND}')`
		: `automated_kind = '${SPAM_KIND}'`;
	const except = keep.map((clause) => ` AND NOT (${clause.sql})`).join("");
	// RETURNING, not rowsWritten: that one also counts index writes.
	const moved = sql.exec(
		`UPDATE messages SET automated_kind = ?, ${change.spam ? "is_read = 1, " : ""}updated_at = ?
      WHERE direction = 'inbound' AND ${from} AND ${match.sql}${except}
      RETURNING id`,
		change.spam ? SPAM_KIND : null,
		new Date().toISOString(),
		...params(match),
		...keep.flatMap(params),
	);
	return moved.toArray().length;
}
