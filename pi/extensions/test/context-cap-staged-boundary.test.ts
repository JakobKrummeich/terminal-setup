/** Staged context-cap markers are transactional with their originating turn. */
process.env.CONTEXT_CAP_SOFT = "5";
process.env.CONTEXT_CAP_HARD = "50";

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { contextCapDir } from "../lib/agent-dir.ts";
import { CONTEXT_CAP_TOOL_NAME } from "../lib/env.ts";
import { assistantMessage } from "./btw-fakes.ts";
import {
	type FakeExtensionAPI,
	fakeExtensionAPI,
	fakeExtensionToolContext,
	fakeModelRegistry,
	fakeSessionManager,
	fakeUI,
	loadExtension,
	testModel,
} from "./pi-fakes.ts";

interface BoundExtension {
	emit: FakeExtensionAPI["emit"];
	tool: ToolDefinition<any, any, any>;
	notifications: string[];
	statuses: string[];
	ctx: ExtensionToolContext;
	sessionId: string;
}

function assistant(id: string, stopReason: "toolUse" | "stop", totalTokens: number) {
	return {
		role: "assistant",
		content:
			stopReason === "toolUse"
				? [{ type: "toolCall", id: `call-${id}`, name: "read", arguments: { path: id } }]
				: [{ type: "text", text: id }],
		stopReason,
		usage: { totalTokens },
		timestamp: Date.now(),
	};
}

function boundary(message: unknown, outcome = "completed") {
	return { type: "turn_end", message, toolResults: [{}], outcome, entries: [], context: {}, continue: false };
}

async function bindExtension(): Promise<BoundExtension> {
	const notifications: string[] = [];
	const statuses: string[] = [];
	const sessionId = `staged-boundary-${process.pid}-${Math.random().toString(16).slice(2)}`;
	const api = fakeExtensionAPI();
	await loadExtension("../context-cap.ts", api.pi);
	const tool = api.tools.get(CONTEXT_CAP_TOOL_NAME);
	assert.ok(tool, "context_handoff tool registered");
	const ctx = fakeExtensionToolContext({
		model: { ...testModel(), id: "test-model", provider: "test" },
		modelRegistry: fakeModelRegistry({
			complete: async () => assistantMessage("## Current Task\nMachine draft."),
		}),
		signal: new AbortController().signal,
		getContextUsage: () => ({ tokens: 60, contextWindow: 1_000_000, percent: 0 }),
		sessionManager: fakeSessionManager({ getSessionId: () => sessionId }),
		ui: fakeUI({
			setStatus: (_key, status) => void statuses.push(String(status)),
			notify: (message) => void notifications.push(message),
		}),
	});
	return { emit: api.emit, tool, notifications, statuses, ctx, sessionId };
}

async function stageHardSwap(bound: BoundExtension) {
	const messageEnd = (event: unknown, ctx: ExtensionToolContext) => bound.emit("message_end", event, ctx);
	const turnEnd = (event: unknown, ctx: ExtensionToolContext) => bound.emit("turn_end", event, ctx);
	const first = assistant("first", "toolUse", 60);
	const grace = assistant("grace", "toolUse", 60);
	const source = assistant("source", "toolUse", 60);
	await messageEnd({ type: "message_end", message: first }, bound.ctx);
	await turnEnd(boundary(first), bound.ctx);
	await messageEnd({ type: "message_end", message: grace }, bound.ctx);
	await turnEnd(boundary(grace), bound.ctx);
	await messageEnd({ type: "message_end", message: source }, bound.ctx);
	return source;
}

async function finishPreservedCycle(bound: BoundExtension) {
	const message = assistant("recovery", "toolUse", 10);
	await bound.emit("message_end", { type: "message_end", message }, bound.ctx);
	const toolResult = await bound.tool.execute(
		"handoff",
		{ markdown: "## Current Task\nRecover safely." },
		undefined,
		undefined,
		bound.ctx,
	);
	assert.notEqual(toolResult.isError, true, "discarding stage must preserve armed handoff cycle");
	return await bound.emit("turn_end", boundary(message), bound.ctx);
}

function cleanup(bound: BoundExtension) {
	const dir = contextCapDir();
	try {
		for (const name of fs.readdirSync(dir)) {
			if (name.startsWith(`${bound.sessionId}-`)) fs.rmSync(path.join(dir, name), { force: true });
		}
	} catch {
		// best-effort cleanup: the handoff dir may not exist
	}
}

for (const failure of ["aborted outcome", "error outcome", "aborted signal"] as const) {
	test(`abort during tool execution: staged hard swap is discarded on ${failure}; cycle recovers`, async () => {
		const bound = await bindExtension();
		try {
			const source = await stageHardSwap(bound);
			if (failure === "aborted signal") bound.ctx.signal = AbortSignal.abort();
			const outcome = failure === "error outcome" ? "error" : failure === "aborted outcome" ? "aborted" : "completed";
			const rejected = await bound.emit("turn_end", boundary(source, outcome), bound.ctx);
			assert.equal(rejected, undefined, "bad boundary must request no continuation or entries");
			assert.equal(bound.notifications.filter((text) => text.includes("context swapped")).length, 0);
			assert.equal(bound.statuses.filter((status) => status.startsWith("swapped/")).length, 0);

			bound.ctx.signal = new AbortController().signal;
			const recovered = (await finishPreservedCycle(bound)) as { entries?: unknown[]; continue?: boolean };
			assert.equal(recovered.continue, true);
			assert.equal(recovered.entries?.length, 1, "later valid boundary commits one marker");
			assert.equal(bound.notifications.filter((text) => text.includes("context swapped")).length, 1);
			assert.equal(bound.statuses.filter((status) => status.startsWith("swapped/")).length, 1);
		} finally {
			cleanup(bound);
		}
	});
}

test("staged swap ignores a mismatched boundary without resetting its cycle", async () => {
	const bound = await bindExtension();
	try {
		await stageHardSwap(bound);
		const other = assistant("other", "stop", 10);
		const rejected = await bound.emit("turn_end", boundary(other), bound.ctx);
		assert.equal(rejected, undefined, "mismatched boundary must request no continuation or entries");

		const recovered = (await finishPreservedCycle(bound)) as { entries?: unknown[]; continue?: boolean } | undefined;
		assert.equal(recovered?.continue, true);
		assert.equal(recovered?.entries?.length, 1);
		assert.equal(bound.notifications.filter((text) => text.includes("context swapped")).length, 1);
		assert.equal(bound.statuses.filter((status) => status.startsWith("swapped/")).length, 1);
	} finally {
		cleanup(bound);
	}
});
