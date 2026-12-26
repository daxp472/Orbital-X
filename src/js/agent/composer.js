import { state, persistState } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { showInputDialog } from '../services/dialogs.js';
import { getDragSession } from '../components/file-tree.js';
import { getInstalledSkills } from '../components/skills.js';
import { runtimeState, estimateTokens, getEffectiveNumCtx, clearAgentContext, compactAgentContext, buildContextWindow, getCompressionStats, getLastPromptBreakdown, estimateCostCents, refreshCheckpointsView, exportChatToMarkdown } from './context-engine.js';
import { openLatestExecutionInspector } from './execution-inspector.js';
import { escapeHtml, getModeDisplayName, MODE_DESCRIPTIONS, updateStatusBarAgentStatus, updateTokenEstimate, formatRamUsageHuman, appendTimelineCard, appendSessionSummaryCard } from './stream-renderer.js';
import { setAgentFlags, getAgentFlags, getSubagentTelemetry, saveGlobalAgentConfig } from './state-machine.js';

const agentMessageQueue = runtimeState.queuedMessages;
const promptHistory = runtimeState.promptHistory;
let promptHistoryIndex = -1;
let currentPromptDraft = '';

const _cpHooks = {};
export function registerComposerHooks(hooks) {
  Object.assign(_cpHooks, hooks);
}
function handleSend(...a) { return _cpHooks.handleSend?.(...a); }
function interruptAndSendImmediate(...a) { return _cpHooks.interruptAndSendImmediate?.(...a); }
function processNextQueuedMessage(...a) { return _cpHooks.processNextQueuedMessage?.(...a); }
function switchMode(...a) { return _cpHooks.switchMode?.(...a); }

// ==========================================================================
// Orbital X — Composer Prompt History & Controls (composer.js)
// ==========================================================================

const HISTORY_STORAGE_KEY = 'orbital_agent_prompt_history';
const MAX_PROMPT_HISTORY = 60;

export class PromptHistory {
  constructor() {
    this.items = [];
    this.cursor = -1;
    this.draft = '';
    this._load();
  }

  _load() {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) this.items = parsed.slice(-MAX_PROMPT_HISTORY);
    } catch (_) {
      this.items = [];
    }
  }

  push(prompt) {
    const clean = String(prompt || '').trim();
    if (!clean) return;
    if (this.items[this.items.length - 1] !== clean) {
      this.items.push(clean);
      if (this.items.length > MAX_PROMPT_HISTORY) {
        this.items = this.items.slice(-MAX_PROMPT_HISTORY);
      }
      try {
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(this.items));
      } catch (_) {}
    }
    this.cursor = -1;
    this.draft = '';
  }

  navigateUp(currentValue) {
    if (this.items.length === 0) return null;
    if (this.cursor === -1) {
      this.draft = currentValue;
      this.cursor = this.items.length - 1;
    } else if (this.cursor > 0) {
      this.cursor--;
    }
    return this.items[this.cursor] ?? null;
  }

  navigateDown() {
    if (this.cursor === -1) return null;
    if (this.cursor < this.items.length - 1) {
      this.cursor++;
      return this.items[this.cursor];
    }
    this.cursor = -1;
    return this.draft;
  }

  resetCursor() {
    this.cursor = -1;
  }
}


let pendingImages = []; // { id, name, base64, dataUrl, size }

export function clearImages() {
  pendingImages = [];
  renderAttachmentChips();
}

export function isVisionCapableModel(provider, model) {
  const p = (provider || state.ai?.provider || '').toLowerCase();
  const m = (model || state.ai?.model || '').toLowerCase();
  if (p === 'anthropic' || p === 'gemini') return true;
  if (p === 'openai') {
    return m.includes('4o') || m.includes('vision') || m.includes('turbo');
  }
  if (p === 'ollama') {
    return /(vision|llava|moondream|bakllava|minicpm|qwen2-vl|qwen2.5-vl)/i.test(m);
  }
  return false;
}

export async function processAndAttachImage(fileOrBlob, name = 'screenshot.png') {
  if (!fileOrBlob) return;
  if (fileOrBlob.size > 8 * 1024 * 1024) {
    showToast('Image exceeds 8MB limit', 'warning', 3000);
    return;
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const base64 = typeof dataUrl === 'string' && dataUrl.includes(';base64,') ? dataUrl.split(';base64,')[1] : dataUrl;
      const imgObj = {
        id: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        name: name || 'screenshot.png',
        dataUrl,
        base64,
        size: fileOrBlob.size,
      };
      pendingImages.push(imgObj);
      renderAttachmentChips();

      // Check vision capability and inform user with helpful guidance if model is text-only
      if (!isVisionCapableModel(state.ai?.provider, state.ai?.model)) {
        showVisionModelWarningModal(state.ai?.model || 'qwen');
      }

      resolve(imgObj);
    };
    reader.onerror = () => {
      showToast('Failed to load image', 'error', 2500);
      resolve(null);
    };
    reader.readAsDataURL(fileOrBlob);
  });
}

