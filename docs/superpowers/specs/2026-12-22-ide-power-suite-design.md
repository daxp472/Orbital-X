# Orbital X IDE Power Suite Design

## Intent

Complete and extend the existing workspace search/replace, keyboard shortcut,
and integrated terminal experiences. These workflows serve developers who need
to make safe multi-file edits, adapt shortcuts, and inspect concurrent terminal
output without disrupting existing sessions.

## Goals

- Preview workspace replacements before applying them, support individual and
  confirmed bulk replacement, and retain recent search/replace entries.
- Filter workspace search by regex, case, whole word, include/exclude globs,
  and a configurable maximum file size while preserving canonical path checks.
- Add a dedicated, accessible keybinding customizer that records shortcuts,
  reports conflicts, offers swap/override, resets defaults, and persists
  bindings under `orbital_keybindings`.
- Preserve the current Settings shortcuts reference while making the modal
  reachable from Settings and the menu.
- Complete the existing terminal split/search/clear UX, including a visible
  clear-scrollback control, contextual search shortcut, next/previous search,
  and split ratio choices.
- Keep the three requested themes working and use the Orbital Cobalt tokens
  `--bg-canvas`, `--bg-elevated`, `--bg-hover`, `--color-primary`,
  `--border-color`, `--text-primary`, and `--text-muted` for new feature
  styling.

## Non-goals

- Replacing the existing Search, terminal, or global keybinding subsystems.
- Changing VFS transaction or agent policy/security behavior.
- Reworking unrelated settings, editor commands, themes, or terminal shell
  management.
- Merging the pull request.
- Inflating implementation size to satisfy a line-count target when a smaller
  change fully meets the requested behavior.

## Anti-goals

- Applying replacements without a clear user action and a bulk confirmation.
- Silently accepting malformed patterns or silently losing custom bindings.
- Binding a captured shortcut that is reserved by the OS or webview.
- Introducing unsafe dynamic HTML, `eval()`, hard-coded theme colors, or
  behavior that bypasses workspace path validation.
- Discarding the existing untracked release MSI or including it in the branch.

## Current state and constraints

- `src/js/components/search.js` already drives regex/case/whole-word search,
  separate include/exclude fields, and confirmed Replace All. It currently
  writes complete files through `read_file` / `save_file`, but does not show
  replacement previews or expose the Rust searcher's fixed 500 KiB limit.
- `WorkspaceService::search_files_advanced` implements matching and glob
  filtering in `src-tauri/src/workspace.rs`; the Tauri command is in
  `src-tauri/src/commands/workspace.rs`. Preserve its workspace-root traversal,
  symlink exclusion, and canonical validation on file operations.
- `src/js/services/keybindings.js` maintains the shortcut registry and
  `settings.js` already has an editable shortcuts reference. The current service
  writes `orbital_custom_keybindings`, rejects collisions, and lacks an explicit
  disabled-binding state. The new key must be `orbital_keybindings`; read the
  legacy key as a migration source when no new-key value exists.
- `terminal.js` already provides two pane groups, a draggable divider, output
  search, and buffer clearing. The clear toolbar button is hidden, pane ratio
  presets are absent, and terminal-specific search/clear bindings need to be
  made explicit without intercepting shortcuts in unrelated editor inputs.
- The requested Orbital Cobalt tokens are defined in `tokens.css` and theme
  overrides exist for `orbit-dark`, `nebula-light`, and `midnight-slate`.
- The current checkout is `main` at `origin/main`, with an unrelated untracked
  MSI. Work on a new branch from `main` and leave that MSI untouched.

## Approaches

1. **Incremental integration (selected).** Extend the existing Rust search
   command and Search panel; add the customizer as a small new component using
   the existing keybinding registry; and finish the existing terminal controls.
   This preserves normal save paths and existing state while limiting regression
   risk. The user selected this approach.
2. **Broader subsystem refactor.** Replace the existing search, shortcut, and
   terminal controllers with new shared abstractions before adding the requested
   UX. This increases the touched surface and risks established behavior without
   being necessary to satisfy the requirements.

