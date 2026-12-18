import { inputRequired, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
	declaresTasksExtension,
	TasksExtension,
	type CreateTaskParams,
	type DetailedTask,
	type InputRequests,
	type InputResponses,
	type Task,
	type TaskAccess,
	type TaskStore,
	type TaskToolResult,
} from "@modelcontextprotocol/server/ext/tasks";
import { approveIntent, denyIntent, getIntentStatus } from "../lib/approvals";
import { controlPlaneKind } from "../lib/control-plane-intents";
import { ApprovalDecisionSchema } from "./approval-form";
import { mcpToolResultJson } from "./errors";
import { stripSecrets } from "./redact";
import type { McpSendAuth } from "./types";

const TASK_TTL_MS = 2 * 60 * 60 * 1000;
const TASK_POLL_INTERVAL_MS = 5_000;

type TaskContext = {
	intentId?: string;
	kind?: string;
	mode?: "form" | "url";
	payloadHash?: string;
	requiredScope?: string;
	formMessage?: string;
	urlMessage?: string;
	approvalUrl?: string;
	expiresAt?: string;
};

type TaskRow = {
	task_id: string;
	principal: string;
	status: "working" | "input_required" | "completed" | "failed" | "cancelled";
	status_message: string | null;
	created_at: string;
	last_updated_at: string;
	ttl_ms: number | null;
	poll_interval_ms: number | null;
	context_json: string;
	input_requests_json: string | null;
	input_responses_json: string | null;
	used_input_keys_json: string;
	result_json: string | null;
	error_json: string | null;
	client_capabilities_json: string | null;
};

