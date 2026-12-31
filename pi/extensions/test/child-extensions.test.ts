/**
 * Which extensions a spawned child session loads (lib/child-create.ts,
 * childResourceLoader).
 *
 * createAgentSession does not inherit the parent process's CLI flags: called bare
 * it auto-discovers <agentDir>/extensions and <cwd>/.pi/extensions. That is wrong
 * wherever the parent deliberately ran with `-ne -e <paths>`: the podman-hands
 * devcontainer setup (devcontainer/start-devcontainer.sh) starts host pi that way
 * so every file/shell tool executes inside the container, and a bare child would
 * silently fall back to pi's builtin bash/read/write/edit and act on the HOST,
 * outside the sandbox. The launcher exports PI_CHILD_EXTENSIONS with the same
 * paths; the child must then load exactly those and nothing else.
 *
 * Observed through the real runChildTool: the child's LLM call carries the tool
 * list, so a marker tool registered by an extension proves which set was loaded.
 *
 * The listed extensions must also load INSIDE the child-session scope
 * (runInChildSession): their child guards (inChildSession/childSessionInfo) only
 * see it during load/bind. Loaded outside it, podman-hands children lost their
 * delegate contract and wrote wsstate escapes into the parent's terminal
 * (wezterm showed "needs you" mid-subagent call).
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Children resolve their agent dir and session dir from the environment; point
// both at temp dirs so tests never load the live ~/.pi/agent extensions.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "pi-childext-agentdir-"));
process.env.PI_CODING_AGENT_SESSION_DIR = mkdtempSync(path.join(tmpdir(), "pi-childext-sessions-"));
// No remote model-catalog refresh: its keep-alive TLS sockets outlive the tests
// and hang the test process.
process.env.PI_OFFLINE = "1";

import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { initTheme, ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { liveChildren, runChildTool } from "../lib/child-session.ts";
import { sleep, textStep, type ResponseStep } from "./harness.ts";
import { fakeExtensionContext, fakeModelRegistry, fakeUI, TEST_MODEL, testModel } from "./pi-fakes.ts";

const EXT_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

/** Registered by the extension the launcher lists in PI_CHILD_EXTENSIONS. */
const MARKER_EXPLICIT = "marker_explicit";
/** Registered by an extension sitting in the auto-discovered <agentDir>/extensions. */
const MARKER_DISCOVERED = "marker_discovered";

/**
 * Write an extension registering one no-op tool, and return its path. The tool's
 * presence in the child's tool list is the only thing under observation.
 */
function writeMarkerExtension(dir: string, toolName: string): string {
	mkdirSync(dir, { recursive: true });
	// Generated outside the repo, so the bare "typebox" import only resolves if a
	// node_modules is reachable by walking up from the file — test/run.sh builds
	// exactly such a symlink farm next to the extensions.
	try {
		symlinkSync(path.join(EXT_DIR, "node_modules"), path.join(dir, "node_modules"));
	} catch {
		// already linked (second extension in the same dir)
	}
	const file = path.join(dir, `${toolName}.ts`);
	writeFileSync(
		file,
		`import { Type } from "typebox";
export default function (pi) {
	pi.registerTool({
		name: ${JSON.stringify(toolName)},
		label: ${JSON.stringify(toolName)},
		description: "test marker",
		parameters: Type.Object({}),
		async execute() {
			return { content: [], details: {} };
		},
	});
}
`,
	);
	return file;
}

const explicitExtension = writeMarkerExtension(
	mkdtempSync(path.join(tmpdir(), "pi-childext-explicit-")),
	MARKER_EXPLICIT,
);
writeMarkerExtension(path.join(process.env.PI_CODING_AGENT_DIR, "extensions"), MARKER_DISCOVERED);

// The children's rendering path (ChildView) needs an initialized theme.
initTheme(undefined, false);

const CHILD_OPTIONS = {
	kind: "explorer",
	busyGroup: "child-extensions-test",
	// Extension tools are inactive unless allowlisted; both markers are listed so
	// the tool list reflects which extension actually registered its tool.
	tools: [MARKER_EXPLICIT, MARKER_DISCOVERED],
	excludeTools: [],
};

/** What one child LLM call was given. */
interface ChildCall {
	tools: string[];
	systemPrompt: string;
}

/**
 * Fake ExtensionContext whose model runtime answers with one scripted text reply
 * and records the tool names and system prompt each LLM call was given.
 */
