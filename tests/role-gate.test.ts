/**
 * Runtime role gate tests (ARCHITECTURE §18).
 *
 * Covers the proven defect: crewmates inherit firstmate's extensions, so an
 * ungated worker session re-injected the fleet reconcile summary and could
 * install completion watchers / drain the shared wake queue.
 *
 * Also covers the primary-only `/fm-clean` command (dry run, selection,
 * confirmation, eligibility) because its whole safety story is the role gate plus
 * the shared cleanup module.
 *
 * Harness: a fake ExtensionAPI (records handlers/commands/tools/flags + exec and
 * sendMessage calls) and a fake ExtensionContext. FM_HOME points at a throwaway
 * temp dir so no real firstmate state is read or written. Worker identity is
 * simulated by temporarily rewriting process.argv (the launch-flag channel).
 *
 * NOTE: this repo has no committed deno config (per project policy), so run with
 * a throwaway import map that resolves the pi SDK, e.g.:
 *   deno test --config /tmp/fm-deno.json --allow-all --no-check tests/
 * (`--no-check` is needed only because of two PRE-EXISTING type errors in
 * dispatch/index.ts liveModels(ctx.scopedModels), untouched by this change.)
 */

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";

// FM_HOME is read once at module-import time by _shared/paths.ts → set it before
// importing any extension module (hence the dynamic imports below).
const TMP_HOME = await Deno.makeTempDir({ prefix: "fm-role-test-" });
Deno.env.set("FM_HOME", TMP_HOME);
Deno.env.delete("FM_ROLE");

const { parseRole, resolveRole, isWorker, roleFromEnv, roleFromArgv, ROLE_ENV, ROLE_FLAG } = await import(
	"../.pi/extensions/_shared/role.ts"
);
const roleExtension = (await import("../.pi/extensions/role/index.ts")).default;
const reconcileExtension = (await import("../.pi/extensions/reconcile/index.ts")).default;
const completionWatchExtension = (await import("../.pi/extensions/completion-watch/index.ts")).default;
const dispatchExtension = (await import("../.pi/extensions/dispatch/index.ts")).default;
const afkExtension = (await import("../.pi/extensions/afk/index.ts")).default;
const store = await import("../.pi/extensions/_shared/store.ts");
const paths = await import("../.pi/extensions/_shared/paths.ts");

type Handler = (event: any, ctx: any) => Promise<unknown>;

interface FakePi {
	handlers: Map<string, Handler[]>;
	commands: Map<string, { handler: (args: string, ctx: any) => Promise<void> }>;
	tools: Map<string, { execute: (...a: any[]) => Promise<any> }>;
	flagDefaults: Map<string, unknown>;
	registeredFlags: Set<string>;
	sentMessages: Array<{ customType?: string; content?: string }>;
	execCalls: Array<{ command: string; args: string[] }>;
	notifications: string[];
	statuses: Record<string, string>;
	on(event: string, handler: Handler): void;
	registerCommand(name: string, opts: { handler: (args: string, ctx: any) => Promise<void> }): void;
	registerTool(tool: { name: string; execute: (...a: any[]) => Promise<any> }): void;
	registerFlag(name: string, opts: { default?: unknown }): void;
	getFlag(name: string): unknown;
	sendMessage(message: { customType?: string; content?: string }): void;
	exec(command: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }>;
}

