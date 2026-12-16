import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	createFakeExtensionHost,
	createFakeRegistry,
	createFakeUsage,
	eq,
	fakeModel,
	test,
	withEmptyAgentDir,
} from "./_harness.ts";
import registerFusionExtension, {
	activatePendingPanel,
	armPendingPanel,
	clearPendingPanel,
	consumePendingPanel,
	parsePanelCommand,
} from "../index.ts";
import type { PendingPanelSelection } from "../index.ts";
import { resolveDisplayState, restoreSessionState } from "../selection.ts";
import type { Api, Model, StopReason } from "../types.ts";

async function withProjectConfig(
	config: unknown,
	fn: (cwd: string) => Promise<void> | void,
): Promise<void> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-fusion-index-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "fusion.json"), JSON.stringify(config));
	try {
		await withEmptyAgentDir(() => fn(cwd));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

function assistantMessage(
	model: Model<Api>,
	text: string,
	stopReason: StopReason = "stop",
	usage = createFakeUsage(),
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason,
		timestamp: Date.now(),
	};
}

test("parsePanelCommand consumes only a leading panel option and preserves prompt text", () => {
	eq(
		parsePanelCommand("--panel fast explain this  exactly"),
		{ ok: true, panelName: "fast", prompt: "explain this  exactly" },
		"leading option parsed",
	);
	eq(
		parsePanelCommand("  --panel   fast    explain  with   spaces"),
		{ ok: true, panelName: "fast", prompt: "explain  with   spaces" },
		"leading whitespace and extra separators are skipped",
	);
	eq(
		parsePanelCommand("--panel fast  preserve trailing   spaces"),
		{ ok: true, panelName: "fast", prompt: "preserve trailing   spaces" },
		"all whitespace between the panel name and prompt is skipped",
	);
	eq(
		parsePanelCommand("explain --panel fast as text"),
		{ ok: true, prompt: "explain --panel fast as text" },
		"non-leading option remains prompt text",
	);
	eq(
		parsePanelCommand("--panelfoo bar"),
		{ ok: true, prompt: "--panelfoo bar" },
		"non-panel prefix stays prompt text",
	);
});

test("parsePanelCommand rejects missing panel names and prompts", () => {
	const missingName = parsePanelCommand("--panel");
	if (missingName.ok) throw new Error("expected missing panel name failure");
	const missingPrompt = parsePanelCommand("--panel fast");
	if (missingPrompt.ok) throw new Error("expected missing prompt failure");
	if (!missingName.error.includes("name")) throw new Error(`unexpected error: ${missingName.error}`);
	if (!missingPrompt.error.includes("prompt")) throw new Error(`unexpected error: ${missingPrompt.error}`);
});

test("fusion tool registers sequential execution mode and model-only exposure", () => {
	const host = createFakeExtensionHost();
	registerFusionExtension(host.pi);
	const tool = host.tools.get("fusion");
	if (!tool) throw new Error("expected fusion tool to be registered");
	eq(tool.executionMode, "sequential", "fusion tool serializes concurrent tool calls");
	eq(tool.exposure, "model-only", "fusion tool uses model-only exposure");
});

test("fusion tool registers model-only exposure and exposes only prompt and context controls", () => {
	const host = createFakeExtensionHost();
	registerFusionExtension(host.pi);
	const tool = host.tools.get("fusion");
	if (!tool) throw new Error("expected fusion tool to be registered");
	eq(tool.exposure, "model-only", "fusion tool uses model-only exposure");

	const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties;
	if (!properties) throw new Error("expected fusion tool parameters");
	eq(
		Object.keys(properties),
		["prompt", "context_mode", "context_turns"],
		"model-controlled schema remains user-configuration-free",
	);
});

