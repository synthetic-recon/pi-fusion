/**
 * Tests for pi-fusion formatting.
 */

import {
	compactFusionToolText,
	formatAnalysis,
	formatFooterStatus,
	formatReport,
	formatResult,
	formatSetupNotification,
	formatStatusSummary,
	modeLabel,
	showsFooterDetail,
} from "../format.ts";
import type {
	FusionAnalysis,
	FusionDetails,
	FusionSetupState,
	ResolvedDisplayState,
} from "../types.ts";
import { eq, test } from "./_harness.ts";

const analysis: FusionAnalysis = {
	consensus: ["agreed"],
	contradictions: [{ topic: "t", stances: [{ model: "a/m", stance: "yes" }] }],
	partial_coverage: [{ models: ["a/m"], point: "p" }],
	unique_insights: [{ model: "a/m", insight: "i" }],
	blind_spots: ["missing"],
};

const usage = (input: number, output: number, reasoning?: number) => ({
	input,
	output,
	...(reasoning !== undefined ? { reasoning } : {}),
	cache_read: 0,
	cache_write: 0,
	total: input + output + (reasoning ?? 0),
});

function displayState(overrides: Partial<ResolvedDisplayState> = {}): ResolvedDisplayState {
	return {
		mode: "forced",
		selectedIds: new Set(["a/m1", "a/m2"]),
		judgeId: "a/j",
		maxToolCalls: 16,
		toolsConsented: false,
		footerDisplay: "full",
		fromConfig: false,
		hasSessionSnapshot: true,
		...overrides,
	};
}

function setupState(overrides: Partial<FusionSetupState> = {}): FusionSetupState {
	return {
		selectedIds: new Set(["a/m1", "a/m2"]),
		judgeId: "a/j",
		...overrides,
	};
}

function assertIncludes(text: string, expected: string, label: string) {
	if (!text.includes(expected)) {
		throw new Error(`${label}: expected to include ${JSON.stringify(expected)} in:\n${text}`);
	}
}

function assertExcludes(text: string, unexpected: string, label: string) {
	if (text.includes(unexpected)) {
		throw new Error(`${label}: expected NOT to include ${JSON.stringify(unexpected)} in:\n${text}`);
	}
}

test("formatAnalysis includes all sections", () => {
	const text = formatAnalysis(analysis);
	for (const header of ["Consensus", "Contradictions", "Partial Coverage", "Unique Insights", "Blind Spots"]) {
		assertIncludes(text, header, "analysis sections");
	}
});

test("formatAnalysis omits empty sections", () => {
	const text = formatAnalysis({
		consensus: [],
		contradictions: [],
		partial_coverage: [],
		unique_insights: [],
		blind_spots: ["only blind spot"],
	});
	eq(text, "## Blind Spots\n- only blind spot", "only non-empty section renders");
});

test("formatReport renders success with full diagnostics, tools, warnings, profile, and reasoning", () => {
	const details: FusionDetails = {
		status: "ok",
		analysis,
		responses: [
			{
				model: "a/m1",
				content: "first answer",
				tools: {
					turns: 2,
					tool_calls: [
						{ name: "read", ok: true },
						{ name: "grep", ok: true },
					],
					capped: false,
				},
				diagnostics: {
					stop_reason: "length",
					truncated: true,
					usage: usage(100, 20, 5),
				},
			},
			{
				model: "a/m2",
				content: "second answer",
				diagnostics: {
					stop_reason: "stop",
					truncated: false,
					usage: usage(50, 10),
				},
			},
		],
		panel_models: ["a/m1", "a/m2"],
		judge_model: "a/j",
		panel_profile: "quality",
		panel_reasoning: { requested: "high", effective: { "a/m1": "high", "a/m2": null } },
		judge_reasoning: { requested: "xhigh", effective: "medium" },
		panel_tools: { mode: "readonly", max_tool_calls: 16, serialized: true },
		warnings: ["careful warning"],
	};

	const text = formatReport(details);
	assertIncludes(text, "# Fusion Analysis (2 panel models)", "header");
	assertIncludes(text, "*Panel: a/m1, a/m2 | Judge: a/j*", "metadata");
	assertIncludes(text, "Named panel: quality", "profile");
	assertIncludes(text, "Panel reasoning: high (a/m1=high, a/m2=off)", "panel reasoning");
	assertIncludes(text, "Judge reasoning: xhigh (medium)", "judge reasoning");
	assertIncludes(text, "Tools: readonly (max 16, serialized)", "tools metadata");
	assertIncludes(text, "**Warnings:**", "warnings heading");
	assertIncludes(text, "- careful warning", "warnings bullet");
	assertIncludes(text, "## Consensus", "judge analysis");
	assertIncludes(text, "## Panel Responses", "responses heading");
	assertIncludes(text, "### a/m1 [INCOMPLETE — output-token limit]", "truncated banner");
	assertIncludes(text, "*stop: length | tokens: in 100, out 20, reasoning 5 | tools: 2 turns, 2 tool calls*", "m1 meta");
	assertIncludes(text, "first answer", "m1 content");
	assertIncludes(text, "### a/m2", "second heading");
	assertExcludes(text, "### a/m2 [INCOMPLETE", "non-truncated model has no banner");
	assertIncludes(text, "*stop: stop | tokens: in 50, out 10*", "m2 meta");
	assertIncludes(text, "second answer", "m2 content");
});

