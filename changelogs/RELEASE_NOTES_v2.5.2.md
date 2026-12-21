# Orbital X v2.5.2 — Orbital Cobalt UI, Modular Design System & Polish

Orbital X **v2.5.2** refines the desktop IDE experience with a modular CSS design system, verified 4-theme Monaco synchronization, restored Orbital X & AI branding, and titlebar/terminal layout fixes—building on top of our **Native Rust LSP Client**, **Sandboxed MCP Host**, and **Modular `ToolRegistry` Backend Architecture**.

## Highlights
- **Orbital Cobalt UI & Modular CSS (`src/styles/components/*`):** Split `components.css` into `chrome.css`, `explorer.css`, `composer.css`, and `overlays.css` with refined `tokens.css` and `themes.css`.
- **Verified 4-Theme Switching + Monaco Sync:** Fixed `Midnight Slate` and `High Contrast` `data-theme` mapping in `settings.js` so `Orbit Dark`, `Nebula Light`, `Midnight Slate`, and `High Contrast` update both UI tokens and Monaco Editor themes in real time.
- **Restored Logos & Layout Fixes:** Restored `/logo.png` across the welcome screen, AI chat hero, splash, and titlebar; aligned the `DEV MODE` pill; removed the redundant titlebar model box; and prevented welcome-screen overflow over the bottom Terminal panel.
- **Native Rust LSP & Sandboxed MCP Host:** Full `rust-analyzer`, `tsserver`, `pyright`, and `gopls` support with VFS Shadow Sync, plus Stdio/HTTP/SSE MCP servers with live-stream secret masking (`KEY=••••••••••••`).
