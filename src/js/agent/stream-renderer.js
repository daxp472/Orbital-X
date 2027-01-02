import { state, persistState } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { parseOrbitalError, renderOrbitalErrorCard } from '../services/errors.js';
import { handleLikeResponse, handleDislikeResponse, getFeedbackDirectivesForPrompt, getFeedbackData } from '../services/feedback.js';
import { getActiveEvidenceLedger, renderEvidenceBadge } from '../services/evidence-engine.js';
import { openDiffModal, openFileInTab, showVfsFileReview, getActiveEditor, revealLineInEditor } from '../editor/monaco.js';
import { linkifyEscapedText, bindFileLineLinks } from '../utils/linkifier.js';
import { renderExecutionInspectorDrawer } from './execution-inspector.js';
import { StreamFrameScheduler, splitStableMarkdownBlocks, isPinnedNearBottom } from '../utils/stream-scheduler.js';
import {
  runtimeState,
  activeExecutionMemory,
  estimateTokens,
  estimateCostCents,
  getEffectiveNumCtx,
  getLastPromptBreakdown,
  shortenPath,
} from './context-engine.js';

const _srHooks = {};
export function registerStreamHooks(hooks) {
  Object.assign(_srHooks, hooks);
}
function beginEditUserMessage(...a) { return _srHooks.beginEditUserMessage?.(...a); }
function regenerateFromAssistant(...a) { return _srHooks.regenerateFromAssistant?.(...a); }

// ==========================================================================
// Orbital X — 60fps Incremental Stream Renderer (stream-renderer.js)
//
// Zero-flicker RAF token batching, live <think> extraction into a timed
// accordion with zero tag leakage, and live streaming tool-argument previews.
// ==========================================================================

export class StreamRenderer {
  constructor({ thinkEl, thinkTimerEl, thinkBodyEl, textEl, toolPreviewEl, formatMarkdown, escapeHtml }) {
    this.thinkEl = thinkEl || null;
    this.thinkTimerEl = thinkTimerEl || null;
    this.thinkBodyEl = thinkBodyEl || null;
    this.textEl = textEl || null;
    this.toolPreviewEl = toolPreviewEl || null;
    this.formatMarkdown = formatMarkdown;
    this.escapeHtml = escapeHtml;

    this.rawBuffer = '';
    this.thoughtBuffer = '';
    this.visibleBuffer = '';
    this.isInThink = false;
    this.thinkStartAt = null;
    this.thinkTimerId = null;
    this._rafId = null;
    this._toolPreviews = new Map();
  }

  pushToken(delta) {
    if (!delta) return;
    this.rawBuffer += delta;
    this._extractThoughtAndText();
    this._scheduleFrame();
  }

  pushToolArgDelta(name, args) {
    if (!name || !this.toolPreviewEl) return;
    this._toolPreviews.set(name, args || {});
    this._renderToolPreviews();
  }

  clearToolPreviews() {
    this._toolPreviews.clear();
    if (this.toolPreviewEl) {
      this.toolPreviewEl.innerHTML = '';
      this.toolPreviewEl.style.display = 'none';
    }
  }

  _renderToolPreviews() {
    if (!this.toolPreviewEl) return;
    if (this._toolPreviews.size === 0) {
      this.toolPreviewEl.style.display = 'none';
      return;
    }
    this.toolPreviewEl.style.display = 'flex';
    const items = [];
    for (const [name, args] of this._toolPreviews.entries()) {
      const target = args?.path || args?.file_path || args?.command || args?.query || args?.name || '';
      const preview = target ? ` <code>${this.escapeHtml(String(target).slice(0, 72))}</code>` : '';
      items.push(
        `<div class="ox-stream-tool-pill"><span class="ox-pulse-dot"></span>Preparing <strong>${this.escapeHtml(name)}</strong>${preview}…</div>`
      );
    }
    this.toolPreviewEl.innerHTML = items.join('');
  }

  _extractThoughtAndText() {
    let s = this.rawBuffer;
    let thought = '';
    let visible = '';
    let inThink = false;

    while (s.length > 0) {
      if (!inThink) {
        const openIdx = s.indexOf('<think>');
        if (openIdx === -1) {
          // Guard against partial "<thin" tag at end of stream
          const partialIdx = s.lastIndexOf('<');
          if (partialIdx !== -1 && '<think>'.startsWith(s.slice(partialIdx))) {
            visible += s.slice(0, partialIdx);
            break;
          }
          visible += s;
          break;
        }
        visible += s.slice(0, openIdx);
        s = s.slice(openIdx + 7);
        inThink = true;
      } else {
        const closeIdx = s.indexOf('</think>');
        if (closeIdx === -1) {
          const partialIdx = s.lastIndexOf('<');
          if (partialIdx !== -1 && '</think>'.startsWith(s.slice(partialIdx))) {
            thought += s.slice(0, partialIdx);
            break;
          }
          thought += s;
          break;
        }
        thought += s.slice(0, closeIdx);
        s = s.slice(closeIdx + 8);
        inThink = false;
      }
    }

    this.thoughtBuffer = thought.trim();
    this.visibleBuffer = visible;

    if (inThink && !this.thinkStartAt) {
      this.thinkStartAt = Date.now();
      this._startThinkTimer();
    } else if (!inThink && this.thinkStartAt && this.thinkTimerId) {
      this.finalizeThinkTimer();
    }
    this.isInThink = inThink;
  }

  _startThinkTimer() {
    if (this.thinkTimerId) return;
    this.thinkTimerId = setInterval(() => {
      if (this.thinkTimerEl && this.thinkStartAt) {
        const sec = ((Date.now() - this.thinkStartAt) / 1000).toFixed(1);
        this.thinkTimerEl.textContent = `Thinking… ${sec}s`;
      }
    }, 100);
  }

  finalizeThinkTimer() {
    if (this.thinkTimerId) {
      clearInterval(this.thinkTimerId);
      this.thinkTimerId = null;
    }
    if (this.thinkTimerEl && this.thinkStartAt) {
      const sec = ((Date.now() - this.thinkStartAt) / 1000).toFixed(1);
      this.thinkTimerEl.textContent = `Thought for ${sec}s`;
    }
  }

  _scheduleFrame() {
    if (this._rafId) return;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = null;
      this.flush();
    });
  }

  flush() {
    if (this.thinkEl && this.thoughtBuffer) {
      this.thinkEl.style.display = 'block';
      if (this.thinkBodyEl) {
        this.thinkBodyEl.textContent = this.thoughtBuffer;
      }
    }
    if (this.textEl && this.visibleBuffer) {
      this.textEl.innerHTML = this.formatMarkdown(this.visibleBuffer, { streaming: true });
    }
  }

  destroy() {
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this.finalizeThinkTimer();
  }
}


export function displayOrbitalError(err, context = {}) {
  const errorObj = parseOrbitalError(err, context);
  const card = renderOrbitalErrorCard(errorObj);
  const timeline = document.getElementById('agent-timeline');
  if (timeline) {
    timeline.appendChild(card);
    card.scrollIntoView({ behavior: 'smooth' });
  }
  return card;
}


// Prompt history for composer navigation (ArrowUp / ArrowDown)
const promptHistory = [];
let promptHistoryIndex = -1;
let currentPromptDraft = '';

// Active clustered reconnaissance tool steps
let activeReconCluster = null;
export const RECON_TOOLS = new Set([
  'read_file', 'list_files', 'list_dir', 'get_file_tree',
  'search_files', 'search_code', 'query_code_graph', 'get_diagnostics'
]);


export const MODE_DESCRIPTIONS = {
  agent_pro: 'Agent Pro — autonomous: reads, writes, patches, safe build/test commands, and web research run without prompts. Destructive actions still require approval.',
  dev: 'Dev — balanced: inspection and research are automatic; file edits show a diff for approval; commands require approval.',
  user: 'User — safest: every tool call, including file reads, requires your explicit approval.',
};

export function getModeDisplayName(mode = state.agentMode) {
  if (mode === 'ask') return 'Ask Mode';
  if (mode === 'agent_pro') return 'Agent Pro Mode';
  if (mode === 'dev') return 'Dev Mode';
  return 'User Mode';
}

export function updateStatusBarAgentStatus(statusText = null) {
  const sbText = document.getElementById('sb-mode-text');
  if (sbText) {
    sbText.textContent = statusText || getModeDisplayName();
  }
  const sbItem = document.getElementById('status-mode');
  if (sbItem) {
    const dot = sbItem.querySelector('.mode-dot');
    if (dot) {
      if (state.ai?.interactionType === 'ask') {
        dot.style.backgroundColor = 'var(--accent-purple)';
      } else if (state.agentMode === 'agent_pro') {
        dot.style.backgroundColor = 'var(--accent-purple)';
      } else if (state.agentMode === 'user') {
        dot.style.backgroundColor = 'var(--accent-green)';
      } else {
        dot.style.backgroundColor = 'var(--accent-cyan)';
      }
    }
  }
}

export function updateTokenEstimate(text = '') {
  const tokenCounter = document.getElementById('composer-token-counter');
  if (!tokenCounter) return;
  const count = text ? text.length : 0;
  const estimatedTokens = Math.ceil(count / 4);
  tokenCounter.textContent = `~${estimatedTokens} tokens`;
}

export function getRelativeTimeString(timestamp) {
  if (!timestamp) return 'just now';
  const now = Date.now();
  const time = typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime();
  const diffSec = Math.max(0, Math.floor((now - time) / 1000));

  if (diffSec < 60) {
    return 'just now';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} min ago`;
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return diffHours === 1 ? '1 hr ago' : `${diffHours} hr ago`;
  }
  const diffDays = Math.floor(diffHours / 24);
  return diffDays === 1 ? '1 day ago' : `${diffDays} days ago`;
}

export function updateAllTimelineTimestamps() {
  const elements = document.querySelectorAll('.timeline-timestamp');
  elements.forEach((el) => {
    const ts = parseInt(el.dataset.timestamp, 10);
    if (!isNaN(ts)) {
      el.textContent = getRelativeTimeString(ts);
    }
  });
}

// ---------------------------------------------------------------------------
// H2: message identity + action helpers
// ---------------------------------------------------------------------------

// I8: session tool-usage tally (plan summary + HUD)
export let sessionToolTally = {};

let nextMessageId = 1;
export function newMessageId() {
  return `msg_${Date.now().toString(36)}_${nextMessageId++}`;
}

export function recordFeedback(messageId, rating) {
  try {
    const all = JSON.parse(localStorage.getItem('orbital_feedback') || '[]');
    all.push({ messageId, rating, timestamp: new Date().toISOString() });
    localStorage.setItem('orbital_feedback', JSON.stringify(all.slice(-500)));
    showToast(`Feedback recorded: ${rating}`, 'success', 1600);
  } catch (e) { /* quota */ }
}

export function readAloud(text) {
  if (!('speechSynthesis' in window)) {
    showToast('Speech synthesis is not available in this WebView', 'error', 2600);
    return;
  }
  if (speechSynthesis.speaking) {
    speechSynthesis.cancel();
    showToast('Stopped reading', 'info', 1500);
    return;
  }
  const clean = String(text)
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/[*_#`>|]/g, '')
    .slice(0, 4000);
  const utter = new SpeechSynthesisUtterance(clean);
  utter.rate = 1.02;
  utter.onend = () => {};
  speechSynthesis.speak(utter);
  showToast('Reading aloud… (click again to stop)', 'info', 2000);
}

/** Attaches the hover action bar to a timeline card. */
export function attachMessageActions(card, { role, messageId, getText, onEdit, onRegenerate }) {
  const bar = document.createElement('div');
  bar.className = 'msg-action-bar';
  const buttons = [];

  // Professional stroke-based SVG icons (Lucide design language)
  const ICON_SVG = {
    copy: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
    edit: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path><path d="m15 5 4 4"></path></svg>',
    regen: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 16h5v5"></path></svg>',
    up: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12"></path><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"></path></svg>',
    down: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"></path><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"></path></svg>',
    speak: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5"></path><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>',
  };

  buttons.push(`<button class="msg-action" data-act="copy" title="Copy message" aria-label="Copy message">${ICON_SVG.copy}</button>`);
  if (role === 'user' && onEdit) buttons.push(`<button class="msg-action" data-act="edit" title="Edit and re-run" aria-label="Edit message">${ICON_SVG.edit}</button>`);
  if (role === 'assistant' && onRegenerate) buttons.push(`<button class="msg-action" data-act="regen" title="Regenerate response" aria-label="Regenerate response">${ICON_SVG.regen}</button>`);
  if (role === 'assistant') {
    buttons.push(`<button class="msg-action" data-act="up" title="Good response" aria-label="Good response">${ICON_SVG.up}</button>`);
    buttons.push(`<button class="msg-action" data-act="down" title="Bad response" aria-label="Bad response">${ICON_SVG.down}</button>`);
  }
  buttons.push(`<button class="msg-action" data-act="speak" title="Read aloud" aria-label="Read aloud">${ICON_SVG.speak}</button>`);

  bar.innerHTML = buttons.join('');
  
  // Highlight existing rating if already rated
  try {
    const fbData = getFeedbackData();
    const priorRating = fbData.ratings[messageId];
    if (priorRating === 'up') {
      const upBtn = bar.querySelector('.msg-action[data-act="up"]');
      if (upBtn) {
        upBtn.classList.add('liked');
        upBtn.style.color = '#22c55e';
        upBtn.style.filter = 'drop-shadow(0 0 6px rgba(34, 197, 94, 0.6))';
      }
    } else if (priorRating === 'down') {
      const downBtn = bar.querySelector('.msg-action[data-act="down"]');
      if (downBtn) {
        downBtn.classList.add('disliked');
        downBtn.style.color = '#ef4444';
        downBtn.style.filter = 'drop-shadow(0 0 6px rgba(239, 68, 68, 0.6))';
      }
    }
  } catch (_) {}

  card.appendChild(bar);

  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('.msg-action');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'copy') {
      navigator.clipboard.writeText(getText());
      showToast('Copied message', 'success', 1400);
    } else if (act === 'edit') {
      onEdit();
    } else if (act === 'regen') {
      onRegenerate();
    } else if (act === 'up') {
      handleLikeResponse(messageId, card);
    } else if (act === 'down') {
      handleDislikeResponse(messageId, card, getText());
    } else if (act === 'speak') {
      readAloud(getText());
    }
  });
}

  /** I2+: renders all <think>...</think> blocks cleanly with zero tag leakage. */
