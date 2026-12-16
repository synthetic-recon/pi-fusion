/**
 * Selection and session state: the single deep module for model resolution,
 * session persistence/restoration, display-state resolution, setup initialization,
 * and execution-plan resolution.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	applyDefaults,
	DEFAULT_MAX_PANEL_MODELS,
	DEFAULT_MAX_TOOL_CALLS,
	loadConfig,
	MAX_PANEL_MODELS_HARD_LIMIT,
	resolveEffectiveConfig,
	type FusionConfigOverrides,
} from "./config.ts";
import type {
	FooterDisplay,
	FusionConfig,
	FusionMode,
	FusionOptions,
	FusionSessionData,
	FusionSetupProfile,
	FusionSetupState,
	ResolvedDisplayState,
	ResolvedFusionConfig,
	ThinkingLevel,
	ToolMode,
	ToolSelection,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Model primitives
// ---------------------------------------------------------------------------

export function modelDisplay(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

export function resolveModelIdentifier(registry: ModelRegistry, identifier: string): Model<Api> | undefined {
	const slash = identifier.indexOf("/");
	if (slash > 0) {
		const provider = identifier.slice(0, slash);
		const id = identifier.slice(slash + 1);
		return registry.find(provider, id);
	}
	// No provider prefix: search by exact id across all models.
	return registry.getAll().find((m) => m.id === identifier);
}

export function selectDiversePanel(available: Model<Api>[], max: number): Model<Api>[] {
	const textModels = available.filter((m) => m.input.includes("text"));
	if (textModels.length === 0) return [];

	const byProvider = new Map<string, Model<Api>[]>();
	for (const m of textModels) {
		const list = byProvider.get(m.provider) ?? [];
		list.push(m);
		byProvider.set(m.provider, list);
	}

	const providers = Array.from(byProvider.keys());
	const chosen: Model<Api>[] = [];
	let round = 0;
	while (chosen.length < max) {
		let addedThisRound = false;
		for (const provider of providers) {
			const list = byProvider.get(provider)!;
			const candidate = list[round];
			if (!candidate) continue;
			if (!chosen.some((c) => c.provider === candidate.provider && c.id === candidate.id)) {
				chosen.push(candidate);
				addedThisRound = true;
				if (chosen.length >= max) break;
			}
		}
		if (!addedThisRound) break;
		round++;
	}
	return chosen;
}

export type ResolveSource = "session" | "explicit" | "default" | "legacy" | "auto" | "current";

export interface ResolveResult {
	panel: Model<Api>[];
	judge: Model<Api>;
	warnings: string[];
	source: ResolveSource;
	profileName?: string;
}

export class PanelSelectionError extends Error {
	constructor(
		public readonly profileName: string | undefined,
		public readonly warnings: string[],
		message: string,
	) {
		super(message);
		this.name = "PanelSelectionError";
	}
}

interface ResolveCandidate {
	source: Exclude<ResolveSource, "auto" | "current">;
	panel: string[];
	judge?: string;
	maxPanelModels: number;
	profileName?: string;
	/** Fail closed when no candidate model is authenticated. */
	strict?: boolean;
}

function resolvePanelIdentifiers(
	registry: ModelRegistry,
	identifiers: string[],
	maxPanel: number,
	warnings: string[],
): Model<Api>[] {
	const panel: Model<Api>[] = [];
	for (const id of identifiers) {
		const resolved = resolveModelIdentifier(registry, id);
		if (!resolved) {
			warnings.push(`Unknown model identifier: ${id}`);
			continue;
		}
		if (!registry.hasConfiguredAuth(resolved)) {
			warnings.push(`Model not authed: ${modelDisplay(resolved)}`);
			continue;
		}
		if (!panel.some((m) => m.provider === resolved.provider && m.id === resolved.id)) {
			panel.push(resolved);
		}
		if (panel.length >= maxPanel) break;
	}
	return panel;
}