test("formatReport renders partial failures with failed-model tools and diagnostics", () => {
	const details: FusionDetails = {
		status: "ok",
		responses: [
			{ model: "a/m1", content: "one" },
			{ model: "a/m2", content: "two" },
		],
		failed_models: [
			{
				model: "a/bad",
				error: "empty response",
				tools: {
					turns: 3,
					tool_calls: [
						{ name: "read", ok: true },
						{ name: "bash", ok: false },
					],
					capped: true,
				},
				diagnostics: {
					stop_reason: "length",
					truncated: true,
					usage: usage(10, 0, 2),
				},
			},
			{ model: "a/quiet", error: "rate limited" },
		],
		panel_models: ["a/m1", "a/m2", "a/bad", "a/quiet"],
		judge_model: "a/j",
		analysis,
	};

	const text = formatReport(details);
	assertIncludes(text, "**Failed models:**", "failed heading");
	assertIncludes(text, "- a/bad — empty response", "failed model + error");
	assertIncludes(text, "  - tools: 3 turns, 2 tool calls, capped", "failed tools summary");
	assertIncludes(
		text,
		"  - diagnostics: stop: length | truncated: yes | tokens: in 10, out 0, reasoning 2",
		"failed diagnostics",
	);
	assertIncludes(text, "- a/quiet — rate limited", "second failed model");
	assertExcludes(text, "### a/bad", "failed model is not a panel response");
});

test("formatReport skips synthesis for a single response", () => {
	const details: FusionDetails = {
		status: "ok",
		responses: [{ model: "a/only", content: "solo answer" }],
		panel_models: ["a/only"],
		judge_model: "a/j",
	};
	const text = formatReport(details);
	assertIncludes(text, "# Fusion Analysis (1 panel model)", "singular header");
	assertIncludes(
		text,
		"*Only one panel model produced a response. Skipping multi-model synthesis; see the raw response below.*",
		"single response skip",
	);
	assertIncludes(text, "### a/only", "single heading");
	assertIncludes(text, "solo answer", "single content");
});

test("formatReport distinguishes judge truncation from unavailable analysis", () => {
	const base: FusionDetails = {
		status: "ok",
		responses: [
			{ model: "a/m1", content: "one" },
			{ model: "a/m2", content: "two" },
		],
		panel_models: ["a/m1", "a/m2"],
		judge_model: "a/j",
	};
	const truncated = formatReport({
		...base,
		judge_diagnostics: { stop_reason: "length", truncated: true, usage: usage(10, 10) },
	});
	assertIncludes(
		truncated,
		"*Judge analysis unavailable (judge stopped at output-token limit). See raw panel responses below.*",
		"truncated judge",
	);
	const unavailable = formatReport({
		...base,
		judge_diagnostics: { stop_reason: "stop", truncated: false, usage: usage(10, 10) },
	});
	assertIncludes(
		unavailable,
		"*Judge analysis unavailable. See raw panel responses below.*",
		"unavailable judge",
	);
});

