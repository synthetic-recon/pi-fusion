/**
 * Low-level LLM calls for pi-fusion.
 */

import {
	getSupportedThinkingLevels,
	hasApi,
	type Api,
	type AssistantMessage,
	type CacheRetention,
	type Context,
	type Message,
	type Model,
	type ModelsSimpleStreamOptions,
	type ThinkingLevel,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext, ExtensionToolContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { TOOL_OUTPUT_MAX_BYTES } from "./config.ts";
import { modelDisplay } from "./selection.ts";
import type { FusionToolDef } from "./tools.ts";
import type {
	FusionAnalysis,
	FusionDetails,
	PanelResponseDiagnostics,
	PanelResult,
	PanelToolUsage,
	PanelUsage,
} from "./types.ts";
import { extractJsonMatching, truncateToBytes } from "./utils.ts";

type ToolContent = ToolResultMessage["content"];

export const PANEL_SYSTEM_PROMPT = `You are an independent panelist in a multi-model deliberation.

Answer the user's question thoroughly and to the best of your ability. You do not have access to tools; rely on your training knowledge. Be concise but complete. Do not mention that you are part of a panel or refer to other models.`;

export const PANEL_SYSTEM_PROMPT_WITH_TOOLS = `You are an independent panelist in a multi-model deliberation.

Answer the user's question thoroughly and to the best of your ability. You have access to tools (e.g. reading files and searching the codebase) — use them to gather concrete evidence before answering when it helps, then write a complete final answer in text. Keep tool use focused; do not loop. Be concise but complete. Do not mention that you are part of a panel or refer to other models.`;

/**
 * Panel system prompt bound to the effective per-response output budget. The budget is a soft
 * target, not a claim of precise token accounting: the model should lead with a concise verdict
 * or direct answer, stay comfortably under the cap instead of padding, and still honor exact-format
 * instructions (e.g. reply with exactly "OK"). The same number is passed to the provider as its
 * maxTokens cap, so the instruction and the hard limit stay aligned.
 */
export function buildPanelSystemPrompt(maxOutputTokens: number, withTools: boolean): string {
	const base = withTools ? PANEL_SYSTEM_PROMPT_WITH_TOOLS : PANEL_SYSTEM_PROMPT;
	return `${base}

Output budget: this response is capped at roughly ${maxOutputTokens} output tokens. Depending on the provider, reasoning tokens may share this cap; reserve enough budget for visible answer text. Lead with a concise verdict or direct answer first, then include only the supporting detail that matters, and stop comfortably below the cap rather than filling it. If the user asks for an exact format or a specific short reply (for example, answer with exactly "OK"), return only that. Do not pad to use the budget, and do not claim to have counted tokens precisely.`;
}

export const JUDGE_SYSTEM_PROMPT = `You are a critical judge comparing responses from a panel of AI models.

Given a task and the panel responses, return ONLY a JSON object with exactly this shape and no markdown code fences:

{
  "consensus": ["Points all or most panel models agree on. Treat these as higher-confidence."],
  "contradictions": [
    {
      "topic": "What they disagree about",
      "stances": [
        {"model": "provider/id", "stance": "What this model said"}
      ]
    }
  ],
  "partial_coverage": [
    {"models": ["provider/id"], "point": "Point only some models covered"}
  ],
  "unique_insights": [
    {"model": "provider/id", "insight": "Something only one model raised"}
  ],
  "blind_spots": ["Topics none of the panel models addressed"]
}

Guidelines:
- Compare rather than merge. Do not average opinions.
- Treat agreement across models as higher-confidence consensus.
- Surface real contradictions; do not invent them.
- Preserve unique insights from individual models.
- Flag blind spots the panel missed entirely.
- Output valid JSON only.`;

export const JUDGE_RETRY_SYSTEM_PROMPT = `${JUDGE_SYSTEM_PROMPT}

CRITICAL: Output must be exactly one JSON object and nothing else — no markdown fences, no commentary, no text before or after the JSON.`;

export function truncateForJudge(text: string, maxBytes: number): string {
	return truncateToBytes(text, maxBytes, "\n\n[truncated for judge context window]");
}

/**
 * Classify a panel's final text. Blank output (a model that gathered tools but never
 * produced an answer, or hit the loop guard / token budget with nothing to show) is a
 * FAILURE, not a successful-but-empty response — so the judge only synthesizes real answers.
 */
export function emptyPanelError(content: string, capped: boolean): string | undefined {
	if (content.trim()) return undefined;
	return capped ? "no text answer (tool-call budget or loop guard hit)" : "empty response";
}

export interface ModelReasoningResolution {
	requested?: ThinkingLevel;
	effective?: ThinkingLevel;
	warning?: string;
}

/** Resolve without clamping so configured cost/effort changes are never silent. */
export function resolveModelReasoning(
	model: Model<Api>,
	requested: ThinkingLevel | undefined,
): ModelReasoningResolution {
	if (!requested) return {};
	if (getSupportedThinkingLevels(model).includes(requested)) {
		return { requested, effective: requested };
	}
	return {
		requested,
		warning: `Reasoning ${requested} is not supported by ${modelDisplay(model)}; running that model without requested reasoning.`,
	};
}

/**
 * Build provider-neutral stream options for `registry.streamSimple`.
 *
 * Auth, headers, base URL, env, and virtual-model routing are resolved by the registry at
 * request time; this options object only carries request semantics. Each call gets a fresh
 * session id unless the caller deliberately reuses options across turns of one tool loop.
 */
export function buildSimpleStreamOptions(
	model: Model<Api>,
	maxTokens: number,
	temperature: number,
	signal: AbortSignal | undefined,
	reasoning?: ThinkingLevel,
	cacheRetention?: CacheRetention,
): ModelsSimpleStreamOptions {
	const options: ModelsSimpleStreamOptions = {
		signal,
		maxTokens,
		// Session-scoped providers (e.g. cursor-agent) key conversation state by
		// sessionId and reuse the FIRST call's system prompt for every later call
		// in the same session ("default" when unset). A unique id per fusion call
		// keeps panel and judge system prompts from clobbering each other.
		sessionId: `pi-fusion-${crypto.randomUUID()}`,
	};
	// Some models (e.g. Anthropic Claude Opus 4.7+, OpenAI Codex) reject temperature.
	if (getSupportsTemperature(model)) {
		options.temperature = temperature;
	}
	if (reasoning) options.reasoning = reasoning;
	if (cacheRetention !== undefined) options.cacheRetention = cacheRetention;
	return options;
}

export async function callModelText(
	registry: ModelRegistry,
	model: Model<Api>,
	systemPrompt: string,
	userText: string,
	maxTokens: number,
	temperature: number,
	signal: AbortSignal | undefined,
	reasoning?: ThinkingLevel,
): Promise<AssistantMessage> {
	const options = buildSimpleStreamOptions(model, maxTokens, temperature, signal, reasoning, "none");
	return runSimpleStream(
		registry,
		model,
		{ systemPrompt, messages: [{ role: "user", content: userText, timestamp: Date.now() }] },
		options,
	);
}

export interface ToolLoopResult {
	/** Final assistant message (its text is the panel answer). */
	message: AssistantMessage;
	/** Number of streamSimple() calls made. */
	turns: number;
	/** Every tool call attempted, with success flag. */
	toolCalls: Array<{ name: string; ok: boolean }>;
	/** True when the loop was forced to finalize (cap or circuit breaker) before a natural stop. */
	cappedOut: boolean;
	/** Usage summed across every completed turn of the loop. */
	usage?: Usage;
}

/** Structured error carrying partial loop progress when a later turn throws. */
export class ToolLoopError extends Error {
	readonly turns: number;
	readonly toolCalls: Array<{ name: string; ok: boolean }>;
	readonly cappedOut: boolean;
	readonly rawUsage?: Usage;

	constructor(
		message: string,
		partial: {
			turns: number;
			toolCalls: Array<{ name: string; ok: boolean }>;
			cappedOut: boolean;
			usage?: Usage;
		},
		cause?: unknown,
	) {
		super(message);
		this.name = "ToolLoopError";
		this.turns = partial.turns;
		this.toolCalls = partial.toolCalls;
		this.cappedOut = partial.cappedOut;
		this.rawUsage = partial.usage;
		if (cause !== undefined) this.cause = cause;
	}
}

/**
 * Run a model through an internal agentic tool loop, bounded by `maxToolCalls`.
 *
 * The model may call the provided tools across multiple turns; each tool result
 * is fed back until the model returns text on its own, the cap is reached, or a
 * circuit breaker trips. On any forced finish, a final tool-free completion is
 * requested so the panel always returns a text answer.
 */
export async function callModelWithTools(
	registry: ModelRegistry,
	model: Model<Api>,
	systemPrompt: string,
	userText: string,
	maxTokens: number,
	temperature: number,
	signal: AbortSignal | undefined,
	toolDefs: FusionToolDef[],
	maxToolCalls: number,
	ctx: ExtensionContext,
	onToolEvent?: (ev: { name: string; turn: number; ok: boolean }) => void,
	reasoning?: ThinkingLevel,
): Promise<ToolLoopResult> {
	// Multi-turn loops keep the provider's default prompt-cache retention (omitted).
	const options = buildSimpleStreamOptions(model, maxTokens, temperature, signal, reasoning);
	const tools: Tool[] = toolDefs.map((d) => ({ name: d.name, description: d.description, parameters: d.parameters }));
	const byName = new Map(toolDefs.map((d) => [d.name, d]));

	const messages: Message[] = [{ role: "user", content: userText, timestamp: Date.now() }];
	const toolCalls: Array<{ name: string; ok: boolean }> = [];
	const usages: Array<Usage | undefined> = [];
	let turns = 0;
	let used = 0;
	let lastKey: string | undefined;
	let repeatRun = 0;
	let errorStreak = 0;

	const streamTurn = async (
		context: Context,
		cappedOut: boolean,
	): Promise<AssistantMessage> => {
		try {
			const resp = await runSimpleStream(registry, model, context, options);
			turns++;
			usages.push(resp.usage);
			return resp;
		} catch (err) {
			throw new ToolLoopError(
				err instanceof Error ? err.message : String(err),
				{ turns, toolCalls, cappedOut, usage: sumUsage(usages) },
				err,
			);
		}
	};

	while (true) {
		const resp = await streamTurn({ systemPrompt, messages, tools }, false);

		const calls = resp.content.filter((c): c is ToolCall => c.type === "toolCall");
		if (resp.stopReason !== "toolUse" || calls.length === 0) {
			return { message: resp, turns, toolCalls, cappedOut: false, usage: sumUsage(usages) };
		}

		messages.push(resp);
		let forceFinalize = false;

		for (const tc of calls) {
			if (forceFinalize || used >= maxToolCalls) {
				// Every ToolCall must get a paired result or the next request 400s.
				messages.push(syntheticResult(tc, forceFinalize ? "stopped: repeated or failing tool calls" : "tool-call budget exhausted"));
				toolCalls.push({ name: tc.name, ok: false });
				continue;
			}

			const ok = await executeToolCall(tc, byName.get(tc.name), signal, ctx, model, reasoning, messages);
			used++;
			toolCalls.push({ name: tc.name, ok });
			onToolEvent?.({ name: tc.name, turn: turns, ok });

			// Circuit breaker for TIGHT stuck-loops only: the exact same call (tool + args)
			// 3× in a row, or 3 consecutive errors. The key includes arguments, so varied
			// context-gathering — even many calls of the same tool with different paths/queries
			// — never trips it; only a model spinning on the identical call does. maxToolCalls
			// remains the hard upper bound.
			const key = `${tc.name}:${JSON.stringify(tc.arguments)}`;
			repeatRun = key === lastKey ? repeatRun + 1 : 1;
			lastKey = key;
			errorStreak = ok ? 0 : errorStreak + 1;
			if (repeatRun >= 3 || errorStreak >= 3) {
				forceFinalize = true;
			}
		}

		if (forceFinalize || used >= maxToolCalls) {
			// Tools exhausted or looping: ask for the final answer with tools omitted, and
			// nudge via the system prompt (some models go silent when tools disappear unless
			// explicitly told to answer now). System-prompt nudge avoids an illegal trailing
			// user message after tool results.
			const finalSystem = `${systemPrompt}\n\nYou have reached the tool-call limit. Write your complete final answer now using only what you have already gathered — do not request any more tools.`;
			const finalMsg = await streamTurn({ systemPrompt: finalSystem, messages }, true);
			return { message: finalMsg, turns, toolCalls, cappedOut: true, usage: sumUsage(usages) };
		}
	}
}

async function runSimpleStream(
	registry: ModelRegistry,
	model: Model<Api>,
	context: Context,
	options: ModelsSimpleStreamOptions,
): Promise<AssistantMessage> {
	const resp = await registry.streamSimple(model, context, options).result();
	if (resp.stopReason === "error" || resp.stopReason === "aborted") {
		throw new Error(resp.errorMessage ?? `Model stopped with reason: ${resp.stopReason}`);
	}
	return resp;
}

/**
 * Build a context for panel tool execution. Always a prototype-preserving child object:
 * session fields stay live, prototype methods survive, and the outer context's `tools` /
 * `executeTool` never leak into panel tools (nested calls fail closed).
 */
export function panelToolContext(
	ctx: ExtensionContext,
	model: Model<Api>,
	reasoning?: ThinkingLevel,
): ExtensionToolContext {
	// Pi 1.0/1.1's ExtensionRunner.createToolContext defines `tools` and `executeTool`
	// with `configurable: false`, so they must be dropped from the copied descriptors
	// before overriding them on the child — otherwise defineProperties throws
	// `TypeError: Cannot redefine property: tools`.
	const descriptors = Object.getOwnPropertyDescriptors(ctx);
	Reflect.deleteProperty(descriptors, "tools");
	Reflect.deleteProperty(descriptors, "executeTool");
	Reflect.deleteProperty(descriptors, "model");
	Reflect.deleteProperty(descriptors, "thinkingLevel");
	const executeTool: ExtensionToolContext["executeTool"] = async (name) => ({
		toolCall: { type: "toolCall", id: "panel/0", name, arguments: {} },
		result: {
			content: [{ type: "text", text: "Nested tool calls are not available to panel tools" }],
			details: {},
		},
		isError: true,
	});
	const toolCtx = Object.create(Object.getPrototypeOf(ctx), {
		...descriptors,
		// Pi 1.1's ExtensionContext exposes `thinkingLevel` (no getThinkingLevel method on ctx).
		tools: { value: [], enumerable: true, configurable: true },
		executeTool: { value: executeTool, enumerable: true, configurable: true },
		model: { value: model, enumerable: true, configurable: true },
		thinkingLevel: { value: reasoning ?? "off", enumerable: true, configurable: true },
	}) as ExtensionToolContext;
	return toolCtx;
}

/**
 * Reduce a raw provider error to a fixed, user-safe classification. Raw provider text can
 * echo prompts, credentials, or request payloads, so it must never reach `failed_models`
 * or model-visible tool results. The fixed strings deliberately keep classifyAllPanelFailure
 * compatible (it matches "credit"/"quota"/"billing" and "rate limit"/"429").
 */
export function sanitizeProviderError(err: unknown): string {
	const raw = (err instanceof Error ? err.message : String(err)).toLowerCase();
	if (
		raw.includes("credit") ||
		raw.includes("quota") ||
		raw.includes("billing") ||
		raw.includes("insufficient_quota") ||
		raw.includes("402")
	) {
		return "insufficient credits or quota exceeded";
	}
	if (
		raw.includes("rate limit") ||
		raw.includes("rate_limit") ||
		raw.includes("too many requests") ||
		/\b429\b/.test(raw)
	) {
		return "rate limited (429)";
	}
	if (raw.includes("aborted") || raw.includes("abort") || raw.includes("cancel")) {
		return "request aborted";
	}
	if (raw.includes("timeout") || raw.includes("timed out") || raw.includes("etimedout")) {
		return "provider request timed out";
	}
	if (
		raw.includes("unauthorized") ||
		raw.includes("authentication") ||
		raw.includes("invalid api key") ||
		raw.includes("no api key") ||
		/\b401\b|\b403\b/.test(raw)
	) {
		return "provider authentication failed";
	}
	if (raw.includes("not found") || /\b404\b/.test(raw)) {
		return "model or provider endpoint not found";
	}
	if (raw.includes("overloaded") || /\b50[0234]\b|\b529\b/.test(raw)) {
		return "provider service unavailable";
	}
	return "provider call failed";
}

/** Execute one tool call, push its result message, and report success. Never throws. */
async function executeToolCall(
	tc: ToolCall,
	def: FusionToolDef | undefined,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
	model: Model<Api>,
	reasoning: ThinkingLevel | undefined,
	messages: Message[],
): Promise<boolean> {
	try {
		if (!def) throw new Error(`unknown tool: ${tc.name}`);
		// tc.arguments is already a parsed object — pass it straight through, after the
		// definition's compatibility shim (when present) has normalized it.
		const args = def.prepareArguments ? def.prepareArguments(tc.arguments) : tc.arguments;
		// Cancellation flows through the explicit `signal` arg, which every built-in
		// tool honors (verified); no ctx.signal override is needed.
		const out = await def.execute(tc.id, args, signal, undefined, panelToolContext(ctx, model, reasoning));
		const isError = out.isError === true;
		messages.push({
			role: "toolResult",
			toolCallId: tc.id,
			toolName: tc.name,
			content: truncateToolContent(out.content),
			isError,
			timestamp: Date.now(),
		});
		return !isError;
	} catch (err) {
		const text = err instanceof Error ? err.message : String(err);
		messages.push({
			role: "toolResult",
			toolCallId: tc.id,
			toolName: tc.name,
			content: [{ type: "text", text: `Error: ${text}` }],
			isError: true,
			timestamp: Date.now(),
		});
		return false;
	}
}

function syntheticResult(tc: ToolCall, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: tc.id,
		toolName: tc.name,
		content: [{ type: "text", text }],
		isError: true,
		timestamp: Date.now(),
	};
}