export function showVisionModelWarningModal(activeModel) {
  document.getElementById('orbital-vision-warning-modal')?.remove();
  const modal = document.createElement('div');
  modal.id = 'orbital-vision-warning-modal';
  modal.className = 'modal-backdrop';
  modal.style.cssText = 'position: fixed; inset: 0; background: rgba(0, 0, 0, 0.65); backdrop-filter: blur(8px); display: flex; align-items: center; justify-content: center; z-index: 100000; animation: fadeIn 0.15s ease;';

  modal.innerHTML = `
    <div class="modal-card" style="background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: 14px; max-width: 440px; width: 90%; padding: 20px; box-shadow: 0 20px 40px rgba(0,0,0,0.5); display: flex; flex-direction: column; gap: 14px;">
      <div style="display: flex; align-items: center; gap: 10px;">
        <div style="width: 32px; height: 32px; border-radius: 8px; background: rgba(255, 152, 0, 0.15); color: #ff9800; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
        </div>
        <div>
          <div style="font-size: 14px; font-weight: 700; color: var(--text-primary);">Vision Model Recommended</div>
          <div style="font-size: 11px; color: var(--text-muted);">Active Model: <code style="color: var(--accent-cyan); font-family: var(--font-mono);">${escapeHtml(activeModel || 'qwen')}</code> (Text-Only)</div>
        </div>
      </div>

      <div style="font-size: 12px; color: var(--text-secondary); line-height: 1.5;">
        Your photo is attached, but text-only models cannot read images. To enable the AI to inspect UI layouts, diagrams, or errors from this screenshot, switch to a vision model:
      </div>

      <div style="background: rgba(0, 0, 0, 0.2); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 10px 12px; font-size: 11.5px; display: flex; flex-direction: column; gap: 6px;">
        <div style="font-weight: 600; color: var(--text-primary); font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px;">Recommended Vision Models:</div>
        <div style="color: var(--text-muted);"><strong style="color: var(--accent-cyan);">Ollama Local:</strong> <code>llama3.2-vision</code>, <code>llava</code>, <code>moondream</code></div>
        <div style="color: var(--text-muted);"><strong style="color: var(--accent-purple);">Cloud Providers:</strong> <code>gpt-4o</code>, <code>claude-3-5-sonnet</code>, <code>gemini-2.0-flash</code></div>
      </div>

      <div style="display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 4px;">
        <button class="btn btn-secondary btn-sm" id="btn-vision-warning-dismiss">Keep Attached</button>
        <button class="btn btn-primary btn-sm" id="btn-vision-warning-switch" style="background: var(--accent-cyan); color: #0d1117; font-weight: 600;">Switch Model</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.querySelector('#btn-vision-warning-dismiss')?.addEventListener('click', () => modal.remove());
  modal.querySelector('#btn-vision-warning-switch')?.addEventListener('click', () => {
    modal.remove();
    document.getElementById('composer-model-selector')?.click();
  });
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.remove();
  });
}


export function initChatDropZone() {
  const panel = document.getElementById('agent-panel');
  if (!panel || panel.dataset.dropWired) return;
  panel.dataset.dropWired = '1';

  let dragDepth = 0;

  panel.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    panel.classList.add('chat-drop-zone');
  });

  panel.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  });

  panel.addEventListener('dragleave', (e) => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      panel.classList.remove('chat-drop-zone');
    }
  });

  panel.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    panel.classList.remove('chat-drop-zone');

    // 1. Check if dropped from internal file tree
    const internalSession = getDragSession?.();
    const orbitalPath = e.dataTransfer?.getData('application/orbital-path') || internalSession?.path;
    if (orbitalPath) {
      const input = document.getElementById('agent-input');
      if (input) {
        const tag = `@${orbitalPath} `;
        if (!input.value.includes(tag.trim())) {
          input.value = input.value ? `${input.value.trimEnd()} ${tag}` : tag;
          input.focus();
          input.dispatchEvent(new Event('input', { bubbles: true }));
          showToast(`Tagged @${orbitalPath} to agent prompt`, 'success', 2200);
        }
      }
      return;
    }

    // 2. Check external OS files / screenshots dropped
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length === 0) return;

    let attachedCount = 0;
    for (const file of files.slice(0, 5)) {
      if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(file.name)) {
        await processAndAttachImage(file, file.name);
        attachedCount++;
      } else {
        try {
          const text = await file.text();
          if (text.length > 1_000_000) {
            showToast(`${file.name} is too large to attach (1MB limit)`, 'warning', 3000);
            continue;
          }
          pendingAttachments.push({ kind: 'drop', label: file.name, content: text });
          attachedCount++;
        } catch (err) {
          showToast(`Could not read ${file.name}: ${err}`, 'error', 2800);
        }
      }
    }
    if (attachedCount > 0) {
      renderAttachmentChips();
      showToast(`${attachedCount} item(s) attached — send your message to include them`, 'success', 2800);
    }
  });
}

export function initComposerBindings({ sendBtn, stopBtn, inputElem, isBusyFn }) {
  // H5: paperclip attachment menu
  const attachBtn = document.getElementById('btn-composer-attach');
  attachBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    openAttachmentMenu(e);
  });

  // Screenshot & Image attachment button and file picker
  const imgBtn = document.getElementById('btn-composer-image');
  const imgInput = document.getElementById('composer-image-input');
  imgBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    imgInput?.click();
  });
  imgInput?.addEventListener('change', async (e) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    for (const file of files) {
      await processAndAttachImage(file, file.name);
    }
    imgInput.value = '';
  });

  // H6: richer mode pill tooltip + last-change timestamp
  updateModeTooltip();

  if (sendBtn && inputElem) {
    sendBtn.addEventListener('click', handleSend);
    inputElem.addEventListener('keydown', (e) => {
      // H3: when a slash/@ dropdown is open, it owns the keyboard
      if (composerDropdownKeydown(e, inputElem)) return;

      // Escape cancels an active in-flight stream immediately
      if (e.key === 'Escape') {
        if (isBusyFn?.()) {
          e.preventDefault();
          stopBtn?.click();
          showToast('Agent stream canceled', 'info', 1800);
          return;
        }
      }

      // Prompt History Recall on ArrowUp / ArrowDown
      if (e.key === 'ArrowUp' && (inputElem.selectionStart === 0 || !inputElem.value.includes('\n'))) {
        if (promptHistory.length > 0) {
          e.preventDefault();
          if (promptHistoryIndex === -1) currentPromptDraft = inputElem.value;
          if (promptHistoryIndex < promptHistory.length - 1) {
            promptHistoryIndex++;
            inputElem.value = promptHistory[promptHistory.length - 1 - promptHistoryIndex];
            inputElem.selectionStart = inputElem.selectionEnd = inputElem.value.length;
          }
          return;
        }
      }
      if (e.key === 'ArrowDown' && (inputElem.selectionStart === inputElem.value.length || !inputElem.value.includes('\n'))) {
        if (promptHistoryIndex >= 0) {
          e.preventDefault();
          promptHistoryIndex--;
          if (promptHistoryIndex >= 0) {
            inputElem.value = promptHistory[promptHistory.length - 1 - promptHistoryIndex];
          } else {
            inputElem.value = currentPromptDraft;
          }
          inputElem.selectionStart = inputElem.selectionEnd = inputElem.value.length;
          return;
        }
      }

      // Task 5: Tag entire codebase on Ctrl+Alt+Enter (or Alt+Enter) and send
      if (e.altKey && e.key === 'Enter') {
        e.preventDefault();
        const cur = inputElem.value.trim();
        if (!cur.includes('@codebase') && !cur.includes('@workspace')) {
          inputElem.value = cur ? `@codebase ${cur}` : '@codebase Review codebase architecture and project status';
        }
        handleSend();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    });

    // Auto-expand textarea based on content up to 180px & live token count estimate
    inputElem.addEventListener('input', () => {
      inputElem.style.height = 'auto';
      inputElem.style.height = Math.min(inputElem.scrollHeight, 180) + 'px';
      updateTokenEstimate(inputElem.value);
      updateSendButtonState();
      handleComposerInput(inputElem);
    });

    // Clipboard screenshot & image paste handler (Ctrl+V)
    inputElem.addEventListener('paste', async (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          e.preventDefault();
          const blob = item.getAsFile();
          if (blob) {
            await processAndAttachImage(blob, `screenshot-${Date.now().toString().slice(-4)}.png`);
            showToast('Screenshot attached to prompt', 'success', 2200);
          }
        }
      }

      // Task 5: Handle large text paste as an attachment chip (400+ lines)
      if (e.clipboardData?.getData) {
        const pastedText = e.clipboardData.getData('text/plain') || '';
        const lineCount = pastedText.split('\n').length;
        if (lineCount > 400) {
          e.preventDefault();
          pendingAttachments.push({
            kind: 'paste',
            label: `Pasted Text • ${lineCount} lines`,
            content: pastedText,
          });
          renderAttachmentChips();
          showToast(`Large paste (${lineCount} lines) attached as chip`, 'success', 2200);
        }
      }
    });
  }
}

// Active Execution & Decision Memory — persists across context compactions to stop hallucinations & question repetition

export function switchComposerMode(mode) {
  const isAsk = String(mode || '').toLowerCase() === 'ask';
  const nextType = isAsk ? 'ask' : 'chat';
  if (!state.ai) state.ai = {};
  state.ai.interactionType = nextType;

  // Preserve the user's Execution Mode ('user' | 'dev' | 'agent_pro') across Ask <-> Chat toggles
  if (!state.agentMode || state.agentMode === 'ask') {
    const restored = localStorage.getItem('orbital_last_exec_mode') || 'dev';
    state.agentMode = ['user', 'dev', 'agent_pro'].includes(restored) ? restored : 'dev';
  }
  try {
    localStorage.setItem('orbital_interaction_type', nextType);
    localStorage.setItem('orbital_mode', state.agentMode);
  } catch (_) {}

  const askBtn = document.getElementById('btn-mode-ask');
  const chatBtn = document.getElementById('btn-mode-chat');
  if (askBtn && chatBtn) {
    askBtn.classList.toggle('active', isAsk);
    chatBtn.classList.toggle('active', !isAsk);
  }

  const inputElem = document.getElementById('agent-input');
  if (inputElem) {
    inputElem.placeholder = isAsk
      ? 'Ask a question about your code or workspace (read-only)...'
      : 'Ask Orbital X to edit, test, or code...';
  }

  updateStatusBarAgentStatus(isAsk ? `Ask Mode (${getModeDisplayName()})` : getModeDisplayName());
  showToast(
    isAsk
      ? 'Switched to Ask (Read-Only Q&A)'
      : `Switched to Chat (${getModeDisplayName()} Mode)`,
    'info',
    2000
  );
}


export function updateModeTooltip() {
  const pill = document.getElementById('header-mode-pill');
  if (!pill) return;
  const changedAt = localStorage.getItem('orbital_mode_changed_at');
  const when = changedAt ? new Date(changedAt).toLocaleString() : 'never';
  pill.title = `${MODE_DESCRIPTIONS[state.agentMode] || ''}\n\nLast mode change: ${when}`;
}

export function openAttachmentMenu(e) {
  document.getElementById('attachment-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'orbital-attachment-popover';
  menu.id = 'attachment-menu';

  const sections = [
    {
      title: 'Active Context',
      items: [
        {
          label: 'Current File',
          desc: 'Attach open editor tab',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
          kind: 'current-file'
        },
        {
          label: 'Code Selection',
          desc: 'Highlighted lines from active tab',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>',
          kind: 'selection'
        },
        {
          label: 'File by Path…',
          desc: 'Pick any workspace file',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
          kind: 'file'
        }
      ]
    },
    {
      title: 'Project & Architecture',
      items: [
        {
          label: 'Architecture Graph',
          desc: 'Component dependency structure',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="6" height="6"/><rect x="16" y="2" width="6" height="6"/><rect x="9" y="16" width="6" height="6"/><line x1="5" y1="8" x2="12" y2="16"/><line x1="19" y1="8" x2="12" y2="16"/></svg>',
          kind: 'semantic-graph'
        },
        {
          label: 'Working Memory',
          desc: 'Notes, plan & project rules',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>',
          kind: 'memory'
        },
        {
          label: 'Folder Tree',
          desc: 'Workspace directory map',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>',
          kind: 'folder'
        },
        {
          label: 'Project Dependencies',
          desc: 'package.json & Cargo.toml',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
          kind: 'env-deps'
        }
      ]
    },
    {
      title: 'Dev & Diagnostics',
      items: [
        {
          label: 'Git Diff',
          desc: 'Uncommitted workspace changes',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 9v12"/><path d="M18 9a9 9 0 0 0-9 9"/></svg>',
          kind: 'git-diff'
        },
        {
          label: 'Terminal Output',
          desc: 'Last 60 lines of terminal logs',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
          kind: 'terminal'
        },
        {
          label: 'Diagnostics & Problems',
          desc: 'Compiler and linter error reports',
          icon: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
          kind: 'diagnostics'
        }
      ]
    }
  ];

  for (const sec of sections) {
    const secHeader = document.createElement('div');
    secHeader.className = 'attachment-popover-header';
    secHeader.textContent = sec.title;
    menu.appendChild(secHeader);

    for (const item of sec.items) {
      const row = document.createElement('div');
      row.className = 'attachment-popover-item';
      row.innerHTML = `
        <span class="attachment-popover-icon">${item.icon}</span>
        <div class="attachment-popover-content">
          <div class="attachment-popover-label">${item.label}</div>
          <div class="attachment-popover-desc">${item.desc}</div>
        </div>
      `;
      row.addEventListener('click', () => {
        document.getElementById('attachment-menu')?.remove();
        addAttachment(item.kind);
      });
      menu.appendChild(row);
    }
  }

  document.body.appendChild(menu);
  const trigger = e.currentTarget;
  const rect = trigger?.getBoundingClientRect?.() || { left: e.clientX, top: e.clientY, right: e.clientX + 24, bottom: e.clientY + 24 };

  const menuWidth = 270;
  const menuHeight = menu.offsetHeight || 380;

  // Align popover nicely right above trigger button, clamped to viewport
  let left = rect.right - menuWidth;
  if (left < 10) left = 10;
  if (left + menuWidth > window.innerWidth - 10) left = window.innerWidth - menuWidth - 10;

  let top = rect.top - menuHeight - 8;
  if (top < 10) {
    // If not enough room on top, position below
    top = rect.bottom + 8;
  }

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  setTimeout(() => {
    const onDown = (ev) => {
      if (!menu.contains(ev.target) && ev.target !== trigger && !trigger?.contains?.(ev.target)) {
        menu.remove();
        document.removeEventListener('mousedown', onDown);
      }
    };
    document.addEventListener('mousedown', onDown);
  }, 10);
}


export function updateSendButtonState() {
  const sendBtn = document.getElementById('btn-agent-send');
  const stopBtn = document.getElementById('btn-agent-stop');
  const inputElem = document.getElementById('agent-input');
  if (!sendBtn || !stopBtn) return;

  const hasText = (inputElem?.value || '').trim().length > 0;
  if (state.ai.isGenerating || _cpHooks.isLoopRunning?.()) {
    if (hasText) {
      sendBtn.style.display = 'inline-flex';
      stopBtn.style.display = 'none';
      const mode = state.settings?.queuedMessagesMode || 'queue';
      sendBtn.title = mode === 'queue' ? 'Queue follow-up message for agent (Enter)' : 'Send immediately / Interrupt agent (Enter)';
    } else {
      sendBtn.style.display = 'none';
      stopBtn.style.display = 'inline-flex';
      sendBtn.title = 'Send (Enter)';
    }
  } else {
    sendBtn.style.display = 'inline-flex';
    stopBtn.style.display = 'none';
    sendBtn.title = 'Send (Enter)';
  }
}

export function setAgentBusy(busy) {
  state.ai.isGenerating = busy;
  updateSendButtonState();
}

export function renderQueuedMessagesTray() {
  const tray = document.getElementById('queued-messages-tray');
  if (!tray) return;

  if (agentMessageQueue.length === 0) {
    tray.style.display = 'none';
    tray.innerHTML = '';
    return;
  }

  tray.style.display = 'flex';
  tray.innerHTML = agentMessageQueue.map((item, idx) => `
    <div class="queued-message-item" data-queue-idx="${idx}">
      <div class="queued-item-badge">
        <span>⏳</span>
        <span>Queued #${idx + 1}</span>
      </div>
      <div class="queued-item-snippet" title="${escapeHtml(item.promptText)}">${escapeHtml(item.promptText)}</div>
      <div class="queued-item-actions">
        <button class="queued-item-btn queued-item-send-now" title="Interrupt current turn and execute now" data-action="send-now">Send Now</button>
        <button class="queued-item-btn queued-item-cancel" title="Remove from queue" data-action="cancel">✕ Cancel</button>
      </div>
    </div>
  `).join('');

  tray.querySelectorAll('.queued-item-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const itemEl = btn.closest('.queued-message-item');
      if (!itemEl) return;
      const idx = parseInt(itemEl.dataset.queueIdx, 10);
      const action = btn.dataset.action;
      if (isNaN(idx) || idx < 0 || idx >= agentMessageQueue.length) return;

      if (action === 'send-now') {
        const [target] = agentMessageQueue.splice(idx, 1);
        renderQueuedMessagesTray();
        if (target) {
          interruptAndSendImmediate(target.promptText);
        }
      } else if (action === 'cancel') {
        agentMessageQueue.splice(idx, 1);
        renderQueuedMessagesTray();
        showToast('Queued message cancelled', 'info', 1800);
      }
    });
  });
}

export function queueAgentMessage(promptText) {
  const images = pendingImages.map(img => img.dataUrl || img.base64);
  clearImages();
  agentMessageQueue.push({ promptText, images, timestamp: Date.now() });
  renderQueuedMessagesTray();
  showToast(`⏳ Message queued (#${agentMessageQueue.length}) — will run automatically after current turn`, 'info', 2500);
}


export const SLASH_COMMANDS = [
  // SESSION
  { cmd: '/clear', desc: 'Clear conversation history and context window', tier: 1, section: 'SESSION', instant: true },
  { cmd: '/rewind', desc: 'Open checkpoints view to restore a prior snapshot', tier: 1, section: 'SESSION', instant: true },
  { cmd: '/inspect', desc: 'Toggle Execution & Architecture Inspector on latest turn', tier: 1, section: 'SESSION', instant: true },
  { cmd: '/compact', desc: 'Compact context window (optional focus text)', tier: 1, section: 'SESSION' },
  { cmd: '/tokens', desc: 'Show session token usage and cost breakdown', tier: 1, section: 'SESSION', instant: true },
  { cmd: '/export', desc: 'Export chat session to Markdown', tier: 1, section: 'SESSION', instant: true },

  // MODEL & REASONING
  { cmd: '/model', desc: 'Switch active AI model or provider', tier: 1, section: 'MODEL & REASONING', instant: true },
  { cmd: '/effort', desc: 'Adjust reasoning effort level', tier: 1, section: 'MODEL & REASONING' },
  { cmd: '/thinking', desc: 'Toggle extended thinking for supported models', tier: 1, section: 'MODEL & REASONING' },
  { cmd: '/brainstorm', desc: 'Toggle brainstorm mode (plan-only, no file writes)', tier: 1, section: 'MODEL & REASONING' },

  // SKILLS & TOOLS
  { cmd: '/init', desc: 'Inspect workspace & generate .orbital/rules.md', tier: 1, section: 'SKILLS & TOOLS', instant: true },
  { cmd: '/skill', desc: 'Browse and attach an installed skill to your prompt', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/mcp', desc: 'Open MCP Server Manager (tools, resources & secrets)', tier: 1, section: 'SKILLS & TOOLS', instant: true },
  { cmd: '/install-skill', desc: 'Install a SKILL.md from GitHub URL or owner/repo', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/plan', desc: 'Generate an implementation plan before editing', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/explain', desc: 'Explain the currently open file', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/fix', desc: 'Find and fix errors in the current file', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/test', desc: 'Generate tests for the current file', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/refactor', desc: 'Refactor the current file cleanly', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/commit', desc: 'Smart conventional commit with secret scan & 1-click commit', tier: 1, section: 'SKILLS & TOOLS', instant: true },
  { cmd: '/pr', desc: 'Generate structured Pull Request title & Markdown brief', tier: 1, section: 'SKILLS & TOOLS', instant: true },
  { cmd: '/worktree', desc: 'Create, list, merge, or clean up isolated Git worktrees', tier: 1, section: 'SKILLS & TOOLS', instant: true },
  { cmd: '/review', desc: 'Run a senior code review on the current file', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/docs', desc: 'Generate documentation comments for the current file', tier: 1, section: 'SKILLS & TOOLS' },
  { cmd: '/optimize', desc: 'Analyze performance bottlenecks in the current file', tier: 1, section: 'SKILLS & TOOLS' },

  // DEVELOPER (Tier 2 — gated by Settings toggle)
  { cmd: '/doctor', desc: 'Run Orbital Doctor health & diagnostics check', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/ultracode', desc: 'Toggle ultracode deep multi-file execution (150 steps)', tier: 2, devOnly: true, section: 'DEVELOPER' },
  { cmd: '/agents', desc: 'Inspect parallel subagent pool telemetry & toggle subagents', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/status', desc: 'Inspect active model, flags, context limit & queue', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/context', desc: 'Inspect active workspace, turns & attachment sizes', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/permissions', desc: 'Switch agent operating mode (Pro / Dev / User / Ask)', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/lsp', desc: 'Inspect or restart Native Rust LSP language servers', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/hooks', desc: 'View PolicyEngine lifecycle hook rules', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/memory', desc: 'Open Project Memory & Rules panel', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/instructions', desc: 'Open Skills & Agent Instructions panel', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
  { cmd: '/plugins', desc: 'Open Extensions & Plugins manager', tier: 2, devOnly: true, section: 'DEVELOPER', instant: true },
];

export function buildActiveFilePrompt(instruction) {
  const m = require_activeTab();
  if (!m) return `${instruction}\n\n(No file is open in the editor.)`;
  return `${instruction}\n\nTarget file: ${m.relativePath || m.name}\n\nI will read the file with tools before acting.`;
}

// tiny indirection to avoid circular import cost at module top
export function require_activeTab() {
  const tab = state.editor.tabs.find(t => t.id === state.editor.activeTabId);
  return tab || null;
}

export function expandSlashCommand(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return null;
  const [cmd, ...rest] = trimmed.split(/\s+/);
  const arg = rest.join(' ');
  const cmdLower = cmd.toLowerCase();

  // ---- Tier 1 commands (always available) ----
  switch (cmdLower) {
    case '/clear': return { text: '', handler: 'clear' };
    case '/rewind': return { text: '', handler: 'rewind' };
    case '/inspect': return { text: '', handler: 'inspect' };
    case '/compact': return { text: '', handler: 'compact', arg };
    case '/model': return { text: '', handler: 'model' };
    case '/effort': return { text: '', handler: 'effort' };
    case '/thinking': return { text: '', handler: 'thinking' };
    case '/brainstorm': return { text: '', handler: 'brainstorm' };
    case '/skill': return { text: arg || '', handler: 'skill' };
    case '/init': return { text: '', handler: 'init' };
    case '/mcp': return { text: '', handler: 'mcp' };
    case '/tokens': return { text: '', handler: 'tokens' };

    // Existing passthrough commands
    case '/plan': return { text: arg ? `/plan ${arg}` : trimmed, passthrough: true };
    case '/explain': return { text: buildActiveFilePrompt('Explain the currently open file: what it does, its structure, and anything notable. Be clear and concise.') };
    case '/fix': return { text: buildActiveFilePrompt('Find and fix the errors in this file. Read it first, fix the issues with patch_file, then validate the changes.') };
    case '/test': return { text: buildActiveFilePrompt('Write thorough tests for this file. Follow the project existing test conventions if any.') };
    case '/refactor': return { text: buildActiveFilePrompt('Suggest and apply a clean refactoring for this file. Preserve behavior; explain what you changed and why.') };
    case '/commit': return { text: '', handler: 'commit', arg };
    case '/pr': return { text: '', handler: 'pr', arg };
    case '/worktree': return { text: '', handler: 'worktree', arg };
    case '/review': return { text: buildActiveFilePrompt('Review this file like a senior engineer: bugs, security issues, performance, style. Be concise and concrete.') };
    case '/docs': return { text: buildActiveFilePrompt('Generate proper documentation comments (JSDoc / rustdoc / docstring — match the language) for this file\'s functions, and insert them with patch_file.') };
    case '/optimize': return { text: buildActiveFilePrompt('Analyze this file for performance issues and suggest concrete optimizations with expected impact.') };
    case '/export': return { text: '', handler: 'export' };
    case '/install-skill': return { text: trimmed, handler: 'install-skill' };

    // ---- Tier 2 commands (always executable when typed) ----
    case '/doctor': return { text: '', handler: 'doctor' };
    case '/ultracode': return { text: '', handler: 'ultracode' };
    case '/agents': return { text: '', handler: 'agents', arg };
    case '/status': return { text: '', handler: 'status' };
    case '/context': return { text: '', handler: 'context' };
    case '/permissions': return { text: '', handler: 'permissions', arg };
    case '/lsp': return { text: '', handler: 'lsp', arg };
    case '/hooks': return { text: '', handler: 'hooks' };
    case '/memory': return { text: '', handler: 'memory' };
    case '/instructions': return { text: '', handler: 'instructions' };
    case '/plugins': return { text: '', handler: 'plugins' };
  }

  // Direct skill commands: /<skill-id> [task]
  try {
    const skills = getInstalledSkills();
    if (skills.length > 0) {
      const skillId = cmdLower.slice(1);
      const matched = skills.find(s => String(s.id || '').toLowerCase() === skillId);
      if (matched) {
        const promptText = arg
          ? `[Skill: ${matched.name || matched.id}] ${arg}`
          : `Execute the "${matched.name || matched.id}" skill protocol on the active file and workspace.`;
        return { text: promptText, explicitSkillIds: [matched.id] };
      }
    }
  } catch (_) {}

  return null;
}

function isFlagTrue(val) {
  return val === true || (typeof val === 'string' && val !== 'off' && val !== 'false');
}

function getSlashCommandSvg(cmd, item) {
  if (item?.skillId || cmd === '/skill' || cmd === '/install-skill') {
    return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>';
  }
  if (cmd === '/mcp' || item?.type === 'mcp_prompt') {
    return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v6M8 8h8l-1 6H9L8 8zM12 14v8"></path></svg>';
  }
  switch (cmd) {
    case '/clear': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14H6L5 6"></path></svg>';
    case '/rewind': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="1 4 1 10 7 10"></polyline><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path></svg>';
    case '/inspect': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>';
    case '/compact': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>';
    case '/tokens':
    case '/status':
    case '/context': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg>';
    case '/export': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>';
    case '/model': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect></svg>';
    case '/effort': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20V10M18 20V4M6 20v-4"></path></svg>';
    case '/thinking':
    case '/brainstorm': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.7.6 1 1.3 1 2.3h6c0-1 .3-1.7 1-2.3A7 7 0 0 0 12 2z"></path></svg>';
    case '/doctor': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"></path></svg>';
    case '/ultracode': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>';
    case '/agents': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="5" r="2.5"></circle><circle cx="5" cy="19" r="2.5"></circle><circle cx="19" cy="19" r="2.5"></circle><path d="M12 7.5v4.5M12 12l-5.5 5M12 12l5.5 5"></path></svg>';
    case '/permissions': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>';
    case '/lsp': return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>';
    default: return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>';
  }
}

function getStepperValueLabel(cmd) {
  const flags = getAgentFlags();
  switch (cmd) {
    case '/model': return state.ai?.model || 'default';
    case '/effort': return flags.effort || state.ai?.settings?.effort || 'medium';
    case '/thinking': return isFlagTrue(flags.thinking ?? state.ai?.settings?.thinkingEnabled) ? 'ON' : 'OFF';
    case '/brainstorm': return isFlagTrue(flags.brainstorm ?? state.ai?.settings?.brainstormEnabled) ? 'ON' : 'OFF';
    case '/ultracode': return isFlagTrue(flags.ultracode ?? state.ai?.settings?.ultracodeEnabled) ? 'ON' : 'OFF';
    default: return null;
  }
}

export async function executeSlashCommandHandler(expanded, inputEl) {
  const { handler, arg = '' } = expanded || {};
  const flags = getAgentFlags();
  invoke('log_app_audit_event', {
    category: 'SLASH_CMD',
    action: `Executed /${handler || 'unknown'}`,
    details: arg ? String(arg).slice(0, 200) : null,
    flushImmediately: false,
  }).catch(() => {});

  switch (handler) {
    case 'clear': {
      clearAgentContext();
      showToast('Conversation and context cleared', 'info', 2000);
      return;
    }
    case 'rewind': {
      await refreshCheckpointsView();
      const cv = document.getElementById('agent-checkpoints-view');
      const tl = document.getElementById('agent-timeline');
      if (cv && tl) {
        cv.style.display = 'flex';
        tl.style.display = 'none';
      }
      return;
    }
    case 'compact': {
      await compactAgentContext(false);
      return;
    }
    case 'inspect': {
      const opened = openLatestExecutionInspector();
      if (!opened) {
        showToast('No execution pipeline data yet — run an agent task first', 'info', 2400);
      }
      return;
    }
    case 'export': {
      await exportChatToMarkdown();
      return;
    }
    case 'model': {
      const { toggleDropdown } = await import('../components/model-picker.js');
      toggleDropdown('composer');
      return;
    }
    case 'effort': {
      const efforts = ['low', 'medium', 'high', 'extra_high', 'max'];
      const cur = flags.effort || 'medium';
      const next = arg && efforts.includes(arg.trim().toLowerCase())
        ? arg.trim().toLowerCase()
        : efforts[(efforts.indexOf(cur) + 1) % efforts.length];
      setAgentFlags({ effort: next });
      showToast(`Reasoning effort: ${next}`, 'info', 2000);
      return;
    }
    case 'thinking': {
      const next = !isFlagTrue(flags.thinking);
      setAgentFlags({ thinking: next });
      showToast(`Thinking mode: ${next ? 'ON' : 'OFF'}`, 'info', 2000);
      return;
    }
    case 'brainstorm': {
      const next = !(flags.brainstorm ?? false);
      setAgentFlags({ brainstorm: next });
      showToast(`Brainstorm mode: ${next ? 'ON (plan-only)' : 'OFF'}`, 'info', 2200);
      return;
    }
    case 'ultracode': {
      const next = !(flags.ultracode ?? false);
      setAgentFlags({ ultracode: next });
      showToast(`Ultracode mode: ${next ? 'ON (150 steps)' : 'OFF'}`, 'info', 2200);
      return;
    }
    case 'agents': {
      const subArg = arg.trim().toLowerCase();
      state.ai.parallelAgents = state.ai.parallelAgents || { enabled: true, maxConcurrency: 3, modelRouting: 'auto', contextIsolation: true };
      if (subArg === 'on' || subArg === 'off' || subArg === 'toggle') {
        const nextVal = subArg === 'toggle' ? !state.ai.parallelAgents.enabled : subArg === 'on';
        state.ai.parallelAgents.enabled = nextVal;
        persistState();
        await saveGlobalAgentConfig({ parallel_agents_enabled: nextVal });
        showToast(`Parallel subagents: ${nextVal ? 'Enabled' : 'Disabled'}`, 'info', 2200);
      }
      const cfg = state.ai.parallelAgents;
      const stats = getSubagentTelemetry();
      const modeBlocked = state.ai?.interactionType === 'ask' || state.agentMode === 'ask';
      const statusLabel = modeBlocked ? 'PAUSED (ASK MODE)' : (cfg.enabled !== false ? 'ENABLED' : 'DISABLED');
      const statusCls = modeBlocked ? 'warn' : (cfg.enabled !== false ? 'ok' : 'err');
      const html = `
        <div class="ox-tokens-card ox-agents-status-card">
          <div class="ox-card-hdr">
            <span>Parallel Multi-Agent Subagents</span>
            <span class="ox-doc-badge ${statusCls}">${escapeHtml(statusLabel)}</span>
          </div>
          <div class="ox-kv-grid">
            <div><span>Concurrency Cap</span><strong>${Number(cfg.maxConcurrency || 3)} workers</strong></div>
            <div><span>Model Routing</span><strong>${escapeHtml(cfg.modelRouting === 'primary' ? `Primary (${state.ai?.model || 'default'})` : 'Auto (Fastest Installed)')}</strong></div>
            <div><span>VRAM Isolation</span><strong>${cfg.contextIsolation !== false ? 'Isolated -> Rust RAM' : 'Shared Window'}</strong></div>
            <div><span>Active Workers</span><strong>${stats.activeCount} running</strong></div>
            <div><span>Completed Subagents</span><strong>${stats.completedCount} (${stats.totalRuns} clusters)</strong></div>
            <div><span>VRAM Saved (RAM Pool)</span><strong>~${Number(stats.savedVramTokens || 0).toLocaleString()} tok</strong></div>
          </div>
          <div style="margin-top:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.06);">
            <span style="font-size:11px;color:var(--text-muted);">${modeBlocked ? 'Disabled in Ask mode. Switch to Agent Pro or Dev to fan out workers.' : 'Toggle multi-agent fan-out without leaving chat.'}</span>
            <button type="button" class="btn btn-secondary btn-sm ox-agents-quick-toggle" style="font-size:11px;">${cfg.enabled !== false ? 'Disable Subagents' : 'Enable Subagents'}</button>
          </div>
        </div>`;
      appendTimelineCard('assistant', html, Date.now(), { rawHtml: true });
      const tl = document.getElementById('agent-timeline');
      const card = tl?.lastElementChild;
      const toggleBtn = card?.querySelector('.ox-agents-quick-toggle');
      const badgeEl = card?.querySelector('.ox-doc-badge');
      toggleBtn?.addEventListener('click', async () => {
        const nextVal = !(state.ai.parallelAgents?.enabled !== false);
        state.ai.parallelAgents.enabled = nextVal;
        persistState();
        await saveGlobalAgentConfig({ parallel_agents_enabled: nextVal });
        toggleBtn.textContent = nextVal ? 'Disable Subagents' : 'Enable Subagents';
        if (badgeEl && state.agentMode !== 'ask') {
          badgeEl.textContent = nextVal ? 'ENABLED' : 'DISABLED';
          badgeEl.className = `ox-doc-badge ${nextVal ? 'ok' : 'err'}`;
        }
        const settingsToggle = document.getElementById('cfg-dev-parallel-agents-enabled');
        if (settingsToggle) settingsToggle.checked = nextVal;
        showToast(nextVal ? '✓ Parallel subagents enabled' : 'Parallel subagents disabled', 'info', 2200);
      });
      return;
    }
    case 'mcp': {
      const { openMcpModal } = await import('../components/mcp.js');
      openMcpModal();
      return;
    }
    case 'tokens': {
      const numCtx = getEffectiveNumCtx();
      const msgTokens = (state.conversation || []).reduce((sum, m) => sum + estimateTokens(m.content || ''), 0);
      const draftTokens = estimateTokens(inputEl?.value || '');
      const pct = Math.min(100, Math.round(((msgTokens + draftTokens) / numCtx) * 100));
      const estCents = estimateCostCents(state.ai?.provider, state.ai?.model, msgTokens, 0);
      const compStats = getCompressionStats();
      const breakdown = getLastPromptBreakdown();
      let ramPoolLine = 'Disabled';
      let vramSavedLine = '0 tok';
      try {
        const ramStats = await invoke('get_ram_context_stats');
        if (ramStats?.enabled) {
          const humanRam = formatRamUsageHuman(ramStats.usedBytes || 0);
          const ramTok = Math.round(Number(ramStats.usedBytes || 0) / 3.6);
          const savedTok = Number(ramStats.tokensSavedFromVram || 0);
          ramPoolLine = `${humanRam} / ${Number(ramStats.budgetMb).toLocaleString()} MB • ~${ramTok.toLocaleString()} tok (${ramStats.chunkCount} chunks, ${ramStats.recallHits} hits)`;
          vramSavedLine = `${savedTok.toLocaleString()} tok swapped out`;
        }
      } catch (_) {}
      const html = `
        <div class="ox-tokens-card">
          <div class="ox-card-hdr"><span>📊 Session Token &amp; Context Usage</span><span class="ox-pill-meta">${pct}% of ${numCtx.toLocaleString()}</span></div>
          <div class="ox-kv-grid">
            <div><span>Core System</span><strong>${breakdown.coreSystemTokens.toLocaleString()} tok</strong></div>
            <div><span>Tool Schemas</span><strong>${(breakdown.toolSchemasTokens || 0).toLocaleString()} tok</strong></div>
            <div><span>Active Skills</span><strong>${breakdown.activeSkillsTokens.toLocaleString()} tok</strong></div>
            <div><span>MCP Schemas</span><strong>${breakdown.mcpSchemasTokens.toLocaleString()} tok</strong></div>
            <div><span>Project Memory</span><strong>${breakdown.projectMemoryTokens.toLocaleString()} tok</strong></div>
            <div><span>Conversation History</span><strong>${msgTokens.toLocaleString()} tok (${(state.conversation || []).length} turns)</strong></div>
            <div><span>Evicted / Saved</span><strong>${compStats.compressedBlocks} blocks (~${compStats.savedTokens.toLocaleString()} tok) · VM ${escapeHtml(vramSavedLine)}</strong></div>
            <div><span>RAM Context Pool</span><strong>${escapeHtml(ramPoolLine)}</strong></div>
            <div><span>Est. Cost</span><strong>$${(estCents / 100).toFixed(4)}</strong></div>
            <div><span>Model</span><strong>${escapeHtml(state.ai?.model || 'default')}</strong></div>
          </div>
        </div>`;
      appendTimelineCard('assistant', html, Date.now(), { rawHtml: true });
      return;
    }
    case 'status': {
      const numCtx = getEffectiveNumCtx();
      const maxIter = flags.ultracode ? 150 : (parseInt(state.ai?.settings?.maxIterations, 10) || 60);
      const html = `
        <div class="ox-tokens-card">
          <div class="ox-card-hdr"><span>⚙️ Agent Runtime Status</span><span class="ox-pill-meta">${escapeHtml(getModeDisplayName(state.agentMode))}</span></div>
          <div class="ox-kv-grid">
            <div><span>Provider</span><strong>${escapeHtml(state.ai?.provider || 'ollama')}</strong></div>
            <div><span>Model</span><strong>${escapeHtml(state.ai?.model || 'default')}</strong></div>
            <div><span>Effort</span><strong>${escapeHtml(flags.effort || 'medium')}</strong></div>
            <div><span>Thinking</span><strong>${escapeHtml(String(flags.thinking || 'off'))}</strong></div>
            <div><span>Brainstorm</span><strong>${flags.brainstorm ? 'ON' : 'OFF'}</strong></div>
            <div><span>Ultracode</span><strong>${flags.ultracode ? 'ON' : 'OFF'}</strong></div>
            <div><span>Context Limit</span><strong>${numCtx.toLocaleString()} tok</strong></div>
            <div><span>Max Iterations / Queue</span><strong>${maxIter} / ${agentMessageQueue.length}</strong></div>
          </div>
        </div>`;
      appendTimelineCard('assistant', html, Date.now(), { rawHtml: true });
      return;
    }
    case 'context': {
      const attCount = pendingAttachments.length;
      const imgCount = pendingImages.length;
      const turns = (state.conversation || []).length;
      const md = [
        `### Active Context Window`,
        `- **Workspace:** \`${state.workspace?.rootPath || 'None'}\``,
        `- **Conversation turns:** ${turns}`,
        `- **Pending attachments:** ${attCount} text, ${imgCount} image(s)`,
        `- Use \`/compact\` to summarize history or \`/clear\` to reset.`,
      ].join('\n');
      appendTimelineCard('assistant', md, Date.now());
      return;
    }
    case 'permissions': {
      const target = arg.trim().toLowerCase();
      if (target === 'ask' || target === 'chat') {
        switchComposerMode(target);
        return;
      }
      if (['agent_pro', 'dev', 'user'].includes(target)) {
        switchMode(target);
      } else {
        document.getElementById('header-mode-pill')?.click();
      }
      return;
    }
    case 'lsp': {
      if (arg.trim().toLowerCase() === 'restart') {
        const statuses = await invoke('lsp_get_status').catch(() => []);
        for (const s of statuses) {
          await invoke('lsp_restart_server', { language: s.language }).catch(() => {});
        }
        showToast('Restarted active LSP servers', 'success', 2200);
        return;
      }
      const statuses = await invoke('lsp_get_status').catch(() => []);
      const diags = await invoke('lsp_get_diagnostics', { path: null }).catch(() => []);
      const lines = [
        `### Native LSP Status`,
        ...(statuses.length
          ? statuses.map(s => `- **${s.serverName}** (\`${s.language}\`): \`${s.status}\`${s.error ? ` — ${s.error}` : ''}`)
          : ['- No language servers detected for this workspace yet.']),
        `- **Active diagnostics:** ${Array.isArray(diags) ? diags.length : 0}`,
      ];
      appendTimelineCard('assistant', lines.join('\n'), Date.now());
      return;
    }
    case 'doctor': {
      showToast('Running Orbital Doctor diagnostics…', 'info', 2000);
      try {
        const res = await invoke('run_orbital_doctor');
        const badgeCls = res.overallStatus === 'healthy' ? 'ok' : (res.overallStatus === 'degraded' ? 'warn' : 'err');
        const rows = (res.checks || []).map(c => {
          const icon = c.status === 'ok' ? '✅' : (c.status === 'warning' ? '⚠️' : (c.status === 'unavailable' ? 'ℹ️' : '❌'));
          return `<div class="ox-doc-row"><span>${icon} <strong>${escapeHtml(c.name)}</strong> <small>(${escapeHtml(c.category)})</small></span><span>${escapeHtml(c.message)}</span></div>`;
        }).join('');
        const html = `
          <div class="ox-doctor-card">
            <div class="ox-card-hdr">
              <span>🩺 Orbital Doctor</span>
              <span style="display:flex;align-items:center;gap:8px;">
                <button type="button" class="btn btn-secondary ox-doctor-open-logs-btn" style="font-size:11px;padding:3px 9px;" onclick="window.__orbitalOpenDailyLogs && window.__orbitalOpenDailyLogs()">Open Today's Logs</button>
                <span class="ox-doc-badge ${badgeCls}">${escapeHtml(String(res.overallStatus || 'unknown').toUpperCase())}</span>
              </span>
            </div>
            <div class="ox-doc-list">${rows}</div>
          </div>`;
        window.__orbitalOpenDailyLogs = async () => {
          try { await invoke('open_daily_logs_folder'); } catch (e) { showToast(`Failed to open logs: ${e}`, 'error'); }
        };
        appendTimelineCard('assistant', html, Date.now(), { rawHtml: true });
      } catch (err) {
        appendTimelineCard('assistant', `Orbital Doctor failed: ${err}`, Date.now());
      }
      return;
    }
    case 'memory': {
      document.getElementById('rail-memory')?.click();
      return;
    }
    case 'instructions': {
      document.getElementById('rail-skills')?.click();
      return;
    }
    case 'init': {
      showToast('Inspecting workspace to generate .orbital/rules.md…', 'info', 2200);
      try {
        const wsMeta = await invoke('get_workspace_meta').catch(() => ({}));
        const tree = await invoke('get_file_tree', { max_depth: 2 }).catch(() => null);
        const readOpt = async (p) => {
          try { const r = await invoke('read_file', { path: p }); return r?.content || ''; } catch (_) { return ''; }
        };
        const pkgRaw = await readOpt('package.json');
        const cargoRaw = await readOpt('src-tauri/Cargo.toml') || await readOpt('Cargo.toml');
        const pyRaw = await readOpt('pyproject.toml');
        let existingRules = await readOpt('.orbital/rules.md');

        const stacks = [];
        const cmds = [];
        if (pkgRaw) {
          try {
            const pkg = JSON.parse(pkgRaw);
            const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
            if (deps.react) stacks.push('React');
            if (deps.vite) stacks.push('Vite');
            if (deps['@tauri-apps/api']) stacks.push('Tauri');
            if (deps.express || deps.fastify) stacks.push('Node.js Backend');
            if (pkg.scripts?.build) cmds.push(`- Build: \`npm run build\``);
            if (pkg.scripts?.test) cmds.push(`- Test: \`npm test\``);
            if (pkg.scripts?.dev) cmds.push(`- Dev: \`npm run dev\``);
          } catch (_) { stacks.push('Node.js'); }
        }
        if (cargoRaw) {
          stacks.push('Rust / Cargo');
          cmds.push('- Rust Check: `cargo check`', '- Rust Test: `cargo test`');
        }
        if (pyRaw) {
          stacks.push('Python');
          cmds.push('- Python Test: `pytest`');
        }

        const topEntries = Array.isArray(tree?.children)
          ? tree.children.slice(0, 15).map(c => `- \`${c.name}${c.is_directory ? '/' : ''}\``).join('\n')
          : '- (workspace root)';

        const rulesContent = [
          `# Orbital X Project Rules — ${wsMeta?.name || 'Workspace'}`,
          '',
          `## Stack`,
          stacks.length ? stacks.map(s => `- ${s}`).join('\n') : '- General Workspace',
          '',
          `## Top-Level Structure`,
          topEntries,
          '',
          `## Build & Verification Commands`,
          cmds.length ? cmds.join('\n') : '- Run project build and tests before finishing tasks.',
          '',
          `## Coding Conventions`,
          '- Prefer targeted `patch_file` edits over full-file rewrites on existing files.',
          '- Never leave placeholder elision comments (`// ... existing code ...`).',
          '- Run diagnostics/tests after modifying source files.',
          '',
        ].join('\n');

        await invoke('vfs_write_file', { path: '.orbital/rules.md', content: rulesContent });
        const { showVfsFileReview } = await import('../editor/monaco.js');
        showVfsFileReview('.orbital/rules.md', existingRules, rulesContent, {
          status: existingRules ? 'Modified' : 'Created',
        });
        appendTimelineCard('assistant', `Generated \`.orbital/rules.md\` in VFS shadow workspace. Review and click **Accept** to save to disk.`, Date.now());
      } catch (err) {
        showToast(`/init failed: ${err}`, 'error', 3000);
      }
      return;
    }
    case 'plugins': {
      document.getElementById('rail-extensions')?.click();
      return;
    }
    case 'hooks': {
      appendTimelineCard('assistant', '### Lifecycle Hooks\nHooks run via Orbital X `PolicyEngine` pre-tool and post-tool gates (`src-tauri/src/policy.rs`). Configure mode rules in **Settings → Security & Modes**.', Date.now());
      return;
    }
    case 'commit': {
      try {
        const analysis = await invoke('git_analyze_changes');
        if (!analysis?.files?.length) {
          appendTimelineCard('assistant', `Branch \`${analysis?.branch || 'main'}\` has no uncommitted changes.`, Date.now());
          return;
        }
        const initialMsg = (arg && arg.trim()) ? arg.trim() : (analysis.suggested_message || 'chore: update workspace');
        const hasSecrets = Array.isArray(analysis.secret_warnings) && analysis.secret_warnings.length > 0;
        const filePills = analysis.files.slice(0, 12).map(f =>
          `<span class="ox-git-file-pill" title="${escapeHtml(f.path)}"><code>${escapeHtml(f.path.split('/').pop())}</code> <span class="ox-diff-add">+${f.insertions}</span> <span class="ox-diff-del">-${f.deletions}</span></span>`
        ).join('');
        const html = `<div class="ox-git-card" id="ox-smart-commit-card">
          <div class="ox-git-card-hdr">
            <span><strong>Smart Commit</strong> · <code>${escapeHtml(analysis.branch)}</code></span>
            <span class="ox-git-stats">+${analysis.total_insertions} / -${analysis.total_deletions} (${analysis.files.length} files)</span>
          </div>
          <div class="ox-git-secret-badge ${hasSecrets ? 'is-warn' : 'is-clean'}">
            ${hasSecrets ? `⚠️ Secret Guard: ${escapeHtml(analysis.secret_warnings.join('; '))}` : '✓ Secret Scan Clean'}
          </div>
          <div class="ox-git-file-pills">${filePills}</div>
          <input type="text" class="ox-git-commit-input" value="${escapeHtml(initialMsg)}" aria-label="Conventional commit message" />
          <div class="ox-git-actions">
            <button type="button" class="btn btn-primary btn-sm ox-btn-commit">✓ Commit Changes</button>
            <button type="button" class="btn btn-secondary btn-sm ox-btn-commit-push">↑ Commit &amp; Push</button>
          </div>
        </div>`;
        appendTimelineCard('assistant', html, Date.now(), { rawHtml: true });
        setTimeout(() => {
          const card = document.querySelector('#ox-smart-commit-card:last-of-type');
          if (!card) return;
          const input = card.querySelector('.ox-git-commit-input');
          const doCommit = async (pushAfter) => {
            const msg = input?.value?.trim();
            if (!msg) return showToast('Enter a commit message', 'warning', 2000);
            try {
              const res = await invoke('git_smart_commit', { message: msg, allowSecrets: false });
              if (pushAfter) {
                await invoke('run_git_command', { args: ['push'] });
              }
              card.querySelector('.ox-git-actions').innerHTML = `<span style="color: #22c55e; font-weight: 600;">✓ Committed ${escapeHtml(res.commit_hash)}${pushAfter ? ' &amp; Pushed' : ''}</span>`;
              showToast(`Committed ${res.commit_hash}`, 'success', 2500);
            } catch (err) {
              showToast(`Commit failed: ${err}`, 'error', 3500);
            }
          };
          card.querySelector('.ox-btn-commit')?.addEventListener('click', () => doCommit(false));
          card.querySelector('.ox-btn-commit-push')?.addEventListener('click', () => doCommit(true));
        }, 30);
      } catch (err) {
        showToast(`/commit failed: ${err}`, 'error', 3000);
      }
      return;
    }
    case 'pr': {
      try {
        const baseBranch = (arg && arg.trim()) ? arg.trim() : 'main';
        const brief = await invoke('git_generate_pr_brief', { baseBranch });
        const html = `<div class="ox-git-card" id="ox-pr-brief-card">
          <div class="ox-git-card-hdr">
            <span><strong>Pull Request Brief</strong> · <code>${escapeHtml(brief.branch)} → ${escapeHtml(brief.base_branch)}</code></span>
            <span class="ox-git-stats">${brief.commit_count} commit(s) · ${brief.files_changed} file(s)</span>
          </div>
          <div style="font-weight: 600; margin: 4px 0;">${escapeHtml(brief.title)}</div>
          <pre class="ox-pr-pre">${escapeHtml(brief.markdown_body)}</pre>
          <div class="ox-git-actions">
            <button type="button" class="btn btn-primary btn-sm ox-btn-copy-pr">Copy PR Markdown</button>
          </div>
        </div>`;
        appendTimelineCard('assistant', html, Date.now(), { rawHtml: true });
        setTimeout(() => {
          const card = document.querySelector('#ox-pr-brief-card:last-of-type');
          card?.querySelector('.ox-btn-copy-pr')?.addEventListener('click', async () => {
            await navigator.clipboard.writeText(`# ${brief.title}\n\n${brief.markdown_body}`);
            showToast('Copied PR Markdown to clipboard', 'success', 2000);
          });
        }, 30);
      } catch (err) {
        showToast(`/pr failed: ${err}`, 'error', 3000);
      }
      return;
    }
    case 'worktree': {
      const parts = (arg || '').trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] || 'list').toLowerCase();
      const target = parts.slice(1).join('-');
      try {
        if (sub === 'create') {
          const mainRoot = state.workspace?.rootPath || '';
          const wt = await invoke('git_create_worktree', { slug: target || 'agent-task' });
          if (wt?.path) {
            if (!window.__oxMainRepoRoot && mainRoot) window.__oxMainRepoRoot = mainRoot;
            await invoke('git_bind_worktree_session', { worktreePath: wt.path });
            state.workspace.rootPath = wt.path;
            import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
          }
          appendTimelineCard('assistant', `Created & bound isolated Git worktree \`${wt.path}\` on branch \`${wt.branch}\` (\`${wt.head}\`). All agent tools & VFS now run in isolation from \`main\`.`, Date.now());
        } else if (sub === 'bind' && target) {
          if (!window.__oxMainRepoRoot && state.workspace?.rootPath) window.__oxMainRepoRoot = state.workspace.rootPath;
          const meta = await invoke('git_bind_worktree_session', { worktreePath: parts.slice(1).join(' ') });
          state.workspace.rootPath = meta.root_path;
          import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
          appendTimelineCard('assistant', `Bound active workspace & VFS to worktree \`${meta.root_path}\`.`, Date.now());
        } else if (sub === 'unbind' && window.__oxMainRepoRoot) {
          const meta = await invoke('git_bind_worktree_session', { worktreePath: window.__oxMainRepoRoot });
          state.workspace.rootPath = meta.root_path;
          window.__oxMainRepoRoot = null;
          import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
          appendTimelineCard('assistant', `Restored workspace & VFS to main repository \`${meta.root_path}\`.`, Date.now());
        } else if (sub === 'cleanup' || sub === 'merge') {
          if (window.__oxMainRepoRoot) {
            const meta = await invoke('git_bind_worktree_session', { worktreePath: window.__oxMainRepoRoot });
            state.workspace.rootPath = meta.root_path;
            window.__oxMainRepoRoot = null;
            import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
          }
          const msg = await invoke('git_cleanup_worktree', { slugOrPath: target, action: sub });
          appendTimelineCard('assistant', `✓ ${msg}`, Date.now());
        } else {
          const list = await invoke('git_list_worktrees');
          const rows = (list || []).map(w => `- \`${w.branch || 'detached'}\` → \`${w.path}\` (${w.head})${w.is_main ? ' **(main)**' : ''}`).join('\n');
          appendTimelineCard('assistant', `### Active Git Worktrees (${(list || []).length})\n${rows || 'No worktrees found.'}\n\nUse \`/worktree create <slug>\`, \`/worktree merge <slug>\`, \`/worktree cleanup <slug>\`, or \`/worktree unbind\`.`, Date.now());
        }
      } catch (err) {
        showToast(`/worktree failed: ${err}`, 'error', 3000);
      }
      return;
    }
  }
}

let slashState = { open: false, items: [], index: 0, subMode: null, triggerStart: 0, triggerEnd: 0 };
let atState = { open: false, items: [], index: 0 };
let pendingSkills = []; // [{ id, name }]
let dropdownDismissBound = false;
let activeComposerInputEl = null;

function ensureDropdownDismissListeners() {
  if (dropdownDismissBound) return;
  dropdownDismissBound = true;

  document.addEventListener('mousedown', (e) => {
    const slashDd = document.getElementById('composer-slash-dropdown');
    const atDd = document.getElementById('composer-at-dropdown');
    if (!slashDd && !atDd) return;
    if (slashDd?.contains(e.target) || atDd?.contains(e.target)) return;
    if (activeComposerInputEl && (e.target === activeComposerInputEl || activeComposerInputEl.contains(e.target))) return;
    dismissComposerDropdown();
  }, true);

  // Dismiss whenever any modal opens, tab/panel switches, or window blurs
  window.addEventListener('blur', dismissComposerDropdown);
  window.addEventListener('resize', dismissComposerDropdown);
  window.addEventListener('orbital:modal-opened', dismissComposerDropdown);
  window.addEventListener('orbital:tab-switched', dismissComposerDropdown);
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('.rail-btn, .editor-tab, [data-modal], .modal-overlay, #btn-settings, #header-mcp-pill')) {
      dismissComposerDropdown();
    }
  }, true);
}

