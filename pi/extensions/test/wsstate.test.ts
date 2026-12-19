/**
 * wsstate: the pi agent's workspace state (wsstate=busy|blocked|waiting|idle)
 * emitted to wezterm via OSC 1337 SetUserVar.
 *
 * The contract under test (see the extension header):
 *  - busy from agent_start until agent_settled — NOT agent_end: retries,
 *    compaction and queued continuations run after agent_end;
 *  - blocked while a select/confirm/input/editor dialog is open (it beats
 *    busy and waiting); "custom" overlays never block;
 *  - waiting once settled with a timer armed. Detection uses ONLY the timer
 *    tool's public surface: args are harvested at tool_execution_start, the
 *    verdict at tool_execution_end, joined by toolCallId — pi's end event
 *    carries NO args (an earlier version read `e.args` off the end event and
 *    therefore never armed). A successful `set` parks until its `seconds`
 *    deadline (numeric strings coerced, as timer.ts gets them), `cancel`
 *    disarms, a later `set` replaces, errored calls do neither, and only the
 *    TUI arms (timer blocks elsewhere);
 *  - runs before the deadline never clear the park (retries re-emit
 *    agent_start, timer.ts keeps its timer across human-started runs); past
 *    the deadline the next run start or settle consumes it, and an idle agent
 *    whose wake never comes turns idle after a 30 s grace (fallback timeout);
 *  - the derived state is written on every relevant event, changed or not;
 *  - inside tmux the OSC is wrapped in DCS passthrough with doubled ESC,
 *    same pattern as shell/wsstate.sh.
 *
 * The extension is pure event wiring on ExtensionAPI, so these tests drive it
 * through the recording fake pi (pi-fakes.ts) and intercept
 * process.stdout.write to read the escape sequences it emits.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { at } from "./assert-helpers.ts";
import { type FakeExtensionAPI, fakeExtensionAPI, fakeExtensionContext, loadExtension } from "./pi-fakes.ts";

/** Handlers see the live ExtensionContext; only .mode matters here. */
const TUI_CTX = fakeExtensionContext({ mode: "tui" });

/** Instantiate the extension against a fake pi; returns it with the captured handlers. */
async function loadWsstate(): Promise<FakeExtensionAPI> {
	const api = fakeExtensionAPI();
	await loadExtension("../wsstate.ts", api.pi);
	return api;
}

function fire(api: FakeExtensionAPI, event: string, payload?: unknown, ctx: ExtensionContext = TUI_CTX): void {
	assert.ok(api.handlers.has(event), `extension subscribed to ${event}`);
	api.emit(event, payload, ctx);
}

// Event payloads mirror what agent-session.js actually emits: args ride on
// the START event only; the END event has toolCallId/toolName/result/isError.
const timerStart = (toolCallId: string, action: string, seconds?: number | string) => ({
	type: "tool_execution_start",
	toolCallId,
	toolName: "timer",
	args: seconds === undefined ? { action } : { action, seconds },
});

const timerEnd = (toolCallId: string, isError = false) => ({
	type: "tool_execution_end",
	toolCallId,
	toolName: "timer",
	result: { content: [] },
	isError,
});

/** One full timer tool call: start (with args) then end (without). */
function timerCall(
	api: FakeExtensionAPI,
	id: string,
	action: string,
	seconds?: number | string,
	isError = false,
	ctx: ExtensionContext = TUI_CTX,
): void {
	fire(api, "tool_execution_start", timerStart(id, action, seconds), ctx);
	fire(api, "tool_execution_end", timerEnd(id, isError), ctx);
}

/** Must match WAKE_GRACE_MS in wsstate.ts. */
const WAKE_GRACE_MS = 30_000;

/** Fake Date and setTimeout so deadlines and the fallback timeout are driven by tick(). */
function mockClock(t: TestContext): (ms: number) => void {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	return (ms) => t.mock.timers.tick(ms);
}

