# ShowMeTheTokens

A local Codex sidebar for inspecting context-window usage, session token totals, and per-turn usage for the main agent and its subagents. ShowMeTheTokens is a development fork of [Codex Context](https://github.com/nnixaa/codex-context-plugin), distributed under its MIT license.

<img src="docs/screenshot.jpg" width="420" alt="ShowMeTheTokens sidebar showing context-window usage, model token totals, and turn history in a demo thread">

## What it shows

- **What's in context.** The conversation, tools, the skills catalog, Codex's system prompt and AGENTS.md, as a chart of the latest request.
- **Model usage.** Each model shows `uncached input + output / total tokens` across the chat and its linked subagents. Each number uses its own K or M unit. Total tokens include cached input.
- **Sub-agents.** The sidebar counts the thread's direct subagents and shows how many are running. Expand the list to see each task name, model, and latest recorded status. Reasoning effort appears next to the model when recorded. A missing activity record leaves the status unknown.
- **Turn history.** The heading shows the total turn count and toggles the whole section. The list starts with the latest three turns. **Show earlier turns** loads three more at a time, and **Collapse** returns to three. A compact line below each prompt shows elapsed time and input token change when available. Prompt titles are exclusive to the sidebar. Expand a turn to see recorded usage by model and reasoning effort, including input, cache, and output counts for the main agent and linked subagents. MCP results show the server and tool where the transcript provides enough information.
- **Copy /compact.** Copies the native command so you can paste it into the chat and run it. If clipboard access is unavailable, type `/compact` in the chat.
- **Messages until compaction.** About how many more messages fit before Codex compacts the thread and keeps only a summary.
- **Issues.** Each row shows its cost per request. Select ⓘ to see why it was flagged and how the cost was measured.
  - Codex recorded that it omitted the skill descriptions.
  - Multiple full catalogs or AGENTS.md messages remain in context. Incremental skill updates are tracked separately.
  - Duplicate skill names, including standalone copies also listed by a plugin.
  - AGENTS.md cut off by the project budget, too long, or edited after the thread started. The cutoff warning requires matching historical instructions.
  - The context is close to full.
- **Every skill.** Its source (your folder, a plugin, built in), tokens and when you last used it, unused first, with a switch to turn it off.

Open it from a thread's side panel with `+` → **ShowMeTheTokens**, or select **ShowMeTheTokens** from the composer's `@` menu and ask what is using the current context.

## Install

Requirements: the ChatGPT desktop app with Codex, and Node.js 22.5+ on your `PATH`. Tested on macOS.

```sh
codex plugin marketplace add .
codex plugin add context-dev@rongjoker-context
```

Run these commands from this repository. `context-dev@rongjoker-context` is the installation ID. After restarting Codex, search for **ShowMeTheTokens** in the side panel's `+` menu.

Update:

```sh
git pull --ff-only
codex plugin marketplace add .
codex plugin add context-dev@rongjoker-context
```

Codex keeps plugin servers and pages running across reinstalls, so quit and reopen the app after updating.

Remove:

```sh
codex plugin remove context-dev@rongjoker-context
codex plugin marketplace remove rongjoker-context
```

## How it measures

The context ring shows the latest context-window occupancy. Model usage adds tokens from individual requests throughout the session. The same cached prefix can contribute to the session total each time a request reuses it. Codex reports plan limits and credits in its own usage view.

Request totals and cache counts come from Codex's local `token_count` events. The plugin measures visible text with the o200k tokenizer or estimates it from UTF-8 bytes if the tokenizer is unavailable. Conversation is a residual estimate. Tools estimates tool definitions and protocol framing from the first request. Individual turn items cover recorded text. Images and unrecorded nested tool calls have no individual counts.

Issues marked "Measured" come from that data. The rest use a threshold the plugin chose, and ⓘ says so. The messages-left estimate assumes each message adds 1.5× your recent average; checked against past threads, it's right on average but one heavy message can shift it by a few.

## Turning skills off

**Turn off** calls your local `codex app-server` (`skills/config/write`), which records the change in `~/.codex/config.toml`. It applies to new threads. Codex sends the whole catalog again whenever it changes, so continuing an older thread after turning skills off, or after any plugin update, adds one more copy of the catalog to that thread.

While the catalog is over its budget, Codex shortens descriptions to fit, so turning a few skills off makes the rest more complete before it makes the catalog smaller.

## Privacy

Everything runs on your machine. The plugin reads:

- thread history from `~/.codex/sessions` and `~/.codex/archived_sessions`;
- thread metadata from `~/.codex/state_5.sqlite`, read-only;
- `~/.codex/config.toml`, `~/.codex/models_cache.json`, your AGENTS.md files, and installed plugin manifests for their icons;
- the skill list through `codex app-server` (`skills/list`). It never touches Codex credentials.

It writes only skill on/off switches, through `codex app-server`, and a small cache of skill usage in your OS cache directory (`~/Library/Caches/codex-context-plugin` on macOS). No network requests, no telemetry.

## Development

```sh
npm install
npm run build        # bundles the plugin into plugins/context
npm run smoke        # starts the built server and calls its tools; pass a thread id to pick one
codex plugin marketplace add .
codex plugin add context-dev@rongjoker-context
```

`src/server` is the MCP server; `src/app` is the page Codex renders. To work on the page in a browser, serve the repository root and open:

- `/preview/` for the demo threads in `preview/fixture.json`;
- `/preview/gallery.html` for every issue and state, after `npm run gallery` builds them with the server's own rules.

## Limitations

- Codex only. Linux and Windows paths are handled but untested.
- Missing history can limit context and usage breakdowns. When a model has no complete record of cache counts, its uncached total appears as `—`. Subagent usage appears in a turn when Codex recorded the turn linkage.
- Reading compressed session logs for model usage requires Node.js 22.15+.
- Tools are one number: Codex doesn't record which tool definitions went into a request, so the plugin measures them as what's left.

## License

[MIT](LICENSE)
