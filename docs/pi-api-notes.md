# pi API gaps & workarounds

Notes from a whole-codebase audit (all verified against the installed `@earendil-works/*`
`.d.ts`). These are gaps in **pi's** public API / docs that force workarounds in this extension —
captured here so they aren't re-discovered, and as candidates to file upstream. The workarounds are
intentional; each carries a matching `// pi gap:` comment at its call site.

## Missing public APIs

- **`SelectList` has no public `setItems()`.** `items`/`filteredItems` are `private`
  (`pi-tui` 1.1.0 `select-list.d.ts:27-28`) and the only public mutator, `setFilter`, just
  prefix-matches on `value`. (`handleMouse` is now public on `SelectList` too, but it mutates mouse
  state, not the item list.) To re-render the list after a panel/judge toggle or a multi-field
  search, `src/ui.ts` (`setSelectListItems`) writes those private arrays — guarded by a runtime
  shape assertion so a future pi-tui rename fails loudly instead of silently. A public
  `SelectList.setItems(items: SelectItem[])` would remove the workaround.

- **OpenAI Responses metadata cannot express temperature support.** The exact
  `github-copilot/gpt-5.6-sol` model rejects `temperature`, but Pi's OpenAI Responses model
  metadata has no equivalent to Anthropic's `supportsTemperature` capability:
  `OpenAIResponsesCompat` in `pi-ai/dist/types.d.ts:707-728` still lacks a temperature flag.
  `src/llm.ts` (`getSupportsTemperature`) therefore excludes only that canonical provider/model
  pair, plus the load-bearing `codex` string heuristic (no Codex provider strips temperature and
  no compat flag exists for it); other GitHub Copilot and `gpt-5.6-sol` combinations remain
  unchanged. An OpenAI Responses-compatible temperature-support capability in `pi-ai`, populated
  as unsupported for this exact pair, would remove the workaround.

> Resolved (no longer a gap): `Model<Api>.compat` types as `never` for the generic `Api`, but
> `@earendil-works/pi-ai` 1.x now exports `hasApi(model, "anthropic-messages")`, which narrows both
> the value and the `Model` type parameter. `src/llm.ts` (`getSupportsTemperature`) uses `hasApi`
> and no longer needs the `as Model<"anthropic-messages">` cast.
>
> Resolved (no longer a gap): an earlier `withSignal` Proxy over `ExtensionContext` was removed —
> every built-in tool honors the explicit `signal` argument passed to `execute`, and pi-fusion has
> no separate per-panel signal, so the Proxy was redundant.

## Used but documented only in `.d.ts` (not in `docs/*.md`)

These work fine but are undocumented; relying on them is a small risk:
- `getSelectListTheme()` (only `getSettingsListTheme` is in `docs/tui.md`).
- `ModelRegistry.getAvailable()`.
- The tool-definition factories (`createReadToolDefinition` etc.) and the `AgentToolResult` shape
  used by panel tool loops.