/** Fresh fake ExtensionAPI per test (the role cache is keyed by instance). */
function fakePi(opts: { execStdout?: string } = {}): FakePi {
	const pi: FakePi = {
		handlers: new Map(),
		commands: new Map(),
		tools: new Map(),
		flagDefaults: new Map(),
		registeredFlags: new Set(),
		sentMessages: [],
		execCalls: [],
		notifications: [],
		statuses: {},
		on(event, handler) {
			const list = pi.handlers.get(event) ?? [];
			list.push(handler);
			pi.handlers.set(event, list);
		},
		registerCommand(name, definition) {
			pi.commands.set(name, definition);
		},
		registerTool(tool) {
			pi.tools.set(tool.name, tool);
		},
		registerFlag(name, definition) {
			pi.registeredFlags.add(name);
			if (definition?.default !== undefined) pi.flagDefaults.set(name, definition.default);
		},
		getFlag(name) {
			return pi.registeredFlags.has(name) ? pi.flagDefaults.get(name) : undefined;
		},
		sendMessage(message) {
			pi.sentMessages.push(message);
		},
		async exec(command, args) {
			pi.execCalls.push({ command, args });
			// Non-JSON output makes the herdr helpers throw → the agent-wait loop
			// exits immediately, so a test cannot hang on a fire-and-forget wait.
			return { stdout: opts.execStdout ?? "not-json", stderr: "", code: 1 };
		},
	};
	return pi;
}

function fakeCtx(pi: FakePi, hasUI = false, confirm?: (title: string, message: string) => Promise<boolean>) {
	return {
		hasUI,
		ui: {
			...(confirm ? { confirm } : {}),
			notify(message: string) {
				pi.notifications.push(message);
			},
			setStatus(key: string, text: string) {
				pi.statuses[key] = text;
			},
		},
	};
}

/** Fire every handler registered for an event, returning the results. */
async function fire(pi: FakePi, event: string, payload: unknown = {}, ctx = fakeCtx(pi)): Promise<unknown[]> {
	const results: unknown[] = [];
	for (const handler of pi.handlers.get(event) ?? []) results.push(await handler(payload, ctx));
	return results;
}

/** Extension factories receive the real ExtensionAPI type; the fake is structural. */
const asApi = (pi: FakePi) => pi as unknown as Parameters<typeof reconcileExtension>[0];

/** Simulate the pi launch command line for the duration of `fn`. */
function withArgv<T>(extraArgs: string[], fn: () => T): T {
	const saved = process.argv;
	process.argv = ["pi", ...extraArgs];
	try {
		return fn();
	} finally {
		process.argv = saved;
	}
}

async function withArgvAsync(extraArgs: string[], fn: () => Promise<void>): Promise<void> {
	const saved = process.argv;
	process.argv = ["pi", ...extraArgs];
	try {
		await fn();
	} finally {
		process.argv = saved;
	}
}

function resetEnv(): void {
	Deno.env.delete(ROLE_ENV);
}

/** Create one in-flight (dispatched) task record in the throwaway home. */
function seedInFlightTask(id: string): void {
	store.writeTaskRecord({
		id,
		project: "demo",
		shape: "scout",
		model: "fake/model",
		sessionId: `fm-demo-${id}`,
		briefPath: paths.briefPath("demo", id),
		statusPath: paths.statusPath("demo", id),
		herdr: { tabId: "w1:t1", paneId: "w1:p1", agentName: `fm-demo-${id}` },
		status: "dispatched",
		createdAt: new Date().toISOString(),
	});
}

const statOk = (p: string) => Deno.stat(p).then(() => true, () => false);

// ── role token parsing + sources ──────────────────────────────────────────

Deno.test("parseRole: recognized tokens only", () => {
	assertEquals(parseRole("worker"), "worker");
	assertEquals(parseRole("  Worker "), "worker");
	assertEquals(parseRole("crewmate"), "worker");
	assertEquals(parseRole("primary"), "primary");
	assertEquals(parseRole("coordinator"), "primary");
	assertEquals(parseRole(""), undefined);
	assertEquals(parseRole("maverick"), undefined);
	assertEquals(parseRole(undefined), undefined);
	assertEquals(parseRole(true), undefined);
});

