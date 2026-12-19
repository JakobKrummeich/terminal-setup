/**
 * pi-fakes.ts — the fakes themselves: neutral defaults, overrides that replace
 * only their key, recorded registrations/calls, and the extension loader.
 *
 * COMPLETENESS is not tested here: the fakes are typed literals without a cast,
 * so a missing pi member fails check.sh's typecheck in pi-fakes.ts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createTestSession } from "./harness.ts";
import {
	FAKE_SESSION_ID,
	fakeExtensionAPI,
	fakeExtensionContext,
	fakeModelRegistry,
	fakeSessionManager,
	fakeUI,
	loadExtension,
	TEST_FAST_MODEL,
	TEST_MODEL,
	testFastModel,
	testModel,
} from "./pi-fakes.ts";

test("testModel/testFastModel resolve TEST_MODEL/TEST_FAST_MODEL from pi's catalog", () => {
	assert.deepEqual([testModel().provider, testModel().id], [...TEST_MODEL]);
	assert.deepEqual([testFastModel().provider, testFastModel().id], [...TEST_FAST_MODEL]);
	assert.notEqual(testModel().id, testFastModel().id, "two distinct models");
});

/** What a context's mode and UI queries answer: the observable part of pi's no-UI context. */
async function noUIAnswers(ctx: ExtensionContext) {
	let customFactoryCalls = 0;
	const custom = await ctx.ui.custom(() => {
		customFactoryCalls++;
		return undefined as never;
	});
	return {
		mode: ctx.mode,
		hasUI: ctx.hasUI,
		confirm: await ctx.ui.confirm("title", "message"),
		select: await ctx.ui.select("title", ["a"]),
		input: await ctx.ui.input("title"),
		editor: await ctx.ui.editor("title"),
		custom,
		customFactoryCalls,
		editorText: ctx.ui.getEditorText(),
		toolsExpanded: ctx.ui.getToolsExpanded(),
		allThemes: ctx.ui.getAllThemes(),
		theme: ctx.ui.getTheme("dark"),
		setTheme: ctx.ui.setTheme("dark"),
		editorComponent: ctx.ui.getEditorComponent(),
	};
}

test("fakeExtensionContext: mode and UI answer like a real print-mode session's no-UI context", async () => {
	// The oracle is pi itself: a real session bound without a UI (harness.ts), print mode.
	const real = await createTestSession({ extensionPaths: [], script: [] });
	try {
		const expected = await noUIAnswers(real.session.extensionRunner.createContext());
		assert.deepEqual(await noUIAnswers(fakeExtensionContext()), expected);
	} finally {
		real.dispose();
	}
});

test("fakeExtensionContext: least-privilege, side-effect-free defaults", () => {
	const ctx = fakeExtensionContext();
	assert.equal(ctx.isProjectTrusted(), false, "untrusted unless a test says otherwise");
	assert.ok(ctx.sessionManager.getSessionId(), "a session id: lib/child-session.ts and child-reopen.ts read it");
	assert.equal(ctx.sessionManager.getSessionDir(), "", "empty dir: no agent-runs rows by accident");
	assert.equal(ctx.modelRegistry.find(...TEST_MODEL), undefined, "the registry knows no model");
	assert.equal(ctx.ui.theme.fg("accent", "plain"), "plain", "identity theme");
});

test("fakeExtensionContext: an override replaces only its key", () => {
	const ctx = fakeExtensionContext({ cwd: "/somewhere", isProjectTrusted: () => true });
	assert.equal(ctx.cwd, "/somewhere");
	assert.equal(ctx.isProjectTrusted(), true);
	assert.equal(ctx.sessionManager.getSessionId(), FAKE_SESSION_ID, "untouched key keeps its default");
	assert.equal(ctx.hasUI, false);
});

test("collaborator fakes: an override replaces one member, the rest stay neutral", () => {
	const notes: string[] = [];
	const ui = fakeUI({ notify: (message) => void notes.push(message) });
	ui.notify("hello");
	ui.setStatus("key", "ignored");
	assert.deepEqual(notes, ["hello"]);

	const sessionManager = fakeSessionManager({ getSessionId: () => "parent-sid" });
	assert.equal(sessionManager.getSessionId(), "parent-sid");
	assert.equal(sessionManager.getSessionFile(), undefined);

	const registry = fakeModelRegistry({ find: () => testModel(), hasConfiguredAuth: () => true });
	assert.equal(registry.find("any", "thing")?.id, TEST_MODEL[1]);
	assert.equal(registry.hasConfiguredAuth(testModel()), true);
	assert.equal(registry.isUsingOAuth(testModel()), false);
});

test("fakeModelRegistry: an unscripted LLM call throws and names the member", () => {
	const registry = fakeModelRegistry();
	assert.throws(() => registry.complete(testModel(), { messages: [] }), /complete\(\) is not scripted/);
	assert.throws(() => registry.streamSimple(testModel(), { messages: [] }), /streamSimple\(\) is not scripted/);
});

test("fakeExtensionAPI: registrations are recorded", () => {
	const api = fakeExtensionAPI();
	const resolver = () => undefined;
	api.pi.registerCommand("hello", { description: "says hello", handler: async () => {} });
	api.pi.registerShortcut("f2", { handler: () => {} });
	api.pi.registerToolRenderer(resolver);
	api.pi.registerTool({
		name: "probe",
		label: "Probe",
		description: "a probe tool",
		parameters: { type: "object", properties: {} } as never,
		execute: async () => ({ content: [], details: undefined }),
	});

	assert.deepEqual([...api.tools.keys()], ["probe"]);
	assert.equal(api.commands.get("hello")?.description, "says hello");
	assert.deepEqual([...api.shortcuts.keys()], ["f2"]);
	assert.deepEqual(api.toolRenderers, [resolver]);
	assert.deepEqual(api.calls, ["registerCommand", "registerShortcut", "registerToolRenderer", "registerTool"]);
});

