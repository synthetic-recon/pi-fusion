/**
 * Tests for pi-fusion pipeline helpers.
 */

import type { AssistantMessage, Context, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compactFusionToolText,
	emptyPanelError,
	parseFusionAnalysis,
	resolveFusionSelection,
	resolvePanelReasoning,
	runFusion,
} from "../fusion.ts";
import { buildPanelSystemPrompt } from "../llm.ts";
import type { Api, Model, ThinkingLevel, Usage } from "../types.ts";
import { createFakeRegistry, createFakeUsage, eq, fakeModel, test, withEmptyAgentDir } from "./_harness.ts";

test("parseFusionAnalysis defaults missing arrays to empty", () => {
	const parsed = parseFusionAnalysis({ consensus: ["agreed"] });
	eq(parsed, {
		consensus: ["agreed"],
		contradictions: [],
		partial_coverage: [],
		unique_insights: [],
		blind_spots: [],
	}, "missing arrays default to []");
	eq(parseFusionAnalysis("not an object"), undefined, "non-object is unparseable");
	eq(parseFusionAnalysis(undefined), undefined, "missing JSON is unparseable");
	eq(parseFusionAnalysis({}), undefined, "empty object is not analysis");
	eq(parseFusionAnalysis({ foo: 1 }), undefined, "unrelated object is not analysis");
	eq(parseFusionAnalysis({ consensus: "string" }), undefined, "non-array analysis key is not analysis");
});

test("compactFusionToolText returns analysis plus excerpts, not full panel text", () => {
	const long = "PANEL-FULL-".repeat(80);
	const text = compactFusionToolText({
		status: "ok",
		analysis: { consensus: ["agreed"], contradictions: [], partial_coverage: [], unique_insights: [], blind_spots: [] },
		responses: [{ model: "a/m", content: long }],
		panel_models: ["a/m"],
		judge_model: "a/j",
	});
	if (!text.includes("agreed")) throw new Error("expected analysis in tool result");
	if (!text.includes("excerpts")) throw new Error("expected excerpts key");
	if (text.includes(long)) throw new Error("tool result must not include full panel answer");
	if (!text.includes("…")) throw new Error("expected truncated excerpt");
});

test("compactFusionToolText passes through a lone unjudged panel response", () => {
	const long = "PANEL-FULL-".repeat(80);
	const text = compactFusionToolText({
		status: "ok",
		responses: [{ model: "a/m", content: long }],
		panel_models: ["a/m"],
		judge_model: "a/j",
	});
	if (!text.includes(long)) throw new Error("single unjudged response must be returned in full");
});

test("emptyPanelError treats non-empty content as success", () => {
	eq(emptyPanelError("a real answer", false), undefined, "normal");
	eq(emptyPanelError("a real answer", true), undefined, "non-empty even if capped");
});

test("emptyPanelError flags blank/whitespace output as a failure", () => {
	eq(emptyPanelError("", false), "empty response", "empty");
	eq(emptyPanelError("   \n\t ", false), "empty response", "whitespace only");
});

test("emptyPanelError attributes a capped empty to the loop guard/budget", () => {
	eq(emptyPanelError("", true), "no text answer (tool-call budget or loop guard hit)", "capped + empty");
});

// ---------------------------------------------------------------------------
// Stream-backed registry helpers
// ---------------------------------------------------------------------------

type StreamHandler = (
	model: Model<Api>,
	context: Context,
	options?: ModelsSimpleStreamOptions,
) => AssistantMessage;

