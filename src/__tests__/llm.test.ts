/**
 * Tests for provider/model request compatibility and the panel/judge execution interface.
 */

import {
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type AssistantMessage,
	type Context,
	type JsonObject,
	type ModelsSimpleStreamOptions,
	type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	buildSimpleStreamOptions,
	callModelText,
	callModelWithTools,
	emptyPanelError,
	executeJudgeAnalysis,
	executePanelModel,
	getPanelDiagnostics,
	getSupportsTemperature,
	JUDGE_RETRY_SYSTEM_PROMPT,
	JUDGE_SYSTEM_PROMPT,
	panelToolContext,
	resolveModelReasoning,
	sanitizeProviderError,
	sumUsage,
	ToolLoopError,
} from "../llm.ts";
import type { Api, FusionAnalysis, Model, PanelResult, ThinkingLevel } from "../types.ts";
import { eq, fakeModel, test } from "./_harness.ts";

function makeUsage(overrides: Partial<Usage> = {}): Usage {
	const input = overrides.input ?? 0;
	const output = overrides.output ?? 0;
	const cacheRead = overrides.cacheRead ?? 0;
	const cacheWrite = overrides.cacheWrite ?? 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(overrides.cacheWrite1h !== undefined ? { cacheWrite1h: overrides.cacheWrite1h } : {}),
		...(overrides.reasoning !== undefined ? { reasoning: overrides.reasoning } : {}),
		totalTokens: overrides.totalTokens ?? input + output + cacheRead + cacheWrite,
		cost: overrides.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function withUsage(message: AssistantMessage, usage?: Usage): AssistantMessage {
	return usage ? { ...message, usage } : message;
}

function toolTurn(name = "probe", args: JsonObject = {}): AssistantMessage {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

type StreamCall = { model: Model<Api>; context: Context; options: ModelsSimpleStreamOptions };
type StreamHandler = (
	model: Model<Api>,
	context: Context,
	options: ModelsSimpleStreamOptions,
) => AssistantMessage | Promise<AssistantMessage>;

function registryWithStream(handler: StreamHandler) {
	const calls: StreamCall[] = [];
	let authAsked = false;
	const registry = {
		async getApiKeyAndHeaders() {
			authAsked = true;
			throw new Error("registry.getApiKeyAndHeaders must not be called directly");
		},
		streamSimple(model: Model<Api>, context: Context, options: ModelsSimpleStreamOptions = {}) {
			calls.push({ model, context, options });
			return { result: async () => handler(model, context, options) };
		},
	} as unknown as ModelRegistry;
	return { registry, calls, wasAuthAsked: () => authAsked };
}

type StreamStep =
	| AssistantMessage
	| Error
	| ((context: Context, options: ModelsSimpleStreamOptions) => AssistantMessage | Error);

function registryWithMessages(steps: StreamStep[]) {
	const queue = [...steps];
	return registryWithStream((_model, context, options) => {
		const step = queue.shift();
		if (!step) throw new Error("unexpected extra streamSimple call");
		const resolved = typeof step === "function" ? step(context, options) : step;
		if (resolved instanceof Error) throw resolved;
		return resolved;
	});
}

const probeTool = {
	name: "probe",
	description: "probe",
	parameters: { type: "object", properties: {} },
	async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
} as any;

const parseAnalysis = (raw: unknown): FusionAnalysis | undefined => {
	if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	if (!Array.isArray(obj.consensus) && !Array.isArray(obj.blind_spots)) return undefined;
	return {
		consensus: Array.isArray(obj.consensus) ? obj.consensus.map(String) : [],
		contradictions: [],
		partial_coverage: [],
		unique_insights: [],
		blind_spots: Array.isArray(obj.blind_spots) ? obj.blind_spots.map(String) : [],
	};
};

const judgeResponses: PanelResult[] = [
	{ model: "openai/a", provider: "openai", id: "a", content: "answer A" },
	{ model: "openai/b", provider: "openai", id: "b", content: "answer B" },
];

test("openai-codex provider rejects temperature even when id does not contain codex", () => {
	const model = fakeModel("openai-codex", "gpt-5.5");
	if (getSupportsTemperature(model)) throw new Error("expected openai-codex/gpt-5.5 to omit temperature");
});

test("anthropic compat.supportsTemperature=false is honored via hasApi", () => {
	const model = fakeModel("anthropic", "claude-opus-4-8", {
		api: "anthropic-messages" as Api,
		compat: { supportsTemperature: false } as Model<Api>["compat"],
	});
	if (getSupportsTemperature(model)) throw new Error("expected compat.supportsTemperature=false to omit temperature");
});

test("anthropic compat.supportsTemperature=true is honored", () => {
	const model = fakeModel("anthropic", "claude-sonnet-5", {
		api: "anthropic-messages" as Api,
		compat: { supportsTemperature: true } as Model<Api>["compat"],
	});
	if (!getSupportsTemperature(model)) throw new Error("expected compat.supportsTemperature=true to keep temperature");
});

test("anthropic model without a compat flag defaults to supporting temperature", () => {
	// Regression for the dropped ^claude-opus-4-[7-9] regex: behavior now follows metadata only.
	const model = fakeModel("anthropic", "claude-opus-4-8", { api: "anthropic-messages" as Api });
	if (!getSupportsTemperature(model)) throw new Error("expected temperature when no compat flag is set");
});

test("ordinary openai-compatible model keeps temperature", () => {
	const model = fakeModel("openai", "gpt-4.1");
	if (!getSupportsTemperature(model)) throw new Error("expected regular model to support temperature");
});

test("resolveModelReasoning preserves supported effort and omits unsupported effort", () => {
	const supported = fakeModel("openai", "reasoner", {
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
	});
	const unsupported = fakeModel("openai", "upper-ceiling", {
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh" },
	});

	eq(resolveModelReasoning(supported, "xhigh"), { requested: "xhigh", effective: "xhigh" }, "supported xhigh");
	eq(resolveModelReasoning(supported, "max"), { requested: "max", effective: "max" }, "supported max");
	eq(resolveModelReasoning(unsupported, "max"), {
		requested: "max",
		warning: "Reasoning max is not supported by openai/upper-ceiling; running that model without requested reasoning.",
	}, "unsupported max is omitted without clamping");
	eq(resolveModelReasoning(supported, undefined), {}, "unset reasoning is unchanged");
});

test("buildSimpleStreamOptions carries request semantics and a fresh session id", () => {
	const model = fakeModel("openai", "reasoner", { reasoning: true });
	const options = buildSimpleStreamOptions(model, 2048, 0.3, undefined, "max");
	eq(options.maxTokens, 2048, "token cap input is unchanged");
	eq(options.temperature, 0.3, "temperature input is unchanged");
	eq(options.reasoning, "max", "max reasoning is attached");
	eq(Object.hasOwn(options, "cacheRetention"), false, "cacheRetention is omitted by default");
	if (!options.sessionId?.startsWith("pi-fusion-")) throw new Error(`unexpected session id: ${options.sessionId}`);

	const cacheOff = buildSimpleStreamOptions(model, 2048, 0.3, undefined, "high", "none");
	eq(cacheOff.cacheRetention, "none", "explicit cacheRetention is forwarded");
	if (cacheOff.sessionId === options.sessionId) throw new Error("independent option builds must get fresh session ids");
});

test("buildSimpleStreamOptions omits temperature for GitHub Copilot gpt-5.6-sol", () => {
	const model = fakeModel("github-copilot", "gpt-5.6-sol", { api: "openai-responses" as Api });
	const options = buildSimpleStreamOptions(model, 2048, 0.3, undefined);
	eq(Object.hasOwn(options, "temperature"), false, "unsupported temperature property is omitted");
});

test("buildSimpleStreamOptions keeps temperature for neighboring GitHub Copilot models", () => {
	const model = fakeModel("github-copilot", "gpt-5.6", { api: "openai-responses" as Api });
	const options = buildSimpleStreamOptions(model, 2048, 0.3, undefined);
	eq(options.temperature, 0.3, "neighboring Copilot model retains temperature");
});

test("buildSimpleStreamOptions keeps temperature for gpt-5.6-sol under another provider", () => {
	const model = fakeModel("openai", "gpt-5.6-sol", { api: "openai-responses" as Api });
	const options = buildSimpleStreamOptions(model, 2048, 0.3, undefined);
	eq(options.temperature, 0.3, "same model id under another provider retains temperature");
});

test("callModelText dispatches through streamSimple with cacheRetention none and unique sessionIds", async () => {
	const model = fakeModel("openai", "reasoner", { reasoning: true });
	const { registry, calls, wasAuthAsked } = registryWithMessages([
		withUsage(fauxAssistantMessage("one"), makeUsage({ input: 1, output: 2 })),
		withUsage(fauxAssistantMessage("two"), makeUsage({ input: 3, output: 4 })),
	]);
	const first = await callModelText(registry, model, "system", "a", 256, 0.3, undefined, "max");
	const second = await callModelText(registry, model, "system", "b", 256, 0.3, undefined, "max");

	eq(first.content, [{ type: "text", text: "one" }], "first response comes from streamSimple");
	eq(second.content, [{ type: "text", text: "two" }], "second response comes from streamSimple");
	eq(wasAuthAsked(), false, "auth is left to registry.streamSimple");
	eq(calls.length, 2, "both calls dispatch through streamSimple");
	eq(calls[0].options.cacheRetention, "none", "single-turn calls disable prompt caching");
	eq(calls[0].options.reasoning, "max", "max reasoning reaches streamSimple");
	eq(calls[0].options.temperature, 0.3, "temperature reaches streamSimple");
	eq(calls[0].context.systemPrompt, "system", "systemPrompt reaches context");
	eq((calls[0].context.messages[0] as { content: string }).content, "a", "user message reaches context");
	if (!calls.every((c) => c.options.sessionId?.startsWith("pi-fusion-"))) {
		throw new Error(`unexpected session ids: ${calls.map((c) => c.options.sessionId)}`);
	}
	if (calls[0].options.sessionId === calls[1].options.sessionId) {
		throw new Error("independent calls must not share a sessionId");
	}
});

test("runSimpleStream throws provider error and aborted stop reasons", async () => {
	const model = fakeModel("openai", "m");
	const errorReg = registryWithMessages([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad key" }),
	]);
	let errorThrown: unknown;
	try {
		await callModelText(errorReg.registry, model, "system", "user", 10, 0.1, undefined);
	} catch (err) {
		errorThrown = err;
	}
	if (!(errorThrown instanceof Error) || errorThrown.message !== "bad key") {
		throw new Error(`expected provider error message, got ${String(errorThrown)}`);
	}

	const abortedReg = registryWithMessages([fauxAssistantMessage("", { stopReason: "aborted" })]);
	let abortedThrown: unknown;
	try {
		await callModelText(abortedReg.registry, model, "system", "user", 10, 0.1, undefined);
	} catch (err) {
		abortedThrown = err;
	}
	if (!(abortedThrown instanceof Error) || abortedThrown.message !== "Model stopped with reason: aborted") {
		throw new Error(`expected aborted stop error, got ${String(abortedThrown)}`);
	}
});

test("tool loop shares one sessionId, omits cacheRetention, and reuses max reasoning", async () => {
	const model = fakeModel("openai", "reasoner", { reasoning: true });
	const toolEvents: string[] = [];
	const { registry, calls, wasAuthAsked } = registryWithMessages([
		toolTurn(),
		fauxAssistantMessage("final answer"),
	]);
	const result = await callModelWithTools(
		registry,
		model,
		"system",
		"task",
		2048,
		0.3,
		undefined,
		[probeTool],
		1,
		{ cwd: "/tmp" } as ExtensionContext,
		(event) => toolEvents.push(event.name),
		"max",
	);

	eq(wasAuthAsked(), false, "tool loop never resolves auth directly");
	eq(result.cappedOut, true, "loop reached the forced-final turn");
	eq(result.turns, 2, "initial tool turn plus forced final turn");
	eq(toolEvents, ["probe"], "existing callback position remains compatible");
	eq(calls.length, 2, "each turn dispatches through streamSimple");
	eq(calls[0].options.reasoning, "max", "initial turn uses max reasoning");
	eq(calls[1].options.reasoning, "max", "forced-final turn uses max reasoning");
	eq(Object.hasOwn(calls[0].options, "cacheRetention"), false, "multi-turn omits cacheRetention");
	eq(Object.hasOwn(calls[1].options, "cacheRetention"), false, "forced-final turn omits cacheRetention");
	if (calls[0].options.sessionId !== calls[1].options.sessionId) {
		throw new Error("every turn of one tool loop must share a sessionId");
	}
	if (!calls[0].options.sessionId?.startsWith("pi-fusion-")) {
		throw new Error(`unexpected loop session id: ${calls[0].options.sessionId}`);
	}
	if (!(calls[1].context.systemPrompt ?? "").includes("tool-call limit")) {
		throw new Error("forced final turn nudges the model to write its final answer");
	}
});

test("panelToolContext preserves prototype methods, blocks nested tools, and exposes the panelist model", async () => {
	class FakeCtx {
		cwd = "/tmp";
		thinkingLevel = "low" as ThinkingLevel;
		isProjectTrusted() { return true; }
	}
	const outer = new FakeCtx();
	let outerExecuteCalled = false;
	Object.assign(outer, {
		tools: [{ name: "read" }],
		executeTool: async () => {
			outerExecuteCalled = true;
			return { isError: false };
		},
	});
	const panelModel = fakeModel("panel", "p");
	const child = panelToolContext(outer as unknown as ExtensionContext, panelModel, "high");

	eq((child as unknown as { cwd: string }).cwd, "/tmp", "own session fields copied");
	eq((child as unknown as { isProjectTrusted(): boolean }).isProjectTrusted(), true, "prototype methods survive");
	if (child.model !== panelModel) throw new Error("panelist model is exposed on the child context");
	eq(child.thinkingLevel, "high", "panelist thinking level is exposed");
	if (child.tools.length !== 0) throw new Error("outer tools must not leak into panel tools");
	if (child.executeTool === (outer as unknown as { executeTool: unknown }).executeTool) {
		throw new Error("outer executeTool must not be reused");
	}
	const blocked = await child.executeTool("fusion", {}) as any;
	eq(blocked.isError, true, "nested tool calls fail closed");
	eq(blocked.result.content, [
		{ type: "text", text: "Nested tool calls are not available to panel tools" },
	], "nested tool error wording is stable");
	eq(outerExecuteCalled, false, "outer executeTool is never invoked");
});

test("panelToolContext handles non-configurable Pi 1.1 tools and executeTool descriptors", async () => {
	class FakeCtx {
		cwd = "/tmp";
		thinkingLevel = "low" as ThinkingLevel;
		isProjectTrusted() { return true; }
	}
	const outer = new FakeCtx();
	let outerExecuteCalled = false;
	Object.defineProperties(outer, {
		tools: {
			get: () => [{ name: "read" }],
			enumerable: true,
			configurable: false,
		},
		executeTool: {
			value: async () => {
				outerExecuteCalled = true;
				return { isError: false };
			},
			writable: false,
			configurable: false,
		},
		model: {
			value: fakeModel("outer", "o"),
			configurable: false,
		},
	});
	const panelModel = fakeModel("panel", "p");
	const child = panelToolContext(outer as unknown as ExtensionContext, panelModel, "high");

	eq((child as unknown as { isProjectTrusted(): boolean }).isProjectTrusted(), true, "prototype methods survive");
	if (child.model !== panelModel) throw new Error("panelist model is exposed on the child context");
	eq(child.thinkingLevel, "high", "panelist thinking level is exposed");
	eq(child.tools, [], "outer tools must not leak into panel tools");
	if (child.executeTool === (outer as unknown as { executeTool: unknown }).executeTool) {
		throw new Error("outer executeTool must not be reused");
	}
	const blocked = await child.executeTool("fusion", {}) as any;
	eq(blocked.isError, true, "nested tool calls fail closed");
	eq(outerExecuteCalled, false, "outer executeTool is never invoked");
});

test("panelToolContext also works for a plain non-tool ExtensionContext", async () => {
	const outer = { cwd: "/tmp" } as ExtensionContext;
	const panelModel = fakeModel("panel", "p");
	const child = panelToolContext(outer, panelModel, "max");
	eq(child.cwd, "/tmp", "session fields survive the adapter");
	eq(child.thinkingLevel, "max", "thinking level is exposed");
	eq(child.tools.length, 0, "a non-tool caller gets no nested tools");
	const blocked = await child.executeTool("fusion", {}) as any;
	eq(blocked.isError, true, "nested calls fail closed");
});

test("tool loop calls def.prepareArguments before def.execute", async () => {
	const model = fakeModel("openai", "m");
	const rawArgs = { path: "a.ts" };
	const preparedArgs = { path: "/tmp/a.ts" };
	const seenPrepare: unknown[] = [];
	const seenExecute: unknown[] = [];
	const preparingTool = {
		name: "probe",
		description: "probe",
		parameters: { type: "object", properties: {} },
		prepareArguments(args: unknown) {
			seenPrepare.push(args);
			return preparedArgs;
		},
		async execute(_id: string, args: unknown) {
			seenExecute.push(args);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	} as any;
	const { registry } = registryWithMessages([
		fauxAssistantMessage(fauxToolCall("probe", rawArgs), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const result = await callModelWithTools(
		registry,
		model,
		"system",
		"task",
		256,
		0.3,
		undefined,
		[preparingTool],
		5,
		{ cwd: "/tmp" } as ExtensionContext,
	);

	eq(result.toolCalls, [{ name: "probe", ok: true }], "tool executed successfully");
	eq(seenPrepare, [rawArgs], "prepareArguments receives raw tool arguments");
	eq(seenExecute, [preparedArgs], "execute receives prepared arguments");
});

test("sumUsage sums every token and cost field and preserves optional fields only when present", () => {
	eq(sumUsage([undefined, undefined]), undefined, "no usage yields undefined");
	const a = makeUsage({
		input: 10,
		output: 20,
		cacheRead: 3,
		cacheWrite: 4,
		totalTokens: 37,
		reasoning: 7,
		cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
	});
	const b = makeUsage({
		input: 5,
		output: 6,
		cacheRead: 1,
		cacheWrite: 2,
		totalTokens: 14,
		cacheWrite1h: 9,
		cost: { input: 0.5, output: 1, cacheRead: 0.5, cacheWrite: 1, total: 3 },
	});
	const summed = sumUsage([a, undefined, b]);
	eq(summed?.input, 15, "input sums");
	eq(summed?.output, 26, "output sums");
	eq(summed?.cacheRead, 4, "cacheRead sums");
	eq(summed?.cacheWrite, 6, "cacheWrite sums");
	eq(summed?.cacheWrite1h, 9, "cacheWrite1h is retained when present");
	eq(summed?.reasoning, 7, "reasoning is retained when present");
	eq(summed?.totalTokens, 51, "totalTokens sums");
	eq(summed?.cost, { input: 1.5, output: 3, cacheRead: 3.5, cacheWrite: 5, total: 13 }, "cost sums");

	const noOptional = sumUsage([makeUsage({ input: 1, output: 1 })]);
	if (!noOptional) throw new Error("expected aggregated usage");
	eq(Object.hasOwn(noOptional, "cacheWrite1h"), false, "cacheWrite1h omitted when no input has it");
	eq(Object.hasOwn(noOptional, "reasoning"), false, "reasoning omitted when no input has it");

	const zeroReasoning = sumUsage([makeUsage({ input: 1, output: 1, reasoning: 0 })]);
	if (!zeroReasoning) throw new Error("expected aggregated usage");
	eq(Object.hasOwn(zeroReasoning, "reasoning"), true, "zero reasoning is retained");
	eq(zeroReasoning.reasoning, 0, "zero reasoning remains zero");
});

test("sumUsage is defensive against missing, partial, and non-finite fields", () => {
	const missingCost = {
		input: 1,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
		totalTokens: 10,
	} as unknown as Usage;
	const partialCost = {
		input: 5,
		output: 6,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 11,
		cost: { input: 0.5 },
		reasoning: Number.NaN,
		cacheWrite1h: Number.POSITIVE_INFINITY,
	} as unknown as Usage;
	const summed = sumUsage([missingCost, partialCost]);
	if (!summed) throw new Error("expected aggregated usage");
	eq(summed.input, 6, "input sums");
	eq(summed.output, 8, "output sums");
	eq(summed.totalTokens, 21, "totalTokens sums");
	eq(summed.cost, { input: 0.5, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, "missing cost defaults to zero");
	eq(Object.hasOwn(summed, "reasoning"), false, "non-finite reasoning is ignored");
	eq(Object.hasOwn(summed, "cacheWrite1h"), false, "non-finite cacheWrite1h is ignored");
	const numbers = [
		summed.input,
		summed.output,
		summed.cacheRead,
		summed.cacheWrite,
		summed.totalTokens,
		summed.cost.input,
		summed.cost.output,
		summed.cost.cacheRead,
		summed.cost.cacheWrite,
		summed.cost.total,
	];
	if (!numbers.every((n) => Number.isFinite(n))) throw new Error("sumUsage produced a non-finite number");
	if (JSON.stringify(summed).includes("null")) throw new Error("NaN leaked into summed usage");
});

test("executePanelModel sanitizes raw provider errors so secrets never leak", async () => {
	const model = fakeModel("openai", "panel");
	const secret = "secret-prompt-token-XYZ api-key-sk-123";
	const { registry } = registryWithMessages([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: secret }),
	]);
	const result = await executePanelModel({
		registry,
		model,
		taskText: secret,
		maxOutputTokens: 256,
		temperature: 0.2,
		toolDefs: [],
		maxToolCalls: 4,
		ctx: { cwd: "/tmp" } as ExtensionContext,
	});
	eq(result.error, "provider call failed", "raw error text is replaced with a safe classification");
	if (JSON.stringify(result).includes("secret-prompt-token-XYZ") || JSON.stringify(result).includes("sk-123")) {
		throw new Error("raw provider error text leaked into PanelResult");
	}
	eq(sanitizeProviderError(new Error("Payment Required: insufficient_quota")), "insufficient credits or quota exceeded", "credit/quota classified");
	eq(sanitizeProviderError(new Error("HTTP 429 too many requests")), "rate limited (429)", "rate limit keeps classifyAllPanelFailure compatibility");
	eq(sanitizeProviderError(new Error("request aborted by user")), "request aborted", "abort classified");
	eq(sanitizeProviderError(new Error("upstream timed out")), "provider request timed out", "timeout classified");
	eq(sanitizeProviderError(new Error("invalid api key")), "provider authentication failed", "auth classified");
	eq(sanitizeProviderError(new Error("404 not found")), "model or provider endpoint not found", "not found classified");
	eq(sanitizeProviderError(new Error("overloaded")), "provider service unavailable", "overload classified");
	eq(sanitizeProviderError("weird failure"), "provider call failed", "unknown classified safely");
});

test("tool loop forwards out.isError and trips the circuit breaker after 3 errors", async () => {
	const model = fakeModel("openai", "m");
	const failingTool = {
		name: "probe",
		description: "probe",
		parameters: { type: "object", properties: {} },
		async execute() {
			return { content: [{ type: "text", text: "exit 1" }], details: {}, isError: true };
		},
	} as any;
	const events: boolean[] = [];
	const { registry, calls } = registryWithMessages([
		toolTurn("probe", { i: 1 }),
		toolTurn("probe", { i: 2 }),
		toolTurn("probe", { i: 3 }),
		fauxAssistantMessage("final answer"),
	]);
	const result = await callModelWithTools(
		registry,
		model,
		"system",
		"task",
		256,
		0.3,
		undefined,
		[failingTool],
		10,
		{ cwd: "/tmp" } as ExtensionContext,
		(event) => events.push(event.ok),
	);
	eq(result.toolCalls, [
		{ name: "probe", ok: false },
		{ name: "probe", ok: false },
		{ name: "probe", ok: false },
	], "isError results are recorded as failed tool calls");
	eq(events, [false, false, false], "onToolEvent receives ok: false for isError results");
	eq(result.cappedOut, true, "3 consecutive errors trip the circuit breaker");
	eq(result.turns, 4, "three error turns plus forced final turn");
	const toolResults = calls[3].context.messages.filter((m) => m.role === "toolResult") as Array<{ isError?: boolean }>;
	eq(toolResults.length, 3, "all three tool results are in the transcript");
	eq(toolResults.every((m) => m.isError === true), true, "toolResult messages carry isError: true");
});

test("multi-turn usage sums across turns and feeds cumulative panel diagnostics", async () => {
	const model = fakeModel("openai", "m");
	const firstUsage = makeUsage({ input: 100, output: 10, cacheRead: 5, totalTokens: 115, reasoning: 2 });
	const secondUsage = makeUsage({ input: 200, output: 20, cacheRead: 7, totalTokens: 227, reasoning: 4 });
	const { registry } = registryWithMessages([
		withUsage(toolTurn(), firstUsage),
		withUsage(fauxAssistantMessage("answer", { stopReason: "length" }), secondUsage),
	]);
	const result = await callModelWithTools(
		registry,
		model,
		"system",
		"task",
		256,
		0.3,
		undefined,
		[probeTool],
		5,
		{ cwd: "/tmp" } as ExtensionContext,
	);

	eq(result.turns, 2, "both turns completed");
	eq(result.usage?.input, 300, "input summed across turns");
	eq(result.usage?.output, 30, "output summed across turns");
	eq(result.usage?.cacheRead, 12, "cacheRead summed across turns");
	eq(result.usage?.reasoning, 6, "reasoning summed across turns");
	eq(result.usage?.totalTokens, 342, "totalTokens summed across turns");
	eq(getPanelDiagnostics(result.message, result.usage), {
		stop_reason: "length",
		truncated: true,
		usage: { input: 300, output: 30, reasoning: 6, cache_read: 12, cache_write: 0, total: 342 },
	}, "diagnostics keep the final stop reason and cumulative usage");
});

test("mid-loop failure preserves partial tool progress and raw usage", async () => {
	const model = fakeModel("openai", "m");
	const firstUsage = makeUsage({ input: 10, output: 5, totalTokens: 15 });
	const { registry, calls } = registryWithMessages([
		withUsage(toolTurn(), firstUsage),
		new Error("network down"),
	]);
	const panel = await executePanelModel({
		registry,
		model,
		taskText: "task",
		maxOutputTokens: 256,
		temperature: 0.3,
		toolDefs: [probeTool],
		maxToolCalls: 5,
		ctx: { cwd: "/tmp" } as ExtensionContext,
	});
	eq(panel.error, "provider call failed", "raw error message is sanitized");
	eq(panel.content, "", "failed panel has no content");
	eq(panel.tools, { turns: 1, tool_calls: [{ name: "probe", ok: true }], capped: false }, "partial tools are preserved");
	eq(panel.rawUsage?.input, 10, "partial raw usage is preserved");
	eq(panel.rawUsage?.output, 5, "partial raw output usage is preserved");
	eq(calls.length, 2, "second turn failed after the tool ran");

	const direct = registryWithMessages([
		withUsage(toolTurn(), firstUsage),
		new Error("second failure"),
	]);
	let caught: unknown;
	try {
		await callModelWithTools(
			direct.registry,
			model,
			"system",
			"task",
			256,
			0.3,
			undefined,
			[probeTool],
			5,
			{ cwd: "/tmp" } as ExtensionContext,
		);
	} catch (err) {
		caught = err;
	}
	if (!(caught instanceof ToolLoopError)) throw new Error("expected ToolLoopError");
	eq(caught.turns, 1, "completed turns preserved on the error");
	eq(caught.toolCalls, [{ name: "probe", ok: true }], "executed tool calls preserved on the error");
	eq(caught.rawUsage?.input, 10, "raw usage preserved on the error");
});

test("executePanelModel runs a single-turn panelist with cacheRetention none", async () => {
	const model = fakeModel("openai", "panel");
	const response = withUsage(
		fauxAssistantMessage("panel answer"),
		makeUsage({ input: 11, output: 7, totalTokens: 18 }),
	);
	const { registry, calls, wasAuthAsked } = registryWithMessages([response]);
	const result = await executePanelModel({
		registry,
		model,
		taskText: "question",
		maxOutputTokens: 512,
		temperature: 0.2,
		reasoning: "high",
		toolDefs: [],
		maxToolCalls: 4,
		ctx: { cwd: "/tmp" } as ExtensionContext,
	});

	eq(wasAuthAsked(), false, "auth is left to streamSimple");
	eq(result.model, "openai/panel", "model display is attached");
	eq(result.provider, "openai", "provider is attached");
	eq(result.id, "panel", "id is attached");
	eq(result.content, "panel answer", "content is returned");
	eq(result.error, undefined, "no error for non-empty content");
	eq(result.tools, undefined, "no tool metadata for single-turn calls");
	eq(result.diagnostics, {
		stop_reason: "stop",
		truncated: false,
		usage: { input: 11, output: 7, cache_read: 0, cache_write: 0, total: 18 },
	}, "diagnostics are attached");
	eq(result.rawUsage?.input, 11, "raw usage is attached");
	eq(calls.length, 1, "single streamSimple call");
	eq(calls[0].options.cacheRetention, "none", "single-turn panel call disables caching");
	eq(calls[0].options.reasoning, "high", "panel reasoning reaches streamSimple");
	if (!(calls[0].context.systemPrompt ?? "").includes("capped at roughly 512 output tokens")) {
		throw new Error("panel prompt includes output budget guidance");
	}
	if ((calls[0].context.systemPrompt ?? "").includes("You have access to tools")) {
		throw new Error("single-turn prompt must not advertise tools");
	}
});

test("executePanelModel runs a tool loop, builds tool prompt, and reports cumulative diagnostics", async () => {
	const model = fakeModel("openai", "tooled");
	const firstUsage = makeUsage({ input: 20, output: 5, totalTokens: 25 });
	const secondUsage = makeUsage({ input: 30, output: 9, totalTokens: 39 });
	const { registry, calls } = registryWithMessages([
		withUsage(toolTurn(), firstUsage),
		withUsage(fauxAssistantMessage("tool-aided answer"), secondUsage),
	]);
	const events: string[] = [];
	const result = await executePanelModel({
		registry,
		model,
		taskText: "task",
		maxOutputTokens: 512,
		temperature: 0.2,
		toolDefs: [probeTool],
		maxToolCalls: 5,
		ctx: { cwd: "/tmp" } as ExtensionContext,
		onToolEvent: (ev) => events.push(`${ev.name}:${ev.turn}:${ev.ok}`),
	});

	eq(result.content, "tool-aided answer", "tool-loop final text is returned");
	eq(result.tools, {
		turns: 2,
		tool_calls: [{ name: "probe", ok: true }],
		capped: false,
	}, "tool metadata is returned");
	eq(result.diagnostics?.usage, {
		input: 50,
		output: 14,
		cache_read: 0,
		cache_write: 0,
		total: 64,
	}, "diagnostics carry cumulative usage across turns");
	eq(result.rawUsage?.input, 50, "raw usage is cumulative");
	eq(events, ["probe:1:true"], "onToolEvent is forwarded");
	if (!(calls[0].context.systemPrompt ?? "").includes("You have access to tools")) {
		throw new Error("tool-loop prompt advertises tools");
	}
	eq(Object.hasOwn(calls[0].options, "cacheRetention"), false, "tool loop omits cacheRetention");
	if (calls[0].options.sessionId !== calls[1].options.sessionId) {
		throw new Error("panel tool-loop turns share a sessionId");
	}
});

test("executePanelModel keeps partial text from a length-truncated response and flags it", async () => {
	const model = fakeModel("openai", "panel");
	const { registry } = registryWithMessages([
		fauxAssistantMessage("partial answer", { stopReason: "length" }),
	]);
	const result = await executePanelModel({
		registry,
		model,
		taskText: "task",
		maxOutputTokens: 32,
		temperature: 0.1,
		toolDefs: [],
		maxToolCalls: 4,
		ctx: { cwd: "/tmp" } as ExtensionContext,
	});
	eq(result.content, "partial answer", "partial answer is kept");
	eq(result.error, undefined, "non-empty truncated output is still a response");
	eq(result.diagnostics?.stop_reason, "length", "stop reason is length");
	eq(result.diagnostics?.truncated, true, "truncated flag is set");
});

test("executePanelModel classifies empty output as failure and catches errors", async () => {
	const model = fakeModel("openai", "panel");
	const base = {
		model,
		taskText: "task",
		maxOutputTokens: 256,
		temperature: 0.2,
		maxToolCalls: 4,
		ctx: { cwd: "/tmp" } as ExtensionContext,
	};

	const empty = registryWithMessages([fauxAssistantMessage("", { stopReason: "stop" })]);
	const emptyResult = await executePanelModel({ ...base, registry: empty.registry, toolDefs: [] });
	eq(emptyResult.content, "", "empty content is cleared");
	eq(emptyResult.error, "empty response", "empty output is classified as failure");
	eq(emptyPanelError("", false), "empty response", "emptyPanelError wording is unchanged");

	const capped = registryWithMessages([
		toolTurn(),
		fauxAssistantMessage("", { stopReason: "stop" }),
	]);
	const cappedResult = await executePanelModel({
		...base,
		registry: capped.registry,
		toolDefs: [probeTool],
		maxToolCalls: 1,
	});
	eq(cappedResult.content, "", "empty capped content is cleared");
	eq(cappedResult.error, "no text answer (tool-call budget or loop guard hit)", "capped empty is classified");
	eq(cappedResult.tools?.capped, true, "capped flag is preserved");

	const failing = registryWithMessages([new Error("stream exploded")]);
	const failedResult = await executePanelModel({ ...base, registry: failing.registry, toolDefs: [] });
	eq(failedResult.content, "", "failed content is empty");
	eq(failedResult.error, "provider call failed", "thrown error is sanitized");
	eq(failedResult.diagnostics, undefined, "no diagnostics on a failed single-turn call");
});

test("executeJudgeAnalysis scans past an Example {} for the real analysis without retrying", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 8000 });
	const { registry, calls } = registryWithMessages([
		fauxAssistantMessage('Example: {} followed by\nActual: {"consensus":["agreed"]}', { stopReason: "stop" }),
	]);
	const result = await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "task",
		responses: judgeResponses,
		maxCompletionTokens: 512,
		temperature: 0.1,
		parseAnalysis,
	});
	eq(result.analysis?.consensus, ["agreed"], "valid analysis after an empty example is extracted");
	eq(calls.length, 1, "no retry is needed when a later balanced object validates");
});

