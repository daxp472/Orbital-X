// ==========================================================================
// Orbital X — Professional Integrated Terminal (terminal.js)
//
// E1  Multi-tab sessions with inline rename + shell-type color dots
// E2  Profile selector (PowerShell / cmd / Git Bash / WSL / custom) on "+"
// E3  Split terminal (two side-by-side pane groups with resizer)
// E4  Font/appearance settings applied live (family, size, line height,
//     cursor style, blink, scrollback)
// E5  Full ANSI parser: 16 + bright + 256-color fg/bg, bold, italic,
//     underline, strikethrough, reset  →  parseAnsiToHtml(text)
// E6  Copy/Paste context menu + Ctrl+Shift+C/V, Ctrl+A select all
// E7  In-terminal search (Ctrl+F) with highlight + prev/next navigation
// E8  Working-directory breadcrumb parsed from the live prompt
// E9  Ctrl+R searchable history picker
// E10 Link detection: URLs open the browser, file paths open the editor
// ==========================================================================

import { invoke } from '../services/tauri.js';
import { state } from '../state/store.js';
import { showToast } from '../services/notifications.js';
import { comboMatches, getBinding } from '../services/keybindings.js';
import {
  clampTerminalSplitRatio,
  DEFAULT_TERMINAL_SPLIT_RATIO,
  NARROW_TERMINAL_SPLIT_RATIO,
  normalizeTerminalSplitRatio,
} from '../utils/terminal-layout.js';

const STORAGE_KEY_CMD_HISTORY = 'orbital_cmd_history';
const MAX_CMD_HISTORY = 50;
let globalCmdHistory = [];
let cmdHistoryIndex = -1;

// --- E2: terminal profiles ------------------------------------------------

const SHELL_PROFILES = [
  { id: 'powershell', label: 'PowerShell', shell: 'powershell.exe', dot: 'var(--accent-blue)', os: 'windows' },
  { id: 'cmd', label: 'Command Prompt', shell: 'cmd.exe', dot: 'var(--accent-orange)', os: 'windows' },
  { id: 'gitbash', label: 'Git Bash', shell: 'C:\\Program Files\\Git\\bin\\bash.exe', dot: 'var(--accent-green)', os: 'windows' },
  { id: 'wsl', label: 'WSL', shell: 'wsl.exe', dot: 'var(--accent-green)', os: 'windows' },
  { id: 'sh', label: 'sh (Unix)', shell: 'sh', dot: 'var(--accent-green)', os: 'unix' },
];

function isWindows() { return navigator.userAgent.includes('Windows'); }

function defaultProfiles() {
  return isWindows()
    ? SHELL_PROFILES.filter(p => p.os === 'windows').map(p => p.id)
    : SHELL_PROFILES.filter(p => p.os === 'unix').map(p => p.id);
}

function loadTerminalSettings() {
  state.settings.terminal = {
    fontFamily: "'JetBrains Mono', 'Cascadia Code', monospace",
    fontSize: 13,
    lineHeight: 1.5,
    cursorStyle: 'block',   // block | underline | bar
    cursorBlink: true,
    scrollback: 1000,
    ...(state.settings.terminal || {}),
  };
  state.terminal = state.terminal || {
    profiles: [],
    splitMode: false,
    splitRatio: DEFAULT_TERMINAL_SPLIT_RATIO,
    defaultShell: isWindows() ? 'powershell' : 'sh',
  };
  if (!Array.isArray(state.terminal.profiles) || state.terminal.profiles.length === 0) {
    state.terminal.profiles = defaultProfiles();
  }
  try {
    const savedCustom = JSON.parse(localStorage.getItem('orbital_terminal_custom_shells') || '[]');
    for (const c of savedCustom) {
      SHELL_PROFILES.push({ id: `custom:${c.label}`, label: c.label, shell: c.path, dot: 'var(--text-muted)', os: 'any' });
    }
    const savedTerm = JSON.parse(localStorage.getItem('orbital_terminal_settings') || 'null');
    if (savedTerm) state.settings.terminal = { ...state.settings.terminal, ...savedTerm };
    const savedMeta = JSON.parse(localStorage.getItem('orbital_terminal_meta') || 'null');
    if (savedMeta) {
      state.terminal = { ...state.terminal, ...savedMeta };
    }
  } catch (e) { /* defaults */ }
  state.terminal.splitRatio = normalizeTerminalSplitRatio(state.terminal.splitRatio);
}

function persistTerminalMeta() {
  try {
    localStorage.setItem('orbital_terminal_meta', JSON.stringify({
      profiles: state.terminal.profiles,
      splitMode: state.terminal.splitMode,
      splitRatio: state.terminal.splitRatio,
      defaultShell: state.terminal.defaultShell,
    }));
  } catch (e) { /* quota */ }
}

export function persistTerminalSettings() {
  try {
    localStorage.setItem('orbital_terminal_settings', JSON.stringify(state.settings.terminal));
  } catch (e) { /* quota */ }
}

function shellDot(shell) {
  const p = SHELL_PROFILES.find(x => x.shell === shell || x.id === shell);
  if (p) return p.dot;
  if (/powershell/i.test(shell)) return 'var(--accent-blue)';
  if (/cmd/i.test(shell)) return 'var(--accent-orange)';
  if (/bash|wsl|sh/i.test(shell)) return 'var(--accent-green)';
  return 'var(--text-muted)';
}

// --- command history --------------------------------------------------------

function loadCommandHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CMD_HISTORY);
    globalCmdHistory = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(globalCmdHistory)) globalCmdHistory = [];
  } catch (e) {
    globalCmdHistory = [];
  }
}

function saveCommandToHistory(command) {
  if (!command || !command.trim()) return;
  const trimmed = command.trim();
  if (globalCmdHistory.length > 0 && globalCmdHistory[globalCmdHistory.length - 1] === trimmed) {
    return;
  }
  globalCmdHistory.push(trimmed);
  if (globalCmdHistory.length > MAX_CMD_HISTORY) {
    globalCmdHistory = globalCmdHistory.slice(-MAX_CMD_HISTORY);
  }
  try {
    localStorage.setItem(STORAGE_KEY_CMD_HISTORY, JSON.stringify(globalCmdHistory));
  } catch (e) {
    console.warn('Could not persist terminal command history:', e);
  }
}

// ===========================================================================
// E5: ANSI → HTML parser
// ===========================================================================

const ANSI_16 = {
  30: '#6e7681', 31: 'var(--accent-red)', 32: 'var(--accent-green)', 33: 'var(--accent-orange)',
  34: 'var(--accent-blue)', 35: 'var(--accent-purple)', 36: 'var(--accent-cyan)', 37: 'var(--text-primary)',
  90: 'var(--text-muted)', 91: 'var(--accent-red)', 92: 'var(--accent-green)', 93: 'var(--accent-orange)',
  94: 'var(--accent-blue)', 95: 'var(--accent-purple)', 96: 'var(--accent-cyan)', 97: 'var(--text-primary-bright)',
  // backgrounds (40-47, 100-107) — muted translucent fills
  40: 'rgba(110,118,129,0.25)', 41: 'rgba(255,69,58,0.25)', 42: 'rgba(48,209,88,0.25)', 43: 'rgba(255,159,10,0.25)',
  44: 'rgba(41,151,255,0.25)', 45: 'rgba(188,140,255,0.25)', 46: 'rgba(57,197,187,0.25)', 47: 'rgba(230,237,243,0.2)',
  100: 'rgba(110,118,129,0.35)', 101: 'rgba(255,69,58,0.35)', 102: 'rgba(48,209,88,0.35)', 103: 'rgba(255,159,10,0.35)',
  104: 'rgba(41,151,255,0.35)', 105: 'rgba(188,140,255,0.35)', 106: 'rgba(57,197,187,0.35)', 107: 'rgba(255,255,255,0.3)',
};

// 6x6x6 color cube + greyscale ramp for 256-color mode
function ansi256Color(n) {
  if (n < 16) return null;
  if (n < 232) {
    const c = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    const r = steps[Math.floor(c / 36)];
    const g = steps[Math.floor((c % 36) / 6)];
    const b = steps[c % 6];
    return `rgb(${r},${g},${b})`;
  }
  const v = 8 + (n - 232) * 10;
  return `rgb(${v},${v},${v})`;
}

