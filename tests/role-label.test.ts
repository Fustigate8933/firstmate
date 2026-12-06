/**
 * role-label tests: the editor top-border label (pure rendering + hook wiring).
 *
 * Run like the other tests (see role-gate.test.ts header for the import map):
 *   deno test --config /tmp/fm-deno.json --allow-all --no-check tests/role-label.test.ts
 */

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { visibleWidth } from "@earendil-works/pi-tui";

const label = await import("../.pi/extensions/role-label/label.ts");
const roleLabel = (await import("../.pi/extensions/role-label/index.ts")).default;
const { ROLE_ENV } = await import("../.pi/extensions/_shared/role.ts");

const plain = (s: string) => s;
const cells = (s: string) => visibleWidth(s);

Deno.test("labels: coordinator and crewmate strings", () => {
	assertEquals(label.labelFor("primary"), "Firstmate⛵");
	assertEquals(label.labelFor("worker"), "Crewmate🛶");
});

Deno.test("labeledRule: exact width, centered, label as spec'd", () => {
	const rule = label.labeledRule(label.PRIMARY_LABEL, 30, plain);
	assertEquals(cells(rule), 30);
	assertEquals(rule, "─".repeat(9) + "Firstmate⛵" + "─".repeat(10));
	const worker = label.labeledRule(label.WORKER_LABEL, 30, plain);
	assertEquals(cells(worker), 30);
	assertEquals(worker, "─".repeat(10) + "Crewmate🛶" + "─".repeat(10));
});

Deno.test("labeledRule: emoji counted as two terminal cells, every width", () => {
	for (let w = 1; w <= 120; w++) {
		for (const l of [label.PRIMARY_LABEL, label.WORKER_LABEL]) {
			const rule = label.labeledRule(l, w, plain);
			assertEquals(cells(rule), w, `width ${w} label ${l}`);
		}
	}
});

Deno.test("labeledRule: keeps at least one rule cell each side; centers odd remainder left", () => {
	// width 13 holds the 11-cell label with 1 rule cell on each side (fill 2).
	assertEquals(label.labeledRule(label.PRIMARY_LABEL, 13, plain), "─Firstmate⛵─");
	// odd fill: width 14, fill 3 -> left 1, right 2
	assertEquals(label.labeledRule(label.PRIMARY_LABEL, 14, plain), "─Firstmate⛵──");
});

Deno.test("labeledRule: narrow terminals truncate the label, never overflow", () => {
	// width 5: max label 3 cells -> "Fir" (ASCII truncation at cell boundary)
	const r5 = label.labeledRule(label.PRIMARY_LABEL, 5, plain);
	assertEquals(cells(r5), 5);
	assert(r5.startsWith("─") && r5.endsWith("─"));
	// width 3: max label 1 cell
	const r3 = label.labeledRule(label.WORKER_LABEL, 3, plain);
	assertEquals(cells(r3), 3);
	// emoji at the cut: never split a wide char mid-cell
	for (let w = 1; w <= 15; w++) {
		assertEquals(cells(label.labeledRule(label.WORKER_LABEL, w, plain)), w, `width ${w}`);
	}
});

Deno.test("labeledRule: too narrow for any label -> plain rule; zero width -> empty", () => {
	assertEquals(label.labeledRule(label.PRIMARY_LABEL, 2, plain), "──");
	assertEquals(label.labeledRule(label.PRIMARY_LABEL, 1, plain), "─");
	assertEquals(label.labeledRule(label.PRIMARY_LABEL, 0, plain), "");
});

Deno.test("labeledRule: paint wraps the rule and the label", () => {
	const seen: string[] = [];
	const paint = (t: string) => {
		seen.push(t);
		return `[${t}]`;
	};
	const out = label.labeledRule(label.PRIMARY_LABEL, 20, paint);
	assertEquals(seen.length, 3);
	assertStringIncludes(out, "[Firstmate⛵]");
});

Deno.test("withTopBorderLabel: replaces the plain top rule only", () => {
	const lines = ["─".repeat(20), "> hello", "─".repeat(20)];
	const out = label.withTopBorderLabel(lines, label.PRIMARY_LABEL, 20, plain);
	assertEquals(out[0], "─".repeat(4) + "Firstmate⛵" + "─".repeat(5));
	assertEquals(out.slice(1), lines.slice(1), "body and bottom border untouched");
	assertEquals(lines[0], "─".repeat(20), "input array not mutated");
});

Deno.test("withTopBorderLabel: leaves the scroll-indicator top line unchanged", () => {
	const indicator = "─── ↑ 3 more " + "─".repeat(8);
	const lines = [indicator, "row"];
	assertEquals(label.withTopBorderLabel(lines, label.PRIMARY_LABEL, 20, plain), lines);
});