Deno.test("roleFromArgv: reads --fm-role (both forms), last occurrence wins", () => {
	assertEquals(roleFromArgv(["pi", "--fm-role", "worker"]), "worker");
	assertEquals(roleFromArgv(["pi", `--${ROLE_FLAG}=worker`]), "worker");
	assertEquals(roleFromArgv(["pi", "--model", "x", "--fm-role", "primary"]), "primary");
	assertEquals(roleFromArgv(["pi", "--fm-role", "primary", "--fm-role", "worker"]), "worker");
	assertEquals(roleFromArgv(["pi", "--fm-role"]), undefined, "no value -> unknown, not worker");
	assertEquals(roleFromArgv(["pi", "--fm-role", "maverick"]), undefined);
	assertEquals(roleFromArgv(["pi", "--model", "x"]), undefined);
});

Deno.test("roleFromEnv: reads FM_ROLE", () => {
	resetEnv();
	assertEquals(roleFromEnv(), undefined);
	Deno.env.set(ROLE_ENV, "worker");
	try {
		assertEquals(roleFromEnv(), "worker");
	} finally {
		resetEnv();
	}
});

Deno.test("resolveRole: unknown or missing signal falls back to PRIMARY (fail safe)", () => {
	resetEnv();
	// Deno test's own argv carries no role flag.
	assertEquals(resolveRole(asApi(fakePi())), "primary");
	withArgv(["--fm-role", "maverick"], () => {
		assertEquals(resolveRole(asApi(fakePi())), "primary");
	});
});

Deno.test("resolveRole: --fm-role worker marks a worker (ship launch channel)", () => {
	resetEnv();
	withArgv(["--fm-role", "worker"], () => {
		const pi = fakePi();
		assertEquals(resolveRole(asApi(pi)), "worker");
		assertEquals(isWorker(asApi(pi)), true);
	});
});

Deno.test("resolveRole: FM_ROLE env wins over the launch flag", () => {
	resetEnv();
	Deno.env.set(ROLE_ENV, "worker");
	try {
		withArgv(["--fm-role", "primary"], () => {
			assertEquals(resolveRole(asApi(fakePi())), "worker");
		});
	} finally {
		resetEnv();
	}
});

Deno.test("role extension: registers the --fm-role flag (exactly one registrar)", () => {
	const pi = fakePi();
	roleExtension(asApi(pi));
	assert(pi.registeredFlags.has(ROLE_FLAG), "pi rejects --fm-role unless an extension declares it");
});

// ── reconcile gating ──────────────────────────────────────────────────────

Deno.test("reconcile: WORKER injects nothing and /reconcile refuses", async () => {
	resetEnv();
	await withArgvAsync(["--fm-role", "worker"], async () => {
		const pi = fakePi();
		reconcileExtension(asApi(pi));

		await fire(pi, "session_start", { reason: "startup" });
		assertEquals(
			await fire(pi, "before_agent_start", { prompt: "hi" }),
			[undefined],
			"worker must not inject the reconcile summary",
		);
		assertEquals(pi.sentMessages.length, 0);
		assertEquals(pi.statuses["firstmate"], undefined, "worker sets no reconcile status");

		await pi.commands.get("reconcile")!.handler("", fakeCtx(pi, true));
		assertEquals(pi.sentMessages.length, 0, "/reconcile must not inject in a worker");
		assertEquals(pi.notifications.length, 1);
		assertStringIncludes(pi.notifications[0], "coordinator-only");
	});
});

Deno.test("reconcile: PRIMARY injects the summary once per session_start", async () => {
	resetEnv();
	const pi = fakePi();
	reconcileExtension(asApi(pi));

	await fire(pi, "session_start", { reason: "startup" });
	const first = (await fire(pi, "before_agent_start", { prompt: "hi" }))[0] as {
		message: { customType: string; content: string };
	};
	assertEquals(first.message.customType, "firstmate-reconcile");
	assert(first.message.content.length > 0);

	// One-shot: the next turn boundary does not re-inject.
	assertEquals(await fire(pi, "before_agent_start", { prompt: "again" }), [undefined]);

	// /reconcile still works on demand.
	await pi.commands.get("reconcile")!.handler("", fakeCtx(pi, true));
	assertEquals(pi.sentMessages.length, 1);
	assertEquals(pi.sentMessages[0].customType, "firstmate-reconcile");
});