export function extractThinking(text) {
  const src = String(text || '');
  const parts = [];
  const cleaned = src.replace(/<think>([\s\S]*?)(<\/think>|$)/g, (_, inner) => {
    const trimmed = String(inner || '').trim();
    if (trimmed) parts.push(trimmed);
    return '';
  }).trim();
  if (parts.length === 0) return { thinking: null, display: src };
  return { thinking: parts.join('\n\n---\n\n'), display: cleaned };
}

export function renderThinkingSection(card, thinking) {
  if (!thinking) return;
  if (card.querySelector('.think-section.stream-think-accordion[data-populated="true"], .think-section.ox-static-think')) {
    return;
  }
  const wrap = document.createElement('details');
  wrap.className = 'think-section ox-think-drawer ox-static-think';
  wrap.style.cssText = 'margin: 4px 0 6px 0; border: 1px solid var(--border-subtle); border-radius: 6px; background: rgba(0,0,0,0.22); overflow: hidden;';
  const summary = document.createElement('summary');
  summary.className = 'think-summary ox-think-summary';
  summary.innerHTML = `<span class="think-title" style="display:flex;align-items:center;gap:6px;"><span>🧠 Thinking process… (${thinking.length.toLocaleString()} chars — click to expand)</span></span><span class="ox-think-chevron">▾</span>`;
  const body = document.createElement('div');
  body.className = 'think-body ox-think-body';
  body.textContent = thinking;
  wrap.append(summary, body);
  card.insertBefore(wrap, card.querySelector('.timeline-card-body') || null);
}

// Edit a user message: replaces content, truncates everything after, re-sends

let lastRenderedPromptTokens = 0;
let lastRenderedNumCtx = 32768;
let lastRenderedTps = null;
let ramPopoverReqSeq = 0;

export function formatRamUsageHuman(usedBytes) {
  const bytes = Math.max(0, Number(usedBytes) || 0);
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let lastRenderedPromptEvalMs = null;

export function updateContextMeter(promptTokens, numCtx, tokensPerSecond, metrics = null) {
  if (typeof promptTokens === 'number' && Number.isFinite(promptTokens)) {
    lastRenderedPromptTokens = Math.max(0, promptTokens);
  }
  if (typeof numCtx === 'number' && Number.isFinite(numCtx) && numCtx > 0) {
    lastRenderedNumCtx = numCtx;
  } else {
    lastRenderedNumCtx = getEffectiveNumCtx();
  }
  const effectiveTps = (metrics?.evalTokPerSec !== undefined && metrics?.evalTokPerSec !== null)
    ? metrics.evalTokPerSec
    : tokensPerSecond;
  if (effectiveTps !== undefined && effectiveTps !== null) {
    lastRenderedTps = effectiveTps;
  }
  if (metrics && typeof metrics.promptEvalMs === 'number' && Number.isFinite(metrics.promptEvalMs)) {
    lastRenderedPromptEvalMs = Math.max(0, Math.round(metrics.promptEvalMs));
  }

  const el = document.getElementById('sb-ctx-meter');
  const used = lastRenderedPromptTokens;
  const effectiveCtx = lastRenderedNumCtx || getEffectiveNumCtx() || 16384;
  const pct = effectiveCtx ? Math.min(100, Math.round((used / effectiveCtx) * 100)) : 0;
  const tpsVal = lastRenderedTps ? Number(lastRenderedTps).toFixed(1).replace(/\.0$/, '') : '';
  const tps = tpsVal ? ` · ${tpsVal} tok/s` : '';
  const prefill = lastRenderedPromptEvalMs !== null ? ` (prefill ${lastRenderedPromptEvalMs}ms)` : '';

  const ringColor = pct >= 90
    ? 'var(--accent-red, #ef4444)'
    : (pct >= 75 ? 'var(--accent-orange, #f59e0b)' : 'var(--accent-cyan, #4F7CFF)');

  if (el) {
    el.textContent = `${used.toLocaleString()}/${effectiveCtx.toLocaleString()} ctx${tps}${prefill}`;
    el.style.color = pct >= 90 ? 'var(--accent-red)' : (pct >= 75 ? 'var(--accent-orange)' : '');
    el.title = `Context window usage: ${pct}% (${used.toLocaleString()} / ${effectiveCtx.toLocaleString()} tokens)${tps}${prefill}`;
  }

  // Tiny circular context ring next to the Send button
  const ring = document.getElementById('composer-context-ring-arc');
  const pctLabel = document.getElementById('composer-context-pct');
  if (ring && pctLabel) {
    const circ = 2 * Math.PI * 6.5;          // r=6.5 → circumference ≈ 40.84
    const offset = circ - (pct / 100) * circ;
    ring.style.strokeDashoffset = offset;
    ring.style.stroke = ringColor;
    pctLabel.textContent = pct + '%';
  }

  // Floating Dual VRAM + RAM Context Popover details
  const popPct = document.getElementById('context-popover-pct');
  const popVramPct = document.getElementById('context-popover-vram-pct');
  const popFill = document.getElementById('context-popover-fill');
  const popStats = document.getElementById('context-popover-stats');
  if (popPct) {
    popPct.textContent = pct + '%';
    popPct.style.color = ringColor;
  }
  if (popVramPct) {
    popVramPct.textContent = pct + '%';
    popVramPct.style.color = ringColor;
  }
  if (popFill) {
    popFill.style.width = Math.min(100, Math.max(0, pct)) + '%';
    popFill.style.background = ringColor;
  }
  if (popStats) {
    popStats.textContent = `${used.toLocaleString()} / ${effectiveCtx.toLocaleString()} tokens • ${pct}%`;
  }

  // Async refresh of Bar 2 (RAM Spillover Pool), combined split, and breakdown
  const reqId = ++ramPopoverReqSeq;
  invoke('get_ram_context_stats').then((stats) => {
    if (reqId !== ramPopoverReqSeq || !stats) return;
    const enabled = Boolean(stats.enabled);
    const usedBytes = Number(stats.usedBytes || 0);
    const usedMb = Number(stats.usedMb || 0);
    const budgetMb = Number(stats.budgetMb || (Number(stats.allocGb || 1) * 1024));
    const ramPct = enabled && budgetMb > 0 ? Math.min(100, Math.round((usedMb / budgetMb) * 1000) / 10) : 0;
    const ramTokens = enabled ? Math.round(usedBytes / 3.6) : 0;
    const chunks = Number(stats.chunkCount || 0);
    const hits = Number(stats.recallHits || 0);
    const savedVramTok = Number(stats.tokensSavedFromVram || 0);
    const humanRam = formatRamUsageHuman(usedBytes);

    const ramPctEl = document.getElementById('context-popover-ram-pct');
    const ramFillEl = document.getElementById('context-popover-ram-fill');
    const ramStatsEl = document.getElementById('context-popover-ram-stats');
    if (ramPctEl) ramPctEl.textContent = enabled ? `${ramPct.toFixed(1)}%` : 'OFF';
    if (ramFillEl) {
      ramFillEl.style.width = enabled ? `${Math.min(100, Math.max(usedBytes > 0 ? 2 : 0, ramPct))}%` : '0%';
      ramFillEl.style.background = ramPct >= 90 ? '#ef4444' : '#818cf8';
    }
    if (ramStatsEl) {
      ramStatsEl.textContent = enabled
        ? `${humanRam} / ${budgetMb.toLocaleString()} MB • ~${ramTokens.toLocaleString()} tok (${chunks} chunks, ${hits} hits · ${savedVramTok.toLocaleString()} saved)`
        : 'Disabled — Enable in Settings → Developer';
    }

    const combinedEl = document.getElementById('context-popover-combined');
    if (combinedEl) {
      const remaining = Math.max(0, effectiveCtx - used);
      combinedEl.textContent = enabled
        ? `Used: ${(used + ramTokens).toLocaleString()} tok (VRAM + RAM) · Window Free: ${remaining.toLocaleString()} tok`
        : `Active Window: ${effectiveCtx.toLocaleString()} tok · Remaining: ${remaining.toLocaleString()} tok`;
    }

    const totalManaged = Math.max(1, used + ramTokens);
    const activeShare = Math.round((used / totalManaged) * 100);
    const ramShare = enabled && ramTokens > 0 ? Math.max(0, 100 - activeShare) : 0;
    const shareEl = document.getElementById('context-popover-share');
    if (shareEl) {
      shareEl.textContent = `Active Window: ${used === 0 && ramTokens > 0 ? 0 : activeShare}% · RAM Pool: ${ramShare}% · Hits: ${hits} · Saved: ${savedVramTok.toLocaleString()}`;
    }

    const breakdownEl = document.getElementById('context-popover-breakdown');
    if (breakdownEl) {
      const bd = getLastPromptBreakdown() || {};
      const sysTok = Number(bd.coreSystemTokens || 0);
      const schemaTok = Number(bd.toolSchemasTokens || 0);
      const skillTok = Number(bd.activeSkillsTokens || 0);
      const mcpTok = Number(bd.mcpSchemasTokens || 0);
      const memTok = Number(bd.projectMemoryTokens || 0);
      const histTok = Math.max(0, used - (sysTok + schemaTok + skillTok + mcpTok + memTok));
      breakdownEl.innerHTML = [
        `<span>System: <b>${sysTok.toLocaleString()}</b></span>`,
        `<span>Schemas: <b>${schemaTok.toLocaleString()}</b></span>`,
        `<span>Skills: <b>${skillTok.toLocaleString()}</b></span>`,
        `<span>MCP: <b>${mcpTok.toLocaleString()}</b></span>`,
        `<span>Memory: <b>${memTok.toLocaleString()}</b></span>`,
        `<span>History: <b>${histTok.toLocaleString()}</b></span>`,
        `<span>RAM Paged: <b>${ramTokens.toLocaleString()}</b></span>`,
        `<span>VRAM Saved: <b>${savedVramTok.toLocaleString()}</b></span>`,
      ].join('');
    }
  }).catch(() => {});
}


export function appendSessionSummaryCard(stats, steps, calibration = null) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;
  const total = stats.promptTokens + stats.completionTokens;
  const elapsed = Math.max(1, Math.round((Date.now() - stats.startedAt) / 1000));
  const cost = estimateCostCents(state.ai.provider, state.ai.model, stats.promptTokens, stats.completionTokens);
  const topTools = Object.entries(stats.toolCounts).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([n, c]) => `${n}×${c}`).join(', ');
  const evidenceBadge = calibration ? renderEvidenceBadge(calibration) : '';

  const card = document.createElement('div');
  card.className = 'session-summary-card';
  card.style.cssText = 'margin: 8px 0; padding: 8px 12px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bg-surface); font-size: 11px; color: var(--text-secondary); display: flex; flex-wrap: wrap; gap: 10px; align-items: center;';
  card.innerHTML = `
    <div style="display: flex; align-items: center; gap: 6px;">
      <strong style="color: var(--text-primary);">Session</strong>
      ${evidenceBadge}
    </div>
    <span>${stats.turns} turns · ${steps} steps</span>
    <span>${total.toLocaleString()} tokens (${stats.promptTokens.toLocaleString()} in / ${stats.completionTokens.toLocaleString()} out)</span>
    ${stats.lastTps ? `<span>${stats.lastTps} tok/s</span>` : ''}
    <span>${elapsed}s</span>
    ${cost !== null ? `<span title="rough estimate from public list pricing">cost ~$${(cost / 100).toFixed(4)}</span>` : ''}
    ${topTools ? `<span style="color: var(--text-muted);">tools: ${escapeHtml(topTools)}</span>` : ''}
  `;
  timeline.appendChild(card);
  card.scrollIntoView({ block: 'end' });
}

// ---------------------------------------------------------------------------
// Post-task Changed Files Summary Card (Categorized & Clickable into Monaco)
// ---------------------------------------------------------------------------