export function consumePendingSkills() {
  const ids = pendingSkills.map(s => s.id);
  pendingSkills = [];
  renderAttachmentChips();
  return ids;
}

export function attachSkillChip(skill) {
  if (!skill?.id) return;
  if (!pendingSkills.some(s => s.id === skill.id)) {
    pendingSkills.push({ id: skill.id, name: skill.name || skill.id });
    renderAttachmentChips();
  }
}

export function dismissComposerDropdown() {
  document.getElementById('composer-slash-dropdown')?.remove();
  document.getElementById('composer-at-dropdown')?.remove();
  slashState.open = false;
  slashState.subMode = null;
  atState.open = false;
}

export function renderComposerDropdown(kind, items, index, inputEl) {
  ensureDropdownDismissListeners();
  activeComposerInputEl = inputEl;
  if (inputEl && !inputEl.dataset.csmBlurBound) {
    inputEl.dataset.csmBlurBound = '1';
    inputEl.addEventListener('blur', () => {
      setTimeout(() => {
        const active = document.activeElement;
        const dd = document.getElementById('composer-slash-dropdown') || document.getElementById('composer-at-dropdown');
        if (dd && active && dd.contains(active)) return;
        if (!dd || active !== inputEl) {
          dismissComposerDropdown();
        }
      }, 120);
    });
  }
  const prevSubMode = slashState.subMode;
  const prevStart = slashState.triggerStart || 0;
  const prevEnd = slashState.triggerEnd || 0;
  dismissComposerDropdown();
  slashState.subMode = prevSubMode;
  slashState.triggerStart = prevStart;
  slashState.triggerEnd = prevEnd;
  if (items.length === 0) return;
  slashState.open = kind === 'slash';
  slashState.items = kind === 'slash' ? items : slashState.items;
  slashState.index = kind === 'slash' ? index : slashState.index;

  const dd = document.createElement('div');
  dd.id = `composer-${kind}-dropdown`;
  dd.className = 'composer-slash-menu';
  dd.style.cssText = 'position: fixed; width: min(560px, 94vw);';
  dd.innerHTML = `<div class="csm-list"></div>`;
  const list = dd.querySelector('.csm-list');
  let lastSection = '';
  const flags = getAgentFlags();

  items.forEach((item, i) => {
    if (item.section && item.section !== lastSection) {
      lastSection = item.section;
      const hdr = document.createElement('div');
      hdr.className = 'csm-section';
      hdr.textContent = item.section;
      list.appendChild(hdr);
    }
    const el = document.createElement('div');
    el.className = `csm-item${i === index ? ' selected' : ''}`;
    if (kind === 'slash') {
      const iconSvg = getSlashCommandSvg(item.cmd, item);
      const badgeHtml = item.skillId
        ? '<span class="csm-badge skill">Skill</span>'
        : (item.devOnly && item.cmd !== '/ultracode' ? '<span class="csm-badge dev">Dev</span>' : '');

      el.innerHTML = `
        <span class="csm-icon">${iconSvg}</span>
        <div class="csm-main">
          <div class="csm-top">
            <span class="csm-cmd">${escapeHtml(item.cmd)}</span>
            ${badgeHtml}
          </div>
          <div class="csm-desc">${escapeHtml(item.desc)}</div>
        </div>`;

      // Interactive 5-step Effort Segmented Bar (click or drag)
      if (item.cmd === '/effort') {
        const curEffort = flags.effort || state.ai?.settings?.effort || 'medium';
        const steps = [
          { val: 'low', label: 'Low' },
          { val: 'medium', label: 'Med' },
          { val: 'high', label: 'High' },
          { val: 'extra_high', label: 'X-High' },
          { val: 'max', label: 'Max' },
        ];
        const bar = document.createElement('div');
        bar.className = 'csm-effort-bar';
        let dragging = false;
        const applySeg = (segVal) => {
          setAgentFlags({ effort: segVal });
          bar.querySelectorAll('.csm-effort-seg').forEach(b => b.classList.toggle('active', b.dataset.val === segVal));
        };
        steps.forEach((st) => {
          const seg = document.createElement('button');
          seg.type = 'button';
          seg.className = `csm-effort-seg${curEffort === st.val ? ' active' : ''}`;
          seg.dataset.val = st.val;
          seg.textContent = st.label;
          seg.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dragging = true;
            applySeg(st.val);
          });
          seg.addEventListener('mouseenter', () => {
            if (dragging) applySeg(st.val);
          });
          bar.appendChild(seg);
        });
        window.addEventListener('mouseup', () => { dragging = false; }, { once: true });
        el.appendChild(bar);
      } else if (item.cmd === '/thinking' || item.cmd === '/brainstorm' || item.cmd === '/ultracode') {
        const flagKey = item.cmd.slice(1);
        const isOn = isFlagTrue(flags[flagKey]);
        const tBtn = document.createElement('button');
        tBtn.type = 'button';
        tBtn.className = `csm-toggle${isOn ? ' on' : ''}`;
        tBtn.innerHTML = `<span class="csm-toggle-track"><span class="csm-toggle-thumb"></span></span><span>${isOn ? 'ON' : 'OFF'}</span>`;
        tBtn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const next = !isFlagTrue(getAgentFlags()[flagKey]);
          setAgentFlags({ [flagKey]: next });
          renderComposerDropdown('slash', slashState.items, slashState.index, inputEl);
        });
        el.appendChild(tBtn);
      } else if (item.cmd === '/model') {
        const pill = document.createElement('span');
        pill.className = 'csm-pill';
        pill.textContent = state.ai?.model || 'default';
        el.appendChild(pill);
      }
    } else {
      const icon = item.type === 'skill' ? '⚡' :
                   item.type === 'mcp_server' ? '🔌' :
                   item.type === 'mcp_resource' ? '🔌' :
                   item.type === 'git' ? '🌿' :
                   item.type === 'terminal' ? '🖥️' :
                   item.type === 'symbol' ? '🔣' :
                   item.type === 'codebase' ? '🌐' : '📄';
      const labelText = typeof item === 'object' ? item.label : String(item);
      const descText = (typeof item === 'object' && item.desc) ? `<div class="csm-desc">${escapeHtml(item.desc)}</div>` : '';
      el.innerHTML = `<span class="csm-icon">${icon}</span><div class="csm-main"><div class="csm-top"><span class="csm-cmd">${escapeHtml(labelText)}</span></div>${descText}</div>`;
    }
    el.addEventListener('mousedown', (e) => {
      if (e.target.closest('.csm-effort-bar, .csm-toggle')) return;
      e.preventDefault();
      selectComposerDropdownItem(kind, item, inputEl);
    });
    list.appendChild(el);
  });
  document.body.appendChild(dd);
  const rect = inputEl.getBoundingClientRect();
  dd.style.left = `${Math.min(rect.left, window.innerWidth - 580)}px`;
  dd.style.bottom = `${window.innerHeight - rect.top + 6}px`;
  dd.querySelector('.csm-item.selected')?.scrollIntoView({ block: 'nearest' });
}

