/**
 * Single presentation module for all user-facing and tool-facing Fusion text:
 * the diagnostic report, judge analysis markdown, footer/status/setup labels,
 * and the compact tool-result payload.
 */

import { clampMaxToolCalls, isMutatingSelection, selectionLabel } from "./tools.ts";
import type {
	FusionAnalysis,
	FusionDetails,
	FusionMode,
	FusionSetupState,
	FooterDisplay,
	PanelResponseDiagnostics,
	PanelResult,
	PanelToolUsage,
	PanelUsage,
	ResolvedDisplayState,
} from "./types.ts";
import { truncateToBytes } from "./utils.ts";

/** Short excerpt budget for the tool result (full text stays on `details` for /fusion-report). */
export const TOOL_RESULT_EXCERPT_BYTES = 480;

export function formatAnalysis(analysis: FusionAnalysis): string {
	const parts: string[] = [];

	if (analysis.consensus.length) {
		parts.push("## Consensus\n" + analysis.consensus.map((p) => `- ${p}`).join("\n"));
	}

	if (analysis.contradictions.length) {
		parts.push(
			"## Contradictions\n" +
				analysis.contradictions
					.map(
						(c) =>
							`- **${c.topic}**\n` +
							c.stances.map((s) => `  - ${s.model}: ${s.stance}`).join("\n"),
					)
					.join("\n"),
		);
	}

	if (analysis.partial_coverage.length) {
		parts.push(
			"## Partial Coverage\n" +
				analysis.partial_coverage.map((p) => `- [${p.models.join(", ")}] ${p.point}`).join("\n"),
		);
	}

	if (analysis.unique_insights.length) {
		parts.push(
			"## Unique Insights\n" +
				analysis.unique_insights.map((u) => `- ${u.model}: ${u.insight}`).join("\n"),
		);
	}

	if (analysis.blind_spots.length) {
		parts.push("## Blind Spots\n" + analysis.blind_spots.map((p) => `- ${p}`).join("\n"));
	}

	return parts.join("\n\n");
}

function formatTokenUsage(usage: PanelUsage): string {
	return `in ${usage.input}, out ${usage.output}${usage.reasoning !== undefined ? `, reasoning ${usage.reasoning}` : ""}`;
}

function formatToolUsage(tools: PanelToolUsage): string {
	return `${tools.turns} turns, ${tools.tool_calls.length} tool calls${tools.capped ? ", capped" : ""}`;
}

/** One-line metadata for a successful panel response. */
function formatResponseMeta(response: {
	diagnostics?: PanelResponseDiagnostics;
	tools?: PanelToolUsage;
}): string | undefined {
	const parts: string[] = [];
	if (response.diagnostics) {
		parts.push(`stop: ${response.diagnostics.stop_reason}`);
		if (response.diagnostics.usage) {
			parts.push(`tokens: ${formatTokenUsage(response.diagnostics.usage)}`);
		}
	}
	if (response.tools) {
		parts.push(`tools: ${formatToolUsage(response.tools)}`);
	}
	return parts.length ? `*${parts.join(" | ")}*` : undefined;
}

/** One-line diagnostics for failed models (keeps stop reason + truncation + tokens). */
function formatFailedDiagnostics(diagnostics: PanelResponseDiagnostics): string {
	const parts: string[] = [
		`stop: ${diagnostics.stop_reason}`,
		`truncated: ${diagnostics.truncated ? "yes" : "no"}`,
	];
	if (diagnostics.usage) {
		parts.push(`tokens: ${formatTokenUsage(diagnostics.usage)}`);
	}
	return parts.join(" | ");
}

function formatReportMetadata(details: FusionDetails): string[] {
	const lines: string[] = [];
	lines.push(`*Panel: ${(details.panel_models ?? []).join(", ") || "none"} | Judge: ${details.judge_model ?? "unknown"}*`);
	if (details.panel_profile) {
		lines.push(`Named panel: ${details.panel_profile}`);
	}
	if (details.panel_reasoning) {
		const effective = Object.entries(details.panel_reasoning.effective)
			.map(([name, level]) => `${name}=${level ?? "off"}`)
			.join(", ");
		lines.push(`Panel reasoning: ${details.panel_reasoning.requested}${effective ? ` (${effective})` : ""}`);
	}
	if (details.judge_reasoning) {
		lines.push(
			`Judge reasoning: ${details.judge_reasoning.requested} (${details.judge_reasoning.effective ?? "off"})`,
		);
	}
	if (details.panel_tools) {
		lines.push(
			`Tools: ${details.panel_tools.mode} (max ${details.panel_tools.max_tool_calls}${details.panel_tools.serialized ? ", serialized" : ""})`,
		);
	}
	return lines;
}

