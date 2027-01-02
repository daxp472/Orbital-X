<div align="center">

<img src="app-icon.png" alt="Orbital X Logo" width="88" height="88" />

# Orbital X — Local-AI Desktop Coding IDE

**Fast, low-RAM autonomous AI coding IDE built in Rust + Tauri 2 — engineered for local models (Ollama & LM Studio) and cloud APIs.**  
*Native Rust Speed · 100% Private Local Inference · Safe Diff Checkpoints · Built Live on YouTube*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tauri 2](https://img.shields.io/badge/Tauri-2.0-blueviolet.svg?logo=tauri)](https://tauri.app)
[![Rust](https://img.shields.io/badge/Rust-1.90%2B-orange.svg?logo=rust)](https://www.rust-lang.org)
[![Latest Release](https://img.shields.io/badge/Release-v2.8.0-emerald.svg)](https://github.com/daxp472/Orbital-X/releases/latest)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-0078d4.svg)](https://github.com/daxp472/Orbital-X/releases/latest)
[![YouTube Live Series](https://img.shields.io/badge/YouTube-Built%20Live%20(50%2B%20Days)-FF0000.svg?logo=youtube&logoColor=white)](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5)

[Watch the 50+ Day Live Build](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5) • [Download](https://daxp472.github.io/Orbital-X/download.html) • [Documentation](https://daxp472.github.io/Orbital-X/docs.html) • [How It Works](#how-orbital-x-works) • [Key Features](#key-features) • [Contribute Live](#built-live-on-youtube-every-day)

</div>

---

## What is Orbital X? (In Simple Terms)

Most AI code editors wrap a heavy browser (Electron) around cloud-only APIs, eating **1.5–3+ GB of RAM** before you even open a project.

**Orbital X** is a lightweight native desktop IDE (**~100–200 MB idle RAM**) built with **Rust + Tauri 2 + Monaco Editor**. It brings **Cursor / Claude Code–grade agentic coding** directly to your own machine using **Ollama** or **LM Studio** (plus optional OpenAI, Anthropic, and Gemini keys stored in your OS Keychain).

---

## How Orbital X Works

```
Your Prompt ─▶ [1] Rust AST Index & Hybrid Memory (<5ms recall)
                   │
                   ▼
               [2] Locked KV-Cache Prompt + Dual-Model Routing (Ollama / LM Studio)
                   │
                   ▼
               [3] VFS Safe Staging + Red/Green Inline Diffs (Accept / Reject / /rewind)
                   │
                   ▼
               [4] LSP Diagnostics + Automated Test Runner + Self-Healing Loop
```

1. **Instant Codebase Indexing (`<1ms`–`<15ms`):** Instead of burning slow model turns searching folders, Rust indexes your symbols, imports, and project architecture into memory and a persistent **Spec Tree & Task DAG**.
2. **Fast Local AI Inference:** A locked prompt prefix preserves Ollama/LM Studio's **KV-cache**, a small fast model (`1.5B–3B`) handles instant Tab autocomplete and prefetching, and your primary model focuses purely on reasoning and surgical symbol edits (`edit_symbol_body`).
3. **Safe Review & Rollback:** AI changes never blind-overwrite your repo. Review diffs per-hunk or per-file inside Monaco (`Alt+Y` / `Alt+N`), or roll back an entire turn with `/rewind`. Rejecting a diff even teaches Orbital X's memory what pattern to avoid next time.
4. **60fps Zero-Jank UI:** Streamed tokens coalesce on `requestAnimationFrame`, closed code blocks freeze incrementally, and long chats auto-fold older turns so 8 GB–16 GB laptops stay silky smooth.

---

## Built Live on YouTube Every Day (50+ Days)

**Orbital X is built 100% in public — live on YouTube every day.**  
Across **50+ days of unedited live streams**, every subsystem — from the Rust Virtual File System and modular AI engines to Monaco inline diffs, Virtual Memory paging, and LSP integration — has been designed, tested, and shipped live with the community.

> **Watch the full 50+ day build journey:**  
> **[Orbital X Live Build Playlist on YouTube →](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5)**

### How Community Contributions Work
1. **Pick an Issue or Idea:** Browse [Open Issues](https://github.com/daxp472/Orbital-X/issues) (including [`good first issue`](https://github.com/daxp472/Orbital-X/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)) or read [CONTRIBUTING.md](CONTRIBUTING.md).
2. **Open a Pull Request:** Target `main` with focused, well-tested changes.
3. **Live Review & Merge on Stream:** Every contributor PR is **reviewed, verified, credited, and merged live on YouTube** with the community watching.

---

## Performance & Ultra-Low Memory Footprint

| IDE / Environment | Idle RAM | Active AI + Workspace RAM | Virtual Memory Context Extension |
|---|---|---|---|
| **Orbital X (Tauri 2 + Rust)** | **~100–200 MB** | **~300–500 MB** (`382.2 MB` verified) | **1–4 GB Opt-In System RAM Context Pool** (`<2ms` recall) |
| **VS Code / Cursor (Electron)** | ~800–1,200 MB | ~1,400–2,200 MB+ | N/A |
| **IntelliJ / JetBrains (JVM)** | ~1,100–1,600 MB | ~2,000–3,500 MB+ | N/A |

<div align="center">

![Orbital X Active Workspace Memory Benchmark — 382.2 MB in Windows Task Manager](assets/benchmarks/orbital-x-ram-benchmark.png)

*Live Windows Task Manager capture: Orbital X running a full workspace, Monaco Editor, WebView2 GPU compositing, and local-AI tooling at **382.2 MB** total memory.*

</div>

---

## Key Features

### Modular Rust Engine Pipeline (`src-tauri/src/engines/`)
Deterministic Rust engines keep local models accurate, fast, and grounded:
- **`index_engine`** — Sub-15ms incremental Rust AST, symbol & BM25 workspace index with import-proximity boosting.
- **`spec_tree_engine` & `orchestrator_engine`** — Persistent Project Specification Tree + dependency-ordered Task DAG (`Db → Types → Backend → Frontend → Tests`) so long sessions never lose progress across restarts or compactions.
- **`memory_graph_engine`** — Hybrid BM25 knowledge graph + call/import edges (`<5ms` recall) that automatically learns from `Reject` / `Reject All` feedback and passing test commands.
- **`speculative_engine`** — Pairs a fast local worker (`<=4B`) for `<150ms` Tab-to-Jump autocomplete & RAM prefetching with your primary coder model (`7B–32B+`).
- **`goal_engine` & `convention_engine`** — Locks an immutable mission anchor and prevents duplicate sibling files.
- **`loop_guard_engine`, `quality_engine` & `recovery_engine`** — Halts semantic loops, blocks placeholder stubs or leaked secrets, and turns raw compiler/test errors into structured fix actions.
- **`sync_bus`** — Real-time event bus keeping Monaco, File Explorer, Terminal, Git Worktrees, and the **4-Tab Execution Inspector** (`/inspect`) live-synced.

### Safe Edits, Checkpoints & Developer Ergonomics
- **Per-Hunk & Batch Diff Review:** Inline Red/Green Monaco diffs with `Accept` / `Reject` per hunk, per file (`Alt+Y` / `Alt+N`), or across the whole turn.
- **Turn Checkpoints & `/rewind`:** Every user turn saves a pre-edit workspace snapshot under `C:\OrbitalX\checkpoints\` — rewind any time via `/rewind` or the `Restore` button.
- **Git Worktrees & Smart `/commit` + `/pr`:** Run isolated agent branches with `/worktree` and generate diff-grounded conventional commits.
- **1–4 GB RAM Context Pager (`VRAM ↔ RAM`):** Pages bulky file reads out of tight LLM VRAM at `65%` capacity into bounded system RAM (`<2ms` recall) with automatic 3-tier compaction at `90%`.
- **Native LSP & Sandboxed MCP:** Built-in `typescript-language-server`, `pyright`, `rust-analyzer`, opt-in **Rust Intelligence (`ridx`)**, plus sandboxed MCP servers and daily redacted logs (`C:\OrbitalX\logs\`).

---

## Operating Modes

Security policies are enforced inside Rust (`PolicyEngine`) — the UI cannot bypass them:

| Action | Agent Pro Mode | Dev Mode (Default) | User Mode |
|---|---|---|---|
| Reads, searches, skills, web research | Automatic | Automatic | Approval Required |
| File creation & edits | Automatic (Baseline + 2PC) | Approval + Monaco Diff | Approval + Monaco Diff |
| Safe build / test commands | Automatic (Sandboxed) | Approval (Sandboxed) | Approval (Sandboxed) |
| Arbitrary commands, git commits | Approval Required | Approval Required | Approval Required |
| Destructive deletions | Two-Stage Confirmation | Two-Stage Confirmation | Two-Stage Confirmation |

> Switch modes anytime with `Alt + M` or via the mode pill in the composer header. Use **`Ask`** type for read-only Q&A and **`Chat`** type for coding execution.

---

## Quick Start with Ollama or LM Studio

```powershell
# 1. Install Ollama and pull a primary coding/reasoning model:
ollama pull qwen3:latest

# 2. (Optional) Pull a fast lightweight model for instant Tab-to-Jump & speculative prefetch:
ollama pull qwen2.5-coder:1.5b
```

Using **LM Studio**? Start the local server (`http://localhost:1234/v1`), open **Settings → Models**, and click **`Detect LM Studio`** + **`⚡ Auto-Tune Hardware Profile`**.

Download installers from **[GitHub Releases](https://github.com/daxp472/Orbital-X/releases/latest)** or the **[Download Center](https://daxp472.github.io/Orbital-X/download.html)** (`Windows x64`, `Portable USB`, `macOS Apple Silicon`, `Linux AppImage / .deb`).

---

## Essential Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + L` | Focus agent chat composer |
| `Ctrl + K` | Inline editor quick edit |
| `F2` | Workspace-wide symbol rename & import updater |
| `Alt + Y` / `Alt + N` | Accept / Reject active file diff |
| `Alt + M` | Cycle operating mode (`AgentPro` / `Developer` / `User`) |
| `Ctrl + \` / `Ctrl + J` | Toggle integrated terminal |
| `Ctrl + Shift + A` | Toggle agent sidebar dock |
| `Ctrl + Shift + G` | Source control & Git diffs |
| `F1` / `Ctrl + Shift + P` | Command Palette & Shortcuts |

---

## Building from Source

**Prerequisites:** Rust 1.90+, Node.js 18+, Visual Studio C++ Build Tools (Windows).

```powershell
git clone https://github.com/daxp472/Orbital-X.git
cd Orbital-X
npm install

npm run dev:tauri                       # Development mode
npm run tauri build -- --bundles nsis   # Production Windows NSIS installer
```

---

## Documentation & Community

- **[YouTube Live Build Series (50+ Days)](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5)** — Watch Orbital X built live & see contributor PRs merged on stream
- **[Official Website](https://daxp472.github.io/Orbital-X/)** · **[Docs](https://daxp472.github.io/Orbital-X/docs.html)** · **[Download Center](https://daxp472.github.io/Orbital-X/download.html)**
- **[Architecture Guide](ARCHITECTURE.md)** · **[Contributing](CONTRIBUTING.md)** · **[Security Policy](SECURITY.md)** · **[Changelogs](changelogs/)**

---

## License

Open-source under the **[MIT License](LICENSE)**.
