// ==========================================================================
// Orbital X — Settings & Preferences Manager (settings.js)
// ==========================================================================

import { state, persistState, notify, setActiveModel, subscribe } from '../state/store.js';
import { invoke, makeEventChannel } from '../services/tauri.js';
import { updateTheme } from '../editor/monaco.js';
import { showConfirmDialog, showAlertDialog } from '../services/dialogs.js';
import { showToast, getNotificationPersona, setNotificationPersona } from '../services/notifications.js';
import { FocusTrap } from '../utils/focus-trap.js';

let settingsFocusTrap = null;

export function initSettings() {
  const modal = document.getElementById('modal-settings');
  const openBtn = document.getElementById('btn-open-settings');
  const closeBtn = document.getElementById('btn-close-settings');
  const saveBtn = document.getElementById('btn-save-settings');

  // Menu item trigger
  document.getElementById('menu-settings')?.addEventListener('click', openSettings);

  if (openBtn) openBtn.addEventListener('click', openSettings);
  if (closeBtn) closeBtn.addEventListener('click', closeSettings);
  if (saveBtn) saveBtn.addEventListener('click', saveAndClose);

  // Notification Persona & Activity Center Trigger (Feature 6)
  const notifPersonaSelect = document.getElementById('settings-notification-persona');
  if (notifPersonaSelect) {
    notifPersonaSelect.addEventListener('change', (e) => {
      setNotificationPersona(e.target.value);
      const activitySelect = document.getElementById('activity-persona-select');
      if (activitySelect) activitySelect.value = e.target.value;
      showToast('Notification alert style updated', 'info', 2000);
    });
  }

  document.getElementById('btn-settings-open-activity')?.addEventListener('click', () => {
    closeSettings();
    document.getElementById('btn-activity-center')?.click();
  });

  // Antigravity Sidebar Tab switching
  setupShortcutsTab();

  const sidebar = document.querySelector('.settings-sidebar');
  if (sidebar) {
    sidebar.setAttribute('role', 'tablist');
    sidebar.setAttribute('aria-orientation', 'vertical');
    const navItems = Array.from(sidebar.querySelectorAll('.settings-nav-item'));
    navItems.forEach((btn, idx) => {
      btn.setAttribute('role', 'tab');
      const isActive = btn.classList.contains('active');
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      btn.setAttribute('tabindex', isActive ? '0' : '-1');

      btn.addEventListener('click', () => {
        const pane = btn.getAttribute('data-pane') || btn.dataset.pane;
        if (pane) switchSettingsTab(pane);
      });

      btn.addEventListener('keydown', (e) => {
        let targetIdx = -1;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          targetIdx = (idx + 1) % navItems.length;
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          targetIdx = (idx - 1 + navItems.length) % navItems.length;
        } else if (e.key === 'Home') {
          e.preventDefault();
          targetIdx = 0;
        } else if (e.key === 'End') {
          e.preventDefault();
          targetIdx = navItems.length - 1;
        }
        if (targetIdx >= 0) {
          const targetBtn = navItems[targetIdx];
          targetBtn.focus();
          const pane = targetBtn.getAttribute('data-pane') || targetBtn.dataset.pane;
          if (pane) switchSettingsTab(pane);
        }
      });
    });
  }

  // Antigravity Security Mode Cards
  const modeCards = [
    { id: 'card-mode-pro', mode: 'agent_pro' },
    { id: 'card-mode-dev', mode: 'dev' },
    { id: 'card-mode-user', mode: 'user' },
  ];

  modeCards.forEach(c => {
    document.getElementById(c.id)?.addEventListener('click', () => {
      selectSecurityCard(c.mode);
      import('./agent.js').then(m => m.switchMode(c.mode));
    });
  });

  // Reactive subscription: sync settings security cards when mode changes anywhere
  subscribe((prop, val) => {
    if (prop === 'modeChanged') {
      selectSecurityCard(val);
    }
  });
  // Initial sync with active mode
  selectSecurityCard(state.agentMode);

  // Segmented group for Queued Messages (Queue vs Send Immediately)
  const activeQueueMode = state.settings?.queuedMessagesMode || 'queue';
  document.querySelectorAll('#queued-msg-control .settings-segmented-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.val === activeQueueMode);
    btn.addEventListener('click', () => {
      document.querySelectorAll('#queued-msg-control .settings-segmented-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const val = btn.dataset.val;
      state.settings.queuedMessagesMode = val;
      persistState();
      showToast(val === 'queue' ? 'Follow-up messages will be queued while agent is busy' : 'Follow-up messages will be sent immediately (interrupts task)', 'info', 2500);
    });
  });

  // Test Connection & Local Runtime Auto-Detection Buttons
  document.getElementById('btn-test-anthropic')?.addEventListener('click', () => testConnection('anthropic'));
  document.getElementById('btn-test-openai')?.addEventListener('click', () => testConnection('openai'));
  document.getElementById('btn-test-gemini')?.addEventListener('click', () => testConnection('gemini'));
  document.getElementById('btn-test-ollama')?.addEventListener('click', () => testConnection('ollama'));
  document.getElementById('btn-detect-lmstudio')?.addEventListener('click', detectLocalLmServersUI);
  document.getElementById('btn-auto-tune-hardware')?.addEventListener('click', applyHardwareAutoTuneUI);

  // Ollama Model Manager (pull/delete/info/running)
  setupOllamaManagerUI();

  // Editor settings UI (appearance + formatting + inline autocomplete)
  setupEditorSettingsUI();

  // Settings overhaul: search, JSON editor, import/export/reset, editable keybindings
  setupSettingsOverhaul();

  // I5 smart routing + I9 debug mode
  setupAgentEngineSettings();

  // Developer Options tab setup
  setupDeveloperOptions();

  // Terminal appearance settings (Part E4)
  setupTerminalSettingsUI();

  // Appearance & Personalization Settings
  setupAppearanceSettings();

  // Default mode dropdown inside settings
  document.getElementById('cfg-default-mode')?.addEventListener('change', (e) => {
    selectSecurityCard(e.target.value);
    import('./agent.js').then(m => m.switchMode(e.target.value));
  });

  // Export / Import Settings
  document.getElementById('btn-export-settings')?.addEventListener('click', exportSettings);
  document.getElementById('btn-import-settings')?.addEventListener('click', importSettings);

  // Auto Save Setting Controls
  document.getElementById('cfg-auto-save')?.addEventListener('change', (e) => {
    if (!state.settings) state.settings = {};
    state.settings.autoSave = e.target.checked;
    persistState();
  });
  document.getElementById('cfg-auto-save-delay')?.addEventListener('change', (e) => {
    if (!state.settings) state.settings = {};
    const val = parseInt(e.target.value, 10);
    if (!isNaN(val) && val >= 0) {
      state.settings.autoSaveDelay = val;
      persistState();
    }
  });
}

// ==========================================================================
// Ollama Model Manager — pull with live progress & cancellation, delete with
// confirmation, per-model info from /api/show, running models from /api/ps,
// and honest hardware-fit guidance (estimates clearly labelled).
// ==========================================================================

let activePullId = null;

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

// Rough memory-per-weight by quantization label — used ONLY for clearly
// labelled fit guidance, never displayed as a hard requirement.
function estimateModelMemoryGb(parameterSize, quantization) {
  const paramsMatch = String(parameterSize || '').match(/^([\d.]+)\s*B/i);
  if (!paramsMatch) return null;
  const paramsB = parseFloat(paramsMatch[1]);
  const q = String(quantization || '').toUpperCase();
  let bitsPerWeight = null;
  if (q.includes('F16') || q.includes('FP16')) bitsPerWeight = 17;
  else if (q.includes('Q8')) bitsPerWeight = 9;
  else if (q.includes('Q6')) bitsPerWeight = 7;
  else if (q.includes('Q5')) bitsPerWeight = 6;
  else if (q.includes('Q4')) bitsPerWeight = 5;
  else if (q.includes('Q3')) bitsPerWeight = 4;
  else if (q.includes('Q2')) bitsPerWeight = 3.5;
  else if (q.startsWith('F') || q.startsWith('BF')) bitsPerWeight = 17;
  return { paramsB, estimateGb: paramsB * bitsPerWeight / 8, bitsPerWeight };
}

let hardwareCache = null;
async function getHardware() {
  if (hardwareCache) return hardwareCache;
  try {
    hardwareCache = await invoke('get_hardware_info');
  } catch (e) {
    hardwareCache = { totalRamBytes: null, gpus: [] };
  }
  return hardwareCache;
}

function renderFitGuidance(info) {
  const est = estimateModelMemoryGb(info.parameter_size, info.quantization);
  if (!est) {
    return `<div style="font-size: 10px; color: var(--text-muted);">Memory fit: parameter size unknown — no estimate shown.</div>`;
  }
  const parts = [`<div style="font-size: 10px; color: var(--text-secondary);">Memory fit (estimated ≈${est.estimateGb.toFixed(1)} GB for ${info.parameter_size}${info.quantization ? ' ' + info.quantization : ''}): `];
  const hwPromise = getHardware();
  // Synchronous fallback frame; resolved asynchronously below
  parts.push(`<span class="fit-verdict" data-est-gb="${est.estimateGb}">checking hardware…</span></div>`);
  hwPromise.then((hw) => {
    const el = document.querySelector('.fit-verdict[data-est-gb]');
    if (!el) return;
    const lines = [];
    if (hw.totalRamBytes) {
      const ramGb = hw.totalRamBytes / (1024 ** 3);
      const ok = ramGb >= est.estimateGb + 2; // headroom for OS + app
      lines.push(`RAM ${ramGb.toFixed(0)} GB ${ok ? '✓' : '✗ (tight)'}`);
    }
    const gpu = (hw.gpus || []).find(g => g.vramBytes);
    if (gpu) {
      const vramGb = gpu.vramBytes / (1024 ** 3);
      lines.push(vramGb >= est.estimateGb
        ? `GPU ${vramGb.toFixed(0)} GB ✓ full offload likely (${gpu.name})`
        : `GPU ${vramGb.toFixed(0)} GB → partial offload/CPU spill likely`);
    } else if ((hw.gpus || []).length > 0) {
      lines.push(`GPU: ${hw.gpus[0].name} (VRAM not reported)`);
    } else {
      lines.push('GPU: not detected — CPU inference expected');
    }
    el.textContent = lines.join(' · ');
  });
  return parts.join('');
}

async function setupOllamaManagerUI() {
  const container = document.getElementById('ollama-manager-container');
  if (!container) return;

  container.innerHTML = `
    <div id="ollama-pull-container" style="margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border-subtle);">
      <div style="font-size: 11px; font-weight: 600; color: var(--text-secondary); margin-bottom: 6px;">Pull New Ollama Model</div>
      <div style="display: flex; gap: 8px; align-items: center;">
        <input type="text" class="input-text" id="cfg-ollama-pull-name" placeholder="e.g. qwen2.5-coder:7b" style="flex: 1;" />
        <button type="button" class="btn btn-primary btn-sm" id="btn-ollama-pull" style="white-space: nowrap;">Pull Model</button>
        <button type="button" class="btn btn-danger btn-sm" id="btn-ollama-pull-cancel" style="display: none;">Cancel</button>
      </div>
      <div id="ollama-pull-progress-wrap" style="display: none; margin-top: 8px;">
        <div style="height: 8px; background: var(--bg-activity); border-radius: 4px; overflow: hidden;">
          <div id="ollama-pull-progress-bar" style="height: 100%; width: 0%; background: var(--accent-cyan); transition: width 0.3s ease;"></div>
        </div>
        <div id="ollama-pull-status" style="font-size: 11px; margin-top: 4px; min-height: 16px; color: var(--text-muted);"></div>
      </div>
    </div>
    <div id="ollama-models-section" style="margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border-subtle);">
      <div style="font-size: 11px; font-weight: 600; color: var(--text-secondary); margin-bottom: 6px;">Installed Models</div>
      <div id="ollama-models-list" style="display: flex; flex-direction: column; gap: 4px;">
        <div style="font-size: 11px; color: var(--text-muted);">Loading…</div>
      </div>
    </div>
  `;

  const pullBtn = container.querySelector('#btn-ollama-pull');
  const cancelBtn = container.querySelector('#btn-ollama-pull-cancel');
  const pullInput = container.querySelector('#cfg-ollama-pull-name');
  const statusEl = container.querySelector('#ollama-pull-status');
  const progressWrap = container.querySelector('#ollama-pull-progress-wrap');
  const progressBar = container.querySelector('#ollama-pull-progress-bar');

  pullBtn?.addEventListener('click', async () => {
    const modelName = pullInput?.value.trim();
    if (!modelName) {
      if (statusEl) {
        statusEl.textContent = 'Please enter a model name to pull.';
        statusEl.style.color = 'var(--accent-orange)';
        progressWrap.style.display = 'block';
      }
      return;
    }

    const pullId = 'pull_' + Date.now();
    activePullId = pullId;
    pullBtn.disabled = true;
    pullBtn.innerHTML = `<span class="spinner"></span> Pulling…`;
    cancelBtn.style.display = 'inline-flex';
    progressWrap.style.display = 'block';
    progressBar.style.width = '0%';
    if (statusEl) {
      statusEl.innerHTML = `Contacting Ollama registry for <strong>${modelName}</strong>…`;
      statusEl.style.color = 'var(--accent-cyan)';
    }

    const channel = await makeEventChannel();
    if (channel) {
      channel.onmessage = (ev) => {
        if (!ev || ev.type !== 'pull_status') return;
        const pct = Number.isFinite(ev.percent) ? ev.percent : null;
        if (pct !== null) {
          progressBar.style.width = `${Math.min(100, pct)}%`;
          statusEl.innerHTML = `Downloading <strong>${modelName}</strong> — ${pct.toFixed(1)}% (${fmtBytes(ev.completed)} / ${fmtBytes(ev.total)})`;
        } else if (ev.status) {
          statusEl.innerHTML = `${ev.status} — <strong>${modelName}</strong>`;
        }
      };
    }

    try {
      const res = await invoke('ollama_pull_model', {
        name: modelName,
        endpoint: state.ai.endpoint,
        pullId,
        onEvent: channel,
      });
      if (res && res.success) {
        progressBar.style.width = '100%';
        statusEl.innerHTML = `✓ <strong>${modelName}</strong> downloaded and ready.`;
        statusEl.style.color = 'var(--accent-green)';
        const modelInput = document.getElementById('cfg-ollama-model');
        if (modelInput && !modelInput.value) {
          modelInput.value = modelName;
          state.ai.defaultModels.ollama = modelName;
        }
        loadOllamaModelsList();
      } else if (res && res.cancelled) {
        statusEl.innerHTML = `⏹ Pull of <strong>${modelName}</strong> cancelled.`;
        statusEl.style.color = 'var(--accent-orange)';
      } else {
        statusEl.innerHTML = `✗ ${(res && res.error) || 'Pull failed.'}`;
        statusEl.style.color = 'var(--accent-red)';
      }
    } catch (err) {
      statusEl.innerHTML = `✗ Error pulling model: ${err}`;
      statusEl.style.color = 'var(--accent-red)';
    } finally {
      activePullId = null;
      pullBtn.disabled = false;
      pullBtn.innerHTML = 'Pull Model';
      cancelBtn.style.display = 'none';
    }
  });

  cancelBtn?.addEventListener('click', async () => {
    if (!activePullId) return;
    try {
      await invoke('cancel_agent_operation', { opId: activePullId });
    } catch (e) {
      console.warn('Pull cancel failed:', e);
    }
  });

  loadOllamaModelsList();
}