async function makeCtx(calls: ChildCall[]): Promise<ExtensionContext> {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-childext-cwd-"));
	const runtime = await ModelRuntime.create({
		authPath: path.join(dir, "auth.json"),
		modelsPath: path.join(dir, "models.json"),
	});
	runtime.setRuntimeApiKey(TEST_MODEL[0], "test-key-not-used");
	(runtime as unknown as { streamSimple: unknown }).streamSimple = (m: any, context: any) => {
		calls.push({
			tools: getCurrentTools(context.messages).map((tool: { name: string }) => tool.name),
			systemPrompt: getCurrentSystemPrompt(context.messages) ?? "",
		});
		const scripted = textStep("done") as ResponseStep;
		const stream = createAssistantMessageEventStream();
		void (async () => {
			const output: any = {
				role: "assistant",
				content: [],
				api: m.api,
				provider: m.provider,
				model: m.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "pending",
				timestamp: Date.now(),
			};
			stream.push({ type: "start", partial: output });
			await sleep(20);
			output.content = [{ type: "text", text: (scripted as { text: string }).text }];
			output.stopReason = "stop";
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		})();
		return stream;
	};
	return fakeExtensionContext({
		cwd: dir,
		model: testModel(),
		thinkingLevel: "off",
		modelRegistry: fakeModelRegistry({ runtime }),
		// A failed extension load would otherwise only be notified and swallowed,
		// leaving a missing marker tool to look like the behaviour under test.
		ui: fakeUI({
			notify: (message) => {
				throw new Error(message);
			},
		}),
	});
}

/** The freshly spawned child's first LLM call; `prepare` adjusts the fake parent ctx first. */
async function spawnChild(
	options: typeof CHILD_OPTIONS & { contract?: string } = CHILD_OPTIONS,
	prepare?: (ctx: ExtensionContext) => void,
): Promise<ChildCall> {
	const calls: ChildCall[] = [];
	const ctx = await makeCtx(calls);
	prepare?.(ctx);
	try {
		await runChildTool({ prompt: "which extensions do you have?" }, options, undefined, undefined, ctx);
		return calls[0] ?? { tools: [], systemPrompt: "" };
	} finally {
		for (const record of liveChildren.values()) record.session.dispose();
		liveChildren.clear();
	}
}

test("PI_CHILD_EXTENSIONS set: the child loads exactly those extensions, discovery is off", async () => {
	// Read per createChildSession call, so setting it around the spawn is enough.
	process.env.PI_CHILD_EXTENSIONS = explicitExtension;
	let tools: string[];
	try {
		tools = (await spawnChild()).tools;
	} finally {
		delete process.env.PI_CHILD_EXTENSIONS;
	}
	assert.ok(tools.includes(MARKER_EXPLICIT), `listed extension not loaded: ${tools.join(", ")}`);
	assert.ok(!tools.includes(MARKER_DISCOVERED), "auto-discovery must be off — this is the sandbox escape");
});

test("PI_CHILD_EXTENSIONS listing a missing path: spawn fails closed — no child, no LLM call, slot freed", async () => {
	// A stale path (podman-hands moved) must not load the rest as a partial set: the
	// child would fall back to pi's builtin tools and act on the HOST. Empty segments
	// (`::`, trailing `:`) are separators, not missing paths — the message names only
	// the real one.
	const missing = path.join(tmpdir(), "pi-childext-gone", "podman-hands.ts");
	process.env.PI_CHILD_EXTENSIONS = `${explicitExtension}::${missing}:`;
	const calls: ChildCall[] = [];
	try {
		const ctx = await makeCtx(calls);
		await assert.rejects(runChildTool({ prompt: "p" }, CHILD_OPTIONS, undefined, undefined, ctx), {
			message: `PI_CHILD_EXTENSIONS lists paths that do not exist: ${missing}`,
		});
	} finally {
		delete process.env.PI_CHILD_EXTENSIONS;
	}
	assert.equal(calls.length, 0, "no child LLM call ran");
	assert.equal(liveChildren.size, 0, "no child record registered");
	// Same busy group: a slot leaked by the failed spawn would answer child_busy here.
	const { tools } = await spawnChild();
	assert.ok(tools.includes(MARKER_DISCOVERED), `next spawn did not run: ${tools.join(", ")}`);
});