function escapeHtmlText(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const escapeHtml = escapeHtmlText;

/**
 * Converts ANSI escape sequences to HTML with inline styles.
 * Supports: standard + bright 16 colors, 256-color (38;5;N / 48;5;N),
 * bold (1), dim (2), italic (3), underline (4), strikethrough (9),
 * and reset (0 / 39 / 49).
 */
export function parseAnsiToHtml(text) {
  if (!text) return '';
  const segments = [];
  let style = { fg: null, bg: null, bold: false, italic: false, underline: false, strike: false };
  let plain = '';

  const pushSegment = () => {
    if (plain) segments.push({ text: plain, style: { ...style } });
    plain = '';
  };

  const re = /\x1b\[([0-9;]*)m/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    plain += text.slice(last, m.index);
    pushSegment();
    last = m.index + m[0].length;

    const params = m[1] === '' ? ['0'] : m[1].split(';');
    for (let i = 0; i < params.length; i++) {
      const p = parseInt(params[i], 10);
      if (Number.isNaN(p)) continue;
      if (p === 0) style = { fg: null, bg: null, bold: false, italic: false, underline: false, strike: false };
      else if (p === 1) style.bold = true;
      else if (p === 2) style.bold = false; // dim — treated as non-bold
      else if (p === 3) style.italic = true;
      else if (p === 4) style.underline = true;
      else if (p === 9) style.strike = true;
      else if (p === 22) style.bold = false;
      else if (p === 23) style.italic = false;
      else if (p === 24) style.underline = false;
      else if (p === 29) style.strike = false;
      else if (p === 39) style.fg = null;
      else if (p === 49) style.bg = null;
      else if (ANSI_16[p]) {
        if (p < 50 || p >= 90) style.fg = ANSI_16[p]; else style.bg = ANSI_16[p];
      }
      else if (p >= 40 && p <= 47) style.bg = ANSI_16[p];
      else if (p >= 100 && p <= 107) style.bg = ANSI_16[p];
      else if ((p === 38 || p === 48) && params[i + 1] === '5') {
        const n = parseInt(params[i + 2], 10);
        if (Number.isFinite(n)) {
          const col = ansi256Color(n);
          if (col) { if (p === 38) style.fg = col; else style.bg = col; }
          i += 2;
        }
      }
      else if ((p === 38 || p === 48) && params[i + 1] === '2') {
        // truecolor — rasterize to rgb()
        const r = parseInt(params[i + 2], 10), g = parseInt(params[i + 3], 10), b = parseInt(params[i + 4], 10);
        if ([r, g, b].every(Number.isFinite)) {
          const col = `rgb(${r},${g},${b})`;
          if (p === 38) style.fg = col; else style.bg = col;
        }
        i += 4;
      }
    }
  }
  plain += text.slice(last);
  pushSegment();

  return segments
    .map(({ text: seg, style: st }) => {
      const css = [];
      if (st.fg) css.push(`color: ${st.fg}`);
      if (st.bg) css.push(`background-color: ${st.bg}`);
      if (st.bold) css.push('font-weight: 700');
      if (st.italic) css.push('font-style: italic');
      if (st.underline) css.push('text-decoration: underline');
      if (st.strike) css.push('text-decoration: line-through');
      const safe = escapeHtmlText(seg);
      return css.length ? `<span style="${css.join('; ')};">${safe}</span>` : safe;
    })
    .join('');
}

// ===========================================================================
// E10: link detection — URLs and file paths become clickable
// ===========================================================================

const URL_RE = /(https?:\/\/[^\s"'<>]+)/g;
// Matches absolute (C:\..., /...) and relative (src/..., ./...) paths with :line(:col)?
const FILE_PATH_RE = /(?:^|[\s"'`<(\[])((?:(?:[a-zA-Z]:[\\/])|(?:\.\.?[\\/])|(?:\/[\w.-]+[\\/])|(?:[\w.-]+[\\/]))[^\s:<>"'`()\[\]]+?\.[a-zA-Z0-9]+)(?::(\d+))?(?::(\d+))?/g;

function linkifySafeHtml(safeHtml) {
  // safeHtml is already HTML-escaped. URLs survive escaping untouched.
  return safeHtml
    .replace(URL_RE, (url) =>
      `<a href="#" class="term-link" data-term-link="url" data-url="${url}" title="Open in browser">${url}</a>`)
    .replace(FILE_PATH_RE, (full, path, line, col) => {
      const lineAttr = line ? ` data-line="${line}"` : '';
      const colAttr = col ? ` data-col="${col}"` : '';
      const location = line ? (col ? `:${line}:${col}` : `:${line}`) : '';
      return `<a href="#" class="term-link" data-term-link="file" data-path="${path}"${lineAttr}${colAttr} title="Open in editor (${path}${location})">${path}${location}</a>`;
    });
}

/**
 * Real-time command line syntax highlighter matching VS Code & Windows Terminal.
 * Highlights command verbs (gold/yellow), flags (purple), strings/paths (cyan),
 * operators (blue), numbers (green), and subcommands.
 */
export function highlightCommandLine(cmd) {
  if (!cmd) return '';
  const tokenRe = /(".*?"|'.*?'|--?[a-zA-Z0-9_\-]+|&&|\|\||[|;><]+|\d+(?:\.\d+)?|[^\s"';|><&]+|\s+)/g;
  let match;
  let isFirstWord = true;
  let html = '';

  while ((match = tokenRe.exec(cmd)) !== null) {
    const text = match[0];
    if (/^\s+$/.test(text)) {
      html += text;
      continue;
    }
    const escaped = escapeHtmlText(text);
    if (isFirstWord) {
      html += `<span class="term-syntax-cmd">${escaped}</span>`;
      isFirstWord = false;
    } else if (/^--?[a-zA-Z0-9_\-]/.test(text)) {
      html += `<span class="term-syntax-flag">${escaped}</span>`;
    } else if (/^["']/.test(text)) {
      html += `<span class="term-syntax-str">${escaped}</span>`;
    } else if (/^(&&|\|\||[|;><]+)$/.test(text)) {
      html += `<span class="term-syntax-op">${escaped}</span>`;
      isFirstWord = true;
    } else if (/^\d+$/.test(text)) {
      html += `<span class="term-syntax-num">${escaped}</span>`;
    } else if (/^[\\\/]|\.\.|\.[\/\\]/.test(text)) {
      html += `<span class="term-syntax-path">${escaped}</span>`;
    } else {
      const subcmds = ['commit', 'push', 'pull', 'status', 'add', 'checkout', 'run', 'build', 'test', 'install', 'dev', 'start'];
      if (subcmds.includes(text.toLowerCase())) {
        html += `<span class="term-syntax-subcmd">${escaped}</span>`;
      } else {
        html += `<span class="term-syntax-arg">${escaped}</span>`;
      }
    }
  }
  return html;
}

// ===========================================================================
// Sessions
// ===========================================================================

class TerminalSession {
  constructor(id, shell, pane = 'A') {
    this.id = id;
    this.sessionId = `term_${id}_${Date.now()}`;
    this.shell = shell;
    this.pane = pane;               // 'A' | 'B' (split)
    this.name = this.profileName();
    this.cwd = state.workspace.rootPath || '';
    this.history = [];
    this.historyIndex = -1;
    this.buffer = '';
    this.isRunning = false;
    this.runningCmd = null;
    this.isAgent = false;
    this.agentSlot = 1;
    this.callId = null;
    this.startedAtMs = 0;
    this.timeoutSecs = 0;
    this.lastExitCode = null;
    this.lastTimedOut = false;
    this.finishedElapsedSecs = null;
    this.isBackendConnected = false;
  }

  profileName() {
    const p = SHELL_PROFILES.find(x => x.shell === this.shell || x.id === this.shell);
    if (p) return p.label;
    if (/powershell|pwsh/i.test(this.shell)) return 'PowerShell';
    if (/cmd/i.test(this.shell)) return 'cmd';
    if (/bash/i.test(this.shell)) return 'bash';
    if (/wsl/i.test(this.shell)) return 'wsl';
    return this.shell.split(/[\\/]/).pop() || 'shell';
  }

  // Clean VS Code style title: e.g. "cmd · Orbital X" or "pwsh · Orbital X"
  tabTitle() {
    if (this.isAgent) {
      const slot = this.agentSlot || 1;
      const purposeTag = this.purpose ? ` · ${this.purpose}` : '';
      return `🤖 Agent ${slot}${purposeTag}`;
    }
    const isCmd = /cmd\.exe|cmd$/i.test(this.shell);
    const isPwsh = /powershell|pwsh/i.test(this.shell);
    const isBash = /bash/i.test(this.shell);
    const typeLabel = isCmd ? 'cmd' : isPwsh ? 'pwsh' : isBash ? 'bash' : this.profileName();
    const cwd = (this.cwd || state.workspace.rootPath || '').replace(/[\\/]+$/, '');
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    const folder = parts[parts.length - 1] || '';
    return folder ? `${typeLabel} · ${folder}` : typeLabel;
  }

  async killRunningProcess() {
    const wasAgent = this.isAgent;
    const slot = this.agentSlot || 1;
    this.isRunning = false;
    this.runningCmd = null;
    this.buffer += `\r\n\x1b[31m[Process stopped by user]\x1b[0m\r\n`;
    try {
      if (wasAgent) {
        await invoke('kill_agent_terminal_slot', { slot });
      } else if (this.isBackendConnected) {
        await invoke('send_terminal_input', { sessionId: this.sessionId, input: '\x03' });
      }
    } catch (_) {}
    stopAgentTimerIfIdle();
    updateAgentTerminalStatusPill();
    updatePanelBadges();
    renderPanes();
    renderAiAgentsPanel();
    showToast(`Stopped process in ${this.name}`, 'info', 2000);
  }

  async startBackendShell() {
    try {
      if (state.workspace.rootPath) {
        this.cwd = state.workspace.rootPath;
      }
      const res = await invoke('create_interactive_terminal', {
        sessionId: this.sessionId,
        name: this.name,
        cwd: this.cwd || undefined,
        shell: this.shell,
      });
      if (res && res.id) {
        this.sessionId = res.id;
      }
      this.isBackendConnected = true;
      setTimeout(() => pollActiveTerminalOutput(), 250);
    } catch (e) {
      console.warn(`[Terminal] Shell spawn failed for ${this.sessionId}:`, e);
      this.isBackendConnected = false;
      this.buffer += `\r\n⚠ Could not start "${this.shell}": ${e}\r\n`;
      renderPanes();
    }
  }

  async closeBackendShell() {
    if (this.isBackendConnected) {
      try {
        await invoke('close_interactive_terminal', { sessionId: this.sessionId });
      } catch (e) {
        console.warn('[Terminal] Close session failed:', e);
      }
      this.isBackendConnected = false;
    }
  }
}

let terminalInstances = [];
let activeTerminalId = 1;
let pollTimer = null;
let renameTimer = null;
let agentTimerIntervalId = null;

function normWsKey(rootPath) {
  const clean = String(rootPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return `orbital_ws_terminal_state::${clean || '__global__'}`;
}

export function saveWorkspaceTerminalState() {
  try {
    const bottomPanel = document.getElementById('bottom-panel');
    const isOpen = Boolean(bottomPanel && !bottomPanel.classList.contains('collapsed'));
    const userSessions = terminalInstances.filter(t => !t.isAgent);
    const activeUserIdx = Math.max(0, userSessions.findIndex(t => t.id === activeTerminalId));
    const payload = {
      isOpen,
      splitMode: Boolean(state.terminal?.splitMode),
      splitRatio: normalizeTerminalSplitRatio(state.terminal?.splitRatio),
      activeUserIdx,
      sessions: userSessions.map(t => ({
        name: t.name,
        shell: t.shell,
        pane: t.pane || 'A',
        cwd: t.cwd || state.workspace?.rootPath || '',
      })),
    };
    localStorage.setItem(normWsKey(state.workspace?.rootPath), JSON.stringify(payload));
  } catch (_) {}
}

function ensureDefaultUserTerminal({ spawnShell = true } = {}) {
  if (terminalInstances.some(t => !t.isAgent)) return;
  const defaultProfile = SHELL_PROFILES.find(p => p.id === state.terminal.defaultShell) || SHELL_PROFILES[0];
  const first = new TerminalSession(nextTerminalId(), defaultProfile.shell, 'A');
  terminalInstances.push(first);
  activeTerminalId = first.id;
  if (spawnShell) first.startBackendShell();
}

export function setBottomPanelOpen(open, { persist = true, focus = false, tab = null } = {}) {
  const bottomPanel = document.getElementById('bottom-panel');
  const resizer = document.getElementById('resizer-bottom');
  const toggleBtn = document.getElementById('btn-toggle-bottom');
  if (!bottomPanel) return;

  if (open) {
    bottomPanel.classList.remove('collapsed', 'hidden');
    if (resizer) resizer.style.display = '';
    if (toggleBtn) toggleBtn.classList.add('active');
    if (terminalInstances.length === 0) {
      ensureDefaultUserTerminal({ spawnShell: true });
      renderPanes();
    }
    if (tab) {
      const tabBtn = document.querySelector(`.panel-tab[data-tab="${tab}"]`);
      tabBtn?.click();
    }
    if (focus) {
      setTimeout(() => focusActiveTerminalInput(), 20);
    }
  } else {
    bottomPanel.classList.add('collapsed');
    bottomPanel.classList.remove('maximized');
    if (resizer) resizer.style.display = 'none';
    if (toggleBtn) toggleBtn.classList.remove('active');
  }
  if (persist) {
    saveWorkspaceTerminalState();
  }
}

export function toggleBottomPanel() {
  const bottomPanel = document.getElementById('bottom-panel');
  const currentlyOpen = Boolean(bottomPanel && !bottomPanel.classList.contains('collapsed'));
  setBottomPanelOpen(!currentlyOpen, { persist: true, focus: !currentlyOpen });
}

export function initTerminal() {
  loadCommandHistory();
  loadTerminalSettings();

  const clearBtn = document.getElementById('btn-clear-terminal');
  const collapseBtn = document.getElementById('btn-collapse-panel');
  const newTerminalBtn = document.getElementById('btn-new-terminal');
  const newProfileBtn = document.getElementById('btn-new-terminal-profile');
  const splitTerminalBtn = document.getElementById('btn-split-terminal');
  const splitRatioSelect = document.getElementById('terminal-split-ratio');
  const sidebarNewBtn = document.getElementById('btn-sidebar-new-terminal');
  const bottomPanel = document.getElementById('bottom-panel');

  // Keep resizer & toggle button synced if anything toggles .collapsed directly
  if (bottomPanel && !bottomPanel.dataset.obsWired) {
    bottomPanel.dataset.obsWired = '1';
    const syncPanelChrome = () => {
      const isClosed = bottomPanel.classList.contains('collapsed');
      const resizer = document.getElementById('resizer-bottom');
      const toggleBtn = document.getElementById('btn-toggle-bottom');
      if (resizer) resizer.style.display = isClosed ? 'none' : '';
      if (toggleBtn) toggleBtn.classList.toggle('active', !isClosed);
    };
    syncPanelChrome();
    new MutationObserver(syncPanelChrome).observe(bottomPanel, { attributes: true, attributeFilter: ['class'] });
  }

  // Bottom panel tab switching (terminal / ai-agents / validation)
  const tabs = document.querySelectorAll('.panel-tab');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      if (bottomPanel?.classList.contains('collapsed')) {
        setBottomPanelOpen(true, { persist: true, focus: false });
      }
      const target = tab.dataset.tab;
      const termContent = document.getElementById('tab-content-terminal');
      const valContent = document.getElementById('tab-content-validation');
      const agentsContent = document.getElementById('tab-content-ai-agents');

      if (termContent) termContent.style.display = target === 'terminal' ? 'flex' : 'none';
      if (valContent) valContent.style.display = target === 'validation' ? 'block' : 'none';
      if (agentsContent) {
        agentsContent.style.display = target === 'ai-agents' ? 'block' : 'none';
        if (target === 'ai-agents') renderAiAgentsPanel();
      }
      if (target === 'terminal') {
        focusActiveTerminalInput();
        pollActiveTerminalOutput();
      }
    });
  });

  // Build the terminal DOM into #terminal-mount FIRST before wiring event listeners!
  buildTerminalDom();

  // Do NOT open #bottom-panel on cold boot; only restore if global non-workspace explicitly saved open
  try {
    const savedGlobal = JSON.parse(localStorage.getItem(normWsKey('')) || 'null');
    if (savedGlobal && savedGlobal.isOpen && Array.isArray(savedGlobal.sessions) && savedGlobal.sessions.length > 0) {
      restoreSavedSessionsList(savedGlobal, '');
      setBottomPanelOpen(true, { persist: false, focus: false });
    } else {
      setBottomPanelOpen(false, { persist: false, focus: false });
    }
  } catch (_) {
    setBottomPanelOpen(false, { persist: false, focus: false });
  }

  // Per-pane inline prompt wiring — each pane owns its own input + run button
  wireInlinePrompt('A');
  wireInlinePrompt('B');

  newTerminalBtn?.addEventListener('click', async () => {
    setBottomPanelOpen(true, { persist: true, focus: false });
    await createTerminalInstance(defaultShellPath(), activeInPane('B') && getActiveSession()?.pane === 'B' ? 'B' : 'A');
  });
  newProfileBtn?.addEventListener('click', (e) => {
    setBottomPanelOpen(true, { persist: true, focus: false });
    openProfileMenu(e, 'A');
  });
  splitTerminalBtn?.addEventListener('click', () => {
    setBottomPanelOpen(true, { persist: false, focus: false });
    toggleTerminalSplit();
  });
  if (splitRatioSelect) {
    splitRatioSelect.value = String(state.terminal.splitRatio);
    splitRatioSelect.addEventListener('change', () => {
      setTerminalSplitRatio(Number(splitRatioSelect.value));
    });
  }
  sidebarNewBtn?.addEventListener('click', (e) => {
    setBottomPanelOpen(true, { persist: true, focus: false });
    openProfileMenu(e, 'A');
  });

  clearBtn?.addEventListener('click', () => clearActiveTerminal());

  const shellBadge = document.getElementById('terminal-shell-badge');
  shellBadge?.addEventListener('click', (e) => {
    setBottomPanelOpen(true, { persist: true, focus: false });
    openProfileMenu(e, 'A');
  });

  const moreBtn = document.getElementById('btn-terminal-more');
  moreBtn?.addEventListener('click', (e) => {
    openTerminalMoreMenu(e);
  });

  const tabsMoreBtn = document.getElementById('btn-panel-tabs-more');
  tabsMoreBtn?.addEventListener('click', (e) => {
    openTerminalMoreMenu(e);
  });

  const killActiveBtn = document.getElementById('btn-kill-terminal');
  killActiveBtn?.addEventListener('click', () => {
    const active = getActiveSession();
    if (active) {
      closeTerminalInstance(active.id);
    }
  });

  const maximizePanelBtn = document.getElementById('btn-maximize-panel');
  maximizePanelBtn?.addEventListener('click', () => {
    if (!bottomPanel) return;
    const isMax = bottomPanel.classList.toggle('maximized');
    maximizePanelBtn.title = isMax ? 'Restore Panel Size' : 'Maximize Panel (^)';
    maximizePanelBtn.innerHTML = isMax
      ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>`
      : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"></polyline></svg>`;
  });

  collapseBtn?.addEventListener('click', () => {
    setBottomPanelOpen(false, { persist: true });
  });

  // Wire clickable status bar pill to jump directly to running AI terminal
  const sbAgentPill = document.getElementById('sb-agent-terminal-pill');
  sbAgentPill?.addEventListener('click', () => {
    const runningAgent = terminalInstances.find(t => t.isAgent && t.isRunning) || terminalInstances.find(t => t.isAgent);
    setBottomPanelOpen(true, { persist: true, tab: 'terminal' });
    if (runningAgent) {
      switchTerminalInstance(runningAgent.id);
    }
  });

  // Focus stealth input when clicking on stdout panes
  for (const pane of ['A', 'B']) {
    const stdout = document.getElementById(`terminal-stdout-${pane}`);
    stdout?.addEventListener('click', (e) => {
      const link = e.target.closest('.term-link');
      if (link) {
        e.preventDefault();
        handleTerminalLink(link);
        return;
      }
      const inp = document.getElementById(`terminal-command-input-${pane}`);
      if (inp) inp.focus();
    });
  }

  // Terminal context menu is handled globally by unified context-menu service

  document.getElementById('btn-run-all-tests')?.addEventListener('click', runValidationTests);

  applyTerminalAppearance();
  renderPanes();
  startOutputPolling();
  ensureAgentBashTerminalStream();
}

// --- Per-pane inline prompt wiring ------------------------------------------
// The prompt bar now lives inside each pane (so split terminals each get their
// own input). Each pane's input shares the same keydown handlers; the active
// pane is resolved at event time so the focused input always wins.

function wireInlinePrompt(pane) {
  const input = document.getElementById(`terminal-command-input-${pane}`);
  const runBtn = document.getElementById(`btn-run-terminal-command-${pane}`);
  if (!input) return;

  const updateSyntaxMirror = () => {
    const syntaxSpan = document.getElementById(`terminal-input-syntax-${pane}`);
    if (syntaxSpan) {
      syntaxSpan.innerHTML = highlightCommandLine(input.value);
    }
    const stdout = document.getElementById(`terminal-stdout-${pane}`);
    if (stdout) stdout.scrollTop = stdout.scrollHeight;
  };

  input.addEventListener('input', updateSyntaxMirror);

  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      executeTerminalCommand();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      navigateHistory(-1, input);
      updateSyntaxMirror();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      navigateHistory(1, input);
      updateSyntaxMirror();
    } else if (e.key === 'c' && e.ctrlKey && e.shiftKey) {
      e.preventDefault();
      copySelection();
    } else if (e.key === 'v' && e.ctrlKey && e.shiftKey) {
      e.preventDefault();
      pasteToInput(input);
      updateSyntaxMirror();
    } else if (e.key === 'a' && e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      selectAllTerminal();
    } else if (e.key === 'r' && e.ctrlKey) {
      e.preventDefault();
      openHistoryPicker(input);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      await handleTabCompletion(input);
      updateSyntaxMirror();
    } else if (e.key === 'c' && e.ctrlKey && !e.shiftKey) {
      sendInterruptSignal();
      input.value = '';
      updateSyntaxMirror();
    }
  });

  runBtn?.addEventListener('click', () => executeTerminalCommand());
}

export function focusActiveTerminalInput() {
  const active = getActiveSession();
  const pane = active ? active.pane : 'A';
  const input = document.getElementById(`terminal-command-input-${pane}`);
  if (input) {
    input.focus();
    return input;
  }
  const fallback = document.getElementById('terminal-command-input-A');
  if (fallback) fallback.focus();
  return fallback;
}

function getActiveTerminalInput() {
  const active = getActiveSession();
  if (!active) return document.getElementById('terminal-command-input-A');
  return document.getElementById(`terminal-command-input-${active.pane}`);
}

// --- DOM construction (panes, tab bars, breadcrumb, search bar) ------------

function buildTerminalDom() {
  const mount = document.getElementById('terminal-mount');
  if (!mount) return;

  mount.innerHTML = `
    <div id="terminal-pane-wrap" style="display: flex; flex: 1; min-height: 0; width: 100%;">
      <div class="terminal-pane" id="terminal-pane-A" style="flex: 1; min-width: 0; display: flex; flex-direction: column;">
        <div class="terminal-tabbar-row" id="terminal-tabbar-A"></div>
        <div class="terminal-cwd-breadcrumb" id="terminal-cwd-A"></div>
        <div class="terminal-output-scroll" id="terminal-stdout-A" role="log" tabindex="0">
          <div class="terminal-history-lines" id="terminal-history-A"></div>
          <div class="term-command-row term-active-prompt-row" id="terminal-active-row-A">
            <span class="term-gutter-circle term-gutter-active">○</span>
            <span class="term-prompt-txt" id="terminal-prompt-label-A">PS&gt; </span>
            <div class="term-input-editor-wrapper">
              <span class="term-input-syntax" id="terminal-input-syntax-A"></span>
              <span class="term-cursor" id="terminal-cursor-A">█</span>
              <input type="text" class="terminal-stealth-input" id="terminal-command-input-A" aria-label="Terminal command input" autocomplete="off" spellcheck="false" />
            </div>
          </div>
        </div>
      </div>
      <div class="terminal-split-resizer" id="terminal-split-resizer" style="display: none;"></div>
      <div class="terminal-pane" id="terminal-pane-B" style="display: none; flex: 1; min-width: 0; flex-direction: column;">
        <div class="terminal-tabbar-row" id="terminal-tabbar-B"></div>
        <div class="terminal-cwd-breadcrumb" id="terminal-cwd-B"></div>
        <div class="terminal-output-scroll" id="terminal-stdout-B" role="log" tabindex="0">
          <div class="terminal-history-lines" id="terminal-history-B"></div>
          <div class="term-command-row term-active-prompt-row" id="terminal-active-row-B">
            <span class="term-gutter-circle term-gutter-active">○</span>
            <span class="term-prompt-txt" id="terminal-prompt-label-B">PS&gt; </span>
            <div class="term-input-editor-wrapper">
              <span class="term-input-syntax" id="terminal-input-syntax-B"></span>
              <span class="term-cursor" id="terminal-cursor-B">█</span>
              <input type="text" class="terminal-stealth-input" id="terminal-command-input-B" aria-label="Terminal command input" autocomplete="off" spellcheck="false" />
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="terminal-search-bar" id="terminal-search-bar" style="display: none;">
      <input type="text" id="terminal-search-input" placeholder="Find in terminal…" aria-label="Search terminal output" />
      <button class="btn btn-secondary btn-sm" id="terminal-search-prev" title="Previous match" aria-label="Previous terminal match">↑</button>
      <span class="btn btn-secondary btn-sm" id="terminal-search-count" aria-live="polite" style="pointer-events: none;">0/0</span>
      <button class="btn btn-secondary btn-sm" id="terminal-search-next" title="Next match" aria-label="Next terminal match">↓</button>
      <button class="btn btn-secondary btn-sm" id="terminal-search-clear" title="Close search" aria-label="Close terminal search">✕</button>
    </div>
  `;

  wireSplitResizer();
  wireTerminalSearch();
  wireTerminalShortcuts();
}

function wireSplitResizer() {
  const resizer = document.getElementById('terminal-split-resizer');
  if (!resizer) return;
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const wrap = document.getElementById('terminal-pane-wrap');
    const move = (ev) => {
      const rect = wrap.getBoundingClientRect();
      const ratio = clampTerminalSplitRatio((ev.clientX - rect.left) / rect.width);
      applyTerminalSplitRatio(ratio);
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

// --- E3: split --------------------------------------------------------------

export function setTerminalSplitRatio(ratio) {
  if (ratio !== DEFAULT_TERMINAL_SPLIT_RATIO && ratio !== NARROW_TERMINAL_SPLIT_RATIO) {
    return false;
  }
  state.terminal.splitRatio = ratio;
  const ratioSelect = document.getElementById('terminal-split-ratio');
  if (ratioSelect) ratioSelect.value = String(ratio);
  if (state.terminal.splitMode) applyTerminalSplitRatio(ratio);
  persistTerminalMeta();
  return true;
}

function applyTerminalSplitRatio(ratio = state.terminal.splitRatio) {
  const paneA = document.getElementById('terminal-pane-A');
  const paneB = document.getElementById('terminal-pane-B');
  if (!paneA || !paneB) return;
  paneA.style.flex = `0 0 ${ratio * 100}%`;
  paneB.style.flex = `0 0 ${(1 - ratio) * 100}%`;
}

export function toggleTerminalSplit(ratio = state.terminal.splitRatio) {
  if (!setTerminalSplitRatio(ratio)) return false;
  state.terminal.splitMode = !state.terminal.splitMode;
  persistTerminalMeta();
  if (state.terminal.splitMode) {
    const paneB = document.getElementById('terminal-pane-B');
    document.getElementById('terminal-split-resizer').style.display = '';
    if (paneB) paneB.style.display = 'flex';
    applyTerminalSplitRatio();
    if (!terminalInstances.some(t => t.pane === 'B')) {
      const nextId = nextTerminalId();
      const shell = getActiveSession()?.shell || defaultShellPath();
      const s = new TerminalSession(nextId, shell, 'B');
      terminalInstances.push(s);
      s.startBackendShell();
    }
    activeTerminalId = terminalInstances.find(t => t.pane === 'B').id;
  } else {
    const paneA = document.getElementById('terminal-pane-A');
    const paneB = document.getElementById('terminal-pane-B');
    if (paneA) paneA.style.flex = '1';
    if (paneB) {
      paneB.style.flex = '1';
      paneB.style.display = 'none';
    }
    document.getElementById('terminal-split-resizer').style.display = 'none';
    // Close pane-B sessions (VS Code closes the split's terminals)
    for (const t of terminalInstances.filter(x => x.pane === 'B')) {
      t.closeBackendShell();
    }
    terminalInstances = terminalInstances.filter(x => x.pane !== 'B');
    const firstA = terminalInstances.find(t => t.pane === 'A');
    if (firstA) activeTerminalId = firstA.id;
  }
  renderPanes();
  saveWorkspaceTerminalState();
  return true;
}

function restoreTerminalSplitState() {
  if (!state.terminal.splitMode) return;
  const paneB = document.getElementById('terminal-pane-B');
  const resizer = document.getElementById('terminal-split-resizer');
  if (paneB) paneB.style.display = 'flex';
  if (resizer) resizer.style.display = '';
  applyTerminalSplitRatio();

  if (!terminalInstances.some((session) => session.pane === 'B')) {
    const shell = getActiveSession()?.shell || defaultShellPath();
    const session = new TerminalSession(nextTerminalId(), shell, 'B');
    terminalInstances.push(session);
    session.startBackendShell();
  }
}

function defaultShellPath() {
  const p = SHELL_PROFILES.find(x => x.id === state.terminal.defaultShell) || SHELL_PROFILES[0];
  return p.shell;
}

function nextTerminalId() {
  return terminalInstances.length > 0 ? Math.max(...terminalInstances.map(t => t.id)) + 1 : 1;
}

// --- E2: profile menu ---------------------------------------------------------

function openProfileMenu(e, pane) {
  dismissProfileMenu();
  const menu = document.createElement('div');
  menu.className = 'tree-context-menu';
  menu.id = 'terminal-profile-menu';
  menu.style.left = `${Math.min(e.clientX, window.innerWidth - 240)}px`;
  menu.style.top = `${Math.min(e.clientY, window.innerHeight - 260)}px`;

  const title = document.createElement('div');
  title.style.cssText = 'font-size: 10px; color: var(--text-muted); padding: 6px 10px 4px;';
  title.textContent = 'New terminal — choose a profile';
  menu.appendChild(title);

  const profiles = SHELL_PROFILES.filter(p =>
    p.os === 'any' || (isWindows() ? p.os === 'windows' : p.os === 'unix') || state.terminal.profiles.includes(p.id));

  for (const p of profiles) {
    const row = document.createElement('div');
    row.className = 'tree-context-item';
    row.innerHTML = `<span class="ctx-icon"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.dot};"></span></span><span class="ctx-label">${p.label}</span>`;
    row.addEventListener('click', () => {
      dismissProfileMenu();
      createTerminalInstance(p.shell, pane);
    });
    menu.appendChild(row);
  }

  const custom = document.createElement('div');
  custom.className = 'tree-context-item';
  custom.innerHTML = `<span class="ctx-icon">⚙️</span><span class="ctx-label">Custom…</span>`;
  custom.addEventListener('click', async () => {
    dismissProfileMenu();
    const { showInputDialog } = await import('../services/dialogs.js');
    const path = await showInputDialog('Custom Shell Profile', 'Path to the shell executable (e.g. C:\\bin\\nu.exe):');
    if (!path || !path.trim()) return;
    const trimmed = path.trim();
    const label = trimmed.split(/[\\/]/).pop();
    SHELL_PROFILES.push({ id: `custom:${label}`, label, shell: trimmed, dot: 'var(--text-muted)', os: 'any' });
    try {
      const saved = JSON.parse(localStorage.getItem('orbital_terminal_custom_shells') || '[]');
      saved.push({ label, path: trimmed });
      localStorage.setItem('orbital_terminal_custom_shells', JSON.stringify(saved));
    } catch (err) { /* quota */ }
    createTerminalInstance(trimmed, pane);
  });
  menu.appendChild(custom);

  document.body.appendChild(menu);
  setTimeout(() => {
    const onDown = (ev) => {
      if (!menu.contains(ev.target)) { dismissProfileMenu(); document.removeEventListener('mousedown', onDown); }
    };
    document.addEventListener('mousedown', onDown);
  }, 0);
}

function dismissProfileMenu() {
  document.getElementById('terminal-profile-menu')?.remove();
}

function openTerminalMoreMenu(e) {
  dismissProfileMenu();
  const menu = document.createElement('div');
  menu.className = 'tree-context-menu';
  menu.id = 'terminal-profile-menu';
  menu.style.left = `${Math.min(e.clientX, window.innerWidth - 220)}px`;
  menu.style.top = `${Math.min(e.clientY, window.innerHeight - 200)}px`;

  const items = [
    { label: 'Clear Terminal', shortcut: 'Ctrl+K', action: () => clearActiveTerminal() },
    { label: 'Split Terminal', shortcut: '', action: () => toggleTerminalSplit() },
    { label: 'Select All Output', shortcut: 'Ctrl+A', action: () => selectAllTerminal() },
    { label: 'Find in Terminal', shortcut: 'Ctrl+F', action: () => openTerminalSearch() },
    { label: 'Copy All Output', shortcut: '', action: () => copySelection() },
    { label: 'Configure Terminal…', shortcut: '', action: () => {
      document.querySelector('.rail-btn[data-view="settings"]')?.click();
    }},
  ];

  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'tree-context-item';
    row.innerHTML = `<span class="ctx-label">${it.label}</span>${it.shortcut ? `<span class="ctx-shortcut" style="margin-left: auto; font-size: 10px; color: var(--text-muted);">${it.shortcut}</span>` : ''}`;
    row.addEventListener('click', () => {
      dismissProfileMenu();
      it.action();
    });
    menu.appendChild(row);
  }

  document.body.appendChild(menu);
  setTimeout(() => {
    const onDown = (ev) => {
      if (!menu.contains(ev.target)) { dismissProfileMenu(); document.removeEventListener('mousedown', onDown); }
    };
    document.addEventListener('mousedown', onDown);
  }, 0);
}

export function getActiveSession() {
  const active = terminalInstances.find(t => t.id === activeTerminalId);
  return active || terminalInstances.find(t => t.pane === 'A') || terminalInstances[0];
}

export async function createTerminalInstance(shell, pane = 'A') {
  const newSession = new TerminalSession(nextTerminalId(), shell || defaultShellPath(), pane);
  terminalInstances.push(newSession);
  await newSession.startBackendShell();
  activeTerminalId = newSession.id;
  setBottomPanelOpen(true, { persist: false, focus: true, tab: 'terminal' });
  renderPanes();
  saveWorkspaceTerminalState();
}

export function switchTerminalInstance(id) {
  activeTerminalId = id;
  renderPanes();
  focusActiveTerminalInput()?.focus();
  pollActiveTerminalOutput();
}

export async function closeTerminalInstance(id, event) {
  if (event) event.stopPropagation();
  const target = terminalInstances.find(t => t.id === id);
  if (target) {
    if (target.isAgent && target.isRunning) {
      try {
        await invoke('kill_agent_terminal_slot', { slot: target.agentSlot });
      } catch (_) {}
    }
    await target.closeBackendShell();
  }
  const pane = target ? target.pane : 'A';
  terminalInstances = terminalInstances.filter(t => t.id !== id);

  // If split pane B has no terminals left, exit split mode cleanly
  if (pane === 'B' && !terminalInstances.some(t => t.pane === 'B') && state.terminal?.splitMode) {
    state.terminal.splitMode = false;
    persistTerminalMeta();
    const paneA = document.getElementById('terminal-pane-A');
    const paneB = document.getElementById('terminal-pane-B');
    const resizer = document.getElementById('terminal-split-resizer');
    if (paneA) paneA.style.flex = '1';
    if (paneB) {
      paneB.style.flex = '1';
      paneB.style.display = 'none';
    }
    if (resizer) resizer.style.display = 'none';
  }

  if (terminalInstances.length === 0) {
    activeTerminalId = 1;
    stopAgentTimerIfIdle();
    updateAgentTerminalStatusPill();
    updatePanelBadges();
    renderPanes();
    setBottomPanelOpen(false, { persist: true });
    return;
  }

  if (activeTerminalId === id) {
    const next = terminalInstances.find(t => t.pane === pane) || terminalInstances[0];
    activeTerminalId = next ? next.id : terminalInstances[0].id;
  }
  stopAgentTimerIfIdle();
  updateAgentTerminalStatusPill();
  updatePanelBadges();
  renderPanes();
  saveWorkspaceTerminalState();
}

function clearActiveTerminal(pane) {
  const active = pane ? activeInPane(pane) : getActiveSession();
  if (active) active.buffer = '';
  renderPanes();
}

// --- rendering ---------------------------------------------------------------

export function renderPanes() {
  renderPaneTabs('A');
  renderPaneTabs('B');
  renderBufferFor(activeInPane('A'), 'A');
  renderBufferFor(activeInPane('B'), 'B');
  renderCwdBreadcrumb('A');
  renderCwdBreadcrumb('B');
  updatePromptDisplay();
  const searchBar = document.getElementById('terminal-search-bar');
  if (searchBar && searchBar.style.display !== 'none') {
    runTerminalSearch(termSearchTerm, true);
  }

  const active = getActiveSession();
  const badgeName = document.getElementById('terminal-active-name');
  if (badgeName && active) {
    const isPwsh = /powershell/i.test(active.shell || '');
    const isCmd = /cmd\.exe|cmd$/i.test(active.shell || '');
    const isBash = /bash/i.test(active.shell || '');
    const baseType = isPwsh ? 'powershell' : (isCmd ? 'cmd' : (isBash ? 'bash' : active.name));
    const cwd = (active.cwd || state.workspace.rootPath || '').replace(/[\\/]+$/, '');
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    const folder = parts[parts.length - 1] || '';
    badgeName.textContent = folder ? `${baseType} - ${folder}` : baseType;
  }
}

function activeInPane(pane) {
  const active = getActiveSession();
  if (active && active.pane === pane) return active;
  return terminalInstances.find(t => t.pane === pane) || null;
}

function renderPaneTabs(pane) {
  const bar = document.getElementById(`terminal-tabbar-${pane}`);
  if (!bar) return;
  bar.innerHTML = '';
  const sessions = terminalInstances.filter(t => t.pane === pane);
  if (sessions.length === 0 && pane === 'B') return;

  for (const term of sessions) {
    const isActive = term.id === activeTerminalId;
    const item = document.createElement('div');
    item.className = `terminal-tab ${isActive ? 'active' : ''} ${term.isAgent ? 'terminal-agent-tab' : ''}`;
    const killBtnHtml = term.isRunning
      ? `<span class="terminal-kill-btn" title="Kill running process" style="margin-left: 4px; padding: 0 5px; border-radius: 3px; background: rgba(239, 68, 68, 0.22); color: #ef4444; font-size: 9px; cursor: pointer; font-weight: 700;">⏹ Kill</span>`
      : '';
    let timerPillHtml = '';
    if (term.isAgent) {
      if (term.isRunning && term.startedAtMs) {
        const elapsed = Math.max(0, Math.floor((Date.now() - term.startedAtMs) / 1000));
        const cap = term.timeoutSecs || 60;
        const warnCls = elapsed >= Math.floor(cap * 0.8) ? 'is-warn' : '';
        timerPillHtml = `<span class="term-timer-pill ${warnCls}" data-agent-timer-slot="${term.agentSlot}" title="Running (${elapsed}s / ${cap}s timeout)">⏱ ${elapsed}s/${cap}s</span>`;
      } else if (term.lastTimedOut) {
        timerPillHtml = `<span class="term-timer-pill is-warn" title="Timer ended — auto-captured output">⏱ ${term.timeoutSecs || 60}s</span>`;
      } else if (term.lastExitCode !== null && term.lastExitCode !== undefined) {
        const ok = term.lastExitCode === 0;
        timerPillHtml = `<span class="term-timer-pill ${ok ? 'is-done' : 'is-warn'}">${ok ? '✓ 0' : `✗ ${term.lastExitCode}`}</span>`;
      }
    }

    item.innerHTML = `
      <span class="terminal-shell-dot" style="background:${term.isAgent ? 'var(--accent-cyan)' : shellDot(term.shell)};" title="${term.name}"></span>
      <span class="terminal-tab-label" title="${escapeHtmlText(term.name)} · ${escapeHtmlText(term.cwd || '')}">${term.id}: ${escapeHtmlText(term.tabTitle())}</span>
      ${timerPillHtml}
      ${killBtnHtml}
      <span class="terminal-tab-close" title="Close terminal">✕</span>
    `;
    item.addEventListener('click', (e) => {
      if (e.target.classList.contains('terminal-kill-btn')) {
        e.stopPropagation();
        term.killRunningProcess();
      } else if (e.target.classList.contains('terminal-tab-close')) {
        closeTerminalInstance(term.id, e);
      } else {
        switchTerminalInstance(term.id);
      }
    });
    // E1: double-click to rename inline
    item.querySelector('.terminal-tab-label')?.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      const label = e.target;
      const input = document.createElement('input');
      input.type = 'text';
      input.value = term.name;
      input.className = 'terminal-rename-input';
      input.style.cssText = 'width: 90px; font-size: 11px; padding: 0 4px; border: 1px solid var(--border-focus); border-radius: 3px; background: var(--bg-input); color: var(--text-primary);';
      label.replaceWith(input);
      input.focus();
      input.select();
      const commit = () => {
        const v = input.value.trim();
        if (v) term.name = v;
        renderPanes();
      };
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
        else if (ev.key === 'Escape') { ev.preventDefault(); renderPanes(); }
      });
      input.addEventListener('blur', commit);
      input.addEventListener('click', (ev) => ev.stopPropagation());
    });
    bar.appendChild(item);
  }

  // "+" (profile menu) and "✕" (close active) controls
  const plus = document.createElement('div');
  plus.className = 'terminal-tab terminal-add-btn';
  plus.title = 'New terminal (choose profile)';
  plus.textContent = '+';
  plus.addEventListener('click', (e) => openProfileMenu(e, pane));
  bar.appendChild(plus);

  // E: Share terminal output with the AI chat
  const shareBtn = document.createElement('button');
  shareBtn.className = 'terminal-share-btn terminal-tab';
  shareBtn.title = 'Share terminal output with AI Agent';
  shareBtn.innerHTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83"></path>
    </svg>
  `;
  shareBtn.style.marginLeft = 'auto'; shareBtn.style.width = '28px'; shareBtn.style.height = '24px';
  shareBtn.addEventListener('click', async () => {
    const sess = activeInPane(pane);
    if (!sess || !sess.buffer?.trim()) {
      showToast('Terminal buffer is empty', 'info', 2000);
      return;
    }
    const lastLines = sess.buffer.trimEnd().split('\n').slice(-40).join('\n');
    try {
      const agentMod = await import('./agent.js');
      agentMod.addAttachment('terminal');
      showToast('Terminal output attached to chat — send your message', 'success', 2800);
      // Also open the agent panel
      const agentPanel = document.getElementById('agent-panel');
      agentPanel?.classList.remove('hidden');
    } catch (e) {
      showToast(`Share failed: ${e}`, 'error', 2800);
    }
  });
  bar.appendChild(shareBtn);

  const closeBtn = document.createElement('div');
  closeBtn.className = 'terminal-tab terminal-close-btn';
  closeBtn.title = 'Close active terminal';
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', () => {
    const cur = activeInPane(pane);
    if (cur) closeTerminalInstance(cur.id);
  });
  bar.appendChild(closeBtn);
}

function renderBufferFor(session, pane) {
  const historyEl = document.getElementById(`terminal-history-${pane}`);
  const stdoutEl = document.getElementById(`terminal-stdout-${pane}`);
  if (!historyEl) return;
  if (!session) { historyEl.innerHTML = ''; return; }
  const t = state.settings.terminal || {};
  if (stdoutEl) {
    stdoutEl.style.fontFamily = t.fontFamily || "'JetBrains Mono', 'Cascadia Code', monospace";
    stdoutEl.style.fontSize = `${t.fontSize || 13}px`;
    stdoutEl.style.lineHeight = `${t.lineHeight || 1.5}`;
  }

  const raw = session.buffer || '';
  if (!raw.trim()) {
    historyEl.innerHTML = '';
    updatePromptDisplay();
    return;
  }

  // Parse lines: distinguish executed command rows from stdout rows
  const lines = raw.split(/\r?\n/);
  const rows = [];
  // Regex to detect command lines: e.g. "PS D:\...> cd .." or "D:\...> cd .." or "> cd .."
  const cmdLineRe = /^(?:([A-Za-z]:\\[^>]*?>|PS\s+[A-Za-z]:\\[^>]*?>|\/[^$#]*?[$#]|PS>[> ]?|>)\s*)(.*)$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && !line) continue;
    const match = line.match(cmdLineRe);
    if (match && match[2] && match[2].trim()) {
      const promptPart = match[1].trim();
      const cmdPart = match[2];
      rows.push(`
        <div class="term-command-row">
          <span class="term-gutter-circle term-gutter-done" title="Executed command">●</span>
          <span class="term-prompt-txt">${escapeHtmlText(promptPart)} </span>
          <span class="term-command-syntax">${highlightCommandLine(cmdPart)}</span>
        </div>
      `);
    } else {
      const safe = linkifySafeHtml(parseAnsiToHtml(line));
      rows.push(`
        <div class="term-output-row">
          <span class="term-gutter-circle term-gutter-blank"></span>
          <span class="term-output-txt">${safe || '&nbsp;'}</span>
        </div>
      `);
    }
  }

  historyEl.innerHTML = rows.join('');
  updatePromptDisplay();
  if (stdoutEl) {
    stdoutEl.scrollTop = stdoutEl.scrollHeight;
  }
}

// --- E8: working directory breadcrumb ---------------------------------------

const PROMPT_CWD_RE = /(?:PS\s+|^|\n)\s*([A-Za-z]:\\[^\n>]*?|[A-Za-z]:\/[^\n>]*?|\/[^\n>]*?)[>#]\s*$/;

function renderCwdBreadcrumb(pane) {
  const el = document.getElementById(`terminal-cwd-${pane}`);
  if (!el) return;
  const session = activeInPane(pane);
  if (!session) { el.innerHTML = ''; return; }

  // Prefer the last prompt-looking path in the buffer; fall back to tracked cwd
  const lines = (session.buffer || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(PROMPT_CWD_RE);
    if (m && m[1]) {
      session.cwd = m[1].trim();
      break;
    }
  }

  const cwd = session.cwd || state.workspace.rootPath || '';
  if (!cwd) { el.innerHTML = ''; return; }
  const parts = cwd.replace(/\\/g, '/').split('/').filter(Boolean);
  let acc = '';
  el.innerHTML = '';
  parts.forEach((part, idx) => {
    acc = acc ? `${acc}/${part}` : (cwd.startsWith('/') ? `/${part}` : `${part}/`);
    const seg = document.createElement('span');
    seg.className = 'term-cwd-seg';
    seg.textContent = idx === 0 ? part : part;
    const target = idx === parts.length - 1 ? cwd : acc.replace(/\/$/, '');
    seg.title = `Open ${target} in File Explorer`;
    seg.addEventListener('click', () => {
      invoke('run_command', { command: `explorer "${target}"`, timeout_seconds: 10 }).catch(e => console.warn(e));
    });
    el.appendChild(seg);
    if (idx < parts.length - 1) {
      const sep = document.createElement('span');
      sep.className = 'term-cwd-sep';
      sep.textContent = '›';
      el.appendChild(sep);
    }
  });
}

function updatePromptDisplay() {
  for (const pane of ['A', 'B']) {
    const promptLabel = document.getElementById(`terminal-prompt-label-${pane}`);
    if (!promptLabel) continue;
    const active = activeInPane(pane);
    if (!active) { promptLabel.textContent = '> '; continue; }
    const cwd = (active.cwd || state.workspace.rootPath || '').replace(/[\\/]+$/, '');
    const isCmd = /cmd\.exe|cmd$/i.test(active.shell || '');
    const isBash = /bash|sh/i.test(active.shell || '');
    if (isCmd) {
      promptLabel.textContent = cwd ? `${cwd}> ` : 'cmd> ';
    } else if (isBash) {
      promptLabel.textContent = cwd ? `${cwd}$ ` : '$ ';
    } else {
      promptLabel.textContent = cwd ? `PS ${cwd}> ` : 'PS> ';
    }
  }
}

async function restoreSavedSessionsList(saved, workspacePath) {
  state.terminal.splitMode = Boolean(saved.splitMode);
  state.terminal.splitRatio = normalizeTerminalSplitRatio(saved.splitRatio);
  const ratioSelect = document.getElementById('terminal-split-ratio');
  if (ratioSelect) ratioSelect.value = String(state.terminal.splitRatio);

  const paneB = document.getElementById('terminal-pane-B');
  const resizer = document.getElementById('terminal-split-resizer');
  if (state.terminal.splitMode) {
    if (paneB) paneB.style.display = 'flex';
    if (resizer) resizer.style.display = '';
    applyTerminalSplitRatio();
  } else {
    if (paneB) paneB.style.display = 'none';
    if (resizer) resizer.style.display = 'none';
    const paneA = document.getElementById('terminal-pane-A');
    if (paneA) paneA.style.flex = '1';
  }

  for (let i = 0; i < saved.sessions.length; i++) {
    const spec = saved.sessions[i];
    const sess = new TerminalSession(i + 1, spec.shell || defaultShellPath(), spec.pane === 'B' && state.terminal.splitMode ? 'B' : 'A');
    if (spec.name) sess.name = spec.name;
    sess.cwd = workspacePath || spec.cwd || '';
    terminalInstances.push(sess);
    sess.startBackendShell();
  }
  const idx = Number.isInteger(saved.activeUserIdx) ? saved.activeUserIdx : 0;
  activeTerminalId = terminalInstances[Math.min(Math.max(0, idx), Math.max(0, terminalInstances.length - 1))]?.id || 1;
  renderPanes();
}

/**
 * Invoked whenever a workspace is opened or switched.
 * Restores the terminal panel open/closed state & Terminals 1..N ONLY if this workspace
 * previously had terminals open; otherwise keeps #bottom-panel completely closed (0px).
 */
export async function onWorkspaceOpened(workspacePath) {
  if (!workspacePath) return;
  state.workspace.rootPath = workspacePath;

  for (const session of terminalInstances) {
    if (session.isBackendConnected) {
      await session.closeBackendShell();
    }
  }
  terminalInstances = [];
  state.terminal.splitMode = false;

  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(normWsKey(workspacePath)) || 'null');
  } catch (_) {}

  if (saved && saved.isOpen && Array.isArray(saved.sessions) && saved.sessions.length > 0) {
    await restoreSavedSessionsList(saved, workspacePath);
    setBottomPanelOpen(true, { persist: false, focus: false });
  } else {
    const paneB = document.getElementById('terminal-pane-B');
    const resizer = document.getElementById('terminal-split-resizer');
    if (paneB) paneB.style.display = 'none';
    if (resizer) resizer.style.display = 'none';
    setBottomPanelOpen(false, { persist: false, focus: false });
    renderPanes();
  }

  updatePromptDisplay();
}

// --- E4: appearance ----------------------------------------------------------

export function applyTerminalAppearance() {
  const t = state.settings.terminal || {};
  for (const pane of ['A', 'B']) {
    const input = document.getElementById(`terminal-command-input-${pane}`);
    if (!input) continue;
    input.style.fontFamily = t.fontFamily;
    input.style.fontSize = `${t.fontSize || 13}px`;
    const caret = t.cursorStyle === 'underline' ? 'underline' : t.cursorStyle === 'bar' ? 'inline' : 'block';
    input.style.caretColor = 'var(--accent-cyan)';
    if (caret === 'block' || caret === 'underline') {
      // Native textareas cannot fully restyle the caret; approximate with cursor color cue
      input.title = `Cursor: ${t.cursorStyle}${t.cursorBlink === false ? ' (no blink)' : ''}`;
    }
  }
  renderPanes();
  persistTerminalSettings();
}

// --- output handling ---------------------------------------------------------

export async function executeTerminalCommand(cmdString) {
  const inputElem = getActiveTerminalInput();
  const active = getActiveSession();
  if (!active) return;

  const command = (cmdString || (inputElem ? inputElem.value : '')).trim();
  if (!command) return;

  if (inputElem) inputElem.value = '';
  const syntaxSpan = document.getElementById(`terminal-input-syntax-${active.pane}`);
  if (syntaxSpan) syntaxSpan.innerHTML = '';

  cmdHistoryIndex = -1;
  saveCommandToHistory(command);
  active.historyIndex = -1;
  active.history.push(command);

  if (command.toLowerCase() === 'cls' || command.toLowerCase() === 'clear') {
    active.buffer = '';
    renderPanes();
    return;
  }
  if (command.toLowerCase() === 'exit') {
    closeTerminalInstance(active.id);
    return;
  }

  const isPwsh = /powershell/i.test(active.shell || '');
  const isBash = /bash|sh/i.test(active.shell || '');
  const cwd = active.cwd || state.workspace.rootPath || '';
  const promptPrefix = isPwsh ? `PS ${cwd}>` : (isBash ? `${cwd}$` : `${cwd}>`);

  appendTerminalText(`\n${promptPrefix} ${command}\n`);
  active.isRunning = true;

  try {
    if (!active.isBackendConnected) {
      await active.startBackendShell();
    }
    if (active.isBackendConnected) {
      // In Windows cmd.exe, if command is cd to another drive (e.g. `cd D:\...`), cmd requires /d
      let cmdToSend = command;
      const isCmd = /cmd\.exe|cmd$/i.test(active.shell);
      const isPwshShell = /powershell|pwsh/i.test(active.shell);
      if (isCmd && /^cd\s+([a-zA-Z]:.*)/i.test(command) && !/^cd\s+\/d\s+/i.test(command)) {
        cmdToSend = command.replace(/^cd\s+/i, 'cd /d ');
      } else if (isPwshShell && /^(cd|set-location|sl|pushd|popd)\b/i.test(command)) {
        cmdToSend = `${command}; Write-Output ("__OX_CWD__=" + (Get-Location).Path)`;
      }
      await invoke('send_terminal_input', {
        sessionId: active.sessionId,
        input: cmdToSend + "\r\n",
      });
      [60, 180, 400, 900].forEach(delay => setTimeout(() => pollActiveTerminalOutput(), delay));
    } else {
      const res = await invoke('run_command', { command, timeout_seconds: 60 });
      let output = '';
      if (res.stdout) output += res.stdout;
      if (res.stderr) output += `\n[STDERR]\n${res.stderr}`;
      const statusBadge = res.success
        ? `\n✓ Exited with code ${res.exit_code} (${res.duration_ms}ms)\n`
        : `\n✗ Exited with code ${res.exit_code ?? 'terminated'} (${res.duration_ms}ms)\n`;
      appendTerminalText(`${output}${statusBadge}`);
    }
    logAudit(`Terminal: "${command}"`);
  } catch (err) {
    appendTerminalText(`\nExecution Error: ${err}\n`);
    logAudit(`Terminal error: "${command}" -> ${err}`);
  } finally {
    active.isRunning = false;
    renderPanes();
    inputElem?.focus();
  }
}

function navigateHistory(direction, inputElem) {
  if (globalCmdHistory.length === 0) return;
  if (direction === -1) {
    if (cmdHistoryIndex === -1) cmdHistoryIndex = globalCmdHistory.length - 1;
    else if (cmdHistoryIndex > 0) cmdHistoryIndex--;
  } else {
    if (cmdHistoryIndex === -1) return;
    if (cmdHistoryIndex < globalCmdHistory.length - 1) cmdHistoryIndex++;
    else { cmdHistoryIndex = -1; inputElem.value = ''; return; }
  }
  inputElem.value = globalCmdHistory[cmdHistoryIndex] || '';
}

async function sendInterruptSignal() {
  const active = getActiveSession();
  if (!active) return;
  appendTerminalText(`^C\n`);
  if (active.isBackendConnected) {
    try {
      await invoke('send_terminal_input', { sessionId: active.sessionId, input: "\x03" });
      setTimeout(() => pollActiveTerminalOutput(), 100);
    } catch (e) {
      console.warn('Failed to send interrupt signal:', e);
    }
  }
}

let ptyPushWired = false;
let ptyRenderRaf = null;

function listenTauriEvent(eventName, handler) {
  if (window.__TAURI__?.event?.listen) {
    return window.__TAURI__.event.listen(eventName, handler);
  }
  return import('@tauri-apps/api/event').then((mod) => mod.listen(eventName, handler));
}

function consumeRawTerminalOutput(session, rawChunk) {
  if (!rawChunk) return;
  const cleanedLines = [];
  for (const line of String(rawChunk).split(/\r?\n/)) {
    const cwdMatch = line.match(/^__OX_CWD__=(.+)$/);
    if (cwdMatch && cwdMatch[1]) {
      session.cwd = cwdMatch[1].trim();
      continue;
    }
    cleanedLines.push(line);
  }
  const cleanText = cleanedLines.join('\n');
  if (!cleanText) return;
  session.buffer += cleanText;
  capBuffer(session);
}

function scheduleTerminalRender() {
  if (ptyRenderRaf) return;
  const raf = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (cb) => setTimeout(cb, 16);
  ptyRenderRaf = raf(() => {
    ptyRenderRaf = null;
    for (const pane of ['A', 'B']) {
      const active = activeInPane(pane);
      if (active) {
        renderBufferFor(active, pane);
        renderCwdBreadcrumb(pane);
      }
    }
    updatePromptDisplay();
  });
}

function wirePtyPushStream() {
  if (ptyPushWired) return false;
  if (!window.__TAURI_INTERNALS__ && !window.__TAURI__) return false;
  ptyPushWired = true;
  listenTauriEvent('pty-data', (ev) => {
    const payload = ev?.payload;
    if (!payload || !payload.sessionId || !payload.data) return;
    const session = terminalInstances.find(s => s.sessionId === payload.sessionId);
    if (!session) return;
    consumeRawTerminalOutput(session, payload.data);
    scheduleTerminalRender();
  }).catch(() => { ptyPushWired = false; });
  return true;
}

function startOutputPolling() {
  if (wirePtyPushStream()) {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    return;
  }
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    const termContent = document.getElementById('tab-content-terminal');
    if (termContent && termContent.style.display !== 'none') {
      pollActiveTerminalOutput();
    }
  }, 250);
}

export async function pollActiveTerminalOutput() {
  // Poll every live pane's active session so split panes both stream
  let dirty = false;
  for (const pane of ['A', 'B']) {
    const session = activeInPane(pane);
    if (!session || !session.isBackendConnected) continue;
    try {
      const newOutput = await invoke('poll_terminal_output', { sessionId: session.sessionId });
      if (newOutput && newOutput.length > 0) {
        consumeRawTerminalOutput(session, newOutput);
        dirty = true;
      }
    } catch (e) { /* session may have died */ }
  }
  if (dirty) scheduleTerminalRender();
}

function capBuffer(session) {
  const scrollback = Math.max(200, (state.settings.terminal?.scrollback) || 1000);
  // Ring-buffer cap by both line count and byte budget, slicing on clean newline boundaries
  const lines = String(session.buffer || '').split('\n');
  if (lines.length > scrollback) {
    session.buffer = lines.slice(-scrollback).join('\n');
  }
  const maxChars = Math.max(20000, scrollback * 120);
  if (session.buffer.length > maxChars) {
    const cut = session.buffer.slice(-Math.floor(maxChars * 0.75));
    const nl = cut.indexOf('\n');
    session.buffer = nl !== -1 ? cut.slice(nl + 1) : cut;
  }
}

function appendTerminalText(text) {
  const active = getActiveSession();
  if (active) {
    active.buffer += text;
    capBuffer(active);
  }
  scheduleTerminalRender();
}

// --- E6: copy / paste / select all --------------------------------------------

function selectAllTerminal() {
  const active = getActiveSession();
  if (!active) return;
  const pane = active.pane;
  const el = document.getElementById(`terminal-stdout-${pane}`);
  if (!el) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function copySelection() {
  const sel = window.getSelection();
  if (sel && sel.toString()) {
    navigator.clipboard.writeText(sel.toString());
    showToast('Copied to clipboard', 'success', 1500);
  }
}

async function pasteToInput(inputElem) {
  try {
    const text = await navigator.clipboard.readText();
    if (inputElem && text) {
      inputElem.value += text;
      inputElem.focus();
    }
  } catch (e) {
    showToast('Clipboard read denied by the browser', 'error', 2500);
  }
}

function showTerminalContextMenu(x, y) {
  document.getElementById('terminal-ctx-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'tree-context-menu';
  menu.id = 'terminal-ctx-menu';
  const items = [
    { label: 'Copy', hint: 'Ctrl+Shift+C', action: copySelection },
    { label: 'Paste', hint: 'Ctrl+Shift+V', action: () => pasteToInput(focusActiveTerminalInput()) },
    { label: 'Select All', hint: 'Ctrl+A', action: selectAllTerminal },
    { type: 'separator' },
    { label: 'Clear Terminal', hint: 'Ctrl+L', action: clearActiveTerminal },
    { label: 'Find in Terminal', hint: 'Ctrl+F', action: openTerminalSearch },
    { label: 'Search History', hint: 'Ctrl+R', action: () => openHistoryPicker(focusActiveTerminalInput()) },
  ];
  for (const item of items) {
    if (item.type === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'tree-context-separator';
      menu.appendChild(sep);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'tree-context-item';
    row.innerHTML = `<span class="ctx-icon"></span><span class="ctx-label">${item.label}</span>${item.hint ? `<span class="ctx-hint">${item.hint}</span>` : ''}`;
    row.addEventListener('click', () => {
      document.getElementById('terminal-ctx-menu')?.remove();
      item.action();
    });
    menu.appendChild(row);
  }
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
  setTimeout(() => {
    const onDown = (e) => {
      if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('mousedown', onDown); }
    };
    document.addEventListener('mousedown', onDown);
  }, 0);
}

// --- E7: terminal search -------------------------------------------------------

let termSearchMatches = [];
let termSearchIndex = -1;
let termSearchTerm = '';
let termSearchSessionId = null;

function wireTerminalSearch() {
  const bar = document.getElementById('terminal-search-bar');
  const input = document.getElementById('terminal-search-input');
  const prev = document.getElementById('terminal-search-prev');
  const next = document.getElementById('terminal-search-next');
  const clear = document.getElementById('terminal-search-clear');
  input?.addEventListener('input', () => runTerminalSearch(input.value));
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); advanceTerminalSearch(1); }
    if (e.key === 'Escape') { e.preventDefault(); closeTerminalSearch(); }
  });
  prev?.addEventListener('click', () => advanceTerminalSearch(-1));
  next?.addEventListener('click', () => advanceTerminalSearch(1));
  clear?.addEventListener('click', closeTerminalSearch);
  bar?.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTerminalSearch(); });
}

function wireTerminalShortcuts() {
  const paneWrap = document.getElementById('terminal-pane-wrap');
  paneWrap?.addEventListener('focusin', (event) => {
    const paneElement = event.target instanceof Element
      ? event.target.closest('.terminal-pane')
      : null;
    if (!paneElement) return;
    const pane = paneElement.id === 'terminal-pane-B' ? 'B' : 'A';
    const session = activeInPane(pane);
    if (!session || activeTerminalId === session.id) return;
    activeTerminalId = session.id;
    renderPanes();
  });
  paneWrap?.addEventListener('keydown', (event) => {
    const paneElement = event.target instanceof Element
      ? event.target.closest('.terminal-pane')
      : null;
    if (!paneElement) return;
    const pane = paneElement.id === 'terminal-pane-B' ? 'B' : 'A';
    const paneSession = activeInPane(pane);
    if (paneSession) activeTerminalId = paneSession.id;

    if (comboMatches(getBinding('terminal.find')?.combo, event)) {
      event.preventDefault();
      event.stopPropagation();
      openTerminalSearch(pane);
    } else if (
      comboMatches(getBinding('terminal.clearScrollback')?.combo, event) ||
      comboMatches('Ctrl+L', event)
    ) {
      event.preventDefault();
      event.stopPropagation();
      clearActiveTerminal(pane);
    } else if (comboMatches(getBinding('terminal.split')?.combo, event)) {
      event.preventDefault();
      event.stopPropagation();
      toggleTerminalSplit();
    }
  });
}

export function openTerminalSearch(pane) {
  const bar = document.getElementById('terminal-search-bar');
  if (!bar) return;
  if (pane) {
    const session = activeInPane(pane);
    if (session) activeTerminalId = session.id;
  }
  bar.style.display = 'flex';
  const input = document.getElementById('terminal-search-input');
  input?.focus();
  input?.select();
}

function closeTerminalSearch() {
  const bar = document.getElementById('terminal-search-bar');
  if (bar) bar.style.display = 'none';
  termSearchMatches = [];
  termSearchIndex = -1;
  termSearchTerm = '';
  termSearchSessionId = null;
  const count = document.getElementById('terminal-search-count');
  if (count) count.textContent = '0/0';
  // Re-render buffer without highlights
  const active = getActiveSession();
  if (active) {
    renderBufferFor(active, active.pane);
  }
  focusActiveTerminalInput()?.focus();
}

function runTerminalSearch(term, preserveIndex = false) {
  termSearchTerm = term;
  const active = getActiveSession();
  const keepCurrent = preserveIndex && active?.id === termSearchSessionId;
  const previousIndex = keepCurrent ? termSearchIndex : -1;
  termSearchMatches = [];
  termSearchIndex = -1;
  termSearchSessionId = active?.id ?? null;
  const countEl = document.getElementById('terminal-search-count');
  if (!active || !term) {
    if (countEl) countEl.textContent = '0/0';
    if (active) renderBufferFor(active, active.pane);
    return;
  }
  const el = document.getElementById(`terminal-history-${active.pane}`) || document.getElementById(`terminal-stdout-${active.pane}`);
  if (!el) return;

  // Highlight matches by re-rendering the buffer with <mark> wrappers.
  // Escape first, then mark literal occurrences of the escaped term.
  const safe = parseAnsiToHtml(active.buffer);
  const escTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escTermHtml = escapeHtmlText(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let count = 0;
  const marked = safe.replace(new RegExp(escTermHtml, 'gi'), (m) => {
    count++;
    return `<mark class="term-search-mark" data-match-idx="${count - 1}">${m}</mark>`;
  });
  termSearchMatches = new Array(count).fill(0).map((_, i) => i);
  el.innerHTML = marked;
  termSearchIndex = count > 0 ? Math.min(Math.max(previousIndex, 0), count - 1) : -1;
  if (countEl) countEl.textContent = count > 0 ? `${termSearchIndex + 1}/${count}` : '0/0';
  if (count > 0) {
    scrollToMatch(termSearchIndex, el);
  }
}

function advanceTerminalSearch(dir) {
  if (termSearchMatches.length === 0) return;
  termSearchIndex = (termSearchIndex + dir + termSearchMatches.length) % termSearchMatches.length;
  const countEl = document.getElementById('terminal-search-count');
  if (countEl) countEl.textContent = `${termSearchIndex + 1}/${termSearchMatches.length}`;
  const active = getActiveSession();
  const el = active ? document.getElementById(`terminal-stdout-${active.pane}`) : null;
  if (el) scrollToMatch(termSearchIndex, el);
}

function scrollToMatch(idx, el) {
  const mark = el.querySelector(`mark.term-search-mark[data-match-idx="${idx}"]`);
  if (mark) {
    el.querySelectorAll('mark.term-search-mark.current').forEach(m => m.classList.remove('current'));
    mark.classList.add('current');
    mark.scrollIntoView({ block: 'center' });
  }
}

// --- E9: history picker ---------------------------------------------------------

function openHistoryPicker(inputElem) {
  document.getElementById('terminal-history-popover')?.remove();
  const pop = document.createElement('div');
  pop.className = 'command-palette';
  pop.id = 'terminal-history-popover';
  pop.style.cssText = 'position: fixed; bottom: 220px; left: 50%; transform: translateX(-50%); width: 520px; z-index: 2800;';
  pop.innerHTML = `
    <input type="text" id="term-history-filter" placeholder="Reverse search — filter command history…" />
    <div class="command-palette-list" id="term-history-list" style="max-height: 300px;"></div>
  `;
  document.body.appendChild(pop);

  const filterEl = pop.querySelector('#term-history-filter');
  const listEl = pop.querySelector('#term-history-list');
  const history = [...globalCmdHistory].reverse();

  const renderList = (q = '') => {
    const filtered = q ? history.filter(h => h.toLowerCase().includes(q.toLowerCase())) : history;
    listEl.innerHTML = '';
    filtered.slice(0, 50).forEach((cmd, i) => {
      const item = document.createElement('div');
      item.className = 'command-palette-item';
      item.innerHTML = `<span class="cp-icon">❯</span><span class="cp-title" style="font-family: var(--font-mono); font-size: 11px;">${escapeHtmlText(cmd)}</span>`;
      item.addEventListener('click', () => {
        if (inputElem) { inputElem.value = cmd; inputElem.focus(); }
        pop.remove();
      });
      listEl.appendChild(item);
    });
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="command-palette-empty">No matching history.</div>';
    }
  };
  renderList();
  filterEl.addEventListener('input', () => renderList(filterEl.value));
  filterEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') pop.remove();
  });
  filterEl.focus();
  setTimeout(() => {
    const onDown = (e) => {
      if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('mousedown', onDown); }
    };
    document.addEventListener('mousedown', onDown);
  }, 0);
}

// --- E10: link handling ---------------------------------------------------------

async function handleTerminalLink(link) {
  const type = link.dataset.termLink;
  if (type === 'url') {
    const url = link.dataset.url;
    if (!/^https?:\/\//i.test(url)) return;
    invoke('run_command', { command: `explorer "${url}"`, timeout_seconds: 10 })
      .catch(e => showToast(`Could not open URL: ${e}`, 'error'));
    return;
  }
  if (type === 'file') {
    let path = link.dataset.path;
    const line = parseInt(link.dataset.line, 10);
    const col = parseInt(link.dataset.col, 10) || 1;
    if (state.workspace?.rootPath && !/^[a-zA-Z]:[/\\]|^\//.test(path)) {
      const sep = state.workspace.rootPath.includes('\\') ? '\\' : '/';
      const cleanPath = path.replace(/^(\.\/|\.\\)/, '');
      path = `${state.workspace.rootPath}${sep}${cleanPath}`;
    }
    try {
      const fileData = await invoke('read_file', { path });
      if (fileData.is_binary) {
        showToast('Binary file — opening its folder instead', 'info', 2200);
        const dir = path.replace(/[\\/][^\\/]+$/, '');
        invoke('run_command', { command: `explorer "${dir}"`, timeout_seconds: 10 }).catch(() => {});
        return;
      }
      const m = await import('../editor/monaco.js');
      m.openFileInTab(fileData);
      const ed = m.getActiveEditor();
      if (ed && Number.isFinite(line)) {
        ed.revealLineInCenter(line);
        ed.setPosition({ lineNumber: line, column: col });
        ed.focus();
      }
    } catch (e) {
      showToast(`Could not open ${path}: ${e}`, 'error', 3000);
    }
  }
}

// --- misc ------------------------------------------------------------------------

export function logAudit(message) {
  const logsContainer = document.getElementById('agent-audit-logs');
  if (logsContainer) {
    const entry = document.createElement('div');
    entry.style.padding = '2px 0';
    entry.style.borderBottom = '1px solid rgba(255,255,255,0.05)';
    entry.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
    logsContainer.appendChild(entry);
    logsContainer.scrollTop = logsContainer.scrollHeight;
  }
}

async function runValidationTests() {
  const card = document.getElementById('validation-report-card');
  if (!card) return;
  card.innerHTML = `<span class="spinner"></span> Running automated test suite in workspace...`;
  try {
    const res = await invoke('execute_tool', {
      name: 'run_tests',
      arguments: {},
      mode: 'agent_pro',
    });
    const isSuccess = res.success;
    card.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
        <span style="font-weight: 600; color: ${isSuccess ? 'var(--accent-green)' : 'var(--accent-red)'};">
          ${isSuccess ? '✓ Tests Passed' : '✗ Tests Failed'}
        </span>
        <span style="font-size: 11px; color: var(--text-muted);">${res.duration_ms}ms</span>
      </div>
      <div style="font-family: var(--font-mono); font-size: 11px; background: var(--bg-activity); padding: 8px; border-radius: 4px; max-height: 140px; overflow-y: auto;">
        ${escapeHtmlText(res.stdout || res.stderr || 'No output recorded').replace(/\n/g, '<br>')}
      </div>
    `;
    logAudit(`Validation tests completed: ${isSuccess ? 'PASSED' : 'FAILED'}`);
  } catch (e) {
    card.innerHTML = `<div style="color: var(--accent-red);">Validation check error: ${e}</div>`;
  }
}