/** Canonical single-argument report renderer for `/fusion-report`. */
export function formatReport(details: FusionDetails): string {
	const responses = details.responses ?? [];
	const failed = details.failed_models ?? [];
	const failedHeader = details.status === "error" && responses.length === 0;
	const lines: string[] = [];

	if (failedHeader) {
		lines.push("# Fusion Report (failed)");
		lines.push(`**Error:** ${details.error ?? "Fusion failed."}`);
	} else {
		lines.push(
			`# Fusion Analysis (${responses.length} panel model${responses.length === 1 ? "" : "s"})`,
		);
		if (details.error) lines.push(`**Error:** ${details.error}`);
	}
	if (details.failure_reason) {
		lines.push(`**Failure reason:** ${details.failure_reason}`);
	}

	for (const line of formatReportMetadata(details)) lines.push(line);

	if (details.warnings?.length) {
		lines.push("");
		lines.push("**Warnings:**");
		for (const warning of details.warnings) lines.push(`- ${warning}`);
	}

	if (failed.length > 0) {
		lines.push("");
		lines.push("**Failed models:**");
		for (const f of failed) {
			lines.push(`- ${f.model} — ${f.error}`);
			if (f.tools) lines.push(`  - tools: ${formatToolUsage(f.tools)}`);
			if (f.diagnostics) lines.push(`  - diagnostics: ${formatFailedDiagnostics(f.diagnostics)}`);
		}
	}

	if (responses.length > 0) {
		lines.push("");
		if (responses.length < 2) {
			lines.push(
				"*Only one panel model produced a response. Skipping multi-model synthesis; see the raw response below.*",
			);
		} else if (details.analysis) {
			lines.push(formatAnalysis(details.analysis));
		} else {
			const suffix = details.judge_diagnostics?.truncated
				? " (judge stopped at output-token limit)"
				: "";
			lines.push(`*Judge analysis unavailable${suffix}. See raw panel responses below.*`);
		}

		lines.push("");
		lines.push("## Panel Responses");
		for (const r of responses) {
			const banner = r.diagnostics?.truncated ? " [INCOMPLETE — output-token limit]" : "";
			lines.push("");
			lines.push(`### ${r.model}${banner}`);
			const meta = formatResponseMeta(r);
			if (meta) lines.push(meta);
			lines.push(r.content);
		}
	}

	return lines.join("\n");
}

/**
 * Thin compatibility delegate for existing callers that pass loose panel results.
 * Wave 2 rewires callers onto `formatReport(result.details)`.
 */
export function formatResult(
	analysis: FusionAnalysis | undefined,
	responses: PanelResult[],
	failed: PanelResult[],
	details: FusionDetails,
): string {
	const merged: FusionDetails = {
		...details,
		analysis: details.analysis ?? analysis,
		responses: details.responses?.length
			? details.responses
			: responses.map((r) => ({
					model: r.model,
					content: r.content,
					...(r.tools ? { tools: r.tools } : {}),
					...(r.diagnostics ? { diagnostics: r.diagnostics } : {}),
				})),
	};
	if (details.failed_models === undefined && failed.length > 0) {
		merged.failed_models = failed.map((f) => ({
			model: f.model,
			error: f.error ?? "unknown error",
			...(f.tools ? { tools: f.tools } : {}),
			...(f.diagnostics ? { diagnostics: f.diagnostics } : {}),
		}));
	}
	return formatReport(merged);
}

export function modeLabel(mode: FusionMode): string {
	if (mode === "forced") return "Fusion forced";
	if (mode === "off") return "Fusion off";
	return "Fusion available";
}

/** Panel/judge/reasoning/tools detail is only worth footer space while every prompt runs through the panel. */
export function showsFooterDetail(mode: FusionMode, display: FooterDisplay): boolean {
	return display === "full" && mode === "forced";
}

