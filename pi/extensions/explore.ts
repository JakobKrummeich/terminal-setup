import { readFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { renderChildResult } from "./lib/child-result.ts";
import { EXPLORE_TOOL, runChildTool } from "./lib/child-session.ts";
import type { ChildModel, ChildThinkingLevel } from "./lib/child-types.ts";
import { agentDir } from "./lib/agent-dir.ts";
import { childCallSummary, registerCompactCallRenderer } from "./lib/tool-call-render.ts";
import { CONTEXT_CAP_TOOL_NAME, envIntOrNull } from "./lib/env.ts";

const TOOL_DESCRIPTION = `Delegate readonly exploration to a fast, cheap agent that reports back.

Use it for questions about the codebase — "where is X handled", "how does Y work",
"summarize this subsystem", lookups across many files. Prefer it over reading many files
yourself: it keeps your own context small. Delegated agents have it too. The explorer can
only read, grep, find and ls: never send it a task that needs command execution or mutation.

It has no memory of this conversation and only its final message comes back: make the prompt
self-contained and ask for everything you need in that one reply — paths, line numbers, the
specific facts.

Several Explore calls in ONE assistant message run in parallel (up to a limit, default 3) —
fan out for independent lookups instead of asking one explorer several unrelated questions.
Calls beyond the limit are rejected; retry after one finishes. For follow-up questions, call
again with resume_id set to the id in the result, which continues that session with its
context intact.`;

// Appended to an explorer child's system prompt on every turn. Same idea as CHILD_CONTRACT
// in subagent.ts, but for a readonly child whose report feeds another agent. The injection
// itself happens in subagent.ts's before_agent_start handler — the single registration
// point for all child kinds (see the comment there); this file only supplies the text.
const EXPLORER_CONTRACT = `You are a readonly explorer agent. Your final message is the only thing the
caller sees, and the caller is another agent, not a human. Response-length limits from the system
prompt do not apply to it.

- You have only read, grep, find and ls. You cannot edit, write or run commands.
- Answer the question directly, with absolute paths, line numbers and load-bearing snippets.
- Be dense and complete, but do not pad.
- Do not speculate beyond what you read — say explicitly what you could not determine.

Structure the final message as:
1. Findings — specific: paths, line numbers, snippets.
2. Summary: one sentence the caller can relay.`;

// grep/find/ls are pi builtins the allowlist activates; context_handoff keeps the
// context-cap machinery working. An allowlist
// enables only what it lists, so bash/edit/write and Agent/Explore are structurally out.
export const EXPLORER_TOOLS = ["read", "grep", "find", "ls", CONTEXT_CAP_TOOL_NAME] as const;

const THINKING_LEVELS: readonly ChildThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

/**
 * Max concurrent explorers from PI_EXPLORER_PARALLEL. Default 3; anything that is
 * not a plain decimal integer >= 1 (garbage, "0", negatives, "1e6") falls back to 3 —
 * envIntOrNull's rule, NOT Number(raw), which read "1e6" as a million explorers.
 * Read per call, not at module load, so the env can change under a running session
 * (and under tests).
 */
export function resolveExplorerParallel(env: NodeJS.ProcessEnv): number {
	return envIntOrNull("PI_EXPLORER_PARALLEL", env) ?? 3;
}

export interface ExplorerConfig {
	model: ChildModel | undefined;
	thinkingLevel: ChildThinkingLevel;
	warnings: string[];
	parentFallbackWarning: string | undefined;
}

type ModelRegistry = Pick<ExtensionContext["modelRegistry"], "find" | "hasConfiguredAuth">;

const EXPLORER_CONFIG_PATH = "~/.pi/agent/extensions/explorer-models.json";
const EXPLORER_SETUP_DOC = "docs/explorer-setup.md";

function parentFallbackWarning(parentModel: ChildModel | undefined): string {
	const model = parentModel ? `${parentModel.provider}/${parentModel.id}` : "(none)";
	return `[explorer] WARNING: no dedicated explorer model configured; using parent model ${model}. Set PI_EXPLORER_MODEL=provider/modelId or create ${EXPLORER_CONFIG_PATH}. See ${EXPLORER_SETUP_DOC}.`;
}

/**
 * Machine-local model preference list. Do not commit this file: providers and
 * credentials differ by environment. Schema: { "candidates": ["provider/modelId", ...] };
 * first candidate present in local model registry with provider auth configured wins.
 *
 * Resolved through agent dir, not import.meta (tsconfig checks these files as CJS,
 * where import.meta is syntax error). PI_CODING_AGENT_DIR is same override pi honors.
 */
export function explorerModelsFile(env: NodeJS.ProcessEnv): string {
	return path.join(agentDir(env), "extensions", "explorer-models.json");
}

/** Look up a "provider/modelId" spec. Split on the first slash only: ids may contain slashes. */
function findModelSpec(spec: string, registry: ModelRegistry): ChildModel | undefined {
	const slash = spec.indexOf("/");
	if (slash <= 0) return undefined;
	return registry.find(spec.slice(0, slash), spec.slice(slash + 1)) ?? undefined;
}

/**
 * First candidate spec present in the registry AND with provider auth configured,
 * in list order. find() alone is not enough: pi's catalog lists every built-in
 * provider's models whether or not this machine has credentials, so an unauthed
 * first entry won and every Explore call then failed on pi's "No API key" check.
 * Same rule as pi's own default-model pick (model-resolver: find + hasConfiguredAuth).
 * PI_EXPLORER_MODEL is not filtered: an explicit single choice should fail loudly.
 */
function findFirstCandidate(candidates: readonly string[], registry: ModelRegistry): ChildModel | undefined {
	for (const candidate of candidates) {
		const found = findModelSpec(candidate, registry);
		if (found && registry.hasConfiguredAuth(found)) return found;
	}
	return undefined;
}

export interface ExplorerCandidates {
	candidates: string[];
	warnings: string[];
}

/**
 * Load candidate list from JSON file. Missing file means no dedicated model is
 * configured; resolver emits loud parent-model fallback warning. Broken file is
 * ignored with warning, so typo never breaks tool.
 */
export function loadExplorerCandidates(filePath: string): ExplorerCandidates {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return { candidates: [], warnings: [] };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { candidates: [], warnings: [`[explorer] ${filePath} is not valid JSON; ignoring file`] };
	}
	// The null check matters: JSON `null` parses fine but has no properties.
	const candidates =
		typeof parsed === "object" && parsed !== null ? (parsed as { candidates?: unknown }).candidates : undefined;
	if (Array.isArray(candidates) && candidates.every((c) => typeof c === "string")) {
		return { candidates, warnings: [] };
	}
	return {
		candidates: [],
		warnings: [`[explorer] ${filePath}: expected { "candidates": string[] }; ignoring file`],
	};
}