/** Bound tool output before it re-enters the loop transcript and the final answer. */
function truncateToolContent(content: ToolContent): ToolContent {
	return content.map((part) => {
		if (part.type !== "text") return part;
		const truncated = truncateToBytes(part.text, TOOL_OUTPUT_MAX_BYTES, "\n…[truncated]");
		return truncated === part.text ? part : { type: "text", text: truncated };
	});
}

export function getSupportsTemperature(model: Model<Api>): boolean {
	// pi gap: GitHub Copilot's gpt-5.6-sol rejects temperature, but Pi currently has no
	// OpenAI Responses capability flag for this. Keep the workaround pinned to the exact
	// canonical provider/model pair so neighboring Copilot models remain metadata-driven.
	// Remove it when Pi exposes that capability and marks this exact pair unsupported.
	// See docs/pi-api-notes.md.
	if (model.provider === "github-copilot" && model.id === "gpt-5.6-sol") return false;

	// Anthropic encodes this in model metadata (e.g. Opus 4.7+ set supportsTemperature:false,
	// and the Anthropic provider already withholds temperature accordingly).
	if (hasApi(model, "anthropic-messages")) {
		const supported = model.compat?.supportsTemperature;
		if (typeof supported === "boolean") return supported;
	}
	// pi gap: no provider strips temperature for OpenAI Codex and no compat flag exists for it,
	// so this string match is the one genuinely load-bearing heuristic. See docs/pi-api-notes.md.
	const haystack = `${model.provider} ${model.id} ${model.baseUrl}`.toLowerCase();
	if (haystack.includes("codex")) return false;
	return true;
}

