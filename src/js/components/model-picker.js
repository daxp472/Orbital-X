// ==========================================================================
// Orbital X — Model Picker Dropdown Component (model-picker.js)
// ==========================================================================

import { state, setActiveModel, persistState, isOllamaModelInstalled, subscribe } from '../state/store.js';
import { invoke } from '../services/tauri.js';

let dropdownEl = null;

export function initModelPicker() {
  const triggerBtn = document.getElementById('composer-model-selector');
  if (triggerBtn) {
    triggerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDropdown('composer');
    });
  }

  // Remove any legacy header model pill if present (model selector lives in the composer)
  document.getElementById('header-model-pill')?.remove();
  setupComposerSpeculativeToggle();

  document.addEventListener('click', (e) => {
    const headerPill = document.getElementById('header-model-pill');
    if (dropdownEl && !dropdownEl.contains(e.target) && e.target !== triggerBtn && !headerPill?.contains(e.target)) {
      closeDropdown();
    }
  });

  // Subscribe to store notifications for reactive model updates
  subscribe((property, payload) => {
    if (property === 'modelChanged' || property === 'model') {
      updateHeaderModelDisplay(payload?.model || state.ai.model);
    }
  });
}


function updateComposerSpeculativePill() {
  const pill = document.getElementById('composer-speculative-toggle');
  const label = document.getElementById('composer-speculative-label');
  if (!pill) return;
  const isEnabled = !!state.ai.speculative?.enabled;
  if (isEnabled) {
    pill.classList.add('active');
    const draft = state.ai.speculative?.draftModel;
    const verifier = state.ai.speculative?.verifierModel;
    if (label) {
      label.textContent = draft ? `Auto: ${draft}` : 'Auto: Dual';
    }
    pill.title = `Dual-Model Speculative Streamline ACTIVE\nLane 1 (Architect/Verifier): ${verifier || state.ai.model || 'auto'}\nLane 2 (Fast Executor/Draft): ${draft || 'auto'}\nClick to turn OFF.`;
  } else {
    pill.classList.remove('active');
    if (label) label.textContent = 'Auto: Off';
    pill.title = 'Auto Speculative Dual-Model Mode is OFF. Click to turn ON.';
  }
}

export async function detectInstalledAndCloudModels() {
  let ollamaModels = [];
  try {
    let raw = await invoke('get_ollama_models', { endpoint: state.ai.endpoint });
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (_) { raw = []; }
    }
    const rawList = Array.isArray(raw?.models) ? raw.models : (Array.isArray(raw) ? raw : []);
    ollamaModels = rawList.map(m => (typeof m === 'string' ? m : (m?.name || m?.model || ''))).filter(Boolean);
    if (ollamaModels.length > 0) {
      state.ai._installedOllamaModels = [...ollamaModels];
    }
  } catch (_) {}

  const cloudModels = [];
  const keys = state.ai?.keys || {};
  const defaults = state.ai?.defaultModels || {};
  if (keys.anthropic && String(keys.anthropic).trim()) {
    [defaults.anthropic, 'claude-3-7-sonnet-20250219', 'claude-3-5-sonnet-20241022', 'claude-3-5-haiku-20241022']
      .filter(Boolean).forEach(m => { if (!cloudModels.includes(m)) cloudModels.push(m); });
  }
  if ((keys.openai && String(keys.openai).trim()) || (state.ai?.openaiBaseUrl && String(state.ai.openaiBaseUrl).trim())) {
    [defaults.openai, 'gpt-4o', 'gpt-4o-mini']
      .filter(Boolean).forEach(m => { if (!cloudModels.includes(m)) cloudModels.push(m); });
  }
  if (keys.gemini && String(keys.gemini).trim()) {
    [defaults.gemini, 'gemini-2.0-flash', 'gemini-2.5-pro']
      .filter(Boolean).forEach(m => { if (!cloudModels.includes(m)) cloudModels.push(m); });
  }

  const allModels = [...new Set([...ollamaModels, ...cloudModels])];
  return { ollamaModels, cloudModels, allModels };
}

