import { state, notify, persistState, setActiveModel, isOllamaModelInstalled } from '../state/store.js';
import { invoke, makeEventChannel } from '../services/tauri.js';
import { openDiffModal, openFileInTab } from '../editor/monaco.js';
import { showToast } from '../services/notifications.js';
import { getFeedbackDirectivesForPrompt } from '../services/feedback.js';
import { getActivePersonaConstitution, getActivePersonaId, onAgentTurnCompleted } from '../components/persona-calibration.js';
import { getCachedMcpServers } from '../components/mcp.js';
import { openTaskListModal } from '../components/task-list.js';
import { getActiveEvidenceLedger, resetActiveEvidenceLedger } from '../services/evidence-engine.js';
import { showInputDialog, showConfirmDialog } from '../services/dialogs.js';
import {
  isComplexRequest,
  createPlan,
  canStartTask,
  getNextTask,
  updateTaskState,
  calculateProgress,
  persistPlanState,
  restorePlanState,
} from '../services/orchestrator.js';

import {
  runtimeState,
  activeExecutionMemory,
  registerContextHooks,
  assembleStructuredPrompt,
  assembleStaticSystemPrefix,
  assembleDynamicTailContext,
  buildLiveTodoBlock,
  buildMcpCapabilitiesBlock,
  clearContextWindow,
  clearAgentContext,
  compactAgentContext,
  estimateTokens,
  estimateMessagesTokens,
  getEffectiveNumCtx,
  filterSchemasForTurn,
  pageOutHeavyBlocksToRam,
  autoPageInRelevantRamChunks,
  buildContextWindow,
  compressStaleToolOutputs,
  buildParallelTurnContext,
  compactToolResult,
  toolResultForContext,
  resolveFileMentions,
  saveTaskCompletionMemory,
  autoSaveTaskMilestone,
  autoExtractProjectFacts,
  checkAndAutoExtractMemory,
  buildPreFlightContextPack,
  recordVerifiedCommandMemory,
  refreshCheckpointsView,
} from './context-engine.js';

import {
  registerStreamHooks,
  MODE_DESCRIPTIONS,
  resetTimelineAutoScrollLock,
  escapeHtml,
  extractThinking,
  renderThinkingSection,
  attachMessageActions,
  sessionToolTally,
  formatMarkdown,
  updateTokenEstimate,
  updateContextMeter,
  displayOrbitalError,
  getModeDisplayName,
  updateStatusBarAgentStatus,
  beginStreamingCard,
  appendTimelineCard,
  renderFullTimeline,
  showWelcomeHero,
  updateAllTimelineTimestamps,
  newMessageId,
  appendDebugCard,
  appendSessionSummaryCard,
  appendAgentChangedFilesSummaryCard,
  upsertTaskPlanCard,
  createParallelSubagentCluster,
} from './stream-renderer.js';

import {
  registerToolCardHooks,
  ReconCluster,
  BashStreamCard,
  isReconTool,
  activeBashCards,
  ensureLiveBashListener,
  pickRoutedModel,
  renderRichToolResult,
  renderHallucinationLoopBanner,
  renderDiagnosticsCard,
  requestUserApproval,
  riskLabelFor,
  appendToolBox,
  updateToolBoxStatus,
  updateToolBoxLspBadge,
  appendThinkingIndicator,
  removeThinkingIndicator,
  renderPlanCard,
  updatePlanTaskInDOM,
  showStickyTaskProgress,
  hideStickyTaskProgress,
  showLiveActivityBar,
  updateLiveActivityOp,
  removeLiveActivityBar,
  renderFinalSummaryCard,
} from './tool-cards.js';

import {
  registerComposerHooks,
  PromptHistory,
  SLASH_COMMANDS,
  switchComposerMode,
  initChatDropZone,
  updateModeTooltip,
  updateSendButtonState,
  setAgentBusy,
  initComposerBindings,
  renderQueuedMessagesTray,
  queueAgentMessage,
  expandSlashCommand,
  executeSlashCommandHandler,
  dismissComposerDropdown,
  handleComposerInput,
  composerDropdownKeydown,
  addAttachment,
  clearAttachments,
  attachmentsToContextBlock,
  consumePendingSkills,
  clearImages,
  isVisionCapableModel,
  processAndAttachImage,
  showVisionModelWarningModal,
} from './composer.js';

import { DiffDeckController } from './diff-deck.js';
import {
  initExecutionGraph,
  recordExecutionEngineNode,
  recordExecutionRamActivity,
  recordExecutionToolStep,
  finalizeExecutionGraph,
  renderExecutionInspectorDrawer,
} from './execution-inspector.js';

const evidenceLedger = new Proxy({}, {
  get(target, prop) {
    const ledger = getActiveEvidenceLedger();
    const val = ledger[prop];
    return typeof val === 'function' ? val.bind(ledger) : val;
  },
  set(target, prop, value) {
    const ledger = getActiveEvidenceLedger();
    ledger[prop] = value;
    return true;
  }
});

// ==========================================================================
// Orbital X — Agent Turn State Machine & Conversation Tree (state-machine.js)
// ==========================================================================

export const AGENT_STATES = Object.freeze({
  IDLE: 'IDLE',
  CONTEXT_ASSEMBLY: 'CONTEXT_ASSEMBLY',
  STREAMING_THOUGHT: 'STREAMING_THOUGHT',
  STREAMING_TEXT: 'STREAMING_TEXT',
  TOOL_STREAMING: 'TOOL_STREAMING',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  EXECUTING_TOOL: 'EXECUTING_TOOL',
  VERIFYING_BUILD: 'VERIFYING_BUILD',
  SELF_HEALING: 'SELF_HEALING',
  COMPLETED: 'COMPLETED',
  ABORTED: 'ABORTED',
});

export class AgentStateMachine {
  constructor() {
    this.state = AGENT_STATES.IDLE;
    this.meta = {};
    this._listeners = new Set();
    this.startedAt = null;
  }

  transition(nextState, meta = {}) {
    const prev = this.state;
    this.state = nextState;
    this.meta = { ...meta, prevState: prev, timestamp: Date.now() };
    if (nextState === AGENT_STATES.CONTEXT_ASSEMBLY) {
      this.startedAt = Date.now();
    } else if (nextState === AGENT_STATES.IDLE || nextState === AGENT_STATES.COMPLETED || nextState === AGENT_STATES.ABORTED) {
      this.startedAt = null;
    }
    for (const fn of this._listeners) {
      try { fn(this.state, this.meta); } catch (_) {}
    }
  }

  isBusy() {
    return (
      this.state !== AGENT_STATES.IDLE &&
      this.state !== AGENT_STATES.COMPLETED &&
      this.state !== AGENT_STATES.ABORTED
    );
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  reset() {
    this.transition(AGENT_STATES.IDLE);
  }
}

/**
 * Non-destructive Conversation Tree Branching (`< 1 / N >` turn variants).
 * Allows editing/regenerating a past turn without losing prior branches,
 * storing each variant's prompt, conversation tail, and VFS checkpoint ID.
 */
export class ConversationTree {
  constructor() {
    // Map<turnKey, { activeIndex: number, branches: Array<{ prompt, tailMessages, checkpointId, createdAt }> }>
    this.nodes = new Map();
  }

  recordBranch(turnKey, prompt, tailMessages = [], checkpointId = null) {
    let node = this.nodes.get(turnKey);
    if (!node) {
      node = { activeIndex: 0, branches: [] };
      this.nodes.set(turnKey, node);
    }
    node.branches.push({
      prompt,
      tailMessages: JSON.parse(JSON.stringify(tailMessages || [])),
      checkpointId,
      createdAt: Date.now(),
    });
    node.activeIndex = node.branches.length - 1;
    return this.getInfo(turnKey);
  }

  switchBranch(turnKey, deltaOrIndex, isAbsolute = false) {
    const node = this.nodes.get(turnKey);
    if (!node || node.branches.length <= 1) return null;
    const next = isAbsolute
      ? Math.max(0, Math.min(node.branches.length - 1, deltaOrIndex))
      : (node.activeIndex + deltaOrIndex + node.branches.length) % node.branches.length;
    node.activeIndex = next;
    return {
      ...this.getInfo(turnKey),
      branch: node.branches[next],
    };
  }

  getInfo(turnKey) {
    const node = this.nodes.get(turnKey);
    if (!node || node.branches.length === 0) {
      return { current: 1, total: 1, branches: [] };
    }
    return {
      current: node.activeIndex + 1,
      total: node.branches.length,
      branches: node.branches,
    };
  }

  renderBranchSwitcher(turnKey, onSelectBranch) {
    const info = this.getInfo(turnKey);
    if (info.total <= 1) return null;

    const wrap = document.createElement('span');
    wrap.className = 'ox-branch-switcher';
    wrap.title = 'Switch between non-destructive conversation branches';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'ox-branch-btn';
    prevBtn.textContent = '‹';
    prevBtn.setAttribute('aria-label', 'Previous response branch');

    const label = document.createElement('span');
    label.className = 'ox-branch-label';
    label.textContent = `${info.current} / ${info.total}`;

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'ox-branch-btn';
    nextBtn.textContent = '›';
    nextBtn.setAttribute('aria-label', 'Next response branch');

    prevBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const res = this.switchBranch(turnKey, -1);
      if (res) {
        label.textContent = `${res.current} / ${res.total}`;
        onSelectBranch?.(res);
      }
    });

    nextBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const res = this.switchBranch(turnKey, 1);
      if (res) {
        label.textContent = `${res.current} / ${res.total}`;
        onSelectBranch?.(res);
      }
    });

    wrap.append(prevBtn, label, nextBtn);
    return wrap;
  }

  clear() {
    this.nodes.clear();
  }
}


export const agentStateMachine = new AgentStateMachine();
export const conversationTree = new ConversationTree();
export const diffDeck = new DiffDeckController({
  invoke,
  showToast,
  openDiffPreview: (diff) => openDiffModal?.(diff),
});
const agentMessageQueue = runtimeState.queuedMessages;
const modularPromptHistory = new PromptHistory();

let isLoopRunning = false;
let timestampIntervalId = null;
let liveActivityTimerId = null;
let liveActivityStartTime = null;
let activeTurnId = null;
let activeTurnCard = null;
let activeTurnToolCount = 0;
let activeTurnActivityTray = null;
let activeReconCluster = null;
let modularReconCluster = null;
let pendingImages = [];
let queuedAttachments = [];
let queuedMessages = [];
let promptHistory = [];
let promptHistoryIndex = -1;
let currentPromptDraft = '';

// High-capacity pipeline agent flags (set by slash palette / composer toggles)
let agentFlags = {
  effort: undefined,       // 'low' | 'medium' | 'high' | 'extra_high' | 'max'
  thinking: undefined,     // boolean
  brainstorm: undefined,   // boolean — plan-only mode
  ultracode: undefined,    // boolean — deep multi-file loop
};

// Parallel Multi-Agent Subagent pool state & cancellation registries
const activeSubagentOpIds = new Set();
const activeSubagentAbortControllers = new Set();
const subagentTelemetry = {
  activeCount: 0,
  completedCount: 0,
  totalRuns: 0,
  savedVramTokens: 0,
};

export function getSubagentTelemetry() {
  return {
    activeCount: subagentTelemetry.activeCount,
    completedCount: subagentTelemetry.completedCount,
    totalRuns: subagentTelemetry.totalRuns,
    savedVramTokens: subagentTelemetry.savedVramTokens,
  };
}

export async function cancelAllActiveSubagents() {
  for (const ac of activeSubagentAbortControllers) {
    try { ac.abort(); } catch (_) {}
  }
  const ids = Array.from(activeSubagentOpIds);
  activeSubagentOpIds.clear();
  await Promise.all(
    ids.map((opId) => invoke('cancel_agent_operation', { opId }).catch(() => {}))
  );
}

export function getAgentFlags() {
  return { ...agentFlags };
}

export async function saveGlobalAgentConfig(extra = {}) {
  try {
    const config = {
      effort: agentFlags.effort ?? state.ai?.settings?.effort ?? 'medium',
      thinking: Boolean(agentFlags.thinking ?? state.ai?.settings?.thinkingEnabled ?? false),
      brainstorm: Boolean(agentFlags.brainstorm ?? state.ai?.settings?.brainstormEnabled ?? false),
      ultracode: Boolean(agentFlags.ultracode ?? state.ai?.settings?.ultracodeEnabled ?? false),
      model: extra.model !== undefined ? String(extra.model || '') : String(state.ai?.model || ''),
      advanced_slash_commands: localStorage.getItem('orbital_advanced_slash_commands') === 'true',
      ram_cache_enabled: extra.ram_cache_enabled ?? (localStorage.getItem('orbital_ram_cache_enabled') === 'true'),
      ram_cache_gb: Number(extra.ram_cache_gb ?? (localStorage.getItem('orbital_ram_cache_gb') || 1)),
      parallel_agents_enabled: extra.parallel_agents_enabled ?? (state.ai?.parallelAgents?.enabled !== false),
      parallel_max_concurrency: Number(extra.parallel_max_concurrency ?? state.ai?.parallelAgents?.maxConcurrency ?? 3),
      parallel_model_routing: String(extra.parallel_model_routing ?? state.ai?.parallelAgents?.modelRouting ?? 'auto'),
      parallel_context_isolation: extra.parallel_context_isolation ?? (state.ai?.parallelAgents?.contextIsolation !== false),
      speculative: extra.speculative ?? {
        enabled: Boolean(state.ai?.speculative?.enabled),
        auto_set: state.ai?.speculative?.autoSet !== false,
        draft_model: String(state.ai?.speculative?.draftModel || ''),
        verifier_model: String(state.ai?.speculative?.verifierModel || ''),
      },
    };
    await invoke('save_global_agent_config', { config });
  } catch (_) {}
}

/**
 * Validates cached primary, speculative, and smart-routing models against live installed Ollama models.
 * Automatically purges stale/uninstalled model names (e.g. `qwen2.5-coder:14b` when removed)
 * and syncs repaired selections back to store, localStorage, UI pills, and C:\OrbitalX\config.json.
 */
export async function reconcileInstalledModelsWithOllama() {
  if (state.ai?.provider !== 'ollama') return [];
  try {
    let raw = await Promise.race([
      invoke('get_ollama_models', { endpoint: state.ai.endpoint }),
      new Promise((resolve) => setTimeout(() => resolve(null), 1800)),
    ]);
    if (!raw) return [];
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (_) { raw = []; }
    }
    const rawList = Array.isArray(raw?.models) ? raw.models : (Array.isArray(raw) ? raw : []);
    const installed = rawList.map(m => (typeof m === 'string' ? m : (m?.name || m?.model || ''))).filter(Boolean);
    if (installed.length === 0) return [];

    state.ai._installedOllamaModels = installed;
    let changed = false;

    const savedLocal = localStorage.getItem('orbital_model');
    let validPrimary = state.ai.model;
    if (!validPrimary || !isOllamaModelInstalled(validPrimary, installed)) {
      if (savedLocal && isOllamaModelInstalled(savedLocal, installed)) {
        validPrimary = savedLocal;
      } else {
        validPrimary = installed[0];
      }
      setActiveModel('ollama', validPrimary);
      changed = true;
    }

    if (state.ai.speculative) {
      const spec = state.ai.speculative;
      if (spec.verifierModel && !isOllamaModelInstalled(spec.verifierModel, installed)) {
        spec.verifierModel = validPrimary;
        localStorage.removeItem('orbital_verifier_explicit');
        changed = true;
      }
      if (spec.draftModel && !isOllamaModelInstalled(spec.draftModel, installed)) {
        let newDraft = '';
        try {
          newDraft = await invoke('auto_detect_draft_model', { availableModels: installed }) || '';
        } catch (_) {}
        spec.draftModel = newDraft;
        changed = true;
      }
      if (changed) {
        try {
          localStorage.setItem('orbital_speculative_streaming', JSON.stringify(spec));
        } catch (_) {}
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('orbital:speculative-updated', { detail: { ...spec } }));
        }
      }
    }

    if (state.ai.smartRouting) {
      const sr = state.ai.smartRouting;
      let srChanged = false;
      if (sr.codeModel && !isOllamaModelInstalled(sr.codeModel, installed)) {
        sr.codeModel = validPrimary;
        srChanged = true;
      }
      if (sr.explainModel && !isOllamaModelInstalled(sr.explainModel, installed)) {
        sr.explainModel = validPrimary;
        srChanged = true;
      }
      if (sr.fastModel && !isOllamaModelInstalled(sr.fastModel, installed)) {
        sr.fastModel = '';
        srChanged = true;
      }
      if (srChanged) changed = true;
    }

    if (changed) {
      persistState();
      await saveGlobalAgentConfig({ model: validPrimary });
    }
    return installed;
  } catch (_) {
    return [];
  }
}

export async function loadGlobalAgentConfig() {
  invoke('set_active_agent_mode', {
    mode: ['agent_pro', 'dev', 'user'].includes(state.agentMode) ? state.agentMode : 'dev',
  }).catch((e) => console.warn('[Mode Sync] startup sync failed:', e));
  try {
    const cfg = await invoke('load_global_agent_config');
    if (cfg && typeof cfg === 'object') {
      if (cfg.effort !== undefined) {
        agentFlags.effort = cfg.effort;
        if (state.ai?.settings) state.ai.settings.effort = cfg.effort;
      }
      if (typeof cfg.thinking === 'boolean') {
        agentFlags.thinking = cfg.thinking;
        if (state.ai?.settings) state.ai.settings.thinkingEnabled = cfg.thinking;
      }
      if (typeof cfg.brainstorm === 'boolean') {
        agentFlags.brainstorm = cfg.brainstorm;
        if (state.ai?.settings) state.ai.settings.brainstormEnabled = cfg.brainstorm;
      }
      if (typeof cfg.ultracode === 'boolean') {
        agentFlags.ultracode = cfg.ultracode;
        if (state.ai?.settings) state.ai.settings.ultracodeEnabled = cfg.ultracode;
      }
      if (cfg.model && typeof cfg.model === 'string' && state.ai) {
        const localModel = localStorage.getItem('orbital_model');
        if (!localModel) {
          setActiveModel(state.ai.provider || 'ollama', cfg.model);
        }
      }
      if (typeof cfg.advanced_slash_commands === 'boolean') {
        localStorage.setItem('orbital_advanced_slash_commands', String(cfg.advanced_slash_commands));
      }
      if (typeof cfg.ram_cache_enabled === 'boolean') {
        localStorage.setItem('orbital_ram_cache_enabled', String(cfg.ram_cache_enabled));
        if (state.ai?.settings) state.ai.settings.ramCacheEnabled = cfg.ram_cache_enabled;
      }
      if (Number.isFinite(Number(cfg.ram_cache_gb))) {
        localStorage.setItem('orbital_ram_cache_gb', String(cfg.ram_cache_gb));
        if (state.ai?.settings) state.ai.settings.ramCacheGb = Number(cfg.ram_cache_gb);
      }
      if (state.ai) {
        state.ai.parallelAgents = state.ai.parallelAgents || { enabled: true, maxConcurrency: 3, modelRouting: 'auto', contextIsolation: true };
        if (typeof cfg.parallel_agents_enabled === 'boolean') {
          state.ai.parallelAgents.enabled = cfg.parallel_agents_enabled;
        }
        if ([2, 3, 4].includes(Number(cfg.parallel_max_concurrency))) {
          state.ai.parallelAgents.maxConcurrency = Number(cfg.parallel_max_concurrency);
        }
        if (cfg.parallel_model_routing === 'auto' || cfg.parallel_model_routing === 'primary') {
          state.ai.parallelAgents.modelRouting = cfg.parallel_model_routing;
        }
        if (typeof cfg.parallel_context_isolation === 'boolean') {
          state.ai.parallelAgents.contextIsolation = cfg.parallel_context_isolation;
        }
        try {
          localStorage.setItem('orbital_parallel_agents', JSON.stringify(state.ai.parallelAgents));
        } catch (_) {}
      }
      if (cfg.speculative && typeof cfg.speculative === 'object' && state.ai) {
        state.ai.speculative = {
          enabled: Boolean(cfg.speculative.enabled),
          autoSet: cfg.speculative.auto_set !== false,
          draftModel: String(cfg.speculative.draft_model || cfg.speculative.draftModel || ''),
          verifierModel: String(cfg.speculative.verifier_model || cfg.speculative.verifierModel || ''),
        };
        try {
          localStorage.setItem('orbital_speculative_streaming', JSON.stringify(state.ai.speculative));
        } catch (_) {}
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('orbital:speculative-updated', { detail: { ...state.ai.speculative } }));
        }
      }
      const ramEnabled = localStorage.getItem('orbital_ram_cache_enabled') === 'true';
      const ramGb = Number(localStorage.getItem('orbital_ram_cache_gb') || 1);
      if (state.ai?.settings) {
        state.ai.settings.ramCacheEnabled = ramEnabled;
        state.ai.settings.ramCacheGb = ramGb;
      }
      await invoke('configure_ram_context_cache', {
        enabled: ramEnabled,
        allocGb: ramGb,
      }).catch((e) => console.warn('[OrbitalX] configure_ram_context_cache failed:', e));
      await reconcileInstalledModelsWithOllama();
    } else {
      // Auto-recommend and enable High-RAM cache if >= 20 GB RAM on first boot
      try {
        const hw = await invoke('get_system_ram_info');
        if (hw && Number(hw.totalRamGb) >= 20 && localStorage.getItem('orbital_ram_cache_enabled') === null) {
          const recGb = Number(hw.recommendedPoolGb || 2);
          localStorage.setItem('orbital_ram_cache_enabled', 'true');
          localStorage.setItem('orbital_ram_cache_gb', String(recGb));
          if (state.ai?.settings) {
            state.ai.settings.ramCacheEnabled = true;
            state.ai.settings.ramCacheGb = recGb;
          }
          await invoke('configure_ram_context_cache', { enabled: true, allocGb: recGb }).catch((e) => console.warn('[OrbitalX] configure_ram_context_cache failed:', e));
          await saveGlobalAgentConfig({ ram_cache_enabled: true, ram_cache_gb: recGb });
        } else {
          const ramEnabled = localStorage.getItem('orbital_ram_cache_enabled') === 'true';
          const ramGb = Number(localStorage.getItem('orbital_ram_cache_gb') || 1);
          if (state.ai?.settings) {
            state.ai.settings.ramCacheEnabled = ramEnabled;
            state.ai.settings.ramCacheGb = ramGb;
          }
          await invoke('configure_ram_context_cache', { enabled: ramEnabled, allocGb: ramGb }).catch((e) => console.warn('[OrbitalX] configure_ram_context_cache failed:', e));
        }
      } catch (_) {}
      await reconcileInstalledModelsWithOllama();
    }
  } catch (_) {}
}

export function setAgentFlags(flags = {}) {
  if (flags.effort !== undefined) {
    agentFlags.effort = flags.effort;
    if (state.ai?.settings) state.ai.settings.effort = flags.effort;
  }
  if (flags.thinking !== undefined) {
    agentFlags.thinking = flags.thinking;
    if (state.ai?.settings) state.ai.settings.thinkingEnabled = flags.thinking;
  }
  if (flags.brainstorm !== undefined) {
    agentFlags.brainstorm = flags.brainstorm;
    if (state.ai?.settings) state.ai.settings.brainstormEnabled = flags.brainstorm;
  }
  if (flags.ultracode !== undefined) {
    agentFlags.ultracode = flags.ultracode;
    if (state.ai?.settings) state.ai.settings.ultracodeEnabled = flags.ultracode;
  }
  saveGlobalAgentConfig();
}

export function stopAgentTurn() {
  cancelAllActiveSubagents().catch((e) => console.warn('[OrbitalX] cancelAllActiveSubagents failed:', e));
  if (activeTurnId) {
    invoke('cancel_agent_operation', { opId: activeTurnId }).catch(() => {});
  }
  isLoopRunning = false;
  if (activeTurnCard) {
    activeTurnCard.resolveToolPreviews?.('cancelled');
    activeTurnCard.stopPhaseTicker?.('Stopped', false);
  }
  agentStateMachine.transition(AGENT_STATES.ABORTED);
  setAgentBusy(false);
}