## Design

### Workspace search and replacement

- Keep the existing Search sidebar, toggles, separate include/exclude inputs,
  result navigation, and `save_file` path.
- Add a positive maximum file size in KiB, defaulting to the current effective
  500 KiB limit. Pass it through the Tauri command to
  `WorkspaceService::search_files_advanced`; reject invalid regex/glob input
  with an inline error rather than widening the search silently.
- Treat comma-separated exclusion entries prefixed with `!` as exclusions too;
  directory exclusions must match descendants. Retain the existing include and
  exclude fields.
- Build replacement previews from the same matching semantics used by search,
  including multiple matches on a line. Each preview displays the matched
  before/after line and has a per-match Replace action; Replace All requires
  confirmation. Read previews from disk. Skip any file with a dirty editor tab
  and show an inline “Save the file and rerun search” message; do not overwrite
  disk content or silently save unrelated editor changes. Before applying any
  other preview, verify the on-disk content still matches the preview snapshot.
  If it changed, disable that preview and require a fresh search.
- Persist a bounded recent history of search/replace terms and filters in
  `localStorage`. Render dynamic content as escaped text or DOM text nodes.

### Keybinding customizer

- Add `src/js/components/keybindings.js` for modal rendering and recording;
  reuse and extend the existing service registry and keep the Settings shortcut
  table available as a reference.
- Add bindings for editor, Agent Chat, terminal, VFS accept/reject (`Alt+Y` /
  `Alt+N`), mode switch (`Alt+M`), and Command Palette. Add or route actions
  through the current global/editor/terminal handlers so the displayed combo
  actually invokes its command.
- On conflict, show the conflicting command and offer **Swap** (exchange
  combos) or **Override** (assign the captured combo here and disable the
  conflicting binding). App-global bindings conflict with all scopes; editor
  and terminal bindings conflict within their own focused contexts, but may
  share a combo with each other. Route handlers by focus so contextual bindings
  do not intercept shortcuts in unrelated panes.
- Escape cancels and Tab is trapped without recording. Reject known
  OS/webview-reserved chords using a platform-aware denylist. Support individual
  and reset-all-to-defaults actions.
- Store custom values under `orbital_keybindings`; migrate existing values from
  `orbital_custom_keybindings` only when the new key is absent. Surface storage
  failures to the user rather than reporting a false success.

### Terminal

- Retain the current interactive sessions and two-pane rendering. Add 50/50 and
  1:2 side-by-side split presets while preserving the draggable resizer and
  current session behavior.
- Show the Clear Scrollback toolbar button and bind `Ctrl+Shift+K` when a
  terminal pane is focused. Clear only rendered scrollback, retaining command
  history and the running shell/session.
- Bind `Ctrl+F` to terminal output search only while terminal input/output or
  the terminal panel is focused. Keep match count and next/previous navigation
  synchronized with the active pane; avoid hijacking editor find.

### Accessibility, safety, and styling

- Use semantic buttons, accessible names, keyboard focus, and visible
  `:focus-visible` states for new controls and the modal.
- Escape dynamic text with the existing `escapeHtml` pattern or create text
  nodes; do not use `eval()` or interpolate untrusted content into HTML.
- Use only the requested existing Orbital Cobalt variables in new styles and
  test the three requested themes.
- Preserve `WorkspaceService` canonical path checks and the application's
  normal save flow.

## Validation and delivery

- Add focused tests for Rust search size/glob behavior and frontend behavior
  where an existing test seam is available.
- Run `npm run build` and
  `cargo check --manifest-path src-tauri/Cargo.toml`; report actual results.
- Create a feature branch from `main`, commit only task changes, push to
  `origin`, and open an unmerged PR targeting `main`. Inspect and follow the
  repository PR template; include `Closes #25, Closes #32, Closes #34` in its
  body. Do not include issue #53 in the closing references unless the user
  changes that instruction.
