// ==========================================================================
// Orbital X — Keybinding Service (keybindings.js)
//
// Editable keyboard shortcuts, persisted overrides, conflict detection, and
// helpers to map combos onto DOM events and Monaco KeyMod/KeyCode pairs.
// ==========================================================================

const CUSTOM_KEY = 'orbital_keybindings';
const LEGACY_CUSTOM_KEY = 'orbital_custom_keybindings';
const MODIFIER_ORDER = ['Ctrl', 'Shift', 'Alt'];
const VALID_KEY_NAMES = new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  '`', ',', '.', '/', '\\', '[', ']', '-', '=',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Backspace', 'Delete', 'End', 'Enter', 'Escape', 'Home', 'Insert',
  'PageDown', 'PageUp', 'Space', 'Tab',
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
]);

export function isValidCombo(combo) {
  if (typeof combo !== 'string' || !combo) return false;
  const parts = combo.split('+');
  const key = parts.pop();
  if (!VALID_KEY_NAMES.has(key)) return false;

  let previousModifier = -1;
  for (const modifier of parts) {
    const modifierIndex = MODIFIER_ORDER.indexOf(modifier);
    if (modifierIndex <= previousModifier) return false;
    previousModifier = modifierIndex;
  }
  return true;
}

/** id → { title, scope: 'app' | 'editor' | 'terminal', combo, group } */
export const DEFAULT_BINDINGS = {
  'app.save':              { title: 'Save File', scope: 'app', combo: 'Ctrl+S', group: 'File' },
  'app.openFolder':        { title: 'Open Workspace Folder', scope: 'app', combo: 'Ctrl+O', group: 'File' },
  'app.closeTab':          { title: 'Close Editor Tab', scope: 'app', combo: 'Ctrl+W', group: 'Editor' },
  'app.splitEditor':       { title: 'Toggle Split Editor', scope: 'app', combo: 'Ctrl+\\', group: 'Editor' },
  'app.commandPalette':    { title: 'Command Palette', scope: 'app', combo: 'Ctrl+Shift+P', group: 'View' },
  'app.toggleTerminal':    { title: 'Toggle Terminal', scope: 'app', combo: 'Ctrl+`', group: 'View' },
  'app.newTerminal':       { title: 'New Terminal', scope: 'app', combo: 'Ctrl+Shift+`', group: 'View' },
  'app.toggleSidebar':     { title: 'Toggle Sidebar', scope: 'app', combo: 'Ctrl+B', group: 'View' },
  'app.toggleAgent':       { title: 'Toggle Agent Panel', scope: 'app', combo: 'Ctrl+Shift+A', group: 'View' },
  'app.focusChat':         { title: 'Focus Agent Chat', scope: 'app', combo: 'Ctrl+L', group: 'Agent' },
  'app.problems':          { title: 'Toggle Problems / LSP Diagnostics', scope: 'app', combo: 'Ctrl+Shift+M', group: 'View' },
  'editor.inlineQuickEdit':{ title: 'Inline Quick Edit (AI)', scope: 'editor', combo: 'Ctrl+K', group: 'Agent' },
  'editor.acceptDiff':     { title: 'Accept Active File Diff', scope: 'editor', combo: 'Alt+Y', group: 'Agent' },
  'editor.rejectDiff':     { title: 'Reject Active File Diff', scope: 'editor', combo: 'Alt+N', group: 'Agent' },
  'app.explorer':          { title: 'Show Explorer', scope: 'app', combo: 'Ctrl+Shift+E', group: 'View' },
  'app.search':            { title: 'Show Search Panel', scope: 'app', combo: 'Ctrl+Shift+F', group: 'View' },
  'app.sourceControl':     { title: 'Show Source Control', scope: 'app', combo: 'Ctrl+Shift+G', group: 'Git' },
  'app.extensions':        { title: 'Show Extensions', scope: 'app', combo: 'Ctrl+Shift+X', group: 'View' },
  'app.cycleMode':         { title: 'Cycle Operating Mode', scope: 'app', combo: 'Alt+M', group: 'Agent' },
  'app.settings':          { title: 'Open Settings', scope: 'app', combo: 'Ctrl+,', group: 'Tools' },
  'app.shortcuts':         { title: 'Keyboard Shortcuts Reference', scope: 'app', combo: 'F1', group: 'Tools' },

  'terminal.find':         { title: 'Search Terminal Output', scope: 'terminal', combo: 'Ctrl+F', group: 'Terminal' },
  'terminal.clearScrollback': { title: 'Clear Terminal Scrollback', scope: 'terminal', combo: 'Ctrl+Shift+K', group: 'Terminal' },
  'terminal.split':        { title: 'Split Terminal', scope: 'terminal', combo: 'Ctrl+Shift+5', group: 'Terminal' },

  'editor.find':           { title: 'Find in File', scope: 'editor', combo: 'Ctrl+F', group: 'Editor' },
  'editor.gotoLine':       { title: 'Go to Line…', scope: 'editor', combo: 'Ctrl+G', group: 'Editor' },
  'editor.gotoDefinition': { title: 'Go to Definition', scope: 'editor', combo: 'F12', group: 'Editor' },
  'editor.selectHighlights': { title: 'Select All Occurrences', scope: 'editor', combo: 'Ctrl+Shift+L', group: 'Editor' },
  'editor.fold':           { title: 'Fold Region', scope: 'editor', combo: 'Ctrl+Shift+[', group: 'Editor' },
  'editor.unfold':         { title: 'Unfold Region', scope: 'editor', combo: 'Ctrl+Shift+]', group: 'Editor' },
  'editor.symbolInFile':   { title: 'Go to Symbol in File', scope: 'editor', combo: 'Ctrl+Shift+O', group: 'Editor' },
  'editor.symbolInWorkspace': { title: 'Go to Symbol in Workspace', scope: 'editor', combo: 'Ctrl+T', group: 'Editor' },
  'editor.wordWrap':       { title: 'Toggle Word Wrap (editor setting)', scope: 'editor', combo: 'Alt+Z', group: 'Editor' },
};