test("/fusion on uses fusion.json / defaultPanel when session has no selectedIds", async () => {
	await withProjectConfig(
		{
			defaultPanel: "quality",
			panels: {
				quality: {
					models: ["openai/gpt-4.1", "anthropic/claude-sonnet-4-5"],
					judge: "anthropic/claude-opus-4-5",
				},
			},
		},
		async (cwd) => {
			const host = createFakeExtensionHost({
				cwd,
				modelRegistry: createFakeRegistry([
					fakeModel("openai", "gpt-4.1"),
					fakeModel("anthropic", "claude-sonnet-4-5"),
					fakeModel("anthropic", "claude-opus-4-5"),
				]),
			});
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion")?.handler;
			if (!handler) throw new Error("expected /fusion command");
			await handler("on", host.ctx);
			if (host.notifications.some((note) => note.text.includes("No fusion setup"))) {
				throw new Error(`forced mode rejected config panel: ${host.notifications.map((n) => n.text).join(" | ")}`);
			}
			const fusionEntries = host.entries.filter((entry) => entry.customType === "fusion-state");
			const persisted = fusionEntries[fusionEntries.length - 1]?.data as
				| { selectedIds?: string[]; mode?: string }
				| undefined;
			eq(persisted?.mode, "forced", "persisted forced mode");
			eq(persisted?.selectedIds, [], "config stays the panel source until /fusion-setup");
			if (!host.notifications.some((note) => note.text.includes("Fusion forced") && note.text.includes("2 panel"))) {
				throw new Error(`expected forced footer from defaultPanel: ${host.notifications.map((n) => n.text).join(" | ")}`);
			}
		},
	);
});

test("/fusion on toast matches the exact footer status (Bug #4)", async () => {
	await withProjectConfig(
		{
			defaultPanel: "quality",
			panels: {
				quality: {
					models: ["test/a", "test/b"],
					judge: "test/judge",
					panelReasoning: "high",
					judgeReasoning: "xhigh",
				},
			},
			panelTools: "readonly",
			maxToolCalls: 7,
			footerDisplay: "full",
		},
		async (cwd) => {
			const host = createFakeExtensionHost({
				cwd,
				modelRegistry: createFakeRegistry([
					fakeModel("test", "a"),
					fakeModel("test", "b"),
					fakeModel("test", "judge"),
				]),
			});
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion")?.handler;
			if (!handler) throw new Error("expected /fusion command");
			await handler("on", host.ctx);

			const expected =
				"Fusion forced • named panel quality • 2 panel • panel reasoning high • judge reasoning xhigh • judge test/judge • tools: readonly·7";
			eq(host.statuses.at(-1), { key: "fusion", text: expected }, "footer status matches canonical display");
			eq(host.notifications.at(-1)?.text, expected, "toast uses the exact same footer status");
			eq(host.notifications.at(-1)?.level, "info", "toast level is info");
		},
	);
});

test("forced input uses fusion.json when session stored mode only", async () => {
	await withProjectConfig(
		{
			panel: ["openai/gpt-4.1", "anthropic/claude-sonnet-4-5"],
			judge: "anthropic/claude-opus-4-5",
		},
		async (cwd) => {
			const host = createFakeExtensionHost({ cwd });
			host.entries.push({
				customType: "fusion-state",
				data: { selectedIds: [], mode: "forced" },
			});
			registerFusionExtension(host.pi);
			const result = await host.emit("input", {
				source: "user",
				text: "hello",
				images: undefined,
			});
			eq((result as { action?: string }).action, "transform", "forced mode with config panel transforms input");
			if (!(result as { text?: string }).text?.includes("hello")) {
				throw new Error("expected transformed input to retain prompt");
			}
		},
	);
});

test("/fusion --panel fast on rejects the mode-command conflict without mutating session mode", async () => {
	const host = createFakeExtensionHost();
	host.entries.push({
		customType: "fusion-state",
		data: { selectedIds: [], mode: "available" },
	});
	registerFusionExtension(host.pi);
	const handler = host.commands.get("fusion")?.handler;
	if (!handler) throw new Error("expected /fusion command");
	await handler("--panel fast on", host.ctx);

	eq(host.entries.length, 1, "mode conflict does not persist state");
	eq(
		(host.entries[0].data as { mode?: string }).mode,
		"available",
		"session mode remains unchanged",
	);
	const last = host.notifications.at(-1);
	eq(last?.level, "warning", "conflict reports a warning");
	eq(
		last?.text,
		"--panel <name> requires a prompt and cannot be combined with mode commands (on/available/off).",
		"conflict explains the unsupported combination",
	);
});