export async function appendAgentChangedFilesSummaryCard(taskStatus = 'completed') {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;

  try {
    const { getChangedFilesSummary } = await import('../services/changed-files.js');
    const summary = getChangedFilesSummary();
    if (summary.total === 0) return;

    const card = document.createElement('div');
    card.className = 'agent-changed-files-summary-card';
    card.style.cssText = 'margin: 10px 0; padding: 12px 14px; border: 1px solid var(--border-color); border-radius: 8px; background: var(--bg-surface); font-size: 12px;';

    const statusBadge = taskStatus === 'completed'
      ? '<span style="background: rgba(34, 197, 94, 0.15); color: #22c55e; padding: 2px 7px; border-radius: 4px; font-weight: 600; font-size: 11px;">✓ Task Completed</span>'
      : taskStatus === 'cancelled'
      ? '<span style="background: rgba(245, 158, 11, 0.15); color: #f59e0b; padding: 2px 7px; border-radius: 4px; font-weight: 600; font-size: 11px;">⚠ Task Cancelled</span>'
      : '<span style="background: rgba(239, 68, 68, 0.15); color: #ef4444; padding: 2px 7px; border-radius: 4px; font-weight: 600; font-size: 11px;">✗ Task Partial / Stopped</span>';

    const renderSection = (title, files, badgeColor, prefix) => {
      if (!files || files.length === 0) return '';
      const items = files.map(f => {
        const subtitle = f.oldPath ? `(renamed from ${escapeHtml(f.oldPath)})` : '';
        return `
          <div class="agent-changed-file-row" data-path="${escapeHtml(f.fullPath)}" data-action="${f.action}" style="display: flex; align-items: center; justify-content: space-between; padding: 5px 8px; margin: 3px 0; border-radius: 4px; background: var(--bg-activity); cursor: pointer; transition: background 0.12s ease;">
            <div style="display: flex; align-items: center; gap: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              <span style="font-weight: 700; color: ${badgeColor}; font-family: var(--font-mono); font-size: 11px;">${prefix}</span>
              <span style="color: var(--text-primary); font-family: var(--font-mono); font-size: 11.5px;">${escapeHtml(f.relativePath)}</span>
              ${subtitle ? `<span style="color: var(--text-muted); font-size: 10px;">${subtitle}</span>` : ''}
            </div>
            <span style="color: var(--text-muted); font-size: 10px; flex-shrink: 0;">Open in Editor →</span>
          </div>
        `;
      }).join('');

      return `
        <div style="margin-top: 8px;">
          <div style="font-weight: 600; font-size: 11px; color: ${badgeColor}; margin-bottom: 3px;">
            ${title} (${files.length})
          </div>
          ${items}
        </div>
      `;
    };

    let sectionsHtml = '';
    sectionsHtml += renderSection('Created Files', summary.created, '#38bdf8', '+');
    sectionsHtml += renderSection('Modified Files', summary.modified, '#22c55e', '~');
    sectionsHtml += renderSection('Renamed Files', summary.renamed, '#f59e0b', '→');
    sectionsHtml += renderSection('Deleted Files', summary.deleted, '#ef4444', '-');

    card.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border-subtle); padding-bottom: 8px; margin-bottom: 6px;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 14px;">📁</span>
          <strong style="color: var(--text-primary);">Files Changed by Agent (${summary.total})</strong>
        </div>
        ${statusBadge}
      </div>
      ${sectionsHtml}
    `;

    card.querySelectorAll('.agent-changed-file-row').forEach(row => {
      row.addEventListener('mouseenter', () => { row.style.background = 'var(--bg-hover)'; });
      row.addEventListener('mouseleave', () => { row.style.background = 'var(--bg-activity)'; });
      row.addEventListener('click', async () => {
        const targetPath = row.dataset.path;
        const action = row.dataset.action;
        if (action === 'deleted') {
          const { showToast } = await import('../services/notifications.js');
          showToast(`File ${targetPath} was deleted.`, 'info');
          return;
        }
        try {
          const fileData = await invoke('read_file', { path: targetPath });
          const monacoModule = await import('../editor/monaco.js');
          monacoModule.openFileInTab(fileData);
          monacoModule.getActiveEditor()?.focus();
        } catch (err) {
          console.warn('Failed to open file from summary card:', err);
        }
      });
    });

    timeline.appendChild(card);
    card.scrollIntoView({ block: 'end' });
  } catch (err) {
    console.warn('Failed to render changed files summary card:', err);
  }
}

// ---------------------------------------------------------------------------
// FIX 10: side-by-side diff renderer (VS Code Copilot style)
// ---------------------------------------------------------------------------

export function renderSideBySideDiff(unifiedDiff, filePath) {
  const lines = unifiedDiff.split('\n');
  const left = [];  // old lines
  const right = []; // new lines
  let oldLn = 0, newLn = 0;

  for (const line of lines) {
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) {
      // Parse hunk headers for line numbers
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) { oldLn = parseInt(m[1], 10) - 1; newLn = parseInt(m[2], 10) - 1; }
      continue;
    }
    if (line.startsWith('+')) {
      newLn++;
      right.push({ ln: newLn, text: line.slice(1), type: 'add' });
    } else if (line.startsWith('-')) {
      oldLn++;
      left.push({ ln: oldLn, text: line.slice(1), type: 'del' });
    } else {
      oldLn++; newLn++;
      left.push({ ln: oldLn, text: line.slice(1), type: 'ctx' });
      right.push({ ln: newLn, text: line.slice(1), type: 'ctx' });
    }
  }

  // Pair them up for side-by-side display (align adds/dels)
  const rows = [];
  let li = 0, ri = 0;
  while (li < left.length || ri < right.length) {
    const l = left[li];
    const r = right[ri];
    if (l && r && l.type === 'ctx' && r.type === 'ctx') {
      rows.push({ left: l, right: r }); li++; ri++;
    } else if (l && l.type === 'del' && r && r.type === 'add') {
      rows.push({ left: l, right: r }); li++; ri++;
    } else if (l && l.type === 'del' && (!r || r.type === 'ctx')) {
      rows.push({ left: l, right: null }); li++;
    } else if (r && r.type === 'add' && (!l || l.type === 'ctx')) {
      rows.push({ left: null, right: r }); ri++;
    } else if (l && r) {
      rows.push({ left: l, right: r }); li++; ri++;
    } else if (l) { rows.push({ left: l, right: null }); li++; }
    else if (r) { rows.push({ left: null, right: r }); ri++; }
  }

  const totalChanges = rows.filter(x => x.left?.type === 'del' || x.right?.type === 'add').length;
  const MAX_VISIBLE = 15;
  const visible = rows.slice(0, MAX_VISIBLE);

  const cellStyle = (type) => {
    if (type === 'add') return 'background: var(--diff-add-bg); color: var(--accent-green);';
    if (type === 'del') return 'background: var(--diff-del-bg); color: var(--accent-red);';
    return 'color: var(--text-muted);';
  };

  const rowHtml = visible.map(({ left: l, right: r }) => `
    <div style="display: grid; grid-template-columns: 28px 1fr 28px 1fr; gap: 0; font-family: var(--font-mono); font-size: 9.5px; line-height: 1.55;">
      <span style="color: var(--text-muted); text-align: right; padding: 0 4px; opacity: 0.5; user-select: none;">${l?.ln || ''}</span>
      <span style="padding: 0 6px; white-space: pre-wrap; word-break: break-all; ${l ? cellStyle(l.type) : ''}">${l ? escapeHtml(l.text) || '&nbsp;' : ''}</span>
      <span style="color: var(--text-muted); text-align: right; padding: 0 4px; opacity: 0.5; user-select: none;">${r?.ln || ''}</span>
      <span style="padding: 0 6px; white-space: pre-wrap; word-break: break-all; ${r ? cellStyle(r.type) : ''}">${r ? escapeHtml(r.text) || '&nbsp;' : ''}</span>
    </div>
  `).join('');

  const hasMore = rows.length > MAX_VISIBLE;

  return `
    <div style="border: 1px solid var(--border-subtle); border-radius: 5px; overflow: hidden; margin-top: 4px;">
      <div style="display: flex; justify-content: space-between; align-items: center; padding: 3px 8px; background: var(--bg-surface); font-size: 9px; color: var(--text-muted); border-bottom: 1px solid var(--border-subtle);">
        <span style="font-family: var(--font-mono);">${escapeHtml((filePath || '').split('/').pop())} — ${totalChanges} line${totalChanges === 1 ? '' : 's'} changed</span>
        <span style="font-size: 8.5px;">−${rows.filter(x => x.left?.type === 'del').length} +${rows.filter(x => x.right?.type === 'add').length}</span>
      </div>
      <div style="background: rgba(0,0,0,0.15);">${rowHtml}</div>
      ${hasMore ? `<div class="ox-diff-show-all" style="padding: 3px 8px; text-align: center; font-size: 9px; color: var(--accent-cyan); cursor: pointer; border-top: 1px solid var(--border-subtle);" data-full="${escapeHtml(rows.map(({left: l, right: r}) => `<div style="display: grid; grid-template-columns: 28px 1fr 28px 1fr; gap: 0; font-family: var(--font-mono); font-size: 9.5px; line-height: 1.55;"><span style="color: var(--text-muted); text-align: right; padding: 0 4px; opacity: 0.5;">${l?.ln || ''}</span><span style="padding: 0 6px; white-space: pre-wrap; ${l ? cellStyle(l.type) : ''}">${l ? escapeHtml(l.text) || '&nbsp;' : ''}</span><span style="color: var(--text-muted); text-align: right; padding: 0 4px; opacity: 0.5;">${r?.ln || ''}</span><span style="padding: 0 6px; white-space: pre-wrap; ${r ? cellStyle(r.type) : ''}">${r ? escapeHtml(r.text) || '&nbsp;' : ''}</span></div>`).join(''))}">Show all ${rows.length} lines</div>` : ''}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// I5: smart routing (keyword-classified specialist models)
// ---------------------------------------------------------------------------


export function appendDebugCard(messages, resp, tokensBefore, numCtx) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;
  const details = document.createElement('details');
  details.className = 'debug-card';
  details.style.cssText = 'margin: 4px 0; border: 1px dashed var(--border-color); border-radius: 6px; background: rgba(0,0,0,0.25);';
  const msgPreview = messages.map(m => ({ role: m.role, content: (m.content || '').slice(0, 400) + ((m.content || '').length > 400 ? '…' : ''), has_tools: !!m.tool_calls }));
  details.innerHTML = `
    <summary style="padding: 4px 10px; font-size: 10px; color: var(--accent-purple); cursor: pointer;">🐞 Debug — ctx ${tokensBefore} tok (cap ${numCtx}), ${resp.tool_calls?.length || 0} tool calls</summary>
    <div style="padding: 6px 10px; font-size: 10px; font-family: var(--font-mono); color: var(--text-secondary); display: flex; flex-direction: column; gap: 8px;">
      <div><strong style="color: var(--text-muted);">Messages sent (${messages.length}):</strong>
        <pre style="max-height: 180px; overflow: auto; white-space: pre-wrap;">${escapeHtml(JSON.stringify(msgPreview, null, 2))}</pre>
      </div>
      <div><strong style="color: var(--text-muted);">Raw response:</strong>
        <pre style="max-height: 180px; overflow: auto; white-space: pre-wrap;">${escapeHtml((resp.content || '').slice(0, 2000))}</pre>
      </div>
      <div><strong style="color: var(--text-muted);">Parsed tool calls:</strong>
        <pre style="max-height: 140px; overflow: auto; white-space: pre-wrap;">${escapeHtml(JSON.stringify(resp.tool_calls || [], null, 2))}</pre>
      </div>
      <div>usage: ${escapeHtml(JSON.stringify(resp.usage || {}))} · metrics: ${escapeHtml(JSON.stringify(resp.metrics || null))}</div>
    </div>
  `;
  timeline.appendChild(details);
}

// ---------------------------------------------------------------------------
// I1: rich tool result cards
// ---------------------------------------------------------------------------