// ── completion-watch gating ───────────────────────────────────────────────

Deno.test("completion-watch: WORKER installs no watchers, runs no agent-wait, injects nothing", async () => {
	resetEnv();
	const taskId = "task-1";
	seedInFlightTask(taskId);
	await withArgvAsync(["--fm-role", "worker"], async () => {
		const pi = fakePi();
		completionWatchExtension(asApi(pi));

		await fire(pi, "session_start", { reason: "startup" });
		await new Promise((r) => setTimeout(r, 20)); // let any fire-and-forget loop run

		assertEquals(pi.execCalls.length, 0, "worker must not start agent-wait");
		assertEquals(
			await statOk(paths.statusPath("demo", taskId)),
			false,
			"worker must not create/touch status files (no fs.watch install)",
		);
		assertEquals(await fire(pi, "before_agent_start", { prompt: "work" }), [undefined]);
		assertEquals(pi.sentMessages.length, 0, "worker must not inject a wake summary");
	});
});

Deno.test("completion-watch: PRIMARY watches in-flight tasks", async () => {
	resetEnv();
	const taskId = "task-2";
	seedInFlightTask(taskId);
	const pi = fakePi();
	completionWatchExtension(asApi(pi));

	await fire(pi, "session_start", { reason: "startup" });
	await new Promise((r) => setTimeout(r, 20));

	assert(pi.execCalls.length > 0, "primary starts agent-wait for the in-flight task");
	assertEquals(pi.execCalls[0].command, "herdr");
	assertEquals(pi.execCalls[0].args.slice(0, 2), ["agent", "wait"]);
	assert(await statOk(paths.statusPath("demo", taskId)), "primary installs the durable status-file watcher");

	await fire(pi, "session_shutdown", {});
});

Deno.test("completion-watch: PRIMARY still drains an enqueued wake event", async () => {
	resetEnv();
	const pi = fakePi();
	completionWatchExtension(asApi(pi));

	store.enqueueWake({ kind: "done", project: "demo", id: "task-9", summary: "all good", at: new Date().toISOString() });
	const [result] = (await fire(pi, "before_agent_start", { prompt: "hello" })) as Array<{ message: { content: string } }>;
	assert(result, "primary must inject the queued event");
	assertStringIncludes(result.message.content, "task-9");
	assertEquals(store.peekWake().length, 0, "a genuine user turn consumes the queue");
});

// ── dispatch / registry / afk gating ──────────────────────────────────────

Deno.test("dispatch: WORKER cannot dispatch, update, register, set active, list, or clean up", async () => {
	resetEnv();
	await withArgvAsync(["--fm-role", "worker"], async () => {
		const pi = fakePi();
		dispatchExtension(asApi(pi));

		const run = (name: string) => pi.tools.get(name)!.execute("id", {}, undefined, undefined, fakeCtx(pi));

		const dispatchOut = await run("fm_dispatch");
		assertStringIncludes(dispatchOut.content[0].text, "coordinator-only");
		assertEquals(pi.execCalls.length, 0, "no herdr worktree/tab is created in a worker");

		for (const name of ["fm_update_task", "fm_register_project", "fm_set_active", "fm_list_projects", "fm_cleanup_task"]) {
			assertStringIncludes((await run(name)).content[0].text, "coordinator-only", `${name} must be refused`);
		}

		await pi.commands.get("gpt")!.handler("fix something", fakeCtx(pi, true));
		assertStringIncludes(pi.notifications.join("\n"), "coordinator-only");
		assertEquals(pi.execCalls.length, 0);
	});
});

Deno.test("dispatch: PRIMARY behavior unchanged (registry tool works, no refusal)", async () => {
	resetEnv();
	const pi = fakePi();
	dispatchExtension(asApi(pi));

	const listed = await pi.tools.get("fm_list_projects")!.execute("id", {});
	assert(!listed.content[0].text.includes("coordinator-only"));
	assertStringIncludes(listed.content[0].text, "No projects registered");
});