async function loadOllamaModelsList() {
  const listEl = document.getElementById('ollama-models-list');
  if (!listEl) return;

  let models = [];
  let running = new Map();
  try {
    let rawModels = await invoke('get_ollama_models', { endpoint: state.ai.endpoint });
    if (typeof rawModels === 'string') {
      try { rawModels = JSON.parse(rawModels); } catch (_) { rawModels = []; }
    }
    const rawList = Array.isArray(rawModels?.models) ? rawModels.models : (Array.isArray(rawModels) ? rawModels : []);
    models = rawList.map(m => (typeof m === 'string' ? m : (m?.name || m?.model || ''))).filter(Boolean);
  } catch (e) {
    listEl.innerHTML = `<div style="font-size: 11px; color: var(--accent-orange);">Ollama not reachable at ${state.ai.endpoint}.</div>`;
    return;
  }
  try {
    let rawPs = await invoke('ollama_running_models', { endpoint: state.ai.endpoint });
    if (typeof rawPs === 'string') {
      try { rawPs = JSON.parse(rawPs); } catch (_) { rawPs = {}; }
    }
    const psModels = Array.isArray(rawPs?.models) ? rawPs.models : (Array.isArray(rawPs) ? rawPs : []);
    for (const m of psModels) {
      if (!m) continue;
      const key = typeof m === 'string' ? m : (m.name || m.model);
      if (key) {
        running.set(key, typeof m === 'object' ? m : { name: key });
        if (key.includes(':')) {
          running.set(key.split(':')[0], typeof m === 'object' ? m : { name: key });
        }
      }
    }
  } catch (e) { /* /api/ps unavailable on older Ollama — non-fatal */ }

  if (!models || models.length === 0) {
    listEl.innerHTML = `<div style="font-size: 11px; color: var(--text-muted);">No models installed yet — pull one above.</div>`;
    return;
  }

  listEl.innerHTML = '';
  for (const name of models) {
    const runInfo = running.get(name);
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px; background: var(--bg-activity); border: 1px solid var(--border-subtle); border-radius: 4px; font-size: 11px;';
    const isActive = state.ai.provider === 'ollama' && state.ai.model === name;
    row.innerHTML = `
      <div style="min-width: 0; flex: 1;">
        <strong style="color: ${isActive ? 'var(--accent-cyan)' : 'var(--text-primary)'};">${name}</strong>
        ${isActive ? '<span style="color: var(--accent-cyan); margin-left: 4px;">✓ active</span>' : ''}
        ${runInfo ? `<span title="Loaded in memory" style="color: var(--accent-green); margin-left: 4px;">● loaded${runInfo.size_vram_bytes ? ` (${fmtBytes(runInfo.size_vram_bytes)} VRAM)` : ''}</span>` : ''}
        <div class="model-info-detail" style="display: none; margin-top: 4px;"></div>
      </div>
      <div style="display: flex; gap: 4px; flex-shrink: 0;">
        <button class="btn btn-secondary btn-sm btn-model-info" style="padding: 1px 7px; font-size: 10px;">Info</button>
        <button class="btn btn-secondary btn-sm btn-model-use" style="padding: 1px 7px; font-size: 10px;">Use</button>
        <button class="btn btn-danger btn-sm btn-model-delete" style="padding: 1px 7px; font-size: 10px;">Delete</button>
      </div>
    `;

    row.querySelector('.btn-model-use')?.addEventListener('click', () => {
      setActiveModel('ollama', name);
      const modelInput = document.getElementById('cfg-ollama-model');
      if (modelInput) modelInput.value = name;
      loadOllamaModelsList();
    });

    row.querySelector('.btn-model-info')?.addEventListener('click', async (e) => {
      const detail = row.querySelector('.model-info-detail');
      if (detail.style.display === 'block') { detail.style.display = 'none'; return; }
      detail.style.display = 'block';
      detail.innerHTML = '<span style="color: var(--text-muted);">Querying model details…</span>';
      try {
        const info = await invoke('ollama_model_info', { name, endpoint: state.ai.endpoint });
        const ctx = info.context_length ? Number(info.context_length).toLocaleString() : 'unknown';
        const tools = info.supports_tools === null || info.supports_tools === undefined
          ? '<span style="color: var(--text-muted);">tool calling: unknown</span>'
          : (info.supports_tools
            ? '<span style="color: var(--accent-green);">tool calling ✓</span>'
            : '<span style="color: var(--accent-orange);">tool calling ✗ (JSON fallback only)</span>');
        detail.innerHTML = `
          <div style="font-family: var(--font-mono); font-size: 10px; color: var(--text-secondary); display: flex; flex-direction: column; gap: 2px;">
            <span>params: ${info.parameter_size || 'unknown'}${info.quantization ? ` · ${info.quantization}` : ''}${info.family ? ` · ${info.family}` : ''}</span>
            <span>context: ${ctx} tokens</span>
            <span>${tools}</span>
          </div>
          ${renderFitGuidance(info)}
        `;
        // Cache real context length for engine auto-capping
        if (info.context_length) {
          state.ai.modelInfo = state.ai.modelInfo || {};
          state.ai.modelInfo[name] = {
            contextLength: info.context_length,
            parameterSize: info.parameter_size || null,
            quantization: info.quantization || null,
            supportsTools: info.supports_tools ?? null,
          };
          try { localStorage.setItem('orbital_model_info', JSON.stringify(state.ai.modelInfo)); } catch (err) { /* quota */ }
        }
      } catch (err) {
        detail.innerHTML = `<span style="color: var(--accent-red); font-size: 10px;">${err}</span>`;
      }
    });

    row.querySelector('.btn-model-delete')?.addEventListener('click', async (e) => {
      const confirmed = await showConfirmDialog('Delete Model', `Delete model "${name}" from Ollama? This frees disk space and cannot be undone (you can re-pull it later).`, 'Delete', true);
      if (!confirmed) return;
      const btn = e.target;
      btn.disabled = true;
      btn.textContent = '…';
      try {
        const res = await invoke('ollama_delete_model', { name, endpoint: state.ai.endpoint });
        if (res && res.success) {
          showToast(`🗑️ Deleted model ${name}`, 'success', 3000);
          loadOllamaModelsList();
        } else {
          await showAlertDialog('Delete Failed', `${(res && res.error) || 'unknown error'}`);
          btn.disabled = false;
          btn.textContent = 'Delete';
        }
      } catch (err) {
        await showAlertDialog('Delete Failed', String(err));
        btn.disabled = false;
        btn.textContent = 'Delete';
      }
    });

    listEl.appendChild(row);
  }
}

export function switchSettingsTab(paneId) {
  const sidebar = document.querySelector('.settings-sidebar');
  const content = document.querySelector('.settings-content-pane');
  if (!sidebar || !content) return;

  const targetPane = document.getElementById(paneId);
  if (!targetPane) return;

  // Clear any existing search query so pane rows aren't hidden
  const searchInput = document.getElementById('settings-search-input');
  if (searchInput && searchInput.value) {
    searchInput.value = '';
    const countEl = document.getElementById('settings-search-count');
    if (countEl) countEl.style.display = 'none';
  }

  // Deactivate all nav items and activate target
  sidebar.querySelectorAll('.settings-nav-item').forEach(btn => {
    const isTarget = (btn.getAttribute('data-pane') === paneId || btn.dataset.pane === paneId);
    btn.classList.toggle('active', isTarget);
    btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    btn.setAttribute('tabindex', isTarget ? '0' : '-1');
  });

  // Hide all panes, show selected pane and restore all row visibility
  content.querySelectorAll('.settings-pane').forEach(pane => {
    const isMatch = pane.id === paneId;
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-hidden', isMatch ? 'false' : 'true');
    pane.style.display = isMatch ? 'flex' : 'none';
    if (isMatch) {
      pane.querySelectorAll('.settings-setting-row, .form-group, .settings-card, .dev-card').forEach(r => {
        r.style.display = '';
      });
    }
  });

  // Trigger pane-specific loads
  if (paneId === 'spane-models') {
    import('./usage.js').then(m => m.loadAndRenderUsage(true));
  } else if (paneId === 'spane-developer') {
    loadDevOptionsIntoUI();
  } else if (paneId === 'spane-shortcuts') {
    buildEditableShortcutsTable();
  } else if (paneId === 'spane-updates') {
    import('./updater.js').then(m => m.renderUpdatesPane());
  } else if (paneId === 'spane-persona') {
    import('./persona-calibration.js').then(m => m.setupPersonaSettingsUI());
  }
}

function setupShortcutsTab() {
  const host = document.getElementById('spane-shortcuts');
  if (host && !host.querySelector('.settings-shortcuts-wrapper table') && !host.querySelector('#shortcuts-search-input')) {
    buildEditableShortcutsTable();
  }
}

function selectSecurityCard(mode) {
  document.querySelectorAll('.security-card').forEach(card => card.classList.remove('active'));
  const cardId = mode === 'agent_pro' ? 'card-mode-pro' : (mode === 'user' ? 'card-mode-user' : 'card-mode-dev');
  document.getElementById(cardId)?.classList.add('active');
  const sel = document.getElementById('cfg-default-mode');
  if (sel) sel.value = mode;
}


// ==========================================================================
// Editor settings UI — minimap, sticky scroll, word wrap, indent, fonts
// (B3, B6-B9) and inline AI autocomplete (B1). Values live in
// state.settings.editor / state.settings.inlineComplete and are applied
// through monaco.applyEditorSettings().
// ==========================================================================

