import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';

const MASKED_SENTINEL = '••••••••••••';

let cachedServers = [];
let initialized = false;
let openLogsFor = new Set();
let expandedToolsFor = new Set();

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

export function getCachedMcpServers() {
  return cachedServers;
}

export function updateMcpStatusPill(servers = cachedServers) {
  const pill = document.getElementById('status-mcp-indicator');
  const textEl = document.getElementById('sb-mcp-text');
  const dotEl = document.getElementById('sb-mcp-dot');
  if (!pill || !textEl) return;

  const list = Array.isArray(servers) ? servers : [];
  const connected = list.filter((s) => s.status === 'connected').length;
  const errored = list.filter((s) => s.status === 'error').length;

  textEl.textContent = `MCP: ${connected} active`;
  if (dotEl) {
    if (errored > 0 && connected === 0) {
      dotEl.style.backgroundColor = 'var(--accent-red, #ff453a)';
    } else if (connected > 0) {
      dotEl.style.backgroundColor = 'var(--accent-green, #30d158)';
    } else {
      dotEl.style.backgroundColor = 'var(--text-muted, #8e8e93)';
    }
  }
  pill.title =
    list.length === 0
      ? 'MCP Servers: None configured (Click to manage)'
      : `MCP Servers: ${connected} connected, ${list.length} total (Click to manage)`;
}

export async function refreshMcpServers() {
  if (!isTauriEnv()) {
    updateMcpStatusPill([]);
    return [];
  }
  try {
    const list = await invoke('mcp_list_servers');
    cachedServers = Array.isArray(list) ? list : [];
    updateMcpStatusPill(cachedServers);
    if (document.getElementById('mcp-manager-modal')) {
      renderMcpModalBody();
    }
    return cachedServers;
  } catch (err) {
    console.warn('[MCP] Failed to list servers:', err);
    return cachedServers;
  }
}

export async function initMcpManager() {
  if (initialized) return;
  initialized = true;

  if (isTauriEnv() && window.__TAURI__?.event?.listen) {
    try {
      await window.__TAURI__.event.listen('mcp-servers-updated', (event) => {
        if (Array.isArray(event.payload)) {
          cachedServers = event.payload;
          updateMcpStatusPill(cachedServers);
          if (document.getElementById('mcp-manager-modal')) {
            renderMcpModalBody();
          }
        }
      });
    } catch (e) {
      console.warn('[MCP] Failed to subscribe to mcp-servers-updated:', e);
    }
  }
  await refreshMcpServers();
}