Deno.test("afk: WORKER cannot flip the global away-mode flag, PRIMARY can", async () => {
	resetEnv();
	store.setAfk(false);

	const worker = fakePi();
	afkExtension(asApi(worker));
	await withArgvAsync(["--fm-role", "worker"], async () => {
		await worker.commands.get("afk")!.handler("on", fakeCtx(worker, true));
	});
	assertEquals(store.isAfk(), false, "worker /afk must not persist the flag");
	assertStringIncludes(worker.notifications.join("\n"), "coordinator-only");

	const primary = fakePi();
	afkExtension(asApi(primary));
	await primary.commands.get("afk")!.handler("on", fakeCtx(primary, true));
	assertEquals(store.isAfk(), true, "primary /afk still toggles away mode");
	store.setAfk(false);
});

// ── /fm-clean (primary-only cleanup command) ──────────────────────────────

const cleanExtension = (await import("../.pi/extensions/clean/index.ts")).default;
const cleanup = await import("../.pi/extensions/_shared/cleanup.ts");

/** Seed a task record in the throwaway home (cleanup fixtures). */
function seedCleanTask(opts: {
	project: string;
	id: string;
	status: "done" | "blocked" | "dispatched" | "failed" | "cleaned";
	shape?: "ship" | "scout";
	workspaceId?: string;
	tabId?: string;
	branch?: string;
}): void {
	const shape = opts.shape ?? "ship";
	const tabId = opts.tabId ?? (opts.workspaceId ? `${opts.workspaceId}:t1` : undefined);
	store.writeTaskRecord({
		id: opts.id,
		project: opts.project,
		shape,
		model: "fake/model",
		sessionId: `fm-${opts.project}-${opts.id}`,
		briefPath: paths.briefPath(opts.project, opts.id),
		statusPath: paths.statusPath(opts.project, opts.id),
		worktree: shape === "ship" ? `/tmp/wt-${opts.project}-${opts.id}` : undefined,
		branch: opts.branch,
		base: "HEAD",
		herdr: { workspaceId: opts.workspaceId, tabId, paneId: undefined, agentName: `fm-${opts.project}-${opts.id}` },
		status: opts.status,
		createdAt: new Date().toISOString(),
	});
}

/** A pi whose `herdr` execs succeed (valid success JSON) and record their calls. */
const herdrPi = (): FakePi => fakePi({ execStdout: '{"result":{}}' });

/** Run a /fm-clean command line against a fresh context. */
async function runClean(
	pi: FakePi,
	args: string,
	opts: { hasUI?: boolean; confirm?: (title: string, message: string) => Promise<boolean> } = {},
): Promise<void> {
	await pi.commands.get("fm-clean")!.handler(args, fakeCtx(pi, opts.hasUI ?? false, opts.confirm));
}

/** The last /fm-clean report sent to the session. */
const lastReport = (pi: FakePi): string => pi.sentMessages[pi.sentMessages.length - 1]?.content ?? "";

Deno.test("fm-clean: registered for PRIMARY only (a worker never gets the command)", async () => {
	resetEnv();
	await withArgvAsync(["--fm-role", "worker"], async () => {
		const worker = fakePi();
		cleanExtension(asApi(worker));
		assertEquals(worker.commands.has("fm-clean"), false, "/fm-clean must not exist in a worker session");
	});

	const primary = fakePi();
	cleanExtension(asApi(primary));
	assert(primary.commands.has("fm-clean"), "primary registers /fm-clean");
});

