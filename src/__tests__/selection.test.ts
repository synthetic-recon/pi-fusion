/**
 * Tests for the single Selection & Session State module.
 */

import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PANEL_MODELS_HARD_LIMIT } from "../config.ts";
import {
	buildSessionOptions,
	buildSetupInitialState,
	modelDisplay,
	normalizeFooterDisplay,
	normalizeMode,
	PanelSelectionError,
	persistSessionState,
	resolveDisplayState,
	resolveFusionPlan,
	resolveFusionProfiles,
	restoreSessionState,
	selectDiversePanel,
} from "../selection.ts";
import type { Api, Model } from "../types.ts";
import { eq, fakeModel, test, withEmptyAgentDir } from "./_harness.ts";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function fakeRegistry(
	models: Model<Api>[],
	options: {
		available?: Model<Api>[];
		authed?: (model: Model<Api>) => boolean;
		onGetAvailable?: () => void;
	} = {},
): ModelRegistry {
	const available = options.available ?? models;
	const authed = options.authed ?? (() => true);
	return {
		find(provider: string, id: string) {
			return models.find((model) => model.provider === provider && model.id === id);
		},
		getAll() {
			return models;
		},
		getAvailable() {
			options.onGetAvailable?.();
			return available;
		},
		hasConfiguredAuth(model: Model<Api>) {
			return authed(model);
		},
	} as unknown as ModelRegistry;
}

function fusionEntry(data: Record<string, unknown>) {
	return { type: "custom", customType: "fusion-state", data };
}

function sessionContext(
	branch: unknown[] = [],
	options: { cwd?: string; trusted?: boolean; model?: Model<Api> } = {},
): ExtensionContext {
	return {
		cwd: options.cwd ?? "/tmp/pi-fusion-selection-test",
		isProjectTrusted: () => options.trusted ?? true,
		sessionManager: { getBranch: () => branch },
		...(options.model ? { model: options.model } : {}),
	} as unknown as ExtensionContext;
}

function expectOk(result: Awaited<ReturnType<typeof resolveFusionPlan>>) {
	if (!result.ok) throw new Error(`expected ok plan, got: ${result.error}`);
	return result;
}

// ---------------------------------------------------------------------------
// Model primitives
// ---------------------------------------------------------------------------

test("modelDisplay formats provider/id", () => {
	const display = modelDisplay(fakeModel("anthropic", "claude-sonnet-4-5"));
	eq(display, "anthropic/claude-sonnet-4-5", "provider/id display");
});

test("selectDiversePanel picks one per provider by default", () => {
	const models = [
		fakeModel("anthropic", "claude-sonnet-4-5"),
		fakeModel("anthropic", "claude-opus-4-5"),
		fakeModel("openai", "gpt-4.1"),
		fakeModel("google", "gemini-2.5-pro"),
	];
	const panel = selectDiversePanel(models, 3);
	eq(panel.length, 3, "panel size");
	eq(new Set(panel.map((m) => m.provider)).size, 3, "three distinct providers");
});

test("selectDiversePanel excludes non-text models", () => {
	const textModel = fakeModel("anthropic", "claude-sonnet-4-5");
	const imageOnly = { ...fakeModel("openai", "dall-e"), input: ["image"] as ("text" | "image")[] };
	const panel = selectDiversePanel([textModel, imageOnly], 2);
	eq(panel.length, 1, "only text models selected");
	eq(panel[0].id, "claude-sonnet-4-5", "text model selected");
});

test("PanelSelectionError carries profileName and warnings", () => {
	const error = new PanelSelectionError("quality", ["warn"], "boom");
	eq(error.name, "PanelSelectionError", "error name");
	eq(error.profileName, "quality", "profile name retained");
	eq(error.warnings, ["warn"], "warnings retained");
	eq(error.message, "boom", "message retained");
});

// ---------------------------------------------------------------------------
// resolveFusionPlan precedence & judge fallback
// ---------------------------------------------------------------------------

test("session panel preserves explicit 4-model selection despite auto default of 3", async () => {
	const models = [
		fakeModel("p1", "m1"),
		fakeModel("p2", "m2"),
		fakeModel("p3", "m3"),
		fakeModel("p4", "m4"),
	];
	const result = expectOk(
		await resolveFusionPlan(
			{},
			fakeRegistry(models),
			undefined,
			{
				analysis_models: ["p1/m1", "p2/m2", "p3/m3", "p4/m4"],
				model: "p4/m4",
			},
		),
	);
	eq(result.resolution.panel.length, 4, "all four session models retained");
	eq(result.resolution.source, "session", "session source selected");
	eq(modelDisplay(result.resolution.judge), "p4/m4", "session judge selected");
});

test("session panels are capped by the hard limit, not a hardcoded number", async () => {
	const models = Array.from({ length: 10 }, (_, index) => fakeModel(`p${index}`, `m${index}`));
	const identifiers = models.map(modelDisplay);
	const result = expectOk(
		await resolveFusionPlan({}, fakeRegistry(models), undefined, { analysis_models: identifiers }),
	);
	eq(result.resolution.panel.length, MAX_PANEL_MODELS_HARD_LIMIT, "hard session limit applied");
});