test("/fusion-setup is rejected in RPC mode", async () => {
	const host = createFakeExtensionHost({ mode: "rpc", hasUI: true });
	registerFusionExtension(host.pi);
	const handler = host.commands.get("fusion-setup")?.handler;
	if (!handler) throw new Error("expected /fusion-setup command");
	await handler("", host.ctx);
	eq(host.notifications.at(-1)?.text, "fusion-setup requires interactive TUI mode", "RPC mode rejected");
	eq(host.notifications.at(-1)?.level, "error", "RPC rejection is an error");
});

test("fusion tool returns isError when mode is off and tool_call blocks the call", async () => {
	const model = fakeModel("test", "model");
	const registry = createFakeRegistry([model]);
	const host = createFakeExtensionHost({ model, modelRegistry: registry });
	host.entries.push({
		customType: "fusion-state",
		data: { selectedIds: ["test/model"], mode: "off" },
	});
	registerFusionExtension(host.pi);
	const tool = host.tools.get("fusion");
	if (!tool) throw new Error("expected fusion tool");
	const result = await tool.execute(
		"call-1",
		{ prompt: "hello" },
		undefined,
		undefined,
		host.ctx as never,
	) as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
		details: { status?: string; error?: string };
	};
	eq(result.isError, true, "disabled tool result is marked isError");
	eq(result.details.status, "error", "disabled tool details report error");
	eq(result.details.error, "fusion disabled", "disabled tool error message");
	const payload = JSON.parse(result.content[0]?.text ?? "{}") as { error?: string };
	eq(payload.error, "fusion disabled", "content JSON reports fusion disabled");
	eq(registry.calls.length, 0, "disabled tool never calls a provider");

	const blocked = await host.emit("tool_call", { toolName: "fusion" }) as { block?: boolean; reason?: string };
	eq(blocked.block, true, "tool_call blocks fusion while off");
	if (!blocked.reason?.includes("Fusion is off")) {
		throw new Error(`expected off reason, got: ${blocked.reason}`);
	}
});

test("agent_settled warns when a named panel is unused and suppresses the warning on abort", async () => {
	await withProjectConfig(
		{
			panels: {
				fast: { models: ["test/a"] },
			},
		},
		async (cwd) => {
			const model = fakeModel("test", "a");
			const registry = createFakeRegistry([model]);
			const host = createFakeExtensionHost({ cwd, model, modelRegistry: registry });
			registerFusionExtension(host.pi);
			const fusion = host.commands.get("fusion")?.handler;
			if (!fusion) throw new Error("expected /fusion command");

			await fusion("--panel fast explain this", host.ctx);
			await host.emit("agent_start", {});
			await host.emit("agent_settled", { aborted: false });
			const warnings = () =>
				host.notifications.filter((n) => n.text.includes('Named panel "fast" was not used'));
			eq(warnings().length, 1, "unused named panel warns after a normal settle");
			eq(warnings()[0].level, "warning", "unused panel warning level");

			await fusion("--panel fast explain this", host.ctx);
			await host.emit("agent_start", {});
			await host.emit("agent_settled", { aborted: true });
			eq(warnings().length, 1, "aborted settle suppresses the warning");
			await host.emit("agent_settled", { aborted: false });
			eq(warnings().length, 1, "aborted settle still cleared the pending panel");
		},
	);
});

test("/fusion-report renders failed diagnostics on partial panel failure", async () => {
	await withProjectConfig(
		{
			panel: ["test/a", "test/b"],
			judge: "test/a",
		},
		async (cwd) => {
			const modelA = fakeModel("test", "a");
			const modelB = fakeModel("test", "b");
			const registry = createFakeRegistry([modelA, modelB], {
				onStreamSimple: (model) => {
					if (model.id === "a") {
						return assistantMessage(model, "good answer", "stop", createFakeUsage());
					}
					return assistantMessage(
						model,
						"",
						"length",
						createFakeUsage({ input: 11, output: 22, reasoning: 3, totalTokens: 33 }),
					);
				},
			});
			const host = createFakeExtensionHost({
				cwd,
				model: modelA,
				modelRegistry: registry,
			});
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion-report")?.handler;
			if (!handler) throw new Error("expected /fusion-report command");
			await handler("explain", host.ctx);

			const report = host.editorText;
			if (!report) throw new Error("expected report in editor");
			if (!report.includes("**Failed models:**")) throw new Error("missing failed models section");
			if (!report.includes("test/b — empty response")) throw new Error("missing failed model detail");
			if (!report.includes("stop: length | truncated: yes | tokens: in 11, out 22, reasoning 3")) {
				throw new Error(`missing failed diagnostics: ${report}`);
			}
			if (!report.includes("## Panel Responses") || !report.includes("good answer")) {
				throw new Error("missing successful panel response");
			}
			eq(
				host.notifications.at(-1)?.text,
				"Fusion diagnostic report prefilled in editor.",
				"partial failure still reports success toast",
			);
		},
	);
});

