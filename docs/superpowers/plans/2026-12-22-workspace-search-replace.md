# Workspace Search & Replace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-match workspace replacement previews, configurable search filters, and recent search history without losing unsaved editor work.

**Architecture:** Extend the existing Rust search command to emit one result per match with UTF-8 byte offsets and literal replacement previews. Keep the existing Search sidebar and save path; use a small pure JS byte-range helper for applying selected matches and preserve the preview snapshot for stale/dirty checks.

**Tech Stack:** Rust, Tauri 2 commands, vanilla JavaScript ES modules, CSS, Node's built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-22-ide-power-suite-design.md`

## Global Constraints

- Preserve the workspace-root traversal, symlink exclusion, and canonical path validation.
- Keep using the normal `read_file` / `save_file` path for replacement.
- Do not overwrite or implicitly save a file with a dirty editor tab; show “Save the file and rerun search.”
- Before applying a preview, verify the on-disk content still equals its preview snapshot; require a fresh search if it changed.
- Default the maximum file size to the current effective 500 KiB; reject non-positive limits and malformed regex/glob patterns.
- Escape dynamic content and use no `eval()` or unsafe dynamic `innerHTML`.
- Use only the requested Orbital Cobalt variables for new feature styling.
- Do not modify VFS transaction or policy/security behavior.
- Create the feature branch from `main` before source changes; never stage the
  pre-existing untracked release MSI.

## Review Focus

- **Invalid regex/glob or non-positive size:** return a visible error, never silently widen the search. Pin with Rust validation tests.
- **Directory exclusions such as `!node_modules`:** exclude descendants as well as an exact path. Pin with a nested-file Rust test.
- **Multiple matches and non-ASCII text:** preview every occurrence with byte offsets that remain valid for UTF-8. Pin with Rust and JS helper tests.
- **Dirty or stale files:** do not save or change a dirty editor buffer; disable stale previews and require a new search. Pin with UI smoke checks.
- **Replacement containing HTML-like text:** display as text, not markup. Pin with a preview-rendering smoke check.

---

### Task 1: Extend the workspace search contract

**Files:**
- Modify: `src-tauri/src/workspace.rs`
- Modify: `src-tauri/src/commands/workspace.rs`
- Create: `src-tauri/tests/workspace_search.rs`
- Test: `src-tauri/src/workspace.rs` (`#[cfg(test)] mod tests`)

**Interfaces:**
- Change `WorkspaceService::search_files_advanced` to accept
  `max_file_size_kb: Option<u64>` and `replace_with: Option<&str>`.
- Extend the Tauri command with `max_file_size_kb: Option<u64>` and
  `replace_with: Option<String>`. Default omitted size to 500 KiB.
- Keep each result's existing `file`, `line`, `snippet`, and `match_text` keys;
  add `start` and `end` as absolute UTF-8 byte offsets, `before_line`, and
  `after_line`. Return one entry per match, capped by `max_results`.
- Treat exclusion entries prefixed by `!` as exclusions. A directory-only
  exclusion matches that directory and its descendants. Invalid globs return
  `Err`, not an empty matcher.

- [x] **Step 1: Write failing Rust tests** named
  `search_advanced_skips_oversize_and_honors_glob_exclusions`,
  `search_advanced_returns_each_match_with_utf8_byte_offsets_and_literal_preview`,
  and `search_advanced_rejects_invalid_regex_glob_and_size`. Assert the exact
  matching files/count, byte ranges around a non-ASCII character, the preview
  line with a literal replacement, and an error for each invalid input class.
- [x] **Step 2: Run the targeted tests and verify failure**

  Run: `cargo test --manifest-path src-tauri/Cargo.toml --test workspace_search search_advanced_`
  
  Expected: compile/test failure because the new arguments, result fields, and
  validation are not implemented. The isolated test target imports the same
  workspace source modules without launching the baseline-failing app unit
  harness.
- [x] **Step 3: Implement the search contract** in `workspace.rs` and pass the
  command arguments through `commands/workspace.rs`. Preserve default ignored
  directories, binary-file skipping, and workspace-root traversal.
- [x] **Step 4: Run the targeted tests and verify they pass**

  Run: `cargo test --manifest-path src-tauri/Cargo.toml --test workspace_search search_advanced_`
  
  Expected: all three new tests pass.

### Task 2: Add safe preview application and history