export function showWelcomeHero() {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;
  timeline.innerHTML = `
    <div class="chat-welcome-hero" id="chat-welcome-hero">
      <div class="chat-hero-header">
        <div class="chat-hero-icon-wrap">
          <img src="/logo.png" alt="Orbital X" class="chat-hero-logo" />
          <span class="chat-hero-sparkle">✦</span>
        </div>
        <div class="chat-hero-title">Orbital X AI Assistant</div>
        <div class="chat-hero-caption">Autonomous software engineer, architect &amp; codebase companion.</div>
      </div>

      <!-- Quick Action Starters Grid -->
      <div class="chat-starters-grid">
        <div class="chat-starter-card" data-prompt="Explain the architecture, entrypoints, and state flows of this workspace.">
          <div class="starter-icon" style="color: var(--accent-cyan);"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polygon points="12 8 8 12 12 16 16 12 12 8"></polygon></svg></div>
          <div class="starter-content">
            <div class="starter-title">Explore Architecture</div>
            <div class="starter-desc">Analyze project entrypoints and components</div>
          </div>
        </div>

        <div class="chat-starter-card" data-prompt="/plan Build a new feature for this workspace: ">
          <div class="starter-icon" style="color: var(--accent-purple);"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg></div>
          <div class="starter-content">
            <div class="starter-title">Implementation Plan</div>
            <div class="starter-desc">Design step-by-step engineering plan</div>
          </div>
        </div>

        <div class="chat-starter-card" data-prompt="Run project tests, verify the workspace build, and report any diagnostics.">
          <div class="starter-icon" style="color: var(--accent-green);"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg></div>
          <div class="starter-content">
            <div class="starter-title">Verify &amp; Test</div>
            <div class="starter-desc">Check compilation and test coverage</div>
          </div>
        </div>

        <div class="chat-starter-card" data-prompt="Review recent code diffs and suggest refactoring improvements for performance and clarity.">
          <div class="starter-icon" style="color: var(--accent-orange);"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg></div>
          <div class="starter-content">
            <div class="starter-title">Smart Refactor</div>
            <div class="starter-desc">Optimize code quality &amp; performance</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

let _timelineScrollLock = { el: null, isUserScrolledUp: false };

export function bindTimelineAutoScrollLock(timelineEl) {
  if (!timelineEl) return _timelineScrollLock;
  if (_timelineScrollLock.el === timelineEl) return _timelineScrollLock;
  _timelineScrollLock = { el: timelineEl, isUserScrolledUp: false };
  timelineEl.addEventListener(
    'scroll',
    () => {
      _timelineScrollLock.isUserScrolledUp = !isPinnedNearBottom(timelineEl, 80);
    },
    { passive: true }
  );
  return _timelineScrollLock;
}

export function resetTimelineAutoScrollLock() {
  _timelineScrollLock.isUserScrolledUp = false;
}

export function renderFullTimeline(messages = []) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;
  bindTimelineAutoScrollLock(timeline);
  timeline.innerHTML = '';

  if (!messages || messages.length === 0) {
    showWelcomeHero();
    return;
  }

  // Index tool results by tool_call_id so legacy sessions without timelineItems/timelineEvents still rehydrate nicely
  const legacyToolOutputs = new Map();
  const midsWithRichEvents = new Set();
  for (const m of messages) {
    if (m.role === 'tool' && m.tool_call_id) {
      legacyToolOutputs.set(m.tool_call_id, typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''));
    }
    const items = m.timelineItems || m.timelineEvents;
    if (m.role === 'assistant' && m.mid && (Array.isArray(items) || m.taskPlan || Array.isArray(m.fileChanges))) {
      midsWithRichEvents.add(m.mid);
    }
  }

  // Build renderable entries and group into logical user/assistant turns
  const turns = [];
  let currentTurn = null;
  for (const msg of messages) {
    if (msg.role === 'user') {
      currentTurn = { userMsg: msg, assistantEntries: [], filesEdited: new Set() };
      turns.push(currentTurn);
      continue;
    }
    if (msg.role !== 'assistant') continue;

    const storedItems = msg.timelineItems || msg.timelineEvents;
    const hasRich = Boolean((storedItems && storedItems.length) || msg.taskPlan || msg.executionGraph || (msg.fileChanges && msg.fileChanges.length));
    if (!msg.content && !hasRich && msg.mid && midsWithRichEvents.has(msg.mid)) {
      continue;
    }

    const legacyEvents = (!storedItems && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)
      ? msg.tool_calls.map(tc => ({
          type: 'tool',
          id: tc.id || '',
          name: tc.name || 'tool',
          summaryHeader: `${tc.name || 'tool'}${tc.arguments?.path ? ` · ${tc.arguments.path}` : ''}`,
          target: tc.arguments?.path || tc.arguments?.command || tc.arguments?.name || '',
          argsSummary: JSON.stringify(tc.arguments || {}).slice(0, 600),
          status: 'success',
          durationMs: null,
          outputSummary: (legacyToolOutputs.get(tc.id) || '').slice(0, 2560),
        }))
      : [];

    const events = Array.isArray(storedItems) ? storedItems : legacyEvents;
    if (!msg.content && events.length === 0 && !msg.taskPlan && !msg.executionGraph && (!msg.fileChanges || msg.fileChanges.length === 0)) {
      continue;
    }

    if (!currentTurn) {
      currentTurn = { userMsg: null, assistantEntries: [], filesEdited: new Set() };
      turns.push(currentTurn);
    }
    currentTurn.assistantEntries.push({ msg, events });
    if (Array.isArray(msg.fileChanges)) {
      for (const fc of msg.fileChanges) {
        if (fc?.path) currentTurn.filesEdited.add(fc.path);
      }
    }
    for (const ev of events) {
      if (ev?.target && /write|patch|edit_symbol_body|delete/i.test(ev.name || '')) {
        currentTurn.filesEdited.add(ev.target);
      }
    }
  }

  const renderTurnInto = (turn, hostContainer, { skipScroll = false } = {}) => {
    if (turn.userMsg) {
      appendTimelineCard('user', turn.userMsg.content, turn.userMsg.timestamp, {
        messageId: turn.userMsg.mid,
        images: turn.userMsg.images,
        targetContainer: hostContainer,
        skipScroll,
      });
    }
    for (const entry of turn.assistantEntries) {
      const { msg, events } = entry;
      appendTimelineCard('assistant', msg.content || '', msg.timestamp, {
        messageId: msg.mid,
        calibration: msg.calibration,
        targetContainer: hostContainer,
        skipScroll,
      });
      const card = hostContainer.lastElementChild;
      if (card) {
        renderRehydratedTurnArtifacts(card, {
          events,
          taskPlan: msg.taskPlan,
          fileChanges: msg.fileChanges,
          executionGraph: msg.executionGraph,
        });
      }
    }
  };

  // For long sessions (> 25 turns), keep latest 15 expanded and lazily fold older turns
  const FOLD_THRESHOLD = 25;
  const KEEP_RECENT = 15;
  const splitIdx = turns.length > FOLD_THRESHOLD ? (turns.length - KEEP_RECENT) : 0;

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (i < splitIdx) {
      const turnNumber = i + 1;
      const rawPrompt = String(turn.userMsg?.content || turn.assistantEntries[0]?.msg?.content || 'Conversation turn').replace(/\s+/g, ' ').trim();
      const summaryText = rawPrompt.length > 72 ? `${rawPrompt.slice(0, 72)}…` : rawPrompt;
      const fileCount = turn.filesEdited.size;
      const fileMeta = fileCount > 0 ? `${fileCount} file${fileCount === 1 ? '' : 's'} edited` : 'discussion';

      const details = document.createElement('details');
      details.className = 'ox-collapsed-turn';
      details.innerHTML = `
        <summary class="ox-collapsed-turn-summary">
          <span class="ox-collapsed-turn-num">Turn #${turnNumber}</span>
          <span class="ox-collapsed-turn-title">${escapeHtml(summaryText)}</span>
          <span class="ox-collapsed-turn-meta">${escapeHtml(fileMeta)} ▸</span>
        </summary>
        <div class="ox-collapsed-turn-body"></div>
      `;
      const bodyHost = details.querySelector('.ox-collapsed-turn-body');
      details.addEventListener('toggle', () => {
        if (details.open && details.dataset.hydrated !== 'true' && bodyHost) {
          details.dataset.hydrated = 'true';
          renderTurnInto(turn, bodyHost, { skipScroll: true });
        }
      });
      timeline.appendChild(details);
    } else {
      renderTurnInto(turn, timeline, { skipScroll: i < turns.length - 1 });
    }
  }
}

function renderRehydratedTurnArtifacts(card, { events = [], taskPlan = null, fileChanges = [], executionGraph = null } = {}) {
  if (!card) return;
  const anchor = card.querySelector('.timeline-body') || card.querySelector('.message-body') || card.querySelector('.msg-action-bar');
  if (executionGraph) {
    renderExecutionInspectorDrawer(card, executionGraph, null);
  }

  if (taskPlan && Array.isArray(taskPlan.tasks) && taskPlan.tasks.length > 0) {
    upsertTaskPlanCard({
      title: taskPlan.title,
      tasks: taskPlan.tasks,
      turnCard: card,
    });
  }

  if (Array.isArray(events) && events.length > 0) {
    const container = document.createElement('div');
    container.className = 'ox-rehydrated-events';
    for (const ev of events) {
      if (ev.type === 'subagent_cluster') {
        const clusterEl = renderRehydratedSubagentCluster(ev);
        if (clusterEl) container.appendChild(clusterEl);
        continue;
      }
      if (ev.type === 'error') {
        const errCard = document.createElement('div');
        errCard.className = 'ox-rehydrated-error-card';
        errCard.innerHTML = `<div class="ox-err-title">⚠ ${escapeHtml(ev.title || 'Execution Alert')}</div><div class="ox-err-msg">${escapeHtml(ev.message || '')}</div>`;
        container.appendChild(errCard);
        continue;
      }

      const pill = document.createElement('div');
      pill.className = `ox-rehydrated-tool-pill is-${escapeHtml(ev.status || 'success')}`;
      const statusIcon = ev.status === 'error' ? '✗' : (ev.status === 'blocked' ? '⊘' : '✓');
      const durText = ev.durationMs ? (ev.durationMs < 1000 ? `${ev.durationMs}ms` : `${(ev.durationMs / 1000).toFixed(1)}s`) : '';
      const hdrTitle = ev.summaryHeader || ev.name || 'tool';
      const targetHtml = (!ev.summaryHeader && ev.target) ? `<span class="ox-tool-pill-target">${escapeHtml(ev.target)}</span>` : '';
      const lspHtml = ev.lspCheck
        ? `<span class="ox-lsp-check-badge ${ev.lspCheck === '0 errors' ? 'is-clean' : 'has-errors'}">LSP: ${escapeHtml(ev.lspCheck)}</span>`
        : '';
      const exitHtml = (ev.exitCode !== null && ev.exitCode !== undefined && !String(hdrTitle).includes('exit '))
        ? `<span class="ox-tool-pill-meta">exit ${escapeHtml(String(ev.exitCode))}</span>`
        : '';
      const durHtml = (durText && !String(hdrTitle).includes(durText))
        ? `<span class="ox-tool-pill-meta">${escapeHtml(durText)}</span>`
        : '';
      pill.innerHTML = `
        <button type="button" class="ox-tool-pill-hdr" aria-expanded="false">
          <span class="ox-tool-pill-status">${statusIcon}</span>
          <span class="ox-tool-pill-name">${escapeHtml(hdrTitle)}</span>
          ${targetHtml}
          <span class="ox-tool-pill-right">${lspHtml}${exitHtml}${durHtml}<span class="ox-tool-pill-chev">▸</span></span>
        </button>
        <div class="ox-tool-pill-body" style="display:none;">
          ${ev.lineRange ? `<div class="ox-tool-pill-sec"><strong>Line Range:</strong> <code>${escapeHtml(ev.lineRange)}</code></div>` : ''}
          ${ev.argsSummary ? `<div class="ox-tool-pill-sec"><strong>Arguments</strong><pre>${escapeHtml(ev.argsSummary)}</pre></div>` : ''}
          ${ev.outputSummary ? `<div class="ox-tool-pill-sec"><strong>Output</strong><pre>${escapeHtml(ev.outputSummary)}</pre></div>` : ''}
        </div>`;

      const hdrBtn = pill.querySelector('.ox-tool-pill-hdr');
      const bodyEl = pill.querySelector('.ox-tool-pill-body');
      const chevEl = pill.querySelector('.ox-tool-pill-chev');
      hdrBtn?.addEventListener('click', () => {
        const open = bodyEl && bodyEl.style.display !== 'none';
        if (bodyEl) bodyEl.style.display = open ? 'none' : 'flex';
        hdrBtn.setAttribute('aria-expanded', String(!open));
        if (chevEl) chevEl.textContent = open ? '▸' : '▾';
      });
      container.appendChild(pill);
    }
    card.insertBefore(container, anchor || null);
  }

  if (Array.isArray(fileChanges) && fileChanges.length > 0) {
    const fcBox = document.createElement('div');
    fcBox.className = 'ox-rehydrated-files-card';
    const rowsHtml = fileChanges.map((fc, idx) => {
      const st = fc.reviewStatus || 'Pending';
      const stClass = st === 'Accepted' ? 'is-accepted' : (st === 'Rejected' ? 'is-rejected' : 'is-pending');
      const actionLabel = fc.action || (fc.isNew ? 'Created' : 'Modified');
      const rangeBadge = fc.lineRange ? `<span class="ox-rf-lines">${escapeHtml(fc.lineRange)}</span>` : '';
      const hasDiff = Boolean(fc.diffSnippet && fc.diffSnippet.trim());
      const diffToggle = hasDiff
        ? `<button type="button" class="ox-rf-diff-toggle" data-diff-idx="${idx}" aria-expanded="false">Diff</button>`
        : '';
      const diffBody = hasDiff
        ? `<pre class="ox-rf-diff-pre" id="ox-rf-diff-${idx}" style="display:none;">${escapeHtml(fc.diffSnippet)}</pre>`
        : '';
      return `<div class="ox-rehydrated-file-wrap">
        <div class="ox-rehydrated-file-row" data-file-path="${escapeHtml(fc.path)}">
          <span class="ox-rf-action is-${escapeHtml(actionLabel.toLowerCase())}">${escapeHtml(actionLabel)}</span>
          <span class="ox-rf-name" title="${escapeHtml(fc.path)}">${escapeHtml(String(fc.path || '').split(/[/\\]/).pop() || fc.path)}</span>
          ${rangeBadge}
          <span class="ox-rf-counts"><span class="is-add">+${fc.additions ?? 0}</span> <span class="is-del">-${fc.deletions ?? 0}</span></span>
          ${diffToggle}
          <span class="ox-rf-badge ${stClass}">${escapeHtml(st)}</span>
        </div>
        ${diffBody}
      </div>`;
    }).join('');
    fcBox.innerHTML = `<div class="ox-rf-hdr">Modified Files (${fileChanges.length})</div><div class="ox-rf-list">${rowsHtml}</div>`;
    fcBox.querySelectorAll('.ox-rf-diff-toggle').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const wrap = btn.closest('.ox-rehydrated-file-wrap');
        const pre = wrap?.querySelector('.ox-rf-diff-pre');
        if (!pre) return;
        const open = pre.style.display !== 'none';
        pre.style.display = open ? 'none' : 'block';
        btn.setAttribute('aria-expanded', String(!open));
      });
    });
    fcBox.querySelectorAll('.ox-rehydrated-file-row').forEach((row) => {
      row.addEventListener('click', async () => {
        const fp = row.dataset.filePath;
        if (!fp) return;
        try {
          const { openFileInTab } = await import('../editor/monaco.js');
          const fd = await invoke('read_file', { path: fp });
          openFileInTab(fd);
        } catch (_) {}
      });
    });
    const footerAnchor = card.querySelector('.msg-action-bar');
    card.insertBefore(fcBox, footerAnchor || null);
  }
}

// ============================================================================
// Safe rendering — model output and file content are untrusted. Everything is
// HTML-escaped before any markup is applied, and copy buttons bind through
// event listeners instead of inline onclick attributes.
// ============================================================================

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const CODE_BLOCK_PLACEHOLDER = 'ORB_CODEBLOCK_';

export const MONACO_LANG_MAP = {
  js: 'javascript', javascript: 'javascript', ts: 'typescript', typescript: 'typescript',
  rs: 'rust', rust: 'rust', py: 'python', python: 'python', json: 'json',
  html: 'html', css: 'css', scss: 'scss', md: 'markdown', markdown: 'markdown',
  go: 'go', java: 'java', c: 'cpp', cpp: 'cpp', sh: 'shell', bash: 'shell',
  powershell: 'powershell', ps1: 'powershell', sql: 'sql', yaml: 'yaml', yml: 'yaml',
  toml: 'ini', xml: 'xml', svg: 'xml',
};

/** Async syntax highlighting for rendered code blocks via Monaco colorize. */
export function colorizeCodeBlocks(container) {
  container.querySelectorAll('.code-block-wrapper pre code').forEach(codeEl => {
    const lang = codeEl.dataset.lang || '';
    const monacoLang = MONACO_LANG_MAP[lang.toLowerCase()] || (MONACO_LANG_MAP[lang.toLowerCase()] !== undefined ? MONACO_LANG_MAP[lang.toLowerCase()] : null);
    if (!monacoLang) return;
    const text = codeEl.textContent;
    import('monaco-editor').then(mon => {
      mon.editor.colorize(text, monacoLang, {}).then(html => {
        // colorize escapes internally; safe to inject
        codeEl.innerHTML = html;
      }).catch(() => { /* keep plain */ });
    }).catch(() => { /* keep plain */ });
  });
}

export function renderSafeTable(rows) {
  if (rows.length === 0) return '';
  let html = '<table class="md-table" style="border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 11px;">';
  rows.forEach((cells, r) => {
    const tag = r === 0 ? 'th' : 'td';
    html += '<tr style="' + (r === 0 ? 'background: var(--bg-surface);' : (r % 2 === 0 ? 'background: var(--bg-hover);' : '')) + '">';
    for (const cell of cells) {
      html += `<${tag} style="border: 1px solid var(--border-subtle); padding: 4px 8px; text-align: left; ${r === 0 ? 'color: var(--text-primary-bright);' : ''}">${cell}</${tag}>`;
    }
    html += '</tr>';
  });
  return html + '</table>';
}

export function formatMarkdown(text, opts = {}) {
  return formatMarkdownInner(text, opts);
}

const FILE_PATH_EXT_RE = '(?:js|ts|jsx|tsx|mjs|cjs|rs|py|go|css|scss|html|json|toml|md|yml|yaml|sql|sh|ps1|txt)';
const INLINE_FILE_PATH_RE = new RegExp(`^((?:[a-zA-Z0-9_.-]+[\\\\/])*[a-zA-Z0-9_.-]+\\.${FILE_PATH_EXT_RE})(?::(\\d+))?$`);
const PROSE_FILE_PATH_RE = new RegExp(`(^|[\\s(>])((?:[a-zA-Z0-9_.-]+\\/)+[a-zA-Z0-9_.-]+\\.${FILE_PATH_EXT_RE}(?::(\\d+))?|[a-zA-Z0-9_.-]+\\.${FILE_PATH_EXT_RE}:(\\d+))(?=$|[\\s).,;:!?<])`, 'g');

function makeFileChipHtml(rawPath, lineStr) {
  const cleanPath = rawPath.replace(/\\/g, '/');
  const baseName = cleanPath.split('/').pop() || cleanPath;
  const line = lineStr ? parseInt(lineStr, 10) : 0;
  const lineBadge = line > 0 ? `<span class="ox-file-chip-line">:${line}</span>` : '';
  return `<button type="button" class="ox-file-chip" data-file-path="${cleanPath}" data-file-line="${line || ''}" title="Open ${cleanPath}${line > 0 ? ` at line ${line}` : ''} in editor"><span class="ox-file-chip-icon">📄</span><span class="ox-file-chip-name">${baseName}</span>${lineBadge}</button>`;
}

function makeCodeBlockHtml(lang, rawCode) {
  const safeLang = escapeHtml(lang || 'code');
  return `<div class="code-block-wrapper">
      <div class="code-block-header">
        <span class="code-block-lang">${safeLang}</span>
        <div class="code-block-actions">
          <button class="btn btn-secondary btn-sm btn-apply-to-file" title="Apply to active editor file via VFS Diff Review">Apply</button>
          <button class="btn btn-secondary btn-sm btn-insert-cursor" title="Insert at editor cursor">Insert</button>
          <button class="btn btn-secondary btn-sm btn-copy-code">Copy</button>
        </div>
      </div>
      <pre class="code-block-pre"><code data-lang="${safeLang}">${rawCode}</code></pre>
    </div>`;
}

export function formatMarkdownInner(text, opts = {}) {
  let rawInput = String(text ?? '');
  // During live streaming, temporarily close any trailing unclosed triple-backtick fence
  // so partial code blocks render live syntax-highlighted instead of flashing raw backticks.
  if (opts.streaming) {
    const fenceCount = (rawInput.match(/(?:^|\n)```/g) || []).length;
    if (fenceCount % 2 === 1) {
      rawInput += '\n```';
    }
  }

  const safe = escapeHtml(rawInput);
  const blocks = [];
  let blockCounter = 0;

  // Extract fenced code blocks using NUL-free ASCII sentinels & strictly numeric index counter
  let out = safe.replace(/```([a-zA-Z0-9_.-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = Number.isInteger(blockCounter) ? blockCounter : blocks.length;
    blockCounter = idx + 1;
    blocks[idx] = code;
    const cleanLang = String(lang || 'code').replace(/[^a-zA-Z0-9_.-]/g, '') || 'code';
    return `@@${CODE_BLOCK_PLACEHOLDER}${idx}_${cleanLang}@@`;
  });

  // Tables: | a | b |\n|---|---|\n| 1 | 2 |
  const tableBlocks = [];
  let tableCounter = 0;
  out = out.replace(/(^\|[^\n]+\|\s*\r?\n\|[\s:|-]+\|\s*\r?\n(?:\|[^\n]+\|\s*\r?\n?)+)/gm, (table) => {
    const rows = table.trim().split(/\r?\n/).map(r =>
      r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
    );
    const body = rows.filter(r => !/^[\s:|-]+$/.test(r.join('')));
    const idx = Number.isInteger(tableCounter) ? tableCounter : tableBlocks.length;
    tableCounter = idx + 1;
    tableBlocks[idx] = body;
    return `@@ORBTABLE_${idx}@@`;
  });

  // Checklists: - [x] / - [ ]
  out = out.replace(/^[\s]*[-*]\s*\[( |x|X)\]\s+(.+)$/gm, (_, checked, label) =>
    `<div style="display:flex; align-items:flex-start; gap:6px; margin:2px 0;"><span style="color:${checked.toLowerCase() === 'x' ? 'var(--accent-green)' : 'var(--text-muted)'};">${checked.toLowerCase() === 'x' ? '☑' : '☐'}</span><span>${label}</span></div>`
  );

  // Blockquotes
  out = out.replace(/^&gt;\s?(.+)$/gm, '<blockquote class="ox-blockquote">$1</blockquote>');

  // Links [text](http…) — open in system browser, never in-app navigation
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="#" class="md-ext-link" data-ext-url="$2" title="Open in browser">$1</a>');

  // Images ![alt](http…) — web URLs only; file:// and data: are blocked
  out = out.replace(/!\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/g,
    '<img src="$2" alt="$1" class="md-img" style="max-width: 100%; border-radius: 6px; border: 1px solid var(--border-subtle); margin: 6px 0;" />');
  out = out.replace(/!\[([^\]\n]*)\]\((file:[^\s)]+|data:[^\s)]+)\)/g, '[image blocked — external web images only]');

  // Inline formatting (skip placeholders; convert file-path inline code into clickable file chips)
  out = out
    .replace(/`([^`\n]+)`/g, (_, inner) => {
      const m = inner.trim().match(INLINE_FILE_PATH_RE);
      if (m) return makeFileChipHtml(m[1], m[2]);
      return `<code class="ox-inline-code">${inner}</code>`;
    })
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|\s)### ([^\n]+)/g, '$1<h4 class="ox-md-h4">$2</h4>')
    .replace(/(^|\n)## ([^\n]+)/g, '$1<h3 class="ox-md-h3">$2</h3>');

  // Auto-link bare file paths & @mcp:<server>(/<resource>) chips in prose segments only (skip HTML tags & placeholders)
  out = out
    .split(/(<[^>]+>|@@(?:ORB_CODEBLOCK_|ORBTABLE_)[^@]+@@|\u0000[^\u0000]+\u0000)/g)
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      const withMcp = part.replace(/@mcp:([a-zA-Z0-9_-]+)(?:\/([^\s@"'`<]+))?/g, (full, srv, res) => {
        const label = res ? `${srv} · ${res}` : srv;
        return `<span class="ox-mcp-pill" title="${escapeHtml(full)}">🔌 ${escapeHtml(label)}</span>`;
      });
      return withMcp.replace(PROSE_FILE_PATH_RE, (_, prefix, fullPath, line1, line2) => {
        const line = line1 || line2 || '';
        const clean = line ? fullPath.slice(0, fullPath.length - line.length - 1) : fullPath;
        return `${prefix}${makeFileChipHtml(clean, line)}`;
      });
    })
    .join('')
    .replace(/\n/g, '<br>');

  // Re-insert tables
  out = out.replace(/@@ORBTABLE_(\d+)@@/g, (_, i) => renderSafeTable(tableBlocks[Number(i)] || []));

  // Hydrate both modern @@ORB_CODEBLOCK_<idx>_<lang>@@ and any legacy \u0000ORB_CODEBLOCK_ placeholders
  const hydrateBlock = (match, i, lang) => {
    const idx = Number.parseInt(i, 10);
    if (!Number.isFinite(idx) || blocks[idx] === undefined) return '';
    return makeCodeBlockHtml(lang, blocks[idx]);
  };
  out = out.replace(/@@ORB_CODEBLOCK_(\d+)_([a-zA-Z0-9_.-]+)@@/g, hydrateBlock);
  out = out.replace(/\u0000ORB_CODEBLOCK_(\d+)_([a-zA-Z0-9_.-]+)\u0000/g, hydrateBlock);

  // Absolute guard against any malformed/NaN codeblock placeholder ever leaking into UI
  out = out.replace(/(?:@@|\u0000)?ORB_CODEBLOCK_(?:NaN|undefined|null|\d+)_([a-zA-Z0-9_.-]+)(?:@@|\u0000)?/g, '');

  return out;
}

/** Binds copy buttons, smart code actions, clickable file chips, external links, and syntax highlighting on a rendered body. */
export function enhanceRenderedBody(container) {
  bindCodeCopyButtons(container);
  colorizeCodeBlocks(container);
  container.querySelectorAll('pre code, p, li').forEach(el => {
    if (el.children.length === 0 && /:[0-9]+/.test(el.textContent || '')) {
      el.innerHTML = linkifyEscapedText(el.innerHTML);
    }
  });
  bindFileLineLinks(container, invoke, openFileInTab, revealLineInEditor, showToast);
  container.querySelectorAll('.md-img').forEach(img => {
    img.addEventListener('error', () => img.replaceWith('[image failed to load]'), { once: true });
  });
  container.querySelectorAll('.ox-diff-show-all').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.previousElementSibling && btn.dataset.full) {
        btn.previousElementSibling.innerHTML = btn.dataset.full;
      }
      btn.remove();
    }, { once: true });
  });
  container.querySelectorAll('.ox-file-chip').forEach(chip => {
    chip.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const rawPath = chip.dataset.filePath;
      const line = parseInt(chip.dataset.fileLine || '0', 10);
      if (!rawPath) return;
      const isAbs = /^([a-zA-Z]:[\\/]|\/)/.test(rawPath);
      const resolvedPath = (!isAbs && state.workspacePath)
        ? `${state.workspacePath.replace(/[\\/]+$/, '')}/${rawPath.replace(/^[\\/]+/, '')}`
        : rawPath;
      try {
        const fileData = await invoke('read_file', { path: resolvedPath });
        openFileInTab(fileData);
        const ed = getActiveEditor?.();
        if (ed) {
          if (line > 0) {
            ed.revealLineInCenter(line);
            ed.setPosition({ lineNumber: line, column: 1 });
          }
          ed.focus();
        }
      } catch (err) {
        showToast(`Could not open ${rawPath}`, 'error', 2200);
      }
    });
  });
  container.querySelectorAll('.md-ext-link').forEach(a => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const url = a.dataset.extUrl;
      if (/^https?:\/\//i.test(url)) {
        invoke('run_command', { command: `explorer "${url}"`, timeout_seconds: 10 })
          .catch(() => showToast('Could not open the browser', 'error', 2500));
      }
    });
  });
}

