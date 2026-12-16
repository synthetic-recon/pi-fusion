/**
 * Shared test harness for pi-fusion unit tests (no external runner).
 * Not a `*.test.ts` file, so the test glob does not execute it standalone.
 */

import type { Api, Model, Usage } from "../types.ts";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
	ModelRegistry,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function test(name: string, fn: () => void | Promise<void>) {
	try {
		Promise.resolve(fn()).then(
			() => console.log(`✓ ${name}`),
			(err) => {
				console.error(`✗ ${name}:`, err);
				process.exitCode = 1;
			},
		);
	} catch (err) {
		// Catch synchronous throws too, so a broken setup fails the suite rather than the process.
		console.error(`✗ ${name}:`, err);
		process.exitCode = 1;
	}
}

export function eq<T>(a: T, b: T, msg: string) {
	if (JSON.stringify(a) !== JSON.stringify(b)) {
		throw new Error(`${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
	}
}

/**
 * Run a body with an isolated, empty agent config dir so tests never pick up the
 * developer's real ~/.pi/agent/fusion.json (which would make footer assertions machine-specific).
 */
export async function withEmptyAgentDir<T>(fn: () => T | Promise<T>): Promise<T> {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(join(tmpdir(), "pi-fusion-agent-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

export function fakeModel(provider: string, id: string, overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions" as Api,
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
		...overrides,
	};
}

export interface FakeRegistryCall {
	model: Model<Api>;
	context: Context;
	options?: ModelsSimpleStreamOptions;
}

export type FakeRegistry = ModelRegistry & {
	calls: FakeRegistryCall[];
};

export interface FakeRegistryOptions {
	/** Model keys (`${provider}/${id}`) that should report no configured auth. */
	unauthed?: Set<string>;
	/** Reply used by `streamSimple`; defaults to a minimal stop message when omitted. */
	onStreamSimple?: (
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
	) => Promise<AssistantMessage> | AssistantMessage;
}

function defaultAssistantMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "fake response" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createFakeUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export function createFakeRegistry(models: Model<Api>[], options: FakeRegistryOptions = {}): FakeRegistry {
	const unauthed = options.unauthed ?? new Set<string>();
	const calls: FakeRegistryCall[] = [];
	const isAuthed = (model: Model<Api>) => !unauthed.has(`${model.provider}/${model.id}`);

	const registry = {
		calls,
		getAll: () => [...models],
		getAvailable: () => models.filter(isAuthed),
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		hasConfiguredAuth: (model: Model<Api>) => isAuthed(model),
		async getApiKeyAndHeaders(model: Model<Api>) {
			if (!isAuthed(model)) {
				return { ok: false as const, error: `No API key found for \"${model.provider}\"` };
			}
			return { ok: true as const, apiKey: "test" };
		},
		streamSimple(model: Model<Api>, context: Context, opts?: ModelsSimpleStreamOptions) {
			calls.push({ model, context, options: opts });
			const pending = (async () => {
				if (options.onStreamSimple) return await options.onStreamSimple(model, context, opts);
				return defaultAssistantMessage(model);
			})();
			return {
				result: async () => await pending,
			} as unknown as AssistantMessageEventStream;
		},
	} as unknown as FakeRegistry;

	return registry;
}

export type FakeUsageOverrides = Partial<Omit<Usage, "cost">> & {
	cost?: Partial<Usage["cost"]>;
};

export function createFakeUsage(partial: FakeUsageOverrides = {}): Usage {
	const { cost, ...rest } = partial;
	return {
		input: 100,
		output: 20,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 120,
		...rest,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
			...cost,
		},
	};
}

