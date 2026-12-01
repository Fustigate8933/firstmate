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
 * agent-waits + drain the shared wake queue, racing the primary for completions.
 *
 * Role detection is EXPLICIT — never inferred from cwd, session id, or prompts
 * (a worktree is indistinguishable from any other checkout). Sources, in order:
 *
 *   1. `FM_ROLE` env var — set by spawn.ts via `herdr tab create --env` (scout).
 *   2. `--fm-role <value>` in the pi launch args — set by spawn.ts `buildPiArgs`
 *      for BOTH shapes. `herdr worktree create` and `herdr agent start` expose no
 *      env passthrough (verified against herdr 0.9.1 `--help`), so the pi command
 *      line is the only launcher-verified channel for ship. pi accepts the flag
 *      because ONE extension registers it (`extensions/role/index.ts`).
 *   3. Otherwise → PRIMARY. Fail safe: an operator running a bare `pi` in the
 *      firstmate repo keeps the fully-capable coordinator behavior.
 *
 * Two pi mechanics shaped this design (both verified in pi 0.79.10):
 *  - `pi.getFlag()` is scoped to the CALLING extension: it returns undefined
 *    unless that extension registered the flag, and a second extension that
 *    registers the same flag name makes extension loading FAIL ("Flag
 *    --fm-role conflicts with ..."). Hence exactly one registrar
 *    (`extensions/role`) and argv — not getFlag — as the read channel.
 *  - Extension flag VALUES are applied after extension factories run, so reading
 *    a flag during a factory yields the default. Role is therefore resolved
 *    lazily from handlers (`session_start` and later) and cached per session.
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
 * Register the `--fm-role` flag. Call this from EXACTLY ONE extension
 * (`extensions/role/index.ts`) — pi rejects duplicate flag registrations across
 * extensions, and `getFlag()` would not be readable elsewhere anyway.
 */
export function registerRoleFlag(pi: ExtensionAPI): void {
	if (typeof pi.registerFlag !== "function") return;
	pi.registerFlag(ROLE_FLAG, { description: FLAG_DESCRIPTION, type: "string", default: "" });
}

/** Role from the `FM_ROLE` env var (available at extension-load time). */
export function roleFromEnv(env: Record<string, string | undefined> = process.env): FmRole | undefined {
	return parseRole(env?.[ROLE_ENV]);
}

/**
 * Role from the pi command line: `--fm-role <value>` or `--fm-role=<value>`.
 * Last occurrence wins. This is process-global, so every extension instance can
 * read it regardless of which one registered the flag.
 */
export function roleFromArgv(argv: readonly string[] = process.argv): FmRole | undefined {
	const prefix = `--${ROLE_FLAG}=`;
	let found: FmRole | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith(prefix)) {
			found = parseRole(arg.slice(prefix.length)) ?? found;
		} else if (arg === `--${ROLE_FLAG}` && i + 1 < argv.length) {
			found = parseRole(argv[i + 1]) ?? found;
		}
	}
	return found;
}

/** Per-session role cache (one ExtensionAPI instance per pi process). */
const cache = new WeakMap<object, FmRole>();

/** Resolve this session's role (cached). Call from handlers only. */
export function resolveRole(pi: ExtensionAPI): FmRole {
	const cached = cache.get(pi as unknown as object);
	if (cached) return cached;
	const resolved: FmRole = roleFromEnv() ?? roleFromArgv() ?? "primary";
	cache.set(pi as unknown as object, resolved);
	return resolved;
}

/** True when this session is a crewmate worker (coordinator behavior is off). */
export function isWorker(pi: ExtensionAPI): boolean {
	return resolveRole(pi) === "worker";
}
