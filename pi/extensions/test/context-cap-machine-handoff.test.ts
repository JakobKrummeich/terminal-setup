/**
 * Machine-written handoffs: lib/handoff-writer.ts plus its two callers in
 * context-cap.ts.
 *
 * Why this exists (17-run study, ~/context-cap-study/results/postmortem.md): at
 * the hard cap the extension swapped in whatever file happened to be on disk —
 * one run re-injected a 6-minute-stale doc whose "gates are green" claim was
 * already false — or, with no file at all, a "your context is gone, ask the
 * user" note, which in an unattended `pi -p` run means nobody answers. The hard
 * cap is 200k of a ~1M window, so there is room for ONE more LLM call.
 *
 * The load-bearing property is negative: the writer must never make things
 * worse. Every failure mode (no model, provider error, rejection, timeout,
 * abort, empty text) must leave both callers doing exactly what they did
 * before — hard-cap swap with the stale/no-file fallback, and pi's own
 * summarizer for compaction.
 */

// Must be set before createTestSession loads the extension (env is read at module load).
process.env.CONTEXT_CAP_SOFT = "5";
process.env.CONTEXT_CAP_HARD = "50";

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Model } from "@earendil-works/pi-ai";
import {
	draftHandoff,
	handoffSections,
	HANDOFF_SYSTEM_PROMPT,
	type HandoffCompleter,
	type HandoffMessage,
} from "../lib/handoff-writer.ts";
import { createTestSession, textStep, toolStep, type TestSession } from "./harness.ts";
import { SWAP_MARKER_TYPE } from "../lib/message-types.ts";
import { contextCapDir } from "../lib/agent-dir.ts";
import { at } from "./assert-helpers.ts";

const EXT_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const CONTEXT_CAP_EXTENSION = path.join(EXT_DIR, "context-cap.ts");
const TIMER_EXTENSION = path.join(EXT_DIR, "timer.ts");
const COMPACT_FLAG = "CONTEXT_CAP_COMPACT_HANDOFF";

const MACHINE_DRAFT = "## Current Task\nMACHINE-DRAFT-SENTINEL — finish the refactor in lib/foo.ts.";
const COMPACT_DRAFT = "## Current Task\nCOMPACT-DRAFT-SENTINEL — keep going.";

// ---------------------------------------------------------------------------
// Writer unit tests (no session: the writer is a pure-ish function over a registry)
// ---------------------------------------------------------------------------

const MODEL = { id: "writer-model", provider: "test" } as unknown as Model<any>;

const MESSAGES = [
	{ role: "user", content: [{ type: "text", text: "USER-TURN-SENTINEL" }], timestamp: 1 },
] as unknown as HandoffMessage[];

interface RecordedCall {
	context: { systemPrompt?: string; messages: { content: { type: string; text: string }[] }[] };
	options: { maxTokens?: number; cacheRetention?: string; sessionId?: string; signal?: AbortSignal };
}

/** Text of the single user message the writer sent. */
function sentText(call: RecordedCall): string {
	return at(at(call.context.messages, 0).content, 0).text;
}

/** A `Pick<ModelRegistry, "complete">` stub that records what the writer sent. */
function completer(impl: (call: RecordedCall) => Promise<unknown>, calls: RecordedCall[] = []): HandoffCompleter {
	return {
		complete: (async (_model: unknown, context: unknown, options: unknown) => {
			const call = { context, options } as RecordedCall;
			calls.push(call);
			return await impl(call);
		}) as unknown as HandoffCompleter["complete"],
	};
}

