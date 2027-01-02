// ==========================================================================
// Orbital X — Monaco Editor Integration (monaco.js)
//
// Editor infrastructure:
//  • Dual-pane split editor with independent tab bars, models, and resizer
//  • Advanced tabs: drag & drop reordering, context menu, pinning, preview
//    mode, and persisted sessions (order, pins, split layout)
//  • Inline AI autocomplete (ghost text), folding/multi-cursor/symbol chords
//  • Rich status bar: language picker, line endings, selection, indent, format
// ==========================================================================

import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import { state, notify } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { getBinding, comboMatches, addMonacoBinding } from '../services/keybindings.js';

// Setup Monaco Workers
self.MonacoEnvironment = {
  getWorker(_, label) {
    if (label === 'json') return new jsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
    if (label === 'typescript' || label === 'javascript') return new tsWorker();
    return new editorWorker();
  }
};

// ---------------------------------------------------------------------------
// Panel architecture: 'left' is the historical single editor (its state lives
// in state.editor for backward compatibility); 'right' exists while split.
// ---------------------------------------------------------------------------

const editors = { left: null, right: null };
export const tabDirtyMap = new Map(); // tabId -> boolean
const editorModels = new Map();       // path -> monaco.editor.ITextModel
let autoSaveTimer = null;
let lastFocusedPanel = 'left';
let isMarkdownPreviewActive = false;

function panelState(panel) {
  if (panel === 'right') {
    return {
      get tabs() { return state.editor.rightTabs; },
      set tabs(v) { state.editor.rightTabs = v; },
      get activeTabId() { return state.editor.rightActiveTabId; },
      set activeTabId(v) { state.editor.rightActiveTabId = v; },
    };
  }
  return {
    get tabs() { return state.editor.tabs; },
    set tabs(v) { state.editor.tabs = v; },
    get activeTabId() { return state.editor.activeTabId; },
    set activeTabId(v) { state.editor.activeTabId = v; },
  };
}

function panelDom(panel) {
  return {
    tabsBar: document.getElementById(panel === 'left' ? 'tabs-bar' : 'tabs-bar-right'),
    breadcrumb: document.getElementById(panel === 'left' ? 'editor-breadcrumb' : 'editor-breadcrumb-right'),
    container: document.getElementById(panel === 'left' ? 'monaco-container' : 'monaco-container-right'),
    emptyState: document.getElementById(panel === 'left' ? 'editor-empty-state' : 'editor-empty-state-right'),
  };
}

export function getActivePanel() {
  return lastFocusedPanel || 'left';
}

/** Tabs of a given panel (used by file-tree preview promotion and panels UI). */
export function getPanelTabs(panel = 'left') {
  return panelState(panel).tabs;
}

/** The Monaco editor instance of the focused pane. */
export function getActiveEditor() {
  return editors[getActivePanel()];
}

/** Reveals and focuses a 1-based line and column in the active Monaco editor. */
export function revealLineInEditor(filePath, lineNumber = 1, column = 1) {
  const ed = editors[getActivePanel()];
  if (!ed) return;
  const ln = Math.max(1, Number(lineNumber) || 1);
  const col = Math.max(1, Number(column) || 1);
  ed.revealLineInCenter(ln);
  ed.setPosition({ lineNumber: ln, column: col });
  ed.focus();
}

/** Closes the active tab of the focused pane (used by Ctrl+W and the palette). */
export function closeActiveTab() {
  const panel = getActivePanel();
  const p = panelState(panel);
  if (p.activeTabId) closeTabInternal(p.activeTabId, panel);
}

function editorFor(panel) {
  return editors[panel];
}

// ---------------------------------------------------------------------------
// Language detection
// ---------------------------------------------------------------------------

export function detectLanguage(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  switch (ext) {
    case 'js': case 'mjs': case 'cjs': return 'javascript';
    case 'ts': case 'tsx': return 'typescript';
    case 'rs': return 'rust';
    case 'py': return 'python';
    case 'html': case 'htm': return 'html';
    case 'css': return 'css';
    case 'scss': return 'scss';
    case 'json': return 'json';
    case 'md': case 'markdown': return 'markdown';
    case 'go': return 'go';
    case 'cpp': case 'c': case 'h': return 'cpp';
    case 'toml': return 'ini';
    case 'yaml': case 'yml': return 'yaml';
    case 'sh': case 'ps1': return 'shell';
    case 'sql': return 'sql';
    default: return 'plaintext';
  }
}

// ---------------------------------------------------------------------------
// Editor settings (Part B: minimap, wrap, indent, font) — persisted in
// state.settings.editor and applied to every editor + model.
// ---------------------------------------------------------------------------

const DEFAULT_EDITOR_SETTINGS = {
  minimap: true,
  minimapSide: 'right',
  minimapScale: 1,
  minimapSlider: 'mouseover',
  stickyScroll: true,
  wordWrap: 'on',
  wordWrapColumn: 80,
  tabSize: 2,
  insertSpaces: true,
  detectIndent: true,
  fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
  fontSize: 13,
  fontLigatures: true,
  lineHeight: 22,
  letterSpacing: 0,
  cursorStyle: 'line',
  cursorBlinking: 'smooth',
  cursorSmoothCaretAnimation: true,
  bracketPairColorization: true,
  bracketGuides: true,
  lineNumbers: 'on',
  renderWhitespace: 'selection',
  smoothScrolling: true,
  formatOnSave: false,
  largeFileBannerShown: false,
};

function editorSettings() {
  state.settings.editor = { ...DEFAULT_EDITOR_SETTINGS, ...(state.settings.editor || {}) };
  return state.settings.editor;
}

export function persistEditorSettings() {
  try {
    localStorage.setItem('orbital_editor_settings', JSON.stringify(state.settings.editor));
  } catch (e) { /* quota — best effort */ }
}

function loadEditorSettings() {
  try {
    const raw = localStorage.getItem('orbital_editor_settings');
    if (raw) state.settings.editor = { ...DEFAULT_EDITOR_SETTINGS, ...JSON.parse(raw) };
    else state.settings.editor = { ...DEFAULT_EDITOR_SETTINGS };
  } catch (e) {
    state.settings.editor = { ...DEFAULT_EDITOR_SETTINGS };
  }
}

export function applyEditorSettings() {
  const s = editorSettings();
  const options = {
    minimap: { enabled: !!s.minimap, side: s.minimapSide, scale: Number(s.minimapScale) || 1, showSlider: s.minimapSlider },
    stickyScroll: { enabled: !!s.stickyScroll },
    wordWrap: s.wordWrap || 'on',
    wordWrapColumn: Number(s.wordWrapColumn) || 80,
    fontFamily: s.fontFamily,
    fontSize: Number(s.fontSize) || 13,
    fontLigatures: !!s.fontLigatures,
    lineHeight: Number(s.lineHeight) || 22,
    letterSpacing: Number(s.letterSpacing) || 0,
    cursorStyle: s.cursorStyle || 'line',
    cursorBlinking: s.cursorBlinking || 'smooth',
    cursorSmoothCaretAnimation: s.cursorSmoothCaretAnimation !== false ? 'on' : 'off',
    bracketPairColorization: { enabled: s.bracketPairColorization !== false },
    guides: { bracketPairs: s.bracketGuides !== false, indentation: true },
    lineNumbers: s.lineNumbers || 'on',
    renderWhitespace: s.renderWhitespace || 'selection',
    smoothScrolling: s.smoothScrolling !== false,
  };

  // G5: workspace settings (.orbital/settings.json) override globals for the
  // supported subset — tab size, word wrap, and indent detection.
  const wsEd = state.settings.workspace?.editor;
  if (wsEd) {
    if (Number.isFinite(Number(wsEd.tabSize)) && Number(wsEd.tabSize) > 0) {
      s.tabSize = Number(wsEd.tabSize);
    }
    if (typeof wsEd.wordWrap === 'string' && ['off', 'on', 'wordWrapColumn', 'bounded'].includes(wsEd.wordWrap)) {
      options.wordWrap = wsEd.wordWrap;
    }
    if (typeof wsEd.detectIndent === 'boolean') {
      s.detectIndent = wsEd.detectIndent;
    }
    options.wordWrapColumn = Number(wsEd.wordWrapColumn) || options.wordWrapColumn;
  }

  for (const ed of [editors.left, editors.right]) {
    if (ed) ed.updateOptions(options);
  }
  const modelOpts = { tabSize: Number(s.tabSize) || 2, insertSpaces: !!s.insertSpaces };
  for (const model of editorModels.values()) {
    model.updateOptions(modelOpts);
    if (s.detectIndent) detectModelIndent(model);
  }
  persistEditorSettings();
  updateIndentStatus();
}

/** Sniffs the dominant indentation of a file and applies it to the model. */
function detectModelIndent(model) {
  try {
    const lines = model.getLinesContent().slice(0, 400);
    let spaces = 0, tabs = 0, spaceWidths = {};
    for (const line of lines) {
      const m = line.match(/^([ \t]+)/);
      if (!m) continue;
      if (m[1].includes('\t')) tabs++;
      else { spaces++; const w = m[1].length; spaceWidths[w] = (spaceWidths[w] || 0) + 1; }
    }
    if (spaces === 0 && tabs === 0) return;
    if (tabs > spaces) {
      model.updateOptions({ insertSpaces: false, tabSize: 4 });
    } else {
      const widths = Object.entries(spaceWidths).sort((a, b) => b[1] - a[1]);
      const inferred = widths.length ? parseInt(widths[0][0], 10) : 2;
      model.updateOptions({ insertSpaces: true, tabSize: [2, 4, 8].includes(inferred) ? inferred : 2 });
    }
  } catch (e) { /* detection is best-effort */ }
}

// ---------------------------------------------------------------------------
// Tab session persistence (order, pins, active, split)
// ---------------------------------------------------------------------------

const TAB_SESSION_KEY = 'orbital_editor_session_v1';
let persistTimer = null;
let draftPersistTimer = null;

function scheduleTabPersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistTabSession, 400);
}

function persistTabSession() {
  const pack = (tabs, activeId) => ({
    paths: tabs.map(t => t.path),
    pinned: tabs.filter(t => t.isPinned).map(t => t.path),
    active: (tabs.find(t => t.id === activeId) || {}).path || null,
  });
  try {
    localStorage.setItem(TAB_SESSION_KEY, JSON.stringify({
      left: pack(state.editor.tabs, state.editor.activeTabId),
      right: state.editor.splitMode ? pack(state.editor.rightTabs || [], state.editor.rightActiveTabId) : null,
    }));
  } catch (e) { /* best effort */ }
}

export function startDraftRecoveryTimer() {
  if (draftPersistTimer) clearInterval(draftPersistTimer);
  draftPersistTimer = setInterval(persistDirtyDraftsToDisk, 3000);
}

export async function persistDirtyDraftsToDisk() {
  const allTabs = [];
  const collect = (tabs, panel) => {
    for (const t of tabs) {
      const model = editorModels.get(t.path);
      const content = model ? model.getValue() : (t.content || '');
      const isDirty = tabDirtyMap.has(t.id) ? tabDirtyMap.get(t.id) : (t.isDirty || false);
      const editor = panel === 'left' ? editors.left : editors.right;
      let cursor_line = 1;
      let cursor_column = 1;
      if (editor && panelState(panel).activeTabId === t.id) {
        const pos = editor.getPosition();
        if (pos) {
          cursor_line = pos.lineNumber;
          cursor_column = pos.column;
        }
      }
      allTabs.push({
        path: t.path,
        name: t.name,
        content,
        is_dirty: !!isDirty,
        is_pinned: !!t.isPinned,
        cursor_line,
        cursor_column,
        panel
      });
    }
  };

  collect(state.editor.tabs || [], 'left');
  if (state.editor.splitMode && state.editor.rightTabs) {
    collect(state.editor.rightTabs, 'right');
  }

  const hasDirty = allTabs.some(t => t.is_dirty);
  if (!hasDirty && allTabs.length === 0) {
    invoke('clear_editor_drafts').catch(() => {});
    return;
  }

  const leftActive = state.editor.tabs?.find(t => t.id === state.editor.activeTabId);
  const rightActive = state.editor.rightTabs?.find(t => t.id === state.editor.rightActiveTabId);

  const session = {
    active_tab_left: leftActive?.path || null,
    active_tab_right: rightActive?.path || null,
    split_mode: !!state.editor.splitMode,
    tabs: allTabs,
    saved_at: Date.now()
  };

  try {
    await invoke('save_editor_drafts', { session });
  } catch (e) {
    // best-effort
  }
}

export async function restoreEditorSession() {
  // 1. Try restoring crash-safe draft session from .orbital/drafts/
  try {
    const draftSession = await invoke('load_editor_drafts');
    if (draftSession && Array.isArray(draftSession.tabs) && draftSession.tabs.length > 0) {
      let restoredDirtyCount = 0;
      if (draftSession.split_mode) {
        openSplitRight();
      }

      for (const dTab of draftSession.tabs) {
        const panel = dTab.panel || 'left';
        const fileData = {
          path: dTab.path,
          name: dTab.name,
          relative_path: dTab.name,
          content: dTab.content,
          is_binary: false,
          language: detectLanguage(dTab.name)
        };
        openFileInTab(fileData, { panel, silent: true });
        const p = panelState(panel);
        const t = p.tabs.find(x => x.path === dTab.path);
        if (t) {
          if (dTab.is_pinned) t.isPinned = true;
          if (dTab.is_dirty) {
            tabDirtyMap.set(t.id, true);
            t.isDirty = true;
            restoredDirtyCount++;
            // Fetch clean disk original to preserve accurate dirty diff
            invoke('read_file', { path: dTab.path }).then(orig => {
              if (orig && typeof orig.content === 'string') {
                t.originalContent = orig.content;
              }
            }).catch(() => {});
          }
        }
      }

      if (draftSession.active_tab_left) {
        const t = panelState('left').tabs.find(x => x.path === draftSession.active_tab_left);
        if (t) {
          switchToTab(t.id, 'left');
          const dTab = draftSession.tabs.find(x => x.path === draftSession.active_tab_left);
          if (dTab && editors.left && dTab.cursor_line) {
            setTimeout(() => {
              editors.left.setPosition({ lineNumber: dTab.cursor_line, column: dTab.cursor_column || 1 });
              editors.left.revealPositionInCenter({ lineNumber: dTab.cursor_line, column: dTab.cursor_column || 1 });
            }, 100);
          }
        }
      }

      if (draftSession.active_tab_right && state.editor.splitMode) {
        const t = panelState('right').tabs.find(x => x.path === draftSession.active_tab_right);
        if (t) {
          switchToTab(t.id, 'right');
          const dTab = draftSession.tabs.find(x => x.path === draftSession.active_tab_right);
          if (dTab && editors.right && dTab.cursor_line) {
            setTimeout(() => {
              editors.right.setPosition({ lineNumber: dTab.cursor_line, column: dTab.cursor_column || 1 });
              editors.right.revealPositionInCenter({ lineNumber: dTab.cursor_line, column: dTab.cursor_column || 1 });
            }, 100);
          }
        }
      }

      renderTabs('left');
      renderTabs('right');
      startDraftRecoveryTimer();
      if (restoredDirtyCount > 0) {
        showToast(`⚡ Crash Recovery: Restored ${restoredDirtyCount} unsaved tab draft${restoredDirtyCount > 1 ? 's' : ''}`, 'info', 3500);
      }
      return;
    }
  } catch (e) {
    console.warn('Draft recovery skipped, falling back to localStorage session:', e);
  }

  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(TAB_SESSION_KEY) || 'null');
  } catch (e) { saved = null; }
  if (!saved || !saved.left) {
    startDraftRecoveryTimer();
    return;
  }

  const openPanel = async (data, panel) => {
    if (!data || !Array.isArray(data.paths)) return;
    for (const path of data.paths.slice(0, 15)) {
      try {
        const fileData = await invoke('read_file', { path });
        if (fileData && !fileData.is_binary) {
          openFileInTab(fileData, { panel, silent: true });
          if (data.pinned?.includes(path)) {
            const p = panelState(panel);
            const t = p.tabs.find(x => x.path === path);
            if (t) t.isPinned = true;
          }
        }
      } catch (e) { /* file moved on — skip */ }
    }
    if (data.active) {
      const p = panelState(panel);
      const t = p.tabs.find(x => x.path === data.active);
      if (t) switchToTab(t.id, panel);
    }
  };

  await openPanel(saved.left, 'left');
  if (saved.right && saved.right.paths?.length) {
    openSplitRight();
    await openPanel(saved.right, 'right');
  }
  renderTabs('left');
  renderTabs('right');
  persistTabSession();
  startDraftRecoveryTimer();
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

