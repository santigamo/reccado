/**
 * Blocked senders: what the owner marked as spam. A block is an address
 * (`user@host`) or a whole domain (`@host`), matched against the From header.
 * Blocked mail is never rejected or dropped: it is stored like any other and
 * filed under Spam, so a mistake is one click to undo.
 */

/** `messages.automated_kind` of mail from a blocked sender. */
export const SPAM_KIND = "spam";

/**
 * Providers whose domain thousands of unrelated people share: only single
 * addresses there can be blocked.
 */
const SHARED_DOMAINS = new Set([
	"aol.com",
	"gmail.com",
	"gmx.com",
	"gmx.de",
	"gmx.es",
	"gmx.net",
	"googlemail.com",
	"hotmail.com",
	"hotmail.es",
	"icloud.com",
	"live.com",
	"mail.com",
	"me.com",
	"outlook.com",
	"outlook.es",
	"proton.me",
	"protonmail.com",
	"web.de",
	"yahoo.com",
	"yahoo.es",
	"yandex.com",
]);

export function domainOf(address: string): string {
	return address.slice(address.lastIndexOf("@") + 1);
}

export function isSharedDomain(domain: string): boolean {
	return SHARED_DOMAINS.has(domain.toLowerCase());
}

/** `user@host` or `@host`, lowercased; null when it is neither. */
export function normalizeBlockPattern(value: string): string | null {
	const pattern = value.trim().toLowerCase();
	return /^[^\s@<>,;]*@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(pattern) ? pattern : null;
}

/** The patterns that would block this address. */
export function patternsFor(address: string): string[] {
	const normalized = address.trim().toLowerCase();
	if (!normalized.includes("@")) return [];
	return [normalized, `@${domainOf(normalized)}`];
}

export type BlockRefusal = "own_domain" | "shared_domain";

/**
 * Why a pattern may not be blocked. Own domains are refused so a spoofed "from
 * yourself" spam can never hide your own mail.
 */
export function blockRefusal(pattern: string, ownDomains: Iterable<string>): BlockRefusal | null {
	const domain = domainOf(pattern);
	for (const own of ownDomains) {
		const lowered = own.toLowerCase();
		if (domain === lowered || domain.endsWith(`.${lowered}`)) return "own_domain";
	}
	if (pattern.startsWith("@") && isSharedDomain(domain)) return "shared_domain";
	return null;
}

export async function isBlockedSender(db: D1Database, address: string): Promise<boolean> {
	const patterns = patternsFor(address);
	if (patterns.length === 0) return false;
	const row = await db
		.prepare("SELECT 1 AS hit FROM blocked_senders WHERE pattern IN (?, ?) LIMIT 1")
		.bind(...patterns)
		.first();
	return row !== null;
}