test("auto panel defaults to three models and uses the current model as judge fallback", async () => {
	const models = [
		fakeModel("p1", "m1"),
		fakeModel("p2", "m2"),
		fakeModel("p3", "m3"),
		fakeModel("p4", "m4"),
	];
	const current = fakeModel("current", "model");
	const result = expectOk(await resolveFusionPlan({}, fakeRegistry([...models, current]), current, {}));
	eq(result.resolution.panel.length, 3, "auto panel default size");
	eq(result.resolution.source, "auto", "auto source");
	eq(modelDisplay(result.resolution.judge), "current/model", "current model judge fallback");
});

test("partially authed named default remains the selected candidate", async () => {
	const models = [fakeModel("named", "ready"), fakeModel("named", "locked"), fakeModel("legacy", "fallback")];
	const registry = fakeRegistry(models, {
		authed: (model) => model.id !== "locked",
		available: models.filter((model) => model.id !== "locked"),
	});
	const result = expectOk(
		await resolveFusionPlan(
			{
				defaultPanel: "quality",
				panels: {
					quality: {
						models: ["named/ready", "named/locked"],
						judge: "named/ready",
					},
				},
				panel: ["legacy/fallback"],
			},
			registry,
			undefined,
			{},
		),
	);
	eq(result.resolution.panel.map(modelDisplay), ["named/ready"], "partial named panel retained");
	eq(result.resolution.source, "default", "default source retained");
	eq(result.resolution.profileName, "quality", "profile name retained");
});

test("zero-auth named default retries legacy before auto and never leaks its judge", async () => {
	const models = [
		fakeModel("named", "locked"),
		fakeModel("legacy", "ready"),
		fakeModel("broken", "judge"),
		fakeModel("legacy", "judge"),
		fakeModel("auto", "other"),
	];
	let autoReads = 0;
	const registry = fakeRegistry(models, {
		authed: (model) => model.id !== "locked",
		available: models.filter((model) => model.id !== "locked"),
		onGetAvailable: () => {
			autoReads++;
		},
	});
	const result = expectOk(
		await resolveFusionPlan(
			{
				defaultPanel: "quality",
				panels: {
					quality: {
						models: ["named/locked"],
						judge: "broken/judge",
					},
				},
				panel: ["legacy/ready"],
				judge: "legacy/judge",
			},
			registry,
			undefined,
			{},
		),
	);
	eq(result.resolution.panel.map(modelDisplay), ["legacy/ready"], "legacy panel wins before auto");
	eq(result.resolution.source, "legacy", "legacy source reported");
	eq(modelDisplay(result.resolution.judge), "legacy/judge", "failed named judge does not leak");
	eq(autoReads, 0, "auto selection not consulted after legacy succeeds");
});

test("strict zero-auth explicit profile fails closed without reading auto models", async () => {
	const locked = fakeModel("named", "locked");
	let autoReads = 0;
	const registry = fakeRegistry([locked], {
		authed: () => false,
		onGetAvailable: () => {
			autoReads++;
		},
	});
	const result = await resolveFusionPlan(
		{
			panels: {
				quality: { models: ["named/locked"], judge: "named/judge" },
			},
		},
		registry,
		undefined,
		{ panel_profile: "quality" },
	);
	if (result.ok) throw new Error("expected strict failure");
	eq(result.profileName, "quality", "strict failure identifies profile");
	if (!result.error.includes('Named panel "quality" contained no authed models.')) {
		throw new Error(`unexpected strict error: ${result.error}`);
	}
	if (!result.warnings.some((warning) => warning.includes("Model not authed: named/locked"))) {
		throw new Error(`missing authed warning: ${JSON.stringify(result.warnings)}`);
	}
	eq(autoReads, 0, "strict failure never reaches auto selection");
});

test("session panel without a judge falls back to the configured judge", async () => {
	const models = [fakeModel("session", "panel"), fakeModel("config", "judge")];
	const result = expectOk(
		await resolveFusionPlan(
			{ judge: "config/judge" },
			fakeRegistry(models),
			undefined,
			{ analysis_models: ["session/panel"] },
		),
	);
	eq(modelDisplay(result.resolution.judge), "config/judge", "configured judge fallback");
});

test("judge fallback walks config judge -> current model -> panel[0] for a cleared session judge", async () => {
	const panel = fakeModel("session", "panel");
	const configJudge = fakeModel("config", "judge");
	const current = fakeModel("current", "model");
	const branch = [fusionEntry({ selectedIds: ["session/panel"], mode: "available" })];
	const ctx = sessionContext(branch);
	const options = buildSessionOptions(ctx);
	eq(options.analysis_models, ["session/panel"], "session analysis models preserved");
	eq(options.model, undefined, "cleared judge stays undefined");
	eq("model" in options, true, "model key is explicitly present as undefined");

	const withConfigJudge = expectOk(
		await resolveFusionPlan({ judge: "config/judge" }, fakeRegistry([panel, configJudge, current]), current, options),
	);
	eq(modelDisplay(withConfigJudge.resolution.judge), "config/judge", "config judge comes first");

	const withCurrent = expectOk(
		await resolveFusionPlan({}, fakeRegistry([panel, configJudge, current]), current, options),
	);
	eq(modelDisplay(withCurrent.resolution.judge), "current/model", "current model comes second");

	const withPanel = expectOk(
		await resolveFusionPlan({}, fakeRegistry([panel, configJudge, current]), undefined, options),
	);
	eq(modelDisplay(withPanel.resolution.judge), "session/panel", "panel[0] comes last");
});