function resolvePanelAndJudge(
	registry: ModelRegistry,
	options: {
		candidates: ResolveCandidate[];
		/** Judge used by auto/current fallbacks (the legacy configured judge). */
		autoJudge?: string;
		/** Judge used when a session panel won but cleared its judge (may include defaultPanel judge). */
		sessionFallbackJudge?: string;
		configuredMaxPanel: number;
		currentModel?: Model<Api>;
		warnings: string[];
	},
): ResolveResult {
	const warnings = [...options.warnings];
	const configuredMaxPanel = Math.min(options.configuredMaxPanel, MAX_PANEL_MODELS_HARD_LIMIT);

	let panel: Model<Api>[] = [];
	let selected: ResolveCandidate | undefined;
	for (const candidate of options.candidates) {
		if (candidate.panel.length === 0) continue;
		const maxPanel = Math.min(candidate.maxPanelModels, MAX_PANEL_MODELS_HARD_LIMIT);
		panel = resolvePanelIdentifiers(registry, candidate.panel, maxPanel, warnings);
		if (panel.length > 0) {
			selected = candidate;
			break;
		}

		const label = candidate.profileName
			? `Named panel "${candidate.profileName}"`
			: candidate.source === "session"
				? "Session panel"
				: "Legacy panel";
		const message = `${label} contained no authed models.`;
		warnings.push(candidate.strict ? message : `${message} Trying the next configured candidate.`);
		if (candidate.strict) {
			throw new PanelSelectionError(candidate.profileName, warnings, message);
		}
	}

	let source: ResolveSource;
	if (selected) {
		source = selected.source;
	} else {
		panel = selectDiversePanel(registry.getAvailable(), configuredMaxPanel);
		source = "auto";
	}

	// Final fallback to the current model.
	if (panel.length === 0 && options.currentModel && registry.hasConfiguredAuth(options.currentModel)) {
		panel = [options.currentModel];
		source = "current";
	}

	if (panel.length === 0) {
		throw new Error(
			"No authed models available for the fusion panel. Configure models in ~/.pi/agent/fusion.json or authenticate more providers.",
		);
	}

	// A failed session or named candidate's judge never leaks into fallback:
	// only the selected candidate can contribute a judge. Session selection falls
	// back through sessionFallbackJudge before the legacy configured judge, while
	// auto/current selection uses only the legacy configured judge.
	let selectedJudge: string | undefined;
	if (selected) {
		selectedJudge = selected.source === "session"
			? selected.judge ?? options.sessionFallbackJudge ?? options.autoJudge
			: selected.judge;
	} else {
		selectedJudge = options.autoJudge;
	}

	const judge = resolveJudgeModel(registry, selectedJudge, options.currentModel, panel[0]!, warnings);

	return {
		panel,
		judge,
		warnings,
		source,
		...(selected?.profileName ? { profileName: selected.profileName } : {}),
	};
}

// ---------------------------------------------------------------------------
// Session state normalization & persistence
// ---------------------------------------------------------------------------

function resolveJudgeModel(
	registry: ModelRegistry,
	selectedJudge: string | undefined,
	currentModel: Model<Api> | undefined,
	fallbackPanelFirst: Model<Api>,
	warnings?: string[],
): Model<Api> {
	let judge: Model<Api> | undefined;
	if (selectedJudge) {
		const resolved = resolveModelIdentifier(registry, selectedJudge);
		if (!resolved) {
			warnings?.push(`Unknown judge identifier: ${selectedJudge}`);
		} else if (!registry.hasConfiguredAuth(resolved)) {
			warnings?.push(`Judge model not authed: ${modelDisplay(resolved)}`);
		} else {
			judge = resolved;
		}
	}

	if (!judge && currentModel && registry.hasConfiguredAuth(currentModel)) {
		judge = currentModel;
	}

	return judge ?? fallbackPanelFirst;
}

function hasPopulatedRegistry(registry: ModelRegistry | undefined): registry is ModelRegistry {
	return Boolean(
		registry &&
			typeof registry.find === "function" &&
			typeof registry.getAll === "function" &&
			typeof registry.hasConfiguredAuth === "function" &&
			registry.getAll().length > 0,
	);
}

export function normalizeMode(state: { enabled?: boolean; mode?: FusionMode } | undefined): FusionMode {
	if (state?.mode) return state.mode;
	return state?.enabled ? "forced" : "available";
}

export function normalizeFooterDisplay(value: unknown): FooterDisplay {
	return value === "off" || value === "compact" || value === "full" ? value : "full";
}

