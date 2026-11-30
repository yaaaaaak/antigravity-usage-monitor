<div align="center">

<img src="assets/logo.svg" alt="Antigravity Usage & Speed Monitor Logo" width="84" />

# Antigravity Usage & Speed Monitor (Read-Only Fork)

> **GPL-3.0 Modification Notice**: Forked from [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) (`v1.5.5`), modified on `2026-11-26` for personal read-only monitoring. Removed multi-account login/credential switching, CloudCode reverse proxy, CDP window injection / launcher & registry patching, host UI translation, session migration, external config auto-writes, and remote GitHub catalog/plugin updates. Runs 100% offline with zero external network requests.

Local, read-only usage, speed, context, and quota monitor for Google Antigravity, with no external npm dependencies.

[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-3b82f6?style=flat-square)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm%20packages-10b981?style=flat-square)](#local-development)

English · [简体中文](README.zh-CN.md)

</div>

---

## Features

- **Live Metrics & Context Breakdown**: Tracks output speed (`tok/s`), time-to-first-token (`TTFT`), session average speed, estimated USD cost, cache hit rate, and a 10-category context token breakdown across the main agent and subagents / Swarm workers.
- **Quota Pool Tracking**: Reads 5-hour and weekly quota pools (`Gemini`, `Gemini 4 Argon`, `Gemini 4 Carbon`, `Claude & GPT`) and reset timers from the local Language Server loopback RPC (180s backend cache without forced upstream refresh on background polls; click refresh or press `R` to force-refresh), with experimental lease reservation estimation.
- **Call Details & Historical Usage**: Sortable **By Step** and **By Model** views, LOESS throughput/TTFT fit charts, anomaly/compaction highlights, hourly/daily trend charts (and `>90d` calendar heatmap), plus Model / Project / Session rankings.
- **Exports & Preferences**: Exports `.xlsx` workbooks and Markdown summaries, supports `zh-CN` / `en-US` / `auto` UI language, Modern UI, font scaling, theme accents, and JSON preference backup/import.
- **100% Offline & Read-Only**: Reads local SQLite + WAL, `annotations/*.pbtxt`, `transcript.jsonl`, and local [`pricing-catalog.json`](pricing-catalog.json) with zero external network calls, zero modifications to host binaries, and no automatic external config writes (CLI `statusLine` is only updated if you manually run `--install`).

---

## Installation & Usage

Keep the folder name as `usage-monitor`. **No `npm install` is needed.**

```bash
git clone https://github.com/yaaaaaak/antigravity-usage-monitor.git ~/.gemini/config/plugins/usage-monitor
```

1. **Sidecar Auxiliary Pane** (when host Sidecar UI is enabled):
   - Enable `usage-monitor` under **Customizations → Installed** to open the right auxiliary pane ([`sidecar.json`](sidecars/panel/sidecar.json)).
2. **Standalone Local Web UI** (recommended for CLI / headless / browser access):
   ```bash
   node sidecars/panel/standalone.mjs --port 8787
   # Access http://127.0.0.1:8787 (or forward via ssh -L 8787:127.0.0.1:8787 user@host)
   ```
   - Binding a non-loopback address (`--host 0.0.0.0`) requires `--token <secret>` (or `USAGE_MONITOR_STANDALONE_TOKEN`).
   - Supports `--data-dir`, `--app-data-dir`, `--gemini-dir`, `--ls-addr`, and `--csrf-token`.
3. **Antigravity CLI `statusLine` (Optional, Manual)**:
   - Run `node sidecars/panel/cli-statusline.mjs --install` (or configure `statusLine` manually) to render a single-line ANSI status bar (`--style pill|bar|compact`, `--preset compact|balanced|full`, `--json`).

---

## Local Development

All backend and frontend modules use pure Node.js ESM and a lightweight reactive component & incremental DOM patch engine (`defineComponent` + `domPatch`) with **no external npm dependencies** (Node.js 22.5+ recommended for built-in `node:sqlite`).

```bash
cd sidecars/panel

# Rebuild app.js and styles.css after modifying src/
npm run build

# Run unit and integration tests
npm test
```

## License

Licensed under the [GNU General Public License v3.0](LICENSE).
