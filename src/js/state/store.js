// ==========================================================================
// Orbital X — Central State Store (store.js)
// ==========================================================================

export function normalizeExecutionMode(mode) {
  const m = String(mode || '').toLowerCase();
  if (m === 'agent_pro' || m === 'dev' || m === 'user') return m;
  try {
    const fallback = localStorage.getItem('orbital_last_exec_mode');
    if (fallback === 'agent_pro' || fallback === 'dev' || fallback === 'user') return fallback;
  } catch (_) {}
  return 'dev';
}

export const state = {
  // Workspace info
  workspace: {
    rootPath: null,
    name: "No Workspace Open",
    files: null,
  },

  // Editor tabs
  editor: {
    tabs: [], // { id, path, relativePath, name, content, originalContent, isDirty, isPinned, isPreview, language }
    activeTabId: null,
    fontSize: 13,
    // Split editor state (Part A3): right pane tabs live here while splitMode is on
    splitMode: false,
    rightTabs: [],
    rightActiveTabId: null,
  },

  // Operating Mode: 'agent_pro' | 'dev' | 'user'
  agentMode: 'dev',

  // Active theme: 'theme-dark' | 'theme-light' | 'theme-hc'
  theme: 'theme-dark',

  // Selected Provider & Models
  ai: {
    interactionType: 'chat', // 'chat' | 'ask' (two-axis: independent of agentMode 'user'|'dev'|'agent_pro')
    provider: 'ollama', // 'ollama' | 'anthropic' | 'openai' | 'gemini'
    model: 'llama3',
    endpoint: 'http://127.0.0.1:11434',
    // Custom OpenAI-compatible base URL (LM Studio, llama.cpp server, vLLM…).
    // Empty = official OpenAI API.
    openaiBaseUrl: '',
    keys: {
      anthropic: '',
      openai: '',
      gemini: '',
    },
    defaultModels: {
      ollama: 'llama3',
      anthropic: 'claude-3-5-sonnet-20241022',
      openai: 'gpt-4o',
      gemini: 'gemini-2.0-flash',
    },
    // Inference settings applied to every dispatch (see providers.rs DispatchOptions)
    settings: {
      numCtx: 16384,       // local model context window (default 16k)
      keepAlive: '15m',    // '5m' | '15m' | '30m' | '2h' | 'forever'
      temperature: 0.7,
      numPredict: 2048,    // max generated tokens per turn
      maxIterations: 30,   // agent loop step cap
    },
    // I5: smart routing — specialist models per task type (Ollama only)
    smartRouting: { enabled: false, codeModel: '', explainModel: '', fastModel: '' },
    // Multi-Model Speculative Streaming
    speculative: {
      enabled: false,
      autoSet: true,
      draftModel: '',
      verifierModel: '',
    },
    // Parallel Multi-Agent Subagents configuration
    parallelAgents: {
      enabled: true,
      maxConcurrency: 3,
      modelRouting: 'auto', // 'auto' | 'primary'
      contextIsolation: true,
    },
    // I9: verbose agent debug output
    debugMode: false,
    // I4: per-session approval allowlist set by "Remember this decision"
    sessionAllowlist: { writes: false, commands: {} },
    // Cache of per-model facts fetched from /api/show — never fabricated.
    modelInfo: {},
    activeTaskPlan: null,
    activeExecutionGraph: null,
    isGenerating: false,
    activeSubprocess: null,
  },

  // Conversation history for agent
  conversation: [],

  // Active pending approval card
  pendingApproval: null, // { toolCallId, name, arguments, risk, reason, diff }

  // Project memories
  memories: [],

  // Terminal configuration (profiles, split state, default shell)
  terminal: {
    profiles: [],
    splitMode: false,
    splitRatio: 0.5,
    defaultShell: 'cmd',
  },

  // Bottom panel state
  bottomPanel: {
    activeTab: 'terminal',
    isCollapsed: false,
  },

  // User configurable settings
  settings: {
    autoSave: true,
    autoSaveDelay: 1000,
    queuedMessagesMode: 'queue', // 'queue' | 'immediate'
    // File boilerplate starter content templates
    boilerplate: { enabled: true, disabledLanguages: [] },
    // B1: inline AI autocomplete (ghost text)
    inlineComplete: { enabled: true, provider: 'ollama', enableCloudSuggestions: false },
    // Editor appearance/formatting options (monaco.js applyEditorSettings)
    editor: {},
  },

  // Active Orchestration Plan & Task Execution
  orchestrator: {
    activePlan: null,
    activeTask: null,
    isExecuting: false,
    elapsedSeconds: 0,
  },

  // Developer Mode - controls F12 DevTools access
  developerMode: false,
};

