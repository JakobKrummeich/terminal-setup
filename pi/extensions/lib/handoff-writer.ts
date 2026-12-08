/**
 * handoff-writer — draft a context handoff with ONE standalone LLM call.
 *
 * Used by context-cap.ts on the two degraded paths where no agent-written
 * handoff exists: its own hard cap (325k of a ~1M window — plenty of room for
 * one more call) and pi's own compaction threshold (contextWindow -
 * reserveTokens, i.e. near death). Same document shape both times: the section
 * lists below are the single source of truth, interpolated into the agent-facing
 * `context_handoff` tool instructions AND into this writer's prompt, so a
 * machine-written handoff is shaped exactly like an agent-written one. Which of
 * them is live is the CONTEXT_CAP_SCHEMA lever, resolved once in lib/env.ts.
 *
 * Contract of `draftHandoff`: bounded (own AbortController + timeout +
 * maxTokens), and it NEVER throws — every failure (no model, provider error,
 * rejected promise, abort, timeout, empty text) returns a draft without text
 * and the caller keeps its pre-existing fallback. Failing here must never be
 * worse than not calling it at all: the caller is about to wipe the user's
 * context. Whatever a call that came back cost rides along either way
 * (`billing`), so the caller can record it on success and failure alike.
 *
 * Feeding the messages: history is flattened to text with pi's own
 * `serializeConversation()` and embedded in a single synthetic user message —
 * the path pi's compaction uses. A raw sliced message array would risk provider
 * errors from unpaired toolCall/toolResult pairs; serialized text cannot.
 *
 * STATELESS BY CONTRACT (AGENTS.md jiti rule): pi loads every extension file
 * with its own jiti instance, so a lib/ file imported by two extensions exists
 * twice and module-level state would silently split. This file holds constants
 * and pure functions only — no mutable module state, no caches. The caller owns
 * every cache (context-cap keeps the LLM-visible message array on its CapSession,
 * lib/context-cap-session.ts).
 */

import { contentText, uuidv7 } from "@earendil-works/pi-ai";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { CONTEXT_CAP_SCHEMA, type HandoffSchema } from "./env.ts";

/**
 * `AgentMessage`, without importing @earendil-works/pi-agent-core: that package
 * is not in the test symlink farm (test/run.sh) and not in tsconfig paths.
 */
export type HandoffMessage = Parameters<typeof convertToLlm>[0][number];

/** The only part of `ctx.modelRegistry` this writer needs (keeps stubs cheap in tests). */
export type HandoffCompleter = Pick<ModelRegistry, "complete">;

/** Wall-clock bound for the whole call. The agent loop is stalled while it runs. */
export const HANDOFF_TIMEOUT_MS = 120_000;
/** A handoff is ~30 (v1) to ~60 (v2) lines; the headroom absorbs reasoning tokens. */
export const HANDOFF_MAX_TOKENS = 8192;
/** Hard bound on the serialized conversation (tail kept — recent work matters most). */
export const HANDOFF_MAX_CONVERSATION_CHARS = 400_000;

/**
 * The handoff document shape — ONE source of truth per schema, shared by the
 * agent-facing tool instructions (CONTENT_SPEC in lib/context-cap-messages.ts and
 * the tool's `markdown` parameter description in lib/context-cap-tool.ts) and by
 * this writer's prompt. WHICH schema is live is decided in lib/env.ts
 * (CONTEXT_CAP_SCHEMA) and nowhere else.
 *
 * v1 — the original shape. It is the A/B control: keep it byte-for-byte.
 */
export const HANDOFF_SECTIONS_V1 = `1. "## Current Task" — FIRST section: what you are working on right now and the overall goal. The next session sees ONLY this text; nobody will restate the task.
2. A brief summary of this session and current status
3. Key file paths that were worked on
4. Information you found surprising or where you struggled
5. What the next session needs to know to continue`;

/**
 * v2 — path-heavy operational shape. The "Files" section is the point: a
 * successor that is told which paths matter stops rediscovering them by grep.
 * That section is also the only part with evidence behind it: E2 measured path
 * recall, and it is what moved (0.235 -> 0.390, paired, n=24, p=2.2e-05).
 *
 * There is deliberately NO repo/VCS section. E1 found orientation queries
 * (`git status`, `git log`) are 87% never carried, which argued for one, but a
 * handoff cannot answer them reliably: the working directory is often not the
 * repo the work is in — a cwd one level up, itself a repo, yields the PARENT's
 * branch and status, which is worse than silence because it reads as authoritative.
 * Detecting "which repo" correctly is not a summarization problem, so the section
 * was removed rather than guessed. The successor runs `git status` itself; it is
 * one cheap command against a wrong answer that costs a whole debugging detour.
 */