async function openSkillSubPicker(inputEl) {
  const { getInstalledSkills, refreshSkills } = await import('../components/skills.js');
  let skills = getInstalledSkills();
  if (!skills.length) {
    await refreshSkills();
    skills = getInstalledSkills();
  }
  const items = [
    { cmd: '← Back', desc: 'Return to slash commands', _back: true, section: 'INSTALLED SKILLS' },
    ...skills.map(s => ({
      cmd: `/${s.id}`,
      desc: s.whenToUse || s.description || s.name || 'Attach skill protocol',
      skillId: s.id,
      skillName: s.name || s.id,
      section: 'INSTALLED SKILLS',
    })),
  ];
  slashState = { open: true, items, index: items.length > 1 ? 1 : 0, subMode: 'skills' };
  renderComposerDropdown('slash', items, slashState.index, inputEl);
}

function stripSlashTokenPreservingPrompt(inputEl, replacement = '') {
  const val = inputEl.value || '';
  const start = slashState.triggerStart ?? 0;
  const end = slashState.triggerEnd ?? val.length;
  const before = val.slice(0, start);
  const after = val.slice(end);
  const joined = (before + replacement + after).replace(/\s{2,}/g, ' ').trimStart();
  inputEl.value = replacement ? joined : joined.trimEnd();
  return inputEl.value;
}

