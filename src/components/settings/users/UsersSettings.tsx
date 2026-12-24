import { Loader2 } from "lucide-react";
import { type FormEvent, type ReactElement, useState } from "react";
import type { AppUser } from "#/api/user-routes";
import {
	ConfirmStrip,
	formatDay,
	SettingsCard,
	SettingsFill,
} from "#/components/settings/parts/SettingsParts";
import { SettingsShell } from "#/components/settings/SettingsShell";
import { Avatar } from "#/components/ui/Avatar";
import { Button } from "#/components/ui/Button";
import { CenteredSpinner, ErrorState } from "#/components/ui/Feedback";
import { TextField } from "#/components/ui/Field";
import { Pill } from "#/components/ui/Pill";
import { useAsyncResource } from "#/lib/use-mail";

async function fetchUsers(): Promise<AppUser[]> {
	const res = await fetch("/api/users");
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return ((await res.json()) as { users: AppUser[] }).users;
}

function UserRow({ user, onRemoved }: { user: AppUser; onRemoved: () => void }): ReactElement {
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function remove() {
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/users/${encodeURIComponent(user.email)}`, {
				method: "DELETE",
			});
			// 404: somebody else removed them first, which is what was asked for.
			if (res.ok || res.status === 404) {
				onRemoved();
				return;
			}
			setError(`Could not remove ${user.email} (HTTP ${res.status}).`);
		} catch {
			setError("The request never reached the server.");
		} finally {
			setBusy(false);
		}
	}

	const detail = [
		user.name ? user.email : null,
		user.added_at ? `Added ${formatDay(user.added_at)}` : null,
		user.signed_in || user.is_you ? null : "Has not signed in yet",
		user.from_secret ? "Set by the OWNER_BOOTSTRAP_EMAILS secret" : null,
	].filter(Boolean);

	return (
		<li className="flex flex-col border-t border-border-card">
			<div className="flex min-h-16 items-center gap-3 px-5 py-3">
				<Avatar from={user.email} name={user.name} size="md" />
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="flex min-w-0 items-center gap-2">
						<span className="truncate text-body font-medium text-text">
							{user.name ?? user.email}
						</span>
						{user.is_you ? <Pill>You</Pill> : null}
					</span>
					<span className="text-label break-words text-text-muted">{detail.join(" · ")}</span>
				</div>
				{user.is_you || user.from_secret || confirming ? null : (
					<Button size="sm" aria-label={`Remove ${user.email}`} onClick={() => setConfirming(true)}>
						Remove
					</Button>
				)}
			</div>
			{confirming ? (
				<ConfirmStrip
					tone="danger"
					actions={
						<>
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() => setConfirming(false)}
							>
								Cancel
							</Button>
							<Button size="sm" variant="danger" disabled={busy} onClick={() => void remove()}>
								{busy ? <Loader2 className="animate-spin" /> : null}
								Remove user
							</Button>
						</>
					}
				>
					<span className="font-medium">Remove {user.email}?</span> They are signed out everywhere
					and their agents are disconnected. Mail stays, and so do any API keys they created.
					{error ? <span className="mt-0.5 block text-danger">{error}</span> : null}
				</ConfirmStrip>
			) : null}
		</li>
	);
}

/** Settings → Users: who can sign in, adding one and removing one. */
export function UsersSettings(): ReactElement {
	const users = useAsyncResource<AppUser[]>(fetchUsers, [], []);
	const [email, setEmail] = useState("");
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	async function add(event: FormEvent): Promise<void> {
		event.preventDefault();
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await fetch("/api/users", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ email, name }),
			});
			if (res.status === 400) {
				setError("Enter a valid email address.");
				return;
			}
			if (!res.ok) {
				setError(`Could not add the user (HTTP ${res.status}).`);
				return;
			}
			const body = (await res.json()) as { email: string; created: boolean };
			setNotice(
				body.created
					? `${body.email} can sign in now. Send them ${window.location.origin}/login and ask them to choose the emailed code the first time.`
					: `${body.email} already has access.`,
			);
			setEmail("");
			setName("");
			users.refetch();
		} catch {
			setError("The request never reached the server.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<SettingsShell active="users">
			{users.loading && users.data.length === 0 ? (
				<SettingsFill>
					<CenteredSpinner label="Loading users…" />
				</SettingsFill>
			) : users.error && users.data.length === 0 ? (
				<SettingsFill>
					<ErrorState message={`Could not load users (${users.error}).`} onRetry={users.refetch} />
				</SettingsFill>
			) : (
				<div className="app-scroll h-full min-h-0 min-w-0 flex-1 overflow-y-auto">
					<div className="flex max-w-180 flex-col gap-3.5 pb-4">
						<SettingsCard aria-label="Add a user">
							<div className="flex flex-col gap-0.5 px-5 pt-4.5 pb-4">
								<h1 className="m-0 text-title font-semibold tracking-[-0.015em] text-ink">
									Add a user
								</h1>
								<p className="m-0 text-label text-text-muted">
									Users can read and send from every mailbox, change settings, and add or remove
									other users.
								</p>
							</div>
							<form
								onSubmit={(event) => void add(event)}
								className="flex flex-col gap-3 border-t border-border-card bg-content px-5 pt-4 pb-5"
							>
								<div className="flex flex-col gap-3 sm:flex-row">
									<TextField
										label="Email"
										type="email"
										autoComplete="off"
										required
										value={email}
										onChange={(event) => setEmail(event.target.value)}
										error={error ?? undefined}
										containerClassName="min-w-0 flex-1"
									/>
									<TextField
										label="Name (optional)"
										autoComplete="off"
										maxLength={80}
										value={name}
										onChange={(event) => setName(event.target.value)}
										containerClassName="min-w-0 flex-1"
									/>
								</div>
								<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
									<p role="status" className="m-0 min-w-0 flex-1 text-label text-text">
										{notice}
									</p>
									<Button type="submit" variant="primary" disabled={busy} className="h-11 px-5">
										{busy ? <Loader2 className="animate-spin" /> : null}
										Add user
									</Button>
								</div>
							</form>
						</SettingsCard>

						<SettingsCard aria-label="Users">
							<h2 className="m-0 px-5 py-3 text-sender font-medium tracking-[-0.01em] text-text">
								Who can sign in
							</h2>
							<ul className="m-0 list-none p-0">
								{users.data.map((user) => (
									<UserRow key={user.email} user={user} onRemoved={users.refetch} />
								))}
							</ul>
						</SettingsCard>

						<p className="m-0 px-1 text-label text-text-muted">
							API keys, templates and suppressions of a mailbox, and its connected agents, stay with
							the user who created that mailbox.
						</p>
					</div>
				</div>
			)}
		</SettingsShell>
	);
}