export async function detectSpeculativeModelPair() {
  const { ollamaModels, cloudModels, allModels } = await detectInstalledAndCloudModels();
  let recommendedDraft = '';
  if (ollamaModels.length > 0) {
    try {
      recommendedDraft = await invoke('auto_detect_draft_model', { availableModels: ollamaModels }) || '';
    } catch (_) {}
  }
  if (!recommendedDraft) {
    const fastPriority = allModels.find(m => /\b(0\.5b|0\.6b|1\.5b|1\.7b|1b|2b|3b|haiku|mini|flash)\b/i.test(m));
    recommendedDraft = fastPriority || ollamaModels[ollamaModels.length - 1] || allModels[0] || '';
  }

  const reasoningScore = (m) => {
    const l = m.toLowerCase();
    if (state.ai?.model && l === state.ai.model.toLowerCase()) return 100;
    if (l.includes('claude-3-7') || (l.includes('gpt-4o') && !l.includes('mini')) || l.includes('2.5-pro')) return 95;
    if (l.includes('qwen3') && !/\b(0\.6b|1\.7b)\b/.test(l)) return 90;
    if (l.includes('32b') || l.includes('14b')) return 85;
    if (l.includes('7b') || l.includes('8b') || l.includes('coder')) return 75;
    if (l.includes('deepseek') || l.includes('llama')) return 65;
    return 40;
  };
  const rankedVerifiers = [...allModels].sort((a, b) => reasoningScore(b) - reasoningScore(a));
  const recommendedVerifier =
    (state.ai?.model && allModels.includes(state.ai.model) && state.ai.model !== recommendedDraft ? state.ai.model : '') ||
    rankedVerifiers.find(m => m !== recommendedDraft) ||
    state.ai?.model ||
    rankedVerifiers[0] ||
    '';

  return { ollamaModels, cloudModels, allModels, recommendedDraft, recommendedVerifier };
}

export function syncSpeculativeConfig(next = {}, { persistRemote = true } = {}) {
  const prev = state.ai.speculative || { enabled: false, autoSet: true, draftModel: '', verifierModel: '' };
  state.ai.speculative = {
    enabled: next.enabled !== undefined ? Boolean(next.enabled) : Boolean(prev.enabled),
    autoSet: next.autoSet !== undefined ? Boolean(next.autoSet) : (prev.autoSet !== false),
    draftModel: next.draftModel !== undefined ? String(next.draftModel) : String(prev.draftModel || ''),
    verifierModel: next.verifierModel !== undefined ? String(next.verifierModel) : String(prev.verifierModel || ''),
  };
  try {
    localStorage.setItem('orbital_speculative_streaming', JSON.stringify(state.ai.speculative));
  } catch (_) {}
  updateComposerSpeculativePill();
  const cfgEn = document.getElementById('cfg-speculative-enabled');
  if (cfgEn) cfgEn.checked = state.ai.speculative.enabled;
  const mpToggle = document.getElementById('mp-speculative-toggle');
  if (mpToggle) mpToggle.checked = state.ai.speculative.enabled;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('orbital:speculative-updated', { detail: { ...state.ai.speculative } }));
  }
  if (persistRemote) {
    import('../agent/state-machine.js').then(m => m.saveGlobalAgentConfig?.({
      speculative: {
        enabled: state.ai.speculative.enabled,
        auto_set: state.ai.speculative.autoSet,
        draft_model: state.ai.speculative.draftModel,
        verifier_model: state.ai.speculative.verifierModel,
      },
    })).catch(() => {});
  }
  return state.ai.speculative;
}

