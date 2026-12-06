import { state, persistState } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { showInputDialog } from '../services/dialogs.js';
import { getDragSession } from '../components/file-tree.js';
import { getInstalledSkills } from '../components/skills.js';
import { runtimeState, estimateTokens, clearAgentContext, compactAgentContext, buildContextWindow, estimateCostCents, refreshCheckpointsView, exportChatToMarkdown } from './context-engine.js';
import { escapeHtml, getModeDisplayName, MODE_DESCRIPTIONS, updateStatusBarAgentStatus, updateTokenEstimate, appendTimelineCard, appendSessionSummaryCard } from './stream-renderer.js';
import { setAgentFlags, getAgentFlags } from './state-machine.js';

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
  const isAsk = mode === 'ask';
  state.agentMode = isAsk ? 'ask' : (state.agentMode === 'ask' ? 'dev' : state.agentMode);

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

  updateStatusBarAgentStatus(isAsk ? 'Ask Mode (Read-Only)' : getModeDisplayName());
  showToast(isAsk ? 'Switched to Ask Mode: Read-only Q&A & explanations' : 'Switched to Chat Mode: Full software engineering & file editing', 'info', 2000);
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
  // Tier 1: Always visible
  { cmd: '/clear', desc: 'Clear conversation history and context window', tier: 1, section: 'Context & Session' },
  { cmd: '/rewind', desc: 'Open checkpoints view to restore a prior snapshot', tier: 1, section: 'Context & Session' },
  { cmd: '/compact', desc: 'Compact context window (usage: /compact [focus text])', tier: 1, section: 'Context & Session' },
  { cmd: '/tokens', desc: 'Show session token usage & cost breakdown', tier: 1, section: 'Context & Session' },
  { cmd: '/export', desc: 'Export chat session to Markdown', tier: 1, section: 'Context & Session' },

  { cmd: '/model', desc: 'Inline model picker — Space/←→ to cycle, Enter to select', tier: 1, section: 'Model & Flags' },
  { cmd: '/effort', desc: 'Reasoning effort stepper: [low][medium][high][extra_high][max]', tier: 1, section: 'Model & Flags' },
  { cmd: '/thinking', desc: 'Toggle thinking mode (extended reasoning)', tier: 1, section: 'Model & Flags' },
  { cmd: '/brainstorm', desc: 'Toggle brainstorm mode (plan-only, no file writes)', tier: 1, section: 'Model & Flags' },

  { cmd: '/skill', desc: 'Activate & run a skill (e.g. /skill tdd-workflow <task>)', tier: 1, section: 'Skills & MCP' },
  { cmd: '/mcp', desc: 'List MCP servers & prompts', tier: 1, section: 'Skills & MCP' },

  // Existing commands (Tier 1)
  { cmd: '/install-skill', desc: 'Install a SKILL.md directly from GitHub URL or owner/repo', tier: 1, section: 'Skills & MCP' },
  { cmd: '/plan', desc: 'Generate an implementation plan for a task', tier: 1, section: 'Actions' },
  { cmd: '/explain', desc: 'Explain the currently open file', tier: 1, section: 'Actions' },
  { cmd: '/fix', desc: 'Fix errors in the current file', tier: 1, section: 'Actions' },
  { cmd: '/test', desc: 'Generate tests for the current file', tier: 1, section: 'Actions' },
  { cmd: '/refactor', desc: 'Suggest refactoring for the current file', tier: 1, section: 'Actions' },
  { cmd: '/commit', desc: 'Generate a commit message for staged changes', tier: 1, section: 'Actions' },
  { cmd: '/review', desc: 'Code review of the current file', tier: 1, section: 'Actions' },
  { cmd: '/docs', desc: 'Generate JSDoc/rustdoc documentation', tier: 1, section: 'Actions' },
  { cmd: '/optimize', desc: 'Suggest performance optimizations', tier: 1, section: 'Actions' },

  // Tier 2: Advanced/Developer (gated by settings toggle)
  { cmd: '/doctor', desc: 'Run Orbital Doctor (health checks)', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/ultracode', desc: 'Toggle ultracode mode (deep multi-file loop)', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/status', desc: 'Show model/provider/effort/thinking/brainstorm/ultracode/context/iterations/queue', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/context', desc: 'Removable list of context window items', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/permissions', desc: 'Agent mode quick-switch: [Agent Pro][Dev][User][Ask]', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/lsp', desc: 'LSP actions: restart_language / get_diagnostics / list_statuses', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/hooks', desc: 'Hooks management (placeholder)', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/memory', desc: 'Project memory library (placeholder)', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/instructions', desc: 'Agent instructions (placeholder)', tier: 2, devOnly: true, section: 'Advanced' },
  { cmd: '/plugins', desc: 'Plugins manager (placeholder)', tier: 2, devOnly: true, section: 'Advanced' },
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
    case '/compact': return { text: '', handler: 'compact', arg };
    case '/model': return { text: '', handler: 'model' };
    case '/effort': return { text: '', handler: 'effort' };
    case '/thinking': return { text: '', handler: 'thinking' };
    case '/brainstorm': return { text: '', handler: 'brainstorm' };
    case '/skill': return { text: arg || '', handler: 'skill' };
    case '/mcp': return { text: '', handler: 'mcp' };
    case '/tokens': return { text: '', handler: 'tokens' };

    // Existing passthrough commands
    case '/plan': return { text: arg ? `/plan ${arg}` : trimmed, passthrough: true };
    case '/explain': return { text: buildActiveFilePrompt('Explain the currently open file: what it does, its structure, and anything notable. Be clear and concise.') };
    case '/fix': return { text: buildActiveFilePrompt('Find and fix the errors in this file. Read it first, fix the issues with patch_file, then validate the changes.') };
    case '/test': return { text: buildActiveFilePrompt('Write thorough tests for this file. Follow the project existing test conventions if any.') };
    case '/refactor': return { text: buildActiveFilePrompt('Suggest and apply a clean refactoring for this file. Preserve behavior; explain what you changed and why.') };
    case '/commit': return { text: 'Look at the staged changes (git_status + git_diff --cached) and write a good conventional commit message. Show me the message — do not commit unless I ask.' };
    case '/review': return { text: buildActiveFilePrompt('Review this file like a senior engineer: bugs, security issues, performance, style. Be concise and concrete.') };
    case '/docs': return { text: buildActiveFilePrompt('Generate proper documentation comments (JSDoc / rustdoc / docstring — match the language) for this file\'s functions, and insert them with patch_file.') };
    case '/optimize': return { text: buildActiveFilePrompt('Analyze this file for performance issues and suggest concrete optimizations with expected impact.') };
    case '/export': return { text: '', handler: 'export' };
    case '/install-skill': return { text: trimmed, handler: 'install-skill' };

    // ---- Tier 2 commands (always executable when typed) ----
    case '/doctor': return { text: '', handler: 'doctor' };
    case '/ultracode': return { text: '', handler: 'ultracode' };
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