Deno.test("fm-clean: no arguments is a DRY RUN — lists eligibility, removes nothing", async () => {
	resetEnv();
	seedCleanTask({ project: "dry", id: "task-1", status: "done", workspaceId: "w9", branch: "fm/dry/task-1" });
	seedCleanTask({ project: "dry", id: "task-2", status: "dispatched", workspaceId: "w10" });

	const pi = herdrPi();
	cleanExtension(asApi(pi));
	await runClean(pi, "");

	assertEquals(pi.execCalls.length, 0, "a dry run touches no Herdr object");
	const text = lastReport(pi);
	assertStringIncludes(text, "dry run");
	assertStringIncludes(text, "dry/task-1 [ship] done — worktree w9 + tab w9:t1");
	assertStringIncludes(text, "dry/task-2");
	assertStringIncludes(text, "running");
	assertEquals(store.readTaskRecord("dry", "task-1")!.status, "done", "the record is untouched");
	assertEquals(store.readTaskRecord("dry", "task-2")!.status, "dispatched");
});

Deno.test("fm-clean: one selector cleans exactly that task", async () => {
	resetEnv();
	seedCleanTask({ project: "one", id: "task-1", status: "done", workspaceId: "w21" });
	seedCleanTask({ project: "one", id: "task-2", status: "done", workspaceId: "w22" });

	const pi = herdrPi();
	cleanExtension(asApi(pi));
	await runClean(pi, "one/task-1 --yes");

	assertEquals(store.readTaskRecord("one", "task-1")!.status, "cleaned");
	assertEquals(store.readTaskRecord("one", "task-2")!.status, "done", "unselected tasks stay untouched");
	assertEquals(pi.execCalls.length, 1);
	assertEquals(pi.execCalls[0].command, "herdr");
	assertEquals(pi.execCalls[0].args, ["worktree", "remove", "--workspace", "w21", "--force", "--trust-repository"]);
	assertStringIncludes(lastReport(pi), "removed 1 task(s)");
	assert(store.readTaskRecord("one", "task-1") !== undefined, "the record file survives (display-only cleanup)");
});

Deno.test("fm-clean: --all cleans eligible tasks and never a running one", async () => {
	resetEnv();
	seedCleanTask({ project: "allship", id: "task-1", status: "done", workspaceId: "w31" });
	seedCleanTask({ project: "allblocked", id: "task-1", status: "blocked", shape: "scout", tabId: "w32:t1" });
	seedCleanTask({ project: "allrun", id: "task-1", status: "dispatched", workspaceId: "w33" });

	const pi = herdrPi();
	cleanExtension(asApi(pi));
	await runClean(pi, "--all --yes");

	assertEquals(store.readTaskRecord("allship", "task-1")!.status, "cleaned");
	assertEquals(store.readTaskRecord("allblocked", "task-1")!.status, "cleaned");
	assertEquals(store.readTaskRecord("allrun", "task-1")!.status, "dispatched", "a live crewmate is never cleaned");

	const touched = pi.execCalls.map((c) => c.args.join(" "));
	assert(touched.some((a) => a.includes("remove --workspace w31")), "ship worktree removed");
	assert(touched.some((a) => a === "tab close w32:t1"), "scout tab closed");
	assert(!touched.some((a) => a.includes("w33")), "the running task's worktree is left alone");
	assertStringIncludes(lastReport(pi), "allrun/task-1");
	assertStringIncludes(lastReport(pi), "running");
});

Deno.test("fm-clean: an id present in two projects is refused, not guessed", async () => {
	resetEnv();
	seedCleanTask({ project: "proja", id: "task-77", status: "done", workspaceId: "w41" });
	seedCleanTask({ project: "projb", id: "task-77", status: "done", workspaceId: "w42" });

	const pi = herdrPi();
	cleanExtension(asApi(pi));
	await runClean(pi, "task-77 --yes");

	assertEquals(pi.execCalls.length, 0, "nothing is removed on an ambiguous id");
	assertEquals(store.readTaskRecord("proja", "task-77")!.status, "done");
	assertEquals(store.readTaskRecord("projb", "task-77")!.status, "done");
	const text = lastReport(pi);
	assertStringIncludes(text, "more than one project");
	assertStringIncludes(text, "proja/task-77");
	assertStringIncludes(text, "projb/task-77");
});