function reply(
	model: Model<Api>,
	text: string,
	stopReason: AssistantMessage["stopReason"] = "stop",
	usage: Usage = createFakeUsage(),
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

function textReply(
	text: string,
	stopReason: AssistantMessage["stopReason"] = "stop",
	usage?: Usage,
): StreamHandler {
	return (model) => reply(model, text, stopReason, usage);
}

function scriptedRegistry(
	models: Model<Api>[],
	script: Record<string, StreamHandler[]>,
	unauthed: Set<string> = new Set(),
) {
	const queues = new Map<string, StreamHandler[]>();
	for (const [key, handlers] of Object.entries(script)) queues.set(key, [...handlers]);
	return createFakeRegistry(models, {
		unauthed,
		onStreamSimple(model, context, options) {
			const key = `${model.provider}/${model.id}`;
			const queue = queues.get(key);
			if (!queue || queue.length === 0) throw new Error(`unexpected model call: ${key}`);
			return queue.shift()!(model, context, options);
		},
	});
}

const JUDGE_JSON = JSON.stringify({
	consensus: ["both agree"],
	contradictions: [],
	partial_coverage: [],
	unique_insights: [],
	blind_spots: [],
});

function trustedProjectConfig(config: object = {}): string {
	const cwd = mkdtempSync(join(tmpdir(), "pi-fusion-test-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "fusion.json"), JSON.stringify(config));
	return cwd;
}

async function withRunConfig(
	config: object,
	fn: (cwd: string) => Promise<void>,
): Promise<void> {
	const cwd = trustedProjectConfig(config);
	try {
		await withEmptyAgentDir(() => fn(cwd));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

test("selection preview exposes named panel metadata from the shared boundary", async () => {
	const named = fakeModel("named", "ready");
	const result = await resolveFusionSelection(
		{
			panels: { quality: { models: ["named/ready"], judge: "named/ready" } },
			defaultPanel: "quality",
		},
		createFakeRegistry([named]),
		undefined,
		{},
	);

	if (!result.ok) throw new Error(`unexpected selection failure: ${result.result.details.error}`);
	eq(result.resolution.profileName, "quality", "preview reports named panel");
	eq(result.resolution.source, "default", "preview reports default source");
});

test("one-shot named panel reasoning does not inherit a saved session profile", async () => {
	const named = fakeModel("named", "ready", { reasoning: true });
	const result = await resolveFusionSelection(
		{
			panelReasoning: "low",
			judgeReasoning: "medium",
			panels: {
				quality: {
					models: ["named/ready"],
					judge: "named/ready",
					panelReasoning: "xhigh",
				},
			},
		},
		createFakeRegistry([named]),
		undefined,
		{
			panel_profile: "quality",
			panel_reasoning: "minimal",
			judge_reasoning: "high",
		},
	);

	if (!result.ok) throw new Error(`unexpected selection failure: ${result.result.details.error}`);
	eq(result.config.panelReasoning, "xhigh", "explicit named panel keeps its own panel effort");
	eq(result.config.judgeReasoning, "medium", "explicit named panel inherits top-level judge effort");
});

test("strict named panel failure is structured and performs no provider calls", async () => {
	const locked = fakeModel("named", "locked");
	const registry = scriptedRegistry([locked], {}, new Set(["named/locked"]));

	const result = await resolveFusionSelection(
		{ panels: { quality: { models: ["named/locked"] } } },
		registry,
		undefined,
		{ panel_profile: "quality" },
	);

	if (result.ok) throw new Error("expected strict selection failure");
	eq(result.result.details.status, "error", "failure is a Fusion error result");
	eq(result.result.details.panel_profile, "quality", "failure identifies requested panel");
	eq(result.result.details.responses, [], "failure has no model responses");
	eq(registry.calls.length, 0, "strict failure makes no provider calls");
});

test("zero-auth default falls through to legacy with warnings and no auto substitution", async () => {
	const locked = fakeModel("named", "locked");
	const legacy = fakeModel("legacy", "ready");
	const result = await resolveFusionSelection(
		{
			panel: ["legacy/ready"],
			judge: "legacy/ready",
			panels: { quality: { models: ["named/locked"] } },
			defaultPanel: "quality",
		},
		createFakeRegistry([locked, legacy], { unauthed: new Set(["named/locked"]) }),
		undefined,
		{},
	);

	if (!result.ok) throw new Error(`unexpected selection failure: ${result.result.details.error}`);
	eq(result.resolution.panel.map((m) => `${m.provider}/${m.id}`), ["legacy/ready"], "legacy panel is recovered");
	eq(result.resolution.profileName, undefined, "failed default is not reported as active");
	if (!result.resolution.warnings.some((warning) => warning.includes("quality") && warning.includes("no authed models"))) {
		throw new Error(`missing default fallback warning: ${result.resolution.warnings.join("; ")}`);
	}
});

test("panel reasoning support is resolved deterministically in panel order", () => {
	const supported = fakeModel("openai", "reasoner", {
		reasoning: true,
		thinkingLevelMap: { max: "max" },
	});
	const unsupported = fakeModel("plain", "model", {
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh" },
	});
	const result = resolvePanelReasoning([supported, unsupported], "max");

	eq(result.effective, {
		"openai/reasoner": "max",
		"plain/model": null,
	}, "effective reasoning is recorded per model");
	eq(result.warnings, [
		"Reasoning max is not supported by plain/model; running that model without requested reasoning.",
	], "warnings follow panel order before concurrent calls");
});

test("runFusion dispatches max per model and preserves warning order", async () => {
	const provider = "fusion-max";
	const panelMax = fakeModel(provider, "panel-max", { reasoning: true, thinkingLevelMap: { max: "max" } });
	const panelLower = fakeModel(provider, "panel-lower", { reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } });
	const judgeMax = fakeModel(provider, "judge-max", { reasoning: true, thinkingLevelMap: { max: "max" } });

	const seen: Array<{ model: string; reasoning: ThinkingLevel | undefined }> = [];
	const record = (text: string): StreamHandler => (model, _context, options) => {
		seen.push({ model: model.id, reasoning: options?.reasoning });
		return reply(model, text);
	};
	const registry = scriptedRegistry(
		[panelMax, panelLower, judgeMax],
		{
			[`${provider}/panel-max`]: [record("supported panel answer")],
			[`${provider}/panel-lower`]: [record("lower-ceiling panel answer")],
			[`${provider}/judge-max`]: [record(JUDGE_JSON)],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{
				analysis_models: [`${provider}/panel-max`, `${provider}/panel-lower`],
				model: `${provider}/judge-max`,
				panel_reasoning: "max",
				judge_reasoning: "max",
			},
			{} as any,
			false,
			undefined,
		);

		eq(seen, [
			{ model: "panel-max", reasoning: "max" },
			{ model: "panel-lower", reasoning: undefined },
			{ model: "judge-max", reasoning: "max" },
		], "panel and judge calls receive only supported max reasoning");
		eq(result.details.responses.map((response) => response.model), [
			`${provider}/panel-max`,
			`${provider}/panel-lower`,
		], "successful responses retain configured panel order");
		eq(result.details.panel_reasoning, {
			requested: "max",
			effective: {
				[`${provider}/panel-max`]: "max",
				[`${provider}/panel-lower`]: null,
			},
		}, "panel diagnostics record supported and omitted max");
		eq(result.details.judge_reasoning, {
			requested: "max",
			effective: "max",
		}, "judge diagnostics record supported max");
		eq(result.details.warnings, [
			`Reasoning max is not supported by ${provider}/panel-lower; running that model without requested reasoning.`,
		], "only the lower-ceiling panel warns");
	});
});

test("single panel success skips unsupported max judge without warning", async () => {
	const provider = "fusion-skip";
	const panel = fakeModel(provider, "panel");
	const judge = fakeModel(provider, "judge-lower", { reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } });
	const seen: string[] = [];
	const registry = scriptedRegistry(
		[panel, judge],
		{
			[`${provider}/panel`]: [
				(model) => {
					seen.push(model.id);
					return reply(model, "only panel answer");
				},
			],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"single",
			true,
			{
				analysis_models: [`${provider}/panel`],
				model: `${provider}/judge-lower`,
				judge_reasoning: "max",
			},
			{} as any,
			false,
			undefined,
		);

		eq(seen, ["panel"], "judge provider is never called");
		eq(result.details.judge_reasoning, undefined, "skipped judge has no reasoning diagnostics");
		eq(result.details.warnings, undefined, "skipped unsupported judge does not warn");
		if (!result.content[0]?.text.includes("only panel answer")) {
			throw new Error("single unjudged panel answer must pass through the tool result");
		}
	});
});

test("runFusion surfaces judge JSON failure instead of silent ok analysis", async () => {
	const provider = "fusion-judge-fail";
	const panelA = fakeModel(provider, "panel-a");
	const panelB = fakeModel(provider, "panel-b");
	const judge = fakeModel(provider, "judge");
	const registry = scriptedRegistry(
		[panelA, panelB, judge],
		{
			[`${provider}/panel-a`]: [textReply("first panel answer that is long enough to be excerpted in the tool result")],
			[`${provider}/panel-b`]: [textReply("second panel answer that is long enough to be excerpted in the tool result")],
			// The judge is retried once with a stricter prompt, so script two non-JSON replies.
			[`${provider}/judge`]: [
				textReply("the judge said words but not JSON"),
				textReply("still words, still not JSON"),
			],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{
				analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`],
				model: `${provider}/judge`,
			},
			{} as any,
			false,
			undefined,
		);

		eq(result.details.status, "ok", "panel success is still ok");
		eq(result.details.analysis, undefined, "unparseable judge has no analysis");
		eq(result.details.failure_reason, "unexpected_error", "judge failure is classified");
		if (!result.details.warnings?.some((w) => w.includes("unparseable"))) {
			throw new Error(`expected unparseable warning: ${result.details.warnings?.join("; ")}`);
		}
		const toolText = result.content[0]?.text ?? "";
		if (/"responses"\s*:/.test(toolText)) throw new Error("tool result should use excerpts, not full responses");
		if (!toolText.includes("excerpts")) throw new Error("expected excerpts in tool result");
		if (!toolText.includes("failure_reason")) throw new Error("tool result should surface failure_reason");
		eq(result.details.responses.length, 2, "details still keep full panel answers for /fusion-report");
	});
});

test("judge retry keeps configured reasoning and carries the strict JSON instruction", async () => {
	const provider = "fusion-judge-retry";
	const panelA = fakeModel(provider, "panel-a");
	const panelB = fakeModel(provider, "panel-b");
	const judge = fakeModel(provider, "judge", { reasoning: true, thinkingLevelMap: { high: "high" } });

	const judgeCalls: Array<{ reasoning: ThinkingLevel | undefined; userText: string }> = [];
	const recordJudge = (text: string): StreamHandler => (model, context, options) => {
		judgeCalls.push({
			reasoning: options?.reasoning,
			userText: String((context.messages[0] as { content?: unknown } | undefined)?.content ?? ""),
		});
		return reply(model, text);
	};
	const registry = scriptedRegistry(
		[panelA, panelB, judge],
		{
			[`${provider}/panel-a`]: [textReply("first panel answer")],
			[`${provider}/panel-b`]: [textReply("second panel answer")],
			[`${provider}/judge`]: [
				recordJudge("I think they mostly agree."),
				recordJudge(JSON.stringify({ consensus: ["both agree"] })),
			],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{
				analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`],
				model: `${provider}/judge`,
				judge_reasoning: "high",
			},
			{} as any,
			false,
			undefined,
		);

		eq(judgeCalls.map((c) => c.reasoning), ["high", "high"], "both judge attempts receive the configured level");
		if (judgeCalls[0]?.userText.includes("CRITICAL: Output must be exactly one JSON object")) {
			throw new Error("first judge attempt should use the normal prompt");
		}
		if (!judgeCalls[1]?.userText.includes("CRITICAL: Output must be exactly one JSON object")) {
			throw new Error("retry user message must carry the strict JSON instruction");
		}
		eq(result.details.analysis?.consensus, ["both agree"], "retry analysis is used");
		eq(result.details.judge_reasoning, { requested: "high", effective: "high" }, "diagnostics match what was sent");
		eq(result.details.failure_reason, undefined, "successful retry is not a failure");
	});
});

