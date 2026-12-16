/**
 * pi-fusion: local multi-model deliberation inspired by OpenRouter Fusion.
 *
 * Runs a prompt against a panel of the authed models pi already has access to,
 * then asks a judge model to compare the responses and return structured
 * analysis (consensus, contradictions, partial coverage, unique insights,
 * blind spots). The outer model uses that analysis to write a better final
 * answer.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateConfigExample, loadConfig } from "./config.ts";
import { buildRecentContextFromEntries, type FusionContextMode, normalizeContextTurns } from "./context.ts";
import {
	formatFooterStatus,
	formatReport,
	formatSetupNotification,
	formatStatusSummary,
	modeLabel,
} from "./format.ts";
import { runFusion } from "./fusion.ts";
import {
	buildSessionOptions,
	buildSetupInitialState,
	modelDisplay,
	normalizeMode,
	persistSessionState,
	resolveDisplayState,
	resolveFusionPlan,
	resolveFusionProfiles,
	restoreSessionState,
} from "./selection.ts";
import { isMutatingSelection } from "./tools.ts";
import { selectFusionSetup } from "./ui.ts";
import type { FusionMode, FusionOptions, FusionSetupState, ResolvedDisplayState } from "./types.ts";

const FusionParams = Type.Object(
	{
		prompt: Type.String({
			description:
				"The question, task, or topic to analyze. Be specific enough for independent models to answer.",
		}),
		// The fusion tool exposes ONLY the prompt and the conversation-context controls.
		// Panel, judge, tool access, max tool calls, temperature, and token budgets are all
		// user configuration (set via /fusion-setup or fusion.json) and always take
		// precedence — the invoking model must not override the user's setup.
		context_mode: Type.Optional(
			Type.Union([
				Type.Literal("none"),
				Type.Literal("recent"),
			], {
				description:
					"Whether to include conversation context for panel and judge calls. Use 'recent' when prior turns are needed; default is 'none'.",
				default: "none",
			}),
		),
		context_turns: Type.Optional(
			Type.Integer({
				description: "Number of recent user turns to include when context_mode is 'recent' (1–10). Default 4.",
				minimum: 1,
				maximum: 10,
				default: 4,
			}),
		),
	},
	{ description: "Multi-model deliberation parameters" },
);

export type PanelCommandParseResult =
	| { ok: true; prompt: string; panelName?: string }
	| { ok: false; error: string };

/** Consume only a leading `--panel <name>` pair; the remaining prompt is opaque. */
export function parsePanelCommand(args: string): PanelCommandParseResult {
	const trimmedStart = args.trimStart();
	if (!trimmedStart.startsWith("--panel") || (trimmedStart.length > 7 && !/\s/.test(trimmedStart[7]))) {
		return { ok: true, prompt: args.trim() };
	}
	let cursor = 7;
	while (cursor < trimmedStart.length && /\s/.test(trimmedStart[cursor])) cursor++;
	if (cursor >= trimmedStart.length) return { ok: false, error: "Missing named panel name after --panel." };
	const nameStart = cursor;
	while (cursor < trimmedStart.length && !/\s/.test(trimmedStart[cursor])) cursor++;
	const panelName = trimmedStart.slice(nameStart, cursor);
	while (cursor < trimmedStart.length && /\s/.test(trimmedStart[cursor])) cursor++;
	if (cursor >= trimmedStart.length) return { ok: false, error: `Missing prompt after named panel "${panelName}".` };
	const prompt = trimmedStart.slice(cursor);
	if (!prompt.trim()) return { ok: false, error: `Missing prompt after named panel "${panelName}".` };
	return { ok: true, panelName, prompt };
}

export interface PendingPanelSelection {
	panelName: string;
	sessionId: string;
	agentActive: boolean;
}

export function armPendingPanel(panelName: string, sessionId: string): PendingPanelSelection {
	return { panelName, sessionId, agentActive: false };
}

export function activatePendingPanel(
	pending: PendingPanelSelection | undefined,
	sessionId: string,
): PendingPanelSelection | undefined {
	return pending?.sessionId === sessionId ? { ...pending, agentActive: true } : pending;
}

export function consumePendingPanel(
	pending: PendingPanelSelection | undefined,
	sessionId: string,
): { panelName: string | undefined; pending: PendingPanelSelection | undefined } {
	if (!pending || pending.sessionId !== sessionId || !pending.agentActive) {
		return { panelName: undefined, pending };
	}
	return { panelName: pending.panelName, pending: undefined };
}