// Listeners for reactive updates
const listeners = new Set();

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notify(property, payload) {
  for (const listener of listeners) {
    try {
      listener(property, payload, state);
    } catch (e) {
      console.error("State listener error:", e);
    }
  }
}

// Load persisted preferences from localStorage
export function loadPersistedState() {
  try {
    const savedTheme = localStorage.getItem('orbital_theme');
    if (savedTheme) {
      if (savedTheme === 'orbit-dark' || savedTheme === 'dark') state.theme = 'theme-dark';
      else if (savedTheme === 'nebula-light' || savedTheme === 'light') state.theme = 'theme-light';
      else if (savedTheme === 'high-contrast' || savedTheme === 'hc') state.theme = 'theme-hc';
      else if (savedTheme === 'midnight-blue') state.theme = 'midnight-blue';
      else state.theme = savedTheme;
    }

    const savedMode = localStorage.getItem('orbital_mode');
    if (savedMode === 'ask') {
      state.ai.interactionType = 'ask';
      state.agentMode = normalizeExecutionMode(localStorage.getItem('orbital_last_exec_mode') || 'dev');
    } else if (savedMode) {
      state.agentMode = normalizeExecutionMode(savedMode);
    }
    const savedType = localStorage.getItem('orbital_interaction_type');
    if (savedType === 'ask' || savedType === 'chat') {
      state.ai.interactionType = savedType;
    }

    const savedProvider = localStorage.getItem('orbital_provider');
    if (savedProvider) state.ai.provider = savedProvider;

    const savedModel = localStorage.getItem('orbital_model');
    if (savedModel) state.ai.model = savedModel;

    const savedEndpoint = localStorage.getItem('orbital_endpoint');
    if (savedEndpoint) {
      state.ai.endpoint = savedEndpoint.replace('localhost', '127.0.0.1');
    } else {
      state.ai.endpoint = 'http://127.0.0.1:11434';
    }

    const savedOpenaiBaseUrl = localStorage.getItem('orbital_openai_base_url');
    if (savedOpenaiBaseUrl !== null) state.ai.openaiBaseUrl = savedOpenaiBaseUrl;

    const savedAiSettings = localStorage.getItem('orbital_ai_settings');
    if (savedAiSettings) {
      try {
        const parsed = JSON.parse(savedAiSettings);
        if (parsed && (Number(parsed.numCtx) === 8192 || Number(parsed.numCtx) === 32768) && localStorage.getItem('orbital_num_ctx_user_set') !== 'true') {
          parsed.numCtx = 16384;
        }
        state.ai.settings = { ...state.ai.settings, ...parsed };
      } catch (e) { /* keep defaults */ }
    }

    const savedSpeculative = localStorage.getItem('orbital_speculative_streaming');
    if (savedSpeculative) {
      try { state.ai.speculative = { ...state.ai.speculative, ...JSON.parse(savedSpeculative) }; } catch (e) {}
    }

    const savedParallel = localStorage.getItem('orbital_parallel_agents');
    if (savedParallel) {
      try {
        const parsed = JSON.parse(savedParallel);
        if (parsed && typeof parsed === 'object') {
          state.ai.parallelAgents = {
            enabled: parsed.enabled !== false,
            maxConcurrency: [2, 3, 4].includes(Number(parsed.maxConcurrency)) ? Number(parsed.maxConcurrency) : 3,
            modelRouting: parsed.modelRouting === 'primary' ? 'primary' : 'auto',
            contextIsolation: parsed.contextIsolation !== false,
          };
        }
      } catch (e) {}
    }

    const savedSmartRouting = localStorage.getItem('orbital_smart_routing');
    if (savedSmartRouting) {
      try { state.ai.smartRouting = { ...state.ai.smartRouting, ...JSON.parse(savedSmartRouting) }; } catch (e) { /* keep defaults */ }
    }
    state.ai.debugMode = localStorage.getItem('orbital_debug_mode') === 'true';

    // Developer mode setting - controlled by dev-menu, not user-facing in traditional settings
    state.developerMode = localStorage.getItem('orbital_dev_mode_enabled') === 'true';

    const savedModelInfo = localStorage.getItem('orbital_model_info');
    if (savedModelInfo) {
      try {
        state.ai.modelInfo = JSON.parse(savedModelInfo) || {};
      } catch (e) { state.ai.modelInfo = {}; }
    }

    const savedDefaultModels = localStorage.getItem('orbital_default_models');
    if (savedDefaultModels) {
      const parsed = JSON.parse(savedDefaultModels);
      state.ai.defaultModels = { ...state.ai.defaultModels, ...parsed };
    }

    const savedKeys = localStorage.getItem('orbital_keys');
    if (savedKeys) {
      try {
        let parsed;
        try {
          parsed = JSON.parse(savedKeys);
        } catch {
          // Attempt backward compatibility: decode Base64 if plain parse fails
          parsed = JSON.parse(atob(savedKeys));
        }
        state.ai.keys = { ...state.ai.keys, ...parsed };
        // Migrate legacy localStorage keys into OS Keychain asynchronously
        import('../services/tauri.js').then(async ({ invoke }) => {
          let migrated = false;
          for (const [prov, val] of Object.entries(parsed || {})) {
            if (val && typeof val === 'string' && val.trim()) {
              await invoke('save_provider_api_key', { provider: prov, apiKey: val.trim() }).catch(() => {});
              migrated = true;
            }
          }
          if (migrated) localStorage.removeItem('orbital_keys');
        }).catch(() => {});
      } catch (e) { /* corrupted */ }
    }

    // Hydrate provider API keys from OS Keychain
    import('../services/tauri.js').then(async ({ invoke }) => {
      for (const prov of ['anthropic', 'openai', 'gemini', 'openrouter']) {
        const secret = await invoke('get_provider_api_key', { provider: prov }).catch(() => null);
        if (secret && typeof secret === 'string') {
          state.ai.keys[prov] = secret;
        }
      }
    }).catch(() => {});

    const savedAutoSave = localStorage.getItem('orbital_autosave');
    if (savedAutoSave !== null) {
      state.settings.autoSave = savedAutoSave === 'true';
    }
    const savedAutoSaveDelay = localStorage.getItem('orbital_autosave_delay');
    if (savedAutoSaveDelay !== null) {
      const parsedDelay = parseInt(savedAutoSaveDelay, 10);
      if (!isNaN(parsedDelay) && parsedDelay > 0) {
        state.settings.autoSaveDelay = parsedDelay;
      }
    }
    const savedBoilerplate = localStorage.getItem('orbital_boilerplate');
    if (savedBoilerplate) {
      try {
        state.settings.boilerplate = { ...state.settings.boilerplate, ...JSON.parse(savedBoilerplate) };
      } catch (e) { /* keep defaults */ }
    }
    const savedQueueMode = localStorage.getItem('orbital_queued_messages_mode');
    if (savedQueueMode === 'queue' || savedQueueMode === 'immediate') {
      state.settings.queuedMessagesMode = savedQueueMode;
    }
    const savedTerminal = localStorage.getItem('orbital_terminal_settings');
    if (savedTerminal) {
      try {
        state.settings.terminal = { ...(state.settings.terminal || {}), ...JSON.parse(savedTerminal) };
      } catch (e) {}
    }
  } catch (e) {
    console.warn("Could not load persisted state:", e);
  }
}