// ==========================================================================
// Tab completion — completes file/folder paths like a real terminal
// ==========================================================================

async function handleTabCompletion(inputElem) {
  const value = inputElem.value;
  const caret = inputElem.selectionStart ?? value.length;

  // Get the current token (last word before cursor)
  const before = value.slice(0, caret);
  const tokenMatch = before.match(/([^\s]*)$/);
  const token = tokenMatch ? tokenMatch[1] : '';
  if (!token) return;

  // Split into directory part and filename prefix
  const lastSlash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  const dirPart = lastSlash >= 0 ? token.slice(0, lastSlash + 1) : '';
  const filePrefix = lastSlash >= 0 ? token.slice(lastSlash + 1) : token;

  // Determine the search directory
  const session = getActiveSession();
  const baseCwd = session?.cwd || state.workspace.rootPath || '.';

  // Ask the backend for matching files
  try {
    const searchDir = dirPart ? `${baseCwd}/${dirPart}`.replace(/\/+/g, '/').replace(/\\\\/g, '/') : baseCwd;
    const results = await invoke('search_workspace', {
      query: filePrefix,
      maxResults: 20,
    });

    // Filter results that are in the current directory level (not nested)
    const matches = (results || []).filter(r => {
      const rel = r.file || '';
      // Must be in the same directory (no additional slashes after the dir part)
      const afterDir = dirPart ? rel.slice(rel.indexOf(dirPart) + dirPart.length) : rel;
      return rel.includes(dirPart) && !afterDir.includes('/');
    });

    if (matches.length === 0) return;

    if (matches.length === 1) {
      // Single match — complete it
      const match = matches[0];
      const fileName = (match.file || '').split('/').pop().split('\\').pop();
      const completed = before.slice(0, before.length - token.length) + dirPart + fileName;
      inputElem.value = completed + value.slice(caret);
      inputElem.setSelectionRange(completed.length, completed.length);
    } else {
      // Multiple matches — show a brief list in the terminal buffer
      const session2 = getActiveSession();
      if (session2) {
        const names = matches.slice(0, 10).map(m => (m.file || '').split('/').pop()).join('  ');
        session2.buffer += `\n${names}\n`;
        if (matches.length > 10) session2.buffer += `  …and ${matches.length - 10} more\n`;
        renderPanes();
      }

      // Complete to common prefix
      const names = matches.map(m => (m.file || '').split('/').pop().split('\\').pop()).sort();
      let common = names[0] || '';
      for (const name of names) {
        while (!name.startsWith(common)) {
          common = common.slice(0, -1);
        }
      }
      if (common.length > filePrefix.length) {
        const completed = before.slice(0, before.length - token.length) + dirPart + common;
        inputElem.value = completed + value.slice(caret);
        inputElem.setSelectionRange(completed.length, completed.length);
      }
    }
  } catch (e) {
    // Silent — Tab completion is best-effort
  }
}

