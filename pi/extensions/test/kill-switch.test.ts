/**
 * Kill-switch env vars for the context-cap impact study (~/context-cap-study/plan.html,
 * work item 1): a non-empty PI_SUBAGENT_DISABLE / PI_EXPLORE_DISABLE makes the
 * subagent / explore extension register NOTHING — no tool, no shortcut, no event
 * handlers — in main and child sessions alike (the bail precedes the child-session
 * branches, so one code path covers both). The one exception is display-only: the
 * compact call-row renderer (lib/tool-call-render.ts) precedes the bail, so a
 * resumed session's old calls still render compactly.
 *
 * The extensions read the env inside their default export (call time, not module
 * load), so these tests toggle process.env per load (the module itself is
 * evaluated once) against a fake ExtensionAPI that records every registration.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_TOOL, EXPLORE_TOOL } from "../lib/child-session.ts";
import { type FakeExtensionAPI, fakeExtensionAPI, loadExtension } from "./pi-fakes.ts";

/** Run an extension's factory against a fresh recording pi (pi-fakes.ts). */
async function load(modulePath: string): Promise<FakeExtensionAPI> {
	const recorded = fakeExtensionAPI();
	await loadExtension(modulePath, recorded.pi);
	return recorded;
}

const SUBAGENT = "../subagent.ts";
const EXPLORE = "../explore.ts";

/**
 * Run fn with one env var forced to a value (undefined = unset), restoring the
 * prior value afterwards — the suite shares one process.env with other tests.
 */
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

test("PI_SUBAGENT_DISABLE set → subagent extension registers nothing", async () => {
	await withEnv("PI_SUBAGENT_DISABLE", "1", async () => {
		const recorded = await load(SUBAGENT);
		assert.deepEqual([...recorded.tools.keys()], []);
		assert.deepEqual([...recorded.shortcuts.keys()], []);
		assert.deepEqual([...recorded.commands.keys()], []);
		assert.deepEqual([...recorded.handlers.keys()], []);
		assert.equal(recorded.toolRenderers.length, 1, "display-only call-row renderer");
	});
});

test("PI_SUBAGENT_DISABLE unset → subagent extension registers Agent tool + watch shortcut", async () => {
	await withEnv("PI_SUBAGENT_DISABLE", undefined, async () => {
		const recorded = await load(SUBAGENT);
		assert.deepEqual([...recorded.tools.keys()], [AGENT_TOOL]);
		assert.equal(recorded.shortcuts.size, 1, "watch shortcut registered");
	});
});

test("PI_SUBAGENT_DISABLE empty string counts as unset (non-empty semantics)", async () => {
	await withEnv("PI_SUBAGENT_DISABLE", "", async () => {
		const recorded = await load(SUBAGENT);
		assert.deepEqual([...recorded.tools.keys()], [AGENT_TOOL]);
	});
});

test("PI_EXPLORE_DISABLE set → explore extension registers nothing", async () => {
	await withEnv("PI_EXPLORE_DISABLE", "1", async () => {
		const recorded = await load(EXPLORE);
		assert.deepEqual([...recorded.tools.keys()], []);
		assert.deepEqual([...recorded.shortcuts.keys()], []);
		assert.deepEqual([...recorded.commands.keys()], []);
		assert.deepEqual([...recorded.handlers.keys()], []);
		assert.equal(recorded.toolRenderers.length, 1, "display-only call-row renderer");
	});
});

test("PI_EXPLORE_DISABLE unset → explore extension registers Explore tool", async () => {
	await withEnv("PI_EXPLORE_DISABLE", undefined, async () => {
		const recorded = await load(EXPLORE);
		assert.deepEqual([...recorded.tools.keys()], [EXPLORE_TOOL]);
	});
});