export function restoreSessionState(ctx: ExtensionContext): FusionSetupState | undefined {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "custom" && entry.customType === "fusion-state" && "data" in entry && entry.data) {
			const data = entry.data as FusionSessionData;
			const mode = normalizeMode(data);
			return {
				selectedIds: new Set(data.selectedIds ?? []),
				judgeId: data.judgeId,
				profileName: typeof data.profileName === "string" ? data.profileName : undefined,
				enabled: mode === "forced",
				mode,
				panelTools: data.panelTools,
				panelToolsExplicit: typeof data.panelToolsExplicit === "boolean" ? data.panelToolsExplicit : undefined,
				maxToolCalls: data.maxToolCalls,
				toolsConsented: data.toolsConsented,
				footerDisplay: data.footerDisplay === undefined
					? undefined
					: normalizeFooterDisplay(data.footerDisplay),
				panelReasoning: data.panelReasoning,
				judgeReasoning: data.judgeReasoning,
				panelReasoningExplicit: typeof data.panelReasoningExplicit === "boolean" ? data.panelReasoningExplicit : undefined,
				judgeReasoningExplicit: typeof data.judgeReasoningExplicit === "boolean" ? data.judgeReasoningExplicit : undefined,
			};
		}
	}
	return undefined;
}

export function persistSessionState(
	pi: ExtensionAPI,
	state: {
		selectedIds: Set<string>;
		judgeId: string | undefined;
		profileName?: string;
		mode: FusionMode;
		panelTools?: ToolMode;
		panelToolsExplicit?: boolean;
		maxToolCalls?: number;
		toolsConsented?: boolean;
		footerDisplay?: FooterDisplay;
		panelReasoning?: ThinkingLevel;
		judgeReasoning?: ThinkingLevel;
		panelReasoningExplicit?: boolean;
		judgeReasoningExplicit?: boolean;
	},
): void {
	pi.appendEntry("fusion-state", {
		selectedIds: Array.from(state.selectedIds),
		judgeId: state.judgeId,
		profileName: state.profileName,
		enabled: state.mode === "forced",
		mode: state.mode,
		panelTools: state.panelTools,
		panelToolsExplicit: state.panelToolsExplicit,
		maxToolCalls: state.maxToolCalls,
		toolsConsented: state.toolsConsented,
		footerDisplay: state.footerDisplay,
		panelReasoning: state.panelReasoning,
		judgeReasoning: state.judgeReasoning,
		panelReasoningExplicit: state.panelReasoningExplicit,
		judgeReasoningExplicit: state.judgeReasoningExplicit,
		timestamp: Date.now(),
	});
}

// ---------------------------------------------------------------------------
// Canonical display state
// ---------------------------------------------------------------------------

