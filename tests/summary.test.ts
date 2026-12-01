/**
 * Unit tests for the reconcile / wake summary builders (no Herdr needed).
 *
 * These cover the two behaviors added in task-63:
 *   1. cleaned (worktree/tab removed) tasks are excluded from the reconcile
 *      listing and replaced by a compact aggregate count;
 *   2. terse (default) vs full verbosity, persisted at state/.verbose.
 *
 * FM_HOME is read once at module load (see _shared/paths.ts), so it is pointed at
 * a throwaway temp home BEFORE the store/summary modules are imported. Task
 * records are then written per test; every builder re-reads disk on each call.
 *
 * Run: deno test tests/
 */

import * as fs from "node:fs";
import * as path from "node:path";

const HOME = await Deno.makeTempDir({ prefix: "fm-test-" });
Deno.env.set("FM_HOME", HOME);

// Dynamic imports so paths.ts sees the FM_HOME set above.
const { buildReconcileSummary, formatWake } = await import("../.pi/extensions/_shared/summary.ts");
const { isVerbose, setVerbose, toggleVerbose } = await import("../.pi/extensions/_shared/store.ts");
const { verbosePath } = await import("../.pi/extensions/_shared/paths.ts");

// ── fixtures ───────────────────────────────────────────────────────────────

type Seed = {
	project: string;
	id: string;
	shape?: "ship" | "scout";
	status: string;
	doneMarker?: string;
	outcomeSummary?: string;
};

function write(rel: string, content: string): void {
	const p = path.join(HOME, rel);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	fs.writeFileSync(p, content);
}

function seed(s: Seed): void {
	const shape = s.shape ?? "ship";
	write(
		`data/projects/${s.project}/tasks/${s.id}/record.json`,
		JSON.stringify({
			id: s.id,
			project: s.project,
			shape,
			model: "test/model",
			sessionId: `fm-${s.project}-${s.id}`,
			briefPath: path.join(HOME, "brief.md"),
			statusPath: path.join(HOME, "state", s.project, `${s.id}.status`),
			herdr: {},
			status: s.status,
			createdAt: "2026-01-01T00:00:00.000Z",
			...(s.outcomeSummary ? { outcome: { summary: s.outcomeSummary, capturedFrom: "test", capturedAt: "2026-01-01T00:00:00.000Z" } } : {}),
		}),
	);
	if (s.doneMarker !== undefined) {
		write(`state/${s.project}/${s.id}.status`, `2026-01-01T00:00:00.000Z done: ${s.doneMarker}\n`);
	}
}

write(
	"data/projects.toml",
	[
		'active = "alpha"',
		"",
		"[projects.alpha]",
		'kind = "local-project"',
		'path = "/tmp/alpha"',
		"",
		"[projects.beta]",
		'kind = "local-project"',
		'path = "/tmp/beta"',
		"",
	].join("\n"),
);

// alpha/task-11: cleaned (but has a done marker — cleaned must still win).
seed({ project: "alpha", id: "task-11", status: "cleaned", doneMarker: "cleaned up long ago" });
// alpha/task-12: done + not cleaned → must stay visible.
seed({ project: "alpha", id: "task-12", status: "done", doneMarker: "shipped the widget" });
// alpha/task-13: still running → must stay visible.
seed({ project: "alpha", id: "task-13", status: "dispatched" });
// beta/task-21: blocked → must stay visible with its reason.
seed({ project: "beta", id: "task-21", shape: "scout", status: "blocked", outcomeSummary: "needs a decision" });

// ── tests ──────────────────────────────────────────────────────────────────

Deno.test("full reconcile: cleaned tasks are not listed, aggregate count is shown", () => {
	setVerbose(true);
	const { text, activeTasks, cleanedTasks, shownTasks, totalTasks } = buildReconcileSummary();

	// visible state survives
	if (!text.includes("task-12 [ship] done")) throw new Error(`done task missing:\n${text}`);
	if (!text.includes("task-13 [ship] dispatched")) throw new Error(`running task missing:\n${text}`);
	if (!text.includes("task-21 [scout] blocked")) throw new Error(`blocked task missing:\n${text}`);

	// cleaned task is gone from the listing (both its line and its summary text)
	if (text.includes("task-11")) throw new Error(`cleaned task still listed:\n${text}`);
	if (text.includes("cleaned up long ago")) throw new Error(`cleaned outcome leaked:\n${text}`);

	// compact aggregate instead
	if (!text.includes("1 cleaned task(s) hidden")) throw new Error(`missing cleaned aggregate:\n${text}`);

	// counts
	const counts = { activeTasks, cleanedTasks, shownTasks, totalTasks };
	if (activeTasks !== 2) throw new Error(`activeTasks=${activeTasks} (expected 2)`);
	if (cleanedTasks !== 1) throw new Error(`cleanedTasks=${cleanedTasks} (expected 1)`);
	if (shownTasks !== 3) throw new Error(`shownTasks=${shownTasks} (expected 3)`);
	if (totalTasks !== 4) throw new Error(`totalTasks=${totalTasks} (expected 4)`);
});

