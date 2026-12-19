/**
 * The one home for test doubles of pi's extension API: `ExtensionContext` (and
 * its tool/command variants), its `ui`, `ExtensionAPI`, and the one extension loader (not a test file itself —
 * run.sh only runs *.test.ts).
 *
 * WHY one file: hand-rolled partial copies cast past the typechecker broke on
 * every pi upgrade (01f892c: 94/526 tests red; e69411d: two stubs lacked
 * `appendUsage`) and pushed fake-tolerant optional chains into production. See
 * docs/architecture/reviews/2026-12-19-pi-test-doubles-boundary.md.
 *
 * The contract: every double below is a TYPED OBJECT LITERAL WITHOUT A CAST. When
 * pi adds a required member, check.sh's typecheck fails here, in this one file,
 * and names the member. Fire-and-forget members are no-ops (the `ExtensionAPI`
 * ones record their name in `calls`), query members return neutral values, and a
 * test scripts what it needs through `overrides`. tools/eslint.config.mjs forbids
 * hand-rolling these doubles anywhere else in test/.
 *
 * The few casts that remain are local and each says why: pi types that are
 * nominal classes (a private member forbids any literal) and the `on` overload
 * set. Scripted collaborators (model runtimes, LLM streams — btw-fakes.ts) stay
 * with their tests and come in as overrides.
 */
import { getModel } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionToolContext,
	type ExtensionUIContext,
	type ModelRegistry,
	type ModelRuntime,
	type Theme,
	type ToolDefinition,
	type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";

/** The catalog model every test runs on. One place to change when pi's catalog moves (01f892c). */
export const TEST_MODEL = ["anthropic", "claude-opus-4-5"] as const;
/** A second, cheaper catalog model for tests that need two distinct models (explorer vs parent). */
export const TEST_FAST_MODEL = ["anthropic", "claude-haiku-4-5"] as const;

function catalogModel([provider, modelId]: readonly [string, string]): Model<any> {
	// `as never`: getModel is typed by pi's generated catalog literals; the point of
	// the runtime check below is that the catalog may no longer list this id.
	const model = getModel(provider as never, modelId as never) as Model<any> | undefined;
	if (!model) throw new Error(`test model not in pi's catalog: ${provider}/${modelId} (update pi-fakes.ts)`);
	return model;
}

export function testModel(): Model<any> {
	return catalogModel(TEST_MODEL);
}

export function testFastModel(): Model<any> {
	return catalogModel(TEST_FAST_MODEL);
}

/**
 * The public surface of a pi class. A class with a private member is nominal:
 * no object literal is assignable to it. The fakes below are literals of this
 * type (so a new public member still fails the typecheck here) and are then
 * re-branded with one `as`.
 */
type PublicOf<T> = Pick<T, keyof T>;

const identity = (text: string) => text;

/** An identity theme: every styling call returns its text unchanged, so tests assert plain strings. */
export function fakeTheme(): Theme {
	const theme: PublicOf<Theme> = {
		appearance: "dark",
		// No test reads theme colors; a typed-empty record keeps the literal complete.
		colors: {} as Theme["colors"],
		style: identity,
		fg: (_color, text) => text,
		bg: (_color, text) => text,
		bold: identity,
		italic: identity,
		underline: identity,
		inverse: identity,
		strikethrough: identity,
		getFgAnsi: () => "",
		getBgAnsi: () => "",
		getColorMode: () => "truecolor",
		getThinkingBorderColor: () => identity,
		getBashModeBorderColor: () => identity,
	};
	return theme as Theme; // re-brand only: Theme has private members (see PublicOf)
}