export function openMcpModal() {
  let modal = document.getElementById('mcp-manager-modal');
  if (modal) {
    modal.style.display = 'flex';
    refreshMcpServers();
    return;
  }

  modal = document.createElement('div');
  modal.id = 'mcp-manager-modal';
  modal.className = 'mcp-modal-overlay';
  modal.innerHTML = `
    <div class="mcp-modal-card" role="dialog" aria-modal="true" aria-label="MCP Server Manager">
      <div class="mcp-modal-header">
        <div class="mcp-modal-title-wrap">
          <div class="mcp-header-icon-badge" aria-hidden="true">🔌</div>
          <div>
            <div class="mcp-modal-title">MCP Servers</div>
            <div class="mcp-modal-subtitle">Connect local tools and remote endpoints via Model Context Protocol</div>
          </div>
        </div>
        <div class="mcp-modal-actions">
          <button type="button" class="mcp-btn mcp-btn-secondary" id="mcp-btn-import" title="Import from Cursor, Claude Desktop, or VS Code">Import (Cursor / Claude)</button>
          <button type="button" class="mcp-btn mcp-btn-secondary" id="mcp-btn-reload" title="Reload ~/.orbital/mcp.json and workspace .orbital/mcp.json">Reload All</button>
          <button type="button" class="mcp-btn mcp-btn-primary" id="mcp-btn-add">+ Add MCP Server</button>
          <button type="button" class="mcp-close-btn" id="mcp-btn-close" title="Close (Esc)" aria-label="Close">✕</button>
        </div>
      </div>
      <div class="mcp-modal-body" id="mcp-modal-body"></div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeMcpModal();
  });
  document.getElementById('mcp-btn-close')?.addEventListener('click', closeMcpModal);

  document.getElementById('mcp-btn-add')?.addEventListener('click', () => {
    openEditServerModal(null);
  });

  document.getElementById('mcp-btn-reload')?.addEventListener('click', async () => {
    if (!isTauriEnv()) return;
    try {
      cachedServers = await invoke('mcp_reload_servers');
      updateMcpStatusPill(cachedServers);
      renderMcpModalBody();
      showToast('MCP servers reloaded', 'success', 2200);
    } catch (e) {
      showToast(`Reload failed: ${e}`, 'error', 3500);
    }
  });

  document.getElementById('mcp-btn-import')?.addEventListener('click', async () => {
    if (!isTauriEnv()) return;
    try {
      const res = await invoke('mcp_import_external_config', { overwrite: false });
      const count = res?.importedServers?.length || 0;
      if (count > 0) {
        showToast(`Imported ${count} MCP server(s): ${res.importedServers.join(', ')}`, 'success', 3500);
      } else {
        showToast('No new MCP servers found in Cursor, Claude Desktop, or VS Code configs', 'info', 3200);
      }
      await refreshMcpServers();
    } catch (e) {
      showToast(`Import failed: ${e}`, 'error', 3500);
    }
  });

  renderMcpModalBody();
  refreshMcpServers();
}

export function closeMcpModal() {
  document.getElementById('mcp-edit-modal')?.remove();
  document.getElementById('mcp-manager-modal')?.remove();
}

function getServerIcon(srv) {
  const n = String(srv.name || '').toLowerCase();
  if (n.includes('git')) return '🐙';
  if (n.includes('postgres') || n.includes('sql') || n.includes('db')) return '🗄️';
  if (n.includes('file') || n.includes('fs')) return '📁';
  if (n.includes('browser') || n.includes('playwright') || n.includes('puppeteer')) return '🌐';
  if (n.includes('slack') || n.includes('discord')) return '💬';
  if (srv.transport === 'streamable_http' || srv.transport === 'legacy_sse') return '☁️';
  return '🔌';
}

function renderMcpModalBody() {
  const body = document.getElementById('mcp-modal-body');
  if (!body) return;

  const listHtml =
    cachedServers.length === 0
      ? `<div class="mcp-empty">
          <div class="mcp-empty-icon">🔌</div>
          <div class="mcp-empty-title">No MCP servers configured</div>
          <div class="mcp-empty-desc">Add a local <code>npx</code> / <code>uvx</code> / Python server or remote HTTP endpoint, or import your existing Cursor, Claude Desktop, or VS Code configuration.</div>
          <div class="mcp-empty-cta">
            <button type="button" class="mcp-btn mcp-btn-primary" id="mcp-empty-add-btn">+ Add MCP Server</button>
          </div>
        </div>`
      : cachedServers
          .map((srv) => {
            const statusClass =
              srv.status === 'connected'
                ? 'connected'
                : srv.status === 'connecting'
                ? 'connecting'
                : srv.status === 'error'
                ? 'error'
                : 'disabled';
            const statusLabel =
              srv.status === 'connected'
                ? 'Connected'
                : srv.status === 'connecting'
                ? 'Connecting'
                : srv.status === 'error'
                ? 'Error'
                : 'Disabled';
            const transportLabel =
              srv.transport === 'stdio'
                ? 'STDIO'
                : srv.transport === 'streamable_http'
                ? 'HTTP'
                : srv.transport === 'legacy_sse'
                ? 'SSE'
                : String(srv.transport || 'MCP').toUpperCase();
            const scopeLabel = srv.scope === 'workspace' ? 'Workspace' : 'Global';
            const endpointSummary =
              srv.transport === 'stdio'
                ? `${srv.config?.command || ''} ${(srv.config?.args || []).join(' ')}`.trim()
                : srv.config?.url || '';
            const toolsCount = srv.tools?.length || 0;
            const resCount = (srv.resources?.length || 0) + (srv.resourceTemplates?.length || 0);
            const promptsCount = srv.prompts?.length || 0;
            const showLogs = openLogsFor.has(srv.name);
            const showAllTools = expandedToolsFor.has(srv.name);
            const logsText = (srv.logs || []).slice(-50).join('\n') || '(no logs yet)';
            const envCount = Object.keys(srv.config?.env || {}).length + Object.keys(srv.config?.headers || {}).length;
            const previewLimit = showAllTools ? toolsCount : 8;

            return `
              <div class="mcp-server-card ${statusClass}" data-server="${escapeHtml(srv.name)}">
                <div class="mcp-server-top">
                  <div class="mcp-server-identity">
                    <div class="mcp-server-icon-badge" aria-hidden="true">${getServerIcon(srv)}</div>
                    <div class="mcp-server-info">
                      <div class="mcp-server-name-row">
                        <span class="mcp-server-name">${escapeHtml(srv.name)}</span>
                        <span class="mcp-badge mcp-badge-transport">${escapeHtml(transportLabel)}</span>
                        <span class="mcp-badge mcp-badge-scope">${escapeHtml(scopeLabel)}</span>
                        ${srv.protocolVersion ? `<span class="mcp-badge mcp-badge-proto">v${escapeHtml(srv.protocolVersion)}</span>` : ''}
                        ${envCount > 0 ? `<span class="mcp-badge mcp-badge-secret" title="Secrets masked on screen">🔒 ${envCount} secret${envCount > 1 ? 's' : ''}</span>` : ''}
                      </div>
                      <div class="mcp-server-endpoint" title="${escapeHtml(endpointSummary)}">${escapeHtml(endpointSummary || 'No command or URL configured')}</div>
                    </div>
                  </div>
                  <div class="mcp-server-status-cluster">
                    <span class="mcp-status-pill ${statusClass}">
                      <span class="mcp-status-dot ${statusClass}"></span>
                      <span>${escapeHtml(statusLabel)}</span>
                    </span>
                    <label class="mcp-switch" title="${srv.disabled ? 'Enable server' : 'Disable server'}">
                      <input type="checkbox" class="mcp-act-toggle" data-name="${escapeHtml(srv.name)}" ${!srv.disabled ? 'checked' : ''} />
                      <span class="mcp-switch-track"></span>
                    </label>
                  </div>
                </div>

                <div class="mcp-server-metrics">
                  <span>${toolsCount} tool${toolsCount === 1 ? '' : 's'}</span>
                  <span class="mcp-metric-sep">·</span>
                  <span>${resCount} resource${resCount === 1 ? '' : 's'}</span>
                  <span class="mcp-metric-sep">·</span>
                  <span>${promptsCount} prompt${promptsCount === 1 ? '' : 's'}</span>
                  ${srv.autoApprove?.length ? `<span class="mcp-metric-sep">·</span><span class="mcp-autoapprove-note">Auto-approve: ${escapeHtml(srv.autoApprove.join(', '))}</span>` : ''}
                </div>

                ${srv.error ? `<div class="mcp-server-error">⚠ ${escapeHtml(srv.error)}</div>` : ''}

                ${
                  toolsCount > 0
                    ? `<div class="mcp-tools-strip">${srv.tools
                        .slice(0, previewLimit)
                        .map((t) => `<span class="mcp-tool-chip" title="${escapeHtml(t.namespacedName || t.name)}${t.description ? ` — ${escapeHtml(t.description)}` : ''}">${escapeHtml(t.name)}</span>`)
                        .join('')}${
                        toolsCount > 8
                          ? `<button type="button" class="mcp-tool-more-btn" data-name="${escapeHtml(srv.name)}">${showAllTools ? 'Show fewer' : `+${toolsCount - 8} more`}</button>`
                          : ''
                      }</div>`
                    : ''
                }

                <div class="mcp-server-action-bar">
                  <div class="mcp-server-controls-left">
                    <button type="button" class="mcp-btn mcp-btn-sm mcp-btn-secondary mcp-act-edit" data-name="${escapeHtml(srv.name)}">Edit</button>
                    <button type="button" class="mcp-btn mcp-btn-sm mcp-btn-secondary mcp-act-restart" data-name="${escapeHtml(srv.name)}" title="Restart server">↻ Restart</button>
                    <button type="button" class="mcp-btn mcp-btn-sm mcp-btn-secondary mcp-act-logs" data-name="${escapeHtml(srv.name)}">${showLogs ? 'Hide Logs' : 'Logs'}</button>
                  </div>
                  <button type="button" class="mcp-btn mcp-btn-sm mcp-btn-danger mcp-act-remove" data-name="${escapeHtml(srv.name)}">Delete</button>
                </div>

                ${showLogs ? `<pre class="mcp-logs-box">${escapeHtml(logsText)}</pre>` : ''}
              </div>
            `;
          })
          .join('');

  body.innerHTML = `<div class="mcp-server-list">${listHtml}</div>`;
  document.getElementById('mcp-empty-add-btn')?.addEventListener('click', () => openEditServerModal(null));
  wireCardEvents();
}

/**
 * Opens the Apple HIG Add / Edit MCP Server Sheet Modal.
 * When editing an existing server, all stored env/header values arrive masked
 * (`••••••••••••`) by default so live streams never expose API keys.
 */
export function openEditServerModal(existingServer = null) {
  document.getElementById('mcp-edit-modal')?.remove();

  const isEdit = Boolean(existingServer);
  const srv = existingServer || {
    name: '',
    scope: 'global',
    transport: 'stdio',
    autoApprove: [],
    config: {
      transport: 'stdio',
      command: '',
      args: [],
      env: {},
      url: '',
      headers: {},
      disabled: false,
      autoApprove: [],
    },
  };

  const initialTransport = srv.transport || srv.config?.transport || 'stdio';
  const initialScope = srv.scope === 'workspace' ? 'workspace' : 'global';
  const initialArgs = Array.isArray(srv.config?.args) ? srv.config.args.join(' ') : '';
  const initialAuto = Array.isArray(srv.autoApprove || srv.config?.autoApprove)
    ? (srv.autoApprove || srv.config?.autoApprove).join(', ')
    : '';

  const envEntries = Object.entries(srv.config?.env || {});
  const headerEntries = Object.entries(srv.config?.headers || {});

  const overlay = document.createElement('div');
  overlay.id = 'mcp-edit-modal';
  overlay.className = 'mcp-modal-overlay mcp-edit-overlay';
  overlay.innerHTML = `
    <div class="mcp-edit-card" role="dialog" aria-modal="true" aria-label="${isEdit ? `Edit MCP Server ${escapeHtml(srv.name)}` : 'Add MCP Server'}">
      <div class="mcp-modal-header">
        <div class="mcp-modal-title-wrap">
          <div class="mcp-header-icon-badge" aria-hidden="true">${isEdit ? '✏️' : '➕'}</div>
          <div>
            <div class="mcp-modal-title">${isEdit ? `Edit "${escapeHtml(srv.name)}"` : 'Add MCP Server'}</div>
            <div class="mcp-modal-subtitle">${isEdit ? 'Existing secrets are masked (••••••••) for stream safety' : 'Configure a Stdio command or remote HTTP/SSE endpoint'}</div>
          </div>
        </div>
        <button type="button" class="mcp-close-btn" id="mcp-edit-close" title="Close">✕</button>
      </div>

      <div class="mcp-edit-body">
        <div class="mcp-wizard-grid">
          <label class="mcp-field">
            <span>Server Name</span>
            <input id="mcp-ed-name" type="text" value="${escapeHtml(srv.name)}" placeholder="e.g. github, filesystem, postgres" />
          </label>
          <label class="mcp-field">
            <span>Config Scope</span>
            <select id="mcp-ed-scope">
              <option value="global" ${initialScope === 'global' ? 'selected' : ''}>Global (~/.orbital/mcp.json)</option>
              <option value="workspace" ${initialScope === 'workspace' ? 'selected' : ''}>Workspace (.orbital/mcp.json)</option>
            </select>
          </label>
          <label class="mcp-field">
            <span>Transport</span>
            <select id="mcp-ed-transport">
              <option value="stdio" ${initialTransport === 'stdio' ? 'selected' : ''}>Local Stdio (npx / uvx / python)</option>
              <option value="streamable_http" ${initialTransport === 'streamable_http' ? 'selected' : ''}>Streamable HTTP (POST + SSE)</option>
              <option value="legacy_sse" ${initialTransport === 'legacy_sse' ? 'selected' : ''}>Legacy HTTP + SSE</option>
            </select>
          </label>
          <label class="mcp-field">
            <span>Auto-Approve Tools (optional)</span>
            <input id="mcp-ed-autoapprove" type="text" value="${escapeHtml(initialAuto)}" placeholder="e.g. search_docs, read_issue or *" />
          </label>
        </div>

        <div id="mcp-ed-stdio-section" style="display: ${initialTransport === 'stdio' ? 'flex' : 'none'}; flex-direction: column; gap: 12px;">
          <div class="mcp-wizard-grid">
            <label class="mcp-field">
              <span>Command</span>
              <input id="mcp-ed-command" type="text" value="${escapeHtml(srv.config?.command || '')}" placeholder="npx" />
            </label>
            <label class="mcp-field">
              <span>Arguments</span>
              <input id="mcp-ed-args" type="text" value="${escapeHtml(initialArgs)}" placeholder="-y @modelcontextprotocol/server-github" />
            </label>
          </div>

          <div class="mcp-secrets-section">
            <div class="mcp-secrets-header">
              <span>Environment Variables</span>
              <button type="button" class="mcp-btn mcp-btn-sm mcp-btn-secondary" id="mcp-ed-add-env">+ Add Variable</button>
            </div>
            <div class="mcp-secrets-list" id="mcp-ed-env-list"></div>
          </div>
        </div>

        <div id="mcp-ed-http-section" style="display: ${initialTransport === 'stdio' ? 'none' : 'flex'}; flex-direction: column; gap: 12px;">
          <label class="mcp-field">
            <span>Server URL</span>
            <input id="mcp-ed-url" type="url" value="${escapeHtml(srv.config?.url || '')}" placeholder="https://mcp.example.com/mcp" />
          </label>

          <div class="mcp-secrets-section">
            <div class="mcp-secrets-header">
              <span>HTTP Headers</span>
              <button type="button" class="mcp-btn mcp-btn-sm mcp-btn-secondary" id="mcp-ed-add-header">+ Add Header</button>
            </div>
            <div class="mcp-secrets-list" id="mcp-ed-header-list"></div>
          </div>
        </div>
      </div>

      <div class="mcp-edit-footer">
        <button type="button" class="mcp-btn mcp-btn-secondary" id="mcp-ed-cancel">Cancel</button>
        <button type="button" class="mcp-btn mcp-btn-primary" id="mcp-ed-save">${isEdit ? 'Save Changes' : 'Save & Connect'}</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const envListEl = document.getElementById('mcp-ed-env-list');
  const headerListEl = document.getElementById('mcp-ed-header-list');

  function appendSecretRow(container, kind, key = '', val = '', isExistingMasked = false) {
    if (!container) return;
    const row = document.createElement('div');
    row.className = 'mcp-secret-row';
    const masked = Boolean(isExistingMasked && val);

    row.innerHTML = `
      <input type="text" class="mcp-secret-key" value="${escapeHtml(key)}" placeholder="${kind === 'env' ? 'KEY_NAME' : 'Authorization'}" />
      <span class="mcp-secret-eq">=</span>
      <div class="mcp-secret-val-wrap">
        <input type="${masked ? 'password' : 'text'}" class="mcp-secret-val" value="${escapeHtml(masked ? MASKED_SENTINEL : val)}" data-masked="${masked ? 'true' : 'false'}" data-touched="false" placeholder="${kind === 'env' ? 'secret value' : 'Bearer ...'}" autocomplete="off" spellcheck="false" />
        <button type="button" class="mcp-secret-icon-btn mcp-secret-eye" title="${masked ? 'Reveal secret' : 'Mask secret'}" aria-label="Toggle secret visibility">${masked ? '👁' : '🙈'}</button>
      </div>
      ${masked ? `<button type="button" class="mcp-btn mcp-btn-sm mcp-btn-secondary mcp-secret-replace" title="Wipe masked token and paste a new one">Clear / Replace</button>` : ''}
      <button type="button" class="mcp-secret-icon-btn mcp-secret-del" title="Remove variable" aria-label="Remove">✕</button>
    `;

    const keyInput = row.querySelector('.mcp-secret-key');
    const valInput = row.querySelector('.mcp-secret-val');
    const eyeBtn = row.querySelector('.mcp-secret-eye');
    const replaceBtn = row.querySelector('.mcp-secret-replace');
    const delBtn = row.querySelector('.mcp-secret-del');

    eyeBtn?.addEventListener('click', async () => {
      const currentlyPassword = valInput.type === 'password';
      if (currentlyPassword) {
        if (valInput.dataset.masked === 'true' && isEdit && keyInput.value.trim()) {
          try {
            const raw = await invoke('mcp_reveal_server_secret', {
              name: srv.name,
              kind,
              key: keyInput.value.trim(),
            });
            valInput.value = raw;
            valInput.dataset.masked = 'false';
          } catch (err) {
            showToast(`Could not reveal secret: ${err}`, 'error', 2500);
            return;
          }
        }
        valInput.type = 'text';
        eyeBtn.textContent = '🙈';
        eyeBtn.title = 'Hide secret';
      } else {
        valInput.type = 'password';
        eyeBtn.textContent = '👁';
        eyeBtn.title = 'Reveal secret';
      }
    });

    replaceBtn?.addEventListener('click', () => {
      valInput.value = '';
      valInput.type = 'text';
      valInput.dataset.masked = 'false';
      valInput.dataset.touched = 'true';
      valInput.placeholder = 'Paste new token...';
      if (eyeBtn) {
        eyeBtn.textContent = '🙈';
        eyeBtn.title = 'Hide secret';
      }
      valInput.focus();
    });

    // Immediately mask newly pasted/typed tokens once pasted or blurred
    valInput?.addEventListener('input', () => {
      valInput.dataset.masked = 'false';
      valInput.dataset.touched = 'true';
    });
    valInput?.addEventListener('paste', () => {
      setTimeout(() => {
        if (valInput.value && valInput.dataset.touched === 'true') {
          valInput.type = 'password';
          if (eyeBtn) {
            eyeBtn.textContent = '👁';
            eyeBtn.title = 'Reveal secret';
          }
        }
      }, 60);
    });
    valInput?.addEventListener('blur', () => {
      if (valInput.value && valInput.dataset.touched === 'true') {
        valInput.type = 'password';
        if (eyeBtn) {
          eyeBtn.textContent = '👁';
          eyeBtn.title = 'Reveal secret';
        }
      }
    });

    delBtn?.addEventListener('click', () => row.remove());
    container.appendChild(row);
  }

  if (envEntries.length > 0) {
    envEntries.forEach(([k, v]) => appendSecretRow(envListEl, 'env', k, v, true));
  } else if (!isEdit) {
    appendSecretRow(envListEl, 'env', '', '', false);
  }

  if (headerEntries.length > 0) {
    headerEntries.forEach(([k, v]) => appendSecretRow(headerListEl, 'header', k, v, true));
  } else if (!isEdit) {
    appendSecretRow(headerListEl, 'header', '', '', false);
  }

  document.getElementById('mcp-ed-add-env')?.addEventListener('click', () => {
    appendSecretRow(envListEl, 'env', '', '', false);
  });
  document.getElementById('mcp-ed-add-header')?.addEventListener('click', () => {
    appendSecretRow(headerListEl, 'header', '', '', false);
  });

  const transportSel = document.getElementById('mcp-ed-transport');
  const stdioSec = document.getElementById('mcp-ed-stdio-section');
  const httpSec = document.getElementById('mcp-ed-http-section');
  transportSel?.addEventListener('change', () => {
    const isStdio = transportSel.value === 'stdio';
    if (stdioSec) stdioSec.style.display = isStdio ? 'flex' : 'none';
    if (httpSec) httpSec.style.display = isStdio ? 'none' : 'flex';
  });

  const closeEdit = () => overlay.remove();
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeEdit();
  });
  document.getElementById('mcp-edit-close')?.addEventListener('click', closeEdit);
  document.getElementById('mcp-ed-cancel')?.addEventListener('click', closeEdit);

  document.getElementById('mcp-ed-save')?.addEventListener('click', async () => {
    const name = document.getElementById('mcp-ed-name')?.value?.trim() || '';
    const scope = document.getElementById('mcp-ed-scope')?.value || 'global';
    const transport = transportSel?.value || 'stdio';
    const autoRaw = document.getElementById('mcp-ed-autoapprove')?.value || '';
    const autoApprove = autoRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (!name) {
      showToast('Server name is required', 'warning', 2500);
      return;
    }

    const collectRows = (container) => {
      const out = {};
      container?.querySelectorAll('.mcp-secret-row').forEach((row) => {
        const k = row.querySelector('.mcp-secret-key')?.value?.trim() || '';
        const valEl = row.querySelector('.mcp-secret-val');
        const v = valEl?.value ?? '';
        if (k) {
          out[k] = valEl?.dataset.masked === 'true' ? MASKED_SENTINEL : v;
        }
      });
      return out;
    };

    const config = {
      transport,
      disabled: Boolean(isEdit ? srv.disabled : false),
      autoApprove,
      args: [],
      env: {},
      headers: {},
    };

    if (transport === 'stdio') {
      const cmd = document.getElementById('mcp-ed-command')?.value?.trim() || '';
      if (!cmd) {
        showToast('Command is required for stdio MCP server', 'warning', 2500);
        return;
      }
      config.command = cmd;
      const argsRaw = document.getElementById('mcp-ed-args')?.value?.trim() || '';
      if (argsRaw.startsWith('[')) {
        try {
          config.args = JSON.parse(argsRaw);
        } catch (_) {
          config.args = argsRaw.split(/\s+/).filter(Boolean);
        }
      } else if (argsRaw) {
        config.args = argsRaw.split(/\s+/).filter(Boolean);
      }
      config.env = collectRows(envListEl);
    } else {
      const url = document.getElementById('mcp-ed-url')?.value?.trim() || '';
      if (!url) {
        showToast('URL is required for HTTP/SSE MCP server', 'warning', 2500);
        return;
      }
      config.url = url;
      config.headers = collectRows(headerListEl);
    }

    try {
      if (isEdit) {
        cachedServers = await invoke('mcp_update_server', {
          name,
          originalName: srv.name,
          config,
          scope,
        });
      } else {
        cachedServers = await invoke('mcp_add_or_update_server', {
          name,
          config,
          scope,
        });
      }
      closeEdit();
      updateMcpStatusPill(cachedServers);
      renderMcpModalBody();
      showToast(`MCP server "${name}" saved`, 'success', 2500);
    } catch (e) {
      showToast(`Failed to save MCP server: ${e}`, 'error', 3500);
    }
  });
}

