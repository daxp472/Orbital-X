import assert from 'node:assert/strict';
import test from 'node:test';

const storage = new Map();
let storageFailure = null;
let storageReadFailure = null;

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem(key) {
      if (storageReadFailure) throw storageReadFailure;
      return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
      if (storageFailure) throw storageFailure;
      storage.set(key, String(value));
    },
    removeItem(key) {
      storage.delete(key);
    },
  },
});

async function loadRegistry(id, initial = {}, failures = {}) {
  storage.clear();
  storageFailure = null;
  storageReadFailure = failures.read || null;
  storageFailure = failures.write || null;
  for (const [key, value] of Object.entries(initial)) {
    storage.set(key, value);
  }
  return import(`../../src/js/services/keybindings.js?test=${id}`);
}

test('migrates existing overrides when the new storage key is absent', async () => {
  const registry = await loadRegistry('legacy-migration', {
    orbital_custom_keybindings: JSON.stringify({ 'editor.find': 'Alt+F' }),
  });

  assert.equal(registry.getBinding('editor.find').combo, 'Alt+F');
  assert.equal(
    storage.get('orbital_keybindings'),
    JSON.stringify({ 'editor.find': 'Alt+F' }),
  );
});

test('new storage overrides take precedence over legacy overrides', async () => {
  const registry = await loadRegistry('new-key-precedence', {
    orbital_keybindings: JSON.stringify({ 'editor.find': 'Alt+N' }),
    orbital_custom_keybindings: JSON.stringify({ 'editor.find': 'Alt+L' }),
  });

  assert.equal(registry.getBinding('editor.find').combo, 'Alt+N');
});

test('malformed keybinding data falls back to defaults and exposes a warning', async () => {
  const registry = await loadRegistry('malformed-keybindings', {
    orbital_keybindings: JSON.stringify({
      'editor.find': 'Ctrl+NotAKey',
      'app.save': 'Alt+F',
    }),
  });

  assert.equal(registry.getBinding('editor.find').combo, 'Ctrl+F');
  assert.equal(registry.getBinding('app.save').combo, 'Alt+F');
  assert.match(registry.getKeybindingStorageWarning(), /invalid|malformed/i);
});

test('invalid JSON falls back to defaults with a visible recovery warning', async () => {
  const registry = await loadRegistry('invalid-keybindings-json', {
    orbital_keybindings: '{not-json',
  });

  assert.equal(registry.getBinding('editor.find').combo, 'Ctrl+F');
  assert.match(registry.getKeybindingStorageWarning(), /malformed|defaults/i);
});

test('unreadable storage does not abort service initialization and is reported', async () => {
  const registry = await loadRegistry('unreadable-keybindings', {}, {
    read: new Error('storage blocked'),
  });

  assert.equal(registry.getBinding('editor.find').combo, 'Ctrl+F');
  assert.match(registry.getKeybindingStorageWarning(), /storage blocked/i);
});

test('failed legacy migration preserves loaded shortcuts and reports the failure', async () => {
  const registry = await loadRegistry('failed-legacy-migration', {
    orbital_custom_keybindings: JSON.stringify({ 'editor.find': 'Alt+F' }),
  }, {
    write: new Error('migration denied'),
  });

  assert.equal(registry.getBinding('editor.find').combo, 'Alt+F');
  assert.match(registry.getKeybindingStorageWarning(), /migration denied/i);
});

test('reports conflicts within the same contextual scope', async () => {
  const registry = await loadRegistry('same-scope-conflict');

  assert.equal(registry.findConflict('editor.find', 'Ctrl+G'), 'editor.gotoLine');
  assert.equal(registry.setBinding('editor.find', 'Ctrl+G'), false);
});

test('app-global shortcuts conflict with editor shortcuts', async () => {
  const registry = await loadRegistry('global-conflict');

  assert.equal(registry.findConflict('app.toggleTerminal', 'Ctrl+G'), 'editor.gotoLine');
});

test('editor and terminal shortcuts may share a combo', async () => {
  const registry = await loadRegistry('contextual-coexistence');

  assert.equal(registry.findConflict('terminal.find', 'Ctrl+F'), null);
  assert.equal(registry.setBinding('terminal.find', 'Ctrl+F'), true);
});

test('terminal shortcut defaults match their DOM keyboard events', async () => {
  const registry = await loadRegistry('terminal-default-chords');
  const shortcuts = [
    ['terminal.find', 'Ctrl+F', { key: 'f', code: 'KeyF', ctrlKey: true }],
    ['terminal.clearScrollback', 'Ctrl+Shift+K', { key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true }],
    ['terminal.split', 'Ctrl+Shift+5', { key: '%', code: 'Digit5', ctrlKey: true, shiftKey: true }],
  ];

  for (const [id, combo, event] of shortcuts) {
    const binding = registry.getBinding(id);
    assert.equal(binding.scope, 'terminal');
    assert.equal(binding.combo, combo);
    assert.equal(registry.comboMatches(binding.combo, {
      altKey: false,
      metaKey: false,
      shiftKey: false,
      ...event,
    }), true);
  }
});