Deno.test("withTopBorderLabel: ANSI-colored plain rule is still recognized", () => {
	const colored = "\x1b[38;5;240m" + "─".repeat(20) + "\x1b[0m";
	const out = label.withTopBorderLabel([colored], label.WORKER_LABEL, 20, plain);
	assertEquals(cells(out[0]), 20);
	assertStringIncludes(out[0], "Crewmate🛶");
});

Deno.test("withTopBorderLabel: empty input and zero width are no-ops", () => {
	assertEquals(label.withTopBorderLabel([], label.PRIMARY_LABEL, 20, plain), []);
	const lines = ["─".repeat(5)];
	assertEquals(label.withTopBorderLabel(lines, label.PRIMARY_LABEL, 0, plain), lines);
});

// ── hook wiring ──────────────────────────────────────────────────────────────

type Factory = (tui: unknown, theme: unknown, kb: unknown) => any;

function fakeEditorApi(opts: { mode?: string; initialFactory?: Factory } = {}) {
	const handlers = new Map<string, Array<(e: any, c: any) => unknown>>();
	let current: Factory | undefined = opts.initialFactory;
	const ctx = {
		mode: opts.mode ?? "tui",
		ui: {
			theme: {},
			getEditorComponent: () => current,
			setEditorComponent(f: Factory | undefined) {
				current = f;
			},
		},
	};
	const pi = {
		on(event: string, h: (e: any, c: any) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(h);
			handlers.set(event, list);
		},
	};
	return {
		pi,
		ctx,
		fire: async () => {
			for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
		},
		factory: () => current,
	};
}

/** A minimal editor-shaped object: render returns rows, borderColor is identity. */
function stubEditor(rows: string[]) {
	return {
		borderColor: (s: string) => s,
		render: (_w: number) => [...rows],
	};
}

Deno.test("hook: primary session installs a wrapper that labels the top rule", async () => {
	Deno.env.delete(ROLE_ENV);
	const api = fakeEditorApi({
		initialFactory: () => stubEditor(["─".repeat(30), "body", "─".repeat(30)]),
	});
	roleLabel(api.pi as any);
	await api.fire();
	const editor = api.factory()!({}, {}, {});
	const out = editor.render(30);
	assertEquals(out[0], "─".repeat(9) + "Firstmate⛵" + "─".repeat(10));
	assertEquals(out.slice(1), ["body", "─".repeat(30)]);
});

Deno.test("hook: worker role (FM_ROLE) gets the Crewmate label", async () => {
	Deno.env.set(ROLE_ENV, "worker");
	try {
		const api = fakeEditorApi({ initialFactory: () => stubEditor(["─".repeat(30)]) });
		roleLabel(api.pi as any);
		await api.fire();
		const out = api.factory()!({}, {}, {}).render(30);
		assertStringIncludes(out[0], "Crewmate🛶");
	} finally {
		Deno.env.delete(ROLE_ENV);
	}
});

Deno.test("hook: non-TUI sessions are left alone", async () => {
	Deno.env.delete(ROLE_ENV);
	const base = () => stubEditor(["─".repeat(10)]);
	const api = fakeEditorApi({ mode: "print", initialFactory: base });
	roleLabel(api.pi as any);
	await api.fire();
	assertEquals(api.factory(), base, "no factory replaced outside TUI");
});

Deno.test("hook: repeated session_start does not stack wrappers", async () => {
	Deno.env.delete(ROLE_ENV);
	const base = () => stubEditor(["─".repeat(30)]);
	const api = fakeEditorApi({ initialFactory: base });
	roleLabel(api.pi as any);
	await api.fire();
	await api.fire();
	await api.fire();
	const out = api.factory()!({}, {}, {}).render(30);
	assertEquals(out[0], "─".repeat(9) + "Firstmate⛵" + "─".repeat(10));
	// Still exactly one label: the stacked wrappers would relabel an already-labeled line.
	assertEquals(out[0].split("Firstmate").length, 2);
});

Deno.test("hook: wraps a previously installed custom editor (composition)", async () => {
	Deno.env.delete(ROLE_ENV);
	let inner = 0;
	const prior: Factory = () => {
		inner++;
		return stubEditor(["─".repeat(30), "x"]);
	};
	const api = fakeEditorApi({ initialFactory: prior });
	roleLabel(api.pi as any);
	await api.fire();
	const out = api.factory()!({}, {}, {}).render(30);
	assertEquals(inner, 1, "prior factory is invoked to build the editor");
	assertStringIncludes(out[0], "Firstmate⛵");
	assertEquals(out[1], "x");
});
