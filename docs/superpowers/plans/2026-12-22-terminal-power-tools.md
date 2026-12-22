# Terminal Power Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete terminal split presets, focused output search, and visible clear-scrollback behavior while preserving live sessions and command history.

**Architecture:** Extend the existing two-pane terminal controller and its toolbar. Persist split ratio with terminal metadata, reuse the existing search renderer, and scope shortcuts to terminal focus so editor shortcuts continue to work.

**Tech Stack:** Vanilla JavaScript ES modules, Tauri terminal commands, CSS.

**Spec:** `docs/superpowers/specs/2026-12-22-ide-power-suite-design.md`

## Global Constraints

- Preserve active shell processes, terminal session state, and command history when clearing visible scrollback.
- Keep two interactive side-by-side panes and the draggable divider; offer 50/50 and 1:2 ratios.
- `Ctrl+F` opens terminal output search only when terminal is focused.
- `Ctrl+Shift+K` clears scrollback; retain existing `Ctrl+L` clear behavior for compatibility.
- Keep output search literal, safe, and navigable with match count plus Next/Prev.
- Use only the specified Orbital Cobalt variables for new feature styling.
- Preserve `:focus-visible` and accessible labels.
- Create the feature branch from `main` before source changes; never stage the
  pre-existing untracked release MSI.

## Review Focus

- **Clear while a command is running:** remove displayed buffer only; keep process, shell, and command history. Pin with manual active-command smoke check.
- **Clear after split:** clear the active pane only and retain the other pane. Pin with manual two-pane smoke check.
- **Search from editor vs terminal:** editor Ctrl+F remains editor find; terminal Ctrl+F searches output only while terminal-focused. Pin with manual focus checks.
- **Switching panes during search:** next/previous and count refer to the active terminal buffer, not the previously active pane. Pin with manual pane-switch check.
- **Resize and persisted split ratio:** maintain usable pane widths after resize and reload. Pin with manual 50/50 and 1:2 checks.

---

### Task 1: Add split ratio presets

**Files:**
- Modify: `src/js/components/terminal.js`
- Modify: `src/js/state/store.js` only if a default ratio is needed
- Modify: `index.html`
- Modify: `src/styles/components/chrome.css`

**Interfaces:**
- Add `state.terminal.splitRatio`, valid values `0.5` and `1 / 3`; default
  `0.5`, persist with existing terminal metadata.
- Export `setTerminalSplitRatio(ratio)` and allow
  `toggleTerminalSplit(ratio = state.terminal.splitRatio)` to use either preset.
- Keep the existing Split Terminal button as the 50/50 toggle. Add an accessible
  adjacent ratio menu with `50/50` and `1:2` actions.
- Retain the current draggable resizer and clamp drag widths to 25–75%.

- [x] **Step 1: Implement ratio state and apply the width** to pane A and pane B
  when split mode is enabled. Persist the selected ratio through
  `persistTerminalMeta()`.
- [x] **Step 2: Add ratio choices** to the terminal toolbar with semantic
  buttons and keyboard-visible focus states.
- [x] **Step 3: Run the production build**

  Run: `npm run build`
  
  Expected: Vite build completes with zero errors.
- [x] **Step 4: Manually verify** both ratios, resizer interaction, toggling
  split off/on, and saved ratio after restart.
- [x] **Step 5: Commit the split-ratio change** with only related terminal
  markup, controller, state, and styles.

  Run:

  ```powershell
  git add src/js/components/terminal.js src/js/state/store.js index.html src/styles/components/chrome.css
  git commit -m "feat(terminal): add split ratio presets" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
  ```

### Task 2: Complete output search and clear scrollback

**Files:**
- Modify: `src/js/components/terminal.js`
- Modify: `index.html`
- Modify: `src/js/services/keybindings.js`
- Test: `tests/js/keybindings.test.js`
- Modify: `src/styles/components/chrome.css`
- Modify: `src/styles/polish.css` only if the existing search-bar rules need
  direct extension to avoid style-order conflicts

**Interfaces:**
- Keep `openTerminalSearch()`; wire it to terminal output focus and use the
  registered `terminal.find` combo (`Ctrl+F`) only inside terminal panes.
- Keep `clearActiveTerminal()` and wire the visible Clear Scrollback button and
  registered `terminal.clearScrollback` combo (`Ctrl+Shift+K`).
- Add `terminal.find` (`Ctrl+F`), `terminal.clearScrollback` (`Ctrl+Shift+K`),
  and `terminal.split` (`Ctrl+Shift+5`) to the shared keybinding registry.
