/**
 * Shared types for pi-fusion.
 */

import type { Api, Model, StopReason, ThinkingLevel, Usage } from "@earendil-works/pi-ai";

export type { Api, Model, StopReason, ThinkingLevel, Usage };

/** Named panel tool bundles, or an explicit list of tool names. */
export type ToolMode = "none" | "readonly" | "all";
export type ToolSelection = ToolMode | string[];
export type FooterDisplay = "off" | "compact" | "full";
export type FusionMode = "available" | "forced" | "off";

/** A reusable user-owned panel configuration. Global runtime knobs remain shared. */
export interface NamedPanelConfig {
	models: string[];
	judge?: string;
	panelReasoning?: ThinkingLevel;
	judgeReasoning?: ThinkingLevel;
}

export interface FusionConfig {
	/** Explicit panel model identifiers, e.g. ["anthropic/claude-sonnet-5-5"]. */
	panel?: string[];
	/** Explicit judge model identifier. */
	judge?: string;
	/** Named reusable panel configurations. */
	panels?: Record<string, NamedPanelConfig>;
	/** Named panel used when no explicit/session selection is active. */
	defaultPanel?: string;
	/** Reasoning effort applied to panel model calls. */
	panelReasoning?: ThinkingLevel;
	/** Reasoning effort applied to judge model calls. */
	judgeReasoning?: ThinkingLevel;
	/** Max panel models (1–8). */
	maxPanelModels?: number;
	/** Max tokens per panel response. */
	maxPanelOutputTokens?: number;
	/** Max tokens for the judge analysis. */
	maxCompletionTokens?: number;
	/** Sampling temperature for panel and judge. */
	temperature?: number;
	/** Panel tool access: "none" (default), "readonly", "all", or an explicit tool-name list. */
	panelTools?: ToolSelection;
	/** Max tool-call steps per panel model (1–100, default 16). */
	maxToolCalls?: number;
	/** Non-interactive consent for mutating tools (bash/edit/write) — required in print/no-UI mode. */
	panelToolsConsent?: boolean;
	/** Fusion status verbosity: "full" (default), "compact", or "off". */
	footerDisplay?: FooterDisplay;
}

/** A FusionConfig after `applyDefaults`: the numeric knobs are guaranteed present. */
export type ResolvedFusionConfig = FusionConfig & {
	maxPanelModels: number;
	maxPanelOutputTokens: number;
	maxCompletionTokens: number;
	temperature: number;
	maxToolCalls: number;
};

export type ConfigSelectionSource = "explicit" | "default" | "legacy";
export type ConfigSelectionErrorCode = "unknown_named_panel" | "invalid_named_panel";

export interface ConfigSelectionError {
	code: ConfigSelectionErrorCode;
	panelName: string;
	message: string;
}

export type EffectiveConfigResult =
	| {
		ok: true;
		config: ResolvedFusionConfig;
		/** Legacy fallback config when `source === "default"`, normalized in the same pass. */
		legacyConfig?: ResolvedFusionConfig;
		profileName?: string;
		source: ConfigSelectionSource;
		warnings: string[];
	}
	| {
		ok: false;
		error: ConfigSelectionError;
		warnings: string[];
	};

/** Snapshot of an authed named panel exposed to `/fusion-setup`. */
export interface FusionSetupProfile {
	selectedIds: string[];
	judgeId: string | undefined;
	panelReasoning?: ThinkingLevel;
	judgeReasoning?: ThinkingLevel;
}

/** Persisted payload stored in `fusion-state` custom session entries. */
export interface FusionSessionData {
	selectedIds?: string[];
	judgeId?: string;
	/** Named profile provenance retained with a saved session snapshot. */
	profileName?: string;
	enabled?: boolean;
	mode?: FusionMode;
	panelTools?: ToolMode;
	/** True when the user explicitly saved a tool mode (including "none") in /fusion-setup. */
	panelToolsExplicit?: boolean;
	maxToolCalls?: number;
	toolsConsented?: boolean;
	footerDisplay?: FooterDisplay;
	panelReasoning?: ThinkingLevel;
	judgeReasoning?: ThinkingLevel;
	/** True when the user explicitly chose a panel reasoning level (including "default"). */
	panelReasoningExplicit?: boolean;
	/** True when the user explicitly chose a judge reasoning level (including "default"). */
	judgeReasoningExplicit?: boolean;
	timestamp?: number;
}

/** In-memory state shared by session persistence, setup UI, and status formatting. */
export interface FusionSetupState {
	selectedIds: Set<string>;
	judgeId: string | undefined;
	/** Source named panel while profile-owned values still match its snapshot. */
	profileName?: string;
	/** Authed named-panel snapshots available to the setup picker. */
	profiles?: Record<string, FusionSetupProfile>;
	panelReasoning?: ThinkingLevel;
	judgeReasoning?: ThinkingLevel;
	/** True when the session explicitly chose a panel reasoning level (including "default"). */
	panelReasoningExplicit?: boolean;
	/** True when the session explicitly chose a judge reasoning level (including "default"). */
	judgeReasoningExplicit?: boolean;
	/** Legacy boolean: true => forced, false/undefined => available. */
	enabled?: boolean;
	mode?: FusionMode;
	/** Panel tool mode for this session ("none" | "readonly" | "all"). */
	panelTools?: ToolMode;
	/** True when the session explicitly overrides config panelTools (including setting "none"). */
	panelToolsExplicit?: boolean;
	/** Max tool-call steps per panel model (1–100). */
	maxToolCalls?: number;
	/** Whether the user consented to mutating panel tools this session. */
	toolsConsented?: boolean;
	/** Fusion status verbosity for this session. */
	footerDisplay?: FooterDisplay;
}