test("panel system prompt states the configured budget and asks for a concise lead", () => {
	const prompt = buildPanelSystemPrompt(8192, false);
	if (!prompt.includes("8192")) throw new Error("prompt must state the configured budget");
	if (prompt.includes("2048")) throw new Error("prompt must not hardcode the default budget");
	if (!prompt.includes("reasoning tokens may share this cap")) throw new Error("prompt must reserve budget for visible answer text");
	if (!/verdict or direct answer/i.test(prompt)) throw new Error("prompt must ask for a verdict/direct answer first");
	if (!/comfortably below the cap/i.test(prompt)) throw new Error("prompt must ask to stay well under the cap");
	if (!prompt.includes('"OK"')) throw new Error("prompt must honor exact short-format requests");
	if (!/do not claim to have counted tokens precisely/i.test(prompt)) throw new Error("prompt must not promise precise token counting");

	const toolsPrompt = buildPanelSystemPrompt(1024, true);
	if (!toolsPrompt.includes("1024")) throw new Error("tool variant must also state the budget");
	if (!toolsPrompt.includes("access to tools")) throw new Error("tool variant must retain its tool instructions");
});

test("panel prompt reflects the configured budget and successful responses carry numeric diagnostics", async () => {
	const provider = "fusion-budget";
	const panelA = fakeModel(provider, "panel-a");
	const panelB = fakeModel(provider, "panel-b");
	const judge = fakeModel(provider, "judge");
	const panelAUsage = createFakeUsage({ input: 111, output: 22, cacheRead: 3, cacheWrite: 4, totalTokens: 140 });
	const registry = scriptedRegistry(
		[panelA, panelB, judge],
		{
			[`${provider}/panel-a`]: [textReply("panel a concise verdict", "stop", panelAUsage)],
			[`${provider}/panel-b`]: [textReply("panel b concise verdict")],
			[`${provider}/judge`]: [textReply(JUDGE_JSON)],
		},
	);

	await withRunConfig({ maxPanelOutputTokens: 8192 }, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{ analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`], model: `${provider}/judge` },
			{} as any,
			false,
			undefined,
		);

		const panelCalls = registry.calls.filter((c) => c.model.id !== "judge");
		eq(panelCalls.length, 2, "each panelist is called exactly once (no added retry)");
		eq(registry.calls.length, 3, "one judge call and no extra model calls");
		for (const call of panelCalls) {
			const systemPrompt = call.context.systemPrompt ?? "";
			if (!systemPrompt.includes("8192")) throw new Error(`panel prompt missing configured budget: ${systemPrompt}`);
			if (!/verdict or direct answer/i.test(systemPrompt)) throw new Error("panel prompt must lead with a verdict/direct answer");
		}
		const judgeCall = registry.calls.find((c) => c.model.id === "judge");
		const judgeUserText = String((judgeCall?.context.messages[0] as { content?: unknown } | undefined)?.content ?? "");
		if (judgeUserText.includes("INCOMPLETE")) throw new Error("complete responses must not be flagged incomplete");

		eq(result.details.responses[0]?.content, "panel a concise verdict", "successful text is retained");
		eq(result.details.responses[0]?.diagnostics, {
			stop_reason: "stop",
			truncated: false,
			usage: { input: 111, output: 22, cache_read: 3, cache_write: 4, total: 140 },
		}, "successful response exposes numeric diagnostics");
		const toolText = result.content[0]?.text ?? "";
		if (!toolText.includes('"diagnostics"')) throw new Error("tool result should surface diagnostics");
		if (!toolText.includes('"truncated": false')) throw new Error("tool result should surface the truncated flag");
	});
});

test("length-capped partial text is retained and flagged to the judge without extra calls", async () => {
	const provider = "fusion-truncated";
	const panelA = fakeModel(provider, "panel-a");
	const panelB = fakeModel(provider, "panel-b");
	const judge = fakeModel(provider, "judge");
	const partialA = "Panel A begins an answer but runs out of budget mid-";
	const partialB = "Panel B also runs out before finishing its";
	const registry = scriptedRegistry(
		[panelA, panelB, judge],
		{
			[`${provider}/panel-a`]: [textReply(partialA, "length")],
			[`${provider}/panel-b`]: [textReply(partialB, "length")],
			[`${provider}/judge`]: [textReply(JUDGE_JSON)],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{ analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`], model: `${provider}/judge` },
			{} as any,
			false,
			undefined,
		);

		eq(registry.calls.length, 3, "no retry or extra model call for truncated responses");
		eq(result.details.responses.map((r) => r.content), [partialA, partialB], "partial text is preserved verbatim");
		eq(result.details.responses.map((r) => r.diagnostics?.truncated), [true, true], "both truncations are flagged");
		eq(result.details.responses.map((r) => r.diagnostics?.stop_reason), ["length", "length"], "stop reason is preserved");

		const judgeCall = registry.calls.find((c) => c.model.id === "judge");
		const judgeUserText = String((judgeCall?.context.messages[0] as { content?: unknown } | undefined)?.content ?? "");
		if (!judgeUserText.includes("INCOMPLETE")) throw new Error("judge input must mark truncated responses as incomplete");
		if (!judgeUserText.includes(partialA) || !judgeUserText.includes(partialB)) {
			throw new Error("judge input must keep the partial text");
		}
	});
});

