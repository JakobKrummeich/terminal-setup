/**
 * timer.ts WakeTimer: the stranded-wake-up bookkeeping behind interactive timers.
 *
 * timer.test.ts drives real sessions and covers the happy path, including ONE
 * re-send after the settle race. What it cannot reach deterministically, and what
 * is pinned here against a fake ExtensionAPI (pi-fakes.ts) with mocked timers:
 *  - the re-send BOUND (MAX_WAKE_RESENDS = 3). Without it, a wake-up that never
 *    shows up in a message_start (e.g. its text rewritten on the way in) would
 *    start a new agent run on every settle, forever;
 *  - what counts as delivery: only a USER message carrying the exact wake text;
 *  - a send that throws (at expiry or on re-send) gives up instead of retrying.
 * Also here (direct tool calls, both modes): a `seconds` beyond setTimeout's
 * range is refused instead of firing at once.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionMode } from "./harness.ts";
import { fakeExtensionAPI, fakeExtensionToolContext, loadExtension } from "./pi-fakes.ts";

const WAKE = 'Timer "t1" expired. Continue your task.';

/** timer.ts on a fake pi: keeps handlers + the tool, records (or throws on) sendUserMessage. */
async function loadTimer(throwOnSend: (attempt: number) => boolean = () => false) {
	const sends: Array<{ text: string; deliverAs?: string }> = [];
	let attempts = 0;
	const api = fakeExtensionAPI({
		sendUserMessage: (text, options) => {
			attempts++;
			if (throwOnSend(attempts)) throw new Error("send failed");
			sends.push({ text: String(text), deliverAs: options?.deliverAs });
		},
	});
	await loadExtension("../timer.ts", api.pi);
	const timer = api.tools.get("timer");
	assert.ok(timer, "timer tool registered");
	/** Call the timer tool directly; `mode` is ctx.mode ("tui" = interactive). */
	const execute = (params: unknown, mode: ExtensionMode) =>
		timer.execute("call-1", params, undefined, undefined, fakeExtensionToolContext({ mode }));
	return {
		sends,
		attempts: () => attempts,
		settle: () => api.emit("agent_settled"),
		messageStart: (message: unknown) => api.emit("message_start", { message }),
		run: async (params: unknown, mode: ExtensionMode) =>
			(await execute(params, mode)) as { content: Array<{ text: string }>; isError?: boolean },
		/** Interactive `set` for 1 s, then let it expire (mocked clock). */
		async armAndExpire(t: TestContext) {
			await execute({ action: "set", name: "t1", seconds: 1 }, "tui");
			t.mock.timers.tick(1000);
		},
	};
}

/** loadTimer on a mocked clock, with timer.ts's console.warn silenced. */
function loadMockedTimer(t: TestContext, throwOnSend?: (attempt: number) => boolean) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	t.mock.method(console, "warn", () => {});
	return loadTimer(throwOnSend);
}

test("a settle with no expired timer sends nothing", async (t) => {
	const stub = await loadMockedTimer(t);
	stub.settle();
	assert.deepEqual(stub.sends, []);
});

test("a wake-up never seen entering a run is re-sent at most 3 times, then dropped", async (t) => {
	const stub = await loadMockedTimer(t);
	await stub.armAndExpire(t);
	assert.deepEqual(stub.sends, [{ text: WAKE, deliverAs: "steer" }], "expiry steers the wake-up once");
	for (let i = 0; i < 6; i++) stub.settle();
	assert.equal(stub.sends.length, 4, "1 expiry send + MAX_WAKE_RESENDS (3) re-sends, never more");
	assert.ok(stub.sends.every((s) => s.text === WAKE && s.deliverAs === "steer"));
});

test("only a user message carrying the exact wake text counts as delivered", async (t) => {
	const stub = await loadMockedTimer(t);
	await stub.armAndExpire(t);

	stub.messageStart({ role: "assistant", content: [{ type: "text", text: WAKE }] });
	stub.settle();
	assert.equal(stub.sends.length, 2, "an assistant echo is not delivery: re-sent");

	stub.messageStart({ role: "user", content: 'Timer "other" expired. Continue your task.' });
	stub.settle();
	assert.equal(stub.sends.length, 3, "another timer's text is not delivery: re-sent");

	stub.messageStart({ role: "user", content: [{ type: "text", text: WAKE }] });
	stub.settle();
	stub.settle();
	assert.equal(stub.sends.length, 3, "delivered: the settle ends the wake cycle, nothing re-sent");
});

test("a wake-up whose expiry send throws is not retried on settle", async (t) => {
	const stub = await loadMockedTimer(t, (attempt) => attempt === 1);
	await stub.armAndExpire(t);
	stub.settle();
	stub.settle();
	assert.equal(stub.attempts(), 1, "no re-send after a failed expiry send");
});

test("a re-send that throws ends the wake cycle — no further attempts", async (t) => {
	const stub = await loadMockedTimer(t, (attempt) => attempt === 2);
	await stub.armAndExpire(t);
	stub.settle(); // re-send #1 throws
	stub.settle();
	stub.settle();
	assert.equal(stub.attempts(), 2, "expiry send + the one failed re-send");
});

// Real timers on purpose: Node clamps a setTimeout delay above 2^31-1 ms (~24.8
// days) to 1 ms, and the mocked clock does not reproduce that clamp.
for (const mode of ["tui", "print"] as const) {
	test(`${mode}: seconds beyond setTimeout's range is refused, never fired at once`, async () => {
		const stub = await loadTimer();
		const result = await stub.run({ action: "set", name: "month", seconds: 3_000_000 }, mode);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(result.isError, true, `expected a refusal, got: ${JSON.stringify(result)}`);
		assert.match(result.content[0]?.text ?? "", /at most 2147483/);
		assert.deepEqual(stub.sends, [], "no wake-up may fire");
	});
}
