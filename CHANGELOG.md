# Changelog

## Unreleased

## 0.10.0

- **Fixed reasoning effort on real providers:** Panel and judge calls now dispatch through Pi 1.x `ModelRegistry.streamSimple()` instead of `ModelRegistry.complete()` / `@earendil-works/pi-ai/compat`, so configured `panelReasoning` and `judgeReasoning` levels actually reach providers. This also enables virtual models, header-only/ambient auth, `null` header deletion, and `cacheRetention: "none"` for single-turn calls.
- **Pi 1.0+ baseline:** Raised the minimum Pi peer requirement to `>=1.0.0`, removed the deprecated `@earendil-works/pi-ai/compat` runtime import, and replaced the Anthropic temperature cast with `hasApi()`.
- **Panel tool execution & session cost reporting:** Reported aggregated panel + judge token/cost usage to Pi's session cost accounting (`AgentToolResult.usage`), fixed `panelToolContext` against Pi 1.x non-configurable `ExtensionToolContext` properties, invoked `def.prepareArguments` before executing panel tools, and forwarded `out.isError` so non-zero `bash` exits count toward the error circuit breaker.
- **Safety & serialization:** Marked the `fusion` tool `exposure: "model-only"` and `executionMode: "sequential"` (preventing overlapping mutating panels in the same turn), returned `isError: true` on hard failures, sanitized provider error messages so raw prompts/credentials/payloads never leak into tool results or reports, and moved one-shot `--panel` cleanup to `agent_settled` with abort awareness.
- **Session state, `/fusion-setup`, and status alignment:** Unified config/session/model resolution in `src/selection.ts` and presentation in `src/format.ts`. Fixed `/fusion-setup` wiping configured panels/profiles after `/fusion on`/`off`, preserved `mode: "off"`, `profileName`, explicit `"none"` `panelTools`, and explicit `"default"` reasoning across save/restore, aligned auth-aware judge fallback between status/footer and execution, fixed `/fusion on`'s toast matching the footer, guarded `/fusion-setup` with `ctx.mode` (`tui` or `undefined`), and rejected `/fusion --panel <name> on|off|available` conflicts.
- **Richer `/fusion-report` & hardened judge/context parsing:** `/fusion-report` now renders truncation `[INCOMPLETE]` badges, token/reasoning usage, tool counts, warnings, judge truncation, and all `failed_models` diagnostics on partial and total failures. Hardened judge JSON extraction with a single-pass O(n) top-level scanner that strictly validates nested analysis fields and ignores non-JSON example fences, and restricted bounded `context_mode="recent"` dump filtering to assistant turns.

## 0.9.3

- The `/fusion-init` fallback template now suggests `anthropic/claude-sonnet-5-5` instead of `anthropic/claude-sonnet-4-5`, which Anthropic retires on 2026-11-30. Pi's model metadata marks Sonnet 5.5 as not accepting `temperature`, so fusion already omits it for that model.
- Fusion's footer status is now terse unless Fusion actually runs every prompt: the named panel, panel count, reasoning, and judge are listed only in forced mode (`/fusion on`). `available` renders as `Fusion available • N panel` and `off` renders as `Fusion off`, so a configured `defaultPanel` no longer fills the footer in sessions that never use Fusion.
- Footer lifecycle tests run against an isolated `PI_CODING_AGENT_DIR`, so a developer's own `~/.pi/agent/fusion.json` can no longer change the expected status text.
- The panel system prompt now states the effective `maxPanelOutputTokens` budget and asks for a concise verdict or direct answer first, staying under the cap instead of padding while still honoring exact-format requests. Every panel response (success and empty) now carries numeric-only `stop_reason`/`truncated`/`usage` diagnostics, including reasoning-token counts when the provider reports them; no prompt text, reasoning content, or API payloads are retained. A panelist that stops at `length` keeps its partial text and is flagged INCOMPLETE for the judge, so the judge no longer reads a cut-off answer as a finished position. No retries, model, reasoning, temperature, or judge-cap behavior changed.
- Panel tool calls now satisfy pi 1.0's `ExtensionToolContext`. Session getters stay intact, and a caller that is not already a tool context (such as `/fusion-report`) gets a closed `executeTool` instead of a missing-property type error.

## 0.9.2

- Clarified README and the `/fusion on` empty-panel message: forced mode needs a resolvable panel from `fusion.json` / `defaultPanel` / `/fusion-setup`, not auto-select.
- Panel and judge calls now route through pi's model registry when available (pi ≥ 0.85), so provider-extension models (e.g. cursor-agent) work in fusion panels. Each call also gets a unique provider session id, keeping session-scoped providers from sharing conversation state between panelists and the judge. Older pi versions keep the existing direct completion path.
- Judge JSON parsing tolerates camelCased keys, trailing commas, and prose around the JSON object, and an unparseable judge is retried once with a stricter JSON-only instruction carried in the user message.

## 0.9.1