test("executeJudgeAnalysis ignores JSON-looking ts fence and extracts the real payload outside it", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 8000 });
	const text = [
		"Example code:",
		"```ts",
		'const x = {"a": 1};',
		"```",
		"Result:",
		'{"consensus": ["x"]}',
	].join("\n");
	const { registry, calls } = registryWithMessages([
		fauxAssistantMessage(text, { stopReason: "stop" }),
	]);
	const result = await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "task",
		responses: judgeResponses,
		maxCompletionTokens: 512,
		temperature: 0.1,
		parseAnalysis,
	});
	eq(result.analysis?.consensus, ["x"], "payload outside the ts fence is extracted");
	eq(calls.length, 1, "no retry when the outside payload validates");
});

test("executeJudgeAnalysis parses a response and includes the system prompt in both channels", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 8000 });
	const judgeUsage = makeUsage({ input: 40, output: 10, totalTokens: 50 });
	const json = JSON.stringify({ consensus: ["yes"], blind_spots: ["no"] });
	const { registry, calls } = registryWithMessages([
		withUsage(fauxAssistantMessage(json, { stopReason: "stop" }), judgeUsage),
	]);
	const responses: PanelResult[] = [
		{ model: "openai/a", provider: "openai", id: "a", content: "answer A" },
		{
			model: "openai/b",
			provider: "openai",
			id: "b",
			content: "partial B",
			diagnostics: { stop_reason: "length", truncated: true },
		},
	];
	const result = await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "the task",
		responses,
		maxCompletionTokens: 1024,
		temperature: 0.2,
		reasoning: "high",
		parseAnalysis,
	});

	eq(result.analysis, {
		consensus: ["yes"],
		contradictions: [],
		partial_coverage: [],
		unique_insights: [],
		blind_spots: ["no"],
	}, "analysis is parsed");
	eq(result.warning, undefined, "no warning on success");
	eq(result.failureReason, undefined, "no failure reason on success");
	eq(result.diagnostics, {
		stop_reason: "stop",
		truncated: false,
		usage: { input: 40, output: 10, cache_read: 0, cache_write: 0, total: 50 },
	}, "judge diagnostics are attached");
	eq(result.rawUsage?.input, 40, "judge raw usage is attached");
	eq(calls.length, 1, "single judge call");
	eq(calls[0].options.cacheRetention, "none", "judge call disables caching");
	eq(calls[0].options.reasoning, "high", "judge reasoning reaches streamSimple");
	eq(calls[0].context.systemPrompt, JUDGE_SYSTEM_PROMPT, "system prompt is sent as systemPrompt");
	const userMessage = calls[0].context.messages[0] as { content: string };
	if (!userMessage.content.startsWith(JUDGE_SYSTEM_PROMPT)) {
		throw new Error("judge system prompt must also travel in the user message");
	}
	if (!userMessage.content.includes("Task:\nthe task")) throw new Error("judge user message includes task");
	if (!userMessage.content.includes("--- Response from openai/a ---\nanswer A")) {
		throw new Error("judge user message includes first response");
	}
	if (!userMessage.content.includes("[panelist stopped at its output-token limit:")) {
		throw new Error("length-truncated panelist gets the INCOMPLETE banner");
	}
});

