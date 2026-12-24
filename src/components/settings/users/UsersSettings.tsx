import { Loader2 } from "lucide-react";
import { type FormEvent, type ReactElement, useState } from "react";
import type { AppUser } from "#/api/user-routes";
import { type Domain, fetchDomains, type Mailbox } from "#/components/domains/domains";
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
import { type Access, AccessPicker, NO_ACCESS } from "./AccessPicker";

type Loaded = { users: AppUser[]; domains: Domain[]; mailboxes: Mailbox[] };

async function fetchAll(): Promise<Loaded> {
	const get = async <T,>(url: string): Promise<T> => {
		const res = await fetch(url);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return (await res.json()) as T;
	};
	const [users, domains, mailboxes] = await Promise.all([
		get<{ users: AppUser[] }>("/api/users"),
		fetchDomains(),
		get<{ mailboxes: Mailbox[] }>("/api/mailboxes"),
	]);
	return { users: users.users, domains, mailboxes: mailboxes.mailboxes };
}

/** What the server is sent: a mailbox its whole domain already covers is not listed twice. */
function toBody(access: Access, mailboxes: readonly Mailbox[]): Access {
	if (access.role === "admin") return { role: "admin", mailboxes: [], domains: [] };
	const covered = new Set(
		mailboxes
			.filter((m) => access.domains.some((d) => m.primary_address.toLowerCase().endsWith(`@${d}`)))
			.map((m) => m.mailbox_id),
	);
	return { ...access, mailboxes: access.mailboxes.filter((id) => !covered.has(id)) };
}

const isEmpty = (access: Access) =>
	access.role === "member" && access.mailboxes.length === 0 && access.domains.length === 0;

