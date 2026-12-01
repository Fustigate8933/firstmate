/**
 * Reconcile summary builder — the per-project "here's where everything stands"
 * text (ARCHITECTURE.md §10). Pure function over disk state, so both the
 * session_start injection and the /reconcile command produce identical output.
 *
 * Disk is ground truth: this reads records + status markers, never the agent's
 * (possibly compacted) memory.
 */

import { doneSummary, isAfk, isVerbose, readAllTasks, readRegistry } from "./store.ts";
import type { Registry, TaskRecord, WakeEvent } from "./types.ts";

/** Human label for a task's effective status, preferring the durable done: marker. */
function effectiveStatus(rec: TaskRecord): string {
	// The done: marker is authoritative over the recorded status (§6).
	const done = doneSummary(rec.project, rec.id);
	if (done !== undefined) return "done";
	return rec.status;
}

function statusIcon(status: string): string {
	switch (status) {
		case "done":
			return "✓";
		case "blocked":
			return "⚠";
		case "dispatched":
			return "⏳";
		case "failed":
			return "✗";
		case "cleaned":
			return "·";
		default:
			return "?";
	}
}

/** One line per task under its project. */
function taskLine(rec: TaskRecord): string {
	const status = effectiveStatus(rec);
	const marker = doneSummary(rec.project, rec.id);
	const summary = marker ?? rec.outcome?.summary ?? "";
	const bits = [`${statusIcon(status)} ${rec.id}`, `[${rec.shape}]`, status];
	if (rec.model) bits.push(`model=${rec.model}`);
	if (rec.branch) bits.push(`branch=${rec.branch}`);
	if (summary) bits.push(`— ${summary}`);
	return "    " + bits.join(" ");
}

export interface ReconcileSummary {
	text: string;
	activeTasks: number; // dispatched or blocked (not done/failed/cleaned)
	totalTasks: number; // every record on disk, including hidden cleaned ones
	shownTasks: number; // records actually listed in `text`
	cleanedTasks: number; // cleaned records, omitted from the listing (aggregate only)
}

/**
 * Concise per-task lines for every NON-TERMINAL task (still dispatched/working,
 * or left blocked), read from disk (ground truth). Terminal tasks — done (incl.
 * a durable done: marker), failed, or cleaned — are omitted. Used by
 * completion-watch to surface still-running/still-blocked tasks even when no new
 * terminal transition happened since the last user message.
 */
export function buildRunningSweep(): string[] {
	const lines: string[] = [];
	for (const rec of readAllTasks()) {
		const status = effectiveStatus(rec);
		if (status === "dispatched") {
			lines.push(`- \u23f3 ${rec.project}/${rec.id} still running`);
		} else if (status === "blocked") {
			const reason = rec.outcome?.summary ?? "";
			lines.push(`- \u26a0 ${rec.project}/${rec.id} still BLOCKED${reason ? ` — ${reason}` : ""}`);
		}
	}
	return lines;
}

/** Build the full reconcile summary from disk. */
export function buildReconcileSummary(): ReconcileSummary {
	const reg = readRegistry();
	const all = readAllTasks();
	const afk = isAfk();

	// Cleaned tasks (worktree/tab removed on the user's word) are NEVER listed:
	// repeating every removed task in every reconcile is pure noise. Their durable
	// record + outcome snapshot stay on disk (ground truth) — only the DISPLAY omits
	// them, replaced by a compact aggregate count.
	const cleaned = all.filter((t) => t.status === "cleaned");
	const tasks = all.filter((t) => t.status !== "cleaned");

	// Terse (default) → at most 3 lines. Full detail only when /fm-verbose is on.
	if (!isVerbose()) return buildTerseReconcile(reg, tasks, afk, cleaned.length, all.length);

	const cleanedByProject = new Map<string, number>();
	for (const t of cleaned) cleanedByProject.set(t.project, (cleanedByProject.get(t.project) ?? 0) + 1);

	const lines: string[] = [];
	lines.push("# firstmate reconcile (from disk — ground truth)");
	const projectNames = Object.keys(reg.projects);
	lines.push(
		`Registry: ${projectNames.length} project(s)${reg.active ? `, active=${reg.active}` : ", no active project set"}. ` +
			`AFK: ${afk ? "ON" : "off"}.`,
	);

	let activeTasks = 0;

	if (projectNames.length === 0) {
		lines.push("");
		lines.push("No projects registered yet. Register one with:");
		lines.push('  "register <path> as <name>"');
	}

	// Group the VISIBLE tasks by project; include registered projects even with none.
	const byProject = new Map<string, TaskRecord[]>();
	for (const name of projectNames) byProject.set(name, []);
	for (const t of tasks) {
		if (!byProject.has(t.project)) byProject.set(t.project, []); // task for an unregistered/removed project
		byProject.get(t.project)!.push(t);
	}

	for (const [project, recs] of byProject) {
		const entry = reg.projects[project];
		const pathNote = entry ? entry.path : "(not in registry)";
		const hidden = cleanedByProject.get(project) ?? 0;
		lines.push("");
		lines.push(`## ${project} ${project === reg.active ? "(active)" : ""} — ${pathNote}`);
		if (recs.length === 0) {
			lines.push(hidden > 0 ? `    (no pending tasks — ${hidden} cleaned hidden)` : "    (no tasks)");
			continue;
		}
		// sort by numeric task id
		recs.sort((a, b) => {
			const na = Number(/\d+/.exec(a.id)?.[0] ?? 0);
			const nb = Number(/\d+/.exec(b.id)?.[0] ?? 0);
			return na - nb;
		});
		for (const rec of recs) {
			const status = effectiveStatus(rec);
			if (status === "dispatched" || status === "blocked") activeTasks++;
			lines.push(taskLine(rec));
		}
		if (hidden > 0) lines.push(`    (${hidden} cleaned hidden)`);
	}

	const cleanedNote = cleaned.length > 0 ? ` ${cleaned.length} cleaned task(s) hidden (records kept on disk).` : "";
	lines.push("");
	lines.push(
		`Summary: ${tasks.length} task(s) shown, ${activeTasks} still active (⏳/⚠).${cleanedNote} ` +
			`Report this state to the user concisely; do not re-derive it from memory.`,
	);

	return { text: lines.join("\n"), activeTasks, totalTasks: all.length, shownTasks: tasks.length, cleanedTasks: cleaned.length };
}