test("/fusion-report renders full diagnostics and error toast on total panel failure", async () => {
	await withProjectConfig(
		{
			panel: ["test/a", "test/b"],
			judge: "test/a",
		},
		async (cwd) => {
			const modelA = fakeModel("test", "a");
			const modelB = fakeModel("test", "b");
			const registry = createFakeRegistry([modelA, modelB], {
				onStreamSimple: (model) =>
					assistantMessage(
						model,
						"",
						"length",
						createFakeUsage({ input: 5, output: 9, totalTokens: 14 }),
					),
			});
			const host = createFakeExtensionHost({
				cwd,
				model: modelA,
				modelRegistry: registry,
			});
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion-report")?.handler;
			if (!handler) throw new Error("expected /fusion-report command");
			await handler("explain", host.ctx);

			const report = host.editorText;
			if (!report) throw new Error("expected total failure report in editor");
			if (!report.includes("# Fusion Report (failed)")) throw new Error("missing failed header");
			if (!report.includes("**Error:** all panel models failed")) throw new Error("missing error line");
			if (!report.includes("**Failed models:**")) throw new Error("missing failed models section");
			if (!report.includes("test/a — empty response") || !report.includes("test/b — empty response")) {
				throw new Error("missing per-model failure lines");
			}
			if (!report.includes("truncated: yes") || !report.includes("tokens: in 5, out 9")) {
				throw new Error("missing truncation/usage diagnostics");
			}
			eq(
				host.notifications.at(-1)?.text,
				"Fusion report failed — diagnostic report prefilled in editor.",
				"total failure notifies with the diagnostic toast",
			);
			eq(host.notifications.at(-1)?.level, "error", "total failure toast is an error");
		},
	);
});

test("/fusion-report reports pre-run errors without prefilling a report", async () => {
	await withProjectConfig(
		{
			panel: ["test/a"],
			judge: "test/a",
		},
		async (cwd) => {
			const modelA = fakeModel("test", "a");
			const registry = createFakeRegistry([modelA]);
			const host = createFakeExtensionHost({ cwd, model: modelA, modelRegistry: registry });
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion-report")?.handler;
			if (!handler) throw new Error("expected /fusion-report command");
			await handler("--panel missing explain", host.ctx);

			eq(host.editorText, undefined, "pre-run error does not prefill a report");
			eq(host.notifications.at(-1)?.level, "error", "pre-run error is an error toast");
			if (!host.notifications.at(-1)?.text.includes('Named panel "missing" is not configured.')) {
				throw new Error(`unexpected pre-run error: ${host.notifications.at(-1)?.text}`);
			}
		},
	);
});

test("/fusion-status reflects mode-only forced state and fusion.json panel", async () => {
	await withProjectConfig(
		{
			panel: ["test/a", "test/b"],
			judge: "test/j",
		},
		async (cwd) => {
			const host = createFakeExtensionHost({
				cwd,
				modelRegistry: createFakeRegistry([
					fakeModel("test", "a"),
					fakeModel("test", "b"),
					fakeModel("test", "j"),
				]),
			});
			host.entries.push({
				customType: "fusion-state",
				data: { selectedIds: [], mode: "forced" },
			});
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion-status")?.handler;
			if (!handler) throw new Error("expected /fusion-status command");
			await handler("", host.ctx);

			const summary = host.notifications.at(-1)?.text ?? "";
			for (const line of [
				"Mode: forced",
				"Panel: test/a, test/b  (from fusion.json)",
				"Judge: test/j",
				"Fusion status: full",
			]) {
				if (!summary.includes(line)) throw new Error(`missing status line ${line}: ${summary}`);
			}
			eq(
				host.statuses.at(-1),
				{ key: "fusion", text: "Fusion forced • 2 panel • judge test/j" },
				"status refresh publishes forced config footer",
			);
		},
	);
});

