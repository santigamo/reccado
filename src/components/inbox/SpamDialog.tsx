/**
 * "Mark as spam": block the sender's address, or their whole domain when the
 * domain is theirs and not a shared mail provider. Undoable from the toast and
 * from the Spam folder, so it is not styled as destructive.
 */
import { useState } from "react";
import { Button } from "#/components/ui/Button";
import { Dialog } from "#/components/ui/Dialog";
import { domainOf, isSharedDomain } from "#/lib/spam";

export function SpamDialog({
	address,
	onClose,
	onBlock,
}: {
	address: string;
	onClose: () => void;
	onBlock: (pattern: string) => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const domain = domainOf(address);

	async function block(pattern: string) {
		setBusy(true);
		try {
			await onBlock(pattern);
		} finally {
			onClose();
		}
	}

	return (
		<Dialog
			size="sm"
			title="Mark as spam?"
			description={`Mail from ${address} goes to Spam in every mailbox, without notifications. Nothing is deleted.`}
			onClose={busy ? () => {} : onClose}
			dismissible={!busy}
			bodyClassName="hidden"
			footer={
				<>
					<div className="flex-1" />
					<Button variant="ghost" onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					{isSharedDomain(domain) ? null : (
						<Button
							variant="secondary"
							onClick={() => void block(`@${domain}`)}
							disabled={busy}
							title={`Everyone at ${domain}`}
						>
							Block all of {domain}
						</Button>
					)}
					<Button
						data-autofocus
						variant="primary"
						onClick={() => void block(address)}
						disabled={busy}
					>
						Block sender
					</Button>
				</>
			}
		/>
	);
}
