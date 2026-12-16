/**
 * Tests for pi-fusion utilities.
 */

import { extractJson, extractJsonMatching, mapWithConcurrencyLimit, stripTrailingCommas, truncateToBytes } from "../utils.ts";
import { eq, test } from "./_harness.ts";

test("extractJson parses plain JSON", () => {
	const result = extractJson<{ ok: boolean }>('{"ok":true}');
	if (result?.ok !== true) throw new Error("expected ok=true");
});

test("extractJson parses fenced JSON", () => {
	const result = extractJson<{ ok: boolean }>("```json\n{\"ok\":true}\n```");
	if (result?.ok !== true) throw new Error("expected ok=true from fence");
});

test("extractJson returns undefined for invalid text", () => {
	const result = extractJson<{ ok: boolean }>("not json");
	if (result !== undefined) throw new Error("expected undefined");
});

test("extractJson repairs object and array trailing commas", () => {
	eq(extractJson('{"a":1,}'), { a: 1 }, "object trailing comma");
	eq(extractJson('{"a":[1,2,\n],\n}'), { a: [1, 2] }, "array and object trailing commas with whitespace");
	eq(extractJson('Here you go:\n{"consensus":["x"],}\nThanks!'), { consensus: ["x"] }, "prose around repaired JSON");
});

test("extractJson trailing-comma repair preserves string contents", () => {
	eq(
		extractJson('{"consensus":["Keep literal ,} text", "and ,] too"],}'),
		{ consensus: ["Keep literal ,} text", "and ,] too"] },
		"delimiter text inside strings is untouched",
	);
	eq(
		extractJson('{"q":"say \\",}\\" and \\\\",}'),
		{ q: 'say ",}" and \\' },
		"escaped quotes and backslashes do not end the string early",
	);
	eq(stripTrailingCommas('{"a":"x, }"}'), '{"a":"x, }"}', "valid JSON with comma text in a string is unchanged");
});

test("extractJson prefers a JSON fence after a non-JSON fence", () => {
	const text = [
		"Here is some code:",
		"```ts",
		"const value = { not: \"json\" };",
		"```",
		"And here is the payload:",
		"```json",
		'{"ok":true,"source":"json-fence"}',
		"```",
	].join("\n");
	eq(extractJson(text), { ok: true, source: "json-fence" }, "json fence wins after ts fence");
});

test("extractJson ignores {brace} tokens in prose around JSON", () => {
	const text = 'First {note} then the result: {"ok":true,"list":[1,2]} and finally {done}.';
	eq(extractJson(text), { ok: true, list: [1, 2] }, "balanced object chosen over prose braces");
});

test("extractJson repairs trailing commas inside prose-surrounded JSON", () => {
	const text = 'Prose {example} before\n{"ok":true,"items":["a","b",],}\nand {trailing} prose after';
	eq(extractJson(text), { ok: true, items: ["a", "b"] }, "trailing commas repaired");
});

test("extractJsonMatching validates candidates and skips past an empty example", () => {
	const validate = (parsed: unknown): { consensus: string[] } | undefined => {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const obj = parsed as Record<string, unknown>;
		return Array.isArray(obj.consensus) ? { consensus: obj.consensus.map(String) } : undefined;
	};
	const result = extractJsonMatching('Example: {} followed by Actual: {"consensus":["agreed"]}', validate);
	eq(result, { consensus: ["agreed"] }, "empty example does not shadow the real payload");
});

test("extractJsonMatching finds the real JSON outside a ts fence containing JSON-like text", () => {
	const validate = (parsed: unknown): { consensus: string[] } | undefined => {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const obj = parsed as Record<string, unknown>;
		return Array.isArray(obj.consensus) ? { consensus: obj.consensus.map(String) } : undefined;
	};
	const text = ['Example code:', '```ts', 'const x = {"a": 1};', '```', 'Result:', '{"consensus": ["x"]}'].join("\n");
	eq(extractJsonMatching(text, validate), { consensus: ["x"] }, "payload outside the ts fence wins");
});

test("extractJsonMatching ignores schema-valid examples in non-JSON fences and nested inside rejected objects", () => {
	const validate = (parsed: unknown): { consensus: string[] } | undefined => {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const obj = parsed as Record<string, unknown>;
		return Array.isArray(obj.consensus) ? { consensus: obj.consensus.map(String) } : undefined;
	};
	const fencedExample = [
		"Schema example:",
		"```ts",
		'const sample = {"consensus": ["example-only"]};',
		"```",
		"Actual answer:",
		'{"consensus": ["real-answer"]}',
	].join("\n");
	eq(extractJsonMatching(fencedExample, validate), { consensus: ["real-answer"] }, "plain-text answer beats ts fence example");

	const nestedExample = 'Wrapper: {"example": {"consensus": ["nested-fake"]}}\nReal: {"consensus": ["top-level-real"]}';
	eq(extractJsonMatching(nestedExample, validate), { consensus: ["top-level-real"] }, "top-level answer beats nested example");
});

test("extractJsonMatching handles 64KB of unclosed braces in linear time", () => {
	const huge = "{".repeat(64_000);
	const start = performance.now();
	const result = extractJsonMatching(huge, (v) => v);
	const elapsedMs = performance.now() - start;
	eq(result, undefined, "malformed braces return undefined");
	if (elapsedMs > 200) throw new Error(`expected linear-time scan (<200ms), took ${elapsedMs.toFixed(1)}ms`);
});

test("mapWithConcurrencyLimit runs all tasks", async () => {
	const inputs = [1, 2, 3, 4, 5];
	const results = await mapWithConcurrencyLimit(inputs, 2, async (n) => n * 2);
	if (results.join(",") !== "2,4,6,8,10") throw new Error(`unexpected results: ${results}`);
});

test("mapWithConcurrencyLimit handles empty input", async () => {
	const results = await mapWithConcurrencyLimit<number, number>([], 2, async (n) => n);
	if (results.length !== 0) throw new Error("expected empty results");
});

test("truncateToBytes returns input unchanged when within budget", () => {
	if (truncateToBytes("hello", 100) !== "hello") throw new Error("should be unchanged");
});

test("truncateToBytes cuts to the byte budget and appends the suffix", () => {
	const out = truncateToBytes("abcdefghij", 4, "…");
	if (out !== "abcd…") throw new Error(`unexpected: ${out}`);
});

test("truncateToBytes never splits a multibyte char", () => {
	// "€" is 3 UTF-8 bytes. With a 4-byte budget only one full € fits; the second is dropped.
	const out = truncateToBytes("€€€", 4, "");
	if (out !== "€") throw new Error(`unexpected: ${out}`);
	if (out.includes("�")) throw new Error("produced a broken/replacement char");
	if (Buffer.byteLength(out, "utf8") > 4) throw new Error("exceeded byte budget");
});