// ===========================================================================
// Dedicated AI Terminals (Up to 3: 🤖 Agent 1, 🤖 Agent 2, 🤖 Agent 3)
// ===========================================================================

let agentStreamWired = false;
export function ensureAgentBashTerminalStream() {
  if (agentStreamWired) return;
  if (!window.__TAURI_INTERNALS__ && !window.__TAURI__) return;
  agentStreamWired = true;
  listenTauriEvent('agent-bash-chunk', (ev) => {
    const p = ev?.payload;
    if (!p) return;
    const slot = Math.min(Math.max(1, Number(p.slot) || 1), 3);
    const term = p.started
      ? getOrCreateAgentTerminal(slot, p.purpose || 'Command')
      : terminalInstances.find(t => t.isAgent && t.agentSlot === slot);
    if (!term) return;

    if (p.started) {
      startAgentTerminalRun({
        callId: p.call_id,
        slot,
        command: p.command,
        purpose: p.purpose || 'Command',
        cwd: p.cwd || state.workspace?.rootPath || '',
        timeoutSecs: p.timeout_seconds || 60,
      });
      return;
    }

    if (!p.done && p.chunk) {
      term.buffer += p.stream === 'stderr' ? `\x1b[31m${p.chunk}\x1b[0m` : p.chunk;
      capBuffer(term);
      renderBufferFor(activeInPane(term.pane), term.pane);
      return;
    }

    if (p.done) {
      finishAgentTerminalRun({
        callId: p.call_id,
        slot,
        command: p.command,
        exitCode: p.exit_code,
        timedOut: Boolean(p.timed_out),
        durationMs: p.duration_ms,
        skipAppendOutput: true,
      });
    }
  }).catch(() => { agentStreamWired = false; });
}

