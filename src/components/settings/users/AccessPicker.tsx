import { type ReactElement, useId } from "react";
import type { Domain, Mailbox } from "#/components/domains/domains";
import { domainOf } from "#/components/settings/parts/SettingsParts";

export type Access = { role: "admin" | "member"; mailboxes: string[]; domains: string[] };

export const NO_ACCESS: Access = { role: "member", mailboxes: [], domains: [] };

const toggle = (list: readonly string[], value: string): string[] =>
	list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];

type Group = { domain: string; registered: boolean; mailboxes: Mailbox[] };

function groupByDomain(domains: readonly Domain[], mailboxes: readonly Mailbox[]): Group[] {
	const groups = new Map<string, Group>(
		domains.map((row) => [
			row.domain.toLowerCase(),
			{ domain: row.domain.toLowerCase(), registered: true, mailboxes: [] },
		]),
	);
	for (const mailbox of mailboxes) {
		const domain = domainOf(mailbox.primary_address);
		const group = groups.get(domain) ?? { domain, registered: false, mailboxes: [] };
		group.mailboxes.push(mailbox);
		groups.set(domain, group);
	}
	return [...groups.values()].sort((a, b) => a.domain.localeCompare(b.domain));
}

function RoleOption({
	name,
	checked,
	onSelect,
	title,
	children,
}: {
	name: string;
	checked: boolean;
	onSelect: () => void;
	title: string;
	children: string;
}): ReactElement {
	return (
		<label className="flex cursor-pointer items-start gap-2.5">
			<input
				type="radio"
				name={name}
				checked={checked}
				onChange={onSelect}
				className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand)]"
			/>
			<span className="flex min-w-0 flex-col">
				<span className="text-label font-medium text-text">{title}</span>
				<span className="text-label text-text-muted">{children}</span>
			</span>
		</label>
	);
}

/** Role, and for a member the domains and mailboxes they may open. */
export function AccessPicker({
	value,
	onChange,
	domains,
	mailboxes,
}: {
	value: Access;
	onChange: (next: Access) => void;
	domains: readonly Domain[];
	mailboxes: readonly Mailbox[];
}): ReactElement {
	const name = useId();
	const groups = groupByDomain(domains, mailboxes);
	return (
		<div className="flex flex-col gap-3.5">
			<fieldset className="m-0 flex min-w-0 flex-col gap-2.5 border-0 p-0">
				<legend className="mb-2 p-0 text-label font-medium text-text">Access</legend>
				<RoleOption
					name={name}
					checked={value.role === "member"}
					onSelect={() => onChange({ ...value, role: "member" })}
					title="Some mailboxes"
				>
					Reads and sends from the ones you pick. No settings.
				</RoleOption>
				<RoleOption
					name={name}
					checked={value.role === "admin"}
					onSelect={() => onChange({ ...value, role: "admin" })}
					title="Admin"
				>
					Every mailbox, all settings, and other users.
				</RoleOption>
			</fieldset>
			{value.role === "member" ? (
				groups.length === 0 ? (
					<p className="m-0 text-label text-text-muted">There are no mailboxes to give yet.</p>
				) : (
					<div className="flex flex-col overflow-hidden rounded-[10px] border border-border-card bg-panel">
						{groups.map((group) => {
							const whole = value.domains.includes(group.domain);
							return (
								<fieldset
									key={group.domain}
									className="m-0 flex min-w-0 flex-col gap-2 border-0 border-t border-border-card px-3.5 py-3 first:border-t-0"
								>
									<legend className="sr-only">{group.domain}</legend>
									{group.registered ? (
										<label className="flex cursor-pointer items-center gap-2.5 text-label text-text">
											<input
												type="checkbox"
												checked={whole}
												onChange={() =>
													onChange({ ...value, domains: toggle(value.domains, group.domain) })
												}
												className="size-4 shrink-0 accent-[var(--color-brand)]"
											/>
											<span className="min-w-0 truncate">
												<span className="font-medium">All of {group.domain}</span>
												<span className="text-text-muted"> · future mailboxes too</span>
											</span>
										</label>
									) : null}
									{group.mailboxes.map((mailbox) => (
										<label
											key={mailbox.mailbox_id}
											className="ml-6.5 flex cursor-pointer items-center gap-2.5 text-label text-text has-disabled:cursor-default has-disabled:text-text-muted"
										>
											<input
												type="checkbox"
												checked={whole || value.mailboxes.includes(mailbox.mailbox_id)}
												disabled={whole}
												onChange={() =>
													onChange({
														...value,
														mailboxes: toggle(value.mailboxes, mailbox.mailbox_id),
													})
												}
												className="size-4 shrink-0 accent-[var(--color-brand)]"
											/>
											<span className="min-w-0 truncate">
												{mailbox.primary_address}
												{mailbox.status === "disabled" ? (
													<span className="text-text-muted"> · disabled</span>
												) : null}
											</span>
										</label>
									))}
								</fieldset>
							);
						})}
					</div>
				)
			) : null}
		</div>
	);
}