test("explicit profile fails closed and does not inherit session reasoning overrides", async () => {
	const models = [fakeModel("named", "a"), fakeModel("named", "judge")];
	const rawConfig = {
		panelReasoning: "medium" as const,
		judgeReasoning: "medium" as const,
		panels: {
			quality: {
				models: ["named/a"],
				judge: "named/judge",
				panelReasoning: "high" as const,
				judgeReasoning: "low" as const,
			},
			fast: {
				models: ["named/a"],
			},
		},
	};
	const quality = expectOk(
		await resolveFusionPlan(rawConfig, fakeRegistry(models), undefined, {
			panel_profile: "quality",
			panel_reasoning: "max",
			judge_reasoning: "max",
			max_tool_calls: 5,
		}),
	);
	eq(quality.resolution.source, "explicit", "explicit source");
	eq(quality.resolution.profileName, "quality", "explicit profile name");
	eq(quality.config.panelReasoning, "high", "named panel reasoning wins over session override");
	eq(quality.config.judgeReasoning, "low", "named judge reasoning wins over session override");
	eq(quality.config.maxToolCalls, 5, "shared runtime override still applies");

	const fast = expectOk(
		await resolveFusionPlan(rawConfig, fakeRegistry(models), undefined, {
			panel_profile: "fast",
			panel_reasoning: "max",
			judge_reasoning: "max",
		}),
	);
	eq(fast.config.panelReasoning, "medium", "explicit profile inherits top-level reasoning, not session max");
	eq(fast.config.judgeReasoning, "medium", "explicit profile inherits top-level judge reasoning");

	const missing = await resolveFusionPlan(rawConfig, fakeRegistry(models), undefined, { panel_profile: "missing" });
	if (missing.ok) throw new Error("expected unknown explicit profile failure");
	eq(missing.profileName, "missing", "unknown explicit profile identifies request");
});

test("resolveFusionProfiles skips unauthed profiles cleanly", async () => {
	const models = [
		fakeModel("fast", "model"),
		fakeModel("fast", "judge"),
		fakeModel("locked", "model"),
		fakeModel("quality", "model"),
		fakeModel("quality", "judge"),
	];
	const registry = fakeRegistry(models, {
		authed: (model) => model.provider !== "locked",
		available: models.filter((model) => model.provider !== "locked"),
	});
	const profiles = await resolveFusionProfiles(
		{
			panels: {
				quality: {
					models: ["quality/model"],
					judge: "quality/judge",
					panelReasoning: "high",
					judgeReasoning: "max",
				},
				locked: {
					models: ["locked/model"],
					judge: "locked/judge",
				},
				fast: {
					models: ["fast/model"],
					judge: "fast/judge",
					panelReasoning: "low",
				},
			},
		},
		registry,
		undefined,
	);
	eq(Object.keys(profiles), ["fast", "quality"], "unauthed profile skipped, keys sorted");
	eq(profiles.fast.selectedIds, ["fast/model"], "fast panel snapshot");
	eq(profiles.fast.judgeId, "fast/judge", "fast judge snapshot");
	eq(profiles.fast.panelReasoning, "low", "fast reasoning snapshot");
	eq(profiles.quality.selectedIds, ["quality/model"], "quality panel snapshot");
	eq(profiles.quality.judgeReasoning, "max", "quality judge reasoning snapshot");
});

// ---------------------------------------------------------------------------
// Session state normalization, persistence & restoration
// ---------------------------------------------------------------------------

test("normalizeMode preserves explicit modes and legacy enabled booleans", () => {
	eq(normalizeMode(undefined), "available", "undefined defaults to available");
	eq(normalizeMode({ enabled: true }), "forced", "legacy enabled true is forced");
	eq(normalizeMode({ enabled: false }), "available", "legacy enabled false is available");
	eq(normalizeMode({ mode: "off", enabled: true }), "off", "explicit mode wins over enabled");
	eq(normalizeMode({ mode: "forced" }), "forced", "explicit forced mode");
});

test("normalizeFooterDisplay accepts known modes and falls back to full", () => {
	eq(normalizeFooterDisplay("full"), "full", "full accepted");
	eq(normalizeFooterDisplay("compact"), "compact", "compact accepted");
	eq(normalizeFooterDisplay("off"), "off", "off accepted");
	eq(normalizeFooterDisplay(undefined), "full", "undefined falls back");
	eq(normalizeFooterDisplay("bad"), "full", "invalid falls back");
});