export function resolveDisplayState(ctx: ExtensionContext, rawConfig?: FusionConfig): ResolvedDisplayState {
	const session = restoreSessionState(ctx);
	const cfg = rawConfig ?? loadConfig(ctx.cwd, ctx.isProjectTrusted());
	const effectiveResult = resolveEffectiveConfig(cfg);
	const effectiveConfig = effectiveResult.ok ? effectiveResult.config : applyDefaults(cfg, {});
	const configProfileName = effectiveResult.ok ? effectiveResult.profileName : undefined;
	const hasSessionSnapshot = (session?.selectedIds.size ?? 0) > 0;
	const currentModelId = ctx.model ? modelDisplay(ctx.model) : undefined;
	const registry = hasPopulatedRegistry(ctx.modelRegistry) ? ctx.modelRegistry : undefined;

	let panelTools: ToolSelection | undefined;
	if (session?.panelToolsExplicit && session.panelTools !== undefined) {
		panelTools = session.panelTools;
	} else if (session?.panelTools && session.panelTools !== "none") {
		panelTools = session.panelTools;
	} else {
		panelTools = effectiveConfig.panelTools;
	}

	const resolveDisplayJudge = (
		candidateJudge: string | undefined,
		panelIds: string[],
	): string | undefined => {
		if (!registry) {
			return candidateJudge ?? currentModelId ?? panelIds[0];
		}
		const resolvedPanel = resolvePanelIdentifiers(registry, panelIds, MAX_PANEL_MODELS_HARD_LIMIT, []);
		const fallbackFirst = resolvedPanel[0];
		if (fallbackFirst) {
			return modelDisplay(resolveJudgeModel(registry, candidateJudge, ctx.model, fallbackFirst));
		}
		if (candidateJudge) {
			const resolved = resolveModelIdentifier(registry, candidateJudge);
			if (resolved && registry.hasConfiguredAuth(resolved)) return modelDisplay(resolved);
		}
		if (ctx.model && registry.hasConfiguredAuth(ctx.model)) return modelDisplay(ctx.model);
		return panelIds[0];
	};

	if (hasSessionSnapshot) {
		const sessionPanel = Array.from(session!.selectedIds);
		const sessionFallbackJudge = effectiveResult.ok
			? (effectiveResult.config.judge ?? effectiveResult.legacyConfig?.judge)
			: effectiveConfig.judge;
		return {
			mode: normalizeMode(session),
			selectedIds: new Set(session!.selectedIds),
			// Mirror resolveFusionPlan's auth-aware judge fallback chain so display and execution agree.
			judgeId: resolveDisplayJudge(session!.judgeId ?? sessionFallbackJudge, sessionPanel),
			profileName: session!.profileName,
			panelReasoning: session!.panelReasoning,
			judgeReasoning: session!.judgeReasoning,
			panelTools,
			maxToolCalls: session!.maxToolCalls ?? effectiveConfig.maxToolCalls,
			toolsConsented: session!.toolsConsented ?? false,
			footerDisplay: session!.footerDisplay ?? normalizeFooterDisplay(cfg.footerDisplay),
			fromConfig: false,
			hasSessionSnapshot: true,
		};
	}

	// When a populated registry is present and defaultPanel has zero authed models,
	// mirror resolveFusionPlan's fallback to legacyConfig so display matches execution.
	let activeConfig = effectiveConfig;
	let activeProfileName = configProfileName;
	if (
		registry &&
		effectiveResult.ok &&
		effectiveResult.source === "default" &&
		effectiveResult.legacyConfig
	) {
		const authedDefault = resolvePanelIdentifiers(registry, effectiveConfig.panel ?? [], effectiveConfig.maxPanelModels, []);
		if (authedDefault.length === 0) {
			activeConfig = effectiveResult.legacyConfig;
			activeProfileName = undefined;
		}
	}
	const activePanel = activeConfig.panel ?? [];

	return {
		mode: normalizeMode(session),
		selectedIds: new Set(activePanel),
		judgeId: resolveDisplayJudge(activeConfig.judge, activePanel),
		profileName: activeProfileName,
		panelReasoning: session?.panelReasoningExplicit
			? session.panelReasoning
			: session?.panelReasoning ?? activeConfig.panelReasoning,
		judgeReasoning: session?.judgeReasoningExplicit
			? session.judgeReasoning
			: session?.judgeReasoning ?? activeConfig.judgeReasoning,
		panelTools,
		maxToolCalls: session?.maxToolCalls ?? activeConfig.maxToolCalls,
		toolsConsented: session?.toolsConsented ?? false,
		footerDisplay: session?.footerDisplay ?? normalizeFooterDisplay(cfg.footerDisplay),
		fromConfig: activePanel.length > 0,
		hasSessionSnapshot: false,
	};
}

// ---------------------------------------------------------------------------
// Setup initial state
// ---------------------------------------------------------------------------

export function buildSetupInitialState(
	ctx: ExtensionContext,
	resolvedPanel: Array<{ display: string }>,
	resolvedJudge: { display: string },
	config: FusionConfig,
	setup?: {
		profiles?: Record<string, FusionSetupProfile>;
		profileName?: string;
		panelReasoning?: ThinkingLevel;
		judgeReasoning?: ThinkingLevel;
	},
): FusionSetupState {
	const sessionState = restoreSessionState(ctx);
	const hasSessionPanel = (sessionState?.selectedIds.size ?? 0) > 0;
	const mode = normalizeMode(sessionState);

	let panelTools: ToolMode;
	if (sessionState?.panelToolsExplicit && sessionState.panelTools !== undefined) {
		panelTools = sessionState.panelTools;
	} else if (sessionState?.panelTools && sessionState.panelTools !== "none") {
		panelTools = sessionState.panelTools;
	} else {
		panelTools = typeof config.panelTools === "string" ? config.panelTools : "none";
	}

	const panelReasoning = hasSessionPanel
		? sessionState!.panelReasoning
		: sessionState?.panelReasoningExplicit
			? sessionState.panelReasoning
			: sessionState?.panelReasoning ?? setup?.panelReasoning;
	const judgeReasoning = hasSessionPanel
		? sessionState!.judgeReasoning
		: sessionState?.judgeReasoningExplicit
			? sessionState.judgeReasoning
			: sessionState?.judgeReasoning ?? setup?.judgeReasoning;

	return {
		selectedIds: hasSessionPanel
			? new Set(sessionState!.selectedIds)
			: new Set(resolvedPanel.map((m) => m.display)),
		judgeId: hasSessionPanel ? sessionState!.judgeId : (sessionState?.judgeId ?? resolvedJudge.display),
		profileName: hasSessionPanel ? sessionState!.profileName : setup?.profileName,
		profiles: setup?.profiles,
		panelReasoning,
		judgeReasoning,
		panelReasoningExplicit: hasSessionPanel
			? sessionState!.panelReasoningExplicit ?? true
			: sessionState?.panelReasoningExplicit,
		judgeReasoningExplicit: hasSessionPanel
			? sessionState!.judgeReasoningExplicit ?? true
			: sessionState?.judgeReasoningExplicit,
		enabled: mode === "forced",
		mode,
		panelTools,
		panelToolsExplicit: sessionState?.panelToolsExplicit,
		maxToolCalls: sessionState?.maxToolCalls ?? config.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
		toolsConsented: sessionState?.toolsConsented ?? false,
		footerDisplay: sessionState?.footerDisplay ?? normalizeFooterDisplay(config.footerDisplay),
	};
}