export function initMonaco(containerElement) {
  if (editors.left) return editors.left;
  loadEditorSettings();

  // ============================================================================
// Orbital Cobalt Monaco Themes
// Four themes matching app's [data-theme]: orbit-dark, nebula-light, midnight-slate, high-contrast
// ============================================================================

// 1. ORBIT DARK (default) — Orbital Cobalt palette
// Canvas: #0B0D12, Surface: #10131A, Elevated: #161A23
monaco.editor.defineTheme('orbital-cobalt-dark', {
  base: 'vs-dark', inherit: true,
  rules: [
    { token: 'comment', foreground: '6E778A', fontStyle: 'italic' },           // --text-muted, italic ON
    { token: 'keyword', foreground: 'C5A3FF', fontStyle: 'bold' },             // purple-blue from brand gradient
    { token: 'keyword.control', foreground: 'C5A3FF', fontStyle: 'bold' },
    { token: 'keyword.operator', foreground: '82AAFF' },                       // blue variant
    { token: 'string', foreground: '7FD8BE' },                                 // teal-green from brand gradient end (#34E89E)
    { token: 'string.regexp', foreground: '9CE5C7' },
    { token: 'number', foreground: 'E5B567' },                                 // warm amber
    { token: 'type', foreground: 'FF8C94' },                                   // muted red
    { token: 'type.identifier', foreground: 'FF8C94' },
    { token: 'class', foreground: 'FF8C94' },
    { token: 'interface', foreground: 'FF8C94' },
    { token: 'enum', foreground: 'FF8C94' },
    { token: 'function', foreground: '4FC3FF' },                               // bright cyan-blue
    { token: 'function.call', foreground: '4FC3FF' },
    { token: 'variable', foreground: 'D0D7E0' },                               // primary text
    { token: 'variable.parameter', foreground: 'D0D7E0' },
    { token: 'property', foreground: 'A5B4FC' },                               // soft blue
    { token: 'constant', foreground: 'F0A56E' },                               // amber-orange
    { token: 'namespace', foreground: 'C5A3FF' },
    { token: 'tag', foreground: '82AAFF' },
    { token: 'attribute.name', foreground: 'A5B4FC' },
    { token: 'attribute.value', foreground: '7FD8BE' },
    { token: 'punctuation', foreground: '8B949E' },
    { token: 'bracket', foreground: '8B949E' },
  ],
  colors: {
    // Core editor surfaces — match Orbital Cobalt elevation ramp exactly
    'editor.background': '#0B0D12',           // --bg-canvas (deepest)
    'editor.foreground': '#E6EDF3',           // --text-primary
    'editorWidget.background': '#10131A',     // --bg-surface (dropdowns, hovers)
    'editorSuggestWidget.background': '#10131A',
    'editorSuggestWidget.border': '#1D222E',  // --border-color
    'editorSuggestWidget.highlightForeground': '#4F7CFF',
    'editorSuggestWidget.selectedBackground': '#161A23', // --bg-elevated
    'editorHoverWidget.background': '#10131A',
    'editorHoverWidget.border': '#1D222E',
    'editorGhostText.foreground': '#6E778A80', // --text-muted at 50%

    // Gutter & line numbers
    'editorGutter.background': '#0B0D12',     // same as editor.background (seamless)
    'editorGutter.modifiedBackground': '#161A23',
    'editorGutter.addedBackground': '#15251F',  // muted green tint
    'editorGutter.deletedBackground': '#251D1C', // muted red tint
    'editorLineNumber.foreground': '#6E778A',   // --text-muted
    'editorLineNumber.activeForeground': '#4F7CFF', // --color-primary

    // Current line highlight — subtle rgba(255,255,255,0.03) over #0B0D12 ≈ #12151D
    'editor.lineHighlightBackground': '#12151D', // represents rgba(255,255,255,0.03) over #0B0D12
    'editor.lineHighlightBorder': '#1D222E',     // --border-color

    // Cursor & selection
    'editorCursor.foreground': '#4F7CFF',       // --color-primary (brand blue)
    'editor.selectionBackground': '#1E2A4A',    // blue-tinted, subtle
    'editor.selectionForeground': '#FFFFFF',
    'editor.inactiveSelectionBackground': '#162030',
    'editor.selectionHighlightBackground': '#141E32', // even more subtle

    // Find match
    'editor.findMatchBackground': '#3D2E0F',    // amber tint
    'editor.findMatchHighlightBackground': '#2D220F',
    'editor.findRangeHighlightBackground': '#2D220F',

    // Bracket matching
    'editorBracketMatch.background': '#1D222E80',
    'editorBracketMatch.border': '#4F7CFF80',

    // Indent guides — subtle rgba(255,255,255,0.06) ≈ #171C28, active slightly brighter
    'editorIndentGuide.background': '#171C28',
    'editorIndentGuide.activeBackground': '#252C3E',
    'editorActiveIndentGuides.background': '#252C3E',

    // Rulers
    'editorRuler.foreground': '#1D222E',

    // Code lens
    'editorCodeLens.foreground': '#6E778A',

    // Link
    'editorLink.activeForeground': '#4F7CFF',

    // Whitespace
    'editorWhitespace.foreground': '#252C3E',

    // Diff editor — clean muted gutter colors
    'diffEditor.insertedTextBackground': '#15251F',   // muted green bg
    'diffEditor.removedTextBackground': '#251D1C',    // muted red bg
    'diffEditor.insertedTextBorder': '#1D222E',
    'diffEditor.removedTextBorder': '#1D222E',
    'diffEditor.diagonalFill': '#1D222E40',
    'diffEditor.overviewRulerInsertedForeground': '#34D399',
    'diffEditor.overviewRulerDeletedForeground': '#F87171',
    'diffEditor.overviewRulerModifiedForeground': '#60A5FA',

    // Line-level diff (inline)
    'editorOverviewRuler.border': '#1D222E',
    'editorOverviewRuler.findMatchForeground': '#D29922',
    'editorOverviewRuler.errorForeground': '#F85149',
    'editorOverviewRuler.warningForeground': '#D29922',

    // Inline diff decorations
    'diff.insertedTextBackground': '#0F1F1A',     // very subtle green line highlight
    'diff.removedTextBackground': '#211716',      // very subtle red line highlight
    'diff.insertedLineBackground': '#15251F',     // inserted line bg (gutter)
    'diff.removedLineBackground': '#251D1C',      // removed line bg (gutter)
    'diffBorder': '#1D222E',                      // diff border

    // Scrollbar
    'scrollbarSlider.background': '#2A2F3E80',
    'scrollbarSlider.hoverBackground': '#3A4154',
    'scrollbarSlider.activeBackground': '#4A5268',

    // Minimap
    'minimap.background': '#0B0D12',
    'minimapSlider.background': '#2A2F3E80',
    'minimapSlider.hoverBackground': '#3A4154',
    'minimapSlider.activeBackground': '#4A5268',
    'minimap.findMatchHighlight': '#D29922',
    'minimap.errorHighlight': '#F85149',
    'minimap.warningHighlight': '#D29922',

    // Peek view
    'peekViewEditor.background': '#0B0D12',
    'peekViewEditor.matchHighlightBackground': '#3D2E0F',
    'peekViewResult.background': '#10131A',
    'peekViewResult.matchHighlightBackground': '#3D2E0F',
    'peekViewResult.selectionBackground': '#1E2A4A',
    'peekViewResult.selectionForeground': '#FFFFFF',
    'peekViewTitle.background': '#10131A',
    'peekViewTitleLabel.foreground': '#E6EDF3',
    'peekViewTitleDescription.foreground': '#6E778A',

    // Reference search
    'editorOverviewRuler.commonContentForeground': '#4F7CFF',
    'editorOverviewRuler.currentContentForeground': '#34D399',
    'editorOverviewRuler.incomingContentForeground': '#F87171',

    // Error/warning squiggles
    'editorError.foreground': '#F85149',
    'editorWarning.foreground': '#D29922',
    'editorInfo.foreground': '#4F7CFF',
    'editorHint.foreground': '#34D399',

    // Input/textarea backgrounds
    'input.background': '#10131A',
    'input.foreground': '#E6EDF3',
    'input.border': '#1D222E',
    'input.placeholderForeground': '#6E778A',
    'inputOption.activeBackground': '#161A23',
    'inputOption.activeBorder': '#4F7CFF',
    'inputOption.activeForeground': '#E6EDF3',
    'inputValidation.errorBackground': '#2A1212',
    'inputValidation.errorBorder': '#F85149',
    'inputValidation.warningBackground': '#2A2412',
    'inputValidation.warningBorder': '#D29922',
    'inputValidation.infoBackground': '#121E2A',
    'inputValidation.infoBorder': '#4F7CFF',

    // Badge / status
    'badge.background': '#1E2A4A',
    'badge.foreground': '#A5B4FC',

    // Progress bar
    'progressBar.background': '#4F7CFF',

    // List / tree (file explorer, command palette)
    'list.activeSelectionBackground': '#1E2A4A',
    'list.activeSelectionForeground': '#FFFFFF',
    'list.inactiveSelectionBackground': '#162030',
    'list.inactiveSelectionForeground': '#E6EDF3',
    'list.hoverBackground': '#161A23',
    'list.hoverForeground': '#FFFFFF',
    'list.focusBackground': '#1E2A4A',
    'list.focusForeground': '#FFFFFF',
    'list.highlightForeground': '#4F7CFF',
    'list.dropBackground': '#1E2A4A80',

    // Tab styling
    'tab.activeBackground': '#0B0D12',
    'tab.inactiveBackground': '#10131A',
    'tab.activeForeground': '#E6EDF3',
    'tab.inactiveForeground': '#8B949E',
    'tab.border': '#1D222E',
    'tab.activeBorder': '#4F7CFF',
    'tab.unfocusedActiveBorder': '#1D222E',
    'tab.hoverBackground': '#161A23',

    // Panel / terminal
    'panel.background': '#0B0D12',
    'panel.border': '#1D222E',
    'panelTitle.activeBorder': '#4F7CFF',
    'panelTitle.activeForeground': '#E6EDF3',
    'panelTitle.inactiveForeground': '#6E778A',

    // Status bar
    'statusBar.background': '#0B0D12',
    'statusBar.foreground': '#8B949E',
    'statusBar.border': '#1D222E',
    'statusBar.debuggingBackground': '#4F7CFF',
    'statusBar.debuggingForeground': '#FFFFFF',
    'statusBarItem.remoteBackground': '#1E2A4A',
    'statusBarItem.remoteForeground': '#A5B4FC',

    // Activity bar
    'activityBar.background': '#0B0D12',
    'activityBar.foreground': '#E6EDF3',
    'activityBar.border': '#1D222E',
    'activityBar.activeBackground': '#161A23',
    'activityBar.activeBorder': '#4F7CFF',

    // Side bar
    'sideBar.background': '#0B0D12',
    'sideBar.foreground': '#E6EDF3',
    'sideBar.border': '#1D222E',
    'sideBarSectionHeader.background': '#10131A',
    'sideBarSectionHeader.foreground': '#6E778A',
    'sideBarTitle.foreground': '#E6EDF3',

    // Title bar
    'titleBar.activeBackground': '#0B0D12',
    'titleBar.activeForeground': '#E6EDF3',
    'titleBar.inactiveBackground': '#0B0D12',
    'titleBar.inactiveForeground': '#6E778A',
    'titleBar.border': '#1D222E',

    // Notification toasts
    'notificationCenterHeader.background': '#10131A',
    'notificationCenterHeader.foreground': '#E6EDF3',
    'notifications.background': '#10131A',
    'notifications.foreground': '#E6EDF3',
    'notifications.border': '#1D222E',
    'notificationLink.foreground': '#4F7CFF',

    // Extension buttons
    'extensionButton.prominentBackground': '#4F7CFF',
    'extensionButton.prominentForeground': '#FFFFFF',
    'extensionButton.prominentHoverBackground': '#668DFF',

    // Git decoration
    'gitDecoration.addedResourceForeground': '#34D399',
    'gitDecoration.modifiedResourceForeground': '#60A5FA',
    'gitDecoration.deletedResourceForeground': '#F87171',
    'gitDecoration.untrackedResourceForeground': '#34D399',
    'gitDecoration.ignoredResourceForeground': '#6E778A',
    'gitDecoration.conflictingResourceForeground': '#F87171',
    'gitDecoration.submoduleResourceForeground': '#8B949E',
  }
});

// 2. NEBULA LIGHT — Clean, high-contrast light theme with cobalt accents
// Canvas: #F7F9FC, Surface: #FFFFFF, Elevated: #FFFFFF
monaco.editor.defineTheme('orbital-cobalt-light', {
  base: 'vs', inherit: true,
  rules: [
    { token: 'comment', foreground: '7A828E', fontStyle: 'italic' },
    { token: 'keyword', foreground: '2563EB', fontStyle: 'bold' },
    { token: 'keyword.control', foreground: '2563EB', fontStyle: 'bold' },
    { token: 'keyword.operator', foreground: '3B82F6' },
    { token: 'string', foreground: '0E9F6E' },
    { token: 'string.regexp', foreground: '16A34A' },
    { token: 'number', foreground: 'BC4C00' },
    { token: 'type', foreground: 'DC2626' },
    { token: 'type.identifier', foreground: 'DC2626' },
    { token: 'class', foreground: 'DC2626' },
    { token: 'interface', foreground: 'DC2626' },
    { token: 'enum', foreground: 'DC2626' },
    { token: 'function', foreground: '0369A1' },
    { token: 'function.call', foreground: '0369A1' },
    { token: 'variable', foreground: '1F2430' },
    { token: 'variable.parameter', foreground: '1F2430' },
    { token: 'property', foreground: '1D4ED8' },
    { token: 'constant', foreground: 'B45309' },
    { token: 'namespace', foreground: '6D28D9' },
    { token: 'tag', foreground: '2563EB' },
    { token: 'attribute.name', foreground: '1D4ED8' },
    { token: 'attribute.value', foreground: '0E9F6E' },
    { token: 'punctuation', foreground: '656D76' },
    { token: 'bracket', foreground: '656D76' },
  ],
  colors: {
    'editor.background': '#F7F9FC',           // --bg-canvas (light)
    'editor.foreground': '#1F2430',           // --text-primary
    'editorWidget.background': '#FFFFFF',     // --bg-surface
    'editorSuggestWidget.background': '#FFFFFF',
    'editorSuggestWidget.border': '#D0D7DE',  // --border-color
    'editorSuggestWidget.highlightForeground': '#2563EB',
    'editorSuggestWidget.selectedBackground': '#EAF0F6', // --bg-hover
    'editorHoverWidget.background': '#FFFFFF',
    'editorHoverWidget.border': '#D0D7DE',
    'editorGhostText.foreground': '#8B949E80',

    'editorGutter.background': '#F7F9FC',
    'editorGutter.modifiedBackground': '#EAF0F6',
    'editorGutter.addedBackground': '#E6F4EA',
    'editorGutter.deletedBackground': '#FCE8E6',
    'editorLineNumber.foreground': '#8B949E',
    'editorLineNumber.activeForeground': '#2563EB',

    'editor.lineHighlightBackground': '#EAF0F6', // --bg-hover
    'editor.lineHighlightBorder': '#D0D7DE',

    'editorCursor.foreground': '#2563EB',       // --color-primary (cobalt)
    'editor.selectionBackground': '#B6E3FF',
    'editor.selectionForeground': '#1F2430',
    'editor.inactiveSelectionBackground': '#D0E8FF',
    'editor.selectionHighlightBackground': '#D0E8FF',

    'editor.findMatchBackground': '#FEF3C7',
    'editor.findMatchHighlightBackground': '#FDE68A',
    'editor.findRangeHighlightBackground': '#FDE68A',

    'editorBracketMatch.background': '#D0D7DE80',
    'editorBracketMatch.border': '#2563EB80',

    'editorIndentGuide.background': '#D0D7DE',
    'editorIndentGuide.activeBackground': '#94A3B8',
    'editorActiveIndentGuides.background': '#94A3B8',

    'editorRuler.foreground': '#D0D7DE',

    'editorCodeLens.foreground': '#8B949E',

    'editorLink.activeForeground': '#2563EB',

    'editorWhitespace.foreground': '#D0D7DE',

    'diffEditor.insertedTextBackground': '#E6F4EA',
    'diffEditor.removedTextBackground': '#FCE8E6',
    'diffEditor.insertedTextBorder': '#D0D7DE',
    'diffEditor.removedTextBorder': '#D0D7DE',
    'diffEditor.diagonalFill': '#D0D7DE40',
    'diffEditor.overviewRulerInsertedForeground': '#059669',
    'diffEditor.overviewRulerDeletedForeground': '#CF222E',
    'diffEditor.overviewRulerModifiedForeground': '#0969DA',

    'editorOverviewRuler.border': '#D0D7DE',
    'editorOverviewRuler.findMatchForeground': '#B45309',
    'editorOverviewRuler.errorForeground': '#CF222E',
    'editorOverviewRuler.warningForeground': '#B45309',

    'diff.insertedTextBackground': '#E6F4EA',
    'diff.removedTextBackground': '#FCE8E6',
    'diff.insertedLineBackground': '#E6F4EA',
    'diff.removedLineBackground': '#FCE8E6',
    'diffBorder': '#D0D7DE',

    'scrollbarSlider.background': '#94A3B880',
    'scrollbarSlider.hoverBackground': '#656D76',
    'scrollbarSlider.activeBackground': '#4A5568',

    'minimap.background': '#F7F9FC',
    'minimapSlider.background': '#94A3B880',
    'minimapSlider.hoverBackground': '#656D76',
    'minimapSlider.activeBackground': '#4A5568',
    'minimap.findMatchHighlight': '#B45309',
    'minimap.errorHighlight': '#CF222E',
    'minimap.warningHighlight': '#B45309',

    'peekViewEditor.background': '#F7F9FC',
    'peekViewEditor.matchHighlightBackground': '#FEF3C7',
    'peekViewResult.background': '#FFFFFF',
    'peekViewResult.matchHighlightBackground': '#FEF3C7',
    'peekViewResult.selectionBackground': '#B6E3FF',
    'peekViewResult.selectionForeground': '#1F2430',
    'peekViewTitle.background': '#FFFFFF',
    'peekViewTitleLabel.foreground': '#1F2430',
    'peekViewTitleDescription.foreground': '#8B949E',

    'editorOverviewRuler.commonContentForeground': '#2563EB',
    'editorOverviewRuler.currentContentForeground': '#059669',
    'editorOverviewRuler.incomingContentForeground': '#CF222E',

    'editorError.foreground': '#CF222E',
    'editorWarning.foreground': '#B45309',
    'editorInfo.foreground': '#2563EB',
    'editorHint.foreground': '#059669',

    'input.background': '#FFFFFF',
    'input.foreground': '#1F2430',
    'input.border': '#D0D7DE',
    'input.placeholderForeground': '#8B949E',
    'inputOption.activeBackground': '#EAF0F6',
    'inputOption.activeBorder': '#2563EB',
    'inputOption.activeForeground': '#1F2430',
    'inputValidation.errorBackground': '#FCE8E6',
    'inputValidation.errorBorder': '#CF222E',
    'inputValidation.warningBackground': '#FEF3C7',
    'inputValidation.warningBorder': '#B45309',
    'inputValidation.infoBackground': '#EAF0F6',
    'inputValidation.infoBorder': '#2563EB',

    'badge.background': '#DBEAFE',
    'badge.foreground': '#1D4ED8',

    'progressBar.background': '#2563EB',

    'list.activeSelectionBackground': '#DBEAFE',
    'list.activeSelectionForeground': '#1F2430',
    'list.inactiveSelectionBackground': '#EAF0F6',
    'list.inactiveSelectionForeground': '#1F2430',
    'list.hoverBackground': '#EAF0F6',
    'list.hoverForeground': '#1F2430',
    'list.focusBackground': '#DBEAFE',
    'list.focusForeground': '#1F2430',
    'list.highlightForeground': '#2563EB',
    'list.dropBackground': '#DBEAFE80',

    'tab.activeBackground': '#F7F9FC',
    'tab.inactiveBackground': '#EAF0F6',
    'tab.activeForeground': '#1F2430',
    'tab.inactiveForeground': '#656D76',
    'tab.border': '#D0D7DE',
    'tab.activeBorder': '#2563EB',
    'tab.unfocusedActiveBorder': '#D0D7DE',
    'tab.hoverBackground': '#FFFFFF',

    'panel.background': '#F7F9FC',
    'panel.border': '#D0D7DE',
    'panelTitle.activeBorder': '#2563EB',
    'panelTitle.activeForeground': '#1F2430',
    'panelTitle.inactiveForeground': '#8B949E',

    'statusBar.background': '#F7F9FC',
    'statusBar.foreground': '#656D76',
    'statusBar.border': '#D0D7DE',
    'statusBar.debuggingBackground': '#2563EB',
    'statusBar.debuggingForeground': '#FFFFFF',
    'statusBarItem.remoteBackground': '#DBEAFE',
    'statusBarItem.remoteForeground': '#1D4ED8',

    'activityBar.background': '#F7F9FC',
    'activityBar.foreground': '#1F2430',
    'activityBar.border': '#D0D7DE',
    'activityBar.activeBackground': '#EAF0F6',
    'activityBar.activeBorder': '#2563EB',

    'sideBar.background': '#F7F9FC',
    'sideBar.foreground': '#1F2430',
    'sideBar.border': '#D0D7DE',
    'sideBarSectionHeader.background': '#FFFFFF',
    'sideBarSectionHeader.foreground': '#8B949E',
    'sideBarTitle.foreground': '#1F2430',

    'titleBar.activeBackground': '#F7F9FC',
    'titleBar.activeForeground': '#1F2430',
    'titleBar.inactiveBackground': '#F7F9FC',
    'titleBar.inactiveForeground': '#8B949E',
    'titleBar.border': '#D0D7DE',

    'notificationCenterHeader.background': '#FFFFFF',
    'notificationCenterHeader.foreground': '#1F2430',
    'notifications.background': '#FFFFFF',
    'notifications.foreground': '#1F2430',
    'notifications.border': '#D0D7DE',
    'notificationLink.foreground': '#2563EB',

    'extensionButton.prominentBackground': '#2563EB',
    'extensionButton.prominentForeground': '#FFFFFF',
    'extensionButton.prominentHoverBackground': '#3B82F6',

    'gitDecoration.addedResourceForeground': '#059669',
    'gitDecoration.modifiedResourceForeground': '#0969DA',
    'gitDecoration.deletedResourceForeground': '#CF222E',
    'gitDecoration.untrackedResourceForeground': '#059669',
    'gitDecoration.ignoredResourceForeground': '#8B949E',
    'gitDecoration.conflictingResourceForeground': '#CF222E',
    'gitDecoration.submoduleResourceForeground': '#656D76',
  }
});

// 3. MIDNIGHT SLATE — Deep blue-grey professional theme with cool accents
// Canvas: #0F1420, Surface: #111827, Elevated: #161F33
monaco.editor.defineTheme('orbital-cobalt-slate', {
  base: 'vs-dark', inherit: true,
  rules: [
    { token: 'comment', foreground: '64748B', fontStyle: 'italic' },      // --text-muted (slate 500)
    { token: 'keyword', foreground: 'A78BFA', fontStyle: 'bold' },        // violet 400
    { token: 'keyword.control', foreground: 'A78BFA', fontStyle: 'bold' },
    { token: 'keyword.operator', foreground: '60A5FA' },                  // blue 400
    { token: 'string', foreground: '34D399' },                            // emerald 400
    { token: 'string.regexp', foreground: '6EE7B7' },
    { token: 'number', foreground: 'FBBF24' },                            // amber 400
    { token: 'type', foreground: 'F87171' },                              // red 400
    { token: 'type.identifier', foreground: 'F87171' },
    { token: 'class', foreground: 'F87171' },
    { token: 'interface', foreground: 'F87171' },
    { token: 'enum', foreground: 'F87171' },
    { token: 'function', foreground: '22D3EE' },                          // cyan 400
    { token: 'function.call', foreground: '22D3EE' },
    { token: 'variable', foreground: 'E2E8F0' },                          // slate 200
    { token: 'variable.parameter', foreground: 'E2E8F0' },
    { token: 'property', foreground: '93C5FD' },                          // blue 300
    { token: 'constant', foreground: 'FBBF24' },
    { token: 'namespace', foreground: 'C084FC' },                         // violet 300
    { token: 'tag', foreground: '60A5FA' },
    { token: 'attribute.name', foreground: '93C5FD' },
    { token: 'attribute.value', foreground: '34D399' },
    { token: 'punctuation', foreground: '94A3B8' },
    { token: 'bracket', foreground: '94A3B8' },
  ],
  colors: {
    'editor.background': '#0F1420',           // --bg-base (deep midnight)
    'editor.foreground': '#E2E8F0',           // --text-primary (slate 200)
    'editorWidget.background': '#111827',     // --bg-surface (slate 900)
    'editorSuggestWidget.background': '#111827',
    'editorSuggestWidget.border': '#1F2D4D',  // --bg-hover
    'editorSuggestWidget.highlightForeground': '#22D3EE',
    'editorSuggestWidget.selectedBackground': '#161F33', // --bg-card
    'editorHoverWidget.background': '#111827',
    'editorHoverWidget.border': '#1F2D4D',
    'editorGhostText.foreground': '#64748B80',

    'editorGutter.background': '#0F1420',
    'editorGutter.modifiedBackground': '#161F33',
    'editorGutter.addedBackground': '#0F201A',
    'editorGutter.deletedBackground': '#200F12',
    'editorLineNumber.foreground': '#64748B',
    'editorLineNumber.activeForeground': '#22D3EE',

    'editor.lineHighlightBackground': '#161F33', // slightly elevated
    'editor.lineHighlightBorder': '#1F2D4D',

    'editorCursor.foreground': '#22D3EE',       // --accent-cyan
    'editor.selectionBackground': '#1A3A5C',    // cyan-tinted
    'editor.selectionForeground': '#FFFFFF',
    'editor.inactiveSelectionBackground': '#142D4A',
    'editor.selectionHighlightBackground': '#10253A',

    'editor.findMatchBackground': '#3D3010',
    'editor.findMatchHighlightBackground': '#2D220F',
    'editor.findRangeHighlightBackground': '#2D220F',

    'editorBracketMatch.background': '#1F2D4D80',
    'editorBracketMatch.border': '#22D3EE80',

    'editorIndentGuide.background': '#1A2A4A',
    'editorIndentGuide.activeBackground': '#2A3F5E',
    'editorActiveIndentGuides.background': '#2A3F5E',

    'editorRuler.foreground': '#1F2D4D',

    'editorCodeLens.foreground': '#64748B',

    'editorLink.activeForeground': '#22D3EE',

    'editorWhitespace.foreground': '#2A3F5E',

    'diffEditor.insertedTextBackground': '#0F201A',
    'diffEditor.removedTextBackground': '#200F12',
    'diffEditor.insertedTextBorder': '#1F2D4D',
    'diffEditor.removedTextBorder': '#1F2D4D',
    'diffEditor.diagonalFill': '#1F2D4D40',
    'diffEditor.overviewRulerInsertedForeground': '#34D399',
    'diffEditor.overviewRulerDeletedForeground': '#F87171',
    'diffEditor.overviewRulerModifiedForeground': '#60A5FA',

    'editorOverviewRuler.border': '#1F2D4D',
    'editorOverviewRuler.findMatchForeground': '#FBBF24',
    'editorOverviewRuler.errorForeground': '#F87171',
    'editorOverviewRuler.warningForeground': '#FBBF24',

    'diff.insertedTextBackground': '#0A1A14',
    'diff.removedTextBackground': '#1A0A0C',
    'diff.insertedLineBackground': '#0F201A',
    'diff.removedLineBackground': '#200F12',
    'diffBorder': '#1F2D4D',

    'scrollbarSlider.background': '#2A3F5E80',
    'scrollbarSlider.hoverBackground': '#3A506E',
    'scrollbarSlider.activeBackground': '#4A607E',

    'minimap.background': '#0F1420',
    'minimapSlider.background': '#2A3F5E80',
    'minimapSlider.hoverBackground': '#3A506E',
    'minimapSlider.activeBackground': '#4A607E',
    'minimap.findMatchHighlight': '#FBBF24',
    'minimap.errorHighlight': '#F87171',
    'minimap.warningHighlight': '#FBBF24',

    'peekViewEditor.background': '#0F1420',
    'peekViewEditor.matchHighlightBackground': '#3D3010',
    'peekViewResult.background': '#111827',
    'peekViewResult.matchHighlightBackground': '#3D3010',
    'peekViewResult.selectionBackground': '#1A3A5C',
    'peekViewResult.selectionForeground': '#FFFFFF',
    'peekViewTitle.background': '#111827',
    'peekViewTitleLabel.foreground': '#E2E8F0',
    'peekViewTitleDescription.foreground': '#64748B',

    'editorOverviewRuler.commonContentForeground': '#22D3EE',
    'editorOverviewRuler.currentContentForeground': '#34D399',
    'editorOverviewRuler.incomingContentForeground': '#F87171',

    'editorError.foreground': '#F87171',
    'editorWarning.foreground': '#FBBF24',
    'editorInfo.foreground': '#22D3EE',
    'editorHint.foreground': '#34D399',

    'input.background': '#111827',
    'input.foreground': '#E2E8F0',
    'input.border': '#1F2D4D',
    'input.placeholderForeground': '#64748B',
    'inputOption.activeBackground': '#161F33',
    'inputOption.activeBorder': '#22D3EE',
    'inputOption.activeForeground': '#E2E8F0',
    'inputValidation.errorBackground': '#2A1010',
    'inputValidation.errorBorder': '#F87171',
    'inputValidation.warningBackground': '#2A2410',
    'inputValidation.warningBorder': '#FBBF24',
    'inputValidation.infoBackground': '#101A2A',
    'inputValidation.infoBorder': '#22D3EE',

    'badge.background': '#1A3A5C',
    'badge.foreground': '#93C5FD',

    'progressBar.background': '#22D3EE',

    'list.activeSelectionBackground': '#1A3A5C',
    'list.activeSelectionForeground': '#FFFFFF',
    'list.inactiveSelectionBackground': '#142D4A',
    'list.inactiveSelectionForeground': '#E2E8F0',
    'list.hoverBackground': '#161F33',
    'list.hoverForeground': '#FFFFFF',
    'list.focusBackground': '#1A3A5C',
    'list.focusForeground': '#FFFFFF',
    'list.highlightForeground': '#22D3EE',
    'list.dropBackground': '#1A3A5C80',

    'tab.activeBackground': '#0F1420',
    'tab.inactiveBackground': '#111827',
    'tab.activeForeground': '#E2E8F0',
    'tab.inactiveForeground': '#94A3B8',
    'tab.border': '#1F2D4D',
    'tab.activeBorder': '#22D3EE',
    'tab.unfocusedActiveBorder': '#1F2D4D',
    'tab.hoverBackground': '#161F33',

    'panel.background': '#0F1420',
    'panel.border': '#1F2D4D',
    'panelTitle.activeBorder': '#22D3EE',
    'panelTitle.activeForeground': '#E2E8F0',
    'panelTitle.inactiveForeground': '#64748B',

    'statusBar.background': '#0F1420',
    'statusBar.foreground': '#94A3B8',
    'statusBar.border': '#1F2D4D',
    'statusBar.debuggingBackground': '#22D3EE',
    'statusBar.debuggingForeground': '#000000',
    'statusBarItem.remoteBackground': '#1A3A5C',
    'statusBarItem.remoteForeground': '#93C5FD',

    'activityBar.background': '#0F1420',
    'activityBar.foreground': '#E2E8F0',
    'activityBar.border': '#1F2D4D',
    'activityBar.activeBackground': '#161F33',
    'activityBar.activeBorder': '#22D3EE',

    'sideBar.background': '#0F1420',
    'sideBar.foreground': '#E2E8F0',
    'sideBar.border': '#1F2D4D',
    'sideBarSectionHeader.background': '#111827',
    'sideBarSectionHeader.foreground': '#64748B',
    'sideBarTitle.foreground': '#E2E8F0',

    'titleBar.activeBackground': '#0F1420',
    'titleBar.activeForeground': '#E2E8F0',
    'titleBar.inactiveBackground': '#0F1420',
    'titleBar.inactiveForeground': '#64748B',
    'titleBar.border': '#1F2D4D',

    'notificationCenterHeader.background': '#111827',
    'notificationCenterHeader.foreground': '#E2E8F0',
    'notifications.background': '#111827',
    'notifications.foreground': '#E2E8F0',
    'notifications.border': '#1F2D4D',
    'notificationLink.foreground': '#22D3EE',

    'extensionButton.prominentBackground': '#22D3EE',
    'extensionButton.prominentForeground': '#000000',
    'extensionButton.prominentHoverBackground': '#38BDF8',

    'gitDecoration.addedResourceForeground': '#34D399',
    'gitDecoration.modifiedResourceForeground': '#60A5FA',
    'gitDecoration.deletedResourceForeground': '#F87171',
    'gitDecoration.untrackedResourceForeground': '#34D399',
    'gitDecoration.ignoredResourceForeground': '#64748B',
    'gitDecoration.conflictingResourceForeground': '#F87171',
    'gitDecoration.submoduleResourceForeground': '#94A3B8',
  }
});

// 4. HIGH CONTRAST — Maximum accessibility, WCAG AAA compliant
// Canvas: #000000 (pure black), Surface: #0A0A0A, Elevated: #121212
monaco.editor.defineTheme('orbital-cobalt-high-contrast', {
  base: 'vs-dark', inherit: true,
  rules: [
    { token: 'comment', foreground: '999999', fontStyle: 'italic' },      // --text-muted
    { token: 'keyword', foreground: 'FF75FF', fontStyle: 'bold' },        // bright magenta
    { token: 'keyword.control', foreground: 'FF75FF', fontStyle: 'bold' },
    { token: 'keyword.operator', foreground: '66CCFF' },                  // bright cyan-blue
    { token: 'string', foreground: '4DFFFF' },                            // bright cyan
    { token: 'string.regexp', foreground: '6EFFFF' },
    { token: 'number', foreground: 'FFCC00' },                            // bright amber/yellow
    { token: 'type', foreground: 'FF6B6B' },                              // bright red
    { token: 'type.identifier', foreground: 'FF6B6B' },
    { token: 'class', foreground: 'FF6B6B' },
    { token: 'interface', foreground: 'FF6B6B' },
    { token: 'enum', foreground: 'FF6B6B' },
    { token: 'function', foreground: '00FFFF' },                          // pure cyan
    { token: 'function.call', foreground: '00FFFF' },
    { token: 'variable', foreground: 'FFFFFF' },                          // pure white
    { token: 'variable.parameter', foreground: 'FFFFFF' },
    { token: 'property', foreground: '99CCFF' },                          // light blue
    { token: 'constant', foreground: 'FFCC00' },
    { token: 'namespace', foreground: 'CC99FF' },                         // bright purple
    { token: 'tag', foreground: '66CCFF' },
    { token: 'attribute.name', foreground: '99CCFF' },
    { token: 'attribute.value', foreground: '4DFFFF' },
    { token: 'punctuation', foreground: 'CCCCCC' },                       // --text-secondary
    { token: 'bracket', foreground: 'CCCCCC' },
  ],
  colors: {
    'editor.background': '#000000',           // --bg-base (pure black)
    'editor.foreground': '#FFFFFF',           // --text-primary (pure white)
    'editorWidget.background': '#0A0A0A',     // --bg-surface
    'editorSuggestWidget.background': '#0A0A0A',
    'editorSuggestWidget.border': '#666666',  // --border-color
    'editorSuggestWidget.highlightForeground': '#00FFFF',
    'editorSuggestWidget.selectedBackground': '#121212', // --bg-card
    'editorHoverWidget.background': '#0A0A0A',
    'editorHoverWidget.border': '#666666',
    'editorGhostText.foreground': '#99999980',

    'editorGutter.background': '#000000',
    'editorGutter.modifiedBackground': '#121212',
    'editorGutter.addedBackground': '#003300',
    'editorGutter.deletedBackground': '#330000',
    'editorLineNumber.foreground': '#999999',
    'editorLineNumber.activeForeground': '#00FFFF',

    'editor.lineHighlightBackground': '#121212', // --bg-card
    'editor.lineHighlightBorder': '#444444',     // --border-subtle

    'editorCursor.foreground': '#FFFF00',       // yellow cursor for max visibility (--accent-focus)
    'editor.selectionBackground': '#004466',    // blue-tinted
    'editor.selectionForeground': '#FFFFFF',
    'editor.inactiveSelectionBackground': '#003344',
    'editor.selectionHighlightBackground': '#002233',

    'editor.findMatchBackground': '#333300',
    'editor.findMatchHighlightBackground': '#222200',
    'editor.findRangeHighlightBackground': '#222200',

    'editorBracketMatch.background': '#44444480',
    'editorBracketMatch.border': '#FFFF0080',

    'editorIndentGuide.background': '#333333',
    'editorIndentGuide.activeBackground': '#666666',
    'editorActiveIndentGuides.background': '#666666',

    'editorRuler.foreground': '#444444',

    'editorCodeLens.foreground': '#999999',

    'editorLink.activeForeground': '#00FFFF',

    'editorWhitespace.foreground': '#444444',

    'diffEditor.insertedTextBackground': '#003300',
    'diffEditor.removedTextBackground': '#330000',
    'diffEditor.insertedTextBorder': '#666666',
    'diffEditor.removedTextBorder': '#666666',
    'diffEditor.diagonalFill': '#66666640',
    'diffEditor.overviewRulerInsertedForeground': '#00FF00',
    'diffEditor.overviewRulerDeletedForeground': '#FF4444',
    'diffEditor.overviewRulerModifiedForeground': '#66CCFF',

    'editorOverviewRuler.border': '#444444',
    'editorOverviewRuler.findMatchForeground': '#FFCC00',
    'editorOverviewRuler.errorForeground': '#FF4444',
    'editorOverviewRuler.warningForeground': '#FFCC00',

    'diff.insertedTextBackground': '#002200',
    'diff.removedTextBackground': '#220000',
    'diff.insertedLineBackground': '#003300',
    'diff.removedLineBackground': '#330000',
    'diffBorder': '#666666',

    'scrollbarSlider.background': '#66666680',
    'scrollbarSlider.hoverBackground': '#999999',
    'scrollbarSlider.activeBackground': '#CCCCCC',

    'minimap.background': '#000000',
    'minimapSlider.background': '#66666680',
    'minimapSlider.hoverBackground': '#999999',
    'minimapSlider.activeBackground': '#CCCCCC',
    'minimap.findMatchHighlight': '#FFCC00',
    'minimap.errorHighlight': '#FF4444',
    'minimap.warningHighlight': '#FFCC00',

    'peekViewEditor.background': '#000000',
    'peekViewEditor.matchHighlightBackground': '#333300',
    'peekViewResult.background': '#0A0A0A',
    'peekViewResult.matchHighlightBackground': '#333300',
    'peekViewResult.selectionBackground': '#004466',
    'peekViewResult.selectionForeground': '#FFFFFF',
    'peekViewTitle.background': '#0A0A0A',
    'peekViewTitleLabel.foreground': '#FFFFFF',
    'peekViewTitleDescription.foreground': '#999999',

    'editorOverviewRuler.commonContentForeground': '#00FFFF',
    'editorOverviewRuler.currentContentForeground': '#00FF00',
    'editorOverviewRuler.incomingContentForeground': '#FF4444',

    'editorError.foreground': '#FF4444',
    'editorWarning.foreground': '#FFCC00',
    'editorInfo.foreground': '#00FFFF',
    'editorHint.foreground': '#00FF00',

    'input.background': '#0A0A0A',
    'input.foreground': '#FFFFFF',
    'input.border': '#888888',              // --border-input
    'input.placeholderForeground': '#999999',
    'inputOption.activeBackground': '#121212',
    'inputOption.activeBorder': '#FFFF00',  // --accent-focus (yellow)
    'inputOption.activeForeground': '#FFFFFF',
    'inputValidation.errorBackground': '#2A0000',
    'inputValidation.errorBorder': '#FF4444',
    'inputValidation.warningBackground': '#2A2400',
    'inputValidation.warningBorder': '#FFCC00',
    'inputValidation.infoBackground': '#001A2A',
    'inputValidation.infoBorder': '#00FFFF',

    'badge.background': '#004466',
    'badge.foreground': '#99CCFF',

    'progressBar.background': '#FFFF00',    // yellow

    'list.activeSelectionBackground': '#004466',
    'list.activeSelectionForeground': '#FFFFFF',
    'list.inactiveSelectionBackground': '#003344',
    'list.inactiveSelectionForeground': '#FFFFFF',
    'list.hoverBackground': '#121212',
    'list.hoverForeground': '#FFFFFF',
    'list.focusBackground': '#004466',
    'list.focusForeground': '#FFFFFF',
    'list.highlightForeground': '#FFFF00',
    'list.dropBackground': '#00446680',

    'tab.activeBackground': '#000000',
    'tab.inactiveBackground': '#0A0A0A',
    'tab.activeForeground': '#FFFFFF',
    'tab.inactiveForeground': '#CCCCCC',
    'tab.border': '#666666',
    'tab.activeBorder': '#FFFF00',          // yellow focus
    'tab.unfocusedActiveBorder': '#666666',
    'tab.hoverBackground': '#121212',

    'panel.background': '#000000',
    'panel.border': '#666666',
    'panelTitle.activeBorder': '#FFFF00',
    'panelTitle.activeForeground': '#FFFFFF',
    'panelTitle.inactiveForeground': '#999999',

    'statusBar.background': '#000000',
    'statusBar.foreground': '#CCCCCC',
    'statusBar.border': '#666666',
    'statusBar.debuggingBackground': '#FFFF00',
    'statusBar.debuggingForeground': '#000000',
    'statusBarItem.remoteBackground': '#004466',
    'statusBarItem.remoteForeground': '#99CCFF',

    'activityBar.background': '#000000',
    'activityBar.foreground': '#FFFFFF',
    'activityBar.border': '#666666',
    'activityBar.activeBackground': '#121212',
    'activityBar.activeBorder': '#FFFF00',

    'sideBar.background': '#000000',
    'sideBar.foreground': '#FFFFFF',
    'sideBar.border': '#666666',
    'sideBarSectionHeader.background': '#0A0A0A',
    'sideBarSectionHeader.foreground': '#999999',
    'sideBarTitle.foreground': '#FFFFFF',

    'titleBar.activeBackground': '#000000',
    'titleBar.activeForeground': '#FFFFFF',
    'titleBar.inactiveBackground': '#000000',
    'titleBar.inactiveForeground': '#999999',
    'titleBar.border': '#666666',

    'notificationCenterHeader.background': '#0A0A0A',
    'notificationCenterHeader.foreground': '#FFFFFF',
    'notifications.background': '#0A0A0A',
    'notifications.foreground': '#FFFFFF',
    'notifications.border': '#666666',
    'notificationLink.foreground': '#00FFFF',

    'extensionButton.prominentBackground': '#FFFF00',
    'extensionButton.prominentForeground': '#000000',
    'extensionButton.prominentHoverBackground': '#FFFF33',

    'gitDecoration.addedResourceForeground': '#00FF00',
    'gitDecoration.modifiedResourceForeground': '#66CCFF',
    'gitDecoration.deletedResourceForeground': '#FF4444',
    'gitDecoration.untrackedResourceForeground': '#00FF00',
    'gitDecoration.ignoredResourceForeground': '#999999',
    'gitDecoration.conflictingResourceForeground': '#FF4444',
    'gitDecoration.submoduleResourceForeground': '#CCCCCC',
  }
});

  const activeTheme = document.documentElement.getAttribute('data-theme') || 'orbit-dark';
  const themeMap = {
    // New theme names
    'orbit-dark': 'orbital-cobalt-dark',
    'nebula-light': 'orbital-cobalt-light',
    'midnight-slate': 'orbital-cobalt-slate',
    'high-contrast': 'orbital-cobalt-high-contrast',
    // Legacy aliases (for backward compatibility with persisted state)
    'theme-dark': 'orbital-cobalt-dark',
    'dark': 'orbital-cobalt-dark',
    'theme-light': 'orbital-cobalt-light',
    'light': 'orbital-cobalt-light',
    'theme-hc': 'orbital-cobalt-high-contrast',
    'hc': 'orbital-cobalt-high-contrast',
    'midnight-blue': 'orbital-cobalt-slate',
  };
  const initialMonacoTheme = themeMap[activeTheme] || themeMap['orbit-dark'];
  const s = editorSettings();

  editors.left = monaco.editor.create(containerElement, {
    theme: initialMonacoTheme,
    fontSize: s.fontSize, fontFamily: s.fontFamily, fontLigatures: s.fontLigatures,
    lineHeight: s.lineHeight, letterSpacing: s.letterSpacing,
    lineNumbers: s.lineNumbers || 'on', roundedSelection: true, scrollBeyondLastLine: false, readOnly: false,
    automaticLayout: true,
    minimap: { enabled: !!s.minimap, side: s.minimapSide, scale: Number(s.minimapScale) || 1, showSlider: s.minimapSlider },
    stickyScroll: { enabled: !!s.stickyScroll },
    tabSize: s.tabSize, insertSpaces: s.insertSpaces,
    wordWrap: s.wordWrap, wordWrapColumn: s.wordWrapColumn,
    lineNumbers: s.lineNumbers || 'on',
    renderWhitespace: s.renderWhitespace || 'selection',
    smoothScrolling: s.smoothScrolling !== false,
    bracketPairColorization: { enabled: s.bracketPairColorization !== false },
    guides: { bracketPairs: s.bracketGuides !== false, indentation: true },
    renderLineHighlight: 'all', cursorStyle: s.cursorStyle || 'line',
    cursorBlinking: s.cursorBlinking || 'smooth',
    cursorSmoothCaretAnimation: s.cursorSmoothCaretAnimation !== false ? 'on' : 'off',
    smoothScrolling: s.smoothScrolling !== false,
    renderWhitespace: s.renderWhitespace || 'selection',
    bracketPairColorization: { enabled: s.bracketPairColorization !== false },
    inlineSuggest: { enabled: true, mode: 'always' },
    suggest: { preview: true },
    guides: { bracketPairs: s.bracketGuides !== false, indentation: true },
  });

  editors.left.onDidFocusEditorText(() => { lastFocusedPanel = 'left'; });
  bindEditorBase(editors.left, 'left');
  bindEditorCommands(editors.left);
  registerInlineCompletions();

  // Live file reload / Watch: agent writes to a file open in the active tab
  window.addEventListener('orbital:file-written', async (e) => {
    const writtenPath = e.detail?.path;
    if (writtenPath && e.detail?.oldContent !== undefined && e.detail?.newContent !== undefined) {
      showInlineDiff(e.detail.oldContent, e.detail.newContent);
    }
    if (!writtenPath) return;
    const normalize = (p) => (p ? p.replace(/\\/g, '/').toLowerCase() : '');
    for (const panel of ['left', 'right']) {
      const p = panelState(panel);
      const activeTab = p.tabs.find(t => t.id === p.activeTabId);
      if (activeTab && normalize(activeTab.path) === normalize(writtenPath)) {
        try {
          const fileData = await invoke('read_file', { path: writtenPath });
          const ed = editorFor(panel);
          const currentVal = ed?.getValue();
          if (currentVal === fileData.content) {
            // Content in editor is already identical to saved file (e.g. auto-save or manual save).
            // Do NOT call ed.setValue() because setValue resets Monaco's undo stack, selection,
            // and clears active inline completion ghost text!
            activeTab.content = fileData.content;
            activeTab.originalContent = fileData.content;
            activeTab.isDirty = false;
            tabDirtyMap.set(activeTab.id, false);
            renderTabs(panel);
            continue;
          }
          const pos = ed?.getPosition();
          ed?.setValue(fileData.content);
          if (pos && ed) ed.setPosition(pos);
          activeTab.content = fileData.content;
          activeTab.originalContent = fileData.content;
          activeTab.isDirty = false;
          tabDirtyMap.set(activeTab.id, false);
          renderTabs(panel);
        } catch (err) {
          console.warn('Could not reload file on orbital:file-written:', err);
        }
      }
    }
  });

  // Markdown preview button & shortcut Ctrl+Shift+V
  document.getElementById('btn-toggle-markdown-preview')?.addEventListener('click', () => {
    toggleMarkdownPreview();
  });
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'v') {
      const activeTab = panelState('left').tabs.find(t => t.id === panelState('left').activeTabId);
      if (activeTab && (activeTab.language === 'markdown' || Boolean(activeTab.name && activeTab.name.match(/\.(md|markdown)$/i)))) {
        e.preventDefault();
        toggleMarkdownPreview();
      }
    }
  });

  // Idle-time worker & tokenizer pre-warm so opening the first file has zero cold-start stutter
  const scheduleIdle = typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function'
    ? (fn) => window.requestIdleCallback(fn, { timeout: 1500 })
    : (fn) => setTimeout(fn, 250);
  scheduleIdle(() => {
    try {
      monaco.editor.tokenize('const _warm = 1;', 'javascript');
      monaco.editor.tokenize('const _warm: number = 1;', 'typescript');
      monaco.editor.tokenize('fn _warm() -> usize { 1 }', 'rust');
      monaco.editor.tokenize('def _warm() -> int:\n    return 1', 'python');
      monaco.languages.typescript?.getTypeScriptWorker?.().catch(() => {});
      monaco.languages.typescript?.getJavaScriptWorker?.().catch(() => {});
    } catch (_) {}
  });

  return editors.left;
}