export async function selectComposerDropdownItem(kind, item, inputEl) {
  if (kind === 'slash') {
    if (item._back) {
      slashState.subMode = null;
      await handleComposerInput(inputEl);
      return;
    }
    if (item.cmd === '/skill') {
      await openSkillSubPicker(inputEl);
      return;
    }
    if (item.skillId) {
      attachSkillChip({ id: item.skillId, name: item.skillName || item.skillId });
      const nextVal = stripSlashTokenPreservingPrompt(inputEl, '');
      dismissComposerDropdown();
      inputEl.focus();
      updateTokenEstimate(nextVal);
      return;
    }
    if (item.cmd === '/effort' || item.cmd === '/thinking' || item.cmd === '/brainstorm' || item.cmd === '/ultracode') {
      // Keep popup open & toggle/cycle cleanly
      await handleStepperKeydown(' ', item, inputEl);
      return;
    }
    if (item.instant) {
      const expanded = expandSlashCommand(item.cmd);
      const nextVal = stripSlashTokenPreservingPrompt(inputEl, '');
      inputEl.style.height = 'auto';
      dismissComposerDropdown();
      updateTokenEstimate(nextVal);
      if (expanded && expanded.handler) {
        await executeSlashCommandHandler(expanded, inputEl);
      }
      inputEl.focus();
      return;
    }
    if (item.type === 'mcp_prompt' && item.server && item.promptName) {
      stripSlashTokenPreservingPrompt(inputEl, `${item.cmd} `);
      try {
        const res = await invoke('mcp_get_prompt', {
          serverName: item.server,
          promptName: item.promptName,
          arguments: null,
        });
        const msgs = Array.isArray(res?.messages) ? res.messages : [];
        const text = msgs
          .map((m) => (typeof m?.content?.text === 'string' ? m.content.text : ''))
          .filter(Boolean)
          .join('\n\n');
        if (text) {
          inputEl.value = text;
        }
      } catch (err) {
        console.warn('[MCP] Failed to fetch prompt:', err);
      }
    } else {
      stripSlashTokenPreservingPrompt(inputEl, `${item.cmd} `);
    }
  } else {
    const label = typeof item === 'object' ? item.label : String(item);
    const caret = inputEl.selectionStart ?? inputEl.value.length;
    const before = inputEl.value.slice(0, caret);
    const after = inputEl.value.slice(caret);
    const atIdx = before.lastIndexOf('@');
    if (atIdx !== -1) {
      inputEl.value = before.slice(0, atIdx) + `@${label} ` + after;
    }
  }
  dismissComposerDropdown();
  inputEl.focus();
  updateTokenEstimate(inputEl.value);
}

