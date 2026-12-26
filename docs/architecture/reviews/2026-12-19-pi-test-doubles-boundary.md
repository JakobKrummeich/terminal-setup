# Tests: one typed home for the pi API doubles, instead of 25 hand-rolled copies

**Date:** 2026-12-19
**Scope:** `pi/extensions/test/*.test.ts` (the 25 files listed under Finding), new `pi/extensions/test/pi-fakes.ts`, `pi/extensions/test/harness.ts` and `pi/extensions/test/btw-fakes.ts` (default model only), one `no-restricted-syntax` block in the protected `pi/extensions/test/tools/eslint.config.mjs`, and three optional chains in production: `pi/extensions/lib/child-create.ts:172`, `pi/extensions/lib/child-session.ts:265`, `pi/extensions/lib/child-reopen.ts:122`
**Status:** Adopted — implemented
Steps 1–5 in one change (`pi-fakes.ts` + `pi-fakes.test.ts`, the lint rule, all 25 files migrated, the production
optional chains removed): 516f7b2, 14fab3b, d7a48d1, bce55bf, 6879777.
Deviations: no ratchet directives were ever added, because every file migrated in the same change — the rule was
first run against the unmigrated tree and fired in exactly the 25 files listed below. `pi-fakes.ts` also exports
`fakeExtensionToolContext()` / `fakeExtensionCommandContext()` (pi hands tools and commands those subtypes), and the
collaborator fakes `fakeUI()`, `fakeSessionManager()`, `fakeModelRegistry()`, `fakeTheme()`; the lint rule's cast
selector covers the two context subtypes too. pi's `ModelRegistry` and `Theme` are classes with private members, so
their fakes are typed literals of the class's public surface re-branded with one local `as` (a new public member
still fails the typecheck). `fakeExtensionAPI()` keeps every handler per event (`handlers: Map<string, handler[]>`,
driven through `emit()`), and also records `commands`, `shortcuts` and `toolRenderers`. Step 5 also dropped the
`spawnerSid` falsy branches in `child-session.ts` / `child-reopen.ts` that existed only for contexts without a
`sessionManager`. The code is authoritative; the snippets below are the proposal.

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

**Twenty-five of the 70 test files hand-roll their own copy of pi's extension API, out of the
typechecker's sight.** Nineteen cast a partial object past it. Six more pass an uncast literal
where the parameter is typed `unknown` or `any`. pi is upgraded about every two to three weeks
(`e6e4046` 1.0.1, `c284f0f` 1.2.0, `24f58ca` 1.6.0, `01f892c` 1.8.0; `PI_MIN_VERSION="1.8.0"` in
`lib/install-common.sh`).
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
- **10 of the files above** copy the same ESM default-export unwrap
  (`typeof d === "function" ? d : d.default`): the 9 above plus `agent-runs`.
- **28 literal model ids in 15 files**. Of those, 13 are `getModel("anthropic", "claude-…")` catalog
  lookups in 10 test files, each separate from the default in `harness.ts`.
- With the overlaps removed, that is 19 files. Together they hold 5,685 LOC and had 73 commits (all authors) in 180 days.
- **6 more files** hand-roll a pi double without a cast, so a grep for `as Extension…` misses
  them and the typecheck sees only `unknown`/`any`: `btw-main` (an 8-member context literal at
  `:44-61`, a `Proxy` pi at `:139`), `dashboard-daemon` (`fakePi = { on }` at `:246`,
  `fakeCtx()` at `:255`), `dashboard-server` (`fakePi` at `:752`, a context literal at `:757`),
  `wsstate` (a `{ on }` pi at `:53`, `TUI_CTX = { mode: "tui" }` at `:39`), `caveman-prompt`
  (`{ on } as any` at `:101-106`) and `markdown-no-padding` (`{}` as pi at `:69` and `:77`).
  All six also copy the unwrap (`btw-main.test.ts:136-137`, `caveman-prompt.test.ts:26-27`,
  `markdown-no-padding.test.ts:18-19`, `dashboard-daemon.test.ts:250-251`,
  `dashboard-server.test.ts:754-755`, `wsstate.test.ts:43-46`). They add 1,965 LOC, for 25
  files and 7,650 LOC in all.
- Not counted: doubles of other pi types (the `AgentSession` stand-ins in `child-evict` and
  `child-runs`, the `draftHandoff` arguments in `context-cap-machine-handoff`) and scripted
  stream doubles such as `btw-fakes.ts`. They are not `ExtensionContext`/`ExtensionAPI`
  doubles, and they stay with their tests.

**Commit evidence: the defect class has already fired.**

