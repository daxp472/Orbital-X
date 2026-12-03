# Orbital X v2.5.1 — Native Rust LSP Client & Universal MCP Host

Orbital X **v2.5.1** introduces a **Native Rust LSP Client** with VFS Shadow Sync and a **Universal Model Context Protocol (MCP) Host & Client** with live-stream secret masking and Apple HIG design.

## Highlights
- **Native Rust LSP Client (`src-tauri/src/lsp/`):** Lazy-spawned `rust-analyzer`, `typescript-language-server`, `pyright-langserver`, and `gopls` over `Content-Length` JSON-RPC 2.0 stdio with `VfsEngine` shadow sync, Monaco live squiggles/hover/completion/Go-to-Definition, `#sb-lsp-indicator` status pill, and 4 agent LSP tools (`lsp_get_diagnostics`, `lsp_goto_definition`, `lsp_find_references`, `lsp_hover_type`).
- **Universal MCP Host (`src-tauri/src/mcp/`):** Supports Stdio, Streamable HTTP, and Legacy HTTP+SSE transports, `PolicyEngine` `ExternalMcp` gating, 1-click Cursor/Claude/VS Code config import, and dynamic `ToolRegistry` registration.
- **Apple HIG MCP Manager & Live-Stream Secret Masking:** Clean server cards, Enable/Disable switches, and an Edit MCP Server modal that masks `env`/`headers` (`••••••••••••`) on screen with on-demand Eye reveal and safe preservation on save.
- **In-Chat `@mcp` Workflow & Local-Model Guidance:** `@mcp:<server>/<resource>` pills, `/mcp:<server>:<prompt>` slash prompts, `[ACTIVE MCP CAPABILITIES]` schema guidance, and dedicated MCP tool execution cards.

## Verification
- `cargo test --lib --manifest-path src-tauri/Cargo.toml`: **112 passed, 0 failed**
- `npm run build`: **Passed**