export async function handleComposerInput(inputEl) {
  const value = inputEl.value;
  const caret = inputEl.selectionStart ?? value.length;

  // Slash command dropdown — at start of message OR inline after whitespace (e.g. "Fix this /ultracode")
  const before = value.slice(0, caret);
  const slashMatch = before.match(/(?:^|\s)(\/([^\s]*))$/);
  if (slashMatch) {
    const token = slashMatch[1]; // e.g. "/think"
    const q = slashMatch[2].toLowerCase();
    const triggerStart = before.length - token.length;
    const triggerEnd = caret;
    // Read advanced slash commands toggle
    const advancedSlashEnabled = localStorage.getItem('orbital_advanced_slash_commands') === 'true';
    let mcpPrompts = [];
    try {
      const rawPrompts = await invoke('mcp_list_all_prompts');
      if (Array.isArray(rawPrompts)) {
        mcpPrompts = rawPrompts.map((p) => ({
          type: 'mcp_prompt',
          server: p.server,
          promptName: p.name,
          cmd: `/mcp:${p.server}:${p.name}`,
          desc: p.description || `MCP prompt (${p.server})`,
        }));
      }
    } catch (_) {}
    // Filter slash commands: always include tier 1, include tier 2 only if advanced enabled
    const availableCommands = SLASH_COMMANDS.filter(c => c.tier === 1 || (c.tier === 2 && advancedSlashEnabled));
    // Add direct skill commands when advanced mode is enabled
    let skillCommands = [];
    if (advancedSlashEnabled) {
      try {
        const { getInstalledSkills } = await import('../components/skills.js');
        const skills = getInstalledSkills().filter(s => s.enabled);
        skillCommands = skills.map(s => ({
          cmd: `/${s.id}`,
          desc: s.name + (s.whenToUse ? ' — ' + s.whenToUse : ''),
          tier: 2,
          devOnly: true,
          skillId: s.id,
          section: 'Skills & MCP'
        }));
      } catch (_) {}
    }
    const items = [...availableCommands, ...skillCommands, ...mcpPrompts].filter(c => c.cmd.slice(1).toLowerCase().includes(q));
    slashState = { open: true, items, index: 0, subMode: null, triggerStart, triggerEnd };
    renderComposerDropdown('slash', items, 0, inputEl);
    return;
  }

  // @ mention picker — after an @ with a partial token (files, AST symbols, @git, @terminal)
  const atMatch = before.match(/@([^\s@]*)$/);
  if (atMatch) {
    const q = atMatch[1].toLowerCase();

    // Context System Mentions
    const systemTokens = [
      { type: 'git', label: 'git', desc: 'Active git working tree diff & branch status' },
      { type: 'terminal', label: 'terminal', desc: 'Recent terminal output & command history' },
      { type: 'codebase', label: 'codebase', desc: 'Workspace index & symbol architecture graph' },
      { type: 'web', label: 'web', desc: 'Live web documentation search & page fetch' },
      { type: 'problems', label: 'problems', desc: 'Active workspace compiler & lint diagnostics' }
    ].filter(s => s.label.includes(q));

    // Workspace Files
    const files = await getWorkspaceFileList();
    const matchedFiles = files.filter(f => f.toLowerCase().includes(q)).slice(0, 8)
      .map(f => ({ type: 'file', label: f, desc: 'Workspace file' }));

    // AST / Semantic Code Graph Symbols
    let matchedSymbols = [];
    if (q.length >= 2) {
      try {
        const graphRes = await invoke('query_code_graph', { query: q, limit: 5 });
        if (graphRes && Array.isArray(graphRes.symbols)) {
          matchedSymbols = graphRes.symbols.slice(0, 5).map(s => ({
            type: 'symbol',
            label: s.name,
            desc: `${s.kind || 'symbol'} in ${s.file || 'code'}`
          }));
        }
      } catch (_) {}
    }

    // Installed Skills (@skill:<id>)
    let matchedSkills = [];
    try {
      const { getInstalledSkills } = await import('../components/skills.js');
      const skillQ = q.startsWith('skill:') ? q.slice(6) : q;
      if (q.startsWith('skill') || q.length >= 1) {
        matchedSkills = getInstalledSkills()
          .filter(s => s.enabled && (
            q.startsWith('skill') ||
            String(s.id || '').toLowerCase().includes(skillQ) ||
            String(s.name || '').toLowerCase().includes(skillQ)
          ))
          .slice(0, 5)
          .map(s => ({
            type: 'skill',
            label: `skill:${s.id}`,
            desc: `${s.name}${s.whenToUse ? ' — ' + s.whenToUse : ''}`
          }));
      }
    } catch (_) {}

    let mcpItems = [];
    try {
      const { getCachedMcpServers } = await import('../components/mcp.js');
      const srvs = getCachedMcpServers?.() || [];
      for (const s of srvs) {
        if (s.disabled) continue;
        const label = `mcp:${s.name}`;
        const desc = `${s.tools?.length || 0} tools · ${s.status || 'idle'}`;
        if (!q || label.toLowerCase().includes(q) || s.name.toLowerCase().includes(q)) {
          mcpItems.push({
            type: 'mcp_server',
            section: 'MCP Servers & Resources',
            label,
            desc,
          });
        }
      }
      const rawRes = await invoke('mcp_list_all_resources');
      if (Array.isArray(rawRes)) {
        for (const r of rawRes) {
          const label = `mcp:${r.server}/${r.uri}`;
          const desc = r.name || r.mimeType || `Resource (${r.server})`;
          if (!q || label.toLowerCase().includes(q) || desc.toLowerCase().includes(q)) {
            mcpItems.push({
              type: 'mcp_resource',
              section: 'MCP Servers & Resources',
              label,
              desc,
            });
          }
        }
      }
    } catch (_) {}
    const items = [...matchedSkills, ...mcpItems.slice(0, 6), ...systemTokens, ...matchedFiles, ...matchedSymbols].slice(0, 14);
    atState = { open: true, items, index: 0 };
    renderComposerDropdown('at', items, 0, inputEl);
    return;
  }

  dismissComposerDropdown();
}