test("persistSessionState round-trips through restoreSessionState", () => {
	let appendedType: string | undefined;
	let appendedData: Record<string, unknown> | undefined;
	const pi = {
		appendEntry(type: string, data: Record<string, unknown>) {
			appendedType = type;
			appendedData = data;
		},
	} as unknown as ExtensionAPI;

	persistSessionState(pi, {
		selectedIds: new Set(["p1/m1", "p2/m2"]),
		judgeId: "p3/judge",
		profileName: "quality",
		mode: "forced",
		panelTools: "none",
		panelToolsExplicit: true,
		maxToolCalls: 12,
		toolsConsented: true,
		footerDisplay: "compact",
		panelReasoning: "high",
		judgeReasoning: "low",
		panelReasoningExplicit: true,
		judgeReasoningExplicit: true,
	});

	eq(appendedType, "fusion-state", "custom entry type");
	if (!appendedData) throw new Error("expected appended data");
	eq(appendedData.selectedIds, ["p1/m1", "p2/m2"], "selected ids serialized");
	eq(appendedData.judgeId, "p3/judge", "judge id serialized");
	eq(appendedData.profileName, "quality", "profile name serialized");
	eq(appendedData.enabled, true, "enabled derived from forced mode");
	eq(appendedData.mode, "forced", "mode serialized");
	eq(appendedData.panelTools, "none", "panel tools serialized");
	eq(appendedData.panelToolsExplicit, true, "panelToolsExplicit serialized");
	eq(appendedData.maxToolCalls, 12, "max tool calls serialized");
	eq(appendedData.toolsConsented, true, "consent serialized");
	eq(appendedData.footerDisplay, "compact", "footer display serialized");
	eq(appendedData.panelReasoning, "high", "panel reasoning serialized");
	eq(appendedData.judgeReasoning, "low", "judge reasoning serialized");
	eq(appendedData.panelReasoningExplicit, true, "panelReasoningExplicit serialized");
	eq(appendedData.judgeReasoningExplicit, true, "judgeReasoningExplicit serialized");
	eq(typeof appendedData.timestamp, "number", "timestamp serialized");

	const restored = restoreSessionState(sessionContext([fusionEntry(appendedData)]));
	if (!restored) throw new Error("expected restored state");
	eq(Array.from(restored.selectedIds), ["p1/m1", "p2/m2"], "selected ids restored");
	eq(restored.judgeId, "p3/judge", "judge id restored");
	eq(restored.profileName, "quality", "profile name restored");
	eq(restored.mode, "forced", "mode restored");
	eq(restored.enabled, true, "enabled restored");
	eq(restored.panelTools, "none", "panel tools restored");
	eq(restored.panelToolsExplicit, true, "panelToolsExplicit restored");
	eq(restored.maxToolCalls, 12, "max tool calls restored");
	eq(restored.toolsConsented, true, "consent restored");
	eq(restored.footerDisplay, "compact", "footer display restored");
	eq(restored.panelReasoning, "high", "panel reasoning restored");
	eq(restored.judgeReasoning, "low", "judge reasoning restored");
	eq(restored.panelReasoningExplicit, true, "panelReasoningExplicit restored");
	eq(restored.judgeReasoningExplicit, true, "judgeReasoningExplicit restored");
});

test("profileName round-trips through persist, restore, display, and setup state", () => {
	let appendedData: Record<string, unknown> | undefined;
	const pi = {
		appendEntry(_type: string, data: Record<string, unknown>) {
			appendedData = data;
		},
	} as unknown as ExtensionAPI;

	persistSessionState(pi, {
		selectedIds: new Set(["p1/m1"]),
		judgeId: "p1/judge",
		profileName: "quality",
		mode: "available",
		panelReasoningExplicit: true,
		judgeReasoningExplicit: true,
	});
	if (!appendedData) throw new Error("expected appended data");
	const branch = [fusionEntry(appendedData)];

	const restored = restoreSessionState(sessionContext(branch));
	eq(restored?.profileName, "quality", "profile name restored");

	const display = resolveDisplayState(sessionContext(branch), {
		defaultPanel: "other",
		panels: { other: { models: ["cfg/a"], judge: "cfg/judge" } },
	});
	eq(display.profileName, "quality", "display preserves session profile name");

	const setup = buildSetupInitialState(
		sessionContext(branch),
		[{ display: "p1/m1" }],
		{ display: "p1/judge" },
		{},
		{ profileName: "other" },
	);
	eq(setup.profileName, "quality", "setup preserves session profile name");
});