Deno.test("fm-clean: destructive runs need a confirm or --yes (declined / no UI remove nothing)", async () => {
	resetEnv();
	seedCleanTask({ project: "confirm", id: "task-1", status: "done", workspaceId: "w51" });

	const declined = herdrPi();
	cleanExtension(asApi(declined));
	let asked = 0;
	await runClean(declined, "confirm/task-1", {
		hasUI: true,
		confirm: async () => {
			asked++;
			return false;
		},
	});
	assertEquals(asked, 1, "the confirm dialog is used when UI is available");
	assertEquals(declined.execCalls.length, 0);
	assertEquals(store.readTaskRecord("confirm", "task-1")!.status, "done");
	assertStringIncludes(lastReport(declined), "cancelled");

	const confirmed = herdrPi();
	cleanExtension(asApi(confirmed));
	await runClean(confirmed, "confirm/task-1", { hasUI: true, confirm: async () => true });
	assertEquals(store.readTaskRecord("confirm", "task-1")!.status, "cleaned", "an accepted confirm proceeds");

	seedCleanTask({ project: "confirm", id: "task-2", status: "done", workspaceId: "w52" });
	const noUi = herdrPi();
	cleanExtension(asApi(noUi));
	await runClean(noUi, "confirm/task-2", { hasUI: false });
	assertEquals(noUi.execCalls.length, 0, "no UI and no --yes means no deletion");
	assertEquals(store.readTaskRecord("confirm", "task-2")!.status, "done");
	assertStringIncludes(lastReport(noUi), "--yes");
});

Deno.test("cleanup: the durable done: marker makes a task cleanable even if the record lags", () => {
	resetEnv();
	seedCleanTask({ project: "marker", id: "task-1", status: "dispatched", workspaceId: "w61" });
	seedCleanTask({ project: "marker", id: "task-2", status: "dispatched", workspaceId: "w62" });
	store.appendStatus("marker", "task-2", "done: finished the brief");

	const byId = new Map(cleanup.cleanCandidates().filter((c) => c.rec.project === "marker").map((c) => [c.rec.id, c]));
	assertEquals(byId.get("task-2")!.status, "done", "the done: marker is authoritative (§6)");
	assertEquals(byId.get("task-2")!.skipReason, undefined);
	assertEquals(byId.get("task-1")!.status, "dispatched");
	assert(byId.get("task-1")!.skipReason !== undefined, "a dispatched task is never cleanable");
});

// ── spawn wiring + isolation ──────────────────────────────────────────────

Deno.test("spawn: ids stay stable per task handle", async () => {
	const spawn = await import("../.pi/extensions/_shared/spawn.ts");
	assertEquals(spawn.sessionIdFor("firstmate", "task-66"), "fm-firstmate-task-66");
	assertEquals(spawn.agentNameFor("firstmate", "task-66"), "fm-firstmate-task-66");
});

Deno.test("spawn: --fm-role is carried only when the checkout has the role extension", async () => {
	const spawn = await import("../.pi/extensions/_shared/spawn.ts");

	// This worktree carries .pi/extensions/role/index.ts (the registrar).
	assertEquals(spawn.supportsRoleGate(new URL("..", import.meta.url).pathname), true);

	// A project without firstmate's extensions must NOT get the flag: pi hard-fails
	// with "Unknown option: --fm-role" when nothing declares it.
	const bare = await Deno.makeTempDir({ prefix: "fm-bare-project-" });
	assertEquals(spawn.supportsRoleGate(bare), false);

	const model = { provider: "deepseek", id: "deepseek-v4-flash" };
	const withRole = spawn.buildPiArgs("fm-demo-task-1", undefined, model, undefined, "worker");
	assertEquals(withRole.slice(-2), [`--${ROLE_FLAG}`, "worker"]);
	const withoutRole = spawn.buildPiArgs("fm-demo-task-1", undefined, model, undefined, "");
	assert(!withoutRole.includes(`--${ROLE_FLAG}`));
});

Deno.test("isolation: tests never touch the real firstmate home", () => {
	resetEnv();
	assertEquals(paths.FM_HOME, TMP_HOME);
});