export function clearPendingPanel(
	pending: PendingPanelSelection | undefined,
	sessionId: string,
): PendingPanelSelection | undefined {
	return pending?.sessionId === sessionId ? undefined : pending;
}

function updateStatus(ctx: ExtensionContext, display?: ResolvedDisplayState) {
	const state = display ?? resolveDisplayState(ctx);
	ctx.ui.setStatus("fusion", formatFooterStatus(state));
}

function isFusionPrompt(text: string): boolean {
	return text.startsWith("Use the fusion tool for the following prompt before answering.");
}

function forceFusionPrompt(prompt: string): string {
	if (isFusionPrompt(prompt)) return prompt;
	return [
		"Use the fusion tool for the following prompt before answering.",
		"After the fusion tool returns, write the final answer yourself in your normal assistant voice.",
		"Do not simply paste the fusion JSON or raw panel responses unless the user explicitly asks for diagnostics.",
		"If prior conversation context is needed, call fusion with context_mode='recent' and a focused context_turns value.",
		"",
		prompt,
	].join("\n");
}

function persistState(
	pi: ExtensionAPI,
	state: FusionSetupState | undefined,
	mode: FusionMode,
	explicitReasoning: { panelReasoningExplicit?: boolean; judgeReasoningExplicit?: boolean } = {},
): void {
	persistSessionState(pi, {
		selectedIds: state?.selectedIds ?? new Set(),
		judgeId: state?.judgeId,
		profileName: state?.profileName,
		mode,
		panelTools: state?.panelTools,
		panelToolsExplicit: state?.panelToolsExplicit,
		maxToolCalls: state?.maxToolCalls,
		toolsConsented: state?.toolsConsented,
		footerDisplay: state?.footerDisplay,
		panelReasoning: state?.panelReasoning,
		judgeReasoning: state?.judgeReasoning,
		panelReasoningExplicit: explicitReasoning.panelReasoningExplicit ?? state?.panelReasoningExplicit,
		judgeReasoningExplicit: explicitReasoning.judgeReasoningExplicit ?? state?.judgeReasoningExplicit,
	});
}

async function applySetup(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: FusionSetupState,
	warnings: string[],
): Promise<boolean> {
	if (state.selectedIds.size === 0) {
		ctx.ui.notify("At least one panel model must be selected", "error");
		return false;
	}
	// Judge is independent of the panel: it may be unset (auto) or a non-panel model.

	// Mutating panel tools require explicit consent. Without it, downgrade to read-only.
	let toolsConsented = state.toolsConsented ?? false;
	if (isMutatingSelection(state.panelTools) && !toolsConsented) {
		const ok = await ctx.ui.confirm(
			"Enable mutating panel tools?",
			"Panel models will be able to run bash and edit/write files in this project. The panel runs serialized (one model at a time). Continue?",
		);
		if (ok) {
			toolsConsented = true;
		} else {
			state.panelTools = "readonly";
			warnings.push("Mutating tools declined; using read-only.");
		}
	}
	state.toolsConsented = toolsConsented;

	const mode = normalizeMode(state);
	// /fusion-setup saves a complete detached snapshot, so reasoning is owned by the
	// session even when the user left it at the provider default (undefined).
	persistState(pi, state, mode, {
		panelReasoningExplicit: state.panelReasoningExplicit ?? true,
		judgeReasoningExplicit: state.judgeReasoningExplicit ?? true,
	});
	updateStatus(ctx);
	ctx.ui.notify(formatSetupNotification(state, warnings), "info");
	return true;
}