export const HANDOFF_SECTIONS_V2 = `1. "## Current Task" — FIRST section: what you are working on right now and the goal it serves. The next session sees ONLY this document; nobody will restate the task.
2. "## Status" — what is done, what is in progress, what is left. Separate verified from unverified and mark every unverified claim as unverified (say what would verify it).
3. "## Files" — EVERY path you touched or read this session that still matters, one per line, formatted \`path — state\` where state is one of: edited / created / read-only reference / needs work. Real paths only, no globs, no bare directory names. Be exhaustive rather than tidy: what you leave out, your successor re-discovers by grep.
4. "## Next Step" — the exact next action as a runnable command or a precise edit (which file, what change), plus the commands that are known to work here (test/build/lint invocations with their real arguments).
5. "## Dead Ends" — what you tried that did not work, so your successor does not retry it.
6. "## Surprises / Open Questions" — what was not as expected, and what you could not settle.`;

/** Line budget quoted to whoever writes the document, per schema. */
const HANDOFF_LINE_BUDGET: Record<HandoffSchema, number> = { v1: 30, v2: 60 };

/** Section list for a schema. Defaults to the live lever (lib/env.ts). */
export function handoffSections(schema: HandoffSchema = CONTEXT_CAP_SCHEMA): string {
	return schema === "v1" ? HANDOFF_SECTIONS_V1 : HANDOFF_SECTIONS_V2;
}

/** Line budget for a schema. Defaults to the live lever (lib/env.ts). */
export function handoffLineBudget(schema: HandoffSchema = CONTEXT_CAP_SCHEMA): number {
	return HANDOFF_LINE_BUDGET[schema];
}

export const HANDOFF_SYSTEM_PROMPT = `You are a coding agent whose context window is full. You are not continuing the work: your only job right now is to write the handoff document your successor session starts from.

The next session sees this document and nothing else — no conversation history, no tool output, no user message restating the task. Anything you leave out is lost, and anything you invent cannot be checked. Be concrete: real file paths, real commands, real state, and mark what is unverified as unverified.

Output the document only — plain markdown, no YAML frontmatter, no code fence around the whole document, no preamble, no sign-off, no questions. Do not answer the last message of the conversation and do not call tools.`;

export interface HandoffDraft {
	/** Handoff markdown, trimmed and non-empty. Absent on every failure. */
	text?: string;
	/**
	 * Usage of the drafting call and the model that answered it (`responseModel`
	 * when the provider fell back), whenever a response came back: a failed,
	 * aborted or empty answer was still billed by the provider.
	 */
	billing?: { provider: string; model: string; usage: Usage };
}

/** Usage-entry kind of the writer's call in the session (`pi.appendUsage`). */
const HANDOFF_USAGE_KIND = "context-cap-handoff";

/**
 * Bill a draft's call to the session: a provider call no message carries, so
 * without this entry the footers' $ and the agent-runs finish row under-report.
 */
export function recordDraftUsage(pi: Pick<ExtensionAPI, "appendUsage">, draft: HandoffDraft): void {
	if (draft.billing) pi.appendUsage({ kind: HANDOFF_USAGE_KIND, ...draft.billing });
}

export interface DraftHandoffOptions {
	/** Usually `ctx.modelRegistry`. Undefined ⇒ no call, no text. */
	modelRegistry: HandoffCompleter | undefined;
	/** Usually `ctx.model`. Undefined (no model selected) ⇒ no call, no text. */
	model: Model<Api> | undefined;
	/** History to hand off, oldest first. Unpaired tool calls are fine — this is serialized to text, never replayed. */
	messages: readonly HandoffMessage[];
	/** Caller's abort signal (run abort / compaction abort). Aborting ⇒ no text. */
	signal?: AbortSignal;
	timeoutMs?: number;
	maxTokens?: number;
	/** Appended to the instructions, e.g. pi-compaction's keep-recent semantics. */
	extraInstructions?: string;
	/** Document shape to ask for. Defaults to the live lever (CONTEXT_CAP_SCHEMA). */
	schema?: HandoffSchema;
	/** Summary of context that preceded `messages` (pi's `preparation.previousSummary`). */
	previousSummary?: string;
}

