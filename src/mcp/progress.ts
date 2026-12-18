import type { ServerContext } from "@modelcontextprotocol/server";

/** Emit a notifications/progress update when the client supplied a progressToken. */
export async function reportProgress(
	ctx: ServerContext | undefined,
	progress: number,
	total: number | undefined,
	message?: string,
): Promise<void> {
	const token = ctx?.mcpReq._meta?.progressToken;
	if (!ctx || token === undefined) return;
	await ctx.mcpReq
		.notify({
			method: "notifications/progress",
			params: {
				progressToken: token,
				progress,
				...(total !== undefined ? { total } : {}),
				...(message ? { message } : {}),
			},
		})
		.catch(() => undefined);
}