// ---------------------------------------------------------------------------
// Session options extraction
// ---------------------------------------------------------------------------

export function buildSessionOptions(ctx: ExtensionContext): FusionOptions {
	const session = restoreSessionState(ctx);
	const options: FusionOptions = {
		max_tool_calls: session?.maxToolCalls,
		panel_reasoning: session?.panelReasoning,
		judge_reasoning: session?.judgeReasoning,
	};

	const hasSessionPanel = (session?.selectedIds.size ?? 0) > 0;
	if (hasSessionPanel || session?.panelReasoningExplicit) {
		options.panel_reasoning_explicit = true;
	}
	if (hasSessionPanel || session?.judgeReasoningExplicit) {
		options.judge_reasoning_explicit = true;
	}

	if (session?.panelToolsExplicit && session.panelTools !== undefined) {
		options.panel_tools = session.panelTools;
		options.panel_tools_explicit = true;
	} else if (session?.panelTools && session.panelTools !== "none") {
		options.panel_tools = session.panelTools;
	}

	if (hasSessionPanel) {
		options.analysis_models = Array.from(session!.selectedIds);
		// Preserve an unset judge (undefined) so resolveFusionPlan can fall back
		// through configJudge -> currentModel -> panel[0].
		options.model = session!.judgeId;
	}

	return options;
}

// ---------------------------------------------------------------------------
// Execution plan resolution
// ---------------------------------------------------------------------------

export type FusionPlanResult =
	| { ok: true; config: ResolvedFusionConfig; resolution: ResolveResult }
	| { ok: false; error: string; profileName?: string; warnings: string[] };