function setupComposerSpeculativeToggle() {
  const pill = document.getElementById('composer-speculative-toggle');
  if (!pill) return;

  pill.addEventListener('click', async (e) => {
    e.stopPropagation();
    const cur = state.ai.speculative || { enabled: false, autoSet: true, draftModel: '', verifierModel: '' };
    const nextEnabled = !cur.enabled;
    let draftModel = cur.draftModel || '';
    let verifierModel = cur.verifierModel || '';

    if (nextEnabled && (!draftModel || !verifierModel || cur.autoSet !== false)) {
      try {
        const pair = await detectSpeculativeModelPair();
        if (!draftModel || cur.autoSet !== false) draftModel = pair.recommendedDraft || draftModel;
        if (!verifierModel || cur.autoSet !== false) verifierModel = pair.recommendedVerifier || verifierModel;
      } catch (err) {
        console.warn('Auto detect failed:', err);
      }
    }

    syncSpeculativeConfig({ enabled: nextEnabled, autoSet: cur.autoSet !== false, draftModel, verifierModel });
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('orbital:speculative-updated', () => updateComposerSpeculativePill());
  }
  updateComposerSpeculativePill();
}

function setupHeaderModelPill() {
  const modePill = document.getElementById('header-mode-pill');
  if (!modePill || document.getElementById('header-model-pill')) return;

  const pill = document.createElement('div');
  pill.className = 'model-pill';
  pill.id = 'header-model-pill';
  pill.title = 'Active Model — Click to switch model';
  pill.innerHTML = `
    <span class="model-pill-icon">✨</span>
    <span id="header-model-text">${state.ai.model || 'Select Model'}</span>
  `;

  // Insert right next to mode pill
  modePill.insertAdjacentElement('afterend', pill);

  pill.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleDropdown('header');
  });
}

function updateHeaderModelDisplay(modelName) {
  const textEl = document.getElementById('header-model-text');
  if (textEl) {
    textEl.textContent = modelName || state.ai.model || 'Select Model';
  }
}

export async function toggleDropdown(source = 'composer') {
  if (dropdownEl && dropdownEl.style.display !== 'none') {
    closeDropdown();
  } else {
    await openDropdown(source);
  }
}

export function closeDropdown() {
  if (dropdownEl) {
    dropdownEl.style.display = 'none';
  }
}

export async function openDropdown(source = 'composer') {
  if (!dropdownEl) {
    createDropdownDOM();
  }

  if (source === 'header') {
    dropdownEl.style.top = '40px';
    dropdownEl.style.bottom = 'auto';
    dropdownEl.style.right = '12px';
  } else {
    dropdownEl.style.top = 'auto';
    dropdownEl.style.bottom = '75px';
    dropdownEl.style.right = '12px';
  }

  // Fetch local Ollama models dynamically if available
  renderModelList();

  dropdownEl.style.display = 'flex';
}

function createDropdownDOM() {
  dropdownEl = document.createElement('div');
  dropdownEl.id = 'model-picker-dropdown';
  dropdownEl.style.cssText = `
    position: absolute;
    bottom: 75px;
    right: 12px;
    width: 320px;
    max-height: 420px;
    background-color: var(--bg-card);
    border: 1px solid var(--border-color);
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0,0,0,0.5);
    z-index: 1000;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    animation: fadeIn 0.15s ease;
  `;

  document.body.appendChild(dropdownEl);
}

async function renderModelList() {
  if (!dropdownEl) return;

  dropdownEl.innerHTML = `
    <div style="padding: 10px 14px; border-bottom: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: space-between; font-weight: 600; font-size: 12px;">
      <span>Select AI Model & Provider</span>
      <button class="icon-btn" id="btn-close-model-picker" style="font-size: 14px;">✕</button>
    </div>

    <!-- Provider Tabs -->
    <div style="display: flex; background: var(--bg-surface); padding: 4px; gap: 4px; border-bottom: 1px solid var(--border-subtle);">
      <button class="btn btn-sm ${state.ai.provider === 'ollama' ? 'btn-primary' : 'btn-secondary'}" data-p="ollama" style="flex: 1; font-size: 11px;">Ollama</button>
      <button class="btn btn-sm ${state.ai.provider === 'anthropic' ? 'btn-primary' : 'btn-secondary'}" data-p="anthropic" style="flex: 1; font-size: 11px;">Claude</button>
      <button class="btn btn-sm ${state.ai.provider === 'openai' ? 'btn-primary' : 'btn-secondary'}" data-p="openai" style="flex: 1; font-size: 11px;">OpenAI</button>
      <button class="btn btn-sm ${state.ai.provider === 'gemini' ? 'btn-primary' : 'btn-secondary'}" data-p="gemini" style="flex: 1; font-size: 11px;">Gemini</button>
    </div>

    <!-- Models Container -->
    <div id="mp-models-list" style="padding: 10px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 6px;">
      <div style="text-align: center; color: var(--text-muted); font-size: 11px; padding: 10px;">
        <span class="spinner"></span> Querying models...
      </div>
    </div>
  `;

  dropdownEl.querySelector('#btn-close-model-picker')?.addEventListener('click', closeDropdown);

  dropdownEl.querySelectorAll('[data-p]').forEach(tabBtn => {
    tabBtn.addEventListener('click', () => {
      const p = tabBtn.dataset.p;
      dropdownEl.querySelectorAll('[data-p]').forEach(b => {
        b.className = b.dataset.p === p ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-secondary';
      });
      loadProviderModels(p);
    });
  });

  loadProviderModels(state.ai.provider);
}

