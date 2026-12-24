import { Link } from "@tanstack/react-router";
import {
	Archive,
	ArchiveRestore,
	ArrowLeft,
	Check,
	ChevronLeft,
	ChevronRight,
	Copy,
	FileCode2,
	Forward,
	Mail,
	Maximize2,
	Minimize2,
	MoreHorizontal,
	OctagonAlert,
	PanelLeftOpen,
	Printer,
	Reply,
	ReplyAll,
	Trash2,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { MessageItem } from "#/components/mail/MessageItem";
import { isThreadUnread } from "#/components/mail/ThreadListItem";
import { Button } from "#/components/ui/Button";
import { CenteredSpinner, EmptyState, ErrorState } from "#/components/ui/Feedback";
import { IconButton } from "#/components/ui/IconButton";
import { Menu } from "#/components/ui/Menu";
import { Pill } from "#/components/ui/Pill";
import { useToast } from "#/components/ui/Toast";
import { cn } from "#/lib/cn";
import {
	blockSender,
	cancelDraft,
	type Draft,
	fetchDrafts,
	folderScope,
	inScope,
	type Mailbox,
	type Message,
	type MessageAction,
	rawMessageUrl,
	restoreDraft,
	unblockSender,
} from "#/lib/mail";
import { tint } from "#/lib/mailbox-color";
import {
	forwardSubject,
	type ReplyMode,
	replyRecipients,
	replySubject,
	replyTarget,
} from "#/lib/reply";
import { domainOf } from "#/lib/spam";
import { approvalsForThread } from "#/lib/use-approvals";
import { useAsyncResource, useThread } from "#/lib/use-mail";
import { forgetInflight, formatCount } from "#/lib/use-unified-mail";
import { ApprovalActionBarSlot, ApprovalCardSlot } from "./ApprovalSlot";
import { useInbox } from "./inbox-context";
import { SpamDialog } from "./SpamDialog";
import { ThreadDraftRow } from "./ThreadDraftRow";

/** White card that holds the reading pane (toolbar + content). */
export function ReadingPaneFrame({ children }: { children: ReactNode }) {
	return (
		<section
			aria-label="Conversation"
			className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-t-card border border-b-0 border-border-card bg-panel"
		>
			{children}
		</section>
	);
}

export function SelectConversation() {
	const { folder, noMailYet, search, mailboxes, mailboxById } = useInbox();
	const ready = search.mailbox
		? mailboxById(search.mailbox)
		: mailboxes.length === 1
			? mailboxes[0]
			: undefined;
	if (noMailYet && ready) return <MailboxReady mailbox={ready} />;
	return (
		<ReadingPaneFrame>
			<EmptyState
				icon={<Mail />}
				title={
					folder.kind === "drafts"
						? "Pick a draft to keep writing"
						: folder.kind === "approvals"
							? "Select a request"
							: "Select a conversation"
				}
				hint={
					folder.kind === "drafts"
						? "Drafts open in the compose window."
						: folder.kind === "approvals"
							? "Review what the agent asked for, then approve or discard it."
							: "Choose a conversation from the list to read it here."
				}
			/>
		</ReadingPaneFrame>
	);
}

/**
 * First run of a mailbox that has never received mail (Paper "Inbox — Empty ·
 * mailbox ready, no mail yet"): what to do next, and what is already wired.
 */
function MailboxReady({ mailbox }: { mailbox: Mailbox }) {
	const { colorOf, openCompose, agent } = useInbox();
	const [copied, setCopied] = useState(false);
	const color = colorOf(mailbox.mailbox_id);
	const address = mailbox.primary_address;

	async function copy() {
		try {
			await navigator.clipboard.writeText(address);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1600);
		} catch {
			// Clipboard refused (insecure context, permissions): the address is on screen.
		}
	}

	const active = mailbox.status === "active";
	return (
		<ReadingPaneFrame>
			<div className="app-scroll flex min-h-0 flex-1 flex-col gap-7 overflow-y-auto px-5 pt-10 pb-8 sm:px-18 sm:pt-18">
				<div className="flex flex-col gap-2.5">
					<Pill mailbox={color} dot className="self-start">
						{address}
					</Pill>
					<h2 className="m-0 text-[28px] leading-[34px] font-semibold tracking-[-0.02em] text-ink">
						Your mailbox is ready.
						<br />
						Send it something.
					</h2>
					<p className="m-0 max-w-120 text-sender leading-[23px] text-text-secondary">
						Write to {address} from any other account. It lands here within a few seconds, and that
						is the whole test.
					</p>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button variant="primary" onClick={() => void copy()} className="pr-4 pl-3.5">
						{copied ? <Check /> : <Copy />}
						{copied ? "Copied" : "Copy address"}
					</Button>
					<Button
						variant="secondary"
						onClick={() => openCompose({ from: mailbox.mailbox_id })}
						className="px-[15px]"
					>
						Write the first message
					</Button>
				</div>
				<ul className="m-0 flex max-w-130 list-none flex-col overflow-hidden rounded-card border border-border-card p-0">
					<ReadyRow
						tone={active ? "success" : "muted"}
						label="Receiving"
						detail={active ? "Mail to this address is routed here" : "This mailbox is disabled"}
					/>
					<ReadyRow
						tone={active ? "success" : "muted"}
						label="Sending"
						detail={active ? `Goes out as ${address}` : "Sending is off while disabled"}
					/>
					{agent.state === "unknown" ? null : (
						<ReadyRow
							tone={agent.state === "connected" ? "success" : "muted"}
							label="Agent"
							detail={
								agent.state === "connected"
									? "Connected. It reads and drafts; every send waits for you."
									: "None connected. Agents read and draft only."
							}
							action={
								agent.state === "connected" ? null : (
									<Link
										to="/settings/agent-access"
										className="shrink-0 text-label font-medium text-text underline decoration-1"
									>
										Connect one
									</Link>
								)
							}
						/>
					)}
				</ul>
			</div>
		</ReadingPaneFrame>
	);
}