export function persistState() {
  try {
    localStorage.setItem('orbital_theme', state.theme);
    localStorage.setItem('orbital_mode', state.agentMode);
    localStorage.setItem('orbital_interaction_type', state.ai?.interactionType || 'chat');
    localStorage.setItem('orbital_provider', state.ai.provider);
    localStorage.setItem('orbital_model', state.ai.model);
    localStorage.setItem('orbital_endpoint', state.ai.endpoint);
    localStorage.setItem('orbital_openai_base_url', state.ai.openaiBaseUrl || '');
    localStorage.setItem('orbital_ai_settings', JSON.stringify(state.ai.settings));
    localStorage.setItem('orbital_model_info', JSON.stringify(state.ai.modelInfo || {}));
    localStorage.setItem('orbital_smart_routing', JSON.stringify(state.ai.smartRouting || {}));
    localStorage.setItem('orbital_speculative_streaming', JSON.stringify(state.ai.speculative || {}));
    localStorage.setItem('orbital_parallel_agents', JSON.stringify(state.ai.parallelAgents || {}));
    localStorage.setItem('orbital_debug_mode', state.ai.debugMode ? 'true' : 'false');
    localStorage.setItem('orbital_dev_mode_enabled', state.developerMode ? 'true' : 'false');
    localStorage.setItem('orbital_default_models', JSON.stringify(state.ai.defaultModels));
    import('../services/tauri.js').then(async ({ invoke }) => {
      for (const [prov, val] of Object.entries(state.ai.keys || {})) {
        await invoke('save_provider_api_key', { provider: prov, apiKey: String(val || '') }).catch(() => {});
      }
      localStorage.removeItem('orbital_keys');
    }).catch(() => {});
    localStorage.setItem('orbital_terminal_settings', JSON.stringify(state.settings.terminal || {}));
    localStorage.setItem('orbital_autosave', state.settings.autoSave ? 'true' : 'false');
    localStorage.setItem('orbital_autosave_delay', (state.settings.autoSaveDelay || 1000).toString());
    localStorage.setItem('orbital_queued_messages_mode', state.settings.queuedMessagesMode || 'queue');
    localStorage.setItem('orbital_boilerplate', JSON.stringify(state.settings.boilerplate || { enabled: true, disabledLanguages: [] }));
  } catch (e) {
    console.warn("Could not persist state:", e);
  }
}

