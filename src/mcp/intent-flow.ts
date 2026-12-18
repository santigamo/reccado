import {
	acceptedContent,
	createRequestStateCodec,
	inputRequired,
	inputResponse,
	type RequestStateCodec,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { getApproval } from "../db/d1";
import {
	approveIntent,
	buildApprovalUrl,
	denyIntent,
	getIntentStatus,
	getIntentView,
} from "../lib/approvals";
import { controlPlaneKind, MCP_INTENT_TTL_MS } from "../lib/control-plane-intents";
import { hmacSha256 } from "../lib/crypto";
import { ApprovalDecisionSchema, approvalFormMessage, elicitationModeFor } from "./approval-form";
import { mcpToolResultJson } from "./errors";

export { approvalFormMessage } from "./approval-form";

export type IntentRequestState = {
	intentId: string;
	mode: "form" | "url";
	payloadHash: string;
};

export type IntentFlow = {
	era: "legacy" | "modern";
	codec: RequestStateCodec<IntentRequestState>;
	tasks?: import("./types").ApprovalTaskRuntime;
};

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
		requiredScope: string;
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
	if (flow.tasks && row && mode && !webOnly && declaresTasksExtension(ctx)) {
		return await flow.tasks.createApprovalTask({
			ctx,
			intentId: input.intentId,
			kind: row.kind,
			expiresAt: input.expiresAt,
			origin: input.origin,
			approvalUrl,
			mode,
			payloadHash,
			requiredScope: input.requiredScope,
			formMessage,
			urlMessage: input.message,
		});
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