export function bindCodeCopyButtons(container) {
  // 1. Copy button
  container.querySelectorAll('.btn-copy-code').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pre = btn.closest('.code-block-wrapper')?.querySelector('pre');
      if (pre) navigator.clipboard.writeText(pre.textContent);
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    });
  });

  // 2. Insert at Cursor button
  container.querySelectorAll('.btn-insert-cursor').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const pre = btn.closest('.code-block-wrapper')?.querySelector('pre');
      if (!pre) return;
      const code = pre.textContent;
      try {
        const { getActiveEditor } = await import('../editor/monaco.js');
        const ed = getActiveEditor?.();
        if (ed) {
          const selection = ed.getSelection();
          ed.executeEdits('chat-insert', [{ range: selection, text: code, forceMoveMarkers: true }]);
          ed.focus();
          showToast('Snippet inserted at cursor', 'success', 2000);
        } else {
          showToast('No active editor tab found to insert snippet', 'warning', 2200);
        }
      } catch (err) {
        showToast(`Insert failed: ${err}`, 'error', 2500);
      }
    });
  });

  // 3. Apply to File via VFS Diff Review
  container.querySelectorAll('.btn-apply-to-file').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const pre = btn.closest('.code-block-wrapper')?.querySelector('pre');
      if (!pre) return;
      const code = pre.textContent;
      try {
        const { getActiveEditor, getActiveTabPath, showVfsFileReview } = await import('../editor/monaco.js');
        const activePath = getActiveTabPath ? getActiveTabPath() : null;
        const ed = getActiveEditor?.();
        const currentContent = ed?.getModel()?.getValue() || '';
        if (activePath && ed) {
          showVfsFileReview(activePath, currentContent, code);
          showToast(`Diff review opened for ${activePath.split(/[/\\]/).pop()}`, 'info', 2200);
        } else {
          showToast('Please open the target file in editor first', 'warning', 2500);
        }
      } catch (err) {
        showToast(`Apply failed: ${err}`, 'error', 2500);
      }
    });
  });
}

export function attachRunCommandChip(card, text) {
  const bashMatch = text.match(/```(?:bash|sh|cmd|powershell)\r?\n([\s\S]*?)```/);
  if (!bashMatch) return;
  const cmdText = bashMatch[1].trim();
  const actionRow = document.createElement('div');
  actionRow.style.cssText = 'margin-top: 8px; padding-top: 6px; border-top: 1px solid var(--border-subtle); display: flex; gap: 8px; align-items: center;';
  actionRow.innerHTML = `
    <button class="btn btn-primary btn-sm btn-run-suggested-cmd" style="font-size: 11px; padding: 2px 8px; display: inline-flex; align-items: center; gap: 4px;">
      ▶ Run Commands in Terminal
    </button>
    <span style="font-size: 10px; color: var(--text-muted);">Execute proposed commands in project terminal</span>
  `;
  actionRow.querySelector('.btn-run-suggested-cmd')?.addEventListener('click', async () => {
    import('../components/terminal.js').then(m => m.executeTerminalCommand(cmdText));
  });
  card.appendChild(actionRow);
}

