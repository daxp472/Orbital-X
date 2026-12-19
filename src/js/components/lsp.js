import * as monaco from 'monaco-editor';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { state } from '../state/store.js';

let initialized = false;
let providersRegistered = false;
let cachedStatuses = [];
const diagnosticsByPath = new Map();
const changeTimers = new Map();

function isTauriEnv() {
  return Boolean(typeof window !== 'undefined' && (window.__TAURI_INTERNALS__ || window.__TAURI__));
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toWorkspaceRelative(rawPath) {
  const p = String(rawPath || '').replace(/\\/g, '/');
  const root = String(state.workspace?.rootPath || state.workspacePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (root && p.toLowerCase().startsWith((root + '/').toLowerCase())) {
    return p.slice(root.length + 1);
  }
  return p;
}

function findMonacoModelForPath(relOrAbsPath) {
  const target = toWorkspaceRelative(relOrAbsPath).toLowerCase();
  for (const model of monaco.editor.getModels()) {
    const modelPath = toWorkspaceRelative(model.uri?.fsPath || model.uri?.path || '').toLowerCase();
    if (modelPath === target || modelPath.endsWith('/' + target) || target.endsWith('/' + modelPath)) {
      return model;
    }
  }
  return null;
}

function applyDiagnosticsToMonaco(path, items) {
  diagnosticsByPath.set(toWorkspaceRelative(path), Array.isArray(items) ? items : []);
  const model = findMonacoModelForPath(path);
  if (!model) return;

  const markers = (Array.isArray(items) ? items : []).map((d) => {
    const sev =
      d.severity === 'error'
        ? monaco.MarkerSeverity.Error
        : d.severity === 'warning'
        ? monaco.MarkerSeverity.Warning
        : d.severity === 'info'
        ? monaco.MarkerSeverity.Info
        : monaco.MarkerSeverity.Hint;
    return {
      severity: sev,
      startLineNumber: (d.range?.startLine ?? 0) + 1,
      startColumn: (d.range?.startChar ?? 0) + 1,
      endLineNumber: (d.range?.endLine ?? 0) + 1,
      endColumn: Math.max((d.range?.endChar ?? 0) + 1, (d.range?.startChar ?? 0) + 2),
      message: d.message || '',
      source: d.source || 'LSP',
      code: d.code || undefined,
    };
  });

  monaco.editor.setModelMarkers(model, 'orbital-lsp', markers);
}

export function updateLspStatusPill(statuses = cachedStatuses) {
  const pill = document.getElementById('sb-lsp-indicator');
  const textEl = document.getElementById('sb-lsp-text');
  const dotEl = document.getElementById('sb-lsp-dot');
  const diagEl = document.getElementById('sb-lsp-diag-count');
  if (!pill || !textEl) return;

  const list = Array.isArray(statuses) ? statuses : [];
  const ready = list.filter((s) => s.status === 'ready');
  const starting = list.filter((s) => s.status === 'starting');
  const totalErrors = [...diagnosticsByPath.values()]
    .flat()
    .filter((d) => d.severity === 'error').length;
  const totalWarnings = [...diagnosticsByPath.values()]
    .flat()
    .filter((d) => d.severity === 'warning').length;

  const displayServerName = (srv) => {
    if (!srv) return 'LSP';
    if (srv.serverName === 'typescript-language-server') return 'TS/JS';
    return srv.serverName;
  };

  if (ready.length > 0) {
    textEl.textContent = ready.length === 1 ? `LSP: ${displayServerName(ready[0])} Ready` : `LSP: ${ready.length} active`;
    if (dotEl) dotEl.style.backgroundColor = 'var(--accent-green, #30d158)';
  } else if (starting.length > 0) {
    textEl.textContent = `LSP: starting ${displayServerName(starting[0])}…`;
    if (dotEl) dotEl.style.backgroundColor = 'var(--accent-amber, #ff9f0a)';
  } else if (list.length > 0) {
    const first = list[0];
    textEl.textContent = first.status === 'unavailable' && first.serverName === 'typescript-language-server'
      ? 'LSP: Install TS/JS'
      : `LSP: ${displayServerName(first)} (${first.status})`;
    if (dotEl) {
      dotEl.style.backgroundColor = list.some((s) => s.status === 'unavailable' || s.status === 'error')
        ? 'var(--accent-amber, #ff9f0a)'
        : 'var(--text-muted, #8e8e93)';
    }
  } else {
    textEl.textContent = 'LSP: idle';
    if (dotEl) dotEl.style.backgroundColor = 'var(--text-muted, #8e8e93)';
  }

  if (diagEl) {
    if (totalErrors > 0 || totalWarnings > 0) {
      diagEl.style.display = 'inline';
      diagEl.textContent = `${totalErrors}E · ${totalWarnings}W`;
    } else {
      diagEl.style.display = 'none';
    }
  }

  pill.title =
    list.length === 0
      ? 'Native LSP Client (Open a workspace file to start)'
      : list.map((s) => `${s.serverName}: ${s.status}${s.error ? ` (${s.error})` : ''}`).join('\n');
}

function registerMonacoLspProviders() {
  if (providersRegistered) return;
  providersRegistered = true;

  monaco.editor.registerCommand('orbital.fixWithAi', async (_accessor, payload) => {
    try {
      const input = document.getElementById('agent-input');
      const agentPanel = document.getElementById('agent-panel');
      if (agentPanel && agentPanel.classList.contains('collapsed')) {
        document.getElementById('btn-toggle-agent')?.click();
      }
      if (input && payload) {
        input.value = `Fix this diagnostic in \`${payload.path}\` (Line ${payload.line}):\n> ${payload.message}\n\n\`\`\`\n${payload.snippet || ''}\n\`\`\``;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
    } catch (e) {
      console.warn('[LSP] Fix with Orbital AI failed:', e);
    }
  });

  for (const lang of ['rust', 'typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'python', 'go', 'css', 'html']) {
    monaco.languages.registerCodeActionProvider(lang, {
      provideCodeActions(model, range, context) {
        const markers = (context?.markers && context.markers.length > 0)
          ? context.markers
          : monaco.editor.getModelMarkers({ resource: model.uri }).filter(m =>
              m.startLineNumber <= range.endLineNumber && m.endLineNumber >= range.startLineNumber
            );
        if (!markers || markers.length === 0) return { actions: [], dispose: () => {} };
        const top = markers[0];
        const path = toWorkspaceRelative(model.uri?.fsPath || model.uri?.path || '');
        const start = Math.max(1, top.startLineNumber - 3);
        const end = Math.min(model.getLineCount(), top.endLineNumber + 3);
        const snippet = model.getValueInRange({
          startLineNumber: start,
          startColumn: 1,
          endLineNumber: end,
          endColumn: model.getLineMaxColumn(end),
        });
        return {
          actions: [{
            title: `✨ Fix with Orbital AI: ${String(top.message || '').slice(0, 64)}`,
            kind: 'quickfix',
            diagnostics: markers,
            isPreferred: true,
            command: {
              id: 'orbital.fixWithAi',
              title: 'Fix with Orbital AI',
              arguments: [{ path, line: top.startLineNumber, message: top.message, snippet }],
            },
          }],
          dispose: () => {},
        };
      },
    });
  }

  const languages = ['rust', 'typescript', 'javascript', 'python', 'go'];

  for (const lang of languages) {
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: ['.', ':', '/', '"', "'"],
      provideCompletionItems: async (model, position) => {
        if (!isTauriEnv()) return { suggestions: [] };
        const path = toWorkspaceRelative(model.uri?.fsPath || model.uri?.path || '');
        if (!path) return { suggestions: [] };
        try {
          const res = await invoke('lsp_completion', {
            path,
            line: position.lineNumber - 1,
            character: position.column - 1,
          });
          const rawItems = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []);
          const word = model.getWordUntilPosition(position);
          const range = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: word.startColumn,
            endColumn: word.endColumn,
          };
          const suggestions = rawItems.slice(0, 60).map((item) => ({
            label: item.label || '',
            kind: monaco.languages.CompletionItemKind.Function,
            detail: item.detail || '',
            documentation: typeof item.documentation === 'string'
              ? item.documentation
              : (item.documentation?.value || ''),
            insertText: item.insertText || item.label || '',
            range,
          }));
          return { suggestions };
        } catch (_) {
          return { suggestions: [] };
        }
      },
    });

    monaco.languages.registerHoverProvider(lang, {
      provideHover: async (model, position) => {
        if (!isTauriEnv()) return null;
        const path = toWorkspaceRelative(model.uri?.fsPath || model.uri?.path || '');
        if (!path) return null;
        try {
          const res = await invoke('lsp_hover', {
            path,
            line: position.lineNumber - 1,
            character: position.column - 1,
          });
          if (!res || !res.contents) return null;
          const contents = Array.isArray(res.contents)
            ? res.contents.map((c) => ({ value: typeof c === 'string' ? c : (c.value || '') }))
            : [{ value: typeof res.contents === 'string' ? res.contents : (res.contents.value || '') }];
          return { contents: contents.filter((c) => c.value) };
        } catch (_) {
          return null;
        }
      },
    });

    monaco.languages.registerDefinitionProvider(lang, {
      provideDefinition: async (model, position) => {
        if (!isTauriEnv()) return null;
        const path = toWorkspaceRelative(model.uri?.fsPath || model.uri?.path || '');
        if (!path) return null;
        try {
          const locs = await invoke('lsp_goto_definition', {
            path,
            line: position.lineNumber - 1,
            character: position.column - 1,
          });
          if (!Array.isArray(locs) || locs.length === 0) return null;
          return locs.map((loc) => ({
            uri: monaco.Uri.parse(loc.uri),
            range: {
              startLineNumber: loc.line || 1,
              startColumn: loc.column || 1,
              endLineNumber: loc.endLine || loc.line || 1,
              endColumn: (loc.column || 1) + 1,
            },
          }));
        } catch (_) {
          return null;
        }
      },
    });
  }
}