/** Single keyed-footer renderer shared by `updateStatus` and `/fusion on` notifications. */
export function formatFooterStatus(
	state: Pick<
		ResolvedDisplayState,
		| "selectedIds"
		| "judgeId"
		| "mode"
		| "footerDisplay"
		| "profileName"
		| "panelReasoning"
		| "judgeReasoning"
		| "panelTools"
		| "maxToolCalls"
	>,
): string | undefined {
	if (state.footerDisplay === "off") return undefined;
	if (state.mode === "off") return "Fusion off";
	if (state.selectedIds.size === 0) return undefined;
	const panel = Array.from(state.selectedIds);
	if (!showsFooterDetail(state.mode, state.footerDisplay)) {
		return `${modeLabel(state.mode)} • ${panel.length} panel`;
	}
	const parts = [modeLabel(state.mode)];
	if (state.profileName) parts.push(`named panel ${state.profileName}`);
	parts.push(`${panel.length} panel`);
	if (state.panelReasoning) parts.push(`panel reasoning ${state.panelReasoning}`);
	if (state.judgeReasoning) parts.push(`judge reasoning ${state.judgeReasoning}`);
	parts.push(`judge ${state.judgeId ?? panel[0]}`);
	if (state.panelTools && state.panelTools !== "none") {
		parts.push(
			`tools: ${selectionLabel(state.panelTools)}·${clampMaxToolCalls(state.maxToolCalls)}${isMutatingSelection(state.panelTools) ? " ⚠" : ""}`,
		);
	}
	return parts.join(" • ");
}

function formatToolsStatusLine(state: Pick<ResolvedDisplayState, "panelTools" | "maxToolCalls">): string {
	const selection = state.panelTools;
	if (!selection || selection === "none") return "Tools: off";
	const calls = clampMaxToolCalls(state.maxToolCalls);
	return `Tools: ${selectionLabel(selection)} (max ${calls}${isMutatingSelection(selection) ? ", panel serialized" : ""})`;
}

/** Multiline body for `/fusion-status`. */
export function formatStatusSummary(state: ResolvedDisplayState): string {
	if (state.selectedIds.size === 0) {
		return state.mode === "off"
			? "Fusion is off."
			: "Fusion is not set up. Run /fusion-setup or add a fusion.json.";
	}
	const panel = Array.from(state.selectedIds);
	const lines: string[] = [];
	lines.push(`Mode: ${state.mode}`);
	if (state.profileName) lines.push(`Named panel: ${state.profileName}`);
	lines.push(`Panel: ${panel.join(", ")}${state.fromConfig ? "  (from fusion.json)" : ""}`);
	lines.push(`Judge: ${state.judgeId ?? panel[0]}`);
	lines.push(`Panel reasoning: ${state.panelReasoning ?? "off"}`);
	lines.push(`Judge reasoning: ${state.judgeReasoning ?? "off"}`);
	lines.push(formatToolsStatusLine(state));
	lines.push(`Fusion status: ${state.footerDisplay}`);
	lines.push("");
	lines.push(
		"Use /fusion to toggle available/forced, /fusion off to disable, /fusion <prompt> to force once. Change panel tools with /fusion-setup.",
	);
	return lines.join("\n");
}

/** Confirmation toast for `/fusion-setup`. */
export function formatSetupNotification(state: FusionSetupState, warnings: string[]): string {
	const panelNames = Array.from(state.selectedIds).join(", ");
	const lines: string[] = [
		`Panel: ${panelNames}`,
		`Judge: ${state.judgeId ?? "auto (first panel model)"}`,
	];
	if (state.profileName) lines.push(`Named panel: ${state.profileName}`);
	lines.push(`Panel reasoning: ${state.panelReasoning ?? "off"}`);
	lines.push(`Judge reasoning: ${state.judgeReasoning ?? "off"}`);
	if (state.panelTools && state.panelTools !== "none") {
		lines.push(`Tools: ${selectionLabel(state.panelTools)} (max ${clampMaxToolCalls(state.maxToolCalls)})`);
	}
	if (warnings.length) lines.push(`Warnings: ${warnings.join("; ")}`);
	return lines.join("\n");
}

/** Tool-visible payload: analysis + short excerpts. Full panel/judge text stays on `details`. */
export function compactFusionToolText(details: FusionDetails): string {
	const passThroughSingle = details.responses.length === 1 && !details.analysis;
	return JSON.stringify(
		{
			status: details.status,
			analysis: details.analysis,
			excerpts: details.responses.map((r) => ({
				model: r.model,
				excerpt: passThroughSingle
					? r.content
					: truncateToBytes(r.content, TOOL_RESULT_EXCERPT_BYTES, "…"),
				...(r.tools ? { tools: r.tools } : {}),
				...(r.diagnostics ? { diagnostics: r.diagnostics } : {}),
			})),
			...(details.failed_models ? { failed_models: details.failed_models } : {}),
			panel_models: details.panel_models,
			judge_model: details.judge_model,
			...(details.judge_diagnostics ? { judge_diagnostics: details.judge_diagnostics } : {}),
			...(details.panel_profile ? { panel_profile: details.panel_profile } : {}),
			...(details.warnings ? { warnings: details.warnings } : {}),
			...(details.error ? { error: details.error } : {}),
			...(details.failure_reason ? { failure_reason: details.failure_reason } : {}),
		},
		null,
		2,
	);
}