test("a length stop with empty text still exposes stop reason and usage as a failure", async () => {
	const provider = "fusion-empty-length";
	const panelA = fakeModel(provider, "panel-a");
	const panelB = fakeModel(provider, "panel-b");
	const judge = fakeModel(provider, "judge");
	const emptyUsage = createFakeUsage({ input: 500, output: 2048, totalTokens: 2548 });
	const registry = scriptedRegistry(
		[panelA, panelB, judge],
		{
			[`${provider}/panel-a`]: [textReply("", "length", emptyUsage)],
			[`${provider}/panel-b`]: [textReply("panel b real answer")],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{ analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`], model: `${provider}/judge` },
			{} as any,
			false,
			undefined,
		);

		eq(registry.calls.length, 2, "single success skips the judge with no extra call");
		eq(result.details.status, "ok", "one usable answer keeps the run ok");
		eq(result.details.responses.map((r) => r.content), ["panel b real answer"], "only the usable answer reaches responses");
		eq(result.details.failed_models?.length, 1, "the empty length response is a failure");
		eq(result.details.failed_models?.[0]?.error, "empty response", "empty failure reason is retained");
		eq(result.details.failed_models?.[0]?.diagnostics, {
			stop_reason: "length",
			truncated: true,
			usage: { input: 500, output: 2048, cache_read: 0, cache_write: 0, total: 2548 },
		}, "empty failure still exposes stop reason and numeric usage");
	});
});

// ---------------------------------------------------------------------------
// Wave 2: stream options, usage rollup, hard-failure isError, judge truncation
// ---------------------------------------------------------------------------

test("runFusion passes reasoning and cacheRetention none through streamSimple for panel and judge", async () => {
	const provider = "fusion-options";
	const panelA = fakeModel(provider, "panel-a", { reasoning: true, thinkingLevelMap: { high: "high" } });
	const panelB = fakeModel(provider, "panel-b", { reasoning: true, thinkingLevelMap: { high: "high" } });
	const judge = fakeModel(provider, "judge", { reasoning: true, thinkingLevelMap: { high: "high" } });
	const registry = scriptedRegistry(
		[panelA, panelB, judge],
		{
			[`${provider}/panel-a`]: [textReply("answer a")],
			[`${provider}/panel-b`]: [textReply("answer b")],
			[`${provider}/judge`]: [textReply(JUDGE_JSON)],
		},
	);

	await withRunConfig({}, async (cwd) => {
		await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{
				analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`],
				model: `${provider}/judge`,
				panel_reasoning: "high",
				judge_reasoning: "high",
			},
			{} as any,
			false,
			undefined,
		);

		eq(registry.calls.length, 3, "two panel calls and one judge call");
		for (const call of registry.calls) {
			eq(call.options?.reasoning, "high", `${call.model.id} receives requested reasoning`);
			eq(call.options?.cacheRetention, "none", `${call.model.id} disables prompt cache retention`);
		}
	});
});