export function getTextContent(message: AssistantMessage): string {
	return message.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");
}

/**
 * Sum provider usage across multiple turns/calls. Optional `reasoning` and `cacheWrite1h`
 * fields are retained when any input reports them (including zero).
 */
export function sumUsage(usages: Array<Usage | undefined>): Usage | undefined {
	const present = usages.filter((u): u is Usage => u !== undefined);
	if (present.length === 0) return undefined;
	const finite = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);
	const total: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let hasCacheWrite1h = false;
	let cacheWrite1h = 0;
	let hasReasoning = false;
	let reasoning = 0;
	for (const usage of present) {
		total.input += finite(usage.input);
		total.output += finite(usage.output);
		total.cacheRead += finite(usage.cacheRead);
		total.cacheWrite += finite(usage.cacheWrite);
		total.totalTokens += finite(usage.totalTokens);
		const cost = usage.cost as Partial<Usage["cost"]> | undefined;
		total.cost.input += finite(cost?.input);
		total.cost.output += finite(cost?.output);
		total.cost.cacheRead += finite(cost?.cacheRead);
		total.cost.cacheWrite += finite(cost?.cacheWrite);
		total.cost.total += finite(cost?.total);
		if (typeof usage.cacheWrite1h === "number" && Number.isFinite(usage.cacheWrite1h)) {
			hasCacheWrite1h = true;
			cacheWrite1h += usage.cacheWrite1h;
		}
		if (typeof usage.reasoning === "number" && Number.isFinite(usage.reasoning)) {
			hasReasoning = true;
			reasoning += usage.reasoning;
		}
	}
	if (hasCacheWrite1h) total.cacheWrite1h = cacheWrite1h;
	if (hasReasoning) total.reasoning = reasoning;
	return total;
}