function setupEditorSettingsUI() {
  const appearancePane = document.getElementById('spane-appearance');
  if (appearancePane && !document.getElementById('cfg-minimap-side')) {
    const block = document.createElement('div');
    block.style.cssText = 'margin-top: 18px; display: flex; flex-direction: column; gap: 12px;';
    block.innerHTML = `
      <div style="font-size: 13px; font-weight: 600;">Editor Appearance</div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Minimap Side</label>
        <select class="select-input" id="cfg-minimap-side">
          <option value="right">Right</option>
          <option value="left">Left</option>
        </select>
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Minimap Scale (1–3)</label>
        <input type="number" class="input-text" id="cfg-minimap-scale" min="1" max="3" step="0.5" />
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Minimap Slider</label>
        <select class="select-input" id="cfg-minimap-slider">
          <option value="always">Always</option>
          <option value="mouseover">On mouse over</option>
        </select>
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Sticky Scroll</span>
          <span class="settings-setting-caption">Pin the current scope opening lines at the top of the editor.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-sticky-scroll"><span class="settings-toggle-slider"></span></label></div>
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Minimap</span>
          <span class="settings-setting-caption">Overview minimap on the editor edge.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-editor-minimap-v2"><span class="settings-toggle-slider"></span></label></div>
      </div>
    `;
    appearancePane.appendChild(block);
    block.querySelector('#cfg-minimap-side').addEventListener('change', applyFromUI);
    block.querySelector('#cfg-minimap-scale').addEventListener('change', applyFromUI);
    block.querySelector('#cfg-minimap-slider').addEventListener('change', applyFromUI);
    block.querySelector('#cfg-sticky-scroll').addEventListener('change', applyFromUI);
    block.querySelector('#cfg-editor-minimap-v2').addEventListener('change', applyFromUI);
  }

  if (appearancePane && !document.getElementById('cfg-word-wrap')) {
    const fmt = document.createElement('div');
    fmt.style.cssText = 'margin-top: 18px; display: flex; flex-direction: column; gap: 12px;';
    fmt.innerHTML = `
      <div style="font-size: 13px; font-weight: 600;">Editor Formatting, Indent & Font</div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Word Wrap</label>
        <select class="select-input" id="cfg-word-wrap">
          <option value="off">Off</option>
          <option value="on">On (viewport)</option>
          <option value="wordWrapColumn">At column</option>
          <option value="bounded">Bounded</option>
        </select>
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Word Wrap Column</label>
        <input type="number" class="input-text" id="cfg-word-wrap-column" min="20" max="500" />
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Tab Size</label>
        <input type="number" class="input-text" id="cfg-tab-size" min="1" max="16" />
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Use Spaces for Indent</span>
          <span class="settings-setting-caption">Insert spaces instead of tab characters.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-insert-spaces"><span class="settings-toggle-slider"></span></label></div>
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Detect Indentation from Files</span>
          <span class="settings-setting-caption">Sniff each file's dominant indentation on open.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-detect-indent"><span class="settings-toggle-slider"></span></label></div>
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Font Family</label>
        <input type="text" class="input-text" id="cfg-font-family" />
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Font Size (px)</label>
        <input type="number" class="input-text" id="cfg-font-size-v2" min="9" max="30" />
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Line Height</label>
        <input type="number" class="input-text" id="cfg-line-height" min="14" max="40" />
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Letter Spacing (px)</label>
        <input type="number" class="input-text" id="cfg-letter-spacing" min="-1" max="4" step="0.5" />
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Font Ligatures</span>
          <span class="settings-setting-caption">Join glyphs like => and != when the font supports it.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-font-ligatures"><span class="settings-toggle-slider"></span></label></div>
      </div>
    `;
    appearancePane.appendChild(fmt);
    fmt.querySelectorAll('input, select').forEach(el => el.addEventListener('change', applyFromUI));
  }

  const modelsPane = document.getElementById('spane-models');
  if (modelsPane && !document.getElementById('cfg-inline-complete')) {
    const ic = document.createElement('div');
    ic.style.cssText = 'background: var(--bg-surface); padding: 12px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); margin-top: 12px;';
    ic.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
        <strong>Inline AI Autocomplete</strong>
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Ghost text completions</span>
          <span class="settings-setting-caption">Complete code at the cursor with your AI provider after a short pause. Tab accepts, Escape dismisses.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-inline-complete"><span class="settings-toggle-slider"></span></label></div>
      </div>
      <div class="form-group" style="margin-top: 8px; margin-bottom: 0;">
        <label class="form-label">Completion Provider</label>
        <select class="select-input" id="cfg-inline-provider">
          <option value="ollama">Ollama (local)</option>
          <option value="openai">OpenAI / compatible endpoint</option>
        </select>
      </div>
      <div class="form-group" style="margin-top: 8px; margin-bottom: 0;">
        <label class="form-label">Dedicated Lightweight Model</label>
        <input type="text" class="text-input" id="cfg-inline-model" placeholder="e.g. qwen2.5-coder:1.5b" style="width: 100%; font-family: var(--font-mono); font-size: 11px;" />
        <span style="font-size: 10px; color: var(--text-muted); display: block; margin-top: 3px;">Separate lightweight 1.5B/3B model delivers ~1-2s suggestions without interrupting ongoing agent chats.</span>
      </div>
    `;
    modelsPane.appendChild(ic);
    ic.querySelector('#cfg-inline-complete').addEventListener('change', applyFromUI);
    ic.querySelector('#cfg-inline-provider').addEventListener('change', applyFromUI);
    ic.querySelector('#cfg-inline-model').addEventListener('input', applyFromUI);
  }

  loadEditorSettingsIntoUI();
}

function loadEditorSettingsIntoUI() {
  import('../editor/monaco.js').then((mon) => {
    mon.applyEditorSettings(); // normalizes defaults into state.settings.editor
    const s = state.settings.editor || {};
    const set = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null) el.value = v; };
    const check = (id, v) => { const el = document.getElementById(id); if (el) el.checked = !!v; };

    set('cfg-minimap-side', s.minimapSide);
    set('cfg-minimap-scale', s.minimapScale);
    set('cfg-minimap-slider', s.minimapSlider);
    check('cfg-sticky-scroll', s.stickyScroll);
    check('cfg-editor-minimap-v2', s.minimap);
    set('cfg-word-wrap', s.wordWrap);
    set('cfg-word-wrap-column', s.wordWrapColumn);
    set('cfg-tab-size', s.tabSize);
    check('cfg-insert-spaces', s.insertSpaces);
    check('cfg-detect-indent', s.detectIndent);
    set('cfg-font-family', s.fontFamily);
    set('cfg-font-size-v2', s.fontSize);
    set('cfg-line-height', s.lineHeight);
    set('cfg-letter-spacing', s.letterSpacing);
    check('cfg-font-ligatures', s.fontLigatures);

    const ic = state.settings.inlineComplete || {};
    check('cfg-inline-complete', ic.enabled);
    set('cfg-inline-provider', ic.provider);
    set('cfg-inline-model', ic.model || 'qwen2.5-coder:1.5b');
    check('cfg-inline-cloud', ic.enableCloudSuggestions);
  });
}

function applyFromUI() {
  import('../editor/monaco.js').then((mon) => {
    const s = state.settings.editor || (state.settings.editor = {});
    const val = (id, fallback) => {
      const el = document.getElementById(id);
      if (!el) return fallback;
      return el.type === 'checkbox' ? el.checked : el.value;
    };
    const num = (id, fallback) => {
      const v = parseFloat(val(id));
      return Number.isFinite(v) ? v : fallback;
    };

    s.minimap = val('cfg-editor-minimap-v2', s.minimap);
    s.minimapSide = val('cfg-minimap-side', s.minimapSide);
    s.minimapScale = num('cfg-minimap-scale', s.minimapScale);
    s.minimapSlider = val('cfg-minimap-slider', s.minimapSlider);
    s.stickyScroll = val('cfg-sticky-scroll', s.stickyScroll);
    s.wordWrap = val('cfg-word-wrap', s.wordWrap);
    s.wordWrapColumn = num('cfg-word-wrap-column', s.wordWrapColumn);
    s.tabSize = num('cfg-tab-size', s.tabSize);
    s.insertSpaces = val('cfg-insert-spaces', s.insertSpaces);
    s.detectIndent = val('cfg-detect-indent', s.detectIndent);
    s.fontFamily = val('cfg-font-family', s.fontFamily);
    s.fontSize = num('cfg-font-size-v2', s.fontSize);
    s.lineHeight = num('cfg-line-height', s.lineHeight);
    s.letterSpacing = num('cfg-letter-spacing', s.letterSpacing);
    s.fontLigatures = val('cfg-font-ligatures', s.fontLigatures);

    state.settings.inlineComplete = state.settings.inlineComplete || { enabled: false, provider: 'ollama', enableCloudSuggestions: false, model: 'qwen2.5-coder:1.5b' };
    state.settings.inlineComplete.enabled = val('cfg-inline-complete', state.settings.inlineComplete.enabled);
    state.settings.inlineComplete.provider = val('cfg-inline-provider', state.settings.inlineComplete.provider);
    state.settings.inlineComplete.model = val('cfg-inline-model', state.settings.inlineComplete.model || 'qwen2.5-coder:1.5b');
    state.settings.inlineComplete.enableCloudSuggestions = val('cfg-inline-cloud', state.settings.inlineComplete.enableCloudSuggestions || false);
    try {
      localStorage.setItem('orbital_inline_complete', JSON.stringify(state.settings.inlineComplete));
    } catch (e) { /* quota */ }

    mon.applyEditorSettings();
  });
}

export function openSettings(targetPaneId) {
  const modal = document.getElementById('modal-settings');
  if (!modal) return;
  setupShortcutsTab();
  setupOllamaManagerUI();
  setupEditorSettingsUI();

  // Activate target tab or currently active tab or general, restoring row visibility
  const activeBtn = document.querySelector('.settings-nav-item.active');
  const activePaneId = targetPaneId || (activeBtn ? (activeBtn.getAttribute('data-pane') || activeBtn.dataset.pane) : 'spane-general');
  switchSettingsTab(activePaneId || 'spane-general');

  // Workspace label
  const wsName = document.getElementById('settings-active-workspace-name');
  const wsPath = document.getElementById('settings-active-workspace-path');
  if (wsName) wsName.textContent = state.workspace?.name || 'Orbital X';
  if (wsPath) wsPath.textContent = state.workspace?.rootPath || 'Default Workspace';

  // Load current values into form inputs
  document.getElementById('cfg-anthropic-key').value = state.ai.keys.anthropic || '';
  document.getElementById('cfg-anthropic-model').value = state.ai.defaultModels.anthropic || 'claude-3-7-sonnet-20250219';

  document.getElementById('cfg-openai-key').value = state.ai.keys.openai || '';
  document.getElementById('cfg-openai-model').value = state.ai.defaultModels.openai || 'gpt-4o';
  document.getElementById('cfg-openai-baseurl').value = state.ai.openaiBaseUrl || '';

  document.getElementById('cfg-gemini-key').value = state.ai.keys.gemini || '';
  document.getElementById('cfg-gemini-model').value = state.ai.defaultModels.gemini || 'gemini-2.0-flash';

  document.getElementById('cfg-ollama-url').value = state.ai.endpoint || 'http://localhost:11434';
  document.getElementById('cfg-ollama-model').value = state.ai.defaultModels.ollama || 'llama3';

  // Local inference engine settings
  const s = state.ai.settings || {};
  const numCtxInput = document.getElementById('cfg-num-ctx');
  if (numCtxInput) numCtxInput.value = s.numCtx || 16384;
  // Model-aware hint: show the cached real limit for the default local model
  const numCtxHint = document.getElementById('numctx-hint');
  if (numCtxHint) {
    const val = Number(s.numCtx || 16384).toLocaleString();
    numCtxHint.textContent = `Strict user allocation: ${val} tokens are assigned directly to the model as primary context without scaling or downscaling for device RAM/VRAM.`;
  }
  const keepAliveSel = document.getElementById('cfg-keep-alive');
  if (keepAliveSel) keepAliveSel.value = s.keepAlive || '15m';
  invoke('get_hardware_profile').then((prof) => {
    const tierBadge = document.getElementById('hw-profile-tier-badge');
    if (tierBadge && prof?.tierLabel) {
      tierBadge.textContent = `${prof.tierLabel} (${prof.totalRamGb} GB RAM)`;
    }
  }).catch(() => {});
  const tempInput = document.getElementById('cfg-temperature');
  if (tempInput) tempInput.value = Number.isFinite(parseFloat(s.temperature)) ? s.temperature : 0.7;
  const numPredictInput = document.getElementById('cfg-num-predict');
  if (numPredictInput) numPredictInput.value = s.numPredict || 2048;
  const maxIterInput = document.getElementById('cfg-max-iterations');
  if (maxIterInput) maxIterInput.value = s.maxIterations || 30;

  refreshRamCacheSettingsUI();
  window.dispatchEvent(new CustomEvent('orbital:settings-models-refresh'));

  populateThemeDropdown();
  selectSecurityCard(state.agentMode);

  // Auto Save values
  const autoSaveToggle = document.getElementById('cfg-auto-save');
  if (autoSaveToggle) {
    autoSaveToggle.checked = state.settings?.autoSave ?? true;
  }
  const autoSaveDelayInput = document.getElementById('cfg-auto-save-delay');
  if (autoSaveDelayInput) {
    autoSaveDelayInput.value = state.settings?.autoSaveDelay ?? 1000;
  }

  // Notification Persona (Feature 6)
  const notifPersonaSelect = document.getElementById('settings-notification-persona');
  if (notifPersonaSelect) {
    notifPersonaSelect.value = getNotificationPersona();
  }

  // Load live token usage directly
  import('./usage.js').then(m => m.loadAndRenderUsage(true));

  modal.style.display = 'flex';
  if (!settingsFocusTrap) {
    settingsFocusTrap = new FocusTrap(modal, { onClose: closeSettings });
  }
  settingsFocusTrap.activate();
}

export function closeSettings() {
  settingsFocusTrap?.deactivate();
  const modal = document.getElementById('modal-settings');
  if (modal) modal.style.display = 'none';
}

function saveAndClose() {
  state.ai.keys.anthropic = document.getElementById('cfg-anthropic-key').value.trim();
  state.ai.defaultModels.anthropic = document.getElementById('cfg-anthropic-model').value.trim() || 'claude-3-7-sonnet-20250219';

  state.ai.keys.openai = document.getElementById('cfg-openai-key').value.trim();
  state.ai.defaultModels.openai = document.getElementById('cfg-openai-model').value.trim() || 'gpt-4o';
  state.ai.openaiBaseUrl = document.getElementById('cfg-openai-baseurl').value.trim();

  state.ai.keys.gemini = document.getElementById('cfg-gemini-key').value.trim();
  state.ai.defaultModels.gemini = document.getElementById('cfg-gemini-model').value.trim() || 'gemini-2.0-flash';

  state.ai.endpoint = document.getElementById('cfg-ollama-url').value.trim() || 'http://localhost:11434';
  const newOllamaModel = document.getElementById('cfg-ollama-model').value.trim() || 'llama3';
  state.ai.defaultModels.ollama = newOllamaModel;

  // Local inference engine settings
  if (!state.ai.settings) state.ai.settings = {};
  const numCtxVal = parseInt(document.getElementById('cfg-num-ctx')?.value, 10);
  if (Number.isFinite(numCtxVal) && numCtxVal >= 1024) {
    state.ai.settings.numCtx = numCtxVal;
    localStorage.setItem('orbital_num_ctx_user_set', 'true');
  }
  const keepAliveVal = document.getElementById('cfg-keep-alive')?.value;
  if (keepAliveVal) state.ai.settings.keepAlive = keepAliveVal;
  const tempVal = parseFloat(document.getElementById('cfg-temperature')?.value);
  if (Number.isFinite(tempVal) && tempVal >= 0 && tempVal <= 2) state.ai.settings.temperature = tempVal;
  const numPredictVal = parseInt(document.getElementById('cfg-num-predict')?.value, 10);
  if (Number.isFinite(numPredictVal) && numPredictVal >= 128) state.ai.settings.numPredict = numPredictVal;
  const maxIterVal = parseInt(document.getElementById('cfg-max-iterations')?.value, 10);
  if (Number.isFinite(maxIterVal) && maxIterVal >= 1 && maxIterVal <= 100) state.ai.settings.maxIterations = maxIterVal;

  const ramEnabledEl = document.getElementById('cfg-ram-cache-enabled');
  const ramGbEl = document.getElementById('cfg-ram-cache-gb');
  const devRamEnabledEl = document.getElementById('cfg-dev-ram-cache-enabled');
  const devRamGbEl = document.getElementById('cfg-dev-ram-cache-gb');
  const effectiveRamEl = devRamEnabledEl && document.getElementById('spane-developer')?.style.display !== 'none'
    ? devRamEnabledEl
    : (ramEnabledEl || devRamEnabledEl);
  const effectiveGbEl = devRamGbEl && document.getElementById('spane-developer')?.style.display !== 'none'
    ? devRamGbEl
    : (ramGbEl || devRamGbEl);
  if (effectiveRamEl && effectiveGbEl) {
    const enabled = Boolean(effectiveRamEl.checked);
    const allocGb = Number(effectiveGbEl.value || 1);
    state.ai.settings.ramCacheEnabled = enabled;
    state.ai.settings.ramCacheGb = allocGb;
    localStorage.setItem('orbital_ram_cache_enabled', String(enabled));
    localStorage.setItem('orbital_ram_cache_gb', String(allocGb));
    invoke('configure_ram_context_cache', { enabled, allocGb }).catch(() => {});
    import('../agent/state-machine.js').then(m => m.saveGlobalAgentConfig?.({ ram_cache_enabled: enabled, ram_cache_gb: allocGb })).catch(() => {});
  }
  import('../agent/stream-renderer.js').then(m => m.updateContextMeter?.(null, null, null)).catch(() => {});

  const mode = document.getElementById('cfg-default-mode')?.value || state.agentMode;
  import('./agent.js').then(m => m.switchMode(mode));

  // If current active provider is ollama (or whichever), update active model
  const activeModel = state.ai.provider === 'ollama' ? newOllamaModel :
    state.ai.provider === 'anthropic' ? state.ai.defaultModels.anthropic :
    state.ai.provider === 'openai' ? state.ai.defaultModels.openai :
    state.ai.defaultModels.gemini;

  import('../state/store.js').then(({ setActiveModel }) => {
    setActiveModel(state.ai.provider, activeModel);
  });
  import('../agent/state-machine.js').then(m => m.saveGlobalAgentConfig?.({ model: activeModel })).catch(() => {});

  // Persist Parallel Multi-Agent Subagents developer configuration
  const parEnabledEl = document.getElementById('cfg-dev-parallel-agents-enabled');
  const parMaxEl = document.getElementById('cfg-dev-parallel-max');
  const parRoutingEl = document.getElementById('cfg-dev-parallel-routing');
  const parIsolationEl = document.getElementById('cfg-dev-parallel-isolation');
  if (parEnabledEl || parMaxEl || parRoutingEl || parIsolationEl) {
    const nextPar = {
      enabled: parEnabledEl ? Boolean(parEnabledEl.checked) : (state.ai.parallelAgents?.enabled !== false),
      maxConcurrency: [2, 3, 4].includes(Number(parMaxEl?.value)) ? Number(parMaxEl.value) : 3,
      modelRouting: parRoutingEl?.value === 'primary' ? 'primary' : 'auto',
      contextIsolation: parIsolationEl ? Boolean(parIsolationEl.checked) : (state.ai.parallelAgents?.contextIsolation !== false),
    };
    state.ai.parallelAgents = nextPar;
    localStorage.setItem('orbital_parallel_agents', JSON.stringify(nextPar));
    import('../agent/state-machine.js').then(m => m.saveGlobalAgentConfig?.({
      parallel_agents_enabled: nextPar.enabled,
      parallel_max_concurrency: nextPar.maxConcurrency,
      parallel_model_routing: nextPar.modelRouting,
      parallel_context_isolation: nextPar.contextIsolation,
    })).catch(() => {});
  }

  const selectedTheme = document.getElementById('cfg-theme-select')?.value || state.theme;
  applyTheme(selectedTheme);

  // Editor font size
  const fontInput = document.getElementById('cfg-font-size');
  if (fontInput) {
    const fs = parseInt(fontInput.value, 10);
    if (!isNaN(fs) && fs >= 10 && fs <= 24) {
      state.editor.fontSize = fs;
      import('../editor/monaco.js').then(m => m.updateFontSize(fs));
    }
  }

  // Workspace Trust notice
  const trustChecked = document.getElementById('cfg-trust-workspace')?.checked;
  if (trustChecked) {
    localStorage.setItem('orbital_workspace_trusted', 'true');
  }

  // Auto Save settings
  if (!state.settings) state.settings = {};
  const autoSaveToggle = document.getElementById('cfg-auto-save');
  if (autoSaveToggle) {
    state.settings.autoSave = autoSaveToggle.checked;
  }
  const autoSaveDelayInput = document.getElementById('cfg-auto-save-delay');
  if (autoSaveDelayInput) {
    const val = parseInt(autoSaveDelayInput.value, 10);
    if (!isNaN(val) && val >= 0) {
      state.settings.autoSaveDelay = val;
    }
  }

  persistState();
  invoke('log_app_audit_event', {
    category: 'SETTINGS',
    action: 'Saved Settings & config.json',
    details: `theme=${selectedTheme}, provider=${state.ai?.provider || 'ollama'}, model=${state.ai?.model || ''}`,
    flushImmediately: true,
  }).catch(() => {});
  closeSettings();
}

function populateThemeDropdown() {
  const sel = document.getElementById('cfg-theme-select');
  if (!sel) return;
  sel.innerHTML = `
    <option value="theme-dark">Orbit Dark (Antigravity Charcoal)</option>
    <option value="theme-light">Nebula Light (Clean Slate)</option>
    <option value="theme-hc">High Contrast OLED</option>
    <option value="midnight-blue">Midnight Blue (Deep Navy)</option>
  `;
  const current = (state.theme === 'nebula-light' || state.theme === 'theme-light' || state.theme === 'light') ? 'theme-light' :
    (state.theme === 'theme-hc' || state.theme === 'hc' || state.theme === 'high-contrast') ? 'theme-hc' :
    (state.theme === 'midnight-blue') ? 'midnight-blue' : 'theme-dark';
  sel.value = current;
}

export function applyTheme(themeName) {
  let norm = 'theme-dark';
  if (themeName === 'theme-light' || themeName === 'nebula-light' || themeName === 'light') {
    norm = 'theme-light';
  } else if (themeName === 'theme-hc' || themeName === 'hc' || themeName === 'high-contrast') {
    norm = 'theme-hc';
  } else if (themeName === 'midnight-blue' || themeName === 'midnight-slate') {
    norm = 'midnight-blue';
  } else {
    norm = 'theme-dark';
  }

  state.theme = norm;

  // Toggle class on document.body (theme-dark / theme-light / theme-hc / midnight-blue)
  document.body.classList.remove('theme-dark', 'theme-light', 'theme-hc', 'midnight-blue');
  document.body.classList.add(norm);

  // Set data-theme on documentElement matching themes.css selectors
  const dataTheme =
    norm === 'theme-light'
      ? 'nebula-light'
      : norm === 'theme-hc'
      ? 'high-contrast'
      : norm === 'midnight-blue'
      ? 'midnight-slate'
      : 'orbit-dark';
  document.documentElement.setAttribute('data-theme', dataTheme);
  document.documentElement.setAttribute('data-theme-name', norm);
  invoke('log_app_audit_event', {
    category: 'THEME',
    action: `Switched theme to ${dataTheme}`,
    details: `class=${norm}`,
    flushImmediately: false,
  }).catch(() => {});
  document.documentElement.classList.remove('theme-dark', 'theme-light', 'theme-hc', 'midnight-blue');
  document.documentElement.classList.add(norm);
  document.body.setAttribute('data-theme', dataTheme);

  // Persist to localStorage
  localStorage.setItem('orbital_theme', norm);

  updateTheme(dataTheme);
  window.dispatchEvent(new CustomEvent('orbital:theme-changed', { detail: { theme: norm, legacyTheme: dataTheme } }));
  persistState();
  notify('themeChanged', norm);
}

export function cycleTheme() {
  const themes = ['theme-dark', 'midnight-blue', 'theme-light', 'theme-hc'];
  const currentIndex = themes.indexOf(state.theme);
  const nextTheme = themes[(currentIndex + 1) % themes.length];
  applyTheme(nextTheme);
}

export function applyUiTypography(fontFamily, fontSizePx) {
  if (fontFamily) {
    document.documentElement.style.setProperty('--font-sans', fontFamily);
    localStorage.setItem('orbital_ui_font_family', fontFamily);
  }
  const size = Math.min(18, Math.max(11, parseInt(fontSizePx, 10) || 13));
  document.documentElement.style.setProperty('--ui-font-size', `${size}px`);
  document.documentElement.style.setProperty('--text-base', `${size}px`);
  document.documentElement.style.setProperty('--text-sm', `${Math.max(10, size - 1)}px`);
  document.documentElement.style.setProperty('--text-xs', `${Math.max(9.5, size - 2)}px`);
  localStorage.setItem('orbital_ui_font_size', String(size));
  const savedDensity = localStorage.getItem('orbital_ui_density') || 'comfortable';
  applyUiDensity(savedDensity);
}

export function applyCornerRadius(preset) {
  const map = {
    sharp: { xs: '2px', sm: '2px', md: '3px', lg: '4px' },
    default: { xs: '4px', sm: '6px', md: '8px', lg: '12px' },
    rounded: { xs: '7px', sm: '10px', md: '12px', lg: '16px' },
  };
  const r = map[preset] || map.default;
  document.documentElement.style.setProperty('--radius-xs', r.xs);
  document.documentElement.style.setProperty('--radius-sm', r.sm);
  document.documentElement.style.setProperty('--radius-md', r.md);
  document.documentElement.style.setProperty('--radius-lg', r.lg);
  localStorage.setItem('orbital_corner_radius', preset in map ? preset : 'default');
}

export function setupAppearanceSettings() {
  populateThemeDropdown();

  // 1. Theme Change
  document.getElementById('cfg-theme-select')?.addEventListener('change', (e) => {
    applyTheme(e.target.value);
  });

  // 2. Accent Color Swatches + Custom Color/Hex Picker
  const savedAccent = localStorage.getItem('orbital_accent_color') || '#00e5ff';
  applyAccentColor(savedAccent);

  const customColor = document.getElementById('cfg-accent-custom-color');
  const customHex = document.getElementById('cfg-accent-custom-hex');
  const accentLabel = document.getElementById('cfg-accent-color-label');
  const swatchContainer = document.getElementById('cfg-accent-swatches');

  const syncAccentUI = (hex, name = 'Custom') => {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
    applyAccentColor(hex);
    localStorage.setItem('orbital_accent_color', hex);
    if (customColor) customColor.value = hex;
    if (customHex) customHex.value = hex;
    if (accentLabel) accentLabel.textContent = `${name} (${hex})`;
    swatchContainer?.querySelectorAll('.accent-swatch-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.color.toLowerCase() === hex.toLowerCase());
    });
  };

  if (customColor) customColor.value = /^#[0-9a-fA-F]{6}$/.test(savedAccent) ? savedAccent : '#00e5ff';
  if (customHex) customHex.value = /^#[0-9a-fA-F]{6}$/.test(savedAccent) ? savedAccent : '#00e5ff';

  customColor?.addEventListener('input', (e) => syncAccentUI(e.target.value, 'Custom'));
  customHex?.addEventListener('input', (e) => {
    const v = e.target.value.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(v)) syncAccentUI(v, 'Custom');
  });

  if (swatchContainer) {
    const swatches = swatchContainer.querySelectorAll('.accent-swatch-btn');
    swatches.forEach(btn => {
      if (btn.dataset.color.toLowerCase() === savedAccent.toLowerCase()) {
        btn.classList.add('active');
        if (accentLabel) accentLabel.textContent = `${btn.dataset.name} (${btn.dataset.color})`;
      } else {
        btn.classList.remove('active');
      }

      btn.addEventListener('click', () => {
        syncAccentUI(btn.dataset.color, btn.dataset.name);
      });
    });
  }

  // 2b. UI Font Family & UI Font Size (scales Explorer, Tabs, Breadcrumbs, Menus, Chat)
  const savedUiFont = localStorage.getItem('orbital_ui_font_family') || '';
  const savedUiSize = parseInt(localStorage.getItem('orbital_ui_font_size') || '13', 10);
  applyUiTypography(savedUiFont || null, savedUiSize);

  const selUiFont = document.getElementById('cfg-ui-font-family');
  if (selUiFont && savedUiFont) selUiFont.value = savedUiFont;
  selUiFont?.addEventListener('change', (e) => {
    applyUiTypography(e.target.value, document.getElementById('cfg-ui-font-size')?.value || savedUiSize);
  });

  const inputUiFs = document.getElementById('cfg-ui-font-size');
  const sliderUiFs = document.getElementById('cfg-ui-font-size-slider');
  const labelUiFs = document.getElementById('cfg-ui-font-size-val');
  const syncUiFs = (val) => {
    const parsed = Math.min(18, Math.max(11, parseInt(val, 10) || 13));
    if (inputUiFs) inputUiFs.value = parsed;
    if (sliderUiFs) sliderUiFs.value = parsed;
    if (labelUiFs) labelUiFs.textContent = `${parsed}px`;
    applyUiTypography(null, parsed);
  };
  if (inputUiFs) inputUiFs.value = savedUiSize;
  if (sliderUiFs) sliderUiFs.value = savedUiSize;
  if (labelUiFs) labelUiFs.textContent = `${savedUiSize}px`;
  inputUiFs?.addEventListener('input', (e) => syncUiFs(e.target.value));
  sliderUiFs?.addEventListener('input', (e) => syncUiFs(e.target.value));

  // 3. Editor Font Family & Typography
  import('../editor/monaco.js').then(m => {
    const s = (state.settings.editor = state.settings.editor || {});
    const selFontFamily = document.getElementById('cfg-font-family');
    if (selFontFamily && s.fontFamily) {
      selFontFamily.value = s.fontFamily;
    }
    selFontFamily?.addEventListener('change', (e) => {
      s.fontFamily = e.target.value;
      m.applyEditorSettings?.();
    });

    // 4. Line Height
    const selLineHeight = document.getElementById('cfg-line-height');
    if (selLineHeight && s.lineHeight) {
      selLineHeight.value = String(s.lineHeight);
    }
    selLineHeight?.addEventListener('change', (e) => {
      s.lineHeight = Number(e.target.value) || 22;
      m.applyEditorSettings?.();
    });

    // 5. Font Size + Slider Sync
    const inputFs = document.getElementById('cfg-font-size');
    const sliderFs = document.getElementById('cfg-font-size-slider');
    const labelFs = document.getElementById('cfg-font-size-val');
    const currentFs = Number(s.fontSize) || 13;
    if (inputFs) inputFs.value = currentFs;
    if (sliderFs) sliderFs.value = currentFs;
    if (labelFs) labelFs.textContent = `${currentFs}px`;

    const syncFs = (val) => {
      const parsed = Math.min(24, Math.max(10, parseInt(val, 10) || 13));
      if (inputFs) inputFs.value = parsed;
      if (sliderFs) sliderFs.value = parsed;
      if (labelFs) labelFs.textContent = `${parsed}px`;
      s.fontSize = parsed;
      m.updateFontSize?.(parsed);
    };
    inputFs?.addEventListener('input', (e) => syncFs(e.target.value));
    sliderFs?.addEventListener('input', (e) => syncFs(e.target.value));

    // 6. Font Ligatures
    const chkLigatures = document.getElementById('cfg-font-ligatures');
    if (chkLigatures) {
      chkLigatures.checked = s.fontLigatures !== false;
      chkLigatures.addEventListener('change', () => {
        s.fontLigatures = chkLigatures.checked;
        m.applyEditorSettings?.();
      });
    }

    // 7. Cursor Style
    const selCursorStyle = document.getElementById('cfg-cursor-style');
    if (selCursorStyle && s.cursorStyle) {
      selCursorStyle.value = s.cursorStyle;
    }
    selCursorStyle?.addEventListener('change', (e) => {
      s.cursorStyle = e.target.value;
      m.applyEditorSettings?.();
    });

    // 8. Cursor Blinking
    const selCursorBlink = document.getElementById('cfg-cursor-blinking');
    if (selCursorBlink && s.cursorBlinking) {
      selCursorBlink.value = s.cursorBlinking;
    }
    selCursorBlink?.addEventListener('change', (e) => {
      s.cursorBlinking = e.target.value;
      m.applyEditorSettings?.();
    });

    // 9. Cursor Smooth Caret
    const chkSmooth = document.getElementById('cfg-cursor-smooth');
    if (chkSmooth) {
      chkSmooth.checked = s.cursorSmoothCaretAnimation !== false;
      chkSmooth.addEventListener('change', () => {
        s.cursorSmoothCaretAnimation = chkSmooth.checked;
        m.applyEditorSettings?.();
      });
    }

    // 10. Minimap
    const chkMinimap = document.getElementById('cfg-editor-minimap');
    if (chkMinimap) {
      chkMinimap.checked = s.minimap !== false;
      chkMinimap.addEventListener('change', () => {
        s.minimap = chkMinimap.checked;
        m.applyEditorSettings?.();
      });
    }

    // 11. Bracket Pair Colorization
    const chkBracket = document.getElementById('cfg-bracket-colorization');
    if (chkBracket) {
      chkBracket.checked = s.bracketPairColorization !== false;
      chkBracket.addEventListener('change', () => {
        s.bracketPairColorization = chkBracket.checked;
        m.applyEditorSettings?.();
      });
    }

    // 12. Word Wrap
    const chkWrap = document.getElementById('cfg-editor-wordwrap');
    if (chkWrap) {
      chkWrap.checked = s.wordWrap !== 'off';
      chkWrap.addEventListener('change', () => {
        s.wordWrap = chkWrap.checked ? 'on' : 'off';
        m.applyEditorSettings?.();
      });
    }

    // 13. Sticky Scroll
    const chkSticky = document.getElementById('cfg-sticky-scroll');
    if (chkSticky) {
      chkSticky.checked = s.stickyScroll !== false;
      chkSticky.addEventListener('change', () => {
        s.stickyScroll = chkSticky.checked;
        m.applyEditorSettings?.();
      });
    }

    // 13b. Bracket Pair Guides
    const chkBracketGuides = document.getElementById('cfg-bracket-guides');
    if (chkBracketGuides) {
      chkBracketGuides.checked = s.bracketGuides !== false;
      chkBracketGuides.addEventListener('change', () => {
        s.bracketGuides = chkBracketGuides.checked;
        m.applyEditorSettings?.();
      });
    }

    // 13c. Smooth Scrolling
    const chkSmoothScroll = document.getElementById('cfg-smooth-scrolling');
    if (chkSmoothScroll) {
      chkSmoothScroll.checked = s.smoothScrolling !== false;
      chkSmoothScroll.addEventListener('change', () => {
        s.smoothScrolling = chkSmoothScroll.checked;
        m.applyEditorSettings?.();
      });
    }

    // 13d. Line Numbers
    const selLineNumbers = document.getElementById('cfg-line-numbers');
    if (selLineNumbers) {
      selLineNumbers.value = s.lineNumbers || 'on';
      selLineNumbers.addEventListener('change', (e) => {
        s.lineNumbers = e.target.value;
        m.applyEditorSettings?.();
      });
    }

    // 13e. Render Whitespace
    const selWhitespace = document.getElementById('cfg-render-whitespace');
    if (selWhitespace) {
      selWhitespace.value = s.renderWhitespace || 'selection';
      selWhitespace.addEventListener('change', (e) => {
        s.renderWhitespace = e.target.value;
        m.applyEditorSettings?.();
      });
    }
  });

  // 14. Glassmorphism / Frosted Blur
  const selGlass = document.getElementById('cfg-glass-blur');
  const savedGlass = localStorage.getItem('orbital_glass_blur') || 'frosted';
  if (selGlass) {
    selGlass.value = savedGlass;
    applyGlassBlur(savedGlass);
    selGlass.addEventListener('change', (e) => {
      applyGlassBlur(e.target.value);
      localStorage.setItem('orbital_glass_blur', e.target.value);
    });
  }

  // 15. UI Density (Compact / Comfortable / Spacious)
  const selDensity = document.getElementById('cfg-ui-density');
  const savedDensity = localStorage.getItem('orbital_ui_density') || 'comfortable';
  if (selDensity) {
    selDensity.value = savedDensity;
    applyUiDensity(savedDensity);
    selDensity.addEventListener('change', (e) => {
      applyUiDensity(e.target.value);
      localStorage.setItem('orbital_ui_density', e.target.value);
    });
  }

  // 16. Corner Radius Scale
  const selRadius = document.getElementById('cfg-corner-radius');
  const savedRadius = localStorage.getItem('orbital_corner_radius') || 'default';
  applyCornerRadius(savedRadius);
  if (selRadius) {
    selRadius.value = savedRadius;
    selRadius.addEventListener('change', (e) => applyCornerRadius(e.target.value));
  }

  // 17. Reset Appearance to Defaults
  document.getElementById('btn-reset-appearance')?.addEventListener('click', async () => {
    localStorage.removeItem('orbital_accent_color');
    localStorage.removeItem('orbital_ui_font_family');
    localStorage.removeItem('orbital_ui_font_size');
    localStorage.removeItem('orbital_glass_blur');
    localStorage.removeItem('orbital_ui_density');
    localStorage.removeItem('orbital_corner_radius');
    localStorage.removeItem('orbital_editor_settings');

    applyTheme('theme-dark');
    applyAccentColor('#00e5ff');
    const defaultUiFont = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Segoe UI', Roboto, sans-serif";
    applyUiTypography(defaultUiFont, 13);
    applyGlassBlur('frosted');
    applyUiDensity('comfortable');
    applyCornerRadius('default');

    if (selGlass) selGlass.value = 'frosted';
    if (selDensity) selDensity.value = 'comfortable';
    if (selRadius) selRadius.value = 'default';
    if (selUiFont) selUiFont.value = defaultUiFont;
    syncUiFs(13);
    syncAccentUI('#00e5ff', 'Electric Cyan');
    populateThemeDropdown();

    const m = await import('../editor/monaco.js');
    state.settings.editor = {
      ...(state.settings.editor || {}),
      minimap: true, stickyScroll: true, wordWrap: 'on', fontSize: 13, lineHeight: 22,
      fontLigatures: true, cursorStyle: 'line', cursorBlinking: 'smooth',
      cursorSmoothCaretAnimation: true, bracketPairColorization: true,
      bracketGuides: true, lineNumbers: 'on', renderWhitespace: 'selection', smoothScrolling: true,
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
    };
    m.applyEditorSettings?.();
    showToast('Appearance reset to defaults', 'success', 2000);
  });
}

export function applyAccentColor(hex) {
  if (!hex) return;
  document.documentElement.style.setProperty('--accent-cyan', hex);
  document.documentElement.style.setProperty('--accent-primary', hex);
  document.documentElement.style.setProperty('--accent-focus', hex);
  document.documentElement.style.setProperty('--border-focus', hex);
  document.documentElement.style.setProperty('--shadow-glow-cyan', `0 0 20px ${hex}44`);
}

export function applyGlassBlur(level) {
  if (level === 'none') {
    document.documentElement.style.setProperty('--glass-blur-sm', 'none');
    document.documentElement.style.setProperty('--glass-blur-md', 'none');
    document.documentElement.style.setProperty('--glass-blur-lg', 'none');
  } else if (level === 'subtle') {
    document.documentElement.style.setProperty('--glass-blur-sm', 'blur(6px)');
    document.documentElement.style.setProperty('--glass-blur-md', 'blur(10px)');
    document.documentElement.style.setProperty('--glass-blur-lg', 'blur(16px)');
  } else {
    document.documentElement.style.setProperty('--glass-blur-sm', 'blur(12px)');
    document.documentElement.style.setProperty('--glass-blur-md', 'blur(20px)');
    document.documentElement.style.setProperty('--glass-blur-lg', 'blur(32px)');
  }
}

export function applyUiDensity(density) {
  const uiSize = parseInt(localStorage.getItem('orbital_ui_font_size') || '13', 10);
  const scaleDelta = uiSize - 13;
  document.body.classList.remove('density-compact', 'density-spacious');
  if (density === 'compact') {
    document.body.classList.add('density-compact');
    const h = Math.max(20, 22 + scaleDelta);
    document.documentElement.style.setProperty('--sidebar-row-height', `${h}px`);
    document.documentElement.style.setProperty('--tree-row-height', `${h}px`);
    document.documentElement.style.setProperty('--explorer-row-height', `${h}px`);
  } else if (density === 'spacious') {
    document.body.classList.add('density-spacious');
    const h = Math.max(28, 30 + scaleDelta);
    document.documentElement.style.setProperty('--sidebar-row-height', `${h}px`);
    document.documentElement.style.setProperty('--tree-row-height', `${h}px`);
    document.documentElement.style.setProperty('--explorer-row-height', `${h}px`);
  } else {
    const h = Math.max(23, 25 + scaleDelta);
    document.documentElement.style.setProperty('--sidebar-row-height', `${h + 1}px`);
    document.documentElement.style.setProperty('--tree-row-height', `${h}px`);
    document.documentElement.style.setProperty('--explorer-row-height', `${h}px`);
  }
}

async function testConnection(provider) {
  let key = '';
  let model = '';
  let baseUrl = null;

  if (provider === 'anthropic') {
    key = document.getElementById('cfg-anthropic-key').value.trim();
    model = document.getElementById('cfg-anthropic-model').value.trim();
  } else if (provider === 'openai') {
    key = document.getElementById('cfg-openai-key').value.trim();
    model = document.getElementById('cfg-openai-model').value.trim();
    // Custom OpenAI-compatible local servers (LM Studio, llama.cpp, vLLM…)
    const customUrl = document.getElementById('cfg-openai-baseurl')?.value.trim();
    baseUrl = customUrl ? customUrl : null;
  } else if (provider === 'gemini') {
    key = document.getElementById('cfg-gemini-key').value.trim();
    model = document.getElementById('cfg-gemini-model').value.trim();
  } else if (provider === 'ollama') {
    baseUrl = document.getElementById('cfg-ollama-url').value.trim();
    model = document.getElementById('cfg-ollama-model').value.trim();
  }

  const btnId = `btn-test-${provider}`;
  const btn = document.getElementById(btnId);
  if (btn) btn.innerHTML = `<span class="spinner"></span> Testing...`;

  try {
    const res = await invoke('test_provider_connection', {
      provider,
      apiKey: key,
      model,
      baseUrl,
    });

    if (btn) {
      if (res.success) {
        btn.innerHTML = `✓ Connected`;
        btn.style.color = 'var(--accent-green)';
      } else {
        btn.innerHTML = `✗ Failed`;
        btn.style.color = 'var(--accent-red)';
      }
      setTimeout(() => {
        btn.innerHTML = 'Test Connection';
        btn.style.color = '';
      }, 3500);
    }

    await showAlertDialog('Connection Test', res.message);
  } catch (err) {
    if (btn) {
      btn.innerHTML = 'Test Connection';
    }
    await showAlertDialog('Connection Test Error', String(err));
  }
}

async function detectLocalLmServersUI() {
  const btn = document.getElementById('btn-detect-lmstudio');
  if (btn) btn.innerHTML = `<span class="spinner"></span> Probing...`;
  try {
    const report = await invoke('detect_local_lm_servers');
    const lm = report?.lmStudio;
    const ol = report?.ollama;
    const parts = [];
    if (lm?.online) {
      const baseUrlInput = document.getElementById('cfg-openai-baseurl');
      const modelInput = document.getElementById('cfg-openai-model');
      if (baseUrlInput) baseUrlInput.value = 'http://localhost:1234/v1';
      if (modelInput && Array.isArray(lm.models) && lm.models.length > 0) {
        modelInput.value = lm.models[0];
      }
      state.ai.openaiBaseUrl = 'http://localhost:1234/v1';
      if (Array.isArray(lm.models) && lm.models.length > 0) {
        state.ai.defaultModels.openai = lm.models[0];
      }
      parts.push(`✓ LM Studio online (${lm.latencyMs}ms): ${(lm.models || []).slice(0, 4).join(', ') || 'loaded'}`);
    } else {
      parts.push(`• LM Studio (127.0.0.1:1234): offline`);
    }
    if (ol?.online) {
      parts.push(`✓ Ollama online (${ol.latencyMs}ms): ${(ol.models || []).length} model(s)`);
    } else {
      parts.push(`• Ollama (127.0.0.1:11434): offline`);
    }
    showToast(parts.join(' | '), lm?.online ? 'success' : 'info', 4200);
  } catch (err) {
    showToast(`Local server probe failed: ${err}`, 'error', 3000);
  } finally {
    if (btn) btn.textContent = 'Detect LM Studio';
  }
}

async function applyHardwareAutoTuneUI() {
  const btn = document.getElementById('btn-auto-tune-hardware');
  if (btn) btn.textContent = 'Tuning...';
  try {
    const prof = await invoke('get_hardware_profile');
    if (!prof) return;
    if (!state.ai.settings) state.ai.settings = {};
    state.ai.settings.numCtx = prof.numCtx;
    state.ai.settings.keepAlive = prof.keepAlive || '15m';
    state.ai.settings.ramCacheEnabled = Boolean(prof.ramCacheEnabled);
    state.ai.settings.ramCacheGb = Number(prof.ramCacheGb || 1);
    localStorage.setItem('orbital_num_ctx_user_set', 'true');
    localStorage.setItem('orbital_ram_cache_enabled', String(Boolean(prof.ramCacheEnabled)));
    localStorage.setItem('orbital_ram_cache_gb', String(Number(prof.ramCacheGb || 1)));

    state.ai.parallelAgents = state.ai.parallelAgents || {};
    state.ai.parallelAgents.maxConcurrency = Number(prof.maxConcurrentSubagents || 2);
    try {
      localStorage.setItem('orbital_parallel_agents', JSON.stringify(state.ai.parallelAgents));
    } catch (_) {}

    const numCtxEl = document.getElementById('cfg-num-ctx');
    if (numCtxEl) numCtxEl.value = prof.numCtx;
    const keepAliveEl = document.getElementById('cfg-keep-alive');
    if (keepAliveEl) keepAliveEl.value = prof.keepAlive || '15m';
    const tierBadge = document.getElementById('hw-profile-tier-badge');
    if (tierBadge) tierBadge.textContent = `${prof.tierLabel} (${prof.totalRamGb} GB RAM)`;
    const numCtxHint = document.getElementById('numctx-hint');
    if (numCtxHint) {
      numCtxHint.textContent = `Auto-tuned for ${prof.tierLabel}: num_ctx=${Number(prof.numCtx).toLocaleString()}, subagents=${prof.maxConcurrentSubagents}, keep_alive=${prof.keepAlive}, RAM pool=${prof.ramCacheEnabled ? `${prof.ramCacheGb} GB` : 'off'}.`;
    }

    await invoke('configure_ram_context_cache', {
      enabled: Boolean(prof.ramCacheEnabled),
      allocGb: Number(prof.ramCacheGb || 1),
    }).catch(() => {});

    import('../agent/state-machine.js').then((m) => m.saveGlobalAgentConfig?.({
      num_ctx: prof.numCtx,
      keep_alive: prof.keepAlive || '15m',
      parallel_max_concurrency: prof.maxConcurrentSubagents,
      ram_cache_enabled: Boolean(prof.ramCacheEnabled),
      ram_cache_gb: Number(prof.ramCacheGb || 1),
    })).catch(() => {});

    window.dispatchEvent(new CustomEvent('orbital:ram-cache-updated'));
    showToast(`✓ Applied ${prof.tierLabel}: num_ctx ${prof.numCtx}, ${prof.maxConcurrentSubagents} subagents, keep_alive ${prof.keepAlive}`, 'success', 3800);
  } catch (err) {
    showToast(`Auto-tune failed: ${err}`, 'error', 2800);
  } finally {
    if (btn) btn.textContent = '⚡ Auto-Tune Hardware Profile';
  }
}

function exportSettings() {
  // PRD Requirement: Never export raw API keys by default!
  const config = {
    version: "1.0",
    theme: state.theme,
    agentMode: state.agentMode,
    defaultModels: state.ai.defaultModels,
    endpoint: state.ai.endpoint,
    editorFontSize: state.editor.fontSize,
  };

  const jsonStr = JSON.stringify(config, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `orbital-x-settings-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function importSettings() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';

  input.onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const imported = JSON.parse(event.target.result);
        if (imported.theme) applyTheme(imported.theme);
        if (imported.agentMode) state.agentMode = imported.agentMode;
        if (imported.defaultModels) state.ai.defaultModels = { ...state.ai.defaultModels, ...imported.defaultModels };
        if (imported.endpoint) state.ai.endpoint = imported.endpoint;

        persistState();
        showToast("Settings successfully imported!", "success", 2800);
        closeSettings();
      } catch (err) {
        showAlertDialog("Import Failed", "Malformed settings file: " + err);
      }
    };
    reader.readAsText(file);
  };

  input.click();
}


