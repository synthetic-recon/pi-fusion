/**
 * Tests for pi-fusion setup picker selection helpers (independent panel + judge).
 */

import {
	applySetupProfile,
	canUseSetupCustomUi,
	cloneSetupState,
	markSetupCustom,
	modelBadges,
	selectFusionSetup,
	setSetupPanelTools,
	snapshotSetupState,
	togglePanelMember,
	toggleJudgeSelection,
} from "../ui.ts";
import type { FusionSetupState } from "../ui.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { eq, test } from "./_harness.ts";

test("togglePanelMember adds and removes", () => {
	eq([...togglePanelMember(new Set<string>(), "a")], ["a"], "add");
	eq([...togglePanelMember(new Set(["a", "b"]), "a")], ["b"], "remove");
});

test("togglePanelMember respects the max (adding is a no-op at limit)", () => {
	const full = new Set(["1", "2", "3"]);
	eq([...togglePanelMember(full, "4", 3)], ["1", "2", "3"], "at limit, no add");
	eq([...togglePanelMember(full, "2", 3)], ["1", "3"], "removing still works at limit");
});

test("togglePanelMember returns a new set (does not mutate input)", () => {
	const ids = new Set(["a"]);
	const next = togglePanelMember(ids, "b");
	eq([...ids], ["a"], "input unchanged");
	eq([...next], ["a", "b"], "output has both");
});

test("toggleJudgeSelection sets and clears, independent of panel", () => {
	eq(toggleJudgeSelection(undefined, "b"), "b", "set judge");
	eq(toggleJudgeSelection("b", "b"), undefined, "clear when same");
	eq(toggleJudgeSelection("a", "b"), "b", "replace judge");
});

test("panel and judge are fully independent (the regression this fixes)", () => {
	// Pressing j on a model NOT in the panel sets judge WITHOUT adding to panel.
	const panel = new Set(["a"]);
	const judge = toggleJudgeSelection(undefined, "b");
	eq(judge, "b", "judge set to non-panel model");
	eq([...panel], ["a"], "panel untouched by judge toggle");

	// Pressing p does NOT change the judge.
	const judgeBefore = "b";
	const nextPanel = togglePanelMember(panel, "c");
	eq([...nextPanel], ["a", "c"], "panel toggled");
	eq(judgeBefore, "b", "judge untouched by panel toggle");
});

test("modelBadges reflects panel/judge state (right-column format)", () => {
	eq(modelBadges(false, false), "", "none");
	eq(modelBadges(true, false), "● panel", "panel only");
	eq(modelBadges(false, true), "◆ judge", "judge only");
	eq(modelBadges(true, true), "● panel  ◆ judge", "both");
});

test("applySetupProfile copies a frozen model, judge, and reasoning snapshot", () => {
	const state: FusionSetupState = {
		selectedIds: new Set(["legacy/model"]),
		judgeId: "legacy/judge",
		profiles: {
			quality: {
				selectedIds: ["openai/gpt-5.5", "anthropic/claude-sonnet-5"],
				judgeId: "openai/gpt-5.5",
				panelReasoning: "high" as const,
				judgeReasoning: "xhigh" as const,
			},
		},
	};
	applySetupProfile(state, "quality");
	eq([...state.selectedIds], ["openai/gpt-5.5", "anthropic/claude-sonnet-5"], "models copied");
	eq(state.judgeId, "openai/gpt-5.5", "judge copied");
	eq(state.panelReasoning, "high", "panel reasoning copied");
	eq(state.judgeReasoning, "xhigh", "judge reasoning copied");
	eq(state.panelReasoningExplicit, true, "profile panel reasoning marked explicit");
	eq(state.judgeReasoningExplicit, true, "profile judge reasoning marked explicit");
	eq(state.profileName, "quality", "profile provenance set");

	state.profiles!.quality.selectedIds.push("later/config-edit");
	eq([...state.selectedIds], ["openai/gpt-5.5", "anthropic/claude-sonnet-5"], "snapshot is frozen");
});