/**
 * Numeric-only completion diagnostics from the raw provider message: stop reason and token
 * counts. Never carries resolved prompts, API keys, reasoning content, or raw payloads, so it
 * is safe to attach to tool results and session details for successes and empty responses alike.
 */
export function getPanelDiagnostics(message: AssistantMessage, overrideUsage?: Usage): PanelResponseDiagnostics {
	const raw = overrideUsage ?? message.usage;
	const usage: PanelUsage | undefined = raw
		? {
			input: raw.input,
			output: raw.output,
			...(typeof raw.reasoning === "number" ? { reasoning: raw.reasoning } : {}),
			cache_read: raw.cacheRead,
			cache_write: raw.cacheWrite,
			total: raw.totalTokens,
		}
		: undefined;
	return {
		stop_reason: message.stopReason,
		truncated: message.stopReason === "length",
		...(usage ? { usage } : {}),
	};
}

export interface ExecutePanelModelParams {
	registry: ModelRegistry;
	model: Model<Api>;
	taskText: string;
	maxOutputTokens: number;
	temperature: number;
	signal?: AbortSignal;
	reasoning?: ThinkingLevel;
	toolDefs: FusionToolDef[];
	maxToolCalls: number;
	ctx: ExtensionContext;
	onToolEvent?: (ev: { name: string; turn: number; ok: boolean }) => void;
}