// ==========================================================================
// Settings overhaul (Part G)
// ==========================================================================

import { DEFAULT_BINDINGS, getAllBindings, resetBinding } from '../services/keybindings.js';
import { openKeybindingsModal } from './keybindings.js';

function markSettingsModified() {
  try {
    localStorage.setItem('orbital_settings_modified_at', new Date().toISOString());
  } catch (e) { /* quota */ }
  const statusEl = document.getElementById('settings-save-status');
  if (statusEl) statusEl.textContent = `Last modified: ${new Date().toLocaleString()}`;
}

// ---------------------------------------------------------------------------
// G2 — settings search across every pane
// ---------------------------------------------------------------------------

function setupSettingsSearch() {
  const content = document.querySelector('.settings-content-pane');
  if (!content || document.getElementById('settings-search-input')) return;

  const wrap = document.createElement('div');
  wrap.style.cssText = 'padding: 0 0 10px 0; position: sticky; top: 0; background: inherit; z-index: 5;';
  wrap.innerHTML = `
    <input type="text" id="settings-search-input" class="input-text" placeholder="Search settings… (labels, descriptions)" style="width: 100%; font-size: 12px;" />
    <div id="settings-search-count" style="font-size: 10px; color: var(--text-muted); margin-top: 3px; display: none;"></div>
  `;
  content.insertBefore(wrap, content.firstChild);

  const input = wrap.querySelector('#settings-search-input');
  input.addEventListener('input', () => filterSettings(input.value.trim()));
}