export function initAgent() {
  const configReadyPromise = loadGlobalAgentConfig().then(() => {
    const activeMsgs = state.conversation.filter(m => !m._ephemeral && !m._compactedOut);
    updateContextMeter(estimateMessagesTokens(activeMsgs), getEffectiveNumCtx(), null);
  }).catch(() => {});
  const sendBtn = document.getElementById('btn-agent-send');
  const stopBtn = document.getElementById('btn-agent-stop');
  const inputElem = document.getElementById('agent-input');
  const clearBtn = document.getElementById('btn-clear-chat');

  // Relative timestamp updater every 60 seconds
  if (!timestampIntervalId) {
    timestampIntervalId = setInterval(updateAllTimelineTimestamps, 60000);
  }

  // Mode cycling is handled by the header mode pill (Alt+M).

  // Tiny context ring next to Send — click to toggle the Apple-style Context Popover
  const ctxRing = document.getElementById('composer-context-ring');
  const ctxPopover = document.getElementById('composer-context-popover');
  if (ctxRing && ctxPopover) {
    ctxRing.addEventListener('click', (e) => {
      e.stopPropagation();
      const isVisible = ctxPopover.style.display !== 'none';
      ctxPopover.style.display = isVisible ? 'none' : 'flex';
      if (!isVisible) {
        updateContextMeter(null, getEffectiveNumCtx(), null);
      }
    });

    document.getElementById('popover-btn-compact')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      ctxPopover.style.display = 'none';
      await compactAgentContext(false, { sessionId: 'active', taskPlan: null, modifiedFiles: [] });
    });

    document.getElementById('popover-btn-stash-ram')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const res = await invoke('stash_and_clear_ram_context');
        const count = res?.report?.chunksWritten ?? res?.purgedChunks ?? 0;
        showToast(`Stashed ${count} RAM chunks to Knowledge Dir (0.0 MB in RAM)`, 'success');
        updateContextMeter(null, getEffectiveNumCtx(), null);
        window.dispatchEvent(new CustomEvent('orbital:ram-cache-updated'));
      } catch (err) {
        showToast(`RAM stash failed: ${err}`, 'error');
      }
    });

    document.getElementById('popover-btn-clear-ram')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await invoke('clear_ram_context_cache');
        showToast('Cleared RAM context pool (0.0 MB)', 'info');
        updateContextMeter(null, getEffectiveNumCtx(), null);
        window.dispatchEvent(new CustomEvent('orbital:ram-cache-updated'));
      } catch (err) {
        showToast(`RAM clear failed: ${err}`, 'error');
      }
    });

    document.getElementById('popover-btn-clear')?.addEventListener('click', (e) => {
      e.stopPropagation();
      ctxPopover.style.display = 'none';
      clearContextWindow();
    });

    // Quick Starter Cards delegation
    document.getElementById('agent-timeline')?.addEventListener('click', (e) => {
      const card = e.target.closest('.chat-starter-card');
      if (!card) return;
      const prompt = card.dataset.prompt;
      if (prompt && inputElem) {
        inputElem.value = prompt;
        inputElem.focus();
        inputElem.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });

    // Ask vs Chat Mode Switcher
    document.getElementById('btn-mode-ask')?.addEventListener('click', () => switchComposerMode('ask'));
    document.getElementById('btn-mode-chat')?.addEventListener('click', () => switchComposerMode('chat'));

    document.getElementById('popover-btn-dashboard')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ctxPopover.style.display = 'none';
      const dashboard = document.getElementById('modal-usage-dashboard');
      if (dashboard) dashboard.style.display = 'flex';
    });

    document.addEventListener('click', (e) => {
      if (!ctxPopover.contains(e.target) && !ctxRing.contains(e.target)) {
        ctxPopover.style.display = 'none';
      }
    });
  }

  // Scroll to bottom button wiring
  const scrollBottomBtn = document.getElementById('btn-chat-scroll-bottom');
  const scrollBottomIndicator = document.getElementById('scroll-bottom-indicator');
  const scrollBottomLabel = document.getElementById('scroll-bottom-label');
  const chatTimeline = document.getElementById('agent-timeline');

  if (scrollBottomBtn && chatTimeline) {
    const handleScroll = () => {
      const distFromBottom = chatTimeline.scrollHeight - chatTimeline.scrollTop - chatTimeline.clientHeight;
      if (distFromBottom >= 80) {
        scrollBottomBtn.style.display = 'inline-flex';
      } else if (distFromBottom < 80) {
        scrollBottomBtn.style.display = 'none';
        if (scrollBottomIndicator) scrollBottomIndicator.style.display = 'none';
        if (scrollBottomLabel) scrollBottomLabel.textContent = 'Latest';
      }
    };

    chatTimeline.addEventListener('scroll', handleScroll, { passive: true });

    scrollBottomBtn.addEventListener('click', () => {
      resetTimelineAutoScrollLock();
      chatTimeline.scrollTo({ top: chatTimeline.scrollHeight, behavior: 'smooth' });
      scrollBottomBtn.style.display = 'none';
      if (scrollBottomIndicator) scrollBottomIndicator.style.display = 'none';
      if (scrollBottomLabel) scrollBottomLabel.textContent = 'Latest';
    });
  }

  // Live token estimate counter in composer actions row
  let tokenCounter = document.getElementById('composer-token-counter');
  if (!tokenCounter && inputElem) {
    tokenCounter = document.createElement('span');
    tokenCounter.id = 'composer-token-counter';
    tokenCounter.className = 'composer-token-counter';
    const actionsRow = document.querySelector('.composer-actions');
    const ring = document.getElementById('composer-context-ring');
    if (actionsRow && ring) {
      actionsRow.insertBefore(tokenCounter, ring);
    } else {
      inputElem.insertAdjacentElement('afterend', tokenCounter);
    }
  }
  updateTokenEstimate(inputElem?.value || '');

  // Quick Action Chips
  document.getElementById('chip-plan')?.addEventListener('click', () => {
    inputElem.value = "/plan ";
    updateTokenEstimate(inputElem.value);
    inputElem.focus();
  });

  document.getElementById('chip-explain')?.addEventListener('click', () => {
    inputElem.value = "Explain the architecture, structure, and entrypoints of this workspace.";
    updateTokenEstimate(inputElem.value);
    handleSend();
  });

  document.getElementById('chip-validate')?.addEventListener('click', () => {
    inputElem.value = "Run the project test suite and validate that all checks pass.";
    updateTokenEstimate(inputElem.value);
    handleSend();
  });

  document.getElementById('chip-verify-build')?.addEventListener('click', () => {
    inputElem.value = "Validate project build and verify code correctness.";
    updateTokenEstimate(inputElem.value);
    handleSend();
  });

  document.getElementById('chip-tag-codebase')?.addEventListener('click', () => {
    const cur = inputElem.value.trim();
    if (!cur.includes('@codebase') && !cur.includes('@workspace')) {
      inputElem.value = cur ? `@codebase ${cur}` : '@codebase Review codebase architecture and project status';
    }
    updateTokenEstimate(inputElem.value);
    handleSend();
  });

  document.getElementById('chip-tag-graph')?.addEventListener('click', () => {
    const cur = inputElem.value.trim();
    if (!cur.includes('@graph')) {
      inputElem.value = cur ? `@graph ${cur}` : '@graph Query semantic symbols and cross-file dependencies';
    }
    updateTokenEstimate(inputElem.value);
    inputElem.focus();
  });

  document.getElementById('chip-review')?.addEventListener('click', () => {
    document.getElementById('btn-review-changes')?.click();
  });

  document.getElementById('chip-undo')?.addEventListener('click', async () => {
    try {
      const res = await invoke('undo_agent_change');
      appendTimelineCard('assistant', `↩️ ${res}`);
    } catch (e) {
      showToast("Undo failed: " + e, 'error');
    }
  });

  // Context button (@)
  document.getElementById('btn-composer-context')?.addEventListener('click', async () => {
    const activeTab = state.editor.tabs.find(t => t.id === state.editor.activeTabId);
    if (activeTab) {
      inputElem.value = `@${activeTab.name} ` + inputElem.value;
      updateTokenEstimate(inputElem.value);
      inputElem.focus();
    } else {
      const filename = await showInputDialog("Attach File", "e.g. src/main.rs");
      if (filename) {
        inputElem.value = `@${filename} ` + inputElem.value;
        updateTokenEstimate(inputElem.value);
        inputElem.focus();
      }
    }
  });

  // I7: Chat / Checkpoints tab switcher in the agent panel
  initAgentPanelTabs();

  // FIX 5: drag & drop files into the chat
  initChatDropZone();
  initComposerBindings({ sendBtn, stopBtn, inputElem, isBusyFn: () => isLoopRunning });
  ensureLiveBashListener();

  if (stopBtn) {
    stopBtn.addEventListener('click', async () => {
      isLoopRunning = false;
      runtimeState.wasCancelledByUser = true;
      cancelAllActiveSubagents().catch((e) => console.warn('[OrbitalX] cancelAllActiveSubagents failed:', e));
      setAgentBusy(false);
      removeLiveActivityBar();
      if (activeTurnId) {
        try {
          await invoke('cancel_agent_operation', { opId: activeTurnId });
        } catch (e) {
          console.warn('Cancel failed:', e);
        }
      }
      if (state.orchestrator.activePlan && state.orchestrator.activePlan.status === 'in_progress') {
        state.orchestrator.activePlan.status = 'cancelled';
        persistPlanState(null);
      }
      if (activeTurnCard) {
        const cardRef = activeTurnCard.card;
        activeTurnCard.finalize('*(stopped)*');
        if (cardRef) {
          const textSnapshot = cardRef.querySelector('.timeline-card-body')?.innerText || '';
          attachMessageActions(cardRef, {
            role: 'assistant',
            messageId: cardRef.dataset.mid || newMessageId(),
            getText: () => textSnapshot,
          });
        }
        activeTurnCard = null;
        runtimeState.activeTurnCard = null;
      }
      updateStatusBarAgentStatus('Stopped by User');
      appendTimelineCard('assistant', '⏹️ Stopped by User.');
      appendAgentChangedFilesSummaryCard('cancelled');
    });
  }

  document.getElementById('task-sticky-view-btn')?.addEventListener('click', openTaskListModal);
  document.querySelector('#composer-task-sticky-bar .task-sticky-left')?.addEventListener('click', openTaskListModal);
  document.getElementById('chip-task-list')?.addEventListener('click', openTaskListModal);

  const stickyCancelBtn = document.getElementById('task-sticky-cancel-btn');
  if (stickyCancelBtn) {
    stickyCancelBtn.addEventListener('click', async () => {
      isLoopRunning = false;
      cancelAllActiveSubagents().catch((e) => console.warn('[OrbitalX] cancelAllActiveSubagents failed:', e));
      setAgentBusy(false);
      removeLiveActivityBar();
      hideStickyTaskProgress();
      if (activeTurnId) {
        try {
          await invoke('cancel_agent_operation', { opId: activeTurnId });
        } catch (e) {
          console.warn('Cancel failed:', e);
        }
      }
      if (state.orchestrator.activePlan && state.orchestrator.activePlan.status === 'in_progress') {
        state.orchestrator.activePlan.status = 'cancelled';
        persistPlanState(null);
      }
      updateStatusBarAgentStatus();
      appendTimelineCard('assistant', '🛑 Task cancelled by user.');
      appendAgentChangedFilesSummaryCard('cancelled');
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      clearAgentContext();
    });
  }
  document.getElementById('btn-clear-agent-context')?.addEventListener('click', () => {
    clearAgentContext();
  });
  document.getElementById('btn-compact-context')?.addEventListener('click', async () => {
    await compactAgentContext(false, { sessionId: 'active', taskPlan: null, modifiedFiles: [] });
  });
  return configReadyPromise;
}


export function beginEditUserMessage(messageId) {
  const idx = state.conversation.findIndex(m => m.mid === messageId && m.role === 'user');
  if (idx === -1) return;
  const card = document.querySelector(`.timeline-card[data-mid="${messageId}"]`);
  if (!card) return;
  const body = card.querySelector('.timeline-card-body');
  if (!body || card.querySelector('.edit-area')) return;

  const original = state.conversation[idx].content;
  const area = document.createElement('div');
  area.className = 'edit-area';
  area.style.cssText = 'margin-top: 6px;';
  area.innerHTML = `
    <textarea class="input-text" style="width: 100%; min-height: 64px; font-size: 12px; resize: vertical;">${escapeHtml(original)}</textarea>
    <div style="display: flex; gap: 6px; margin-top: 4px; justify-content: flex-end;">
      <button class="btn btn-secondary btn-sm" data-x="cancel">Cancel</button>
      <button class="btn btn-primary btn-sm" data-x="submit">Save & Re-run</button>
    </div>
  `;
  body.style.display = 'none';
  body.after(area);
  const ta = area.querySelector('textarea');
  ta.focus();

  area.querySelector('[data-x="cancel"]').addEventListener('click', () => {
    area.remove();
    body.style.display = '';
  });
  area.querySelector('[data-x="submit"]').addEventListener('click', async () => {
    const newText = ta.value.trim();
    if (!newText) return;
    // Truncate conversation after this message (inclusive) and re-send
    state.conversation = state.conversation.slice(0, idx);
    // Rewind timeline UI to match: remove all cards after this one
    const timeline = document.getElementById('agent-timeline');
    if (timeline) {
      let el = card.nextElementSibling;
      while (el) { const next = el.nextElementSibling; el.remove(); el = next; }
      card.remove();
    }
    import('../components/chat-sessions.js').then(m => m.saveActiveSession());
    const enriched = await resolveFileMentions(newText);
    appendTimelineCard('user', newText);
    state.conversation.push({ role: 'user', content: enriched, timestamp: Date.now(), mid: newMessageId() });
    import('../components/chat-sessions.js').then(m => m.saveActiveSession());
    isLoopRunning = true;
    setAgentBusy(true);
    try {
      await runAgentLoop(enriched);
    } catch (err) {
      displayOrbitalError(err);
    } finally {
      isLoopRunning = false;
      setAgentBusy(false);
      updateStatusBarAgentStatus();
    }
  });
}

// Regenerate: drop this assistant message + preceding user, re-send
export function regenerateFromAssistant(messageId) {
  const idx = state.conversation.findIndex(m => m.mid === messageId && m.role === 'assistant');
  if (idx === -1 || isLoopRunning) return;
  const prevUserIdx = (() => {
    for (let i = idx - 1; i >= 0; i--) if (state.conversation[i].role === 'user') return i;
    return -1;
  })();
  if (prevUserIdx === -1) return;
  const userText = state.conversation[prevUserIdx].content;

  // Remove the assistant card + everything after from UI
  const card = document.querySelector(`.timeline-card[data-mid="${messageId}"]`);
  if (card) {
    const timeline = document.getElementById('agent-timeline');
    let el = card.nextElementSibling;
    while (el) { const next = el.nextElementSibling; el.remove(); el = next; }
    card.remove();
  }
  state.conversation = state.conversation.slice(0, prevUserIdx);
  import('../components/chat-sessions.js').then(m => m.saveActiveSession());

  state.conversation.push({ role: 'user', content: userText, timestamp: Date.now(), mid: newMessageId() });
  resetActiveEvidenceLedger();
  isLoopRunning = true;
  setAgentBusy(true);
  runAgentLoop(userText)
    .catch(err => appendTimelineCard('assistant', `❌ Error: ${err}`))
    .finally(() => { isLoopRunning = false; setAgentBusy(false); updateStatusBarAgentStatus(); });
}

export { MODE_DESCRIPTIONS };


export async function switchMode(newMode) {
  if (String(newMode || '').toLowerCase() === 'ask') {
    switchComposerMode('ask');
    return;
  }
  const normalizedMode = ['agent_pro', 'dev', 'user'].includes(newMode) ? newMode : 'dev';
  // H6: leaving Agent Pro mid-task stops the agent — confirm first
  if (state.agentMode === 'agent_pro' && normalizedMode !== 'agent_pro' && isLoopRunning) {
    if (!(await showConfirmDialog('Mode Change', `Are you sure? The agent will stop when switching from Agent Pro to ${normalizedMode === 'dev' ? 'Dev' : 'User'} mode.`, 'Switch Mode'))) {
      return;
    }
  }
  state.agentMode = normalizedMode;
  invoke('set_active_agent_mode', { mode: normalizedMode })
    .catch((e) => console.warn('[Mode Sync] set_active_agent_mode failed:', e));
  try {
    localStorage.setItem('orbital_last_exec_mode', normalizedMode);
    localStorage.setItem('orbital_mode', normalizedMode);
    localStorage.setItem('orbital_mode_changed_at', new Date().toISOString());
  } catch (err) { /* quota */ }
  persistState();

  updateModeTooltip();

  const headerPill = document.getElementById('header-mode-pill');
  const headerText = document.getElementById('header-mode-text');

  if (headerPill) headerPill.setAttribute('class', 'mode-pill ' + normalizedMode);
  if (headerText) headerText.textContent = getModeDisplayName(normalizedMode).toUpperCase();

  // Sync active option in the Mode Switcher dropdown
  document.querySelectorAll('#mode-switcher-dropdown .mode-option').forEach(opt => {
    opt.classList.toggle('active', opt.dataset.mode === normalizedMode);
  });

  // Update greeting ready card in timeline if present
  const readyCardBody = document.querySelector('#agent-timeline .timeline-card.assistant-msg .timeline-card-body');
  if (readyCardBody && readyCardBody.textContent.includes('Orbital X is connected and ready')) {
    const desc = normalizedMode === 'agent_pro'
      ? 'Autonomous execution runs without approval cards; destructive actions still prompt.'
      : (normalizedMode === 'user'
        ? 'Safest mode — every tool call, file edit, and command will prompt you for approval.'
        : 'Routine inspections run smoothly; file edits and commands will prompt you with an Approval Card.');
    readyCardBody.innerHTML = `Orbital X is connected and ready. You are in <strong>${getModeDisplayName(normalizedMode)} Mode</strong>. ${desc}`;
  }

  if (!isLoopRunning) {
    updateStatusBarAgentStatus(getModeDisplayName(normalizedMode));
  }

  notify('modeChanged', newMode);
}


export async function interruptAndSendImmediate(promptText) {
  showToast('⚡ Steering agent with immediate directive…', 'info', 2200);
  isLoopRunning = false;
  cancelAllActiveSubagents().catch((e) => console.warn('[OrbitalX] cancelAllActiveSubagents failed:', e));
  if (activeTurnId) {
    try {
      await invoke('cancel_agent_operation', { opId: activeTurnId });
    } catch (_) {}
  }
  if (activeTurnCard) {
    activeTurnCard.finalize('*(Task redirected by user directive)*');
    activeTurnCard = null;
  runtimeState.activeTurnCard = null;
    runtimeState.activeTurnCard = null;
  }
  const timeline = document.getElementById('agent-timeline');
  if (timeline) {
    const divider = document.createElement('div');
    divider.className = 'timeline-compact-divider';
    divider.innerHTML = `
      <div class="compact-divider-line"></div>
      <div class="compact-divider-badge" style="color: var(--accent-orange); border-color: rgba(251, 146, 60, 0.4);">
        <span>⚡ Interrupted by priority user message</span>
      </div>
      <div class="compact-divider-line"></div>
    `;
    timeline.appendChild(divider);
  }

  const now = Date.now();
  const userMid = newMessageId();
  const currentImages = pendingImages.map(img => img.dataUrl || img.base64);
  clearImages();

  // Save prompt to history
  const trimmedPrompt = (promptText || '').trim();
  if (trimmedPrompt && (promptHistory.length === 0 || promptHistory[promptHistory.length - 1] !== trimmedPrompt)) {
    promptHistory.push(trimmedPrompt);
    if (promptHistory.length > 50) promptHistory.shift();
  }
  promptHistoryIndex = -1;
  currentPromptDraft = '';

  appendTimelineCard('user', promptText, now, { messageId: userMid, images: currentImages });
  state.conversation.push({ role: 'user', content: promptText, timestamp: now, mid: userMid });

  setTimeout(async () => {
    isLoopRunning = true;
    setAgentBusy(true);
    try {
      await runAgentLoop(promptText);
    } catch (err) {
      console.error("Agent error on immediate directive:", err);
      displayOrbitalError(err);
    } finally {
      isLoopRunning = false;
      setAgentBusy(false);
      updateStatusBarAgentStatus();
      processNextQueuedMessage();
    }
  }, 250);
}

export function processNextQueuedMessage() {
  if (agentMessageQueue.length === 0) {
    renderQueuedMessagesTray();
    return;
  }
  const next = agentMessageQueue.shift();
  renderQueuedMessagesTray();

  setTimeout(async () => {
    appendTimelineCard('user', next.promptText, next.timestamp, { images: next.images });
    state.conversation.push({ role: 'user', content: next.promptText, timestamp: next.timestamp, mid: newMessageId() });
    isLoopRunning = true;
    setAgentBusy(true);
    try {
      await runAgentLoop(next.promptText);
    } catch (err) {
      console.error("Agent error on queued message:", err);
      displayOrbitalError(err);
    } finally {
      isLoopRunning = false;
      setAgentBusy(false);
      updateStatusBarAgentStatus();
      processNextQueuedMessage();
    }
  }, 350);
}

export async function handleSend() {
  const inputElem = document.getElementById('agent-input');
  if (!inputElem) return;

  let promptText = inputElem.value.trim();
  if (!promptText) return;

  // If agent is in flight, handle according to user's queued messages setting
  if (isLoopRunning) {
    const queueMode = state.settings?.queuedMessagesMode || 'queue';
    inputElem.value = '';
    inputElem.style.height = 'auto';
    updateTokenEstimate('');
    updateSendButtonState();

    if (queueMode === 'queue') {
      queueAgentMessage(promptText);
      return;
    } else {
      await interruptAndSendImmediate(promptText);
      return;
    }
  }

  // H3: expand slash commands & direct skill commands (including `npx skills add ...`)
  let explicitSkillIds = consumePendingSkills();
  const isNpxSkillsAdd = /^\s*(?:npx\s+)?skills\s+add\s+/i.test(promptText);
  if (promptText.startsWith('/') || isNpxSkillsAdd) {
    const trimmedCmd = promptText.trim();
    const [firstTok, ...restToks] = trimmedCmd.split(/\s+/);
    const cmdLower = firstTok.toLowerCase();

    if (cmdLower === '/install-skill' || isNpxSkillsAdd) {
      const targetUrl = isNpxSkillsAdd ? trimmedCmd : restToks.join(' ').trim();
      if (!targetUrl) {
        showToast('Usage: /install-skill <github-url, owner/repo, or npx skills add ...>', 'warning', 3000);
        return;
      }
      inputElem.value = '';
      inputElem.style.height = 'auto';
      updateTokenEstimate('');
      appendTimelineCard('user', trimmedCmd, Date.now(), { messageId: newMessageId() });
      try {
        showToast('Discovering & fetching SKILL.md from GitHub…', 'info', 2800);
        const res = await invoke('skills_install_from_url', { url: targetUrl });
        if (res && res.success !== false) {
          const { refreshSkills, renderSkillsPanel } = await import('../components/skills.js');
          await refreshSkills();
          renderSkillsPanel();

          const companionNote = res.companionFilesCount > 0
            ? `\n• Indexed **${res.companionFilesCount}** companion reference/script files for local models.`
            : '';
          const moreSkills = Array.isArray(res.discoveredSkills) && res.discoveredSkills.length > 0
            ? `\n\n**More skills found in this repository:**\n` +
              res.discoveredSkills.map(s => `• \`${s.id}\` — install with \`/install-skill ${s.url}\``).join('\n')
            : '';

          appendTimelineCard(
            'assistant',
            `✓ Installed skill **${res.name || res.id}** (\`${res.id}\` v${res.version || '1.0.0'}).${companionNote}\n\nRun it anytime with \`/skill ${res.id} <your task>\` or \`@skill:${res.id}\`.${moreSkills}`,
            Date.now(),
            { messageId: newMessageId() }
          );
          import('../editor/monaco.js').then(m => m.openSkillDocTab(res));
        } else {
          appendTimelineCard('assistant', `Failed to install skill: ${res?.error || 'Unknown error'}`, Date.now(), { messageId: newMessageId() });
        }
      } catch (e) {
        appendTimelineCard('assistant', `Skill install error: ${e}`, Date.now(), { messageId: newMessageId() });
      }
      return;
    }

    if (cmdLower === '/skill') {
      const skillArg = (restToks[0] || '').trim();
      const taskArg = restToks.slice(1).join(' ').trim();
      if (!skillArg) {
        showToast('Usage: /skill <skill-id-or-name> [task]', 'warning', 3000);
        return;
      }
      const { getInstalledSkills, refreshSkills } = await import('../components/skills.js');
      let installed = getInstalledSkills();
      if (!installed.length) {
        await refreshSkills();
        installed = getInstalledSkills();
      }
      const needle = skillArg.toLowerCase();
      const matched = installed.find(
        s => String(s.id || '').toLowerCase() === needle || String(s.name || '').toLowerCase() === needle
      ) || installed.find(
        s => String(s.id || '').toLowerCase().includes(needle) || String(s.name || '').toLowerCase().includes(needle)
      );
      if (!matched) {
        const available = installed.slice(0, 6).map(s => s.id).join(', ') || 'none';
        showToast(`Skill "${skillArg}" not found. Installed: ${available}`, 'warning', 4000);
        return;
      }
      explicitSkillIds = [matched.id];
      promptText = taskArg
        ? `[Skill: ${matched.name}] ${taskArg}`
        : `Execute the "${matched.name}" skill protocol on the active file and workspace.`;
      showToast(`⚡ Activated skill: ${matched.name}`, 'success', 2000);
    } else {
      let expanded = expandSlashCommand(promptText);
      if (!expanded) {
        try {
          const { refreshSkills } = await import('../components/skills.js');
          await refreshSkills();
          expanded = expandSlashCommand(promptText);
        } catch (_) {}
      }
      if (expanded && expanded.handler) {
        inputElem.value = '';
        inputElem.style.height = 'auto';
        updateTokenEstimate('');
        await executeSlashCommandHandler(expanded, inputElem);
        return;
      }
      if (expanded && Array.isArray(expanded.explicitSkillIds) && expanded.explicitSkillIds.length > 0) {
        explicitSkillIds = expanded.explicitSkillIds;
        promptText = expanded.text;
        showToast(`⚡ Activated skill: ${explicitSkillIds[0]}`, 'success', 2000);
      } else if (expanded && !expanded.passthrough) {
        promptText = expanded.text;
      } else if (!expanded) {
        showToast('Unknown slash command — type / to browse available commands', 'info', 2600);
        return;
      }
    }
  }

  // Vision capability check for image attachments
  const hasImages = pendingImages.length > 0;
  if (hasImages && !isVisionCapableModel(state.ai?.provider, state.ai?.model)) {
    displayOrbitalError(`Active model "${state.ai?.model || 'default'}" does not support vision input`, { visionRequired: true });
    return;
  }

  inputElem.value = '';
  inputElem.style.height = 'auto';
  updateTokenEstimate('');
  const now = Date.now();
  const userMid = newMessageId();

  // Capture attached image thumbnails for rendering in user message card
  const currentImages = pendingImages.map(img => img.dataUrl || img.base64);
  appendTimelineCard('user', promptText, now, { messageId: userMid, images: currentImages });

  // H5: append any queued context attachments
  let attachmentBlock = '';
  try {
    attachmentBlock = await attachmentsToContextBlock();
  } catch (e) { console.warn('Attachment packing failed:', e); }

  // Resolve @file mentions into real attached file content for the model
  let enrichedPrompt = promptText;
  try {
    enrichedPrompt = await resolveFileMentions(promptText);
  } catch (e) {
    console.warn('File mention resolution failed:', e);
  }
  if (attachmentBlock) {
    enrichedPrompt += attachmentBlock;
    clearAttachments();
  }

  const userMsg = {
    role: 'user',
    content: enrichedPrompt,
    timestamp: now,
    mid: userMid,
  };
  if (hasImages) {
    userMsg.images = pendingImages.map(img => img.base64);
    clearImages();
  }
  state.conversation.push(userMsg);

  // Record user instruction/decision in execution memory so the model never re-asks questions
  activeExecutionMemory.userDecisions.push({
    text: promptText,
    timestamp: now
  });
  if (activeExecutionMemory.userDecisions.length > 10) {
    activeExecutionMemory.userDecisions = activeExecutionMemory.userDecisions.slice(-10);
  }

  // Sync to active chat session
  import('../components/chat-sessions.js').then(m => m.saveActiveSession());

  isLoopRunning = true;
  setAgentBusy(true);

  // Time-Travel Agent Journal: Record turn inception
  invoke('record_agent_turn_start', { turnId: userMid, prompt: promptText }).catch(() => {});

  try {
    // If the prompt explicitly asks to write/create code in a file, enrich prompt with directive
    let effectivePrompt = promptText;
    if (state.ai?.interactionType !== 'ask' && state.agentMode !== 'ask') {
      const isFileWriteRequest = /\b(write|create|save|put|add|generate|make|build|implement|code)\b/i.test(promptText);
      if (isFileWriteRequest && !effectivePrompt.includes('write_file')) {
        effectivePrompt += ' (Instruction: You must use the write_file tool to write this file directly to disk. Do not output code into chat without saving to file.)';
      }
    }

    if (isComplexRequest(promptText)) {
      await generateAndPresentPlan(promptText);
    } else {
      await runAgentLoop(effectivePrompt, null, null, explicitSkillIds);
    }
  } catch (err) {
    console.error("Agent error:", err);
    displayOrbitalError(err);
  } finally {
    isLoopRunning = false;
    setAgentBusy(false);
    updateStatusBarAgentStatus();
    // Time-Travel Agent Journal: Record turn completion & VFS multi-file snapshot
    invoke('record_agent_turn_end', { turnId: userMid }).catch((e) => console.warn('[OrbitalX] record_agent_turn_end failed:', e));
    import('../components/chat-sessions.js').then(m => m.saveActiveSession());
    import('../components/usage.js').then(m => m.loadAndRenderUsage(false));
    onAgentTurnCompleted();
    processNextQueuedMessage();
  }
}

// ==========================================================================
// H3: slash commands + @ file picker  |  H5: context attachments
// ==========================================================================