export function composerDropdownKeydown(e, inputEl) {
  const active = slashState.open ? slashState : (atState.open ? atState : null);
  if (!active) return false;
  const item = active.items[active.index];

  // Handle inline steppers (model, effort, thinking, brainstorm, ultracode) with Space/ArrowLeft/ArrowRight
  const stepperCommands = ['/model', '/effort', '/thinking', '/brainstorm', '/ultracode'];
  const isStepper = item && stepperCommands.includes(item.cmd);

  if (isStepper && (e.key === ' ' || e.key === 'Space' || e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    e.stopPropagation();
    handleStepperKeydown(e.key, item, inputEl);
    return true;
  }

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    active.index = (active.index + 1) % active.items.length;
    renderComposerDropdown(slashState.open ? 'slash' : 'at', active.items, active.index, inputEl);
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    active.index = (active.index - 1 + active.items.length) % active.items.length;
    renderComposerDropdown(slashState.open ? 'slash' : 'at', active.items, active.index, inputEl);
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    e.stopPropagation();
    if (active.items[active.index]) {
      selectComposerDropdownItem(slashState.open ? 'slash' : 'at', active.items[active.index], inputEl);
    }
    return true;
  }
  if (e.key === 'Escape') {
    dismissComposerDropdown();
    return true;
  }
  return false;
}