function assistantResponse(text: string, overrides: Record<string, unknown> = {}): unknown {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "writer-model",
		usage: {
			input: 11,
			output: 22,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

test("draftHandoff: success returns the markdown, the shared spec and the standalone-call options", async () => {
	const calls: RecordedCall[] = [];
	const draft = await draftHandoff({
		modelRegistry: completer(async () => assistantResponse(`  ${MACHINE_DRAFT}  `), calls),
		model: MODEL,
		messages: MESSAGES,
	});

	assert.equal(draft.text, MACHINE_DRAFT, "text is trimmed");
	assert.equal(draft.billing?.usage.output, 22, "usage is forwarded (pi stores it in session totals)");
	assert.equal(draft.billing?.provider, "anthropic", "billed to the provider that answered");
	assert.equal(draft.billing?.model, "writer-model");

	assert.equal(calls.length, 1, "exactly one LLM call");
	assert.equal(at(calls, 0).context.systemPrompt, HANDOFF_SYSTEM_PROMPT);
	const sent = sentText(at(calls, 0));
	assert.ok(sent.includes(handoffSections()), "the agent-facing section list is reused verbatim");
	assert.ok(sent.includes("USER-TURN-SENTINEL"), "history is serialized into the prompt");
	assert.ok(sent.includes("[User]:"), "history goes through serializeConversation, not raw messages");
	assert.equal(at(calls, 0).options.cacheRetention, "none", "standalone call must not touch the prompt cache");
	assert.ok(at(calls, 0).options.sessionId, "standalone call uses a fresh routing session id");
	assert.ok((at(calls, 0).options.maxTokens ?? 0) > 0, "the call is token-bounded");
	assert.ok(at(calls, 0).options.signal, "the call is abortable");
});

test("draftHandoff: previousSummary and extraInstructions reach the prompt", async () => {
	const calls: RecordedCall[] = [];
	await draftHandoff({
		modelRegistry: completer(async () => assistantResponse(MACHINE_DRAFT), calls),
		model: MODEL,
		messages: MESSAGES,
		previousSummary: "PREVIOUS-SUMMARY-SENTINEL",
		extraInstructions: "EXTRA-INSTRUCTION-SENTINEL",
	});
	const sent = sentText(at(calls, 0));
	assert.ok(sent.includes("PREVIOUS-SUMMARY-SENTINEL"));
	assert.ok(sent.includes("EXTRA-INSTRUCTION-SENTINEL"));
});

test("draftHandoff: stopReason 'error' is a failure even though the promise resolves", async () => {
	const draft = await draftHandoff({
		modelRegistry: completer(async () =>
			assistantResponse("", { stopReason: "error", errorMessage: "overloaded", content: [] }),
		),
		model: MODEL,
		messages: MESSAGES,
	});
	assert.equal(draft.text, undefined);
	assert.equal(draft.billing?.usage.input, 11, "a failed call that came back was still billed");
});

test("draftHandoff: usage is attributed to the model that answered, not the one requested", async () => {
	// pi-ai sets responseModel when the provider served a fallback model and
	// prices the usage at that model's rates.
	const draft = await draftHandoff({
		modelRegistry: completer(async () => assistantResponse(MACHINE_DRAFT, { responseModel: "fallback-model" })),
		model: MODEL,
		messages: MESSAGES,
	});
	assert.equal(draft.billing?.model, "fallback-model");
});

test("draftHandoff: a rejected completion promise returns null instead of throwing", async () => {
	const draft = await draftHandoff({
		modelRegistry: completer(async () => {
			throw new Error("ECONNRESET");
		}),
		model: MODEL,
		messages: MESSAGES,
	});
	assert.deepEqual(draft, {}, "no response, nothing to bill");
});

test("draftHandoff: a call that outlives its timeout is aborted and returns null", async () => {
	const started = Date.now();
	let sawAbort = false;
	const draft = await draftHandoff({
		modelRegistry: completer(
			(call) =>
				new Promise((resolve) => {
					call.options.signal?.addEventListener("abort", () => {
						sawAbort = true;
						resolve(assistantResponse("too late", { stopReason: "aborted" }));
					});
				}),
		),
		model: MODEL,
		messages: MESSAGES,
		timeoutMs: 20,
	});
	assert.equal(draft.text, undefined);
	assert.equal(draft.billing?.usage.input, 11, "the aborted call's input tokens were still billed");
	assert.equal(sawAbort, true, "the writer's own AbortController fires on timeout");
	assert.ok(Date.now() - started < 5000, "the caller is not blocked past the timeout");
});

test("draftHandoff: an already-aborted caller signal makes no call at all", async () => {
	const calls: RecordedCall[] = [];
	const controller = new AbortController();
	controller.abort();
	const draft = await draftHandoff({
		modelRegistry: completer(async () => assistantResponse(MACHINE_DRAFT), calls),
		model: MODEL,
		messages: MESSAGES,
		signal: controller.signal,
	});
	assert.deepEqual(draft, {});
	assert.equal(calls.length, 0);
});

test("draftHandoff: a caller abort mid-call aborts the request; maxTokens is forwarded", async () => {
	const calls: RecordedCall[] = [];
	const controller = new AbortController();
	const pending = draftHandoff({
		modelRegistry: completer(
			(call) =>
				new Promise((resolve) => {
					call.options.signal?.addEventListener("abort", () =>
						resolve(assistantResponse("partial", { stopReason: "aborted" })),
					);
				}),
			calls,
		),
		model: MODEL,
		messages: MESSAGES,
		signal: controller.signal,
		maxTokens: 123,
	});
	controller.abort();
	assert.equal((await pending).text, undefined, "an aborted response is a failure");
	assert.equal(at(calls, 0).options.maxTokens, 123);
	assert.equal(at(calls, 0).options.signal?.aborted, true, "the caller's abort reaches the writer's own signal");
});

test("draftHandoff: a resolved but missing response or content is a failure, not a throw", async () => {
	for (const response of [undefined, null, assistantResponse("x", { content: undefined })]) {
		const draft = await draftHandoff({ modelRegistry: completer(async () => response), model: MODEL, messages: MESSAGES });
		assert.equal(draft.text, undefined);
	}
});

test("draftHandoff: no model, no registry, no messages, empty text — no text, no call", async () => {
	const calls: RecordedCall[] = [];
	const registry = completer(async () => assistantResponse(MACHINE_DRAFT), calls);

	assert.deepEqual(await draftHandoff({ modelRegistry: registry, model: undefined, messages: MESSAGES }), {});
	assert.deepEqual(await draftHandoff({ modelRegistry: undefined, model: MODEL, messages: MESSAGES }), {});
	assert.deepEqual(await draftHandoff({ modelRegistry: registry, model: MODEL, messages: [] }), {});
	assert.equal(calls.length, 0, "none of these may reach the provider");

	const empty = await draftHandoff({
		modelRegistry: completer(async () => assistantResponse("   \n  ")),
		model: MODEL,
		messages: MESSAGES,
	});
	assert.equal(empty.text, undefined, "an empty completion is a failure, not a handoff");
	assert.equal(empty.billing?.usage.output, 22, "an empty completion was still billed");
});

// ---------------------------------------------------------------------------
// Caller 1: our hard cap
// ---------------------------------------------------------------------------

interface SwapMarker {
	role: string;
	customType?: string;
	content?: unknown;
	details?: { trigger?: string; handoffPath?: string | null; stale?: boolean; author?: string | null };
}

function swapMarkers(t: TestSession): SwapMarker[] {
	return (t.session.messages as SwapMarker[]).filter(
		(m) => m.role === "custom" && m.customType === SWAP_MARKER_TYPE,
	);
}

function capFiles(sessionId: string): string[] {
	try {
		return fs.readdirSync(contextCapDir()).filter((n) => n.startsWith(`${sessionId}-`));
	} catch {
		return [];
	}
}

function cleanup(t: TestSession, sessionId: string) {
	for (const n of capFiles(sessionId)) fs.rmSync(path.join(contextCapDir(), n), { force: true });
	t.dispose();
}

/**
 * Drives a session past the hard cap with no agent handoff ever written:
 * one-jump crossing (emergency demand) → ignored (grace turn) → ignored again,
 * which is where the backstop fires.
 */
async function hardCapSession(): Promise<TestSession> {
	return await createTestSession({
		extensionPaths: [CONTEXT_CAP_EXTENSION, TIMER_EXTENSION],
		tools: ["timer", "context_handoff"],
		llmDelayMs: 10,
		script: [
			toolStep("t1", "timer", { action: "cancel" }, 60),
			toolStep("t2", "timer", { action: "cancel" }, 60),
			toolStep("t3", "timer", { action: "cancel" }, 60),
			textStep("post-swap answer", 2),
		],
	});
}

test("hard cap without a fresh handoff: one LLM call writes the handoff that is swapped in", async () => {
	const t = await hardCapSession();
	const sessionId = t.session.sessionManager.getSessionId();
	const calls: RecordedCall[] = [];
	t.modelRuntime.complete = async (_model: unknown, context: unknown, options: unknown) => {
		calls.push({ context, options } as RecordedCall);
		return assistantResponse(MACHINE_DRAFT);
	};

	try {
		await t.session.prompt("start");
		assert.equal(t.session.isIdle, true);
		assert.equal(calls.length, 1, "exactly one writer call — not one per message_end");

		const markers = swapMarkers(t);
		assert.equal(markers.length, 1, "one swap");
		assert.equal(at(markers, 0).details?.trigger, "hard");
		assert.equal(at(markers, 0).details?.author, "machine", "forensics must distinguish machine from agent");
		assert.equal(at(markers, 0).details?.stale, false, "a freshly written handoff is not stale");
		const content = String(at(markers, 0).content);
		assert.ok(content.includes("MACHINE-DRAFT-SENTINEL"), "the drafted handoff is what gets injected");
		assert.ok(content.includes("reconstructed automatically"), "the next session is told it is second-hand");
		assert.ok(!content.includes("Ask the user for direction"), "the no-context fallback must not appear");

		const files = capFiles(sessionId);
		assert.equal(files.length, 1, "written through the normal <sessionId>-<seq>.md path");
		const doc = fs.readFileSync(path.join(contextCapDir(), at(files, 0)), "utf8");
		assert.ok(doc.includes("author: machine"), `frontmatter must record the author, got: ${doc.slice(0, 200)}`);
		assert.ok(doc.includes("MACHINE-DRAFT-SENTINEL"));
	} finally {
		cleanup(t, sessionId);
	}
});

test("the hard-cap writer's call is billed to the session, like the compaction writer's", async () => {
	// The draft is a real provider call at ~hard-cap context size; dropping its
	// usage made both footers' $ and the agent-runs finish row under-report.
	const t = await hardCapSession();
	const sessionId = t.session.sessionManager.getSessionId();
	const usage = { input: 11, output: 22, cacheRead: 0, cacheWrite: 0, totalTokens: 33 };
	const cost = { input: 0.5, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.75 };
	t.modelRuntime.complete = async () => assistantResponse(MACHINE_DRAFT, { usage: { ...usage, cost } });

	try {
		await t.session.prompt("start");
		const entries = t.session.sessionManager.getEntries() as Array<{ type: string; kind?: string; usage?: unknown }>;
		const billed = entries.filter((e) => e.type === "usage" && e.kind === "context-cap-handoff");
		assert.equal(billed.length, 1, "one usage entry for the one writer call");
		assert.deepEqual((at(billed, 0).usage as { cost: unknown }).cost, cost);
		assert.ok(t.session.getSessionStats().cost >= 0.75, "session totals (F2 footer, finish rows) count it");
	} finally {
		cleanup(t, sessionId);
	}
});

test("a failed hard-cap writer call that came back is still billed to the session", async () => {
	// Providers fill input usage before the answer (anthropic: at message_start),
	// so an errored or aborted draft at ~hard-cap context size still cost money.
	const t = await hardCapSession();
	const sessionId = t.session.sessionManager.getSessionId();
	const cost = { input: 0.5, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 };
	t.modelRuntime.complete = async () =>
		assistantResponse("", {
			stopReason: "error",
			errorMessage: "overloaded",
			content: [],
			responseModel: "fallback-model",
			usage: { input: 11, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost },
		});

	try {
		await t.session.prompt("start");
		assert.equal(at(swapMarkers(t), 0).details?.trigger, "hard-no-file", "the fallback is unchanged");
		const entries = t.session.sessionManager.getEntries() as Array<{
			type: string;
			kind?: string;
			model?: string;
			usage?: { cost: unknown };
		}>;
		const billed = entries.filter((e) => e.type === "usage" && e.kind === "context-cap-handoff");
		assert.equal(billed.length, 1, "the failed writer call is billed once");
		assert.deepEqual(at(billed, 0).usage?.cost, cost);
		assert.equal(at(billed, 0).model, "fallback-model", "billed to the model that answered");
	} finally {
		cleanup(t, sessionId);
	}
});

test("a failing writer leaves the hard cap doing exactly what it did before (no file)", async () => {
	const t = await hardCapSession();
	const sessionId = t.session.sessionManager.getSessionId();
	let attempts = 0;
	t.modelRuntime.complete = async () => {
		attempts++;
		throw new Error("provider down");
	};

	try {
		await t.session.prompt("start");
		assert.equal(t.session.isIdle, true);
		assert.equal(attempts, 1, "the writer was tried");

		const markers = swapMarkers(t);
		assert.equal(markers.length, 1, "the swap still happens — the backstop must not depend on the writer");
		assert.equal(at(markers, 0).details?.trigger, "hard-no-file", "today's trigger, unchanged");
		assert.equal(at(markers, 0).details?.author, null, "no document ⇒ no author");
		assert.equal(at(markers, 0).details?.handoffPath, null);
		assert.ok(String(at(markers, 0).content).includes("Ask the user for direction"), "today's fallback text");
		assert.equal(capFiles(sessionId).length, 0, "a failed draft must not leave a file behind");
	} finally {
		cleanup(t, sessionId);
	}
});

test("a failing writer still falls back to the stale file, staleness noted, as before", async () => {
	const t = await hardCapSession();
	const sessionId = t.session.sessionManager.getSessionId();
	fs.mkdirSync(contextCapDir(), { recursive: true });
	fs.writeFileSync(
		path.join(contextCapDir(), `${sessionId}-1.md`),
		`---\nsessionId: ${sessionId}\nseq: 1\nauthor: agent\n---\n\n## Current Task\nSTALE-DOC-SENTINEL\n`,
	);
	t.modelRuntime.complete = async () => assistantResponse("", { stopReason: "error", errorMessage: "nope", content: [] });

	try {
		await t.session.prompt("start");

		const markers = swapMarkers(t);
		assert.equal(markers.length, 1);
		assert.equal(at(markers, 0).details?.trigger, "hard");
		assert.equal(at(markers, 0).details?.stale, true, "the substituted older file is still flagged stale");
		assert.equal(at(markers, 0).details?.author, "agent");
		const content = String(at(markers, 0).content);
		assert.ok(content.includes("STALE-DOC-SENTINEL"));
		assert.ok(content.includes("may not reflect the very latest work"), "today's stale note");
		assert.equal(capFiles(sessionId).length, 1, "no new file was written");
	} finally {
		cleanup(t, sessionId);
	}
});

test("ESC during the writer call defers the swap instead of wiping the context", async () => {
	const t = await hardCapSession();
	const sessionId = t.session.sessionManager.getSessionId();
	let attempts = 0;
	t.modelRuntime.complete = async () => {
		attempts++;
		// The user hits ESC while the handoff is being written — a window that only
		// exists because message_end now awaits an LLM call. abort() is synchronous
		// on the agent's controller, so ctx.signal is aborted by the time we throw.
		void t.session.abort();
		throw new Error("aborted");
	};

	try {
		await t.session.prompt("start");
		assert.equal(t.session.isIdle, true);
		assert.equal(attempts, 1, "the writer was tried");

		assert.equal(swapMarkers(t).length, 0, "an aborted write must not trigger the no-file backstop wipe");
		assert.equal(capFiles(sessionId).length, 0, "nothing written");
	} finally {
		cleanup(t, sessionId);
	}
});

// ---------------------------------------------------------------------------
// Caller 2: pi's own compaction
// ---------------------------------------------------------------------------

interface CompactionEntryish {
	type: string;
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	fromHook?: boolean;
	details?: { author?: string; writer?: string; reason?: string };
}

function compactionEntries(t: TestSession): CompactionEntryish[] {
	return (t.session.sessionManager.getEntries() as CompactionEntryish[]).filter((e) => e.type === "compaction");
}

/** A session with pi's own compaction enabled and a cut point that always exists. */
async function compactableSession(): Promise<TestSession> {
	return await createTestSession({
		extensionPaths: [CONTEXT_CAP_EXTENSION],
		tools: [],
		llmDelayMs: 5,
		compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 16384 },
		script: [textStep("first answer", 2), textStep("second answer", 2), textStep("PI-OWN-SUMMARY-SENTINEL", 2)],
	});
}

test("pi's own compaction is answered with a handoff-shaped summary", async () => {
	const t = await compactableSession();
	const sessionId = t.session.sessionManager.getSessionId();
	const calls: RecordedCall[] = [];
	t.modelRuntime.complete = async (_model: unknown, context: unknown, options: unknown) => {
		calls.push({ context, options } as RecordedCall);
		return assistantResponse(COMPACT_DRAFT);
	};

	try {
		await t.session.prompt("do work");
		await t.session.prompt("more work");
		await t.session.compact();

		assert.equal(calls.length, 1, "the handoff writer ran once");
		const entries = compactionEntries(t);
		assert.equal(entries.length, 1, "one compaction entry");
		assert.ok(at(entries, 0).summary.includes("COMPACT-DRAFT-SENTINEL"), "our summary won");
		assert.ok(
			at(entries, 0).summary.includes("most recent messages follow it unchanged"),
			"pi keeps recent messages — the preamble must say so",
		);
		assert.ok(!at(entries, 0).summary.includes("PI-OWN-SUMMARY-SENTINEL"), "pi's own summarizer must not have run");
		assert.equal(at(entries, 0).fromHook, true);
		assert.equal(at(entries, 0).details?.author, "machine");
		assert.equal(at(entries, 0).details?.reason, "manual");

		// firstKeptEntryId / tokensBefore are echoed verbatim: pi forwards them to
		// appendCompaction unvalidated, and a wrong id desyncs the session on reload.
		const ids = new Set((t.session.sessionManager.getBranch() as { id: string }[]).map((e) => e.id));
		assert.ok(ids.has(at(entries, 0).firstKeptEntryId), "firstKeptEntryId must be a real entry on the branch");
		assert.ok(at(entries, 0).tokensBefore > 0, "tokensBefore must be echoed, not invented");
	} finally {
		cleanup(t, sessionId);
	}
});

test("a failing handoff writer lets pi's own compaction proceed", async () => {
	const t = await compactableSession();
	const sessionId = t.session.sessionManager.getSessionId();
	let attempts = 0;
	t.modelRuntime.complete = async () => {
		attempts++;
		throw new Error("provider down");
	};

	try {
		await t.session.prompt("do work");
		await t.session.prompt("more work");
		await t.session.compact();

		assert.equal(attempts, 1, "the writer was tried");
		const entries = compactionEntries(t);
		assert.equal(entries.length, 1, "compaction still happened");
		assert.ok(
			at(entries, 0).summary.includes("PI-OWN-SUMMARY-SENTINEL"),
			`pi's own summarizer must have produced the summary, got: ${at(entries, 0).summary.slice(0, 200)}`,
		);
		assert.notEqual(at(entries, 0).fromHook, true, "the entry must not claim an extension summary");
	} finally {
		cleanup(t, sessionId);
	}
});

test("a handoff writer answer pi's compaction cannot use is still billed to the session", async () => {
	const t = await compactableSession();
	const sessionId = t.session.sessionManager.getSessionId();
	t.modelRuntime.complete = async () => assistantResponse("   ");

	try {
		await t.session.prompt("do work");
		await t.session.prompt("more work");
		await t.session.compact();

		assert.ok(at(compactionEntries(t), 0).summary.includes("PI-OWN-SUMMARY-SENTINEL"), "pi's own summarizer ran");
		const billed = (t.session.sessionManager.getEntries() as Array<{ type: string; kind?: string }>).filter(
			(e) => e.type === "usage" && e.kind === "context-cap-handoff",
		);
		assert.equal(billed.length, 1, "the discarded writer call is billed, since no compaction entry carries it");
	} finally {
		cleanup(t, sessionId);
	}
});

test(`${COMPACT_FLAG}=0 disables the compaction hook without touching the hard cap`, async () => {
	const t = await compactableSession();
	const sessionId = t.session.sessionManager.getSessionId();
	let attempts = 0;
	t.modelRuntime.complete = async () => {
		attempts++;
		return assistantResponse(COMPACT_DRAFT);
	};

	const previous = process.env[COMPACT_FLAG];
	process.env[COMPACT_FLAG] = "0";
	try {
		await t.session.prompt("do work");
		await t.session.prompt("more work");
		await t.session.compact();

		assert.equal(attempts, 0, "the flag is read at call time — no writer call at all");
		const entries = compactionEntries(t);
		assert.equal(entries.length, 1);
		assert.ok(at(entries, 0).summary.includes("PI-OWN-SUMMARY-SENTINEL"), "pi's own compaction ran");
	} finally {
		if (previous === undefined) delete process.env[COMPACT_FLAG];
		else process.env[COMPACT_FLAG] = previous;
		cleanup(t, sessionId);
	}
});