export async function initLspClient() {
  if (initialized) return;
  initialized = true;

  registerMonacoLspProviders();

  if (isTauriEnv() && window.__TAURI__?.event?.listen) {
    try {
      await window.__TAURI__.event.listen('lsp-diagnostics', (event) => {
        const payload = event.payload;
        if (payload && payload.path) {
          applyDiagnosticsToMonaco(payload.path, payload.diagnostics || []);
          updateLspStatusPill(cachedStatuses);
        }
      });
      await window.__TAURI__.event.listen('lsp-status-updated', (event) => {
        if (Array.isArray(event.payload)) {
          cachedStatuses = event.payload;
          updateLspStatusPill(cachedStatuses);
        }
      });
      const initial = await invoke('lsp_get_status').catch(() => []);
      if (Array.isArray(initial)) {
        cachedStatuses = initial;
        updateLspStatusPill(cachedStatuses);
      }
    } catch (e) {
      console.warn('[LSP] Failed to initialize listeners:', e);
    }
  } else {
    updateLspStatusPill([]);
  }
}

/** Builds the Rust Intelligence (ridx) block markup from a detect_ridx result. */
export function buildRidxSectionHtml(info) {
  if (!info) {
    return `<div class="lsp-ridx-meta">Rust Intelligence (ridx) status unavailable.</div>`;
  }
  const available = Boolean(info.available);
  const meta = available
    ? `Found${info.version ? ` — ${escapeHtml(info.version)}` : ''}`
    : escapeHtml(info.error || info.installHint || 'ridx not found.');
  const hint = !available && info.installHint && info.error
    ? `<div class="lsp-ridx-meta">${escapeHtml(info.installHint)}</div>`
    : '';
  const checked = info.enabled ? 'checked' : '';
  const disabled = !available && !info.enabled ? 'disabled' : '';
  return `
    <label class="lsp-ridx-toggle">
      <input type="checkbox" id="lsp-ridx-checkbox" ${checked} ${disabled}>
      <span>Use Rust Intelligence</span>
    </label>
    <div class="lsp-ridx-meta">${meta}</div>
    ${hint}
    <div class="lsp-ridx-meta">Takes effect the next time the Rust server starts.</div>
  `;
}