Deno.test("terse reconcile (default): at most 3 lines, essential state + hint", () => {
	setVerbose(false);
	const { text } = buildReconcileSummary();
	const lines = text.split("\n");

	if (lines.length > 3) throw new Error(`terse reconcile has ${lines.length} lines:\n${text}`);
	if (!text.includes("⏳ alpha/task-13")) throw new Error(`running id missing:\n${text}`);
	if (!text.includes("⚠ beta/task-21")) throw new Error(`blocked id missing:\n${text}`);
	if (!text.includes("1/4 cleaned hidden")) throw new Error(`cleaned aggregate missing:\n${text}`);
	if (!text.includes("/fm-verbose")) throw new Error(`hint missing:\n${text}`);
	// detail belongs to full mode only
	if (text.includes("shipped the widget")) throw new Error(`terse leaked detail:\n${text}`);
});

Deno.test("full wake: retains per-event summaries and the still-running sweep", () => {
	setVerbose(true);
	const text = formatWake(
		[
			{ kind: "done", project: "alpha", id: "task-12", summary: "shipped the widget", at: "2026-01-01T00:00:00.000Z" },
			{ kind: "blocked", project: "beta", id: "task-21", summary: "needs a decision", at: "2026-01-01T00:00:00.000Z" },
		],
		["- ⏳ gamma/task-31 still running"],
	);
	if (!text.includes("- ✓ alpha/task-12 finished — shipped the widget")) throw new Error(`done line missing:\n${text}`);
	if (!text.includes("- ⚠ beta/task-21 is BLOCKED — needs a decision")) throw new Error(`blocked line missing:\n${text}`);
	if (!text.includes("Still in flight (from disk):")) throw new Error(`sweep missing:\n${text}`);
	if (!text.includes("gamma/task-31")) throw new Error(`sweep entry missing:\n${text}`);
});

Deno.test("terse wake (default): at most 3 lines, ids + counts + hint", () => {
	setVerbose(false);
	const text = formatWake(
		[
			{ kind: "done", project: "alpha", id: "task-12", summary: "shipped the widget", at: "2026-01-01T00:00:00.000Z" },
			{ kind: "blocked", project: "beta", id: "task-21", summary: "needs a decision", at: "2026-01-01T00:00:00.000Z" },
		],
		["- ⏳ gamma/task-31 still running"],
	);
	const lines = text.split("\n");
	if (lines.length > 3) throw new Error(`terse wake has ${lines.length} lines:\n${text}`);
	if (!text.includes("1 done, 1 blocked")) throw new Error(`counts missing:\n${text}`);
	if (!text.includes("✓ alpha/task-12")) throw new Error(`done id missing:\n${text}`);
	if (!text.includes("⚠ beta/task-21")) throw new Error(`blocked id missing:\n${text}`);
	if (!text.includes("1 still in flight")) throw new Error(`in-flight count missing:\n${text}`);
	if (!text.includes("/fm-verbose")) throw new Error(`hint missing:\n${text}`);
	if (text.includes("shipped the widget")) throw new Error(`terse leaked detail:\n${text}`);
});

Deno.test("terse wake truncates long event lists (stays 3 lines)", () => {
	setVerbose(false);
	const events = Array.from({ length: 9 }, (_, i) => ({
		kind: "done" as const,
		project: "alpha",
		id: `task-4${i}`,
		summary: `summary ${i}`,
		at: "2026-01-01T00:00:00.000Z",
	}));
	const text = formatWake(events);
	if (text.split("\n").length > 3) throw new Error(`lines > 3:\n${text}`);
	if (!text.includes("+3 more")) throw new Error(`truncation marker missing:\n${text}`);
});

Deno.test("toggle persists in state/.verbose and is re-read from disk", () => {
	setVerbose(false);
	if (isVerbose()) throw new Error("expected terse after setVerbose(false)");
	if (fs.readFileSync(verbosePath(), "utf-8").trim() !== "off") throw new Error("expected state/.verbose = off");

	const on = toggleVerbose();
	if (!on || !isVerbose()) throw new Error("toggle did not turn verbose on");
	if (fs.readFileSync(verbosePath(), "utf-8").trim() !== "on") throw new Error("expected state/.verbose = on");

	const off = toggleVerbose();
	if (off || isVerbose()) throw new Error("second toggle did not return to terse");
	if (fs.readFileSync(verbosePath(), "utf-8").trim() !== "off") throw new Error("expected state/.verbose = off");
});

Deno.test("terse headers keep the self-trigger prefixes completion-watch sniffs", () => {
	// completion-watch treats an injected prompt starting with these strings as its
	// own trigger; changing the headers would silently break wake de-duplication.
	setVerbose(false);
	const reconcile = buildReconcileSummary().text;
	const wake = formatWake([]);
	if (!reconcile.startsWith("# firstmate reconcile")) throw new Error(`reconcile header: ${reconcile}`);
	if (!wake.startsWith("# firstmate: crewmate updates")) throw new Error(`wake header: ${wake}`);
});
