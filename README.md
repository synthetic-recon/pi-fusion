<p align="center">
  <img src="https://raw.githubusercontent.com/synthetic-recon/pi-fusion/main/assets/fusion.png" alt="pi-fusion" width="460">
</p>

<h1 align="center">pi-fusion</h1>

<p align="center">
  Get a second and third opinion from the AI models you already use in <a href="https://pi.dev/">pi</a>.<br>
  Inspired by <a href="https://openrouter.ai/blog/announcements/fusion-beats-frontier/">OpenRouter Fusion</a> — no extra accounts or config required.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/pi-fusion"><img alt="npm version" src="https://img.shields.io/npm/v/pi-fusion"></a>
  <a href="https://www.npmjs.com/package/pi-fusion"><img alt="npm weekly downloads" src="https://img.shields.io/npm/dw/pi-fusion"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-green"></a>
</p>

---

Sometimes one model isn't enough—especially for architecture trade-offs, code reviews, research, or decisions that are expensive to get wrong.

**pi-fusion** sends your question to a panel of the models you're already logged into in Pi, then has a judge model compare their answers side by side. Your active model gets a breakdown of where the panel agreed, where they disagreed, and what everyone missed—then writes a sharper final answer.

## Quick start

Install it in Pi and reload:

```bash
pi install npm:pi-fusion
```

Then run `/reload` if you already have a session open. (Requires Node ≥ 22.19.0 and Pi ≥ 1.0.0.)

You can start using it right away—no config needed:

```text
# Let Pi decide when a panel helps (the default), or just ask for it:
Use fusion to compare Postgres vs SQLite for a local-first desktop app.

# Force fusion for a single prompt:
/fusion Should we split this monorepo or keep one deployable service?

# Pick your own panel, judge, reasoning, and tools interactively:
/fusion-setup
```

By default, pi-fusion automatically picks a diverse panel from the providers you're already authenticated with and only runs when a task actually benefits from multiple perspectives. Routine prompts stay fast and untouched.

## How it works

1. **Gather perspectives:** Your prompt goes out to each model on the panel in parallel.
2. **Compare, don't average:** A judge model reads every answer and separates them into **consensus**, **contradictions** (with each model's stance), **partial coverage**, **unique insights**, and **blind spots**.
3. **Synthesize:** Your active model reads the judge's analysis (plus short excerpts) and answers you in its normal voice.

Here's the kind of signal a panel surfaces that a single model usually misses:

> **Prompt:** *"Should we use JWTs or opaque server sessions for our B2B SaaS web app?"*
>
> - **Consensus:** All 3 models recommend opaque, HttpOnly cookie sessions with a fast store (Redis/Postgres) for browser auth because instant revocation matters in B2B.
> - **Contradictions:** One model suggests short-lived JWTs for internal API-to-API calls; another warns that mixes two auth mechanisms too early.
> - **Unique insight:** Only one model flags SAML/SSO session-timeout compliance requirements for enterprise customers.
> - **Blind spots:** None of the panelists mentioned CSRF protection details or session rotation on privilege changes.

Want to read every word the panel and judge wrote—along with token usage, truncation flags, and any model errors? Run `/fusion-report <prompt>` to drop the full diagnostic report right into your editor.

## Everyday usage

### Three session modes