/** Wires the status bar + per-editor model change plumbing. */
function bindEditorBase(ed, panel) {
  let bcTimer = null;
  ed.onDidChangeCursorPosition((e) => {
    if (getActivePanel() !== panel) return;
    const cursorElem = document.getElementById('status-cursor');
    if (cursorElem) cursorElem.textContent = `Ln ${e.position.lineNumber}, Col ${e.position.column}`;
    clearTimeout(bcTimer);
    bcTimer = setTimeout(() => updateBreadcrumbFor(panel), 180);
  });

  ed.onDidChangeCursorSelection((e) => {
    if (getActivePanel() !== panel) return;
    const selElem = document.getElementById('sb-selection');
    if (!selElem) return;
    const sel = e.selection;
    if (sel.isEmpty()) { selElem.textContent = ''; return; }
    const model = ed.getModel();
    const lines = sel.endLineNumber - sel.startLineNumber + 1;
    if (model && lines > 1) {
      selElem.textContent = `${lines} lines selected`;
    } else {
      const chars = model ? model.getValueInRange(sel).length : 0;
      selElem.textContent = `${chars} chars selected`;
    }
  });

  ed.onDidChangeModel(() => {
    if (getActivePanel() === panel) {
      updateLanguageStatus(ed);
      updateIndentStatus();
      updateLineEndingStatus(ed);
      updateBreadcrumbFor(panel);
    }
  });

  // Explicit Tab commit keybinding for inline ghost-text suggestions
  ed.addCommand(monaco.KeyCode.Tab, () => {
    ed.trigger('keyboard', 'editor.action.inlineSuggest.commit', {});
  }, 'inlineSuggestionVisible');
}

// ---------------------------------------------------------------------------
// Part B2/B4/B10 — folding, multi-cursor, and symbol command bindings
// ---------------------------------------------------------------------------

function chord(k1, k2) { return monaco.KeyMod.chord(k1, k2); }

const editorCommandDisposables = new WeakMap();

/** Combos from the keybinding service (custom overrides live). */
function addBound(ed, disposables, bindingId, run) {
  const d = addMonacoBinding(ed, monaco, bindingId, run);
  if (d) disposables.push(d);
}

function bindEditorCommands(ed) {
  let disposables = editorCommandDisposables.get(ed) || [];
  for (const d of disposables) { try { d.dispose(); } catch (e) { /* gone */ } }
  disposables = [];
  editorCommandDisposables.set(ed, disposables);

  const run = (actionId) => () => {
    const a = ed.getAction(actionId);
    if (a) a.run();
  };

  addBound(ed, disposables, 'editor.find', () => triggerFindWidget());
  addBound(ed, disposables, 'editor.inlineQuickEdit', () => openInlineQuickEdit());
  addBound(ed, disposables, 'app.save', () => saveActiveFile());
  addBound(ed, disposables, 'app.openFolder', () => import('../app.js').then((m) => m.handleOpenFolder()));
  addBound(ed, disposables, 'editor.gotoLine', () => triggerGotoLine());
  addBound(ed, disposables, 'editor.gotoDefinition', () => triggerGotoDefinition());
  addBound(ed, disposables, 'editor.selectHighlights', () => triggerSelectHighlights());
  addBound(ed, disposables, 'app.commandPalette', () => import('../components/command-palette.js').then(m => m.openPalette()));
  addBound(ed, disposables, 'app.splitEditor', () => toggleSplitEditor());

  // Folding chords (Ctrl+K prefixes — kept as fixed chord bindings)
  const C = monaco.KeyMod.CtrlCmd, K = monaco.KeyCode;
  const chord = (k1, k2) => monaco.KeyMod.chord(k1, k2);
  const addChord = (c1, c2, actionId) => {
    const d = ed.addCommand(chord(C | c1, C | c2), run(actionId));
    if (d) disposables.push(d);
  };
  addBound(ed, disposables, 'editor.fold', run('editor.action.fold'));
  addBound(ed, disposables, 'editor.unfold', run('editor.action.unfold'));
  addChord(K.KeyK, K.Digit0, 'editor.action.foldAll');
  addChord(K.KeyK, K.KeyJ, 'editor.action.unfoldAll');
  for (let lvl = 1; lvl <= 5; lvl++) {
    addChord(K.KeyK, K.Digit0 + lvl, `editor.action.foldLevel${lvl}`);
  }

  // Multi-cursor bindings (explicit, in addition to Monaco defaults)
  const S = monaco.KeyMod.Shift, A = monaco.KeyMod.Alt;
  const addCmd = (mods, code, actionId) => {
    const d = ed.addCommand(mods | code, run(actionId));
    if (d) disposables.push(d);
  };
  addCmd(S | A, K.ArrowUp, 'editor.action.insertCursorAbove');
  addCmd(S | A, K.ArrowDown, 'editor.action.insertCursorBelow');
  addCmd(C | A, K.ArrowUp, 'editor.action.insertCursorAbove');
  addCmd(C | A, K.ArrowDown, 'editor.action.insertCursorBelow');
  addCmd(A | S, K.KeyI, 'editor.action.insertCursorAtEndOfEachLineSelected');

  addBound(ed, disposables, 'editor.symbolInFile', run('editor.action.quickOutline'));
  addBound(ed, disposables, 'editor.symbolInWorkspace', () => openWorkspaceSymbolSearch());
  addBound(ed, disposables, 'editor.wordWrap', toggleWordWrap);

  // Part J — AI code actions (context menu + keybindings)
  const aiActions = [
    { id: 'orbital.reviewSelection', label: 'Ask AI to Review Selection', keyCtx: 'editor' },
    { id: 'orbital.explainSelection', label: 'Explain This (AI)', keyCtx: 'editor' },
    { id: 'orbital.generateDocstring', label: 'Generate Docstring (AI)', keyCtx: 'editor' },
  ];
  const C2 = monaco.KeyMod.CtrlCmd, S2 = monaco.KeyMod.Shift, A2 = monaco.KeyMod.Alt, K2 = monaco.KeyCode;
  ed.addAction({
    id: 'orbital.inlineQuickEdit',
    label: 'Orbital AI: Inline Quick Edit',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: -1,
    run: (e) => openInlineQuickEdit(e),
  });
  ed.addAction({
    id: 'orbital.reviewSelection',
    label: 'Ask AI to Review Selection',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 0,
    keybindings: [C2 | S2 | K2.KeyR],
    run: (e) => runAIReview(e),
  });
  ed.addAction({
    id: 'orbital.explainSelection',
    label: 'Explain This (AI)',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1,
    keybindings: [C2 | A2 | K2.KeyE],
    run: (e) => runExplainPopup(e),
  });
  ed.addAction({
    id: 'orbital.generateDocstring',
    label: 'Generate Docstring (AI)',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 2,
    run: (e) => runGenerateDocstring(e),
  });
  ed.addAction({
    id: 'orbital.findCallersImpact',
    label: 'Find Callers / Impact Graph (AST)',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 3,
    keybindings: [C2 | S2 | K2.KeyI],
    run: async (e) => {
      const model = e.getModel();
      const pos = e.getPosition();
      let word = '';
      const sel = e.getSelection();
      if (sel && !sel.isEmpty()) {
        word = model.getValueInRange(sel).trim();
      } else if (pos) {
        const wordInfo = model.getWordAtPosition(pos);
        if (wordInfo) word = wordInfo.word;
      }
      const { showCallersImpactModal } = await import('../app.js');
      showCallersImpactModal(word);
    },
  });
  ed.addAction({
    id: 'orbital.openFolder',
    label: 'Open Workspace Folder',
    run: () => {
      import('../app.js').then(m => m.handleOpenFolder());
    },
  });
  ed.addAction({
    id: 'orbital.toggleWordWrap',
    label: 'Toggle Word Wrap',
    run: () => toggleWordWrap(),
  });
  ed.addAction({
    id: 'orbital.formatDocument',
    label: 'Format Document',
    keybindings: [S2 | A2 | K2.KeyF],
    run: () => formatActiveDocument(),
  });
  ed.addAction({
    id: 'orbital.peekDefinition',
    label: 'Peek Definition',
    keybindings: [A2 | K2.F12],
    run: (e) => openOrbitalPeekWidget(e, 'definition'),
  });
  ed.addAction({
    id: 'orbital.peekReferences',
    label: 'Peek References',
    keybindings: [S2 | K2.F12],
    run: (e) => openOrbitalPeekWidget(e, 'references'),
  });
  ed.addAction({
    id: 'orbital.renameSymbolWorkspace',
    label: 'Rename Symbol Across Workspace',
    keybindings: [K2.F2],
    run: (e) => openWorkspaceRenameOverlay(e),
  });
}

export function toggleWordWrap() {
  const s = editorSettings();
  s.wordWrap = s.wordWrap === 'off' ? 'on' : 'off';
  applyEditorSettings();
  const chk = document.getElementById('cfg-editor-wordwrap');
  if (chk) chk.checked = s.wordWrap !== 'off';
  const sel = document.getElementById('cfg-word-wrap');
  if (sel) sel.value = s.wordWrap;
  showToast(`Word Wrap: ${s.wordWrap === 'off' ? 'Off' : 'On'}`, 'info', 1600);
}

/** Re-applies editor keybindings after the user edits them (G4). */
export function rebindEditorCommands() {
  for (const ed of [editors.left, editors.right]) {
    if (ed) bindEditorCommands(ed);
  }
}

// ---------------------------------------------------------------------------
// B1 — AI inline autocomplete (ghost text)
// ---------------------------------------------------------------------------

let inlineCompletionSeq = 0;
let inlineCompletionsRegistered = false;

/**
 * Cleans, aligns, and deduplicates inline completion output relative to the cursor.
 * Guarantees that suggestions finish the current line without repeating code,
 * jumping to unintended lines, or generating duplicate brackets.
 */
function cleanFimCompletion(rawText, lineBefore, lineAfter) {
  if (!rawText) return '';
  let text = rawText;

  // 1. Strip markdown fences and language headers (```javascript ... ```)
  text = text.replace(/^```[a-zA-Z0-9_-]*\r?\n?/, '').replace(/\r?\n?```[\s\S]*$/, '');

  // 2. Strip special FIM tokens if any leaked into the generation
  text = text.replace(/<\|fim_[a-z]+\|>/g, '')
             .replace(/<\|endoftext\|>/g, '')
             .replace(/<\|file_sep\|>/g, '')
             .replace(/<file_sep>/g, '')
             .replace(/<EOT>/g, '')
             .replace(/<CURSOR>/g, '');

  const trimmedBefore = lineBefore.trim();
  const isMidLine = trimmedBefore.length > 0;

  // 3. Lining & Spacing:
  // If the user is actively typing mid-line, the suggestion MUST finish the line first!
  // Strip leading newlines and unwanted leading whitespace that pushes suggestions to the next line.
  if (isMidLine) {
    text = text.replace(/^(\r?\n)+[ \t]*/, '');
  }

  // 4. Overlap & Prefix Deduplication (Fix for duplicate code like "if (age > 18) {})"):
  if (isMidLine) {
    // 4A: Exact prefix match
    if (text.startsWith(trimmedBefore)) {
      text = text.substring(trimmedBefore.length);
    } else {
      // 4B: Whitespace/token normalized match
      const normBefore = trimmedBefore.replace(/\s+/g, '');
      let accum = '';
      let matchEnd = -1;
      for (let i = 0; i < text.length; i++) {
        if (!/\s/.test(text[i])) {
          accum += text[i];
        }
        if (accum === normBefore) {
          matchEnd = i + 1;
          break;
        } else if (!normBefore.startsWith(accum)) {
          break;
        }
      }
      if (matchEnd > 0) {
        text = text.substring(matchEnd);
      }
    }

    // 4C: Suffix overlap of lineBefore with prefix of text
    const maxOverlap = Math.min(trimmedBefore.length, 50);
    for (let len = maxOverlap; len >= 2; len--) {
      const tail = trimmedBefore.substring(trimmedBefore.length - len);
      if (text.startsWith(tail)) {
        text = text.substring(tail.length);
        break;
      }
    }

    // 4D: Word-prefix deduplication (e.g., user typed "func" and model says "function")
    const wordMatch = lineBefore.match(/([a-zA-Z0-9_$]+)$/);
    if (wordMatch) {
      const currentWord = wordMatch[1];
      if (text.startsWith(currentWord)) {
        text = text.substring(currentWord.length);
      }
    }
  }

  // 5. Suffix overlap deduplication (Code that already exists after cursor)
  const trimmedAfter = lineAfter.trim();
  if (trimmedAfter.length > 0) {
    if (text.startsWith(trimmedAfter)) {
      text = text.substring(trimmedAfter.length);
    } else {
      for (let len = Math.min(trimmedAfter.length, 25); len >= 1; len--) {
        const head = trimmedAfter.substring(0, len);
        if (text.endsWith(head)) {
          text = text.substring(0, text.length - len);
          break;
        }
      }
    }
  }

  // 6. Balanced parentheses check:
  // If user typed e.g. "if(age > 18" with unclosed "(" and text starts with " {", add ")"
  if (isMidLine) {
    const openParens = (lineBefore.match(/\(/g) || []).length;
    const closeParens = (lineBefore.match(/\)/g) || []).length;
    if (openParens > closeParens) {
      if (/^\s*\{/.test(text) && !text.includes(')')) {
        text = text.replace(/^\s*\{/, ') {');
      }
    }
  }

  // 6B: Condition header duplication protection (Fix for "if(age > 18 {" -> "if (age > 18) {})")
  // If lineBefore already opened a control statement (if, while, for, switch), strip any re-statement in text
  const condHeaderMatch = lineBefore.match(/^\s*(if|else\s+if|for|while|switch)\s*\(?([^){]*)/i);
  if (condHeaderMatch) {
    const kw = condHeaderMatch[1];
    // Strip any leading re-statement of the keyword and condition
    const reStatementRegex = new RegExp(`^\\s*${kw}\\s*\\([^)]*\\)\\s*\\{?`, 'i');
    if (reStatementRegex.test(text)) {
      text = text.replace(reStatementRegex, '');
    }
  }

  // If lineBefore already ends with '{' or contains open brace, strip any redundant closing parens, braces or wrappers
  if (trimmedBefore.endsWith('{')) {
    text = text.replace(/^(\s*\)|\s*\}\)|\s*\{\}\)|\s*\{)+/, '');
  }

  // Discard empty or malformed bracket artifacts like "{})", "})", ")"
  if (/^(\s*\{\}\)|\s*\}\)|\s*\)|\s*\{\s*\})+$/.test(text.trim())) {
    return '\n  \n}';
  }

  // 7. Limit runaway length: suggestions should finish the current statement / 1-4 lines max
  const lines = text.split('\n');
  if (lines.length > 4) {
    text = lines.slice(0, 3).join('\n');
  }

  return text;
}

/**
 * High-speed semantic antithesis & contextual inversion engine.
 * Solves: If user writes `if (age > 18) { console.log("you can drive a car"); } else { console.log`
 * Instantly completes with: `("you cannot drive a car");`
 * Works across all languages (JS, TS, Python, Rust, Go, Java, C#, C++, etc.)
 */