async function loadProviderModels(provider) {
  const container = dropdownEl.querySelector('#mp-models-list');
  if (!container) return;

  if (provider === 'ollama') {
    container.innerHTML = `
      <div style="background: rgba(57, 197, 187, 0.1); border: 1px solid rgba(57, 197, 187, 0.25); border-radius: 6px; padding: 6px 8px; margin-bottom: 8px;">
        <div style="font-size: 10px; font-weight: 700; color: var(--accent-cyan); display: flex; align-items: center; gap: 4px;">
          <span>⚡</span> HARDWARE BASELINE: 16 GB RAM REQUIRED
        </div>
        <div style="font-size: 10px; color: var(--text-secondary); margin-top: 2px;">
          7B models require 6GB VRAM; 14B models require 12GB VRAM. Ensure adequate memory to prevent CPU bottleneck.
        </div>
      </div>

      
      <!-- Speculative / Auto Mode Quick Toggle Card -->
      <div style="background: rgba(0, 229, 255, 0.06); border: 1px solid rgba(0, 229, 255, 0.2); border-radius: 6px; padding: 8px 10px; margin-bottom: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div style="font-size: 11px; font-weight: 600; color: var(--accent-cyan); display: flex; align-items: center; gap: 4px;">
            <span>⚡</span> Auto / Dual Speculative Mode
          </div>
          <label class="settings-toggle-switch" style="transform: scale(0.85); margin: 0;">
            <input type="checkbox" id="mp-speculative-toggle" ${state.ai.speculative?.enabled ? 'checked' : ''}>
            <span class="settings-toggle-slider"></span>
          </label>
        </div>
        <div style="font-size: 10px; color: var(--text-secondary); margin-top: 4px;">
          ${state.ai.speculative?.enabled
            ? `Active: Uses draft model (${state.ai.speculative?.draftModel || 'auto'}) for instant streaming + verifier (${state.ai.speculative?.verifierModel || state.ai.model}) for validation.`
            : 'Toggle ON to enable dual-model streaming (draft for speed + core for logic validation).'}
        </div>
      </div>

      <div style="font-size: 11px; color: var(--text-secondary); margin-bottom: 4px; display: flex; justify-content: space-between;">
        <span>Curated Coding Models:</span>
      </div>
      <div style="display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px;">
        <div class="curated-model-row" data-model="qwen2.5-coder:7b" style="padding: 5px 8px; background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: 4px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 11px;">
          <div><strong>qwen2.5-coder:7b</strong> <span style="font-size: 9px; color: var(--accent-cyan); margin-left: 4px;">★ Top Pick</span></div>
          <span style="font-size: 9px; color: var(--text-muted);">6GB VRAM • 16GB RAM</span>
        </div>
        <div class="curated-model-row" data-model="qwen2.5-coder:14b" style="padding: 5px 8px; background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: 4px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 11px;">
          <div><strong>qwen2.5-coder:14b</strong></div>
          <span style="font-size: 9px; color: var(--text-muted);">12GB VRAM • 32GB RAM</span>
        </div>
        <div class="curated-model-row" data-model="deepseek-coder:6.7b" style="padding: 5px 8px; background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: 4px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 11px;">
          <div><strong>deepseek-coder:6.7b</strong></div>
          <span style="font-size: 9px; color: var(--text-muted);">6GB VRAM • 16GB RAM</span>
        </div>
      </div>

      <div style="font-size: 11px; color: var(--text-secondary); margin-bottom: 4px;">
        Installed in Local Ollama (${state.ai.endpoint}):
      </div>
      <div id="ollama-detected-models" style="display: flex; flex-direction: column; gap: 4px;">
        <div style="font-size: 11px; color: var(--text-muted); padding: 8px;"><span class="spinner"></span> Detecting installed models...</div>
      </div>
      <div style="margin-top: 8px; border-top: 1px solid var(--border-subtle); padding-top: 8px;">
        <div style="font-size: 11px; color: var(--text-secondary); margin-bottom: 4px;">Custom / Specific Model:</div>
        <div style="display: flex; gap: 4px;">
          <input type="text" class="input-text" id="custom-ollama-input" placeholder="e.g. qwen2.5-coder:7b" value="${state.ai.model || 'qwen2.5-coder:7b'}" style="flex: 1; font-size: 11px; padding: 4px 8px;" />
          <button class="btn btn-primary btn-sm" id="btn-apply-custom-ollama">Use</button>
        </div>
      </div>
    `;

    
    const mpToggle = container.querySelector('#mp-speculative-toggle');
    if (mpToggle) {
      mpToggle.addEventListener('change', async () => {
        const cur = state.ai.speculative || { enabled: false, autoSet: true, draftModel: '', verifierModel: '' };
        let draftModel = cur.draftModel || '';
        let verifierModel = cur.verifierModel || '';
        if (mpToggle.checked && (!draftModel || !verifierModel || cur.autoSet !== false)) {
          try {
            const pair = await detectSpeculativeModelPair();
            if (!draftModel || cur.autoSet !== false) draftModel = pair.recommendedDraft || draftModel;
            if (!verifierModel || cur.autoSet !== false) verifierModel = pair.recommendedVerifier || verifierModel;
          } catch (_) {}
        }
        syncSpeculativeConfig({ enabled: mpToggle.checked, draftModel, verifierModel });
        loadProviderModels('ollama');
      });
    }
  
    // Wire curated model clicks
    container.querySelectorAll('.curated-model-row').forEach(row => {
      row.addEventListener('click', () => {
        selectModel('ollama', row.dataset.model);
      });
    });

    const detectedContainer = container.querySelector('#ollama-detected-models');

    // Query Ollama local models via Tauri (+ running state from /api/ps)
    let runningModels = new Map();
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
          runningModels.set(key, typeof m === 'object' ? m : { name: key });
          if (key.includes(':')) {
            runningModels.set(key.split(':')[0], typeof m === 'object' ? m : { name: key });
          }
        }
      }
    } catch (e) { /* /api/ps unavailable on older Ollama — badges simply omitted */ }

    try {
      let rawModels = await invoke('get_ollama_models', { endpoint: state.ai.endpoint });
      if (typeof rawModels === 'string') {
        try { rawModels = JSON.parse(rawModels); } catch (_) { rawModels = []; }
      }
      const rawList = Array.isArray(rawModels?.models) ? rawModels.models : (Array.isArray(rawModels) ? rawModels : []);
      const models = rawList.map(m => (typeof m === 'string' ? m : (m?.name || m?.model || ''))).filter(Boolean);
      if (models.length > 0) state.ai._installedOllamaModels = [...models];
      detectedContainer.innerHTML = '';

      if (!models || models.length === 0) {
        detectedContainer.innerHTML = `
          <div style="padding: 6px; font-size: 11px; color: var(--accent-orange); background: var(--bg-surface); border-radius: 4px;">
            No custom models detected in Ollama. Click any curated model above or enter name below.
          </div>
        `;
      } else {
        models.forEach(modelName => {
          const item = document.createElement('div');
          const isSelected = state.ai.provider === 'ollama' && state.ai.model === modelName;
          const runInfo = runningModels.get(modelName);
          const info = (state.ai.modelInfo || {})[modelName];

          const badges = [];
          if (runInfo) badges.push('<span style="color: var(--accent-green); font-size: 9px;">● loaded</span>');
          if (info) {
            const bits = [];
            if (info.parameterSize) bits.push(info.parameterSize + (info.quantization ? ` ${info.quantization}` : ''));
            if (info.contextLength) bits.push(`${Number(info.contextLength).toLocaleString()} ctx`);
            if (bits.length) badges.push(`<span style="color: var(--text-muted); font-size: 9px;">${bits.join(' · ')}</span>`);
            if (info.supportsTools === true) badges.push('<span style="color: var(--accent-green); font-size: 9px;">tools ✓</span>');
            else if (info.supportsTools === false) badges.push('<span style="color: var(--accent-orange); font-size: 9px;">tools ✗</span>');
          }

          item.style.cssText = `
            padding: 6px 10px;
            border-radius: 4px;
            background: ${isSelected ? 'var(--bg-active)' : 'var(--bg-surface)'};
            border: 1px solid ${isSelected ? 'var(--accent-cyan)' : 'var(--border-color)'};
            cursor: pointer;
            font-size: 11px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
          `;
          item.innerHTML = `
            <strong style="min-width: 0; overflow: hidden; text-overflow: ellipsis;">${modelName}</strong>
            <span style="display: flex; gap: 6px; align-items: center; flex-shrink: 0;">
              ${badges.join('')}
              ${isSelected ? '<span style="color: var(--accent-cyan); font-size: 11px;">✓ Active</span>' : ''}
            </span>
          `;
          item.addEventListener('click', () => {
            selectModel('ollama', modelName);
          });
          detectedContainer.appendChild(item);
        });
      }
    } catch (e) {
      detectedContainer.innerHTML = `
        <div style="padding: 6px; font-size: 11px; color: var(--accent-orange); background: var(--bg-surface); border-radius: 4px;">
          Ollama not reached at ${state.ai.endpoint}.<br>Select a curated model or enter your model name.
        </div>
      `;
    }

    container.querySelector('#btn-apply-custom-ollama')?.addEventListener('click', () => {
      const customVal = container.querySelector('#custom-ollama-input').value.trim();
      if (customVal) {
        selectModel('ollama', customVal);
      }
    });

  } else if (provider === 'anthropic') {
    const models = [
      { id: 'claude-3-7-sonnet-20250219', desc: 'Hybrid reasoning and coding model' },
      { id: 'claude-3-5-sonnet-20241022', desc: 'Recommended general coding model' },
      { id: 'claude-3-5-haiku-20241022', desc: 'High-speed lightweight model' },
    ];
    renderPredefinedList(container, 'anthropic', models);
  } else if (provider === 'openai') {
    const models = [
      { id: 'gpt-4o', desc: 'Flagship multimodal reasoning' },
      { id: 'gpt-4o-mini', desc: 'Fast, efficient everyday model' },
      { id: 'o3-mini', desc: 'Advanced coding & math reasoning' },
      { id: 'o1', desc: 'Deep reasoning model' },
    ];
    renderPredefinedList(container, 'openai', models);
  } else if (provider === 'gemini') {
    const models = [
      { id: 'gemini-2.0-flash', desc: 'Next-gen multimodal speed' },
      { id: 'gemini-2.5-flash', desc: 'Optimized reasoning & low latency' },
      { id: 'gemini-2.5-pro', desc: 'Deep coding comprehension' },
    ];
    renderPredefinedList(container, 'gemini', models);
  }
}