/** Serialize history to text, keeping the tail if it is oversized. Pure. */
export function serializeForHandoff(
	messages: readonly HandoffMessage[],
	maxChars: number = HANDOFF_MAX_CONVERSATION_CHARS,
): string {
	let text: string;
	try {
		text = serializeConversation(convertToLlm([...messages]));
	} catch {
		return "";
	}
	if (text.length <= maxChars) return text;
	return `[... earlier conversation truncated ...]\n${text.slice(text.length - maxChars)}`;
}

/** The user-message body sent to the writer model. Pure — exported for tests. */
export function handoffUserPrompt(
	conversation: string,
	options: { extraInstructions?: string; previousSummary?: string; schema?: HandoffSchema } = {},
): string {
	const extra = options.extraInstructions ? `\n${options.extraInstructions}\n` : "";
	const previous = options.previousSummary
		? `Context that preceded this conversation (an earlier summary — it is already condensed, do not treat it as verified detail):\n\n<previous-summary>\n${options.previousSummary}\n</previous-summary>\n\n`
		: "";
	return `${previous}The conversation below is the session being handed off, serialized (roles in brackets, tool results truncated).

<conversation>
${conversation}
</conversation>

Write the handoff document now (plain markdown, NO YAML frontmatter, ~${handoffLineBudget(options.schema)} lines total):
${handoffSections(options.schema)}
${extra}
Output the document only.`;
}

/**
 * One standalone completion that returns handoff markdown, or no text on ANY failure.
 *
 * Failure modes handled explicitly, because a thrown error here would wipe the
 * user's context with no summary at all:
 *  - no model / no registry / no messages          → no text (no call made)
 *  - caller already aborted                        → no text (no call made)
 *  - provider failure without a throw              → response.stopReason "error"
 *    (pi's failure path resolves rather than rejects) → no text, billed
 *  - rejected promise (network, auth, bad request)  → no text
 *  - timeout / caller abort mid-call               → own AbortController → no text, billed
 *  - empty or whitespace-only completion            → no text, billed
 * A truncated completion (stopReason "length") is kept: a partial handoff still
 * beats "your context is gone, ask the user".
 */
export async function draftHandoff(options: DraftHandoffOptions): Promise<HandoffDraft> {
	const { modelRegistry, model, messages } = options;
	if (!modelRegistry || !model || messages.length === 0) return {};
	if (options.signal?.aborted) return {};

	const conversation = serializeForHandoff(messages);
	if (!conversation.trim()) return {};
	return completeHandoff(modelRegistry, model, conversation, options);
}

/** The bounded call itself: own AbortController (caller abort + timeout), never throws. */
async function completeHandoff(
	modelRegistry: HandoffCompleter,
	model: Model<Api>,
	conversation: string,
	options: DraftHandoffOptions,
): Promise<HandoffDraft> {
	const controller = new AbortController();
	const abortFromCaller = () => controller.abort();
	options.signal?.addEventListener("abort", abortFromCaller, { once: true });
	const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? HANDOFF_TIMEOUT_MS);
	try {
		const response = await modelRegistry.complete(
			model,
			{
				systemPrompt: HANDOFF_SYSTEM_PROMPT,
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: handoffUserPrompt(conversation, {
									extraInstructions: options.extraInstructions,
									previousSummary: options.previousSummary,
									schema: options.schema,
								}),
							},
						],
						timestamp: Date.now(),
					},
				],
			},
			{
				maxTokens: options.maxTokens ?? HANDOFF_MAX_TOKENS,
				signal: controller.signal,
				// Standalone one-off request: must neither reuse nor pollute the
				// session's prompt cache, and must not share its routing session id.
				// Same choice pi's own summarizer makes.
				cacheRetention: "none",
				sessionId: uuidv7(),
			},
		);
		return draftFromResponse(response);
	} catch {
		// Rejected promise: network, auth, malformed request, abort. Never rethrow.
		return {};
	} finally {
		clearTimeout(timeout);
		options.signal?.removeEventListener("abort", abortFromCaller);
	}
}

type CompleterResponse = Awaited<ReturnType<HandoffCompleter["complete"]>>;

function draftBilling(response: CompleterResponse): HandoffDraft["billing"] {
	if (!response.usage) return undefined;
	return { provider: response.provider, model: response.responseModel ?? response.model, usage: response.usage };
}

function draftFromResponse(response: CompleterResponse | undefined): HandoffDraft {
	if (!response) return {};
	const billing = draftBilling(response);
	// pi's provider layer resolves with a synthesized message on failure instead
	// of rejecting, so stopReason is the real error channel here.
	if (response.stopReason === "error" || response.stopReason === "aborted") return { billing };
	const text = contentText(response.content ?? []).trim();
	return text ? { text, billing } : { billing };
}
