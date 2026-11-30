/**
 * role — the single registrar for the `--fm-role` launch flag (ARCHITECTURE §18).
 *
 * firstmate needs every spawned crewmate to KNOW it is a worker before any
 * handler runs, and to say so through a channel pi allows. `herdr worktree create`
 * / `herdr agent start` have no env passthrough, so spawn puts `--fm-role worker`
 * in the pi launch args instead. pi treats unknown long flags as extension flags
 * and rejects them unless an extension declares them — and only ONE extension may
 * declare a given name (a second registration fails extension load). This
 * extension exists solely to declare it.
 *
 * No behavior lives here: the value is read process-wide from argv by
 * `_shared/role.ts` (`roleFromArgv`), because `pi.getFlag()` is scoped to the
 * registering extension.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRoleFlag } from "../_shared/role.ts";

export default function role(pi: ExtensionAPI) {
	registerRoleFlag(pi);
}
