/**
 * Shared cleanup logic for finished tasks (ARCHITECTURE §5, §15, §19).
 *
 * Two callers need exactly the same destructive step — the `fm_cleanup_task` tool
 * (LLM-driven, on the user's word) and the primary-only `/fm-clean` command
 * (human-driven, with dry-run/selection/confirm). Both must remove the SAME
 * Herdr objects and record the SAME terminal state, so the mechanics live here
 * once. Neither caller reimplements worktree/tab removal.
 *
 * A cleanup is display-only forgetting: `performCleanup` marks the record
 * `cleaned` and the worktree/tab is gone, but the record file (with its outcome
 * snapshot) stays on disk — reconcile keeps showing the durable history.
 */

import { type HerdrRunner, tabClose, worktreeRemove } from "./herdr.ts";
import { effectiveStatus, readAllTasks, updateTaskRecord } from "./store.ts";
import type { TaskRecord } from "./types.ts";

/**
 * Statuses whose worktree/tab may be removed: finished work only.
 * `dispatched` is a live crewmate (never touch), and `failed`/`cleaned` have no
 * finished worktree worth removing (or were already removed).
 */
export const CLEANABLE_STATUSES: readonly string[] = ["done", "blocked"];

/**
 * Why a task with this effective status may NOT be cleaned, or undefined when it
 * is eligible. Pure function over a status string so both the command's dry run
 * and its destructive run agree.
 */
export function cleanSkipReason(status: string): string | undefined {
	if (status === "cleaned") return "already cleaned";
	if (status === "dispatched") return "running (a live crewmate is never cleaned)";
	if (!CLEANABLE_STATUSES.includes(status)) return `not terminal (status ${status}; only done/blocked are cleanable)`;
	return undefined;
}

/** One task on disk, with the status reconcile would show and its eligibility. */
export interface CleanCandidate {
	rec: TaskRecord;
	status: string; // effective status: durable done: marker wins over the record
	skipReason?: string; // set when NOT cleanable
}

/** What the record says about the Herdr objects a cleanup would remove. */
export function describeHandle(rec: TaskRecord): string {
	const workspace = rec.herdr.workspaceId;
	const tab = rec.herdr.tabId;
	if (rec.shape === "ship" && workspace) {
		return `worktree ${workspace}${tab ? ` + tab ${tab}` : ""}`;
	}
	if (tab) return `tab only ${tab}`;
	return "no herdr handle recorded";
}

/** Numeric task id ("task-12" → 12) for stable sorting. */
function taskNumber(id: string): number {
	return Number(/\d+/.exec(id)?.[0] ?? 0);
}

/**
 * Every task record on disk (all projects), with its effective status and skip
 * reason. Read-only: the dry run of `/fm-clean` is built entirely from this.
 */
export function cleanCandidates(): CleanCandidate[] {
	return readAllTasks()
		.map((rec) => {
			const status = effectiveStatus(rec);
			const skipReason = cleanSkipReason(status);
			return skipReason === undefined ? { rec, status } : { rec, status, skipReason };
		})
		.sort((a, b) => a.rec.project.localeCompare(b.rec.project) || taskNumber(a.rec.id) - taskNumber(b.rec.id));
}

/**
 * Remove a task's Herdr worktree (ship) or tab (scout), then mark the record
 * `cleaned`. The durable outcome snapshot is preserved. Never throws for a Herdr
 * failure: the note is collected and the record is still marked cleaned so the
 * cleanup is not retried forever (matching the pre-existing tool behavior).
 */
export async function performCleanup(run: HerdrRunner, rec: TaskRecord): Promise<string[]> {
	const notes: string[] = [];
	try {
		if (rec.shape === "ship" && rec.herdr.workspaceId) {
			await worktreeRemove(run, { workspace: rec.herdr.workspaceId, force: true, trustRepository: true });
			notes.push(`removed worktree workspace ${rec.herdr.workspaceId}`);
		} else if (rec.herdr.tabId) {
			await tabClose(run, rec.herdr.tabId);
			notes.push(`closed tab ${rec.herdr.tabId}`);
		} else {
			notes.push("no herdr handle recorded");
		}
	} catch (e) {
		notes.push(`cleanup warning: ${(e as Error).message}`);
	}
	updateTaskRecord(rec.project, rec.id, { status: "cleaned" });
	return notes;
}