function parseOverrides(raw) {
  if (raw === null) return { overrides: Object.create(null), warning: null };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      overrides: Object.create(null),
      warning: 'Saved keyboard shortcuts were malformed; defaults were restored.',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      overrides: Object.create(null),
      warning: 'Saved keyboard shortcuts were malformed; defaults were restored.',
    };
  }

  const overrides = Object.create(null);
  let ignoredInvalid = false;
  for (const [id, combo] of Object.entries(parsed)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_BINDINGS, id)) {
      ignoredInvalid = true;
      continue;
    }
    if (combo === null || isValidCombo(combo)) overrides[id] = combo;
    else ignoredInvalid = true;
  }
  return {
    overrides,
    warning: ignoredInvalid ? 'Some invalid saved keyboard shortcuts were ignored.' : null,
  };
}

let custom = Object.create(null);
let storageWarning = null;
try {
  const storedOverrides = localStorage.getItem(CUSTOM_KEY);
  if (storedOverrides !== null) {
    const parsed = parseOverrides(storedOverrides);
    custom = parsed.overrides;
    storageWarning = parsed.warning;
  } else {
    const parsed = parseOverrides(localStorage.getItem(LEGACY_CUSTOM_KEY));
    custom = parsed.overrides;
    storageWarning = parsed.warning;
    if (Object.keys(custom).length > 0) {
      try {
        localStorage.setItem(CUSTOM_KEY, JSON.stringify(custom));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        storageWarning = `Shortcuts loaded from legacy storage but could not be migrated: ${detail}`;
      }
    }
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  storageWarning = `Keyboard shortcuts could not be loaded from storage: ${detail}`;
}

function persistOverrides(nextOverrides) {
  localStorage.setItem(CUSTOM_KEY, JSON.stringify(nextOverrides));
  custom = nextOverrides;
  storageWarning = null;
}

function hasDefaultBinding(id) {
  return Object.prototype.hasOwnProperty.call(DEFAULT_BINDINGS, id);
}

function getBindingFrom(id, overrides) {
  const def = DEFAULT_BINDINGS[id];
  if (!def) return null;
  const hasOverride = Object.prototype.hasOwnProperty.call(overrides, id);
  const combo = hasOverride ? overrides[id] : def.combo;
  return {
    id,
    ...def,
    combo,
    isCustom: hasOverride,
    isDisabled: hasOverride && combo === null,
  };
}

function conflictIn(excludeId, combo, overrides) {
  if (!combo || !hasDefaultBinding(excludeId)) return null;
  const targetScope = DEFAULT_BINDINGS[excludeId].scope;
  for (const id of Object.keys(DEFAULT_BINDINGS)) {
    if (id === excludeId) continue;
    const binding = getBindingFrom(id, overrides);
    if (binding.combo !== combo) continue;
    if (
      targetScope === 'app' ||
      binding.scope === 'app' ||
      targetScope === binding.scope
    ) {
      return id;
    }
  }
  return null;
}

export function getBinding(id) {
  return getBindingFrom(id, custom);
}

export function getAllBindings() {
  return Object.keys(DEFAULT_BINDINGS).map(getBinding);
}

export function getKeybindingStorageWarning() {
  return storageWarning;
}

export function setBinding(id, combo) {
  if (!hasDefaultBinding(id)) return false;
  const next = { ...custom };
  if (!combo) {
    delete next[id];
  } else {
    if (!isValidCombo(combo) || findConflict(id, combo)) return false;
    next[id] = combo;
  }
  persistOverrides(next);
  return true;
}

export function resetBinding(id) {
  if (!hasDefaultBinding(id)) return false;
  const next = { ...custom };
  delete next[id];
  if (conflictIn(id, DEFAULT_BINDINGS[id].combo, next)) return false;
  persistOverrides(next);
  return true;
}

export function resetAllBindings() {
  persistOverrides(Object.create(null));
}

export function swapBindings(id, conflictId) {
  if (!hasDefaultBinding(id) || !hasDefaultBinding(conflictId) || id === conflictId) {
    return false;
  }
  const current = getBinding(id);
  const conflict = getBinding(conflictId);
  if (!current.combo || !conflict.combo) return false;

  const next = {
    ...custom,
    [id]: conflict.combo,
    [conflictId]: current.combo,
  };
  if (
    conflictIn(id, conflict.combo, next) ||
    conflictIn(conflictId, current.combo, next)
  ) {
    return false;
  }
  persistOverrides(next);
  return true;
}

export function overrideBinding(id, conflictId, combo) {
  if (
    !hasDefaultBinding(id) ||
    !hasDefaultBinding(conflictId) ||
    id === conflictId ||
    conflictIn(id, combo, custom) !== conflictId
  ) {
    return false;
  }

  const next = { ...custom, [id]: combo, [conflictId]: null };
  if (conflictIn(id, combo, next)) return false;
  persistOverrides(next);
  return true;
}

/** Returns the other action id using the same combo, or null. */
export function findConflict(excludeId, combo) {
  return conflictIn(excludeId, combo, custom);
}

export function isReservedCombo(combo, platform) {
  if (!combo) return false;
  const currentPlatform = String(
    platform || (typeof navigator === 'undefined' ? '' : navigator.platform),
  ).toLowerCase();
  const webviewReserved = new Set([
    'Ctrl+W',
    'Ctrl+R',
    'Ctrl+Shift+R',
    'Ctrl+T',
    'Ctrl+N',
    'Ctrl+Shift+N',
  ]);
  if (webviewReserved.has(combo)) return true;
  if (currentPlatform.includes('win')) {
    return ['Alt+F4', 'Alt+Tab', 'Ctrl+Alt+Delete'].includes(combo);
  }
  if (currentPlatform.includes('mac') || currentPlatform.includes('darwin')) {
    return ['Ctrl+Q', 'Ctrl+Space'].includes(combo);
  }
  return ['Alt+F4', 'Ctrl+Alt+Delete'].includes(combo);
}

// ---------------------------------------------------------------------------
// DOM event → canonical combo string
// ---------------------------------------------------------------------------

export function comboFromEvent(e) {
  if (!e.key || ['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return null;
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');

  let key;
  const code = e.code || '';
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (code === 'Backquote') key = '`';
  else if (code === 'Comma') key = ',';
  else if (code === 'Period') key = '.';
  else if (code === 'Slash') key = '/';
  else if (code === 'Backslash') key = '\\';
  else if (code === 'BracketLeft') key = '[';
  else if (code === 'BracketRight') key = ']';
  else if (code === 'Minus') key = '-';
  else if (code === 'Equal') key = '=';
  else if (e.key === ' ') key = 'Space';
  else key = e.key.length === 1 ? e.key.toUpperCase() : e.key;

  parts.push(key);
  return parts.join('+');
}

/** Canonical combo string → DOM matcher predicate. */
export function comboMatches(combo, e) {
  return comboFromEvent(e) === combo;
}

// ---------------------------------------------------------------------------
// Combo → Monaco KeyMod/KeyCode (for editor-scoped bindings)
// ---------------------------------------------------------------------------

export function comboToMonaco(monaco, combo) {
  const parts = combo.split('+');
  const keyName = parts[parts.length - 1];
  let mods = 0;
  for (const p of parts.slice(0, -1)) {
    if (p === 'Ctrl') mods |= monaco.KeyMod.CtrlCmd;
    else if (p === 'Shift') mods |= monaco.KeyMod.Shift;
    else if (p === 'Alt') mods |= monaco.KeyMod.Alt;
  }

  const K = monaco.KeyCode;
  const keyMap = {
    'A': K.KeyA, 'B': K.KeyB, 'C': K.KeyC, 'D': K.KeyD, 'E': K.KeyE, 'F': K.KeyF, 'G': K.KeyG,
    'H': K.KeyH, 'I': K.KeyI, 'J': K.KeyJ, 'K': K.KeyK, 'L': K.KeyL, 'M': K.KeyM, 'N': K.KeyN,
    'O': K.KeyO, 'P': K.KeyP, 'Q': K.KeyQ, 'R': K.KeyR, 'S': K.KeyS, 'T': K.KeyT, 'U': K.KeyU,
    'V': K.KeyV, 'W': K.KeyW, 'X': K.KeyX, 'Y': K.KeyY, 'Z': K.KeyZ,
    '0': K.Digit0, '1': K.Digit1, '2': K.Digit2, '3': K.Digit3, '4': K.Digit4,
    '5': K.Digit5, '6': K.Digit6, '7': K.Digit7, '8': K.Digit8, '9': K.Digit9,
    '`': K.Backquote, ',': K.Comma, '.': K.Period, '/': K.Slash, '\\': K.Backslash,
    '[': K.BracketLeft, ']': K.BracketRight, '-': K.Minus, '=': K.Equal,
    'F1': K.F1, 'F2': K.F2, 'F3': K.F3, 'F4': K.F4, 'F5': K.F5, 'F6': K.F6, 'F7': K.F7, 'F8': K.F8,
    'F9': K.F9, 'F10': K.F10, 'F11': K.F11, 'F12': K.F12,
    'ArrowUp': K.ArrowUp, 'ArrowDown': K.ArrowDown, 'ArrowLeft': K.ArrowLeft, 'ArrowRight': K.ArrowRight,
    'Backspace': K.Backspace, 'Delete': K.Delete, 'End': K.End, 'Enter': K.Enter,
    'Escape': K.Escape, 'Home': K.Home, 'Insert': K.Insert,
    'PageDown': K.PageDown, 'PageUp': K.PageUp, 'Space': K.Space, 'Tab': K.Tab,
  };

  const code = keyMap[keyName];
  if (code === undefined) return null;
  return [mods, code];
}

export function addMonacoBinding(editor, monaco, bindingId, run) {
  const binding = getBinding(bindingId);
  if (!binding?.combo) return null;
  const mapped = comboToMonaco(monaco, binding.combo);
  if (!mapped) return null;

  return editor.addAction({
    id: `orbital.keybinding.${bindingId}`,
    label: binding.title,
    keybindings: [mapped[0] | mapped[1]],
    run,
  });
}