/** A complete `ctx.ui` with the same no-op defaults as pi's own no-UI context (print mode). */
export function fakeUI(overrides: Partial<ExtensionUIContext> = {}): ExtensionUIContext {
	const theme = fakeTheme();
	const ui: ExtensionUIContext = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: () => {},
		onTerminalInput: () => () => {},
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWorkingVisible: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		// Like pi's no-UI context: resolves at once without ever calling the factory.
		custom: async <T>() => undefined as T,
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		setEditorComponent: () => {},
		getEditorComponent: () => undefined,
		theme,
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "UI not available" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
	return { ...ui, ...overrides };
}

type ReadonlySessionManager = ExtensionContext["sessionManager"];

/** The session id a fake session reports unless a test overrides `getSessionId`. */
export const FAKE_SESSION_ID = "fake-session-id";

/**
 * A complete, empty, read-only session. `getSessionDir()` is "" so nothing under
 * test writes an agent-runs.jsonl row by accident (lib/agent-runs.ts appendEvent
 * skips an empty dir); a test that wants rows overrides it with a temp dir.
 */
export function fakeSessionManager(overrides: Partial<ReadonlySessionManager> = {}): ReadonlySessionManager {
	const sessionManager: ReadonlySessionManager = {
		getCwd: () => process.cwd(),
		getSessionDir: () => "",
		getSessionId: () => FAKE_SESSION_ID,
		getSessionFile: () => undefined,
		getLeafId: () => null,
		getLeafEntry: () => undefined,
		getEntry: () => undefined,
		getLabel: () => undefined,
		getBranch: () => [],
		buildContextEntries: () => [],
		buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "off", model: null }),
		getHeader: () => null,
		getEntries: () => [],
		getTree: () => [],
		getSessionName: () => undefined,
	};
	return { ...sessionManager, ...overrides };
}

/**
 * `runtime` is ModelRegistry's private field. lib/child-create.ts
 * (parentModelRuntime) reads it to give a child the parent's runtime, so child
 * tests script it here.
 */
export type FakeModelRegistryOverrides = Partial<PublicOf<ModelRegistry>> & { runtime?: ModelRuntime };

/**
 * A complete model registry that knows no model and has no auth. LLM calls throw:
 * a request has no neutral answer, so a test that expects one scripts `complete`
 * / `streamSimple` (or the `runtime`) itself.
 */
export function fakeModelRegistry(overrides: FakeModelRegistryOverrides = {}): ModelRegistry {
	const unscripted = (member: string) => (): never => {
		throw new Error(`fakeModelRegistry: ${member}() is not scripted — pass it as an override`);
	};
	const registry: PublicOf<ModelRegistry> = {
		refresh: async () => ({ aborted: false, errors: new Map() }),
		getError: () => undefined,
		getAll: () => [],
		getAvailable: () => [],
		find: () => undefined,
		findOfType: () => undefined,
		hasConfiguredAuth: () => false,
		getApiKeyAndHeaders: async () => ({ ok: false, error: "fakeModelRegistry: no auth configured" }),
		getProviderAuthStatus: () => ({ configured: false }),
		getProvider: () => undefined,
		stream: unscripted("stream"),
		streamSimple: unscripted("streamSimple"),
		complete: unscripted("complete"),
		getModelsOfType: () => [],
		getAvailableOfType: async () => [],
		getModelOfType: () => undefined,
		classify: unscripted("classify"),
		generateImages: unscripted("generateImages"),
		getProviderDisplayName: (provider) => provider,
		getProviderAuth: async () => undefined,
		getApiKeyForProvider: async () => undefined,
		isUsingOAuth: () => false,
		registerProvider: () => {},
		unregisterProvider: () => {},
		registerVirtualModel: () => {},
		unregisterVirtualModel: () => {},
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
		getRegisteredProviderIds: () => [],
	};
	// Re-brand only: ModelRegistry has a private member (see PublicOf).
	return { ...registry, ...overrides } as PublicOf<ModelRegistry> as ModelRegistry;
}