async function handleStepperKeydown(key, item, inputEl) {
  const { getAgentFlags, setAgentFlags } = await import('./state-machine.js');
  const flags = getAgentFlags();
  let newValue;

  switch (item.cmd) {
    case '/model': {
      const providers = Object.keys(state.ai.defaultModels || {});
      const currentProvider = state.ai.provider || providers[0] || 'anthropic';
      const models = state.ai.defaultModels[currentProvider] || [];
      const currentIdx = models.indexOf(state.ai.model);
      if (key === ' ' || key === 'Space' || key === 'ArrowRight') {
        newValue = models[(currentIdx + 1) % models.length];
      } else {
        newValue = models[(currentIdx - 1 + models.length) % models.length];
      }
      // Switch provider if needed
      if (!models.includes(newValue)) {
        for (const [prov, modList] of Object.entries(state.ai.defaultModels)) {
          if (modList.includes(newValue)) {
            state.ai.provider = prov;
            break;
          }
        }
      }
      state.ai.model = newValue;
      await persistState();
      break;
    }
    case '/effort': {
      const efforts = ['low', 'medium', 'high', 'extra_high', 'max'];
      const currentIdx = efforts.indexOf(flags.effort || 'medium');
      if (key === ' ' || key === 'Space' || key === 'ArrowRight') {
        newValue = efforts[(currentIdx + 1) % efforts.length];
      } else {
        newValue = efforts[(currentIdx - 1 + efforts.length) % efforts.length];
      }
      setAgentFlags({ effort: newValue });
      break;
    }
    case '/thinking': {
      const next = !isFlagTrue(flags.thinking);
      setAgentFlags({ thinking: next });
      break;
    }
    case '/brainstorm': {
      const newValue = !(flags.brainstorm ?? false);
      setAgentFlags({ brainstorm: newValue });
      break;
    }
    case '/ultracode': {
      const newValue = !(flags.ultracode ?? false);
      setAgentFlags({ ultracode: newValue });
      break;
    }
  }
  // Re-render dropdown with same items and index
  renderComposerDropdown('slash', slashState.items, slashState.index, inputEl);
}

let workspaceFileCache = null;
let workspaceFileCacheAt = 0;
export async function getWorkspaceFileList() {
  if (workspaceFileCache && Date.now() - workspaceFileCacheAt < 30000) return workspaceFileCache;
  try {
    const tree = await invoke('get_file_tree', { maxDepth: 5 });
    const files = [];
    (function walk(node, path) {
      const p = path ? `${path}/${node.name}` : node.name;
      if (node.is_directory) {
        (node.children || []).forEach(c => walk(c, p));
      } else if (!node.is_directory) {
        files.push(node.relative_path || p);
      }
    })(tree, '');
    workspaceFileCache = files;
    workspaceFileCacheAt = Date.now();
    return files;
  } catch (e) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// H5: context attachments
// ---------------------------------------------------------------------------

let pendingAttachments = []; // {kind, label, content}

export async function addAttachment(kind) {
  const item = { kind, label: '', content: '' };
  try {
    if (kind === 'current-file') {
      const tab = require_activeTab();
      if (!tab) { showToast('No file is open', 'info', 2000); return; }
      item.label = tab.relativePath || tab.name;
      const ed = (await import('../editor/monaco.js')).getActiveEditor?.();
      item.content = ed?.getModel()?.getValue() || tab.content || '';
    } else if (kind === 'selection') {
      const ed = (await import('../editor/monaco.js')).getActiveEditor?.();
      const sel = ed?.getModel()?.getValueInRange(ed.getSelection());
      if (!sel || !sel.trim()) { showToast('Nothing selected in the editor', 'info', 2200); return; }
      const tab = require_activeTab();
      item.label = `selection from ${tab?.name || 'file'}`;
      item.content = sel;
    } else if (kind === 'file') {
      const files = await getWorkspaceFileList();
      const path = await showInputDialog('Attach File', 'path relative to workspace root', files[0] || '');
      if (!path || !path.trim()) return;
      const fileData = await invoke('read_file', { path: path.trim() });
      if (fileData.is_binary) { showToast('Binary files cannot be attached', 'info', 2200); return; }
      item.label = fileData.relative_path || path.trim();
      item.content = fileData.content;
    } else if (kind === 'terminal') {
      const term = (await import('../components/terminal.js')).getActiveSession?.();
      const buf = term?.buffer || '';
      if (!buf.trim()) { showToast('Terminal buffer is empty', 'info', 2000); return; }
      const lines = buf.trimEnd().split('\n').slice(-60);
      item.label = 'terminal output (last 60 lines)';
      item.content = lines.join('\n');
    } else if (kind === 'git-diff') {
      const res = await invoke('get_git_diff', {});
      if (!res || !res.trim()) { showToast('No git diff — working tree clean', 'info', 2200); return; }
      item.label = 'git diff';
      item.content = res.slice(0, 20000);
    } else if (kind === 'folder') {
      const tree = await invoke('get_file_tree', { maxDepth: 2 });
      const lines = [];
      (function walk(node, prefix, depth) {
        if (depth > 2) return;
        lines.push(`${prefix}${node.name}${node.is_directory ? '/' : ''}`);
        if (node.is_directory) (node.children || []).slice(0, 40).forEach(c => walk(c, prefix + '  ', depth + 1));
      })(tree, '', 0);
      item.label = 'workspace tree (depth 2)';
      item.content = lines.join('\n');
    } else if (kind === 'diagnostics') {
      const diag = await invoke('execute_tool', { name: 'get_diagnostics', arguments: {}, mode: state.agentMode }).catch(() => null);
      if (!diag || (Array.isArray(diag) && diag.length === 0)) {
        showToast('No active diagnostics or syntax issues detected', 'info', 2200);
        return;
      }
      item.label = 'workspace diagnostics';
      item.content = typeof diag === 'string' ? diag : JSON.stringify(diag, null, 2);
    } else if (kind === 'env-deps') {
      let pkgContent = '';
      try {
        const pkg = await invoke('read_file', { path: 'package.json' });
        if (pkg?.content) pkgContent += `=== package.json ===\n${pkg.content}\n\n`;
      } catch (_) {}
      try {
        const cargo = await invoke('read_file', { path: 'Cargo.toml' });
        if (cargo?.content) pkgContent += `=== Cargo.toml ===\n${cargo.content}\n\n`;
      } catch (_) {}
      if (!pkgContent) {
        showToast('No package.json or Cargo.toml found in root', 'info', 2200);
        return;
      }
      item.label = 'project dependencies';
      item.content = pkgContent;
    } else if (kind === 'semantic-graph') {
      const graph = await invoke('get_semantic_graph', {}).catch(() => null);
      if (!graph) {
        showToast('Semantic architecture graph not initialized yet', 'info', 2200);
        return;
      }
      item.label = 'semantic architecture graph';
      item.content = typeof graph === 'string' ? graph : JSON.stringify(graph, null, 2);
    } else if (kind === 'memory') {
      const memories = await invoke('list_memories', {}).catch(() => []);
      if (!memories || memories.length === 0) {
        showToast('No stored memories in project library', 'info', 2200);
        return;
      }
      item.label = 'project working memories';
      item.content = JSON.stringify(memories, null, 2);
    }
  } catch (e) {
    showToast(`Attachment failed: ${e}`, 'error', 2800);
    return;
  }
  if (!item.content) return;
  if (pendingAttachments.some(a => a.label === item.label)) {
    showToast('Already attached', 'info', 1600);
    return;
  }
  pendingAttachments.push(item);
  renderAttachmentChips();
}

export function clearAttachments() {
  pendingAttachments = [];
  renderAttachmentChips();
}

export async function attachmentsToContextBlock() {
  if (pendingAttachments.length === 0) return '';
  const parts = [];
  for (const [i, a] of pendingAttachments.entries()) {
    // Task 5: Exempt paste attachments from the 12000 char cap — they preserve full text
    const cap = (a.kind === 'paste' || a.content.length <= 60000)
      ? a.content
      : a.content.slice(0, 12000) + '\n…[truncated]';
    parts.push(`### Attachment ${i + 1}: ${a.label}\n\`\`\`\n${cap}\n\`\`\``);
  }
  return `\n\n--- Attached context ---\n${parts.join('\n\n')}`;
}

export function renderAttachmentChips() {
  let host = document.getElementById('attachment-chips');
  const composer = document.getElementById('agent-input')?.closest('.composer-box');
  if (!composer) return;
  if (!host) {
    host = document.createElement('div');
    host.id = 'attachment-chips';
    host.style.cssText = 'display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 10px 6px; align-items: center;';
    composer.insertBefore(host, composer.firstChild);
  }
  host.innerHTML = '';

  if (pendingAttachments.length === 0 && pendingImages.length === 0 && pendingSkills.length === 0) {
    host.style.display = 'none';
    return;
  }
  host.style.display = 'flex';

  // Render active Skill chips
  for (const sk of pendingSkills) {
    const chip = document.createElement('span');
    chip.className = 'attachment-chip skill-chip';
    chip.title = `Active skill: ${sk.id}`;
    chip.innerHTML = `⚡ <span>${escapeHtml(sk.name)}</span> <button class="chip-x" title="Remove skill">×</button>`;
    chip.querySelector('.chip-x').addEventListener('click', () => {
      pendingSkills = pendingSkills.filter(x => x.id !== sk.id);
      renderAttachmentChips();
    });
    host.appendChild(chip);
  }

  // Render text / context attachment chips
  for (const a of pendingAttachments) {
    const chip = document.createElement('span');
    chip.className = 'attachment-chip';
    chip.title = a.label;
    chip.innerHTML = `📎 <span>${escapeHtml(a.label)}</span> <button class="chip-x" title="Remove">×</button>`;
    chip.querySelector('.chip-x').addEventListener('click', () => {
      pendingAttachments = pendingAttachments.filter(x => x !== a);
      renderAttachmentChips();
    });
    host.appendChild(chip);
  }

  // Render image thumbnail chips
  for (const img of pendingImages) {
    const chip = document.createElement('span');
    chip.className = 'attachment-chip attachment-chip-image';
    chip.style.cssText = 'display: inline-flex; align-items: center; gap: 6px; background: rgba(57, 197, 187, 0.12); border: 1px solid rgba(57, 197, 187, 0.35); border-radius: 6px; padding: 2px 6px; font-size: 11px;';
    chip.innerHTML = `
      <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" style="width: 20px; height: 20px; object-fit: cover; border-radius: 3px;" />
      <span style="max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(img.name)}</span>
      <button class="chip-x" style="background: none; border: none; color: var(--text-muted); cursor: pointer; font-size: 14px; line-height: 1; padding: 0 2px;" title="Remove image">×</button>
    `;
    chip.querySelector('.chip-x').addEventListener('click', () => {
      pendingImages = pendingImages.filter(x => x !== img);
      renderAttachmentChips();
    });
    host.appendChild(chip);
  }
}