/**
 * Resolve explorer model and thinking level.
 *
 * Model precedence: PI_EXPLORER_MODEL env var → first `candidates` entry found in
 * the registry with provider auth configured (findFirstCandidate) → parent model. Config errors never fail the tool: bad values fall
 * back and surface as warning lines prepended to the tool result.
 */
export function resolveExplorerConfig(
	env: NodeJS.ProcessEnv,
	registry: ModelRegistry,
	parentModel: ChildModel | undefined,
	candidates: readonly string[] = [],
): ExplorerConfig {
	const warnings: string[] = [];
	let model = configuredModel(env.PI_EXPLORER_MODEL, registry, candidates, warnings);
	let parentFallback: string | undefined;
	if (!model) {
		parentFallback = parentFallbackWarning(parentModel);
		warnings.push(parentFallback);
		model = parentModel;
	}
	const thinkingLevel = explorerThinkingLevel(env.PI_EXPLORER_THINKING, warnings);
	return { model, thinkingLevel, warnings, parentFallbackWarning: parentFallback };
}

/** PI_EXPLORER_MODEL, else the first registered candidate with provider auth; undefined = use the parent model. Misses warn. */
function configuredModel(
	modelSpec: string | undefined,
	registry: ModelRegistry,
	candidates: readonly string[],
	warnings: string[],
): ChildModel | undefined {
	let model: ChildModel | undefined;
	if (modelSpec) {
		model = findModelSpec(modelSpec, registry);
		if (!model) warnings.push(`[explorer] PI_EXPLORER_MODEL "${modelSpec}" not found`);
	}
	if (!model && candidates.length > 0) {
		model = findFirstCandidate(candidates, registry);
		if (!model) {
			warnings.push(`[explorer] no explorer-models.json candidate found with provider auth (${candidates.join(", ")})`);
		}
	}
	return model;
}

