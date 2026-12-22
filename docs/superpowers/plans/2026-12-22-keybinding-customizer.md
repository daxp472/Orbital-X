# Keybinding Customizer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an accessible keybinding customizer modal with live conflict resolution, reset actions, and durable custom shortcuts.

**Architecture:** Extend `src/js/services/keybindings.js` as the single registry and persistence layer. Add a dedicated modal component and route app/editor/terminal shortcuts through the existing handlers; retain the Settings shortcut reference and use it to open the modal.

**Tech Stack:** Vanilla JavaScript ES modules, Tauri webview DOM, CSS, Node's built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-22-ide-power-suite-design.md`

## Global Constraints

- Keep the Settings shortcut reference and add a dedicated modal reachable from Settings and the menu.
- Persist under `orbital_keybindings`; migrate `orbital_custom_keybindings` only if the new key is absent.
- App-global bindings conflict with all scopes; editor and terminal bindings conflict within their own focused contexts.
- Swap exchanges combos. Override assigns the captured combo and disables the other binding.
- Escape cancels recording; Tab is trapped without recording; reject known OS/webview-reserved chords.
- Surface storage failures; never show success after a failed persistence write.
- Escape dynamic content, use no `eval()` or unsafe dynamic `innerHTML`, and use the specified Orbital Cobalt variables.
- Create the feature branch from `main` before source changes; never stage the
  pre-existing untracked release MSI.

## Review Focus

- **Legacy localStorage and malformed values:** migrate only when the new key is absent and recover visibly/consistently from malformed data. Pin with service tests.
- **Two contextual scopes sharing a chord:** editor and terminal may reuse a key; app-global conflicts with both. Pin with conflict-policy tests.
- **Override of an existing action:** the old action becomes disabled until reset, not silently rebound to a conflicting default. Pin with override tests.
- **Reserved and incomplete recordings:** reject platform-reserved chords; Escape cancels and Tab is never captured. Pin reserved-chord unit tests and manual modal checks.
- **Storage quota/security exceptions:** preserve current in-memory state and report the persistence error, not success. Pin with a throwing localStorage test.

---

### Task 1: Make the shortcut registry conflict-aware and persistent

**Files:**
- Modify: `src/js/services/keybindings.js`
- Test: `tests/js/keybindings.test.js`
- Modify: `package.json` only if a `test:js` script is needed

**Interfaces:**
- Binding scopes are `'app' | 'editor' | 'terminal'`.
- Preserve `getBinding(id)`, `getAllBindings()`, `setBinding(id, combo)`,
  `resetBinding(id)`, `findConflict(excludeId, combo)`, `comboFromEvent(e)`,
  and `comboToMonaco(monaco, combo)`.
- Add `swapBindings(id, conflictId)`, `overrideBinding(id, conflictId, combo)`,
  `resetAllBindings()`, and `isReservedCombo(combo, platform)`.
- `getBinding` returns `combo: null`, `isDisabled: true` for a deliberately
  disabled binding. Persist that state as JSON `null`; distinguish it from a
  missing override.
- Keep existing registry entries, including Chat (`Ctrl+L`), VFS (`Alt+Y` /
  `Alt+N`), mode (`Alt+M`), and Command Palette (`Ctrl+Shift+P`).

- [ ] **Step 1: Write failing service tests** for legacy-key migration, a new
  key taking precedence over the legacy key, same-scope conflict detection,
  app-global conflict detection across scopes, editor/terminal coexistence,
  swap, override-disable, reset-all, and a `localStorage.setItem` exception.
  Install a localStorage stub before dynamically importing the service so the
  migration path is exercised at module initialization.
- [ ] **Step 2: Run the service tests and verify failure**

  Run: `node --test tests/js/keybindings.test.js`
  
  Expected: FAIL for the new storage key, scope rules, and operations.
- [ ] **Step 3: Implement registry and persistence behavior** in
  `keybindings.js`. Do not swallow storage exceptions; propagate them to the UI
  caller.
- [ ] **Step 4: Run service tests and verify they pass**

  Run: `node --test tests/js/keybindings.test.js`
  
  Expected: all new service tests pass.

### Task 2: Build and wire the customizer modal

**Files:**
- Create: `src/js/components/keybindings.js`
- Modify: `src/js/components/settings.js`
- Modify: `src/js/components/menubar.js`
- Modify: `src/js/app.js`
- Modify: `index.html`
- Modify: `src/styles/components/overlays.css`

**Interfaces:**
- Export `initKeybindings()` and `openKeybindingsModal(bindingId?: string)`.
- Add `menu-keybindings` in the menu and initialize the component once from
  `app.js`.
- Keep the Settings shortcuts list; its Edit controls open the modal focused on
  that binding.
- Recording shows a live conflict badge and Swap/Override actions. Use
  `comboFromEvent` and the registry service; do not create a second registry.
- App-global handlers read current bindings after edits, editor commands call
  `rebindEditorCommands()`, and terminal handlers read terminal-scoped bindings
  only in terminal focus.

- [ ] **Step 1: Implement the modal shell and list** with search/filtering,
  accessible labels, close/Escape behavior, reset-one, reset-all confirmation,
  and escaped command/combo text.
- [ ] **Step 2: Implement recording and conflict resolution** with Swap and
  Override, reserved-chord feedback, Escape cancellation, and Tab trapping.
- [ ] **Step 3: Wire Settings and menu entry points** while preserving the
  existing Settings reference and ensure reset/rebind updates app, editor, and
  terminal routing without reload.
- [ ] **Step 4: Add modal styles** in `overlays.css` using only the specified
  Orbital Cobalt variables and `:focus-visible` states.
- [ ] **Step 5: Run service tests and production build**

  Run: `node --test tests/js/keybindings.test.js`
  
  Expected: PASS.

  Run: `npm run build`
  
  Expected: Vite build completes with zero errors.
- [ ] **Step 6: Manually verify** opening from Settings and the menu, filtering,
  recording normal and special keys, Escape, Tab, reserved chords, conflict
  warning, Swap, Override, reset-one, reset-all, migration, persistence across
  reload, and all three themes.
- [ ] **Step 7: Commit the keybinding subsystem** with only its implementation,
  tests, wiring, and styles.

  Run:

  ```powershell
  git add src/js/services/keybindings.js src/js/components/keybindings.js src/js/components/settings.js src/js/components/menubar.js src/js/app.js index.html src/styles/components/overlays.css tests/js/keybindings.test.js
  git commit -m "feat(keybindings): add shortcut customizer modal" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
  ```

### Task 3: Verify shortcut routing and regression safety

**Files:**
- Verify: `src/js/app.js`
- Verify: `src/js/editor/monaco.js`
- Verify: `src/js/components/keybindings.js`

- [ ] **Step 1: Run all JS service tests**

  Run: `node --test tests/js/keybindings.test.js`
  
  Expected: PASS.
- [ ] **Step 2: Run the production build**

  Run: `npm run build`
  
  Expected: zero build errors.
- [ ] **Step 3: Manually verify** editor bindings remain functional, global
  actions do not fire twice, and custom commands remain correct after changing
  and resetting a binding. Terminal-specific bindings are added with the
  terminal power-tools plan.