export function renderTurnFileReviewDeck(card, modifiedFilesMap) {
  if (!card || !modifiedFilesMap || modifiedFilesMap.size === 0) return;
  const existingDeck = card.querySelector('.turn-files-review-deck');
  if (existingDeck) existingDeck.remove();

  const deck = document.createElement('div');
  deck.className = 'turn-files-review-deck';
  deck.style.cssText = 'margin-top: 10px; border: 1px solid rgba(57, 197, 187, 0.25); border-radius: 8px; background: rgba(13, 17, 23, 0.7); overflow: hidden; box-shadow: 0 4px 16px rgba(0,0,0,0.2);';

  const count = modifiedFilesMap.size;
  deck.innerHTML = `
    <div style="display: flex; align-items: center; justify-content: space-between; padding: 7px 12px; background: rgba(57, 197, 187, 0.08); border-bottom: 1px solid rgba(57, 197, 187, 0.15);">
      <div style="display: flex; align-items: center; gap: 6px;">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent-cyan)" stroke-width="2"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>
        <span style="font-size: 11.5px; font-weight: 700; color: var(--text-primary);">Pending File Changes (${count})</span>
      </div>
      <div style="display: flex; align-items: center; gap: 6px;">
        <button class="btn btn-sm btn-deck-accept-all" style="background: rgba(34, 197, 94, 0.18); border: 1px solid rgba(34, 197, 94, 0.4); color: #22c55e; font-size: 10.5px; padding: 2px 8px; border-radius: 5px; font-weight: 600; cursor: pointer;">✓ Accept All</button>
        <button class="btn btn-sm btn-deck-reject-all" style="background: rgba(239, 68, 68, 0.18); border: 1px solid rgba(239, 68, 68, 0.4); color: #ef4444; font-size: 10.5px; padding: 2px 8px; border-radius: 5px; font-weight: 600; cursor: pointer;">✕ Reject All</button>
      </div>
    </div>
    <div class="deck-file-rows" style="display: flex; flex-direction: column;"></div>
  `;

  const rowsContainer = deck.querySelector('.deck-file-rows');

  for (const [filePath, info] of modifiedFilesMap.entries()) {
    const filename = filePath.split(/[\\/]/).pop() || filePath;
    const row = document.createElement('div');
    row.className = 'deck-file-row';
    row.dataset.filePath = filePath;
    row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.04); font-size: 11px;';

    row.innerHTML = `
      <div style="display: flex; align-items: center; gap: 6px; min-width: 0;">
        <span style="font-size: 12px;">📄</span>
        <span class="file-link" style="font-weight: 600; color: var(--text-primary); cursor: pointer;" title="Inspect in editor">${escapeHtml(filename)}</span>
        <span style="font-size: 10px; color: var(--text-muted); font-family: var(--font-mono, monospace);">${escapeHtml(filePath)}</span>
      </div>
      <div class="row-actions" style="display: flex; align-items: center; gap: 6px;">
        <button class="btn btn-sm btn-deck-accept" style="background: rgba(34, 197, 94, 0.15); border: 1px solid rgba(34, 197, 94, 0.35); color: #22c55e; font-size: 10px; padding: 2px 7px; border-radius: 4px; font-weight: 600; cursor: pointer;">✓ Accept</button>
        <button class="btn btn-sm btn-deck-reject" style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.35); color: #ef4444; font-size: 10px; padding: 2px 7px; border-radius: 4px; font-weight: 600; cursor: pointer;">✕ Reject</button>
      </div>
    `;

    row.querySelector('.file-link')?.addEventListener('click', async () => {
      try {
        const { openFileInTab } = await import('../editor/monaco.js');
        const fd = await invoke('read_file', { path: filePath });
        openFileInTab(fd);
      } catch (_) {}
    });

    row.querySelector('.btn-deck-accept')?.addEventListener('click', async () => {
      const { acceptVfsFile } = await import('../editor/monaco.js');
      await acceptVfsFile(filePath, { newContent: info?.newContent });
      const actionsEl = row.querySelector('.row-actions');
      if (actionsEl) actionsEl.innerHTML = '<span style="color: #22c55e; font-size: 10px; font-weight: 600;">✓ Accepted</span>';
      window.dispatchEvent(new CustomEvent('orbital:vfs-review-status', { detail: { path: filePath, reviewStatus: 'Accepted' } }));
      if (!deck.querySelector('.btn-deck-accept, .btn-deck-reject')) {
        const hdrActions = deck.querySelector('.btn-deck-accept-all')?.parentElement;
        if (hdrActions) hdrActions.innerHTML = '<span style="color: #22c55e; font-size: 10px; font-weight: 600;">✓ All Resolved</span>';
      }
    });

    row.querySelector('.btn-deck-reject')?.addEventListener('click', async () => {
      const { rejectVfsFile } = await import('../editor/monaco.js');
      await rejectVfsFile(filePath, {
        oldContent: info?.oldContent,
        isNew: Boolean(info?.isNew || info?.diff?.status === 'Created' || (info && !info.oldContent && info.oldContent !== undefined && info.diff?.original_content == null)),
      });
      const actionsEl = row.querySelector('.row-actions');
      if (actionsEl) actionsEl.innerHTML = '<span style="color: #ef4444; font-size: 10px; font-weight: 600;">✕ Reverted</span>';
      window.dispatchEvent(new CustomEvent('orbital:vfs-review-status', { detail: { path: filePath, reviewStatus: 'Rejected' } }));
      if (!deck.querySelector('.btn-deck-accept, .btn-deck-reject')) {
        const hdrActions = deck.querySelector('.btn-deck-accept-all')?.parentElement;
        if (hdrActions) hdrActions.innerHTML = '<span style="color: #94a3b8; font-size: 10px; font-weight: 600;">✓ All Resolved</span>';
      }
    });

    rowsContainer.appendChild(row);
  }

  deck.querySelector('.btn-deck-accept-all')?.addEventListener('click', async () => {
    const { acceptAllVfsFiles } = await import('../editor/monaco.js');
    await acceptAllVfsFiles(Array.from(modifiedFilesMap.keys()));
    deck.querySelectorAll('.row-actions').forEach(el => {
      el.innerHTML = '<span style="color: #22c55e; font-size: 10px; font-weight: 600;">✓ Accepted</span>';
    });
    const hdrActions = deck.querySelector('.btn-deck-accept-all')?.parentElement;
    if (hdrActions) hdrActions.innerHTML = '<span style="color: #22c55e; font-size: 10px; font-weight: 600;">✓ All Accepted</span>';
    for (const info of modifiedFilesMap.values()) {
      if (info) info.reviewStatus = 'Accepted';
    }
    window.dispatchEvent(new CustomEvent('orbital:vfs-review-status', { detail: { path: null, reviewStatus: 'Accepted' } }));
  });

  deck.querySelector('.btn-deck-reject-all')?.addEventListener('click', async () => {
    const { rejectAllVfsFiles } = await import('../editor/monaco.js');
    await rejectAllVfsFiles(Array.from(modifiedFilesMap.keys()));
    deck.querySelectorAll('.row-actions').forEach(el => {
      el.innerHTML = '<span style="color: #ef4444; font-size: 10px; font-weight: 600;">✕ Reverted</span>';
    });
    const hdrActions = deck.querySelector('.btn-deck-reject-all')?.parentElement;
    if (hdrActions) hdrActions.innerHTML = '<span style="color: #ef4444; font-size: 10px; font-weight: 600;">✕ All Reverted</span>';
    for (const info of modifiedFilesMap.values()) {
      if (info) info.reviewStatus = 'Rejected';
    }
    window.dispatchEvent(new CustomEvent('orbital:vfs-review-status', { detail: { path: null, reviewStatus: 'Rejected' } }));
  });

  card.appendChild(deck);

  const syncDeckListener = (e) => {
    if (!deck.isConnected) {
      window.removeEventListener('orbital:vfs-file-resolved', syncDeckListener);
      return;
    }
    const detail = e.detail || {};
    const badgeHtml = detail.action === 'accepted'
      ? '<span style="color: #22c55e; font-size: 10px; font-weight: 600;">✓ Accepted</span>'
      : '<span style="color: #ef4444; font-size: 10px; font-weight: 600;">✕ Reverted</span>';
    if (detail.all) {
      deck.querySelectorAll('.row-actions').forEach(el => { el.innerHTML = badgeHtml; });
    } else if (detail.path) {
      const normTarget = detail.path.replace(/\\/g, '/').toLowerCase();
      deck.querySelectorAll('.deck-file-row').forEach(r => {
        const rp = (r.dataset.filePath || '').replace(/\\/g, '/').toLowerCase();
        if (rp === normTarget || rp.endsWith('/' + normTarget) || normTarget.endsWith('/' + rp)) {
          const act = r.querySelector('.row-actions');
          if (act) act.innerHTML = badgeHtml;
        }
      });
    }
    if (!deck.querySelector('.btn-deck-accept, .btn-deck-reject')) {
      const hdrActions = deck.querySelector('.btn-deck-accept-all')?.parentElement;
      if (hdrActions) hdrActions.innerHTML = '<span style="color: #94a3b8; font-size: 10px; font-weight: 600;">✓ All Resolved</span>';
    }
  };
  window.addEventListener('orbital:vfs-file-resolved', syncDeckListener);
}

/**
 * Streaming assistant card: incremental flicker-free markdown streaming
 * with live collapsible <think> reasoning accordion and elapsed timer.
 */
export function beginStreamingCard(opts = {}) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return null;
  document.getElementById('chat-welcome-hero')?.remove();
  activeReconCluster = null;

  const card = document.createElement('div');
  card.className = 'timeline-card assistant-msg ox-assistant-editorial streaming';
  const msgTime = Date.now();
  const badgeLabel = '<img src="/logo.png" alt="Orbital X" style="width: 13px; height: 13px; border-radius: 50%; object-fit: cover; box-shadow: 0 0 6px rgba(57, 197, 187, 0.5); vertical-align: middle; margin-right: 4px;" /> ORBITAL AGENT';
  const providerMeta = `<span class="ox-provider-meta">• ${escapeHtml(state.ai.provider)} (${escapeHtml(state.ai.model || 'default')})</span>`;

  card.innerHTML = `
    <div class="timeline-card-header">
      <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
        <span class="timeline-author-badge assistant">${badgeLabel}</span>
        ${providerMeta}
        <span class="ox-live-phase-ticker">
          <span class="ox-pulse-dot"></span>
          <span class="ox-phase-text">Analyzing request…</span>
          <span class="ox-phase-elapsed">0.0s</span>
        </span>
        <span class="stream-status" style="font-size: 10px; color: var(--text-muted);"></span>
      </div>
      <span class="timeline-timestamp" data-timestamp="${msgTime}" style="font-size: 10px; color: var(--text-muted);">${getRelativeTimeString(msgTime)}</span>
    </div>
    <div class="turn-activity-tray ox-activity-tray" style="display: none;">
      <details class="turn-activity-details" open>
        <summary class="turn-activity-summary">
          <span style="display: flex; align-items: center; gap: 6px;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
            <span class="turn-activity-label">Actions Executed (0)</span>
          </span>
          <span class="turn-activity-status" style="font-size: 10px; color: var(--text-muted);"><span class="spinner"></span> Running</span>
        </summary>
        <div class="turn-activity-list"></div>
      </details>
    </div>
    <details class="think-section stream-think-accordion ox-think-drawer" open style="display: none;">
      <summary class="think-summary ox-think-summary">
        <span class="think-title" style="display: flex; align-items: center; gap: 6px;">
          <span class="spinner stream-think-spinner" style="width: 10px; height: 10px; border-width: 1.5px;"></span>
          <span class="think-label stream-think-label">Thinking process… 0.0s</span>
        </span>
        <span class="ox-think-chevron">▾</span>
      </summary>
      <div class="think-body stream-think-body ox-think-body"></div>
    </details>
    <div class="ox-stream-tool-previews" style="display: none;"></div>
    <div class="timeline-card-body persistent-streaming-body"></div>
  `;

  const scrollLockState = bindTimelineAutoScrollLock(timeline);
  scrollLockState.isUserScrolledUp = false;
  timeline.appendChild(card);
  card.scrollIntoView({ behavior: 'smooth' });

  const bodyEl = card.querySelector('.persistent-streaming-body');
  const frozenHostEl = document.createElement('div');
  frozenHostEl.className = 'ox-stream-frozen-host';
  const activeTailEl = document.createElement('div');
  activeTailEl.className = 'ox-stream-active-tail';
  if (bodyEl) {
    bodyEl.appendChild(frozenHostEl);
    bodyEl.appendChild(activeTailEl);
  }
  const statusEl = card.querySelector('.stream-status');
  const phaseTickerEl = card.querySelector('.ox-live-phase-ticker');
  const phaseTextEl = card.querySelector('.ox-phase-text');
  const phaseElapsedEl = card.querySelector('.ox-phase-elapsed');
  const previewsEl = card.querySelector('.ox-stream-tool-previews');
  const activityTray = card.querySelector('.turn-activity-tray');
  const activityList = card.querySelector('.turn-activity-list');
  const activityLabel = card.querySelector('.turn-activity-label');
  const activityStatus = card.querySelector('.turn-activity-status');

  const thinkSection = card.querySelector('.stream-think-accordion');
  const thinkLabel = card.querySelector('.stream-think-label');
  const thinkSpinner = card.querySelector('.stream-think-spinner');
  const thinkBody = card.querySelector('.stream-think-body');

  let suppressCodeDumps = Boolean(opts.suppressCodeDumps);
  let toolCount = 0;
  let acc = '';
  let renderedFrozenCount = 0;
  let wasMaskedDump = false;
  let lastThinkLen = -1;
  let thinkStartTime = null;
  let thinkTimer = null;
  let thinkCompleted = false;

  const phaseStartTime = Date.now();
  let phaseTimerId = setInterval(() => {
    if (phaseElapsedEl) {
      phaseElapsedEl.textContent = `${((Date.now() - phaseStartTime) / 1000).toFixed(1)}s`;
    }
  }, 100);

  const stopPhaseTicker = (finalTextLabel = 'Completed', isError = false) => {
    if (phaseTimerId) {
      clearInterval(phaseTimerId);
      phaseTimerId = null;
    }
    if (phaseTickerEl) {
      phaseTickerEl.classList.add(isError ? 'is-error' : 'is-done');
      const dot = phaseTickerEl.querySelector('.ox-pulse-dot');
      if (dot) dot.style.display = 'none';
      if (phaseTextEl) phaseTextEl.textContent = finalTextLabel;
      if (phaseElapsedEl) {
        phaseElapsedEl.textContent = `${((Date.now() - phaseStartTime) / 1000).toFixed(1)}s`;
      }
    }
  };

  const resolveToolPreviews = (outcome = 'completed') => {
    if (!previewsEl) return;
    if (outcome === 'clear') {
      previewsEl.innerHTML = '';
      previewsEl.style.display = 'none';
      return;
    }
    const pills = previewsEl.querySelectorAll('.ox-stream-tool-pill');
    if (pills.length === 0) {
      previewsEl.style.display = 'none';
      return;
    }
    pills.forEach((pill) => {
      const dot = pill.querySelector('.ox-pulse-dot');
      if (dot) dot.remove();
      pill.classList.remove('is-completed', 'is-error', 'is-cancelled');
      if (outcome === 'error') {
        pill.classList.add('is-error');
        pill.innerHTML = pill.innerHTML.replace(/^Preparing\b/i, '✗ Error:');
      } else if (outcome === 'cancelled') {
        pill.classList.add('is-cancelled');
        pill.innerHTML = pill.innerHTML.replace(/^Preparing\b/i, '⊘ Cancelled:');
      } else {
        pill.classList.add('is-completed');
        pill.innerHTML = pill.innerHTML.replace(/^Preparing\b/i, '✓ Completed:');
      }
      pill.innerHTML = pill.innerHTML.replace(/…$/, '');
    });
  };

  const shouldMaskDump = (markdownText) => {
    if (!suppressCodeDumps) return false;
    const text = String(markdownText || '');
    const fenceMatches = [...text.matchAll(/```[a-zA-Z0-9_.-]*\r?\n([\s\S]*?)(?:```|$)/g)];
    const xmlMatches = [...text.matchAll(/<file\s+path=["'][^"']+["']\s*>([\s\S]*?)(?:<\/file>|$)/gi)];
    if (fenceMatches.length === 0 && xmlMatches.length === 0) return false;
    const totalLines = fenceMatches.reduce((sum, m) => sum + String(m[1] || '').split(/\r?\n/).length, 0)
      + xmlMatches.reduce((sum, m) => sum + String(m[1] || '').split(/\r?\n/).length, 0);
    const hasFileHint = xmlMatches.length > 0 || fenceMatches.some((m) => /(?:\/\/|#|\/\*|<!--|--)\s*(?:filepath|filename|file)?\s*[:=]?\s*[a-zA-Z0-9_./ \\-]+\.[a-zA-Z0-9]+/i.test(m[1] || ''));
    return !(fenceMatches.length + xmlMatches.length < 2 && totalLines < 10 && !hasFileHint);
  };

  const renderMaskedDumpHtml = (markdownText) => {
    const text = String(markdownText || '');
    const strippedProse = text
      .replace(/<file\s+path=["'][^"']+["']\s*>[\s\S]*?(?:<\/file>|$)/gi, '\n')
      .replace(/```[a-zA-Z0-9_.-]*\r?\n[\s\S]*?(?:```|$)/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const proseHtml = strippedProse ? formatMarkdown(strippedProse, { streaming: true }) : '';
    const pillHtml = `<div class="ox-stream-tool-pill ox-routing-vfs-pill"><span class="ox-pulse-dot"></span>Drafting code changes — routing to VFS file writer…</div>`;
    return `${proseHtml}${pillHtml}`;
  };

  const renderFrame = () => {
    const { thinking: displayThink, display: displayAnswer } = extractThinking(acc);

    if (acc.includes('<think>')) {
      if (!thinkStartTime) {
        thinkStartTime = Date.now();
        thinkSection.style.display = 'block';
        if (phaseTextEl) phaseTextEl.textContent = 'Thinking through architecture & edge cases…';
        thinkTimer = setInterval(() => {
          if (!thinkCompleted && thinkStartTime) {
            const s = ((Date.now() - thinkStartTime) / 1000).toFixed(1);
            if (thinkLabel) thinkLabel.textContent = `Thinking process… ${s}s`;
          }
        }, 100);
      }

      const thinkLen = (displayThink || '').length;
      if (thinkBody && thinkLen !== lastThinkLen) {
        lastThinkLen = thinkLen;
        thinkBody.textContent = displayThink || '';
      }

      if (acc.slice(acc.lastIndexOf('<think>')).includes('</think>') && !thinkCompleted) {
        thinkCompleted = true;
        if (thinkTimer) clearInterval(thinkTimer);
        const elapsed = ((Date.now() - thinkStartTime) / 1000).toFixed(1);
        if (thinkLabel) thinkLabel.textContent = `Thought for ${elapsed}s`;
        if (thinkSpinner) thinkSpinner.style.display = 'none';
        thinkSection.dataset.populated = 'true';
        thinkSection.removeAttribute('open');
      }
    }

    if (bodyEl) {
      if (shouldMaskDump(displayAnswer)) {
        if (!wasMaskedDump) {
          frozenHostEl.innerHTML = '';
          renderedFrozenCount = 0;
          wasMaskedDump = true;
        }
        activeTailEl.innerHTML = renderMaskedDumpHtml(displayAnswer);
        enhanceRenderedBody(activeTailEl);
      } else {
        if (wasMaskedDump) {
          frozenHostEl.innerHTML = '';
          renderedFrozenCount = 0;
          wasMaskedDump = false;
        }
        const { frozenBlocks, activeTail } = splitStableMarkdownBlocks(displayAnswer);
        if (frozenBlocks.length < renderedFrozenCount) {
          frozenHostEl.innerHTML = '';
          renderedFrozenCount = 0;
        }
        // Freeze closed paragraphs / code blocks into immutable DOM children (parsed once only)
        for (let i = renderedFrozenCount; i < frozenBlocks.length; i++) {
          const frozenNode = document.createElement('div');
          frozenNode.className = 'ox-stream-frozen-block';
          frozenNode.innerHTML = formatMarkdown(frozenBlocks[i], { streaming: false });
          enhanceRenderedBody(frozenNode);
          frozenHostEl.appendChild(frozenNode);
          renderedFrozenCount = i + 1;
        }
        activeTailEl.innerHTML = activeTail ? formatMarkdown(activeTail, { streaming: true }) : '';
        if (activeTail) {
          enhanceRenderedBody(activeTailEl);
        }
      }

      if (!scrollLockState.isUserScrolledUp && isPinnedNearBottom(timeline, 80)) {
        timeline.scrollTop = timeline.scrollHeight;
      } else {
        const scrollBtn = document.getElementById('btn-chat-scroll-bottom');
        const indicator = document.getElementById('scroll-bottom-indicator');
        const label = document.getElementById('scroll-bottom-label');
        if (scrollBtn) scrollBtn.style.display = 'inline-flex';
        if (indicator) indicator.style.display = 'inline-block';
        if (label) label.textContent = 'New messages ↓';
      }
    }
  };

  const frameScheduler = new StreamFrameScheduler({
    onFlush: renderFrame,
  });

  return {
    card,
    setSuppressCodeDumps(flag) {
      suppressCodeDumps = Boolean(flag);
    },
    setPhase(label) {
      if (phaseTextEl && label) phaseTextEl.textContent = label;
    },
    stopPhaseTicker,
    resolveToolPreviews,
    clearToolPreviews() {
      resolveToolPreviews('clear');
    },
    flushPendingFrame() {
      frameScheduler.flushNow();
    },
    getActivityList() {
      frameScheduler.flushNow();
      toolCount++;
      if (activityTray) activityTray.style.display = 'block';
      if (activityLabel) activityLabel.textContent = `Actions Executed (${toolCount})`;
      return activityList || timeline;
    },
    update(text) {
      if (!text) return;
      acc += text;
      frameScheduler.enqueue(text);
    },
    setStatus(text) {
      if (statusEl) statusEl.textContent = text ? `· ${text}` : '';
      if (phaseTextEl && text) phaseTextEl.textContent = text;
    },
    fail(message) {
      frameScheduler.flushNow();
      frameScheduler.cancel();
      if (thinkTimer) clearInterval(thinkTimer);
      stopPhaseTicker('Error', true);
      resolveToolPreviews('error');
      if (bodyEl) {
        frozenHostEl.innerHTML = '';
        activeTailEl.innerHTML = formatMarkdown(acc || message);
        enhanceRenderedBody(activeTailEl);
      }
      if (statusEl) statusEl.textContent = '';
      if (activityStatus) activityStatus.innerHTML = `<span style="color: var(--accent-red);">✗ Error</span>`;
    },
    finalize(fullText, calibration = null, modifiedFilesMap = null, executionGraph = null) {
      frameScheduler.flushNow();
      frameScheduler.cancel();
      if (thinkTimer) clearInterval(thinkTimer);
      const isCancelled = fullText === '*(stopped)*';
      stopPhaseTicker(isCancelled ? 'Stopped' : 'Completed', false);
      resolveToolPreviews(isCancelled ? 'cancelled' : 'clear');
      if (statusEl) statusEl.textContent = '';
      if (activityStatus) activityStatus.innerHTML = isCancelled
        ? `<span style="color: var(--accent-orange);">⊘ Cancelled</span>`
        : `<span style="color: var(--accent-green);">✓ Complete</span>`;
      card.classList.remove('streaming');

      const raw = fullText || acc;
      const extracted = extractThinking(raw);
      const finalThink = extracted.thinking || '';
      const finalAnswer = extracted.display || '';

      if (finalThink && thinkSection) {
        thinkSection.style.display = 'block';
        thinkSection.dataset.populated = 'true';
        thinkSection.removeAttribute('open');
        if (thinkBody) thinkBody.textContent = finalThink;
        if (thinkSpinner) thinkSpinner.style.display = 'none';
        const totalSec = thinkStartTime ? ((Date.now() - thinkStartTime) / 1000).toFixed(1) : '1.0';
        if (thinkLabel) thinkLabel.textContent = `Thought for ${totalSec}s`;
      }

      const effectiveCalibration = calibration || getActiveEvidenceLedger()?.computeCalibration(finalAnswer, '');
      const headerLeft = card.querySelector('.timeline-card-header > div');
      if (headerLeft && effectiveCalibration) {
        const badgeHtml = renderEvidenceBadge(effectiveCalibration);
        if (badgeHtml) {
          const badgeSpan = document.createElement('span');
          badgeSpan.innerHTML = badgeHtml;
          headerLeft.appendChild(badgeSpan.firstElementChild);
        }
      }

      // Keep persistent bodyEl with zero layout jump
      if (bodyEl) {
        bodyEl.innerHTML = formatMarkdown(finalAnswer);
        enhanceRenderedBody(bodyEl);
      }
      attachRunCommandChip(card, finalAnswer);

      if (modifiedFilesMap && modifiedFilesMap.size > 0) {
        renderTurnFileReviewDeck(card, modifiedFilesMap);
      }
      if (executionGraph) {
        renderExecutionInspectorDrawer(card, executionGraph, modifiedFilesMap);
      }
      activeReconCluster = null;
    },
  };
}

