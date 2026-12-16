/**
 * Tests for optional conversation context building.
 */

import { buildFusionTaskText, buildRecentContextFromEntries, normalizeContextTurns } from "../context.ts";
import { test } from "./_harness.ts";

function msg(role: "user" | "assistant" | "tool", text: string) {
	return {
		type: "message",
		message: {
			role,
			content: [{ type: "text", text }],
		},
	};
}

test("normalizeContextTurns defaults and clamps", () => {
	if (normalizeContextTurns(undefined) !== 4) throw new Error("expected default 4");
	if (normalizeContextTurns(0) !== 1) throw new Error("expected min 1");
	if (normalizeContextTurns(99) !== 10) throw new Error("expected max 10");
	if (normalizeContextTurns(2.9) !== 2) throw new Error("expected floor");
});

test("buildRecentContextFromEntries includes last N user turns with assistant replies", () => {
	const entries = [
		msg("user", "u1"),
		msg("assistant", "a1"),
		msg("user", "u2"),
		msg("assistant", "a2"),
		msg("user", "u3"),
	];
	const context = buildRecentContextFromEntries(entries, 2);
	if (!context) throw new Error("expected context");
	if (context.includes("u1")) throw new Error("did not expect oldest turn");
	if (!context.includes("User: u2")) throw new Error("expected u2");
	if (!context.includes("Assistant: a2")) throw new Error("expected a2");
	if (!context.includes("User: u3")) throw new Error("expected u3");
});

test("buildRecentContextFromEntries skips tool messages", () => {
	const entries = [msg("user", "u1"), msg("tool", "tool output"), msg("assistant", "a1")];
	const context = buildRecentContextFromEntries(entries, 1);
	if (!context) throw new Error("expected context");
	if (context.includes("tool output")) throw new Error("did not expect tool output");
});

test("buildRecentContextFromEntries skips prior fusion dumps", () => {
	const dump = JSON.stringify({
		status: "ok",
		analysis: { consensus: ["secret-consensus"], contradictions: [], partial_coverage: [], unique_insights: [], blind_spots: [] },
		responses: [{ model: "a/m", content: "full-panel-answer-should-not-rebroadcast" }],
		panel_models: ["a/m"],
	});
	const compactDump = JSON.stringify({
		status: "ok",
		excerpts: [{ model: "a/m", excerpt: "excerpt-should-not-rebroadcast" }],
		panel_models: ["a/m"],
	});
	const entries = [
		msg("user", "u1"),
		msg("assistant", dump),
		{
			type: "custom",
			customType: "fusion-state",
			data: { selectedIds: ["a/m"] },
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolName: "fusion",
				content: [{ type: "text", text: compactDump }],
			},
		},
		msg("user", "u2"),
		msg("assistant", "normal reply"),
	];
	const context = buildRecentContextFromEntries(entries, 2);
	if (!context) throw new Error("expected context");
	if (context.includes("secret-consensus")) throw new Error("did not expect analysis dump");
	if (context.includes("full-panel-answer-should-not-rebroadcast")) throw new Error("did not expect full panel dump");
	if (context.includes("excerpt-should-not-rebroadcast")) throw new Error("did not expect compact tool dump");
	if (context.includes("a/m")) throw new Error("did not expect fusion-state ids");
	if (!context.includes("User: u1") || !context.includes("User: u2")) throw new Error("expected real user turns");
	if (!context.includes("Assistant: normal reply")) throw new Error("expected non-dump assistant reply");
});

test("buildRecentContextFromEntries keeps a reply that only quotes analysis JSON", () => {
	const quoted = 'Example shape: {"status":"ok","analysis":{"consensus":["quoted-example"]}}';
	const context = buildRecentContextFromEntries([msg("user", "u1"), msg("assistant", quoted)], 1);
	if (!context) throw new Error("expected context");
	if (!context.includes("quoted-example")) throw new Error("quoted analysis example should not drop the turn");
});

test("buildRecentContextFromEntries preserves a user message that pastes a fusion dump", () => {
	const dump = JSON.stringify({
		status: "ok",
		analysis: { consensus: ["user-quoted-consensus"], contradictions: [], partial_coverage: [], unique_insights: [], blind_spots: [] },
		responses: [{ model: "a/m", content: "user-pasted-panel-answer" }],
		panel_models: ["a/m"],
	});
	const entries = [msg("user", `Please explain this output:\n${dump}`), msg("assistant", "Sure, here is why.")];
	const context = buildRecentContextFromEntries(entries, 1);
	if (!context) throw new Error("expected context");
	if (!context.includes("user-pasted-panel-answer")) throw new Error("user-pasted fusion dump was dropped");
	if (!context.includes("user-quoted-consensus")) throw new Error("user-pasted analysis was dropped");
	if (!context.includes("Assistant: Sure, here is why.")) throw new Error("expected assistant reply");
});

test("buildRecentContextFromEntries does not stall on huge malformed assistant messages", () => {
	const hugeMalformed = "{".repeat(64_000);
	const start = performance.now();
	const context = buildRecentContextFromEntries([msg("user", "u1"), msg("assistant", hugeMalformed)], 1);
	const elapsedMs = performance.now() - start;
	if (!context) throw new Error("expected truncated context");
	if (elapsedMs > 200) throw new Error(`recent context stalled for ${elapsedMs.toFixed(1)}ms`);
});

test("buildFusionTaskText wraps context and current task", () => {
	const task = buildFusionTaskText("Decide", "User: prior");
	if (!task.includes("Recent conversation context:")) throw new Error("missing context heading");
	if (!task.includes("Current task:\nDecide")) throw new Error("missing current task");
});