export async function dispatchAgentTurn(messages, { onToken, onStatus, onToolArgDelta, modelOverride, allowedTools, turnId: customTurnId, isSubagent = false, signal = null } = {}) {
  const provider = state.ai.provider;
  const model = modelOverride || state.ai.model || state.ai.defaultModels[provider];
  const apiKey = state.ai.keys[provider] || '';
  const baseUrl = provider === 'ollama'
    ? state.ai.endpoint
    : (provider === 'openai' && state.ai.openaiBaseUrl ? state.ai.openaiBaseUrl : null);

  const s = state.ai.settings || {};
  const tempRaw = parseFloat(s.temperature);
  const npRaw = parseInt(s.numPredict, 10);
  const numCtx = getEffectiveNumCtx();
  const evidenceLedger = getActiveEvidenceLedger();

  // Agent flag state (set by slash palette / composer) — merged with settings
  const flags = getAgentFlags();
  const rawThinking = flags.thinking ?? s.thinkingEnabled;
  const thinkingBool =
    typeof rawThinking === 'string'
      ? rawThinking !== 'off' && rawThinking !== 'false'
      : rawThinking;
  const effort =
    flags.effort ??
    (typeof rawThinking === 'string' && thinkingBool ? rawThinking : s.effort);
  const brainstorm = flags.brainstorm ?? s.brainstormEnabled;
  const ultracode = flags.ultracode ?? s.ultracodeEnabled;

  const options = {
    numCtx: provider === 'ollama' ? numCtx : undefined,
    keepAlive: provider === 'ollama' ? (s.keepAlive || '15m') : undefined,
    temperature: Number.isFinite(tempRaw) ? tempRaw : undefined,
    // Task 1: Enable agent to write long files without premature token cutoffs
    numPredict: Number.isFinite(npRaw) ? npRaw : 16384,
    // High-capacity pipeline flags (pass-through; undefined fields are dropped in JSON)
    effort: effort !== undefined ? effort : undefined,
    thinking: thinkingBool !== undefined ? Boolean(thinkingBool) : undefined,
    brainstorm: brainstorm !== undefined ? brainstorm : undefined,
    ultracode: ultracode !== undefined ? ultracode : undefined,
    allowedTools: Array.isArray(allowedTools) && allowedTools.length > 0 ? allowedTools : undefined,
  };

  const isSubagentTurn = Boolean(isSubagent);
  const turnId = customTurnId || (`${isSubagentTurn ? 'sub_' : 'turn_'}` + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
  if (isSubagentTurn) {
    activeSubagentOpIds.add(turnId);
  } else {
    activeTurnId = turnId;
  }

  const onAbort = () => {
    invoke('cancel_agent_operation', { opId: turnId }).catch((e) => console.warn('[OrbitalX] cancel_agent_operation failed:', e));
  };
  if (signal) {
    if (signal.aborted) {
      if (isSubagentTurn) activeSubagentOpIds.delete(turnId);
      else if (activeTurnId === turnId) activeTurnId = null;
      return { content: '', tool_calls: [], cancelled: true };
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  // Backend requires a channel argument on every dispatch (Tauri channels
  // cannot be optional); non-Ollama providers simply never emit events.
  const channel = await makeEventChannel();
  if (channel) {
    channel.onmessage = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'token' && onToken) onToken(ev.text || '');
      else if (ev.type === 'status' && onStatus) onStatus(ev.text || '');
      else if (ev.type === 'tool_arg_delta' && onToolArgDelta) onToolArgDelta(ev.name, ev.arguments);
    };
  }

  try {
    return await invoke('agent_dispatch_turn', {
      provider,
      apiKey,
      model,
      baseUrl,
      messages,
      options,
      turnId,
      onEvent: channel,
    });
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (isSubagentTurn) {
      activeSubagentOpIds.delete(turnId);
    } else if (activeTurnId === turnId) {
      activeTurnId = null;
    }
  }
}


export async function runAgentLoop(initialUserPrompt, activeTask = null, plan = null, explicitSkillIds = []) {
  const evidenceLedger = getActiveEvidenceLedger();
  const turnModifiedFiles = new Map();
  runtimeState.turnModifiedFiles = turnModifiedFiles;
  let iteration = 0;

  // Create persistent turn checkpoint before any tools execute
  try {
    const userMsgs = state.conversation.filter(m => m.role === 'user');
    const lastUserMsg = userMsgs[userMsgs.length - 1];
    const userMsgIdx = lastUserMsg ? state.conversation.lastIndexOf(lastUserMsg) : state.conversation.length;
    const preTurnConv = state.conversation.slice(0, Math.max(0, userMsgIdx));
    const sessionsMod = await import('../components/chat-sessions.js').catch(() => null);
    const activeSid = sessionsMod?.getActiveSession?.()?.id || 'default';
    const ckpt = await invoke('begin_turn_checkpoint', {
      sessionId: String(activeSid),
      messageId: String(lastUserMsg?.mid || newMessageId()),
      turnIndex: userMsgs.length,
      promptSummary: String(initialUserPrompt || '').slice(0, 140),
      conversationSnapshot: preTurnConv,
    });
    if (ckpt?.checkpoint_id && lastUserMsg) {
      lastUserMsg.checkpointId = ckpt.checkpoint_id;
      const cardEl = document.querySelector(`.timeline-card[data-mid="${lastUserMsg.mid}"]`);
      if (cardEl) cardEl.dataset.checkpointId = ckpt.checkpoint_id;
    }
  } catch (ckptErr) {
    console.warn('[OrbitalX] begin_turn_checkpoint warning:', ckptErr);
  }

  // High-capacity pipeline flags
  const flags = getAgentFlags();
  const isBrainstorm = flags.brainstorm === true;
  const isUltracode = flags.ultracode === true;

  // ultracode ON: deep multi-file loop — raise maxIterations to 150
  const maxIterations = isUltracode ? 150 : (parseInt(state.ai.settings?.maxIterations, 10) || 60);

  let hasSavedMemoryThisTurn = false;
  let noToolStallCount = 0;   // consecutive turns with content but no tool calls
  let emptyResponseCount = 0; // consecutive empty model responses (retry, then stop)
  let consecutiveErrors = 0;  // bounded failure recovery
  const numCtx = getEffectiveNumCtx();

  // I3: session telemetry for the HUD + summary card
  const sessionStats = { turns: 0, promptTokens: 0, completionTokens: 0, lastTps: null, toolCounts: {}, startedAt: Date.now() };
  // I5: smart routing — pick this run's specialist model once from the prompt
  const routedModel = pickRoutedModel(initialUserPrompt);

  // =========================================================================
  // TWO-TIER PROJECT MEMORY ARCHITECTURE (Token-Efficient for 8K Context)
  // Tier 1: Core Active Memory (Compact anchor pinned to every turn)
  // Tier 2: Information Directory Library (Librarian Indexer queried on demand)
  // =========================================================================
  const stackHint = state.workspace?.rootPath
    ? state.workspace.rootPath.split(/[\\/]/).pop()
    : 'Workspace';

  const activeTab = state.editor?.tabs?.find(t => t.id === state.editor.activeTabId);
  const recentActions = activeExecutionMemory.completedActions.slice(-6);
  const memoryContext = `\n\n## TIER 1: CORE ACTIVE MEMORY (Pinned Context Anchor):
- Working Directory: ${state.workspace.rootPath || 'None'} (${stackHint})
- Active Editor Tab: ${activeTab ? (activeTab.path || activeTab.name) : 'None'}
- Recent Work & Verified Progress:
${recentActions.map(a => `  • ${a}`).join('\n') || '  • Session ready. No prior actions in this turn.'}
- Anti-Loop Invariant: Completed tasks and files listed above are ALREADY DONE. Never re-write, re-scaffold, or repeat them. Proceed directly to the next pending step.
- TIER 2: Information Directory (Knowledge Library): Past iteration changelogs, architecture records, and historical library facts are indexed in the library. If you need historical context or past data without wasting your context window, call the tool \`query_information_directory(query="...")\`.`;

  // 1b. Enabled skill packs — lightweight index digest + high-priority
  // [ACTIVE SKILL DIRECTIVE] injection for triggered/glob-matched/explicit skills.
  let skillsDigest = '';
  let activeSkillDirectives = '';
  try {
    const { getSkillsDigest, resolveActiveSkillDirectives } = await import('../components/skills.js');
    skillsDigest = getSkillsDigest() || '';
    activeSkillDirectives = await resolveActiveSkillDirectives(
      initialUserPrompt,
      activeTab ? (activeTab.relativePath || activeTab.path || '') : '',
      explicitSkillIds
    );
  } catch (e) {
    console.warn('Skills digest/directives unavailable:', e);
  }

  // 1c. Enabled prompt-pack extensions (declarative agent guidance)
  let promptPackText = '';
  try {
    const { getEnabledPromptAdditions } = await import('../components/extensions.js');
    const additions = getEnabledPromptAdditions();
    if (additions.length > 0) {
      promptPackText = '\n\n## Active instruction packs:\n' + additions.join('\n\n');
    }
  } catch (e) {
    console.warn('Prompt packs unavailable:', e);
  }

  // 2. Active editor context (file path only, not full content)
  let activeEditorContext = '';
  if (activeTab) {
    activeEditorContext = `\nActive file: ${activeTab.path || activeTab.name}`;
  }

  // 3. Orchestrated Task Context (if executing under a structured plan)
  const taskPromptSection = activeTask ? `\n\n## ACTIVE ORCHESTRATED TASK:
Task ID: ${activeTask.id}
Title: ${activeTask.title}
Objective: ${activeTask.objective}
Target Files: ${(activeTask.files || []).join(', ') || 'Auto-detect'}
Acceptance Criteria: ${activeTask.criteria}
IMPORTANT INSTRUCTION: Call update_task_status(task_id="${activeTask.id}", status="in_progress") when starting, and update_task_status(task_id="${activeTask.id}", status="completed", evidence="...") ONLY when verified with validate_changes or diagnostics output.` : '';

  // Active Execution Memory & Decisions (survives context window compaction)
  const completedActionsBlock = activeExecutionMemory.completedActions.length > 0
    ? `\n\n## COMPLETED ACTIONS (VERIFIED IN WORKSPACE — DO NOT REPEAT):\n` +
      activeExecutionMemory.completedActions.slice(-10).map(a => `• ${a}`).join('\n')
    : '';
  const recentSigEntries = runtimeState.recentFileSignatures ? Array.from(runtimeState.recentFileSignatures.entries()).slice(-6) : [];
  const signatureContinuityBlock = recentSigEntries.length > 0
    ? `\n\n## [RECENTLY EDITED FILE SIGNATURES (USE EXACT EXPORTS/PARAMS)]\n` +
      recentSigEntries.map(([p, sigs]) => `• ${p}: ${sigs.join(' | ')}`).join('\n')
    : '';

  const userDecisionsBlock = activeExecutionMemory.userDecisions.length > 0
    ? `\n\n## USER DECISIONS & ANSWERS (NEVER RE-ASK):\n` +
      activeExecutionMemory.userDecisions.slice(-8).map(d => `• User Answer/Decision: "${d.text}"`).join('\n') +
      `\nCRITICAL: The user has already provided these answers. NEVER re-ask questions or ask for confirmations they already answered.`
    : '';

  // System prompt — deliberately concise. Full tool schemas are transmitted
  // natively via function calling; duplicating them here wastes local-model
  // context on every request.
  const isAskMode = state.ai?.interactionType === 'ask';
  const effectivePolicyMode = ['agent_pro', 'dev', 'user'].includes(state.agentMode)
    ? state.agentMode
    : (localStorage.getItem('orbital_last_exec_mode') || 'dev');
  if (state.agentMode !== effectivePolicyMode) {
    state.agentMode = effectivePolicyMode;
  }
  const modeInstructions = isAskMode
    ? `## TYPE: ASK (READ-ONLY Q&A) | MODE: ${effectivePolicyMode.toUpperCase()}\nRead-only inspection only (\`read_file\`, \`search_files\`, \`find_symbol\`, \`recall_ram_context\`). Never call write/patch/delete/run_command; put suggested code in chat markdown.`
    : `## TYPE: CHAT | MODE: AGENT ${effectivePolicyMode.toUpperCase()} (FULL MUTATIONS)\nWhen creating/editing code, prefer \`edit_symbol_body\` or \`patch_file\` for targeted symbol/line edits, or \`write_file\` for new files — never leave code only in chat markdown.`;

  const conversationalContinuityBlock = activeExecutionMemory.lastTurn ? `\n\n## MULTI-TURN CONVERSATIONAL CONTINUITY (COPILOT / ANTIGRAVITY GROUNDING):
• Preceding User Instruction: "${activeExecutionMemory.lastTurn.userPrompt}"
• Preceding Target Files Modified: ${activeExecutionMemory.lastTurn.filesTouched.join(', ') || 'None'}
• Preceding Outcome: ${activeExecutionMemory.lastTurn.assistantSummary}
CRITICAL GROUNDING DIRECTIVE: When the user asks a follow-up ("add sum function to it", "test that", "do it in python", "change the styling", etc.), THEY ARE DIRECTLY CONTINUING FROM THE PRECEDING TARGET FILE AND OUTCOME ABOVE. You already know the target file and implementation context. Never ask "which file?" or lose previous continuity.` : '';

  // Structured 4-Stage Prompt Pipeline for Local & Cloud Models:
  // [SYSTEM & PERSONA] -> [ACTIVE SKILL] -> [FOCUSED AST & MEMORY SLICE] -> [USER TASK]
  const pConst = getActivePersonaConstitution();
  const pId = getActivePersonaId() || 'auto';
  const personaBlock = pConst ? `\n\n## [SYSTEM & PERSONA: ${pId.toUpperCase()}]\n${pConst}` : '';
  const liveTodoBlock = buildLiveTodoBlock(plan || state.orchestrator?.activePlan);

  const cachedMcp = getCachedMcpServers();
  const ramEnabledFlag = Boolean(
    state.ai?.settings?.ramCacheEnabled ??
    (localStorage.getItem('orbital_ram_cache_enabled') === 'true')
  );
  const parallelEnabledFlag = !isAskMode && (state.ai?.parallelAgents?.enabled !== false);
  const schemaPlan = filterSchemasForTurn({
    mode: effectivePolicyMode,
    interactionType: isAskMode ? 'ask' : 'chat',
    brainstorm: isBrainstorm,
    promptText: initialUserPrompt,
    mcpServers: cachedMcp,
    ramEnabled: ramEnabledFlag,
    parallelAgentsEnabled: parallelEnabledFlag,
    provider: state.ai?.provider || 'ollama',
    model: state.ai?.model || '',
    explicitSkillIds,
  });

  const mcpCapabilitiesBlock = buildMcpCapabilitiesBlock(cachedMcp, initialUserPrompt);
  const [verifiedKnowledgeBlock, preFlightPack] = await Promise.all([
    buildParallelTurnContext({
      promptText: initialUserPrompt,
      workspaceRoot: state.workspace?.rootPath || '',
      sessionId: 'active',
      latencyBudgetMs: 150,
    }),
    buildPreFlightContextPack({
      promptText: initialUserPrompt,
      activeTab,
    }),
  ]);

  const staticSystemPrefix = assembleStaticSystemPrefix({
    mode: effectivePolicyMode,
    workspaceRoot: state.workspace.rootPath || 'None',
    personaBlock,
    activeSkillDirectives,
    skillsDigest,
    mcpCapabilitiesBlock,
    promptPackText,
    taskPromptSection,
    modeInstructions,
    feedbackDirectives: getFeedbackDirectivesForPrompt(),
    schemaTokens: schemaPlan.estimatedSchemaTokens,
    parallelAgentsEnabled: parallelEnabledFlag,
    isBrainstorm,
    isUltracode,
  });

  // Preserve full backward-compatible string estimate while keeping `messages[0]` strictly byte-identical
  let missionAnchorBlock = '';

  const initialTurnIntent = classifyTurnIntent({
    mode: isAskMode ? 'ask' : effectivePolicyMode,
    brainstorm: isBrainstorm,
    promptText: initialUserPrompt,
  });
  invoke('get_ram_context_stats').then((ramSt) => {
    const numCtxVal = getEffectiveNumCtx();
    const ramMb = ramSt?.used_bytes ? (ramSt.used_bytes / (1024 * 1024)) : (ramSt?.used_mb || 0);
    const ramHits = ramSt?.recall_hits ?? 0;
    const estUsedTok = estimateConversationTokens ? estimateConversationTokens(state.conversation) : 0;
    const vramPct = numCtxVal > 0 ? Math.min(100, (estUsedTok / numCtxVal) * 100) : 0;
    invoke('log_agentic_event', {
      entry: {
        event_type: 'TURN_START',
        interaction_type: isAskMode ? 'Ask' : 'Chat',
        mode: effectivePolicyMode,
        provider: state.ai?.provider || 'ollama',
        model: state.ai?.model || 'default',
        num_ctx: numCtxVal,
        flags: `effort=${flags.effort || 'medium'}, thinking=${Boolean(flags.thinking)}, brainstorm=${Boolean(isBrainstorm)}, ultracode=${Boolean(isUltracode)}`,
        vram_percent: vramPct,
        ram_used_mb: ramMb,
        ram_hits: ramHits,
        prompt_summary: String(initialUserPrompt || '').slice(0, 1200),
        details: `intent=${initialTurnIntent}`,
      },
      flushImmediately: false,
    }).catch(() => {});
  }).catch(() => {});
  const turnAssistantMid = newMessageId();
  runtimeState.wasCancelledByUser = false;

  // Rust Goal Engine: lock immutable mission anchor & turn mode/type
  initExecutionGraph({
    turnId: turnAssistantMid,
    prompt: initialUserPrompt,
    mode: effectivePolicyMode,
    interactionType: isAskMode ? 'Ask' : 'Chat',
  });
  const goalStartMs = performance.now();
  try {
    const goalOut = await invoke('engine_init_turn', {
      turnId: turnAssistantMid,
      prompt: initialUserPrompt,
      interactionType: isAskMode ? 'Ask' : 'Chat',
      executionMode: effectivePolicyMode,
    });
    if (goalOut?.mission_anchor_block) {
      missionAnchorBlock = goalOut.mission_anchor_block;
    }
    recordExecutionEngineNode({
      name: 'Goal Anchor',
      stage: 'init_turn',
      status: 'passed',
      latencyMs: Math.round(performance.now() - goalStartMs),
      details: `${isAskMode ? 'Ask' : 'Chat'} · ${effectivePolicyMode} · ${(goalOut?.anchor?.deliverables || []).length} deliverable(s)`,
    });
  } catch (engErr) {
    console.warn('[OrbitalX] engine_init_turn warning:', engErr);
  }

  activeTurnCard = beginStreamingCard({ suppressCodeDumps: initialTurnIntent === 'mutation' && !isBrainstorm });
  runtimeState.activeTurnCard = activeTurnCard;
  let accumulatedNarrative = '';
  let turnHasFinalized = false;
  let lastObservedPromptTokens = 0;
  let lastCompactedMsgCount = 0;
  let stepsSinceLastCompaction = 999;
  let proseDumpNudgeCount = 0;
  let proseBridgeContinueCount = 0;
  let pendingVerificationLsp = false;
  let activeSpeculativeLane = null;
  runtimeState.qualityGateRetries = new Map();

  // Structured Rich Timeline metadata captured per assistant turn for durable session persistence
  const turnTimelineEvents = [];
  let turnTaskPlanSnapshot = null;

  const buildSerializedFileChanges = () => {
    if (!turnModifiedFiles || turnModifiedFiles.size === 0) return undefined;
    const list = [];
    for (const [fPath, info] of turnModifiedFiles.entries()) {
      const oldText = typeof info?.oldContent === 'string' ? info.oldContent : '';
      const newText = typeof info?.newContent === 'string' ? info.newContent : '';
      const oldLines = oldText.length > 0 ? oldText.split('\n').length : 0;
      const newLines = newText.length > 0 ? newText.split('\n').length : 0;
      const diffMeta = computeCompactDiffAndRange(oldText, newText, 40);
      const action = info?.action || (info?.isNew ? 'Created' : 'Modified');
      const additions = info?.diff?.additions ?? diffMeta.additions ?? Math.max(0, newLines - oldLines);
      const deletions = info?.diff?.deletions ?? diffMeta.deletions ?? Math.max(0, oldLines - newLines);
      list.push({
        path: fPath,
        action,
        additions,
        deletions,
        lineRange: info?.lineRange || diffMeta.lineRange || null,
        diffSnippet: info?.diffSnippet || diffMeta.diffSnippet || '',
        isNew: Boolean(info?.isNew),
        reviewStatus: info?.reviewStatus || (action === 'Deleted' ? 'Accepted' : 'Pending'),
      });
    }
    return list.length > 0 ? list : undefined;
  };

  let finalizedExecutionGraph = null;
  const ensureFinalizedGraph = async () => {
    if (finalizedExecutionGraph) return finalizedExecutionGraph;
    if (!state.ai?.activeExecutionGraph) return null;
    recordExecutionEngineNode({
      name: 'Verification',
      stage: 'turn_closeout',
      status: runtimeState.wasCancelledByUser ? 'intervened' : 'passed',
      latencyMs: 0,
      details: `${turnModifiedFiles.size} file(s) touched · ${Object.keys(sessionToolTally).length} tool type(s)`,
    });
    finalizedExecutionGraph = await finalizeExecutionGraph(turnModifiedFiles, { invokeFn: invoke });
    return finalizedExecutionGraph;
  };

  const attachTurnArtifactsToAssistantMsg = (calibration, graphSnapshot = null) => {
    const fileChanges = buildSerializedFileChanges();
    const items = turnTimelineEvents.length > 0 ? turnTimelineEvents.slice() : undefined;
    const effectiveGraph = graphSnapshot || finalizedExecutionGraph || undefined;
    const msg = [...state.conversation].reverse().find(m => m.role === 'assistant' && m.mid === turnAssistantMid);
    if (msg) {
      msg.content = accumulatedNarrative || msg.content || '';
      if (calibration) msg.calibration = calibration;
      if (items) msg.timelineItems = items;
      if (turnTaskPlanSnapshot) msg.taskPlan = turnTaskPlanSnapshot;
      if (fileChanges) msg.fileChanges = fileChanges;
      if (effectiveGraph) msg.executionGraph = effectiveGraph;
    } else {
      state.conversation.push({
        role: 'assistant',
        content: accumulatedNarrative || '',
        timestamp: Date.now(),
        mid: turnAssistantMid,
        calibration: calibration || undefined,
        timelineItems: items,
        taskPlan: turnTaskPlanSnapshot || undefined,
        fileChanges,
        executionGraph: effectiveGraph,
      });
    }
  };

  // Error-Hash Agent Loop Circuit Breaker state
  let lastErrorHash = null;
  let lastErrorForPageIn = '';
  let consecutiveSameErrorCount = 0;
  const errorHashCounts = new Map();
  const hashNormalizedError = (raw, target = '') => {
    const cleanTarget = String(target || '').toLowerCase().replace(/\\/g, '/').trim().slice(0, 120);
    const norm = String(raw || '')
      .toLowerCase()
      .replace(/0x[0-9a-f]+/g, '0x#')
      .replace(/\b\d{6,}\b/g, '#ts')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260);
    const key = cleanTarget ? `${cleanTarget}::${norm}` : norm;
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  };

  while (isLoopRunning && iteration < maxIterations) {
    iteration++;
    updateStatusBarAgentStatus(`Agent running… step ${iteration}/${maxIterations}`);

    const baseDynamicTailText = assembleDynamicTailContext({
      missionAnchorBlock,
      activeEditorContext,
      verifiedKnowledgeBlock: `${verifiedKnowledgeBlock}${preFlightPack}`,
      liveTodoBlock,
      memoryContext,
      completedActionsBlock: `${completedActionsBlock}${signatureContinuityBlock}`,
      userDecisionsBlock,
      continuityBlock: conversationalContinuityBlock,
    });
    const sysPromptTokens = estimateTokens(staticSystemPrefix) + estimateTokens(baseDynamicTailText);

    // Line 1 Defense (65% VRAM): Proactively swap oldest bulky tool blocks to Rust RAM Pool
    const swapOutRes = await pageOutHeavyBlocksToRam({
      systemPromptTokens: sysPromptTokens,
      schemaTokens: schemaPlan.estimatedSchemaTokens,
      numCtx,
      sessionId: 'active',
    });
    if (swapOutRes.tokensSaved > 0) {
      lastObservedPromptTokens = Math.max(0, lastObservedPromptTokens - swapOutRes.tokensSaved);
    }

    // Line 2 Safety Net (90% VRAM): Only run 3-tier compaction if still >= 90% AFTER VM page-out AND 3-step cooldown elapsed
    stepsSinceLastCompaction++;
    const activeMsgsForCompaction = state.conversation.filter(m => !m._ephemeral && !m._compactedOut);
    const estimatedWithSchemas = sysPromptTokens + estimateMessagesTokens(activeMsgsForCompaction) + schemaPlan.estimatedSchemaTokens;
    const effectiveUsedTokens = Math.max(estimatedWithSchemas, lastObservedPromptTokens);
    const usageRatio = numCtx > 0 ? (effectiveUsedTokens / numCtx) : 0;
    if (
      usageRatio >= 0.90 &&
      stepsSinceLastCompaction >= 3 &&
      activeMsgsForCompaction.length >= 6 &&
      activeMsgsForCompaction.length >= lastCompactedMsgCount + 4
    ) {
      const didCompact = await compactAgentContext(true, {
        usagePct: Math.min(99, Math.round(usageRatio * 100)),
        taskPlan: turnTaskPlanSnapshot,
        modifiedFiles: Array.from(turnModifiedFiles.keys()),
        sessionId: 'active',
      });
      if (didCompact) {
        stepsSinceLastCompaction = 0;
        const remainingMsgs = state.conversation.filter(m => !m._ephemeral && !m._compactedOut);
        lastCompactedMsgCount = remainingMsgs.length;
        lastObservedPromptTokens = sysPromptTokens + estimateMessagesTokens(remainingMsgs) + schemaPlan.estimatedSchemaTokens;
      }
    }

    // Token-budgeted window + rolling compression + <2ms Automatic RAM Pre-Turn Page-In
    const contextWindow = buildContextWindow(numCtx);
    const compressedContext = compressStaleToolOutputs(contextWindow);

    // Ensure installed Ollama models are known so uninstalled overrides never trigger OX-102
    if (state.ai?.provider === 'ollama' && (!Array.isArray(state.ai._installedOllamaModels) || state.ai._installedOllamaModels.length === 0)) {
      await reconcileInstalledModelsWithOllama();
    }
    const installedList = state.ai?.provider === 'ollama' && Array.isArray(state.ai._installedOllamaModels)
      ? state.ai._installedOllamaModels
      : [];
    if (iteration === 1 && installedList.length > 0) {
      invoke('get_speculative_pairing', {
        installedModels: installedList,
        preferredPrimary: state.ai.model || null,
      }).catch(() => {});
    }

    // Cooperative Role-Partitioned Dual-Model Speculative Streamline
    const specCfg = state.ai?.speculative;
    const validDraft = specCfg?.draftModel && (installedList.length === 0 || isOllamaModelInstalled(specCfg.draftModel, installedList))
      ? specCfg.draftModel
      : '';
    const validVerifier = specCfg?.verifierModel && (installedList.length === 0 || isOllamaModelInstalled(specCfg.verifierModel, installedList))
      ? specCfg.verifierModel
      : state.ai.model;

    const isDualSpeculativeActive = Boolean(
      specCfg?.enabled &&
      validDraft &&
      validVerifier &&
      validDraft !== validVerifier
    );
    let stepModelOverride = (routedModel && (installedList.length === 0 || isOllamaModelInstalled(routedModel, installedList)))
      ? routedModel
      : null;
    let scopedTargetFile = '';
    let laneDirective = '';

    if (isDualSpeculativeActive) {
      const nextPendingTask = turnTaskPlanSnapshot?.tasks?.find((t) => t.status === 'in_progress' || t.status === 'pending');
      const taskHint = String(nextPendingTask?.label || nextPendingTask?.detail || '');
      const taskFileMatch = taskHint.match(/([a-zA-Z0-9_./\\-]+\.(?:rs|js|ts|jsx|tsx|py|css|html|json|md))/i);
      scopedTargetFile = taskFileMatch ? taskFileMatch[1] : '';

      const shouldUseExecutorLane =
        iteration > 1 &&
        !isBrainstorm &&
        !lastErrorForPageIn &&
        !pendingVerificationLsp &&
        initialTurnIntent === 'mutation' &&
        (readFilesInSession.size > 0 || Boolean(turnTaskPlanSnapshot));

      if (shouldUseExecutorLane) {
        activeSpeculativeLane = 'executor';
        stepModelOverride = validDraft;
        activeTurnCard?.setPhase(
          scopedTargetFile
            ? `Lane 2 (${validDraft}): Writing ${scopedTargetFile.split(/[\\/]/).pop()}…`
            : `Lane 2 (${validDraft}): Applying surgical edits…`
        );
        laneDirective = `\n\n## [COOPERATIVE SPECULATIVE LANE 2 — EXECUTOR / APPLIER]\nAssigned Role: Rapid, surgical file mutation (\`edit_symbol_body\` / \`patch_file\` / \`write_file\`).${scopedTargetFile ? ` Scoped Target File: \`${scopedTargetFile}\`.` : ''} Rely on the recalled RAM pool context below instead of re-reading unrelated files.`;
      } else {
        activeSpeculativeLane = 'architect';
        stepModelOverride = validVerifier;
        const archPhase = pendingVerificationLsp
          ? `Lane 1 (${validVerifier}): Verifying LSP & build health…`
          : (iteration === 1
            ? `Lane 1 (${validVerifier}): Inspecting & planning architecture…`
            : `Lane 1 (${validVerifier}): Analyzing diagnostics & recovery…`);
        activeTurnCard?.setPhase(archPhase);
        laneDirective = `\n\n## [COOPERATIVE SPECULATIVE LANE 1 — ARCHITECT & VERIFIER]\nAssigned Role: Exploration (\`read_file\`, \`find_symbol\`, \`query_code_graph\`), \`update_task_plan\` decomposition by independent target file, and post-edit verification.`;
        pendingVerificationLsp = false;
      }
    } else {
      activeSpeculativeLane = null;
      if (isBrainstorm) {
        activeTurnCard?.setPhase('Drafting step-by-step implementation plan…');
      } else if (iteration === 1) {
        activeTurnCard?.setPhase('Inspecting codebase & dependencies…');
      } else {
        activeTurnCard?.setPhase(`Connecting to ${state.ai.provider || 'ollama'} (${stepModelOverride || state.ai.model || 'default'})…`);
      }
    }

    // Final safety barrier: never dispatch an uninstalled Ollama override model
    if (state.ai?.provider === 'ollama' && installedList.length > 0 && stepModelOverride && !isOllamaModelInstalled(stepModelOverride, installedList)) {
      console.warn(`[Agent Loop] Purging uninstalled modelOverride "${stepModelOverride}" in favor of active "${state.ai.model}"`);
      stepModelOverride = null;
    }

    const postCompactTokens = sysPromptTokens + estimateMessagesTokens(state.conversation.filter(m => !m._ephemeral && !m._compactedOut)) + schemaPlan.estimatedSchemaTokens;
    const postCompactVramRatio = numCtx > 0 ? (Math.max(postCompactTokens, lastObservedPromptTokens) / numCtx) : 0;
    const pageInRes = await autoPageInRelevantRamChunks({
      promptText: initialUserPrompt,
      lastErrorText: lastErrorForPageIn,
      activeEditorFile: state.activeTab || '',
      scopedTargetFile,
      activeMessages: contextWindow,
      numCtx,
      currentVramRatio: postCompactVramRatio,
      sessionId: 'active',
    });
    const dynamicTailText = assembleDynamicTailContext({
      missionAnchorBlock,
      activeEditorContext,
      verifiedKnowledgeBlock: `${verifiedKnowledgeBlock}${preFlightPack}`,
      liveTodoBlock,
      memoryContext,
      completedActionsBlock: `${completedActionsBlock}${signatureContinuityBlock}`,
      userDecisionsBlock,
      continuityBlock: conversationalContinuityBlock,
      laneDirective,
      pageInBlock: pageInRes.blockText,
    });
    const messages = [
      { role: 'system', content: staticSystemPrefix },
      ...compressedContext,
      ...(dynamicTailText ? [{ role: 'system', content: dynamicTailText }] : []),
    ];

    let streamed = '';
    let resp;
    const promptTokensBefore = estimateMessagesTokens(messages) + schemaPlan.estimatedSchemaTokens;
    updateContextMeter(promptTokensBefore, numCtx, null);
    try {
      resp = await dispatchAgentTurn(messages, {
        modelOverride: stepModelOverride,
        allowedTools: schemaPlan.allowedTools,
        onToken: (text) => {
          streamed += text;
          agentStateMachine.transition(AGENT_STATES.STREAMING_TEXT);
          activeTurnCard?.update(text);
        },
        onStatus: (text) => activeTurnCard?.setStatus(text),
        onToolArgDelta: (toolName, toolArgs) => {
          agentStateMachine.transition(AGENT_STATES.TOOL_STREAMING, { tool: toolName });
          const previewEl = document.querySelector('.timeline-card.streaming .ox-stream-tool-previews');
          if (previewEl) {
            previewEl.style.display = 'flex';
            const target = toolArgs?.path || toolArgs?.file_path || toolArgs?.command || toolArgs?.query || '';
            const targetHtml = target ? ` <code>${escapeHtml(String(target).slice(0, 64))}</code>` : '';
            previewEl.innerHTML = `<div class="ox-stream-tool-pill"><span class="ox-pulse-dot"></span>Preparing <strong>${escapeHtml(toolName)}</strong>${targetHtml}…</div>`;
          }
        },
      });
      consecutiveErrors = 0;
      sessionStats.turns++;
      if (resp.usage) {
        sessionStats.promptTokens += resp.usage.prompt_tokens || 0;
        sessionStats.completionTokens += resp.usage.completion_tokens || 0;
      }
      if (resp.metrics?.tokensPerSecond) sessionStats.lastTps = resp.metrics.tokensPerSecond;
      if (state.ai.debugMode) appendDebugCard(messages, resp, promptTokensBefore, numCtx);
    } catch (err) {
      activeTurnCard?.fail(`Connection error: ${err}`);
      consecutiveErrors++;
      if (consecutiveErrors >= 3) {
        displayOrbitalError(err);
        break;
      }
      await new Promise(r => setTimeout(r, 800 * consecutiveErrors));
      continue;
    }

    const { thinking: turnThinking, display: turnDisplay } = extractThinking(resp.content || streamed);
    const finalText = (turnDisplay || streamed || '').trim();
    if (finalText) {
      accumulatedNarrative = (accumulatedNarrative ? (accumulatedNarrative + '\n\n') : '') + finalText;
    }

    if (activeTurnCard?.card) {
      activeTurnCard.card.dataset.mid = turnAssistantMid;
      if (turnThinking) renderThinkingSection(activeTurnCard.card, turnThinking);
    }

    // User cancellation mid-stream: keep partial output, stop cleanly
    if (resp.cancelled || runtimeState.wasCancelledByUser) {
      runtimeState.wasCancelledByUser = true;
      if (activeTurnCard) {
        activeTurnCard.finalize(accumulatedNarrative || '*(stopped)*');
        attachMessageActions(activeTurnCard.card, {
          role: 'assistant',
          messageId: turnAssistantMid,
          getText: () => accumulatedNarrative || activeTurnCard?.card?.querySelector('.timeline-card-body')?.innerText || '',
          onRegenerate: () => regenerateFromAssistant(turnAssistantMid),
        });
        turnHasFinalized = true;
      }
      state.conversation.push({
        role: 'assistant',
        content: accumulatedNarrative || '',
        timestamp: Date.now(),
        mid: turnAssistantMid,
        tool_calls: undefined,
      });
      import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});
      break;
    }

    // Context + speed telemetry
    const promptTok = resp.usage?.prompt_tokens;
    if (promptTok > 0) {
      lastObservedPromptTokens = promptTok;
    }
    const effectiveTps = resp.metrics?.evalTokPerSec ?? resp.metrics?.tokensPerSecond;
    if (promptTok || effectiveTps || resp.metrics?.promptEvalMs) {
      updateContextMeter(promptTok, numCtx, effectiveTps, resp.metrics);
      invoke('record_speculative_metrics', {
        fastWorkerModel: validDraft || state.ai.model || '',
        primaryModel: stepModelOverride || state.ai.model || '',
        fastWorkerLatencyMs: activeSpeculativeLane === 'executor' ? (resp.metrics?.promptEvalMs ?? 0) : undefined,
        primaryTokPerSec: effectiveTps ? Number(effectiveTps) : undefined,
        dualModeActive: Boolean(isDualSpeculativeActive),
      }).catch(() => {});
    }
    import('../components/usage.js').then(m => m.loadAndRenderUsage(false)).catch(() => {});

    const rawToolCalls = Array.isArray(resp.tool_calls) ? resp.tool_calls : [];
    const xmlBlocksCount = (String(finalText || '').match(/<file\s+path=["'][^"']+["']\s*>/gi) || []).length;
    const toolCallNames = rawToolCalls.map(tc => tc?.function?.name || tc?.name || 'unknown');
    invoke('log_agentic_event', {
      entry: {
        event_type: 'LLM_RESPONSE',
        interaction_type: isAskMode ? 'Ask' : 'Chat',
        mode: effectivePolicyMode,
        provider: state.ai?.provider || 'ollama',
        model: state.ai?.model || 'default',
        finish_reason: resp.finish_reason || null,
        tokens_in: resp.usage?.prompt_tokens ?? null,
        tokens_out: resp.usage?.completion_tokens ?? null,
        tok_per_sec: resp.metrics?.tokensPerSecond ?? null,
        protocol: rawToolCalls.length > 0 ? 'native_tool_calls' : (xmlBlocksCount > 0 ? 'xml_file_tags' : 'prose_or_markdown'),
        tool_calls_summary: rawToolCalls.length > 0 ? `${rawToolCalls.length} (${toolCallNames.join(', ')})` : '0',
        xml_blocks_count: xmlBlocksCount,
        details: String(finalText || '').slice(0, 1500),
      },
      flushImmediately: false,
    }).catch(() => {});

    const now = Date.now();

    // Preserve assistant turn in conversation memory with tool_calls.
    // <think> reasoning is display-only — it never re-enters the model context.
    state.conversation.push({
      role: 'assistant',
      content: turnDisplay || '',
      timestamp: now,
      mid: turnAssistantMid,
      tool_calls: resp.tool_calls && resp.tool_calls.length > 0 ? resp.tool_calls : undefined,
    });
    import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});

    if (!resp.tool_calls || resp.tool_calls.length === 0) {
      // Empty response with no tools — retry with a nudge instead of dying
      // (local models occasionally emit empty turns under load)
      if (!finalText) {
        emptyResponseCount++;
        if (emptyResponseCount >= 3) {
          break; // genuinely stuck — stop cleanly without a visible card
        }
        state.conversation.push({
          role: 'user',
          content: 'Your last response was empty. Continue the task by calling the next required tool.',
          _ephemeral: true,
          timestamp: Date.now(),
        });
        continue;
      }
      emptyResponseCount = 0;

      // Rust Loop Guard Engine: semantic repetition detection (>= 80% similarity)
      let isDuplicate = false;
      try {
        const loopVerdict = await invoke('engine_record_step_and_check_loop', {
          stepKind: 'assistant_response',
          assistantText: finalText,
        });
        if (loopVerdict?.action === 'halt') {
          isDuplicate = true;
          console.warn('[LoopGuardEngine]', loopVerdict.engine_reason);
        }
      } catch (lgErr) {
        console.warn('[OrbitalX] engine_record_step_and_check_loop warning:', lgErr);
      }

      if (isDuplicate) {
        state.conversation.pop();
        break;
      }

      // Check if model is asking a question or awaiting user direction
      const isAskingUser =
        /\?[\s*`"'\)]*$/.test(finalText.trim()) ||
        /(would you like|do you want|shall i|should i|please let me know|please confirm|can i proceed|reply with|how would you like|what would you prefer|let me know)/i.test(finalText);

      const hasPriorToolsInSession = Object.keys(sessionToolTally).length > 0;
      const hasStrongDoneSignal =
        /\b(task complete|all done|completed successfully|nothing more to do|the (task|project|portfolio|app|application|website) is (now )?(complete|done|finished|ready))\b/i.test(finalText) ||
        /^\s*(done|finished|complete)\s*[.!]?\s*$/im.test(finalText);

      // Intent-Aware Tool-First Guard & Deterministic Prose-to-Tool Auto-Bridge
      const hasAlreadyWrittenFiles = (sessionToolTally['write_file'] || 0) > 0 || (sessionToolTally['patch_file'] || 0) > 0 || (sessionToolTally['edit_symbol_body'] || 0) > 0 || turnModifiedFiles.size > 0;
      const turnIntent = classifyTurnIntent({
        mode: isAskMode ? 'ask' : effectivePolicyMode,
        brainstorm: isBrainstorm,
        promptText: initialUserPrompt,
      });

      if (!isAskMode && turnIntent === 'mutation') {
        const extractedBlocks = extractProseFileBlocks(finalText, {
          initialUserPrompt,
          activeTask,
          stateEditor: state.editor,
        });
        const truncatedPath = detectTruncatedProseFile(finalText);

        if (extractedBlocks.length > 0) {
          activeTurnCard?.setSuppressCodeDumps?.(true);
          activeTurnCard?.setPhase?.(`Routing ${extractedBlocks.length} prose code block(s) to VFS tools…`);
          const bridgedFiles = await extractAndExecuteProseFileBlocks(extractedBlocks, {
            turnTimelineEvents,
            evidenceLedger,
            activeExecutionMemory,
          });
          if (bridgedFiles.length > 0) {
            const bridgedListHtml = bridgedFiles
              .map((item) => {
                const fPath = typeof item === 'string' ? item : item.path;
                const lineCount = typeof item === 'object' && item.lines ? `${item.lines} lines` : '';
                return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-family:var(--font-mono,monospace);font-size:11px;padding:3px 0;color:var(--text-primary);">
                  <span>✓ <code>${escapeHtml(fPath)}</code>${lineCount ? ` <small style="color:var(--text-muted);">(${lineCount})</small>` : ''}</span>
                  <button type="button" class="btn btn-secondary btn-sm ox-bridged-open-btn" data-file-path="${escapeHtml(fPath)}" style="font-size:10px;padding:1px 7px;">Open</button>
                </div>`;
              })
              .join('');
            const bridgedNames = bridgedFiles.map(item => (typeof item === 'string' ? item : item.path));
            appendTimelineCard(
              'assistant',
              `<div class="ox-tokens-card" style="margin:6px 0;">
                <div class="ox-card-hdr"><span>Files Written to VFS (${bridgedNames.length})</span><span class="ox-doc-badge ok">STAGED</span></div>
                <div style="display:flex;flex-direction:column;gap:2px;margin-top:4px;">${bridgedListHtml}</div>
              </div>`,
              Date.now(),
              { rawHtml: true }
            );
            window.dispatchEvent(new CustomEvent('orbital:vfs-files-staged', {
              detail: { files: bridgedNames, source: 'prose_bridge' },
            }));
            invoke('log_agentic_event', {
              entry: {
                event_type: 'PROSE_TO_VFS_BRIDGE',
                provider: state.ai?.provider || 'ollama',
                model: state.ai?.model || 'default',
                mode: state.agentMode || 'dev',
                finish_reason: resp.finish_reason || null,
                protocol: /<file\s+path=/i.test(finalText) ? 'xml_file_tags' : 'markdown_fences',
                outcome: `Staged ${bridgedNames.length} file(s): ${bridgedNames.join(', ')}`,
              },
              flushImmediately: true,
            }).catch(() => {});
            const tlCard = document.getElementById('agent-timeline')?.lastElementChild;
            tlCard?.querySelectorAll('.ox-bridged-open-btn').forEach((btn) => {
              btn.addEventListener('click', () => {
                const p = btn.dataset.filePath;
                if (p) openFileInTab?.(p).catch?.(() => {});
              });
            });

            // Replace the giant raw code-dump assistant message in loop history so local models never copy-paste it
            const lastMsg = state.conversation[state.conversation.length - 1];
            const compactSummary = `[Successfully wrote ${bridgedNames.length} files to VFS: ${bridgedNames.join(', ')}]`;
            if (lastMsg && lastMsg.role === 'assistant') {
              lastMsg.content = compactSummary;
            } else {
              state.conversation.push({ role: 'assistant', content: compactSummary });
            }

            const shouldContinue = (resp.finish_reason === 'length' || resp.finish_reason === 'max_tokens' || truncatedPath || proseBridgeContinueCount < 3)
              && proseBridgeContinueCount < 3;
            if (shouldContinue) {
              proseBridgeContinueCount++;
              const truncHint = truncatedPath ? ` Start by completing the truncated file \`${truncatedPath}\`.` : '';
              state.conversation.push({
                role: 'user',
                content: `Those ${bridgedNames.length} files (${bridgedNames.join(', ')}) are ALREADY saved in VFS. Do NOT rewrite or repeat them. Write ONLY the remaining missing files (models, utils, config, server.js, auth/validation, or tests) one file at a time using write_file.${truncHint}`,
                _ephemeral: true,
                timestamp: Date.now(),
              });
              continue;
            }
            accumulatedNarrative = `Successfully wrote ${bridgedNames.length} file(s) to VFS: ${bridgedNames.map(f => `\`${f}\``).join(', ')}.`;
            const turnCalibration = evidenceLedger.computeCalibration(accumulatedNarrative, initialUserPrompt);
            if (activeTurnCard && !turnHasFinalized) {
              const graphSnap = await ensureFinalizedGraph();
              activeTurnCard.finalize(accumulatedNarrative, turnCalibration, turnModifiedFiles, graphSnap);
              attachMessageActions(activeTurnCard.card, {
                role: 'assistant',
                messageId: turnAssistantMid,
                getText: () => accumulatedNarrative,
                onRegenerate: () => regenerateFromAssistant(turnAssistantMid),
              });
              attachTurnArtifactsToAssistantMsg(turnCalibration, graphSnap);
              import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});
              turnHasFinalized = true;
            }
            break;
          }
        } else if (!hasAlreadyWrittenFiles) {
          // Only trigger a nudge retry when fenced code blocks have NO identifiable target filenames
          const codeBlockMatches = [...finalText.matchAll(/```[a-zA-Z0-9_\-]*\s*(?:\r?\n)?([\s\S]*?)(?:```|$)/g)]
            .map(m => (m[1] || '').trim())
            .filter(code => code.length >= 25);
          const totalCodeLines = codeBlockMatches.reduce((acc, code) => acc + code.split(/\r?\n/).length, 0);
          const hasCodeFence = codeBlockMatches.length > 0;
          const hasActionClaim = /(i['’]?ll now implement|let me (?:create|implement|write|update|build|refactor)|i will (?:now )?(?:create|implement|write|update|build|refactor)|here is the (?:complete|updated|refactored|full))/i.test(finalText);
          const isTruncatedCode = (resp.finish_reason === 'length' || resp.finish_reason === 'max_tokens') && hasCodeFence;
          const isLargeProseCodeDump = codeBlockMatches.length >= 2 || totalCodeLines >= 60;
          if (((hasActionClaim && hasCodeFence) || isTruncatedCode || isLargeProseCodeDump) && proseDumpNudgeCount < 2) {
            proseDumpNudgeCount++;
            const timelineEl = activeTurnCard?.card || document.getElementById('agent-timeline');
            if (timelineEl) {
              const pill = document.createElement('div');
              pill.className = 'agent-redirect-pill';
              pill.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin:6px 0;padding:4px 10px;border-radius:999px;font-size:11px;background:rgba(79,124,255,0.12);border:1px solid rgba(79,124,255,0.3);color:#9bb5ff;';
              pill.textContent = 'Redirecting model to direct VFS tool execution…';
              timelineEl.appendChild(pill);
            }
            state.conversation.push({
              role: 'user',
              content: 'SYSTEM INTERVENTION: You wrote code in chat prose without file paths or tool calls. Execute creations/edits directly using `write_file` or `patch_file`.',
              _ephemeral: true,
              timestamp: Date.now(),
            });
            continue;
          }
        }
      }

      // If the model asked a question OR this was a purely conversational answer with no tools called,
      // end the agent turn immediately and wait for the user. Never force-nudge a conversation into tools!
      if (isAskingUser || !hasPriorToolsInSession || hasStrongDoneSignal) {
        if (!hasSavedMemoryThisTurn && finalText && initialUserPrompt) {
          checkAndAutoExtractMemory(initialUserPrompt, finalText);
        }
        if (hasPriorToolsInSession) {
          saveTaskCompletionMemory(initialUserPrompt, sessionToolTally);
        }
        if (activeTurnCard && !turnHasFinalized) {
          const turnCalibration = evidenceLedger.computeCalibration(accumulatedNarrative, initialUserPrompt);
          const graphSnap = await ensureFinalizedGraph();
          activeTurnCard.finalize(accumulatedNarrative, turnCalibration, turnModifiedFiles, graphSnap);
          attachMessageActions(activeTurnCard.card, {
            role: 'assistant',
            messageId: turnAssistantMid,
            getText: () => accumulatedNarrative,
            onRegenerate: () => regenerateFromAssistant(turnAssistantMid),
          });
          attachTurnArtifactsToAssistantMsg(turnCalibration, graphSnap);
          import('../components/chat-sessions.js').then(m => m.saveActiveSession());
          turnHasFinalized = true;
        }
        break;
      }

      noToolStallCount++;
      if (noToolStallCount >= 2) {
        if (!hasSavedMemoryThisTurn && finalText && initialUserPrompt) {
          checkAndAutoExtractMemory(initialUserPrompt, finalText);
        }
        if (hasPriorToolsInSession) {
          saveTaskCompletionMemory(initialUserPrompt, sessionToolTally);
        }
        if (activeTurnCard && !turnHasFinalized) {
          const turnCalibration = evidenceLedger.computeCalibration(accumulatedNarrative, initialUserPrompt);
          const graphSnap = await ensureFinalizedGraph();
          activeTurnCard.finalize(accumulatedNarrative, turnCalibration, turnModifiedFiles, graphSnap);
          attachMessageActions(activeTurnCard.card, {
            role: 'assistant',
            messageId: turnAssistantMid,
            getText: () => accumulatedNarrative,
            onRegenerate: () => regenerateFromAssistant(turnAssistantMid),
          });
          attachTurnArtifactsToAssistantMsg(turnCalibration, graphSnap);
          import('../components/chat-sessions.js').then(m => m.saveActiveSession());
          turnHasFinalized = true;
        }
        break;
      }

      // Single fallback nudge ONLY when an active multi-tool execution stalled mid-flow without a question
      state.conversation.push({
        role: 'user',
        content: 'Continue. Call the next required tool to make progress on the task. Do not explain — just act.',
        _ephemeral: true,
        timestamp: Date.now(),
      });
      continue;
    }

    // Reset stall counter once tools start being called
    noToolStallCount = 0;

    // Filter and sanitize tool calls to eliminate duplicate/truncated hallucinations (e.g. hello.j alongside hello.js)
    if (Array.isArray(resp.tool_calls) && resp.tool_calls.length > 0) {
      const sanitizedCalls = [];
      const seenFilePaths = new Set();
      for (const tc of resp.tool_calls) {
        const p = tc.arguments?.path || tc.arguments?.file_path || tc.arguments?.filePath;
        if (p && typeof p === 'string') {
          seenFilePaths.add(p.trim().toLowerCase());
        }
      }
      for (const tc of resp.tool_calls) {
        const p = tc.arguments?.path || tc.arguments?.file_path || tc.arguments?.filePath;
        if (p && typeof p === 'string') {
          const cleanP = p.trim();
          const cleanPLower = cleanP.toLowerCase();
          const dotIdx = cleanP.lastIndexOf('.');
          if (dotIdx !== -1) {
            const ext = cleanP.slice(dotIdx + 1).toLowerCase();
            if (ext.length === 1 && !['c', 'h', 'd', 'r'].includes(ext)) {
              if (seenFilePaths.has(cleanPLower + 's') || seenFilePaths.has(cleanPLower + 'son')) {
                console.warn(`[Agent] Discarding truncated tool call path: ${cleanP}`);
                continue;
              }
              if (ext === 'j') {
                if (tc.arguments.path) tc.arguments.path = cleanP + 's';
                if (tc.arguments.file_path) tc.arguments.file_path = cleanP + 's';
                if (tc.arguments.filePath) tc.arguments.filePath = cleanP + 's';
              }
            }
          }
        }
        sanitizedCalls.push(tc);
      }
      resp.tool_calls = sanitizedCalls;
    }

    // Flush any buffered streaming tokens & clear tool preparation pills before actual tool execution
    activeTurnCard?.flushPendingFrame?.();
    activeTurnCard?.clearToolPreviews?.();

    // Process each tool call
    for (const toolCall of resp.tool_calls) {
      if (!isLoopRunning) break;

      // Rust Loop Guard Engine: prevent duplicate consecutive tool calls
      try {
        const tcVerdict = await invoke('engine_record_step_and_check_loop', {
          stepKind: 'tool_call',
          toolName: toolCall.name,
          argsJson: JSON.stringify(toolCall.arguments || {}),
        });
        if (tcVerdict?.action === 'pivot') {
          state.conversation.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify({ error: tcVerdict.recovery_prompt || tcVerdict.engine_reason }),
          });
          continue;
        }
      } catch (lgErr) {
        console.warn('[OrbitalX] tool loop guard warning:', lgErr);
      }

      if (toolCall.name === 'save_project_memory') {
        hasSavedMemoryThisTurn = true;
      }

      // Live Human-Readable Phase Status Ticker
      const tcArgs = typeof toolCall.arguments === 'object' ? toolCall.arguments : {};
      const tcFile = String(tcArgs?.path || tcArgs?.file_path || '').split(/[\\/]/).pop();
      if (['read_file', 'read_file_lines', 'read_multiple_files', 'search_files', 'find_symbol', 'query_code_graph', 'get_project_structure', 'list_files', 'recall_ram_context'].includes(toolCall.name)) {
        activeTurnCard?.setPhase?.('Inspecting codebase & dependencies…');
      } else if (toolCall.name === 'update_task_plan') {
        activeTurnCard?.setPhase?.('Drafting step-by-step implementation plan…');
        // Store architectural spec in RAM pool so Lane 2 recalls scoped decomposition in <2ms
        invoke('store_ram_context_chunk', {
          sessionId: 'active',
          chunkId: `arch_plan_${Date.now()}`,
          kind: 'architect_spec',
          filePath: null,
          keywords: ['architect_spec', 'plan', String(tcArgs?.title || '')],
          summary: `Plan: ${tcArgs?.title || 'Implementation'}`,
          content: JSON.stringify(tcArgs || {}),
          importance: 5,
        }).catch(() => {});
      } else if (['write_file', 'patch_file', 'edit_symbol_body', 'vfs_shadow_write'].includes(toolCall.name)) {
        activeTurnCard?.setPhase?.(tcFile ? `Writing ${tcFile} into VFS…` : 'Writing changes into VFS…');
        if (isDualSpeculativeActive) pendingVerificationLsp = true;
      } else if (toolCall.name === 'spawn_parallel_subagents') {
        const subCount = Array.isArray(tcArgs?.tasks) ? tcArgs.tasks.length : 0;
        activeTurnCard?.setPhase?.(subCount > 0 ? `Running ${subCount} parallel subagents…` : 'Orchestrating parallel subagents…');
      } else if (['lsp_get_diagnostics', 'validate_changes', 'run_diagnostics', 'run_command'].includes(toolCall.name)) {
        activeTurnCard?.setPhase?.('Verifying LSP types & build health…');
      }

      const toolStartMs = performance.now();
      const toolResult = await processToolCallWithPolicy(toolCall, {
        turnCard: activeTurnCard?.card || null,
        turnTimelineEvents,
      });
      const toolDurationMs = Math.max(1, Math.round(performance.now() - toolStartMs));
      sessionStats.toolCounts[toolCall.name] = (sessionStats.toolCounts[toolCall.name] || 0) + 1;
      sessionToolTally[toolCall.name] = (sessionToolTally[toolCall.name] || 0) + 1;
      evidenceLedger.recordToolCall(toolCall, toolResult);
      renderRichToolResult(toolCall, toolResult);

      // Capture structured tool execution for rich timeline persistence (<= 2.5 KB cap)
      const parsedToolArgs = (() => {
        if (toolCall.arguments && typeof toolCall.arguments === 'object') return toolCall.arguments;
        if (typeof toolCall.arguments === 'string') {
          const rep = repairMalformedToolArgs(toolCall.arguments);
          if (rep.ok) return rep.value;
        }
        return {};
      })();
      const toolTarget = parsedToolArgs.path || parsedToolArgs.file_path || parsedToolArgs.command || parsedToolArgs.server_name || parsedToolArgs.name || parsedToolArgs.query || '';
      const rawErrStr = typeof toolResult?.error === 'string' ? toolResult.error : '';
      const toolStatus = rawErrStr.startsWith('BLOCKED')
        ? 'blocked'
        : (rawErrStr || (toolResult?.exit_code !== undefined && toolResult.exit_code !== 0) ? 'error' : 'success');
      const rawOutStr = (() => {
        try {
          return typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult);
        } catch (_) {
          return '';
        }
      })();
      const modInfo = (toolTarget && turnModifiedFiles?.get(toolTarget)) || null;
      const lineRange = modInfo?.lineRange || (parsedToolArgs.start_line ? `L${parsedToolArgs.start_line}–${parsedToolArgs.end_line || parsedToolArgs.start_line}` : null);
      const summaryHeader = formatToolSummaryHeader({
        name: toolCall.name,
        target: toolTarget,
        lineRange,
        status: toolStatus,
        durationMs: toolDurationMs,
        exitCode: toolResult?.exit_code ?? null,
        isNew: modInfo?.isNew,
      });
      const lspCheck = typeof toolResult?._lspNewErrorsCount === 'number'
        ? (toolResult._lspNewErrorsCount > 0 ? `${toolResult._lspNewErrorsCount} new error${toolResult._lspNewErrorsCount > 1 ? 's' : ''}` : '0 errors')
        : null;
      recordExecutionToolStep({
        id: toolCall.id || ('tool_' + Date.now()),
        name: toolCall.name,
        target: toolTarget,
        status: toolStatus,
        durationMs: toolDurationMs,
        summaryHeader,
        lspCheck,
      });
      if (toolCall.name === 'spawn_parallel_subagents') {
        recordExecutionEngineNode({
          name: 'Subagents',
          stage: 'parallel_cluster',
          status: toolStatus === 'success' ? 'passed' : 'intervened',
          latencyMs: toolDurationMs,
          details: `${toolResult?.completed_count ?? toolResult?.tasks_completed ?? 0} worker(s) · ~${toolResult?.saved_vram_tokens || 0} tok saved`,
        });
        if (toolResult?.saved_vram_tokens > 0) {
          recordExecutionRamActivity({
            hitsDelta: 1,
            tokensSavedDelta: toolResult.saved_vram_tokens,
            pagedOutDelta: 1,
          });
        }
      } else if (toolCall.name === 'run_project_tests' || toolCall.name === 'run_tests') {
        recordExecutionEngineNode({
          name: 'Test Runner',
          stage: toolResult?.framework || 'test_engine',
          status: toolResult?.passed === false ? 'intervened' : 'passed',
          latencyMs: toolDurationMs,
          details: toolResult?.passed === false
            ? `${toolResult?.summary?.failed_count ?? 1} test failure(s)`
            : `All ${toolResult?.summary?.total ?? ''} tests passed`,
        });
      }
      if (toolCall.name === 'spawn_parallel_subagents' && toolResult?.clusterSnapshot) {
        turnTimelineEvents.push(toolResult.clusterSnapshot);
      } else {
        turnTimelineEvents.push({
          type: 'tool',
          id: toolCall.id || ('tool_' + Date.now()),
          name: toolCall.name,
          summaryHeader,
          target: String(toolTarget).slice(0, 140),
          lineRange,
          lspCheck,
          argsSummary: JSON.stringify(parsedToolArgs).slice(0, 600),
          status: toolStatus,
          durationMs: toolDurationMs,
          exitCode: toolResult?.exit_code ?? null,
          outputSummary: String(rawOutStr || '').slice(0, 2560),
          timestamp: Date.now(),
        });
      }
      if (toolResult?.lsp_post_edit_alert) {
        turnTimelineEvents.push({
          type: 'error',
          title: `LSP Post-Edit Alert (${toolTarget})`,
          message: String(toolResult.lsp_post_edit_alert).slice(0, 600),
          timestamp: Date.now(),
        });
      }
      if (toolStatus === 'blocked' && rawErrStr) {
        turnTimelineEvents.push({
          type: 'error',
          title: `Policy Block (${toolCall.name})`,
          message: rawErrStr.slice(0, 500),
          timestamp: Date.now(),
        });
      }

      if (toolCall.name === 'update_task_plan' && !toolResult?.error) {
        const planTitle = toolResult?.title || parsedToolArgs?.title;
        const planTasks = toolResult?.tasks || parsedToolArgs?.tasks;
        turnTaskPlanSnapshot = { title: planTitle, tasks: planTasks };
        syncActiveTaskPlan({ title: planTitle, tasks: planTasks, _autoSynthesized: false });
        upsertTaskPlanCard({
          title: planTitle,
          tasks: planTasks,
          turnCard: activeTurnCard?.card,
        });
      }

      // Rust Loop Guard + Recovery Engine: structured [ERROR CAUSE] / [FIX BLOCKS] & scoped breaker
      const toolErrText = toolResult?.error
        || (toolResult?.exit_code !== undefined && toolResult.exit_code !== 0
          ? (toolResult.stderr || `exit ${toolResult.exit_code}`)
          : null);
      if (toolErrText) {
        lastErrorForPageIn = String(toolErrText).slice(0, 240);
        const toolTarget = toolCall.arguments?.path || toolCall.arguments?.file_path || toolCall.arguments?.command || '';
        try {
          const rx = await invoke('engine_format_recovery', {
            toolName: toolCall.name,
            targetPath: toolTarget || null,
            rawError: String(toolErrText),
          });
          if (rx?.formatted) {
            toolResult.error = rx.formatted;
          }
          const errVerdict = await invoke('engine_record_step_and_check_loop', {
            stepKind: 'tool_error',
            toolName: toolCall.name,
            targetPath: String(toolTarget),
            rawError: String(toolErrText),
          });
          if (errVerdict?.action === 'halt') {
            recordExecutionEngineNode({
              name: 'Verification',
              stage: 'loop_guard_halt',
              status: 'blocked',
              latencyMs: 0,
              details: `Circuit Breaker halted ${toolCall.name} on repeated error`,
            });
            isLoopRunning = false;
            const summary = String(toolErrText).slice(0, 320);
            turnTimelineEvents.push({
              type: 'error',
              title: `Agent Circuit Breaker Tripped (${toolCall.name})`,
              message: summary,
              timestamp: Date.now(),
            });
            appendTimelineCard(
              'assistant',
              `### ⚡ Agent Circuit Breaker Tripped\n${errVerdict.engine_reason || ''}\n\n\`\`\`text\n${summary}\n\`\`\`\n\nPlease review the blocker or clarify how you'd like to proceed.`,
              Date.now()
            );
            showToast('⚡ Agent Circuit Breaker tripped on repeated identical error', 'warning', 4500);
            break;
          }
        } catch (recErr) {
          console.warn('[OrbitalX] engine_format_recovery warning:', recErr);
        }
      } else {
        lastErrorHash = null;
        lastErrorForPageIn = '';
        consecutiveSameErrorCount = 0;
      }

      // Auto-Learned Repo Memory Extractor: persist verified test/build commands safely
      if (['run_project_tests', 'verify_build', 'run_command'].includes(toolCall.name) && toolResult && !toolResult.error) {
        recordVerifiedCommandMemory(toolCall.name, toolCall.arguments, toolResult);
      }

      // FIX 3: notify the explorer after any filesystem mutation so the
      // tree refreshes automatically — no manual reload needed
      if (['write_file', 'patch_file', 'edit_symbol_body', 'delete_file', 'delete_directory', 'rename_file', 'create_directory', 'batch_delete_files', 'vfs_shadow_write', 'vfs_commit', 'vfs_rollback'].includes(toolCall.name)) {
        window.dispatchEvent(new CustomEvent('orbital:files-changed', { detail: { tool: toolCall.name, path: toolCall.arguments?.path, source: 'ai' } }));
        import('../app.js').then(m => m.updateVfsStatusIndicator()).catch(() => {});
      }

      // FIX 4: auto-save a progress memory milestone when the agent writes
      // significant files — so the project state survives context resets
      if (['write_file', 'patch_file', 'edit_symbol_body'].includes(toolCall.name) && toolCall.arguments?.path) {
        autoSaveTaskMilestone(toolCall.arguments.path, sessionToolTally);
      }

      // Compact before storing: the model needs the outcome, not the full
      // file bodies / command output, on every subsequent request.
      state.conversation.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: toolResultForContext(toolCall.name, toolCall.arguments, toolResult),
      });

      import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});
    }
  }

  const finalTurnCalibration = evidenceLedger.computeCalibration(accumulatedNarrative, initialUserPrompt);
  const tailGraphSnap = await ensureFinalizedGraph();
  if (activeTurnCard && !turnHasFinalized) {
    if (!accumulatedNarrative && Object.keys(sessionToolTally).length === 0) {
      activeTurnCard.card?.remove();
    } else {
      activeTurnCard.finalize(accumulatedNarrative || '*(completed)*', finalTurnCalibration, turnModifiedFiles, tailGraphSnap);
      attachMessageActions(activeTurnCard.card, {
        role: 'assistant',
        messageId: turnAssistantMid,
        getText: () => accumulatedNarrative,
        onRegenerate: () => regenerateFromAssistant(turnAssistantMid),
      });
    }
    turnHasFinalized = true;
  } else if (activeTurnCard?.card && tailGraphSnap) {
    renderExecutionInspectorDrawer(activeTurnCard.card, tailGraphSnap, turnModifiedFiles);
  }
  activeTurnCard = null;
  runtimeState.activeTurnCard = null;

  // Record Multi-Turn Conversational Memory & Grounding Anchor
  activeExecutionMemory.lastTurn = {
    userPrompt: initialUserPrompt,
    assistantSummary: (accumulatedNarrative || '').slice(0, 350),
    filesTouched: Array.from(turnModifiedFiles ? turnModifiedFiles.keys() : []),
    toolsUsed: Object.keys(sessionToolTally),
    calibration: finalTurnCalibration
  };

  // Ensure completed assistant message + rich timeline artifacts are recorded in state.conversation
  attachTurnArtifactsToAssistantMsg(finalTurnCalibration, tailGraphSnap);
  import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});

  if (iteration >= maxIterations) {
    // FIX 11: offer a one-click continue instead of a dead-end message
    const timeline = document.getElementById('agent-timeline');
    if (timeline) {
      const card = document.createElement('div');
      card.className = 'session-summary-card';
      card.style.cssText = 'margin: 8px 0; padding: 10px 14px; border: 1px solid var(--accent-orange); border-radius: 8px; background: color-mix(in srgb, var(--accent-orange) 8%, var(--bg-surface)); display: flex; align-items: center; gap: 12px; justify-content: space-between;';
      card.innerHTML = `
        <div>
          <strong style="color: var(--accent-orange);">Step limit reached (${maxIterations})</strong>
          <span style="color: var(--text-secondary); font-size: 11px;"> — the agent paused to prevent infinite loops. The task may not be fully complete.</span>
        </div>
        <button class="btn btn-primary btn-sm" id="btn-continue-task" style="white-space: nowrap;">Continue Task</button>
      `;
      timeline.appendChild(card);
      card.scrollIntoView({ block: 'end' });
      card.querySelector('#btn-continue-task')?.addEventListener('click', async () => {
        card.remove();
        appendTimelineCard('assistant', '▶️ Continuing task from where it stopped…');
        isLoopRunning = true;
        setAgentBusy(true);
        try {
          state.conversation.push({
            role: 'user',
            content: 'Continue the task from where you stopped. Pick up exactly where you left off — do not restart or repeat work already done.',
            _ephemeral: true,
            timestamp: Date.now(),
          });
          await runAgentLoop(initialUserPrompt, activeTask, plan);
        } finally {
          isLoopRunning = false;
          setAgentBusy(false);
          updateStatusBarAgentStatus();
        }
      });
    }
  }

  // Rust Verification Engine: reconcile pending/in_progress plan items when VFS/disk files were written
  const reconciledPlan = turnTaskPlanSnapshot || state.ai?.activeTaskPlan || state.orchestrator?.activePlan;
  if (!runtimeState.wasCancelledByUser && reconciledPlan && Array.isArray(reconciledPlan.tasks) && turnModifiedFiles.size > 0) {
    try {
      const recOut = await invoke('engine_reconcile_tasks', {
        modifiedFiles: Array.from(turnModifiedFiles.keys()),
        tasks: reconciledPlan.tasks.map(t => ({
          id: String(t.id || ''),
          label: String(t.label || t.title || ''),
          status: String(t.status || 'pending'),
          files: Array.isArray(t.files) ? t.files.map(String) : [],
        })),
      });
      if (recOut?.updated_ids?.length > 0) {
        const updatedSet = new Set(recOut.updated_ids);
        for (const t of reconciledPlan.tasks) {
          if (updatedSet.has(String(t.id || ''))) {
            t.status = 'completed';
            t.evidence = t.evidence || recOut.summary;
          }
        }
        syncActiveTaskPlan(reconciledPlan);
      }
    } catch (recErr) {
      console.warn('[OrbitalX] engine_reconcile_tasks warning:', recErr);
    }
  }

  // I3: end-of-run summary card
  if (sessionStats.turns > 0 && !runtimeState.wasCancelledByUser) {
    const finalCalibration = evidenceLedger.computeCalibration(
      state.conversation.filter(m => m.role === 'assistant').slice(-1)[0]?.content || '',
      initialUserPrompt
    );
    appendSessionSummaryCard(sessionStats, iteration, finalCalibration);
    appendAgentChangedFilesSummaryCard('completed');
  }
  // K3: native notification when the window is hidden during a run
  window.dispatchEvent(new CustomEvent('orbital:agent-run-finished', { detail: { steps: iteration } }));

  // I6: silent background memory extraction — never interrupts the user
  autoExtractProjectFacts();

  updateStatusBarAgentStatus();
}

