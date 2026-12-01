/**
 * clean — the primary-only `/fm-clean` command (ARCHITECTURE §15, §19).
 *
 * The `fm_cleanup_task` tool is LLM-driven: the model decides when a task is done
 * with. `/fm-clean` is the human-driven equivalent, so the user can reclaim
 * worktrees/tabs directly and — crucially — see what WOULD be removed before
 * anything is.
 *
 * Three properties make it safe:
 *  - DRY RUN BY DEFAULT: no arguments lists every task on disk, flags the ones
 *    eligible for cleanup and why the rest are not, and removes nothing.
 *  - TERMINAL ONLY: eligibility comes from `_shared/cleanup.ts` (`done`/`blocked`).
 *    A `dispatched` task is a live crewmate and is never removed.
 *  - CONFIRM OR `--yes`: a destructive run must be confirmed through `ctx.ui`'s
 *    confirm dialog when the session has UI, otherwise the user must pass
 *    `--yes` explicitly. There is no silent path.
 *
 * This is a THIN wrapper: selection, dry-run, and confirmation live here; the
 * removal mechanics are the shared `performCleanup` used by `fm_cleanup_task`.
 *
 * ROLE GATE (§18): cleanup mutates fleet state, so the command is only REGISTERED
 * in a primary session — a crewmate worker never sees `/fm-clean` at all (the
 * `fm_*` tools use handler-level refusals; an unavailable command is the honest
 * equivalent here).
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { cleanCandidates, describeHandle, performCleanup, type CleanCandidate } from "../_shared/cleanup.ts";
import { makeRunner } from "../_shared/herdr.ts";
import { isWorker } from "../_shared/role.ts";

const USAGE = [
	"/fm-clean — dry run: list every task and what is cleanable (removes nothing)",
	"/fm-clean <task-id> — clean one task (ambiguous ids must be given as project/task-id)",
	"/fm-clean <project>/<task-id> — clean one task unambiguously",
	"/fm-clean --all — clean every eligible task",
	"Add --yes to skip the confirmation dialog (required when no UI is available).",
].join("\n");

interface ParsedArgs {
	all: boolean;
	yes: boolean;
	selectors: string[];
	unknown: string[];
}

/** Split the raw argument string into flags and task selectors. */
function parseArgs(raw: string): ParsedArgs {
	const parsed: ParsedArgs = { all: false, yes: false, selectors: [], unknown: [] };
	for (const token of raw.trim().split(/\s+/).filter(Boolean)) {
		const lower = token.toLowerCase();
		if (lower === "--all") parsed.all = true;
		else if (lower === "--yes" || lower === "-y") parsed.yes = true;
		else if (token.startsWith("-")) parsed.unknown.push(token);
		else parsed.selectors.push(token);
	}
	return parsed;
}

/** One report line for a candidate, with the Herdr objects a cleanup would remove. */
function describeCandidate(c: CleanCandidate): string {
	const head = `${c.rec.project}/${c.rec.id} [${c.rec.shape}] ${c.status}`;
	return `  ${head} — ${describeHandle(c.rec)}${c.rec.branch ? `, branch ${c.rec.branch}` : ""}`;
}

/** Resolve `<task-id>` / `<project>/<task-id>` selectors into candidates, or an error. */
function resolveSelectors(
	selectors: string[],
	candidates: CleanCandidate[],
): { picked: CleanCandidate[] } | { error: string } {
	const byKey = new Map(candidates.map((c) => [`${c.rec.project}/${c.rec.id}`, c]));
	const picked = new Map<string, CleanCandidate>();
	for (const selector of selectors) {
		if (selector.includes("/")) {
			const [project, id] = selector.split("/", 2);
			const candidate = byKey.get(`${project}/${id}`);
			if (!candidate) return { error: `No task record for ${project}/${id}.` };
			picked.set(`${project}/${id}`, candidate);
			continue;
		}
		const matches = candidates.filter((c) => c.rec.id === selector);
		if (matches.length === 0) return { error: `No task with id ${selector} in any project.` };
		if (matches.length > 1) {
			const names = matches.map((c) => `${c.rec.project}/${c.rec.id}`).join(", ");
			return { error: `${selector} exists in more than one project (${names}). Use project/task-id.` };
		}
		picked.set(`${matches[0].rec.project}/${matches[0].rec.id}`, matches[0]);
	}
	return { picked: [...picked.values()] };
}

/**
 * Confirm a destructive run. Returns true only when the user (or the explicit
 * `--yes` flag) said so — no silent path, and no UI means `--yes` is mandatory.
 */