const TERMINAL = new Set<TaskRow["status"]>(["completed", "failed", "cancelled"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseContext(row: TaskRow): TaskContext {
	try {
		const parsed: unknown = JSON.parse(row.context_json);
		return isRecord(parsed) ? (parsed as TaskContext) : {};
	} catch {
		return {};
	}
}

function taskPrincipal(auth: McpSendAuth): string | undefined {
	if (!auth.userId) return undefined;
	return `${auth.userId}\0${auth.oauthClientId ?? ""}`;
}

function buildInputRequests(context: TaskContext): InputRequests | undefined {
	if (context.mode === "form" && typeof context.formMessage === "string") {
		return {
			approval: inputRequired.elicit({
				message: context.formMessage,
				requestedSchema: ApprovalDecisionSchema,
			}),
		};
	}
	if (context.mode === "url" && typeof context.approvalUrl === "string") {
		const host =
			typeof context.urlMessage === "string" && context.urlMessage
				? context.urlMessage
				: `Revisa y aprueba en ${context.approvalUrl}`;
		return { approval: inputRequired.elicitUrl({ url: context.approvalUrl, message: host }) };
	}
	return undefined;
}

async function taskStatusResult(
	env: Env,
	intentId: string,
	kind: string | undefined,
): Promise<Record<string, unknown>> {
	const result = await getIntentStatus(env, intentId);
	const status: Record<string, unknown> = {
		status: result.status,
		intentId,
		...(result.send?.providerMessageId ? { sentMessageId: result.send.providerMessageId } : {}),
		...(result.deliveryFeedback ? { deliveryFeedback: result.deliveryFeedback } : {}),
		...(result.send?.errorCode ? { error: result.send.errorCode } : {}),
		...(result.result ? { result: result.result } : {}),
	};
	if (kind && controlPlaneKind(kind)) return stripSecrets(status) as Record<string, unknown>;
	return status;
}

function toolResultFor(status: Record<string, unknown>) {
	return mcpToolResultJson(status);
}

class D1TaskStore implements TaskStore {
	constructor(
		private readonly env: Env,
		private readonly auth: McpSendAuth,
		private readonly principalKey: string,
	) {}

	async create(params: CreateTaskParams): Promise<Task> {
		if (!params.principal) throw new Error("task_principal_required");
		const taskId = crypto.randomUUID();
		const now = new Date().toISOString();
		const context = (params.context ?? {}) as TaskContext;
		if (typeof context.intentId !== "string" || !context.intentId)
			throw new Error("task_context_required");
		if (typeof context.kind !== "string" || !context.kind) throw new Error("task_context_required");
		if (typeof context.requiredScope !== "string" || !context.requiredScope)
			throw new Error("task_context_required");
		const inputRequests = buildInputRequests(context);
		const status: TaskRow["status"] = inputRequests ? "input_required" : "working";
		const statusMessage = inputRequests ? "Esperando decisión del propietario" : "En curso";
		await this.env.INDEX_DB.prepare(
			`INSERT INTO mcp_tasks
       (task_id, principal, status, status_message, created_at, last_updated_at, ttl_ms, poll_interval_ms,
        context_json, input_requests_json, input_responses_json, used_input_keys_json, result_json, error_json,
        client_capabilities_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', NULL, NULL, ?)`,
		)
			.bind(
				taskId,
				params.principal,
				status,
				statusMessage,
				now,
				now,
				params.ttlMs,
				params.pollIntervalMs ?? null,
				JSON.stringify(context),
				inputRequests ? JSON.stringify(inputRequests) : null,
				params.clientCapabilities ? JSON.stringify(params.clientCapabilities) : null,
			)
			.run();
		return {
			taskId,
			status,
			statusMessage,
			createdAt: now,
			lastUpdatedAt: now,
			ttlMs: params.ttlMs,
			...(params.pollIntervalMs !== undefined ? { pollIntervalMs: params.pollIntervalMs } : {}),
		};
	}

	async get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
		const row = await this.load(taskId, access);
		if (!row) return undefined;
		if (TERMINAL.has(row.status)) return this.detailed(row);
		const context = parseContext(row);
		if (context.intentId && typeof context.kind === "string") {
			const status = await taskStatusResult(this.env, context.intentId, context.kind);
			const updated = await this.applyStatus(row.task_id, status);
			return updated ? this.detailed(updated) : undefined;
		}
		return this.detailed(row);
	}

	async update(
		taskId: string,
		inputResponses: InputResponses,
		access?: TaskAccess,
	): Promise<boolean> {
		const row = await this.load(taskId, access);
		if (!row) return false;
		if (TERMINAL.has(row.status)) return true;
		if (row.status !== "input_required") return true;
		const responses = inputResponses as Record<string, unknown>;
		if (!Object.hasOwn(responses, "approval")) return true;
		const response = responses.approval;
		if (!isRecord(response))
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"inputResponses.approval must be an object",
			);
		const action = response.action;
		if (action !== "accept" && action !== "decline" && action !== "cancel")
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"inputResponses.approval.action must be accept, decline or cancel",
			);
		const context = parseContext(row);
		if (!context.intentId || typeof context.kind !== "string")
			throw new ProtocolError(ProtocolErrorCode.InternalError, "Task has no approval context");
		if (action === "cancel") {
			await this.saveResponse(row.task_id, response);
			await this.setWorking(
				row.task_id,
				`Aprobación pendiente; abre ${context.approvalUrl ?? "la página de aprobación"}`,
			);
			return true;
		}
		if (action === "decline") {
			await this.saveResponse(row.task_id, response);
			await this.denyAndComplete(row, context, true);
			return true;
		}
		// action === "accept"
		const content = response.content;
		if (content === undefined) {
			if (context.mode === "form")
				throw new ProtocolError(
					ProtocolErrorCode.InvalidParams,
					"inputResponses.approval.content.decision is required",
				);
			await this.saveResponse(row.task_id, response);
			await this.setWorking(
				row.task_id,
				`Aprobación pendiente; abre ${context.approvalUrl ?? "la página de aprobación"}`,
			);
			return true;
		}
		if (!isRecord(content))
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"inputResponses.approval.content must be an object",
			);
		if (context.mode !== "form")
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"Form content is only valid when the task requested form elicitation",
			);
		const decision = content.decision;
		if (decision !== "approve" && decision !== "deny")
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"inputResponses.approval.content.decision must be approve or deny",
			);
		if (decision === "deny") {
			await this.saveResponse(row.task_id, response);
			await this.denyAndComplete(row, context, true);
			return true;
		}
		if (
			typeof context.payloadHash !== "string" ||
			!context.payloadHash ||
			!this.auth.userId ||
			controlPlaneKind(context.kind)?.redact
		) {
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"This approval cannot be completed inline",
			);
		}
		await this.saveResponse(row.task_id, response);
		const approved = await approveIntent(this.env, {
			id: context.intentId,
			payloadHash: context.payloadHash,
			channel: "mcp_client",
			approver: this.auth.userId,
		});
		const settled = await taskStatusResult(this.env, context.intentId, context.kind);
		if (settled.status !== "pending") {
			if (settled.status === "approved" && (approved.status === "stale" || approved.error)) {
				const statusName = approved.status === "stale" ? "stale" : settled.status;
				await this.completeRow(
					row.task_id,
					toolResultFor({
						...settled,
						status: statusName,
						...(approved.error ? { error: approved.error } : {}),
					}),
				);
				return true;
			}
			if (
				settled.status === "approved" &&
				!settled.error &&
				!approved.error &&
				approved.status !== "stale"
			) {
				await this.setWorking(row.task_id, "Aprobación aprobada; aplicando…");
				return true;
			}
			await this.completeRow(row.task_id, toolResultFor(settled));
			return true;
		}
		if (approved.status === "stale" || approved.error === "stale") {
			await this.completeRow(row.task_id, toolResultFor({ ...settled, status: "stale" }));
			return true;
		}
		if (approved.error) {
			await this.failRow(row.task_id, {
				code: ProtocolErrorCode.InternalError,
				message: approved.error === "forbidden" ? "not_found" : approved.error,
			});
			return true;
		}
		await this.setWorking(
			row.task_id,
			`Aprobación pendiente; abre ${context.approvalUrl ?? "la página de aprobación"}`,
		);
		return true;
	}

	async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
		const row = await this.load(taskId, access);
		if (!row) return false;
		if (TERMINAL.has(row.status)) return true;
		const context = parseContext(row);
		if (!context.intentId || typeof context.kind !== "string") {
			await this.cancelRow(row.task_id);
			return true;
		}
		const status = await taskStatusResult(this.env, context.intentId, context.kind);
		if (status.status === "pending") {
			await denyIntent(this.env, context.intentId);
			const after = await taskStatusResult(this.env, context.intentId, context.kind);
			if (after.status === "pending")
				throw new ProtocolError(ProtocolErrorCode.InternalError, "Approval could not be withdrawn");
			if (after.status === "approved" && !after.error) {
				await this.setWorking(row.task_id, "Aprobación aprobada; aplicando…");
				return true;
			}
			if (after.status === "denied" || after.status === "expired" || after.status === "stale") {
				await this.cancelRow(row.task_id);
				return true;
			}
			await this.completeRow(row.task_id, toolResultFor(after));
			return true;
		}
		if (status.status === "approved" && !status.error) {
			await this.setWorking(row.task_id, "Aprobación aprobada; aplicando…");
			return true;
		}
		await this.completeRow(row.task_id, toolResultFor(status));
		return true;
	}

	private async load(taskId: string, access?: TaskAccess): Promise<TaskRow | null> {
		const row = await this.env.INDEX_DB.prepare("SELECT * FROM mcp_tasks WHERE task_id = ?")
			.bind(taskId)
			.first<TaskRow>();
		if (!row) return null;
		if (!this.principalKey || !access?.principal || row.principal !== access.principal) return null;
		const context = parseContext(row);
		if (
			typeof context.requiredScope !== "string" ||
			!context.requiredScope ||
			!this.auth.scopes.has(context.requiredScope)
		)
			return null;
		if (row.ttl_ms !== null) {
			const expiresAt = Date.parse(row.created_at) + row.ttl_ms;
			if (Number.isFinite(expiresAt) && Date.now() >= expiresAt) {
				await this.env.INDEX_DB.prepare("DELETE FROM mcp_tasks WHERE task_id = ?")
					.bind(taskId)
					.run()
					.catch(() => undefined);
				return null;
			}
		}
		return row;
	}

	private async readRow(taskId: string): Promise<TaskRow | null> {
		return this.env.INDEX_DB.prepare("SELECT * FROM mcp_tasks WHERE task_id = ?")
			.bind(taskId)
			.first<TaskRow>();
	}

	private async applyStatus(
		taskId: string,
		status: Record<string, unknown>,
	): Promise<TaskRow | null> {
		if (status.status === "approved" && !status.error) {
			await this.setWorking(taskId, "Aprobación aprobada; aplicando…");
			return this.readRow(taskId);
		}
		if (status.status !== "pending") return this.completeRow(taskId, toolResultFor(status));
		return this.readRow(taskId);
	}

	private async saveResponse(taskId: string, response: Record<string, unknown>): Promise<void> {
		await this.env.INDEX_DB.prepare(
			`UPDATE mcp_tasks
			 SET input_responses_json = ?, used_input_keys_json = '["approval"]', last_updated_at = ?
			 WHERE task_id = ?`,
		)
			.bind(JSON.stringify({ approval: response }), new Date().toISOString(), taskId)
			.run();
	}

	private async setWorking(taskId: string, statusMessage: string): Promise<void> {
		await this.env.INDEX_DB.prepare(
			`UPDATE mcp_tasks
			 SET status = 'working', status_message = ?, last_updated_at = ?
			 WHERE task_id = ? AND status NOT IN ('completed', 'failed', 'cancelled')`,
		)
			.bind(statusMessage, new Date().toISOString(), taskId)
			.run();
	}

	private async denyAndComplete(
		row: TaskRow,
		context: TaskContext,
		includeActor: boolean,
	): Promise<void> {
		if (!context.intentId || typeof context.kind !== "string") return;
		await denyIntent(
			this.env,
			context.intentId,
			includeActor && this.auth.userId
				? { channel: "mcp_client", approver: this.auth.userId }
				: undefined,
		);
		const status = await taskStatusResult(this.env, context.intentId, context.kind);
		if (status.status === "pending") {
			await this.setWorking(
				row.task_id,
				`Aprobación pendiente; abre ${context.approvalUrl ?? "la página de aprobación"}`,
			);
			return;
		}
		await this.applyStatus(row.task_id, status);
	}

	private async completeRow(
		taskId: string,
		result: Record<string, unknown>,
	): Promise<TaskRow | null> {
		const now = new Date().toISOString();
		await this.env.INDEX_DB.prepare(
			`UPDATE mcp_tasks
			 SET status = 'completed', status_message = NULL, result_json = ?, error_json = NULL, last_updated_at = ?
			 WHERE task_id = ?`,
		)
			.bind(JSON.stringify(result), now, taskId)
			.run();
		return this.env.INDEX_DB.prepare("SELECT * FROM mcp_tasks WHERE task_id = ?")
			.bind(taskId)
			.first<TaskRow>();
	}

	private async failRow(taskId: string, error: { code: number; message: string }): Promise<void> {
		await this.env.INDEX_DB.prepare(
			`UPDATE mcp_tasks
			 SET status = 'failed', status_message = ?, error_json = ?, last_updated_at = ?
			 WHERE task_id = ?`,
		)
			.bind(error.message, JSON.stringify(error), new Date().toISOString(), taskId)
			.run();
	}

	private async cancelRow(taskId: string): Promise<void> {
		await this.env.INDEX_DB.prepare(
			`UPDATE mcp_tasks
			 SET status = 'cancelled', status_message = 'Cancelada', last_updated_at = ?
			 WHERE task_id = ?`,
		)
			.bind(new Date().toISOString(), taskId)
			.run();
	}

	private detailed(row: TaskRow): DetailedTask {
		const base = {
			taskId: row.task_id,
			...(row.status_message ? { statusMessage: row.status_message } : {}),
			createdAt: row.created_at,
			lastUpdatedAt: row.last_updated_at,
			ttlMs: row.ttl_ms,
			...(row.poll_interval_ms !== null ? { pollIntervalMs: row.poll_interval_ms } : {}),
		};
		switch (row.status) {
			case "working":
				return { ...base, status: "working" };
			case "input_required":
				return {
					...base,
					status: "input_required",
					inputRequests: row.input_requests_json
						? (JSON.parse(row.input_requests_json) as InputRequests)
						: {},
				};
			case "completed": {
				const result = row.result_json ? JSON.parse(row.result_json) : { content: [] };
				return {
					...base,
					status: "completed",
					result: isRecord(result) ? result : { content: [] },
				};
			}
			case "failed": {
				const error = row.error_json
					? JSON.parse(row.error_json)
					: { code: -32603, message: "Task failed" };
				return {
					...base,
					status: "failed",
					error: isRecord(error)
						? {
								code: typeof error.code === "number" ? error.code : -32603,
								message: typeof error.message === "string" ? error.message : "Task failed",
								...(error.data !== undefined ? { data: error.data } : {}),
							}
						: { code: -32603, message: "Task failed" },
				};
			}
			case "cancelled":
				return { ...base, status: "cancelled" };
		}
	}
}

export function createMcpTasks(
	env: Env,
	auth: McpSendAuth,
): { extension: TasksExtension; runtime: import("./types").ApprovalTaskRuntime } {
	const principal = taskPrincipal(auth);
	const store = new D1TaskStore(env, auth, principal ?? "");
	const extension = new TasksExtension(store, {
		defaultTtlMs: TASK_TTL_MS,
		defaultPollIntervalMs: TASK_POLL_INTERVAL_MS,
		principal: () => taskPrincipal(auth),
	});
	return {
		extension,
		runtime: {
			async createApprovalTask(input): Promise<TaskToolResult> {
				if (!declaresTasksExtension(input.ctx)) throw new Error("tasks_not_declared");
				if (!principal) throw new Error("not_found");
				return extension.create(input.ctx, {
					context: {
						intentId: input.intentId,
						kind: input.kind,
						mode: input.mode,
						payloadHash: input.payloadHash,
						requiredScope: input.requiredScope,
						formMessage: input.formMessage,
						urlMessage: input.urlMessage,
						approvalUrl: input.approvalUrl,
						expiresAt: input.expiresAt,
					},
				});
			},
		},
	};
}