test("runFusion aggregates usage across panel and judge attempts without leaking rawUsage", async () => {
	const provider = "fusion-usage";
	const panelA = fakeModel(provider, "panel-a");
	const panelB = fakeModel(provider, "panel-b");
	const panelC = fakeModel(provider, "panel-c");
	const judge = fakeModel(provider, "judge");
	const usageFor = (input: number, output: number, totalTokens: number, costIn: number, costOut: number, costTotal: number) =>
		createFakeUsage({
			input,
			output,
			totalTokens,
			cost: { input: costIn, output: costOut, cacheRead: 0, cacheWrite: 0, total: costTotal },
		});
	const registry = scriptedRegistry(
		[panelA, panelB, panelC, judge],
		{
			[`${provider}/panel-a`]: [textReply("answer a", "stop", usageFor(10, 5, 15, 1, 2, 3))],
			[`${provider}/panel-b`]: [textReply("answer b", "stop", usageFor(20, 6, 26, 2, 3, 5))],
			// Failed panelist (empty length stop) still carries usage that must be rolled up.
			[`${provider}/panel-c`]: [textReply("", "length", usageFor(30, 7, 37, 3, 4, 7))],
			[`${provider}/judge`]: [
				textReply("not json yet", "stop", usageFor(40, 8, 48, 4, 5, 9)),
				textReply(JUDGE_JSON, "stop", usageFor(50, 9, 59, 5, 6, 11)),
			],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{
				analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`, `${provider}/panel-c`],
				model: `${provider}/judge`,
			},
			{} as any,
			false,
			undefined,
		);

		eq(result.details.status, "ok", "two successful panelists keep the run ok");
		eq(result.details.failed_models?.map((f) => f.model), [`${provider}/panel-c`], "empty length panelist is failed");
		eq(result.usage, {
			input: 150,
			output: 35,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 185,
			cost: { input: 15, output: 20, cacheRead: 0, cacheWrite: 0, total: 35 },
		}, "usage sums panel (including failed) and both judge attempts with cost");
		if ("rawUsage" in (result.details.responses[0] as object)) {
			throw new Error("rawUsage must not leak onto successful responses");
		}
		if ("rawUsage" in (result.details.failed_models?.[0] as object)) {
			throw new Error("rawUsage must not leak onto failed models");
		}
		if (JSON.stringify(result.details).includes("rawUsage")) {
			throw new Error("serialized details must not contain rawUsage");
		}
	});
});

test("runFusion sets isError on hard failures and omits it when status is ok", async () => {
	await withRunConfig({}, async (cwd) => {
		const provider = "fusion-isfail";
		const panelA = fakeModel(provider, "panel-a");
		const panelB = fakeModel(provider, "panel-b");
		const judge = fakeModel(provider, "judge");
		const failedRegistry = scriptedRegistry(
			[panelA, panelB, judge],
			{
				[`${provider}/panel-a`]: [textReply("", "stop")],
				[`${provider}/panel-b`]: [textReply("", "stop")],
			},
		);
		const failed = await runFusion(
			cwd,
			failedRegistry,
			undefined,
			"compare",
			true,
			{ analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`], model: `${provider}/judge` },
			{} as any,
			false,
			undefined,
		);
		eq(failed.details.status, "error", "all-panel failure is an error result");
		eq(failed.details.failure_reason, "all_panels_failed", "all-panel failure is classified");
		eq(failed.isError, true, "all-panel failure marks the tool call as failed");
		eq(failed.usage, {
			input: 200,
			output: 40,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 240,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}, "all-panel failure still accounts for partial spend");
	});

	await withRunConfig({ panels: { quality: { models: ["locked/x"] } } }, async (cwd) => {
		const locked = fakeModel("locked", "x");
		const registry = scriptedRegistry([locked], {}, new Set(["locked/x"]));
		const strictFailure = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{ panel_profile: "quality" },
			{} as any,
			false,
			undefined,
		);
		eq(strictFailure.details.status, "error", "strict named panel failure is an error result");
		eq(strictFailure.details.panel_profile, "quality", "strict failure identifies the panel");
		eq(strictFailure.isError, true, "strict named panel failure marks the tool call as failed");
		eq(registry.calls.length, 0, "strict failure makes no provider calls");
	});

	await withRunConfig({}, async (cwd) => {
		const provider = "fusion-isok";
		const panelA = fakeModel(provider, "panel-a");
		const panelB = fakeModel(provider, "panel-b");
		const judge = fakeModel(provider, "judge");
		const registry = scriptedRegistry(
			[panelA, panelB, judge],
			{
				[`${provider}/panel-a`]: [textReply("answer a")],
				[`${provider}/panel-b`]: [textReply("answer b")],
				[`${provider}/judge`]: [textReply(JUDGE_JSON)],
			},
		);
		const ok = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{ analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`], model: `${provider}/judge` },
			{} as any,
			false,
			undefined,
		);
		eq(ok.details.status, "ok", "successful run is ok");
		eq(ok.isError, undefined, "ok result omits isError");
		if ("isError" in ok) throw new Error("ok result must not carry isError");
	});
});

test("judge stopping on length surfaces judge diagnostics and a truncation warning", async () => {
	const provider = "fusion-judge-truncated";
	const panelA = fakeModel(provider, "panel-a");
	const panelB = fakeModel(provider, "panel-b");
	const judge = fakeModel(provider, "judge");
	const registry = scriptedRegistry(
		[panelA, panelB, judge],
		{
			[`${provider}/panel-a`]: [textReply("panel a answer")],
			[`${provider}/panel-b`]: [textReply("panel b answer")],
			[`${provider}/judge`]: [
				textReply('{"consensus": [', "length", createFakeUsage({ input: 40, output: 1024, totalTokens: 1064 })),
				textReply('{"consensus": [', "length", createFakeUsage({ input: 60, output: 1024, totalTokens: 1084 })),
			],
		},
	);

	await withRunConfig({}, async (cwd) => {
		const result = await runFusion(
			cwd,
			registry,
			undefined,
			"compare",
			true,
			{ analysis_models: [`${provider}/panel-a`, `${provider}/panel-b`], model: `${provider}/judge` },
			{} as any,
			false,
			undefined,
		);

		eq(result.details.status, "ok", "panel success keeps the run ok");
		eq(result.details.analysis, undefined, "truncated judge has no analysis");
		eq(result.details.failure_reason, "unexpected_error", "judge truncation is classified");
		eq(result.details.judge_diagnostics, {
			stop_reason: "length",
			truncated: true,
			usage: { input: 60, output: 1024, cache_read: 0, cache_write: 0, total: 1084 },
		}, "judge diagnostics expose the truncation");
		if (!result.details.warnings?.some((w) => w.includes("output-token limit") && w.includes("incomplete JSON"))) {
			throw new Error(`expected truncation-specific judge warning: ${result.details.warnings?.join("; ")}`);
		}
		eq(registry.calls.length, 4, "two panel calls plus two judge attempts");
	});
});
