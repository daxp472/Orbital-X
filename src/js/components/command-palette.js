// ==========================================================================
// Orbital X — Command Palette (command-palette.js)
//
// Ctrl+Shift+P / F1: searchable, fuzzy-matched list of every IDE command,
// grouped (Editor / View / Agent / Git / File / Tools), with keybinding
// hints, arrow-key navigation, and most-recently-used ordering.
// ==========================================================================

import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { FocusTrap } from '../utils/focus-trap.js';

const MRU_KEY = 'orbital_palette_mru';
const MRU_LIMIT = 8;
let mru = [];
try {
  const parsedMru = JSON.parse(localStorage.getItem(MRU_KEY) || '[]');
  mru = Array.isArray(parsedMru) ? parsedMru.slice(0, MRU_LIMIT) : [];
} catch (e) { mru = []; }

let commands = [];
let filtered = [];
let selectedIndex = 0;
let backdrop = null;
let paletteFocusTrap = null;

export function initCommandPalette() {
  buildCommandRegistry();
  // Global open/close is owned by the keybinding dispatcher
  // (app.commandPalette). Escape while open is handled here.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && backdrop) {
      e.preventDefault();
      closePalette();
    }
  });
}

function buildCommandRegistry() {
  commands = [
    // ----- Editor -----
    { id: 'file.save', group: 'Editor', icon: '💾', title: 'Save File', keybinding: 'Ctrl+S', run: () => withMonaco(m => m.saveActiveFile()) },
    { id: 'file.saveAll', group: 'Editor', icon: '🗂️', title: 'Save All Dirty Tabs', run: saveAllDirtyTabs },
    { id: 'editor.closeTab', group: 'Editor', icon: '✕', title: 'Close Tab', keybinding: 'Ctrl+W', run: () => withMonaco(m => m.closeActiveTab()) },
    { id: 'editor.formatDocument', group: 'Editor', icon: '🖊️', title: 'Format Document', keybinding: 'Shift+Alt+F', run: () => withMonaco(m => m.formatActiveDocument()) },
    { id: 'editor.foldAll', group: 'Editor', icon: '📕', title: 'Fold All', keybinding: 'Ctrl+K Ctrl+0', run: () => runAction('editor.action.foldAll') },
    { id: 'editor.unfoldAll', group: 'Editor', icon: '📖', title: 'Unfold All', keybinding: 'Ctrl+K Ctrl+J', run: () => runAction('editor.action.unfoldAll') },
    { id: 'editor.gotoSymbol', group: 'Editor', icon: '🔖', title: 'Go to Symbol in File', keybinding: 'Ctrl+Shift+O', run: () => runAction('editor.action.quickOutline') },
    { id: 'editor.workspaceSymbol', group: 'Editor', icon: '🔍', title: 'Go to Symbol in Workspace', keybinding: 'Ctrl+T', run: () => withMonaco(m => m.openWorkspaceSymbolSearch()) },
    { id: 'editor.find', group: 'Editor', icon: '🔎', title: 'Find in File', keybinding: 'Ctrl+F', run: () => withMonaco(m => m.triggerFindWidget()) },
    { id: 'editor.gotoLine', group: 'Editor', icon: '↳', title: 'Go to Line…', keybinding: 'Ctrl+G', run: () => withMonaco(m => m.triggerGotoLine()) },
    { id: 'editor.split', group: 'Editor', icon: '⫲', title: 'Toggle Split Editor', keybinding: 'Ctrl+\\', run: () => withMonaco(m => m.toggleSplitEditor()) },
    { id: 'editor.languageMode', group: 'Editor', icon: '🔤', title: 'Change Language Mode', run: () => withMonaco(m => m.openLanguagePicker()) },

    // ----- View -----
    { id: 'view.toggleSidebar', group: 'View', icon: '▮', title: 'Toggle Primary Sidebar', keybinding: 'Ctrl+B', run: () => clickById('btn-toggle-sidebar') },
    { id: 'view.toggleTerminal', group: 'View', icon: '❯_', title: 'Toggle Terminal', keybinding: 'Ctrl+`', run: () => clickById('rail-terminal') },
    { id: 'view.toggleAgent', group: 'View', icon: '🤖', title: 'Toggle Agent Panel', keybinding: 'Ctrl+Shift+A', run: () => clickById('rail-agent') },
    { id: 'view.explorer', group: 'View', icon: '📁', title: 'Show Explorer', keybinding: 'Ctrl+Shift+E', run: () => clickById('rail-explorer') },
    { id: 'view.search', group: 'View', icon: '🔍', title: 'Show Search Panel', keybinding: 'Ctrl+Shift+F', run: () => clickById('rail-search') },
    { id: 'view.sourceControl', group: 'View', icon: '⑂', title: 'Show Source Control', keybinding: 'Ctrl+Shift+G', run: () => clickById('rail-source-control') },
    { id: 'view.extensions', group: 'View', icon: '🧩', title: 'Show Extensions', keybinding: 'Ctrl+Shift+X', run: () => clickById('rail-extensions') },
    { id: 'view.skills', group: 'View', icon: '🛠️', title: 'Show Skills', run: () => clickById('rail-skills') },
    { id: 'view.memories', group: 'View', icon: '💾', title: 'Show Project Memory', run: () => clickById('rail-memory') },
    { id: 'view.toggleMinimap', group: 'View', icon: '🗺️', title: 'Toggle Minimap', run: toggleMinimap },
    { id: 'view.toggleWordWrap', group: 'View', icon: '↩', title: 'Toggle Word Wrap', keybinding: 'Alt+Z', run: toggleWordWrap },
    { id: 'view.zoomIn', group: 'View', icon: '➕', title: 'Editor Font Zoom In', keybinding: 'Ctrl+=', run: () => withMonaco(m => m.zoomIn()) },
    { id: 'view.zoomOut', group: 'View', icon: '➖', title: 'Editor Font Zoom Out', keybinding: 'Ctrl+-', run: () => withMonaco(m => m.zoomOut()) },
    { id: 'view.cycleTheme', group: 'View', icon: '🎨', title: 'Cycle Color Theme', run: () => import('../components/settings.js').then(m => m.cycleTheme()) },

    // ----- Agent -----
    { id: 'agent.focusChat', group: 'Agent', icon: '💬', title: 'Focus Agent Chat', keybinding: 'Ctrl+L', run: () => { clickById('rail-agent'); document.getElementById('agent-input')?.focus(); } },
    { id: 'agent.newChat', group: 'Agent', icon: '✨', title: 'New Agent Chat Session', run: () => clickById('btn-new-chat') },
    { id: 'agent.undoChange', group: 'Agent', icon: '↩️', title: 'Undo Last Agent File Change', run: async () => {
        try {
          const res = await invoke('undo_agent_change');
          showToast(`↩️ ${res}`, 'success', 3000);
        } catch (e) { showToast(`Undo failed: ${e}`, 'error'); }
      } },
    { id: 'agent.cycleMode', group: 'Agent', icon: '🛡️', title: 'Cycle Operating Mode (Pro/Dev/User)', keybinding: 'Alt+M', run: () => clickById('header-mode-pill') },
    { id: 'agent.modelPicker', group: 'Agent', icon: '⭐', title: 'Select AI Model', run: () => clickById('composer-model-selector') },

    // ----- Git -----
    { id: 'git.status', group: 'Git', icon: '⑂', title: 'Show Git Status', run: () => clickById('rail-source-control') },
    { id: 'git.commit', group: 'Git', icon: '✔', title: 'Stage All & Commit…', run: gitCommitFlow },
    { id: 'git.blame', group: 'Git', icon: '👁', title: 'Toggle Git Blame in Editor', run: () => import('../components/source-control.js').then(m => m.toggleGitBlame()) },

    // ----- File -----
    { id: 'file.openFolder', group: 'File', icon: '📂', title: 'Open Workspace Folder…', keybinding: 'Ctrl+O', run: () => clickById('btn-open-workspace') },
    { id: 'file.runTests', group: 'File', icon: '🧪', title: 'Run Project Tests', run: runTests },

    // ----- Tools -----
    { id: 'tools.settings', group: 'Tools', icon: '⚙️', title: 'Open Settings', keybinding: 'Ctrl+,', run: () => clickById('btn-open-settings') },
    { id: 'tools.shortcuts', group: 'Tools', icon: '⌨️', title: 'Keyboard Shortcuts Reference', run: () => document.getElementById('modal-shortcuts-help')?.classList.remove('hidden') },
    { id: 'tools.usage', group: 'Tools', icon: '⚡', title: 'Token Usage Dashboard', run: () => clickById('rail-usage') },
    { id: 'tools.about', group: 'Tools', icon: '🪐', title: 'About Orbital X', run: () => clickById('btn-about-orbital') },
  ];
}