export default function (pi: ExtensionAPI) {
	let pendingPanel: PendingPanelSelection | undefined;

	pi.registerTool({
		name: "fusion",
		label: "Fusion",
		description: [
			"Multi-model deliberation tool inspired by OpenRouter Fusion.",
			"Use fusion when a single perspective is not enough: research questions, expert critique, compare/contrast tasks, or decisions where being wrong is expensive.",
			"Runs the prompt against a panel of authed models in parallel, then a judge compares responses and returns structured analysis (consensus, contradictions, partial coverage, unique insights, blind spots).",
			"Configure the panel and judge in ~/.pi/agent/fusion.json or .pi/fusion.json. Without a config, fusion picks a diverse panel from the authed models pi already has access to.",
		].join(" "),
		promptSnippet: "Run multi-model deliberation on complex research, critique, or comparison prompts.",
		promptGuidelines: [
			"Use the fusion tool only when a task genuinely benefits from multiple perspectives: research, expert critique, multi-domain analysis, compare/contrast decisions, architecture trade-offs, or anything where being wrong is expensive.",
			"Do not use the fusion tool for simple tactical prompts, straightforward edits, routine file operations, or questions a single model can answer well.",
			"Panel and judge calls do not automatically see the full conversation thread. If prior context matters, either include the relevant details in the prompt argument or set context_mode to 'recent' with an appropriate context_turns value.",
			"Use context_mode='recent' only when needed; keep context_turns small and focused because each panel model receives that context.",
			"The fusion tool accepts only prompt and conversation-context controls; panel, judge, reasoning, tools, and budgets remain user-owned configuration.",
		],
		parameters: FusionParams,
		exposure: "model-only",
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const consumed = consumePendingPanel(pendingPanel, ctx.sessionManager.getSessionId());
			pendingPanel = consumed.pending;
			const sessionState = restoreSessionState(ctx);
			if (normalizeMode(sessionState) === "off") {
				return {
					content: [{ type: "text", text: JSON.stringify({ status: "error", error: "fusion disabled" }, null, 2) }],
					details: { status: "error", responses: [], error: "fusion disabled", failure_reason: "unexpected_error" },
					isError: true,
				};
			}
			const sessionOptions = buildSessionOptions(ctx);
			const contextMode = (params.context_mode ?? "none") as FusionContextMode;
			const contextText = contextMode === "recent"
				? buildRecentContextFromEntries(ctx.sessionManager.getBranch(), normalizeContextTurns(params.context_turns))
				: undefined;
			// All config (panel, judge, tools, max-calls, tokens, temperature) comes ONLY from
			// the user's session selection → fusion.json → defaults, resolved inside runFusion.
			// The invoking model cannot set or override any of it; it controls only the prompt
			// and the conversation-context options above.
			const options: FusionOptions = {
				...sessionOptions,
				panel_profile: consumed.panelName,
				context_text: contextText,
			};
			return runFusion(
				ctx.cwd,
				ctx.modelRegistry,
				ctx.model,
				params.prompt,
				ctx.isProjectTrusted(),
				options,
				ctx,
				sessionState?.toolsConsented ?? false,
				signal,
				onUpdate,
			);
		},
	});

	async function validateNamedPanel(name: string, ctx: ExtensionContext): Promise<string | undefined> {
		const plan = await resolveFusionPlan(
			loadConfig(ctx.cwd, ctx.isProjectTrusted()),
			ctx.modelRegistry,
			ctx.model,
			{ panel_profile: name },
		);
		return plan.ok ? undefined : plan.error ?? `Named panel "${name}" is unavailable.`;
	}

	pi.registerCommand("fusion", {
		description: "Set fusion mode: /fusion on | available | off (no arg toggles available/forced; /fusion <prompt> forces once)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items: AutocompleteItem[] = [
				{ value: "on", label: "on", description: "Force every prompt through the panel" },
				{ value: "available", label: "available", description: "Let the model decide when to use fusion" },
				{ value: "off", label: "off", description: "Disable fusion for this session" },
			];
			const filtered = items.filter((i) => i.value.startsWith(prefix.trim().toLowerCase()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const parsed = parsePanelCommand(args);
			if (!parsed.ok) {
				if (ctx.mode === "print") console.log(parsed.error);
				else ctx.ui.notify(parsed.error, "warning");
				return;
			}
			const prompt = parsed.prompt;
			const sessionState = restoreSessionState(ctx);
			const lower = prompt.toLowerCase();
			const modeCommand: FusionMode | undefined =
				lower === "off" || lower === "disable" || lower === "disabled"
					? "off"
					: lower === "available" || lower === "auto"
						? "available"
						: lower === "forced" || lower === "force" || lower === "on"
							? "forced"
							: undefined;

			if (parsed.panelName && modeCommand) {
				const message = "--panel <name> requires a prompt and cannot be combined with mode commands (on/available/off).";
				if (ctx.mode === "print") console.log(message);
				else ctx.ui.notify(message, "warning");
				return;
			}

			if (!prompt || modeCommand) {
				pendingPanel = undefined;
				const display = resolveDisplayState(ctx);
				if (display.selectedIds.size === 0 && (modeCommand === "forced" || (!prompt && !modeCommand))) {
					const message = "No fusion setup yet: configure fusion.json / defaultPanel, run /fusion-setup, or use /fusion off to disable.";
					if (ctx.mode === "print") console.log(message);
					else ctx.ui.notify(message, "warning");
					return;
				}

				const currentMode = normalizeMode(sessionState);
				const nextMode = modeCommand ?? (currentMode === "forced" ? "available" : "forced");
				persistState(pi, sessionState, nextMode);
				const nextDisplay = resolveDisplayState(ctx);
				const statusText = formatFooterStatus(nextDisplay);
				ctx.ui.setStatus("fusion", statusText);
				const summary = statusText ?? modeLabel(nextMode);
				if (ctx.mode === "print") console.log(summary);
				else ctx.ui.notify(summary, "info");
				return;
			}

			if (normalizeMode(sessionState) === "off") {
				const message = "Fusion is off. Use /fusion available or /fusion forced before using /fusion <prompt>.";
				if (ctx.mode === "print") console.log(message);
				else ctx.ui.notify(message, "warning");
				return;
			}

			if (parsed.panelName) {
				if (ctx.mode === "print") {
					console.log("/fusion --panel requires interactive mode. Use /fusion-report --panel <name> <prompt> in print mode.");
					return;
				}
				const error = await validateNamedPanel(parsed.panelName, ctx);
				if (error) {
					ctx.ui.notify(error, "error");
					return;
				}
				pendingPanel = armPendingPanel(parsed.panelName, ctx.sessionManager.getSessionId());
				ctx.ui.notify(`Named panel "${parsed.panelName}" armed for this Fusion run.`, "info");
			} else {
				pendingPanel = undefined;
			}

			updateStatus(ctx);

			if (ctx.mode === "print") {
				console.log(forceFusionPrompt(prompt));
				return;
			}

			pi.sendUserMessage(forceFusionPrompt(prompt));
		},
	});

	pi.registerCommand("fusion-report", {
		description: "Run fusion directly and write the raw panel/judge diagnostic report into the editor",
		handler: async (args, ctx) => {
			const parsed = parsePanelCommand(args);
			if (!parsed.ok) {
				if (ctx.mode === "print") console.log(parsed.error);
				else ctx.ui.notify(parsed.error, "warning");
				return;
			}
			const prompt = parsed.prompt;
			if (!prompt) {
				const usage = "Usage: /fusion-report [--panel <name>] <prompt>";
				if (ctx.mode === "print") console.log(usage);
				else ctx.ui.notify(usage, "warning");
				return;
			}

			const sessionState = restoreSessionState(ctx);
			updateStatus(ctx);
			const overrides = buildSessionOptions(ctx);
			if (parsed.panelName) overrides.panel_profile = parsed.panelName;

			ctx.ui.setWorkingMessage("Running fusion report...");
			try {
				const result = await runFusion(
					ctx.cwd,
					ctx.modelRegistry,
					ctx.model,
					prompt,
					ctx.isProjectTrusted(),
					overrides,
					ctx,
					sessionState?.toolsConsented ?? false,
					ctx.signal,
				);
				const details = result.details;
				if (details.status === "error" && (details.failed_models?.length ?? 0) === 0) {
					const error = details.error ?? "Fusion report failed.";
					if (ctx.mode === "print") console.log(error);
					else ctx.ui.notify(error, "error");
					return;
				}
				const report = formatReport(details);
				if (ctx.mode === "print") {
					console.log(report);
				} else {
					ctx.ui.setEditorText(report);
					if (details.status === "error") {
						ctx.ui.notify("Fusion report failed — diagnostic report prefilled in editor.", "error");
					} else {
						ctx.ui.notify("Fusion diagnostic report prefilled in editor.", "info");
					}
				}
			} finally {
				ctx.ui.setWorkingMessage();
			}
		},
	});

	pi.registerCommand("fusion-setup", {
		description: "Open the fusion model setup UI",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI || (ctx.mode !== undefined && ctx.mode !== "tui")) {
				ctx.ui.notify("fusion-setup requires interactive TUI mode", "error");
				return;
			}

			const available = ctx.modelRegistry.getAvailable().filter((m) => m.input.includes("text"));
			if (available.length === 0) {
				ctx.ui.notify("No authed text models available.", "error");
				return;
			}
			const config = loadConfig(ctx.cwd, ctx.isProjectTrusted());
			const plan = await resolveFusionPlan(
				config,
				ctx.modelRegistry,
				ctx.model,
				{},
			);
			if (!plan.ok) {
				ctx.ui.notify(plan.error ?? "Fusion setup could not resolve models.", "error");
				return;
			}
			const { panel, judge, warnings } = plan.resolution;
			const profiles = await resolveFusionProfiles(config, ctx.modelRegistry, ctx.model);

			const initial = buildSetupInitialState(
				ctx,
				panel.map((m) => ({ display: modelDisplay(m) })),
				{ display: modelDisplay(judge) },
				config,
				{
					profiles,
					profileName: plan.resolution.profileName,
					panelReasoning: plan.config.panelReasoning,
					judgeReasoning: plan.config.judgeReasoning,
				},
			);

			const state = await selectFusionSetup(ctx, available, initial);
			if (!state) {
				ctx.ui.notify("Fusion setup cancelled", "info");
				return;
			}

			if (!(await applySetup(pi, ctx, state, warnings))) return;
		},
	});


	pi.registerCommand("fusion-init", {
		description: "Create a project-local .pi/fusion.json template",
		handler: async (_args, ctx) => {
			if (!ctx.isProjectTrusted()) {
				ctx.ui.notify("Project is not trusted; cannot write project-local config", "error");
				return;
			}

			const configDir = join(ctx.cwd, ".pi");
			const configPath = join(configDir, "fusion.json");
			// Seed the template from the user's actually-authed models so it works
			// immediately (no "model not authed" warnings from placeholder ids).
			let example: ReturnType<typeof generateConfigExample>;
			try {
				const plan = await resolveFusionPlan(
					loadConfig(ctx.cwd, ctx.isProjectTrusted()),
					ctx.modelRegistry,
					ctx.model,
					{},
				);
				example = plan.ok
					? generateConfigExample(
						plan.resolution.panel.map(modelDisplay),
						modelDisplay(plan.resolution.judge),
					)
					: generateConfigExample();
			} catch {
				example = generateConfigExample();
			}

			if (existsSync(configPath)) {
				const overwrite = await ctx.ui.confirm(
					".pi/fusion.json already exists",
					`Overwrite ${configPath} with the template?`,
				);
				if (!overwrite) {
					ctx.ui.notify("fusion-init cancelled", "info");
					return;
				}
			}

			mkdirSync(configDir, { recursive: true });
			writeFileSync(configPath, JSON.stringify(example, null, 2) + "\n", "utf8");

			const openConfig = await ctx.ui.confirm(
				"Created .pi/fusion.json",
				`Wrote template to ${configPath}. Open it in the editor to customize?`,
			);
			if (openConfig) {
				ctx.ui.setEditorText(JSON.stringify(example, null, 2));
			}
		},
	});


	pi.registerCommand("fusion-status", {
		description: "Show the current fusion mode, panel, and judge",
		handler: async (_args, ctx) => {
			const state = resolveDisplayState(ctx);
			updateStatus(ctx, state);
			const text = formatStatusSummary(state);
			if (ctx.mode === "print") console.log(text);
			else ctx.ui.notify(text, "info");
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "fusion") return;
		const state = restoreSessionState(ctx);
		if (normalizeMode(state) === "off") {
			return { block: true, reason: "Fusion is off for this session. Use /fusion available or /fusion forced to re-enable it." };
		}
	});

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return { action: "continue" };
		if (event.text.trim().startsWith("/")) return { action: "continue" };
		if (isFusionPrompt(event.text.trim())) return { action: "continue" };
		const display = resolveDisplayState(ctx);
		if (display.mode !== "forced") return { action: "continue" };
		if (display.selectedIds.size === 0) return { action: "continue" };
		updateStatus(ctx, display);
		return { action: "transform", text: forceFusionPrompt(event.text), images: event.images };
	});

	pi.on("agent_start", async (_event, ctx) => {
		pendingPanel = activatePendingPanel(pendingPanel, ctx.sessionManager.getSessionId());
	});
	pi.on("agent_settled", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (!event.aborted && pendingPanel?.sessionId === sessionId && pendingPanel.agentActive && ctx.mode !== "print") {
			ctx.ui.notify(`Named panel "${pendingPanel.panelName}" was not used because the agent did not call Fusion.`, "warning");
		}
		pendingPanel = clearPendingPanel(pendingPanel, sessionId);
	});
	pi.on("session_shutdown", async () => {
		pendingPanel = undefined;
	});

	// Refresh Fusion's keyed status whenever the session/model changes (pi.on is overloaded per
	// event name, so register the shared handler for each rather than looping).
	const refreshFooter = (ctx: ExtensionContext) => {
		updateStatus(ctx);
	};
	pi.on("session_start", async (_event, ctx) => {
		pendingPanel = undefined;
		refreshFooter(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		pendingPanel = undefined;
		refreshFooter(ctx);
	});
	pi.on("model_select", async (_event, ctx) => refreshFooter(ctx));
}