const prompt = (type: "ui_prompt_start" | "ui_prompt_end", kind: string) => ({ type, reason: "ui_prompt", kind });

/**
 * Run fn while recording everything written to process.stdout. Writes still
 * reach the real stdout (the TAP reporter shares it); the returned array holds
 * the raw chunks for inspection.
 */
function captureStdout(fn: () => void): string[] {
	const chunks: string[] = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
		return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
	}) as typeof process.stdout.write;
	try {
		fn();
	} finally {
		process.stdout.write = original;
	}
	return chunks;
}

/** All wsstate values emitted while fn runs, in order, base64-decoded. */
function emitted(fn: () => void): string[] {
	const states: string[] = [];
	for (const chunk of captureStdout(fn)) {
		for (const match of chunk.matchAll(/SetUserVar=wsstate=([A-Za-z0-9+/=]+)\x07/g)) {
			states.push(Buffer.from(at(match, 1), "base64").toString());
		}
	}
	return states;
}

/** withEnv from kill-switch.test.ts: force one env var, restore afterwards. */
async function withEnv(name: string, value: string | undefined, fn: () => Promise<void>): Promise<void> {
	const prior = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	try {
		await fn();
	} finally {
		if (prior === undefined) delete process.env[name];
		else process.env[name] = prior;
	}
}

test("run lifecycle: busy from agent_start until agent_settled; agent_end is ignored", async () => {
	await withEnv("TMUX", undefined, async () => {
		const h = await loadWsstate();
		assert.deepEqual(emitted(() => fire(h, "session_start")), ["idle"]);
		assert.deepEqual(emitted(() => fire(h, "agent_start")), ["busy"]);
		// Retry / compaction / queued continuation may still follow agent_end,
		// so it must not end "busy" — the extension does not even listen.
		assert.equal(h.handlers.has("agent_end"), false, "agent_end must not drive wsstate");
		assert.deepEqual(emitted(() => fire(h, "agent_settled", { type: "agent_settled" })), ["idle"]);
		// Every event writes the derived state, unchanged or not.
		assert.deepEqual(emitted(() => fire(h, "agent_settled", { type: "agent_settled" })), ["idle"]);
		assert.deepEqual(emitted(() => fire(h, "session_start")), ["idle"]);
		assert.deepEqual(emitted(() => fire(h, "session_shutdown")), ["idle"]);
	});
});

test("a successful timer set parks the settled agent as waiting; the wake run consumes the park", async (t) => {
	await withEnv("TMUX", undefined, async () => {
		const tick = mockClock(t);
		const h = await loadWsstate();
		fire(h, "session_start");
		fire(h, "agent_start");
		// Armed mid-run: still busy.
		assert.deepEqual(emitted(() => timerCall(h, "t1", "set", 60)), ["busy"]);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
		// Expiry: the wake run starts a little later, within the grace.
		tick(60_000 + 5_000);
		assert.deepEqual(emitted(() => fire(h, "agent_start")), ["busy"]);
		// A quick wake run settles still inside the grace window: needs you.
		tick(5_000);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);
		assert.deepEqual(emitted(() => tick(10 * 60_000)), []);
	});
});

test("numeric-string seconds park like numbers — timer.ts gets them converted", async (t) => {
	await withEnv("TMUX", undefined, async () => {
		const tick = mockClock(t);
		const h = await loadWsstate();
		fire(h, "session_start");
		fire(h, "agent_start");
		timerCall(h, "t1", "set", "300");
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
		assert.deepEqual(emitted(() => tick(300_000 + WAKE_GRACE_MS)), ["idle"]);
	});
});

test("retries and continuations inside one run keep the park", async (t) => {
	await withEnv("TMUX", undefined, async () => {
		mockClock(t);
		const h = await loadWsstate();
		fire(h, "session_start");
		fire(h, "agent_start");
		timerCall(h, "t1", "set", 60);
		// auto-retry / compaction recovery / queued continuation: agent.continue()
		assert.deepEqual(emitted(() => fire(h, "agent_start")), ["busy"]);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
	});
});

