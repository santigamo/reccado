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
	getIntentCard,
	getIntentStatus,
	type IntentView,
} from "../lib/approvals";
import { MCP_INTENT_TTL_MS } from "../lib/control-plane-intents";
import { hmacSha256 } from "../lib/crypto";
import { mcpToolResultJson } from "./errors";

export type IntentFlow = {
	era: "legacy" | "modern";
	codec: RequestStateCodec<{ intentId: string }>;
};

const ApprovalDecisionSchema = z.object({ decision: z.enum(["approve", "deny"]) });
const FORM_FIELD_LIMIT = 4_000;
const FORM_TOTAL_LIMIT = 8_000;
/** Kinds whose one-time secret is shown only in the owner's web approve response. */
const WEB_ONLY_APPROVAL_KINDS = new Set(["api_key_create", "api_key_rotate", "api_key_scopes"]);

export async function makeIntentCodec(secret: string, principal: string) {
	return createRequestStateCodec<{ intentId: string }>({
		key: await hmacSha256(secret, "mcp-request-state.v1"),
		bind: () => principal,
		ttlSeconds: Math.floor(MCP_INTENT_TTL_MS / 1000),
	});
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
	for (const field of view.fields) {
		if (field.label === "HTML") {
			lines.push("HTML: versión formateada incluida");
			continue;
		}
		lines.push(`${field.label}: ${clip(field.value, FORM_FIELD_LIMIT)}`);
	}
	if (view.warnings.length > 0) {
		lines.push("Avisos:", ...view.warnings.map((warning) => `- ${warning.message}`));
	}
	let text = lines.join("\n\n");
	if (text.length > FORM_TOTAL_LIMIT) {
		text = `${text.slice(0, FORM_TOTAL_LIMIT)}…\n\nDetalle completo: ${approvalUrl}`;
	}
	return text;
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
	},
) {
	if (flow.era === "legacy") return pendingToolResult(input);
	const mode = elicitationModeFor(ctx, input.formAllowed);
	if (!mode) return pendingToolResult(input);
	const requestState = await flow.codec.mint({ intentId: input.intentId }, ctx);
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
export function resolveIntentRetry(ctx: ServerContext): string | undefined {
	const state = ctx.mcpReq.requestState<unknown>();
	if (state === undefined) return undefined;
	if (
		!state ||
		typeof state !== "object" ||
		!("intentId" in state) ||
		typeof state.intentId !== "string" ||
		!state.intentId
	)
		throw new Error("invalid_request_state");
	return state.intentId;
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
	const finishWith = (status: Record<string, unknown>) =>
		mcpToolResultJson(input.transform ? input.transform(status) : status);
	const finish = async () => finishWith(await statusForIntent(env, input.intentId));
	const row = await getApproval(env.INDEX_DB, input.intentId);
	const webOnly = row ? WEB_ONLY_APPROVAL_KINDS.has(row.kind) : false;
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
			const content = acceptedContent(
				ctx.mcpReq.inputResponses,
				"approval",
				ApprovalDecisionSchema,
			);
			if (content?.decision === "approve") {
				if (webOnly || !row?.payload_hash) return pending();
				const approved = await approveIntent(env, {
					id: input.intentId,
					payloadHash: row.payload_hash,
					channel: "mcp_client",
					approver: input.actor.userId,
				});
				const settled = await statusForIntent(env, input.intentId);
				if (settled.status !== "pending") return finishWith(settled);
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
	const formMessage =
		mode === "form"
			? approvalFormMessage(await getIntentCard(env, input.intentId), approvalUrl)
			: input.message;
	return respondWithIntent(flow, ctx, {
		intentId: input.intentId,
		expiresAt: input.expiresAt,
		approvalUrl,
		message: input.message,
		formMessage,
		formAllowed: !webOnly,
	});
}
