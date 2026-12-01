/**
 * verbosity — reconcile/crewmate-update detail toggle.
 *
 * `/fm-verbose` flips the persisted flag at state/.verbose, which the reconcile
 * and wake summary builders re-read on every render (see _shared/summary.ts):
 *
 *   OFF (default): terse — each injected reconcile + wake summary is capped at
 *                  three lines (current state + ids + a hint).
 *   ON:            full detail — every visible task line and every wake event
 *                  with its outcome summary, as before.
 *
 * Persistence mirrors /afk exactly (a state/ dot-file read at render time), so the
 * choice survives turns, reloads, and restarts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isVerbose, setVerbose, toggleVerbose } from "../_shared/store.ts";

export default function verbosity(pi: ExtensionAPI) {
	pi.registerCommand("fm-verbose", {
		description: "Toggle verbose reconcile + crewmate-update output (terse vs full detail)",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();

			// Allow explicit /fm-verbose on | off, else toggle.
			let next: boolean;
			if (arg === "on") {
				next = true;
				setVerbose(true);
			} else if (arg === "off") {
				next = false;
				setVerbose(false);
			} else {
				next = toggleVerbose();
			}

			if (ctx.hasUI) {
				ctx.ui.setStatus("firstmate-verbose", next ? "verbose: ON" : "verbose: terse");
				ctx.ui.notify(
					next
						? "Verbose ON — reconcile and crewmate updates render in full detail."
						: "Terse mode — reconcile and crewmate updates are capped at 3 lines. Run /fm-verbose to restore detail.",
					"info",
				);
			}
		},
		getArgumentCompletions: (prefix) => {
			const opts = ["on", "off"].filter((o) => o.startsWith(prefix.toLowerCase()));
			return opts.length > 0 ? opts.map((o) => ({ value: o, label: o })) : null;
		},
	});

	// Surface the persisted mode in the status bar on every session start.
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus("firstmate-verbose", isVerbose() ? "verbose: ON" : "verbose: terse");
	});
}