test("formatReport renders a total failure with every failed model and diagnostics", () => {
	const details: FusionDetails = {
		status: "error",
		responses: [],
		failed_models: [
			{
				model: "a/m1",
				error: "boom",
				diagnostics: { stop_reason: "error", truncated: false, usage: usage(5, 1) },
			},
			{ model: "a/m2", error: "empty response" },
		],
		panel_models: ["a/m1", "a/m2"],
		judge_model: "a/j",
		error: "all panel models failed",
		failure_reason: "all_panels_failed",
		warnings: ["something warned"],
	};
	const text = formatReport(details);
	assertIncludes(text, "# Fusion Report (failed)", "failed header");
	assertExcludes(text, "# Fusion Analysis", "not an analysis header");
	assertIncludes(text, "**Error:** all panel models failed", "error line");
	assertIncludes(text, "**Failure reason:** all_panels_failed", "failure reason");
	assertIncludes(text, "*Panel: a/m1, a/m2 | Judge: a/j*", "metadata");
	assertIncludes(text, "**Warnings:**", "warnings");
	assertIncludes(text, "**Failed models:**", "failed list");
	assertIncludes(text, "- a/m1 — boom", "failed model 1");
	assertIncludes(text, "- diagnostics: stop: error | truncated: no | tokens: in 5, out 1", "failed diagnostics");
	assertIncludes(text, "- a/m2 — empty response", "failed model 2");
	assertExcludes(text, "## Panel Responses", "no raw responses section");
});

test("formatReport defaults the error line when details.error is missing", () => {
	const text = formatReport({ status: "error", responses: [] });
	assertIncludes(text, "# Fusion Report (failed)", "failed header");
	assertIncludes(text, "**Error:** Fusion failed.", "default error");
});

test("formatResult delegates to formatReport and preserves passed fields", () => {
	const details: FusionDetails = {
		status: "ok",
		responses: [{ model: "a/m", content: "hello" }],
		failed_models: [],
		panel_models: ["a/m"],
		judge_model: "a/j",
	};
	const result = formatResult(
		undefined,
		[{ model: "a/m", provider: "a", id: "m", content: "hello" }],
		[{ model: "a/bad", provider: "a", id: "bad", content: "", error: "nope" }],
		details,
	);
	assertIncludes(result, "a/m", "panel model");
	assertIncludes(result, "a/j", "judge model");
	assertIncludes(result, "hello", "response content");
});

test("modeLabel and showsFooterDetail are canonical", () => {
	eq(modeLabel("forced"), "Fusion forced", "forced label");
	eq(modeLabel("available"), "Fusion available", "available label");
	eq(modeLabel("off"), "Fusion off", "off label");
	eq(showsFooterDetail("forced", "full"), true, "forced + full shows detail");
	eq(showsFooterDetail("forced", "compact"), false, "compact hides detail");
	eq(showsFooterDetail("available", "full"), false, "available hides detail");
	eq(showsFooterDetail("off", "full"), false, "off hides detail");
});

test("formatFooterStatus handles off display, off mode, and empty panels", () => {
	const panel = new Set(["a/m1", "a/m2"]);
	eq(
		formatFooterStatus(displayState({ selectedIds: panel, footerDisplay: "off" })),
		undefined,
		"off display hides footer",
	);
	eq(
		formatFooterStatus(displayState({ selectedIds: panel, mode: "off" })),
		"Fusion off",
		"off mode reports disabled",
	);
	eq(
		formatFooterStatus(displayState({ selectedIds: new Set(), mode: "available" })),
		undefined,
		"empty panel in available mode hides text",
	);
	eq(
		formatFooterStatus(displayState({ selectedIds: new Set(), mode: "forced" })),
		undefined,
		"empty panel in forced mode hides text",
	);
});

test("formatFooterStatus stays terse unless Fusion is forced with full display", () => {
	const panel = new Set(["a/m1", "a/m2"]);
	eq(
		formatFooterStatus(displayState({ selectedIds: panel, mode: "available", footerDisplay: "full" })),
		"Fusion available • 2 panel",
		"available mode hides detail even at full display",
	);
	eq(
		formatFooterStatus(displayState({ selectedIds: panel, mode: "forced", footerDisplay: "compact" })),
		"Fusion forced • 2 panel",
		"compact hides detail while forced",
	);
	eq(
		formatFooterStatus(displayState({ selectedIds: panel, mode: "forced", footerDisplay: "full" })),
		"Fusion forced • 2 panel • judge a/j",
		"forced full shows judge",
	);
});