test("executeJudgeAnalysis budgets panelist text by the judge context window", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 32768 });
	// 2 responses -> max(2*2, 8) = 8 -> budget = 4096 bytes per response.
	const longResponse = "x".repeat(5000);
	const { registry, calls } = registryWithMessages([
		fauxAssistantMessage(JSON.stringify({ consensus: ["ok"] }), { stopReason: "stop" }),
	]);
	await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "task",
		responses: [
			{ model: "openai/a", provider: "openai", id: "a", content: longResponse },
			{ model: "openai/b", provider: "openai", id: "b", content: "short" },
		],
		maxCompletionTokens: 512,
		temperature: 0.1,
		parseAnalysis,
	});
	const userMessage = calls[0].context.messages[0] as { content: string };
	if (!userMessage.content.includes("[truncated for judge context window]")) {
		throw new Error("long panelist text should be truncated to the per-response budget");
	}
	if (userMessage.content.includes("x".repeat(4200))) {
		throw new Error("panelist text exceeded the derived per-response byte budget");
	}
});

test("executeJudgeAnalysis retries once with the retry prompt and sums usage across attempts", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 8000 });
	const firstUsage = makeUsage({ input: 100, output: 10, totalTokens: 110 });
	const secondUsage = makeUsage({ input: 120, output: 20, totalTokens: 140 });
	const { registry, calls } = registryWithMessages([
		withUsage(fauxAssistantMessage("not json at all", { stopReason: "stop" }), firstUsage),
		withUsage(
			fauxAssistantMessage(JSON.stringify({ consensus: ["ok"] }), { stopReason: "stop" }),
			secondUsage,
		),
	]);
	const result = await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "task",
		responses: judgeResponses,
		maxCompletionTokens: 512,
		temperature: 0.1,
		parseAnalysis,
	});

	eq(result.analysis?.consensus, ["ok"], "retry analysis is parsed");
	eq(result.warning, undefined, "no warning after successful retry");
	eq(calls.length, 2, "retried exactly once");
	eq(calls[0].context.systemPrompt, JUDGE_SYSTEM_PROMPT, "first attempt uses the base judge prompt");
	eq(calls[1].context.systemPrompt, JUDGE_RETRY_SYSTEM_PROMPT, "retry uses the retry judge prompt");
	eq(calls[0].options.cacheRetention, "none", "first attempt disables caching");
	eq(calls[1].options.cacheRetention, "none", "retry disables caching");
	if (calls[0].options.sessionId === calls[1].options.sessionId) {
		throw new Error("retry is an independent call and gets a fresh sessionId");
	}
	eq(result.rawUsage?.input, 220, "raw usage sums both attempts");
	eq(result.rawUsage?.output, 30, "raw output usage sums both attempts");
	eq(result.rawUsage?.totalTokens, 250, "total usage sums both attempts");
	eq(result.diagnostics?.usage?.input, 120, "diagnostics reflect the final attempt message");
	eq(result.diagnostics?.usage?.output, 20, "final attempt output in diagnostics");
});