export function appendTimelineCard(role, text, timestamp = Date.now(), opts = {}) {
  const timeline = document.getElementById('agent-timeline');
  const host = opts.targetContainer || timeline;
  if (!host) return;
  document.getElementById('chat-welcome-hero')?.remove();
  if (timeline) bindTimelineAutoScrollLock(timeline);

  const msgTime = typeof timestamp === 'number' ? timestamp : (timestamp ? new Date(timestamp).getTime() : Date.now());
  const relativeTime = getRelativeTimeString(msgTime);
  const messageId = opts.messageId || newMessageId();

  const card = document.createElement('div');
  card.className = `timeline-card ${role === 'user' ? 'user-msg ox-user-pill' : 'assistant-msg ox-assistant-editorial'}`;
  card.dataset.mid = messageId;
  if (opts.checkpointId) {
    card.dataset.checkpointId = opts.checkpointId;
  }

  const badgeClass = role === 'user' ? 'user' : 'assistant';
  const badgeLabel = role === 'user'
    ? 'YOU'
    : '<img src="/logo.png" alt="Orbital X" style="width: 13px; height: 13px; border-radius: 50%; object-fit: cover; box-shadow: 0 0 6px rgba(57, 197, 187, 0.5); vertical-align: middle; margin-right: 4px;" /> ORBITAL AGENT';
  const providerMeta = role === 'assistant'
    ? `<span class="ox-provider-meta">• ${escapeHtml(state.ai.provider)} (${escapeHtml(state.ai.model || 'default')})</span>`
    : '';
  const evidenceBadgeHtml = (role === 'assistant')
    ? renderEvidenceBadge(opts.calibration || { psi: 0.94, omegaLogic: 0.95, omegaEvidence: 0.93, label: 'Verified', icon: '✓', theme: 'success', assumptions: [], contradictions: [] })
    : '';

  const restoreBtnHtml = role === 'user'
    ? `<button class="btn-restore-checkpoint" title="Restore workspace snapshot to this turn">
        <span>↺</span>
        <span>Restore</span>
      </button>`
    : '';

  card.innerHTML = `
    <div class="timeline-card-header">
      <div class="ox-card-header-left" style="display: flex; align-items: center; gap: 6px;">
        <span class="timeline-author-badge ${badgeClass}">${badgeLabel}</span>
        ${providerMeta}
      ${evidenceBadgeHtml}
      </div>
      <div class="ox-card-header-right" style="display: flex; align-items: center; gap: 8px;">
        ${restoreBtnHtml}
        <span class="timeline-timestamp" data-timestamp="${msgTime}" style="font-size: 10px; color: var(--text-muted);">${relativeTime}</span>
      </div>
    </div>
    <div class="timeline-card-body"></div>
  `;

  if (role === 'user') {
    const turnKey = opts.turnKey || messageId;
    import('./state-machine.js').then(({ conversationTree }) => {
      const switcher = conversationTree?.renderBranchSwitcher?.(turnKey, opts.onSelectBranch);
      const right = card.querySelector('.ox-card-header-right');
      if (switcher && right) {
        right.prepend(switcher);
      }
    }).catch(() => {});
  }

  const restoreBtn = card.querySelector('.btn-restore-checkpoint');
  if (restoreBtn) {
    restoreBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const { showConfirmDialog } = await import('../services/dialogs.js');
      const ok = await showConfirmDialog(
        'Restore Checkpoint & Rewind',
        'Rollback all workspace files edited in this turn and later turns back to their pre-turn state, and rewind the chat timeline to this point?',
        'Rollback & Rewind',
        true
      );
      if (!ok) return;
      try {
        const ckptId = card.dataset.checkpointId || null;
        const { restoreToCheckpointAndRewindUI } = await import('./context-engine.js');
        if (ckptId) {
          await restoreToCheckpointAndRewindUI(ckptId, messageId);
        } else {
          // Fallback: find checkpoint matching messageId in persisted checkpoints
          const list = await invoke('list_turn_checkpoints').catch(() => []);
          const match = Array.isArray(list) ? list.find(c => c.message_id === messageId) : null;
          if (match?.checkpoint_id) {
            await restoreToCheckpointAndRewindUI(match.checkpoint_id, messageId);
          } else {
            const { rejectAllVfsFiles } = await import('../editor/monaco.js');
            await rejectAllVfsFiles();
            showToast('Workspace rolled back to checkpoint', 'success', 2500);
          }
        }
      } catch (err) {
        showToast(`Checkpoint restore failed: ${err}`, 'error', 3000);
      }
    });
  }

  const bodyEl = card.querySelector('.timeline-card-body');
  let display = text;
  if (opts.rawHtml) {
    bodyEl.innerHTML = text;
  } else {
    const extracted = role === 'assistant' ? extractThinking(text) : { thinking: null, display: text };
    display = extracted.display;
    renderThinkingSection(card, extracted.thinking);
    bodyEl.innerHTML = formatMarkdown(display);
    enhanceRenderedBody(bodyEl);
  }

  // Render attached screenshot & image gallery
  if (opts.images && Array.isArray(opts.images) && opts.images.length > 0) {
    const gallery = document.createElement('div');
    gallery.className = 'timeline-image-gallery';
    gallery.style.cssText = 'display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px;';
    for (const img of opts.images) {
      const src = img.startsWith('data:') ? img : `data:image/png;base64,${img}`;
      const imgEl = document.createElement('img');
      imgEl.src = src;
      imgEl.alt = 'Attached screenshot';
      imgEl.style.cssText = 'max-height: 160px; max-width: 240px; border-radius: 6px; border: 1px solid var(--border-subtle); object-fit: contain; cursor: pointer; transition: transform 0.15s ease; background: #000;';
      imgEl.title = 'Click to preview full size';
      imgEl.addEventListener('click', () => {
        const w = window.open('');
        if (w) {
          w.document.write(`<body style="margin:0;background:#0d1117;display:flex;align-items:center;justify-content:center;height:100vh;"><img src="${src}" style="max-width:95vw;max-height:95vh;object-fit:contain;border-radius:4px;box-shadow:0 8px 30px rgba(0,0,0,0.5);"/></body>`);
        }
      });
      gallery.appendChild(imgEl);
    }
    card.insertBefore(gallery, card.querySelector('.msg-action-bar') || null);
  }

  attachMessageActions(card, {
    role,
    messageId,
    getText: () => text,
    onEdit: role === 'user' ? () => beginEditUserMessage(messageId) : null,
    onRegenerate: role === 'assistant' ? () => regenerateFromAssistant(messageId) : null,
  });

  if (role === 'assistant' && !opts.rawHtml) {
    attachRunCommandChip(card, display);
  }

  host.appendChild(card);
  if (!opts.skipScroll && timeline) {
    if (role === 'user') {
      resetTimelineAutoScrollLock();
      card.scrollIntoView({ behavior: 'smooth' });
    } else if (!_timelineScrollLock.isUserScrolledUp && isPinnedNearBottom(timeline, 80)) {
      card.scrollIntoView({ behavior: 'smooth' });
    }
  }
  return messageId;
}