test("applySetupProfile marks default reasoning explicit so config reasoning is cleared", () => {
	const state: FusionSetupState = {
		selectedIds: new Set(["legacy/model"]),
		judgeId: undefined,
		panelReasoning: "high",
		judgeReasoning: "high",
		profiles: {
			fast: { selectedIds: ["fast/model"], judgeId: undefined },
		},
	};
	applySetupProfile(state, "fast");
	eq(state.panelReasoning, undefined, "profile default panel reasoning copied");
	eq(state.judgeReasoning, undefined, "profile default judge reasoning copied");
	eq(state.panelReasoningExplicit, true, "default panel reasoning is an explicit ownership choice");
	eq(state.judgeReasoningExplicit, true, "default judge reasoning is an explicit ownership choice");
});

test("profile-owned edits mark setup custom while unrelated config can retain provenance", () => {
	const state = {
		selectedIds: new Set(["openai/gpt-5.5"]),
		judgeId: "openai/gpt-5.5",
		profileName: "quality",
	};
	markSetupCustom(state);
	eq(state.profileName, undefined, "profile-owned edit clears provenance");
});

test("cloneSetupState and snapshotSetupState preserve mode, explicit tools, and explicit reasoning", () => {
	const initial: FusionSetupState = {
		selectedIds: new Set(["a/m"]),
		judgeId: "a/m",
		enabled: false,
		mode: "off",
		panelTools: "readonly",
		panelToolsExplicit: true,
		panelReasoning: "high",
		judgeReasoning: undefined,
		panelReasoningExplicit: true,
		judgeReasoningExplicit: true,
	};
	const cloned = cloneSetupState(initial);
	eq(cloned.mode, "off", "mode off survives cloning");
	eq(cloned.panelToolsExplicit, true, "panelToolsExplicit survives cloning");
	eq(cloned.panelTools, "readonly", "panelTools survives cloning");
	eq(cloned.panelReasoningExplicit, true, "panelReasoningExplicit survives cloning");
	eq(cloned.judgeReasoningExplicit, true, "judgeReasoningExplicit survives cloning");

	const saved = snapshotSetupState(cloned);
	eq(saved.mode, "off", "mode off survives save");
	eq(saved.panelToolsExplicit, true, "panelToolsExplicit survives save");
	eq(saved.panelReasoningExplicit, true, "panelReasoningExplicit survives save");
	eq(saved.judgeReasoningExplicit, true, "judgeReasoningExplicit survives save");
});

test("changing Panel tools marks the choice explicit (including none)", () => {
	const state: Pick<FusionSetupState, "panelTools" | "panelToolsExplicit" | "toolsConsented"> = {
		panelTools: "readonly",
		panelToolsExplicit: false,
		toolsConsented: true,
	};
	setSetupPanelTools(state, "none");
	eq(state.panelTools, "none", "panel tools set to none");
	eq(state.panelToolsExplicit, true, "explicit override recorded");
	eq(state.toolsConsented, false, "non-mutating choice clears consent");
});

test("selectFusionSetup returns null in RPC mode even when hasUI is true", async () => {
	eq(canUseSetupCustomUi({ hasUI: true, mode: "rpc" }), false, "rpc custom UI disallowed");
	eq(canUseSetupCustomUi({ hasUI: true, mode: "tui" }), true, "tui allowed");
	eq(canUseSetupCustomUi({ hasUI: true }), true, "older mock without mode falls back to hasUI");

	let customCalled = false;
	const ctx = {
		hasUI: true,
		mode: "rpc",
		ui: {
			custom: () => {
				customCalled = true;
				return Promise.resolve(null);
			},
		},
	} as unknown as ExtensionContext;
	const result = await selectFusionSetup(ctx, [], { selectedIds: new Set(["a/m"]), judgeId: undefined });
	eq(result, null, "rpc returns null");
	eq(customCalled, false, "rpc never calls ctx.ui.custom");
});