if (typeof window !== 'undefined') {
  window.addEventListener('orbital:resume-blocked-plan', (e) => {
    const plan = e?.detail?.plan || state.orchestrator?.activePlan || state.ai?.activeTaskPlan;
    if (!plan || !Array.isArray(plan.tasks) || isLoopRunning) return;
    if (plan.blockedTaskId) {
      const t = plan.tasks.find(x => x.id === plan.blockedTaskId);
      if (t) {
        t.retries = 0;
        t.status = 'pending';
      }
    } else {
      plan.tasks.forEach(t => {
        if (t.status === 'blocked' || t.status === 'failed') {
          t.retries = 0;
          t.status = 'pending';
        }
      });
    }
    plan.status = 'in_progress';
    syncActiveTaskPlan(plan);
    const planCard = plan.id ? document.getElementById(plan.id) : null;
    executePlanPhases(plan, planCard);
  });
}

// ---------------------------------------------------------------------------
// FIX 4: save a completion memory when a task finishes — the model can recall
// what was done in previous sessions via list_memories / search_project_memory
// ---------------------------------------------------------------------------


export function approved_wrapper(approval) {
  // requestUserApproval historically resolved boolean; newer call resolves
  // { approved, remember }. Normalize both.
  return typeof approval === 'object' ? !!approval.approved : !!approval;
}