function ensureAgentTimerInterval() {
  if (agentTimerIntervalId) return;
  agentTimerIntervalId = setInterval(() => {
    const runningAgents = terminalInstances.filter(t => t.isAgent && t.isRunning);
    if (runningAgents.length === 0) {
      stopAgentTimerIfIdle();
      return;
    }
    for (const term of runningAgents) {
      const cap = term.timeoutSecs || 60;
      const elapsed = Math.max(0, Math.floor((Date.now() - (term.startedAtMs || Date.now())) / 1000));
      document.querySelectorAll(`[data-agent-timer-slot="${term.agentSlot}"]`).forEach((pill) => {
        pill.textContent = `⏱ ${elapsed}s/${cap}s`;
        pill.classList.toggle('is-warn', elapsed >= Math.floor(cap * 0.8));
      });
    }
    updateAgentTerminalStatusPill();
    const agentsView = document.getElementById('tab-content-ai-agents');
    if (agentsView && agentsView.style.display !== 'none') {
      renderAiAgentsPanel();
    }
  }, 1000);
}

function stopAgentTimerIfIdle() {
  const anyRunning = terminalInstances.some(t => t.isAgent && t.isRunning);
  if (!anyRunning && agentTimerIntervalId) {
    clearInterval(agentTimerIntervalId);
    agentTimerIntervalId = null;
  }
}