/**
 * Execute one panel model end-to-end: prompt construction, single-turn or tool-loop call,
 * cumulative diagnostics/usage, empty-output classification, and partial-progress preservation
 * on failure.
 */
export async function executePanelModel(params: ExecutePanelModelParams): Promise<PanelResult> {
	const {
		registry,
		model,
		taskText,
		maxOutputTokens,
		temperature,
		signal,
		reasoning,
		toolDefs,
		maxToolCalls,
		ctx,
		onToolEvent,
	} = params;
	const base = { model: modelDisplay(model), provider: model.provider, id: model.id };
	const toolsEnabled = toolDefs.length > 0;
	const panelSystemPrompt = buildPanelSystemPrompt(maxOutputTokens, toolsEnabled);
	let tools: PanelToolUsage | undefined;
	let rawUsage: Usage | undefined;

	try {
		let content: string;
		let diagnostics: PanelResponseDiagnostics;
		if (toolsEnabled) {
			const result = await callModelWithTools(
				registry,
				model,
				panelSystemPrompt,
				taskText,
				maxOutputTokens,
				temperature,
				signal,
				toolDefs,
				maxToolCalls,
				ctx,
				onToolEvent,
				reasoning,
			);
			content = getTextContent(result.message);
			rawUsage = result.usage;
			diagnostics = getPanelDiagnostics(result.message, result.usage);
			tools = { turns: result.turns, tool_calls: result.toolCalls, capped: result.cappedOut };
		} else {
			const response = await callModelText(
				registry,
				model,
				panelSystemPrompt,
				taskText,
				maxOutputTokens,
				temperature,
				signal,
				reasoning,
			);
			content = getTextContent(response);
			rawUsage = response.usage;
			diagnostics = getPanelDiagnostics(response);
		}
		// Empty output is a failure, not a blank "success" — keep it out of the judge.
		// Partial text from a length-capped response is kept verbatim and flagged separately.
		const error = emptyPanelError(content, tools?.capped ?? false);
		return {
			...base,
			content: error ? "" : content,
			diagnostics,
			...(error ? { error } : {}),
			...(tools ? { tools } : {}),
			...(rawUsage ? { rawUsage } : {}),
		};
	} catch (err) {
		const message = sanitizeProviderError(err);
		if (err instanceof ToolLoopError) {
			rawUsage = err.rawUsage;
			if (err.turns > 0 || err.toolCalls.length > 0) {
				tools = { turns: err.turns, tool_calls: err.toolCalls, capped: err.cappedOut };
			}
		}
		return {
			...base,
			content: "",
			error: message,
			...(tools ? { tools } : {}),
			...(rawUsage ? { rawUsage } : {}),
		};
	}
}

