import { useAsyncResource } from "./use-mail";

export type Me = {
	userId: string | null;
	email: string | null;
	/** A member opens only the mailboxes they were given and has no settings. */
	role: "admin" | "member";
};

let loaded: Promise<Me> | null = null;

/** Once per page load: signing in or out is a full navigation. A failure is asked again. */
function fetchMe(): Promise<Me> {
	loaded ??= (async (): Promise<Me> => {
		const res = await fetch("/api/me");
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = (await res.json()) as { userId?: string; email?: string; role?: string };
		return {
			userId: data.userId ?? null,
			email: data.email ?? null,
			role: data.role === "member" ? "member" : "admin",
		};
	})().catch((error: unknown) => {
		loaded = null;
		throw error;
	});
	return loaded;
}

/**
 * Whether to leave out what only an admin can use. It decides what is drawn,
 * never what is allowed: the server refuses a member regardless.
 */
export function useIsMember(): boolean {
	return useMe().data?.role === "member";
}

/** Who is signed in (GET /api/me). */
export function useMe() {
	return useAsyncResource<Me | null>(fetchMe, null, []);
}

/** "santi@x.dev" -> "SA"; "ana.perez@x" -> "AP". */
export function ownerInitials(email: string | null | undefined): string {
	if (!email) return "";
	const local = email.split("@")[0] ?? "";
	const parts = local.split(/[._+-]+/).filter(Boolean);
	if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
	return local.slice(0, 2).toUpperCase();
}