export function updateAgentTerminalStatusPill() {
  const pill = document.getElementById('sb-agent-terminal-pill');
  const txt = document.getElementById('sb-agent-terminal-text');
  if (!pill || !txt) return;
  const running = terminalInstances.filter(t => t.isAgent && t.isRunning);
  if (running.length === 0) {
    pill.style.display = 'none';
    return;
  }
  const primary = running[0];
  const elapsed = Math.max(0, Math.floor((Date.now() - (primary.startedAtMs || Date.now())) / 1000));
  const cap = primary.timeoutSecs || 60;
  const cmdShort = String(primary.runningCmd || primary.purpose || 'command').slice(0, 28);
  const extra = running.length > 1 ? ` (+${running.length - 1})` : '';
  txt.textContent = `Agent ${primary.agentSlot}: ${cmdShort} · ⏱ ${elapsed}s/${cap}s${extra}`;
  pill.style.display = 'inline-flex';
}

export function getOrCreateAgentTerminal(slot = 1, purpose = '') {
  const safeSlot = Math.min(Math.max(1, slot), 3);
  let term = terminalInstances.find(t => t.isAgent && t.agentSlot === safeSlot);
  if (!term) {
    const defaultProfile = SHELL_PROFILES.find(p => p.id === state.terminal?.defaultShell) || SHELL_PROFILES[0];
    term = new TerminalSession(nextTerminalId(), defaultProfile.shell, 'A');
    term.isAgent = true;
    term.agentSlot = safeSlot;
    term.purpose = purpose || `Slot ${safeSlot}`;
    term.name = `🤖 Agent ${safeSlot}`;
    terminalInstances.push(term);
    renderPanes();
  } else if (purpose) {
    term.purpose = purpose;
  }
  return term;
}