- `/fusion on` (and the bare toggle into forced) now uses the already-resolved panel from `fusion.json` / `defaultPanel` when the session has no `/fusion-setup` snapshot. Forced mode writes `mode` only; config stays the panel source until `/fusion-setup`.
- The `fusion` tool result returns analysis plus short excerpts instead of every full panel answer. A single unjudged panel response is still returned in full. Full multi-panel text remains on `/fusion-report`. Unparseable or failed judge output is surfaced as a warning and `failure_reason` instead of a silent missing analysis. Empty/`{foo:1}` judge objects are not treated as analysis.
- `context_mode=recent` skips prior fusion-state entries, fusion tool-result JSON, and assistant blobs that are fusion details so panelists are not rebroadcast the last dump.

## 0.9.0

- Resolved the `brace-expansion` and `protobufjs` denial-of-service advisories in the development dependency tree by pinning their patched transitive releases.

## 0.8.2

- Added `max` reasoning effort for panel and judge configuration, including `/fusion-setup`. Models that support `max` receive it; lower-ceiling models keep the existing non-fatal warn-and-omit behavior without clamping.
- Raised the minimum supported Pi peer versions to 0.80.6 and moved legacy completion/faux-provider registration to Pi's compatibility entrypoint. The model-controlled `fusion` tool schema remains unchanged.

## 0.8.1

- Fixed GitHub Copilot `gpt-5.6-sol` requests failing with a 400 by omitting the unsupported `temperature` parameter for that exact provider/model pair. Other Copilot models and providers retain their existing temperature behavior.

## 0.8.0

- Added reusable named panels in `fusion.json`, including a configurable default, independent panel/judge reasoning effort, one-shot `--panel` command selection, and profile-derived snapshots in `/fusion-setup`.
- Reasoning effort now uses Pi's provider-neutral levels for panel and judge calls. Unsupported levels are omitted per model with a visible warning, including during multi-turn panel tool use.
- Fusion now publishes its mode, effective named panel, reasoning, judge, and tool state through Pi's keyed status API. It no longer owns or replaces the footer, so built-in and third-party footer extensions compose normally.
- Require Pi peer packages 0.74.0 or newer, the earliest verified release line containing the reasoning, keyed-status, session, and lifecycle APIs used by Fusion.

## 0.7.6

- pi-fusion's custom footer now preserves status text from other Pi extensions instead of hiding it while fusion is active. Third-party footer statuses are sorted, sanitized, and width-truncated before rendering.
- Refined the README badges/package image presentation and bumped the release workflow's checkout action.

## 0.7.5

- Added `footerDisplay` config (`"full"`, `"compact"`, or `"off"`) so power users can shrink or hide pi-fusion's footer text while keeping commands like `/fusion-status` available. Requested by @cosmicnag in #6.

## 0.7.4

- The `fusion` tool no longer exposes `panel_tools`, `max_tool_calls`, `temperature`, or `max_completion_tokens` as parameters. The invoking model was using them to override the user's `/fusion-setup` choice (e.g. setting `max_tool_calls` to 25 over a configured 100). All such config is now user-only (session via `/fusion-setup`, or `fusion.json`); the tool takes only the prompt and the conversation-context controls.
- Failed panels now carry their tool-loop usage (`turns`, `tool_calls`, `capped`) in `failed_models`, so diagnostics/session traces show how far a model got before returning empty (not just the error string).

## 0.7.3

- When a panel model hits the tool-call limit (or the loop guard), it's now told via the system prompt to write its final answer from what it gathered — some models otherwise went silent when tools were removed, returning empty.
- Default `maxToolCalls` raised from 8 to 16 (a per-panel-model budget). Since models batch several tool calls per turn, 8 was often only ~1–2 turns of exploration before a forced finalize; 16 gives tool-enabled panels usable depth out of the box. `/fusion-setup` presets now include 16.

## 0.7.2

- A panel model that returns no text (e.g. it spent its turns on tools, hit the loop guard, or ran out of token budget) is now reported as a **failed** panel instead of a blank "successful" response, so the judge only synthesizes real answers.
- The panel tool-loop circuit breaker now trips only on a **tight** stuck-loop — the exact same tool call (tool + arguments) 3× in a row, or 3 consecutive errors. Varied tool use (same tool, different paths/queries) no longer counts toward it.

## 0.7.1

- Add a README banner and a package gallery image (`pi.image`) so listings show artwork.
- CI/release workflows bumped to `actions/checkout@v6` + `actions/setup-node@v6` (Dependabot).

## 0.7.0

- **Panel/judge are now always user configuration.** The `fusion` tool no longer exposes `analysis_models`/`model`/`judge_model` parameters, so the invoking model can't auto-pick (or override) your models. Panel/judge come from `/fusion-setup` → `fusion.json` → auto-selection. (Also removes spurious "model not authed" warnings caused by the model guessing models.)
- The footer and `/fusion-status` now reflect a `fusion.json` panel/judge even without running `/fusion-setup`.
- Redesigned `/fusion-setup`: rows show provider · model name · panel/judge badges (right column, no longer truncated); panel and judge are now **independent** toggles; a live list of selected panel models + judge shows at top; config (tools, max calls) moved to a Tab-navigable section; `/` search sub-mode.
- `/fusion-init` now creates the `.pi/` directory if missing (fixes an ENOENT) and seeds the template from your **authed** models, so it works immediately without "model not authed" warnings.
- Panel models can now run a bounded internal **tool loop** (multi-turn) before answering.
- `panelTools` config / `panel_tools` tool param: `"none"` (default), `"readonly"` (read/grep/find/ls), `"all"` (adds bash/edit/write), or an explicit tool-name list.
- `maxToolCalls` config / `max_tool_calls` tool param caps tool-call steps per panel model (1–100, default 8; `/fusion-setup` presets 4/8/12/25/50/100).
- `all`/mutating tools are off by default, require consent, and serialize the panel; without consent they downgrade to read-only.
- `/fusion-setup` config (panel tools, max calls) is a Tab-navigable section; the judge stays tool-free.