function getSemanticContextualSuggestion(prefix, suffix, lineContent, language) {
  if (!prefix || !lineContent) return null;
  const lineTrimmed = lineContent.trim();
  if (!lineTrimmed) return null;

  // Check if current context is inside an else / elif / catch / fallback block
  const lines = prefix.split('\n');
  let elseLineIdx = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 25); i--) {
    const l = lines[i].trim();
    if (/\b(else|elif|else\s+if)\b/.test(l)) {
      elseLineIdx = i;
      break;
    }
  }

  if (elseLineIdx === -1) return null;

  // Find the matching preceding `if` block before `else`
  let ifLineIdx = -1;
  for (let i = elseLineIdx; i >= Math.max(0, elseLineIdx - 30); i--) {
    const l = lines[i].trim();
    if (/\b(if|elif)\b/.test(l)) {
      if (i < elseLineIdx || (l.indexOf('if') < l.indexOf('else'))) {
        ifLineIdx = i;
        break;
      }
    }
  }

  if (ifLineIdx === -1) return null;

  // Extract statements inside the `if` block (between ifLineIdx and elseLineIdx + 1)
  const ifBlockLines = lines.slice(ifLineIdx, elseLineIdx + 1);
  const ifBlockText = ifBlockLines.join('\n');

  // Helper to invert semantic meaning (antonyms)
  function invertSemanticPhrase(str) {
    if (!str) return str;
    const trimmed = str.trim();
    if (trimmed === 'true') return 'false';
    if (trimmed === 'false') return 'true';
    if (trimmed === '1') return '0';
    if (trimmed === '0') return '1';

    let inverted = str;
    let replaced = false;

    const antonyms = [
      [/\bcan\b/gi, 'cannot'],
      [/\bcannot\b/gi, 'can'],
      [/\bcan't\b/gi, 'can'],
      [/\bis not\b/gi, 'is'],
      [/\bisn't\b/gi, 'is'],
      [/\bis\b/gi, 'is not'],
      [/\bare not\b/gi, 'are'],
      [/\baren't\b/gi, 'are'],
      [/\bare\b/gi, 'are not'],
      [/\bwill not\b/gi, 'will'],
      [/\bwon't\b/gi, 'will'],
      [/\bwill\b/gi, 'will not'],
      [/\bshould not\b/gi, 'should'],
      [/\bshouldn't\b/gi, 'should'],
      [/\bshould\b/gi, 'should not'],
      [/\bvalid\b/gi, 'invalid'],
      [/\binvalid\b/gi, 'valid'],
      [/\bsuccessful\b/gi, 'unsuccessful'],
      [/\bsuccess\b/gi, 'failed'],
      [/\bfailed\b/gi, 'succeeded'],
      [/\bfailure\b/gi, 'success'],
      [/\ballowed\b/gi, 'not allowed'],
      [/\benabled\b/gi, 'disabled'],
      [/\bdisabled\b/gi, 'enabled'],
      [/\btrue\b/gi, 'false'],
      [/\bfalse\b/gi, 'true'],
      [/\bpassed\b/gi, 'failed'],
      [/\bpass\b/gi, 'fail'],
      [/\bcorrect\b/gi, 'incorrect'],
      [/\bincorrect\b/gi, 'correct'],
      [/\bgranted\b/gi, 'denied'],
      [/\bdenied\b/gi, 'granted'],
      [/\baccepted\b/gi, 'rejected'],
      [/\brejected\b/gi, 'accepted'],
      [/\bavailable\b/gi, 'unavailable'],
      [/\bunavailable\b/gi, 'available'],
      [/\beligible\b/gi, 'not eligible'],
      [/\bauthorized\b/gi, 'unauthorized'],
      [/\bunauthorized\b/gi, 'authorized'],
      [/\bwelcome\b/gi, 'access denied'],
      [/\bactive\b/gi, 'inactive'],
      [/\binactive\b/gi, 'active'],
      [/\bonline\b/gi, 'offline'],
      [/\boffline\b/gi, 'online'],
      [/\bgreater\b/gi, 'less'],
      [/\bless\b/gi, 'greater'],
      [/\babove\b/gi, 'below'],
      [/\bbelow\b/gi, 'above'],
      [/\bpositive\b/gi, 'negative'],
      [/\bnegative\b/gi, 'positive'],
      [/\byes\b/gi, 'no'],
      [/\bno\b/gi, 'yes']
    ];

    for (const [re, repl] of antonyms) {
      if (re.test(inverted)) {
        inverted = inverted.replace(re, repl);
        replaced = true;
        break;
      }
    }

    if (!replaced) {
      if (/^[a-zA-Z]/.test(inverted)) {
        inverted = 'not ' + inverted;
      }
    }

    return inverted;
  }

  // 1. Logging and print function calls: console.log, print, println, fmt.Println, etc.
  const callMatch = lineTrimmed.match(/(console\.(?:log|info|warn|error)|print|println!?|System\.out\.println|fmt\.Print(?:ln|f)?|logger\.(?:info|error|warn))\s*(\(?)(\s*['"`]?)(.*)$/);
  if (callMatch) {
    const callPrefix = callMatch[1];
    const hasOpenParen = !!callMatch[2];
    const quoteChar = callMatch[3].trim();

    // Look for string literal in if block
    const stringLiteralRegex = /(["'`])((?:\\.|[^\\])*?)\1/;
    const found = ifBlockText.match(stringLiteralRegex);
    if (found) {
      const q = quoteChar || found[1] || '"';
      const origText = found[2];
      const inverted = invertSemanticPhrase(origText);
      const isPython = (language || '').toLowerCase().includes('python');
      const semi = isPython ? '' : ';';

      if (!hasOpenParen) {
        return `(${q}${inverted}${q})${semi}`;
      } else if (!quoteChar) {
        return `${q}${inverted}${q})${semi}`;
      } else {
        return `${inverted}${q})${semi}`;
      }
    }
  }

  // 2. Return statements: return true / return "valid" / return 1
  if (lineTrimmed.startsWith('return')) {
    const retMatch = ifBlockText.match(/return\s+([^;\n]+)/);
    if (retMatch) {
      const origVal = retMatch[1].trim();
      const isString = /^["'`]/.test(origVal);
      if (isString) {
        const q = origVal[0];
        const inner = origVal.slice(1, -1);
        const inverted = invertSemanticPhrase(inner);
        return lineTrimmed === 'return' ? ` ${q}${inverted}${q};` : `${q}${inverted}${q};`;
      } else {
        const inverted = invertSemanticPhrase(origVal);
        return lineTrimmed === 'return' ? ` ${inverted};` : `${inverted};`;
      }
    }
  }

  return null;
}

// Universal multi-language syntax predictive completion engine
function getLocalSuggestion(prefix, suffix, lineContent, language) {
  const trimmed = lineContent.trim();
  if (!trimmed) return null;

  // 0. High-speed semantic antithesis (if...else inversion & statement completion)
  const semantic = getSemanticContextualSuggestion(prefix, suffix, lineContent, language);
  if (semantic) return semantic;
  const lang = (language || '').toLowerCase();
  const suf = (suffix || '').trim();

  // 1. Universal bracket & delimiter closers
  if (trimmed.endsWith('{') && !suf.startsWith('}')) return '\n  \n}';
  if (trimmed.endsWith('(') && !suf.startsWith(')')) return ')';
  if (trimmed.endsWith('[') && !suf.startsWith(']')) return ']';
  if (trimmed.endsWith('/*') && !suf.startsWith('*/')) return ' */';

  // 2. Python / Ruby / GDScript indentation idioms
  if (['python', 'ruby', 'gdscript'].includes(lang)) {
    if (trimmed.startsWith('def ') && !trimmed.includes('(')) return '():\n    pass';
    if (trimmed.startsWith('def ') && trimmed.endsWith(':')) return '\n    pass';
    if (trimmed.startsWith('class ') && trimmed.endsWith(':')) return '\n    def __init__(self):\n        pass';
    if (trimmed.startsWith('if ') && !trimmed.endsWith(':')) return ':\n    pass';
    if (trimmed.startsWith('elif ') && !trimmed.endsWith(':')) return ':\n    pass';
    if (trimmed === 'else:') return '\n    pass';
    if (trimmed.startsWith('for ') && !trimmed.includes(' in ')) return 'item in items:\n    pass';
    if (trimmed.startsWith('while ') && !trimmed.endsWith(':')) return ':\n    pass';
    if (trimmed.startsWith('try:')) return '\n    pass\nexcept Exception as e:\n    pass';
    if (trimmed.startsWith('if __name__')) return ' == "__main__":\n    main()';
  }

  // 3. Rust idioms
  if (lang === 'rust') {
    if ((trimmed.startsWith('fn ') || trimmed.startsWith('pub fn ')) && !trimmed.includes('{')) return '() {\n    \n}';
    if (trimmed.startsWith('let mut ') && !trimmed.includes('=')) return ' = ';
    if (trimmed.startsWith('match ') && !trimmed.endsWith('{')) return ' {\n    _ => (),\n}';
    if (trimmed.startsWith('impl ') && !trimmed.endsWith('{')) return ' {\n    \n}';
    if (trimmed.startsWith('struct ') && !trimmed.endsWith('{')) return ' {\n    \n}';
    if (trimmed === 'println!') return '("{}", );';
  }

  // 4. Go idioms
  if (lang === 'go') {
    if (trimmed.startsWith('func ') && !trimmed.includes('{')) return '() {\n\t\n}';
    if (trimmed === 'if err != nil') return ' {\n\treturn err\n}';
    if (trimmed.startsWith('type ') && !trimmed.includes('{')) return ' struct {\n\t\n}';
    if (trimmed.startsWith('fmt.Println')) return '()';
  }

  // 5. Java / C# / Kotlin / C++ / C / Swift / Dart idioms
  if (['java', 'csharp', 'cpp', 'c', 'kotlin', 'swift', 'dart'].includes(lang)) {
    if (trimmed.startsWith('public static void main') && !trimmed.includes('{')) return '(String[] args) {\n    \n}';
    if (trimmed.startsWith('System.out.println')) return '();';
    if (trimmed.startsWith('Console.WriteLine')) return '();';
    if (trimmed.startsWith('std::cout')) return ' <<  << std::endl;';
    if (trimmed.startsWith('class ') && !trimmed.includes('{')) return ' {\n    \n}';
  }

  // 6. JavaScript / TypeScript / JSX / TSX
  if (['javascript', 'typescript', 'javascriptreact', 'typescriptreact'].includes(lang)) {
    if (trimmed.startsWith('function ') && !trimmed.includes('{')) return '() {\n  \n}';
    if (trimmed.startsWith('const ') && trimmed.includes('=') && trimmed.includes('(') && !trimmed.includes('=>')) return ' => {\n  \n};';
    if (trimmed.startsWith('export default function') && !trimmed.includes('{')) return '() {\n  \n}';
    if (trimmed.startsWith('export const ') && !trimmed.includes('=')) return ' = ';
    if (trimmed === 'console.log') return '();';
    if (trimmed === 'console.error') return '();';
    if (trimmed.endsWith('.then(')) return 'res => {\n  \n})';
    if (trimmed.endsWith('.catch(')) return 'err => {\n  \n})';
  }

  // 7. HTML / XML / JSX tag closing
  if (['html', 'xml', 'javascriptreact', 'typescriptreact', 'vue', 'svelte'].includes(lang)) {
    const tagMatch = trimmed.match(/<([a-zA-Z0-9_-]+)(?:\s+[^>]*)?$/);
    if (tagMatch) {
      const tag = tagMatch[1];
      const selfClosing = ['input', 'img', 'br', 'hr', 'meta', 'link'].includes(tag.toLowerCase());
      return selfClosing ? ' />' : `></${tag}>`;
    }
  }

  // 8. CSS / SCSS / Less
  if (['css', 'scss', 'less'].includes(lang)) {
    if (trimmed.endsWith(':') && !trimmed.includes(';')) return ' ;';
    if (!trimmed.includes('{') && !trimmed.includes(';') && /^[.#a-zA-Z]/.test(trimmed)) return ' {\n  \n}';
  }

  // 9. SQL
  if (['sql', 'mysql', 'pgsql'].includes(lang)) {
    if (trimmed.toUpperCase().startsWith('SELECT ') && !trimmed.toUpperCase().includes('FROM')) return '* FROM ';
    if (trimmed.toUpperCase().startsWith('INSERT INTO ') && !trimmed.toUpperCase().includes('VALUES')) return ' VALUES ()';
    if (trimmed.toUpperCase().startsWith('UPDATE ') && !trimmed.toUpperCase().includes('SET')) return ' SET ';
  }

  // 10. Universal C-Family Control Flow: if, for, while, switch, try, catch
  // Works across ALL C-like languages: JS, TS, Java, C#, C, C++, PHP, Go, Rust, Swift, Kotlin, Dart
  if (!['python', 'ruby'].includes(lang)) {
    if (trimmed.startsWith('if (') || trimmed.startsWith('if(')) {
      const openCount = (trimmed.match(/\(/g) || []).length;
      const closeCount = (trimmed.match(/\)/g) || []).length;
      if (openCount > closeCount) {
        return `) {\n  \n}`;
      }
    }
    if (trimmed.startsWith('for (') || trimmed.startsWith('for(')) {
      const openCount = (trimmed.match(/\(/g) || []).length;
      const closeCount = (trimmed.match(/\)/g) || []).length;
      if (openCount > closeCount) {
        return `) {\n  \n}`;
      }
    }
    if (trimmed.startsWith('while (') || trimmed.startsWith('while(')) {
      const openCount = (trimmed.match(/\(/g) || []).length;
      const closeCount = (trimmed.match(/\)/g) || []).length;
      if (openCount > closeCount) {
        return `) {\n  \n}`;
      }
    }
    if (trimmed === 'else' || trimmed === '} else') return ' {\n  \n}';
    if (trimmed.startsWith('else if (') || trimmed.startsWith('} else if (')) return ') {\n  \n}';
    if (trimmed === 'try' || trimmed === '} try') return ' {\n  \n} catch (e) {\n  \n}';
  }

  // 11. Active Token Buffer Discovery:
  const lastWordMatch = lineContent.match(/([a-zA-Z0-9_$]{2,})$/);
  if (lastWordMatch) {
    const prefixWord = lastWordMatch[1];
    const tokens = prefix.match(/\b[a-zA-Z0-9_$]{3,}\b/g) || [];
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i];
      if (t.startsWith(prefixWord) && t !== prefixWord) {
        return t.slice(prefixWord.length);
      }
    }
  }

  return null;
}

// LRU completion cache for ultra-low latency (<20ms) on repeated or backspaced contexts
const inlineCache = new Map();
let activeInlineSuggestion = null;

function registerInlineCompletions() {
  if (inlineCompletionsRegistered) return;
  inlineCompletionsRegistered = true;

  monaco.languages.registerInlineCompletionsProvider('*', {
    async provideInlineCompletions(model, position, context, token) {
      const cfg = state.settings.inlineComplete || {};
      if (cfg.enabled === false) return { items: [] };

      // Grab current line up to cursor
      const lineContent = model.getLineContent(position.lineNumber).substring(0, position.column - 1);
      if (!lineContent.trim() && position.column === 1) {
        activeInlineSuggestion = null;
        return { items: [] };
      }

      // Check if user is typing characters matching the currently visible suggestion prefix.
      // If so, stay visible and slice off the typed prefix without re-querying or debouncing!
      if (activeInlineSuggestion &&
          activeInlineSuggestion.uri === model.uri.toString() &&
          activeInlineSuggestion.lineNumber === position.lineNumber &&
          position.column >= activeInlineSuggestion.column) {
        const currentLine = model.getLineContent(position.lineNumber);
        const typedSinceStart = currentLine.substring(activeInlineSuggestion.column - 1, position.column - 1);
        if (activeInlineSuggestion.fullText.startsWith(typedSinceStart)) {
          const remainingText = activeInlineSuggestion.fullText.substring(typedSinceStart.length);
          if (remainingText) {
            return {
              items: [{
                insertText: remainingText,
                range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
              }]
            };
          } else {
            activeInlineSuggestion = null;
          }
        } else {
          // User typed something divergent - clear and fetch fresh suggestion
          activeInlineSuggestion = null;
        }
      } else {
        activeInlineSuggestion = null;
      }

      // Fast path: Check for zero-latency immediate semantic & syntax completion before debounce
      const offset = model.getOffsetAt(position);
      const full = model.getValue();
      const prefix = full.slice(Math.max(0, offset - 500), offset);
      const suffix = full.slice(offset, Math.min(full.length, offset + 150));
      const language = model.getLanguageId();

      const immediateMatch = getLocalSuggestion(prefix, suffix, lineContent, language);
      if (immediateMatch) {
        activeInlineSuggestion = {
          uri: model.uri.toString(),
          lineNumber: position.lineNumber,
          column: position.column,
          fullText: immediateMatch
        };
        return {
          items: [{
            insertText: immediateMatch,
            range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
          }]
        };
      }

      // Responsive 140ms debounce + AbortController cancellation + version-id snapshot lock
      const mySeq = ++inlineCompletionSeq;
      const startVersionId = model.getVersionId();
      if (window.__oxInlineAbort) {
        try { window.__oxInlineAbort.abort(); } catch (_) {}
      }
      const abortCtrl = new AbortController();
      window.__oxInlineAbort = abortCtrl;
      let isCancelled = false;
      const cancelSub = token?.onCancellationRequested?.(() => {
        isCancelled = true;
        abortCtrl.abort();
      });

      await new Promise(r => setTimeout(r, 140));
      if (isCancelled || abortCtrl.signal.aborted || mySeq !== inlineCompletionSeq || token?.isCancellationRequested || model.getVersionId() !== startVersionId) {
        cancelSub?.dispose?.();
        return { items: [] };
      }

      // Check cache first
      const cacheKey = `${language}:${prefix.slice(-150)}:${suffix.slice(0, 40)}`;
      const cached = inlineCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp < 30000)) {
        cancelSub?.dispose?.();
        activeInlineSuggestion = {
          uri: model.uri.toString(),
          lineNumber: position.lineNumber,
          column: position.column,
          fullText: cached.text
        };
        return {
          items: [{
            insertText: cached.text,
            range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
          }]
        };
      }

      const provider = (state.ai.provider || 'ollama').toLowerCase();
      const isCloudProvider = provider !== 'ollama';
      if (isCloudProvider && !cfg.enableCloudSuggestions) {
        cancelSub?.dispose?.();
        const fallback = getLocalSuggestion(prefix, suffix, lineContent, language);
        if (fallback) {
          return {
            items: [{
              insertText: fallback,
              range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
            }]
          };
        }
        return { items: [] };
      }

      // Dedicated lightweight 1.5B/3B model configuration separated from heavy agent model
      const inlineModel = cfg.model || (state.ai.speculative?.enabled ? state.ai.speculative.draftModel : 'qwen2.5-coder:1.5b');

      // Include nearby LSP diagnostic context if present on the current/adjacent lines
      let lspHint = '';
      try {
        const markers = monaco.editor.getModelMarkers({ resource: model.uri })
          .filter(m => Math.abs(m.startLineNumber - position.lineNumber) <= 2)
          .slice(0, 2);
        if (markers.length > 0) {
          lspHint = markers.map(m => `// LSP [Ln ${m.startLineNumber}]: ${m.message}`).join('\n') + '\n';
        }
      } catch (_) {}

      const indicator = document.getElementById('sb-complete-indicator');
      if (indicator) {
        indicator.style.display = 'inline-flex';
        indicator.style.fontVariantNumeric = 'tabular-nums';
        if (state.ai.inlineCompletions?.enabled === false) {
          indicator.textContent = 'Tab AI: Off';
          return { items: [] };
        }
        indicator.textContent = 'Tab AI: …';
        if (!indicator.dataset.tabAiBound) {
          indicator.dataset.tabAiBound = '1';
          indicator.style.cursor = 'pointer';
          indicator.addEventListener('click', () => {
            if (!state.ai.inlineCompletions) state.ai.inlineCompletions = { enabled: true };
            state.ai.inlineCompletions.enabled = !state.ai.inlineCompletions.enabled;
            indicator.textContent = state.ai.inlineCompletions.enabled ? 'Tab AI: Ready' : 'Tab AI: Off';
          });
        }
      }

      const t0 = performance.now();

      try {
        let text = '';
        const abortPromise = new Promise(resolve => {
          abortCtrl.signal.addEventListener('abort', () => resolve(null), { once: true });
        });
        const aiPromise = invoke('complete_code', {
          provider,
          apiKey: state.ai.keys[provider] || state.ai.apiKey || '',
          model: inlineModel,
          baseUrl: provider === 'ollama' ? (state.ai.endpoint || 'http://localhost:11434') : (state.ai.openaiBaseUrl || null),
          prefix: lspHint ? `${lspHint}${prefix}` : prefix,
          suffix,
          language,
        });

        // Hard timeout at 2.4s to guarantee responsiveness
        const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(null), 2400));
        const res = await Promise.race([aiPromise, timeoutPromise, abortPromise]);
        if (res && res.completion) {
          text = res.completion;
        }

        if (isCancelled || abortCtrl.signal.aborted || mySeq !== inlineCompletionSeq || token?.isCancellationRequested || model.getVersionId() !== startVersionId) {
          return { items: [] };
        }

        // Measure actual latency and keep persistent tabular-nums telemetry in status bar
        const latencyMs = Math.round(performance.now() - t0);
        if (indicator) {
          indicator.textContent = `Tab AI: Ready • ${latencyMs}ms`;
          indicator.title = `Tab AI (${inlineModel}) · ${latencyMs}ms — Click to toggle`;
        }

        const lineBefore = model.getLineContent(position.lineNumber).substring(0, position.column - 1);
        const lineAfter = model.getLineContent(position.lineNumber).substring(position.column - 1);

        // Sanitize, clean, and deduplicate model completion relative to cursor
        if (text) {
          text = cleanFimCompletion(text, lineBefore, lineAfter);
        }

        // If backend was slow or empty, fall back to universal local syntax predictive engine
        if (!text || !text.trim()) {
          text = getLocalSuggestion(prefix, suffix, lineBefore, language) || '';
        }

        if (!text || !text.trim() || text.length > 500) {
          clearNextEditReplaceDecorations();
          return { items: [] };
        }

        // Save in cache (keep max 100 entries)
        if (inlineCache.size > 100) {
          const oldest = inlineCache.keys().next().value;
          inlineCache.delete(oldest);
        }
        inlineCache.set(cacheKey, { text, timestamp: Date.now() });

        activeInlineSuggestion = {
          uri: model.uri.toString(),
          lineNumber: position.lineNumber,
          column: position.column,
          fullText: text
        };

        // Highlight replaced inline suffix characters when multi-line / replacement ghost diff is shown
        updateNextEditReplaceDecorations(model, position, lineAfter, text);

        return {
          items: [
            {
              insertText: text,
              range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
            }
          ]
        };
      } catch (err) {
        const lineBefore = model.getLineContent(position.lineNumber).substring(0, position.column - 1);
        const fallback = getLocalSuggestion(prefix, suffix, lineBefore, language);
        if (fallback) {
          activeInlineSuggestion = {
            uri: model.uri.toString(),
            lineNumber: position.lineNumber,
            column: position.column,
            fullText: fallback
          };
          return {
            items: [{
              insertText: fallback,
              range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
            }]
          };
        }
        return { items: [] };
      } finally {
        cancelSub?.dispose?.();
      }
    },
    freeInlineCompletions() { /* no cached state */ },
  });

  initNextEditJumpEngine();
  initAutoImportResolver();
}

// ---------------------------------------------------------------------------
// Auto-Import & Missing-Symbol Resolver (Workspace Symbols + package.json)
// ---------------------------------------------------------------------------
let activeAutoImportWidget = null;

function clearAutoImportWidget() {
  if (!activeAutoImportWidget) return;
  try { activeAutoImportWidget.editor?.removeContentWidget(activeAutoImportWidget.widget); } catch (_) {}
  activeAutoImportWidget = null;
}

function initAutoImportResolver() {
  if (window.__oxAutoImportBound) return;
  window.__oxAutoImportBound = true;

  let timer = null;
  monaco.editor.onDidChangeMarkers((uris) => {
    clearAutoImportWidget();
    const ed = editors[getActivePanel()];
    const model = ed?.getModel();
    if (!ed || !model) return;
    if (!uris.some(u => u.toString() === model.uri.toString())) return;

    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      const markers = monaco.editor.getModelMarkers({ resource: model.uri })
        .filter(m => m.severity === monaco.MarkerSeverity.Error);
      const undef = markers.find(m =>
        /cannot find name ['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]|['"`]([A-Za-z_][A-Za-z0-9_]*)['"`] is not defined|unresolved import ['"`]?([A-Za-z0-9_@/-]+)/i.test(m.message)
      );
      if (!undef) return;
      const match = undef.message.match(/cannot find name ['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]|['"`]([A-Za-z_][A-Za-z0-9_]*)['"`] is not defined|unresolved import ['"`]?([A-Za-z0-9_@/-]+)/i);
      const symbolName = match?.[1] || match?.[2] || match?.[3];
      if (!symbolName || symbolName.length < 2) return;

      const { invoke } = await import('../services/tauri.js');
      const candidates = [];

      // 1. Check workspace symbols via find_symbol
      try {
        const syms = await invoke('execute_tool', {
          name: 'find_symbol',
          arguments: { symbol: symbolName },
          mode: state.agentMode || 'dev',
        });
        const list = Array.isArray(syms) ? syms : (syms?.matches || []);
        for (const item of list.slice(0, 3)) {
          const fp = item.file || item.path;
          if (!fp) continue;
          const activeRel = getActiveTabPath() || '';
          const normFp = fp.replace(/\\/g, '/');
          if (normFp.toLowerCase() === activeRel.replace(/\\/g, '/').toLowerCase()) continue;
          const importTarget = normFp.startsWith('.') ? normFp : `./${normFp.replace(/^\.\//, '')}`;
          candidates.push({
            label: `Import ${symbolName} from "${importTarget}"`,
            statement: `import { ${symbolName} } from '${importTarget.replace(/\.(js|jsx|ts|tsx)$/, '')}';`,
          });
        }
      } catch (_) {}

      // 2. Check package.json dependencies
      try {
        const pkg = await invoke('read_file', { path: 'package.json' });
        const parsed = JSON.parse(pkg?.content || '{}');
        const deps = { ...(parsed.dependencies || {}), ...(parsed.devDependencies || {}) };
        for (const pkgName of Object.keys(deps)) {
          if (pkgName.toLowerCase() === symbolName.toLowerCase() || pkgName.toLowerCase().includes(symbolName.toLowerCase())) {
            candidates.push({
              label: `Import ${symbolName} from "${pkgName}"`,
              statement: `import ${symbolName} from '${pkgName}';`,
            });
            break;
          }
        }
      } catch (_) {}

      if (candidates.length === 0) return;
      const best = candidates[0];
      const currentText = model.getValue();
      if (currentText.includes(best.statement)) return;

      const domNode = document.createElement('div');
      domNode.className = 'ox-auto-import-pill';
      domNode.innerHTML = `<span class="ox-ai-spark">✨</span><span>${best.label.replace(/</g, '&lt;')}</span><span class="ox-jump-kbd">Apply</span>`;
      domNode.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const updated = `${best.statement}\n${model.getValue()}`;
        applyContentVersionLocked(model, updated);
        clearAutoImportWidget();
      });

      const widget = {
        getId: () => 'ox.autoImportQuickFix',
        getDomNode: () => domNode,
        getPosition: () => ({
          position: { lineNumber: undef.startLineNumber, column: undef.startColumn || 1 },
          preference: [monaco.editor.ContentWidgetPositionPreference.ABOVE],
        }),
      };
      ed.addContentWidget(widget);
      activeAutoImportWidget = { editor: ed, widget };
    }, 350);
  });
}

// ---------------------------------------------------------------------------
// VS Code-Style Inline Peek Definition (Alt+F12) & Peek References (Shift+F12)
// ---------------------------------------------------------------------------
let activePeekZone = null; // { editor, zoneId }

export function closeOrbitalPeekWidget() {
  if (!activePeekZone) return;
  try {
    activePeekZone.editor.changeViewZones((acc) => acc.removeZone(activePeekZone.zoneId));
  } catch (_) {}
  activePeekZone = null;
}

export async function openOrbitalPeekWidget(ed, mode = 'definition') {
  const editor = ed || editors[getActivePanel()];
  const model = editor?.getModel();
  const pos = editor?.getPosition();
  const activePath = getActiveTabPath();
  if (!editor || !model || !pos || !activePath) return;

  closeOrbitalPeekWidget();
  const word = model.getWordAtPosition(pos)?.word || '';
  if (!word) return;

  const { invoke } = await import('../services/tauri.js');
  const results = [];

  // 1. Try Rust LSP first
  try {
    const cmd = mode === 'references' ? 'lsp_references' : 'lsp_goto_definition';
    const lspRes = await invoke(cmd, {
      path: activePath,
      line: pos.lineNumber - 1,
      character: Math.max(0, pos.column - 1),
    });
    const locs = Array.isArray(lspRes) ? lspRes : (lspRes ? [lspRes] : []);
    for (const loc of locs) {
      const targetPath = (loc.uri || loc.path || '').replace(/^file:\/\/\//, '');
      const ln = (loc.range?.start?.line ?? loc.line ?? 0) + 1;
      if (targetPath) results.push({ path: targetPath, line: ln, kind: mode });
    }
  } catch (_) {}

  // 2. Fallback to Rust find_symbol / semantic graph
  if (results.length === 0) {
    try {
      const symRes = await invoke('execute_tool', {
        name: 'find_symbol',
        arguments: { symbol: word },
        mode: state.agentMode || 'dev',
      });
      const matches = Array.isArray(symRes) ? symRes : (symRes?.matches || []);
      for (const m of matches.slice(0, 12)) {
        if (m.file || m.path) {
          results.push({ path: m.file || m.path, line: m.line || 1, kind: 'symbol' });
        }
      }
    } catch (_) {}
  }

  if (results.length === 0 && mode === 'references') {
    try {
      const callers = await invoke('graph_get_callers', { target: word });
      const list = Array.isArray(callers) ? callers : (callers?.callers || []);
      for (const c of list.slice(0, 12)) {
        const fp = c.file_path || c.file || c.path;
        if (fp) {
          results.push({ path: fp, line: c.line || 1, kind: 'caller' });
        }
      }
    } catch (_) {}
  }

  if (results.length === 0) {
    const { showToast } = await import('../services/notifications.js');
    showToast(`No ${mode} found for "${word}"`, 'info', 2000);
    return;
  }

  const domNode = document.createElement('div');
  domNode.className = 'ox-peek-zone';
  domNode.innerHTML = `
    <div class="ox-peek-hdr">
      <span class="ox-peek-title">${mode === 'references' ? 'References' : 'Definition'}: <code>${word.replace(/</g, '&lt;')}</code> (${results.length})</span>
      <div class="ox-peek-hdr-actions">
        <button type="button" class="btn btn-secondary btn-sm ox-peek-open">Open in Tab</button>
        <button type="button" class="btn btn-secondary btn-sm ox-peek-close" title="Close (Esc)">✕</button>
      </div>
    </div>
    <div class="ox-peek-body">
      <pre class="ox-peek-code">Loading preview…</pre>
      <div class="ox-peek-list"></div>
    </div>
  `;

  let selectedItem = results[0];
  const codeEl = domNode.querySelector('.ox-peek-code');
  const listEl = domNode.querySelector('.ox-peek-list');

  const renderPreview = async (item) => {
    selectedItem = item;
    try {
      const fd = await invoke('read_file', { path: item.path });
      const lines = String(fd?.content || '').split('\n');
      const start = Math.max(0, (item.line || 1) - 5);
      const end = Math.min(lines.length, (item.line || 1) + 12);
      const sliceHtml = lines.slice(start, end).map((txt, idx) => {
        const ln = start + idx + 1;
        const isHit = ln === item.line;
        const safe = txt.replace(/&/g, '&amp;').replace(/</g, '&lt;');
        return `<div class="ox-peek-line ${isHit ? 'is-hit' : ''}"><span class="ox-peek-ln">${ln}</span><span>${safe}</span></div>`;
      }).join('');
      if (codeEl) codeEl.innerHTML = sliceHtml;
    } catch (_) {
      if (codeEl) codeEl.textContent = `Could not preview ${item.path}`;
    }
  };

  for (const r of results) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ox-peek-item';
    const shortName = r.path.split(/[\\/]/).pop();
    row.textContent = `${shortName}:${r.line}`;
    row.title = `${r.path}:${r.line}`;
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      listEl.querySelectorAll('.ox-peek-item').forEach(x => x.classList.remove('active'));
      row.classList.add('active');
      renderPreview(r);
    });
    row.addEventListener('dblclick', async (ev) => {
      ev.stopPropagation();
      closeOrbitalPeekWidget();
      const fd = await invoke('read_file', { path: r.path });
      openFileInTab(fd);
      revealLineInEditor(r.path, r.line);
    });
    listEl.appendChild(row);
  }
  listEl.firstElementChild?.classList.add('active');
  renderPreview(results[0]);

  domNode.querySelector('.ox-peek-open')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const target = selectedItem;
    closeOrbitalPeekWidget();
    const fd = await invoke('read_file', { path: target.path });
    openFileInTab(fd);
    revealLineInEditor(target.path, target.line);
  });
  domNode.querySelector('.ox-peek-close')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeOrbitalPeekWidget();
    editor.focus();
  });

  editor.changeViewZones((acc) => {
    const zoneId = acc.addZone({
      afterLineNumber: pos.lineNumber,
      heightInPx: 230,
      domNode,
      suppressMouseDown: false,
    });
    activePeekZone = { editor, zoneId };
  });
}

// ---------------------------------------------------------------------------
// Next-Edit Engine: Multi-Line Replacement Decorations & Tab-to-Jump Predictor
// ---------------------------------------------------------------------------
let nextEditReplaceDecos = [];
let activeNextEditJump = null; // { uri, targetLine, previewLabel, replacementText, decorations, widget }
let nextEditJumpSeq = 0;

function clearNextEditReplaceDecorations() {
  const ed = editors[getActivePanel()];
  if (ed && nextEditReplaceDecos.length) {
    try { nextEditReplaceDecos = ed.deltaDecorations(nextEditReplaceDecos, []); } catch (_) {}
  }
}

function updateNextEditReplaceDecorations(model, position, lineAfter, completionText) {
  clearNextEditReplaceDecorations();
  const ed = editors[getActivePanel()];
  if (!ed || !lineAfter || !lineAfter.trim()) return;
  // Only show replacement highlight when completion spans multiple lines or replaces trailing tokens
  if (!completionText.includes('\n') && completionText.length < 12) return;
  const maxCol = model.getLineMaxColumn(position.lineNumber);
  if (maxCol <= position.column) return;
  nextEditReplaceDecos = ed.deltaDecorations([], [{
    range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, maxCol),
    options: {
      inlineClassName: 'ox-next-edit-replace',
    },
  }]);
}

function clearNextEditJumpPrediction() {
  if (!activeNextEditJump) return;
  const { editor, decorations, widget, abortCtrl } = activeNextEditJump;
  if (abortCtrl) {
    try { abortCtrl.abort(); } catch (_) {}
  }
  if (editor && decorations?.length) {
    try { editor.deltaDecorations(decorations, []); } catch (_) {}
  }
  if (editor && widget) {
    try { editor.removeContentWidget(widget); } catch (_) {}
  }
  activeNextEditJump = null;
}

function showNextEditJumpPrediction(editor, model, { targetLine, previewLabel, replacementText }) {
  clearNextEditJumpPrediction();
  const lineCount = model.getLineCount();
  if (!targetLine || targetLine < 1 || targetLine > lineCount) return;

  const decorations = editor.deltaDecorations([], [{
    range: new monaco.Range(targetLine, 1, targetLine, 1),
    options: {
      isWholeLine: true,
      className: 'ox-jump-target-line',
      linesDecorationsClassName: 'ox-jump-target-gutter',
    },
  }]);

  const pos = editor.getPosition() || { lineNumber: 1, column: 1 };
  const domNode = document.createElement('div');
  domNode.className = 'ox-next-edit-jump-pill';
  const safeLabel = String(previewLabel || `Update line ${targetLine}`).slice(0, 64);
  domNode.innerHTML = `<span class="ox-jump-kbd">Tab ⇥</span><span>Jump to line ${targetLine}: ${safeLabel.replace(/</g, '&lt;')}</span>`;
  domNode.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    executeNextEditJump();
  });

  const widget = {
    getId: () => 'ox.nextEditJumpPill',
    getDomNode: () => domNode,
    getPosition: () => ({
      position: { lineNumber: pos.lineNumber, column: model.getLineMaxColumn(pos.lineNumber) },
      preference: [monaco.editor.ContentWidgetPositionPreference.ABOVE, monaco.editor.ContentWidgetPositionPreference.BELOW],
    }),
  };

  editor.addContentWidget(widget);
  activeNextEditJump = {
    uri: model.uri.toString(),
    editor,
    targetLine,
    previewLabel: safeLabel,
    replacementText: replacementText || '',
    decorations,
    widget,
  };
}

function executeNextEditJump() {
  const jump = activeNextEditJump;
  if (!jump?.editor) return false;
  const { editor, targetLine, replacementText } = jump;
  const model = editor.getModel();
  if (!model || targetLine > model.getLineCount()) {
    clearNextEditJumpPrediction();
    return false;
  }

  const maxCol = model.getLineMaxColumn(targetLine);
  clearNextEditJumpPrediction();
  editor.revealLineInCenter(targetLine);
  editor.setPosition({ lineNumber: targetLine, column: maxCol });
  editor.focus();

  if (replacementText && replacementText.trim()) {
    activeInlineSuggestion = {
      uri: model.uri.toString(),
      lineNumber: targetLine,
      column: maxCol,
      fullText: replacementText,
    };
    const cacheKey = `${model.getLanguageId()}:${model.getValueInRange(new monaco.Range(Math.max(1, targetLine - 5), 1, targetLine, maxCol)).slice(-150)}:`;
    inlineCache.set(cacheKey, { text: replacementText, timestamp: Date.now() });
    try { editor.trigger('ox-next-edit', 'editor.action.inlineSuggest.trigger', {}); } catch (_) {}
  }
  return true;
}