**Files:**
- Create: `src/js/utils/search-preview.js`
- Modify: `src/js/components/search.js`
- Modify: `src/styles/components/explorer.css`
- Test: `tests/js/search-preview.test.js`
- Modify: `package.json` only if a `test:js` script is needed

**Interfaces:**
- `applyByteRangeReplacements(content, patches)` accepts
  `{ start: number, end: number, replacement: string }[]` and returns a string;
  it validates bounds and overlapping ranges and applies patches from the end
  of the UTF-8 byte array toward the start.
- `search_workspace_advanced` receives `maxFileSizeKb` and `replaceWith`.
- The Search panel groups every match by file, reads each file once to retain
  its snapshot, checks open tabs for `isDirty`, and exposes per-match Replace
  plus confirmed Replace All.
- Persist a bounded history (20 entries) of query, replacement, flags, globs,
  and file-size limit under `orbital_search_history`.

- [x] **Step 1: Write failing JS tests** for replacing multiple byte ranges in
  one file, replacing text after a non-ASCII character, and rejecting
  overlapping/out-of-range patches.
- [x] **Step 2: Run the helper tests and verify failure**

  Run: `node --test tests/js/search-preview.test.js`
  
  Expected: FAIL because the helper module is not implemented.
- [x] **Step 3: Implement the pure byte-range helper** in
  `src/js/utils/search-preview.js`.
- [x] **Step 4: Run the helper tests and verify they pass**

  Run: `node --test tests/js/search-preview.test.js`
  
  Expected: all helper tests pass.
- [x] **Step 5: Implement the Search UI** in `search.js`: collect filters,
  validate size locally, show backend errors inline, display escaped before /
  after lines per match, preserve result navigation, enforce dirty/stale checks,
  and refresh previews after a per-match save. Confirm Replace All before
  applying; report skipped dirty/stale files and save failures explicitly.
- [x] **Step 6: Add feature styles** to `explorer.css` using only the specified
  Orbital Cobalt variables and visible focus states.
- [x] **Step 7: Run JS tests and the production build**

  Run: `node --test tests/js/search-preview.test.js`
  
  Expected: PASS.

  Run: `npm run build`
  
  Expected: Vite build completes with zero errors.
- [x] **Step 8: Manually verify** regex and literal matching, invalid regex/glob
  messages, nested `!node_modules` exclusion, size filtering, multiple matches
  on one line, per-match replacement, Replace All confirmation, history
  persistence, dirty-file skip, stale-file refusal, and HTML-like search text.
  Repeat theme checks in Orbit Dark, Nebula Light, and Midnight Slate.

  Browser smoke verification used a mocked Tauri bridge because the integrated
  browser has no native IPC: previews rendered as text, byte-range replacement
  saved the expected content, dirty/stale files were skipped, history survived
  reload, Replace All displayed confirmation, and invalid size blocked IPC.
  Rust tests covered the backend filters; the native desktop end-to-end flow
  remains untested in this browser session.
- [ ] **Step 9: Commit the search subsystem** with only its implementation,
  tests, and directly related styles. Include the approved design and all three
  plan documents in this first feature commit.

  Run:

  ```powershell
  git add docs/superpowers/specs/2026-12-22-ide-power-suite-design.md docs/superpowers/plans/2026-12-22-workspace-search-replace.md docs/superpowers/plans/2026-12-22-keybinding-customizer.md docs/superpowers/plans/2026-12-22-terminal-power-tools.md src-tauri/src/workspace.rs src-tauri/src/commands/workspace.rs src-tauri/tests/workspace_search.rs src/js/utils/search-preview.js src/js/components/search.js src/styles/components/explorer.css tests/js/search-preview.test.js
  git commit -m "feat(search): add workspace replacement preview" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
  ```

### Task 3: Verify workspace-search integration

**Files:**
- Verify: `src-tauri/src/workspace.rs`
- Verify: `src-tauri/src/commands/workspace.rs`
- Verify: `src/js/components/search.js`
- Verify: `src/js/utils/search-preview.js`

- [x] **Step 1: Run all workspace-module Rust tests**

  Run: `cargo test --manifest-path src-tauri/Cargo.toml --test workspace_search`
  
  Expected: PASS; the source-module tests run in isolation from the baseline
  app-linked test executable, which fails to launch with Windows
  `STATUS_ENTRYPOINT_NOT_FOUND`.
- [x] **Step 2: Run all JS tests and production build**

  Run: `node --test tests/js/search-preview.test.js`
  
  Expected: PASS.

  Run: `npm run build`
  
  Expected: zero build errors.