function ReadyRow({
	tone,
	label,
	detail,
	action,
}: {
	tone: "success" | "muted";
	label: string;
	detail: string;
	action?: ReactNode;
}) {
	return (
		<li className="flex min-h-11.5 items-center gap-3 border-t border-border-card px-4 py-2 first:border-t-0">
			<span
				aria-hidden="true"
				className={cn(
					"size-1.75 shrink-0 rounded-[4px]",
					tone === "success" ? "bg-success" : "bg-disabled",
				)}
			/>
			<span className="w-23 shrink-0 text-label font-medium text-text">{label}</span>
			<span className="min-w-0 flex-1 text-label text-text-muted">{detail}</span>
			{action}
		</li>
	);
}

/**
 * Where a conversation is, for the toolbar: Trash only when every message is
 * trashed, Inbox while any received message is in it, then Archive. Your own
 * replies sit in Sent and never decide it.
 */
export function conversationState(messages: readonly Message[]): Message["state"] | undefined {
	if (messages.length === 0) return undefined;
	if (messages.every((m) => m.state === "trash")) return "trash";
	if (messages.some((m) => m.state === "inbox")) return "inbox";
	if (messages.some((m) => m.state === "archive")) return "archive";
	return messages.at(-1)?.state;
}

/** Collapsed messages shown before they fold into a "N older messages" bar. */
const FOLD_AFTER = 3;

/** True when a key press belongs to a field, not to the inbox shortcuts. */
function typingInto(target: EventTarget | null): boolean {
	const el = target as HTMLElement | null;
	if (!el) return false;
	return (
		el.isContentEditable ||
		el.tagName === "INPUT" ||
		el.tagName === "TEXTAREA" ||
		el.tagName === "SELECT"
	);
}