test("executeJudgeAnalysis flags a length-truncated unparseable judge instead of generic JSON warning", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 8000 });
	const firstUsage = makeUsage({ input: 10, output: 20, totalTokens: 30 });
	const secondUsage = makeUsage({ input: 5, output: 8, totalTokens: 13 });
	const { registry, calls } = registryWithMessages([
		withUsage(fauxAssistantMessage("{\"consensus\": [\"unfinished", { stopReason: "length" }), firstUsage),
		withUsage(fauxAssistantMessage("still not json", { stopReason: "length" }), secondUsage),
	]);
	const result = await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "task",
		responses: judgeResponses,
		maxCompletionTokens: 512,
		temperature: 0.1,
		parseAnalysis,
	});

	eq(result.analysis, undefined, "no analysis from unparseable output");
	eq(calls.length, 2, "unparseable output is retried once");
	eq(result.diagnostics?.stop_reason, "length", "final stop reason is length");
	eq(result.diagnostics?.truncated, true, "diagnostics flag truncation");
	eq(result.warning, "Judge hit its output-token limit and returned incomplete JSON; analysis is unavailable. Use /fusion-report for raw panel text.", "length-truncated warning is specific");
	eq(result.failureReason, "unexpected_error", "failure reason is unexpected_error");
	eq(result.rawUsage?.input, 15, "raw usage sums both failed attempts");
	eq(result.rawUsage?.output, 28, "raw output usage sums both failed attempts");
});

