/**
 * Core fusion pipeline: panel execution + judge analysis.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { loadConfig, PANEL_CONCURRENCY, type ResolvedFusionConfig } from "./config.ts";
import { buildFusionTaskText } from "./context.ts";
import { compactFusionToolText } from "./format.ts";
import {
	executeJudgeAnalysis,
	executePanelModel,
	resolveModelReasoning,
	sumUsage,
	type JudgeAnalysisResult,
} from "./llm.ts";
import { modelDisplay, resolveFusionPlan, type ResolveResult } from "./selection.ts";
import {
	clampMaxToolCalls,
	isMutatingSelection,
	MUTATING_TOOL_NAMES,
	resolveToolDefs,
	selectionLabel,
	selectionToNames,
} from "./tools.ts";
import type {
	FusionAnalysis,
	FusionConfig,
	FusionDetails,
	FusionOptions,
	FusionResult,
	PanelResult,
	ThinkingLevel,
	ToolSelection,
	Usage,
} from "./types.ts";
import { mapWithConcurrencyLimit } from "./utils.ts";

export { compactFusionToolText } from "./format.ts";
export { emptyPanelError } from "./llm.ts";

const ANALYSIS_KEYS = ["consensus", "contradictions", "partial_coverage", "unique_insights", "blind_spots"] as const;

/** Accept judge JSON as FusionAnalysis; missing arrays default to []. */
export function parseFusionAnalysis(value: unknown): FusionAnalysis | undefined {
	if (value == null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const obj = value as Record<string, unknown>;
	const normalized: Record<string, unknown> = { ...obj };
	// Some judges camelCase despite the prompt.
	if (!Array.isArray(normalized.partial_coverage) && Array.isArray(normalized.partialCoverage)) {
		normalized.partial_coverage = normalized.partialCoverage;
	}
	if (!Array.isArray(normalized.unique_insights) && Array.isArray(normalized.uniqueInsights)) {
		normalized.unique_insights = normalized.uniqueInsights;
	}
	if (!Array.isArray(normalized.blind_spots) && Array.isArray(normalized.blindSpots)) {
		normalized.blind_spots = normalized.blindSpots;
	}
	if (!ANALYSIS_KEYS.some((key) => Array.isArray(normalized[key]))) return undefined;
	return {
		consensus: Array.isArray(normalized.consensus) ? normalized.consensus : [],
		contradictions: Array.isArray(normalized.contradictions) ? normalized.contradictions : [],
		partial_coverage: Array.isArray(normalized.partial_coverage) ? normalized.partial_coverage : [],
		unique_insights: Array.isArray(normalized.unique_insights) ? normalized.unique_insights : [],
		blind_spots: Array.isArray(normalized.blind_spots) ? normalized.blind_spots : [],
	};
}

function fusionToolResult(details: FusionDetails, usage?: Usage): FusionResult {
	return {
		content: [{ type: "text", text: compactFusionToolText(details) }],
		details,
		...(usage ? { usage } : {}),
		...(details.status === "error" ? { isError: true } : {}),
	};
}

export interface PanelReasoningPlan {
	requested?: ThinkingLevel;
	effective: Record<string, ThinkingLevel | null>;
	warnings: string[];
}

/** Resolve all panel support before concurrency so warnings and diagnostics are stable. */
export function resolvePanelReasoning(
	panel: Model<Api>[],
	requested: ThinkingLevel | undefined,
): PanelReasoningPlan {
	const effective: Record<string, ThinkingLevel | null> = {};
	const warnings: string[] = [];
	for (const model of panel) {
		const name = modelDisplay(model);
		const resolution = resolveModelReasoning(model, requested);
		effective[name] = resolution.effective ?? null;
		if (resolution.warning) warnings.push(resolution.warning);
	}
	return { requested, effective, warnings };
}

export type FusionSelectionResult =
	| { ok: true; config: ResolvedFusionConfig; resolution: ResolveResult }
	| { ok: false; result: FusionResult };

/**
 * Shared config -> candidate -> auth resolution boundary for previews and execution.
 * Named one-shot selection is internal extension state, not a registered tool input.
 */
export async function resolveFusionSelection(
	rawConfig: FusionConfig,
	registry: ModelRegistry,
	currentModel: Model<Api> | undefined,
	overrides: FusionOptions,
): Promise<FusionSelectionResult> {
	const plan = await resolveFusionPlan(rawConfig, registry, currentModel, overrides);
	if (!plan.ok) return selectionFailure(plan.error, plan.profileName, plan.warnings);
	return { ok: true, config: plan.config, resolution: plan.resolution };
}

function selectionFailure(message: string, profileName: string | undefined, warnings: string[]): FusionSelectionResult {
	const details: FusionDetails = {
		status: "error",
		responses: [],
		...(profileName ? { panel_profile: profileName } : {}),
		...(warnings.length ? { warnings } : {}),
		error: message,
		failure_reason: "unexpected_error",
	};
	return { ok: false, result: fusionToolResult(details) };
}

export async function resolveFusionModels(
	cwd: string,
	registry: ModelRegistry,
	currentModel: Model<Api> | undefined,
	projectTrusted: boolean,
	overrides: FusionOptions,
): Promise<ResolveResult> {
	const selection = await resolveFusionSelection(loadConfig(cwd, projectTrusted), registry, currentModel, overrides);
	if (!selection.ok) throw new Error(selection.result.details.error ?? "Fusion model selection failed");
	return selection.resolution;
}

export async function runFusion(
	cwd: string,
	registry: ModelRegistry,
	currentModel: Model<Api> | undefined,
	prompt: string,
	projectTrusted: boolean,
	overrides: FusionOptions,
	ctx: ExtensionContext,
	consented: boolean,
	signal: AbortSignal | undefined,
	onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void,
): Promise<FusionResult> {
	const selection = await resolveFusionSelection(loadConfig(cwd, projectTrusted), registry, currentModel, overrides);
	if (!selection.ok) return selection.result;
	const { config, resolution } = selection;

	const maxPanelOutputTokens = config.maxPanelOutputTokens;
	const maxCompletionTokens = config.maxCompletionTokens;
	const temperature = config.temperature;
	const taskText = buildFusionTaskText(prompt, overrides.context_text);

	const { panel, judge, warnings, profileName, source } = resolution;
	const requestedPanelReasoning = source === "session"
		? overrides.panel_reasoning ?? config.panelReasoning
		: config.panelReasoning;
	const requestedJudgeReasoning = source === "session"
		? overrides.judge_reasoning ?? config.judgeReasoning
		: config.judgeReasoning;
	const panelReasoning = resolvePanelReasoning(panel, requestedPanelReasoning);
	warnings.push(...panelReasoning.warnings);
	const panelReasoningDetails = panelReasoning.requested
		? { requested: panelReasoning.requested, effective: panelReasoning.effective }
		: undefined;

	// Resolve panel tools. Fail-closed: mutating tools without consent are stripped
	// to the read-only subset. Mutating runs serialize the panel (concurrency 1).
	let toolSelection: ToolSelection | undefined = config.panelTools;
	const hasConsent = consented || config.panelToolsConsent === true;
	if (isMutatingSelection(toolSelection) && !hasConsent) {
		const readOnly = selectionToNames(toolSelection).filter(
			(n) => !(MUTATING_TOOL_NAMES as readonly string[]).includes(n),
		);
		toolSelection = readOnly.length ? readOnly : "none";
		warnings.push("Mutating panel tools require consent (run /fusion-setup or set panelToolsConsent in fusion.json); using read-only subset.");
	}
	const toolDefs = resolveToolDefs(toolSelection, cwd);
	const toolsEnabled = toolDefs.length > 0;
	const maxToolCalls = clampMaxToolCalls(config.maxToolCalls);
	const mutating = isMutatingSelection(toolSelection);
	const panelConcurrency = mutating ? 1 : PANEL_CONCURRENCY;

	const panelModelNames = panel.map(modelDisplay);
	const judgeName = modelDisplay(judge);
	const toolsLabel = toolsEnabled ? ` | tools: ${selectionLabel(toolSelection)}·${maxToolCalls}${mutating ? " (serialized)" : ""}` : "";
	const panelReasoningLabel = panelReasoningDetails
		? ` | panel reasoning: ${panelReasoningDetails.requested} (${Object.entries(panelReasoningDetails.effective).map(([name, level]) => `${name}=${level ?? "off"}`).join(", ")})`
		: "";
	const judgeReasoningLabel = requestedJudgeReasoning ? ` | judge reasoning requested: ${requestedJudgeReasoning}` : "";

	onUpdate?.({
		content: [
			{
				type: "text",
				text: `Fusion panel: ${panelModelNames.join(", ")} | judge: ${judgeName}${profileName ? ` | named panel: ${profileName}` : ""}${panelReasoningLabel}${judgeReasoningLabel}${toolsLabel}${warnings.length > 0 ? " | warnings: " + warnings.join("; ") : ""}`,
			},
		],
		details: { phase: "resolving", panel_profile: profileName, panel_reasoning: panelReasoningDetails },
	});

	// Run panel (serialized when mutating tools are active).
	const rawPanelResults = await mapWithConcurrencyLimit(panel, panelConcurrency, async (model): Promise<PanelResult> => {
		const effectiveReasoning = panelReasoning.effective[modelDisplay(model)] ?? undefined;
		return executePanelModel({
			registry,
			model,
			taskText,
			maxOutputTokens: maxPanelOutputTokens,
			temperature,
			signal,
			reasoning: effectiveReasoning,
			toolDefs,
			maxToolCalls,
			ctx,
		});
	});

	const successful = rawPanelResults.filter((r): r is PanelResult & { error: undefined } => !r.error);
	const failed = rawPanelResults.filter((r): r is PanelResult & { error: string } => !!r.error);

	if (successful.length === 0) {
		const details: FusionDetails = {
			status: "error",
			responses: [],
			failed_models: failed.map((f) => ({ model: f.model, error: f.error ?? "unknown error", ...(f.tools ? { tools: f.tools } : {}), ...(f.diagnostics ? { diagnostics: f.diagnostics } : {}) })),
			panel_models: panelModelNames,
			judge_model: judgeName,
			...(profileName ? { panel_profile: profileName } : {}),
			...(panelReasoningDetails ? { panel_reasoning: panelReasoningDetails } : {}),
			...(warnings.length > 0 ? { warnings } : {}),
			error: "all panel models failed",
			failure_reason: classifyAllPanelFailure(failed),
		};
		const totalUsage = sumUsage(rawPanelResults.map((r) => r.rawUsage));
		return fusionToolResult(details, totalUsage);
	}

	onUpdate?.({
		content: [
			{
				type: "text",
				text:
					successful.length === 1
						? `Panel complete (${successful.length}/${panel.length}). Only one model succeeded; skipping judge synthesis.`
						: `Panel complete (${successful.length}/${panel.length}). Running judge...`,
			},
		],
		details: { phase: successful.length === 1 ? "single_response" : "judging", panel_reasoning: panelReasoningDetails },
	});

	let analysis: FusionAnalysis | undefined;
	let judgeFailureReason: FusionDetails["failure_reason"];
	let judgeReasoningDetails: FusionDetails["judge_reasoning"];
	let judgeOutcome: JudgeAnalysisResult | undefined;
	if (successful.length >= 2) {
		const judgeReasoning = resolveModelReasoning(judge, requestedJudgeReasoning);
		if (judgeReasoning.warning) warnings.push(judgeReasoning.warning);
		if (judgeReasoning.requested) {
			judgeReasoningDetails = {
				requested: judgeReasoning.requested,
				effective: judgeReasoning.effective ?? null,
			};
		}
		judgeOutcome = await executeJudgeAnalysis({
			registry,
			judge,
			taskText,
			responses: successful,
			maxCompletionTokens,
			temperature,
			signal,
			reasoning: judgeReasoning.effective,
			parseAnalysis: parseFusionAnalysis,
		});
		analysis = judgeOutcome.analysis;
		if (judgeOutcome.warning) warnings.push(judgeOutcome.warning);
		judgeFailureReason = judgeOutcome.failureReason;
	}

	const details: FusionDetails = {
		status: "ok",
		analysis,
		responses: successful.map((r) => ({ model: r.model, content: r.content, ...(r.tools ? { tools: r.tools } : {}), ...(r.diagnostics ? { diagnostics: r.diagnostics } : {}) })),
		...(failed.length > 0
			? { failed_models: failed.map((f) => ({ model: f.model, error: f.error ?? "unknown error", ...(f.tools ? { tools: f.tools } : {}), ...(f.diagnostics ? { diagnostics: f.diagnostics } : {}) })) }
			: {}),
		panel_models: panelModelNames,
		judge_model: judgeName,
		...(profileName ? { panel_profile: profileName } : {}),
		...(panelReasoningDetails ? { panel_reasoning: panelReasoningDetails } : {}),
		...(judgeReasoningDetails ? { judge_reasoning: judgeReasoningDetails } : {}),
		...(judgeOutcome?.diagnostics ? { judge_diagnostics: judgeOutcome.diagnostics } : {}),
		...(toolsEnabled
			? { panel_tools: { mode: selectionLabel(toolSelection), max_tool_calls: maxToolCalls, serialized: mutating } }
			: {}),
		...(warnings.length > 0 ? { warnings } : {}),
		...(judgeFailureReason ? { failure_reason: judgeFailureReason } : {}),
	};

	const totalUsage = sumUsage([...rawPanelResults.map((r) => r.rawUsage), judgeOutcome?.rawUsage]);
	return fusionToolResult(details, totalUsage);
}

function classifyAllPanelFailure(failed: PanelResult[]): FusionDetails["failure_reason"] {
	const messages = failed.map((f) => (f.error ?? "").toLowerCase());
	if (messages.some((m) => m.includes("credit") || m.includes("quota") || m.includes("billing"))) {
		return "insufficient_credits";
	}
	if (messages.some((m) => m.includes("rate limit") || m.includes("429"))) {
		return "rate_limited";
	}
	return "all_panels_failed";
}
