/**
 * Mail kept out of the normal folders, marked in `messages.automated_kind`:
 * DMARC aggregate reports (src/lib/automated-mail.ts) and mail from senders the
 * owner marked as spam (src/lib/spam.ts).
 *
 * Absent: everything. `exclude`: the web's normal folders, where neither is
 * listed nor counted, and a conversation made only of them disappears while a
 * person's conversation that happens to hold one stays. `only`: the "DMARC
 * reports" view. `spam`: the Spam view. `no_spam`: what agents and Telegram
 * search see.
 */
import { SPAM_KIND } from "../lib/spam";

export type ReportsFilter = "exclude" | "only" | "spam" | "no_spam";

export function parseReportsFilter(value: string | null | undefined): ReportsFilter | undefined {
	return value === "exclude" || value === "only" || value === "spam" || value === "no_spam"
		? value
		: undefined;
}

export function reportsClause(alias: string, reports: ReportsFilter | undefined): string {
	if (reports === "exclude") return ` AND ${alias}.automated_kind IS NULL`;
	if (reports === "only") return ` AND ${alias}.automated_kind = 'dmarc_report'`;
	// Deleting from Spam takes a message out of that view.
	if (reports === "spam") {
		return ` AND ${alias}.automated_kind = '${SPAM_KIND}' AND ${alias}.state != 'trash'`;
	}
	if (reports === "no_spam") {
		return ` AND (${alias}.automated_kind IS NULL OR ${alias}.automated_kind != '${SPAM_KIND}')`;
	}
	return "";
}

/**
 * The same filter on search hits. Written against the hidden messages only, so
 * it is answered from their partial index instead of reading the whole mailbox.
 */
export function searchClause(reports: ReportsFilter | undefined): string {
	if (!reports) return "";
	const ids = (where: string) => `(SELECT m.id FROM messages m WHERE ${where})`;
	if (reports === "exclude") {
		return ` AND message_id NOT IN ${ids("m.automated_kind IS NOT NULL")}`;
	}
	if (reports === "no_spam") {
		return ` AND message_id NOT IN ${ids(`m.automated_kind = '${SPAM_KIND}'`)}`;
	}
	return ` AND message_id IN ${ids(`1 = 1${reportsClause("m", reports)}`)}`;
}
