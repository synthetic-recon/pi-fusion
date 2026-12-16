/**
 * General utilities for pi-fusion.
 */

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = Array.from({ length: limit }, async () => {
		while (true) {
			const index = nextIndex++;
			if (index >= items.length) return;
			results[index] = await fn(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

/**
 * Truncate `text` to at most `maxBytes` UTF-8 bytes, cutting on a character
 * boundary (never leaving a broken multibyte char), and append `suffix` only
 * when truncation actually happened. Returns the original string unchanged when
 * it already fits.
 */
export function truncateToBytes(text: string, maxBytes: number, suffix = ""): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
	let end = buf.length;
	// Back up to the start of the last (possibly partial) character.
	let start = end - 1;
	while (start >= 0 && (buf[start] & 0xc0) === 0x80) start--; // skip continuation bytes
	if (start >= 0) {
		const lead = buf[start];
		const expected = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
		if (start + expected > end) end = start; // last char was cut short → drop it
	}
	return buf.subarray(0, end).toString("utf8") + suffix;
}

export function extractJson<T>(text: string): T | undefined {
	return extractJsonMatching<T>(text, (v) => v as T);
}

/**
 * Extract the first JSON candidate from `text` that `validate` accepts. Candidate scan order:
 * 1. `trimmed` directly
 * 2. `json`-tagged fenced blocks
 * 3. top-level balanced `{...}` spans outside fenced blocks (single O(n) pass; non-JSON fences
 *    and nested objects inside rejected outer objects cannot shadow the real answer)
 * 4. non-JSON fenced blocks (fallback only when nothing earlier passed)
 * 5. greedy `\{[\s\S]*\}` fallback
 */
export function extractJsonMatching<T>(
	text: string,
	validate: (parsed: unknown) => T | undefined,
): T | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;

	const direct = tryParseJson(trimmed);
	if (direct !== undefined) {
		const accepted = validate(direct);
		if (accepted !== undefined) return accepted;
	}

	const fences = extractFencedBlocks(trimmed);
	for (const fence of fences) {
		if (fence.tag !== "json") continue;
		const fromFence = matchJsonInText(fence.content, validate);
		if (fromFence !== undefined) return fromFence;
	}

	// Mask fenced blocks so non-JSON code fences (e.g. ```ts examples) cannot win
	// ahead of a plain-text JSON answer outside the fences.
	const outsideFences = fences.length > 0 ? maskRanges(trimmed, fences) : trimmed;
	const balanced = extractTopLevelBalancedJsonMatching(outsideFences, validate);
	if (balanced !== undefined) return balanced;

	for (const fence of fences) {
		if (fence.tag === "json") continue;
		const fromFence = matchJsonInText(fence.content, validate);
		if (fromFence !== undefined) return fromFence;
	}

	// Last-resort greedy span on outside-fence text.
	const firstBrace = outsideFences.indexOf("{");
	const lastBrace = outsideFences.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		const parsed = tryParseJson(outsideFences.slice(firstBrace, lastBrace + 1));
		if (parsed !== undefined) {
			const accepted = validate(parsed);
			if (accepted !== undefined) return accepted;
		}
	}
	return undefined;
}

function matchJsonInText<T>(text: string, validate: (parsed: unknown) => T | undefined): T | undefined {
	const parsed = tryParseJson(text.trim());
	if (parsed !== undefined) {
		const accepted = validate(parsed);
		if (accepted !== undefined) return accepted;
	}
	return extractTopLevelBalancedJsonMatching(text, validate);
}

interface FencedBlock {
	tag: string;
	content: string;
	start: number;
	end: number;
}

function extractFencedBlocks(text: string): FencedBlock[] {
	const blocks: FencedBlock[] = [];
	const fence = /```[ \t]*([A-Za-z0-9_+-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
	let match: RegExpExecArray | null;
	while ((match = fence.exec(text)) !== null) {
		blocks.push({
			tag: (match[1] ?? "").toLowerCase(),
			content: match[2] ?? "",
			start: match.index,
			end: match.index + match[0].length,
		});
	}
	return blocks;
}

function maskRanges(text: string, ranges: ReadonlyArray<{ start: number; end: number }>): string {
	let out = "";
	let cursor = 0;
	for (const range of ranges) {
		if (range.start > cursor) out += text.slice(cursor, range.start);
		out += "\n";
		cursor = Math.max(cursor, range.end);
	}
	if (cursor < text.length) out += text.slice(cursor);
	return out;
}

/**
 * Single-pass O(n) scanner for maximal (top-level, non-nested) balanced `{...}` spans.
 * Never restarts at inner `{` characters (preventing quadratic stalls on malformed text)
 * and never yields objects nested inside a closed outer object (preventing nested examples
 * inside a rejected outer object from shadowing a later top-level answer).
 */
function extractTopLevelBalancedJsonMatching<T>(
	text: string,
	validate: (parsed: unknown) => T | undefined,
): T | undefined {
	const openStack: number[] = [];
	const maximalSpans: Array<{ start: number; end: number }> = [];
	let inString = false;
	let escaped = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			// Only track JSON strings while inside an open `{...}` candidate so a
			// stray quote in surrounding prose (e.g. `don't` or `"example`) cannot
			// swallow the real JSON object later in the response.
			if (openStack.length > 0) inString = true;
		} else if (ch === "{") {
			openStack.push(i);
		} else if (ch === "}") {
			const start = openStack.pop();
			if (start === undefined) continue;
			const end = i + 1;
			// Discard any closed spans strictly nested inside this larger closed span.
			while (maximalSpans.length > 0 && maximalSpans[maximalSpans.length - 1]!.start > start) {
				maximalSpans.pop();
			}
			maximalSpans.push({ start, end });
		}
	}

	for (const span of maximalSpans) {
		const parsed = tryParseJson(text.slice(span.start, span.end));
		if (parsed !== undefined) {
			const accepted = validate(parsed);
			if (accepted !== undefined) return accepted;
		}
	}
	return undefined;
}

function tryParseJson<T>(text: string): T | undefined {
	try {
		return JSON.parse(text) as T;
	} catch {
		// Common judge slip: trailing commas before } or ].
		const relaxed = stripTrailingCommas(text);
		if (relaxed !== text) {
			try {
				return JSON.parse(relaxed) as T;
			} catch {
				// ignore
			}
		}
	}
	return undefined;
}

/** Drop commas that precede `}` / `]`, skipping string literals so their contents are untouched. */
export function stripTrailingCommas(text: string): string {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inString) {
			out += ch;
			if (ch === "\\") out += text[++i] ?? "";
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === ",") {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j]!)) j++;
			if (text[j] === "}" || text[j] === "]") continue;
		}
		out += ch;
	}
	return out;
}