// notifyLoadErrors in lib/child-create.ts: a listed extension that exists but
// throws while loading is NOT fail-closed like a missing path — the child runs
// without it, as pi's own startup does. That trade-off is only acceptable while
// the user is told: a child silently missing context-cap or the contract
// injection runs with different semantics than its parent and nobody knows.
test("PI_CHILD_EXTENSIONS listing an extension that throws on load: the child runs without it and the user is warned", async () => {
	const brokenDir = mkdtempSync(path.join(tmpdir(), "pi-childext-broken-"));
	const broken = path.join(brokenDir, "broken.ts");
	writeFileSync(broken, `export default function () { throw new Error("broken-extension-sentinel"); }\n`);
	process.env.PI_CHILD_EXTENSIONS = `${broken}:${explicitExtension}`;
	const notices: Array<{ message: string; type: string | undefined }> = [];
	let tools: string[];
	try {
		tools = (
			await spawnChild(CHILD_OPTIONS, (ctx) => {
				Object.assign(ctx, { ui: fakeUI({ notify: (message, type) => notices.push({ message, type }) }) });
			})
		).tools;
	} finally {
		delete process.env.PI_CHILD_EXTENSIONS;
	}
	assert.ok(tools.includes(MARKER_EXPLICIT), `child did not run with the rest of the set: ${tools.join(", ")}`);
	const notice = notices[0];
	assert.ok(notice && notices.length === 1, `expected one load-error warning: ${JSON.stringify(notices)}`);
	assert.equal(notice.type, "warning");
	assert.ok(
		notice.message.startsWith(`explorer child: extension failed to load: ${broken}: `),
		`warning must name the child kind and the extension path: ${notice.message}`,
	);
	assert.ok(notice.message.includes("broken-extension-sentinel"), `warning must carry the cause: ${notice.message}`);
});

test("PI_CHILD_EXTENSIONS unset: the child keeps auto-discovering <agentDir>/extensions", async () => {
	delete process.env.PI_CHILD_EXTENSIONS;
	const { tools } = await spawnChild();
	assert.ok(tools.includes(MARKER_DISCOVERED), `discovered extension not loaded: ${tools.join(", ")}`);
});

// pi gates <cwd>/.pi/extensions (and project settings, packages, skills,
// SYSTEM.md) behind project trust. A child built with a default SettingsManager
// counted every project as trusted, so the first Agent/Explore call ran code from
// a repo whose trust prompt the user had declined.
test("untrusted project: the child skips <cwd>/.pi/extensions like its parent; trusted: loads them", async () => {
	delete process.env.PI_CHILD_EXTENSIONS;
	const MARKER_PROJECT = "marker_project";
	const options = { ...CHILD_OPTIONS, tools: [...CHILD_OPTIONS.tools, MARKER_PROJECT] };
	const toolsWhen = async (trusted: boolean) =>
		(
			await spawnChild(options, (ctx) => {
				writeMarkerExtension(path.join(ctx.cwd, ".pi", "extensions"), MARKER_PROJECT);
				Object.assign(ctx, { isProjectTrusted: () => trusted });
			})
		).tools;
	const untrusted = await toolsWhen(false);
	assert.ok(untrusted.includes(MARKER_DISCOVERED), `child did not run: ${untrusted.join(", ")}`);
	assert.ok(!untrusted.includes(MARKER_PROJECT), "an untrusted project's extension must not load in a child");
	const trusted = await toolsWhen(true);
	assert.ok(trusted.includes(MARKER_PROJECT), `trusted project extension not loaded: ${trusted.join(", ")}`);
});

test("PI_CHILD_EXTENSIONS set: listed extensions load inside the child scope (contract in, no terminal escapes)", async () => {
	const CONTRACT = "CHILD-CONTRACT-SENTINEL: you are a delegated test child.";
	// The real repo extensions whose child guards regressed: subagent.ts injects the
	// contract only when childSessionInfo() is set at load; wsstate.ts
	// must stay silent in a child.
	process.env.PI_CHILD_EXTENSIONS = ["subagent.ts", "wsstate.ts"]
		.map((file) => path.join(EXT_DIR, file))
		.join(":");
	const writes: string[] = [];
	const originalWrite = process.stdout.write;
	process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
		writes.push(String(chunk));
		return (originalWrite as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
	}) as typeof process.stdout.write;
	let call: ChildCall;
	try {
		call = await spawnChild({ ...CHILD_OPTIONS, contract: CONTRACT });
	} finally {
		process.stdout.write = originalWrite;
		delete process.env.PI_CHILD_EXTENSIONS;
	}
	assert.ok(call.systemPrompt.includes(CONTRACT), "child system prompt must carry the delegate contract");
	const escapes = writes.filter((w) => w.includes("SetUserVar=ws"));
	assert.deepEqual(escapes, [], "a child must not write wsstate into the parent's terminal");
});
