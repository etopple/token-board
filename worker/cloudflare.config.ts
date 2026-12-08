import { bindings, defineConfig, triggers } from "cf/config";

// This repository is public. Keep account and database IDs out of it.
// CI passes them in the environment:
// - CLOUDFLARE_ACCOUNT_ID: the account to deploy to. Unset (for example on a
//   pull request), the build has no account, and `cf deploy` uses the account
//   of the API token.
// - D1_DATABASE_ID: the D1 database for the DB binding. The deploy workflow
//   finds it with .github/scripts/d1-id.sh. The all-zero v4 ID is a placeholder for
//   local builds and dry runs.
//
// D1 migrations are in ./migrations. `cf d1 migrations apply` does not read
// that from this file: pass `--dir migrations` to it.
const PLACEHOLDER_D1_ID = "00000000-0000-4000-8000-000000000000";

export default defineConfig({
	accountId: process.env.CLOUDFLARE_ACCOUNT_ID || undefined,
	worker: {
		name: "token-board",
		compatibilityDate: "2026-11-01",
		entrypoint: "src/index.js",
		// The board is served at token-board.<subdomain>.workers.dev.
		workersDev: true,
		// A daily job removes old de-duplication rows and runs the mismatch checks.
		triggers: [
			triggers.scheduled({
				schedule: "17 3 * * *",
			}),
		],
		env: {
			// Link shown in the page footer. Leave empty to hide it.
			REPO_URL: bindings.text(""),
			// A day above this total is held from ranking until the owner clears it.
			MAX_TOKENS_PER_DAY: bindings.text("5000000000"),
			// A minute above this total is held the same way.
			MAX_TOKENS_PER_MINUTE: bindings.text("60000000"),
			// Telemetry and reporter totals that differ by more than this share get a flag.
			MISMATCH_RATIO: bindings.text("0.25"),
			MISMATCH_MIN_TOKENS: bindings.text("1000000"),
			// ADMIN_SECRET is a Worker secret, set by the Setup workflow. It is not
			// declared here on purpose: a declared secret makes `cf deploy` fail
			// until it is set, and Setup deploys first. `cf deploy` keeps the
			// secrets that the Worker already has. Never put its value here.
			DB: bindings.d1({
				name: "token-board",
				id: process.env.D1_DATABASE_ID || PLACEHOLDER_D1_ID,
			}),
		},
	},
});