- Preserve `Ctrl+L` clear as a compatibility alias.
- On pane/session changes, refresh the active pane's search highlights/count;
  Previous and Next wrap within the active session.

- [x] **Step 1: Show the existing Clear button** in the toolbar, give it the
  Clear Scrollback accessible name, and ensure it clears only the active
  session's rendered buffer.
- [x] **Step 2: Add terminal-scoped registry entries** and unit tests for the
  three defaults; wire split, search, and clear handlers to current custom
  bindings.
- [x] **Step 3: Scope terminal search and clear handlers** to terminal command
  inputs and output panes. Keep the search bar's Escape, Enter, Previous, and
  Next behaviors.
- [x] **Step 4: Keep search navigation synchronized** with the active pane and
  re-render without highlights when search closes or the term is empty.
- [x] **Step 5: Style controls and match states** with the specified existing
  theme variables and visible focus indicators.
- [x] **Step 6: Run keybinding tests and the production build**

  Run: `node --test tests/js/keybindings.test.js`
  
  Expected: PASS.

  Run: `npm run build`
  
  Expected: zero build errors.
- [x] **Step 7: Manually verify** literal search, zero and multiple matches,
  next/previous wrap, closing search, Ctrl+F in editor vs terminal, Ctrl+Shift+K
  in each pane, clear while a process runs, and unchanged command history.
  Repeat toolbar/search appearance in all three themes.

  Browser smoke verified the two split ratios and persisted layout, 25–75%
  drag clamping, terminal-vs-editor Ctrl+F, live custom terminal bindings,
  active-pane search refresh, literal zero/multiple matches and wraparound,
  visible clear, and unchanged command history. The browser has no native
  Tauri IPC, so clearing while a real shell command is running was not exercised.
- [x] **Step 8: Commit terminal search and clear behavior** with only directly
  related files.

  The split-ratio and search/clear work were committed together as
  `725305f` because the changes share the terminal controller, markup, and
  styles.

  Run:

  ```powershell
  git add src/js/components/terminal.js src/js/services/keybindings.js index.html src/styles/components/chrome.css src/styles/polish.css tests/js/keybindings.test.js
  git commit -m "feat(terminal): add output search and clear scrollback" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
  ```

### Task 3: Final integration and delivery

**Files:**
- Verify: `src/js/components/terminal.js`
- Verify: `src/js/services/keybindings.js`
- Verify: `src/js/components/keybindings.js`
- Verify: `index.html`
- Verify: `src/styles/components/chrome.css`

- [x] **Step 1: Run the required application build**

  Run: `npm run build`
  
  Expected: zero errors.
- [x] **Step 2: Run the required Rust check**

  Run: `cargo check --manifest-path src-tauri/Cargo.toml`
  
  Expected: zero errors.
- [x] **Step 3: Review the final diff** for unrelated changes, escaped dynamic
  content, accidental release MSI staging, and all acceptance criteria.

  Final review found and fixed stale Monaco shortcuts after rebinding: editor
  actions now return disposables so the previous chord is removed. Workspace
  replacement now verifies that search results still match the file snapshot,
  and malformed shortcut storage is reported rather than silently ignored.
- [x] **Step 4: Inspect** `.github/pull_request_template.md` and
  `.github/PULL_REQUEST_TEMPLATE/`; use the applicable template verbatim in
  structure and include `Closes #25, Closes #32, Closes #34`.

  Final verification:
  - `node --test tests/js/keybindings.test.js tests/js/search-preview.test.js tests/js/terminal-layout.test.js` — 24 passed.
  - `npm run build` — passed.
  - `cargo check --manifest-path src-tauri/Cargo.toml` — passed.
  - `cargo test --manifest-path src-tauri/Cargo.toml --test workspace_search` — 29 passed.
  - Full `cargo test --manifest-path src-tauri/Cargo.toml` could not launch the
    app-linked Windows test executable (`0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND`).
  - Browser state check: customized `Ctrl+Alt+W` toggled wrapping off; the
    prior `Alt+Z` left it off.
- [x] **Step 5: Push the feature branch and open an unmerged PR** targeting
  `main`; include exact build/check command results and report any manual
  verification not performed. Do not merge.

  Run: `git push -u origin feat/copilot-ide-power-suite`

  Opened [PR #81](https://github.com/daxp472/Orbital-X/pull/81); it remains
  open and unmerged.