function highlightText(el, term) {
  // Wraps case-insensitive matches of term inside el's direct text with <mark>
  const walk = document.createTreeWalker(el, (window.NodeFilter?.SHOW_TEXT || 4), null);
  const nodes = [];
  while (walk.nextNode()) nodes.push(walk.currentNode);
  const lower = term.toLowerCase();
  for (const node of nodes) {
    const text = node.nodeValue;
    const idx = text.toLowerCase().indexOf(lower);
    if (idx === -1) continue;
    const frag = document.createDocumentFragment();
    frag.appendChild(document.createTextNode(text.slice(0, idx)));
    const mark = document.createElement('mark');
    mark.style.cssText = 'background: color-mix(in srgb, var(--accent-cyan) 35%, transparent); color: inherit; border-radius: 2px;';
    mark.textContent = text.slice(idx, idx + term.length);
    frag.appendChild(mark);
    frag.appendChild(document.createTextNode(text.slice(idx + term.length)));
    node.replaceWith(frag);
  }
}

function clearHighlights(root) {
  root.querySelectorAll('mark').forEach(m => {
    m.replaceWith(document.createTextNode(m.textContent));
  });
  root.normalize();
}

function filterSettings(term) {
  const panes = [...document.querySelectorAll('.settings-pane')];
  const countEl = document.getElementById('settings-search-count');
  clearHighlights(document.querySelector('.settings-content-pane') || document.body);

  if (!term) {
    if (countEl) countEl.style.display = 'none';
    // Restore normal single-tab view: show only the active tab's pane
    const activeBtn = document.querySelector('.settings-nav-item.active');
    const activePane = activeBtn ? document.getElementById(activeBtn.dataset.pane || activeBtn.getAttribute('data-pane')) : null;
    panes.forEach(p => {
      p.style.display = (p === activePane) ? 'flex' : 'none';
      p.querySelectorAll('.settings-setting-row, .form-group, .settings-card, .dev-card').forEach(r => {
        r.style.display = '';
      });
    });
    return;
  }

  const lower = term.toLowerCase();
  let matches = 0;
  panes.forEach(pane => {
    let paneHasMatch = false;
    const rows = pane.querySelectorAll('.settings-setting-row, .form-group, .settings-section-title, .settings-section-desc');
    rows.forEach(row => {
      const label = row.querySelector('.settings-setting-label, .form-label, .settings-section-title');
      const desc = row.querySelector('.settings-setting-caption, .settings-section-desc');
      const labelTxt = (label?.textContent || (row.classList.contains('settings-section-title') ? row.textContent : '')).toLowerCase();
      const descTxt = (desc?.textContent || '').toLowerCase();
      const hit = labelTxt.includes(lower) || descTxt.includes(lower);
      if (row.classList.contains('settings-section-title') || row.classList.contains('settings-section-desc')) {
        row.style.display = ''; // keep headers visible in matched panes
        return;
      }
      if (hit) {
        paneHasMatch = true;
        matches++;
        row.style.display = '';
        highlightText(row, term);
      } else {
        row.style.display = 'none';
      }
    });
    pane.style.display = paneHasMatch ? 'flex' : 'none';
  });

  countEl.style.display = '';
  countEl.textContent = `${matches} setting${matches === 1 ? '' : 's'} match “${term}”`;
}

// ---------------------------------------------------------------------------
// G1 — settings.json editor + G3 — export/import/reset
// ---------------------------------------------------------------------------

function collectAllSettings() {
  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    theme: state.theme,
    agentMode: state.agentMode,
    autoSave: state.settings.autoSave,
    autoSaveDelay: state.settings.autoSaveDelay,
    editor: state.settings.editor || {},
    terminal: state.settings.terminal || {},
    inlineComplete: state.settings.inlineComplete || { enabled: false, provider: 'ollama' },
    defaultModels: state.ai.defaultModels,
    endpoint: state.ai.endpoint,
    openaiBaseUrl: state.ai.openaiBaseUrl || '',
    // API keys are intentionally EXCLUDED from exports (security)
  };
}

async function applyImportedSettings(obj) {
  if (typeof obj.theme === 'string') applyTheme(obj.theme);
  if (typeof obj.agentMode === 'string' && ['agent_pro', 'dev', 'user'].includes(obj.agentMode)) {
    import('./agent.js').then(m => m.switchMode(obj.agentMode));
  }
  if (typeof obj.autoSave === 'boolean') state.settings.autoSave = obj.autoSave;
  if (Number.isFinite(obj.autoSaveDelay)) state.settings.autoSaveDelay = obj.autoSaveDelay;
  if (obj.editor && typeof obj.editor === 'object') state.settings.editor = { ...(state.settings.editor || {}), ...obj.editor };
  if (obj.terminal && typeof obj.terminal === 'object') state.settings.terminal = { ...(state.settings.terminal || {}), ...obj.terminal };
  if (obj.inlineComplete && typeof obj.inlineComplete === 'object') state.settings.inlineComplete = { ...(state.settings.inlineComplete || {}), ...obj.inlineComplete };
  if (obj.defaultModels && typeof obj.defaultModels === 'object') state.ai.defaultModels = { ...state.ai.defaultModels, ...obj.defaultModels };
  if (typeof obj.endpoint === 'string') state.ai.endpoint = obj.endpoint;
  if (typeof obj.openaiBaseUrl === 'string') state.ai.openaiBaseUrl = obj.openaiBaseUrl;

  persistState();
  markSettingsModified();
  const mon = await import('../editor/monaco.js');
  mon.applyEditorSettings();
  const term = await import('./terminal.js');
  if (typeof term.applyTerminalAppearance === 'function') term.applyTerminalAppearance();
}

async function openSettingsJsonEditor() {
  document.getElementById('modal-settings-json')?.remove();
  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.id = 'modal-settings-json';
  modal.style.display = 'flex';
  modal.innerHTML = `
    <div class="modal-container" style="width: 760px; max-width: 94vw; height: 78vh; display: flex; flex-direction: column; padding: 12px; gap: 8px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <strong style="font-size: 13px;">settings.json</strong>
        <span style="font-size: 11px; color: var(--text-muted);">Direct JSON editing — every setting, validated on save. API keys are never included.</span>
        <span id="settings-json-error" style="font-size: 11px; color: var(--accent-red); margin-left: auto;"></span>
      </div>
      <div id="settings-json-editor-host" style="flex: 1; min-height: 0; border: 1px solid var(--border-color); border-radius: var(--radius-sm);"></div>
      <div style="display:flex; gap:8px; justify-content: flex-end;">
        <button class="btn btn-secondary btn-sm" id="settings-json-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="settings-json-save">Save & Apply</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const monacoMod = await import('monaco-editor');
  const current = collectAllSettings();
  delete current.exportedAt;
  const ed = monacoMod.editor.create(document.getElementById('settings-json-editor-host'), {
    value: JSON.stringify(current, null, 2),
    language: 'json',
    theme: 'orbital-dark-theme',
    automaticLayout: true,
    fontSize: 12,
    fontFamily: "'JetBrains Mono', monospace",
    minimap: { enabled: false },
    tabSize: 2,
  });

  modal.querySelector('#settings-json-cancel').addEventListener('click', () => {
    ed.dispose();
    modal.remove();
  });
  modal.querySelector('#settings-json-save').addEventListener('click', async () => {
    const errEl = modal.querySelector('#settings-json-error');
    errEl.textContent = '';
    try {
      const parsed = JSON.parse(ed.getValue());
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Root must be a JSON object');
      }
      await applyImportedSettings(parsed);
      ed.dispose();
      modal.remove();
      showToast('settings.json applied', 'success', 2500);
      openSettings(); // refresh form fields
    } catch (e) {
      errEl.textContent = `Invalid: ${e.message}`;
    }
  });
}

async function resetAllSettingsToDefaults() {
  if (!(await showConfirmDialog('Reset to Defaults', 'This clears themes, models, editor/terminal preferences, custom keybindings, and toggles. API keys are kept. The app reloads afterwards.', 'Reset Everything', true))) return;
  const keysToClear = [
    'orbital_theme', 'orbital_mode', 'orbital_provider', 'orbital_model', 'orbital_endpoint',
    'orbital_openai_base_url', 'orbital_default_models', 'orbital_ai_settings', 'orbital_autosave',
    'orbital_autosave_delay', 'orbital_editor_settings', 'orbital_terminal_settings',
    'orbital_terminal_meta', 'orbital_terminal_custom_shells', 'orbital_inline_complete',
    'orbital_keybindings', 'orbital_custom_keybindings', 'orbital_palette_mru',
  ];
  for (const k of keysToClear) localStorage.removeItem(k);
  location.reload();
}

function enhanceImportExport() {
  const exportBtn = document.getElementById('btn-export-settings');
  const importBtn = document.getElementById('btn-import-settings');

  if (exportBtn && !exportBtn.dataset.overhauled) {
    // Clone-replace to drop the legacy export listener (avoid double downloads)
    exportBtn.replaceWith(exportBtn.cloneNode(true));
    const exportBtnFresh = document.getElementById('btn-export-settings');
    exportBtnFresh.dataset.overhauled = '1';
    exportBtnFresh.addEventListener('click', () => {
      const config = collectAllSettings();
      const jsonStr = JSON.stringify(config, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `orbital-settings-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      markSettingsModified();
      showToast('Settings exported (API keys excluded)', 'success', 2500);
    });
  }

  if (importBtn && !importBtn.dataset.overhauled) {
    importBtn.dataset.overhauled = '1';
    // Replace the legacy handler's file input with a validated one
    importBtn.replaceWith(importBtn.cloneNode(true));
    const fresh = document.getElementById('btn-import-settings');
    fresh.addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json';
      input.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const hasKnown = ['theme', 'agentMode', 'editor', 'terminal', 'defaultModels', 'endpoint', 'inlineComplete', 'autoSave']
            .some(k => k in parsed);
          if (!hasKnown) throw new Error('no recognized Orbital X settings keys found');
          if (!await showConfirmDialog('Import Settings', `Import settings from "${file.name}"? Current matching settings will be overwritten (API keys are never imported).`, 'Import')) return;
          await applyImportedSettings(parsed);
          showToast('Settings imported & applied', 'success', 2800);
          markSettingsModified();
          closeSettings();
        } catch (err) {
          await showAlertDialog('Import Failed', `Invalid settings file: ${err.message}`);
        }
      };
      input.click();
    });
  }

  // Bottom bar: settings.json + Reset + last-modified timestamp
  const saveBtn = document.getElementById('btn-save-settings');
  const bottomBar = saveBtn?.parentElement;
  if (bottomBar && !document.getElementById('btn-open-settings-json')) {
    const jsonBtn = document.createElement('button');
    jsonBtn.className = 'btn btn-secondary btn-sm';
    jsonBtn.id = 'btn-open-settings-json';
    jsonBtn.textContent = 'settings.json';
    jsonBtn.title = 'Edit all settings as JSON';
    jsonBtn.addEventListener('click', openSettingsJsonEditor);
    const resetBtn = document.createElement('button');
    resetBtn.className = 'btn btn-danger btn-sm';
    resetBtn.textContent = 'Reset to Defaults';
    resetBtn.addEventListener('click', resetAllSettingsToDefaults);
    const spacer = document.createElement('span');
    spacer.style.cssText = 'display:flex; gap:6px; align-items:center;';
    spacer.append(jsonBtn, resetBtn);
    bottomBar.insertBefore(spacer, saveBtn);
  }
  markSettingsModified(); // shows the stored timestamp
}