function withMonaco(fn) {
  import('../editor/monaco.js').then(fn);
}

function runAction(actionId) {
  withMonaco(m => {
    const ed = m.getActiveEditor?.();
    const action = ed?.getAction(actionId);
    if (action) action.run();
  });
}

function clickById(id) {
  document.getElementById(id)?.click();
}

async function saveAllDirtyTabs() {
  const m = await import('../editor/monaco.js');
  let saved = 0;
  for (const panel of ['left', 'right']) {
    const tabs = m.getPanelTabs(panel);
    for (const t of tabs) {
      if (t.isDirty) {
        await m.saveTab(t, panel);
        saved++;
      }
    }
  }
  showToast(saved > 0 ? `Saved ${saved} file${saved === 1 ? '' : 's'}` : 'No unsaved changes', 'success', 2200);
}

async function toggleMinimap() {
  const { state } = await import('../state/store.js');
  const m = await import('../editor/monaco.js');
  state.settings.editor = state.settings.editor || {};
  state.settings.editor.minimap = !(state.settings.editor.minimap ?? true);
  m.applyEditorSettings();
  showToast(`Minimap ${state.settings.editor.minimap ? 'on' : 'off'}`, 'info', 1600);
}

async function toggleWordWrap() {
  const { state } = await import('../state/store.js');
  const m = await import('../editor/monaco.js');
  state.settings.editor = state.settings.editor || {};
  const current = state.settings.editor.wordWrap || 'on';
  state.settings.editor.wordWrap = current === 'off' ? 'on' : 'off';
  m.applyEditorSettings();
  showToast(`Word wrap ${state.settings.editor.wordWrap === 'on' ? 'on' : 'off'}`, 'info', 1600);
}

