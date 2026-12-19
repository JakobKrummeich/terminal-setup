# Tests: one typed home for the pi API doubles, instead of 19 hand-rolled casts

**Date:** 2026-12-19
**Scope:** `pi/extensions/test/*.test.ts` (the 19 files listed under Fitness function), new `pi/extensions/test/pi-fakes.ts`, `pi/extensions/test/harness.ts` (default model only), and three optional chains in production: `pi/extensions/lib/child-create.ts:172`, `pi/extensions/lib/child-session.ts:265`, `pi/extensions/lib/child-reopen.ts:122`
**Status:** Proposed — needs a human decision, no code was changed

## Context

Evidence from the weekly review (`review-evidence-20261219-031726`, maintenance-agent commits
excluded unless stated):

| module | commits 90d | files | LOC | lines added 90d | cross share 180d |
|---|---|---|---|---|---|
| `pi/extensions/test` | **96** (highest) | 80 | **15,633** (largest) | **12,885** | 0.83 |
| `pi/extensions/lib` | 65 | 50 | 7,541 | 7,827 | 0.92 |
| `pi/extensions` | 50 | 13 | 2,038 | 1,609 | 0.80 |

- Top coupling pair: `pi/extensions/lib` ↔ `pi/extensions/test`, 75 co-changes, support 0.82.
  Next: `pi/extensions` ↔ `pi/extensions/test`, 69 co-changes, support 0.69.
- Last week's proposal (`2026-12-12-installer-step-failure-containment.md`, now
  `Adopted — implemented`) called the lib↔test pair "production code moving with its tests" and
  noted test-size growth as a secondary finding. This review looked at *what* those test
  commits change. A recurring part of it is not test logic. It is test doubles of **pi's
  extension API** (`ExtensionContext`, `ExtensionAPI`) that break when pi or our use of pi
  changes.
- Production churn since mid-October is low and stays inside feature families
  (`btw-*`, `context-cap-*`, `child-*`). The top file-level production pair since 2026-10-15 is
  `btw.ts`↔`lib/btw-child.ts` with 4 co-changes. The production boundaries are healthy and
  machine-checked by `tools/.dependency-cruiser.cjs`. The leak is on the test side of the pi
  boundary.

## Finding

**Nineteen of the 70 test files hand-roll their own copy of pi's extension API and cast it past
the typechecker.** pi is upgraded about every two to three weeks (`e6e4046` 1.0.1, `c284f0f`
1.2.0, `24f58ca` 1.6.0, `01f892c` 1.8.0; `PI_MIN_VERSION="1.8.0"` in `lib/install-common.sh`).
On each upgrade, and each time an extension starts using one more pi member, the change fans
out across these private copies. The typechecker cannot see them.

Measured at `9f1760e` (grep over `pi/extensions/test/*.ts`, `harness.ts` excluded):

- **14 files** cast a partial object to `ExtensionContext` (13 of them via `as unknown as`). Examples:
  `child-retry.test.ts` `scriptedCtx()` (`modelRegistry: { runtime, find: () => undefined,
  isUsingOAuth: () => false }`, `sessionManager: { getSessionId: () => "parent-sid" }`),
  `child-extensions.test.ts` `makeCtx()`, and `agent-runs`, `btw-child`, `child-contract`,
  `child-handoff-nav`, `child-reopen`, `child-result`, `child-timer`, `child-watch-overlay`,
  `context-cap-effects`, `context-cap-hard-jump`, `explore`, `subagent-wiring`.
  pi's real `ExtensionContext` (`dist/core/extensions/types.d.ts:239`) has about 20 members,
  plus a 28-member `ui`. Each fake supplies the 3 to 6 members its test happens to touch.
- **9 files** hand-roll an `ExtensionAPI` object (a `registerTool:` key, often
  `function stubPi()`): `context-cap-effects`, `context-cap-staged-boundary`, `kill-switch`,
  `timer-wake`, `tool-call-render`, `handoff`, `subagent-wiring`, `child-contract`, `explore`.
  Several also copy the same ESM default-export unwrap
  (`typeof defaultValue === "function" ? defaultValue : defaultValue.default`).
- **28 literal model ids in 15 files**. Of those, 13 are `getModel("anthropic", "claude-…")` catalog
  lookups in 10 test files, each separate from the default in `harness.ts`.
