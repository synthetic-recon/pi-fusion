# AGENTS.md

Guidance for AI agents working in **pi-fusion** — a [pi](https://github.com/earendil-works)
extension that runs a prompt against a panel of authed models in parallel, then has a judge model
return structured analysis (consensus / contradictions / partial coverage / unique insights /
blind spots). See `README.md` for user-facing behavior and `docs/proposals/` for design intent.

## Commands

- `npm run check` — type-check (`tsc --noEmit`). **There is no build step**: pi loads the TypeScript
  directly via [jiti](https://github.com/unjs/jiti). `npm run build` is intentionally a no-op echo.
- `npm test` — runs every `src/__tests__/*.test.ts`. The runner is a tiny custom harness
  (`src/__tests__/_harness.ts` exports `test`/`eq`/`fakeModel`); there is no jest/vitest.
- Run a single suite: `node --import jiti/register src/__tests__/<name>.test.ts`.
- `npx tsc --noEmit --noUnusedLocals --noUnusedParameters` — stricter pass; catches dead
  imports/locals that `npm run check` won't. Run it before finishing a change.
- `npm pack --dry-run` — verify the published tarball (`src/*.ts` plus top-level markdown files and
  `tsconfig.json`; it is **non-recursive**, so `src/__tests__/` and `docs/` are correctly excluded).
- Try it live in pi: `pi -e .` (or `pi install /abs/path`), then `/reload` after edits.
- **Requires Node ≥ 22.19.0** (the `@earendil-works/pi-*` peers need it; built-in tools load
  undici 8). CI runs Node 22.

## Architecture (the parts that span files)

**Extension shape.** `src/index.ts` `export default function (pi: ExtensionAPI)` is the entry point.
It registers the `fusion` tool, the `/fusion*` commands, and lifecycle handlers (`input`,
`tool_call`, `session_start`/`session_tree`/`model_select`, `agent_start`, `agent_settled`,
`session_shutdown`). Everything is wired
against pi's peer packages — `@earendil-works/pi-ai` (model/message types, `hasApi`),
`pi-coding-agent` (`ExtensionAPI`/`ExtensionContext`, `ModelRegistry`, tool factories), `pi-tui`
(TUI components), and `typebox` (tool param schemas). The peer floor is **Pi ≥ 1.0.0**; the
deprecated `@earendil-works/pi-ai/compat` runtime entrypoint is no longer imported. **Verify any pi
API against its installed `.d.ts` before using it** — much of it is typed-only and not in the
written docs.

**The pipeline** (`src/fusion.ts` `runFusion`): resolve panel + judge (`selection.ts`
`resolveFusionPlan`, wrapped by `fusion.ts` `resolveFusionSelection`) → run the panel concurrently (`utils.ts` `mapWithConcurrencyLimit`,
`PANEL_CONCURRENCY`) through `llm.ts` (`callModelText`, or `callModelWithTools` when panel tools are
enabled) → if ≥2 panelists succeed, the judge produces a JSON analysis parsed by `utils.extractJson`
→ assembled into `FusionDetails` (`types.ts`). Partial failure degrades gracefully (single success
skips the judge; all-failed is classified).

**Deepened modules.**

- `src/selection.ts` — unified config/session/model/judge selection & persistence; replaces
  `src/models.ts` plus the scattered state helpers that used to live in `index.ts`.
- `src/llm.ts` — deep Pi provider adapter using `ModelRegistry.streamSimple()`, `hasApi()`, and
  the panel/judge prompts it absorbed (`src/prompts.ts` removed). Owns prototype-safe
  `panelToolContext`, calls `def.prepareArguments` for panel tools, and accumulates usage across
  multi-turn tool loops.
- `src/format.ts` — unified presentation module for the footer status, `/fusion-status`,
  `/fusion-report`, the `/fusion-setup` toast, and the compact tool result.

**Config + precedence.** `config.ts` `loadConfig` reads project `.pi/fusion.json` (trusted projects
only) then global `~/.pi/agent/fusion.json`; `applyDefaults` fills every numeric knob and returns a
`ResolvedFusionConfig` (so callers read `config.*` directly, not `?? DEFAULT`). **Panel/judge are
always user configuration** — the `fusion` tool deliberately exposes no `analysis_models`/`model`
params, so the invoking model can't pick them. Effective precedence: one-shot `--panel` →
session snapshot (`/fusion-setup`) → `defaultPanel` → legacy `fusion.json` → auto-diverse.

**Session state.** There is no key/value store: state is appended as custom session entries via
`pi.appendEntry("fusion-state", …)` and read back by scanning `ctx.sessionManager.getBranch()`
(`selection.ts` owns restoration). The footer, `/fusion-status`, `/fusion on`, forced input, and
session options derive from `resolveDisplayState` (session snapshot → falls back to `fusion.json`).
Modes (`available`/`forced`/`off`) live in that state.

**Panel tools (multi-turn).** `tools.ts` builds tool definitions only from pi's hard-coded
`create*ToolDefinition` factories (an allowlist) — this is the recursion guarantee: the `fusion`
tool can never leak into a panel's tool list. `llm.ts` `callModelWithTools` runs the bounded loop
(cap, repeat/error circuit breaker, output truncation via `utils.truncateToBytes`), builds a
prototype-safe `panelToolContext`, calls each tool's `def.prepareArguments`, and accumulates usage
across turns. Mutating tools (`bash`/`edit`/`write`) are off by default, require consent, and
serialize the panel.

**Setup UI.** `src/ui.ts` `selectFusionSetup` is a custom `ctx.ui.custom` TUI: a two-section
(models `SelectList` + config) screen with independent panel (`p`) and judge (`j`) toggles. The
exported pure/state helpers (`applySetupProfile`, `markSetupCustom`, `togglePanelMember`,
`toggleJudgeSelection`, `modelBadges`, `canUseSetupCustomUi`, `cloneSetupState`,
`snapshotSetupState`, `setSetupPanelTools`) are unit-tested; the TUI rendering itself is not.

## Conventions & gotchas

- **Documented pi-API workarounds live in `docs/pi-api-notes.md`** and carry `// pi gap:` comments
  at each site (e.g. `setSelectListItems` writes SelectList's private arrays behind a loud guard;
  `getSupportsTemperature` uses `hasApi(model, "anthropic-messages")` plus the exact
  `github-copilot/gpt-5.6-sol` / `codex` exclusions). Don't "clean these up" without reading that
  file; some are unavoidable until pi adds APIs.
- **Releases are automated.** Bump `package.json`/`package-lock.json`, add a `## X.Y.Z` section to
  `CHANGELOG.md`, then push the `vX.Y.Z` tag — `.github/workflows/release.yml` runs check+test,
  publishes to npm (OIDC trusted publishing, no token), and creates a GitHub Release from that
  CHANGELOG section. **The heading must be exactly `## X.Y.Z` to match the `vX.Y.Z` tag**, or the
  extractor falls back to auto-generated notes.
- Match the surrounding style (tabs, no semicolon-free experiments); keep the package dependency-free
  (`dependencies: {}` — pi packages are peers).