async function gitCommitFlow() {
  const { showInputDialog } = await import('../services/dialogs.js');
  const message = await showInputDialog('Git Commit', 'Commit message (stages all changes first):');
  if (!message || !message.trim()) return;
  try {
    const out = await invoke('git_stage_and_commit', { message: message.trim() });
    showToast('Committed successfully', 'success', 3000);
    console.log(out);
    import('../components/source-control.js').then(m => m.refreshGitStatus?.());
  } catch (e) {
    showToast(`Commit failed: ${e}`, 'error', 4000);
  }
}

async function runTests() {
  showToast('Running project test suite…', 'info', 2000);
  try {
    const res = await invoke('execute_tool', {
      name: 'run_tests',
      arguments: {},
      mode: (await import('../state/store.js')).state.agentMode,
    });
    showToast(res?.success ? '✓ Tests passed' : '✗ Tests failed — see terminal', res?.success ? 'success' : 'error', 3500);
  } catch (e) {
    showToast(`Tests failed: ${e}`, 'error', 4000);
  }
}

// ---------------------------------------------------------------------------
// Palette UI
// ---------------------------------------------------------------------------

export function togglePalette() {
  if (backdrop) closePalette();
  else openPalette();
}

export function closePalette() {
  paletteFocusTrap?.deactivate();
  backdrop?.remove();
  backdrop = null;
}