// Track files read in the current session to enforce Read-Before-Write
const readFilesInSession = new Set();

function normalizeSessionPath(filePath) {
  let p = String(filePath || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const root = String(state.workspace?.rootPath || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (root && p.toLowerCase().startsWith(root.toLowerCase() + '/')) {
    p = p.slice(root.length + 1);
  }
  return p.replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}

export function markFileReadInSession(filePath) {
  const norm = normalizeSessionPath(filePath);
  if (norm) readFilesInSession.add(norm);
}

export function clearReadFilesInSession() {
  readFilesInSession.clear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('orbital:session-reset', () => {
    clearReadFilesInSession();
    if (state.ai) state.ai.activeTaskPlan = null;
  });
  window.addEventListener('orbital:mark-file-read', (e) => {
    if (e?.detail?.path) markFileReadInSession(e.detail.path);
  });
}

/**
 * Extract exported function/class/const signatures so subsequent multi-file edits
 * use exact parameter lists and import names without hallucinating.
 */
export function extractExportedSignatures(filePath, content) {
  const sigs = [];
  const lines = String(content || '').split('\n');
  for (const raw of lines) {
    const t = raw.trim();
    const m = t.match(/^(?:export\s+(?:async\s+)?function\s+\w+\s*\([^)]*\)|export\s+const\s+\w+\s*=|export\s+class\s+\w+|pub\s+(?:async\s+)?fn\s+\w+\s*\([^)]*\)|def\s+\w+\s*\([^)]*\))/);
    if (m) {
      sigs.push(m[0].slice(0, 90));
      if (sigs.length >= 8) break;
    }
  }
  return sigs;
}

/**
 * Classify whether a user turn intends code explanation/discussion vs file mutation.
 * Mixed prompts (explanation + mutation verbs) prioritize 'mutation'.
 */
export function classifyTurnIntent({ mode, brainstorm, promptText }) {
  if (mode === 'ask' || brainstorm === true) {
    return 'explanation';
  }
  const text = String(promptText || '').trim();
  const hasMutationIntent = /\b(create|build|implement|refactor|convert|fix|update|delete|remove|edit|modify|write|add|patch|rename|migrate|scaffold|setup|set up|install|deploy|generate)\b/i.test(text);
  if (hasMutationIntent) {
    return 'mutation';
  }
  const hasExplanationIntent = /\b(explain|understand|walk\s+through|walkthrough|teach|describe|summarize|compare|review|analyze|what\s+does|how\s+does|why\s+does|can\s+you\s+explain|tell\s+me\s+about|show\s+me\s+how)\b/i.test(text);
  if (hasExplanationIntent) {
    return 'explanation';
  }
  return 'mutation';
}

/**
 * Multi-stage deterministic JSON repair for malformed or slightly truncated tool arguments.
 */
export function repairMalformedToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') {
    return { ok: true, value: rawArgs, repaired: false };
  }
  if (typeof rawArgs !== 'string') {
    return { ok: false, error: 'Tool arguments must be a JSON object or string.' };
  }

  let text = rawArgs.trim();
  // Stage 1: Strip markdown code fences wrapping JSON
  if (text.startsWith('```')) {
    text = text.replace(/^```[a-zA-Z0-9_-]*\s*\r?\n?/, '').replace(/\r?\n?```\s*$/, '').trim();
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return { ok: true, value: parsed, repaired: false };
  } catch (_) {}

  // Stage 2: Escape unescaped control chars inside string literals & strip trailing commas
  let escaped = '';
  let inString = false;
  let escapeNext = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escapeNext) {
      escaped += ch;
      escapeNext = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped += ch;
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      escaped += ch;
      continue;
    }
    if (inString) {
      if (ch === '\n') { escaped += '\\n'; continue; }
      if (ch === '\r') { escaped += '\\r'; continue; }
      if (ch === '\t') { escaped += '\\t'; continue; }
    }
    escaped += ch;
  }
  const noTrailingCommas = escaped.replace(/,\s*([}\]])/g, '$1');
  try {
    const parsed = JSON.parse(noTrailingCommas);
    if (parsed && typeof parsed === 'object') return { ok: true, value: parsed, repaired: true };
  } catch (_) {}

  // Stage 3: Balance unclosed quotes and brackets/braces if truncated
  let balanced = noTrailingCommas;
  if (inString) {
    balanced += '"';
  }
  const stack = [];
  let strOpen = false;
  let esc = false;
  for (let i = 0; i < balanced.length; i++) {
    const ch = balanced[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\' && strOpen) { esc = true; continue; }
    if (ch === '"') { strOpen = !strOpen; continue; }
    if (!strOpen) {
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
      }
    }
  }
  balanced = balanced.replace(/,\s*$/, '');
  while (stack.length > 0) {
    balanced += stack.pop();
  }
  try {
    const parsed = JSON.parse(balanced);
    if (parsed && typeof parsed === 'object') return { ok: true, value: parsed, repaired: true };
  } catch (_) {}

  return {
    ok: false,
    error: 'Malformed or truncated JSON tool arguments. Split large edits into smaller incremental write_file or patch_file calls.',
  };
}

function isCodeFileForLsp(filePath) {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|c|cpp|h|css|json)$/i.test(String(filePath || '').trim());
}

function diagSignature(d) {
  return `${String(d?.severity || '').toLowerCase()}:${d?.range?.start?.line ?? 0}:${d?.code || ''}:${d?.message || ''}`;
}