/** Canonical display state resolved once from session + config for footer, status, and toasts. */
export interface ResolvedDisplayState {
	mode: FusionMode;
	selectedIds: Set<string>;
	judgeId: string | undefined;
	profileName?: string;
	panelReasoning?: ThinkingLevel;
	judgeReasoning?: ThinkingLevel;
	panelTools?: ToolSelection;
	maxToolCalls: number;
	toolsConsented: boolean;
	footerDisplay: FooterDisplay;
	fromConfig: boolean;
	hasSessionSnapshot: boolean;
}

export interface PanelResult {
	model: string;
	provider: string;
	id: string;
	content: string;
	error?: string;
	tools?: PanelToolUsage;
	diagnostics?: PanelResponseDiagnostics;
	/** Full provider Usage (including cost) for session cost rollup; excluded from serialized details. */
	rawUsage?: Usage;
}

export interface FusionAnalysis {
	consensus: string[];
	contradictions: Array<{ topic: string; stances: Array<{ model: string; stance: string }> }>;
	partial_coverage: Array<{ models: string[]; point: string }>;
	unique_insights: Array<{ model: string; insight: string }>;
	blind_spots: string[];
}

export interface FusionOptions {
	/** Internal user-selected named panel. Never exposed on the registered tool schema. */
	panel_profile?: string;
	analysis_models?: string[];
	/** OpenRouter-compatible judge parameter name. */
	model?: string;
	/** Backward-compatible alias for model. */
	judge_model?: string;
	max_completion_tokens?: number;
	temperature?: number;
	/** Per-call panel tool mode (enum only; the explicit-list form is config-file only). */
	panel_tools?: ToolMode;
	/** True when panel_tools (including "none") is an explicit session override. */
	panel_tools_explicit?: boolean;
	/** Per-call max tool-call steps per panel model (1–100). */
	max_tool_calls?: number;
	/** Internal session/config reasoning snapshots. Never exposed on the registered tool schema. */
	panel_reasoning?: ThinkingLevel;
	judge_reasoning?: ThinkingLevel;
	/** True when panel_reasoning (including undefined -> default/off) is an explicit session override. */
	panel_reasoning_explicit?: boolean;
	/** True when judge_reasoning (including undefined -> default/off) is an explicit session override. */
	judge_reasoning_explicit?: boolean;
	/** Internal/context-expanded text built by the extension from session history. */
	context_text?: string;
}

/** Per-panel-response tool-loop metadata, surfaced in diagnostics. */
export interface PanelToolUsage {
	turns: number;
	tool_calls: Array<{ name: string; ok: boolean }>;
	capped: boolean;
}

/**
 * Numeric-only token usage projection. Deliberately excludes prompts, API keys, raw
 * payloads, and reasoning/thinking content — only token counts are retained.
 */
export interface PanelUsage {
	input: number;
	output: number;
	/** Reasoning-token count when reported; never reasoning text. */
	reasoning?: number;
	cache_read: number;
	cache_write: number;
	total: number;
}

/**
 * Completion metadata for one panel or judge call, kept for successes AND empty responses so a
 * blank or truncated answer can still be diagnosed. Holds no text or reasoning content.
 */
export interface PanelResponseDiagnostics {
	/** Exact `AssistantMessage.stopReason` reported by the provider (e.g. "stop", "length"). */
	stop_reason: StopReason;
	/** True when the provider stopped at the configured output budget (stop_reason === "length"). */
	truncated: boolean;
	/** Reported token counts; omitted only when the provider message carried none. */
	usage?: PanelUsage;
}

export interface FusionResult {
	content: Array<{ type: "text"; text: string }>;
	details: FusionDetails;
	/** Aggregated token + cost usage across all panel and judge calls for Pi session accounting. */
	usage?: Usage;
	/** True on hard failure so Pi marks the tool call as failed while preserving `details`. */
	isError?: boolean;
}

export interface FusionDetails {
	/** OpenRouter-style status: ok if any useful panel response exists; error only for hard failure. */
	status: "ok" | "error";
	analysis?: FusionAnalysis;
	responses: Array<{ model: string; content: string; tools?: PanelToolUsage; diagnostics?: PanelResponseDiagnostics }>;
	failed_models?: Array<{ model: string; error: string; tools?: PanelToolUsage; diagnostics?: PanelResponseDiagnostics }>;
	panel_models?: string[];
	judge_model?: string;
	/** Effective named panel, when resolution selected one. */
	panel_profile?: string;
	/** Requested effort and the actual effort sent to each panel model (`null` when omitted). */
	panel_reasoning?: { requested: ThinkingLevel; effective: Record<string, ThinkingLevel | null> };
	/** Requested judge effort and the actual effort sent (`null` when omitted). */
	judge_reasoning?: { requested: ThinkingLevel; effective: ThinkingLevel | null };
	/** Numeric-only diagnostics for the final judge completion attempt, when judge ran. */
	judge_diagnostics?: PanelResponseDiagnostics;
	/** Resolved panel tool mode + cap, when tools were enabled. */
	panel_tools?: { mode: string; max_tool_calls: number; serialized: boolean };
	/** Non-fatal warnings (unauthed models, tool downgrades, etc.). */
	warnings?: string[];
	error?: string;
	failure_reason?: "all_panels_failed" | "insufficient_credits" | "rate_limited" | "unexpected_error";
}