## 0.6.0

- `/fusion` now offers argument autocompletion for `on` (alias for `forced`), `available`, and `off`.
- Require Node >= 22.19.0 (matches the pi runtime); CI now runs on Node 22.
- Fixed the test runner so every suite under `src/__tests__/` runs (previously only the first file executed).
- Removed dead code left over from the legacy-command cleanup (no behavior change).
- Rewrote the README and updated the GitHub org slug to `synthetic-recon`.

## 0.5.0

- Added explicit three-state session mode: `available`, `forced`, and `off`.
- `/fusion off` now fully disables fusion for the session and blocks `fusion` tool calls.
- `/fusion available` re-enables model-decided fusion use.
- `/fusion forced` forces every normal prompt through fusion.
- `/fusion` with no args toggles between `available` and `forced`.
- Removed legacy commands: `/fusion-run`, `/fusion-models`, `/fusion-clear`, and `/fusion-config`.
- Footer/status now reflects `Fusion available`, `Fusion forced`, or `Fusion off`.

## 0.4.0

- Added optional recent conversation context for fusion tool calls.
- New tool parameters: `context_mode: "none" | "recent"` and `context_turns` (1–10, default 4).
- Panel models receive the context-expanded task when requested.
- Judge receives the same context-expanded task the panel saw, plus panel responses.
- Tool guidance now tells the active model to request recent context only when prior turns matter.
- Added context helper tests.

## 0.3.2

- Clarified Fusion mode semantics: ON means forced for every normal prompt; OFF means the tool remains available for model-decided use.
- Strengthened tool guidance to match OpenRouter: use fusion only for tasks that benefit from multiple perspectives, critique, research, comparison, or high-stakes decisions.
- Footer/status now says `Fusion forced` or `Fusion available` instead of ambiguous on/off wording.

## 0.3.1

- Fixed footer/run mismatch where an explicit 4-model session panel displayed as 4 in the footer but only ran 3 models.
- Session-selected panels now run all selected models up to the hard limit of 8.
- Auto-selected panels still default to 3 models.
- Added regression tests for explicit session panel size vs auto default size.

## 0.3.0

- Simplified operation around one session toggle.
- `/fusion` with no args now toggles Fusion mode on/off for the current session.
- `/fusion <prompt>` remains a one-shot force-fusion command.
- Added `/fusion-status` for current mode/panel/judge.
- Normal prompts are automatically transformed to use the fusion tool when Fusion mode is on.
- Footer now shows `Fusion on/off • N panel • judge ...` on the right.
- Kept `/fusion-report`, `/fusion-run`, `/fusion-config`, `/fusion-models`, and `/fusion-clear` as advanced/debug commands.

## 0.2.1

- Refactored toward OpenRouter-style server-tool semantics.
- `fusion` tool now returns structured JSON-like tool content for the active model to consume.
- `/fusion <prompt>` now force-prompts the active pi model to call the fusion tool and then answer normally.
- Added `/fusion-report <prompt>` for raw panel/judge diagnostic reports.
- Tool calls inherit session panel/judge selection from `/fusion-setup` unless explicit parameters override it.
- Added OpenRouter-compatible `model` judge parameter while keeping `judge_model` as an alias.
- Aligns tool status with OpenRouter: `ok` if at least one panel model succeeds; hard `error` only when all panel models fail.

## 0.2.0

- Redesigned fusion UX around a single setup UI.
- `/fusion-setup` for choosing panel/judge with native pi TUI.
- `/fusion-run` for setup + prompt + run in one flow.
- `/fusion-clear` to reset session selection.
- `/fusion-init` now confirms before overwriting existing `.pi/fusion.json`.
- Setup UI controls: type to search, Tab switches search/list, p/Space toggle panel, j toggle judge, c clear, Enter confirm, Esc cancel.
- Persistent footer status and widget showing current panel and judge.

## 0.1.0

- Initial release.
- `fusion` tool for multi-model deliberation.
- `/fusion`, `/fusion-config`, `/fusion-panel`, `/fusion-models`, `/fusion-init` commands.
- Configurable panel and judge via `~/.pi/agent/fusion.json` or project-local `.pi/fusion.json`.
- Interactive, searchable model selector via `/fusion-panel` using pi's built-in `SelectList` and `Input` components.
- Session-state persistence for panel/judge selections.
- Config validation and model preview commands.
- TypeScript project setup with `npm run check` and `npm test`.