function wireCardEvents() {
  document.querySelectorAll('.mcp-act-toggle').forEach((input) => {
    input.addEventListener('change', async () => {
      const name = input.dataset.name;
      const disabled = !input.checked;
      try {
        cachedServers = await invoke('mcp_toggle_server', { name, disabled });
        updateMcpStatusPill(cachedServers);
        renderMcpModalBody();
      } catch (e) {
        showToast(`Toggle failed: ${e}`, 'error', 3000);
      }
    });
  });

  document.querySelectorAll('.mcp-act-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.name;
      const srv = cachedServers.find((s) => s.name === name);
      if (srv) openEditServerModal(srv);
    });
  });

  document.querySelectorAll('.mcp-act-restart').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.name;
      try {
        cachedServers = await invoke('mcp_restart_server', { name });
        updateMcpStatusPill(cachedServers);
        renderMcpModalBody();
        showToast(`Restarted "${name}"`, 'success', 2000);
      } catch (e) {
        showToast(`Restart failed: ${e}`, 'error', 3000);
      }
    });
  });

  document.querySelectorAll('.mcp-act-logs').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.name;
      if (openLogsFor.has(name)) {
        openLogsFor.delete(name);
      } else {
        openLogsFor.add(name);
      }
      renderMcpModalBody();
    });
  });

  document.querySelectorAll('.mcp-tool-more-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.name;
      if (expandedToolsFor.has(name)) {
        expandedToolsFor.delete(name);
      } else {
        expandedToolsFor.add(name);
      }
      renderMcpModalBody();
    });
  });

  document.querySelectorAll('.mcp-act-remove').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.name;
      try {
        cachedServers = await invoke('mcp_remove_server', { name });
        openLogsFor.delete(name);
        expandedToolsFor.delete(name);
        updateMcpStatusPill(cachedServers);
        renderMcpModalBody();
        showToast(`Removed "${name}"`, 'info', 2000);
      } catch (e) {
        showToast(`Remove failed: ${e}`, 'error', 3000);
      }
    });
  });
}
