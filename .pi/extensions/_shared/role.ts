/**
 * Runtime role gate (ARCHITECTURE §5, §18, §19).
 *
 * firstmate runs the same project extensions in two very different sessions:
 *
 *   primary — the first mate the user talks to: reconciles the fleet, watches
 *             crewmates, drains the wake queue, dispatches, manages the registry.
 *   worker  — a crewmate spawned by dispatch: it must do ONLY its brief and must
 *             never coordinate (no reconcile injection, no wake consumption, no
 *             dispatch/registry/AFK mutation).
 *
 * Why a gate at all (proven, not theoretical): crewmates are launched with
 * cwd = a worktree under the firstmate repo (or the project dir for scouts), so
 * they inherit firstmate's `.pi/extensions` wholesale. Ungated, a worker session
 * re-injects the full reconcile summary on start (measured: a 23,368-char blob
 * re-billed 62x ≈ 347k tokens / 6.8% of one crewmate session) and can install
 * agent-waits + consume the shared wake queue, stealing the primary's completions.
 *
 * Role detection is EXPLICIT — never inferred from cwd, session id, or prompts
 * (a worktree is indistinguishable from any other checkout). Sources, in order:
 *
 *   1. `FM_ROLE` env var  — set by spawn.ts via `herdr tab create --env` (scout).
 *      It is part of the launched process environment, so it is already readable
 *      while extension factories run.
 *   2. `--fm-role <value>` extension CLI flag — set by spawn.ts in the pi launch
 *      args for both shapes (`buildPiArgs`). This is the only launcher-verified
 *      channel for ship: `herdr worktree create` and `herdr agent start` expose no
 *      env passthrough (verified against herdr 0.9.1 --help), while `pi` collects
 *      unknown long flags and applies them to registered extension flags after
 *      extension load (pi dist/cli/args.js → core/agent-session-services.js).
 *   3. Otherwise → PRIMARY. Fail safe: an operator running a bare `pi` in the
 *      firstmate repo keeps the old, fully-capable behavior; a worker never
 *      silently becomes the coordinator by omission.
 *
 * IMPORTANT: read the role from handlers (`session_start` and later), NOT from an
 * extension factory. pi applies CLI flag values AFTER extension factories run, so
 * `getFlag()` in a factory returns the default; only the env source is reliable
 * that early. `resolveRole()` therefore resolves lazily and caches per session.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type FmRole = "primary" | "worker";

/** Env var consulted first (set by `herdr tab create --env`). */
export const ROLE_ENV = "FM_ROLE";
/** Extension CLI flag (`--fm-role worker`) carried in the pi launch args. */
export const ROLE_FLAG = "fm-role";

const FLAG_DESCRIPTION = "firstmate runtime role: primary (default) or worker";

/** Normalize a raw role token; anything unrecognized yields undefined. */
export function parseRole(raw: unknown): FmRole | undefined {
	if (typeof raw !== "string") return undefined;
	switch (raw.trim().toLowerCase()) {
		case "worker":
		case "crewmate":
			return "worker";
		case "primary":
		case "coordinator":
			return "primary";
		default:
			return undefined;
	}
}

/**
 * Role as known at extension-load time: env only. A `--fm-role` flag value is not
 * applied yet when factories run, so it must never be read here (it would resolve
 * to the default and, worse, could be cached). Used only where a decision must be
 * made before any handler runs; prefer `resolveRole(pi)` everywhere else.
 */
export function roleFromEnv(
	env: Record<string, string | undefined> = process.env,
): FmRole | undefined {
	return parseRole(env?.[ROLE_ENV]);
}

/** Per-session role cache (keyed by the ExtensionAPI instance, one per process). */
const cache = new WeakMap<object, FmRole>();

/** Register the `--fm-role` flag on this extension (idempotent per extension). */
function ensureFlag(pi: ExtensionAPI): void {
	if (typeof pi.registerFlag !== "function") return;
	try {
		pi.registerFlag(ROLE_FLAG, { description: FLAG_DESCRIPTION, type: "string", default: "" });
	} catch {
		// Already registered by this extension — harmless, value survives.
	}
}

/**
 * Resolve this session's role (cached). Call from handlers only.
 * env > --fm-role flag > primary.
 */
export function resolveRole(pi: ExtensionAPI): FmRole {
	const cached = cache.get(pi as unknown as object);
	if (cached) return cached;

	ensureFlag(pi);

	let role = roleFromEnv();
	if (!role) {
		let flagValue: unknown;
		try {
			flagValue = typeof pi.getFlag === "function" ? pi.getFlag(ROLE_FLAG) : undefined;
		} catch {
			flagValue = undefined;
		}
		role = parseRole(flagValue);
	}
	const resolved: FmRole = role ?? "primary";
	cache.set(pi as unknown as object, resolved);
	return resolved;
}

/** True when this session is a crewmate worker (coordinator behavior is off). */
export function isWorker(pi: ExtensionAPI): boolean {
	return resolveRole(pi) === "worker";
}