/** An open conversation: toolbar, tinted header, messages, approval slots. */
export function ThreadView({ mailboxId, threadId }: { mailboxId: string; threadId: string }) {
	const inbox = useInbox();
	const {
		folder,
		colorOf,
		mailboxById,
		threads,
		folderTotal,
		refresh,
		openThread,
		closeThread,
		openCompose,
		approvals,
		setThreadRead,
		guessThreadRead,
		moveThreads,
		markThreadsRead,
		askDeleteForever,
		ownAddresses,
		member,
		layout,
	} = inbox;
	const wide = layout.mailboxesFolded && layout.listFolded;
	const toast = useToast();
	const { data, loading, error, refetch } = useThread(mailboxId, threadId);
	const draftsRes = useAsyncResource<Draft[]>(() => fetchDrafts(mailboxId), [], [mailboxId]);
	const color = colorOf(mailboxId);
	const mailbox = mailboxById(mailboxId);
	const scrollRef = useRef<HTMLDivElement>(null);
	const newestRef = useRef<HTMLDivElement>(null);
	const [unfolded, setUnfolded] = useState(false);
	const [spamTarget, setSpamTarget] = useState<string | null>(null);

	const index = threads.findIndex((t) => t.mailbox_id === mailboxId && t.id === threadId);

	// Opening a thread clears its unread state: the list row, the badges and the
	// mailbox column go read at once (before the thread has even loaded), and the
	// write follows for the messages that are unread. Once per loaded set of ids.
	const listRowUnread = index >= 0 && isThreadUnread(threads[index]!);
	const guessedRef = useRef("");
	useEffect(() => {
		if (!listRowUnread || guessedRef.current === `${mailboxId}:${threadId}`) return;
		guessedRef.current = `${mailboxId}:${threadId}`;
		guessThreadRead(mailboxId, threadId, true);
	}, [listRowUnread, mailboxId, threadId, guessThreadRead]);
	// Thread-wide actions reach only what the folder this was opened from shows:
	// from Inbox, Archive or Sent never the trashed messages; from Trash only those.
	const scope = folderScope(folder);
	const markedKeyRef = useRef("");
	useEffect(() => {
		if (!data) return;
		const unread = inScope(data.messages, scope).filter((m) => m.is_read === 0);
		const key = `${threadId}:${data.messages.map((m) => m.id).join(",")}`;
		if (markedKeyRef.current === key) return;
		markedKeyRef.current = key;
		// Nothing to write, but a guess made from the list still has to settle.
		const guessed = guessedRef.current === `${mailboxId}:${threadId}`;
		if (unread.length === 0 && !guessed) return;
		void setThreadRead(
			mailboxId,
			threadId,
			true,
			unread.map((m) => m.id),
		);
	}, [data, mailboxId, threadId, setThreadRead, scope]);

	// Messages that were unread when the conversation opened keep their "new"
	// emphasis while it stays open, though they are already marked read.
	const newOnOpenRef = useRef<{ threadId: string; ids: Set<string> } | null>(null);
	if (data && newOnOpenRef.current?.threadId !== threadId) {
		newOnOpenRef.current = {
			threadId,
			ids: new Set(data.messages.filter((m) => m.is_read === 0).map((m) => m.id)),
		};
	}
	const newOnOpen = newOnOpenRef.current?.threadId === threadId ? newOnOpenRef.current.ids : null;
	const prev = index > 0 ? threads[index - 1] : undefined;
	const next = index >= 0 ? threads[index + 1] : undefined;

	const messages = data?.messages ?? [];
	const latest = messages.at(-1);
	const acting = inScope(messages, scope);
	const state = conversationState(acting.length > 0 ? acting : messages);
	const isRestorable = state === "archive" || state === "trash";
	const threadApprovals = approvalsForThread(approvals, mailboxId, threadId);
	// Drafts of this conversation, shown under it (Gmail). A draft an approval is
	// already presenting is left to the approval card.
	const approvalDraftIds = new Set(threadApprovals.map((a) => a.send?.draftId).filter(Boolean));
	const threadDrafts = draftsRes.data.filter(
		(d) =>
			d.thread_id === threadId &&
			(d.status === "draft" || d.status === "pending_confirmation") &&
			!approvalDraftIds.has(d.id),
	);
	// The reply you were writing: reopened instead of starting a second one.
	const ownReplyDraft = threadDrafts.find((d) => d.origin !== "mcp" && d.status === "draft");

	// Open on the newest message, not on the top of a long thread. Once per
	// conversation, so a background refresh never yanks the view.
	const scrolledFor = useRef("");
	useEffect(() => {
		if (!data || data.messages.length < 2 || scrolledFor.current === threadId) return;
		scrolledFor.current = threadId;
		const box = scrollRef.current;
		const newest = newestRef.current;
		if (!box || !newest) return;
		const top = newest.offsetTop - box.offsetTop;
		// Only when the newest message would start below the fold.
		if (top + 48 > box.clientHeight) box.scrollTop = Math.max(0, top - 56);
	}, [data, threadId]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a different conversation starts folded again.
	useEffect(() => {
		setUnfolded(false);
	}, [threadId]);

	/**
	 * Move the conversation, then move on at once: to the neighbour, or back to
	 * the list. The toast that follows carries Undo; a failure says so.
	 */
	function act(action: MessageAction) {
		const target = next ?? prev;
		if (target) openThread(target.mailbox_id, target.id);
		else closeThread();
		void moveThreads([{ mailboxId, threadId }], action);
	}

	function markUnread() {
		closeThread();
		void markThreadsRead([{ mailboxId, threadId, messageIds: acting.map((m) => m.id) }], false);
	}

	// Who answers: Reply / Reply all target the newest message someone else sent
	// (its Reply-To first), or a given message from its own menu.
	const replyTo = replyTarget(messages);
	const replyAllAdds = replyTo
		? replyRecipients(replyTo, "reply_all", ownAddresses).cc.length > 0 ||
			replyRecipients(replyTo, "reply_all", ownAddresses).to.length > 1
		: false;

	function reply(mode: ReplyMode = "reply", message: Message | undefined = replyTo) {
		if (ownReplyDraft && message === replyTo) {
			openCompose({ from: mailboxId, draftId: ownReplyDraft.id });
			return;
		}
		if (!message) return;
		const { to, cc } = replyRecipients(message, mode, ownAddresses);
		openCompose({
			from: mailboxId,
			threadId,
			to: to.join(", "),
			cc: cc.length > 0 ? cc.join(", ") : undefined,
			subject: replySubject(message.subject ?? messages[0]?.subject),
			quote: message.id,
			mode: "reply",
		});
	}

	function forward(message: Message | undefined = latest) {
		openCompose({
			from: mailboxId,
			threadId,
			subject: forwardSubject(message?.subject ?? messages[0]?.subject),
			quote: message?.id,
			mode: "forward",
		});
	}

	// Gmail's keyboard basics. Ignored while typing, with a modifier held, or with
	// the compose dialog open (it owns the keyboard then).
	const keysRef = useRef<(event: globalThis.KeyboardEvent) => void>(() => {});
	keysRef.current = (event) => {
		if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
		if (typingInto(event.target) || inbox.search.compose) return;
		if (document.querySelector('[role="dialog"]')) return;
		const key = event.key;
		if (key === "Escape" || key === "u") closeThread();
		else if (key === "j" && next) openThread(next.mailbox_id, next.id);
		else if (key === "k" && prev) openThread(prev.mailbox_id, prev.id);
		else if (!data) return;
		else if (key === "e") act(isRestorable ? "restore_inbox" : "archive");
		else if (key === "#" && state !== "trash") act("trash");
		// Every message is in the Trash: # is "Delete forever", and it asks first.
		else if (key === "#") askDeleteForever([{ mailboxId, threadId }]);
		else if (key === "!" && spamSender && !inSpam && !member) setSpamTarget(spamSender);
		else if (key === "U") markUnread();
		else if (key === "r" && threadApprovals.length === 0) reply();
		else if (key === "a" && threadApprovals.length === 0) reply("reply_all");
		else if (key === "f" && threadApprovals.length === 0) forward();
		else return;
		event.preventDefault();
	};
	useEffect(() => {
		const onKey = (event: globalThis.KeyboardEvent) => keysRef.current(event);
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, []);

	// Who "Mark as spam" is about: the newest sender who is not you.
	const spamSender = [...messages]
		.reverse()
		.find((m) => m.direction === "inbound" && !ownAddresses.includes(m.from_addr.toLowerCase()))
		?.from_addr.toLowerCase();
	const inSpam = folder.key === "spam";

	/** The list changed under the open conversation: move on and reload. */
	function leaveAndRefresh() {
		const target = next ?? prev;
		if (target) openThread(target.mailbox_id, target.id);
		else closeThread();
		forgetInflight();
		refresh();
	}

	async function markSpam(pattern: string) {
		try {
			await blockSender(pattern);
		} catch {
			const domain = domainOf(pattern);
			toast.show({
				tone: "danger",
				message: ownAddresses.some((own) => domainOf(own) === domain)
					? "Senders on your own domains can't be blocked."
					: `Could not block ${pattern}. Try again.`,
			});
			return;
		}
		leaveAndRefresh();
		toast.show({
			message: `Blocked ${pattern}`,
			action: {
				label: "Undo",
				onClick: async () => {
					try {
						await unblockSender({ pattern });
					} catch {
						toast.show({ tone: "danger", message: "Could not undo. Try again." });
					}
					forgetInflight();
					refresh();
				},
			},
		});
	}

	async function notSpam() {
		if (!spamSender) return;
		let removed: string[];
		try {
			removed = await unblockSender({ address: spamSender });
		} catch {
			toast.show({ tone: "danger", message: "Could not unblock the sender. Try again." });
			return;
		}
		leaveAndRefresh();
		toast.show({ message: `Unblocked ${removed.join(", ") || spamSender}` });
	}

	const toolbar = (
		<div className="flex h-12 shrink-0 items-center gap-1 border-b border-[#EFEFEF] pr-[18px] pl-2 sm:pl-4">
			<IconButton title="Back to list" className="min-[720px]:hidden" onClick={closeThread}>
				<ArrowLeft />
			</IconButton>
			{layout.listFolded ? (
				<IconButton
					title="Show the list (])"
					aria-label="Show the list"
					className="max-[719px]:hidden"
					onClick={layout.toggleList}
				>
					<PanelLeftOpen />
				</IconButton>
			) : null}
			{data ? (
				<>
					{isRestorable ? (
						<IconButton
							title="Move to inbox (e)"
							aria-label="Move to inbox"
							onClick={() => act("restore_inbox")}
						>
							<ArchiveRestore />
						</IconButton>
					) : (
						<IconButton title="Archive (e)" aria-label="Archive" onClick={() => act("archive")}>
							<Archive />
						</IconButton>
					)}
					{state !== "trash" ? (
						<IconButton title="Delete (#)" aria-label="Delete" onClick={() => act("trash")}>
							<Trash2 />
						</IconButton>
					) : (
						<IconButton
							title="Delete forever (#)"
							aria-label="Delete forever"
							className="text-danger hover:text-danger"
							onClick={() => askDeleteForever([{ mailboxId, threadId }])}
						>
							<Trash2 />
						</IconButton>
					)}
					{/* A block covers every mailbox, so it is an admin's to make. */}
					{member ? null : inSpam ? (
						<Button variant="secondary" size="sm" onClick={() => void notSpam()}>
							Not spam
						</Button>
					) : spamSender ? (
						<IconButton
							title="Mark as spam (!)"
							aria-label="Mark as spam"
							onClick={() => setSpamTarget(spamSender)}
						>
							<OctagonAlert />
						</IconButton>
					) : null}
					<IconButton
						title="Mark as unread (Shift+U)"
						aria-label="Mark as unread"
						onClick={markUnread}
					>
						<Mail />
					</IconButton>
					<Menu
						label="More actions"
						triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-control text-icon hover:bg-hover hover:text-text [&_svg]:size-[17px]"
						trigger={<MoreHorizontal />}
						items={[
							{ key: "reply", label: "Reply", icon: <Reply />, onSelect: () => reply() },
							{
								key: "reply-all",
								label: "Reply all",
								icon: <ReplyAll />,
								onSelect: () => reply("reply_all"),
							},
							{ key: "forward", label: "Forward", icon: <Forward />, onSelect: () => forward() },
							{
								key: "print",
								label: "Print",
								icon: <Printer />,
								onSelect: () => window.print(),
							},
							...(latest
								? [
										{
											key: "raw",
											label: "View original",
											icon: <FileCode2 />,
											href: rawMessageUrl(mailboxId, latest.id),
										},
									]
								: []),
						]}
					/>
				</>
			) : null}
			<div className="flex-1" />
			<IconButton
				title={wide ? "Show the columns again" : "Read wider (hide mailboxes and list)"}
				aria-label={wide ? "Show the columns again" : "Read wider"}
				aria-pressed={wide}
				size="sm"
				className="max-[719px]:hidden"
				onClick={layout.toggleWide}
			>
				{wide ? <Minimize2 /> : <Maximize2 />}
			</IconButton>
			{index >= 0 ? (
				<span className="text-label text-text-muted tabular-nums">
					{formatCount(index + 1)} of {formatCount(Math.max(folderTotal ?? 0, threads.length))}
				</span>
			) : null}
			<IconButton
				title="Newer conversation"
				size="sm"
				disabled={!prev}
				onClick={() => prev && openThread(prev.mailbox_id, prev.id)}
			>
				<ChevronLeft />
			</IconButton>
			<IconButton
				title="Older conversation"
				size="sm"
				disabled={!next}
				onClick={() => next && openThread(next.mailbox_id, next.id)}
			>
				<ChevronRight />
			</IconButton>
		</div>
	);

	let content: ReactNode;
	if (loading && !data) content = <CenteredSpinner label="Loading conversation…" />;
	else if (error && !data) {
		content = (
			<ErrorState message={`Could not load this conversation (${error}).`} onRetry={refetch} />
		);
	} else if (!data || messages.length === 0) {
		content = <EmptyState icon={<Mail />} title="This conversation is empty" />;
	} else {
		const subject = messages[0]?.subject ?? "(no subject)";
		const isNew = (m: Message | undefined) =>
			Boolean(m && (m.is_read === 0 || newOnOpen?.has(m.id)));
		// Newest first: the latest message sits right under the subject, older
		// ones follow below it, as the owner reads a conversation top-down.
		const view = [...messages].reverse();
		const openAt = (i: number) => i === 0 || isNew(view[i]);
		// A long run of read, older messages folds into one "N older messages"
		// bar; the line right after the open ones and the very first message stay.
		let lastOpen = 0;
		view.forEach((_, i) => {
			if (openAt(i)) lastOpen = i;
		});
		const foldFrom = lastOpen + 2;
		const foldTo = view.length - 2;
		const hidden = foldTo - foldFrom + 1;
		const fold = !unfolded && hidden >= FOLD_AFTER;
		content = (
			<div ref={scrollRef} data-print-area="" className="app-scroll min-h-0 flex-1 overflow-y-auto">
				<header
					className="flex flex-col gap-2 border-b px-4 pt-5 pb-[18px] sm:px-7"
					style={{ backgroundColor: tint(color, 7), borderBottomColor: tint(color, 16) }}
				>
					<h2 className="m-0 text-title font-semibold tracking-[-0.015em] text-[#1F1F1F]">
						{subject}
					</h2>
					<div className="flex flex-wrap items-center gap-2">
						<Pill mailbox={color} dot size="md">
							{mailbox?.primary_address ?? mailboxId}
						</Pill>
						<span className="text-label text-text-muted">
							{messages.length === 1 ? "1 message" : `${messages.length} messages`}
							{threadApprovals.length > 0 ? ` · ${threadApprovals.length} awaiting approval` : null}
						</span>
					</div>
				</header>
				{threadDrafts.map((draft) => (
					<ThreadDraftRow
						key={draft.id}
						draft={draft}
						locked={member && draft.origin === "mcp"}
						onOpen={() => openCompose({ from: mailboxId, draftId: draft.id })}
						onDiscard={async () => {
							try {
								await cancelDraft(mailboxId, draft.id);
							} catch {
								toast.show({ tone: "danger", message: "Could not discard the draft. Try again." });
								return;
							} finally {
								draftsRes.refetch();
								refresh();
							}
							toast.show({
								message: "Draft discarded",
								action:
									draft.origin === "mcp"
										? undefined
										: {
												label: "Undo",
												onClick: async () => {
													await restoreDraft(mailboxId, draft.id).catch(() =>
														toast.show({ tone: "danger", message: "Could not restore the draft." }),
													);
													draftsRes.refetch();
													refresh();
												},
											},
							});
						}}
					/>
				))}
				<div className="px-5 py-5 empty:hidden">
					<ApprovalCardSlot mailboxId={mailboxId} threadId={threadId} approvals={threadApprovals} />
				</div>
				{view.map((message, i) => {
					if (fold && i >= foldFrom && i <= foldTo) {
						if (i !== foldFrom) return null;
						return (
							<button
								key="fold"
								type="button"
								onClick={() => setUnfolded(true)}
								className="flex h-9 w-full items-center gap-3 border-b border-[#F1F1F1] px-4 text-left hover:bg-[#FAFBFC] sm:px-7"
							>
								<span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border-card text-meta font-medium text-text-secondary">
									{hidden}
								</span>
								<span className="text-label text-text-muted">
									{hidden === 1 ? "1 older message" : `${hidden} older messages`}
								</span>
							</button>
						);
					}
					return (
						<div key={message.id} ref={i === 0 ? newestRef : undefined}>
							<MessageItem
								message={message}
								mailboxId={mailboxId}
								defaultOpen={openAt(i)}
								isNew={isNew(message)}
								ownName={mailbox?.display_name ?? null}
								onReply={threadApprovals.length === 0 ? (mode) => reply(mode, message) : undefined}
								onForward={threadApprovals.length === 0 ? () => forward(message) : undefined}
								onMarkUnread={() =>
									void markThreadsRead([{ mailboxId, threadId, messageIds: [message.id] }], false)
								}
							/>
						</div>
					);
				})}
			</div>
		);
	}

	return (
		<ReadingPaneFrame>
			{toolbar}
			{spamTarget ? (
				<SpamDialog address={spamTarget} onClose={() => setSpamTarget(null)} onBlock={markSpam} />
			) : null}
			{content}
			<ApprovalActionBarSlot
				mailboxId={mailboxId}
				threadId={threadId}
				approvals={threadApprovals}
			/>
			{data && messages.length > 0 && threadApprovals.length === 0 ? (
				<div className="flex h-16 shrink-0 items-center gap-2 border-t border-[#ECECEC] bg-panel pr-6 pl-5 shadow-sticky max-sm:px-3 pointer-coarse:h-[72px]">
					<Button
						variant="primary"
						onClick={() => reply()}
						className="pr-4 pl-3.5 max-sm:px-3"
						title={ownReplyDraft ? "Continue your draft (r)" : "Reply (r)"}
					>
						<Reply />
						{ownReplyDraft ? "Continue draft" : "Reply"}
					</Button>
					{replyAllAdds && !ownReplyDraft ? (
						<Button
							variant="secondary"
							onClick={() => reply("reply_all")}
							className="pr-[15px] pl-[13px] max-sm:px-3"
							title="Reply all (a)"
						>
							<ReplyAll />
							<span className="max-[420px]:sr-only">Reply all</span>
						</Button>
					) : null}
					<Button
						variant="secondary"
						onClick={() => forward()}
						className="pr-[15px] pl-[13px] max-sm:px-3"
						title="Forward (f)"
					>
						<Forward />
						<span className="max-[420px]:sr-only">Forward</span>
					</Button>
					<span className="min-w-0 flex-1" />
					<span className="flex min-w-0 items-center gap-[7px] text-label text-text-muted">
						<span
							aria-hidden="true"
							className="size-[7px] shrink-0 rounded-[4px]"
							style={{ background: color.css }}
						/>
						<span className="truncate max-sm:hidden">
							Replies go out from {mailbox?.primary_address ?? "this mailbox"}
						</span>
						<span className="truncate sm:hidden">{mailbox?.primary_address}</span>
					</span>
				</div>
			) : null}
		</ReadingPaneFrame>
	);
}
