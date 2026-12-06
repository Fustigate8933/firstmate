/**
 * Pure rendering for the role label in the editor's top border (no Pi runtime
 * imports beyond pi-tui's width helpers, so it is unit-testable).
 *
 * The label replaces the plain `─` rule with a centered `─…Label…─` rule:
 *   coordinator: ────Firstmate⛵────
 *   crewmate:    ────Crewmate🛶────
 *
 * Widths are terminal cells (pi-tui `visibleWidth`), so the emoji count as two.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { FmRole } from "../_shared/role.ts";

export const PRIMARY_LABEL = "Firstmate⛵";
export const WORKER_LABEL = "Crewmate🛶";

export function labelFor(role: FmRole): string {
	return role === "worker" ? WORKER_LABEL : PRIMARY_LABEL;
}

const RULE = "─";
// CSI sequences only (SGR colors and the like). Enough for the editor's own border lines.
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Build a `width`-cell rule with `label` centered in it. The label keeps at least
 * one rule cell on each side; a label wider than that is truncated to fit, and a
 * terminal too narrow for any label gets a plain rule.
 */
export function labeledRule(label: string, width: number, paint: (text: string) => string): string {
	if (width <= 0) return "";
	const maxLabel = width - 2;
	if (maxLabel < 1) return paint(RULE.repeat(width));
	const text = visibleWidth(label) > maxLabel ? truncateToWidth(label, maxLabel, "") : label;
	const fill = width - visibleWidth(text);
	const left = Math.floor(fill / 2);
	return paint(RULE.repeat(left)) + paint(text) + paint(RULE.repeat(fill - left));
}

/** True when a rendered line is only the editor's plain top rule (no scroll indicator). */
export function isPlainRule(line: string): boolean {
	return /^─+$/.test(line.replace(ANSI_CSI, ""));
}

/**
 * Replace the editor's top border line with the labeled rule. Any other first
 * line (for example the `─── ↑ N more` scroll indicator the editor draws when
 * scrolled) is returned unchanged, so existing editor output is preserved.
 */
export function withTopBorderLabel(
	lines: string[],
	label: string,
	width: number,
	paint: (text: string) => string,
): string[] {
	const first = lines[0];
	if (first === undefined || width <= 0 || !isPlainRule(first)) return lines;
	const out = [...lines];
	out[0] = labeledRule(label, width, paint);
	return out;
}