test("session snapshot clearing reasoning overrides config reasoning in display, setup, and plan", async () => {
	const branch = [fusionEntry({ selectedIds: ["s/panel"], mode: "available" })];
	const ctx = sessionContext(branch);
	const rawConfig = {
		panel: ["cfg/a"],
		judge: "cfg/judge",
		panelReasoning: "high" as const,
		judgeReasoning: "medium" as const,
	};

	const display = resolveDisplayState(ctx, rawConfig);
	eq(display.panelReasoning, undefined, "display shows session clearing panel reasoning");
	eq(display.judgeReasoning, undefined, "display shows session clearing judge reasoning");

	const setup = buildSetupInitialState(
		ctx,
		[{ display: "s/panel" }],
		{ display: "cfg/judge" },
		rawConfig,
		{ profileName: "quality", panelReasoning: "high", judgeReasoning: "medium" },
	);
	eq(setup.panelReasoning, undefined, "setup does not resurrect config panel reasoning");
	eq(setup.judgeReasoning, undefined, "setup does not resurrect config judge reasoning");
	eq(setup.profileName, undefined, "setup clears profile name for a session snapshot");

	const options = buildSessionOptions(ctx);
	eq(options.panel_reasoning_explicit, true, "session panel reasoning marked explicit");
	eq(options.judge_reasoning_explicit, true, "session judge reasoning marked explicit");

	const models = [fakeModel("s", "panel"), fakeModel("cfg", "judge")];
	const plan = expectOk(await resolveFusionPlan(rawConfig, fakeRegistry(models), undefined, options));
	eq(plan.resolution.source, "session", "session source selected");
	eq(plan.config.panelReasoning, undefined, "plan clears config panel reasoning");
	eq(plan.config.judgeReasoning, undefined, "plan clears config judge reasoning");
});

test("cleared session judge resolves identically in display and plan across the fallback chain", async () => {
	const sessionPanel = fakeModel("session", "panel");
	const defaultPanelModel = fakeModel("default", "panel");
	const defaultJudge = fakeModel("default", "judge");
	const configJudge = fakeModel("config", "judge");
	const current = fakeModel("current", "model");
	const models = [sessionPanel, defaultPanelModel, defaultJudge, configJudge, current];
	const registry = fakeRegistry(models);
	const branch = [fusionEntry({ selectedIds: ["session/panel"], mode: "available" })];
	const ctxNoModel = sessionContext(branch);
	const ctxCurrent = sessionContext(branch, { model: current });

	const defaultConfig = {
		defaultPanel: "quality",
		panels: {
			quality: { models: ["default/panel"], judge: "default/judge" },
		},
	};
	const displayDefault = resolveDisplayState(ctxNoModel, defaultConfig);
	const planDefault = expectOk(
		await resolveFusionPlan(defaultConfig, registry, undefined, buildSessionOptions(ctxNoModel)),
	);
	eq(displayDefault.judgeId, "default/judge", "display inherits defaultPanel judge");
	eq(modelDisplay(planDefault.resolution.judge), "default/judge", "plan inherits defaultPanel judge");

	const topJudgeConfig = { panel: ["default/panel"], judge: "config/judge" };
	const displayTopJudge = resolveDisplayState(ctxNoModel, topJudgeConfig);
	const planTopJudge = expectOk(
		await resolveFusionPlan(topJudgeConfig, registry, undefined, buildSessionOptions(ctxNoModel)),
	);
	eq(displayTopJudge.judgeId, "config/judge", "display falls back to top-level config judge");
	eq(modelDisplay(planTopJudge.resolution.judge), "config/judge", "plan falls back to top-level config judge");

	const displayCurrent = resolveDisplayState(ctxCurrent, {});
	const planCurrent = expectOk(
		await resolveFusionPlan({}, registry, current, buildSessionOptions(ctxCurrent)),
	);
	eq(displayCurrent.judgeId, "current/model", "display falls back to current model");
	eq(modelDisplay(planCurrent.resolution.judge), "current/model", "plan falls back to current model");

	const displayPanel = resolveDisplayState(ctxNoModel, {});
	const planPanel = expectOk(
		await resolveFusionPlan({}, registry, undefined, buildSessionOptions(ctxNoModel)),
	);
	eq(displayPanel.judgeId, "session/panel", "display falls back to panel[0]");
	eq(modelDisplay(planPanel.resolution.judge), "session/panel", "plan falls back to panel[0]");
});

test("zero-auth defaultPanel judge never leaks into auto fallback", async () => {
	const locked = fakeModel("named", "locked");
	const namedJudge = fakeModel("named", "judge");
	const autoOne = fakeModel("auto", "one");
	const autoTwo = fakeModel("auto", "two");
	const registry = fakeRegistry([locked, namedJudge, autoOne, autoTwo], {
		authed: (model) => model.id !== "locked",
		available: [autoOne, autoTwo],
	});
	const result = expectOk(
		await resolveFusionPlan(
			{
				defaultPanel: "quality",
				panels: {
					quality: {
						models: ["named/locked"],
						judge: "named/judge",
					},
				},
			},
			registry,
			undefined,
			{},
		),
	);
	eq(result.resolution.source, "auto", "auto fallback after zero-auth default");
	eq(modelDisplay(result.resolution.judge), "auto/one", "failed defaultPanel judge does not leak into auto fallback");
});

test("restoreSessionState scans backwards and ignores unrelated custom entries", () => {
	const older = fusionEntry({ selectedIds: ["old/panel"], mode: "available" });
	const newer = fusionEntry({ selectedIds: ["new/panel"], judgeId: "new/judge", mode: "off" });
	const unrelated = { type: "custom", customType: "other-state", data: { selectedIds: ["bogus/panel"] } };
	const restored = restoreSessionState(sessionContext([older, newer, unrelated]));
	if (!restored) throw new Error("expected restored state");
	eq(Array.from(restored.selectedIds), ["new/panel"], "newest fusion-state wins");
	eq(restored.judgeId, "new/judge", "newest judge restored");
	eq(restored.mode, "off", "newest mode restored");
});