- **Available (default):** Pi calls fusion only when a question genuinely benefits from multiple viewpoints.
- **Forced (`/fusion on`):** Every normal prompt goes through fusion for the rest of the session. Requires a panel from `/fusion-setup` or `fusion.json` (auto-select isn't enough).
- **Off (`/fusion off`):** Turns fusion completely off for the session and blocks the `fusion` tool.

Running `/fusion` with no arguments toggles between `available` and `forced`. Your mode is saved in the session and restored when you `/resume`.

### One-off runs & named panels

Force fusion for just one prompt without changing your session mode:

```text
/fusion Critique this migration plan for zero-downtime risks.
/fusion --panel fast Compare Zod vs Valibot for bundle size.
```

`--panel <name>` switches to one of your named panels from `fusion.json` for the first fusion call in that turn, then returns to your normal setup automatically.

### Sharing conversation context

Panel models only see the question you send them, not your whole chat thread. If earlier turns matter, either include the relevant details in your prompt or ask Pi to pull in recent context—it will include the last few turns automatically while skipping older fusion dumps so you don't re-pay for them.

### Footer status

Fusion plays nicely with other footer extensions—it adds a compact status badge instead of taking over your footer. In `available` mode it stays terse (`Fusion available • 3 panel`), in `off` mode it shows `Fusion off`, and when forced on (`/fusion on`) it shows your active named panel, reasoning levels, judge, and tools.

## Commands

| Command | What it does |
|---------|--------------|
| `/fusion` | Toggle between `available` and `forced` mode. |
| `/fusion on` \| `available` \| `off` | Set the session mode (aliases: `forced`, `auto`, `disable`). |
| `/fusion <prompt>` | Force fusion for a single prompt. |
| `/fusion --panel <name> <prompt>` | Run a single prompt using a named panel from `fusion.json`. |
| `/fusion-setup` | Interactively pick panel models, judge, reasoning, tools, and status display. |
| `/fusion-status` | Show your active mode, panel, judge, reasoning, and tool settings. |
| `/fusion-report [--panel <name>] <prompt>` | Run fusion directly and open the full panel/judge diagnostic report in your editor (also works in `-p` print mode). |
| `/fusion-init` | Create a starter `.pi/fusion.json` seeded with your authenticated models. |

<details>
<summary><strong><code>/fusion-setup</code> keyboard shortcuts</strong></summary>

The setup screen has two tabs—**Models** and **Config**—with your live panel and judge shown at the top. Press **Tab** to switch sections, **Enter** to save, and **Esc** to cancel.

- **Models:** `↑`/`↓` move · `p` toggle panel · `j` toggle judge (independent of the panel; leave unset for automatic fallback) · `c` clear panel · `/` search.
- **Config:** `↑`/`↓` move · `Space` or `←`/`→` change a setting (**Named panel**, **Panel reasoning**, **Judge reasoning**, **Panel tools**, **Max tool calls**, **Fusion status**).

Saving writes a snapshot to the current session (restored on `/resume`) so later edits to `fusion.json` won't unexpectedly change an active session.

</details>

## Configuration (optional)

Everything works out of the box, but if you want pinned models or reusable presets (like `quality` vs `fast`), run `/fusion-init` or create either:

- `~/.pi/agent/fusion.json` (global)
- `<cwd>/.pi/fusion.json` (project-local, overrides global in trusted projects)

```json
{
  "defaultPanel": "quality",
  "panels": {
    "quality": {
      "models": ["openai/gpt-5.5", "z-ai/glm-5.2", "moonshotai/kimi-2.7"],
      "judge": "anthropic/claude-opus-4-8",
      "panelReasoning": "high",
      "judgeReasoning": "max"
    },
    "fast": {
      "models": ["openai/gpt-5.5-mini", "google/gemini-2.5-flash"],
      "judge": "openai/gpt-5.5-mini",
      "panelReasoning": "low"
    }
  }
}
```

Your panel, judge, reasoning, tool access, and token budgets are always yours to control—the invoking model can never override them.

<details>
<summary><strong>Full <code>fusion.json</code> options, precedence, and model resolution</strong></summary>

| Field | Default | Description |
|-------|---------|-------------|
| `panels` | none | Named panel presets. Each needs `models` and may set `judge`, `panelReasoning`, and `judgeReasoning`. |
| `defaultPanel` | none | Named panel used when no `--panel` or `/fusion-setup` snapshot is active. |
| `panel` | auto-diverse | Top-level model list in `provider/id` form (still supported alongside `panels`). |
| `judge` | configured → current → first panelist | Default judge model in `provider/id` form. Named panels inherit this if they omit `judge`. |
| `panelReasoning` | provider default | Reasoning effort for panelists: `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `judgeReasoning` | provider default | Independent reasoning effort for the judge, using the same levels. |
| `maxPanelModels` | `3` | Maximum panel size (`1`–`8`). |
| `maxPanelOutputTokens` | `2048` | Max output tokens per panel response. |
| `maxCompletionTokens` | `4096` | Max output tokens for the judge analysis. |
| `temperature` | `0.3` | Sampling temperature (automatically omitted for models that reject it). |
| `panelTools` | `"none"` | Panel tool access: `"none"`, `"readonly"`, `"all"`, or an explicit tool list like `["read", "grep"]` (list form is config-file only). |
| `maxToolCalls` | `16` | Max tool calls **per panel model** (`1`–`100`). |
| `panelToolsConsent` | `false` | Pre-authorize mutating tools (`bash`/`edit`/`write`) in non-interactive (`-p`) runs. |
| `footerDisplay` | `"full"` | Footer verbosity: `"full"` (expands while forced on), `"compact"` (mode + count), or `"off"`. |

**Precedence:** one-shot `--panel` → `/fusion-setup` session snapshot → `defaultPanel` → top-level `panel`/`judge` → diverse auto-selection. Project-local `.pi/fusion.json` replaces global config rather than merging with it. Choosing `none` for panel tools or `default` for reasoning in `/fusion-setup` explicitly overrides your config file for that session.

**Model & reasoning resolution:** Only authenticated models are used; unauthed models are skipped with a warning (explicit `--panel` fails closed before making provider calls). If a model doesn't support a requested reasoning level, that model runs without the requested effort and Fusion reports a warning instead of silently substituting another level.

</details>

## Letting panel models inspect your code

By default, panel models answer in one turn with no tools. If you want panelists to read files and search the repo before giving their opinion, enable **panel tools** in `/fusion-setup` or `fusion.json`:

- **`readonly`** (`read`, `grep`, `find`, `ls`): safe, read-only codebase exploration.
- **`all`** (adds `bash`, `edit`, `write`): off by default and requires explicit confirmation (or `"panelToolsConsent": true` in `-p` print mode). Mutating runs automatically serialize the panel—one model at a time—so models can't clobber each other's edits. Without consent, `all` safely downgrades to `readonly`.

The judge stays tool-free, and panel models can never invoke `fusion` recursively.

> **Privacy note:** Enabling panel tools sends file contents (and command output for `all`) to every panel model's provider. Only turn it on when that's okay for your repo.

## FAQ

**Does this cost more tokens?**

Yes, whenever Fusion runs—each panel model makes its own request, plus one judge call. That's why it's opt-in per prompt by default. Every panel and judge call is reported back into Pi's session cost totals automatically, and you can tune spend with `maxPanelModels`, `maxPanelOutputTokens`, `maxCompletionTokens`, and reasoning levels.

**Why didn't Fusion run when I expected it to?**

In the default `available` mode, Pi decides whether a prompt warrants a panel. If you want a guaranteed run, use `/fusion <prompt>` for one turn or `/fusion on` for the session. Note that `/fusion on` requires a panel configured via `/fusion-setup` or `fusion.json`.

**Why did I get a single model's answer with no analysis?**

The judge only runs when at least **two** panel models succeed. If only one responds, its full answer is returned directly. If the judge fails to produce valid analysis, you'll get a warning plus panel excerpts—use `/fusion-report` to see the full responses and diagnostics.

**Does it work in non-interactive (`-p`) mode?**

Yes. Configure `defaultPanel` (or top-level `panel`/`judge`) in `fusion.json`. To run a named panel directly in print mode, use `/fusion-report --panel <name> <prompt>`. Add `"panelToolsConsent": true` if you want mutating panel tools in headless runs.

<details>
<summary><strong>How pi-fusion differs from OpenRouter Fusion</strong></summary>

- Runs against the providers and models you're already authenticated with in Pi rather than OpenRouter's hosted catalog.
- Uses Pi's native read/search/edit tools for optional multi-turn panels instead of OpenRouter web search/fetch injection.
- Routes panel and judge calls through Pi's model registry so provider extensions and virtual models work seamlessly, with no risk of recursive `fusion` calls.
- Adds reusable named panels, independent panel/judge reasoning controls, interactive `/fusion-setup`, session modes (`available` / `forced` / `off`), and `/fusion-report` diagnostics.

</details>

## Development & contributing

Install from a local checkout with `pi install /path/to/pi-fusion` or try it directly with `pi -e .` (run `/reload` after edits—there's no build step).

```bash
npm install         # install peer deps for typechecking and tests
npm run check       # tsc --noEmit
npm test            # run all test suites
npm pack --dry-run  # inspect the published package
```

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
