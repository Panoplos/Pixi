<p align="center">
  <a href="https://github.com/Panoplos/Pixi">
    <img alt="Pixi logo" src="docs/images/pixi-logo.png" width="200">
  </a>
</p>
<p align="center">
  <a href="https://github.com/earendil-works/pi"><img alt="upstream" src="https://img.shields.io/badge/fork%20of-earendil--works%2Fpi-5865F2?style=flat-square" /></a>
  <a href="https://github.com/earendil-works/pi/commit/a00318bbe6f79c3898d25088b891c3e4a1be4f49"><img alt="synced with upstream pi" src="https://img.shields.io/badge/synced%20with%20pi-a00318bbe-5865F2?style=flat-square" /></a>
</p>

> New issues and PRs from new contributors are auto-closed by default. Maintainers review auto-closed issues daily. See [CONTRIBUTING.md](CONTRIBUTING.md).

# Pixi

**P**i e**X**perience **I**mproved.

Pixi is [Pi](https://github.com/earendil-works/pi) with extra UX and provider work merged in. Nothing is taken away: providers, config, extensions, skills, prompt templates, themes, packages, RPC, and the SDK behave exactly as Pi documents them.

This README covers what Pixi adds and how to install it. Pi itself is documented elsewhere, and those docs apply here as-is:

- [Pi README](https://github.com/earendil-works/pi#readme) — project overview, Nix builds, monorepo packages, release binaries, supply-chain rules
- [pi.dev/docs](https://pi.dev/docs/latest) — setup and usage
- [`packages/coding-agent/docs`](packages/coding-agent/docs) — sessions, [CLI](packages/coding-agent/docs/cli.md), [RPC](packages/coding-agent/docs/rpc.md), [SDK](packages/coding-agent/docs/sdk.md), [extensions](packages/coding-agent/docs/extensions.md), [skills](packages/coding-agent/docs/skills.md), [prompt templates](packages/coding-agent/docs/prompt-templates.md), [themes](packages/coding-agent/docs/themes.md), [containerization](packages/coding-agent/docs/containerization.md)

## Installing Pixi

```bash
curl -fsSL https://raw.githubusercontent.com/Panoplos/Pixi/main/scripts/install.sh | sh
```

The installer downloads the latest release binary for your platform from the [releases page](https://github.com/Panoplos/Pixi/releases) and installs it as `pixi`.

Until the first release is published, run Pixi from source:

```bash
git clone https://github.com/Panoplos/Pixi && cd Pixi
npm install --ignore-scripts
npm run build
mkdir -p ~/.local/bin && ln -s "$PWD/packages/coding-agent/dist/bundle/cli.js" ~/.local/bin/pixi
```

Pixi needs Node.js 22.19 or newer. Start it in the directory you want to work in, connect a provider with `/login`, and give it a task:

```bash
cd /path/to/project
pixi
```

## Enhancements in this fork

- **Extra providers** — Bitdeer, DeepInfra, and Inco are wired in as first-class providers, with model catalogs seeded from live API data and refreshed by the model generator.
- **Next-message suggestions** — after each assistant reply, a small model drafts the suggested next prompt, shown as ghost text that fills in word by word; Tab accepts the whole line, or the right arrow accepts it a word at a time. The suggestion model is picked separately from your main model — choose it in `/settings` → Suggestion model, or set `suggestions.model` (a `"provider/model"` string) in `~/.pi/agent/settings.json` — so a fast, cheap model can draft suggestions while your main model does the heavy lifting.

![Ghost-text suggestion filling in as you pause typing](docs/images/suggestions.gif)
- **Model picker grouped by lab** — `/model` groups models by the company that makes them, and `/thinking` and `/context` let you tune reasoning effort and context display without digging through settings.
- **Editor UX** — click to position the cursor, drag to select with delete/replace, and pasted images become atomic `[Image N]` markers that move and delete as one unit. Selections copy straight to the system clipboard.

![Drag-selecting and deleting text in the editor](docs/images/editor-selection.gif)

- **Queued messages** — type follow-ups while Pixi is still working; they send in order, images intact.
- **Write/edit previews** — tool previews render proper diffs for file writes and edits, so you can review changes before they land.

![Write/edit tool preview rendering a diff](docs/images/diff-view.png)
- **Collapsible activity** — batches of tool calls collapse into one-line summaries ("ran 1 shell command, read 1 file") that expand in place with ctrl+o, and a thinking spinner shows what Pixi is doing between actions.

![Collapsed action details expand in place with ctrl+o](docs/images/aggregate-details.png)

![Thinking activity while Pixi works](docs/images/thinking-activity.gif)

- **Configurable prompt prefix** — the input editor prefix is a `promptPrefix` setting with a matching optional theme color (falls back to `accent`).

![Changing the input prefix with a promptPrefix setting](docs/images/prompt-prefix.gif)

- **RPC on a running session** — an interactive session serves the RPC protocol on `~/.pi/agent/rpc/<session id>.sock`, so a script or editor can prompt or inspect a session you are using in the terminal; the footer shows `rpc <session id>` while it is on, and `--no-rpc` turns it off. See [RPC mode](packages/coding-agent/docs/rpc.md#drive-a-running-interactive-session) and [CLI Integration](packages/coding-agent/docs/cli-integration.md#control-pi-with-rpc) for `RpcClient` and `connectRpcClient()`.

![Prompting a terminal session from another shell with pixi-rpc send](docs/images/rpc-send.gif)

- **Secret masking** — [`key-guard.ts`](packages/coding-agent/examples/extensions/key-guard.ts) masks API keys, tokens, and PEM blocks before they enter model context. It shells out to [`pixi-mask`](https://github.com/Panoplos/pixi-mask), a 1.5 MB Rust CLI that runs the betterleaks rule set over a tool result in a few milliseconds, and falls back to in-process patterns when the binary is not on `PATH`.

![A credential masked before the model sees it](docs/images/secret-masking.gif)

- **Leaner tool output** — ported from Hugging Face's [Oppi](https://github.com/huggingface/oppi): `bash` runs output through a capture file so background jobs survive the 300 s foreground timeout, collapses `\r` progress, and keeps a 12 000-character head/tail; `edit` returns a diff summary, `write` reports line and byte counts, and tool arguments accept aliases (`contents`/`text`/`data` for `content`, `old`/`new` for `oldText`/`newText`, `start_line` for `offset`). Six coding tasks × 3 runs with DeepSeek-V4.1-Flash-1214, `1290042a2` before the port vs. after:

| Task | Passed | Time | Cost | Cache read |
|------|--------|------|------|------------|
| bg-server-block | 0/3 → 3/3 | 45.0s → 2.9s | $0.00016 → $0.00025 | 55% → 71% |
| cr-progress | 3/3 → 3/3 | 3.0s → 2.4s | $0.00214 → $0.00023 | 48% → 73% |
| feature-add | 3/3 → 3/3 | 3.4s → 4.3s | $0.00038 → $0.00034 | 74% → 76% |
| multi-edit-fix | 3/3 → 3/3 | 3.4s → 3.6s | $0.00035 → $0.00038 | 78% → 74% |
| noisy-head | 3/3 → 3/3 | 7.9s → 6.2s | $0.00215 → $0.00096 | 77% → 77% |
| timeout-worker | 2/3 → 3/3 | 73.0s → 5.7s | $0.00148 → $0.00036 | 71% → 76% |
| **All 18 runs** | **14/18 → 18/18** | **22.6s → 4.2s** | **$0.00111 → $0.00042** | **69% → 75%** |

## Sandboxing

Like Pi, Pixi has no built-in permission system: it runs with the permissions of the user and process that launched it. For stronger boundaries, containerize it — see [containerization](packages/coding-agent/docs/containerization.md) for a host-plus-micro-VM extension, plain Docker, and policy-controlled sandboxes.

## Working on Pixi

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh         # Run pixi from sources (can be run from any directory)
```

Pixi follows Pi's monorepo layout and build scripts. For Nix builds, local package artifacts, standalone binaries, and the supply-chain rules (pinned dependencies, the lockfile gate), use the matching sections of [Pi's README](https://github.com/earendil-works/pi#readme).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents). Longer term plans for Pi live in the [RFCs](https://rfc.earendil.com/keyword/pi).

## License

MIT
