<div align="center">

<img src="app-icon.png" alt="Orbital X Logo" width="88" height="88" />

# Orbital X — Local-AI Desktop Coding IDE

**High-performance, memory-conscious autonomous AI coding IDE powered by your own local models.**  
*Native Rust Speed · Streaming Responses · 100% Private Inference · Built Live on YouTube*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tauri 2](https://img.shields.io/badge/Tauri-2.0-blueviolet.svg?logo=tauri)](https://tauri.app)
[![Rust](https://img.shields.io/badge/Rust-1.90%2B-orange.svg?logo=rust)](https://www.rust-lang.org)
[![Latest Release](https://img.shields.io/badge/Release-v2.7.0-emerald.svg)](https://github.com/daxp472/Orbital-X/releases/latest)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-0078d4.svg)](https://github.com/daxp472/Orbital-X/releases/latest)
[![YouTube Live Series](https://img.shields.io/badge/YouTube-Built%20Live%20(47%2B%20Days)-FF0000.svg?logo=youtube&logoColor=white)](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5)

[Watch the 47-Day Live Build](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5) • [Download](https://daxp472.github.io/Orbital-X/download.html) • [Documentation](https://daxp472.github.io/Orbital-X/docs.html) • [Key Features](#key-features) • [Contributing Live](#built-live-on-youtube-every-day) • [Build from Source](#building-from-source)

</div>

---

## Built Live on YouTube Every Day

**Orbital X is engineered 100% in public — live on YouTube every single day.**  
Across **47+ days of unedited live streams**, every subsystem — from the Rust VFS and modular AI engines to Monaco inline diffs, Virtual Memory paging, and LSP integration — has been designed, debugged, and shipped live with the community.

> **Watch the full 47+ day build journey:**  
> **[Orbital X Live Build Playlist on YouTube →](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5)**

### How Live Community Contributions Work
1. **Pick an Issue or Idea:** Browse [Open Issues](https://github.com/daxp472/Orbital-X/issues) (including [`good first issue`](https://github.com/daxp472/Orbital-X/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)) or read [CONTRIBUTING.md](CONTRIBUTING.md).
2. **Open a Pull Request:** Target `main` with clean, focused changes and verification steps.
3. **Live Review & Merge on Stream:** Every contributor PR is **inspected, security-checked, credited, and merged live on YouTube** with the community watching — and linked issues are closed automatically once shipped.

---

## Performance & Ultra-Low Memory Footprint

While Electron and JVM IDEs routinely consume **1–2+ GB of RAM**, Orbital X runs on **Tauri 2 + Rust** with native OS WebView2 — idling at **~100–200 MB RAM** and holding **~300–500 MB active RAM** even during full local-AI editing sessions.

| IDE / Environment | Idle RAM | Active AI + Workspace RAM | Virtual Memory Context Extension |
|---|---|---|---|
| **Orbital X (Tauri 2 + Rust)** | **~100–200 MB** | **~300–500 MB** (`382.2 MB` verified) | **1–4 GB Opt-In System RAM Context Pool** (`<2ms` recall) |
| **VS Code / Cursor (Electron)** | ~800–1,200 MB | ~1,400–2,200 MB+ | N/A |
| **IntelliJ / JetBrains (JVM)** | ~1,100–1,600 MB | ~2,000–3,500 MB+ | N/A |

<div align="center">

![Orbital X Active Workspace Memory Benchmark — 382.2 MB in Windows Task Manager](assets/benchmarks/orbital-x-ram-benchmark.png)

*Live Windows Task Manager capture: Orbital X running a full project workspace, Monaco Editor, WebView2 GPU compositing, and local-AI tooling at **382.2 MB** total memory.*

</div>

---

## Key Features

### Modular Rust Engine Pipeline (`src-tauri/src/engines/`)
Deterministic Rust engines replace fragile prompt heuristics and run across every turn:
- **`goal_engine`** — Locks an immutable `[ACTIVE MISSION ANCHOR]` so long multi-step runs never drift off-task.
- **`convention_engine`** — Scans workspace stack & sibling files to block duplicate file creation (e.g., `patient.controller.js` when `patient.js` already owns the entity).
- **`loop_guard_engine`** — Halts semantic repetition (`>= 80%` Jaccard trigram similarity), duplicate consecutive tool calls, and repeated identical errors.
- **`parser_engine`** — Strips leaked control tokens, repairs malformed JSON tool arguments, and extracts `<file>` / fenced code blocks.
- **`quality_engine`** — Rejects stub placeholders, hardcoded secrets, and unbalanced braces before files hit disk.
- **`recovery_engine`** & **`verification_engine`** — Translates raw OS/LSP/build errors into structured `[ERROR CAUSE]` + `[FIX BLOCKS]` and reconciles completed files with task plans.

### Virtual File System (VFS), Checkpoints & `/rewind`
- **Inline Red/Green Diffs & Batch Review:** Review edits inside Monaco with per-file `[✓ Accept]` / `[✕ Reject]` (`Alt+Y` / `Alt+N`) or `[✓ Accept All]` / `[✕ Reject All]`.
- **Pre-Edit Baseline Snapshots:** Every mutation records an authoritative pre-turn baseline in Rust across all modes (`AgentPro`, `Developer`, `User`), so rejecting reverts existing files atomically and deletes newly created files cleanly.
- **Persistent Turn Checkpoints & `/rewind`:** Every user turn saves a persistent snapshot under `C:\OrbitalX\checkpoints\` with pre-turn file baselines and conversation state — rewind via `/rewind` or the per-message `Restore` button.

### 1–4 GB Virtual Memory Context Pager (`VRAM ↔ RAM`)
- Proactively pages bulky file reads and stale tool outputs out of tight LLM VRAM at `65%` capacity into a bounded `1–4 GB` Rust System RAM pool, recalling matching chunks in `<2ms` and auto-compacting cleanly at `90%`.

### Local-First AI, LSP & MCP Ecosystem
- **Ollama + Multi-Provider Support:** Works offline-first with Ollama (`qwen3`, `qwen2.5-coder`, `llama3.2`) or cloud APIs (OpenAI, Anthropic, Gemini, OpenRouter) with keys stored in OS Keychain.
- **Native Rust LSP (`LspManager`):** Built-in language intelligence including `typescript-language-server`, `pyright`, `rust-analyzer`, and opt-in **Rust Intelligence (`ridx`)**.
- **Sandboxed MCP Host:** Connect external Model Context Protocol servers with per-tool approval policies and live logs.
- **Enterprise Isolation & Audit Logs:** Win32 Job Object sandboxing (`IsolationEngine`), 4-stage diagnostic error codes (`OX-100`–`OX-500`), and daily redacted logs under `C:\OrbitalX\logs\`.

---

## Operating Modes

Security policies are enforced inside Rust (`PolicyEngine`) — frontend actions cannot bypass them:

| Action | Agent Pro Mode | Dev Mode (Default) | User Mode |
|---|---|---|---|
| Reads, searches, skills, web research | Automatic | Automatic | Approval Required |
| File creation & edits | Automatic (Baseline + 2PC) | Approval + Monaco Diff | Approval + Monaco Diff |
| Safe build / test commands | Automatic (Sandboxed) | Approval (Sandboxed) | Approval (Sandboxed) |
| Arbitrary commands, git commits | Approval Required | Approval Required | Approval Required |
| Destructive deletions | Two-Stage Confirmation | Two-Stage Confirmation | Two-Stage Confirmation |

> Switch modes anytime with `Alt + M` or via the mode pill in the composer header.

---

## Quick Start with Ollama

```powershell
# Install Ollama and pull your preferred coding model:
ollama pull qwen3:latest

# (Optional) Pull a fast lightweight model for inline Tab completions:
ollama pull qwen2.5-coder:1.5b
```

Download the installer from **[GitHub Releases](https://github.com/daxp472/Orbital-X/releases/latest)** or the **[Download Center](https://daxp472.github.io/Orbital-X/download.html)** (`Windows x64`, `Portable USB`, `macOS Apple Silicon`, `Linux AppImage / .deb`).

---

## Essential Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + L` | Focus agent chat composer |
| `Ctrl + K` | Inline editor quick edit |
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

npm run dev:tauri                  # Development mode
npm run tauri build -- --bundles nsis   # Production Windows NSIS installer
```

---

## Documentation & Community

- **[YouTube Live Build Series (47+ Days)](https://youtube.com/playlist?list=PLIEa1ZjuqpL4&si=nJUWtpqBm_BONnl5)** — Watch Orbital X built live & see contributor PRs merged on stream
- **[Official Website](https://daxp472.github.io/Orbital-X/)** · **[Docs](https://daxp472.github.io/Orbital-X/docs.html)** · **[Download Center](https://daxp472.github.io/Orbital-X/download.html)**
- **[Architecture Guide](ARCHITECTURE.md)** · **[Contributing](CONTRIBUTING.md)** · **[Security Policy](SECURITY.md)** · **[Changelogs](changelogs/)**

---

## License

Open-source under the **[MIT License](LICENSE)**.