test("restoreSessionState normalizes persisted footer display and legacy enabled mode", () => {
	const restored = restoreSessionState(sessionContext([
		fusionEntry({ selectedIds: ["p/m"], enabled: true, footerDisplay: "bogus" }),
	]));
	if (!restored) throw new Error("expected restored state");
	eq(restored.mode, "forced", "legacy enabled restored as forced");
	eq(restored.enabled, true, "legacy enabled flag restored");
	eq(restored.footerDisplay, "full", "invalid footer display normalized");
});

// ---------------------------------------------------------------------------
// Canonical display state
// ---------------------------------------------------------------------------

test("resolveDisplayState uses config panel/profile when a session is mode-only (Bug #2)", () => {
	const branch = [fusionEntry({ selectedIds: [], mode: "forced", enabled: true })];
	const rawConfig = {
		defaultPanel: "quality",
		panels: {
			quality: {
				models: ["cfg/a", "cfg/b"],
				judge: "cfg/judge",
				panelReasoning: "high" as const,
				judgeReasoning: "medium" as const,
			},
		},
		panelTools: "readonly" as const,
		maxToolCalls: 10,
		footerDisplay: "compact" as const,
	};
	const display = resolveDisplayState(sessionContext(branch), rawConfig);
	eq(display.mode, "forced", "mode-only forced mode preserved");
	eq(Array.from(display.selectedIds), ["cfg/a", "cfg/b"], "config panel is shown");
	eq(display.judgeId, "cfg/judge", "config judge is shown");
	eq(display.profileName, "quality", "config profile name is shown");
	eq(display.panelReasoning, "high", "config panel reasoning is shown");
	eq(display.judgeReasoning, "medium", "config judge reasoning is shown");
	eq(display.panelTools, "readonly", "config panel tools are shown");
	eq(display.maxToolCalls, 10, "config max tool calls are shown");
	eq(display.toolsConsented, false, "no consent by default");
	eq(display.footerDisplay, "compact", "config footer display is shown");
	eq(display.fromConfig, true, "display reports config source");
	eq(display.hasSessionSnapshot, false, "mode-only session is not a panel snapshot");
});

test("resolveDisplayState session snapshot overrides config state", () => {
	const branch = [
		fusionEntry({
			selectedIds: ["s/one", "s/two"],
			judgeId: "s/judge",
			mode: "available",
			panelTools: "all",
			maxToolCalls: 25,
			toolsConsented: true,
			footerDisplay: "off",
			panelReasoning: "max",
			judgeReasoning: "low",
		}),
	];
	const rawConfig = {
		defaultPanel: "quality",
		panels: {
			quality: { models: ["cfg/a"], judge: "cfg/judge" },
		},
		panelTools: "readonly" as const,
		maxToolCalls: 10,
		footerDisplay: "full" as const,
	};
	const display = resolveDisplayState(sessionContext(branch), rawConfig);
	eq(display.mode, "available", "session mode");
	eq(Array.from(display.selectedIds), ["s/one", "s/two"], "session panel");
	eq(display.judgeId, "s/judge", "session judge");
	eq(display.profileName, undefined, "session snapshot clears config profile name");
	eq(display.panelReasoning, "max", "session panel reasoning");
	eq(display.judgeReasoning, "low", "session judge reasoning");
	eq(display.panelTools, "all", "session panel tools");
	eq(display.maxToolCalls, 25, "session tool cap");
	eq(display.toolsConsented, true, "session consent");
	eq(display.footerDisplay, "off", "session footer display");
	eq(display.fromConfig, false, "session snapshot is not config source");
	eq(display.hasSessionSnapshot, true, "session snapshot detected");
});