export function isOllamaModelInstalled(modelName, installedList = state.ai?._installedOllamaModels) {
  const target = String(modelName || '').trim();
  if (!target) return false;
  if (!Array.isArray(installedList) || installedList.length === 0) return true;
  const lower = target.toLowerCase();
  return installedList.some((m) => {
    const raw = typeof m === 'string' ? m : (m?.name || m?.model || '');
    const ml = String(raw || '').trim().toLowerCase();
    return ml === lower || (!lower.includes(':') && ml === `${lower}:latest`);
  });
}

export function setActiveModel(provider, model) {
  state.ai._prevModel = state.ai.model;
  state.ai.provider = provider;
  state.ai.model = model;
  if (state.ai.defaultModels[provider]) {
    state.ai.defaultModels[provider] = model;
  }
  persistState();

  // Update Composer pill and Statusbar
  const composerModelName = document.getElementById('composer-model-name');
  if (composerModelName) {
    const displayName = provider === 'ollama' ? `Ollama (${model})` :
      provider === 'anthropic' ? `Claude (${model})` :
      provider === 'openai' ? `OpenAI (${model})` : `Gemini (${model})`;
    composerModelName.textContent = displayName;
  }

  const sbModelText = document.getElementById('sb-model-text');
  if (sbModelText) {
    const displayName = provider === 'ollama' ? `Ollama (${model})` :
      provider === 'anthropic' ? `Claude (${model})` :
      provider === 'openai' ? `OpenAI (${model})` : `Gemini (${model})`;
    sbModelText.textContent = displayName;
  }

  notify('modelChanged', { provider, model });
}
