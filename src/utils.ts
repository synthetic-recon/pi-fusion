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
 * 3. balanced `{...}` spans in the whole text (so an example fence or an earlier `{}` cannot
 *    shadow the real payload later in the text)
 * 4. non-JSON fenced blocks (only if nothing earlier passed)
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

	const balanced = extractBalancedJsonMatching(trimmed, validate);
	if (balanced !== undefined) return balanced;

	for (const fence of fences) {
		if (fence.tag === "json") continue;
		const fromFence = matchJsonInText(fence.content, validate);
		if (fromFence !== undefined) return fromFence;
	}

	// Last-resort greedy span (e.g. malformed inner braces in strings/prose).
	const brace = trimmed.match(/\{[\s\S]*\}/);
	if (brace) {
		const parsed = tryParseJson(brace[0]);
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
	return extractBalancedJsonMatching(text, validate);
}

function extractFencedBlocks(text: string): Array<{ tag: string; content: string }> {
	const blocks: Array<{ tag: string; content: string }> = [];
	const fence = /```[ \t]*([A-Za-z0-9_+-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
	let match: RegExpExecArray | null;
	while ((match = fence.exec(text)) !== null) {
		blocks.push({ tag: (match[1] ?? "").toLowerCase(), content: match[2] ?? "" });
	}
	return blocks;
}

function extractBalancedJsonMatching<T>(
	text: string,
	validate: (parsed: unknown) => T | undefined,
): T | undefined {
	for (let start = 0; start < text.length; start++) {
		if (text[start] !== "{") continue;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i]!;
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') {
				inString = true;
			} else if (ch === "{") {
				depth++;
			} else if (ch === "}") {
				depth--;
				if (depth === 0) {
					const parsed = tryParseJson(text.slice(start, i + 1));
					if (parsed !== undefined) {
						const accepted = validate(parsed);
						if (accepted !== undefined) return accepted;
					}
					break;
				}
			}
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