function explorerThinkingLevel(levelSpec: string | undefined, warnings: string[]): ChildThinkingLevel {
	// Explorers should be fast regardless of the parent's level, so the default is
	// "low", not ctx.thinkingLevel. createAgentSession clamps to model capabilities.
	if (!levelSpec) return "low";
	if ((THINKING_LEVELS as readonly string[]).includes(levelSpec)) return levelSpec as ChildThinkingLevel;
	warnings.push(`[explorer] PI_EXPLORER_THINKING "${levelSpec}" is not a thinking level; using "low"`);
	return "low";
}

const exploreParams = Type.Object({
	prompt: Type.String({
		description: "The self-contained question or exploration brief — or, with resume_id, your follow-up question.",
	}),
	description: Type.Optional(
		Type.String({
			description:
				"Short 3-5 word label for this exploration, shown in the UI. Always pass it for a new explorer; on resume it is optional.",
		}),
	),
	resume_id: Type.Optional(
		Type.String({
			description: "Continue an existing explorer session (id from a previous result) instead of starting a new one.",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	// Display only, so it precedes the kill switch: a resumed session's Explore calls
	// keep their compact row while the tool itself is switched off.
	registerCompactCallRenderer(pi, EXPLORE_TOOL, childCallSummary);

	// Kill-switch for benchmark runs (context-cap impact study, ~/context-cap-study/plan.html):
	// non-empty PI_EXPLORE_DISABLE registers nothing else — main and child sessions alike.
	if (process.env.PI_EXPLORE_DISABLE) return;

	// Registered in child sessions too, deliberately: that is how subagents get it.
	pi.registerTool({
		name: EXPLORE_TOOL,
		label: "Explore",
		description: TOOL_DESCRIPTION,
		parameters: exploreParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			// Re-read the candidates file per call so edits apply without a pi restart.
			const fileConfig = loadExplorerCandidates(explorerModelsFile(process.env));
			const config = resolveExplorerConfig(process.env, ctx.modelRegistry, ctx.model, fileConfig.candidates);
			config.warnings.unshift(...fileConfig.warnings);
			if (config.parentFallbackWarning) {
				ctx.ui.notify(config.parentFallbackWarning, "warning");
			}
			const parallel = resolveExplorerParallel(process.env);
			const result = await runChildTool(
				params,
				{
					kind: "explorer",
					busyGroup: "explorer",
					concurrency: parallel,
					busyMessage: `${parallel} explorers are already running — the limit (PI_EXPLORER_PARALLEL, default 3). Wait for one to finish, then call again.`,
					tools: [...EXPLORER_TOOLS],
					excludeTools: [],
					model: config.model,
					thinkingLevel: config.thinkingLevel,
					contract: EXPLORER_CONTRACT,
				},
				signal,
				onUpdate,
				ctx,
			);
			// Error results (busy rejection, unknown resume_id) already carry their own
			// message — gluing config warnings onto them is noise, so skip those.
			if (config.warnings.length > 0 && !result.isError && result.content[0]?.type === "text") {
				result.content[0].text = `${config.warnings.join("\n")}\n\n${result.content[0].text}`;
			}
			return result;
		},
		renderResult(result, _options, theme, context) {
			return renderChildResult(result, theme, context);
		},
	});
}
