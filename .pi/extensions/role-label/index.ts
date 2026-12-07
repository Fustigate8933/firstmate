/**
 * role-label — shows the firstmate role in the editor's top border.
 *
 *   coordinator (primary): ────Firstmate⛵────
 *   dispatched crewmate:   ────Crewmate🛶────
 *
 * Role comes from the existing role gate (`resolveRole` in _shared/role.ts: the
 * FM_ROLE env var, then the --fm-role launch flag, else primary). It is only
 * loaded where firstmate's `.pi/extensions` load, so unrelated Pi sessions are
 * unaffected.
 *
 * Composition: pi-modes and pi-double-esc (npm packages) also install editors.
 * Packages load before project `.pi/extensions`, so this hook runs after them.
 * It wraps whatever factory is current (double-esc's, pi-modes', or the default
 * CustomEditor) and patches only that editor's render output. Input handling,
 * keybindings, and the rest of the editor are unchanged. Only the top rule line
 * is replaced, and only when it is the plain rule. The editor's scroll indicator
 * line is left as is.
 */

import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveRole } from "../_shared/role.ts";
import { labelFor, withTopBorderLabel } from "./label.ts";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;

/** Marks the factory this hook installs, so a repeated session_start does not stack a second wrapper. */
const ROLE_LABEL_FACTORY = Symbol.for("firstmate.role-label.factory");
type MarkedFactory = EditorFactory & { [ROLE_LABEL_FACTORY]?: { original?: EditorFactory } };

export default function roleLabel(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		// Terminal UI only. Print, JSON, and RPC sessions have no editor border.
		if (ctx.mode !== "tui") return;

		const label = labelFor(resolveRole(pi));

		// On a repeated session_start, reuse the editor factory that was there before
		// this hook, not our own previous wrapper.
		const prior = ctx.ui.getEditorComponent() as MarkedFactory | undefined;
		const original = prior?.[ROLE_LABEL_FACTORY] ? prior[ROLE_LABEL_FACTORY].original : prior;

		const factory: MarkedFactory = (tui, theme, keybindings) => {
			const editor = original ? original(tui, theme, keybindings) : new CustomEditor(tui, theme, keybindings);
			const render = editor.render.bind(editor);
			const paint = (text: string): string => (editor.borderColor ?? theme.borderColor)(text);
			editor.render = (width: number): string[] => withTopBorderLabel(render(width), label, width, paint);
			return editor;
		};
		factory[ROLE_LABEL_FACTORY] = { original };
		ctx.ui.setEditorComponent(factory);
	});
}