test("formatFooterStatus full forced includes profile, reasoning, and non-mutating tools", () => {
	const text = formatFooterStatus(
		displayState({
			profileName: "quality",
			panelReasoning: "high",
			judgeReasoning: "xhigh",
			panelTools: "readonly",
			maxToolCalls: 16,
		}),
	);
	eq(
		text,
		"Fusion forced • named panel quality • 2 panel • panel reasoning high • judge reasoning xhigh • judge a/j • tools: readonly·16",
		"canonical full forced footer",
	);
});

test("formatFooterStatus marks mutating tools, clamps calls, and falls back to the first panel model", () => {
	const text = formatFooterStatus(
		displayState({
			selectedIds: new Set(["first/model"]),
			judgeId: undefined,
			panelTools: "all",
			maxToolCalls: 999,
		}),
	);
	eq(
		text,
		"Fusion forced • 1 panel • judge first/model • tools: all·100 ⚠",
		"mutating warning marker, clamp, and auto judge",
	);
	const explicit = formatFooterStatus(
		displayState({
			panelTools: ["read", "bash"],
			maxToolCalls: 5,
		}),
	);
	eq(
		explicit,
		"Fusion forced • 2 panel • judge a/j • tools: read,bash·5 ⚠",
		"explicit tool list warning marker",
	);
	const none = formatFooterStatus(displayState({ panelTools: "none" }));
	eq(none, "Fusion forced • 2 panel • judge a/j", "none tools adds no suffix");
});

test("formatStatusSummary renders configured state and flags config fallback", () => {
	const text = formatStatusSummary(
		displayState({
			profileName: "quality",
			panelReasoning: "high",
			judgeReasoning: "xhigh",
			panelTools: "readonly",
			fromConfig: true,
		}),
	);
	assertIncludes(text, "Mode: forced", "mode");
	assertIncludes(text, "Named panel: quality", "named panel");
	assertIncludes(text, "Panel: a/m1, a/m2  (from fusion.json)", "from-config tag");
	assertIncludes(text, "Judge: a/j", "judge");
	assertIncludes(text, "Panel reasoning: high", "panel reasoning");
	assertIncludes(text, "Judge reasoning: xhigh", "judge reasoning");
	assertIncludes(text, "Tools: readonly (max 16)", "tools line");
	assertIncludes(text, "Fusion status: full", "fusion status line");
	assertIncludes(text, "Use /fusion to toggle available/forced", "usage hint");
});

test("formatStatusSummary falls back to defaults and handles off/unconfigured state", () => {
	const text = formatStatusSummary(
		displayState({
			selectedIds: new Set(["a/m1"]),
			judgeId: undefined,
			panelTools: "all",
			maxToolCalls: 5,
			footerDisplay: "compact",
		}),
	);
	assertIncludes(text, "Judge: a/m1", "auto judge fallback");
	assertIncludes(text, "Panel reasoning: off", "missing panel reasoning");
	assertIncludes(text, "Judge reasoning: off", "missing judge reasoning");
	assertIncludes(text, "Tools: all (max 5, panel serialized)", "serialized tools line");
	assertIncludes(text, "Fusion status: compact", "footer display");
	assertExcludes(text, "Named panel:", "no named panel when unset");

	eq(
		formatStatusSummary(displayState({ selectedIds: new Set(), mode: "off" })),
		"Fusion is off.",
		"off mode summary",
	);
	eq(
		formatStatusSummary(displayState({ selectedIds: new Set(), mode: "available" })),
		"Fusion is not set up. Run /fusion-setup or add a fusion.json.",
		"unconfigured summary",
	);
	const toolsOff = formatStatusSummary(displayState({ panelTools: "none" }));
	assertIncludes(toolsOff, "Tools: off", "tools disabled line");
});

test("formatSetupNotification renders explicit judge, profile, reasoning, tools, and warnings", () => {
	const text = formatSetupNotification(
		setupState({
			profileName: "quality",
			panelReasoning: "high",
			panelTools: "all",
			maxToolCalls: 8,
			toolsConsented: true,
		}),
		["warn one", "warn two"],
	);
	eq(
		text,
		[
			"Panel: a/m1, a/m2",
			"Judge: a/j",
			"Named panel: quality",
			"Panel reasoning: high",
			"Judge reasoning: off",
			"Tools: all (max 8)",
			"Warnings: warn one; warn two",
		].join("\n"),
		"setup confirmation toast",
	);
});