function computeCompactDiffAndRange(oldText = '', newText = '', maxLines = 40) {
  const oldLines = oldText ? String(oldText).split('\n') : [];
  const newLines = newText ? String(newText).split('\n') : [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  const deletions = Math.max(0, oldEnd - start + 1);
  const additions = Math.max(0, newEnd - start + 1);
  const rangeStart = start + 1;
  const rangeEnd = Math.max(rangeStart, newEnd + 1);
  const lineRange = (additions > 0 || deletions > 0) ? `L${rangeStart}–${rangeEnd}` : null;

  const hunks = [];
  if (additions > 0 || deletions > 0) {
    hunks.push(`@@ -${rangeStart},${deletions} +${rangeStart},${additions} @@`);
    const ctxPreStart = Math.max(0, start - 2);
    for (let i = ctxPreStart; i < start; i++) hunks.push(`  ${oldLines[i]}`);
    for (let i = start; i <= oldEnd; i++) {
      if (hunks.length >= maxLines) break;
      hunks.push(`- ${oldLines[i]}`);
    }
    for (let i = start; i <= newEnd; i++) {
      if (hunks.length >= maxLines) break;
      hunks.push(`+ ${newLines[i]}`);
    }
  }
  return {
    additions,
    deletions,
    lineRange,
    diffSnippet: hunks.slice(0, maxLines).join('\n'),
  };
}

function formatToolSummaryHeader({ name, target, lineRange, status, durationMs, exitCode, isNew }) {
  const shortTarget = target ? String(target).split(/[\\/]/).slice(-2).join('/') : '';
  const durLabel = durationMs ? (durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`) : '';
  if (name === 'patch_file' || name === 'edit_symbol_body' || name === 'write_file' || name === 'vfs_shadow_write') {
    const verb = isNew ? 'Created' : 'Edited';
    const rangeTxt = lineRange ? ` (${lineRange})` : '';
    return `${verb} ${shortTarget || target}${rangeTxt}`;
  }
  if (name === 'delete_file') return `Deleted ${shortTarget || target}`;
  if (name === 'run_command') {
    const exitPart = exitCode !== null && exitCode !== undefined ? `exit ${exitCode}` : status;
    return `Ran ${String(target || '').slice(0, 48)}${durLabel ? ` (${exitPart} · ${durLabel})` : ` (${exitPart})`}`;
  }
  if (name === 'read_file' || name === 'read_file_lines') {
    return `Read ${shortTarget || target}`;
  }
  if (name === 'read_skill') return `Loaded skill ${target}`;
  if (name === 'inspect_mcp_server') return `Inspected MCP ${target}`;
  return shortTarget ? `${name} · ${shortTarget}` : name;
}

/**
 * Extract fenced code blocks that have identifiable target file paths from prose output
 * (common with small local models like llama3.2:3b / qwen3 after multi-turn context buildup).
 */
export function extractProseFileBlocks(markdownText, { initialUserPrompt = '', activeTask = null, stateEditor = null } = {}) {
  const text = String(markdownText || '');
  const results = [];
  const seenPaths = new Set();

  // 0. Dual-Protocol XML <file path="...">...</file> tags (highest precision for local models)
  const xmlRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let xmlMatch;
  while ((xmlMatch = xmlRegex.exec(text)) !== null) {
    const cleanPath = String(xmlMatch[1] || '')
      .trim()
      .replace(/^[/"'\\\s`]+|[/"'\\\s`:]+$/g, '')
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/');
    const code = String(xmlMatch[2] || '').replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    if (!cleanPath || cleanPath.length > 160 || cleanPath.includes('..') || /^https?:/i.test(cleanPath) || !code.trim()) continue;
    const norm = cleanPath.toLowerCase();
    if (seenPaths.has(norm)) continue;
    seenPaths.add(norm);
    const ext = cleanPath.includes('.') ? cleanPath.split('.').pop().toLowerCase() : '';
    results.push({ path: cleanPath, lang: ext, code, protocol: 'xml' });
  }

  // Strip XML <file> blocks before scanning markdown fences so we never double-parse nested fences
  const textWithoutXml = text.replace(xmlRegex, '\n');
  const codeBlockRegex = /```([a-zA-Z0-9_.-]+)?\s*(?:\r?\n)([\s\S]+?)```/g;
  const rawBlocks = [];
  let match;
  while ((match = codeBlockRegex.exec(textWithoutXml)) !== null) {
    const lang = (match[1] || '').trim().toLowerCase();
    const code = (match[2] || '').trim();
    if (code.length > 25) {
      rawBlocks.push({ lang, code, index: match.index });
    }
  }
  if (rawBlocks.length === 0) return results;

  for (const block of rawBlocks) {
    let targetPath = null;

    // 1. Inside top 3 lines of fence (supports spaces in folders like `// test 1/backend/app.js`, `# test 1/app.py`, `/* path/file.css */`, `-- sql/schema.sql`)
    const topLines = block.code.split('\n').slice(0, 3).join('\n');
    const commentMatch = topLines.match(/(?:^|\n)\s*(?:\/\/|#|<!--|\/\*|--)\s*(?:filename|filepath|file)?\s*[:=]?\s*([a-zA-Z0-9][a-zA-Z0-9_\-. /\\]*\.(?:[a-zA-Z0-9]{2,}|[chdCH]))\s*(?:\*\/|-->)?(?:\s*$|\r?\n)/i);
    if (commentMatch) {
      targetPath = commentMatch[1];
    }

    // 2. Markdown heading, bold filename (`**File: src/api/user.ts**`), or inline code immediately preceding the fence
    if (!targetPath) {
      const tailLines = textWithoutXml
        .substring(Math.max(0, block.index - 300), block.index)
        .trimEnd()
        .split(/\r?\n/)
        .slice(-3)
        .join('\n');
      const beforeMatch =
        tailLines.match(/(?:^|\n)\s*(?:#{1,4}\s*|\*\*|`)?(?:file(?:path)?|path)?\s*[:`"']*\s*([a-zA-Z0-9][a-zA-Z0-9_\-. /\\]*\.(?:[a-zA-Z0-9]{2,}|[chdCH]))[`"'\*:\s]*$/i) ||
        tailLines.match(/(?:create|write|edit|update|into|for)\s+[`"']?([a-zA-Z0-9][a-zA-Z0-9_\-. /\\]*\.(?:[a-zA-Z0-9]{2,}|[chdCH]))[`"'\*:\s]*$/i);
      if (beforeMatch) {
        targetPath = beforeMatch[1];
      }
    }

    // 3. Single-file explicit prompt / task / active tab fallback (never guess across multi-block dumps)
    if (!targetPath && rawBlocks.length === 1) {
      if (initialUserPrompt) {
        const promptFileMatch =
          initialUserPrompt.match(/\b(?:into|in|to|file|create|write|make|add|update)\s+[`"']?([a-zA-Z0-9][a-zA-Z0-9_\-. /\\]*\.(?:[a-zA-Z0-9]{2,}|[chdCH]))[`"']?/i) ||
          initialUserPrompt.match(/\b([a-zA-Z0-9_\-./\\]+\.(?:[a-zA-Z0-9]{2,}|[chdCH]))\b/);
        if (promptFileMatch) targetPath = promptFileMatch[1];
      }
      if (!targetPath && activeTask?.files?.[0]) {
        targetPath = activeTask.files[0];
      }
      if (!targetPath && stateEditor?.activeTabId) {
        const activeTab = stateEditor.tabs?.find(t => t.id === stateEditor.activeTabId);
        if (activeTab?.path) targetPath = activeTab.path;
      }
    }

    if (!targetPath) continue;
    const cleanPath = targetPath
      .replace(/\*\/$|-->/g, '')
      .replace(/^[/"'\\\s`]+|[/"'\\\s`:]+$/g, '')
      .replace(/\\/g, '/')
      .replace(/\s{2,}/g, ' ');
    if (!cleanPath || cleanPath.length > 160 || cleanPath.includes('..') || /^https?:/i.test(cleanPath)) continue;
    const dot = cleanPath.lastIndexOf('.');
    const ext = dot !== -1 ? cleanPath.slice(dot + 1).toLowerCase() : '';
    if (ext === 'j' || (ext.length === 1 && !['c', 'h', 'd', 'r'].includes(ext))) continue;

    const norm = cleanPath.toLowerCase();
    if (seenPaths.has(norm)) continue;
    seenPaths.add(norm);
    results.push({ path: cleanPath, lang: block.lang, code: block.code });
  }
  return results;
}

/**
 * Detects a trailing unclosed fenced code block (e.g., when finish_reason === 'length')
 * and extracts its target file path so continuation prompts know which file to finish next.
 */
export function detectTruncatedProseFile(markdownText) {
  const text = String(markdownText || '');

  // Check unclosed <file path="..."> XML block first
  const xmlRegex = /<file\s+path=["']([^"']+)["']\s*>[\s\S]*?<\/file>/gi;
  let lastXmlEnd = 0;
  while (xmlRegex.exec(text) !== null) {
    lastXmlEnd = xmlRegex.lastIndex;
  }
  const xmlTail = text.slice(lastXmlEnd);
  const unclosedXml = xmlTail.match(/<file\s+path=["']([^"']+)["']\s*>/i);
  if (unclosedXml) {
    return String(unclosedXml[1] || '').trim().replace(/\\/g, '/');
  }

  const codeBlockRegex = /```([a-zA-Z0-9_.-]+)?\s*(?:\r?\n)([\s\S]+?)```/g;
  let lastClosedEnd = 0;
  while (codeBlockRegex.exec(text) !== null) {
    lastClosedEnd = codeBlockRegex.lastIndex;
  }
  const tail = text.slice(lastClosedEnd);
  const openIdx = tail.indexOf('```');
  if (openIdx === -1) return null;

  const afterOpen = tail.slice(openIdx);
  const firstComment = afterOpen.match(/```[a-zA-Z0-9_.-]*\s*\r?\n\s*(?:\/\/|#|<!--|\/\*|--)\s*(?:filename|filepath|file)?\s*[:=]?\s*([a-zA-Z0-9][a-zA-Z0-9_\-. /\\]*\.(?:[a-zA-Z0-9]{2,}|[chdCH]))/i);
  if (firstComment) return firstComment[1].trim().replace(/\\/g, '/');

  const preTail = tail.slice(0, openIdx).trimEnd().split(/\r?\n/).slice(-3).join('\n');
  const headingMatch = preTail.match(/(?:^|\n)\s*(?:#{1,4}\s*|\*\*|`)?(?:file(?:path)?|path)?\s*[:`"']*\s*([a-zA-Z0-9][a-zA-Z0-9_\-. /\\]*\.(?:[a-zA-Z0-9]{2,}|[chdCH]))[`"'\*:\s]*$/i);
  return headingMatch ? headingMatch[1].trim().replace(/\\/g, '/') : null;
}

/**
 * Routes extracted prose code blocks through real `processToolCallWithPolicy` (`write_file`)
 * so Read-Before-Write, placeholder elision guards, VFS staging, and Accept/Reject diffs apply uniformly.
 */
export async function extractAndExecuteProseFileBlocks(blocks, { turnTimelineEvents = [], evidenceLedger = null, activeExecutionMemory = null } = {}) {
  const bridged = [];
  for (const blk of blocks) {
    if (blk?.path && blk?.code) {
      autoAdvanceSynthesizedTask(blk.path, 'pending');
    }
  }
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i];
    if (!blk?.path || !blk?.code) continue;

    // Ensure Read-Before-Write is respected if the target file already exists on disk
    const norm = normalizeSessionPath(blk.path);
    if (!readFilesInSession.has(norm)) {
      let existsOnDisk = false;
      try {
        await invoke('read_file', { path: blk.path });
        existsOnDisk = true;
      } catch (_) {}
      if (existsOnDisk) {
        await processToolCallWithPolicy({
          id: `prose_read_${Date.now()}_${i}`,
          name: 'read_file',
          arguments: { path: blk.path },
        });
      }
    }

    const tc = {
      id: `prose_write_${Date.now()}_${i}`,
      name: 'write_file',
      arguments: {
        path: blk.path,
        content: blk.code,
        description: `Prose-to-tool auto-bridge write to ${blk.path}`,
      },
    };
    const res = await processToolCallWithPolicy(tc);
    evidenceLedger?.recordToolCall?.(tc, res);
    renderRichToolResult(tc, res);

    if (!res?.error) {
      sessionToolTally['write_file'] = (sessionToolTally['write_file'] || 0) + 1;
      bridged.push({ path: blk.path, lines: blk.code.split('\n').length });
      activeExecutionMemory?.completedActions?.push?.(`Wrote ${blk.path} via prose-to-tool VFS bridge.`);
      turnTimelineEvents.push({
        type: 'tool',
        id: tc.id,
        name: 'write_file',
        summaryHeader: `Auto-bridged ${blk.path.split(/[\\/]/).pop()}`,
        target: blk.path,
        argsSummary: JSON.stringify({ path: blk.path, bytes: blk.code.length }),
        status: 'success',
        durationMs: 1,
        outputSummary: `Staged in VFS via prose-to-tool auto-bridge (${blk.code.split('\n').length} lines)`,
      });
    }
  }
  return bridged;
}

// File-level mutual exclusion queue preventing concurrent speculative lane writes from colliding on the same file
const activeFileWriteLocks = new Map();

async function withFileWriteLock(filePath, fn) {
  const key = normalizeSessionPath(filePath);
  if (!key) return fn();
  const prev = activeFileWriteLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  const queued = prev.then(() => next, () => next);
  activeFileWriteLocks.set(key, queued);
  try {
    await prev.catch((e) => console.warn('[OrbitalX] previous file lock rejected:', e));
    return await fn();
  } finally {
    release();
    if (activeFileWriteLocks.get(key) === queued) {
      activeFileWriteLocks.delete(key);
    }
  }
}

export async function processToolCallWithPolicy(toolCall, toolContext = null) {
  const lockable = ['write_file', 'patch_file', 'edit_symbol_body', 'delete_file', 'rename_file', 'vfs_shadow_write'].includes(toolCall?.name);
  let rawArgs = toolCall?.arguments;
  if (typeof rawArgs === 'string') {
    const rep = repairMalformedToolArgs(rawArgs);
    if (rep.ok) rawArgs = rep.value;
  }
  const lockPath = lockable && rawArgs && typeof rawArgs === 'object'
    ? (rawArgs.path || rawArgs.file_path || rawArgs.filePath || '')
    : '';
  if (lockPath) {
    return withFileWriteLock(lockPath, () => processToolCallWithPolicyInner(toolCall, toolContext));
  }
  return processToolCallWithPolicyInner(toolCall, toolContext);
}

async function processToolCallWithPolicyInner(toolCall, toolContext = null) {
  const { name } = toolCall;
  // Multi-stage JSON repair for stringified tool arguments
  let args = toolCall.arguments;
  if (typeof args === 'string') {
    const repaired = repairMalformedToolArgs(args);
    if (!repaired.ok) {
      const boxId = appendToolBox(name, { raw_length: args.length }, 'Medium');
      updateToolBoxStatus(boxId, 'Malformed Tool Args', 'denied');
      return { error: repaired.error };
    }
    args = repaired.value;
  }
  if (!args || typeof args !== 'object') args = {};
  if (args.__malformed_args_error) {
    const boxId = appendToolBox(name, { error: 'malformed_json' }, 'Medium');
    updateToolBoxStatus(boxId, 'Malformed Tool Args', 'denied');
    return { error: String(args.__malformed_args_error) };
  }

  const hasParallelWriteScope = name === 'spawn_parallel_subagents'
    && Array.isArray(args.tasks)
    && args.tasks.some((t) => String(t?.role || '').toLowerCase().includes('writer'));
  const target = name === 'spawn_parallel_subagents'
    ? `${hasParallelWriteScope ? '[WRITE_SCOPE] ' : ''}${String(args.goal || `${Array.isArray(args.tasks) ? args.tasks.length : 0} subagents`)}`
    : (args.path || args.file_path || args.command || args.query || (args.paths ? `${args.paths.length} files` : ""));

  // Pre-tool Grounding & Safety Check (Scientific Evidence Validation)
  const preCheck = getActiveEvidenceLedger().evaluatePreToolSafety(name, args);
  if (preCheck && !preCheck.grounded && preCheck.advisory) {
    console.warn(`[Evidence Validation] ${preCheck.advisory}`);
  }

  // 1. Evaluate policy in Rust (MODE is strictly 'agent_pro' | 'dev' | 'user'; Ask is enforced via interactionType)
  const isAskInteraction = state.ai?.interactionType === 'ask';
  const policyMode = ['agent_pro', 'dev', 'user'].includes(state.agentMode)
    ? state.agentMode
    : (localStorage.getItem('orbital_last_exec_mode') || 'dev');
  const decision = await invoke('evaluate_tool_policy', {
    toolName: name,
    target,
    mode: policyMode,
  });

  const toolBoxId = appendToolBox(name, args, decision.risk);

  // Check if blocked by security constraint
  if (!decision.allowed) {
    updateToolBoxStatus(toolBoxId, `Blocked: ${decision.reason}`, 'denied');
    appendTimelineCard('assistant', `🛑 **Security Violation**: ${decision.reason}`);
    return { error: `Security Policy Violation: ${decision.reason}` };
  }

  // Task 3: Ask Type or Brainstorm mode — block mutating tool calls
  const isBrainstorm = (getAgentFlags().brainstorm ?? state.ai.settings?.brainstormEnabled) === true;
  const MUTATING_TOOLS_DENYLIST = ['write_file', 'patch_file', 'edit_symbol_body', 'create_file', 'delete_file',
    'run_command', 'bash', 'execute', 'shell', 'edit_file', 'create_directory',
    'delete_directory', 'delete_folder', 'rename_file', 'batch_delete_files',
    'vfs_shadow_write', 'vfs_delete_file', 'vfs_commit', 'vfs_rollback', 'apply_diff',
    'move_workspace_entry', 'copy_workspace_entry'];
  if (isAskInteraction && MUTATING_TOOLS_DENYLIST.includes(name)) {
    updateToolBoxStatus(toolBoxId, 'Blocked (Ask Type — Read-Only)', 'denied');
    invoke('log_agentic_event', {
      entry: {
        event_type: 'POLICY_DECISION',
        interaction_type: 'Ask',
        mode: policyMode,
        tool_name: name,
        target_path: target || null,
        policy_decision: 'BLOCKED (Interaction Type is Ask — Read-Only)',
        outcome: 'blocked',
      },
      flushImmediately: true,
    }).catch((e) => console.warn('[OrbitalX] log_agentic_event failed:', e));
    return { error: `Ask Type is Read-Only: '${name}' cannot modify files or run commands. Switch Interaction Type to Chat to apply changes.` };
  }
  if (isBrainstorm && (MUTATING_TOOLS_DENYLIST.includes(name) || hasParallelWriteScope)) {
    updateToolBoxStatus(toolBoxId, 'Blocked (Brainstorm Mode)', 'denied');
    appendTimelineCard('assistant', `[brainstorm mode] File mutations disabled — plan only. Use read-only tools and present your plan.`);
    return { error: `[brainstorm mode] File mutations disabled — plan only. Use read-only tools and present your plan.` };
  }

  // Mandatory Read-Before-Write enforcement:
  // - In AgentPro / Developer modes, `write_file` / `vfs_shadow_write` on an existing file auto-snapshots it first so VFS diffs work cleanly without blocking.
  // - `patch_file` (or `User` mode) enforces Read-Before-Write if the file was never read or snapshotted.
  if ((name === 'patch_file' || name === 'edit_symbol_body' || name === 'write_file' || name === 'vfs_shadow_write') && args && args.path) {
    const normPath = normalizeSessionPath(args.path);
    if (!readFilesInSession.has(normPath)) {
      let existsOnDiskOrVfs = false;
      try {
        await invoke('read_file', { path: args.path });
        existsOnDiskOrVfs = true;
      } catch (_) {
        existsOnDiskOrVfs = false;
      }
      if (existsOnDiskOrVfs) {
        const isAutoSnapshotAllowed = (name === 'write_file' || name === 'vfs_shadow_write')
          && (policyMode === 'agent_pro' || policyMode === 'dev');
        if (isAutoSnapshotAllowed) {
          markFileReadInSession(args.path);
        } else {
          updateToolBoxStatus(toolBoxId, 'Blocked (Read-Before-Write)', 'denied');
          return {
            error: `BLOCKED (Read-Before-Write Policy): "${args.path}" already exists and has not been read in this session. Call read_file on "${args.path}" first so you preserve existing imports, framework versions, and business logic before modifying it.`,
          };
        }
      }
    }
  }

  // Rust Convention Engine & Quality Engine: sibling collision guard + syntax/stub validation
  if (name === 'write_file' && args?.path) {
    const convStarted = performance.now();
    try {
      const convRes = await invoke('engine_check_convention_and_collision', {
        targetPath: String(args.path),
        toolName: name,
      });
      if (convRes && !convRes.allowed && convRes.directive) {
        recordExecutionEngineNode({
          name: 'Convention Check',
          stage: 'pre_write',
          status: 'blocked',
          latencyMs: Math.round(performance.now() - convStarted),
          details: `Sibling collision on ${args.path}`,
        });
        updateToolBoxStatus(toolBoxId, 'Blocked (Sibling Collision)', 'denied');
        return { error: convRes.directive };
      }
      recordExecutionEngineNode({
        name: 'Convention Check',
        stage: 'pre_write',
        status: 'passed',
        latencyMs: Math.round(performance.now() - convStarted),
        details: `Verified path ${args.path}`,
      });
    } catch (convErr) {
      console.warn('[OrbitalX] engine_check_convention_and_collision warning:', convErr);
    }
  }

  if (name === 'write_file' && args?.path && typeof args?.content === 'string') {
    const normPath = String(args.path).trim().replace(/\\/g, '/').toLowerCase();
    const retries = runtimeState.qualityGateRetries?.get(normPath) || 0;
    if (retries < 1) {
      const qStarted = performance.now();
      try {
        const extVal = await invoke('engine_extract_and_validate_code', {
          filePath: String(args.path),
          content: args.content,
        });
        if (extVal?.quality && !extVal.quality.passed && extVal.quality.directive) {
          if (!runtimeState.qualityGateRetries) runtimeState.qualityGateRetries = new Map();
          runtimeState.qualityGateRetries.set(normPath, retries + 1);
          recordExecutionEngineNode({
            name: 'Quality Gate',
            stage: 'pre_write_validation',
            status: 'intervened',
            latencyMs: Math.round(performance.now() - qStarted),
            details: `Rejected stub/incomplete code for ${args.path}`,
          });
          updateToolBoxStatus(toolBoxId, 'Quality Gate Retry', 'denied');
          return { error: extVal.quality.directive };
        }
        recordExecutionEngineNode({
          name: 'Quality Gate',
          stage: 'pre_write_validation',
          status: 'passed',
          latencyMs: Math.round(performance.now() - qStarted),
          details: `Validated ${args.path}`,
        });
      } catch (qErr) {
        const gateErr = validateCodeDepthBeforeWrite(args.path, args.content);
        if (gateErr) {
          updateToolBoxStatus(toolBoxId, 'Quality Gate Retry', 'denied');
          return { error: gateErr };
        }
      }
    }
  }

  // Handle special two-stage workflow for batch_delete_files
  if (name === 'batch_delete_files' && args.paths && !args.manifest_id) {
    updateToolBoxStatus(toolBoxId, 'Preparing Deletion Manifest...', 'running');
    let manifest;
    try {
      manifest = await invoke('execute_tool', {
        name: 'batch_delete_files',
        arguments: { paths: args.paths },
        mode: state.agentMode,
      });
    } catch (mErr) {
      updateToolBoxStatus(toolBoxId, `Manifest Failed: ${mErr}`, 'failed');
      return { error: `Batch delete validation failed: ${mErr}` };
    }

    // Stage 1: Present verified deletion manifest in Dangerous Approval Card
    const approvalRes = await requestUserApproval({
      name,
      arguments: args,
      target: `${manifest.total_files} files (${Math.round(manifest.total_bytes / 1024)} KB)`,
      risk: 'Critical',
      reason: `Batch deletion of ${manifest.total_files} workspace files requested. Backend verified paths inside workspace.`,
      manifest,
    });

    if (!approved_wrapper(approvalRes)) {
      updateToolBoxStatus(toolBoxId, 'Batch Deletion Denied by User', 'denied');
      return { error: 'Batch deletion was rejected by user. No files were deleted.' };
    }

    // Stage 2: Execute verified batch deletion with manifest_id
    updateToolBoxStatus(toolBoxId, 'Executing Confirmed Batch Deletion...', 'running');
    try {
      const output = await invoke('execute_tool', {
        name: 'batch_delete_files',
        arguments: { manifest_id: manifest.manifest_id },
        mode: state.agentMode,
      });
      updateToolBoxStatus(toolBoxId, `Deleted ${output.total_deleted} files`, 'success');
      showToast(`🗑️ Batch deleted ${output.total_deleted} files`, 'success', 3000);
      return output;
    } catch (err) {
      updateToolBoxStatus(toolBoxId, `Batch Delete Failed: ${err}`, 'failed');
      return { error: err.toString() };
    }
  }

  // 2. If approval is required by policy or critical command check, display approval card
  const { isCriticalCommand } = await import('../components/terminal.js');
  const isCritical = name === 'run_command' && isCriticalCommand(args.command);
  if (isCritical) {
    decision.requires_approval = true;
    decision.risk = 'Critical';
    decision.reason = `Critical terminal command requested: "${args.command}". Requires explicit confirmation before execution.`;
  }

  const allow = state.ai.sessionAllowlist || { writes: false, commands: {} };
  const allowlisted =
    (['write_file', 'patch_file', 'edit_symbol_body', 'create_directory', 'rename_file'].includes(name) && allow.writes) ||
    (name === 'run_command' && allow.commands[args.command] && !isCritical);

  if (decision.requires_approval && !allowlisted) {
    updateToolBoxStatus(toolBoxId, 'Awaiting Approval...', 'running');

    let proposedDiff = null;
    if (name === 'write_file' && args.path && args.content) {
      try {
        proposedDiff = await invoke('get_file_diff', {
          path: args.path,
          newContent: args.content,
        });
      } catch (e) {
        console.warn("Could not preview diff:", e);
      }
    }

    // I4: preview of the file content that a deletion would destroy
    let deletePreview = null;
    if (name === 'delete_file' && args.path) {
      try {
        const fd = await invoke('read_file', { path: args.path });
        if (!fd.is_binary) {
          deletePreview = fd.content.split('\n').slice(0, 15).join('\n');
        }
      } catch (e) { /* file may already be gone */ }
    }

    // I4: warn about potentially destructive shell patterns
    let commandWarning = null;
    if (name === 'run_command' && typeof args.command === 'string') {
      const c = args.command.toLowerCase();
      const patterns = [
        [/\b(rm|del|rmdir|rd|remove-item)\b/, 'deletes files'],
        [/\b(git\s+push\s+--force|git\s+reset\s+--hard)\b/, 'rewrites git history'],
        [/\b(format|diskpart|bcdedit|vssadmin)\b/, 'operates on system storage'],
        [/\b(npm\s+publish|cargo\s+publish)\b/, 'publishes a package publicly'],
        [/\bsudo|runas\b/, 'elevates privileges'],
        [/\b(git\s+clean)\b/, 'removes untracked files'],
      ];
      const hits = patterns.filter(([re]) => re.test(c)).map(([, msg]) => msg);
      if (hits.length > 0) commandWarning = hits.join(', ');
    }

    const approval = await requestUserApproval({
      name,
      arguments: args,
      target,
      risk: decision.risk,
      reason: decision.reason,
      diff: proposedDiff,
      deletePreview,
      commandWarning,
    });

    if (approval.remember) {
      if (['write_file', 'patch_file', 'edit_symbol_body', 'create_directory', 'rename_file'].includes(name)) {
        allow.writes = true;
      } else if (name === 'run_command') {
        allow.commands[args.command] = true;
      }
      state.ai.sessionAllowlist = allow;
    }

    if (!approved_wrapper(approval)) {
      updateToolBoxStatus(toolBoxId, 'Action Denied by User', 'denied');
      return { error: "Operation was denied by user." };
    }
  }

  // Update live activity status
  let opSummary = `⚡ ${name}`;
  if (name === 'read_multiple_files') opSummary = `Reading ${(args.paths || []).length} files`;
  else if (name === 'read_file' || name === 'read_file_lines') opSummary = `Reading ${args.path}`;
  else if (name === 'find_symbol') opSummary = `Finding symbol: ${args.symbol}`;
  else if (name === 'get_project_structure') opSummary = `Scanning workspace structure`;
  else if (name === 'patch_file') opSummary = `Patching ${args.path}`;
  else if (name === 'edit_symbol_body') opSummary = `Editing ${args.symbolName || args.symbol_name || 'symbol'} in ${args.path}`;
  else if (name === 'write_file') opSummary = `Writing ${args.path}`;
  else if (name === 'delete_file') opSummary = `Deleting file: ${args.path}`;
  else if (name === 'delete_directory' || name === 'delete_folder') opSummary = `Deleting folder: ${args.path}`;
  else if (name === 'batch_delete_files') opSummary = `Batch deleting files`;
  else if (name === 'validate_changes') opSummary = `Validating changes`;
  else if (name === 'run_command') opSummary = `Running: ${args.command}`;
  else if (name === 'web_search') opSummary = `🔎 Searching web: ${args.query}`;
  else if (name === 'fetch_page') opSummary = `🌐 Fetching page: ${String(args.url || '').slice(0, 60)}`;
  else if (name === 'update_task_status') opSummary = `Task ${args.task_id} → ${args.status}`;
  else if (name === 'query_information_directory') opSummary = `Querying Knowledge Library: ${args.query || 'past data'}`;
  updateLiveActivityOp(opSummary);

  // Pre-capture original file content & LSP diagnostics snapshot before modifying a file
  let preToolFileContent = '';
  if (['write_file', 'patch_file', 'edit_symbol_body', 'vfs_shadow_write', 'delete_file'].includes(name) && args && args.path) {
    try {
      const prev = await invoke('read_file', { path: args.path });
      preToolFileContent = prev?.content || '';
    } catch (_) {}
  }
  const shouldAutoLspCheck = ['write_file', 'patch_file', 'edit_symbol_body', 'vfs_shadow_write'].includes(name) && args?.path && isCodeFileForLsp(args.path);
  const beforeLspErrorKeys = new Set();
  if (shouldAutoLspCheck) {
    try {
      const beforeDiags = await invoke('lsp_get_diagnostics', { path: args.path });
      if (Array.isArray(beforeDiags)) {
        for (const d of beforeDiags) {
          if (String(d?.severity || '').toLowerCase() === 'error') {
            beforeLspErrorKeys.add(diagSignature(d));
          }
        }
      }
    } catch (_) {}
  }

  // 3. Execute approved tool in backend (with live ReconCluster & BashStreamCard)
  agentStateMachine.transition(AGENT_STATES.EXECUTING_TOOL, { tool: name });
  let liveBashCard = null;
  const bashCallId = (name === 'run_command') ? ('bash_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)) : null;
  if (name === 'run_command' && args?.command) {
    args = {
      ...args,
      call_id: bashCallId,
      slot: args.slot || 1,
      timeout_seconds: args.timeout_seconds || 60,
    };
    ensureLiveBashListener();
    import('../components/terminal.js').then((tm) => {
      tm.ensureAgentBashTerminalStream?.();
      tm.startAgentTerminalRun?.({
        callId: bashCallId,
        slot: args.slot || 1,
        command: args.command,
        purpose: args.purpose || (args.command.startsWith('git') ? 'Git' : (args.command.includes('test') ? 'Test' : 'Command')),
        cwd: args.cwd || state.workspace?.rootPath || '',
        timeoutSecs: args.timeout_seconds || 60,
      });
    }).catch(() => {});
    const timeline = document.getElementById('agent-timeline');
    if (timeline) {
      liveBashCard = new BashStreamCard(timeline, args.command, escapeHtml, {
        callId: bashCallId,
        onKill: () => {
          invoke('kill_bash_command', { callId: bashCallId }).catch(() => {});
        },
      });
      activeBashCards.set(bashCallId, liveBashCard);
      activeBashCards.set(args.command, liveBashCard);
    }
  } else if (isReconTool(name)) {
    const timeline = document.getElementById('agent-timeline');
    if (timeline) {
      if (!modularReconCluster) modularReconCluster = new ReconCluster(timeline, escapeHtml);
      modularReconCluster.add(name, args);
    }
  } else {
    modularReconCluster = null;
  }

  if (['write_file', 'patch_file', 'edit_symbol_body', 'vfs_shadow_write'].includes(name) && args?.path) {
    autoAdvanceSynthesizedTask(args.path, 'in_progress');
  }

  updateToolBoxStatus(toolBoxId, 'Executing...', 'running');
  try {
    const output = name === 'spawn_parallel_subagents'
      ? await runParallelSubagents(args, toolContext || { turnCard: runtimeState.activeTurnCard?.card || null })
      : await invoke('execute_tool', {
          name,
          arguments: args,
          mode: state.agentMode,
        });

    if (['write_file', 'patch_file', 'edit_symbol_body', 'vfs_shadow_write'].includes(name) && args?.path && !output?.error) {
      autoAdvanceSynthesizedTask(args.path, 'completed');
    }

    if (liveBashCard) {
      if (bashCallId) activeBashCards.delete(bashCallId);
      activeBashCards.delete(args.command);
      liveBashCard.finish({
        stdout: output?.stdout || '',
        stderr: output?.stderr || '',
        exitCode: output?.exit_code ?? 0,
        durationMs: output?.duration_ms ?? null,
        success: output?.success !== false,
      });
    }
    if (['write_file', 'patch_file', 'edit_symbol_body', 'delete_file', 'vfs_shadow_write'].includes(name)) {
      diffDeck.refresh();
    }

    updateToolBoxStatus(toolBoxId, 'Success', 'success');

    // Closed-Loop Automatic Post-Edit LSP Diagnostic Check (~380ms debounce for didChange)
    if (shouldAutoLspCheck && !output?.error) {
      try {
        await new Promise((r) => setTimeout(r, 380));
        const afterDiags = await invoke('lsp_get_diagnostics', { path: args.path });
        const afterErrors = Array.isArray(afterDiags)
          ? afterDiags.filter((d) => String(d?.severity || '').toLowerCase() === 'error')
          : [];
        const newErrors = afterErrors.filter((d) => !beforeLspErrorKeys.has(diagSignature(d)));
        updateToolBoxLspBadge(toolBoxId, newErrors.length);
        recordExecutionEngineNode({
          name: 'LSP Check',
          stage: 'post_edit_diagnostics',
          status: newErrors.length > 0 ? 'intervened' : 'passed',
          latencyMs: 380,
          details: `${args.path}: ${newErrors.length} new error(s)`,
        });
        if (output && typeof output === 'object') {
          output._lspNewErrorsCount = newErrors.length;
          if (newErrors.length > 0) {
            const formattedErrs = newErrors.slice(0, 6).map((d) => {
              const ln = (d?.range?.start?.line ?? 0) + 1;
              const codeTag = d?.code ? ` [${d.code}]` : '';
              return `- Line ${ln}${codeTag}: ${d?.message || 'Syntax/Type error'}`;
            }).join('\n');
            output.lsp_post_edit_alert = `[LSP Post-Edit Alert] Your edit to ${args.path} introduced ${newErrors.length} new diagnostic error(s). Fix these immediately before proceeding:\n${formattedErrs}`;
          }
        }
      } catch (_) {}
    }

    // Track read files in session for Read-Before-Write enforcement
    if (!output?.error) {
      if ((name === 'read_file' || name === 'read_file_lines' || name === 'vfs_read_file' || name === 'write_file') && args?.path) {
        readFilesInSession.add(normalizeSessionPath(args.path));
      } else if ((name === 'delete_file' || name === 'delete_directory') && args?.path) {
        readFilesInSession.delete(normalizeSessionPath(args.path));
        if (output?.staged_in_vfs) {
          window.dispatchEvent(new CustomEvent('orbital:vfs-files-staged', { detail: { files: [args.path], source: 'delete_file' } }));
        } else {
          import('../editor/monaco.js').then(m => m.closeDeletedFileTabs?.(args.path)).catch(() => {});
          window.dispatchEvent(new CustomEvent('orbital:files-changed', { detail: { tool: name, path: args.path, deleted: true, source: 'ai' } }));
        }
      } else if (name === 'read_multiple_files' && Array.isArray(args?.paths)) {
        for (const p of args.paths) {
          if (p) readFilesInSession.add(normalizeSessionPath(p));
        }
      }
      // Page substantial file snapshots, slices, edits, AST graphs, searches, and terminal outputs into Rust RAM Spillover Pool
      const pageChunkToRam = (payload) => {
        invoke('store_ram_context_chunk', payload)
          .then((stored) => {
            if (stored) {
              recordExecutionRamActivity({
                pagedOutDelta: 1,
                chunkIds: payload?.chunkId ? [payload.chunkId] : [],
              });
              updateContextMeter(null, getEffectiveNumCtx(), null);
              window.dispatchEvent(new CustomEvent('orbital:ram-cache-updated'));
            }
          })
          .catch((err) => {
            console.warn('[Orbital RAM Cache] store_ram_context_chunk failed:', err);
          });
      };

      if ((name === 'read_file' || name === 'vfs_read_file') && args?.path && typeof output?.content === 'string' && output.content.length > 300) {
        pageChunkToRam({
          sessionId: 'active',
          chunkId: `file_${normalizeSessionPath(args.path)}`,
          kind: 'file_snapshot',
          filePath: args.path,
          keywords: [args.path, String(args.path).split(/[\\/]/).pop() || ''],
          summary: `Full snapshot of ${args.path} (${output.content.split('\n').length} lines)`,
          content: output.content,
          importance: 4,
        });
      } else if (name === 'read_file_lines' && args?.path && typeof output?.content === 'string' && output.content.length > 300) {
        pageChunkToRam({
          sessionId: 'active',
          chunkId: `lines_${normalizeSessionPath(args.path)}_${args?.start_line || 0}_${args?.end_line || 0}`,
          kind: 'file_slice',
          filePath: args.path,
          keywords: [args.path, String(args.path).split(/[\\/]/).pop() || '', `${args?.start_line || 1}-${args?.end_line || ''}`],
          summary: `Lines ${args?.start_line || 1}-${args?.end_line || 'EOF'} of ${args.path}`,
          content: output.content,
          importance: 4,
        });
      } else if (name === 'read_multiple_files') {
        const filesArr = Array.isArray(output?.files) ? output.files : [];
        for (const f of filesArr) {
          const fp = f?.path || f?.relative_path;
          if (fp && typeof f?.content === 'string' && f.content.length > 300) {
            pageChunkToRam({
              sessionId: 'active',
              chunkId: `file_${normalizeSessionPath(fp)}`,
              kind: 'file_snapshot',
              filePath: fp,
              keywords: [fp, String(fp).split(/[\\/]/).pop() || ''],
              summary: `Full snapshot of ${fp} (${f.content.split('\n').length} lines)`,
              content: f.content,
              importance: 4,
            });
          }
        }
      } else if ((name === 'write_file' || name === 'patch_file' || name === 'edit_symbol_body') && args?.path) {
        const body = name === 'write_file'
          ? String(args?.content || '')
          : String(output?.diff || args?.newBody || args?.new_body || args?.replace || args?.new_str || '');
        if (body.length > 300) {
          pageChunkToRam({
            sessionId: 'active',
            chunkId: name === 'write_file' ? `file_${normalizeSessionPath(args.path)}` : `patch_${normalizeSessionPath(args.path)}_${Date.now()}`,
            kind: name === 'write_file' ? 'file_snapshot' : 'file_patch',
            filePath: args.path,
            keywords: [args.path, String(args.path).split(/[\\/]/).pop() || '', name],
            summary: `${name} ${args.path} (${body.split('\n').length} lines)`,
            content: body.slice(0, 64000),
            importance: 5,
          });
        }
      } else if (name === 'search_files' || name === 'query_code_graph' || name === 'run_command') {
        const body = name === 'run_command'
          ? `${output?.stdout || ''}\n${output?.stderr || ''}`.trim()
          : JSON.stringify(output);
        if (body.length > 300) {
          pageChunkToRam({
            sessionId: 'active',
            chunkId: `${name}_${Date.now()}`,
            kind: name === 'query_code_graph' ? 'ast_graph' : (name === 'search_files' ? 'search_result' : 'terminal_output'),
            filePath: args?.path || null,
            keywords: [name, String(args?.pattern || args?.query || args?.symbol || args?.command || '').slice(0, 60)],
            summary: `${name} (${String(args?.pattern || args?.query || args?.symbol || args?.command || '').slice(0, 80)})`,
            content: body.slice(0, 32000),
            importance: 3,
          });
        }
      }
    }

    // Record verified completed actions in activeExecutionMemory to eliminate hallucinations
    let actionSummary = null;
    if ((name === 'write_file' || name === 'patch_file' || name === 'edit_symbol_body') && args.path) {
      actionSummary = `Wrote/modified file: ${args.path}${args.description ? ` (${args.description})` : ''}`;
    } else if (name === 'run_command' && args.command) {
      actionSummary = `Executed terminal command: "${args.command}" -> ${output?.exit_code === 0 ? 'Success' : 'Done'}`;
    } else if (name === 'create_directory' && args.path) {
      actionSummary = `Created directory: ${args.path}`;
    } else if (name === 'delete_file' && args.path) {
      actionSummary = `Deleted file: ${args.path}`;
    } else if (name === 'validate_changes') {
      actionSummary = `Ran validation suite: ${output?.success ? 'All Passed' : 'Issues reported'}`;
    }
    if (actionSummary) {
      activeExecutionMemory.completedActions.push(actionSummary);
      if (activeExecutionMemory.completedActions.length > 12) {
        activeExecutionMemory.completedActions = activeExecutionMemory.completedActions.slice(-12);
      }
    }

    // Track modified files in active plan
    if ((name === 'write_file' || name === 'patch_file' || name === 'edit_symbol_body') && args.path) {
      if (state.orchestrator.activePlan) {
        state.orchestrator.activePlan.filesModified = state.orchestrator.activePlan.filesModified || new Set();
        state.orchestrator.activePlan.filesModified.add(args.path);
      }
      if (!output?.error) {
        // Incremental edge update + speculative next-step RAM prefetching (0ms I/O wait next step)
        const contentStr = String(args?.content || args?.newBody || args?.new_text || '');
        const relImports = [...contentStr.matchAll(/(?:from|import|require)\s*\(?['"]([^'"]+)['"]\)?/g)]
          .map(m => m[1])
          .filter(Boolean)
          .slice(0, 12);
        invoke('update_memory_file_edges', {
          sourceFile: args.path,
          imports: relImports,
          calls: [],
        }).catch(() => {});
        const prefetchTargets = [];
        const baseDir = String(args.path).includes('/') ? String(args.path).slice(0, String(args.path).lastIndexOf('/')) : '';
        for (const imp of relImports.slice(0, 4)) {
          if (imp.startsWith('.')) {
            const stem = imp.replace(/^\.\//, '');
            prefetchTargets.push(baseDir ? `${baseDir}/${stem}.js` : `${stem}.js`);
            prefetchTargets.push(baseDir ? `${baseDir}/${stem}.ts` : `${stem}.ts`);
          }
        }
        if (prefetchTargets.length > 0) {
          invoke('prefetch_speculative_context_cmd', {
            candidatePaths: prefetchTargets,
            sessionId: 'active',
          }).catch(() => {});
        }
      }
    }

    // Synchronize task status in DOM if task orchestrator tool was called
    if (name === 'update_task_status' && state.orchestrator.activePlan) {
      updateTaskState(state.orchestrator.activePlan, args.task_id, args.status, args.evidence, args.notes);
      updatePlanTaskInDOM(state.orchestrator.activePlan, args.task_id, args.status, args.evidence);
      syncActiveTaskPlan(state.orchestrator.activePlan);
    }

    if (name === 'validate_changes') {
      showToast(output.success ? '✓ Validation passed' : '⚠️ Validation reported issues', output.success ? 'success' : 'error', 3000);
    }

    // If saving project memory succeeded, immediately refresh memory cards
    if (name === 'save_project_memory' || name === 'delete_project_memory') {
      import('../components/memory.js').then(m => m.refreshMemories());
    }

    // Update live Agent Terminal UI on command completion (or auto-captured timeout)
    if (name === 'run_command' && args && args.command) {
      try {
        const { finishAgentTerminalRun } = await import('../components/terminal.js');
        finishAgentTerminalRun?.({
          callId: bashCallId,
          slot: output?.slot || args.slot || 1,
          command: args.command,
          exitCode: output?.exit_code,
          timedOut: Boolean(output?.timed_out),
          durationMs: output?.duration_ms,
          stdout: output?.stdout || '',
          stderr: output?.stderr || '',
        });
      } catch (_) {}
    } else if (name === 'kill_agent_terminal' && !output?.error) {
      try {
        const { renderPanes, renderAiAgentsPanel, updateAgentTerminalStatusPill } = await import('../components/terminal.js');
        renderPanes?.();
        renderAiAgentsPanel?.();
        updateAgentTerminalStatusPill?.();
      } catch (_) {}
    } else if (name === 'suggest_user_terminal_command' && args && args.command) {
      try {
        const { sendCommandToUserTerminal } = await import('../components/terminal.js');
        sendCommandToUserTerminal(args.command, args.explanation || '');
      } catch (_) {}
    }

    // If writing, patching, or shadow-writing a file succeeded, stage for review and update Monaco diff
    if (['write_file', 'patch_file', 'edit_symbol_body', 'vfs_shadow_write'].includes(name) && args && args.path && !output?.error) {
      let postToolFileContent = output?.diff?.shadow_content ?? args.content;
      if (postToolFileContent === undefined || postToolFileContent === null) {
        try {
          const post = await invoke('vfs_read_file', { path: args.path });
          postToolFileContent = typeof post === 'string' ? post : '';
        } catch (_) {
          try {
            const post = await invoke('read_file', { path: args.path });
            postToolFileContent = post?.content || '';
          } catch (_) {
            postToolFileContent = '';
          }
        }
      }
      const prevEntry = runtimeState.turnModifiedFiles?.get(args.path);
      const baseOldContent = prevEntry ? prevEntry.oldContent : preToolFileContent;
      const isNewFile = prevEntry ? prevEntry.isNew : (output?.diff?.status === 'Created' || (!preToolFileContent && name === 'write_file'));
      const diffMeta = computeCompactDiffAndRange(baseOldContent, postToolFileContent, 40);
      // Cross-file signature forwarding: record exported symbols from File A so File B never hallucinates imports/params
      if (typeof postToolFileContent === 'string' && postToolFileContent.length > 0) {
        const sigs = extractExportedSignatures(args.path, postToolFileContent);
        if (sigs.length > 0) {
          if (!runtimeState.recentFileSignatures) runtimeState.recentFileSignatures = new Map();
          runtimeState.recentFileSignatures.set(args.path, sigs);
        }
      }
      runtimeState.turnModifiedFiles?.set(args.path, {
        oldContent: baseOldContent,
        newContent: postToolFileContent,
        isNew: isNewFile,
        action: isNewFile ? 'Created' : 'Modified',
        lineRange: diffMeta.lineRange,
        diffSnippet: diffMeta.diffSnippet,
        diff: output?.diff || null,
        lspErrors: typeof output?._lspNewErrorsCount === 'number' ? output._lspNewErrorsCount : 0,
        reviewStatus: prevEntry?.reviewStatus || 'Pending',
      });
      try {
        const { showVfsFileReview } = await import('../editor/monaco.js');
        showVfsFileReview(args.path, baseOldContent, postToolFileContent, output?.diff);
      } catch (e) {
        console.warn('Failed to launch in-editor file review:', e);
      }
      window.dispatchEvent(new CustomEvent('orbital:files-changed', { detail: { tool: name, path: args.path, isNew: isNewFile, source: 'ai' } }));
      window.dispatchEvent(new CustomEvent('orbital:file-written', { detail: { path: args.path } }));
      import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
      showToast(`✅ Agent modified: ${args.path.split(/[/\\]/).pop()}`, 'success', 2200);
    } else if (name === 'rename_symbol_workspace' && !output?.error) {
      const filesList = Array.isArray(output?.files) ? output.files : [];
      for (const fc of filesList) {
        const fp = fc?.filePath || fc?.file_path;
        if (!fp) continue;
        const oldTxt = fc.oldContent ?? fc.old_content ?? '';
        const newTxt = fc.newContent ?? fc.new_content ?? '';
        const prevEntry = runtimeState.turnModifiedFiles?.get(fp);
        const baseOld = prevEntry ? prevEntry.oldContent : oldTxt;
        const diffMeta = computeCompactDiffAndRange(baseOld, newTxt, 40);
        runtimeState.turnModifiedFiles?.set(fp, {
          oldContent: baseOld,
          newContent: newTxt,
          isNew: false,
          action: 'Modified',
          primarySymbol: output?.newName || output?.new_name || args?.newName,
          lineRange: diffMeta.lineRange,
          diffSnippet: diffMeta.diffSnippet,
          diff: { path: fp, status: 'Modified', original_content: baseOld, shadow_content: newTxt },
          lspErrors: 0,
          reviewStatus: prevEntry?.reviewStatus || 'Pending',
        });
        try {
          const { showVfsFileReview } = await import('../editor/monaco.js');
          showVfsFileReview(fp, baseOld, newTxt, {
            path: fp,
            status: 'Modified',
            original_content: baseOld,
            shadow_content: newTxt,
          });
        } catch (_) {}
      }
      if (filesList.length > 0) {
        diffDeck.refresh();
        window.dispatchEvent(new CustomEvent('orbital:files-changed', { detail: { tool: 'rename_symbol_workspace', source: 'ai' } }));
        import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
        showToast(`✅ Workspace rename staged across ${filesList.length} file(s)`, 'success', 2400);
      }
      recordExecutionEngineNode({
        name: 'Refactor Engine',
        stage: 'rename_symbol_workspace',
        status: 'passed',
        latencyMs: 0,
        details: `${output?.oldName || args?.oldName} → ${output?.newName || args?.newName} (${output?.totalOccurrences ?? 0} refs, ${filesList.length} files)`,
      });
    } else if (name === 'delete_file' && args.path && !output?.error) {
      const diffMeta = computeCompactDiffAndRange(preToolFileContent, '', 40);
      runtimeState.turnModifiedFiles?.set(args.path, {
        oldContent: preToolFileContent,
        newContent: '',
        isNew: false,
        action: 'Deleted',
        lineRange: diffMeta.lineRange,
        diffSnippet: diffMeta.diffSnippet,
        diff: null,
        reviewStatus: 'Accepted',
      });
      window.dispatchEvent(new CustomEvent('orbital:files-changed', { detail: { tool: 'delete_file', path: args.path, source: 'ai' } }));
      showToast(`✅ Agent deleted: ${args.path}`, 'success', 2500);
    } else if ((name === 'delete_directory' || name === 'delete_folder') && args.path) {
      showToast(`🗑️ Agent removed directory: ${args.path}`, 'success', 3000);
    }

    // Pillar 3: Deterministic Diagnostics & Healing Loop handling
    if (name === 'run_diagnostics' || name === 'run_compiler_diagnostics' || output?.healing_prompt || output?.verification?.healing_required || output?.loop_detected) {
      const isLoop = output?.loop_detected || output?.healing_prompt?.loop_detected || output?.verification?.loop_detected;
      const diagList = output?.diagnostics || [];
      const healingPrompt = output?.healing_prompt;

      if (isLoop) {
        renderHallucinationLoopBanner(healingPrompt?.strict_instructions || output?.loop_breaker_directive || 'Recursive hallucination loop detected.');
        showToast('⚠️ Hallucination Loop Breaker Activated', 'error', 5000);
      }

      if (diagList.length > 0 || output?.verification?.diagnostic) {
        renderDiagnosticsCard(diagList, output?.verification);
      }

      try {
        const { updateDiagnosticsStatusIndicator } = await import('../app.js');
        updateDiagnosticsStatusIndicator(diagList.length || (output?.verification?.healing_required ? 1 : 0));
      } catch (_) {}
    }

    return output;
  } catch (err) {
    updateToolBoxStatus(toolBoxId, `Failed: ${err}`, 'failed');
    return { error: err.toString() };
  }
}


export async function generateAndPresentPlan(rawPrompt, revisionFeedback = null) {
  const cleanPrompt = rawPrompt.replace(/^\/plan\s*/i, '').trim() || 'Workspace Enhancement';

  const spinnerId = appendThinkingIndicator();

  // 1. Inspect repository context through get_project_structure
  let projectStructure = null;
  let inspectedFiles = [];
  try {
    projectStructure = await invoke('execute_tool', {
      name: 'get_project_structure',
      arguments: { max_depth: 3, include_files: false },
      mode: state.agentMode
    });
    if (projectStructure && projectStructure.entry_points) {
      inspectedFiles = projectStructure.entry_points;
    }
  } catch (e) {
    console.warn('Could not inspect project structure for planning:', e);
    inspectedFiles = ['src/js/app.js', 'src/js/components/agent.js', 'src-tauri/src/lib.rs'];
  } finally {
    removeThinkingIndicator(spinnerId);
  }

  // 2. Synthesize Grounded Implementation Plan via Orchestrator
  const plan = await createPlan(cleanPrompt, projectStructure, inspectedFiles);
  state.orchestrator.activePlan = plan;
  persistPlanState(plan);

  const card = renderPlanCard(plan);

  // In both Dev Mode and Agent Pro Mode: render plan card in Pending Approval
  // and wait for the user to review and click "Approve & Execute".
}


export async function executePlanPhases(plan, card) {
  const badge = card?.querySelector(`#${plan.id}_badge`);
  const actionsBar = card?.querySelector(`#${plan.id}_actions`);
  if (actionsBar) actionsBar.style.display = 'none';

  plan.status = 'in_progress';
  plan.startedAt = plan.startedAt || Date.now();
  state.orchestrator.activePlan = plan;
  persistPlanState(plan);

  if (badge) {
    badge.className = 'plan-status-badge in_progress';
    badge.textContent = 'In Progress';
  }

  showLiveActivityBar(plan.title, 'Initializing orchestrated task loop...');
  isLoopRunning = true;
  setAgentBusy(true);

  try {
    while (isLoopRunning) {
      const nextTask = getNextTask(plan);
      if (!nextTask) {
        // No more pending eligible tasks
        break;
      }

      plan.currentTaskId = nextTask.id;
      plan.toolStepsCount = Number(plan.toolStepsCount || 0);
      state.orchestrator.activeTask = nextTask;
      updateTaskState(plan, nextTask.id, 'in_progress');
      syncActiveTaskPlan(plan);
      invoke('log_agentic_event', {
        entry: {
          event_type: 'TASK_TRANSITION',
          task_id: String(nextTask.id),
          task_title: nextTask.title || nextTask.label || '',
          old_status: 'pending',
          new_status: 'in_progress',
        },
        flushImmediately: false,
      }).catch(() => {});

      // Update task UI: in_progress
      const taskIdx = plan.tasks.findIndex(t => t.id === nextTask.id);
      const taskEl = card?.querySelector(`#${plan.id}_task_${nextTask.id}`);
      const dotEl = card?.querySelector(`#${plan.id}_dot_${nextTask.id}`);
      if (taskEl) taskEl.classList.add('active');
      if (dotEl) dotEl.textContent = '🔵';

      showLiveActivityBar(`${nextTask.title} — task ${taskIdx + 1}/${plan.tasks.length}`, `Executing ${nextTask.title}…`);
      showStickyTaskProgress(taskIdx + 1, plan.tasks.length, nextTask.title, `Executing ${nextTask.title}…`);

      let taskSuccess = false;
      let lastErr = null;

      // Bounded retry loop (up to 2 retries on fixable failures)
      while (nextTask.retries <= 2 && !taskSuccess && isLoopRunning) {
        try {
          const taskPrompt = `Task: ${nextTask.title}\nObjective: ${nextTask.objective}\nTarget files: ${(nextTask.files || []).join(', ')}\nAcceptance criteria: ${nextTask.criteria}\nIMPORTANT DIRECTIVE: You MUST call write_file(path=\"...\", content=\"...\") tool directly to save all required code to disk. Do NOT return code in chat.${lastErr ? `\n(Previous attempt failed: ${lastErr}. Fix the issue and verify before completing.)` : ''}`;

          await runAgentLoop(taskPrompt, nextTask, plan);

          // Check if model marked it completed via update_task_status
          if (nextTask.status === 'completed') {
            taskSuccess = true;
          } else {
            // Auto-verify if code was changed and validate_changes passes
            try {
              const turnWrittenArr = Array.from(turnModifiedFiles?.keys?.() || []);
              const modifiedArr = Array.from(new Set([...(plan.filesModified || []), ...turnWrittenArr]));
              const filesToCheck = (nextTask.files && nextTask.files.length > 0)
                ? nextTask.files
                : (modifiedArr.length > 0 ? modifiedArr : []);

              const isAskActive = state.ai?.interactionType === 'ask';
              const policyMode = ['agent_pro', 'dev', 'user'].includes(state.agentMode)
                ? state.agentMode
                : (localStorage.getItem('orbital_last_exec_mode') || 'dev');
              const val = await invoke('execute_tool', {
                name: 'validate_changes',
                arguments: { files: filesToCheck },
                mode: policyMode
              });
              const hasRealBuildError = Array.isArray(val?.checks) && val.checks.some(c => c.status === 'error');
              if (val && val.success) {
                updateTaskState(plan, nextTask.id, 'completed', 'Auto-validated: Workspace changes and compiler diagnostics verified cleanly.');
                taskSuccess = true;
              } else if (modifiedArr.length > 0 && !hasRealBuildError) {
                updateTaskState(plan, nextTask.id, 'completed', `Verified ${modifiedArr.length} file(s) staged/modified in VFS without compiler/LSP errors.`);
                taskSuccess = true;
              } else {
                nextTask.retries++;
                const totalSteps = Object.values(sessionToolTally).reduce((a, b) => a + b, 0);
                if (isAskActive) {
                  lastErr = 'Blocked: Interaction Type is set to Ask (Read-Only). Switch to Chat to allow file edits.';
                } else if (totalSteps === 0 && modifiedArr.length === 0) {
                  lastErr = `Blocked: Model returned 0 tool/file-write steps in ${policyMode.toUpperCase()} mode.`;
                } else {
                  const errDetail = Array.isArray(val?.checks)
                    ? val.checks.filter(c => c.status !== 'ok').map(c => c.message || c.name).slice(0, 2).join('; ')
                    : '';
                  lastErr = errDetail || val?.summary || 'Compiler diagnostics reported issues';
                }
              }
            } catch (vErr) {
              // Validation *failing to run* is NOT evidence of success.
              // Treat it as a fixable failure and retry; after the retry
              // budget is exhausted the task is reported as blocked.
              nextTask.retries++;
              lastErr = `Validation could not run: ${vErr}`;
              console.warn(`Task ${nextTask.id} validation error:`, vErr);
            }
          }
        } catch (err) {
          nextTask.retries++;
          lastErr = err.toString();
          console.warn(`Task ${nextTask.id} attempt ${nextTask.retries} failed:`, err);
        }
      }

      if (taskSuccess) {
        plan.toolStepsCount = Object.values(sessionToolTally).reduce((a, b) => a + b, 0);
        syncActiveTaskPlan(plan);
        invoke('log_agentic_event', {
          entry: {
            event_type: 'TASK_TRANSITION',
            task_id: String(nextTask.id),
            task_title: nextTask.title || nextTask.label || '',
            old_status: 'in_progress',
            new_status: 'completed',
            outcome: nextTask.evidence || 'completed',
          },
          flushImmediately: false,
        }).catch(() => {});
        if (taskEl) {
          taskEl.classList.remove('active');
          taskEl.classList.add('completed');
        }
        if (dotEl) dotEl.textContent = '🟢';

        const evidenceEl = card?.querySelector(`#${plan.id}_evidence_${nextTask.id}`);
        if (evidenceEl && nextTask.evidence) {
          evidenceEl.textContent = `✓ ${nextTask.evidence}`;
          evidenceEl.style.display = 'block';
        }

        // Update progress bar
        const { completedCount, totalCount, percentage } = calculateProgress(plan);
        const progressFill = card?.querySelector(`#${plan.id}_progress_fill`);
        const progressText = card?.querySelector(`#${plan.id}_progress_text`);
        if (progressFill) progressFill.style.width = `${percentage}%`;
        if (progressText) progressText.textContent = `${completedCount} / ${totalCount} Tasks Completed (${percentage}%)`;
      } else {
        // Task failed after bounded retries
        updateTaskState(plan, nextTask.id, 'blocked', '', lastErr || 'Exceeded retry limit');
        plan.blockedTaskId = nextTask.id;
        plan.blockedTaskTitle = nextTask.title;
        plan.blockedReason = lastErr || 'Task requirements could not be automatically satisfied';
        plan.toolStepsCount = Object.values(sessionToolTally).reduce((a, b) => a + b, 0);
        syncActiveTaskPlan(plan);
        invoke('log_agentic_event', {
          entry: {
            event_type: 'TASK_TRANSITION',
            task_id: String(nextTask.id),
            task_title: nextTask.title || nextTask.label || '',
            old_status: 'in_progress',
            new_status: 'blocked',
            error: plan.blockedReason,
          },
          flushImmediately: true,
        }).catch(() => {});
        if (taskEl) {
          taskEl.classList.remove('active');
          taskEl.classList.add('failed');
        }
        if (dotEl) dotEl.textContent = '🔴';
        plan.status = 'failed';
        break;
      }
    }

    // Wrap up
    removeLiveActivityBar();
    plan.elapsedSeconds = Math.max(1, Math.round((Date.now() - (plan.startedAt || Date.now())) / 1000));

    const { completedCount, totalCount, percentage } = calculateProgress(plan);
    if (completedCount === totalCount) {
      plan.status = 'completed';
      if (badge) {
        badge.className = 'plan-status-badge completed';
        badge.textContent = 'Completed';
      }
    } else if (plan.status !== 'cancelled') {
      plan.status = 'blocked';
      if (badge) {
        badge.className = 'plan-status-badge blocked';
        badge.textContent = 'Blocked';
      }
    }

    renderFinalSummaryCard(plan);
    syncActiveTaskPlan(plan);
    persistPlanState(plan);
  } finally {
    isLoopRunning = false;
    setAgentBusy(false);
    removeLiveActivityBar();
    updateStatusBarAgentStatus();
  }
}

export async function revisePlan(plan, card) {
  const feedback = await showInputDialog('Revise Plan', 'What adjustments would you like?');
  if (!feedback) return;

  card.remove();
  generateAndPresentPlan(`${plan.objective} (Revision Notes: ${feedback})`);
}

export function cancelPlan(plan, card) {
  const badge = card?.querySelector(`#${plan.id}_badge`);
  const actionsBar = card?.querySelector(`#${plan.id}_actions`);
  if (actionsBar) actionsBar.style.display = 'none';

  plan.status = 'cancelled';
  persistPlanState(null);
  if (badge) {
    badge.className = 'plan-status-badge cancelled';
    badge.textContent = 'Cancelled';
  }

  appendTimelineCard('assistant', `🛑 Implementation plan for *${plan.title}* was cancelled by user.`);
}

// ==========================================================================
// I7 — agent panel tabs (Chat | Checkpoints) + checkpoint restore
// ==========================================================================

export function initAgentPanelTabs() {
  const tabsBar = document.getElementById('agent-panel-tabs');
  if (!tabsBar || tabsBar.dataset.wired) return;
  tabsBar.dataset.wired = '1';

  tabsBar.querySelectorAll('[data-atab]').forEach(btn => {
    btn.addEventListener('click', () => {
      tabsBar.querySelectorAll('[data-atab]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.atab;
      const timeline = document.getElementById('agent-timeline');
      const checkpoints = document.getElementById('agent-checkpoints-view');
      if (tab === 'chat') {
        if (timeline) timeline.style.display = '';
        if (checkpoints) checkpoints.style.display = 'none';
      } else if (tab === 'timetravel') {
        // Open Visual Time-Travel Journal Scrubber
        import('../components/time-travel.js').then(m => m.openTimeTravelModal());
        // Return tab selection visually to previous or chat
        setTimeout(() => {
          tabsBar.querySelectorAll('[data-atab]').forEach(b => b.classList.remove('active'));
          tabsBar.querySelector('[data-atab="chat"]')?.classList.add('active');
          if (timeline) timeline.style.display = '';
          if (checkpoints) checkpoints.style.display = 'none';
        }, 150);
      } else {
        if (timeline) timeline.style.display = 'none';
        if (checkpoints) checkpoints.style.display = 'flex';
        refreshCheckpointsView();
      }
    });
  });
}


// ==========================================================================
// Parallel Multi-Agent Subagent Orchestration Pool
// ==========================================================================

const SUBAGENT_READONLY_TOOLS = [
  'list_files',
  'read_file',
  'read_file_lines',
  'search_files',
  'find_symbol',
  'query_code_graph',
  'get_project_structure',
  'recall_ram_context',
  'run_diagnostics',
  'lsp_get_diagnostics',
  'git_status',
  'git_diff',
];

const SUBAGENT_WRITER_TOOLS = [
  ...SUBAGENT_READONLY_TOOLS,
  'write_file',
  'patch_file',
  'edit_symbol_body',
  'create_directory',
];

export async function resolveSubagentModel(role = 'Explorer') {
  const provider = state.ai?.provider || 'ollama';
  const primary = state.ai?.model || state.ai?.defaultModels?.[provider] || '';
  if (provider !== 'ollama') return primary;

  const routing = state.ai?.parallelAgents?.modelRouting || 'auto';
  let installed = Array.isArray(state.ai?._installedOllamaModels) ? state.ai._installedOllamaModels : [];
  if (installed.length === 0) {
    installed = await reconcileInstalledModelsWithOllama().catch(() => []);
  }
  const safePrimary = (installed.length === 0 || isOllamaModelInstalled(primary, installed))
    ? primary
    : (installed[0] || primary);

  if (routing === 'primary') return safePrimary;

  const rLower = String(role || '').toLowerCase();
  const isReasoningRole = rLower.includes('architect') || rLower.includes('security');
  if (isReasoningRole) {
    const ver = state.ai?.speculative?.verifierModel;
    if (ver && (installed.length === 0 || isOllamaModelInstalled(ver, installed))) {
      return ver;
    }
    return safePrimary;
  }

  const draft = state.ai?.speculative?.draftModel;
  if (draft && (installed.length === 0 || isOllamaModelInstalled(draft, installed))) {
    return draft;
  }
  if (installed.length > 0) {
    try {
      const detected = await invoke('auto_detect_draft_model', { availableModels: installed });
      if (detected && isOllamaModelInstalled(detected, installed)) return detected;
    } catch (_) {}
  }
  return safePrimary;
}

function formatSubagentActivity(toolName, args = {}) {
  const rawTarget = args?.path || args?.file_path || args?.pattern || args?.query || args?.symbol || '';
  const shortTarget = rawTarget ? String(rawTarget).split(/[\\/]/).slice(-2).join('/') : '';
  if (toolName === 'read_file' || toolName === 'read_file_lines') return `Reading ${shortTarget || 'file'}…`;
  if (toolName === 'query_code_graph' || toolName === 'find_symbol') return shortTarget ? `Querying ${shortTarget}…` : 'Querying code graph…';
  if (toolName === 'search_files') return shortTarget ? `Searching "${shortTarget.slice(0, 32)}"…` : 'Searching codebase…';
  if (toolName === 'list_files' || toolName === 'get_project_structure') return `Mapping ${shortTarget || 'workspace'}…`;
  if (toolName === 'recall_ram_context') return 'Paging RAM context…';
  if (toolName === 'lsp_get_diagnostics' || toolName === 'run_diagnostics') return 'Checking diagnostics…';
  if (toolName === 'write_file' || toolName === 'patch_file' || toolName === 'edit_symbol_body') return `Editing ${shortTarget || 'file'}…`;
  if (toolName === 'create_directory') return `Creating ${shortTarget || 'folder'}…`;
  return `Running ${toolName}…`;
}

function isWithinSubagentScope(targetPath, declaredScopes = []) {
  if (!Array.isArray(declaredScopes) || declaredScopes.length === 0) return true;
  const normTarget = normalizeSessionPath(targetPath);
  if (!normTarget) return false;
  return declaredScopes.some((s) => {
    const ns = normalizeSessionPath(s).replace(/\/+$/, '');
    return normTarget === ns || normTarget.startsWith(`${ns}/`);
  });
}

async function executeSubagentToolCall({ toolCall, isWriter, declaredScopes, filesSet }) {
  const name = toolCall?.name || '';
  let args = toolCall?.arguments || {};
  if (typeof args === 'string') {
    const rep = repairMalformedToolArgs(args);
    if (!rep.ok) return { error: rep.error };
    args = rep.value;
  }
  if (!args || typeof args !== 'object') args = {};

  const allowedSet = isWriter ? SUBAGENT_WRITER_TOOLS : SUBAGENT_READONLY_TOOLS;
  if (!allowedSet.includes(name)) {
    return {
      error: isWriter
        ? `Tool '${name}' is not permitted inside Scoped Writer subagents.`
        : `Read-only subagent cannot call '${name}'. Inspect codebase using read-only tools only.`,
    };
  }

  const mutating = ['write_file', 'patch_file', 'edit_symbol_body', 'create_directory'].includes(name);
  if (mutating) {
    if (!isWriter) {
      return { error: `Read-only subagent blocked from mutating '${args?.path || name}'.` };
    }
    if (!args?.path) {
      return { error: `${name} requires a workspace-relative 'path'.` };
    }
    if (declaredScopes.length > 0 && !isWithinSubagentScope(args.path, declaredScopes)) {
      return { error: `Scope Violation: '${args.path}' is outside this Scoped Writer's declared fileScope [${declaredScopes.join(', ')}].` };
    }
  }

  const target = String(args.path || args.file_path || args.query || '');
  const policyMode = ['agent_pro', 'dev', 'user'].includes(state.agentMode) ? state.agentMode : 'dev';
  const decision = await invoke('evaluate_tool_policy', {
    toolName: name,
    target,
    mode: policyMode,
    isSubagent: true,
  }).catch((err) => {
    console.warn('[Subagent Policy] evaluate_tool_policy failed:', err);
    return { allowed: false, requires_approval: false, reason: 'Policy check unavailable (fail-closed)' };
  });

  if (!decision.allowed) {
    return { error: `Policy Blocked (Subagent): ${decision.reason || 'Denied'}` };
  }

  if (decision.requires_approval) {
    const approved = await requestToolApproval(name, args, decision.risk || 'medium');
    if (!approved) {
      return { error: `Policy Blocked (Subagent): User denied approval for '${name}' on '${target}' in ${policyMode} mode.` };
    }
  }

  if (mutating && (name === 'write_file' || name === 'patch_file' || name === 'edit_symbol_body')) {
    const normPath = normalizeSessionPath(args.path);
    if (!readFilesInSession.has(normPath)) {
      let existsOnDisk = false;
      try {
        await invoke('read_file', { path: args.path });
        existsOnDisk = true;
      } catch (_) {}
      if (existsOnDisk) {
        return {
          error: `BLOCKED (Read-Before-Write): Read "${args.path}" with read_file first before editing it.`,
        };
      }
    }
  }

  const runExec = async () => {
    let preContent = '';
    if (mutating && args.path) {
      try {
        const prev = await invoke('read_file', { path: args.path });
        preContent = prev?.content || '';
      } catch (_) {}
    }

    const out = await invoke('execute_tool', {
      name,
      arguments: args,
      mode: policyMode,
      isSubagent: true,
    });

    if (args?.path) filesSet.add(args.path);
    if (!out?.error && args?.path) {
      if (['read_file', 'read_file_lines', 'write_file'].includes(name)) {
        readFilesInSession.add(normalizeSessionPath(args.path));
      }
      if ((name === 'write_file' || name === 'patch_file' || name === 'edit_symbol_body')) {
        let postContent = out?.diff?.shadow_content ?? args.content;
        if (postContent === undefined || postContent === null) {
          try {
            const p = await invoke('read_file', { path: args.path });
            postContent = p?.content || '';
          } catch (_) { postContent = ''; }
        }
        const prevEntry = runtimeState.turnModifiedFiles?.get(args.path);
        const baseOld = prevEntry ? prevEntry.oldContent : preContent;
        const isNew = prevEntry ? prevEntry.isNew : (!preContent && name === 'write_file');
        const diffMeta = computeCompactDiffAndRange(baseOld, postContent, 40);
        runtimeState.turnModifiedFiles?.set(args.path, {
          oldContent: baseOld,
          newContent: postContent,
          isNew,
          action: isNew ? 'Created' : 'Modified',
          lineRange: diffMeta.lineRange,
          diffSnippet: diffMeta.diffSnippet,
          diff: out?.diff || null,
          reviewStatus: prevEntry?.reviewStatus || 'Pending',
        });
        diffDeck.refresh();
        window.dispatchEvent(new CustomEvent('orbital:files-changed', { detail: { tool: name, path: args.path, isNew, source: 'ai' } }));
      }
    }
    return out;
  };

  if (mutating && args?.path) {
    return withFileWriteLock(args.path, runExec);
  }
  return runExec();
}

async function executeSubagentWorker({ task, goal, clusterId, contextIsolation, clusterUI, signal }) {
  const startTime = Date.now();
  const isWriter = String(task.role || '').toLowerCase().includes('writer');
  const declaredScopes = Array.isArray(task.fileScope) ? task.fileScope.filter(Boolean) : [];
  const allowedTools = isWriter ? SUBAGENT_WRITER_TOOLS : SUBAGENT_READONLY_TOOLS;
  const workerModel = task.model || await resolveSubagentModel(task.role);

  const scopeHint = declaredScopes.length > 0
    ? `\nScoped Paths: ${declaredScopes.join(', ')}${isWriter ? ' (STRICT WRITE BOUNDARY — only modify paths inside this scope)' : ''}`
    : '';
  const systemPrompt = [
    `You are an isolated Orbital X Subagent (${task.role || 'Explorer'}).`,
    `Parent Goal: ${goal}`,
    `Workspace: ${state.workspace?.rootPath || 'None'}${scopeHint}`,
    `Rules:`,
    `- Work fast and deterministically inside your isolated context window. Inspect before concluding.`,
    `- Call tools directly (${isWriter ? 'read_file, patch_file, write_file, query_code_graph, search_files' : 'get_project_structure, search_files, find_symbol, query_code_graph, read_file_lines, read_file'}).`,
    `- Finish in <= 6 steps with a concise, factual engineering synthesis citing exact file paths and symbols.`,
  ].join('\n');

  const subMessages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: task.prompt },
  ];

  const filesSet = new Set(declaredScopes);
  const ramChunkIds = [];
  let toolCount = 0;
  let rawVramBytes = 0;
  let finalText = '';
  let workerStatus = 'completed';

  clusterUI?.updateLane(task.id, {
    status: 'running',
    model: workerModel,
    activity: 'Thinking & planning inspection…',
  });

  try {
    const MAX_WORKER_STEPS = 6;
    for (let step = 0; step < MAX_WORKER_STEPS; step++) {
      if (signal?.aborted) {
        workerStatus = 'cancelled';
        break;
      }

      const opId = `sub_${clusterId}_${task.id}_${step}_${Date.now()}`;
      const resp = await dispatchAgentTurn(subMessages, {
        modelOverride: workerModel,
        allowedTools,
        turnId: opId,
        isSubagent: true,
        signal,
        onStatus: (st) => {
          if (st) clusterUI?.updateLane(task.id, { activity: st.slice(0, 64) });
        },
        onToolArgDelta: (tName, tArgs) => {
          clusterUI?.updateLane(task.id, { activity: formatSubagentActivity(tName, tArgs) });
        },
      });

      if (signal?.aborted || resp?.cancelled) {
        workerStatus = 'cancelled';
        break;
      }

      const { display } = extractThinking(resp?.content || '');
      if (display) finalText = display;

      const toolCalls = Array.isArray(resp?.tool_calls) ? resp.tool_calls : [];
      if (toolCalls.length === 0) {
        if (finalText) break;
        if (step >= 1) break;
        subMessages.push({
          role: 'user',
          content: 'Provide your concise factual synthesis with exact file paths, findings, or blockers.',
        });
        continue;
      }

      subMessages.push({
        role: 'assistant',
        content: resp.content || '',
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        if (signal?.aborted) {
          workerStatus = 'cancelled';
          break;
        }
        toolCount++;
        const tcArgs = typeof tc.arguments === 'object' ? tc.arguments : (repairMalformedToolArgs(tc.arguments).value || {});
        clusterUI?.updateLane(task.id, {
          activity: formatSubagentActivity(tc.name, tcArgs),
          toolCount,
        });

        const out = await executeSubagentToolCall({
          toolCall: tc,
          isWriter,
          declaredScopes,
          filesSet,
        });

        const outStr = typeof out === 'string' ? out : JSON.stringify(out || {});
        rawVramBytes += outStr.length;

        // If RAM isolation is active, spill bulky subagent read output to Rust RamContextStore under isolated subagent sessionId
        if (contextIsolation && outStr.length > 500) {
          const chunkId = `subagent_${clusterId}_${task.id}_t${toolCount}`;
          const subSessionId = `subagent_${clusterId}_${task.id}`;
          ramChunkIds.push(chunkId);
          invoke('store_ram_context_chunk', {
            sessionId: subSessionId,
            chunkId,
            kind: 'subagent_finding',
            filePath: tcArgs?.path || null,
            keywords: ['subagent', task.id, task.role || 'worker', tc.name, ...Array.from(filesSet).slice(0, 4)],
            summary: `[${task.role}] ${tc.name} (${tcArgs?.path || 'workspace'})`,
            content: outStr.slice(0, 48000),
            importance: 4,
          }).catch((e) => console.warn('[VM Pager] subagent chunk store failed:', e));
        }

        const compactOut = outStr.length > 2600 ? `${outStr.slice(0, 2500)}… [truncated; full snapshot saved]` : outStr;
        subMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: compactOut,
        });
      }
      if (workerStatus === 'cancelled') break;
    }
  } catch (err) {
    if (signal?.aborted) {
      workerStatus = 'cancelled';
    } else {
      workerStatus = 'error';
      finalText = `Subagent failed: ${err?.message || err}`;
    }
  }

  const durationMs = Math.max(1, Date.now() - startTime);
  const fullSummary = String(finalText || '').trim();
  const compactSynthesis = fullSummary.length > 2200
    ? `${fullSummary.slice(0, 2140)}\n…[full subagent findings stored in RAM pool: subagent_${clusterId}_${task.id}]`
    : fullSummary;

  if (contextIsolation && fullSummary.length > 200) {
    const synthChunkId = `subagent_${clusterId}_${task.id}_summary`;
    const subSessionId = `subagent_${clusterId}_${task.id}`;
    ramChunkIds.push(synthChunkId);
    await invoke('store_ram_context_chunk', {
      sessionId: subSessionId,
      chunkId: synthChunkId,
      kind: 'subagent_finding',
      filePath: declaredScopes[0] || null,
      keywords: ['subagent', task.id, task.role || 'worker', ...Array.from(filesSet).slice(0, 6)],
      summary: `[${task.role}] ${task.prompt.slice(0, 80)}`,
      content: fullSummary.slice(0, 64000),
      importance: 5,
    }).catch((e) => console.warn('[VM Pager] subagent summary store failed:', e));
  }

  const rawPromptTokens = Math.round(rawVramBytes / 3.6);
  const returnedTokens = estimateTokens(compactSynthesis);
  const savedTokens = contextIsolation ? Math.max(0, rawPromptTokens - returnedTokens) : 0;
  if (savedTokens > 0) {
    subagentTelemetry.savedVramTokens += savedTokens;
    invoke('record_vm_vram_saved', { tokensSaved: savedTokens })
      .catch((e) => console.warn('[VM Pager] record_vm_vram_saved failed:', e));
  }

  const durStr = durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`;
  const finalActivity = workerStatus === 'cancelled'
    ? `Stopped · ${toolCount} tool call${toolCount === 1 ? '' : 's'} · ${durStr}`
    : (workerStatus === 'error'
      ? `Error · ${toolCount} tool call${toolCount === 1 ? '' : 's'} · ${durStr}`
      : `Done · ${toolCount} tool call${toolCount === 1 ? '' : 's'} · ${durStr}`);

  clusterUI?.updateLane(task.id, {
    status: workerStatus,
    activity: finalActivity,
    toolCount,
    durationMs,
    filesInspected: Array.from(filesSet),
    summary: fullSummary,
    ramChunkIds,
    savedTokensDelta: savedTokens,
  });

  return {
    id: task.id,
    role: task.role,
    model: workerModel,
    status: workerStatus,
    durationMs,
    toolCount,
    filesInspected: Array.from(filesSet),
    ramChunkIds,
    savedVramTokens: savedTokens,
    synthesis: compactSynthesis || '(No output produced)',
  };
}

export async function runParallelSubagents(args = {}, { turnCard = null } = {}) {
  const cfg = state.ai?.parallelAgents || { enabled: true, maxConcurrency: 3, modelRouting: 'auto', contextIsolation: true };
  if (state.ai?.interactionType === 'ask') {
    return { error: 'Parallel multi-agent subagents are disabled in Ask type. Switch to Chat to use subagents.' };
  }
  if (cfg.enabled === false) {
    return { error: 'Parallel multi-agent subagents are disabled in Settings -> Developer. Proceed sequentially.' };
  }

  const goal = String(args.goal || '').trim() || 'Parallel codebase analysis & execution';
  const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
  if (rawTasks.length === 0) {
    return { error: 'spawn_parallel_subagents requires a non-empty tasks array.' };
  }

  // Clamp up to 4 concurrent logical subtasks cleanly
  const normalizedTasks = rawTasks.slice(0, 4).map((t, idx) => ({
    id: String(t?.id || `agent-${idx + 1}`).trim() || `agent-${idx + 1}`,
    role: String(t?.role || 'Explorer').trim() || 'Explorer',
    prompt: String(t?.prompt || '').trim(),
    fileScope: Array.isArray(t?.fileScope) ? t.fileScope.filter(Boolean).map(String) : [],
    model: '',
  })).filter(t => t.prompt.length > 0);

  if (normalizedTasks.length === 0) {
    return { error: 'No valid subagent prompts supplied to spawn_parallel_subagents.' };
  }

  // Zero File-Collision Guarantee (including parent/child nested paths) across Scoped Writer tasks
  const claimedWriteScopes = new Set();
  for (const t of normalizedTasks) {
    if (String(t.role).toLowerCase().includes('writer')) {
      for (const p of t.fileScope) {
        const norm = normalizeSessionPath(p).replace(/\/+$/, '');
        if (!norm) continue;
        for (const existing of claimedWriteScopes) {
          if (existing === norm || existing.startsWith(`${norm}/`) || norm.startsWith(`${existing}/`)) {
            return {
              error: `File-collision guard: '${p}' overlaps with '${existing}' across parallel Scoped Writer fileScopes. Assign strictly disjoint paths to each Scoped Writer.`,
            };
          }
        }
        claimedWriteScopes.add(norm);
      }
    }
  }

  const clusterId = `cluster_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const maxConcurrency = [2, 3, 4].includes(Number(cfg.maxConcurrency)) ? Number(cfg.maxConcurrency) : 3;
  const contextIsolation = cfg.contextIsolation !== false;

  // Pre-resolve models so lanes display the exact active local/cloud model cleanly
  await Promise.all(
    normalizedTasks.map(async (t) => {
      t.model = await resolveSubagentModel(t.role);
    })
  );

  const clusterUI = createParallelSubagentCluster({
    clusterId,
    goal,
    tasks: normalizedTasks,
    turnCard,
  });

  const abortCtrl = new AbortController();
  activeSubagentAbortControllers.add(abortCtrl);
  const onAbort = () => {
    for (const opId of Array.from(activeSubagentOpIds)) {
      invoke('cancel_agent_operation', { operationId: opId }).catch(() => {});
    }
  };
  abortCtrl.signal.addEventListener('abort', onAbort, { once: true });
  subagentTelemetry.totalRuns += 1;
  subagentTelemetry.activeCount += normalizedTasks.length;

  const results = new Array(normalizedTasks.length);
  let cursor = 0;

  const runWorkerSlot = async () => {
    while (cursor < normalizedTasks.length) {
      if (abortCtrl.signal.aborted) break;
      const idx = cursor++;
      const task = normalizedTasks[idx];
      results[idx] = await executeSubagentWorker({
        task,
        goal,
        clusterId,
        contextIsolation,
        clusterUI,
        signal: abortCtrl.signal,
      });
    }
  };

  try {
    const poolSize = Math.min(maxConcurrency, normalizedTasks.length);
    await Promise.all(Array.from({ length: poolSize }, () => runWorkerSlot()));
  } finally {
    activeSubagentAbortControllers.delete(abortCtrl);
    subagentTelemetry.activeCount = Math.max(0, subagentTelemetry.activeCount - normalizedTasks.length);
  }

  const completedResults = results.filter(Boolean);
  const succeeded = completedResults.filter(r => r.status === 'completed').length;
  subagentTelemetry.completedCount += succeeded;
  const cancelledCount = completedResults.filter(r => r.status === 'cancelled').length;
  const finalClusterStatus = cancelledCount === completedResults.length && cancelledCount > 0
    ? 'cancelled'
    : (succeeded === normalizedTasks.length ? 'completed' : 'partial');
  const totalSavedTokens = completedResults.reduce((sum, r) => sum + Number(r.savedVramTokens || 0), 0);

  clusterUI?.finish({ status: finalClusterStatus, totalSavedTokens });

  if (totalSavedTokens > 0) {
    updateContextMeter(null, getEffectiveNumCtx(), null);
    window.dispatchEvent(new CustomEvent('orbital:ram-cache-updated'));
  }

  return {
    goal,
    status: finalClusterStatus,
    completedCount: succeeded,
    totalTasks: normalizedTasks.length,
    savedVramTokens: totalSavedTokens,
    clusterSnapshot: clusterUI?.snapshot?.() || null,
    workers: completedResults.map(r => ({
      id: r.id,
      role: r.role,
      model: r.model,
      status: r.status,
      durationMs: r.durationMs,
      toolCount: r.toolCount,
      filesInspected: r.filesInspected,
      ramChunkIds: r.ramChunkIds,
      synthesis: r.synthesis,
    })),
  };
}

/**
 * Pre-Write Implementation Depth & Quality Gate:
 * Detects hardcoded placeholder secrets, stub TODOs, or missing error/validation/pagination
 * on backend/frontend source files, allowing at most 1 self-correction retry per file.
 */
export function validateCodeDepthBeforeWrite(filePath, content) {
  const pathStr = String(filePath || '');
  const extMatch = pathStr.toLowerCase().match(/\.(js|ts|jsx|tsx|py|rs|go|sql)$/);
  if (!extMatch) return null;

  const normPath = normalizeSessionPath(pathStr);
  const retries = runtimeState.qualityGateRetries?.get(normPath) || 0;
  if (retries >= 1) return null;

  const isTestFile = /(?:^|[\\/._-])(test|spec|mock|fixture)s?(?:[\\/._-]|$)/i.test(pathStr);
  if (isTestFile) return null;

  const body = String(content || '');
  const issues = [];

  // 1. Hardcoded secret literals
  const secretRe = /(?:jwt_secret|secret_key|api_key|private_key|auth_secret|token_secret|session_secret)\s*[:=]\s*['"](?:your[_-]?jwt[_-]?secret|changeme|secret123|my[_-]?secret|supersecret|password123|default[_-]?secret|replace[_-]?me|dev[_-]?secret|123456)[a-zA-Z0-9_-]*['"]/i;
  const fallbackSecretRe = /\|\|\s*['"](?:your[_-]?jwt[_-]?secret|changeme|secret123|dev[_-]?secret|my[_-]?secret)['"]/i;
  if (secretRe.test(body) || fallbackSecretRe.test(body)) {
    issues.push('hardcoded placeholder secret literal detected (use process.env.* / environment config)');
  }

  // 2. Stub / unimplemented TODO or English placeholder comments
  if (
    /(?:\/\/|#|--|\/\*)\s*TODO\b|throw\s+new\s+Error\s*\(\s*['"]Not\s+implemented|\b(?:todo|unimplemented)!\s*\(/i.test(body) ||
    /(?:\/\/|#|--|\/\*)\s*[^\n]*\b(?:go\s+here|goes\s+here|handle\s+request|implement\s+here|add\s+logic|your\s+code\s+here|rest\s+of\s+code|placeholder|add\s+(?:routes?|handlers?|methods?|controllers?)\s+here)\b/i.test(body)
  ) {
    issues.push('stub TODO or English placeholder comment detected (replace with real executable logic)');
  }

  // 2b. Comment-only / boilerplate-only bodies (e.g. route/controller/model with only imports + comments + exports)
  if (/\.(js|ts|jsx|tsx|py|rs)$/.test(pathStr.toLowerCase())) {
    const strippedExec = body
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\r\n]*/g, '')
      .replace(/#[^\r\n]*/g, '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.length > 0)
      .filter(l => !/^(?:import\s|from\s+\S+\s+import|const\s+\w+\s*=\s*require\(|const\s+router\s*=\s*express\.Router|module\.exports\s*=|export\s+default\b|[{}();,]+$)/.test(l));
    if (strippedExec.length === 0) {
      issues.push('file contains only comments and boilerplate exports with zero executable statements');
    }
  }

  // 3. Controller / route / API / service files missing error handling, validation, or SQL pagination
  const isEndpointFile = /(?:controller|route|handler|api|service|endpoint)/i.test(pathStr);
  if (isEndpointFile) {
    if (/\bSELECT\s+\*\s+FROM\b/i.test(body) && !/\b(?:LIMIT|OFFSET|TOP|WHERE)\b/i.test(body)) {
      issues.push('unbounded SELECT * query without LIMIT/pagination');
    }
    const handlesRequests = /\b(?:req\s*,\s*res|app\.(?:get|post|put|patch|delete)|router\.(?:get|post|put|patch|delete))\b/i.test(body);
    if (handlesRequests) {
      const hasErrorHandling = /\b(?:try\s*\{|catch\s*\(|next\s*\(|status\s*\(\s*[45]\d\d\s*\))/i.test(body);
      const hasValidation = /\b(?:req\.body|req\.params|req\.query|zod|joi|yup|express-validator|validate|if\s*\(\s*!)/i.test(body);
      if (!hasErrorHandling) {
        issues.push('route/controller lacks try/catch or 4xx/5xx error handling');
      }
      if (!hasValidation) {
        issues.push('route/controller lacks input validation');
      }
    }
  }

  if (issues.length === 0) return null;
  if (!runtimeState.qualityGateRetries) runtimeState.qualityGateRetries = new Map();
  runtimeState.qualityGateRetries.set(normPath, retries + 1);
  return `[QUALITY GATE]: Replace hardcoded secrets with environment variables (process.env.*), add input validation & pagination limits, and implement complete production logic before writing. Detected: ${issues.join('; ')}.`;
}

/**
 * Single Reactive Task Plan Store & Global Event Broadcaster.
 * Keeps state.ai.activeTaskPlan, state.orchestrator.activePlan, localStorage,
 * the floating composer Task Bar, and the Full Tasks modal synchronized in real time.
 */
export function syncActiveTaskPlan(planInput) {
  if (!planInput || !Array.isArray(planInput.tasks) || planInput.tasks.length === 0) {
    if (state.ai) state.ai.activeTaskPlan = null;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('orbital:task-plan-updated', { detail: null }));
    }
    return null;
  }

  const normalizedTasks = planInput.tasks.map((t, idx) => {
    const label = String(t?.label || t?.title || `Step ${idx + 1}`).trim();
    const detail = String(t?.detail || t?.objective || '').trim();
    const status = ['pending', 'in_progress', 'completed', 'blocked'].includes(t?.status)
      ? t.status
      : 'pending';
    return {
      ...t,
      id: String(t?.id || `step-${idx + 1}`),
      title: String(t?.title || label),
      label,
      objective: String(t?.objective || detail || label),
      detail,
      status,
      files: Array.isArray(t?.files) ? t.files : [],
    };
  });

  const allCompleted = normalizedTasks.every(t => t.status === 'completed');
  const anyBlocked = normalizedTasks.some(t => t.status === 'blocked');
  const anyActive = normalizedTasks.some(t => t.status === 'in_progress');
  const computedStatus = allCompleted
    ? 'completed'
    : (anyBlocked && !anyActive ? 'blocked' : 'in_progress');

  const normalized = {
    ...planInput,
    title: String(planInput.title || planInput.objective || 'Active Implementation Plan'),
    tasks: normalizedTasks,
    status: computedStatus,
    updatedAt: Date.now(),
  };

  if (state.ai) state.ai.activeTaskPlan = normalized;
  if (state.orchestrator) state.orchestrator.activePlan = normalized;
  try {
    const serializable = {
      ...normalized,
      filesModified: normalized.filesModified instanceof Set
        ? Array.from(normalized.filesModified)
        : normalized.filesModified,
    };
    localStorage.setItem('orbital_last_plan', JSON.stringify(serializable));
  } catch (_) {}

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('orbital:task-plan-updated', { detail: normalized }));
  }
  const candidateFiles = [];
  for (const t of normalizedTasks) {
    if (Array.isArray(t.files)) candidateFiles.push(...t.files);
  }
  invoke('decompose_goal_task_dag', {
    goal: normalized.title,
    candidateFiles: candidateFiles.slice(0, 20),
    customNodes: null,
  }).catch(() => {});
  return normalized;
}

/**
 * Automatically synthesizes and advances a live task checklist when local models
 * write files directly without first calling update_task_plan.
 */
export function autoAdvanceSynthesizedTask(filePath, phase = 'in_progress') {
  if (!filePath) return null;
  const existing = state.ai?.activeTaskPlan || state.orchestrator?.activePlan;
  // Never overwrite an explicit model-created or orchestrator plan
  if (existing && !existing._autoSynthesized) return null;

  const baseName = String(filePath).split(/[\\/]/).pop() || filePath;
  const normTarget = normalizeSessionPath(filePath);
  const plan = existing
    ? { ...existing, tasks: existing.tasks.map(t => ({ ...t })) }
    : {
        title: 'Implementation Tasks',
        _autoSynthesized: true,
        tasks: [],
      };

  let idx = plan.tasks.findIndex(
    (t) => Array.isArray(t.files) && t.files.some(f => normalizeSessionPath(f) === normTarget)
  );
  if (idx === -1) {
    plan.tasks.push({
      id: `auto-${plan.tasks.length + 1}`,
      label: `Write ${baseName}`,
      title: `Write ${baseName}`,
      detail: filePath,
      objective: `Implement ${filePath}`,
      status: ['pending', 'in_progress', 'completed', 'blocked'].includes(phase) ? phase : 'in_progress',
      files: [filePath],
    });
  } else {
    plan.tasks[idx].status = ['pending', 'in_progress', 'completed', 'blocked'].includes(phase) ? phase : 'in_progress';
    if (phase === 'completed') {
      plan.tasks[idx].evidence = plan.tasks[idx].evidence || `Staged ${filePath} in VFS`;
    }
  }

  const synced = syncActiveTaskPlan(plan);
  if (synced && runtimeState.activeTurnCard?.card) {
    upsertTaskPlanCard({
      title: synced.title,
      tasks: synced.tasks,
      turnCard: runtimeState.activeTurnCard.card,
    });
  }
  return synced;
}

// Wire acyclic hook registries
registerContextHooks({ appendTimelineCard, updateContextMeter, renderFullTimeline });
registerStreamHooks({ beginEditUserMessage, regenerateFromAssistant, updateStatusBarAgentStatus });
registerToolCardHooks({ executePlanPhases, revisePlan, cancelPlan, getModeDisplayName, updateStatusBarAgentStatus });
registerComposerHooks({ handleSend, interruptAndSendImmediate, processNextQueuedMessage, switchMode });