async function renderRidxSection(pop) {
  const section = pop.querySelector('#lsp-ridx-section');
  if (!section) return;
  let info = null;
  try {
    info = await invoke('detect_ridx');
  } catch (_) {}
  if (!pop.isConnected) return; // popover closed meanwhile: avoid stale DOM writes
  section.innerHTML = buildRidxSectionHtml(info);
  const box = section.querySelector('#lsp-ridx-checkbox');
  box?.addEventListener('change', async () => {
    const want = box.checked;
    box.disabled = true;
    try {
      await invoke('set_ridx_preference', { enabled: want });
      showToast(
        want ? 'Rust Intelligence enabled — restart the Rust server to apply' : 'Rust Intelligence disabled — restart the Rust server to apply',
        'info',
        3000
      );
    } catch (e) {
      box.checked = !want;
      showToast(`Could not save preference: ${e}`, 'error', 3500);
    } finally {
      box.disabled = !info.available && !box.checked;
    }
  });
}

export function toggleLspPopover() {
  const existing = document.getElementById('lsp-status-popover');
  if (existing) {
    existing.remove();
    return;
  }

  const pill = document.getElementById('sb-lsp-indicator');
  const pop = document.createElement('div');
  pop.id = 'lsp-status-popover';
  pop.className = 'lsp-status-popover';

  const rowsHtml =
    cachedStatuses.length === 0
      ? `<div class="lsp-pop-empty">No language servers active yet. Open a Rust, TypeScript, Python, or Go file in a workspace to start.</div>`
      : cachedStatuses
          .map(
            (s) => `
          <div class="lsp-pop-row">
            <div class="lsp-pop-info">
              <div class="lsp-pop-name">${escapeHtml(s.serverName)} <span class="lsp-pop-lang">(${escapeHtml(s.language)})</span></div>
              <div class="lsp-pop-meta">${escapeHtml(s.status)}${s.error ? ` — ${escapeHtml(s.error)}` : ''}</div>
            </div>
            <button type="button" class="mcp-btn mcp-btn-sm mcp-btn-secondary lsp-restart-btn" data-lang="${escapeHtml(s.language)}">↻ Restart</button>
          </div>`
          )
          .join('');

  pop.innerHTML = `
    <div class="lsp-pop-header">Language Servers (LSP)</div>
    <div class="lsp-pop-list">${rowsHtml}</div>
    <div class="lsp-ridx" id="lsp-ridx-section" aria-live="polite">
      <div class="lsp-ridx-meta">Checking Rust Intelligence (ridx)…</div>
    </div>
  `;

  document.body.appendChild(pop);
  if (isTauriEnv()) renderRidxSection(pop);
  else pop.querySelector('#lsp-ridx-section')?.remove();

  if (pill) {
    const rect = pill.getBoundingClientRect();
    pop.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
    pop.style.bottom = `${window.innerHeight - rect.top + 8}px`;
  }

  pop.querySelectorAll('.lsp-restart-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const language = btn.dataset.lang;
      try {
        cachedStatuses = await invoke('lsp_restart_server', { language });
        updateLspStatusPill(cachedStatuses);
        showToast(`Restarted LSP (${language})`, 'success', 2000);
        pop.remove();
      } catch (e) {
        showToast(`LSP restart failed: ${e}`, 'error', 3500);
      }
    });
  });

  const onDocClick = (e) => {
    if (!pop.contains(e.target) && !pill?.contains(e.target)) {
      pop.remove();
      document.removeEventListener('click', onDocClick);
    }
  };
  setTimeout(() => document.addEventListener('click', onDocClick), 10);
}

export async function notifyLspDidOpen(path, content) {
  if (!isTauriEnv() || !path) return;
  try {
    await invoke('lsp_did_open', { path: toWorkspaceRelative(path), content });
  } catch (_) {}
}

export function notifyLspDidChange(path, content) {
  if (!isTauriEnv() || !path) return;
  const rel = toWorkspaceRelative(path);
  clearTimeout(changeTimers.get(rel));
  changeTimers.set(
    rel,
    setTimeout(() => {
      invoke('lsp_did_change', { path: rel, content }).catch(() => {});
    }, 220)
  );
}

export async function notifyLspDidSave(path) {
  if (!isTauriEnv() || !path) return;
  try {
    await invoke('lsp_did_save', { path: toWorkspaceRelative(path) });
  } catch (_) {}
}