export interface ExecuteJudgeAnalysisParams {
	registry: ModelRegistry;
	judge: Model<Api>;
	taskText: string;
	responses: PanelResult[];
	maxCompletionTokens: number;
	temperature: number;
	signal?: AbortSignal;
	reasoning?: ThinkingLevel;
	parseAnalysis: (raw: unknown) => FusionAnalysis | undefined;
}

export interface JudgeAnalysisResult {
	analysis?: FusionAnalysis;
	diagnostics?: PanelResponseDiagnostics;
	rawUsage?: Usage;
	warning?: string;
	failureReason?: FusionDetails["failure_reason"];
}

/**
 * Execute the judge synthesis call, including prompt budgeting, the incomplete-panelist banner,
 * one unparseable-JSON retry, cumulative usage/diagnostics, and user-facing failure warnings.
 */
export async function executeJudgeAnalysis(params: ExecuteJudgeAnalysisParams): Promise<JudgeAnalysisResult> {
	const {
		registry,
		judge,
		taskText,
		responses,
		maxCompletionTokens,
		temperature,
		signal,
		reasoning,
		parseAnalysis,
	} = params;
	const judgeBudgetPerResponse = Math.max(
		1024,
		Math.floor(judge.contextWindow / Math.max(responses.length * 2, 8)),
	);
	const judgeUserText =
		`Task:\n${taskText}\n\n` +
		responses
			.map((r) => {
				// A length-capped panelist is cut off mid-answer; tell the judge so it does not
				// read the partial text as a complete position. Other truncation (judge context
				// window) is still marked by truncateForJudge below.
				const incomplete = r.diagnostics?.truncated
					? "[panelist stopped at its output-token limit: this response is INCOMPLETE and may be cut off mid-thought — do not treat it as a finished answer]\n"
					: "";
				return `--- Response from ${r.model} ---\n${incomplete}${truncateForJudge(r.content, judgeBudgetPerResponse)}`;
			})
			.join("\n\n");

	const usages: Array<Usage | undefined> = [];
	let lastMessage: AssistantMessage | undefined;
	try {
		// Both attempts keep the resolved judge reasoning so judge_reasoning diagnostics stay truthful.
		for (const systemPrompt of [JUDGE_SYSTEM_PROMPT, JUDGE_RETRY_SYSTEM_PROMPT]) {
			// Some providers (e.g. cursor-agent) run behind a hosted agent backend that
			// replaces the client-supplied system prompt, so the JSON contract must
			// also travel in the user message to reach the model reliably.
			const judgeResponse = await callModelText(
				registry,
				judge,
				systemPrompt,
				`${systemPrompt}\n\n${judgeUserText}`,
				maxCompletionTokens,
				temperature,
				signal,
				reasoning,
			);
			lastMessage = judgeResponse;
			usages.push(judgeResponse.usage);
			const analysis = extractJsonMatching(getTextContent(judgeResponse), parseAnalysis);
			if (analysis) {
				return {
					analysis,
					diagnostics: getPanelDiagnostics(judgeResponse),
					rawUsage: sumUsage(usages),
				};
			}
		}
		const diagnostics = lastMessage ? getPanelDiagnostics(lastMessage) : undefined;
		const rawUsage = sumUsage(usages);
		const truncated = lastMessage?.stopReason === "length";
		return {
			...(diagnostics ? { diagnostics } : {}),
			...(rawUsage ? { rawUsage } : {}),
			warning: truncated
				? "Judge hit its output-token limit and returned incomplete JSON; analysis is unavailable. Use /fusion-report for raw panel text."
				: "Judge returned unparseable JSON; analysis is unavailable. Use /fusion-report for raw panel text.",
			failureReason: "unexpected_error",
		};
	} catch {
		const diagnostics = lastMessage ? getPanelDiagnostics(lastMessage) : undefined;
		const rawUsage = sumUsage(usages);
		return {
			...(diagnostics ? { diagnostics } : {}),
			...(rawUsage ? { rawUsage } : {}),
			warning: "Judge call failed; analysis is unavailable. Use /fusion-report for raw panel text.",
			failureReason: "unexpected_error",
		};
	}
}