test("resolveDisplayState reads config from disk when rawConfig is omitted", async () => {
	await withEmptyAgentDir(() => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-fusion-display-"));
		try {
			mkdirSync(join(cwd, ".pi"));
			writeFileSync(
				join(cwd, ".pi", "fusion.json"),
				JSON.stringify({
					panel: ["disk/panel"],
					judge: "disk/judge",
					footerDisplay: "compact",
				}),
			);
			const display = resolveDisplayState(sessionContext([], { cwd, trusted: true }));
			eq(Array.from(display.selectedIds), ["disk/panel"], "project config panel loaded");
			eq(display.judgeId, "disk/judge", "project config judge loaded");
			eq(display.footerDisplay, "compact", "project config footer loaded");
			eq(display.fromConfig, true, "fromConfig reports loaded panel");
			eq(display.hasSessionSnapshot, false, "no session snapshot");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

test("resolveDisplayState keeps config tool-name arrays intact", () => {
	const display = resolveDisplayState(sessionContext([]), {
		panel: ["p/m"],
		panelTools: ["read", "grep"],
	});
	eq(display.panelTools, ["read", "grep"], "explicit tool list survives display resolution");
});

// ---------------------------------------------------------------------------
// Setup initial state (Bug #2 and Bug #5 fixes)
// ---------------------------------------------------------------------------

test("buildSetupInitialState mode-only session does not wipe resolved panel or profileName (Bug #2)", () => {
	const branch = [fusionEntry({ selectedIds: [], mode: "forced", enabled: true })];
	const config = {
		panel: ["cfg/a", "cfg/b"],
		judge: "cfg/judge",
		panelTools: "readonly" as const,
		maxToolCalls: 10,
		footerDisplay: "compact" as const,
		panelReasoning: "low" as const,
		judgeReasoning: "low" as const,
	};
	const state = buildSetupInitialState(
		sessionContext(branch),
		[{ display: "cfg/a" }, { display: "cfg/b" }],
		{ display: "cfg/judge" },
		config,
		{
			profileName: "quality",
			panelReasoning: "high",
			judgeReasoning: "medium",
			profiles: {
				quality: { selectedIds: ["cfg/a", "cfg/b"], judgeId: "cfg/judge" },
			},
		},
	);
	eq(Array.from(state.selectedIds), ["cfg/a", "cfg/b"], "resolved panel preserved");
	eq(state.judgeId, "cfg/judge", "resolved judge preserved");
	eq(state.profileName, "quality", "profiles name preserved for mode-only session");
	eq(state.mode, "forced", "mode preserved");
	eq(state.enabled, true, "enabled derived from mode");
	eq(state.panelReasoning, "high", "setup panel reasoning preserved");
	eq(state.judgeReasoning, "medium", "setup judge reasoning preserved");
	eq(state.panelTools, "readonly", "config panel tools seeded");
	eq(state.maxToolCalls, 10, "config tool cap seeded");
	eq(state.footerDisplay, "compact", "config footer display seeded");
	eq(state.toolsConsented, false, "consent defaults false");
});

test("buildSetupInitialState uses an existing session panel snapshot when present", () => {
	const branch = [
		fusionEntry({
			selectedIds: ["s/one"],
			judgeId: undefined,
			mode: "available",
			panelTools: "all",
			panelToolsExplicit: true,
			maxToolCalls: 20,
			toolsConsented: true,
			footerDisplay: "off",
			panelReasoning: "max",
			judgeReasoning: "low",
		}),
	];
	const state = buildSetupInitialState(
		sessionContext(branch),
		[{ display: "cfg/a" }],
		{ display: "cfg/judge" },
		{ panelTools: "readonly", footerDisplay: "full" },
		{ profileName: "quality" },
	);
	eq(Array.from(state.selectedIds), ["s/one"], "session panel beats resolved panel");
	eq(state.judgeId, undefined, "session cleared judge preserved");
	eq(state.profileName, undefined, "session snapshot clears profile name");
	eq(state.panelTools, "all", "session panel tools preserved");
	eq(state.panelToolsExplicit, true, "explicit flag preserved");
	eq(state.maxToolCalls, 20, "session tool cap preserved");
	eq(state.toolsConsented, true, "session consent preserved");
	eq(state.footerDisplay, "off", "session footer display preserved");
	eq(state.panelReasoning, "max", "session panel reasoning preserved");
});

test("buildSetupInitialState seeds resolved panel, judge, profile, and config defaults without a session", () => {
	const state = buildSetupInitialState(
		sessionContext([]),
		[{ display: "r/a" }, { display: "r/b" }],
		{ display: "r/judge" },
		{ panelTools: ["read"], footerDisplay: "compact" },
		{ profileName: "quality", panelReasoning: "high" },
	);
	eq(Array.from(state.selectedIds), ["r/a", "r/b"], "resolved panel seeded");
	eq(state.judgeId, "r/judge", "resolved judge seeded");
	eq(state.profileName, "quality", "setup profile name seeded");
	eq(state.mode, "available", "default mode");
	eq(state.enabled, false, "enabled false in available mode");
	eq(state.panelTools, "none", "non-string config tools fall back to none in setup state");
	eq(state.footerDisplay, "compact", "config footer display seeded");
	eq(state.panelReasoning, "high", "setup reasoning seeded");
});

// ---------------------------------------------------------------------------
// Bug #5 regressions: explicit panelTools and cleared judge
// ---------------------------------------------------------------------------

test("explicit panelToolsExplicit none overrides config panelTools in display, setup, and plan (Bug #5)", async () => {
	const branch = [
		fusionEntry({
			selectedIds: [],
			mode: "available",
			panelTools: "none",
			panelToolsExplicit: true,
		}),
	];
	const ctx = sessionContext(branch);
	const rawConfig = { panel: ["cfg/a"], judge: "cfg/judge", panelTools: "readonly" as const };

	const display = resolveDisplayState(ctx, rawConfig);
	eq(display.panelTools, "none", "display honors explicit none");

	const setup = buildSetupInitialState(ctx, [{ display: "cfg/a" }], { display: "cfg/judge" }, rawConfig);
	eq(setup.panelTools, "none", "setup honors explicit none");
	eq(setup.panelToolsExplicit, true, "setup preserves explicit flag");

	const options = buildSessionOptions(ctx);
	eq(options.panel_tools, "none", "session options carry explicit none");
	eq(options.panel_tools_explicit, true, "session options mark explicit tools");

	const models = [fakeModel("cfg", "a"), fakeModel("cfg", "judge")];
	const plan = expectOk(await resolveFusionPlan(rawConfig, fakeRegistry(models), undefined, options));
	eq(plan.resolution.source, "legacy", "config panel resolves when session has no panel");
	eq(plan.config.panelTools, "none", "plan config honors explicit none");
});

test("legacy session panelTools none without explicit flag still falls back to config (Bug #5)", async () => {
	const branch = [
		fusionEntry({
			selectedIds: [],
			mode: "available",
			panelTools: "none",
		}),
	];
	const ctx = sessionContext(branch);
	const rawConfig = { panel: ["cfg/a"], judge: "cfg/judge", panelTools: "readonly" as const };

	const display = resolveDisplayState(ctx, rawConfig);
	eq(display.panelTools, "readonly", "display falls back to config tools");

	const setup = buildSetupInitialState(ctx, [{ display: "cfg/a" }], { display: "cfg/judge" }, rawConfig);
	eq(setup.panelTools, "readonly", "setup falls back to config tools");
	eq(setup.panelToolsExplicit, undefined, "setup does not invent an explicit flag");

	const options = buildSessionOptions(ctx);
	eq(options.panel_tools, undefined, "implicit none contributes no session option");
	eq(options.panel_tools_explicit, undefined, "implicit none does not mark explicit");

	const models = [fakeModel("cfg", "a"), fakeModel("cfg", "judge")];
	const plan = expectOk(await resolveFusionPlan(rawConfig, fakeRegistry(models), undefined, options));
	eq(plan.config.panelTools, "readonly", "plan keeps config readonly tools");
});

test("legacy session panelTools all without explicit flag is still honored", async () => {
	const branch = [
		fusionEntry({
			selectedIds: [],
			mode: "available",
			panelTools: "all",
		}),
	];
	const options = buildSessionOptions(sessionContext(branch));
	eq(options.panel_tools, "all", "non-none session tool choice contributed");
	eq(options.panel_tools_explicit, undefined, "explicit flag remains unset");

	const models = [fakeModel("cfg", "a")];
	const plan = expectOk(
		await resolveFusionPlan(
			{ panel: ["cfg/a"], panelTools: "readonly" },
			fakeRegistry(models),
			undefined,
			options,
		),
	);
	eq(plan.config.panelTools, "all", "session tool choice overrides config");
});

test("buildSessionOptions with cleared judge leaves model undefined for plan fallback (Bug #5)", () => {
	const branch = [
		fusionEntry({
			selectedIds: ["session/panel"],
			judgeId: undefined,
			mode: "available",
			maxToolCalls: 7,
			panelReasoning: "high",
			judgeReasoning: "low",
		}),
	];
	const options = buildSessionOptions(sessionContext(branch));
	eq(options.analysis_models, ["session/panel"], "session panel extracted");
	eq(options.model, undefined, "cleared judge is not replaced with panel[0]");
	eq(options.max_tool_calls, 7, "max tool calls extracted");
	eq(options.panel_reasoning, "high", "panel reasoning extracted");
	eq(options.judge_reasoning, "low", "judge reasoning extracted");
});

test("buildSessionOptions omits session panel when session has no selectedIds", () => {
	const branch = [fusionEntry({ selectedIds: [], mode: "forced", enabled: true })];
	const options = buildSessionOptions(sessionContext(branch));
	eq(options.analysis_models, undefined, "mode-only session contributes no panel");
	eq(options.model, undefined, "mode-only session contributes no judge");
});

test("resolveDisplayState falls back past removed or unauthed configured judge to match execution", async () => {
	const panelModel = fakeModel("openai", "gpt-4.1");
	const currentModel = fakeModel("anthropic", "claude-sonnet-5-5");
	const unauthedJudge = fakeModel("google", "removed-judge");
	const registry = fakeRegistry([panelModel, currentModel, unauthedJudge], {
		authed: (m) => modelDisplay(m) !== "google/removed-judge",
	});
	const rawConfig = {
		panel: ["openai/gpt-4.1"],
		judge: "google/removed-judge",
	};
	const ctx = {
		...sessionContext([]),
		model: currentModel,
		modelRegistry: registry,
	} as unknown as ExtensionContext;

	const display = resolveDisplayState(ctx, rawConfig);
	const plan = expectOk(await resolveFusionPlan(rawConfig, registry, currentModel, {}));
	eq(display.judgeId, modelDisplay(plan.resolution.judge), "display judge matches execution judge");
	eq(display.judgeId, "anthropic/claude-sonnet-5-5", "both fall back to authed current model");

	// Also verify a completely unknown/removed judge id falls back identically.
	const removedConfig = { panel: ["openai/gpt-4.1"], judge: "gone/old-judge" };
	const removedDisplay = resolveDisplayState(ctx, removedConfig);
	const removedPlan = expectOk(await resolveFusionPlan(removedConfig, registry, currentModel, {}));
	eq(removedDisplay.judgeId, modelDisplay(removedPlan.resolution.judge), "removed judge falls back identically");
});