/** A complete ExtensionContext: neutral defaults, every member present, overrides per test. */
export function fakeExtensionContext(overrides: Partial<ExtensionContext> = {}): ExtensionContext {
	const ctx: ExtensionContext = {
		ui: fakeUI(),
		mode: "print",
		hasUI: false,
		cwd: process.cwd(),
		sessionManager: fakeSessionManager(),
		modelRegistry: fakeModelRegistry(),
		model: testModel(),
		scopedModels: [],
		isIdle: () => true,
		// Least privilege: a test that runs a repo's .pi/extensions code says so.
		isProjectTrusted: () => false,
		signal: undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
	};
	return { ...ctx, ...overrides };
}

/** What a tool's `execute` gets: the context plus the session's tools. No tool is runnable unless scripted. */
export function fakeExtensionToolContext(overrides: Partial<ExtensionToolContext> = {}): ExtensionToolContext {
	const ctx: ExtensionToolContext = {
		...fakeExtensionContext(),
		tools: [],
		executeTool: async (name) => {
			throw new Error(`fakeExtensionToolContext: executeTool("${name}") is not scripted — pass it as an override`);
		},
	};
	return { ...ctx, ...overrides };
}

/** What a command handler gets: the context plus session control. Nothing is ever cancelled. */
export function fakeExtensionCommandContext(overrides: Partial<ExtensionCommandContext> = {}): ExtensionCommandContext {
	const base = fakeExtensionContext();
	const ctx: ExtensionCommandContext = {
		...base,
		getSystemPromptOptions: () => ({ cwd: base.cwd }),
		waitForIdle: async () => {},
		// Like pi outside interactive mode: reports "not cancelled" without running `withSession`.
		newSession: async () => ({ cancelled: false }),
		fork: async () => ({ cancelled: false }),
		navigateTree: async () => ({ cancelled: false }),
		switchSession: async () => ({ cancelled: false }),
		reload: async () => {},
	};
	return { ...ctx, ...overrides };
}

/** An event handler as an extension registers it with `pi.on()`. */
export type FakeHandler = (event: any, ctx: ExtensionContext) => any;
type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
type ShortcutOptions = Parameters<ExtensionAPI["registerShortcut"]>[1];

/** A fake `pi` plus everything an extension registered on it. */
export interface FakeExtensionAPI {
	pi: ExtensionAPI;
	/** Handlers per event, in registration order (pi allows several per event). */
	handlers: Map<string, FakeHandler[]>;
	tools: Map<string, ToolDefinition<any, any, any>>;
	commands: Map<string, CommandOptions>;
	shortcuts: Map<string, ShortcutOptions>;
	toolRenderers: ToolRendererResolver[];
	/**
	 * What the extension did, in call order: the name of every registration and
	 * fire-and-forget `pi` member it called, `events.on` / `events.emit` included.
	 * Pure queries (`getFlag`, `getActiveTools`, …) are not recorded.
	 */
	calls: string[];
	/**
	 * Run every handler registered for `event`, in order; returns what the last one
	 * returned (a promise for an async handler). No handler: returns undefined.
	 */
	emit(event: string, payload?: unknown, ctx?: ExtensionContext): any;
}

/**
 * A complete ExtensionAPI that records registrations; `calls` shows what an
 * extension did (queries excepted). An overridden member replaces the default
 * whole, recording included.
 */