export function startAgentTerminalRun({ callId = '', slot = 1, command = '', purpose = 'Command', cwd = '', timeoutSecs = 60 } = {}) {
  const safeSlot = Math.min(Math.max(1, slot), 3);
  const term = getOrCreateAgentTerminal(safeSlot, purpose);
  if (term.isRunning && term.callId && term.callId === callId) {
    return term;
  }
  term.isRunning = true;
  term.callId = callId || `call_${Date.now()}`;
  term.runningCmd = command;
  term.purpose = purpose;
  term.cwd = cwd || term.cwd || state.workspace?.rootPath || '';
  term.startedAtMs = Date.now();
  term.timeoutSecs = Number(timeoutSecs) || 60;
  term.lastExitCode = null;
  term.lastTimedOut = false;

  const formattedCwd = term.cwd;
  term.buffer += `\r\n\x1b[36m🤖 [Agent ${safeSlot} · ${purpose} · Timer ${term.timeoutSecs}s]\x1b[0m \x1b[90m(${formattedCwd})\x1b[0m\r\n\x1b[32m$ ${command}\x1b[0m\r\n`;
  capBuffer(term);

  setBottomPanelOpen(true, { persist: false, focus: false, tab: 'terminal' });
  switchTerminalInstance(term.id);
  ensureAgentTimerInterval();
  updateAgentTerminalStatusPill();
  updatePanelBadges();
  renderPanes();
  return term;
}