| commit | what broke | fan-out |
|---|---|---|
| `01f892c` (2026-12-04, pi 1.8.0) | pi dropped `claude-sonnet-4-5` from its catalog. "The suite failed **94 of 526** tests and check.sh failed its typecheck." | `harness.ts` + 11 test-side files (10 tests and `btw-fakes.ts`) edited for the model literal; `child-reopen.test.ts` also gained the commit's session-dir test, and `context-cap-triggers.test.ts` only had a comment reworded |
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
not at typecheck, because `as unknown as` (or a parameter typed `unknown`) disables the check
that would name the gap. One
small fix cannot close this: each fix so far patched the stubs one test needed, and the next
pi member finds the next stub.

## Proposal

### Target state

A single module, `pi/extensions/test/pi-fakes.ts`, owns every test double of pi's extension
API (`ExtensionContext`, its `ui`, `ExtensionAPI`) and the one extension loader. Scripted
collaborators (a test's `modelRegistry`, `btw-fakes.ts` streams) stay with their tests and are
passed in as overrides. It exports these names, findable by grep:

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
   only its key. No callers yet. Also add the boundary rule below, with its ratchet line in
   each of the 25 current files, so lint is green on day one. This step edits the protected
   `tools/eslint.config.mjs`, so a human lands or approves it. No later step touches a
   protected path. `harness.ts` and `btw-fakes.ts` import `TEST_MODEL`.
   About 150 lines of test code, plus the 25 one-line directives.
2. **Add `fakeExtensionAPI()` and `loadExtension()`** to `pi-fakes.ts`, with cases in
   `pi-fakes.test.ts` (registration recorded, `appendUsage` recorded, ESM default unwrapped).
   No callers yet.
3. **Migrate the `ExtensionAPI` stubs and hand-rolled loaders, about 3 files per run**
   (4 runs): `context-cap-effects`, `context-cap-staged-boundary`, `kill-switch`, then
   `timer-wake`, `tool-call-render`, `handoff`, then `wsstate`, `caveman-prompt`,
   `markdown-no-padding`, then `btw-main`, `dashboard-daemon`, `dashboard-server`. Each file
   swaps its private `pi = { … }` / `stubPi()` / `Proxy` for `fakeExtensionAPI()`, drops its
   default-export unwrap for `loadExtension()`, and builds any context with
   `fakeExtensionContext()`. `btw-main`'s scripted `ui.custom`, the dashboard tests'
   `sessionManager` paths and `wsstate`'s `mode: "tui"` become overrides. Its assertions do
   not change. Each migrated file drops its ratchet line (lint fails if it stays).
4. **Migrate the `ExtensionContext` casts, about 3 files per run** (4 to 5 runs):
   `child-retry`, `child-timer`, `child-result`, then `agent-runs`, `btw-child`,
   `child-watch-overlay`, then `child-extensions`, `child-handoff-nav`, `child-reopen`, then
   `child-contract`, `subagent-wiring`, `explore`, `context-cap-hard-jump`. Literal
   `getModel("…")` calls become `testModel()`. The pi stubs and unwraps still in these files
   (`agent-runs`, `child-contract`, `subagent-wiring`, `explore`) move to
   `fakeExtensionAPI()`/`loadExtension()` in the same pass. The second model in
   `explore`/`child-reopen` (`claude-haiku-4-5`) becomes a named `TEST_FAST_MODEL` in
   `pi-fakes.ts`. Each migrated file drops its ratchet line. When the last one goes, the rule
   covers every test file and there is nothing left to clean up.
5. **Stop production code bending to fakes.** In `lib/child-session.ts:265` and
   `lib/child-reopen.ts:122`, `ctx.sessionManager?.getSessionId()` becomes
   `ctx.sessionManager.getSessionId()`. Drop the "unit tests pass bare fake contexts" comment.
   In `lib/child-create.ts:172`, `ctx.isProjectTrusted?.() ?? false` becomes
   `ctx.isProjectTrusted()`. This preserves behavior in production: pi's `ExtensionContext`
   always provides both members (required in `types.d.ts`, and `PI_MIN_VERSION` is 1.8.0).
   In tests, every context now comes from `fakeExtensionContext()`, which has both. Keep
   `7b628bf`'s test (`child-extensions.test.ts`, untrusted vs trusted marker extension) green,
   because it pins the security decision itself.

Total: about 11 to 12 daily runs. Every step edits only test files except step 1 (plus one
human-approved lint config block) and step 5 (three production lines).

## Fitness function

Both halves run in the existing `check.sh` gate. No test reads source files.

- **Completeness: the typecheck.** `pi-fakes.ts` is a typed literal without a cast, and
  `check.sh` already typechecks the test directory. A pi upgrade that adds a required member
  fails in that one file and names the member. `pi-fakes.test.ts` (steps 1-2) exercises the
  fakes themselves: neutral defaults, overrides, recorded calls, the unwrap.
- **Boundary: one ESLint rule with a self-shrinking ratchet.** check.sh's eslint step already
  parses every test file. Step 1 adds one block to `tools/eslint.config.mjs`, after the
  existing `TESTS` block:

```js
// pi API test doubles live in pi-fakes.ts only. WHY: hand-rolled copies broke on every pi
// upgrade (01f892c: 94/526 red; e69411d: missing appendUsage) and pushed fake-tolerant
// optional chains into production. See
// docs/architecture/reviews/2026-12-19-pi-test-doubles-boundary.md
{
	files: TESTS,
	ignores: ["pi/extensions/test/pi-fakes.ts", "pi/extensions/test/harness.ts"],
	rules: {
		"no-restricted-syntax": ["error",
			{ selector: "TSAsExpression TSTypeReference[typeName.name=/^Extension(Context|API|UIContext)$/]",
			  message: "Cast to a pi extension type. Use fakeExtensionContext()/fakeExtensionAPI() from pi-fakes.ts." },
			{ selector: "ObjectExpression > Property[key.name='registerTool']",
			  message: "Hand-rolled ExtensionAPI. Use fakeExtensionAPI() from pi-fakes.ts." },
			{ selector: "ConditionalExpression[test.left.operator='typeof'][alternate.property.name='default']",
			  message: "Hand-rolled extension loader. Use loadExtension() from pi-fakes.ts." },
			{ selector: "CallExpression[callee.name='getModel'] > Literal",
			  message: "Literal catalog model. Use testModel() from pi-fakes.ts." },
		],
	},
},
```

The ratchet is one first line in each of the 25 files:
`/* eslint-disable no-restricted-syntax -- pi doubles not yet in pi-fakes.ts, see docs/architecture/reviews/2026-12-19-pi-test-doubles-boundary.md */`.
The config already sets `linterOptions: { reportUnusedDisableDirectives: "error" }`. So a
migrated file that keeps the line fails lint, and on day one that same check shows the rule
fires in all 25 files: a selector that matched nothing would leave its directives unused. A
deleted or renamed file takes its line with it, so no entry can outlive its file.
`grep -l "not yet in pi-fakes.ts"` lists what is left. A new file that adds the line loosens
the gate the same way an entry in `eslint-suppressions.json` would, and review rejects it for
the same reason (AGENTS.md, ESLint ratchet).

At `9f1760e` each of the 25 files contains at least one of the four shapes. The 19 contain
a cast, a `registerTool:` object key or a literal `getModel("…")`. The 6 others contain the
unwrap. No other test file contains any of them. This was checked by grep. The selectors themselves were not run, because
`tools/node_modules` is not installed in the review checkout. Step 1's unused-directive check
is what confirms them.

What the rule cannot see: no syntactic rule knows that `as any`, `as never`,
`as Parameters<…>[1]` or an uncast literal passed where a handler takes `unknown` is a pi
double. `btw-main`'s context is exactly that last case today. It is on the ratchet only
because of its unwrap, and step 3 names it explicitly. Those escapes stay a review matter.
The rule pins the shapes this codebase actually uses. With complete fakes one import away,
there is no reason left to hand-roll one.

## Alternatives rejected

- **Status quo: patch stubs when they break.** That is what `01f892c` (`harness.ts` + 11
  test-side files for one model literal), `e69411d` and `24f58ca` did. It is correct each time, but it can never be complete, and it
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
- **A `node:test` file that greps the test sources** (`readFileSync` plus regexes, with the
  ratchet as a `Set` of file names). It would keep the check out of the protected `tools/`
  path, but its only evidence would be matched source text, and a regex cannot tell code from
  a comment. And a ratchet entry for a deleted or
  renamed file is never visited by `readdirSync`, so it goes stale silently. The ESLint rule
  works on parsed code, and its inline directives cannot outlive their files. The cost is one
  human-approved edit to `tools/` in step 1.
- **Keep the production optional chains "just in case".** They encode the fake's shape, not
  pi's contract. In `child-create.ts` the fallback silently decides a security question
  (run the repo's extension code or not). With complete fakes, pi's types are the only
  contract, and the trust decision is pinned by `child-extensions.test.ts`.

## Non-goals

- No change to what any test asserts, to `harness.ts`'s real-session design, or to scripted
  LLM streams (`createAssistantMessageEventStream` usage stays per test).
- No splitting of the large test files (`dashboard-server.test.ts`, `explore.test.ts`, 771 LOC
  each). That is test-size decay, already noted last week, and not this boundary.
- No production behavior change beyond the three optional chains in step 5.
- Secondary, for a later run: `PI_AGENT_DASH_PORT` is parsed twice (`agent-dash.ts` and
  `pi/dashboard-daemon.mjs` `envPort`, kept in sync by comment; `0ac73a6`/`fe8d0ce`). It is
  small and file-level, so it belongs to the daily agent.