async function confirmRun(parsed: ParsedArgs, plan: string, ctx: ExtensionCommandContext): Promise<{ ok: boolean; reason?: string }> {
	if (parsed.yes) return { ok: true };
	if (ctx.hasUI && typeof ctx.ui?.confirm === "function") {
		const ok = await ctx.ui.confirm("Remove task worktrees/tabs?", plan);
		return ok ? { ok: true } : { ok: false, reason: "cancelled — nothing was removed" };
	}
	return { ok: false, reason: "confirmation unavailable in this session — re-run with --yes" };
}

export default function clean(pi: ExtensionAPI) {
	// Role is resolvable at registration time (env + argv, both process-global),
	// so a worker session simply never gets the command.
	if (isWorker(pi)) return;

	pi.registerCommand("fm-clean", {
		description: "Clean finished tasks' Herdr worktrees/tabs (dry run by default; primary only)",
		getArgumentCompletions: (prefix) => {
			const opts = ["--all", "--yes"];
			const ids = cleanCandidates().map((c) => `${c.rec.project}/${c.rec.id}`);
			return [...opts, ...ids]
				.filter((o) => o.startsWith(prefix))
				.map((o) => ({ value: o, label: o }));
		},
		handler: async (args, ctx) => {
			const parsed = parseArgs(args);
			const candidates = cleanCandidates();
			const report = (text: string) => {
				pi.sendMessage({ customType: "firstmate-clean", content: text, display: true });
			};

			if (parsed.unknown.length > 0) {
				report(`/fm-clean: unknown option(s) ${parsed.unknown.join(", ")}\n\n${USAGE}`);
				return;
			}
			if (parsed.all && parsed.selectors.length > 0) {
				report(`/fm-clean: give either --all or task ids, not both.\n\n${USAGE}`);
				return;
			}

			// Which tasks is this run about?
			let selected: CleanCandidate[];
			if (parsed.all) {
				selected = candidates;
			} else if (parsed.selectors.length > 0) {
				const resolved = resolveSelectors(parsed.selectors, candidates);
				if ("error" in resolved) {
					report(`/fm-clean: ${resolved.error}\n\n${USAGE}`);
					return;
				}
				selected = resolved.picked;
			} else {
				selected = candidates;
			}

			const cleanable = selected.filter((c) => c.skipReason === undefined);
			const skipped = selected.filter((c) => c.skipReason !== undefined);

			const skipLines = skipped.map((c) => `  ${c.rec.project}/${c.rec.id} [${c.rec.shape}] — skipped: ${c.skipReason}`);
			const cleanLines = cleanable.map(describeCandidate);

			// ── Dry run (no arguments) ────────────────────────────────────────
			if (!parsed.all && parsed.selectors.length === 0) {
				const lines: string[] = ["# /fm-clean — dry run (nothing removed)"];
				lines.push("", `Cleanable (${cleanable.length}):`, ...(cleanLines.length ? cleanLines : ["  (none)"]));
				if (skipLines.length) lines.push("", `Skipped (${skipped.length}):`, ...skipLines);
				lines.push(
					"",
					`Totals: ${cleanable.length} cleanable, ${skipped.length} skipped, 0 removed.`,
					"Clean with: /fm-clean <task-id> | /fm-clean project/task-id | /fm-clean --all (add --yes to skip the dialog).",
				);
				report(lines.join("\n"));
				return;
			}

			// ── Destructive run ───────────────────────────────────────────────
			if (cleanable.length === 0) {
				const lines: string[] = ["# /fm-clean — nothing to clean"];
				if (skipLines.length) lines.push("", `Skipped (${skipped.length}):`, ...skipLines);
				lines.push("", `Totals: 0 cleaned, ${skipped.length} skipped.`);
				report(lines.join("\n"));
				return;
			}

			const plan = cleanable.map((c) => `${c.rec.project}/${c.rec.id} — ${describeHandle(c.rec)}`).join("\n");
			const decision = await confirmRun(parsed, plan, ctx);
			if (!decision.ok) {
				report(`# /fm-clean — ${decision.reason}\n\nWould have cleaned ${cleanable.length} task(s):\n${plan}`);
				return;
			}

			const run = makeRunner((command, a, o) => pi.exec(command, a, o));
			const removed: string[] = [];
			for (const c of cleanable) {
				const notes = await performCleanup(run, c.rec);
				removed.push(`✓ ${c.rec.project}/${c.rec.id} — ${notes.join("; ")}`);
			}

			const lines: string[] = [`# /fm-clean — removed ${removed.length} task(s)`];
			lines.push(...removed);
			if (skipLines.length) lines.push("", `Skipped (${skipped.length}):`, ...skipLines);
			lines.push(
				"",
				`Totals: ${removed.length} cleaned, ${skipped.length} skipped. ` +
					"Outcome snapshots are preserved in the task records (they stay on disk, shown as cleaned).",
			);
			report(lines.join("\n"));
			if (ctx.hasUI) ctx.ui.notify(`/fm-clean: removed ${removed.length} task(s)`, "info");
		},
	});
}