test("a human-started run before the deadline keeps the park — timer.ts keeps the timer", async (t) => {
	await withEnv("TMUX", undefined, async () => {
		const tick = mockClock(t);
		const h = await loadWsstate();
		fire(h, "session_start");
		fire(h, "agent_start");
		timerCall(h, "t1", "set", 60);
		fire(h, "agent_settled");
		tick(10_000);
		assert.deepEqual(emitted(() => fire(h, "agent_start")), ["busy"]);
		tick(10_000);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
	});
});

test("a timer that expires mid-run (wake delivered as steer) leaves the settled agent idle at once", async (t) => {
	await withEnv("TMUX", undefined, async () => {
		const tick = mockClock(t);
		const h = await loadWsstate();
		fire(h, "session_start");
		fire(h, "agent_start");
		timerCall(h, "t1", "set", 60);
		tick(60_000 + 1_000);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);
		assert.deepEqual(emitted(() => tick(WAKE_GRACE_MS)), []);
	});
});

test("a lost wake turns into idle once the deadline grace passes", async (t) => {
	await withEnv("TMUX", undefined, async () => {
		const tick = mockClock(t);
		const h = await loadWsstate();
		fire(h, "session_start");
		fire(h, "agent_start");
		timerCall(h, "t1", "set", 60);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
		assert.deepEqual(emitted(() => tick(60_000 + WAKE_GRACE_MS - 1)), []);
		assert.deepEqual(emitted(() => tick(1)), ["idle"]);
	});
});

test("timer.ts's longest set (2147483 s) stays waiting — the fallback timeout must not overflow and fire at once", async () => {
	// Real timers: mock timers don't reproduce Node's clamp of a delay above
	// 2^31-1 ms to 1 ms. timer.ts accepts up to 2147483 s (and its refusal text
	// names exactly that value), so deadline + WAKE_GRACE_MS overflowed and the
	// fallback ended the park ~1 ms after the set.
	const h = await loadWsstate();
	fire(h, "session_start");
	fire(h, "agent_start");
	timerCall(h, "t1", "set", 2_147_483);
	try {
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
	} finally {
		fire(h, "session_shutdown"); // clears the (unref'd) fallback
	}
});

test("a later set replaces the deadline; cancel and session_shutdown end the park and its fallback", async (t) => {
	await withEnv("TMUX", undefined, async () => {
		const tick = mockClock(t);
		const h = await loadWsstate();
		fire(h, "session_start");

		fire(h, "agent_start");
		timerCall(h, "t1", "set", 60);
		timerCall(h, "t2", "set", 600);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
		assert.deepEqual(emitted(() => tick(60_000 + WAKE_GRACE_MS)), []);
		assert.deepEqual(emitted(() => tick(540_000)), ["idle"]);

		fire(h, "agent_start");
		timerCall(h, "t3", "set", 60);
		timerCall(h, "t4", "cancel");
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);
		assert.deepEqual(emitted(() => tick(60_000 + WAKE_GRACE_MS)), []);

		fire(h, "agent_start");
		timerCall(h, "t5", "set", 60);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["waiting"]);
		assert.deepEqual(emitted(() => fire(h, "session_shutdown")), ["idle"]);
		assert.deepEqual(emitted(() => tick(60_000 + WAKE_GRACE_MS)), []);
		fire(h, "session_start");
		assert.deepEqual(emitted(() => fire(h, "agent_start")), ["busy"]);
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);
	});
});