function renderPredefinedList(container, provider, models) {
  container.innerHTML = `
    <div style="font-size: 11px; color: var(--text-secondary); margin-bottom: 6px;">
      Popular ${provider.toUpperCase()} Models:
    </div>
  `;

  models.forEach(m => {
    const isSelected = state.ai.provider === provider && state.ai.model === m.id;
    const item = document.createElement('div');
    item.style.cssText = `
      padding: 8px 10px;
      border-radius: 6px;
      background: ${isSelected ? 'var(--bg-active)' : 'var(--bg-surface)'};
      border: 1px solid ${isSelected ? 'var(--accent-blue)' : 'var(--border-color)'};
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 2px;
    `;
    item.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center;">
        <strong style="color: var(--text-primary-bright); font-size: 11px;">${m.id}</strong>
        ${isSelected ? '<span style="color: var(--accent-blue); font-size: 11px;">✓ Active</span>' : ''}
      </div>
      <div style="font-size: 10px; color: var(--text-secondary);">${m.desc}</div>
    `;

    item.addEventListener('click', () => {
      selectModel(provider, m.id);
    });

    container.appendChild(item);
  });
}

function selectModel(provider, modelName) {
  const prevModel = state.ai.model;
  setActiveModel(provider, modelName);
  closeDropdown();

  if (provider === 'ollama') {
    const installed = Array.isArray(state.ai?._installedOllamaModels) ? state.ai._installedOllamaModels : [];
    const verifierPinned = localStorage.getItem('orbital_verifier_explicit') === 'true';
    const curSpec = state.ai.speculative || { enabled: false, autoSet: true, draftModel: '', verifierModel: '' };
    const curVerifier = curSpec.verifierModel || '';
    const verifierStale = !curVerifier || (installed.length > 0 && !isOllamaModelInstalled(curVerifier, installed));
    const shouldFollowPrimary = !verifierPinned || verifierStale || curVerifier === prevModel;

    if (shouldFollowPrimary) {
      curSpec.verifierModel = modelName;
    }
    if (curSpec.draftModel && installed.length > 0 && !isOllamaModelInstalled(curSpec.draftModel, installed)) {
      curSpec.draftModel = '';
    }

    // Purge or sync stale smartRouting models pointing at old/uninstalled models
    if (state.ai.smartRouting) {
      const sr = state.ai.smartRouting;
      if (sr.codeModel && ((installed.length > 0 && !isOllamaModelInstalled(sr.codeModel, installed)) || sr.codeModel === prevModel)) {
        sr.codeModel = modelName;
      }
      if (sr.explainModel && ((installed.length > 0 && !isOllamaModelInstalled(sr.explainModel, installed)) || sr.explainModel === prevModel)) {
        sr.explainModel = modelName;
      }
      if (sr.fastModel && installed.length > 0 && !isOllamaModelInstalled(sr.fastModel, installed)) {
        sr.fastModel = '';
      }
      persistState();
    }

    syncSpeculativeConfig(
      { verifierModel: curSpec.verifierModel, draftModel: curSpec.draftModel },
      { persistRemote: false }
    );
  }

  // Persist explicit dropdown selection immediately to C:\OrbitalX\config.json
  import('../agent/state-machine.js').then(m => m.saveGlobalAgentConfig?.({
    model: modelName,
    speculative: {
      enabled: Boolean(state.ai?.speculative?.enabled),
      auto_set: state.ai?.speculative?.autoSet !== false,
      draft_model: String(state.ai?.speculative?.draftModel || ''),
      verifier_model: String(state.ai?.speculative?.verifierModel || modelName),
    },
  })).catch(() => {});

  // Cache real model facts (context length, tool support) from /api/show so
  // the engine can cap num_ctx to what the model actually supports.
  if (provider === 'ollama' && !(state.ai.modelInfo || {})[modelName]) {
    invoke('ollama_model_info', { name: modelName, endpoint: state.ai.endpoint })
      .then((info) => {
        if (!info || (!info.context_length && !info.parameter_size)) return;
        state.ai.modelInfo = state.ai.modelInfo || {};
        state.ai.modelInfo[modelName] = {
          contextLength: info.context_length || null,
          parameterSize: info.parameter_size || null,
          quantization: info.quantization || null,
          supportsTools: info.supports_tools ?? null,
        };
        try {
          localStorage.setItem('orbital_model_info', JSON.stringify(state.ai.modelInfo));
        } catch (e) { /* quota — cache is best-effort */ }
        import('../agent/stream-renderer.js').then(m => m.updateContextMeter?.(null, null, null)).catch(() => {});
      })
      .catch(() => { /* /api/show unavailable — unknown stays unknown */ });
  }
  import('../agent/stream-renderer.js').then(m => m.updateContextMeter?.(null, null, null)).catch(() => {});
}