function getStepperValueLabel(cmd) {
  const flags = getAgentFlags();
  switch (cmd) {
    case '/model': return state.ai?.model || 'default';
    case '/effort': return flags.effort || state.ai?.settings?.effort || 'medium';
    case '/thinking': return flags.thinking || (state.ai?.settings?.thinkingEnabled ? 'high' : 'off');
    case '/brainstorm': return (flags.brainstorm ?? state.ai?.settings?.brainstormEnabled) ? 'ON' : 'OFF';
    case '/ultracode': return (flags.ultracode ?? state.ai?.settings?.ultracodeEnabled) ? 'ON' : 'OFF';
    default: return null;
  }
}

export async function executeSlashCommandHandler(expanded, inputEl) {
  const { handler, arg = '' } = expanded || {};
  const flags = getAgentFlags();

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
      const modes = ['off', 'low', 'medium', 'high'];
      const cur = flags.thinking || 'off';
      const next = modes[(modes.indexOf(cur) + 1) % modes.length];
      setAgentFlags({ thinking: next });
      showToast(`Thinking mode: ${next}`, 'info', 2000);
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
    case 'mcp': {
      const { openMcpModal } = await import('../components/mcp.js');
      openMcpModal();
      return;
    }
    case 'tokens': {
      const numCtx = parseInt(state.ai?.settings?.numCtx, 10) || 32768;
      const msgTokens = (state.conversation || []).reduce((sum, m) => sum + estimateTokens(m.content || ''), 0);
      const draftTokens = estimateTokens(inputEl?.value || '');
      const pct = Math.min(100, Math.round(((msgTokens + draftTokens) / numCtx) * 100));
      const estCents = estimateCostCents(state.ai?.provider, state.ai?.model, msgTokens, 0);
      const html = `
        <div class="ox-tokens-card">
          <div class="ox-card-hdr"><span>📊 Session Token &amp; Context Usage</span><span class="ox-pill-meta">${pct}% of ${numCtx.toLocaleString()}</span></div>
          <div class="ox-kv-grid">
            <div><span>Conversation</span><strong>${msgTokens.toLocaleString()} tok</strong></div>
            <div><span>Turns</span><strong>${(state.conversation || []).length}</strong></div>
            <div><span>Est. Cost</span><strong>$${(estCents / 100).toFixed(4)}</strong></div>
            <div><span>Model</span><strong>${escapeHtml(state.ai?.model || 'default')}</strong></div>
          </div>
        </div>`;
      appendTimelineCard('assistant', html, Date.now(), { rawHtml: true });
      return;
    }
    case 'status': {
      const numCtx = parseInt(state.ai?.settings?.numCtx, 10) || 32768;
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
      if (['agent_pro', 'dev', 'user', 'ask'].includes(target)) {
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
            <div class="ox-card-hdr"><span>🩺 Orbital Doctor</span><span class="ox-doc-badge ${badgeCls}">${escapeHtml(String(res.overallStatus || 'unknown').toUpperCase())}</span></div>
            <div class="ox-doc-list">${rows}</div>
          </div>`;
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
    case 'plugins': {
      document.getElementById('rail-extensions')?.click();
      return;
    }
    case 'hooks': {
      appendTimelineCard('assistant', '### Lifecycle Hooks\nHooks run via Orbital X `PolicyEngine` pre-tool and post-tool gates (`src-tauri/src/policy.rs`). Configure mode rules in **Settings → Security & Modes**.', Date.now());
      return;
    }
  }
}

let slashState = { open: false, items: [], index: 0 };
let atState = { open: false, items: [], index: 0 };

export function dismissComposerDropdown() {
  document.getElementById('composer-slash-dropdown')?.remove();
  document.getElementById('composer-at-dropdown')?.remove();
  slashState.open = false;
  atState.open = false;
}

export function renderComposerDropdown(kind, items, index, inputEl) {
  dismissComposerDropdown();
  if (items.length === 0) return;
  const dd = document.createElement('div');
  dd.id = `composer-${kind}-dropdown`;
  dd.className = 'command-palette';
  dd.style.cssText = 'position: fixed; width: 440px; max-width: 92vw; z-index: 2600;';
  dd.innerHTML = `<div class="command-palette-list" style="max-height: 260px;"></div>`;
  const list = dd.querySelector('.command-palette-list');
  let lastSection = '';
  items.forEach((item, i) => {
    // Show section headers for both slash and at kinds
    if (item.section && item.section !== lastSection) {
      lastSection = item.section;
      const hdr = document.createElement('div');
      hdr.className = 'cp-section-header';
      hdr.textContent = item.section;
      list.appendChild(hdr);
    }
    const el = document.createElement('div');
    el.className = `command-palette-item${i === index ? ' selected' : ''}`;
    if (kind === 'slash') {
      let icon = item.type === 'mcp_prompt' ? '🔌' : '⌘';
      if (item.devOnly) icon = '⚙️'; // gear for dev-only
      if (item.skillId) icon = '⚡';  // lightning for skill commands
      el.innerHTML = `<span class="cp-icon">${icon}</span><span class="cp-title" style="font-family: var(--font-mono);">${escapeHtml(item.cmd)}</span><span class="cp-group">${escapeHtml(item.desc)}</span>`;
      const stepperVal = getStepperValueLabel(item.cmd);
      if (stepperVal !== null) {
        const pill = document.createElement('span');
        pill.className = 'cp-stepper-pill';
        pill.textContent = stepperVal;
        el.appendChild(pill);
      }
      // Add skill badge for direct skill commands
      if (item.skillId) {
        const badge = document.createElement('span');
        badge.className = 'cp-badge skill';
        badge.textContent = 'Skill';
        badge.style.cssText = 'margin-left: 8px; font-size: 9px; padding: 1px 5px; background: var(--accent-purple-subtle, rgba(188, 140, 255, 0.15)); color: var(--accent-purple, #bc8cff); border-radius: 3px; font-weight: 600;';
        el.appendChild(badge);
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
      const descText = (typeof item === 'object' && item.desc) ? `<span class="cp-group" style="font-size: 10px; margin-left: 8px; opacity: 0.7;">${escapeHtml(item.desc)}</span>` : '';
      el.innerHTML = `<span class="cp-icon">${icon}</span><span class="cp-title" style="font-family: var(--font-mono); font-size: 11px;">${escapeHtml(labelText)}</span>${descText}`;
    }
    el.addEventListener('mousedown', (e) => { e.preventDefault(); selectComposerDropdownItem(kind, item, inputEl); });
    list.appendChild(el);
  });
  document.body.appendChild(dd);
  const rect = inputEl.getBoundingClientRect();
  dd.style.left = `${Math.min(rect.left, window.innerWidth - 460)}px`;
  dd.style.bottom = `${window.innerHeight - rect.top + 6}px`;
}

export async function selectComposerDropdownItem(kind, item, inputEl) {
  if (kind === 'slash') {
    if (item.type === 'mcp_prompt' && item.server && item.promptName) {
      inputEl.value = `${item.cmd} `;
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
      inputEl.value = item.cmd + ' ';
    }
  } else {
    // Replace the partial @token with the chosen context token or file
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

  // Slash command dropdown — only at the very start of the message
  if (value.startsWith('/') && !value.includes(' ') && caret <= value.length) {
    const q = value.slice(1).toLowerCase();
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
    slashState = { open: true, items, index: 0 };
    renderComposerDropdown('slash', items, 0, inputEl);
    return;
  }

  // @ mention picker — after an @ with a partial token (files, AST symbols, @git, @terminal)
  const before = value.slice(0, caret);
  const atMatch = before.match(/@([^\s@]*)$/);
  if (atMatch) {
    const q = atMatch[1].toLowerCase();

    // Context System Mentions
    const systemTokens = [
      { type: 'git', label: 'git', desc: 'Active git working tree diff & branch status' },
      { type: 'terminal', label: 'terminal', desc: 'Recent terminal output & command history' },
      { type: 'codebase', label: 'codebase', desc: 'Workspace index & symbol architecture graph' },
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
      const modes = ['off', 'low', 'medium', 'high'];
      const currentIdx = modes.indexOf(flags.thinking || 'off');
      if (key === ' ' || key === 'Space' || key === 'ArrowRight') {
        newValue = modes[(currentIdx + 1) % modes.length];
      } else {
        newValue = modes[(currentIdx - 1 + modes.length) % modes.length];
      }
      setAgentFlags({ thinking: newValue });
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

  if (pendingAttachments.length === 0 && pendingImages.length === 0) {
    host.style.display = 'none';
    return;
  }
  host.style.display = 'flex';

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