- With the overlaps removed, that is 19 files. Together they hold 5,685 LOC and had 73 commits (all authors) in 180 days.

**Commit evidence: the defect class has already fired.**

| commit | what broke | fan-out |
|---|---|---|
| `01f892c` (2026-12-04, pi 1.8.0) | pi dropped `claude-sonnet-4-5` from its catalog. "The suite failed **94 of 526** tests and check.sh failed its typecheck." | `harness.ts` + 12 test files edited only to change the model literal |
| `b5a2a2f` → `e69411d` (2026-12-08) | `context-cap-hard.ts` started calling `pi.appendUsage` (required since pi 1.8.0). Two hand-rolled `pi` stubs lacked it: 5 tests threw `pi.appendUsage is not a function`. "The pipeline approved that red test step as an exception." | `context-cap-effects.test.ts`, `context-cap-staged-boundary.test.ts`, each patched separately with the same comment line |
| `24f58ca` (pi 1.6.0) | `render()` now returns `readonly string[]` | one production file + 2 test files |

**Production code already bends to the fakes.** pi declares these members as required
(`types.d.ts:249` `sessionManager: ReadonlySessionManager`, `:264` `isProjectTrusted(): boolean`).
Our code optional-chains them anyway, and says why:

- `lib/child-session.ts:264-265`: "Optional chain: unit tests pass bare fake contexts."
  `const spawnerSid = ctx.sessionManager?.getSessionId();`