test("/fusion-status falls back to current model when configured judge is removed", async () => {
	await withProjectConfig(
		{
			panel: ["test/a", "test/b"],
			judge: "removed/judge",
		},
		async (cwd) => {
			const current = fakeModel("test", "current");
			const host = createFakeExtensionHost({
				cwd,
				model: current,
				modelRegistry: createFakeRegistry([fakeModel("test", "a"), fakeModel("test", "b"), current]),
			});
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion-status")?.handler;
			if (!handler) throw new Error("expected /fusion-status command");
			await handler("", host.ctx);

			const summary = host.notifications.at(-1)?.text ?? "";
			if (!summary.includes("Judge: test/current")) {
				throw new Error(`expected fallback judge in /fusion-status, got: ${summary}`);
			}
		},
	);
});

test("pending panel is session-bound, agent-bound, and consumed once", () => {
	let pending: PendingPanelSelection | undefined = armPendingPanel("fast", "session-a");
	eq(consumePendingPanel(pending, "session-a"), { panelName: undefined, pending }, "not consumed before agent start");
	pending = activatePendingPanel(pending, "session-a");
	eq(consumePendingPanel(pending, "session-b"), { panelName: undefined, pending }, "other session cannot consume");
	eq(consumePendingPanel(pending, "session-a"), { panelName: "fast", pending: undefined }, "matching run consumes once");
	eq(clearPendingPanel(pending, "session-b"), pending, "other session cannot clear");
	eq(clearPendingPanel(pending, "session-a"), undefined, "matching session clears");
});

test("lifecycle refresh publishes and clears only Fusion's keyed status", async () => {
	await withEmptyAgentDir(async () => {
		let footerCalls = 0;
		const host = createFakeExtensionHost({
			ui: {
				setFooter() {
					footerCalls++;
				},
			},
		});
		host.entries.push({
			customType: "fusion-state",
			data: {
				selectedIds: ["anthropic/claude-sonnet-4-5"],
				judgeId: "anthropic/claude-opus-4-5",
				footerDisplay: "full",
				panelReasoning: "high",
				judgeReasoning: "xhigh",
			},
		});
		registerFusionExtension(host.pi);
		await host.emit("session_start", {});
		eq(
			host.statuses.at(-1),
			{ key: "fusion", text: "Fusion available • 1 panel" },
			"session refresh publishes Fusion status",
		);
		eq(footerCalls, 0, "Fusion never replaces Pi's footer renderer");

		host.entries.length = 0;
		await host.emit("session_tree", {});
		eq(host.statuses.at(-1), { key: "fusion", text: undefined }, "missing state clears stale Fusion status");
		eq(footerCalls, 0, "clearing status does not replace Pi's footer renderer");
	});
});

// ---------------------------------------------------------------------------
// Fix-3 regressions
// ---------------------------------------------------------------------------