test("formatSetupNotification fixes unset judge to auto instead of undefined", () => {
	const text = formatSetupNotification(
		setupState({ judgeId: undefined, panelTools: "none" }),
		[],
	);
	eq(
		text,
		["Panel: a/m1, a/m2", "Judge: auto (first panel model)", "Panel reasoning: off", "Judge reasoning: off"].join("\n"),
		"unset judge is auto",
	);
	assertExcludes(text, "undefined", "no literal undefined");
	assertExcludes(text, "Tools:", "tools line omitted when none");
});

test("compactFusionToolText returns analysis, excerpts, diagnostics, and judge diagnostics", () => {
	const long = "PANEL-FULL-".repeat(80);
	const text = compactFusionToolText({
		status: "ok",
		analysis,
		responses: [
			{
				model: "a/m1",
				content: long,
				tools: { turns: 2, tool_calls: [{ name: "read", ok: true }], capped: false },
				diagnostics: { stop_reason: "length", truncated: true, usage: usage(100, 20, 5) },
			},
			{ model: "a/m2", content: "short answer" },
		],
		failed_models: [{ model: "a/bad", error: "boom" }],
		panel_models: ["a/m1", "a/m2"],
		judge_model: "a/j",
		judge_diagnostics: { stop_reason: "length", truncated: true, usage: usage(10, 20) },
		panel_profile: "quality",
		warnings: ["warn"],
	});
	if (text.includes(long)) throw new Error("tool result must not include full panel answer");
	const parsed = JSON.parse(text);
	eq(parsed.status, "ok", "status");
	eq(parsed.analysis, analysis, "analysis");
	eq(parsed.panel_profile, "quality", "profile");
	eq(parsed.warnings, ["warn"], "warnings");
	eq(parsed.panel_models, ["a/m1", "a/m2"], "panel models");
	eq(parsed.judge_model, "a/j", "judge model");
	eq(parsed.judge_diagnostics.truncated, true, "judge diagnostics");
	eq(parsed.judge_diagnostics.usage.output, 20, "judge usage");
	eq(parsed.failed_models[0].model, "a/bad", "failed models included");
	eq(parsed.excerpts[0].model, "a/m1", "first excerpt model");
	if (!parsed.excerpts[0].excerpt.endsWith("…")) throw new Error("expected truncated excerpt");
	eq(parsed.excerpts[0].tools.turns, 2, "tools included");
	eq(parsed.excerpts[0].diagnostics.truncated, true, "diagnostics included");
	eq(parsed.excerpts[1].excerpt, "short answer", "short response kept whole");
});

test("compactFusionToolText passes through a lone unjudged panel response", () => {
	const long = "PANEL-FULL-".repeat(80);
	const text = compactFusionToolText({
		status: "ok",
		responses: [{ model: "a/m", content: long }],
		panel_models: ["a/m"],
		judge_model: "a/j",
	});
	const parsed = JSON.parse(text);
	eq(parsed.excerpts.length, 1, "one excerpt");
	eq(parsed.excerpts[0].excerpt, long, "lone unjudged response returned in full");
});

test("compactFusionToolText includes error, failure_reason, and failed diagnostics", () => {
	const text = compactFusionToolText({
		status: "error",
		responses: [],
		failed_models: [
			{
				model: "a/m",
				error: "boom",
				diagnostics: { stop_reason: "error", truncated: false, usage: usage(5, 1) },
			},
		],
		panel_models: ["a/m"],
		judge_model: "a/j",
		error: "all panel models failed",
		failure_reason: "all_panels_failed",
	});
	const parsed = JSON.parse(text);
	eq(parsed.status, "error", "status");
	eq(parsed.error, "all panel models failed", "error");
	eq(parsed.failure_reason, "all_panels_failed", "failure reason");
	eq(parsed.excerpts, [], "no excerpts");
	eq(parsed.failed_models[0].diagnostics.usage.input, 5, "failed diagnostics preserved");
});