test("cancel disarms; errored, foreign, arg-less, seconds-less and stale timer calls never arm", async () => {
	await withEnv("TMUX", undefined, async () => {
		const h = await loadWsstate();
		fire(h, "session_start");

		fire(h, "agent_start");
		timerCall(h, "t1", "set", 60);
		timerCall(h, "t2", "cancel");
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);

		fire(h, "agent_start");
		timerCall(h, "t3", "set", 60, true);
		timerCall(h, "t3b", "set");
		timerCall(h, "t3c", "set", 0);
		fire(h, "tool_execution_start", { ...timerStart("t4", "set", 60), toolName: "bash" });
		fire(h, "tool_execution_end", { ...timerEnd("t4"), toolName: "bash" });
		fire(h, "tool_execution_start", { type: "tool_execution_start", toolCallId: "t5", toolName: "timer", args: undefined });
		fire(h, "tool_execution_end", timerEnd("t5"));
		fire(h, "tool_execution_end", timerEnd("t6-never-started"));
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);

		// A straggler start (call aborted before its end event) is cleared at the
		// next run start — its late end event must not arm anything.
		fire(h, "tool_execution_start", timerStart("t-stale", "set", 60));
		fire(h, "agent_start");
		fire(h, "tool_execution_end", timerEnd("t-stale"));
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);

		// Shutdown resets an armed park.
		fire(h, "agent_start");
		timerCall(h, "t7", "set", 60);
		fire(h, "agent_settled");
		assert.deepEqual(emitted(() => fire(h, "session_shutdown")), ["idle"]);
	});
});

test("outside the TUI a successful set arms nothing — timer blocked, the wait is already over", async () => {
	await withEnv("TMUX", undefined, async () => {
		const h = await loadWsstate();
		fire(h, "session_start");
		fire(h, "agent_start");
		timerCall(h, "t1", "set", 60, false, fakeExtensionContext({ mode: "print" }));
		assert.deepEqual(emitted(() => fire(h, "agent_settled")), ["idle"]);
	});
});

test("an open dialog is blocked — over busy and waiting; custom overlays never block", async () => {
	await withEnv("TMUX", undefined, async () => {
		const h = await loadWsstate();
		fire(h, "session_start");

		fire(h, "agent_start");
		assert.deepEqual(emitted(() => fire(h, "ui_prompt_start", prompt("ui_prompt_start", "confirm"))), ["blocked"]);
		assert.deepEqual(emitted(() => fire(h, "ui_prompt_end", prompt("ui_prompt_end", "confirm"))), ["busy"]);

		// e.g. the Agent watch view: an overlay, not a question.
		assert.deepEqual(emitted(() => fire(h, "ui_prompt_start", prompt("ui_prompt_start", "custom"))), []);
		assert.deepEqual(emitted(() => fire(h, "ui_prompt_end", prompt("ui_prompt_end", "custom"))), []);

		timerCall(h, "t1", "set", 60);
		fire(h, "agent_settled");
		assert.deepEqual(emitted(() => fire(h, "ui_prompt_start", prompt("ui_prompt_start", "select"))), ["blocked"]);
		assert.deepEqual(emitted(() => fire(h, "ui_prompt_end", prompt("ui_prompt_end", "select"))), ["waiting"]);
		fire(h, "session_shutdown");
	});
});

test("escape sequence: bare OSC outside tmux, DCS passthrough with doubled ESC inside", async () => {
	const osc = `\x1b]1337;SetUserVar=wsstate=${Buffer.from("busy").toString("base64")}\x07`;
	const busyChunk = async (): Promise<string | undefined> => {
		const h = await loadWsstate();
		return captureStdout(() => fire(h, "agent_start")).find((c) => c.includes("SetUserVar=wsstate"));
	};

	await withEnv("TMUX", undefined, async () => {
		assert.equal(await busyChunk(), osc, "bare OSC 1337 outside tmux");
	});
	await withEnv("TMUX", "/tmp/tmux-1000/default,42,0", async () => {
		// Same wrap as shell/wsstate.sh: \ePtmux; + OSC with every ESC doubled + \e\\
		assert.equal(await busyChunk(), `\x1bPtmux;${osc.replace(/\x1b/g, "\x1b\x1b")}\x1b\\`, "DCS passthrough inside tmux");
	});
});