function initNextEditJumpEngine() {
  if (window.__oxNextEditJumpBound) return;
  window.__oxNextEditJumpBound = true;

  let debounceTimer = null;
  let activeAbort = null;

  const scheduleJumpCheck = (ed, oldLineHint = '') => {
    const cfg = state.settings?.inlineComplete || {};
    if (cfg.enabled === false || state.ai?.inlineCompletions?.enabled === false) return;
    const model = ed?.getModel();
    const pos = ed?.getPosition();
    if (!model || !pos) return;

    if (debounceTimer) clearTimeout(debounceTimer);
    if (activeAbort) {
      try { activeAbort.abort(); } catch (_) {}
    }

    const seq = ++nextEditJumpSeq;
    const versionId = model.getVersionId();
    const abortCtrl = new AbortController();
    activeAbort = abortCtrl;

    debounceTimer = setTimeout(async () => {
      if (abortCtrl.signal.aborted || seq !== nextEditJumpSeq || model.getVersionId() !== versionId) return;
      const currentLine = pos.lineNumber;
      const newLineText = model.getLineContent(currentLine);
      // Only predict ripple jumps when editing meaningful code (definitions, calls, imports, signatures)
      if (!/[A-Za-z_][A-Za-z0-9_]*\s*[\(=:]|import\s|export\s|function\s|const\s|let\s/.test(newLineText)) return;

      const startLn = Math.max(1, currentLine - 40);
      const endLn = Math.min(model.getLineCount(), currentLine + 40);
      const numberedSlice = [];
      for (let ln = startLn; ln <= endLn; ln++) {
        numberedSlice.push(`${ln}: ${model.getLineContent(ln)}`);
      }
      let markersText = '';
      try {
        const markers = monaco.editor.getModelMarkers({ resource: model.uri }).slice(0, 4);
        if (markers.length) {
          markersText = '\nDiagnostics:\n' + markers.map(m => `Line ${m.startLineNumber}: ${m.message}`).join('\n');
        }
      } catch (_) {}

      const provider = (state.ai.provider || 'ollama').toLowerCase();
      if (provider !== 'ollama' && !cfg.enableCloudSuggestions) return;
      const inlineModel = cfg.model || (state.ai.speculative?.enabled ? state.ai.speculative.draftModel : 'qwen2.5-coder:1.5b');

      const promptPrefix = `// Next-Edit Ripple Predictor. Recent edit at line ${currentLine}: "${oldLineHint}" -> "${newLineText}"${markersText}\n${numberedSlice.join('\n')}\n// Return ONLY JSON {"targetLine":N,"previewLabel":"...","replacementText":"..."} or NO_NEXT_EDIT:\n`;
      try {
        const res = await invoke('complete_code', {
          provider,
          apiKey: state.ai.keys[provider] || state.ai.apiKey || '',
          model: inlineModel,
          baseUrl: provider === 'ollama' ? (state.ai.endpoint || 'http://localhost:11434') : (state.ai.openaiBaseUrl || null),
          prefix: promptPrefix,
          suffix: '',
          language: model.getLanguageId(),
        });
        if (abortCtrl.signal.aborted || seq !== nextEditJumpSeq || model.getVersionId() !== versionId) return;
        const raw = String(res?.completion || '').trim();
        if (!raw || raw.includes('NO_NEXT_EDIT')) return;
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (!jsonMatch) return;
        const parsed = JSON.parse(jsonMatch[0]);
        const targetLine = parseInt(parsed.targetLine, 10);
        if (!isNaN(targetLine) && Math.abs(targetLine - currentLine) >= 2 && targetLine >= 1 && targetLine <= model.getLineCount()) {
          showNextEditJumpPrediction(ed, model, {
            targetLine,
            previewLabel: parsed.previewLabel || `Update line ${targetLine}`,
            replacementText: parsed.replacementText || '',
          });
        }
      } catch (_) {}
    }, 150);
  };

  window.addEventListener('keydown', (e) => {
    const ed = editors[getActivePanel()];
    if (!ed?.hasTextFocus()) return;
    if (e.key === 'Escape') {
      clearNextEditReplaceDecorations();
      clearNextEditJumpPrediction();
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && activeNextEditJump && !activeInlineSuggestion) {
      e.preventDefault();
      e.stopPropagation();
      executeNextEditJump();
      return;
    }
    if (e.ctrlKey && e.key === 'ArrowRight' && activeInlineSuggestion) {
      try { ed.trigger('ox-next-edit', 'editor.action.inlineSuggest.acceptNextWord', {}); } catch (_) {}
    }
  }, true);

  // Hook into active editors for ripple-edit prediction
  for (const pnl of ['left', 'right']) {
    const ed = editors[pnl];
    if (!ed) continue;
    ed.onDidChangeModelContent((ev) => {
      clearNextEditReplaceDecorations();
      if (activeNextEditJump) clearNextEditJumpPrediction();
      if (ev.isFlush) return;
      const firstChange = ev.changes?.[0]?.text || '';
      scheduleJumpCheck(ed, firstChange.slice(0, 80));
    });
  }
}

// ---------------------------------------------------------------------------
// Part A — tabs (render, drag & drop, pin, preview, context menu)
// ---------------------------------------------------------------------------

let dragState = null; // { panel, tabId }

function tabOrderComparator(a, b) {
  if (a.isPinned && !b.isPinned) return -1;
  if (!a.isPinned && b.isPinned) return 1;
  return 0; // stable sort keeps manual order within groups
}

export function renderTabs(panel = 'left') {
  const dom = panelDom(panel);
  if (!dom.tabsBar) return;
  const p = panelState(panel);

  dom.tabsBar.innerHTML = '';

  const sorted = [...p.tabs].sort(tabOrderComparator);
  // Sorting a copy visually while the source array keeps chronological order
  // breaks drag-reorder math — instead apply the sort to the real array.
  p.tabs.sort(tabOrderComparator);

  if (p.tabs.length === 0) {
    const hint = document.createElement('span');
    hint.style.cssText = 'font-size: 11px; color: var(--text-muted); padding: 0 10px; align-self: center;';
    hint.textContent = panel === 'right' ? 'Right pane — open a file here via the file tree or tab context menu' : '';
    if (panel === 'right') dom.tabsBar.appendChild(hint);
    updateEmptyState(panel);
    return;
  }

  for (const tab of p.tabs) {
    const isDirty = tabDirtyMap.has(tab.id) ? tabDirtyMap.get(tab.id) : (tab.isDirty || false);
    const isActive = tab.id === p.activeTabId;
    const tabEl = document.createElement('div');
    tabEl.className = `tab${isActive ? ' active' : ''}${tab.isPreview ? ' preview-tab' : ''}${tab.isPinned ? ' pinned-tab' : ''}`;
    tabEl.title = tab.path;
    tabEl.dataset.tabId = tab.id;
    tabEl.dataset.panel = panel;
    tabEl.draggable = true;

    tabEl.innerHTML = `
      ${tab.isPinned ? '<span class="tab-pin-indicator" title="Pinned">📌</span>' : (isDirty ? '<span class="tab-dirty-dot" title="Unsaved changes">●</span>' : '')}
      <span class="tab-title${tab.isPreview ? ' preview-title' : ''}">${escapeAttr(tab.name)}</span>
      <span class="tab-pin-btn" title="${tab.isPinned ? 'Unpin tab' : 'Pin tab'}">${tab.isPinned ? '⊗' : '📌'}</span>
      ${tab.isPinned ? '' : '<span class="tab-close" title="Close (Ctrl+W)">✕</span>'}
    `;

    tabEl.addEventListener('click', (e) => {
      if (e.target.classList.contains('tab-close')) {
        e.stopPropagation();
        closeTab(tab.id, panel);
      } else if (e.target.classList.contains('tab-pin-btn')) {
        e.stopPropagation();
        tab.isPinned = !tab.isPinned;
        persistTabSession();
        renderTabs(panel);
      } else {
        // Editing or focusing a preview tab does NOT make it permanent in VS Code;
        // double-click does. Single click just activates.
        switchToTab(tab.id, panel);
      }
    });

    tabEl.addEventListener('dblclick', (e) => {
      if (e.target.classList.contains('tab-close') || e.target.classList.contains('tab-pin-btn')) return;
      if (tab.isPreview) {
        tab.isPreview = false;
        renderTabs(panel);
      }
    });

    // A2: unified context menu
    tabEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      import('../services/context-menu.js').then(c => c.handleTabContextMenu(tabEl, e.clientX, e.clientY));
    });

    // A1: drag & drop reordering
    tabEl.addEventListener('dragstart', (e) => {
      dragState = { panel, tabId: tab.id };
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', tab.id); } catch (err) { /* IE quirk */ }
      tabEl.classList.add('dragging');
    });
    tabEl.addEventListener('dragend', () => {
      tabEl.classList.remove('dragging');
      dom.tabsBar.querySelectorAll('.tab').forEach(t => t.classList.remove('drop-before', 'drop-after'));
      dragState = null;
    });
    tabEl.addEventListener('dragover', (e) => {
      if (!dragState || dragState.panel !== panel) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = tabEl.getBoundingClientRect();
      const before = e.clientX < rect.left + rect.width / 2;
      dom.tabsBar.querySelectorAll('.tab').forEach(t => t.classList.remove('drop-before', 'drop-after'));
      tabEl.classList.add(before ? 'drop-before' : 'drop-after');
    });
    tabEl.addEventListener('drop', (e) => {
      if (!dragState || dragState.panel !== panel) return;
      e.preventDefault();
      const rect = tabEl.getBoundingClientRect();
      const before = e.clientX < rect.left + rect.width / 2;
      moveTabWithinPanel(panel, dragState.tabId, tab, before);
    });

    dom.tabsBar.appendChild(tabEl);
  }

  // Preserve editor tabs action buttons (Markdown Preview, etc.) in the left tabs bar
  if (panel === 'left') {
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'editor-tabs-actions';
    actionsWrap.style.cssText = 'margin-left: auto; display: flex; align-items: center; gap: 4px; padding-right: 8px; flex-shrink: 0;';

    const mdBtn = document.createElement('button');
    mdBtn.className = 'icon-btn' + (isMarkdownPreviewActive ? ' active' : '');
    mdBtn.id = 'btn-toggle-markdown-preview';
    mdBtn.title = isMarkdownPreviewActive ? 'Switch to Source Code (Ctrl+Shift+V)' : 'Open Markdown Preview (Ctrl+Shift+V)';
    const activeTab = p.tabs.find(t => t.id === p.activeTabId);
    const isMd = activeTab && (activeTab.language === 'markdown' || Boolean(activeTab.name && activeTab.name.match(/\.(md|markdown)$/i)));
    mdBtn.style.display = isMd ? 'inline-flex' : 'none';
    mdBtn.innerHTML = isMarkdownPreviewActive
      ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`
      : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
    mdBtn.addEventListener('click', () => toggleMarkdownPreview());
    actionsWrap.appendChild(mdBtn);

    const splitBtn = document.createElement('button');
    splitBtn.className = 'icon-btn tabbar-split-btn';
    splitBtn.title = state.editor.splitMode ? 'Close split editor (Ctrl+\\)' : 'Split editor right (Ctrl+\\)';
    splitBtn.innerHTML = state.editor.splitMode
      ? `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h12v12H2V2zm1 1v10h10V3H3z"/></svg>`
      : `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M14 2H2C1.45 2 1 2.45 1 3V13C1 13.55 1.45 14 2 14H14C14.55 14 15 13.55 15 13V3C15 2.45 14.55 2 14 2ZM7.5 13H2V3H7.5V13ZM14 13H8.5V3H14V13Z"/></svg>`;
    splitBtn.addEventListener('click', () => toggleSplitEditor());
    actionsWrap.appendChild(splitBtn);

    dom.tabsBar.appendChild(actionsWrap);
  }

  updateEmptyState(panel);
}

function moveTabWithinPanel(panel, draggedId, targetTab, beforeTarget) {
  const p = panelState(panel);
  const from = p.tabs.findIndex(t => t.id === draggedId);
  if (from === -1) return;
  const [moved] = p.tabs.splice(from, 1);
  let to = p.tabs.findIndex(t => t.id === targetTab.id);
  if (!beforeTarget) to += 1;
  p.tabs.splice(to, 0, moved);
  renderTabs(panel);
  persistTabSession();
}

function updateEmptyState(panel) {
  const dom = panelDom(panel);
  const p = panelState(panel);
  const isEmpty = p.tabs.length === 0;
  if (dom.emptyState) dom.emptyState.style.display = isEmpty ? 'flex' : 'none';
  if (dom.container) dom.container.style.display = isEmpty ? 'none' : 'block';
  if (panel === 'left') {
    const langElem = document.getElementById('status-language');
    const active = p.tabs.find(t => t.id === p.activeTabId);
    if (langElem) langElem.textContent = active ? (active.language || 'plaintext').toUpperCase() : 'PLAIN TEXT';
  }
}

// ---------------------------------------------------------------------------
// Open / switch / close
// ---------------------------------------------------------------------------

/**
 * Version-locked Monaco buffer update using pushEditOperations so cursor/undo
 * history is preserved rather than wiped by raw model.setValue().
 */
function applyContentVersionLocked(model, newContent) {
  if (!model || typeof newContent !== 'string') return false;
  if (model.getValue() === newContent) return true;
  const expectedVersionId = model.getVersionId();
  if (model.getVersionId() !== expectedVersionId) return false;
  model.pushEditOperations(
    [],
    [{ range: model.getFullModelRange(), text: newContent }],
    () => null
  );
  return true;
}

export function openFileInTab(fileData, opts = {}) {
  const { path, relative_path, content } = fileData;
  const panel = opts.panel || getActivePanel();
  const p = panelState(panel);
  const dom = panelDom(panel);
  const filename = path.split(/[/\\]/).pop();
  const lang = detectLanguage(filename);

  // Preview mode (A5): at most one preview tab per panel; new previews replace it
  if (opts.preview) {
    const existingPreview = p.tabs.find(t => t.isPreview);
    if (existingPreview && existingPreview.path !== path) {
      closeTabInternal(existingPreview.id, panel, { keepActive: true });
    }
  }

  let tab = p.tabs.find(t => t.path === path);
  if (!tab) {
    tab = {
      id: 'tab_' + Math.random().toString(36).substring(2, 9),
      path,
      relativePath: relative_path || filename,
      name: filename,
      content,
      originalContent: content,
      isDirty: false,
      isPinned: false,
      isPreview: !!opts.preview,
      language: lang,
    };
    p.tabs.push(tab);
    tabDirtyMap.set(tab.id, false);
  } else {
    if (!opts.preview) tab.isPreview = false;
    // Refresh stale content when re-opening (version-locked)
    if (tab.content !== content) {
      tab.content = content;
      tab.originalContent = content;
      const model = editorModels.get(path);
      if (model) applyContentVersionLocked(model, content);
      tab.isDirty = false;
      tabDirtyMap.set(tab.id, false);
    }
  }

  if (!opts.silent || p.activeTabId === null) {
    p.activeTabId = tab.id;
  }

  // Get or create the (shared) Monaco model
  let model = editorModels.get(path);
  if (!model) {
    const uri = monaco.Uri.file(path);
    model = monaco.editor.getModel(uri) || monaco.editor.createModel(content, lang, uri);
    editorModels.set(path, model);
    import('../components/lsp.js').then(m => m.notifyLspDidOpen(path, content)).catch(() => {});

    const s = editorSettings();
    model.updateOptions({ tabSize: s.tabSize, insertSpaces: s.insertSpaces });
    if (s.detectIndent) detectModelIndent(model);

    model.onDidChangeContent(() => {
      const currentVal = model.getValue();
      import('../components/lsp.js').then(m => m.notifyLspDidChange(path, currentVal)).catch(() => {});
      for (const pnl of ['left', 'right']) {
        const pp = panelState(pnl);
        const currentTab = pp.tabs.find(t => t.path === path);
        if (!currentTab) continue;
        const isDirty = currentVal !== currentTab.originalContent;
        tabDirtyMap.set(currentTab.id, isDirty);
        if (currentTab.isDirty !== isDirty) {
          currentTab.isDirty = isDirty;
          renderTabs(pnl);
        }
        currentTab.content = currentVal;
        // First edit makes a preview tab permanent (A5)
        if (currentTab.isPreview && isDirty) {
          currentTab.isPreview = false;
          renderTabs(pnl);
        }
        if (state.settings?.autoSave && isDirty) {
          scheduleAutoSave(pnl, currentTab);
        }
        if (pnl === 'left' && isMarkdownPreviewActive && pp.activeTabId === currentTab.id) {
          renderMarkdownPreview();
        }
      }
    });
  }

  const ed = editorFor(panel);
  if (ed) {
    ed.setModel(model);
    // N1: large file handling — degrade heavy features, show a banner
    const sizeBytes = new Blob([content]).size;
    const isLarge = sizeBytes > 500 * 1024;
    const isHuge = sizeBytes > 1024 * 1024;
    ed.updateOptions({
      minimap: { enabled: !isHuge && !!editorSettings().minimap },
      quickSuggestions: !isLarge,
      suggestOnTriggerCharacters: !isLarge,
      occurrencesHighlight: isLarge ? 'off' : 'singleFile',
      renderLineHighlight: isLarge ? 'none' : 'all',
    });
    showLargeFileBanner(panel, isLarge, isHuge, sizeBytes);
    ed.layout();
    if (!opts.silent) ed.focus();

    // Place caret at cursor_offset if provided (e.g. from file boilerplate template {{cursor}})
    const targetOffset = opts.cursorOffset !== undefined ? opts.cursorOffset : fileData.cursor_offset;
    if (typeof targetOffset === 'number' && model) {
      const pos = model.getPositionAt(targetOffset);
      ed.setPosition(pos);
      ed.revealPositionInCenter(pos);
    }
  }

  if (dom.emptyState) dom.emptyState.style.display = 'none';
  if (panel === 'left') {
    const langElem = document.getElementById('status-language');
    if (langElem) langElem.textContent = lang.toUpperCase();
    updateLineEndingForContent(content);
  }

  updateBreadcrumbFor(panel);
  renderTabs(panel);
  if (!opts.silent) scheduleTabPersist();
  notify('activeTab', tab);
  window.dispatchEvent(new CustomEvent('orbital:tab-changed', { detail: { path: tab.path, panel } }));
  return tab;
}

let autoSaveTimers = new Map();
function scheduleAutoSave(panel, tab) {
  clearTimeout(autoSaveTimers.get(tab.id));
  const delay = typeof state.settings?.autoSaveDelay === 'number' ? state.settings.autoSaveDelay : 1000;
  autoSaveTimers.set(tab.id, setTimeout(() => {
    autoSaveTimers.delete(tab.id);
    saveTab(tab, panel);
  }, delay));
}

// ---------------------------------------------------------------------------
// N1: large file banner  |  N6: clickable breadcrumbs
// ---------------------------------------------------------------------------

function showLargeFileBanner(panel, isLarge, isHuge, sizeBytes) {
  const dom = panelDom(panel);
  const existing = document.getElementById('large-file-banner');
  if (!isLarge) { existing?.remove(); return; }
  if (existing) { updateBannerText(existing, isHuge, sizeBytes); return; }
  const banner = document.createElement('div');
  banner.id = 'large-file-banner';
  banner.style.cssText = 'display: flex; align-items: center; gap: 8px; padding: 4px 12px; font-size: 11px; color: var(--accent-orange); background: color-mix(in srgb, var(--accent-orange) 12%, transparent); border-bottom: 1px solid var(--border-subtle); flex-shrink: 0;';
  updateBannerText(banner, isHuge, sizeBytes);
  const bc = dom.breadcrumb;
  if (bc && bc.parentElement) bc.parentElement.insertBefore(banner, bc.nextSibling);
}

function updateBannerText(banner, isHuge, sizeBytes) {
  const kb = Math.round(sizeBytes / 1024);
  banner.textContent = isHuge
    ? `⚠ Large file (${kb} KB): IntelliSense, minimap, and some highlighting disabled for performance`
    : `⚠ Large file (${kb} KB): IntelliSense disabled for performance`;
}

// ---------------------------------------------------------------------------
// FIX 10b: inline diff decorations — green/red line highlights in the editor
// after the agent patches a file (fades after 12 seconds)
// ---------------------------------------------------------------------------

let diffDecorations = [];
let diffFadeTimer = null;

export function showInlineDiff(oldContent, newContent) {
  const ed = editors[getActivePanel()];
  const model = ed?.getModel();
  if (!ed || !model) return;

  // Compute line-level diff using simple LCS approximation
  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');
  const decorations = [];

  // Find changed ranges: walk both arrays, mark lines that differ
  const maxLen = Math.max(oldLines.length, newLines.length);
  let currentRange = null;

  const pushRange = () => {
    if (currentRange) {
      decorations.push({
        range: new monaco.Range(currentRange.start, 1, currentRange.end, 1),
        options: {
          isWholeLine: true,
          className: currentRange.type === 'add' ? 'inline-diff-add' : 'inline-diff-del',
          overviewRuler: {
            color: currentRange.type === 'add' ? '#30d158' : '#ff453a',
            position: monaco.editor.OverviewRulerPosition.Right,
          },
        },
      });
      currentRange = null;
    }
  };

  // Simple approach: mark all lines that differ between old and new
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);

  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i];
    if (!oldSet.has(line)) {
      // This line is new or changed
      if (!currentRange || currentRange.type !== 'add' || currentRange.end !== i) {
        pushRange();
        currentRange = { start: i + 1, end: i + 1, type: 'add' };
      } else {
        currentRange.end = i + 1;
      }
    } else {
      pushRange();
    }
  }
  pushRange();

  // Apply with a fade-out timer
  diffDecorations = ed.deltaDecorations(diffDecorations, decorations);
  clearTimeout(diffFadeTimer);
  diffFadeTimer = setTimeout(() => {
    const activeEd = editors[getActivePanel()];
    if (activeEd) {
      diffDecorations = activeEd.deltaDecorations(diffDecorations, []);
    }
  }, 12000);

  // Scroll to the first change
  if (decorations.length > 0) {
    const first = decorations[0].range.startLineNumber;
    ed.revealLineInCenter(first);
  }
}

function extractDocumentSymbols(model) {
  if (!model) return [];
  const lineCount = Math.min(model.getLineCount(), 4000);
  const symbols = [];
  const patterns = [
    { kind: 'fn', re: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'fn', re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/ },
    { kind: 'fn', re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/ },
    { kind: 'cls', re: /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'cls', re: /^\s*(?:pub\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_][\w]*)/ },
    { kind: 'var', re: /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/ },
    { kind: 'h', re: /^(#{1,4})\s+(.+)$/ },
  ];
  for (let ln = 1; ln <= lineCount; ln++) {
    const text = model.getLineContent(ln);
    for (const p of patterns) {
      const m = text.match(p.re);
      if (m) {
        const name = p.kind === 'h' ? `${m[1]} ${m[2].trim()}` : m[1];
        symbols.push({ kind: p.kind, name, line: ln });
        break;
      }
    }
  }
  return symbols;
}

function dismissBreadcrumbDropdown() {
  document.getElementById('orbital-breadcrumb-dropdown')?.remove();
}

function showBreadcrumbDropdown(anchorEl, items, onSelect) {
  dismissBreadcrumbDropdown();
  if (!items || items.length === 0) return;
  const menu = document.createElement('div');
  menu.id = 'orbital-breadcrumb-dropdown';
  menu.className = 'orbital-breadcrumb-dropdown';
  const rect = anchorEl.getBoundingClientRect();
  menu.style.left = `${Math.min(rect.left, window.innerWidth - 240)}px`;
  menu.style.top = `${rect.bottom + 4}px`;

  items.forEach(item => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `breadcrumb-dropdown-item${item.active ? ' active' : ''}`;
    row.innerHTML = `<span class="bc-dd-icon">${item.icon || ''}</span><span class="bc-dd-label">${escapeHtml(item.label)}</span>${item.meta ? `<span class="bc-dd-meta">${escapeHtml(item.meta)}</span>` : ''}`;
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      dismissBreadcrumbDropdown();
      onSelect(item);
    });
    menu.appendChild(row);
  });

  document.body.appendChild(menu);
  const onOutside = (ev) => {
    if (!menu.contains(ev.target) && ev.target !== anchorEl) {
      dismissBreadcrumbDropdown();
      window.removeEventListener('mousedown', onOutside, true);
    }
  };
  setTimeout(() => window.addEventListener('mousedown', onOutside, true), 0);
}

function findTreeChildrenForDir(dirRelPath) {
  const root = state.workspace.files;
  if (!root || !root.children) return [];
  if (!dirRelPath) return root.children;
  const parts = dirRelPath.replace(/\\/g, '/').split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    const next = (cur.children || []).find(c => c.name === part && c.is_directory);
    if (!next) return [];
    cur = next;
  }
  return cur.children || [];
}

function updateBreadcrumbFor(panel) {
  const dom = panelDom(panel);
  const p = panelState(panel);
  const tab = p.tabs.find(t => t.id === p.activeTabId);
  const headerActive = document.getElementById('header-active-filename');
  if (headerActive) {
    headerActive.textContent = tab ? (tab.name || tab.relativePath?.split(/[/\\]/).pop() || 'Workspace') : 'Workspace';
  }
  if (!dom.breadcrumb) return;
  if (!tab) { dom.breadcrumb.textContent = ''; return; }
  const relativePath = (tab.relativePath || tab.name || tab.path || '').replace(/\\/g, '/');
  const segments = relativePath.split('/').filter(Boolean);
  dom.breadcrumb.innerHTML = '';

  segments.forEach((seg, i) => {
    const isLast = i === segments.length - 1;
    const el = document.createElement(isLast ? 'strong' : 'span');
    el.textContent = seg;
    if (!isLast) {
      el.className = 'breadcrumb-seg';
      el.title = 'Click to browse folder siblings (or double-click to reveal in Explorer)';
      const dirPath = segments.slice(0, i + 1).join('/');
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const children = findTreeChildrenForDir(dirPath);
        if (children.length > 0) {
          const items = children.map(c => ({
            label: c.name,
            path: c.path,
            isDir: c.is_directory,
            icon: c.is_directory ? '📁' : '📄',
            active: c.path.replace(/\\/g, '/') === relativePath,
          }));
          showBreadcrumbDropdown(el, items, async (item) => {
            if (item.isDir) {
              document.getElementById('rail-explorer')?.click();
              import('../components/file-tree.js').then(m => m.revealPathInTree?.(item.path));
            } else {
              try {
                const fileData = await invoke('read_file', { path: item.path });
                openFileInTab(fileData, { panel });
              } catch (_) {}
            }
          });
        } else {
          document.getElementById('rail-explorer')?.click();
          import('../components/file-tree.js').then(m => m.revealPathInTree?.(dirPath));
        }
      });
    } else {
      el.className = 'breadcrumb-seg breadcrumb-file-seg';
      el.title = 'Click to jump to symbol in file';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const ed = editorFor(panel);
        const syms = extractDocumentSymbols(ed?.getModel());
        if (syms.length > 0) {
          showBreadcrumbDropdown(el, syms.map(sym => ({
            label: sym.name,
            line: sym.line,
            icon: sym.kind === 'cls' ? '◈' : sym.kind === 'h' ? '#' : 'ƒ',
            meta: `:${sym.line}`,
          })), (item) => {
            ed.revealLineInCenter(item.line);
            ed.setPosition({ lineNumber: item.line, column: 1 });
            ed.focus();
          });
        }
      });
    }
    dom.breadcrumb.appendChild(el);
    if (!isLast) {
      const sep = document.createElement('span');
      sep.textContent = ' › ';
      sep.style.color = 'var(--text-muted)';
      dom.breadcrumb.appendChild(sep);
    }
  });

  // Active symbol trail segment
  const ed = editorFor(panel);
  const model = ed?.getModel();
  const pos = ed?.getPosition();
  if (model && pos) {
    const syms = extractDocumentSymbols(model);
    if (syms.length > 0) {
      let activeSym = syms[0];
      for (const sym of syms) {
        if (sym.line <= pos.lineNumber) activeSym = sym;
        else break;
      }
      if (activeSym && activeSym.line <= pos.lineNumber) {
        const sep = document.createElement('span');
        sep.textContent = ' › ';
        sep.style.color = 'var(--text-muted)';
        const symEl = document.createElement('span');
        symEl.className = 'breadcrumb-seg breadcrumb-symbol-seg';
        symEl.textContent = `${activeSym.kind === 'cls' ? '◈' : activeSym.kind === 'h' ? '#' : 'ƒ'} ${activeSym.name}`;
        symEl.title = 'Jump to symbol in file';
        symEl.addEventListener('click', (e) => {
          e.stopPropagation();
          showBreadcrumbDropdown(symEl, syms.map(sym => ({
            label: sym.name,
            line: sym.line,
            icon: sym.kind === 'cls' ? '◈' : sym.kind === 'h' ? '#' : 'ƒ',
            meta: `:${sym.line}`,
            active: sym.line === activeSym.line,
          })), (item) => {
            ed.revealLineInCenter(item.line);
            ed.setPosition({ lineNumber: item.line, column: 1 });
            ed.focus();
          });
        });
        dom.breadcrumb.append(sep, symEl);
      }
    }
  }
}


export function updateBreadcrumb(tab) {
  updateBreadcrumbFor(getActivePanel());
}


function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function toggleMarkdownPreview(forceState = null) {
  const p = panelState('left');
  const tab = p.tabs.find(t => t.id === p.activeTabId);
  if (!tab) return;

  if (tab.isSkillDoc) {
    tab.rawSourceMode = forceState !== null ? !forceState : !tab.rawSourceMode;
    renderMarkdownPreview();
    return;
  }

  if (tab.language !== 'markdown' && !Boolean(tab.name && tab.name.match(/\.(md|markdown)$/i))) {
    return;
  }
  isMarkdownPreviewActive = forceState !== null ? forceState : !isMarkdownPreviewActive;
  renderMarkdownPreview();
}