test("fakeExtensionAPI: fire-and-forget members are recorded no-ops, queries are neutral", async () => {
	const api = fakeExtensionAPI();
	api.pi.appendUsage({} as never);
	api.pi.appendEntry("custom-type", { any: "data" });
	api.pi.sendUserMessage("wake up");
	assert.deepEqual(api.calls, ["appendUsage", "appendEntry", "sendUserMessage"]);

	assert.deepEqual(api.pi.getActiveTools(), []);
	assert.equal(api.pi.getSessionName(), undefined);
	assert.equal(api.pi.getThinkingLevel(), "off");
	assert.deepEqual(api.calls, ["appendUsage", "appendEntry", "sendUserMessage"], "queries are not recorded");
	assert.equal((await api.pi.exec("true", [])).code, 0);
});

test("fakeExtensionAPI: pi.events is a working bus whose use is recorded", () => {
	const api = fakeExtensionAPI();
	const received: unknown[] = [];
	const unsubscribe = api.pi.events.on("channel", (data) => void received.push(data));
	api.pi.events.emit("channel", "first");
	unsubscribe();
	api.pi.events.emit("channel", "after unsubscribe");
	assert.deepEqual(received, ["first"]);
	assert.deepEqual(api.calls, ["events.on", "events.emit", "events.emit"]);
});

test("fakeExtensionAPI: handlers are kept per event, emit runs them in order, unsubscribe removes one", () => {
	const api = fakeExtensionAPI();
	const seen: string[] = [];
	api.pi.on("before_agent_start", () => void seen.push("first"));
	const unsubscribe = api.pi.on("before_agent_start", (_event, ctx) => {
		seen.push(`second cwd=${ctx.cwd}`);
		return { systemPrompt: "from the second handler" };
	});

	const ctx = fakeExtensionContext({ cwd: "/emit" });
	const result = api.emit("before_agent_start", { type: "before_agent_start" }, ctx);
	assert.deepEqual(result, { systemPrompt: "from the second handler" }, "the last handler's result");
	assert.deepEqual(seen, ["first", "second cwd=/emit"]);
	assert.equal(api.emit("agent_end"), undefined, "no handler registered: undefined");

	unsubscribe();
	assert.equal(api.handlers.get("before_agent_start")?.length, 1);
	assert.deepEqual(api.calls, ["on", "on"]);
});

test("fakeExtensionAPI: an override replaces that member whole", () => {
	const sent: string[] = [];
	const api = fakeExtensionAPI({ sendUserMessage: (content) => void sent.push(String(content)) });
	api.pi.sendUserMessage("scripted");
	api.pi.appendUsage({} as never);
	assert.deepEqual(sent, ["scripted"]);
	assert.deepEqual(api.calls, ["appendUsage"], "the override does its own bookkeeping");
});

/** A throwaway extension module on disk; returns its absolute path. */
function writeExtension(source: string): string {
	const file = path.join(mkdtempSync(path.join(tmpdir(), "pi-fakes-ext-")), "extension.mjs");
	writeFileSync(file, source);
	return file;
}

const REGISTERS_SESSION_START = 'pi.on("session_start", () => "started");';

test("loadExtension: runs a module's default-exported factory against pi", async () => {
	const api = fakeExtensionAPI();
	await loadExtension(writeExtension(`export default (pi) => { ${REGISTERS_SESSION_START} };`), api.pi);
	assert.equal(api.emit("session_start"), "started");
});

test("loadExtension: unwraps the interop shape ({ default: { default: fn } })", async () => {
	const api = fakeExtensionAPI();
	const wrapped = `export default { default: (pi) => { ${REGISTERS_SESSION_START} } };`;
	await loadExtension(writeExtension(wrapped), api.pi);
	assert.equal(api.emit("session_start"), "started");
});

test("loadExtension: the factory runs on every call, the module is evaluated once", async () => {
	// The module counts its own top-level evaluations on globalThis.
	const counter = `__piFakesEvaluations_${process.pid}`;
	const evaluations = () => (globalThis as Record<string, unknown>)[counter];
	const file = writeExtension(
		`globalThis.${counter} = (globalThis.${counter} ?? 0) + 1;\n` +
			`export default (pi) => { ${REGISTERS_SESSION_START} };`,
	);
	const api = fakeExtensionAPI();
	await loadExtension(file, api.pi);
	await loadExtension(file, api.pi);
	assert.equal(api.handlers.get("session_start")?.length, 2, "the factory ran twice");
	assert.equal(evaluations(), 1, "node's module cache: one evaluation");
});

test("loadExtension: a module without an extension factory fails loudly", async () => {
	await assert.rejects(loadExtension(writeExtension("export const nothing = 1;"), fakeExtensionAPI().pi), /no default-exported extension factory/);
});

test("loadExtension: loads a real extension by its path relative to test/", async () => {
	const api = fakeExtensionAPI();
	await loadExtension("../caveman-prompt.ts", api.pi);
	assert.deepEqual([...api.handlers.keys()], ["before_agent_start"]);
});