test("executeJudgeAnalysis catches a thrown judge error and returns a warning", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 8000 });
	const { registry } = registryWithMessages([new Error("judge offline")]);
	const result = await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "task",
		responses: judgeResponses,
		maxCompletionTokens: 512,
		temperature: 0.1,
		parseAnalysis,
	});
	eq(result.analysis, undefined, "no analysis on error");
	eq(result.warning, "Judge call failed; analysis is unavailable. Use /fusion-report for raw panel text.", "thrown error becomes judge warning");
	eq(result.failureReason, "unexpected_error", "failure reason is unexpected_error");
	eq(result.diagnostics, undefined, "no diagnostics when no judge message completed");
	eq(result.rawUsage, undefined, "no raw usage when no judge message completed");
});

test("executeJudgeAnalysis preserves prior attempt usage when a later attempt throws", async () => {
	const judge = fakeModel("openai", "judge", { contextWindow: 8000 });
	const firstUsage = makeUsage({ input: 30, output: 4, totalTokens: 34 });
	const { registry } = registryWithMessages([
		withUsage(fauxAssistantMessage("not json", { stopReason: "stop" }), firstUsage),
		new Error("retry exploded"),
	]);
	const result = await executeJudgeAnalysis({
		registry,
		judge,
		taskText: "task",
		responses: judgeResponses,
		maxCompletionTokens: 512,
		temperature: 0.1,
		parseAnalysis,
	});
	eq(result.analysis, undefined, "no analysis on retry error");
	eq(result.warning, "Judge call failed; analysis is unavailable. Use /fusion-report for raw panel text.", "thrown error becomes judge warning");
	eq(result.rawUsage?.input, 30, "prior attempt usage is preserved");
	eq(result.diagnostics?.usage?.input, 30, "last completed message diagnostics are preserved");
});

test("getPanelDiagnostics keeps only stop reason and numeric usage", () => {
	const message = {
		...fauxAssistantMessage([fauxThinking("SECRET chain-of-thought"), fauxText("visible answer")], { stopReason: "length" }),
		usage: {
			input: 321,
			output: 2048,
			reasoning: 1234,
			cacheRead: 10,
			cacheWrite: 20,
			totalTokens: 2399,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const diagnostics = getPanelDiagnostics(message);
	eq(diagnostics, {
		stop_reason: "length",
		truncated: true,
		usage: { input: 321, output: 2048, reasoning: 1234, cache_read: 10, cache_write: 20, total: 2399 },
	}, "diagnostics project numeric usage and the stop reason");
	eq(getPanelDiagnostics({ ...message, usage: { ...message.usage, reasoning: 0 } }).usage?.reasoning, 0, "zero reasoning usage is retained");
	if (JSON.stringify(diagnostics).includes("SECRET")) throw new Error("diagnostics must not retain reasoning content");

	const override = makeUsage({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 });
	eq(getPanelDiagnostics(message, override).usage, {
		input: 1,
		output: 2,
		cache_read: 3,
		cache_write: 4,
		total: 10,
	}, "overrideUsage replaces message usage");
});