export function fakeExtensionAPI(overrides: Partial<ExtensionAPI> = {}): FakeExtensionAPI {
	const handlers = new Map<string, FakeHandler[]>();
	const tools = new Map<string, ToolDefinition<any, any, any>>();
	const commands = new Map<string, CommandOptions>();
	const shortcuts = new Map<string, ShortcutOptions>();
	const toolRenderers: ToolRendererResolver[] = [];
	const calls: string[] = [];
	const bus = createEventBus();
	const record = (member: string) => void calls.push(member);
	/** A fire-and-forget member: records its name, does nothing. */
	const recorded = (member: string) => () => record(member);

	const recordHandler = (event: string, handler: FakeHandler): (() => void) => {
		record("on");
		const list = handlers.get(event) ?? [];
		list.push(handler);
		handlers.set(event, list);
		// pi hands back an unsubscribe function.
		return () => void list.splice(list.indexOf(handler), 1);
	};

	const pi: ExtensionAPI = {
		// WHY the cast: pi declares `on` as ~40 overloads (one per event); no single
		// function expression is assignable to an overload set.
		on: recordHandler as ExtensionAPI["on"],
		registerTool: (tool) => {
			record("registerTool");
			tools.set(tool.name, tool);
		},
		registerCommand: (name, options) => {
			record("registerCommand");
			commands.set(name, options);
		},
		registerShortcut: (shortcut, options) => {
			record("registerShortcut");
			shortcuts.set(shortcut, options);
		},
		registerFlag: recorded("registerFlag"),
		getFlag: () => undefined,
		registerMessageRenderer: recorded("registerMessageRenderer"),
		registerMarkdownTransformer: recorded("registerMarkdownTransformer"),
		registerEntryRenderer: recorded("registerEntryRenderer"),
		registerToolRenderer: (resolver) => {
			record("registerToolRenderer");
			toolRenderers.push(resolver);
		},
		sendMessage: recorded("sendMessage"),
		sendUserMessage: recorded("sendUserMessage"),
		appendEntry: recorded("appendEntry"),
		appendUsage: recorded("appendUsage"),
		setSessionName: recorded("setSessionName"),
		getSessionName: () => undefined,
		setLabel: recorded("setLabel"),
		exec: async () => {
			record("exec");
			return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
		},
		getActiveTools: () => [],
		getAllTools: () => [],
		registerPendingNamespace: recorded("registerPendingNamespace"),
		getPendingNamespaces: () => [],
		getSettings: () => ({}),
		setActiveTools: recorded("setActiveTools"),
		getCommands: () => [],
		setModel: async () => {
			record("setModel");
			return false;
		},
		getThinkingLevel: () => "off",
		setThinkingLevel: recorded("setThinkingLevel"),
		registerProvider: recorded("registerProvider"),
		unregisterProvider: recorded("unregisterProvider"),
		registerMcpServer: recorded("registerMcpServer"),
		unregisterMcpServer: recorded("unregisterMcpServer"),
		getMcpServers: () => [],
		registerVirtualModel: recorded("registerVirtualModel"),
		unregisterVirtualModel: recorded("unregisterVirtualModel"),
		// The real bus, so extensions can talk to each other; its use is recorded.
		events: {
			emit: (channel, data) => {
				record("events.emit");
				bus.emit(channel, data);
			},
			on: (channel, handler) => {
				record("events.on");
				return bus.on(channel, handler);
			},
		},
	};

	const emit = (event: string, payload: unknown = {}, ctx: ExtensionContext = fakeExtensionContext()) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = handler(payload, ctx);
		return result;
	};

	return { pi: { ...pi, ...overrides }, handlers, tools, commands, shortcuts, toolRenderers, calls, emit };
}

type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

/**
 * Loads an extension module and runs its factory against `pi` (the ESM default
 * unwrap, once). `modulePath` is relative to this directory, e.g. "../timer.ts".
 * The module is evaluated once (node's module cache); the factory runs per call.
 *
 * WHY the unwrap: this dir is ESM ("type": "module") while the extensions are
 * checked as CJS, so tsc sees the default export behind an interop wrapper
 * (`{ default: { default: fn } }`) while node's ESM runtime hands the function
 * over directly. Accept whichever shape shows up.
 */
export async function loadExtension(modulePath: string, pi: ExtensionAPI): Promise<void> {
	const module: { default?: ExtensionFactory | { default?: ExtensionFactory } } = await import(modulePath);
	const exported = module.default;
	const factory = typeof exported === "function" ? exported : exported?.default;
	if (typeof factory !== "function") throw new Error(`${modulePath} has no default-exported extension factory`);
	await factory(pi);
}