export async function renderSkillDocView(tab, container) {
  if (!container) container = document.getElementById('editor-markdown-preview');
  if (!container) return;

  const skill = tab.skillData || {};
  const isWs = skill.scope === 'workspace';
  const isInstalled = Boolean(skill.installed || skill.scope === 'workspace' || skill.scope === 'global');

  const [{ formatMarkdown }, { parseSkillMarkdown }] = await Promise.all([
    import('../components/agent.js'),
    import('../components/skills.js'),
  ]).catch(e => {
    console.warn("Could not load skill doc dependencies:", e);
    return [{ formatMarkdown: s => escapeHtml(s) }, { parseSkillMarkdown: s => ({ frontmatter: {}, body: s }) }];
  });

  const { frontmatter, body } = parseSkillMarkdown(tab.content || '');
  const toList = (val) => Array.isArray(val) ? val : (typeof val === 'string' && val.trim() ? val.split(',').map(s => s.trim()).filter(Boolean) : []);

  const skillName = skill.name || frontmatter.name || tab.name.replace(/^📖\s*/, '');
  const author = skill.author || frontmatter.author || (isWs ? 'Workspace Rules' : 'Community');
  const version = skill.version || frontmatter.version || '1.0.0';
  const priority = skill.priority ?? frontmatter.priority ?? 50;
  const whenToUse = skill.whenToUse || frontmatter.whenToUse || frontmatter.when_to_use || '';
  const triggers = toList(skill.triggers?.length ? skill.triggers : frontmatter.triggers);
  const globs = toList(skill.globs?.length ? skill.globs : frontmatter.globs);
  const allowedTools = toList(skill.allowedTools?.length ? skill.allowedTools : (frontmatter.allowed_tools || frontmatter.allowedTools));
  const tags = toList(skill.tags?.length ? skill.tags : frontmatter.tags);
  const sourceUrl = skill.sourceUrl || frontmatter.sourceUrl || frontmatter.source_url || '';

  let renderedBody = formatMarkdown(body || '(Empty skill documentation)');
  renderedBody = renderedBody
    .replace(/<li>\s*\[ \]\s*/gi, '<li class="skill-checklist-item"><span class="skill-checkbox" aria-hidden="true">☐</span> ')
    .replace(/<li>\s*\[x\]\s*/gi, '<li class="skill-checklist-item checked"><span class="skill-checkbox checked" aria-hidden="true">☑</span> ');

  container.innerHTML = `
    <div class="skill-doc-view-container">
      <div class="skill-doc-header">
        <div class="skill-doc-header-top">
          <div class="skill-doc-title-row">
            <span class="skill-doc-icon" aria-hidden="true">⚡</span>
            <h2 class="skill-doc-title">${escapeHtml(skillName)}</h2>
            <span class="pack-scope-badge ${isWs ? 'workspace' : 'global'}">
              ${isWs ? 'Workspace' : 'Global'}
            </span>
            <span class="skill-version-pill">v${escapeHtml(String(version))}</span>
            <span class="skill-priority-pill" title="Skill Priority">P${escapeHtml(String(priority))}</span>
          </div>
          <div class="skill-doc-actions">
            ${isInstalled ? `
              <button class="btn btn-primary btn-sm" id="btn-doc-run-skill" title="Activate and run this skill in AI Chat">
                ▶ Run Skill in Chat
              </button>
              <button class="btn btn-secondary btn-sm" id="btn-doc-toggle-enable">
                ${skill.enabled ? '✓ Enabled' : 'Disabled'}
              </button>
              ${sourceUrl ? `
                <button class="btn btn-secondary btn-sm" id="btn-doc-update-github" title="Re-fetch latest SKILL.md from ${escapeHtml(sourceUrl)}">
                  ↻ Update from GitHub
                </button>
              ` : ''}
              ${skill.id !== 'workspace-agent-instructions' ? `
                <button class="btn btn-danger btn-sm" id="btn-doc-uninstall">
                  Uninstall
                </button>
              ` : ''}
            ` : `
              <button class="btn btn-primary btn-sm" id="btn-doc-install">
                ✓ Install Skill
              </button>
            `}
            <button class="btn btn-ghost btn-sm" id="btn-doc-toggle-raw" title="Inspect raw SKILL.md source">
              Raw Source
            </button>
          </div>
        </div>

        <div class="skill-doc-meta-grid">
          <div class="skill-meta-row">
            <span class="skill-meta-item"><strong>Author:</strong> ${escapeHtml(author)}</span>
            <span class="skill-meta-item"><strong>Scope:</strong> ${isWs ? 'Workspace (.orbital)' : 'Global (~/.orbital/skills)'}</span>
            ${whenToUse ? `<span class="skill-meta-item"><strong>When to Use:</strong> ${escapeHtml(whenToUse)}</span>` : ''}
          </div>
          ${triggers.length > 0 ? `
            <div class="skill-meta-pills-row">
              <span class="skill-meta-label">Triggers</span>
              ${triggers.map(t => `<span class="skill-pill trigger">${escapeHtml(t)}</span>`).join('')}
            </div>
          ` : ''}
          ${globs.length > 0 ? `
            <div class="skill-meta-pills-row">
              <span class="skill-meta-label">Globs</span>
              ${globs.map(g => `<span class="skill-pill glob">${escapeHtml(g)}</span>`).join('')}
            </div>
          ` : ''}
          ${allowedTools.length > 0 ? `
            <div class="skill-meta-pills-row">
              <span class="skill-meta-label">Allowed Tools</span>
              ${allowedTools.map(t => `<span class="skill-pill tool">${escapeHtml(t)}</span>`).join('')}
            </div>
          ` : ''}
          ${tags.length > 0 ? `
            <div class="skill-meta-pills-row">
              <span class="skill-meta-label">Tags</span>
              ${tags.map(t => `<span class="skill-tag-pill">#${escapeHtml(t)}</span>`).join('')}
            </div>
          ` : ''}
        </div>
      </div>
      <div class="skill-doc-body">
        ${renderedBody}
      </div>
    </div>
  `;

  document.getElementById('btn-doc-run-skill')?.addEventListener('click', () => {
    const agentPanel = document.getElementById('agent-panel');
    const btnToggleAgent = document.getElementById('btn-toggle-agent');
    const resizerAgent = document.getElementById('resizer-agent');
    if (agentPanel?.classList.contains('hidden')) {
      agentPanel.classList.remove('hidden');
      btnToggleAgent?.classList.add('active');
      if (resizerAgent) resizerAgent.style.display = '';
    }
    const input = document.getElementById('agent-input');
    if (input) {
      input.value = `/skill ${skill.id} `;
      input.focus();
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    showToast(`Skill "${skillName}" ready in chat — describe your task and press Enter.`, 'info', 2600);
  });

  document.getElementById('btn-doc-update-github')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-doc-update-github');
    if (!sourceUrl) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Updating…'; }
    try {
      const res = await invoke('skills_install_from_url', { url: sourceUrl });
      if (res && res.success !== false) {
        showToast(`✓ Updated "${skillName}" from GitHub`, 'success', 2500);
        const readRes = await invoke('read_skill', { id: skill.id }).catch(() => null);
        if (readRes?.content) tab.content = readRes.content;
        tab.skillData = { ...skill, ...res };
        const { refreshSkills, renderSkillsPanel } = await import('../components/skills.js');
        await refreshSkills();
        renderSkillsPanel();
        renderSkillDocView(tab, container);
      } else {
        showToast(`Update failed: ${res?.error || 'Unknown error'}`, 'error', 3500);
        if (btn) { btn.disabled = false; btn.textContent = '↻ Update from GitHub'; }
      }
    } catch (e) {
      showToast(`Update error: ${e}`, 'error', 3500);
      if (btn) { btn.disabled = false; btn.textContent = '↻ Update from GitHub'; }
    }
  });

  document.getElementById('btn-doc-install')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-doc-install');
    if (btn) { btn.disabled = true; btn.textContent = 'Installing…'; }
    try {
      const res = await invoke('install_community_skill', { packId: skill.id });
      if (res && res.success !== false) {
        showToast(`✓ Skill "${skillName}" installed globally!`, 'success', 2500);
        skill.installed = true;
        skill.enabled = true;
        const { refreshSkills, renderSkillsPanel } = await import('../components/skills.js');
        await refreshSkills();
        renderSkillsPanel();
        renderSkillDocView(tab, container);
      } else {
        showToast(`Install failed: ${res?.error || 'Unknown error'}`, 'error');
        if (btn) { btn.disabled = false; btn.textContent = '✓ Install Skill'; }
      }
    } catch (e) {
      showToast(`Install error: ${e}`, 'error');
      if (btn) { btn.disabled = false; btn.textContent = '✓ Install Skill'; }
    }
  });

  document.getElementById('btn-doc-toggle-enable')?.addEventListener('click', async () => {
    try {
      const nextState = !skill.enabled;
      await invoke('set_skill_enabled', { id: skill.id, enabled: nextState });
      skill.enabled = nextState;
      showToast(`Skill "${skillName}" ${nextState ? 'enabled' : 'disabled'}`, 'success', 2000);
      const { refreshSkills, renderSkillsPanel } = await import('../components/skills.js');
      await refreshSkills();
      renderSkillsPanel();
      renderSkillDocView(tab, container);
    } catch (e) {
      showToast(`Toggle failed: ${e}`, 'error');
    }
  });

  document.getElementById('btn-doc-uninstall')?.addEventListener('click', async () => {
    const { showConfirmDialog } = await import('../services/dialogs.js');
    if (!await showConfirmDialog('Uninstall Skill', `Uninstall skill "${skillName}"?`, 'Uninstall', true)) return;
    try {
      await invoke('delete_skill', { id: skill.id });
      showToast(`Uninstalled skill "${skillName}"`, 'success', 2500);
      const { refreshSkills, renderSkillsPanel } = await import('../components/skills.js');
      await refreshSkills();
      renderSkillsPanel();
      closeTab(tab.id, 'left');
    } catch (e) {
      showToast(`Uninstall failed: ${e}`, 'error');
    }
  });

  document.getElementById('btn-doc-toggle-raw')?.addEventListener('click', () => {
    tab.rawSourceMode = true;
    renderMarkdownPreview();
  });
}

export async function openSkillDocTab(skill) {
  if (!skill) return;
  const p = panelState('left');
  const cleanId = skill.id || 'custom-skill';
  const tabId = 'skill_' + cleanId;

  let content = skill.body || '';
  if (!content) {
    try {
      const res = await invoke('read_skill', { id: cleanId });
      content = res?.content || (skill.description ? `# ${skill.name}\n\n${skill.description}` : '# Skill Documentation');
    } catch (_) {
      content = skill.description ? `# ${skill.name}\n\n${skill.description}` : '# Skill Documentation';
    }
  }

  let tab = p.tabs.find(t => t.id === tabId);
  if (!tab) {
    tab = {
      id: tabId,
      path: `__skill__://${cleanId}`,
      relativePath: `skills/${cleanId}.md`,
      name: `📖 ${skill.name || cleanId}`,
      content: content,
      originalContent: content,
      isDirty: false,
      isPinned: false,
      isPreview: false,
      isSkillDoc: true,
      readOnly: true,
      rawSourceMode: false,
      skillData: skill,
      language: 'markdown'
    };
    p.tabs.push(tab);
    tabDirtyMap.set(tab.id, false);
  } else {
    tab.content = content;
    tab.skillData = skill;
  }

  let model = editorModels.get(tab.path);
  if (!model) {
    const uri = monaco.Uri.parse(`skill://${cleanId}/SKILL.md`);
    model = monaco.editor.getModel(uri) || monaco.editor.createModel(content, 'markdown', uri);
    editorModels.set(tab.path, model);
  } else if (model.getValue() !== content) {
    model.setValue(content);
  }

  switchToTab(tab.id, 'left');
}

export function renderMarkdownPreview() {
  const previewContainer = document.getElementById('editor-markdown-preview');
  const monacoContainer = document.getElementById('monaco-container');
  const toggleBtn = document.getElementById('btn-toggle-markdown-preview');
  const p = panelState('left');
  const tab = p.tabs.find(t => t.id === p.activeTabId);

  if (!tab) {
    if (toggleBtn) toggleBtn.style.display = 'none';
    if (previewContainer) previewContainer.style.display = 'none';
    if (monacoContainer) monacoContainer.style.display = '';
    return;
  }

  // Handle Dedicated Read-Only Skill Doc Tab
  if (tab.isSkillDoc) {
    if (toggleBtn) {
      toggleBtn.style.display = 'inline-flex';
      toggleBtn.title = tab.rawSourceMode ? 'Switch to Formatted Documentation' : 'Open Raw Source';
      toggleBtn.classList.toggle('active', Boolean(tab.rawSourceMode));
    }
    if (tab.rawSourceMode) {
      if (previewContainer) previewContainer.style.display = 'none';
      if (monacoContainer) {
        monacoContainer.style.display = '';
        const ed = editorFor('left');
        if (ed) {
          ed.updateOptions({ readOnly: true });
          ed.layout();
        }
      }
    } else {
      if (monacoContainer) monacoContainer.style.display = 'none';
      if (previewContainer) {
        previewContainer.style.display = 'block';
        renderSkillDocView(tab, previewContainer);
      }
    }
    return;
  }

  const isMd = tab.language === 'markdown' || Boolean(tab.name && tab.name.match(/\.(md|markdown)$/i));

  if (!isMd) {
    if (toggleBtn) toggleBtn.style.display = 'none';
    if (previewContainer) previewContainer.style.display = 'none';
    if (monacoContainer) {
      monacoContainer.style.display = '';
      const ed = editorFor('left');
      if (ed) ed.layout();
    }
    isMarkdownPreviewActive = false;
    return;
  }

  if (toggleBtn) {
    toggleBtn.style.display = 'inline-flex';
    toggleBtn.title = isMarkdownPreviewActive ? 'Switch to Source Code (Ctrl+Shift+V)' : 'Open Markdown Preview (Ctrl+Shift+V)';
    toggleBtn.classList.toggle('active', isMarkdownPreviewActive);
    toggleBtn.innerHTML = isMarkdownPreviewActive
      ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`
      : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
  }

  if (!isMarkdownPreviewActive) {
    if (previewContainer) previewContainer.style.display = 'none';
    if (monacoContainer) {
      monacoContainer.style.display = '';
      const ed = editorFor('left');
      if (ed) ed.layout();
    }
    return;
  }

  if (!previewContainer) return;
  if (monacoContainer) monacoContainer.style.display = 'none';
  previewContainer.style.display = 'block';

  const model = editorModels.get(tab.path);
  const content = model ? model.getValue() : (tab.content || '');

  import('../components/agent.js').then(({ formatMarkdown }) => {
    previewContainer.innerHTML = `
      <div class="markdown-preview-header">
        <div class="markdown-preview-badge">Markdown Preview</div>
        <div class="markdown-preview-filename">${escapeHtml(tab.name)}</div>
        <button class="btn btn-sm btn-secondary" id="btn-close-md-preview" style="font-size: 11px; padding: 2px 8px; margin-left: auto;">Edit Source</button>
      </div>
      <div class="markdown-preview-body">
        ${formatMarkdown(content || '(Empty markdown document)')}
      </div>
    `;
    document.getElementById('btn-close-md-preview')?.addEventListener('click', () => {
      toggleMarkdownPreview(false);
    });
  }).catch(e => {
    console.warn("Could not render markdown preview:", e);
  });
}

export function switchToTab(tabId, panel = 'left') {
  const p = panelState(panel);
  const tab = p.tabs.find(t => t.id === tabId);
  if (!tab) return;

  p.activeTabId = tabId;
  const model = editorModels.get(tab.path);
  const ed = editorFor(panel);
  if (model && ed) {
    ed.setModel(model);
    ed.layout();
    ed.focus();
  }

  const dom = panelDom(panel);
  if (dom.emptyState) dom.emptyState.style.display = 'none';
  const langElem = document.getElementById('status-language');
  if (panel === 'left' && langElem) langElem.textContent = (tab.language || 'plaintext').toUpperCase();
  if (panel === 'left') updateLineEndingForContent(model ? model.getValue() : tab.content);
  updateBreadcrumbFor(panel);
  updateIndentStatus();
  renderTabs(panel);
  if (panel === 'left') {
    renderMarkdownPreview();
  }
  scheduleTabPersist();
}

export function closeTab(tabId, panel = 'left') {
  closeTabInternal(tabId, panel);
}

async function closeTabInternal(tabId, panel = 'left', opts = {}) {
  const p = panelState(panel);
  const index = p.tabs.findIndex(t => t.id === tabId);
  if (index === -1) return;

  const tab = p.tabs[index];
  if (tab.isDirty && !opts.force) {
    const { showConfirmDialog } = await import('../services/dialogs.js');
    if (!await showConfirmDialog('Unsaved Changes', `Save changes to ${tab.name} before closing?`, 'Save & Close')) {
      return;
    }
    saveTab(tab, panel);
  }

  p.tabs.splice(index, 1);
  tabDirtyMap.delete(tabId);

  // FIX 1: evict the Monaco model if no other tab (in either panel) still
  // references this path — prevents an unbounded model leak on tab close.
  const stillReferenced = [...state.editor.tabs, ...(state.editor.rightTabs || [])]
    .some(t => t.path === tab.path);
  if (!stillReferenced) {
    const model = editorModels.get(tab.path);
    if (model) {
      model.dispose();
      editorModels.delete(tab.path);
    }
  }

  if (p.activeTabId === tabId) {
    if (p.tabs.length > 0) {
      const nextTab = p.tabs[Math.max(0, index - 1)];
      if (opts.keepActive) {
        p.activeTabId = nextTab.id;
        const model = editorModels.get(nextTab.path);
        if (model && editorFor(panel)) editorFor(panel).setModel(model);
      } else {
        switchToTab(nextTab.id, panel);
      }
    } else {
      p.activeTabId = null;
      if (editorFor(panel)) editorFor(panel).setModel(null);
      const dom = panelDom(panel);
      if (dom.emptyState) dom.emptyState.style.display = 'flex';
      const langElem = document.getElementById('status-language');
      if (panel === 'left' && langElem) langElem.textContent = 'PLAIN TEXT';
      updateBreadcrumbFor(panel);
      if (panel === 'left') renderMarkdownPreview();
    }
  }
  renderTabs(panel);
  scheduleTabPersist();
}

function closeOthers(panel) {
  const p = panelState(panel);
  const active = p.tabs.find(t => t.id === p.activeTabId);
  if (!active) return;
  for (const t of [...p.tabs]) {
    if (t !== active && !t.isPinned) closeTabInternal(t.id, panel, { keepActive: true });
  }
  renderTabs(panel);
  scheduleTabPersist();
}

function closeToTheRight(panel, fromTab) {
  const p = panelState(panel);
  const idx = p.tabs.findIndex(t => t.id === fromTab.id);
  for (const t of [...p.tabs.slice(idx + 1)]) {
    if (!t.isPinned) closeTabInternal(t.id, panel, { keepActive: true });
  }
  renderTabs(panel);
  scheduleTabPersist();
}

function closeAllTabs(panel) {
  const p = panelState(panel);
  for (const t of [...p.tabs]) {
    if (!t.isPinned) closeTabInternal(t.id, panel, { keepActive: true });
  }
  renderTabs(panel);
  scheduleTabPersist();
}

// ---------------------------------------------------------------------------
// A2 — tab context menu
// ---------------------------------------------------------------------------

function dismissTabContextMenu() {
  document.getElementById('orbital-tab-context-menu')?.remove();
}

function showTabContextMenu(x, y, panel, tab) {
  dismissTabContextMenu();
  const el = document.querySelector(`.tab[data-tab-id="${tab.id}"]`) || document.querySelector(`.tab[data-path="${tab.path}"]`);
  if (el) {
    import('../services/context-menu.js').then(c => c.handleTabContextMenu(el, x, y));
  }
}

// ---------------------------------------------------------------------------
// A3 — split editor
// ---------------------------------------------------------------------------

export function openSplitRight() {
  if (state.editor.splitMode) return;
  state.editor.splitMode = true;

  const leftTabsBar = document.getElementById('tabs-bar');
  const leftViewport = document.querySelector('.editor-viewport');
  const region = document.querySelector('.editor-region');
  if (!leftTabsBar || !leftViewport || !region) return;

  // Wrap existing left pane, add resizer + right pane
  const leftPane = document.createElement('div');
  leftPane.className = 'editor-pane';
  leftPane.id = 'editor-pane-left';
  region.insertBefore(leftPane, leftTabsBar);
  leftPane.appendChild(leftTabsBar);
  leftPane.appendChild(leftViewport);

  const resizer = document.createElement('div');
  resizer.className = 'resizer-y editor-split-resizer';
  resizer.id = 'editor-split-resizer';
  region.insertBefore(resizer, leftPane.nextSibling);

  const rightPane = document.createElement('div');
  rightPane.className = 'editor-pane';
  rightPane.id = 'editor-pane-right';
  rightPane.innerHTML = `
    <div class="editor-tabs-bar" id="tabs-bar-right"></div>
    <div class="editor-viewport" style="position: relative;">
      <div id="editor-breadcrumb-right" class="editor-breadcrumb"></div>
      <div id="monaco-container-right"></div>
      <div class="empty-state" id="editor-empty-state-right" style="display: flex;">
        <div class="empty-title" style="font-size: 15px;">Right pane</div>
        <div class="empty-desc" style="font-size: 11px; color: var(--text-muted);">Open a file here from the file tree, or move a tab from the left pane.</div>
      </div>
    </div>
  `;
  region.insertBefore(rightPane, resizer.nextSibling);

  const s = editorSettings();
  editors.right = monaco.editor.create(document.getElementById('monaco-container-right'), {
    theme: editors.left?.getOption(monaco.editor.EditorOption.theme) || 'orbital-cobalt-dark',
    automaticLayout: true,
    fontSize: s.fontSize, fontFamily: s.fontFamily, fontLigatures: s.fontLigatures,
    lineHeight: s.lineHeight, letterSpacing: s.letterSpacing,
    minimap: { enabled: !!s.minimap, side: s.minimapSide, scale: Number(s.minimapScale) || 1, showSlider: s.minimapSlider },
    stickyScroll: { enabled: !!s.stickyScroll },
    tabSize: s.tabSize, insertSpaces: s.insertSpaces,
    wordWrap: s.wordWrap, wordWrapColumn: s.wordWrapColumn,
    lineNumbers: s.lineNumbers || 'on',
    renderWhitespace: s.renderWhitespace || 'selection',
    smoothScrolling: s.smoothScrolling !== false,
    bracketPairColorization: { enabled: s.bracketPairColorization !== false },
    guides: { bracketPairs: s.bracketGuides !== false, indentation: true },
  });
  editors.right.onDidFocusEditorText(() => { lastFocusedPanel = 'right'; });
  bindEditorBase(editors.right, 'right');
  bindEditorCommands(editors.right);

  wireSplitResizer(resizer, leftPane, rightPane);
  renderTabs('left');
  renderTabs('right');
  scheduleTabPersist();
}

export function closeSplitEditor() {
  if (!state.editor.splitMode) return;
  state.editor.splitMode = false;

  // Merge right-pane tabs into the left pane (non-duplicates)
  for (const rt of [...(state.editor.rightTabs || [])]) {
    if (!state.editor.tabs.some(t => t.path === rt.path)) {
      const tab = { ...rt, id: 'tab_' + Math.random().toString(36).substring(2, 9) };
      state.editor.tabs.push(tab);
      tabDirtyMap.set(tab.id, tabDirtyMap.get(rt.id) || false);
    }
  }
  state.editor.rightTabs = [];
  state.editor.rightActiveTabId = null;

  editors.right?.dispose();
  editors.right = null;

  document.getElementById('editor-pane-right')?.remove();
  document.getElementById('editor-split-resizer')?.remove();

  const leftPane = document.getElementById('editor-pane-left');
  const region = document.querySelector('.editor-region');
  if (leftPane && region) {
    const leftTabsBar = document.getElementById('tabs-bar');
    const leftViewport = leftPane.querySelector('.editor-viewport');
    region.insertBefore(leftTabsBar, leftPane);
    region.insertBefore(leftViewport, leftPane.nextSibling);
    leftPane.remove();
  }

  renderTabs('left');
  editors.left?.layout();
  scheduleTabPersist();
}

// ---------------------------------------------------------------------------
// Part J — AI code actions (review / explain / docstring)
// ---------------------------------------------------------------------------

async function askAI(systemPrompt, userPrompt) {
  const { state } = await import('../state/store.js');
  if (state.ai.isGenerating) {
    const { showToast } = await import('../services/notifications.js');
    showToast('The agent is busy — try again when it finishes', 'info', 2600);
    return null;
  }
  const { dispatchAgentTurn } = await import('../components/agent.js');
  const resp = await dispatchAgentTurn([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], {});
  return resp?.content || null;
}

async function getSelectionOrNothing(ed) {
  const model = ed.getModel();
  const sel = ed.getSelection();
  if (!model || sel.isEmpty()) return null;
  return model.getValueInRange(sel);
}

function ensureReviewPanel() {
  let panel = document.getElementById('ai-review-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'ai-review-panel';
    panel.className = 'ai-side-panel';
    panel.innerHTML = `
      <div class="ai-side-header">
        <strong>🧐 AI Code Review</strong>
        <button class="btn btn-secondary btn-sm" id="ai-review-close">✕</button>
      </div>
      <div class="ai-side-body" id="ai-review-body"></div>
      <div class="ai-side-footer">
        <button class="btn btn-primary btn-sm" id="ai-review-apply" style="width: 100%;">Apply Suggestions in Agent Chat</button>
      </div>
    `;
    document.body.appendChild(panel);
    panel.querySelector('#ai-review-close').addEventListener('click', () => { panel.style.display = 'none'; });
  }
  return panel;
}

async function runAIReview(ed) {
  const code = await getSelectionOrNothing(ed);
  if (!code) {
    const { showToast } = await import('../services/notifications.js');
    showToast('Select some code first', 'info', 2200);
    return;
  }
  const model = ed.getModel();
  const panel = ensureReviewPanel();
  const body = panel.querySelector('#ai-review-body');
  panel.style.display = 'flex';
  body.innerHTML = '<div class="pack-empty">Reviewing selection…</div>';
  panel.querySelector('#ai-review-apply').style.display = 'none';

  const review = await askAI(
    'You are an expert code reviewer. Review this code for: bugs, security issues, performance, style, and suggest improvements. Be concise. Use short sections with concrete line references.',
    `Language: ${model?.getLanguageId() || 'unknown'}\n\n\`\`\`\n${code}\n\`\`\`\n\nProvide the review now.`
  );

  if (review === null) { body.innerHTML = '<div class="pack-empty">Review cancelled (agent busy).</div>'; return; }
  const { formatMarkdown } = await import('../components/agent.js');
  body.innerHTML = formatMarkdown(review || '(no review returned)');
  panel.querySelector('#ai-review-apply').style.display = '';
  panel.querySelector('#ai-review-apply').onclick = () => {
    panel.style.display = 'none';
    const agentPanel = document.getElementById('agent-panel');
    agentPanel?.classList.remove('hidden');
    const input = document.getElementById('agent-input');
    if (input) {
      input.value = `Implement these code review suggestions on the selected code:\n\n${review.slice(0, 2500)}`;
      input.focus();
    }
  };
}

async function runExplainPopup(ed) {
  const code = await getSelectionOrNothing(ed);
  if (!code) return;
  document.getElementById('ai-explain-popover')?.remove();

  const pop = document.createElement('div');
  pop.id = 'ai-explain-popover';
  pop.className = 'ai-popover';
  pop.innerHTML = '<div class="pack-empty">Explaining…</div>';
  document.body.appendChild(pop);

  // Position near the end of the selection
  const pos = ed.getScrolledVisiblePosition(ed.getSelection().getEndPosition());
  const edRect = ed.getDomNode().getBoundingClientRect();
  const x = Math.min(edRect.left + (pos?.left || 100) , window.innerWidth - 380);
  const y = Math.min(edRect.top + (pos?.top || 100) + 18, window.innerHeight - 240);
  pop.style.left = `${Math.max(8, x)}px`;
  pop.style.top = `${Math.max(8, y)}px`;

  const explanation = await askAI(
    'Explain code simply and clearly. 3-6 short sentences max. No preamble.',
    `\`\`\`\n${code.slice(0, 3000)}\n\`\`\``
  );
  if (explanation === null) { pop.remove(); return; }
  const { formatMarkdown } = await import('../components/agent.js');
  pop.innerHTML = `<div class="ai-popover-title">💡 Explanation</div><div class="ai-popover-body">${formatMarkdown(explanation || '')}</div>`;

  const onDown = (e) => {
    if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('mousedown', onDown); }
  };
  setTimeout(() => document.addEventListener('mousedown', onDown), 0);
}

const DOCSTRING_FORMATS = {
  typescript: (d) => `/**\n${d.split('\n').map(l => ` * ${l}`).join('\n')}\n */`,
  javascript: (d) => `/**\n${d.split('\n').map(l => ` * ${l}`).join('\n')}\n */`,
  rust: (d) => `/// ${d.split('\n').join('\n/// ')}`,
  python: (d) => `"""${d.split('\n').join('\n')}"""`,
};

async function runGenerateDocstring(ed) {
  const code = await getSelectionOrNothing(ed);
  if (!code) {
    const { showToast } = await import('../services/notifications.js');
    showToast('Select the function to document', 'info', 2200);
    return;
  }
  const lang = ed.getModel()?.getLanguageId() || 'javascript';
  const format = DOCSTRING_FORMATS[lang] || DOCSTRING_FORMATS.javascript;
  const { showToast } = await import('../services/notifications.js');
  showToast('Generating docstring…', 'info', 1800);

  const doc = await askAI(
    `You write documentation comments. Output ONLY the documentation comment text for the given function — no code, no fences, no prose. Format: ${lang === 'rust' ? 'rustdoc (/// lines)' : lang === 'python' ? 'Python docstring body' : 'JSDoc body without the /** */ wrappers'}. Include params, return value, and one-line purpose.`,
    `\`\`\`${lang}\n${code.slice(0, 2500)}\n\`\`\``
  );
  if (!doc) { showToast('Docstring generation failed', 'error', 2600); return; }

  const wrapped = format(doc.replace(/^```[a-z]*\n?|```$/g, '').trim());
  const sel = ed.getSelection();
  const model = ed.getModel();
  if (!model) return;
  ed.executeEdits('orbital-docstring', [{
    range: new monaco.Range(sel.startLineNumber, 1, sel.startLineNumber, 1),
    text: wrapped + '\n',
    forceMoveMarkers: false,
  }]);
  showToast('Docstring inserted above the selection', 'success', 2200);
}

/** Closes the focused pane's active tab (used by Ctrl+W and the palette). */
export function toggleSplitEditor() {
  if (state.editor.splitMode) closeSplitEditor();
  else openSplitRight();
}

function moveTabToPanel(tab, fromPanel, toPanel) {
  if (!state.editor.splitMode) return;
  const from = panelState(fromPanel);
  const to = panelState(toPanel);
  if (to.tabs.some(t => t.path === tab.path)) {
    // Already open in target — just activate there
    switchToTab(to.tabs.find(t => t.path === tab.path).id, toPanel);
  } else {
    to.tabs.push(tab);
    tabDirtyMap.set(tab.id, tabDirtyMap.get(tab.id) || false);
    switchToTab(tab.id, toPanel);
  }
  from.tabs = from.tabs.filter(t => t.id !== tab.id);
  if (from.activeTabId === tab.id) {
    from.activeTabId = from.tabs[0]?.id || null;
    if (from.tabs[0]) switchToTab(from.tabs[0].id, fromPanel);
  }
  renderTabs(fromPanel);
  renderTabs(toPanel);
  scheduleTabPersist();
}