export async function resolveFusionPlan(
	rawConfig: FusionConfig,
	registry: ModelRegistry,
	currentModel: Model<Api> | undefined,
	overrides: FusionOptions,
): Promise<FusionPlanResult> {
	const explicitProfile = overrides.panel_profile;
	// A one-shot named panel owns its model, judge, and reasoning snapshot. Keep
	// shared runtime overrides, but do not let a previously saved session profile's
	// reasoning leak into the explicit selection.
	const effectiveOverrides: FusionConfigOverrides = {
		...(overrides.max_completion_tokens !== undefined ? { max_completion_tokens: overrides.max_completion_tokens } : {}),
		...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
		...(overrides.panel_tools !== undefined ? { panel_tools: overrides.panel_tools } : {}),
		...(overrides.max_tool_calls !== undefined ? { max_tool_calls: overrides.max_tool_calls } : {}),
		...(!explicitProfile && overrides.panel_reasoning !== undefined ? { panel_reasoning: overrides.panel_reasoning } : {}),
		...(!explicitProfile && overrides.judge_reasoning !== undefined ? { judge_reasoning: overrides.judge_reasoning } : {}),
	};

	const effective = resolveEffectiveConfig(rawConfig, effectiveOverrides, explicitProfile);
	if (!effective.ok) {
		return {
			ok: false,
			error: effective.error.message,
			...(effective.error.panelName ? { profileName: effective.error.panelName } : {}),
			warnings: effective.warnings,
		};
	}

	// `resolveEffectiveConfig` normalizes the legacy fallback in the same pass when
	// a valid defaultPanel wins; explicit and legacy sources reuse their result.
	let legacyConfig: ResolvedFusionConfig;
	if (effective.source === "default") {
		if (effective.legacyConfig) {
			legacyConfig = effective.legacyConfig;
		} else {
			const legacyRaw: FusionConfig = { ...rawConfig };
			delete legacyRaw.defaultPanel;
			legacyConfig = applyDefaults(legacyRaw, effectiveOverrides);
		}
	} else {
		legacyConfig = effective.config;
	}

	const candidates: ResolveCandidate[] = [];
	if (explicitProfile) {
		candidates.push({
			source: "explicit",
			profileName: effective.profileName,
			panel: effective.config.panel ?? [],
			judge: effective.config.judge,
			maxPanelModels: effective.config.maxPanelModels,
			strict: true,
		});
	} else {
		if (overrides.analysis_models?.length) {
			candidates.push({
				source: "session",
				panel: overrides.analysis_models,
				judge: overrides.model ?? overrides.judge_model,
				maxPanelModels: MAX_PANEL_MODELS_HARD_LIMIT,
			});
		}
		if (effective.source === "default") {
			candidates.push({
				source: "default",
				profileName: effective.profileName,
				panel: effective.config.panel ?? [],
				judge: effective.config.judge,
				maxPanelModels: effective.config.maxPanelModels,
			});
		}
		if (legacyConfig.panel?.length) {
			candidates.push({
				source: "legacy",
				panel: legacyConfig.panel,
				judge: legacyConfig.judge,
				maxPanelModels: legacyConfig.maxPanelModels,
			});
		}
	}

	const configuredMaxPanel = Math.min(
		legacyConfig.maxPanelModels ?? DEFAULT_MAX_PANEL_MODELS,
		MAX_PANEL_MODELS_HARD_LIMIT,
	);

	try {
		const resolution = resolvePanelAndJudge(registry, {
			candidates,
			// Legacy/auto fallback never inherits a failed defaultPanel's judge. A session
			// panel, however, won cleanly, so its cleared judge may inherit a usable
			// defaultPanel judge before the legacy configured judge.
			autoJudge: legacyConfig.judge,
			sessionFallbackJudge: effective.config.judge ?? legacyConfig.judge,
			configuredMaxPanel,
			currentModel,
			warnings: effective.warnings,
		});
		const baseConfig = resolution.source === "explicit" || resolution.source === "default"
			? effective.config
			: legacyConfig;
		const config: ResolvedFusionConfig = { ...baseConfig };
		// A session snapshot owns its reasoning choices, including an explicit "default"
		// (undefined) that must clear config-level reasoning. Never apply this to an
		// explicit --panel selection, whose named snapshot owns its reasoning.
		if (!explicitProfile) {
			const panelReasoningExplicit = overrides.panel_reasoning_explicit === true || resolution.source === "session";
			const judgeReasoningExplicit = overrides.judge_reasoning_explicit === true || resolution.source === "session";
			if (panelReasoningExplicit) {
				config.panelReasoning = overrides.panel_reasoning;
			}
			if (judgeReasoningExplicit) {
				config.judgeReasoning = overrides.judge_reasoning;
			}
		}
		return { ok: true, config, resolution };
	} catch (error) {
		if (error instanceof PanelSelectionError) {
			return {
				ok: false,
				error: error.message,
				...(error.profileName ? { profileName: error.profileName } : {}),
				warnings: error.warnings,
			};
		}
		throw error;
	}
}

export async function resolveFusionProfiles(
	rawConfig: FusionConfig,
	registry: ModelRegistry,
	currentModel: Model<Api> | undefined,
): Promise<Record<string, FusionSetupProfile>> {
	const names = Object.keys(rawConfig.panels ?? {}).sort();
	const resolved = await Promise.all(
		names.map((name) => resolveFusionPlan(rawConfig, registry, currentModel, { panel_profile: name })),
	);
	const profiles: Record<string, FusionSetupProfile> = {};
	for (let i = 0; i < names.length; i++) {
		const profile = resolved[i];
		if (!profile.ok) continue;
		profiles[names[i]] = {
			selectedIds: profile.resolution.panel.map(modelDisplay),
			judgeId: modelDisplay(profile.resolution.judge),
			panelReasoning: profile.config.panelReasoning,
			judgeReasoning: profile.config.judgeReasoning,
		};
	}
	return profiles;
}