- `lib/child-reopen.ts:122`: the same `ctx.sessionManager?.getSessionId()`.
- `lib/child-create.ts:172`: `projectTrusted: ctx.isProjectTrusted?.() ?? false`. `7b628bf`
  explains: "A ctx without the method (bare test fakes) counts as untrusted." So a
  security-relevant default (whether a child may run a repo's `.pi/extensions` code) was
  chosen around a test fake rather than around pi's contract.

**Blast radius.** This is the gate (`run.sh`, `check.sh` typecheck) for every change in the
largest and busiest module, and it fails wholesale on every pi upgrade. Every new use of a pi
member (`appendUsage`, `isProjectTrusted`, the next one) has to be found and patched in an
unknown subset of private stubs. The failure shows up at runtime as `X is not a function`,
not at typecheck, because `as unknown as` disables the check that would name the gap. One
small fix cannot close this: each fix so far patched the stubs one test needed, and the next
pi member finds the next stub.

## Proposal

### Target state

A single module, `pi/extensions/test/pi-fakes.ts`, owns every test double of pi's extension
API. It exports three literal names, findable by grep:

```ts
/** The catalog model every test runs on. One place to change when pi's catalog moves (01f892c). */
export const TEST_MODEL = ["anthropic", "claude-opus-4-5"] as const;
export function testModel(): Model<any> { /* getModel(...TEST_MODEL), throws if missing */ }

/** A complete ExtensionContext: neutral defaults, every member present, overrides per test. */
export function fakeExtensionContext(overrides: Partial<ExtensionContext> = {}): ExtensionContext {
	const ui: ExtensionUIContext = { notify: () => {}, setStatus: () => {}, /* …all 28… */ };
	const ctx: ExtensionContext = {                // typed literal, NO cast
		ui, mode: "print", hasUI: false, cwd: process.cwd(),
		sessionManager: fakeSessionManager(), modelRegistry: fakeModelRegistry(),
		model: testModel(), scopedModels: [], isIdle: () => true,
		isProjectTrusted: () => false, signal: undefined, abort: () => {},
		/* …the rest… */
	};
	return { ...ctx, ...overrides };
}

/** A complete ExtensionAPI that records registrations; `calls` shows what an extension did. */
export function fakeExtensionAPI(): { pi: ExtensionAPI; handlers: Map<string, Function>;
	tools: Map<string, ToolDefinition>; calls: string[] } { /* … */ }

/** Loads an extension module and runs its factory against `pi` (the ESM default unwrap, once). */
export async function loadExtension(modulePath: string, pi: ExtensionAPI): Promise<void> { /* … */ }
```

The key property is that the doubles are **typed object literals without a cast**. When pi adds
a required member, `check.sh`'s typecheck fails in exactly one file, `pi-fakes.ts`, and names
the member. When an extension starts calling a pi member, every test already has it, as a
recorded no-op. Fire-and-forget members (`appendUsage`, `appendEntry`, `notify`, `setStatus`)
record into `calls`. Query members return neutral values. The one unavoidable local cast is
`on`, because pi declares it as an overload set: `on: recordHandler as ExtensionAPI["on"]`, with
a WHY comment.

`harness.ts` keeps running the real pi `AgentSession`. It only imports `TEST_MODEL` instead of
holding its own literal. The tests keep their scripted behavior. They pass it as
`fakeExtensionContext({ modelRegistry: { …scripted… } })` instead of building a partial object.

### Steps (each ≈ one daily-agent run, behavior-preserving, gates green after each)

1. **Add `pi-fakes.ts` with `TEST_MODEL`, `testModel()` and `fakeExtensionContext()`, plus
   `pi-fakes.test.ts`.** The test asserts that defaults are neutral (`isProjectTrusted()` is
   `false`, `sessionManager.getSessionId()` returns a string) and that an override replaces
   only its key. No callers yet. Also add the fitness test below, with all 19 current files in
   its `NOT_YET_MIGRATED` ratchet, so it is green on day one. `harness.ts` imports
   `TEST_MODEL`. About 150 lines of test code.
2. **Add `fakeExtensionAPI()` and `loadExtension()`** to `pi-fakes.ts`, with cases in
   `pi-fakes.test.ts` (registration recorded, `appendUsage` recorded, ESM default unwrapped).
   No callers yet.
3. **Migrate the `ExtensionAPI` stubs, about 3 files per run:** `context-cap-effects`,
   `context-cap-staged-boundary`, `kill-switch`, then `timer-wake`, `tool-call-render`,
   `handoff`. Each file swaps its private `pi = { … }` / `stubPi()` for `fakeExtensionAPI()`
   and drops its default-export unwrap for `loadExtension()`. Its assertions do not change.
   Each migrated file is removed from `NOT_YET_MIGRATED` (the ratchet test fails if it is not).
4. **Migrate the `ExtensionContext` casts, about 3 files per run** (4 to 5 runs):
   `child-retry`, `child-timer`, `child-result`, then `agent-runs`, `btw-child`,
   `child-watch-overlay`, then `child-extensions`, `child-handoff-nav`, `child-reopen`, then
   `child-contract`, `subagent-wiring`, `explore`, `context-cap-hard-jump`. Literal
   `getModel("…")` calls become `testModel()`. The second model in `explore`/`child-reopen`
   (`claude-haiku-4-5`) becomes a named `TEST_FAST_MODEL` in `pi-fakes.ts`.
5. **Remove the empty ratchet:** delete `NOT_YET_MIGRATED` from the fitness test. Its list is
   empty by then, so the rule applies to every file.
6. **Stop production code bending to fakes.** In `lib/child-session.ts:265` and
   `lib/child-reopen.ts:122`, `ctx.sessionManager?.getSessionId()` becomes
   `ctx.sessionManager.getSessionId()`. Drop the "unit tests pass bare fake contexts" comment.
   In `lib/child-create.ts:172`, `ctx.isProjectTrusted?.() ?? false` becomes
   `ctx.isProjectTrusted()`. This preserves behavior in production: pi's `ExtensionContext`
   always provides both members (required in `types.d.ts`, and `PI_MIN_VERSION` is 1.8.0).
   In tests, every context now comes from `fakeExtensionContext()`, which has both. Keep
   `7b628bf`'s test (`child-extensions.test.ts`, untrusted vs trusted marker extension) green,
   because it pins the security decision itself.

Total: about 9 to 10 daily runs. Every step is test-only except step 6, which is three lines.

## Fitness function

`pi/extensions/test/pi-fakes-boundary.test.ts`, picked up by `run.sh`'s existing
`./*.test.ts` glob. The typecheck half needs no new rule, because `pi-fakes.ts` is a typed
literal and `check.sh` already typechecks the test directory. The protected `tools/` lint
config is left untouched.

```ts
// pi API test doubles live in pi-fakes.ts only. WHY: hand-rolled, cast-past-the-typechecker
// copies broke on every pi upgrade (01f892c: 94/526 red; e69411d: missing appendUsage) and
// pushed fake-tolerant optional chains into production. See
// docs/architecture/reviews/2026-12-19-pi-test-doubles-boundary.md
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const OWNERS = new Set(["pi-fakes.ts", "harness.ts", "pi-fakes-boundary.test.ts"]);
const FORBIDDEN: Array<[string, RegExp]> = [
	["cast to a pi context/API type", /\bas\s+(unknown\s+as\s+)?Extension(Context|API)\b/],
	["hand-rolled ExtensionAPI (registerTool key)", /\bregisterTool\s*:/],
	["literal catalog model (use testModel())", /\bgetModel\(\s*"/],
];
// Ratchet: files not migrated yet. May only shrink; deleted when empty (step 5).
const NOT_YET_MIGRATED = new Set([
	"agent-runs.test.ts", "btw-child.test.ts", "child-contract.test.ts",
	"child-extensions.test.ts", "child-handoff-nav.test.ts", "child-reopen.test.ts",
	"child-result.test.ts", "child-retry.test.ts", "child-timer.test.ts",
	"child-watch-overlay.test.ts", "context-cap-effects.test.ts",
	"context-cap-hard-jump.test.ts", "context-cap-staged-boundary.test.ts",
	"explore.test.ts", "handoff.test.ts", "kill-switch.test.ts",
	"subagent-wiring.test.ts", "timer-wake.test.ts", "tool-call-render.test.ts",
]);

test("pi API doubles come from pi-fakes.ts", () => {
	for (const file of readdirSync(DIR).filter((f) => f.endsWith(".ts") && !OWNERS.has(f))) {
		const source = readFileSync(path.join(DIR, file), "utf8");
		const hits = FORBIDDEN.filter(([, re]) => re.test(source)).map(([name]) => name);
		if (NOT_YET_MIGRATED.has(file)) {
			assert.ok(hits.length > 0, `${file} is migrated: remove it from NOT_YET_MIGRATED`);
		} else {
			assert.deepEqual(hits, [], `${file}: ${hits.join("; ")}. Use pi-fakes.ts`);
		}
	}
});
```

At `9f1760e` the three patterns match exactly the 19 listed files (verified by grep), so the
test is green on the day it lands. A new test that hand-rolls a context or pins a catalog
model fails with a message that names `pi-fakes.ts`. A migrated file left on the ratchet
fails too, so the list cannot go stale.

## Alternatives rejected

- **Status quo: patch stubs when they break.** That is what `01f892c` (13 test files),
  `e69411d` and `24f58ca` did. It is correct each time, but it can never be complete, and it
  surfaces as runtime `is not a function` errors (once already merged through a gate
  exception), not typecheck errors.
- **Route every test through `harness.ts` (a real pi `AgentSession`).** It is the most faithful
  option, but many of these tests unit-test one lib function (`runChildTool`, `reopenChild`,
  `statusLine`) that only needs a context. A real session per case is slower and loses the
  precise scripted `modelRegistry`/`sessionManager` control the tests rely on.
  `harness.ts` stays the integration path. `pi-fakes.ts` becomes the unit path.
- **A `Proxy` fake that throws "`<member>` not faked" on access.** The failure message is
  better, but it is still a runtime failure and invisible to `check.sh`. A typed literal turns
  the pi-upgrade breakage into one typecheck error in one file. The Proxy is also less
  greppable: searching for `appendUsage` would not land on its default.
- **An ESLint `no-restricted-syntax` rule instead of the boundary test.** The lint config lives
  in `pi/extensions/test/tools/`, a protected path the daily agent cannot change. The `node:test`
  file gives the same guarantee, runs in the existing `test` gate, and carries the ratchet.
- **Keep the production optional chains "just in case".** They encode the fake's shape, not
  pi's contract. In `child-create.ts` the fallback silently decides a security question
  (run the repo's extension code or not). With complete fakes, pi's types are the only
  contract, and the trust decision is pinned by `child-extensions.test.ts`.

## Non-goals

- No change to what any test asserts, to `harness.ts`'s real-session design, or to scripted
  LLM streams (`createAssistantMessageEventStream` usage stays per test).
- No splitting of the large test files (`dashboard-server.test.ts`, `explore.test.ts`, 771 LOC
  each). That is test-size decay, already noted last week, and not this boundary.
- No production behavior change beyond the three optional chains in step 6.
- Secondary, for a later run: `PI_AGENT_DASH_PORT` is parsed twice (`agent-dash.ts` and
  `pi/dashboard-daemon.mjs` `envPort`, kept in sync by comment; `0ac73a6`/`fe8d0ce`). It is
  small and file-level, so it belongs to the daily agent.