test("/fusion-setup save while off persists profile, tool override, and explicit reasoning", async () => {
	await withProjectConfig(
		{
			panels: {
				quality: {
					models: ["test/a", "test/b"],
					judge: "test/a",
					panelReasoning: "high",
					judgeReasoning: "xhigh",
				},
			},
			panelTools: "readonly",
		},
		async (cwd) => {
			const modelA = fakeModel("test", "a");
			const modelB = fakeModel("test", "b");
			const registry = createFakeRegistry([modelA, modelB]);
			const savedState = {
				selectedIds: new Set(["test/a", "test/b"]),
				judgeId: "test/a",
				profileName: "quality",
				mode: "off" as const,
				enabled: false,
				panelTools: "none" as const,
				panelToolsExplicit: true,
				panelReasoning: undefined,
				judgeReasoning: undefined,
				panelReasoningExplicit: true,
				judgeReasoningExplicit: true,
				maxToolCalls: 16,
				toolsConsented: false,
				footerDisplay: "full" as const,
			};
			const host = createFakeExtensionHost({
				cwd,
				model: modelA,
				modelRegistry: registry,
				ui: {
					custom: async () => savedState as never,
				},
			});
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion-setup")?.handler;
			if (!handler) throw new Error("expected /fusion-setup command");
			await handler("", host.ctx);

			const restored = restoreSessionState(host.ctx);
			if (!restored) throw new Error("expected persisted session state");
			eq(restored.mode, "off", "saving while off keeps mode off");
			eq(restored.profileName, "quality", "profile provenance is persisted");
			eq(restored.panelTools, "none", "explicit none tool override is persisted");
			eq(restored.panelToolsExplicit, true, "panelToolsExplicit is persisted");
			eq(restored.panelReasoning, undefined, "cleared panel reasoning stays cleared");
			eq(restored.panelReasoningExplicit, true, "panelReasoningExplicit is persisted");
			eq(restored.judgeReasoning, undefined, "cleared judge reasoning stays cleared");
			eq(restored.judgeReasoningExplicit, true, "judgeReasoningExplicit is persisted");

			const display = resolveDisplayState(host.ctx);
			eq(display.mode, "off", "display state stays off");
			eq(display.profileName, "quality", "display state exposes the named profile");
			eq(host.statuses.at(-1), { key: "fusion", text: "Fusion off" }, "footer renders Fusion off");
		},
	);
});

test("consuming a pending named panel inside the fusion tool suppresses the unused-panel warning", async () => {
	await withProjectConfig(
		{
			panels: {
				fast: { models: ["test/a"], judge: "test/a" },
			},
		},
		async (cwd) => {
			const model = fakeModel("test", "a");
			const registry = createFakeRegistry([model]);
			const host = createFakeExtensionHost({ cwd, model, modelRegistry: registry });
			registerFusionExtension(host.pi);
			const fusionCommand = host.commands.get("fusion")?.handler;
			if (!fusionCommand) throw new Error("expected /fusion command");
			const tool = host.tools.get("fusion");
			if (!tool) throw new Error("expected fusion tool");

			await fusionCommand("--panel fast explain this", host.ctx);
			await host.emit("agent_start", {});
			const result = await tool.execute(
				"call-panel",
				{ prompt: "explain this" },
				undefined,
				undefined,
				host.ctx as never,
			) as { details: { panel_profile?: string } };
			eq(result.details.panel_profile, "fast", "pending named panel reached the fusion run");

			await host.emit("agent_settled", { aborted: false });
			const warnings = host.notifications.filter((n) =>
				n.text.includes('Named panel "fast" was not used'),
			);
			eq(warnings.length, 0, "consumed panel must not trigger the unused-panel warning");
		},
	);
});

test("/fusion-report sanitizes provider errors on total failure without leaking raw payloads", async () => {
	await withProjectConfig(
		{
			panel: ["test/a", "test/b"],
			judge: "test/a",
		},
		async (cwd) => {
			const secret = "PRIVATE-PROMPT-MARKER-7731";
			const rawPayload = "sk-live-provider-secret";
			const modelA = fakeModel("test", "a");
			const modelB = fakeModel("test", "b");
			const registry = createFakeRegistry([modelA, modelB], {
				onStreamSimple: () => {
					throw new Error(`429 rate limit exceeded; echoed ${secret} ${rawPayload}`);
				},
			});
			const host = createFakeExtensionHost({ cwd, model: modelA, modelRegistry: registry });
			registerFusionExtension(host.pi);
			const handler = host.commands.get("fusion-report")?.handler;
			if (!handler) throw new Error("expected /fusion-report command");
			await handler("explain", host.ctx);

			const report = host.editorText;
			if (!report) throw new Error("expected failure report in editor");
			if (!report.includes("# Fusion Report (failed)")) throw new Error("missing failed header");
			if (!report.includes("test/a — rate limited (429)") || !report.includes("test/b — rate limited (429)")) {
				throw new Error(`expected sanitized per-model errors: ${report}`);
			}
			if (report.includes(secret)) throw new Error("report leaked the prompt marker");
			if (report.includes(rawPayload)) throw new Error("report leaked the raw provider payload");
			eq(
				host.notifications.at(-1)?.text,
				"Fusion report failed — diagnostic report prefilled in editor.",
				"total provider failure notifies with the diagnostic toast",
			);
		},
	);
});