function wireSplitResizer(resizer, leftPane, rightPane) {
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const region = document.querySelector('.editor-region');
    const onMouseMove = (ev) => {
      const rect = region.getBoundingClientRect();
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.max(20, Math.min(80, pct));
      leftPane.style.width = `${clamped}%`;
      rightPane.style.width = `${100 - clamped}%`;
      editors.left?.layout();
      editors.right?.layout();
    };
    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  });
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

export async function saveActiveFile() {
  const panel = getActivePanel();
  const p = panelState(panel);
  const activeTab = p.tabs.find(t => t.id === p.activeTabId);
  if (!activeTab) return;
  await saveTab(activeTab, panel);
}

export async function saveTab(tab, panel = 'left') {
  const ed = editorFor(panel);
  if (!ed || !tab) return;

  // N7: format on save
  if (editorSettings().formatOnSave) {
    try {
      const action = ed.getAction('editor.action.formatDocument');
      if (action) await action.run();
    } catch (e) { /* no formatter — save anyway */ }
  }
  const currentContent = ed.getValue();

  try {
    const diff = await invoke('save_file', {
      path: tab.path,
      content: currentContent,
      description: 'User manual save',
    });

    tab.originalContent = currentContent;
    tab.content = currentContent;
    tab.isDirty = false;
    tabDirtyMap.set(tab.id, false);
    renderTabs(panel);
    window.dispatchEvent(new CustomEvent('orbital:file-written', { detail: { path: tab.path } }));
    window.dispatchEvent(new CustomEvent('orbital:user-saved-file', { detail: { path: tab.path, content: currentContent } }));
    import('../components/lsp.js').then(m => m.notifyLspDidSave(tab.path)).catch(() => {});
    console.log('File saved successfully:', tab.path, diff);
  } catch (e) {
    import('../services/dialogs.js').then(({ showAlertDialog }) => showAlertDialog('Error Saving File', String(e)));
  }
}

// ---------------------------------------------------------------------------
// Part C — status bar (language picker, line ending, indent, selection, format)
// ---------------------------------------------------------------------------

function updateLanguageStatus(ed) {
  const langElem = document.getElementById('status-language');
  if (!langElem) return;
  const model = ed.getModel();
  langElem.textContent = model ? model.getLanguageId().toUpperCase() : 'PLAIN TEXT';
}

function updateIndentStatus() {
  const el = document.getElementById('sb-indent');
  if (!el) return;
  const ed = editorFor(getActivePanel());
  const model = ed?.getModel();
  if (!model) { el.textContent = 'Spaces: 2'; return; }
  const opts = model.getOptions();
  el.textContent = opts.insertSpaces ? `Spaces: ${opts.tabSize}` : `Tab Size: ${opts.tabSize}`;
}

function updateLineEndingStatus(ed) {
  const model = ed.getModel();
  if (!model) return;
  updateLineEndingForContent(model.getValue());
}

function updateLineEndingForContent(content) {
  const el = document.getElementById('sb-line-ending');
  if (!el) return;
  el.textContent = content.includes('\r\n') ? 'CRLF' : 'LF';
}

export function formatActiveDocument() {
  const ed = editorFor(getActivePanel());
  if (!ed) return;
  const action = ed.getAction('editor.action.formatDocument');
  if (action) {
    action.run().then(
      () => showToast('Document formatted', 'success', 1800),
      (err) => showToast(`No formatter available for this language (${err?.message || err})`, 'error', 3000)
    );
  }
}

export function openLanguagePicker() {
  let modal = document.getElementById('modal-language-picker');
  if (modal) { modal.style.display = 'flex'; return; }

  modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.id = 'modal-language-picker';
  modal.style.display = 'flex';
  modal.style.alignItems = 'flex-start';
  modal.style.paddingTop = '80px';
  modal.innerHTML = `
    <div class="modal-container" style="width: 380px; max-height: 60vh; display: flex; flex-direction: column; padding: 12px;">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 8px;">Select Language Mode</div>
      <input type="text" class="input-text" id="lang-picker-filter" placeholder="Filter languages…" style="margin-bottom: 8px;" autofocus />
      <div id="lang-picker-list" style="overflow-y: auto; display: flex; flex-direction: column; gap: 2px;"></div>
    </div>
  `;
  document.body.appendChild(modal);

  const listEl = modal.querySelector('#lang-picker-list');
  const filterEl = modal.querySelector('#lang-picker-filter');

  const renderList = (query = '') => {
    const langs = monaco.languages.getLanguages();
    const q = query.toLowerCase();
    const filtered = q
      ? langs.filter(l => l.id.toLowerCase().includes(q) || (l.aliases || []).some(a => a.toLowerCase().includes(q)))
      : langs;
    listEl.innerHTML = '';
    for (const lang of filtered) {
      const item = document.createElement('div');
      item.className = 'chat-history-item';
      item.style.cssText = 'padding: 6px 10px; cursor: pointer; border-radius: 6px; font-size: 12px;';
      item.textContent = (lang.aliases && lang.aliases[0]) || lang.id;
      item.title = lang.id;
      item.addEventListener('click', () => {
        const ed = editorFor(getActivePanel());
        const model = ed?.getModel();
        if (model) {
          monaco.editor.setModelLanguage(model, lang.id);
          const p = panelState(getActivePanel());
          const tab = p.tabs.find(t => t.id === p.activeTabId);
          if (tab) tab.language = lang.id;
          updateLanguageStatus(ed);
        }
        modal.style.display = 'none';
      });
      listEl.appendChild(item);
    }
    if (filtered.length === 0) {
      listEl.innerHTML = '<div style="color: var(--text-muted); font-size: 12px; text-align: center; padding: 12px;">No languages match.</div>';
    }
  };

  filterEl.addEventListener('input', () => renderList(filterEl.value));
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.style.display = 'none'; });
  window.addEventListener('keydown', function onEsc(e) {
    if (e.key === 'Escape' && modal.style.display !== 'none') {
      modal.style.display = 'none';
      window.removeEventListener('keydown', onEsc);
    }
  });
  renderList();
  filterEl.focus();
}

// ---------------------------------------------------------------------------
// B10 — workspace symbol search (Ctrl+T)
// ---------------------------------------------------------------------------

export async function openWorkspaceSymbolSearch() {
  let modal = document.getElementById('modal-symbol-search');
  if (modal) { modal.style.display = 'flex'; return; }

  modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.id = 'modal-symbol-search';
  modal.style.display = 'flex';
  modal.style.alignItems = 'flex-start';
  modal.style.paddingTop = '80px';
  modal.innerHTML = `
    <div class="modal-container" style="width: 480px; max-height: 60vh; display: flex; flex-direction: column; padding: 12px;">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 8px;">Go to Symbol in Workspace</div>
      <input type="text" class="input-text" id="symbol-search-input" placeholder="Type a symbol name…" style="margin-bottom: 8px;" autofocus />
      <div id="symbol-search-results" style="overflow-y: auto; display: flex; flex-direction: column; gap: 2px;">
        <div style="color: var(--text-muted); font-size: 12px; padding: 8px;">Type to search symbols across the workspace.</div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const inputEl = modal.querySelector('#symbol-search-input');
  const resultsEl = modal.querySelector('#symbol-search-results');

  let debounce;
  inputEl.addEventListener('input', () => {
    clearTimeout(debounce);
    const q = inputEl.value.trim();
    if (!q) {
      resultsEl.innerHTML = '<div style="color: var(--text-muted); font-size: 12px; padding: 8px;">Type to search symbols across the workspace.</div>';
      return;
    }
    debounce = setTimeout(async () => {
      resultsEl.innerHTML = '<div style="color: var(--text-muted); font-size: 12px; padding: 8px;">Searching…</div>';
      try {
        const res = await invoke('execute_tool', {
          name: 'find_symbol',
          arguments: { symbol: q, symbol_type: 'all', max_results: 30 },
          mode: state.agentMode,
        });
        if (!res || res.length === 0) {
          resultsEl.innerHTML = '<div style="color: var(--text-muted); font-size: 12px; padding: 8px;">No symbols found.</div>';
          return;
        }
        resultsEl.innerHTML = '';
        for (const sym of res) {
          const item = document.createElement('div');
          item.className = 'chat-history-item';
          item.style.cssText = 'padding: 5px 10px; cursor: pointer; border-radius: 6px; font-size: 11px; display: flex; justify-content: space-between; gap: 8px;';
          item.innerHTML = `
            <span style="font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeAttr(String(sym.snippet || sym.symbol || '').slice(0, 80))}</span>
            <span style="color: var(--text-muted); flex-shrink: 0;">${escapeAttr(sym.file)}:${sym.line}</span>`;
          item.addEventListener('click', async () => {
            modal.style.display = 'none';
            try {
              const fileData = await invoke('read_file', { path: sym.file });
              const tab = openFileInTab(fileData);
              const ed = editorFor(getActivePanel());
              if (ed) {
                ed.revealLineInCenter(sym.line);
                ed.setPosition({ lineNumber: sym.line, column: 1 });
                ed.focus();
              }
            } catch (e) {
              showToast(`Could not open ${sym.file}: ${e}`, 'error');
            }
          });
          resultsEl.appendChild(item);
        }
      } catch (e) {
        resultsEl.innerHTML = `<div style="color: var(--accent-red); font-size: 12px; padding: 8px;">${escapeAttr(String(e))}</div>`;
      }
    }, 250);
  });

  modal.addEventListener('click', (e) => { if (e.target === modal) modal.style.display = 'none'; });
  inputEl.focus();
}

// ---------------------------------------------------------------------------
// Zoom, find, goto — preserved commands
// ---------------------------------------------------------------------------

export function triggerFindWidget() {
  const ed = editorFor(getActivePanel());
  if (!ed) return;
  ed.focus();
  ed.getAction('actions.find')?.run();
}
export function triggerGotoLine() {
  const ed = editorFor(getActivePanel());
  if (!ed) return;
  ed.focus();
  ed.getAction('editor.action.gotoLine')?.run();
}
export function triggerGotoDefinition() {
  const ed = editorFor(getActivePanel());
  if (!ed) return;
  ed.focus();
  ed.getAction('editor.action.revealDefinition')?.run();
}
export function triggerSelectHighlights() {
  const ed = editorFor(getActivePanel());
  if (!ed) return;
  ed.focus();
  ed.getAction('editor.action.selectHighlights')?.run();
}
export function zoomIn() {
  editorFor(getActivePanel())?.trigger('keyboard', 'editor.action.fontZoomIn', {});
}
export function zoomOut() {
  editorFor(getActivePanel())?.trigger('keyboard', 'editor.action.fontZoomOut', {});
}
export function zoomReset() {
  editorFor(getActivePanel())?.trigger('keyboard', 'editor.action.fontZoomReset', {});
}

export function updateFontSize(size) {
  const s = editorSettings();
  s.fontSize = size;
  applyEditorSettings();
}

export function syncMonacoThemeFromCss(themeName) {
  // Map app data-theme values to Monaco theme names
  // Includes legacy aliases for backward compatibility with persisted state
  const themeMap = {
    // New theme names
    'orbit-dark': 'orbital-cobalt-dark',
    'nebula-light': 'orbital-cobalt-light',
    'midnight-slate': 'orbital-cobalt-slate',
    'high-contrast': 'orbital-cobalt-high-contrast',
    // Legacy aliases
    'theme-dark': 'orbital-cobalt-dark',
    'dark': 'orbital-cobalt-dark',
    'theme-light': 'orbital-cobalt-light',
    'light': 'orbital-cobalt-light',
    'theme-hc': 'orbital-cobalt-high-contrast',
    'hc': 'orbital-cobalt-high-contrast',
    'midnight-blue': 'orbital-cobalt-slate',
  };
  return themeMap[themeName] || themeMap['orbit-dark']; // default to orbit-dark
}

export function updateTheme(themeName) {
  const chosen = syncMonacoThemeFromCss(themeName);
  monaco.editor.setTheme(chosen);
  if (editors.right) editors.right.updateOptions({ theme: chosen });
}

function escapeAttr(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// Transactional VFS In-Editor Review System (VS Code / Cursor Style)
// ---------------------------------------------------------------------------

const pendingVfsReviews = new Map(); // filePath -> { filePath, oldContent, newContent, decorations, editor, addedCount, deletedCount }
let vfsReviewBarElement = null;

function ensureVfsReviewBar() {
  if (vfsReviewBarElement && document.body.contains(vfsReviewBarElement)) {
    return vfsReviewBarElement;
  }
  const bar = document.createElement('div');
  bar.id = 'vfs-in-editor-review-bar';
  bar.className = 'vfs-in-editor-review-bar';
  bar.style.display = 'none';
  bar.innerHTML = `
    <div class="vfs-bar-info">
      <svg class="vfs-bar-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
      <span class="vfs-bar-title">AI Changes Pending Review: <strong id="vfs-bar-filename">file</strong></span>
      <span class="vfs-bar-stats" id="vfs-bar-stats">+0 / -0</span>
    </div>
    <div class="vfs-bar-actions">
      <!-- Per-Hunk Inline Controls -->
      <div class="vfs-hunk-controls" id="vfs-hunk-controls" style="display: none; align-items: center; gap: 5px;">
        <span class="vfs-hunk-tag" id="vfs-hunk-tag" style="font-size: 11px; padding: 2px 7px; border-radius: var(--radius-xs); background: rgba(57, 197, 187, 0.12); color: var(--accent-cyan); font-weight: 600;">Hunk 1/1</span>
        <button class="btn btn-sm btn-vfs-accept" id="btn-vfs-bar-accept-hunk" title="Accept current changed block">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
          <span>Accept Hunk</span>
        </button>
        <button class="btn btn-sm btn-vfs-reject" id="btn-vfs-bar-reject-hunk" title="Reject and revert current block">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          <span>Reject Hunk</span>
        </button>
        <div class="vfs-bar-sep"></div>
      </div>
      <button class="btn btn-sm btn-vfs-accept" id="btn-vfs-bar-accept" title="Accept changes for this file (commits to disk)">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
        <span>Accept File</span>
      </button>
      <button class="btn btn-sm btn-vfs-reject" id="btn-vfs-bar-reject" title="Reject changes for this file (reverts to original)">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        <span>Reject File</span>
      </button>
      <div class="vfs-bar-sep"></div>
      <button class="btn btn-sm btn-vfs-all" id="btn-vfs-bar-accept-all" title="Accept all pending file changes">
        <span>Accept All (<span id="vfs-bar-total-count">1</span>)</span>
      </button>
      <button class="btn btn-sm btn-vfs-all" id="btn-vfs-bar-reject-all" title="Reject all pending file changes">
        <span>Reject All</span>
      </button>
    </div>
  `;

  // Place bar above editor container inside editor-column
  const container = document.getElementById('editor-container-left') || document.querySelector('.editor-column');
  if (container && container.parentNode) {
    container.parentNode.insertBefore(bar, container);
  } else {
    document.body.appendChild(bar);
  }

  // Action listeners for hunks
  bar.querySelector('#btn-vfs-bar-accept-hunk').addEventListener('click', () => {
    const activePath = getActiveTabPath() || pendingVfsReviews.keys().next().value;
    const review = pendingVfsReviews.get(activePath);
    if (!review || !review.hunks || review.hunks.length === 0) return;
    review.hunks.shift();
    if (review.hunks.length === 0) {
      acceptVfsFile(activePath);
    } else {
      updateVfsReviewBarUI(activePath);
      review.editor?.revealLineInCenter(review.hunks[0].startLine);
    }
  });

  bar.querySelector('#btn-vfs-bar-reject-hunk').addEventListener('click', () => {
    const activePath = getActiveTabPath() || pendingVfsReviews.keys().next().value;
    const review = pendingVfsReviews.get(activePath);
    if (!review || !review.hunks || review.hunks.length === 0) return;
    const hunk = review.hunks.shift();
    const ed = review.editor;
    const model = ed?.getModel();
    if (model && review.oldLinesChunk) {
      const start = hunk.startLine;
      const end = hunk.endLine;
      const origText = review.oldLinesChunk[hunk.hunkIndex] || '';
      ed.executeEdits('vfs-reject-hunk', [{
        range: new monaco.Range(start, 1, end, model.getLineMaxColumn(end)),
        text: origText
      }]);
    }
    if (review.hunks.length === 0) {
      rejectVfsFile(activePath);
    } else {
      updateVfsReviewBarUI(activePath);
      review.editor?.revealLineInCenter(review.hunks[0].startLine);
    }
  });

  // Action listeners for files
  bar.querySelector('#btn-vfs-bar-accept').addEventListener('click', () => {
    const activePath = getActiveTabPath();
    if (activePath && pendingVfsReviews.has(activePath)) {
      acceptVfsFile(activePath);
    } else if (pendingVfsReviews.size > 0) {
      acceptVfsFile(pendingVfsReviews.keys().next().value);
    }
  });

  bar.querySelector('#btn-vfs-bar-reject').addEventListener('click', () => {
    const activePath = getActiveTabPath();
    if (activePath && pendingVfsReviews.has(activePath)) {
      rejectVfsFile(activePath);
    } else if (pendingVfsReviews.size > 0) {
      rejectVfsFile(pendingVfsReviews.keys().next().value);
    }
  });

  bar.querySelector('#btn-vfs-bar-accept-all').addEventListener('click', () => {
    acceptAllVfsFiles();
  });

  bar.querySelector('#btn-vfs-bar-reject-all').addEventListener('click', () => {
    rejectAllVfsFiles();
  });

  // VFS review actions use the same editable, editor-scoped registry as Monaco.
  if (!window.__oxVfsAltKeysBound) {
    window.__oxVfsAltKeysBound = true;
    window.addEventListener('keydown', (e) => {
      const keybindingsModal = document.getElementById('modal-keybindings');
      if (keybindingsModal && keybindingsModal.style.display !== 'none') return;
      if (!editorFor(getActivePanel())?.hasTextFocus() || pendingVfsReviews.size === 0) return;
      const activePath = getActiveTabPath();
      const target = (activePath && findReviewKey(activePath)) || pendingVfsReviews.keys().next().value;
      if (!target) return;

      // Alt+Shift+Y / Alt+Shift+N: Accept or Reject the hunk at cursor
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === 'y' || k === 'n') {
          const rev = pendingVfsReviews.get(target);
          const lineNum = rev?.editor?.getPosition()?.lineNumber || 1;
          const pending = (rev?.segments || []).filter(s => s.type === 'hunk' && s.status === 'pending');
          const hit = pending.find(h => lineNum >= Math.max(1, h.startLine - 1) && lineNum <= h.endLine + 1) || pending[0];
          if (hit) {
            e.preventDefault();
            e.stopPropagation();
            if (k === 'y') acceptVfsHunk(target, hit.id);
            else rejectVfsHunk(target, hit.id);
            return;
          }
        }
      }

      const accept = comboMatches(getBinding('editor.acceptDiff')?.combo, e);
      const reject = comboMatches(getBinding('editor.rejectDiff')?.combo, e);
      if (!accept && !reject) return;
      e.preventDefault();
      if (accept) acceptVfsFile(target);
      else rejectVfsFile(target);
    }, true);
  }

  vfsReviewBarElement = bar;
  return bar;
}

function updateVfsReviewBarUI(targetPath = null) {
  const bar = ensureVfsReviewBar();
  if (pendingVfsReviews.size === 0) {
    bar.style.display = 'none';
    return;
  }

  bar.style.display = 'flex';
  const activePath = targetPath || getActiveTabPath() || pendingVfsReviews.keys().next().value;
  const review = pendingVfsReviews.get(activePath);

  const filenameEl = bar.querySelector('#vfs-bar-filename');
  const statsEl = bar.querySelector('#vfs-bar-stats');
  const countEl = bar.querySelector('#vfs-bar-total-count');
  const hunkControls = bar.querySelector('#vfs-hunk-controls');
  const hunkTag = bar.querySelector('#vfs-hunk-tag');

  if (countEl) countEl.textContent = String(pendingVfsReviews.size);

  if (review) {
    filenameEl.textContent = activePath.split(/[/\\]/).pop();
    statsEl.textContent = `+${review.addedCount} / -${review.deletedCount} lines`;
    if (review.hunks && review.hunks.length > 0) {
      if (hunkControls) hunkControls.style.display = 'flex';
      const cur = review.hunks[0];
      if (hunkTag) hunkTag.textContent = `Hunk 1 of ${review.hunks.length} (Ln ${cur.startLine}-${cur.endLine})`;
    } else if (hunkControls) {
      hunkControls.style.display = 'none';
    }
  } else {
    filenameEl.textContent = `${pendingVfsReviews.size} files modified`;
    statsEl.textContent = 'Review pending';
    if (hunkControls) hunkControls.style.display = 'none';
  }
}

function findReviewKey(filePath) {
  if (!filePath) return null;
  if (pendingVfsReviews.has(filePath)) return filePath;
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  for (const key of pendingVfsReviews.keys()) {
    const kNorm = key.replace(/\\/g, '/').toLowerCase();
    if (kNorm === norm || kNorm.endsWith('/' + norm) || norm.endsWith('/' + kNorm)) {
      return key;
    }
  }
  return null;
}

function clearReviewVisuals(review) {
  if (!review?.editor) return;
  if (review.decorations?.length) {
    try { review.editor.deltaDecorations(review.decorations, []); } catch (_) {}
  }
  if (review.viewZoneIds?.length) {
    try {
      review.editor.changeViewZones((accessor) => {
        for (const zid of review.viewZoneIds) accessor.removeZone(zid);
      });
    } catch (_) {}
  }
}

function computeLineDiffOps(oldLines, newLines) {
  // Guard against huge files (>1500x1500 DP); fall back to simple set diff
  if (oldLines.length * newLines.length > 1500000) {
    const oldSet = new Set(oldLines);
    const ops = [];
    for (let j = 0; j < newLines.length; j++) {
      ops.push({ type: oldSet.has(newLines[j]) ? 'equal' : 'add', line: newLines[j], newLineNum: j + 1 });
    }
    return ops;
  }

  const m = oldLines.length;
  const n = newLines.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'equal', line: newLines[j], newLineNum: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', line: oldLines[i], afterNewLine: j });
      i++;
    } else {
      ops.push({ type: 'add', line: newLines[j], newLineNum: j + 1 });
      j++;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', line: oldLines[i], afterNewLine: j });
    i++;
  }
  while (j < n) {
    ops.push({ type: 'add', line: newLines[j], newLineNum: j + 1 });
    j++;
  }
  return ops;
}

export function openInlineQuickEdit(ed) {
  const editor = ed || editors[getActivePanel()];
  const model = editor?.getModel();
  const activePath = getActiveTabPath();
  if (!editor || !model || !activePath) return;

  document.getElementById('ox-inline-edit-bar')?.remove();
  const sel = editor.getSelection();
  const startLine = sel?.startLineNumber || editor.getPosition()?.lineNumber || 1;
  const endLine = sel?.endLineNumber || startLine;
  const selectedText = sel && !sel.isEmpty() ? model.getValueInRange(sel) : '';

  const visPos = editor.getScrolledVisiblePosition({ lineNumber: startLine, column: 1 });
  const domRect = editor.getDomNode()?.getBoundingClientRect();
  const topPx = domRect ? Math.max(46, Math.min(window.innerHeight - 130, domRect.top + (visPos?.top ?? 40) - 72)) : 90;
  const leftPx = domRect ? Math.max(20, Math.min(window.innerWidth - 520, domRect.left + 44)) : 120;

  const bar = document.createElement('div');
  bar.id = 'ox-inline-edit-bar';
  bar.className = 'ox-inline-edit-bar';
  bar.style.top = `${topPx}px`;
  bar.style.left = `${leftPx}px`;
  const rangeLabel = startLine === endLine ? `Ln ${startLine}` : `Ln ${startLine}–${endLine}`;
  bar.innerHTML = `
    <div class="ox-inline-edit-top">
      <span class="ox-inline-edit-badge">✨ Orbital AI Quick Edit (${rangeLabel})</span>
      <span style="font-size:10px;opacity:0.7;">Enter to apply · Esc to cancel</span>
    </div>
    <div class="ox-inline-chips">
      <button type="button" class="ox-inline-chip" data-inst="Add TypeScript/JSDoc types and parameter docs">Add Types</button>
      <button type="button" class="ox-inline-chip" data-inst="Harden error handling with try/catch and validation">Harden Error Handling</button>
      <button type="button" class="ox-inline-chip" data-inst="Optimize performance and clean up control flow">Optimize</button>
      <button type="button" class="ox-inline-chip" data-inst="Write a concise unit test for this function">Write Unit Test</button>
    </div>
    <div class="ox-inline-edit-row">
      <input type="text" class="ox-inline-edit-input" placeholder="Describe edit or pick a quick action…" />
      <button type="button" class="btn btn-primary btn-sm ox-inline-edit-go">Apply</button>
    </div>`;
  document.body.appendChild(bar);

  const input = bar.querySelector('.ox-inline-edit-input');
  const goBtn = bar.querySelector('.ox-inline-edit-go');
  input?.focus();

  const initialOldContent = model.getValue();
  const inlineHistory = [];

  const submit = async (overrideInstruction = null) => {
    const instruction = (overrideInstruction || input?.value || '').trim();
    if (!instruction) return;
    if (goBtn) { goBtn.disabled = true; goBtn.textContent = 'Editing…'; }
    if (input) input.disabled = true;
    try {
      const baselineBefore = inlineHistory.length === 0 ? initialOldContent : model.getValue();
      const ctxStart = Math.max(1, startLine - 25);
      const ctxEnd = Math.min(model.getLineCount(), endLine + 25);
      const surrounding = model.getValueInRange({
        startLineNumber: ctxStart,
        startColumn: 1,
        endLineNumber: ctxEnd,
        endColumn: model.getLineMaxColumn(ctxEnd),
      });
      const markers = monaco.editor.getModelMarkers({ resource: model.uri })
        .filter(m => m.startLineNumber >= ctxStart && m.startLineNumber <= ctxEnd)
        .map(m => `Line ${m.startLineNumber}: ${m.message}`)
        .join('\n');

      const prompt = [
        `Edit \`${activePath}\` (${rangeLabel}) per this instruction: ${instruction}`,
        selectedText && inlineHistory.length === 0 ? `Selected code:\n\`\`\`\n${selectedText}\n\`\`\`` : '',
        `Current code block (lines ${ctxStart}-${ctxEnd}):\n\`\`\`\n${surrounding}\n\`\`\``,
        markers ? `Active LSP diagnostics:\n${markers}` : '',
        `Return ONLY the complete updated code block for lines ${ctxStart}-${ctxEnd} inside a single fenced code block.`,
      ].filter(Boolean).join('\n\n');

      const { Channel } = await import('@tauri-apps/api/core');
      const ch = new Channel();
      const messages = [
        { role: 'system', content: 'You are a precise code editor. Output ONLY the replacement code for the requested line range in a single fenced code block, with zero commentary.' },
        ...inlineHistory,
        { role: 'user', content: prompt },
      ];
      const resp = await invoke('agent_dispatch_turn', {
        provider: state.ai.provider,
        apiKey: state.ai.keys[state.ai.provider] || state.ai.apiKey || '',
        model: state.ai.model,
        baseUrl: state.ai.provider === 'ollama' ? state.ai.endpoint : (state.ai.openaiBaseUrl || null),
        messages,
        options: { temperature: 0.1 },
        turnId: `inline_${Date.now()}`,
        onEvent: ch,
      });
      const raw = String(resp?.content || '');
      const m = raw.match(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/);
      const replacement = (m ? m[1] : raw).replace(/\n$/, '');
      if (!replacement.trim()) throw new Error('Empty AI response');

      inlineHistory.push({ role: 'user', content: instruction });
      inlineHistory.push({ role: 'assistant', content: `\`\`\`\n${replacement}\n\`\`\`` });

      const allLines = baselineBefore.split('\n');
      const updatedContent = [
        ...allLines.slice(0, ctxStart - 1),
        ...replacement.split('\n'),
        ...allLines.slice(ctxEnd),
      ].join('\n');

      await invoke('record_file_baseline_snapshot', { path: activePath }).catch(() => {});
      await invoke('vfs_write_file', { path: activePath, content: updatedContent }).catch(() => {});
      showVfsFileReview(activePath, initialOldContent, updatedContent, { status: 'Modified' });

      // Transition into Multi-Turn Refinement state inside the floating bar
      if (input) {
        input.value = '';
        input.disabled = false;
        input.placeholder = 'Refine further (e.g. "make it async") or Accept Diff…';
        input.focus();
      }
      if (goBtn) { goBtn.disabled = false; goBtn.textContent = 'Refine'; }
      if (!bar.querySelector('.ox-inline-refine-actions')) {
        const refRow = document.createElement('div');
        refRow.className = 'ox-inline-refine-actions';
        refRow.innerHTML = `
          <button type="button" class="btn btn-sm ox-inline-accept">✓ Accept Diff</button>
          <button type="button" class="btn btn-sm ox-inline-reject">✕ Reject Diff</button>
        `;
        refRow.querySelector('.ox-inline-accept')?.addEventListener('click', () => {
          bar.remove();
          acceptVfsFile(activePath);
        });
        refRow.querySelector('.ox-inline-reject')?.addEventListener('click', () => {
          bar.remove();
          rejectVfsFile(activePath, { oldContent: initialOldContent, isNew: false });
        });
        bar.appendChild(refRow);
      }
    } catch (err) {
      const { showToast } = await import('../services/notifications.js');
      showToast(`Quick Edit failed: ${err}`, 'error', 3000);
      if (goBtn) { goBtn.disabled = false; goBtn.textContent = 'Apply'; }
      if (input) input.disabled = false;
    }
  };

  bar.querySelectorAll('.ox-inline-chip').forEach(chip => {
    chip.addEventListener('click', () => submit(chip.dataset.inst));
  });
  goBtn?.addEventListener('click', () => submit());
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { e.preventDefault(); bar.remove(); editor.focus(); }
  });
}

