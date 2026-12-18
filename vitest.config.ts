import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: {
				configPath: "./wrangler.jsonc",
				environment: "dev",
			},
		}),
	],
	test: {
		// Vitest 5 warms transformed modules over the runner WebSocket; sending the
		// whole module graph in one message exceeds workerd's 32 MiB cap on this
		// suite (workers-sdk#16349), killing a runner mid-suite.
		fsModuleCache: false,
		// Agent worktrees live under .claude/worktrees/ and carry a full copy of the
		// suite; without this a run in the main checkout picks all of them up too.
		exclude: ["**/node_modules/**", "**/dist/**", ".claude/**"],
		coverage: {
			provider: "istanbul",
			reporter: ["text", "html", "lcov"],
			include: ["src/**"],
			exclude: [
				"src/routeTree.gen.ts",
				"src/env.d.ts",
				"**/*.test.ts",
				"**/*.test.tsx",
				"tests/**",
			],
		},
	},
});
