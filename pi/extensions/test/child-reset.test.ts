/**
 * lib/child-session.ts resetChildState — subagent.ts's session_shutdown teardown
 * (/new, /resume, /fork, /reload, quit). It must DISPOSE every live child, not
 * just forget it: a forgotten child session keeps its pi cache warmer (default
 * mode "idle") replaying billed requests for up to 30 min and appending `usage`
 * entries to its session file — a second writer once a resume_id reopens that
 * same file from disk.
 *
 * Records are stubs: resetChildState only reads session.dispose().
 */

import assert from "node:assert/strict";
import test from "node:test";
import { liveChildren, resetChildState } from "../lib/child-session.ts";
import type { ChildRecord } from "../lib/child-types.ts";

function addStubChild(id: string, disposed: string[], throwOnDispose = false): void {
	const session = {
		dispose: () => {
			disposed.push(id);
			if (throwOnDispose) throw new Error(`dispose ${id} failed`);
		},
	};
	liveChildren.set(id, { id, running: id === "running", session } as unknown as ChildRecord);
}

test("resetChildState disposes every live child (finished and running) and empties the registry", () => {
	const disposed: string[] = [];
	addStubChild("finished", disposed);
	addStubChild("running", disposed);
	resetChildState();
	assert.deepEqual(disposed, ["finished", "running"]);
	assert.equal(liveChildren.size, 0);
});

test("a throwing dispose neither stops the teardown nor escapes it", () => {
	const disposed: string[] = [];
	addStubChild("c0", disposed, true);
	addStubChild("c1", disposed);
	assert.doesNotThrow(() => resetChildState());
	assert.deepEqual(disposed, ["c0", "c1"]);
	assert.equal(liveChildren.size, 0);
});