function UserRow({
	user,
	domains,
	mailboxes,
	onChanged,
}: {
	user: AppUser;
	domains: Domain[];
	mailboxes: Mailbox[];
	onChanged: () => void;
}): ReactElement {
	const [open, setOpen] = useState<"access" | "remove" | null>(null);
	const [access, setAccess] = useState<Access>(NO_ACCESS);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const addressOf = (id: string) => mailboxes.find((m) => m.mailbox_id === id)?.primary_address;

	async function send(init: RequestInit) {
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/users/${encodeURIComponent(user.email)}`, init);
			// 404: somebody else removed them first, so reload the list either way.
			if (res.ok || res.status === 404) {
				setOpen(null);
				onChanged();
				return;
			}
			setError(`Could not change ${user.email} (HTTP ${res.status}).`);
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
	const opens = [
		...user.domains.map((domain) => `All of ${domain}`),
		...user.mailboxes.map((id) => addressOf(id) ?? id),
	];

	return (
		<li className="flex flex-col border-t border-border-card">
			<div className="flex min-h-16 flex-wrap items-center gap-3 px-5 py-3">
				<Avatar from={user.email} name={user.name} size="md" />
				<div className="flex min-w-0 flex-1 basis-52 flex-col gap-0.5">
					<span className="flex min-w-0 items-center gap-2">
						<span className="truncate text-body font-medium text-text">
							{user.name ?? user.email}
						</span>
						{user.role === "admin" ? <Pill tone="outline">Admin</Pill> : null}
						{user.is_you ? <Pill>You</Pill> : null}
					</span>
					<span className="text-label break-words text-text-muted">{detail.join(" · ")}</span>
					{user.role === "member" ? (
						<span className="text-label break-words text-text">
							{opens.join(", ") || "No mailboxes yet"}
						</span>
					) : null}
					{user.withheld.length > 0 ? (
						<span className="text-label break-words text-danger">
							Kept closed: {user.withheld.map((id) => addressOf(id) ?? id).join(", ")}. Another
							user&apos;s sign-in codes arrive there, so whoever reads it could sign in as them.
						</span>
					) : null}
				</div>
				{user.is_you || user.from_secret || open ? null : (
					<div className="flex shrink-0 items-center gap-1.5">
						<Button
							size="sm"
							aria-label={`Change what ${user.email} can open`}
							onClick={() => {
								setAccess({
									role: user.role,
									mailboxes: user.mailboxes,
									domains: user.domains,
								});
								setError(null);
								setOpen("access");
							}}
						>
							Change access
						</Button>
						<Button
							size="sm"
							variant="ghost"
							aria-label={`Remove ${user.email}`}
							onClick={() => {
								setError(null);
								setOpen("remove");
							}}
						>
							Remove
						</Button>
					</div>
				)}
			</div>
			{open === "access" ? (
				<form
					aria-label={`Access of ${user.email}`}
					className="flex flex-col gap-3.5 border-t border-border-card bg-content px-5 py-4"
					onSubmit={(event) => {
						event.preventDefault();
						void send({
							method: "PUT",
							headers: { "content-type": "application/json" },
							body: JSON.stringify(toBody(access, mailboxes)),
						});
					}}
				>
					<AccessPicker
						value={access}
						onChange={setAccess}
						domains={domains}
						mailboxes={mailboxes}
					/>
					{error ? (
						<p role="alert" className="m-0 text-label text-danger">
							{error}
						</p>
					) : null}
					<div className="flex justify-end gap-1.5">
						<Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(null)}>
							Cancel
						</Button>
						<Button type="submit" size="sm" variant="primary" disabled={busy}>
							{busy ? <Loader2 className="animate-spin" /> : null}
							Save access
						</Button>
					</div>
				</form>
			) : null}
			{open === "remove" ? (
				<ConfirmStrip
					tone="danger"
					actions={
						<>
							<Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(null)}>
								Cancel
							</Button>
							<Button
								size="sm"
								variant="danger"
								disabled={busy}
								onClick={() => void send({ method: "DELETE" })}
							>
								{busy ? <Loader2 className="animate-spin" /> : null}
								Remove user
							</Button>
						</>
					}
				>
					<span className="font-medium">Remove {user.email}?</span> They are signed out everywhere.
					{user.role === "admin"
						? " Their agents are disconnected; any API keys they created keep working."
						: null}{" "}
					No mail is deleted.
					{error ? <span className="mt-0.5 block text-danger">{error}</span> : null}
				</ConfirmStrip>
			) : null}
		</li>
	);
}

/** Settings → Users: who can sign in, what each one opens, adding and removing. */
export function UsersSettings(): ReactElement {
	const loaded = useAsyncResource<Loaded | null>(fetchAll, null, []);
	const [email, setEmail] = useState("");
	const [name, setName] = useState("");
	const [access, setAccess] = useState<Access>(NO_ACCESS);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	async function add(event: FormEvent, mailboxes: Mailbox[]): Promise<void> {
		event.preventDefault();
		setNotice(null);
		if (isEmpty(access)) {
			setError("Pick at least one domain or mailbox, or make them an admin.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/users", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ email, name, ...toBody(access, mailboxes) }),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as { error?: string } | null;
				setError(
					body?.error === "validation_error"
						? "Enter a valid email address."
						: `Could not add the user (${body?.error ?? `HTTP ${res.status}`}).`,
				);
				return;
			}
			const body = (await res.json()) as { email: string; created: boolean };
			setNotice(
				body.created
					? `${body.email} can sign in now. Send them ${window.location.origin}/login and ask them to choose the emailed code the first time.`
					: `${body.email} is already a user. Use “Change access” below.`,
			);
			if (body.created) {
				setEmail("");
				setName("");
				setAccess(NO_ACCESS);
			}
			loaded.refetch();
		} catch {
			setError("The request never reached the server.");
		} finally {
			setBusy(false);
		}
	}

	const data = loaded.data;
	return (
		<SettingsShell active="users">
			{!data ? (
				<SettingsFill>
					{loaded.error ? (
						<ErrorState
							message={`Could not load users (${loaded.error}).`}
							onRetry={loaded.refetch}
						/>
					) : (
						<CenteredSpinner label="Loading users…" />
					)}
				</SettingsFill>
			) : (
				<div className="app-scroll h-full min-h-0 min-w-0 flex-1 overflow-y-auto">
					<div className="flex max-w-180 flex-col gap-3.5 pb-4">
						<SettingsCard aria-label="Users">
							<h1 className="m-0 px-5 py-3.5 text-title font-semibold tracking-[-0.015em] text-ink">
								Who can sign in
							</h1>
							<ul className="m-0 list-none p-0">
								{data.users.map((user) => (
									<UserRow
										key={user.email}
										user={user}
										domains={data.domains}
										mailboxes={data.mailboxes}
										onChanged={loaded.refetch}
									/>
								))}
							</ul>
						</SettingsCard>

						<SettingsCard aria-label="Add a user">
							<h2 className="m-0 px-5 py-3.5 text-sender font-medium tracking-[-0.01em] text-text">
								Add a user
							</h2>
							<form
								onSubmit={(event) => void add(event, data.mailboxes)}
								className="flex flex-col gap-4 border-t border-border-card bg-content px-5 pt-4 pb-5"
							>
								<div className="flex flex-col gap-3 sm:flex-row">
									<TextField
										label="Email"
										type="email"
										autoComplete="off"
										required
										value={email}
										onChange={(event) => setEmail(event.target.value)}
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
								<AccessPicker
									value={access}
									onChange={setAccess}
									domains={data.domains}
									mailboxes={data.mailboxes}
								/>
								<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
									<div className="min-w-0 flex-1 text-label">
										{error ? (
											<p role="alert" className="m-0 text-danger">
												{error}
											</p>
										) : (
											<p role="status" className="m-0 text-text">
												{notice}
											</p>
										)}
									</div>
									<Button type="submit" variant="primary" disabled={busy} className="h-11 px-5">
										{busy ? <Loader2 className="animate-spin" /> : null}
										Add user
									</Button>
								</div>
							</form>
						</SettingsCard>

						<p className="m-0 px-1 text-label text-text-muted">
							API keys, templates, suppressions and agent access of a mailbox stay with the admin
							who created it.
						</p>
					</div>
				</div>
			)}
		</SettingsShell>
	);
}