// ---------------------------------------------------------------------------
// G4 — editable keybindings table
// ---------------------------------------------------------------------------

let shortcutsFilterQuery = '';

function renderKeycapCombo(combo) {
  if (!combo) return '<span style="color:var(--text-muted); font-size:10px;">None</span>';
  const parts = combo.split('+');
  return `<span class="kb-combo-wrap">${parts.map(p => `<kbd class="apple-keycap">${escapeHtml(p)}</kbd>`).join('<span class="kb-plus">+</span>')}</span>`;
}

function buildEditableShortcutsTable() {
  const host = document.getElementById('spane-shortcuts');
  if (!host) return;
  const wrapper = host.querySelector('.settings-shortcuts-wrapper') || host;
  wrapper.innerHTML = `
    <!-- Shortcuts Search Bar -->
    <div style="margin-bottom: 12px; position: relative;">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--text-muted); pointer-events: none;"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
      <input type="text" id="shortcuts-search-input" class="input-text" placeholder="Search shortcuts by command or key (e.g. Save, Ctrl+P, Agent)..." value="${escapeHtml(shortcutsFilterQuery)}" style="width: 100%; padding-left: 32px; font-size: 11.5px; height: 32px; border-radius: 6px;" />
    </div>
    <div id="shortcuts-cards-container"></div>
    <div style="font-size: 10.5px; color: var(--text-muted); margin-top: 10px; line-height: 1.5;">
      💡 <strong>Custom Keybindings:</strong> Click <em>Edit</em> to open the shortcut customizer. Conflicts can be swapped or overridden, and custom shortcuts are preserved across sessions.
    </div>
  `;

  const searchInput = wrapper.querySelector('#shortcuts-search-input');
  searchInput?.addEventListener('input', () => {
    shortcutsFilterQuery = searchInput.value;
    renderKeybindingCards();
  });

  renderKeybindingCards();
}

const CATEGORY_META = {
  Agent: { title: 'AI Agent & Assistant', icon: '🤖' },
  Editor: { title: 'Editor & Navigation', icon: '📝' },
  Terminal: { title: 'Terminal', icon: '▣' },
  View: { title: 'Views, Panels & Terminals', icon: '📐' },
  File: { title: 'File & Workspace', icon: '📁' },
  Git: { title: 'Source Control & Git', icon: '⑂' },
  Tools: { title: 'Tools & General', icon: '⚙️' },
};

