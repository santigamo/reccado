import { CLIENT_CAPABILITIES_META_KEY, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { IntentView } from "../lib/approvals";

export const ApprovalDecisionSchema = z.object({ decision: z.enum(["approve", "deny"]) });
const FORM_FIELD_LIMIT = 4_000;
const FORM_TOTAL_LIMIT = 8_000;

/** Which elicitation mode the request's client capabilities cover (modern envelope only). */
export function elicitationModeFor(
	ctx: ServerContext,
	formAllowed: boolean,
): "form" | "url" | undefined {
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