function buildDiffSegments(ops) {
  const rawRuns = [];
  for (const op of ops) {
    const kind = op.type === 'equal' ? 'equal' : 'edit';
    const last = rawRuns[rawRuns.length - 1];
    if (last && last.kind === kind) {
      last.ops.push(op);
    } else {
      rawRuns.push({ kind, ops: [op] });
    }
  }

  const merged = [];
  for (let i = 0; i < rawRuns.length; i++) {
    const run = rawRuns[i];
    if (
      run.kind === 'equal' &&
      run.ops.length < 3 &&
      merged.length > 0 &&
      merged[merged.length - 1].kind === 'edit' &&
      i + 1 < rawRuns.length &&
      rawRuns[i + 1].kind === 'edit'
    ) {
      merged[merged.length - 1].ops.push(...run.ops);
    } else if (run.kind === 'edit' && merged.length > 0 && merged[merged.length - 1].kind === 'edit') {
      merged[merged.length - 1].ops.push(...run.ops);
    } else {
      merged.push(run);
    }
  }

  let hunkIdx = 0;
  const segments = [];
  for (const run of merged) {
    if (run.kind === 'equal') {
      segments.push({ type: 'equal', lines: run.ops.map(o => o.line) });
    } else {
      hunkIdx++;
      const oldLines = [];
      const newLines = [];
      for (const o of run.ops) {
        if (o.type === 'equal') {
          oldLines.push(o.line);
          newLines.push(o.line);
        } else if (o.type === 'del') {
          oldLines.push(o.line);
        } else if (o.type === 'add') {
          newLines.push(o.line);
        }
      }
      segments.push({
        type: 'hunk',
        id: `hunk-${hunkIdx}`,
        hunkNumber: hunkIdx,
        status: 'pending',
        ops: run.ops,
        oldLines,
        newLines,
        startLine: 1,
        endLine: 1,
      });
    }
  }
  return segments;
}

function recomposeFromSegments(segments) {
  const outLines = [];
  let currentLine = 1;
  for (const seg of segments) {
    if (seg.type === 'equal') {
      outLines.push(...seg.lines);
      currentLine += seg.lines.length;
    } else {
      const emitted = seg.status === 'rejected' ? seg.oldLines : seg.newLines;
      seg.startLine = currentLine;
      seg.endLine = Math.max(currentLine, currentLine + emitted.length - 1);
      outLines.push(...emitted);
      currentLine += emitted.length;
    }
  }
  return outLines.join('\n');
}

function renderVfsReviewDecorations(review) {
  if (!review?.editor) return;
  clearReviewVisuals(review);
  const ed = review.editor;
  const segments = review.segments || [];
  const totalHunks = segments.filter(s => s.type === 'hunk').length;
  const decorations = [];
  const viewZoneSpecs = [];

  recomposeFromSegments(segments);

  let cursorLine = 1;
  for (const seg of segments) {
    if (seg.type === 'equal') {
      cursorLine += seg.lines.length;
      continue;
    }
    const emitted = seg.status === 'rejected' ? seg.oldLines : seg.newLines;
    if (seg.status !== 'pending') {
      cursorLine += emitted.length;
      continue;
    }

    const hunkStart = cursorLine;
    let localLine = cursorLine;
    let activeDelBlock = null;
    const hunkDelBlocks = [];

    for (const op of seg.ops) {
      if (op.type === 'del') {
        if (activeDelBlock && activeDelBlock.afterLine === localLine - 1) {
          activeDelBlock.lines.push(op.line);
        } else {
          activeDelBlock = { afterLine: localLine - 1, lines: [op.line] };
          hunkDelBlocks.push(activeDelBlock);
        }
      } else if (op.type === 'add') {
        activeDelBlock = null;
        decorations.push({
          range: new monaco.Range(localLine, 1, localLine, 1),
          options: {
            isWholeLine: true,
            className: 'inline-diff-add',
            linesDecorationsClassName: 'inline-diff-add-gutter',
            overviewRuler: { color: '#30d158', position: monaco.editor.OverviewRulerPosition.Right },
          },
        });
        localLine++;
      } else {
        activeDelBlock = null;
        localLine++;
      }
    }

    const lensNode = document.createElement('div');
    lensNode.className = 'ox-hunk-lens';
    lensNode.innerHTML = `
      <span class="ox-hunk-badge">Hunk ${seg.hunkNumber} of ${totalHunks}</span>
      <button type="button" class="ox-hunk-btn ox-hunk-accept" title="Accept this hunk (Alt+Shift+Y)">✓ Accept Hunk</button>
      <button type="button" class="ox-hunk-btn ox-hunk-reject" title="Reject this hunk (Alt+Shift+N)">✕ Reject Hunk</button>
    `;
    lensNode.querySelector('.ox-hunk-accept')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      acceptVfsHunk(review.filePath, seg.id);
    });
    lensNode.querySelector('.ox-hunk-reject')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      rejectVfsHunk(review.filePath, seg.id);
    });
    viewZoneSpecs.push({
      afterLineNumber: Math.max(0, hunkStart - 1),
      heightInPx: 26,
      domNode: lensNode,
      suppressMouseDown: false,
    });

    for (const blk of hunkDelBlocks) {
      const domNode = document.createElement('div');
      domNode.className = 'inline-diff-del-zone';
      for (const l of blk.lines) {
        const lineEl = document.createElement('div');
        lineEl.className = 'inline-diff-del-zone-line';
        lineEl.textContent = `- ${l}`;
        domNode.appendChild(lineEl);
      }
      viewZoneSpecs.push({
        afterLineNumber: Math.max(0, blk.afterLine),
        heightInLines: blk.lines.length,
        domNode,
        suppressMouseDown: true,
      });
    }

    cursorLine += emitted.length;
  }

  const viewZoneIds = [];
  if (viewZoneSpecs.length > 0) {
    ed.changeViewZones((accessor) => {
      for (const spec of viewZoneSpecs) {
        viewZoneIds.push(accessor.addZone(spec));
      }
    });
  }

  review.decorations = ed.deltaDecorations([], decorations);
  review.viewZoneIds = viewZoneIds;
  review.hunks = segments.filter(s => s.type === 'hunk' && s.status === 'pending');
}

export async function acceptVfsHunk(filePath, hunkId) {
  const rk = findReviewKey(filePath);
  const review = rk ? pendingVfsReviews.get(rk) : null;
  if (!review) return;
  const hunk = (review.segments || []).find(s => s.type === 'hunk' && s.id === hunkId);
  if (!hunk) return;
  hunk.status = 'accepted';

  const remaining = (review.segments || []).filter(s => s.type === 'hunk' && s.status === 'pending');
  if (remaining.length === 0) {
    const composed = recomposeFromSegments(review.segments);
    await acceptVfsFile(review.filePath, { newContent: composed });
    return;
  }
  renderVfsReviewDecorations(review);
  updateVfsReviewBarUI(review.filePath);
}

export async function rejectVfsHunk(filePath, hunkId) {
  const rk = findReviewKey(filePath);
  const review = rk ? pendingVfsReviews.get(rk) : null;
  if (!review) return;
  const hunk = (review.segments || []).find(s => s.type === 'hunk' && s.id === hunkId);
  if (!hunk) return;
  hunk.status = 'rejected';

  const allHunks = (review.segments || []).filter(s => s.type === 'hunk');
  const allRejected = allHunks.length > 0 && allHunks.every(s => s.status === 'rejected');
  if (allRejected) {
    await rejectVfsFile(review.filePath, { oldContent: review.oldContent, isNew: review.isNew });
    return;
  }

  const partialContent = recomposeFromSegments(review.segments);
  const model = review.editor?.getModel() || editorModels.get(review.filePath);
  if (model) {
    applyContentVersionLocked(model, partialContent);
  }
  review.newContent = partialContent;

  try {
    const { invoke } = await import('../services/tauri.js');
    await invoke('vfs_write_file', { path: review.filePath, content: partialContent }).catch(async () => {
      await invoke('save_file', {
        path: review.filePath,
        content: partialContent,
        description: 'Partial hunk rejection sync',
      });
    });
  } catch (_) {}

  const remaining = allHunks.filter(s => s.status === 'pending');
  if (remaining.length === 0) {
    await acceptVfsFile(review.filePath, { newContent: partialContent });
    return;
  }
  renderVfsReviewDecorations(review);
  updateVfsReviewBarUI(review.filePath);
}

export function showVfsFileReview(filePath, oldContent, newContent, diff = null) {
  const filename = filePath.split(/[/\\]/).pop();
  const isNew = Boolean(diff?.status === 'Created' || (!oldContent && diff?.original_content == null));

  openFileInTab({
    name: filename,
    path: filePath,
    content: newContent,
    language: detectLanguage(filename),
  });

  const ed = editors[getActivePanel()];
  const model = ed?.getModel();
  if (!ed || !model) return;

  const existingKey = findReviewKey(filePath);
  if (existingKey) {
    clearReviewVisuals(pendingVfsReviews.get(existingKey));
  }

  const oldLines = (oldContent || '') === '' ? [] : (oldContent || '').split('\n');
  const newLines = (newContent || '').split('\n');
  const ops = computeLineDiffOps(oldLines, newLines);
  const segments = buildDiffSegments(ops);
  const addedCount = ops.filter(o => o.type === 'add').length;
  const deletedCount = ops.filter(o => o.type === 'del').length;

  const reviewObj = {
    filePath,
    oldContent: oldContent || '',
    newContent: newContent || '',
    isNew,
    versionId: model.getVersionId(),
    decorations: [],
    viewZoneIds: [],
    editor: ed,
    addedCount,
    deletedCount,
    segments,
    hunks: [],
    oldLinesChunk: [oldContent || ''],
  };

  pendingVfsReviews.set(filePath, reviewObj);
  renderVfsReviewDecorations(reviewObj);

  if (reviewObj.decorations.length > 0) {
    const firstHunk = segments.find(s => s.type === 'hunk');
    if (firstHunk) ed.revealLineInCenter(firstHunk.startLine);
  }

  updateVfsReviewBarUI(filePath);
}

export function closeDeletedFileTabs(filePath) {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  for (const pnl of ['left', 'right']) {
    const p = panelState(pnl);
    const matching = p.tabs.filter(t => {
      const tNorm = (t.path || '').replace(/\\/g, '/').toLowerCase();
      return tNorm === norm || tNorm.endsWith('/' + norm) || norm.endsWith('/' + tNorm);
    });
    for (const tab of matching) {
      closeTabInternal(tab.id, pnl, { force: true });
    }
  }
  const model = editorModels.get(filePath);
  if (model) {
    try { model.dispose(); } catch (_) {}
    editorModels.delete(filePath);
  }
}

export async function acceptVfsFile(filePath, fallbackMeta = null) {
  const reviewKey = findReviewKey(filePath);
  const review = reviewKey ? pendingVfsReviews.get(reviewKey) : null;
  if (review) {
    clearReviewVisuals(review);
  }

  const { invoke } = await import('../services/tauri.js');
  try {
    const summary = await invoke('vfs_commit_file', { path: filePath });
    const committedAny = (summary?.committed_files?.length || 0) + (summary?.created_files?.length || 0) + (summary?.deleted_files?.length || 0);
    const contentToSave = review?.newContent ?? fallbackMeta?.newContent;
    if (committedAny === 0 && typeof contentToSave === 'string') {
      await invoke('save_file', {
        path: filePath,
        content: contentToSave,
        description: 'Accepted AI Changes via VFS Review'
      });
    }
    invoke('log_app_audit_event', {
      category: 'VFS',
      action: 'Accepted VFS file change',
      details: filePath,
      flushImmediately: true,
    }).catch(() => {});
    window.dispatchEvent(new CustomEvent('orbital:vfs-reviewed', { detail: { path: filePath, action: 'accepted' } }));
  } catch (e) {
    console.error('VFS accept error:', e);
    const { showToast } = await import('../services/notifications.js');
    showToast(`Accept failed for ${filePath.split(/[/\\]/).pop()}: ${e}`, 'error', 3200);
    return;
  }

  // Mark open tab clean so user isn't prompted with unsaved state
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  for (const pnl of ['left', 'right']) {
    const p = panelState(pnl);
    const tab = p.tabs.find(t => {
      const tNorm = (t.path || '').replace(/\\/g, '/').toLowerCase();
      return tNorm === norm || tNorm.endsWith('/' + norm) || norm.endsWith('/' + tNorm);
    });
    if (tab) {
      tab.originalContent = tab.content;
      tab.isDirty = false;
      tabDirtyMap.set(tab.id, false);
    }
  }
  renderTabs('left');
  renderTabs('right');

  if (reviewKey) pendingVfsReviews.delete(reviewKey);
  if (typeof contentToSave === 'string') {
    import('../services/state-sync.js').then(s => s.trackAcceptedAiEdit?.(filePath, contentToSave)).catch(() => {});
  }
  updateVfsReviewBarUI();
  import('../services/changed-files.js').then(c => c.resolveFileMutation(filePath)).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:vfs-file-resolved', { detail: { path: filePath, action: 'accepted' } }));
  import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:git-status-changed'));
  const { showToast } = await import('../services/notifications.js');
  showToast(`Accepted changes in ${filePath.split(/[/\\]/).pop()}`, 'success', 2200);
}

export async function rejectVfsFile(filePath, fallbackMeta = null) {
  const reviewKey = findReviewKey(filePath);
  const review = reviewKey ? pendingVfsReviews.get(reviewKey) : null;
  if (review) {
    clearReviewVisuals(review);
  }

  const { invoke } = await import('../services/tauri.js');
  let originalContent = review ? review.oldContent : (fallbackMeta?.oldContent ?? null);
  let isNew = review ? review.isNew : (fallbackMeta?.isNew ?? null);

  if (originalContent === null && isNew === null) {
    try {
      const diffs = await invoke('vfs_get_pending_diffs');
      const norm = filePath.replace(/\\/g, '/').toLowerCase();
      const match = Array.isArray(diffs) ? diffs.find(d => (d.path || '').replace(/\\/g, '/').toLowerCase() === norm || norm.endsWith('/' + (d.path || '').replace(/\\/g, '/').toLowerCase())) : null;
      if (match) {
        originalContent = match.original_content ?? null;
        isNew = match.status === 'Created';
      }
    } catch (_) {}
  }

  let revertRes = null;
  try {
    revertRes = await invoke('revert_file_to_baseline', {
      path: filePath,
      originalContent: originalContent,
      isNew: isNew
    });
    invoke('log_app_audit_event', {
      category: 'VFS',
      action: 'Rejected VFS file change',
      details: filePath,
      flushImmediately: true,
    }).catch(() => {});
    window.dispatchEvent(new CustomEvent('orbital:vfs-reviewed', { detail: { path: filePath, action: 'rejected' } }));
  } catch (e) {
    console.error('VFS reject error:', e);
    try { await invoke('vfs_rollback_file', { path: filePath }); } catch (_) {}
  }

  invoke('record_user_rejection_feedback', {
    filePath,
    action: isNew ? 'rejected newly created file' : 'rejected',
    rejectedContent: String(review?.newContent ?? fallbackMeta?.newContent ?? ''),
    preferredContent: typeof originalContent === 'string' ? originalContent : null,
  }).catch(() => {});

  if (revertRes?.deleted || isNew) {
    closeDeletedFileTabs(filePath);
  } else if (typeof originalContent === 'string') {
    const model = editorModels.get(filePath) || (review?.editor || editors[getActivePanel()])?.getModel();
    if (model) applyContentVersionLocked(model, originalContent);
    const norm = filePath.replace(/\\/g, '/').toLowerCase();
    for (const pnl of ['left', 'right']) {
      const p = panelState(pnl);
      const tab = p.tabs.find(t => {
        const tNorm = (t.path || '').replace(/\\/g, '/').toLowerCase();
        return tNorm === norm || tNorm.endsWith('/' + norm) || norm.endsWith('/' + tNorm);
      });
      if (tab) {
        tab.content = originalContent;
        tab.originalContent = originalContent;
        tab.isDirty = false;
        tabDirtyMap.set(tab.id, false);
      }
    }
    renderTabs('left');
    renderTabs('right');
  }

  if (reviewKey) pendingVfsReviews.delete(reviewKey);
  if (typeof contentToSave === 'string') {
    import('../services/state-sync.js').then(s => s.trackAcceptedAiEdit?.(filePath, contentToSave)).catch(() => {});
  }
  updateVfsReviewBarUI();
  import('../services/changed-files.js').then(c => c.resolveFileMutation(filePath)).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:vfs-file-resolved', { detail: { path: filePath, action: 'rejected' } }));
  import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:git-status-changed'));
  const { showToast } = await import('../services/notifications.js');
  showToast(
    (revertRes?.deleted || isNew)
      ? `Rejected & deleted new file ${filePath.split(/[/\\]/).pop()}`
      : `Rejected changes in ${filePath.split(/[/\\]/).pop()}`,
    'info',
    2200
  );
}

export async function acceptAllVfsFiles(extraPaths = []) {
  const paths = new Set(Array.from(pendingVfsReviews.keys()));
  if (Array.isArray(extraPaths)) {
    for (const p of extraPaths) {
      if (typeof p === 'string' && p.trim()) paths.add(p);
    }
  }
  for (const path of paths) {
    await acceptVfsFile(path);
  }
  try {
    const { commitVfsAll } = await import('../services/tauri.js');
    await commitVfsAll();
  } catch (_) {}
  import('../services/changed-files.js').then(c => c.clearSessionChangedFiles()).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:vfs-file-resolved', { detail: { all: true, action: 'accepted' } }));
  import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:git-status-changed'));
  const { showToast } = await import('../services/notifications.js');
  showToast('Accepted all pending file changes', 'success', 2500);
}

export async function rejectAllVfsFiles(extraFiles = []) {
  const { invoke } = await import('../services/tauri.js');
  const fallbackPaths = new Set(Array.from(pendingVfsReviews.keys()));
  if (Array.isArray(extraFiles)) {
    for (const item of extraFiles) {
      const p = typeof item === 'string' ? item : item?.path;
      if (typeof p === 'string' && p.trim()) fallbackPaths.add(p);
    }
  }

  // 1. Authoritative Rust rollback: reverts both Dev VFS shadow AND AgentPro disk writes using pre-edit baselines
  let revertedList = [];
  try {
    const res = await invoke('reject_all_turn_changes', {
      fallbackPaths: Array.from(fallbackPaths)
    });
    if (Array.isArray(res?.reverted_files)) {
      revertedList = res.reverted_files;
    }
  } catch (e) {
    console.warn('[rejectAllVfsFiles] reject_all_turn_changes failed:', e);
  }

  // 2. Sync Monaco models & close newly created file tabs for all Rust-reverted files
  for (const item of revertedList) {
    const fPath = item?.path;
    if (!fPath) continue;
    const rk = findReviewKey(fPath);
    const revSnapshot = rk ? pendingVfsReviews.get(rk) : null;
    if (rk) {
      if (revSnapshot) clearReviewVisuals(revSnapshot);
      pendingVfsReviews.delete(rk);
    }
    invoke('record_user_rejection_feedback', {
      filePath: fPath,
      action: item.action === 'deleted' ? 'rejected all (deleted new file)' : 'rejected all',
      rejectedContent: String(revSnapshot?.newContent || ''),
      preferredContent: typeof item.content === 'string' ? item.content : null,
    }).catch(() => {});
    if (item.action === 'deleted') {
      closeDeletedFileTabs(fPath);
    } else if (typeof item.content === 'string') {
      const model = editorModels.get(fPath);
      if (model) applyContentVersionLocked(model, item.content);
      const norm = fPath.replace(/\\/g, '/').toLowerCase();
      for (const pnl of ['left', 'right']) {
        const p = panelState(pnl);
        const tab = p.tabs.find(t => {
          const tNorm = (t.path || '').replace(/\\/g, '/').toLowerCase();
          return tNorm === norm || tNorm.endsWith('/' + norm) || norm.endsWith('/' + tNorm);
        });
        if (tab) {
          tab.content = item.content;
          tab.originalContent = item.content;
          tab.isDirty = false;
          tabDirtyMap.set(tab.id, false);
        }
      }
      renderTabs('left');
      renderTabs('right');
    }
  }

  // 3. Fallback for any remaining open review entries not already cleared
  const remainingPaths = Array.from(pendingVfsReviews.keys());
  for (const path of remainingPaths) {
    await rejectVfsFile(path);
  }
  try {
    const remaining = await invoke('vfs_get_pending_diffs').catch(() => []);
    if (Array.isArray(remaining)) {
      for (const d of remaining) {
        await rejectVfsFile(d.path, {
          oldContent: d.original_content ?? null,
          isNew: d.status === 'Created'
        });
      }
    }
    const { rollbackVfsAll } = await import('../services/tauri.js');
    await rollbackVfsAll();
  } catch (_) {}

  updateVfsReviewBarUI();
  import('../services/changed-files.js').then(c => c.clearSessionChangedFiles()).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:vfs-file-resolved', { detail: { all: true, action: 'rejected' } }));
  import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:git-status-changed'));
  const { showToast } = await import('../services/notifications.js');
  showToast(`Rejected & reverted ${Math.max(revertedList.length, fallbackPaths.size)} file change(s)`, 'info', 2500);
}

export function syncRestoredFilesInMonaco(restoredFiles = []) {
  if (Array.isArray(restoredFiles)) {
    for (const f of restoredFiles) {
      if (!f?.path) continue;
      if (f.action === 'deleted') {
        closeDeletedFileTabs(f.path);
      } else if (typeof f.content === 'string') {
        const model = editorModels.get(f.path);
        if (model) applyContentVersionLocked(model, f.content);
        const norm = f.path.replace(/\\/g, '/').toLowerCase();
        for (const pnl of ['left', 'right']) {
          const p = panelState(pnl);
          const tab = p.tabs.find(t => {
            const tNorm = (t.path || '').replace(/\\/g, '/').toLowerCase();
            return tNorm === norm || tNorm.endsWith('/' + norm) || norm.endsWith('/' + tNorm);
          });
          if (tab) {
            tab.content = f.content;
            tab.originalContent = f.content;
            tab.isDirty = false;
            tabDirtyMap.set(tab.id, false);
          }
        }
      }
    }
  }
  for (const rev of pendingVfsReviews.values()) {
    clearReviewVisuals(rev);
  }
  pendingVfsReviews.clear();
  updateVfsReviewBarUI();
  renderTabs('left');
  renderTabs('right');
}

export function hasPendingVfsReviews() {
  return pendingVfsReviews.size > 0;
}

export function previewVfsDiff(diff, onCommit, onRollback) {
  if (!diff) return;
  const filePath = diff.path;
  const oldContent = diff.original_content ?? '';
  const newContent = diff.shadow_content ?? '';

  // Show in-editor transactional review instead of blocking modal
  showVfsFileReview(filePath, oldContent, newContent, diff);
}

export function openDiffModal(filePath, oldContent, newContent, onAccept, onReject) {
  showVfsFileReview(filePath, oldContent, newContent);
}

// ---------------------------------------------------------------------------
// F2 — Workspace-Wide Smart Symbol Rename (LSP + Boundary Scan + VFS Diffs)
// ---------------------------------------------------------------------------
export async function openWorkspaceRenameOverlay(ed) {
  const editor = ed || editors[getActivePanel()];
  const model = editor?.getModel();
  const activePath = getActiveTabPath();
  if (!editor || !model || !activePath) return;

  const pos = editor.getPosition();
  const wordInfo = pos ? model.getWordAtPosition(pos) : null;
  const oldName = wordInfo?.word || '';
  if (!oldName) {
    const { showToast } = await import('../services/notifications.js');
    showToast('Place the cursor on a symbol identifier to rename across workspace', 'info', 2200);
    return;
  }

  document.getElementById('ox-refactor-rename-bar')?.remove();
  const visPos = editor.getScrolledVisiblePosition({ lineNumber: pos.lineNumber, column: pos.column });
  const domRect = editor.getDomNode()?.getBoundingClientRect();
  const topPx = domRect ? Math.max(46, Math.min(window.innerHeight - 170, domRect.top + (visPos?.top ?? 40) - 68)) : 96;
  const leftPx = domRect ? Math.max(20, Math.min(window.innerWidth - 490, domRect.left + Math.max(36, (visPos?.left ?? 48) - 24))) : 120;

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const bar = document.createElement('div');
  bar.id = 'ox-refactor-rename-bar';
  bar.className = 'ox-refactor-rename-bar';
  bar.style.top = `${topPx}px`;
  bar.style.left = `${leftPx}px`;
  bar.innerHTML = `
    <div class="ox-refactor-hdr">
      <span class="ox-refactor-title">Rename Symbol Across Workspace</span>
      <span class="ox-refactor-old"><code>${esc(oldName)}</code> · Ln ${pos.lineNumber}</span>
      <button type="button" class="ox-refactor-close" title="Cancel (Esc)">✕</button>
    </div>
    <div class="ox-refactor-row">
      <input type="text" class="ox-refactor-input" value="${esc(oldName)}" aria-label="New symbol name" spellcheck="false" />
      <button type="button" class="btn btn-primary btn-sm ox-refactor-apply" disabled>Stage VFS Diff</button>
    </div>
    <div class="ox-refactor-meta">
      <span class="ox-refactor-status is-neutral">Type a new identifier name…</span>
    </div>
    <div class="ox-refactor-files"></div>
  `;
  document.body.appendChild(bar);

  const input = bar.querySelector('.ox-refactor-input');
  const applyBtn = bar.querySelector('.ox-refactor-apply');
  const statusEl = bar.querySelector('.ox-refactor-status');
  const filesEl = bar.querySelector('.ox-refactor-files');
  const closeBtn = bar.querySelector('.ox-refactor-close');

  const closeOverlay = () => {
    bar.remove();
    editor.focus();
  };

  closeBtn?.addEventListener('click', closeOverlay);

  let previewTimer = null;
  let previewSeq = 0;

  const runPreview = async () => {
    const newName = (input?.value || '').trim();
    const seq = ++previewSeq;
    if (!newName || newName === oldName) {
      if (applyBtn) applyBtn.disabled = true;
      if (statusEl) {
        statusEl.className = 'ox-refactor-status is-neutral';
        statusEl.textContent = newName === oldName ? 'Enter a different symbol name' : 'Identifier cannot be empty';
      }
      if (filesEl) filesEl.innerHTML = '';
      return;
    }

    try {
      const { invoke } = await import('../services/tauri.js');
      const res = await invoke('refactor_preview_symbol_rename', {
        filePath: activePath,
        line: pos.lineNumber,
        oldName,
        newName,
      });
      if (seq !== previewSeq || !bar.isConnected) return;

      const refs = res.totalOccurrences ?? 0;
      const filesCount = res.filesAffected ?? 0;
      if (applyBtn) applyBtn.disabled = refs === 0;
      if (statusEl) {
        statusEl.className = refs > 0 ? 'ox-refactor-status is-ready' : 'ox-refactor-status is-neutral';
        statusEl.textContent = refs > 0
          ? `${refs} reference${refs === 1 ? '' : 's'} across ${filesCount} file${filesCount === 1 ? '' : 's'}${res.usedLsp ? ' · LSP' : ''}`
          : '0 matching references found';
      }
      if (filesEl) {
        const list = Array.isArray(res.files) ? res.files : [];
        filesEl.innerHTML = list.slice(0, 6).map((f) => {
          const base = String(f.filePath || '').split(/[\\/]/).pop() || f.filePath;
          const impBadge = f.importUpdated ? '<span class="ox-refactor-imp">import</span>' : '';
          return `<span class="ox-refactor-file-chip" title="${esc(f.filePath)}">${esc(base)} <em>(${f.occurrencesCount})</em>${impBadge}</span>`;
        }).join('') + (list.length > 6 ? `<span class="ox-refactor-more">+${list.length - 6} more</span>` : '');
      }
    } catch (err) {
      if (seq !== previewSeq || !bar.isConnected) return;
      if (applyBtn) applyBtn.disabled = true;
      if (statusEl) {
        statusEl.className = 'ox-refactor-status is-error';
        statusEl.textContent = String(err).replace(/^\[ENGINE:REFACTOR\]\s*/i, '');
      }
      if (filesEl) filesEl.innerHTML = '';
    }
  };

  const applyRename = async () => {
    const newName = (input?.value || '').trim();
    if (!newName || newName === oldName) return;
    if (applyBtn) {
      applyBtn.disabled = true;
      applyBtn.textContent = 'Staging…';
    }
    try {
      const { invoke } = await import('../services/tauri.js');
      const { showToast } = await import('../services/notifications.js');
      const res = await invoke('refactor_apply_symbol_rename', {
        filePath: activePath,
        line: pos.lineNumber,
        oldName,
        newName,
      });

      const list = Array.isArray(res.files) ? res.files : [];
      for (const fc of list) {
        if (fc?.filePath && typeof fc.newContent === 'string') {
          showVfsFileReview(fc.filePath, fc.oldContent || '', fc.newContent, {
            path: fc.filePath,
            status: 'Modified',
            original_content: fc.oldContent || '',
            shadow_content: fc.newContent,
          });
        }
      }
      closeOverlay();
      showToast(
        `Staged rename '${oldName}' → '${newName}' (${res.totalOccurrences || 0} refs across ${res.filesAffected || 0} files). Accept (Alt+Y) or Reject All (Alt+N).`,
        'success',
        3600
      );
    } catch (err) {
      if (applyBtn) {
        applyBtn.disabled = false;
        applyBtn.textContent = 'Stage VFS Diff';
      }
      if (statusEl) {
        statusEl.className = 'ox-refactor-status is-error';
        statusEl.textContent = String(err).replace(/^\[ENGINE:REFACTOR\]\s*/i, '');
      }
    }
  };

  input?.addEventListener('input', () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(runPreview, 130);
  });
  input?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeOverlay();
    } else if (ev.key === 'Enter' && !applyBtn?.disabled) {
      ev.preventDefault();
      applyRename();
    }
  });
  applyBtn?.addEventListener('click', applyRename);

  input?.focus();
  input?.select();
}