function renderKeybindingCards() {
  const container = document.getElementById('shortcuts-cards-container');
  if (!container) return;
  container.innerHTML = '';

  const q = shortcutsFilterQuery.trim().toLowerCase();
  const all = getAllBindings();

  // Group by category
  const groups = {};
  for (const b of all) {
    const grp = b.group || 'Tools';
    if (!groups[grp]) groups[grp] = [];
    groups[grp].push(b);
  }

  let totalVisible = 0;

  for (const [grpKey, bindings] of Object.entries(groups)) {
    const visible = bindings.filter(b => {
      if (!q) return true;
      return (b.title || '').toLowerCase().includes(q) ||
             (b.combo || '').toLowerCase().includes(q) ||
             (b.scope || '').toLowerCase().includes(q) ||
             grpKey.toLowerCase().includes(q);
    });

    if (visible.length === 0) continue;
    totalVisible += visible.length;

    const meta = CATEGORY_META[grpKey] || { title: grpKey, icon: '•' };
    const card = document.createElement('div');
    card.className = 'shortcuts-category-card';

    card.innerHTML = `
      <div class="shortcuts-category-header">
        <span>${meta.icon} ${escapeHtml(meta.title)}</span>
        <span style="font-size: 10px; color: var(--text-muted);">${visible.length} shortcut${visible.length === 1 ? '' : 's'}</span>
      </div>
      <div class="shortcuts-card-body"></div>
    `;

    const body = card.querySelector('.shortcuts-card-body');
    for (const b of visible) {
      const row = document.createElement('div');
      row.className = 'shortcuts-row';
      row.dataset.bindingId = b.id;
      row.innerHTML = `
        <div style="flex: 1; min-width: 0; padding-right: 12px;">
          <div style="font-size: 11.5px; font-weight: 500; color: var(--text-primary-bright); display: flex; align-items: center; gap: 6px;">
            <span>${escapeHtml(b.title)}</span>
            ${b.isCustom ? `<span style="font-size: 9px; padding: 1px 5px; border-radius: 4px; background: rgba(57, 197, 187, 0.15); color: var(--accent-cyan); font-weight: 600;">Custom</span>` : ''}
          </div>
          <div style="font-size: 10px; color: var(--text-muted); margin-top: 1px;">
            Scope:             <span class="kb-scope-pill">${escapeHtml(b.scope === 'app' ? 'Global App' : b.scope === 'editor' ? 'Editor' : 'Terminal')}</span>
          </div>
        </div>
        <div class="kb-combo-cell" style="margin-right: 12px;">
          ${renderKeycapCombo(b.combo)}
        </div>
        <div style="display: flex; gap: 4px; flex-shrink: 0;">
          <button class="btn btn-secondary btn-sm kb-edit" style="padding: 2px 8px; font-size: 10.5px;">Edit</button>
          ${b.isCustom ? `<button class="btn btn-secondary btn-sm kb-reset" style="padding: 2px 8px; font-size: 10.5px;">Reset</button>` : ''}
        </div>
      `;

      row.querySelector('.kb-edit')?.addEventListener('click', () => openKeybindingsModal(b.id));
      row.querySelector('.kb-reset')?.addEventListener('click', async () => {
        try {
          if (!resetBinding(b.id)) {
            showToast(`Cannot reset "${b.title}"; its default shortcut conflicts with another binding.`, 'error', 4000);
            return;
          }
          await import('../editor/monaco.js').then(m => m.rebindEditorCommands());
          renderKeybindingCards();
          showToast(`Reset "${b.title}" to ${DEFAULT_BINDINGS[b.id].combo || 'disabled'}`, 'success', 2000);
        } catch (error) {
          showToast(`Could not reset "${b.title}": ${error instanceof Error ? error.message : String(error)}`, 'error', 4000);
        }
      });

      body.appendChild(row);
    }

    container.appendChild(card);
  }

  if (totalVisible === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 24px; color: var(--text-muted); font-size: 12px; background: var(--bg-surface); border: 1px dashed var(--border-subtle); border-radius: 8px;">
        No shortcuts match "${escapeHtml(q)}".
      </div>
    `;
  }
}

// ---------------------------------------------------------------------------
// G5 — workspace settings
// ---------------------------------------------------------------------------

async function refreshWorkspaceSettings() {
  try {
    const res = await invoke('read_file', { path: '.orbital/settings.json' });
    let parsed = {};
    try { parsed = JSON.parse(res.content || '{}'); } catch (e) { parsed = {}; }
    state.settings.workspace = parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    state.settings.workspace = {};
  }
  const mon = await import('../editor/monaco.js');
  mon.applyEditorSettings();
  updateWorkspaceBadge();
}

function updateWorkspaceBadge() {
  const badgeEl = document.getElementById('workspace-overrides-badge');
  if (!badgeEl) return;
  const wsEd = state.settings.workspace?.editor || {};
  const keys = ['tabSize', 'wordWrap', 'wordWrapColumn', 'detectIndent'].filter(k => wsEd[k] !== undefined);
  if (keys.length > 0) {
    badgeEl.style.display = '';
    badgeEl.textContent = `Workspace overrides active: ${keys.join(', ')} (from .orbital/settings.json)`;
  } else {
    badgeEl.style.display = 'none';
  }
}

async function openWorkspaceSettingsFile() {
  try {
    let fileData;
    try {
      fileData = await invoke('read_file', { path: '.orbital/settings.json' });
    } catch (e) {
      // Create with a template on first open
      const template = JSON.stringify({
        $schema: 'Workspace overrides. Values here win over global settings for this workspace.',
        editor: { tabSize: 2, wordWrap: 'on', detectIndent: true },
      }, null, 2);
      await invoke('save_file', { path: '.orbital/settings.json', content: template, description: 'Workspace settings created' });
      fileData = await invoke('read_file', { path: '.orbital/settings.json' });
    }
    const mon = await import('../editor/monaco.js');
    mon.openFileInTab(fileData);
    showToast('Editing .orbital/settings.json — reload applies overrides', 'info', 3200);
  } catch (e) {
    showToast(`Could not open workspace settings: ${e}`, 'error', 3500);
  }
}

function setupWorkspaceSettingsSection() {
  const appearancePane = document.getElementById('spane-appearance');
  if (!appearancePane || document.getElementById('workspace-overrides-badge')) return;

  const block = document.createElement('div');
  block.style.cssText = 'margin-top: 18px; border-top: 1px solid var(--border-subtle); padding-top: 12px;';
  block.innerHTML = `
    <div style="font-size: 13px; font-weight: 600; margin-bottom: 6px;">Workspace Settings</div>
    <div id="workspace-overrides-badge" class="settings-section-desc" style="display: none; color: var(--accent-cyan);"></div>
    <div class="settings-section-desc">
      Settings in <code>.orbital/settings.json</code> (workspace root) override globals for tab size, word wrap, and indent detection — per project.
    </div>
    <button class="btn btn-secondary btn-sm" id="btn-open-workspace-settings" style="margin-top: 8px;">Open workspace settings.json</button>
  `;
  appearancePane.appendChild(block);
  block.querySelector('#btn-open-workspace-settings').addEventListener('click', openWorkspaceSettingsFile);
}

// ---------------------------------------------------------------------------
// E4 — terminal appearance settings pane
// ---------------------------------------------------------------------------

function setupTerminalSettingsUI() {
  const pane = document.getElementById('spane-terminal');
  if (!pane || document.getElementById('cfg-term-font-family')) return;

  const block = document.createElement('div');
  block.style.cssText = 'margin-top: 14px; display: flex; flex-direction: column; gap: 12px;';
  block.innerHTML = `
    <div style="font-size: 13px; font-weight: 600;">Terminal Appearance</div>
    <div class="form-group" style="margin-bottom: 0;">
      <label class="form-label">Font Family</label>
      <input type="text" class="input-text" id="cfg-term-font-family" />
    </div>
    <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px;">
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Font Size (px)</label>
        <input type="number" class="input-text" id="cfg-term-font-size" min="9" max="22" />
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Line Height</label>
        <input type="number" class="input-text" id="cfg-term-line-height" min="1.1" max="2.2" step="0.05" />
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Scrollback (lines)</label>
        <input type="number" class="input-text" id="cfg-term-scrollback" min="100" max="10000" step="100" />
      </div>
    </div>
    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
      <div class="form-group" style="margin-bottom: 0;">
        <label class="form-label">Cursor Style</label>
        <select class="select-input" id="cfg-term-cursor-style">
          <option value="block">Block</option>
          <option value="underline">Underline</option>
          <option value="bar">Bar</option>
        </select>
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Cursor Blink</span>
          <span class="settings-setting-caption">Pulse the text cursor.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-term-cursor-blink"><span class="settings-toggle-slider"></span></label></div>
      </div>
    </div>
  `;
  pane.appendChild(block);

  const loadIntoUI = () => {
    const t = state.settings.terminal || {};
    const set = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null) el.value = v; };
    set('cfg-term-font-family', t.fontFamily);
    set('cfg-term-font-size', t.fontSize);
    set('cfg-term-line-height', t.lineHeight);
    set('cfg-term-scrollback', t.scrollback);
    set('cfg-term-cursor-style', t.cursorStyle);
    const blink = document.getElementById('cfg-term-cursor-blink');
    if (blink) blink.checked = t.cursorBlink !== false;
  };
  loadIntoUI();

  const apply = () => {
    const t = state.settings.terminal || (state.settings.terminal = {});
    const val = (id) => document.getElementById(id)?.value;
    const num = (id, fb) => { const v = parseFloat(val(id)); return Number.isFinite(v) ? v : fb; };
    t.fontFamily = val('cfg-term-font-family') || t.fontFamily;
    t.fontSize = num('cfg-term-font-size', 13);
    t.lineHeight = num('cfg-term-line-height', 1.5);
    t.scrollback = num('cfg-term-scrollback', 1000);
    t.cursorStyle = val('cfg-term-cursor-style') || 'block';
    t.cursorBlink = document.getElementById('cfg-term-cursor-blink')?.checked !== false;
    import('./terminal.js').then(m => { if (m.applyTerminalAppearance) m.applyTerminalAppearance(); });
    import('../state/store.js').then(s => s.persistState());
    markSettingsModified();
  };
  block.querySelectorAll('input, select').forEach(el => el.addEventListener('change', apply));

  // Wire the default shell dropdown from the existing stub
  const shellSel = document.getElementById('cfg-shell-type');
  if (shellSel && !shellSel.dataset.wired) {
    shellSel.dataset.wired = '1';
    const map = { cmd: 'cmd', powershell: 'powershell', bash: 'gitbash' };
    const rev = { cmd: 'cmd', powershell: 'powershell', gitbash: 'bash', wsl: 'bash', sh: 'bash' };
    shellSel.value = map[state.terminal?.defaultShell] || 'cmd';
    shellSel.addEventListener('change', async () => {
      state.terminal = state.terminal || {};
      state.terminal.defaultShell = map[shellSel.value] || 'cmd';
      const term = await import('./terminal.js');
      if (term.persistTerminalSettings) term.persistTerminalSettings();
    });
  }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function setupSettingsOverhaul() {
  setupSettingsSearch();
  enhanceImportExport();
  setupWorkspaceSettingsSection();
  refreshWorkspaceSettings();
  // The shortcuts pane becomes an editable keybinding table (G4)
  buildEditableShortcutsTable();
}

// ==========================================================================
// I5 — Smart Routing settings  |  I9 — Debug mode toggle
// ==========================================================================

function setupAgentEngineSettings() {
  // Models pane: smart routing block
  const modelsPane = document.getElementById('spane-models');
  if (modelsPane && !document.getElementById('cfg-routing-enabled')) {
    const block = document.createElement('div');
    block.style.cssText = 'background: var(--bg-surface); padding: 12px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); margin-top: 12px;';
    block.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
        <strong>Smart Routing (multi-model)</strong>
      </div>
      <div class="settings-section-desc" style="margin-bottom: 8px;">
        Route tasks to specialist local models: code writing, explanation/reasoning, and quick lookups each use their own model (Ollama only). Classification is keyword-based on your message.
      </div>
      <div class="settings-setting-row">
        <div class="settings-setting-info">
          <span class="settings-setting-label">Enable Smart Routing</span>
          <span class="settings-setting-caption">Off = every task uses the active model.</span>
        </div>
        <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-routing-enabled"><span class="settings-toggle-slider"></span></label></div>
      </div>
      <div style="display: grid; grid-template-columns: 1fr; gap: 8px; margin-top: 8px;">
        <div class="form-group" style="margin-bottom: 0;">
          <label class="form-label">Code-writing model</label>
          <select class="select-input" id="cfg-routing-code"></select>
        </div>
        <div class="form-group" style="margin-bottom: 0;">
          <label class="form-label">Explanation / reasoning model</label>
          <select class="select-input" id="cfg-routing-explain"></select>
        </div>
        <div class="form-group" style="margin-bottom: 0;">
          <label class="form-label">Quick-lookup model (smallest)</label>
          <select class="select-input" id="cfg-routing-fast"></select>
        </div>
      </div>
    `;
    modelsPane.appendChild(block);

    // Multi-Model Speculative Streamline Settings (Dual-Lane Auto-Detection & Composer Sync)
    let specBlock = document.getElementById('cfg-speculative-block');
    if (!specBlock) {
      specBlock = document.createElement('div');
      specBlock.id = 'cfg-speculative-block';
      specBlock.style.cssText = 'background: var(--bg-surface); padding: 12px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); margin-top: 12px;';
      specBlock.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
          <strong style="display: flex; align-items: center; gap: 6px;">
            <span>🚀</span> Multi-Model Speculative Streamline
          </strong>
          <span style="font-size: 11px; padding: 2px 6px; border-radius: 4px; background: rgba(79, 124, 255, 0.14); color: var(--accent-cyan, #4F7CFF); font-weight: 600;">DUAL-LANE ENGINE</span>
        </div>
        <div class="settings-section-desc" style="margin-bottom: 10px;">
          Cooperative dual-model orchestration over shared System RAM: Lane 1 (Architect/Verifier) plans &amp; verifies while Lane 2 (Fast Speculative Executor) applies scoped diffs concurrently with zero file collisions.
        </div>

        <!-- On/Off Switch -->
        <div class="settings-setting-row" style="margin-bottom: 8px;">
          <div class="settings-setting-info">
            <span class="settings-setting-label">Enable Speculative Streamline</span>
            <span class="settings-setting-caption">Syncs directly with the chat composer Auto pill and C:\\OrbitalX\\config.json.</span>
          </div>
          <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-speculative-enabled"><span class="settings-toggle-slider"></span></label></div>
        </div>

        <!-- Auto-Set Option -->
        <div class="settings-setting-row" style="margin-bottom: 10px; background: rgba(255, 255, 255, 0.02); padding: 8px 10px; border-radius: 6px;">
          <div class="settings-setting-info">
            <span class="settings-setting-label">Auto-Detect Optimal Model Pair</span>
            <span class="settings-setting-caption">Detects installed Ollama models + configured cloud models and binds optimal Lane 1 &amp; Lane 2 pairings.</span>
          </div>
          <div style="display: flex; align-items: center; gap: 8px;">
            <label class="settings-toggle-switch"><input type="checkbox" id="cfg-speculative-autoset"><span class="settings-toggle-slider"></span></label>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-speculative-autoset-now" style="font-size: 10px; padding: 3px 8px;">Auto-Detect Now</button>
          </div>
        </div>

        <!-- Dropdowns for Draft (Lane 2) & Verifier (Lane 1) -->
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px;">
          <div class="form-group" style="margin-bottom: 0;">
            <label class="form-label">Lane 2: Fast Speculative / Executor</label>
            <select class="select-input" id="cfg-speculative-draft"></select>
          </div>
          <div class="form-group" style="margin-bottom: 0;">
            <label class="form-label">Lane 1: Primary Architect / Verifier</label>
            <select class="select-input" id="cfg-speculative-verifier"></select>
          </div>
        </div>

        <!-- Dynamic Model Use-Case Info Card -->
        <div id="cfg-speculative-desc" style="
          margin-top: 10px;
          padding: 8px 12px;
          border-radius: 6px;
          background: rgba(79, 124, 255, 0.06);
          border: 1px solid rgba(79, 124, 255, 0.22);
          font-size: 11px;
          line-height: 1.4;
          color: var(--text-primary);
        ">
          Detecting installed local &amp; cloud models...
        </div>
      `;
      modelsPane.appendChild(specBlock);
    }

    const specEn = specBlock.querySelector('#cfg-speculative-enabled');
    const specAuto = specBlock.querySelector('#cfg-speculative-autoset');
    const btnAutoNow = specBlock.querySelector('#btn-speculative-autoset-now');
    const selDraft = specBlock.querySelector('#cfg-speculative-draft');
    const selVerifier = specBlock.querySelector('#cfg-speculative-verifier');
    const descCard = specBlock.querySelector('#cfg-speculative-desc');

    function updateModelDescription(draftName, verifierName) {
      if (!draftName && !verifierName) {
        descCard.textContent = 'No local or cloud models detected yet. Start Ollama or configure a cloud API key, then click Auto-Detect Now.';
        return;
      }
      const lower = (draftName || '').toLowerCase();
      let speedNote = `Paired Lane 2 (${draftName || 'auto'})`;
      if (lower.includes('0.5b') || lower.includes('0.6b') || lower.includes('1.5b') || lower.includes('1.7b') || lower.includes('1b') || lower.includes('haiku') || lower.includes('flash') || lower.includes('mini')) {
        speedNote = `<strong style="color: #4F7CFF;">⚡ Ultra-Fast Lane 2:</strong> ${draftName} executes surgical edits &amp; ghost-text (&lt;1.5 GB VRAM)`;
      } else if (lower.includes('3b') || lower.includes('2b') || lower.includes('4b')) {
        speedNote = `<strong style="color: #4F7CFF;">🚀 Fast Executor Lane 2:</strong> ${draftName} applies multi-file patches rapidly (~2.0 GB VRAM)`;
      } else {
        speedNote = `<strong style="color: var(--text-primary);">⚡ Executor Lane 2:</strong> ${draftName || 'auto'}`;
      }
      descCard.innerHTML = `${speedNote} · <strong style="color: #a78bfa;">🧠 Architect/Verifier Lane 1:</strong> ${verifierName || state.ai?.model || 'auto'} (shared 1–4 GB RAM pool).`;
    }

    const syncAndPersistSpeculative = async () => {
      try {
        const { syncSpeculativeConfig } = await import('./model-picker.js');
        syncSpeculativeConfig({
          enabled: specEn.checked,
          autoSet: specAuto.checked,
          draftModel: selDraft.value,
          verifierModel: selVerifier.value,
        });
      } catch (_) {}
      persistState();
      updateModelDescription(selDraft.value, selVerifier.value);
    };

    const hydrateSpeculativeDropdowns = async (forceAutoPair = false) => {
      try {
        const { detectSpeculativeModelPair } = await import('./model-picker.js');
        const pair = await detectSpeculativeModelPair();
        const models = pair.allModels;
        if (models.length === 0) {
          selDraft.innerHTML = '<option value="">(No models detected — start Ollama or add API key)</option>';
          selVerifier.innerHTML = '<option value="">(No models detected — start Ollama or add API key)</option>';
          updateModelDescription('', '');
          return;
        }
        const localTag = (m) => pair.ollamaModels.includes(m) ? `${m} (Ollama)` : `${m} (Cloud)`;
        const opts = models.map(m => `<option value="${m}">${localTag(m)}</option>`).join('');
        selDraft.innerHTML = opts;
        selVerifier.innerHTML = opts;

        const spec = state.ai.speculative || {};
        specEn.checked = !!spec.enabled;
        specAuto.checked = spec.autoSet !== false;

        const chooseVerifier = (forceAutoPair || !spec.verifierModel || !models.includes(spec.verifierModel))
          ? pair.recommendedVerifier
          : spec.verifierModel;
        const chooseDraft = (forceAutoPair || !spec.draftModel || !models.includes(spec.draftModel))
          ? pair.recommendedDraft
          : spec.draftModel;

        if (chooseVerifier && models.includes(chooseVerifier)) selVerifier.value = chooseVerifier;
        if (chooseDraft && models.includes(chooseDraft)) selDraft.value = chooseDraft;
        updateModelDescription(selDraft.value, selVerifier.value);

        if (forceAutoPair || !spec.draftModel || !spec.verifierModel) {
          await syncAndPersistSpeculative();
        }
      } catch (_) {
        selDraft.innerHTML = selVerifier.innerHTML = '<option value="">(Detection failed)</option>';
      }
    };

    if (!specBlock.dataset.listenersBound) {
      specBlock.dataset.listenersBound = 'true';
      specEn.addEventListener('change', async () => {
        if (specEn.checked && specAuto.checked) {
          await hydrateSpeculativeDropdowns(true);
        }
        await syncAndPersistSpeculative();
      });
      specAuto.addEventListener('change', async () => {
        if (specAuto.checked) {
          await hydrateSpeculativeDropdowns(true);
        }
        await syncAndPersistSpeculative();
      });
      btnAutoNow.addEventListener('click', () => hydrateSpeculativeDropdowns(true));
      selDraft.addEventListener('change', syncAndPersistSpeculative);
      selVerifier.addEventListener('change', () => {
        if (selVerifier.value && selVerifier.value !== state.ai?.model) {
          localStorage.setItem('orbital_verifier_explicit', 'true');
        } else {
          localStorage.removeItem('orbital_verifier_explicit');
        }
        syncAndPersistSpeculative();
      });
      window.addEventListener('orbital:speculative-updated', () => {
        const spec = state.ai.speculative || {};
        if (specEn) specEn.checked = !!spec.enabled;
        if (specAuto) specAuto.checked = spec.autoSet !== false;
        if (spec.draftModel && [...selDraft.options].some(o => o.value === spec.draftModel)) {
          selDraft.value = spec.draftModel;
        }
        if (spec.verifierModel && [...selVerifier.options].some(o => o.value === spec.verifierModel)) {
          selVerifier.value = spec.verifierModel;
        }
        updateModelDescription(selDraft.value, selVerifier.value);
      });
      window.addEventListener('orbital:settings-models-refresh', () => {
        hydrateSpeculativeDropdowns(Boolean(state.ai?.speculative?.autoSet !== false && (!state.ai?.speculative?.draftModel || !state.ai?.speculative?.verifierModel)));
      });
    }

    // Refresh detection immediately every time Settings -> Models opens
    hydrateSpeculativeDropdowns(Boolean(state.ai?.speculative?.autoSet !== false && (!state.ai?.speculative?.draftModel || !state.ai?.speculative?.verifierModel)));

    const selEn = block.querySelector('#cfg-routing-enabled');
    const selCode = block.querySelector('#cfg-routing-code');
    const selExplain = block.querySelector('#cfg-routing-explain');
    const selFast = block.querySelector('#cfg-routing-fast');

    invoke('get_ollama_models', { endpoint: state.ai.endpoint }).then(rawModels => {
      let list = rawModels;
      if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch (_) { list = []; }
      }
      const rawList = Array.isArray(list?.models) ? list.models : (Array.isArray(list) ? list : []);
      list = rawList.map(m => (typeof m === 'string' ? m : (m?.name || m?.model || ''))).filter(Boolean);
      if (list.length > 0) state.ai._installedOllamaModels = [...list];
      const opts = list.map(m => `<option value="${m}">${m}</option>`).join('');
      selCode.innerHTML = opts; selExplain.innerHTML = opts; selFast.innerHTML = opts;
      const r = state.ai.smartRouting || {};
      const validOrFallback = (candidate) => (candidate && list.includes(candidate)) ? candidate : (list.includes(state.ai.model) ? state.ai.model : (list[0] || ''));
      const cleanCode = validOrFallback(r.codeModel);
      const cleanExplain = validOrFallback(r.explainModel);
      const cleanFast = validOrFallback(r.fastModel);
      if (cleanCode) selCode.value = cleanCode;
      if (cleanExplain) selExplain.value = cleanExplain;
      if (cleanFast) selFast.value = cleanFast;
      if (r.codeModel !== cleanCode || r.explainModel !== cleanExplain || r.fastModel !== cleanFast) {
        state.ai.smartRouting = { ...r, codeModel: cleanCode, explainModel: cleanExplain, fastModel: cleanFast };
        persistState();
      }
    }).catch(() => {
      selCode.innerHTML = selExplain.innerHTML = selFast.innerHTML =
        '<option value="">(Ollama not reachable — start it to configure routing)</option>';
    });

    selEn.checked = !!(state.ai.smartRouting?.enabled);
    const save = () => {
      state.ai.smartRouting = {
        enabled: selEn.checked,
        codeModel: selCode.value,
        explainModel: selExplain.value,
        fastModel: selFast.value,
      };
      persistState();
    };
    [selEn, selCode, selExplain, selFast].forEach(el => el.addEventListener('change', save));
  }

  // Agent pane: debug mode toggle
  const agentPane = document.getElementById('spane-agent');
  if (agentPane && !document.getElementById('cfg-agent-debug')) {
    const row = document.createElement('div');
    row.className = 'settings-setting-row';
    row.style.marginTop = '14px;';
    row.innerHTML = `
      <div class="settings-setting-info">
        <span class="settings-setting-label">Agent Debug Mode</span>
        <span class="settings-setting-caption">Show verbose per-turn output: messages sent, raw responses, parsed tool calls, and context sizes.</span>
      </div>
      <div><label class="settings-toggle-switch"><input type="checkbox" id="cfg-agent-debug"><span class="settings-toggle-slider"></span></label></div>
    `;
    agentPane.appendChild(row);
    const dbg = row.querySelector('#cfg-agent-debug');
    dbg.checked = !!state.ai.debugMode;
    dbg.addEventListener('change', () => {
      state.ai.debugMode = dbg.checked;
      persistState();
    });
  }
}

// ==========================================================================
// Developer Options — F12 DevTools toggle, debug mode, developer tools
// ==========================================================================

function setupDeveloperOptions() {
  const devPane = document.getElementById('spane-developer');
  if (!devPane) return;

  // Load current state into UI
  loadDevOptionsIntoUI();

  // Wire developer options using Tauri APIs, telemetry, and developer-menu
  Promise.all([
    import('./developer-menu.js'),
    import('../state/store.js'),
    import('./telemetry-hud.js'),
    import('../services/notifications.js'),
    import('../services/dialogs.js'),
    import('./agent.js'),
  ]).then(([devMenu, store, telemetry, notifyModule, dialogModule, agentModule]) => {
    const { setDeveloperMode } = devMenu;
    const { state: appState, persistState } = store;
    const { pollTelemetry } = telemetry;
    const { showToast } = notifyModule;
    const { showConfirmDialog } = dialogModule;

    // 1. Developer Mode Master Toggle
    const devModeToggle = document.getElementById('cfg-dev-mode-toggle');
    if (devModeToggle) {
      devModeToggle.checked = !!appState.developerMode;
      devModeToggle.addEventListener('change', (e) => {
        setDeveloperMode(e.target.checked);
        persistState();
        const pill = document.getElementById('dev-mode-status-pill');
        if (pill) {
          pill.textContent = e.target.checked ? 'ACTIVE' : 'DISABLED';
          pill.className = `dev-status-pill ${e.target.checked ? 'active' : 'disabled'}`;
        }
        showToast(e.target.checked ? '✓ Developer Mode enabled (F12 active)' : 'Developer Mode disabled', 'info', 2000);
      });
    }

    // 2. Open DevTools (F12)
    document.getElementById('btn-dev-open-devtools')?.addEventListener('click', async () => {
      closeSettings();
      try {
        await invoke('open_dev_tools');
        showToast('Developer Tools opened (F12)', 'success', 2000);
      } catch (e) {
        showToast('Dev tools opened in browser/webview', 'info', 2000);
      }
    });

    // 3. Debug Console
    document.getElementById('btn-dev-show-console')?.addEventListener('click', () => {
      closeSettings();
      devMenu.showDebugConsole();
      showToast('Debug console opened', 'info', 2000);
    });

    // 4. Reload Window
    document.getElementById('btn-dev-reload')?.addEventListener('click', async () => {
      try {
        await invoke('reload');
      } catch (e) {
        location.reload();
      }
    });

    // 4b. Hybrid Portable Environment Inspector & Knowledge Sync
    const updatePortableStatusUI = async () => {
      try {
        const status = await invoke('get_portable_status');
        const badge = document.getElementById('dev-portable-status-badge');
        const pathElem = document.getElementById('dev-portable-root-path');
        const lockElem = document.getElementById('dev-portable-lock-status');
        const countElem = document.getElementById('dev-portable-sync-count');

        if (badge) {
          badge.textContent = status.is_portable ? 'PORTABLE (USB)' : 'HOST INSTALLED';
          badge.style.color = status.is_portable ? 'var(--accent-green)' : 'var(--accent-cyan)';
          badge.style.borderColor = status.is_portable ? 'rgba(48, 209, 88, 0.4)' : 'rgba(57, 197, 187, 0.4)';
        }
        if (pathElem) pathElem.textContent = status.portable_root || 'None (Running from standard host storage)';
        if (lockElem) lockElem.textContent = status.lock_acquired ? 'Guarded (Lock Active)' : (status.is_portable ? 'No Lock' : 'N/A (Host Mode)');
        if (countElem) countElem.textContent = `${status.synced_projects_count || 0} project memory backup(s)`;
      } catch (err) {
        console.warn('Failed to retrieve portable status:', err);
      }
    };

    updatePortableStatusUI();
    document.getElementById('btn-dev-refresh-portable')?.addEventListener('click', () => {
      updatePortableStatusUI();
      showToast('✓ Portable environment status refreshed', 'info', 1800);
    });

    document.getElementById('btn-dev-sync-to-portable')?.addEventListener('click', async () => {
      const activeWs = appState.workspace?.rootPath;
      if (!activeWs) {
        showToast('No active workspace folder opened to sync', 'warning', 2500);
        return;
      }
      try {
        showToast('Syncing workspace .orbital memory to portable store…', 'info', 1500);
        const res = await invoke('sync_project_memory_to_portable', { projectPath: activeWs, portableRoot: null });
        showToast(`✓ Memory synced to portable storage (${res.files_synced} files)`, 'success', 3000);
        updatePortableStatusUI();
      } catch (e) {
        showToast('Sync failed: ' + e, 'error', 3500);
      }
    });

    document.getElementById('btn-dev-sync-from-portable')?.addEventListener('click', async () => {
      const activeWs = appState.workspace?.rootPath;
      if (!activeWs) {
        showToast('No active workspace folder opened to restore', 'warning', 2500);
        return;
      }
      try {
        showToast('Restoring workspace memory from portable store…', 'info', 1500);
        const res = await invoke('sync_project_memory_from_portable', { projectPath: activeWs, portableRoot: null });
        showToast(`✓ Workspace memory restored (${res.files_synced} files)`, 'success', 3000);
        updatePortableStatusUI();
      } catch (e) {
        showToast('Restore failed: ' + e, 'error', 3500);
      }
    });

    // 5. Test Core IPC Ping
    document.getElementById('btn-dev-test-ipc')?.addEventListener('click', async () => {
      const badge = document.getElementById('dev-ipc-latency-badge');
      if (badge) badge.textContent = 'Testing IPC ping…';
      try {
        const t0 = performance.now();
        await invoke('evaluate_tool_policy', { toolName: 'ping', target: 'dev_test', mode: 'dev' });
        const ms = (performance.now() - t0).toFixed(2);
        if (badge) {
          badge.textContent = `IPC Latency: ${ms} ms (Verified)`;
          badge.style.color = 'var(--accent-green)';
          badge.style.borderColor = 'rgba(48, 209, 88, 0.4)';
        }
        showToast(`✓ Core IPC round-trip: ${ms} ms`, 'success', 2500);
      } catch (e) {
        if (badge) badge.textContent = `IPC Error: ${e}`;
        showToast('IPC ping failed: ' + e, 'error', 3500);
      }
    });

    // 7. Kernel Security Policy Simulator
    document.getElementById('btn-dev-sim-policy')?.addEventListener('click', async () => {
      const mode = document.getElementById('dev-sim-mode')?.value || 'dev';
      const tool = document.getElementById('dev-sim-tool')?.value || 'write_file';
      const target = document.getElementById('dev-sim-target')?.value || 'src/main.rs';
      const resultBox = document.getElementById('dev-sim-result');

      try {
        const dec = await invoke('evaluate_tool_policy', {
          toolName: tool,
          target,
          mode,
        });
        if (resultBox) {
          resultBox.style.display = 'block';
          const icon = dec.allowed ? '✓' : '🛑';
          const color = dec.allowed ? 'var(--accent-green)' : '#ef4444';
          resultBox.innerHTML = `
            <div style="color: ${color}; font-weight: 600; margin-bottom: 2px;">
              ${icon} Decision: ${dec.allowed ? 'ALLOWED' : 'BLOCKED'} · Risk: ${dec.risk} · Diff Approval: ${dec.requires_approval ? 'Required' : 'None'}
            </div>
            <div style="color: var(--text-secondary);">${dec.reason || 'Conforms to sandbox security boundary.'}</div>
          `;
        }
      } catch (err) {
        if (resultBox) {
          resultBox.style.display = 'block';
          resultBox.innerHTML = `<span style="color: #ef4444;">Simulation error: ${err}</span>`;
        }
      }
    });

    // 8. Dump State to Console
    document.getElementById('btn-dev-dump-state')?.addEventListener('click', () => {
      console.log('%c[Orbital X State Dump]', 'color: #39c5bb; font-size: 14px; font-weight: bold;', JSON.parse(JSON.stringify(appState)));
      showToast('✓ State object dumped to Developer Console (F12)', 'success', 2500);
    });

    // 9. Copy Diagnostics JSON
    document.getElementById('btn-dev-copy-diag')?.addEventListener('click', async () => {
      let resolvedVersion = '2.3.8';
      try {
        const { resolveCurrentVersion } = await import('./updater.js');
        resolvedVersion = await resolveCurrentVersion();
      } catch (e) {
        // Fallback to latest standard version
      }
      const diag = {
        product: 'Orbital X',
        version: resolvedVersion,
        userAgent: navigator.userAgent,
        agentMode: appState.agentMode,
        theme: appState.theme,
        workspace: appState.workspace?.rootPath || null,
        editorTabs: appState.editor?.tabs?.length || 0,
        activeTab: appState.editor?.activeTabId || null,
        ai: {
          provider: appState.ai?.provider,
          model: appState.ai?.model,
          endpoint: appState.ai?.endpoint,
          speculative: appState.ai?.speculative,
        },
        timestamp: new Date().toISOString(),
      };
      try {
        await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
        showToast('✓ Diagnostic JSON copied to clipboard', 'success', 2500);
      } catch (e) {
        showToast('Could not copy to clipboard: ' + e, 'error', 3000);
      }
    });

    // 10. Reset Execution Memories
    document.getElementById('btn-dev-clear-memories')?.addEventListener('click', () => {
      if (agentModule.activeExecutionMemory) {
        agentModule.activeExecutionMemory.completedActions = [];
        agentModule.activeExecutionMemory.userDecisions = [];
      }
      showToast('✓ Active agent execution memory reset', 'success', 2200);
    });

    // 11. Clear App Storage / Cache
    document.getElementById('btn-dev-clear-storage')?.addEventListener('click', async () => {
      const confirmed = await showConfirmDialog(
        'Clear App Storage & Cache',
        'This will clear local session caches and preferences while preserving your project files. Continue?',
        'Clear Storage',
        true
      );
      if (confirmed) {
        const keysToKeep = ['orbital_active_plan_'];
        Object.keys(localStorage).forEach(k => {
          if (!keysToKeep.some(prefix => k.startsWith(prefix))) {
            localStorage.removeItem(k);
          }
        });
        showToast('✓ App cache & storage cleared', 'success', 2500);
      }
    });

    // 12. Agent Debug Output Toggle
    const agentDebugDev = document.getElementById('cfg-agent-debug-dev');
    if (agentDebugDev) {
      agentDebugDev.checked = !!appState.ai?.debugMode;
      agentDebugDev.addEventListener('change', (e) => {
        appState.ai = appState.ai || {};
        appState.ai.debugMode = e.target.checked;
        persistState();
        showToast(e.target.checked ? 'Agent debug trace enabled' : 'Agent debug trace disabled', 'info', 2000);
      });
    }

    // 13. Advanced Slash Commands Toggle
    const advancedSlashToggle = document.getElementById('cfg-advanced-slash-commands');
    if (advancedSlashToggle) {
      advancedSlashToggle.checked = localStorage.getItem('orbital_advanced_slash_commands') === 'true';
      advancedSlashToggle.addEventListener('change', (e) => {
        localStorage.setItem('orbital_advanced_slash_commands', e.target.checked ? 'true' : 'false');
        showToast(e.target.checked ? '✓ Advanced & Developer slash commands enabled' : 'Advanced slash commands disabled', 'info', 2000);
      });
    }

    // 14. Parallel Multi-Agent Subagents Settings
    const parEnabledEl = document.getElementById('cfg-dev-parallel-agents-enabled');
    const parMaxEl = document.getElementById('cfg-dev-parallel-max');
    const parRoutingEl = document.getElementById('cfg-dev-parallel-routing');
    const parIsolationEl = document.getElementById('cfg-dev-parallel-isolation');
    const applyParallelAgentSettings = (toastMsg = null) => {
      const nextPar = {
        enabled: parEnabledEl ? Boolean(parEnabledEl.checked) : true,
        maxConcurrency: [2, 3, 4].includes(Number(parMaxEl?.value)) ? Number(parMaxEl.value) : 3,
        modelRouting: parRoutingEl?.value === 'primary' ? 'primary' : 'auto',
        contextIsolation: parIsolationEl ? Boolean(parIsolationEl.checked) : true,
      };
      appState.ai = appState.ai || {};
      appState.ai.parallelAgents = nextPar;
      localStorage.setItem('orbital_parallel_agents', JSON.stringify(nextPar));
      import('../agent/state-machine.js').then(m => m.saveGlobalAgentConfig?.({
        parallel_agents_enabled: nextPar.enabled,
        parallel_max_concurrency: nextPar.maxConcurrency,
        parallel_model_routing: nextPar.modelRouting,
        parallel_context_isolation: nextPar.contextIsolation,
      })).catch(() => {});
      if (toastMsg) showToast(toastMsg, 'info', 2200);
    };
    parEnabledEl?.addEventListener('change', () => applyParallelAgentSettings(
      parEnabledEl.checked ? '✓ Parallel Multi-Agent Subagents enabled' : 'Parallel Multi-Agent Subagents disabled'
    ));
    parMaxEl?.addEventListener('change', () => applyParallelAgentSettings(
      `✓ Max concurrent subagents set to ${parMaxEl.value}`
    ));
    parRoutingEl?.addEventListener('change', () => applyParallelAgentSettings(
      parRoutingEl.value === 'primary' ? '✓ Subagents will use Primary Model' : '✓ Subagents set to Auto (Fastest Installed)'
    ));
    parIsolationEl?.addEventListener('change', () => applyParallelAgentSettings(
      parIsolationEl.checked ? '✓ Subagent VRAM context isolation enabled' : 'Subagent VRAM isolation disabled'
    ));
  });
}

function loadDevOptionsIntoUI() {
  const devPane = document.getElementById('spane-developer');
  if (!devPane) return;

  const devModeToggle = document.getElementById('cfg-dev-mode-toggle');
  const devStatusPill = document.getElementById('dev-mode-status-pill');
  if (devModeToggle) {
    devModeToggle.checked = !!state.developerMode;
  }
  if (devStatusPill) {
    devStatusPill.textContent = state.developerMode ? 'ACTIVE' : 'DISABLED';
    devStatusPill.className = `dev-status-pill ${state.developerMode ? 'active' : 'disabled'}`;
  }

  const agentDebugDev = document.getElementById('cfg-agent-debug-dev');
  if (agentDebugDev) {
    agentDebugDev.checked = !!state.ai?.debugMode;
  }

  const advancedSlashToggle = document.getElementById('cfg-advanced-slash-commands');
  if (advancedSlashToggle) {
    advancedSlashToggle.checked = localStorage.getItem('orbital_advanced_slash_commands') === 'true';
  }
  const par = state.ai?.parallelAgents || { enabled: true, maxConcurrency: 3, modelRouting: 'auto', contextIsolation: true };
  const parEnabledEl = document.getElementById('cfg-dev-parallel-agents-enabled');
  const parMaxEl = document.getElementById('cfg-dev-parallel-max');
  const parRoutingEl = document.getElementById('cfg-dev-parallel-routing');
  const parIsolationEl = document.getElementById('cfg-dev-parallel-isolation');
  if (parEnabledEl) parEnabledEl.checked = par.enabled !== false;
  if (parMaxEl) parMaxEl.value = String([2, 3, 4].includes(Number(par.maxConcurrency)) ? Number(par.maxConcurrency) : 3);
  if (parRoutingEl) parRoutingEl.value = par.modelRouting === 'primary' ? 'primary' : 'auto';
  if (parIsolationEl) parIsolationEl.checked = par.contextIsolation !== false;
  refreshRamCacheSettingsUI();
  refreshDailyLogsSettingsUI();
  window.dispatchEvent(new CustomEvent('orbital:settings-models-refresh'));
}

let dailyLogsListenersBound = false;
async function refreshDailyLogsSettingsUI() {
  const todayEl = document.getElementById('dev-logs-today-dir');
  const agenticEl = document.getElementById('dev-logs-agentic-file');
  const auditEl = document.getElementById('dev-logs-audit-file');
  const crashEl = document.getElementById('dev-logs-crash-dir');
  const pillEl = document.getElementById('dev-logs-status-pill');
  const noteEl = document.getElementById('dev-logs-retention-note');
  if (!todayEl) return;

  try {
    const st = await invoke('get_daily_log_status');
    if (st) {
      todayEl.textContent = st.today_dir || st.todayDir || '';
      agenticEl.textContent = st.agentic_log_path || st.agenticLogPath || '';
      auditEl.textContent = st.app_audit_log_path || st.appAuditLogPath || '';
      crashEl.textContent = st.crash_logs_dir || st.crashLogsDir || '';
      const writable = st.writable !== false;
      if (pillEl) {
        pillEl.textContent = writable ? 'ACTIVE' : 'ERROR';
        pillEl.className = `dev-status-pill ${writable ? 'active' : 'disabled'}`;
      }
      if (noteEl) {
        const retDays = st.retention_days ?? st.retentionDays ?? 7;
        const cleaned = st.last_cleanup_removed ?? st.lastCleanupRemoved ?? 0;
        noteEl.textContent = `Daily logs auto-delete after ${retDays} days (${cleaned} expired removed) · Crash logs preserved permanently`;
      }
    }
  } catch (_) {}

  if (!dailyLogsListenersBound) {
    dailyLogsListenersBound = true;
    document.getElementById('btn-open-today-logs')?.addEventListener('click', async () => {
      try {
        await invoke('open_daily_logs_folder');
        invoke('log_app_audit_event', { category: 'DIAGNOSTICS', action: "Opened Today's Logs folder", details: null, flushImmediately: false }).catch(() => {});
      } catch (e) {
        showToast(`Failed to open daily logs folder: ${e}`, 'error');
      }
    });
    document.getElementById('btn-open-crash-logs')?.addEventListener('click', async () => {
      try {
        await invoke('open_crash_logs_folder');
        invoke('log_app_audit_event', { category: 'DIAGNOSTICS', action: 'Opened Crash Logs folder', details: null, flushImmediately: false }).catch(() => {});
      } catch (e) {
        showToast(`Failed to open crash logs folder: ${e}`, 'error');
      }
    });
    document.getElementById('btn-refresh-daily-logs')?.addEventListener('click', () => {
      refreshDailyLogsSettingsUI();
    });
  }
}

let ramCacheListenersBound = false;
async function refreshRamCacheSettingsUI() {
  const perfToggle = document.getElementById('cfg-ram-cache-enabled');
  const perfSelect = document.getElementById('cfg-ram-cache-gb');
  const devToggle = document.getElementById('cfg-dev-ram-cache-enabled');
  const devSelect = document.getElementById('cfg-dev-ram-cache-gb');
  const recBadge = document.getElementById('ram-cache-rec-badge');
  const hwCap = document.getElementById('ram-cache-hw-caption');
  const meterText = document.getElementById('ram-cache-meter-text');
  const devMeterText = document.getElementById('dev-ram-cache-meter-text');
  const meterBar = document.getElementById('ram-cache-meter-bar');
  if (!perfToggle && !devToggle) return;

  const updateMeter = async () => {
    try {
      const [hw, st] = await Promise.all([
        invoke('get_system_ram_info').catch(() => null),
        invoke('get_ram_context_stats').catch(() => null),
      ]);
      if (hw && Number(hw.totalRamGb) >= 20 && recBadge) {
        recBadge.style.display = 'inline-flex';
      }
      if (hw && hwCap) {
        hwCap.textContent = `Detected ${hw.totalRamGb} GB RAM (${hw.availableRamGb} GB free) · Recommended Pool: ${hw.recommendedPoolGb || 1} GB. Spills full snapshots & compacted turns for <2ms recall.`;
      }
      if (st) {
        const enabled = Boolean(st.enabled);
        const gbStr = String(st.allocGb || 1);
        if (perfToggle) perfToggle.checked = enabled;
        if (perfSelect) perfSelect.value = gbStr;
        if (devToggle) devToggle.checked = enabled;
        if (devSelect) devSelect.value = gbStr;
        const usedBytes = Number(st.usedBytes || 0);
        const usedLabel = usedBytes < 1024 * 1024
          ? `${(usedBytes / 1024).toFixed(1)} KB`
          : (usedBytes >= 1024 * 1024 * 1024
            ? `${(usedBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
            : `${Number(st.usedMb || 0).toFixed(1)} MB`);
        const ramTok = Math.round(usedBytes / 3.6);
        const hits = Number(st.recallHits || 0);
        const savedTok = Number(st.tokensSavedFromVram || 0);
        const pct = st.budgetMb > 0 ? Math.min(100, Math.round((st.usedMb / st.budgetMb) * 100)) : 0;
        const txt = enabled
          ? `${usedLabel} / ${Number(st.budgetMb).toLocaleString()} MB • ~${ramTok.toLocaleString()} tok (${st.chunkCount} chunks, ${hits} hits · ${savedTok.toLocaleString()} saved)`
          : `Disabled · 0.0 KB allocated`;
        if (meterText) meterText.textContent = txt;
        if (devMeterText) devMeterText.textContent = txt;
        if (meterBar) meterBar.style.width = `${enabled ? (usedBytes > 0 ? Math.max(2, pct) : 0) : 0}%`;
      }
    } catch (_) {}
  };

  if (!ramCacheListenersBound) {
    ramCacheListenersBound = true;
    const applyRamConfig = async (enabled, allocGb) => {
      if (!state.ai.settings) state.ai.settings = {};
      state.ai.settings.ramCacheEnabled = enabled;
      state.ai.settings.ramCacheGb = allocGb;
      localStorage.setItem('orbital_ram_cache_enabled', String(enabled));
      localStorage.setItem('orbital_ram_cache_gb', String(allocGb));
      try {
        const res = await invoke('configure_ram_context_cache', { enabled, allocGb });
        const flushed = res?.flushReport?.chunksFlushed || 0;
        if (!enabled && flushed > 0) {
          showToast(`✓ Flushed ${flushed} chunk(s) (${res.flushReport.freedMb} MB) to Knowledge Directory & freed RAM to 0 MB`, 'success', 3200);
        } else {
          showToast(enabled ? `✓ RAM Context Cache enabled (${allocGb} GB)` : '✓ RAM Context Cache disabled (0 MB)', 'info', 2200);
        }
      } catch (err) {
        showToast(`RAM config error: ${err}`, 'error', 2800);
      }
      import('../agent/state-machine.js').then(m => m.saveGlobalAgentConfig?.({ ram_cache_enabled: enabled, ram_cache_gb: allocGb })).catch(() => {});
      await updateMeter();
    };

    const handleStash = async () => {
      try {
        const res = await invoke('stash_and_clear_ram_context');
        const n = res?.report?.chunksFlushed || 0;
        showToast(`✓ Stashed ${n} chunk(s) to Knowledge Directory & freed RAM (0 MB)`, 'success', 3000);
      } catch (err) {
        showToast(`Stash failed: ${err}`, 'error', 2800);
      }
      await updateMeter();
    };

    const handleClear = async () => {
      try {
        await invoke('clear_ram_context_cache');
        showToast('✓ RAM context cache purged (0 MB)', 'info', 2200);
      } catch (err) {
        showToast(`Clear RAM failed: ${err}`, 'error', 2800);
      }
      await updateMeter();
    };

    perfToggle?.addEventListener('change', () => applyRamConfig(Boolean(perfToggle.checked), Number(perfSelect?.value || 1)));
    perfSelect?.addEventListener('change', () => applyRamConfig(Boolean(perfToggle?.checked), Number(perfSelect.value || 1)));
    devToggle?.addEventListener('change', () => applyRamConfig(Boolean(devToggle.checked), Number(devSelect?.value || 1)));
    devSelect?.addEventListener('change', () => applyRamConfig(Boolean(devToggle?.checked), Number(devSelect.value || 1)));

    document.getElementById('btn-ram-stash')?.addEventListener('click', handleStash);
    document.getElementById('btn-dev-ram-stash')?.addEventListener('click', handleStash);
    document.getElementById('btn-ram-clear')?.addEventListener('click', handleClear);
    document.getElementById('btn-dev-ram-clear')?.addEventListener('click', handleClear);
    window.addEventListener('orbital:ram-cache-updated', updateMeter);
  }

  await updateMeter();
}