export type FakeEventHandler = (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>;

export interface FakeExtensionHostOverrides
	extends Partial<Omit<ExtensionContext, "ui" | "sessionManager" | "modelRegistry">> {
	ui?: Partial<ExtensionUIContext>;
	sessionManager?: Partial<ExtensionContext["sessionManager"]>;
	modelRegistry?: ModelRegistry;
}

export interface FakeExtensionHost {
	pi: ExtensionAPI;
	ctx: ExtensionCommandContext;
	tools: Map<string, ToolDefinition>;
	commands: Map<string, RegisteredCommand>;
	events: Map<string, FakeEventHandler[]>;
	entries: Array<{ customType: string; data: unknown }>;
	statuses: Array<{ key: string; text: string | undefined }>;
	notifications: Array<{ text: string; level?: string }>;
	sentMessages: string[];
	editorText: string | undefined;
	emit(eventName: string, event?: unknown): Promise<unknown>;
}

const FAKE_SOURCE_INFO = {
	path: "<pi-fusion-test>",
	source: "pi-fusion-test",
	scope: "user" as const,
	origin: "top-level" as const,
};

export function createFakeExtensionHost(ctxOverrides: FakeExtensionHostOverrides = {}): FakeExtensionHost {
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, RegisteredCommand>();
	const events = new Map<string, FakeEventHandler[]>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const notifications: Array<{ text: string; level?: string }> = [];
	const sentMessages: string[] = [];
	let editorText: string | undefined;

	const {
		ui: uiOverrides,
		sessionManager: sessionManagerOverrides,
		modelRegistry: registryOverride,
		...contextRest
	} = ctxOverrides;

	const defaultModel = fakeModel("test", "model");
	const cwd = contextRest.cwd ?? "/tmp/pi-fusion";
	const branchEntries = () => entries.map((entry, index) => ({
		type: "custom" as const,
		id: `entry-${index + 1}`,
		parentId: index === 0 ? null : `entry-${index}`,
		timestamp: new Date().toISOString(),
		customType: entry.customType,
		data: entry.data,
	}));

	const sessionManager = {
		getBranch: branchEntries,
		getEntries: branchEntries,
		getSessionId: () => "pi-fusion-test-session",
		getCwd: () => cwd,
		getSessionDir: () => cwd,
		getSessionFile: () => undefined,
		getLeafId: () => (entries.length > 0 ? `entry-${entries.length}` : null),
		getLeafEntry: () => branchEntries().at(-1),
		getEntry: () => undefined,
		getLabel: () => undefined,
		getHeader: () => ({
			type: "session",
			version: 3,
			id: "pi-fusion-test-session",
			timestamp: new Date().toISOString(),
			cwd,
		}),
		getSessionName: () => undefined,
		getTree: () => [],
		buildContextEntries: () => [],
		buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "off", model: null }),
		...sessionManagerOverrides,
	} as unknown as ExtensionContext["sessionManager"];

	const ui = {
		notify(message: string, level?: "info" | "warning" | "error") {
			notifications.push(level === undefined ? { text: message } : { text: message, level });
		},
		setStatus(key: string, text: string | undefined) {
			statuses.push({ key, text });
		},
		setEditorText(text: string) {
			editorText = text;
		},
		getEditorText: () => editorText ?? "",
		setWorkingMessage() {},
		setFooter() {},
		setHeader() {},
		setTitle() {},
		setWidget() {},
		setWorkingVisible() {},
		setWorkingIndicator() {},
		setHiddenThinkingLabel() {},
		pasteToEditor(text: string) {
			editorText = text;
		},
		confirm: async () => true,
		select: async () => undefined,
		input: async () => undefined,
		editor: async (_title: string, prefill?: string) => prefill,
		custom: async () => undefined as never,
		onTerminalInput: () => () => {},
		addAutocompleteProvider() {},
		setEditorComponent() {},
		getEditorComponent: () => undefined,
		getToolsExpanded: () => false,
		setToolsExpanded() {},
		...uiOverrides,
	} as unknown as ExtensionUIContext;

	const ctx = {
		...contextRest,
		cwd,
		mode: contextRest.mode ?? "tui",
		hasUI: contextRest.hasUI ?? true,
		sessionManager,
		modelRegistry: registryOverride ?? createFakeRegistry([contextRest.model ?? defaultModel]),
		model: contextRest.model ?? defaultModel,
		scopedModels: contextRest.scopedModels ?? [],
		ui,
		isIdle: contextRest.isIdle ?? (() => true),
		isProjectTrusted: contextRest.isProjectTrusted ?? (() => true),
		signal: contextRest.signal,
		abort: contextRest.abort ?? (() => {}),
		hasPendingMessages: contextRest.hasPendingMessages ?? (() => false),
		shutdown: contextRest.shutdown ?? (() => {}),
		getContextUsage: contextRest.getContextUsage ?? (() => ({ tokens: 0, contextWindow: 128000, percent: 0 })),
		compact: contextRest.compact ?? (() => {}),
		getSystemPrompt: contextRest.getSystemPrompt ?? (() => ""),
		getSystemPromptOptions: () => ({}) as never,
		waitForIdle: async () => {},
		newSession: async () => ({ cancelled: false }),
		fork: async () => ({ cancelled: false }),
		navigateTree: async () => ({ cancelled: false }),
		switchSession: async () => ({ cancelled: false }),
		reload: async () => {},
	} as unknown as ExtensionCommandContext;

	const pi = {
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, spec: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			commands.set(name, { name, sourceInfo: FAKE_SOURCE_INFO, ...spec });
		},
		on(event: string, handler: FakeEventHandler) {
			const handlers = events.get(event) ?? [];
			handlers.push(handler);
			events.set(event, handlers);
			return () => {
				const current = events.get(event);
				if (!current) return;
				const index = current.indexOf(handler);
				if (index >= 0) current.splice(index, 1);
			};
		},
		appendEntry<T = unknown>(customType: string, data?: T) {
			entries.push({ customType, data });
		},
		sendUserMessage(content: string | Array<{ type: string; text?: string }>) {
			sentMessages.push(
				typeof content === "string"
					? content
					: content.map((part) => (part.type === "text" ? part.text ?? "" : "")).join(""),
			);
		},
		sendMessage() {},
		getThinkingLevel: () => "off",
		setSessionName() {},
		getSessionName: () => undefined,
		setLabel() {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools() {},
		getCommands: () => [],
		getFlag: () => undefined,
		registerFlag() {},
		registerShortcut() {},
		registerProvider() {},
		unregisterProvider() {},
		registerMessageRenderer() {},
		registerMarkdownTransformer() {},
		registerEntryRenderer() {},
		registerToolRenderer() {},
		registerMcpServer() {},
		unregisterMcpServer() {},
		getMcpServers: () => [],
		registerVirtualModel() {},
		unregisterVirtualModel() {},
	} as unknown as ExtensionAPI;

	return {
		pi,
		ctx,
		tools,
		commands,
		events,
		entries,
		statuses,
		notifications,
		sentMessages,
		get editorText() {
			return editorText;
		},
		set editorText(value: string | undefined) {
			editorText = value;
		},
		async emit(eventName: string, event: unknown = {}) {
			let result: unknown;
			for (const handler of events.get(eventName) ?? []) {
				result = await handler(event, ctx);
			}
			return result;
		},
	};
}
