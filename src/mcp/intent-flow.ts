import {
	acceptedContent,
	CLIENT_CAPABILITIES_META_KEY,
	createRequestStateCodec,
	inputRequired,
	inputResponse,
	type RequestStateCodec,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { getApproval } from "../db/d1";
import {
	approveIntent,
	buildApprovalUrl,
	denyIntent,
	getIntentStatus,
	getIntentView,
	type IntentView,
} from "../lib/approvals";
import { controlPlaneKind, MCP_INTENT_TTL_MS } from "../lib/control-plane-intents";
import { hmacSha256 } from "../lib/crypto";
import { mcpToolResultJson } from "./errors";

export type IntentRequestState = {
	intentId: string;
	mode: "form" | "url";
	payloadHash: string;
};

export type IntentFlow = {
	era: "legacy" | "modern";
	codec: RequestStateCodec<IntentRequestState>;
};

const ApprovalDecisionSchema = z.object({ decision: z.enum(["approve", "deny"]) });
const FORM_FIELD_LIMIT = 4_000;
const FORM_TOTAL_LIMIT = 8_000;

export async function makeIntentCodec(secret: string, principal: string) {
	return createRequestStateCodec<IntentRequestState>({
		key: await hmacSha256(secret, "mcp-request-state.v1"),
		bind: () => principal,
		ttlSeconds: Math.floor(MCP_INTENT_TTL_MS / 1000),
	});
}

/** Kinds whose one-time secret is shown only in the owner's web approve response. */
function webOnlyApproval(kind: string): boolean {
	return Boolean(controlPlaneKind(kind)?.redact);
}

/** Which elicitation mode the request's client capabilities cover (modern envelope only). */
function elicitationModeFor(ctx: ServerContext, formAllowed: boolean): "form" | "url" | undefined {
	const capabilities = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[
		CLIENT_CAPABILITIES_META_KEY
	] as { elicitation?: unknown } | undefined;
	const elicitation = capabilities?.elicitation;
	if (!elicitation || typeof elicitation !== "object" || Array.isArray(elicitation))
		return undefined;
	const modes = elicitation as { form?: unknown; url?: unknown };
	// A bare `elicitation: {}` is the pre-mode form declaration, not URL support.
	const form = modes.form !== undefined || modes.url === undefined;
	const url = modes.url !== undefined;
	if (form && formAllowed) return "form";
	return url ? "url" : undefined;
}

function clip(value: string, limit: number): string {
	return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** Server-rendered summary shown in an inline form approval (never agent-authored text). */
export function approvalFormMessage(view: IntentView, approvalUrl: string): string {
	const lines = [view.title];
	if (view.warnings.length > 0) {
		lines.push("Avisos:", ...view.warnings.map((warning) => `- ${warning.message}`));
	}
	const attachments = view.fields.filter((field) => field.label === "Adjuntos");
	for (const field of attachments) lines.push(`${field.label}: ${field.value}`);
	const remaining = view.fields.filter((field) => field.label !== "Adjuntos");
	const body: string[] = [];
	let used = lines.join("\n\n").length;
	const footer = `\n\nDetalle completo: ${approvalUrl}`;
	let truncated = false;
	for (const field of remaining) {
		let line: string;
		if (field.label === "HTML") {
			line = "HTML: versión formateada incluida";
		} else {
			if (field.value.length > FORM_FIELD_LIMIT) truncated = true;
			line = `${field.label}: ${clip(field.value, FORM_FIELD_LIMIT)}`;
		}
		const cost = 2 + line.length;
		if (used + cost > FORM_TOTAL_LIMIT - footer.length) {
			const left = FORM_TOTAL_LIMIT - footer.length - used - 2;
			if (left > 0) body.push(clip(line, left));
			truncated = true;
			break;
		}
		body.push(line);
		used += cost;
	}
	const text = [lines.join("\n\n"), ...body].filter(Boolean).join("\n\n");
	return truncated ? `${text}${footer}` : text;
}

function pendingToolResult(input: { intentId: string; expiresAt: string; approvalUrl: string }) {
	return mcpToolResultJson({
		status: "pending",
		intentId: input.intentId,
		approvalUrl: input.approvalUrl,
		expiresAt: input.expiresAt,
	});
}

export async function respondWithIntent(
	flow: IntentFlow,
	ctx: ServerContext,
	input: {
		intentId: string;
		expiresAt: string;
		approvalUrl: string;
		message: string;
		formMessage: string;
		formAllowed: boolean;
		payloadHash: string;
	},
) {
	if (flow.era === "legacy") return pendingToolResult(input);
	const mode = elicitationModeFor(ctx, input.formAllowed);
	if (!mode) return pendingToolResult(input);
	const requestState = await flow.codec.mint(
		{ intentId: input.intentId, mode, payloadHash: input.payloadHash },
		ctx,
	);
	if (mode === "form")
		return inputRequired({
			inputRequests: {
				approval: inputRequired.elicit({
					message: input.formMessage,
					requestedSchema: ApprovalDecisionSchema,
				}),
			},
			requestState,
		});
	return inputRequired({
		inputRequests: {
			approval: inputRequired.elicitUrl({ url: input.approvalUrl, message: input.message }),
		},
		requestState,
	});
}

/** The SDK verification hook has already authenticated this state. */
export function resolveIntentRetry(ctx: ServerContext): IntentRequestState | undefined {
	const state = ctx.mcpReq.requestState<unknown>();
	if (state === undefined) return undefined;
	if (
		!state ||
		typeof state !== "object" ||
		!("intentId" in state) ||
		typeof state.intentId !== "string" ||
		!state.intentId ||
		!("mode" in state) ||
		(state.mode !== "form" && state.mode !== "url") ||
		!("payloadHash" in state) ||
		typeof state.payloadHash !== "string" ||
		(state.mode === "form" && !state.payloadHash)
	)
		throw new Error("invalid_request_state");
	return { intentId: state.intentId, mode: state.mode, payloadHash: state.payloadHash };
}

export async function statusForIntent(env: Env, id: string) {
	const result = await getIntentStatus(env, id);
	return {
		status: result.status,
		intentId: id,
		...(result.send?.providerMessageId ? { sentMessageId: result.send.providerMessageId } : {}),
		...(result.deliveryFeedback ? { deliveryFeedback: result.deliveryFeedback } : {}),
		...(result.send?.errorCode ? { error: result.send.errorCode } : {}),
		...(result.result ? { result: result.result } : {}),
	};
}

/** Shared tail of every tier-2 tool: report a settled intent, or ask for approval while it is pending. */
export async function intentResponse(
	env: Env,
	flow: IntentFlow | undefined,
	ctx: ServerContext | undefined,
	input: {
		intentId: string;
		expiresAt: string;
		origin: string;
		message: string;
		actor: { userId: string };
		retry: boolean;
		transform?: (status: Record<string, unknown>) => Record<string, unknown>;
	},
) {
	if (!input.actor.userId) throw new Error("not_found");
	const finishWith = (status: Record<string, unknown>) =>
		mcpToolResultJson(input.transform ? input.transform(status) : status);
	const finish = async () => finishWith(await statusForIntent(env, input.intentId));
	const retryState = input.retry && ctx ? resolveIntentRetry(ctx) : undefined;
	if (input.retry && retryState && retryState.intentId !== input.intentId)
		throw new Error("invalid_request_state");
	const row = await getApproval(env.INDEX_DB, input.intentId);
	const webOnly = row ? webOnlyApproval(row.kind) : false;
	const status = await statusForIntent(env, input.intentId);
	if (status.status !== "pending") return finishWith(status);
	const approvalUrl = buildApprovalUrl(input.origin, input.intentId);
	if (!approvalUrl) throw new Error("invalid_origin");
	const pending = () =>
		pendingToolResult({
			intentId: input.intentId,
			expiresAt: input.expiresAt,
			approvalUrl,
		});
	if (input.retry && ctx) {
		const response = inputResponse(ctx.mcpReq.inputResponses, "approval");
		if (response.kind === "elicit" && response.action === "accept") {
			if (retryState?.mode !== "form") return pending();
			const content = acceptedContent(
				ctx.mcpReq.inputResponses,
				"approval",
				ApprovalDecisionSchema,
			);
			if (content?.decision === "approve") {
				if (webOnly || retryState?.mode !== "form" || !retryState.payloadHash || !row)
					return pending();
				const approved = await approveIntent(env, {
					id: input.intentId,
					payloadHash: retryState.payloadHash,
					channel: "mcp_client",
					approver: input.actor.userId,
				});
				const settled = await statusForIntent(env, input.intentId);
				if (settled.status !== "pending") {
					if (settled.status === "approved" && (approved.status === "stale" || approved.error)) {
						const statusName = approved.status === "stale" ? "stale" : settled.status;
						return finishWith({
							...settled,
							status: statusName,
							...(approved.error ? { error: approved.error } : {}),
						});
					}
					return finishWith(settled);
				}
				if (approved.status === "stale" || approved.error === "stale")
					return finishWith({ ...settled, status: "stale" });
				if (approved.error)
					throw new Error(approved.error === "forbidden" ? "not_found" : approved.error);
				return pending();
			}
			if (content?.decision === "deny") {
				await denyIntent(env, input.intentId, {
					channel: "mcp_client",
					approver: input.actor.userId,
				});
				return finish();
			}
			return pending();
		}
		if (response.kind === "elicit" && response.action === "decline") {
			await denyIntent(env, input.intentId, {
				channel: "mcp_client",
				approver: input.actor.userId,
			});
			return finish();
		}
		return pending();
	}
	if (!flow || !ctx || flow.era === "legacy") return pending();
	const mode = elicitationModeFor(ctx, !webOnly);
	if (!mode) return pending();
	let payloadHash: string;
	let formMessage = input.message;
	if (mode === "form") {
		if (!row?.payload_hash) return pending();
		const view = await getIntentView(env, input.intentId, { userId: input.actor.userId });
		if (view.status !== "pending") {
			const current = await statusForIntent(env, input.intentId);
			return finishWith(
				current.status === "pending" ? { ...current, status: view.status } : current,
			);
		}
		if (!view.payloadHash) return pending();
		payloadHash = view.payloadHash;
		formMessage = approvalFormMessage(view, approvalUrl);
	} else {
		payloadHash = row?.payload_hash ?? "";
	}
	return respondWithIntent(flow, ctx, {
		intentId: input.intentId,
		expiresAt: input.expiresAt,
		approvalUrl,
		message: input.message,
		formMessage,
		formAllowed: !webOnly,
		payloadHash,
	});
}