export function finishAgentTerminalRun({
  callId = '',
  slot = 1,
  exitCode = 0,
  timedOut = false,
  durationMs = null,
  stdout = '',
  stderr = '',
  skipAppendOutput = false,
} = {}) {
  const safeSlot = Math.min(Math.max(1, slot), 3);
  const term = terminalInstances.find(t => t.isAgent && t.agentSlot === safeSlot);
  if (!term) return;
  if (!term.isRunning && callId && term.callId !== callId) return;

  if (!skipAppendOutput) {
    const alreadyHasBody = stdout && term.buffer.includes(stdout.slice(0, Math.min(80, stdout.length)));
    if (stdout && !alreadyHasBody) term.buffer += stdout;
    if (stderr && !term.buffer.includes(stderr.slice(0, Math.min(80, stderr.length)))) {
      term.buffer += `\x1b[31m${stderr}\x1b[0m`;
    }
  }

  term.isRunning = false;
  term.runningCmd = null;
  term.lastExitCode = exitCode ?? (timedOut ? null : 0);
  term.lastTimedOut = Boolean(timedOut);
  term.finishedElapsedSecs = term.startedAtMs ? Math.max(0, Math.round((Date.now() - term.startedAtMs) / 1000)) : null;

  const durStr = durationMs ? ` (${durationMs}ms)` : '';
  if (timedOut) {
    term.buffer += `\r\n\x1b[33m[⏱ Timer Ended (${term.timeoutSecs || 60}s) — Output auto-captured & returned to AI Agent]\x1b[0m\r\n`;
  } else if (exitCode !== undefined && exitCode !== null && exitCode !== 0) {
    term.buffer += `\r\n\x1b[31m[✗ Process exited with code ${exitCode}${durStr}]\x1b[0m\r\n`;
    showTerminalDebugErrorPill(term, exitCode);
  } else {
    term.buffer += `\r\n\x1b[32m[✓ Exited with code ${exitCode ?? 0}${durStr}]\x1b[0m\r\n`;
  }
  capBuffer(term);

  stopAgentTimerIfIdle();
  updateAgentTerminalStatusPill();
  updatePanelBadges();
  renderPanes();
  renderAiAgentsPanel();
}

export function isCriticalCommand(command) {
  if (!command || typeof command !== 'string') return false;
  const c = command.toLowerCase().trim();
  const criticalPatterns = [
    /\bgit\s+push\b/,
    /\bgit\s+reset\s+--hard\b/,
    /\bgit\s+clean\s+-f/,
    /\bgit\s+checkout\s+--\s+\./,
    /\brm\s+-rf\s+[\/~]/,
    /\bformat\s+[a-z]:/i,
    /\bsudo\s+/,
    /\brunas\s+/
  ];
  return criticalPatterns.some(re => re.test(c));
}

export async function sendCommandToUserTerminal(command, explanation = '') {
  setBottomPanelOpen(true, { persist: true, focus: false, tab: 'terminal' });
  ensureDefaultUserTerminal({ spawnShell: true });
  const userTerm = terminalInstances.find(t => !t.isAgent) || terminalInstances[0];
  if (!userTerm) return;
  switchTerminalInstance(userTerm.id);
  const inputA = document.getElementById('terminal-command-input-A');
  if (inputA) {
    inputA.value = command;
    inputA.dispatchEvent(new Event('input', { bubbles: true }));
    inputA.focus();
  }
  const expText = explanation ? ` (${explanation})` : '';
  showToast(`Sent to user terminal: ${command}${expText} — press Enter to run`, 'info', 4000);
}

export async function executeAgentTerminalCommand(command, cwd = null, slot = 1, purpose = 'Task', timeoutSeconds = 60) {
  const safeSlot = Math.min(Math.max(1, slot), 3);
  const callId = `agent_exec_${Date.now()}`;
  const formattedCwd = cwd || state.workspace.rootPath || '';
  startAgentTerminalRun({
    callId,
    slot: safeSlot,
    command,
    purpose,
    cwd: formattedCwd,
    timeoutSecs: timeoutSeconds,
  });

  try {
    const res = await invoke('run_command', {
      command,
      cwd: formattedCwd,
      timeoutSeconds,
    });
    finishAgentTerminalRun({
      callId,
      slot: safeSlot,
      exitCode: res?.exit_code,
      timedOut: Boolean(res?.timed_out),
      durationMs: res?.duration_ms,
      stdout: res?.stdout || '',
      stderr: res?.stderr || '',
    });
    return res;
  } catch (err) {
    finishAgentTerminalRun({
      callId,
      slot: safeSlot,
      exitCode: -1,
      stderr: `\nExecution Error: ${err}\n`,
    });
    throw err;
  }
}

export function showTerminalDebugErrorPill(term, exitCode) {
  document.getElementById('ox-term-debug-pill')?.remove();
  const btn = document.createElement('button');
  btn.id = 'ox-term-debug-pill';
  btn.type = 'button';
  btn.className = 'ox-term-debug-pill';
  btn.innerHTML = `<span>🐞 Debug Error in Chat</span><span style="opacity:0.75;font-size:10px;">(exit ${exitCode})</span>`;
  btn.addEventListener('click', () => {
    const plain = String(term?.buffer || '')
      .replace(/\x1b\[[0-9;]*m/g, '')
      .split(/\r?\n/)
      .slice(-30)
      .join('\n')
      .trim();
    const input = document.getElementById('agent-input');
    const agentPanel = document.getElementById('agent-panel');
    if (agentPanel && agentPanel.classList.contains('collapsed')) {
      document.getElementById('btn-toggle-agent')?.click();
    }
    if (input) {
      input.value = `Debug this terminal failure (exit code ${exitCode}):\n\`\`\`text\n${plain}\n\`\`\``;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    }
    btn.remove();
  });
  document.body.appendChild(btn);
  setTimeout(() => { if (btn.isConnected) btn.remove(); }, 18000);
}

export function renderAiAgentsPanel() {
  const container = document.getElementById('ai-agents-panel-list');
  if (!container) return;
  const agentSlots = [1, 2, 3];
  container.innerHTML = agentSlots.map(slot => {
    const term = terminalInstances.find(t => t.isAgent && t.agentSlot === slot);
    const isRunning = term?.isRunning || false;
    const elapsed = isRunning && term?.startedAtMs ? Math.max(0, Math.floor((Date.now() - term.startedAtMs) / 1000)) : 0;
    const cap = term?.timeoutSecs || 60;
    const statusLabel = isRunning
      ? `● Running · ⏱ ${elapsed}s/${cap}s`
      : (term?.lastTimedOut
        ? `⏱ Timer Ended (${cap}s)`
        : (term?.lastExitCode !== null && term?.lastExitCode !== undefined ? `Exit ${term.lastExitCode}` : 'Idle'));
    const buffer = term?.buffer || '';
    const lastOutput = buffer.trim()
      ? buffer.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-6).join('\n')
      : '(agent terminal standby — max 3 AI slots)';
    return `
      <div class="agent-terminal-card" style="background: var(--bg-surface); border: 1px solid var(--border-color); border-radius: var(--radius-md, 8px); padding: 12px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); transition: border-color var(--trans-fast);">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="font-weight: 600; font-size: 12px; color: var(--accent-cyan, #39c5bb);">🤖 Agent ${slot} Terminal</span>
            <span style="font-size: 10px; padding: 2px 8px; border-radius: 9999px; background: ${isRunning ? 'rgba(57,197,187,0.15)' : 'var(--bg-hover)'}; color: ${isRunning ? 'var(--accent-cyan)' : 'var(--text-muted)'}; font-weight: 500; font-variant-numeric: tabular-nums;">${escapeHtmlText(statusLabel)}</span>
          </div>
          <div style="display: flex; gap: 6px;">
            <button class="btn btn-secondary btn-sm btn-open-agent-term" data-slot="${slot}" style="font-size: 11px; padding: 3px 10px; border-radius: 6px;">Switch View</button>
            ${isRunning ? `<button class="btn btn-danger btn-sm btn-kill-agent-term" data-slot="${slot}" style="font-size: 11px; padding: 3px 10px; border-radius: 6px;">Kill</button>` : ''}
          </div>
        </div>
        <div style="font-family: 'JetBrains Mono', 'SF Mono', Consolas, monospace; font-size: 11px; line-height: 1.45; color: var(--text-secondary); background: var(--bg-canvas, var(--bg-app)); border: 1px solid var(--border-subtle); padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; max-height: 110px; overflow-y: auto;">${escapeHtmlText(lastOutput)}</div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.btn-open-agent-term').forEach(btn => {
    btn.addEventListener('click', () => {
      const slot = parseInt(btn.dataset.slot, 10);
      const term = getOrCreateAgentTerminal(slot);
      setBottomPanelOpen(true, { persist: false, tab: 'terminal' });
      switchTerminalInstance(term.id);
    });
  });

  container.querySelectorAll('.btn-kill-agent-term').forEach(btn => {
    btn.addEventListener('click', () => {
      const slot = parseInt(btn.dataset.slot, 10);
      const term = terminalInstances.find(t => t.isAgent && t.agentSlot === slot);
      if (term) term.killRunningProcess();
      renderAiAgentsPanel();
    });
  });
}

export function updatePanelBadges() {
  const agentsBadge = document.getElementById('panel-badge-agents');
  if (agentsBadge) {
    const runningCount = terminalInstances.filter(t => t.isAgent && t.isRunning).length;
    agentsBadge.textContent = runningCount > 0 ? `${runningCount}/3 running` : '3';
  }
}