export function openPalette() {
  if (backdrop) return;
  backdrop = document.createElement('div');
  backdrop.className = 'command-palette-backdrop';
  backdrop.innerHTML = `
    <div class="command-palette" role="dialog" aria-modal="true" aria-label="Command palette">
      <input type="text" id="command-palette-input" placeholder="Type a command…" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="true" aria-controls="command-palette-list" aria-autocomplete="list" />
      <div class="command-palette-list" id="command-palette-list" role="listbox" aria-label="Commands"></div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const input = backdrop.querySelector('#command-palette-input');
  const list = backdrop.querySelector('#command-palette-list');

  paletteFocusTrap = new FocusTrap(backdrop, { onClose: closePalette, initialFocus: input });
  paletteFocusTrap.activate();

  input.addEventListener('input', () => {
    filterCommands(input.value);
    renderList(list);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setSelection(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setSelection(filtered.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      executeSelected();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
    }
  });
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) closePalette();
  });

  filterCommands('');
  renderList(list);
  input.focus();
}

/** Subsequence fuzzy match with contiguous & word-boundary bonuses; returns { score, indices } or null. */
function fuzzyScoreWithIndices(text, query) {
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (!lowerQuery) return { score: 0, indices: new Set() };
  let ti = 0;
  let score = 0;
  let streak = 0;
  const indices = new Set();
  for (const ch of lowerQuery) {
    const found = lowerText.indexOf(ch, ti);
    if (found === -1) return null;
    streak = found === ti ? streak + 2 : 0;
    const isBoundary = found === 0 || /[\s./_-]/.test(lowerText[found - 1] || '');
    score += 1 + streak + (isBoundary ? 3 : 0);
    indices.add(found);
    ti = found + 1;
  }
  return { score, indices };
}

/** Score a command against query, preferring direct title matches and returning title match indices. */
function matchCommand(cmd, query) {
  const titleMatch = fuzzyScoreWithIndices(cmd.title, query);
  if (titleMatch) {
    return { score: titleMatch.score + 5, indices: titleMatch.indices };
  }

  const titleGroupMatch = fuzzyScoreWithIndices(`${cmd.title} ${cmd.group}`, query);
  if (titleGroupMatch) {
    const titleIndices = new Set();
    for (const idx of titleGroupMatch.indices) {
      if (idx < cmd.title.length) titleIndices.add(idx);
    }
    return { score: titleGroupMatch.score, indices: titleIndices };
  }

  const groupTitleMatch = fuzzyScoreWithIndices(`${cmd.group} ${cmd.title}`, query);
  if (groupTitleMatch) {
    const offset = cmd.group.length + 1;
    const titleIndices = new Set();
    for (const idx of groupTitleMatch.indices) {
      if (idx >= offset) titleIndices.add(idx - offset);
    }
    return { score: groupTitleMatch.score, indices: titleIndices };
  }

  return null;
}

function filterCommands(query) {
  const trimmed = query.trim();
  if (!trimmed) {
    const mruItems = [];
    const regularItems = [];
    for (const mruId of mru) {
      const found = commands.find(c => c.id === mruId);
      if (found) mruItems.push({ ...found, isRecent: true, matchedIndices: null });
    }
    for (const c of commands) {
      if (!mru.includes(c.id)) regularItems.push({ ...c, isRecent: false, matchedIndices: null });
    }
    filtered = [...mruItems, ...regularItems];
  } else {
    filtered = commands
      .map(c => {
        const match = matchCommand(c, trimmed);
        if (!match) return null;
        const mruBonus = mru.includes(c.id) ? 0.5 : 0;
        return { ...c, isRecent: false, score: match.score + mruBonus, matchedIndices: match.indices };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);
  }
  selectedIndex = 0;
}

function setSelection(newIndex) {
  if (filtered.length === 0) return;
  selectedIndex = Math.max(0, Math.min(filtered.length - 1, newIndex));
  updateSelectionDOM();
}

function moveSelection(delta) {
  if (filtered.length === 0) return;
  selectedIndex = (selectedIndex + delta + filtered.length) % filtered.length;
  updateSelectionDOM();
}

function updateSelectionDOM() {
  const listEl = document.getElementById('command-palette-list');
  if (!listEl) return;
  const items = listEl.querySelectorAll('.command-palette-item');
  items.forEach((item, i) => {
    const isSelected = i === selectedIndex;
    item.classList.toggle('selected', isSelected);
    item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
  });
  const activeEl = document.getElementById(`cp-item-${selectedIndex}`);
  activeEl?.scrollIntoView({ block: 'nearest' });
}

function executeSelected() {
  const cmd = filtered[selectedIndex];
  if (!cmd) return;
  // Update MRU (persist last 8 executed command IDs)
  mru = [cmd.id, ...mru.filter(id => id !== cmd.id)].slice(0, MRU_LIMIT);
  try { localStorage.setItem(MRU_KEY, JSON.stringify(mru)); } catch (e) { /* quota */ }
  closePalette();
  try {
    cmd.run();
  } catch (e) {
    showToast(`Command failed: ${e}`, 'error');
  }
}

/** Render title with contiguous matched characters wrapped in <mark class="cp-match">. */
function highlightMatches(title, matchedIndices) {
  if (!matchedIndices || matchedIndices.size === 0) return escapeHtml(title);
  let html = '';
  let inMark = false;
  for (let i = 0; i < title.length; i++) {
    const isMatch = matchedIndices.has(i);
    if (isMatch && !inMark) {
      html += '<mark class="cp-match">';
      inMark = true;
    } else if (!isMatch && inMark) {
      html += '</mark>';
      inMark = false;
    }
    html += escapeHtml(title[i]);
  }
  if (inMark) html += '</mark>';
  return html;
}

function createSectionHeader(label) {
  const header = document.createElement('div');
  header.className = 'command-palette-section-header';
  header.setAttribute('role', 'presentation');
  header.textContent = label;
  return header;
}

function renderList(listEl) {
  if (!listEl) return;
  listEl.innerHTML = '';
  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="command-palette-empty">No matching commands.</div>';
    return;
  }

  const hasRecent = filtered.some(cmd => cmd.isRecent);
  let renderedRecentHeader = false;
  let renderedAllHeader = false;

  filtered.forEach((cmd, i) => {
    if (hasRecent) {
      if (cmd.isRecent && !renderedRecentHeader) {
        listEl.appendChild(createSectionHeader('Recently Used'));
        renderedRecentHeader = true;
      } else if (!cmd.isRecent && !renderedAllHeader) {
        listEl.appendChild(createSectionHeader('All Commands'));
        renderedAllHeader = true;
      }
    }

    const item = document.createElement('div');
    const isSelected = i === selectedIndex;
    item.className = `command-palette-item${isSelected ? ' selected' : ''}`;
    item.id = `cp-item-${i}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    item.innerHTML = `
      <span class="cp-icon">${cmd.icon}</span>
      <span class="cp-title">${highlightMatches(cmd.title, cmd.matchedIndices)}</span>
      ${cmd.keybinding ? `<span class="cp-keybinding">${escapeHtml(cmd.keybinding)}</span>` : ''}
      <span class="cp-group">${escapeHtml(cmd.group)}</span>
    `;
    item.addEventListener('click', () => { selectedIndex = i; executeSelected(); });
    item.addEventListener('mousemove', () => {
      if (selectedIndex !== i) {
        selectedIndex = i;
        updateSelectionDOM();
      }
    });
    listEl.appendChild(item);
  });
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
