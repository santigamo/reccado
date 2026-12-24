/**
 * The senders whose remote images always show. Kept by the server, so it holds
 * in every browser; shared here so that trusting one updates every open message.
 */
import { useEffect, useSyncExternalStore } from "react";
import { domainOf, isSharedDomain, patternsFor } from "./spam";

let patterns: ReadonlySet<string> = new Set();
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<string>): void {
	patterns = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Once per page load; a failure is retried by the next message that opens. */
function load(): void {
	if (loading) return;
	loading = fetch("/api/image-senders")
		.then(async (res) => {
			// The list is the admins' and says who writes to every mailbox: a member
			// has none, and is not asked again by every message they open.
			if (res.status === 403) return;
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as { patterns: string[] };
			publish(new Set([...patterns, ...data.patterns]));
		})
		.catch(() => {
			loading = null;
		});
}

/** What "Always from …" trusts: the sender's domain, unless many people share it. */
export function imageTrustPattern(address: string): string {
	const lowered = address.toLowerCase();
	const domain = domainOf(lowered);
	return isSharedDomain(domain) ? lowered : `@${domain}`;
}

export function useTrustsImages(address: string): boolean {
	const current = useSyncExternalStore(
		subscribe,
		() => patterns,
		() => patterns,
	);
	useEffect(load, []);
	return patternsFor(address).some((pattern) => current.has(pattern));
}

/** Shows at once; rejects, and forgets it again, when it could not be saved. */
export async function trustImages(pattern: string): Promise<void> {
	publish(new Set([...patterns, pattern]));
	try {
		const res = await fetch("/api/image-senders", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ pattern }),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
	} catch (error) {
		const next = new Set(patterns);
		next.delete(pattern);
		publish(next);
		throw error;
	}
}