/**
 * Terse reconcile view — the default. Hard-capped at three lines: the reader gets
 * the current state (projects/AFK, running/blocked ids, pending-done count, how
 * many records are hidden) and a one-line hint that detail is available.
 */
function buildTerseReconcile(
	reg: Registry,
	tasks: TaskRecord[],
	afk: boolean,
	cleanedCount: number,
	totalCount: number,
): ReconcileSummary {
	const projectNames = Object.keys(reg.projects);
	const inFlight = tasks.filter((t) => {
		const s = effectiveStatus(t);
		return s === "dispatched" || s === "blocked";
	});
	const donePending = tasks.filter((t) => effectiveStatus(t) === "done").length;

	// EXACTLY three lines (a test asserts the cap).
	const head =
		`# firstmate reconcile (terse) — ${projectNames.length} project(s)` +
		(reg.active ? `, active=${reg.active}` : ", no active project") +
		`, AFK: ${afk ? "ON" : "off"}`;
	const work = inFlight.length
		? inFlight.map((t) => `${effectiveStatus(t) === "blocked" ? "⚠" : "⏳"} ${t.project}/${t.id}`).join(", ")
		: "none";
	const state =
		`Work: ${work} · done (not cleaned): ${donePending}` +
		(cleanedCount > 0 ? ` · ${cleanedCount}/${totalCount} cleaned hidden` : "");
	const hint = "Terse mode — run /fm-verbose for the full reconcile dump.";

	return {
		text: [head, state, hint].join("\n"),
		activeTasks: inFlight.length,
		totalTasks: totalCount,
		shownTasks: tasks.length,
		cleanedTasks: cleanedCount,
	};
}

// ──────────────────────────────────────────────────────────────────────────
// Wake summary ("firstmate: crewmate updates") — injected at turn start
// ──────────────────────────────────────────────────────────────────────────

/**
 * Render wake events + a non-terminal status sweep into an injected summary.
 * `events` are terminal transitions (done/blocked/edited) observed since the
 * last report; `running` are concise per-task lines for tasks that are still
 * working or still blocked (disk is ground truth).
 *
 * Terse (default) → at most 3 lines. Full detail only when /fm-verbose is on.
 */
export function formatWake(events: WakeEvent[], running: string[] = []): string {
	if (!isVerbose()) return formatTerseWake(events, running);

	const lines: string[] = [];
	lines.push("# firstmate: crewmate updates");
	for (const ev of events) {
		if (ev.kind === "done") {
			lines.push(`- ✓ ${ev.project}/${ev.id} finished — ${ev.summary ?? ""}`);
		} else if (ev.kind === "blocked") {
			lines.push(`- ⚠ ${ev.project}/${ev.id} is BLOCKED — ${ev.summary ?? "needs your input"}`);
		} else {
			lines.push(`- ✎ ${ev.project}/${ev.id} was edited (${ev.summary ?? ""})`);
		}
	}
	if (running.length > 0) {
		// Don't repeat a task that already has a fresh transition line above.
		const reported = new Set(events.map((e) => `${e.project}/${e.id}`));
		const sweep = running.filter((l) => ![...reported].some((k) => l.includes(` ${k} `)));
		if (sweep.length > 0) {
			if (events.length > 0) lines.push("");
			lines.push("Still in flight (from disk):");
			lines.push(...sweep);
		}
	}
	lines.push("");
	lines.push("Report these to the user. For finished tasks, the outcome snapshot is in the task record.");
	return lines.join("\n");
}

/**
 * Terse wake view — the default. Hard-capped at three lines: a one-line count,
 * one line of finished/blocked ids plus the still-in-flight count, and the hint.
 * Long event lists are truncated with a "+N more" marker (use /fm-verbose for
 * the individual summaries).
 */
function formatTerseWake(events: WakeEvent[], running: string[]): string {
	const MAX_IDS = 6;
	const done = events.filter((e) => e.kind === "done").length;
	const blocked = events.filter((e) => e.kind === "blocked").length;

	const head = `# firstmate: crewmate updates (terse) — ${done} done, ${blocked} blocked this turn`;
	const icon = (k: WakeEvent["kind"]) => (k === "done" ? "✓" : k === "blocked" ? "⚠" : "✎");
	const ids = events.map((ev) => `${icon(ev.kind)} ${ev.project}/${ev.id}`);
	const parts: string[] = [];
	if (ids.length > 0) {
		parts.push(ids.slice(0, MAX_IDS).join(", "));
		if (ids.length > MAX_IDS) parts.push(`+${ids.length - MAX_IDS} more`);
	}
	// A task with a fresh transition line already carries its state; count the rest.
	const reported = new Set(events.map((e) => `${e.project}/${e.id}`));
	const stillInFlight = running.filter((l) => ![...reported].some((k) => l.includes(` ${k} `))).length;
	if (stillInFlight > 0) parts.push(`${stillInFlight} still in flight`);
	const state = parts.length > 0 ? parts.join(" · ") : "no crewmate changes this turn";
	const hint = "Terse mode — run /fm-verbose for full summaries.";

	return [head, state, hint].join("\n");
}