test('editor bindings map their current customized combo to Monaco keys', async () => {
  const registry = await loadRegistry('editor-combo-mapping');
  const monaco = {
    KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
    KeyCode: { KeyQ: 17, KeyY: 25, F12: 112 },
  };

  assert.deepEqual(
    registry.comboToMonaco(monaco, registry.getBinding('editor.gotoDefinition').combo),
    [0, 112],
  );
  assert.equal(registry.setBinding('editor.inlineQuickEdit', 'Ctrl+Alt+Q'), true);
  assert.deepEqual(
    registry.comboToMonaco(monaco, registry.getBinding('editor.inlineQuickEdit').combo),
    [5, 17],
  );
  assert.equal(registry.setBinding('editor.acceptDiff', 'Alt+Q'), true);
  assert.deepEqual(
    registry.comboToMonaco(monaco, registry.getBinding('editor.acceptDiff').combo),
    [4, 17],
  );
});

test('editor bindings can be disposed and registered again after a combo changes', async () => {
  const registry = await loadRegistry('editor-binding-disposal');
  const monaco = {
    KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
    KeyCode: { KeyZ: 90, KeyW: 87 },
  };
  const actions = new Map();
  const editor = {
    addAction(action) {
      actions.set(action.id, action);
      return { dispose: () => actions.delete(action.id) };
    },
  };

  assert.equal(typeof registry.addMonacoBinding, 'function');
  const previous = registry.addMonacoBinding(editor, monaco, 'editor.wordWrap', () => {});
  assert.equal(actions.get('orbital.keybinding.editor.wordWrap').keybindings[0], 4 | 90);

  assert.equal(registry.setBinding('editor.wordWrap', 'Ctrl+Alt+W'), true);
  previous.dispose();
  const current = registry.addMonacoBinding(editor, monaco, 'editor.wordWrap', () => {});
  assert.equal(actions.get('orbital.keybinding.editor.wordWrap').keybindings[0], 1 | 4 | 87);
  assert.equal(actions.size, 1);
  current.dispose();
});

test('swap exchanges the selected shortcuts', async () => {
  const registry = await loadRegistry('swap-bindings');

  assert.equal(registry.swapBindings('editor.find', 'editor.gotoLine'), true);
  assert.equal(registry.getBinding('editor.find').combo, 'Ctrl+G');
  assert.equal(registry.getBinding('editor.gotoLine').combo, 'Ctrl+F');
});

test('refuses a reset that would recreate a shortcut conflict', async () => {
  const registry = await loadRegistry('conflicting-reset');

  assert.equal(registry.swapBindings('editor.gotoLine', 'app.commandPalette'), true);
  assert.equal(registry.resetBinding('app.commandPalette'), false);
  assert.equal(registry.getBinding('app.commandPalette').combo, 'Ctrl+G');
});

test('override disables the conflicting shortcut until it is reset', async () => {
  const registry = await loadRegistry('override-disable');

  assert.equal(
    registry.overrideBinding('editor.find', 'app.commandPalette', 'Ctrl+Shift+P'),
    true,
  );
  assert.equal(registry.getBinding('editor.find').combo, 'Ctrl+Shift+P');
  assert.equal(registry.getBinding('app.commandPalette').combo, null);
  assert.equal(registry.getBinding('app.commandPalette').isDisabled, true);
  assert.equal(JSON.parse(storage.get('orbital_keybindings'))['app.commandPalette'], null);
});

test('reset all restores defaults and clears disabled overrides', async () => {
  const registry = await loadRegistry('reset-all');

  registry.overrideBinding('editor.find', 'app.commandPalette', 'Ctrl+Shift+P');
  registry.setBinding('editor.gotoLine', 'Alt+G');
  registry.resetAllBindings();

  assert.equal(registry.getBinding('editor.find').combo, 'Ctrl+F');
  assert.equal(registry.getBinding('editor.gotoLine').combo, 'Ctrl+G');
  assert.equal(registry.getBinding('app.commandPalette').combo, 'Ctrl+Shift+P');
});

test('failed persistence leaves the current binding unchanged', async () => {
  const registry = await loadRegistry('storage-error');
  storageFailure = new Error('quota exceeded');

  assert.throws(() => registry.setBinding('editor.find', 'Alt+F'), /quota exceeded/);
  assert.equal(registry.getBinding('editor.find').combo, 'Ctrl+F');
});

test('recognizes the Windows system-reserved close chord', async () => {
  const registry = await loadRegistry('reserved-combo');

  assert.equal(registry.isReservedCombo('Alt+F4', 'win32'), true);
  assert.equal(registry.isReservedCombo('Ctrl+F', 'win32'), false);
});