/**
 * Upsert a single pinned live Task Plan Card inside the active assistant turn.
 * Updates in place across repeated `update_task_plan` calls without duplicating cards.
 */
export function upsertTaskPlanCard({ title, tasks = [], turnCard = null } = {}) {
  const host = turnCard || document.getElementById('agent-timeline');
  if (!host || !Array.isArray(tasks) || tasks.length === 0) return null;

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const planId = 'active-task-plan';
  let card = host.querySelector(`[data-plan-card-id="${planId}"]`);
  const wasCollapsed = card?.dataset.collapsed === 'true';

  if (!card) {
    card = document.createElement('div');
    card.className = 'ox-task-plan-card';
    card.dataset.planCardId = planId;
    const bodyTarget = host.querySelector('.message-body') || host.querySelector('.msg-action-bar');
    if (host.classList?.contains('timeline-message') && bodyTarget) {
      host.insertBefore(card, bodyTarget);
    } else {
      host.appendChild(card);
    }
  }

  const completed = tasks.filter(t => t.status === 'completed').length;
  const total = tasks.length;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

  const iconFor = (status) => {
    if (status === 'completed') {
      return '<span class="ox-plan-icon is-completed" aria-label="completed"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>';
    }
    if (status === 'in_progress') {
      return '<span class="ox-plan-icon is-in-progress" aria-label="in progress"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9" stroke-opacity="0.25"/><path d="M12 3a9 9 0 0 1 9 9" stroke-linecap="round"/></svg></span>';
    }
    if (status === 'blocked') {
      return '<span class="ox-plan-icon is-blocked" aria-label="blocked"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span>';
    }
    return '<span class="ox-plan-icon is-pending" aria-label="pending"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/></svg></span>';
  };

  const rowsHtml = tasks.map((t) => {
    const status = esc(t.status || 'pending');
    const detailHtml = t.detail ? `<span class="ox-plan-row-detail">${esc(t.detail)}</span>` : '';
    return `<div class="ox-plan-row is-${status}">
      ${iconFor(t.status)}
      <div class="ox-plan-row-text">
        <span class="ox-plan-row-label">${esc(t.label)}</span>
        ${detailHtml}
      </div>
    </div>`;
  }).join('');

  card.dataset.collapsed = wasCollapsed ? 'true' : 'false';
  card.innerHTML = `
    <div class="ox-plan-hdr">
      <div class="ox-plan-title-wrap">
        <span class="ox-plan-title">${esc(title || 'Execution Plan')}</span>
        <span class="ox-plan-counter">${completed} / ${total} completed</span>
      </div>
      <button type="button" class="ox-plan-toggle" aria-expanded="${!wasCollapsed}" title="Toggle checklist">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="${wasCollapsed ? '9 18 15 12 9 6' : '6 9 12 15 18 9'}"/></svg>
      </button>
    </div>
    <div class="ox-plan-progress-track"><div class="ox-plan-progress-fill" style="width:${pct}%"></div></div>
    <div class="ox-plan-rows" style="display:${wasCollapsed ? 'none' : 'flex'}">${rowsHtml}</div>
  `;

  const toggleBtn = card.querySelector('.ox-plan-toggle');
  const rowsEl = card.querySelector('.ox-plan-rows');
  toggleBtn?.addEventListener('click', () => {
    const nextCollapsed = card.dataset.collapsed !== 'true';
    card.dataset.collapsed = nextCollapsed ? 'true' : 'false';
    if (rowsEl) rowsEl.style.display = nextCollapsed ? 'none' : 'flex';
    toggleBtn.setAttribute('aria-expanded', String(!nextCollapsed));
    const poly = toggleBtn.querySelector('polyline');
    if (poly) poly.setAttribute('points', nextCollapsed ? '9 18 15 12 9 6' : '6 9 12 15 18 9');
  });

  return card;
}

/**
 * Apple-HIG / Claude-Code-grade Parallel Subagents Cluster Card.
 * Live updates per worker lane during execution and persists into timelineItems.
 */
export function createParallelSubagentCluster({
  clusterId,
  goal = '',
  tasks = [],
  turnCard = null,
} = {}) {
  const host = turnCard || document.getElementById('agent-timeline');
  if (!host) return null;

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const card = document.createElement('div');
  card.className = 'ox-subagent-cluster is-running';
  card.dataset.clusterId = clusterId || ('cluster_' + Date.now());
  card.dataset.collapsed = 'false';

  const bodyTarget = host.querySelector('.message-body') || host.querySelector('.msg-action-bar');
  if (host.classList?.contains('timeline-message') && bodyTarget) {
    host.insertBefore(card, bodyTarget);
  } else {
    host.appendChild(card);
  }

  const startedAt = Date.now();
  const stateMap = new Map();
  for (const t of tasks) {
    stateMap.set(t.id, {
      id: t.id,
      role: t.role || 'Explorer',
      prompt: String(t.prompt || ''),
      model: t.model || '',
      status: 'queued', // 'queued' | 'running' | 'completed' | 'error' | 'cancelled'
      activity: 'Queued in worker pool…',
      toolCount: 0,
      durationMs: 0,
      filesInspected: Array.isArray(t.fileScope) ? [...t.fileScope] : [],
      summary: '',
      ramChunkIds: [],
      expanded: false,
    });
  }

  let clusterStatus = 'running'; // 'running' | 'completed' | 'partial' | 'cancelled'
  let savedVramTokens = 0;

  const roleBadgeCls = (role) => {
    const r = String(role || '').toLowerCase();
    if (r.includes('security')) return 'is-security';
    if (r.includes('architect')) return 'is-architect';
    if (r.includes('writer')) return 'is-writer';
    if (r.includes('test')) return 'is-test';
    return 'is-explorer';
  };

  const laneStatusIcon = (st) => {
    if (st === 'completed') {
      return '<span class="ox-sa-dot is-completed" title="Completed" aria-label="Completed"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>';
    }
    if (st === 'error') {
      return '<span class="ox-sa-dot is-error" title="Error" aria-label="Error"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg></span>';
    }
    if (st === 'cancelled') {
      return '<span class="ox-sa-dot is-cancelled" title="Cancelled" aria-label="Cancelled"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg></span>';
    }
    if (st === 'running') {
      return '<span class="ox-sa-dot is-running" title="Running" aria-label="Running"><span></span></span>';
    }
    return '<span class="ox-sa-dot is-queued" title="Queued" aria-label="Queued"><span></span></span>';
  };

  const render = () => {
    const total = tasks.length;
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    const doneCount = Array.from(stateMap.values()).filter(l => l.status === 'completed').length;
    const isCollapsed = card.dataset.collapsed === 'true';

    let headerLabel = `Running ${total} Parallel Subagents…`;
    if (clusterStatus === 'completed') headerLabel = `Completed ${doneCount} / ${total} Parallel Subagents`;
    else if (clusterStatus === 'partial') headerLabel = `Finished ${total} Subagents (${doneCount} succeeded)`;
    else if (clusterStatus === 'cancelled') headerLabel = `Stopped Parallel Subagents (${doneCount} / ${total})`;

    card.className = `ox-subagent-cluster is-${clusterStatus}`;
    const vramBadge = savedVramTokens > 0
      ? `<span class="ox-sa-vram-pill" title="Isolated into Rust RAM pool instead of main VRAM">~${Number(savedVramTokens).toLocaleString()} tok saved</span>`
      : '';

    const lanesHtml = Array.from(stateMap.values()).map((lane) => {
      const promptShort = lane.prompt.length > 92 ? `${lane.prompt.slice(0, 89)}…` : lane.prompt;
      const filesHtml = lane.filesInspected.length > 0
        ? `<div class="ox-sa-files">${lane.filesInspected.slice(0, 8).map(f => `<code>${esc(String(f).split(/[\\/]/).slice(-2).join('/'))}</code>`).join('')}${lane.filesInspected.length > 8 ? `<span class="ox-sa-more">+${lane.filesInspected.length - 8} more</span>` : ''}</div>`
        : '';
      const drawerBody = lane.summary
        ? `<pre class="ox-sa-summary">${esc(lane.summary)}</pre>`
        : `<div class="ox-sa-empty-note">${lane.status === 'running' || lane.status === 'queued' ? 'Collecting synthesis in isolated context window…' : 'No written synthesis returned.'}</div>`;
      return `
        <div class="ox-sa-lane is-${esc(lane.status)}" data-lane-id="${esc(lane.id)}">
          <button type="button" class="ox-sa-lane-hdr" aria-expanded="${lane.expanded ? 'true' : 'false'}">
            ${laneStatusIcon(lane.status)}
            <span class="ox-sa-role ${roleBadgeCls(lane.role)}">${esc(lane.role)}</span>
            <span class="ox-sa-title-col">
              <span class="ox-sa-objective">${esc(promptShort)}</span>
              <span class="ox-sa-ticker" aria-live="polite">${esc(lane.activity)}</span>
            </span>
            <span class="ox-sa-lane-right">
              ${lane.model ? `<span class="ox-sa-model-tag">${esc(lane.model)}</span>` : ''}
              <span class="ox-sa-chev">${lane.expanded ? '▾' : '▸'}</span>
            </span>
          </button>
          <div class="ox-sa-drawer" style="display:${lane.expanded ? 'block' : 'none'}">
            <div class="ox-sa-drawer-meta">
              <span>Status: <strong>${esc(lane.status)}</strong></span>
              <span>Tools: <strong>${lane.toolCount}</strong></span>
              ${lane.durationMs ? `<span>Duration: <strong>${lane.durationMs < 1000 ? `${lane.durationMs}ms` : `${(lane.durationMs / 1000).toFixed(1)}s`}</strong></span>` : ''}
              ${lane.ramChunkIds.length ? `<span>RAM Pages: <strong>${lane.ramChunkIds.length}</strong></span>` : ''}
            </div>
            ${filesHtml}
            ${drawerBody}
          </div>
        </div>`;
    }).join('');

    card.innerHTML = `
      <div class="ox-sa-hdr">
        <div class="ox-sa-hdr-left">
          <span class="ox-sa-cluster-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="M12 7.5v4.5M12 12l-5.5 5M12 12l5.5 5"/></svg>
          </span>
          <div class="ox-sa-hdr-titles">
            <span class="ox-sa-hdr-title">${esc(headerLabel)}</span>
            ${goal ? `<span class="ox-sa-hdr-goal">${esc(goal)}</span>` : ''}
          </div>
        </div>
        <div class="ox-sa-hdr-right">
          ${vramBadge}
          <span class="ox-sa-elapsed">${elapsedSec}s</span>
          <button type="button" class="ox-sa-cluster-toggle" aria-expanded="${!isCollapsed}" title="Toggle subagent tree">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="${isCollapsed ? '9 18 15 12 9 6' : '6 9 12 15 18 9'}"/></svg>
          </button>
        </div>
      </div>
      <div class="ox-sa-lanes" style="display:${isCollapsed ? 'none' : 'flex'}">${lanesHtml}</div>
    `;

    card.querySelector('.ox-sa-cluster-toggle')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const next = card.dataset.collapsed !== 'true';
      card.dataset.collapsed = next ? 'true' : 'false';
      render();
    });

    card.querySelectorAll('.ox-sa-lane-hdr').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const laneEl = btn.closest('.ox-sa-lane');
        const laneId = laneEl?.dataset.laneId;
        const lane = laneId ? stateMap.get(laneId) : null;
        if (lane) {
          lane.expanded = !lane.expanded;
          render();
        }
      });
    });
  };

  render();
  const timerId = setInterval(() => {
    if (clusterStatus !== 'running') {
      clearInterval(timerId);
      return;
    }
    const elapsedEl = card.querySelector('.ox-sa-elapsed');
    if (elapsedEl) {
      elapsedEl.textContent = `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
    }
  }, 100);

  return {
    card,
    updateLane(laneId, patch = {}) {
      const lane = stateMap.get(laneId);
      if (!lane) return;
      Object.assign(lane, patch);
      if (typeof patch.savedTokensDelta === 'number' && patch.savedTokensDelta > 0) {
        savedVramTokens += patch.savedTokensDelta;
      }
      render();
    },
    finish({ status = 'completed', totalSavedTokens = null } = {}) {
      clearInterval(timerId);
      clusterStatus = status;
      if (typeof totalSavedTokens === 'number') savedVramTokens = totalSavedTokens;
      render();
    },
    snapshot() {
      return {
        type: 'subagent_cluster',
        clusterId: card.dataset.clusterId,
        goal,
        status: clusterStatus,
        elapsedMs: Date.now() - startedAt,
        savedVramTokens,
        lanes: Array.from(stateMap.values()).map(l => ({
          id: l.id,
          role: l.role,
          prompt: l.prompt.slice(0, 260),
          model: l.model,
          status: l.status,
          activity: l.activity,
          toolCount: l.toolCount,
          durationMs: l.durationMs,
          filesInspected: (l.filesInspected || []).slice(0, 16),
          summary: String(l.summary || '').slice(0, 2560),
          ramChunkIds: l.ramChunkIds || [],
        })),
      };
    },
  };
}

export function renderRehydratedSubagentCluster(ev) {
  if (!ev || !Array.isArray(ev.lanes)) return null;
  const host = document.createElement('div');
  const cluster = createParallelSubagentCluster({
    clusterId: ev.clusterId || ('rehydrated_' + Date.now()),
    goal: ev.goal || '',
    tasks: ev.lanes.map(l => ({
      id: l.id,
      role: l.role,
      prompt: l.prompt,
      model: l.model,
      fileScope: l.filesInspected || [],
    })),
    turnCard: host,
  });
  if (!cluster) return null;
  for (const l of ev.lanes) {
    cluster.updateLane(l.id, {
      status: l.status || 'completed',
      activity: l.activity || `Done · ${l.toolCount || 0} tool calls`,
      toolCount: l.toolCount || 0,
      durationMs: l.durationMs || 0,
      filesInspected: l.filesInspected || [],
      summary: l.summary || '',
      ramChunkIds: l.ramChunkIds || [],
      expanded: false,
    });
  }
  cluster.finish({ status: ev.status || 'completed', totalSavedTokens: ev.savedVramTokens || 0 });
  const elapsedEl = cluster.card.querySelector('.ox-sa-elapsed');
  if (elapsedEl && ev.elapsedMs) {
    elapsedEl.textContent = `${(ev.elapsedMs / 1000).toFixed(1)}s`;
  }
  return cluster.card;
}


