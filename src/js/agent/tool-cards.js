import { state, persistState, isOllamaModelInstalled } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { openDiffModal } from '../editor/monaco.js';
import { updateTaskState, persistPlanState, calculateProgress } from '../services/orchestrator.js';
import { renderEvidenceBadge } from '../services/evidence-engine.js';
import { runtimeState, shortenPath } from './context-engine.js';
import { escapeHtml, formatMarkdown, renderSideBySideDiff, sessionToolTally } from './stream-renderer.js';
import { linkifyEscapedText, bindFileLineLinks } from '../utils/linkifier.js';

let liveActivityStartTime = null;
let liveActivityTimerId = null;

const _tcHooks = {};
export function registerToolCardHooks(hooks) {
  Object.assign(_tcHooks, hooks);
}
function executePlanPhases(...a) { return _tcHooks.executePlanPhases?.(...a); }
function revisePlan(...a) { return _tcHooks.revisePlan?.(...a); }
function cancelPlan(...a) { return _tcHooks.cancelPlan?.(...a); }
function getModeDisplayName(...a) { return _tcHooks.getModeDisplayName?.(...a); }
function updateStatusBarAgentStatus(...a) { return _tcHooks.updateStatusBarAgentStatus?.(...a); }

export const activeBashCards = new Map();
let bashListenerWired = false;
export function ensureLiveBashListener() {
  if (bashListenerWired) return;
  bashListenerWired = true;
  const handleChunk = (ev) => {
    const p = ev?.payload;
    if (!p) return;
    const card = (p.call_id && activeBashCards.get(p.call_id)) || activeBashCards.get(p.command);
    if (!card) return;
    if (!p.done && p.chunk) {
      card.appendOutput(p.chunk);
    } else if (p.done) {
      card.finish({
        exitCode: p.exit_code ?? 0,
        durationMs: p.duration_ms ?? null,
        success: p.success !== false,
      });
      if (p.call_id) activeBashCards.delete(p.call_id);
      if (p.command) activeBashCards.delete(p.command);
    }
  };
  if (window.__TAURI__?.event?.listen) {
    window.__TAURI__.event.listen('agent-bash-chunk', handleChunk).catch(() => { bashListenerWired = false; });
  } else {
    import('@tauri-apps/api/event')
      .then((mod) => mod.listen('agent-bash-chunk', handleChunk))
      .catch(() => { bashListenerWired = false; });
  }
}

// ==========================================================================
// Orbital X — Flagship Tool Cards, Recon Clusters & Bash Stream (tool-cards.js)
// ==========================================================================

const RECON_TOOLS = new Set([
  'read_file',
  'read_file_lines',
  'search_files',
  'search_codebase_index',
  'list_dir',
  'list_files',
  'find_symbol',
  'query_code_graph',
  'get_project_structure',
  'list_skills',
  'read_skill',
  'get_diagnostics',
]);

export function isReconTool(name) {
  return RECON_TOOLS.has(name);
}

/**
 * Collapses consecutive read-only reconnaissance calls into a single-line
 * Claude Code-style summary pill (`Explored 7 files · 3 symbols ▾`).
 */
export class ReconCluster {
  constructor(parentEl, escapeHtml) {
    this.parentEl = parentEl;
    this.escapeHtml = escapeHtml;
    this.items = [];
    this.rootEl = null;
    this.expanded = false;
  }

  add(toolName, args = {}) {
    const label = args.path || args.file_path || args.query || args.symbol || args.name || args.directory || '.';
    this.items.push({ toolName, label: String(label) });
    this._render();
  }

  reset() {
    this.rootEl = null;
    this.items = [];
  }

  _render() {
    if (!this.parentEl) return;
    if (!this.rootEl) {
      this.rootEl = document.createElement('div');
      this.rootEl.className = 'ox-recon-cluster';
      this.parentEl.appendChild(this.rootEl);
    }

    let fileCount = 0;
    let searchCount = 0;
    for (const it of this.items) {
      if (it.toolName.includes('read') || it.toolName.includes('list')) fileCount++;
      else searchCount++;
    }

    const parts = [];
    if (fileCount > 0) parts.push(`${fileCount} file${fileCount === 1 ? '' : 's'}`);
    if (searchCount > 0) parts.push(`${searchCount} search${searchCount === 1 ? '' : 'es'}`);
    const summary = `Explored ${parts.join(' · ') || `${this.items.length} items`}`;

    this.rootEl.innerHTML = `
      <button type="button" class="ox-recon-pill" aria-expanded="${this.expanded}">
        <span class="ox-recon-icon">🔍</span>
        <span class="ox-recon-summary">${this.escapeHtml(summary)}</span>
        <span class="ox-recon-chevron">${this.expanded ? '▴' : '▾'}</span>
      </button>
      <div class="ox-recon-details" style="display: ${this.expanded ? 'flex' : 'none'};">
        ${this.items
          .map(
            (it) =>
              `<div class="ox-recon-row"><span class="ox-recon-tool">${this.escapeHtml(it.toolName)}</span><code>${this.escapeHtml(it.label)}</code></div>`
          )
          .join('')}
      </div>
    `;

    this.rootEl.querySelector('.ox-recon-pill')?.addEventListener('click', () => {
      this.expanded = !this.expanded;
      this._render();
    });
  }
}

/**
 * Live streaming Bash / Terminal execution card inside the chat turn.
 */
export class BashStreamCard {
  constructor(parentEl, command, escapeHtml, { callId = null, onKill, onBackground } = {}) {
    this.escapeHtml = escapeHtml;
    this.command = command;
    this.callId = callId;
    this.startedAt = Date.now();
    this.onKill = onKill;
    this.onBackground = onBackground;
    this.el = document.createElement('div');
    this.el.className = 'ox-bash-card running';
    this.el.innerHTML = `
      <div class="ox-bash-header">
        <span class="ox-bash-prompt">$</span>
        <code class="ox-bash-cmd">${escapeHtml(command)}</code>
        <span class="ox-bash-meta"><span class="ox-pulse-dot"></span>Running…</span>
        <div class="ox-bash-actions">
          <button type="button" class="ox-bash-btn" data-action="copy" title="Copy command output">Copy</button>
          ${onBackground ? '<button type="button" class="ox-bash-btn" data-action="bg" title="Move to background">Background</button>' : ''}
          ${onKill ? '<button type="button" class="ox-bash-btn danger" data-action="kill" title="Abort command">Kill</button>' : ''}
        </div>
      </div>
      <pre class="ox-bash-output"></pre>
    `;
    parentEl?.appendChild(this.el);

    this.outputEl = this.el.querySelector('.ox-bash-output');
    this.metaEl = this.el.querySelector('.ox-bash-meta');
    this._rawOutput = '';

    this.el.querySelector('[data-action="copy"]')?.addEventListener('click', () => {
      navigator.clipboard?.writeText(this._rawOutput || command).catch(() => {});
    });
    this.el.querySelector('[data-action="bg"]')?.addEventListener('click', () => this.onBackground?.());
    this.el.querySelector('[data-action="kill"]')?.addEventListener('click', () => this.onKill?.());
  }

  appendOutput(text) {
    if (!text) return;
    this._rawOutput += text;
    if (this.outputEl) {
      this.outputEl.textContent = this._truncateHeadTail(this._rawOutput, 4500);
      this.outputEl.scrollTop = this.outputEl.scrollHeight;
    }
  }

  finish({ stdout = '', stderr = '', exitCode = 0, durationMs = null, success = true }) {
    const combined = [stdout, stderr].filter(Boolean).join('\n');
    if (combined) this._rawOutput = combined;
    if (this.outputEl) {
      this.outputEl.textContent = this._truncateHeadTail(this._rawOutput || '(no output)', 5000);
    }
    this.el.classList.remove('running');
    this.el.classList.add(success ? 'success' : 'error');
    const ms = durationMs ?? (Date.now() - this.startedAt);
    const sec = (ms / 1000).toFixed(2);
    if (this.metaEl) {
      this.metaEl.innerHTML = `<span class="ox-exit-badge ${success ? 'ok' : 'err'}">exit ${exitCode ?? '?'}</span> <span>${sec}s</span>`;
    }
    this.el.querySelector('[data-action="kill"]')?.remove();
    this.el.querySelector('[data-action="bg"]')?.remove();
  }

  _truncateHeadTail(text, maxChars) {
    if (text.length <= maxChars) return text;
    const head = text.slice(0, Math.floor(maxChars * 0.45));
    const tail = text.slice(-Math.floor(maxChars * 0.45));
    const omitted = text.length - head.length - tail.length;
    return `${head}\n\n… [${omitted} chars truncated] …\n\n${tail}`;
  }
}

/**
 * Live Todo / Execution Plan Checklist card.
 */
export function renderLiveTodoChecklist(containerEl, plan, escapeHtml) {
  if (!containerEl || !plan || !Array.isArray(plan.tasks)) return;
  const doneCount = plan.tasks.filter(t => t.status === 'completed').length;
  containerEl.innerHTML = `
    <div class="ox-todo-card">
      <div class="ox-todo-header">
        <span class="ox-todo-title">Execution Plan</span>
        <span class="ox-todo-progress">${doneCount} / ${plan.tasks.length}</span>
      </div>
      <div class="ox-todo-list">
        ${plan.tasks
          .map((t) => {
            const st = t.status || 'pending';
            const icon = st === 'completed' ? '✓' : (st === 'in_progress' ? '→' : '○');
            return `<div class="ox-todo-row ${st}"><span class="ox-todo-mark">${icon}</span><span class="ox-todo-text">${escapeHtml(t.title || t.objective || t.id)}</span></div>`;
          })
          .join('')}
      </div>
    </div>
  `;
}


export function pickRoutedModel(prompt) {
  const installed = Array.isArray(state.ai?._installedOllamaModels) ? state.ai._installedOllamaModels : null;
  const isValidOllamaCandidate = (m) => Boolean(m) && (!installed || installed.length === 0 || isOllamaModelInstalled(m, installed));

  // If Auto / Speculative streaming is enabled in Ollama, dynamically route between valid installed draft & verifier
  if (state.ai.speculative?.enabled && state.ai.provider === 'ollama') {
    const p = (prompt || '').toLowerCase();
    const isHeavy = ['write', 'fix', 'implement', 'refactor', 'test', 'architecture', 'build', 'create', 'audit', 'patch', 'review'].some(w => p.includes(w));
    if (isHeavy) {
      if (isValidOllamaCandidate(state.ai.speculative.verifierModel)) {
        return state.ai.speculative.verifierModel;
      }
      return null; // Fall back to active state.ai.model — never dispatch an uninstalled verifierModel
    }
    if (isValidOllamaCandidate(state.ai.speculative.draftModel)) {
      return state.ai.speculative.draftModel;
    }
    return null;
  }

  const routing = state.ai.smartRouting;
  if (!routing || !routing.enabled || state.ai.provider !== 'ollama') return null;
  const p = (prompt || '').toLowerCase();
  const explainWords = ['explain', 'why', 'how does', 'review', 'understand', 'reason', 'think', 'compare', 'design', 'architecture', 'plan'];
  const codeWords = ['write', 'fix', 'implement', 'refactor', 'add', 'create', 'update', 'patch', 'change', 'build', 'test'];
  const quickWords = ['list', 'what is', 'find', 'where', 'show', 'status'];

  let target = null;
  if (explainWords.some(w => p.includes(w))) target = routing.explainModel;
  else if (codeWords.some(w => p.includes(w))) target = routing.codeModel;
  else if (quickWords.some(w => p.includes(w))) target = routing.fastModel;
  else target = routing.codeModel;
  if (target && target !== state.ai.model && isValidOllamaCandidate(target)) return target;
  return null;
}

// ---------------------------------------------------------------------------
// I9: debug cards
// ---------------------------------------------------------------------------


export function renderRichToolResult(toolCall, result) {
  // The most recent tool box belongs to this call — find it and enrich its body
  const boxes = document.querySelectorAll('.tool-box');
  const box = boxes[boxes.length - 1];
  if (!box || !result || typeof result !== 'object' || result.error) return;

  const body = box.querySelector('.tool-box-body');
  if (!body) return;
  const args = toolCall.arguments || {};
  const name = toolCall.name;
  let html = '';

  const esc10 = (txt) => escapeHtml(String(txt || '').split('\n').slice(0, 10).join('\n'));

  try {
    if (name === 'spawn_parallel_subagents') {
      const done = Number(result.completedCount || 0);
      const total = Number(result.totalTasks || (result.workers || []).length || 0);
      const saved = Number(result.savedVramTokens || 0);
      body.innerHTML = `<div style="font-size:11px;color:var(--text-secondary);display:flex;justify-content:space-between;gap:8px;padding:3px 0;">
        <span>Parallel Subagents: <strong>${done} / ${total} completed</strong></span>
        ${saved > 0 ? `<span style="color:#9bb5ff;">~${saved.toLocaleString()} VRAM tok saved</span>` : ''}
      </div>`;
      return;
    }
    if (name && name.startsWith('mcp__')) {
      const textParts = Array.isArray(result.content)
        ? result.content.map((c) => c?.text || (c?.resource?.text) || JSON.stringify(c)).filter(Boolean).join('\n')
        : JSON.stringify(result, null, 2);
      const preview = textParts.length > 2000 ? `${textParts.slice(0, 2000)}\n... [truncated]` : textParts;
      body.innerHTML = `<div style="display:flex;flex-direction:column;gap:8px;font-size:11px;">
        <div><div style="font-size:10px;color:var(--text-muted);margin-bottom:3px;">INPUT ARGUMENTS</div><pre style="margin:0;white-space:pre-wrap;word-break:break-word;">${escapeHtml(JSON.stringify(args, null, 2))}</pre></div>
        <div><div style="font-size:10px;color:var(--text-muted);margin-bottom:3px;">MCP OUTPUT</div><pre style="margin:0;white-space:pre-wrap;word-break:break-word;max-height:220px;overflow-y:auto;">${escapeHtml(preview)}</pre></div>
      </div>`;
      return;
    }
    if (result.staged_in_vfs || name === 'vfs_shadow_write') {
      const diff = result.diff;
      const ckpt = result.checkpoint_id || '';
      html = `<div style="font-size: 11px; padding: 4px 0;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
          <div>
            <span style="color: var(--accent-orange); font-weight: 600;">⚡ Staged in VFS Shadow Memory</span>
            ${ckpt ? `<span style="color: var(--text-muted); font-size: 10px;"> (${escapeHtml(ckpt)})</span>` : ''}
            <div style="font-size: 10px; color: var(--text-muted); margin-top: 2px;">
              ${diff ? `<span style="color: var(--accent-green);">+${diff.additions}</span> <span style="color: var(--accent-red);">-${diff.deletions}</span> · ` : ''}
              <span>${escapeHtml(result.path || args.path || '')}</span>
            </div>
          </div>
          <div style="display: flex; gap: 6px;">
            ${diff ? `<button class="btn-preview-vfs-diff" style="font-size: 10.5px; padding: 3px 8px; background: var(--accent-blue); color: #fff; border: none; border-radius: 4px; cursor: pointer;">Preview Diff</button>` : ''}
            <button class="btn-commit-vfs" style="font-size: 10.5px; padding: 3px 8px; background: var(--accent-green); color: #fff; border: none; border-radius: 4px; cursor: pointer;">Commit</button>
            <button class="btn-discard-vfs" style="font-size: 10.5px; padding: 3px 8px; background: transparent; color: var(--accent-red); border: 1px solid var(--accent-red); border-radius: 4px; cursor: pointer;">Discard</button>
          </div>
        </div>
      </div>`;
      setTimeout(() => {
        box.querySelector('.btn-preview-vfs-diff')?.addEventListener('click', async () => {
          const { previewVfsDiff } = await import('../editor/monaco.js');
          previewVfsDiff(diff);
        });
        box.querySelector('.btn-commit-vfs')?.addEventListener('click', async () => {
          const { commitVfsAll } = await import('../services/tauri.js');
          await commitVfsAll();
          const { updateVfsStatusIndicator } = await import('../app.js');
          updateVfsStatusIndicator();
        });
        box.querySelector('.btn-discard-vfs')?.addEventListener('click', async () => {
          const { rollbackVfsAll } = await import('../services/tauri.js');
          await rollbackVfsAll();
          const { updateVfsStatusIndicator } = await import('../app.js');
          updateVfsStatusIndicator();
        });
      }, 50);
    } else if (name === 'write_file' || name === 'patch_file' || name === 'edit_symbol_body') {
      const diff = String(result.diff_unified || '');
      const ckpt = result.checkpoint_id ? ` · ckpt: ${escapeHtml(result.checkpoint_id)}` : '';
      if (diff) {
        html = renderSideBySideDiff(diff, args.path || '');
      } else {
        html = `<div style="font-size: 10px; color: var(--accent-green);">✓ Written successfully${ckpt}</div>`;
      }
    } else if (name === 'vfs_commit') {
      html = `<div style="font-size: 10.5px; color: var(--accent-green); font-weight: 500;">✓ Committed ${result.committed_count || 1} file(s) to physical disk (backup: <code>${escapeHtml(result.backup_path || '')}</code>)</div>`;
    } else if (name === 'vfs_create_checkpoint' || name === 'vfs_checkpoint') {
      html = `<div style="font-size: 10.5px; color: var(--accent-cyan);">📌 Checkpoint created: <code>${escapeHtml(result.id || '')}</code> — ${escapeHtml(result.description || '')}</div>`;
    } else if (name === 'vfs_rollback') {
      html = `<div style="font-size: 10.5px; color: var(--accent-orange);">⏪ Rollback executed successfully (${result.checkpoint_id ? `checkpoint ${escapeHtml(result.checkpoint_id)}` : 'all uncommitted changes'})</div>`;
    } else if (name === 'run_diagnostics' || name === 'run_compiler_diagnostics') {
      const clean = result.clean !== false;
      const count = result.error_count ?? (result.diagnostics?.length || 0);
      const isLoop = result.loop_detected;
      html = `<div style="font-size: 10px;">
        <span style="color:${clean ? 'var(--accent-green)' : 'var(--accent-red)'}; font-weight: 600;">${clean ? '✓ Compiler Build Clean' : `✗ ${count} Compiler Error${count === 1 ? '' : 's'}`}</span>
        ${isLoop ? '<span style="color: var(--accent-red); margin-left: 6px; font-weight: 700;">[RECURSIVE LOOP BREAKER ACTIVE]</span>' : ''}
      </div>`;
    } else if (name === 'run_project_tests') {
      const ok = result.passed === true;
      const sum = result.summary || {};
      const total = sum.total ?? 0;
      const failedCount = sum.failed_count ?? (Array.isArray(result.failures) ? result.failures.length : 0);
      const passedCount = sum.passed_count ?? Math.max(0, total - failedCount);
      const dur = sum.duration_ms ?? 0;
      const fw = String(result.framework || 'auto').toUpperCase();
      const failures = Array.isArray(result.failures) ? result.failures : [];
      const badgeLabel = ok
        ? `✓ All ${total || passedCount} Tests Passed`
        : `✕ ${failedCount} of ${total || failedCount} Tests Failed`;

      const failureRows = failures.map((f, idx) => {
        const fp = f.file_path || '';
        const ln = f.line_number || 1;
        const locHtml = fp
          ? `<a href="#" class="ox-test-loc" data-path="${esc10(fp)}" data-line="${ln}">${esc10(fp)}:${ln}</a>`
          : '';
        const diffHtml = (f.expected != null || f.actual != null)
          ? `<div class="ox-test-diff">
              ${f.expected != null ? `<div><span class="ox-diff-exp">Expected:</span> <code>${esc10(f.expected)}</code></div>` : ''}
              ${f.actual != null ? `<div><span class="ox-diff-act">Actual:</span> <code>${esc10(f.actual)}</code></div>` : ''}
            </div>`
          : '';
        return `<div class="ox-test-fail-item">
          <div class="ox-test-fail-hdr">
            <span>${idx + 1}. ${esc10(f.test_name || 'Test failure')}</span>
            ${locHtml}
          </div>
          ${diffHtml}
          ${f.error_message ? `<pre class="ox-test-err-pre">${esc10(f.error_message)}</pre>` : ''}
        </div>`;
      }).join('');

      html = `<div class="ox-test-card ${ok ? 'is-pass' : 'is-fail'}">
        <div class="ox-test-header">
          <span class="ox-test-badge ${ok ? 'is-pass' : 'is-fail'}">${badgeLabel}</span>
          <span class="ox-test-fw">${esc10(fw)}</span>
          <span class="ox-test-dur">${dur}ms</span>
        </div>
        ${failures.length > 0 ? `<details open class="ox-test-details"><summary>Failure Details (${failures.length})</summary>${failureRows}</details>` : ''}
        ${result.error ? `<div style="color: var(--accent-red); font-size: 10px; margin-top: 4px;">${esc10(result.error)}</div>` : ''}
      </div>`;

      // Bind clickable file:line links to open directly in Monaco
      setTimeout(() => {
        document.querySelectorAll('.ox-test-loc:not([data-bound])').forEach(el => {
          el.dataset.bound = '1';
          el.addEventListener('click', async (ev) => {
            ev.preventDefault();
            const p = el.dataset.path;
            const l = parseInt(el.dataset.line || '1', 10);
            if (!p) return;
            try {
              const fd = await invoke('read_file', { path: p });
              const { openFileInTab, revealLineInEditor } = await import('../editor/monaco.js');
              openFileInTab(fd);
              revealLineInEditor?.(p, l);
            } catch (_) {}
          });
        });
      }, 20);
    } else if (name === 'rename_symbol_workspace') {
      const refs = result.totalOccurrences ?? result.total_occurrences ?? 0;
      const filesCnt = result.filesAffected ?? result.files_affected ?? 0;
      const lspTag = (result.usedLsp || result.used_lsp) ? ' · LSP' : '';
      const fList = Array.isArray(result.files) ? result.files.slice(0, 6) : [];
      const pills = fList.map(f => `<span style="display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:4px;background:rgba(255,255,255,0.05);font-size:10px;"><code>${esc10((f.filePath || f.file_path || '').split(/[/\\]/).pop())}</code> (${f.occurrencesCount ?? f.occurrences_count ?? 1})</span>`).join(' ');
      html = `<div style="font-size: 10.5px;">
        <span style="color: var(--accent-green); font-weight: 600;">✓ Renamed <code>${esc10(result.oldName || result.old_name || '')}</code> → <code>${esc10(result.newName || result.new_name || '')}</code></span>
        <span style="color: var(--text-muted); margin-left: 6px;">${refs} ref${refs === 1 ? '' : 's'} across ${filesCnt} file${filesCnt === 1 ? '' : 's'}${lspTag} (staged in VFS)</span>
        ${pills ? `<div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px;">${pills}</div>` : ''}
      </div>`;
    } else if (name === 'run_command' || name === 'run_tests' || name === 'get_diagnostics' || name === 'validate_changes') {
      const ok = result.success !== false;
      const isSandboxBlocked = result.sandbox_blocked || (result.stderr && result.stderr.includes('[SANDBOX VIOLATION]'));
      const output = result.output || result.stdout || (result.checks ? result.checks.map(c => `${c.check}: ${c.success ? 'ok' : 'FAIL'}`).join('\n') : '');
      const alertHtml = isSandboxBlocked
        ? `<div class="sandbox-violation-alert" style="background: rgba(255, 69, 58, 0.12); border: 1px solid var(--accent-red); border-radius: var(--radius-sm); padding: 5px 8px; margin-top: 5px; color: var(--accent-red); font-size: 10px; font-weight: 500;">
            🛡️ <strong>Sandbox Security Violation:</strong> ${esc10(result.stderr || 'Command was blocked by the isolated workspace sandbox.')}
          </div>`
        : '';
      html = `<div style="font-size: 10px;">
        <span style="color:${ok ? 'var(--accent-green)' : 'var(--accent-red)'};">${ok ? '✓' : '✗'} exit ${result.exit_code ?? (ok ? 0 : 1)}</span>
        ${result.duration_ms ? `<span style="color: var(--text-muted);"> · ${result.duration_ms}ms</span>` : ''}
        ${alertHtml}
        ${output ? `<pre class="ox-tool-pre-links" style="margin-top: 4px; max-height: 90px; overflow: auto; white-space: pre-wrap; font-size: 9.5px; font-family: var(--font-mono); color: var(--text-secondary); background: rgba(0,0,0,0.2); border-radius: 4px; padding: 4px;">${linkifyEscapedText(esc10(output))}</pre>` : ''}
      </div>`;
      setTimeout(async () => {
        try {
          const { openFileInTab, revealLineInEditor } = await import('../editor/monaco.js');
          document.querySelectorAll('.ox-tool-pre-links').forEach(pre => {
            bindFileLineLinks(pre, invoke, openFileInTab, revealLineInEditor, showToast);
          });
        } catch (_) {}
      }, 20);
      if (isSandboxBlocked) {
        showToast('Sandbox Alert: Command blocked by Isolation Policy', 'error', 3500);
      }
    } else if (name === 'isolation_stage_write') {
      html = `<div style="font-size: 10px; color: var(--accent-cyan);">🛡️ Staged in Sandbox: <code>${escapeHtml(args.path || '')}</code></div>`;
    } else if (name === 'isolation_validate_staged') {
      const valid = result.is_valid !== false;
      html = `<div style="font-size: 10px; color: ${valid ? 'var(--accent-green)' : 'var(--accent-red)'};">${valid ? '✓ Sandbox Safety Passed' : '✗ Sandbox Safety Violations Detected'} (${result.violations?.length || 0} violations)</div>`;
    } else if (name === 'search_files') {
      const files = new Set((result || []).map(r => r.file));
      const top = (result || []).slice(0, 3).map(r => `<div style="font-family: var(--font-mono); font-size: 9.5px;">${escapeHtml(r.file)}:${r.line ?? ''} <span style="color: var(--text-muted);">${escapeHtml(String(r.snippet || '').slice(0, 60))}</span></div>`).join('');
      html = `<div style="font-size: 10px;">${result.length} matches in ${files.size} files</div>${top}`;
    } else if (name === 'read_file' || name === 'read_file_lines') {
      const content = result.content || '';
      const preview = content.split('\n').slice(0, 3).map(l => escapeHtml(l)).join('\n');
      html = `<div style="font-size: 10px; color: var(--text-muted);">${escapeHtml(args.path || '')} · ${(result.total_lines || content.split('\n').length)} lines</div>
        <pre style="margin-top: 3px; max-height: 60px; overflow: hidden; font-size: 9.5px; font-family: var(--font-mono); color: var(--text-secondary); white-space: pre-wrap;">${preview}…</pre>`;
    } else if (name === 'git_commit') {
      const hash = String(result.output || '').match(/\[\w+ ([0-9a-f]{7,})\]/)?.[1] || '';
      html = `<div style="font-size: 10px;">${result.success ? '✓' : '✗'} committed ${hash ? `<code style="font-family: var(--font-mono); color: var(--accent-orange);">${escapeHtml(hash)}</code>` : ''} — ${escapeHtml(String(args.message || '').slice(0, 60))}</div>`;
    } else if (name === 'get_diagnostics_tool') {
      html = `<div style="font-size: 10px;">diagnostics</div>`;
    }
  } catch (e) {
    html = '';
  }

  if (html) {
    body.innerHTML = html;
    body.style.maxHeight = '140px';
  }
}

// Background automated memory extraction when user asks about architecture/structure

export function renderHallucinationLoopBanner(instructions) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;

  const banner = document.createElement('div');
  banner.className = 'agent-card hallucination-warning-banner';
  banner.style.border = '2px solid var(--accent-red, #ef4444)';
  banner.style.backgroundColor = 'rgba(239, 68, 68, 0.12)';
  banner.style.borderRadius = '8px';
  banner.style.padding = '12px 16px';
  banner.style.margin = '10px 0';
  banner.style.color = 'var(--text-primary)';

  banner.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
      <span style="font-size: 16px;">🛑</span>
      <strong style="color: var(--accent-red, #ef4444); font-size: 13px;">HALLUCINATION LOOP BREAKER ACTIVATED</strong>
    </div>
    <div style="font-size: 12px; line-height: 1.5; opacity: 0.95; white-space: pre-wrap;">${escapeHtml(instructions)}</div>
  `;

  timeline.appendChild(banner);
  timeline.scrollTop = timeline.scrollHeight;
}

export function renderDiagnosticsCard(diagnostics, verification) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;

  const card = document.createElement('div');
  card.className = 'agent-card compiler-diagnostics-card';
  card.style.border = '1px solid var(--border-color)';
  card.style.borderLeft = '3px solid var(--accent-red, #ef4444)';
  card.style.backgroundColor = 'var(--bg-secondary)';
  card.style.borderRadius = '6px';
  card.style.padding = '10px 14px';
  card.style.margin = '8px 0';

  let itemsHtml = '';
  if (Array.isArray(diagnostics) && diagnostics.length > 0) {
    itemsHtml = diagnostics.slice(0, 5).map(d => `
      <div style="font-size: 12px; margin-bottom: 6px; font-family: monospace;">
        <span style="color: var(--accent-red, #ef4444); font-weight: 600;">[${d.severity || 'Error'}]</span>
        <span style="color: var(--text-primary); font-weight: 500;">${escapeHtml(d.file_path)}:${d.line}:${d.column}</span>
        <div style="color: var(--text-secondary); margin-top: 2px;">${escapeHtml(d.message)}</div>
      </div>
    `).join('');
  } else if (verification?.diagnostic) {
    itemsHtml = `
      <div style="font-size: 12px; font-family: monospace;">
        <span style="color: var(--accent-red, #ef4444); font-weight: 600;">[Verification Error]</span>
        <span style="color: var(--text-primary); font-weight: 500;">Line ${verification.line || '?'}</span>
        <div style="color: var(--text-secondary); margin-top: 2px;">${escapeHtml(verification.diagnostic)}</div>
      </div>
    `;
  }

  card.innerHTML = `
    <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
      <div style="display: flex; align-items: center; gap: 6px;">
        <span style="color: var(--accent-red, #ef4444); font-size: 14px;">⚡</span>
        <strong style="font-size: 12px; color: var(--text-primary);">Compiler Diagnostics Report</strong>
      </div>
      <span style="font-size: 11px; color: var(--text-muted);">${(diagnostics?.length || 1)} issue(s)</span>
    </div>
    <div class="diagnostics-list">${itemsHtml}</div>
  `;

  timeline.appendChild(card);
  timeline.scrollTop = timeline.scrollHeight;
}

export function requestUserApproval(approvalData) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (approved, remember = false) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', keyHandler, true);
      card.remove();
      resolve({ approved, remember });
    };
    const timeline = document.getElementById('agent-timeline');
    const card = document.createElement('div');

    const name = approvalData.name;
    const isDestructive = ['delete_file', 'delete_directory', 'delete_folder', 'batch_delete_files', 'delete_path'].includes(name) ||
                          (name === 'run_command' && (approvalData.risk === 'High' || approvalData.risk === 'Critical'));
    const isModeChange = name === 'switch_mode' || name === 'request_mode_change';

    const cardTypeClass = isDestructive ? 'dangerous-action' : (isModeChange ? 'mode-change' : 'file-change');
    card.className = `approval-card ${cardTypeClass}`;

    const riskClass = (approvalData.risk || 'medium').toLowerCase();

    if (isDestructive) {
      let manifestHtml = '';
      if (approvalData.manifest && approvalData.manifest.items) {
        manifestHtml = `
          <div style="font-size: 11px; font-weight: 600; color: #ef4444; margin-top: 6px;">
            Deletion Manifest: ${approvalData.manifest.total_files} files (${Math.round((approvalData.manifest.total_bytes || 0) / 1024)} KB)
          </div>
          <div class="batch-manifest-table">
            ${approvalData.manifest.items.map(it => `
              <div class="batch-manifest-item">
                <span style="color: var(--text-primary);">📄 ${it.relative_path || it.path}</span>
                <span style="color: var(--text-muted);">${Math.round((it.size_bytes || 0)/1024)} KB</span>
              </div>
            `).join('')}
          </div>
        `;
      }

      card.innerHTML = `
        <div class="approval-header">
          <div class="approval-title">
            <span>⚠️</span>
            <span>DESTRUCTIVE OPERATION REQUIRES CONFIRMATION</span>
          </div>
          <span class="risk-badge ${riskClass}">${approvalData.risk} Risk</span>
        </div>
        <div style="font-size: 12px; line-height: 1.4;">
          Action: <strong style="color: #ef4444; font-family: var(--font-mono);">${name}</strong><br>
          Target: <code style="font-family: var(--font-mono); font-size: 11px; color: #ef4444;">${approvalData.target}</code><br>
          <div style="color: var(--text-secondary); margin-top: 4px;"><strong>Risk Notice:</strong> ${approvalData.reason}</div>
          ${manifestHtml}
        </div>
        <div class="approval-actions" style="margin-top: 8px;">
          <button class="btn btn-secondary btn-sm" id="btn-deny-card" style="font-weight: 600;">Reject & Keep Safe</button>
          <button class="btn btn-danger btn-sm" id="btn-approve-card">Authorize Irreversible Action</button>
        </div>
      `;
    } else if (isModeChange) {
      card.innerHTML = `
        <div class="approval-header">
          <div class="approval-title">
            <span>🛡️</span>
            <span>SECURITY MODE ELEVATION PROPOSAL</span>
          </div>
          <span class="risk-badge medium">Elevation</span>
        </div>
        <div style="font-size: 12px; line-height: 1.4;">
          The agent proposed switching mode to <strong>${(approvalData.target || '').toUpperCase()}</strong>.<br>
          <div style="color: var(--text-secondary); margin-top: 4px;">AI agents cannot change security modes independently. Only you can authorize this change.</div>
        </div>
        <div class="approval-actions" style="margin-top: 8px;">
          <button class="btn btn-secondary btn-sm" id="btn-deny-card">Keep Current Mode</button>
          <button class="btn btn-primary btn-sm" id="btn-approve-card" style="background: #a855f7;">Switch Mode</button>
        </div>
      `;
    } else {
      // Standard File Mutation Approval
      card.innerHTML = `
        <div class="approval-header">
          <div class="approval-title">
            <span>📄</span>
            <span>Review File Mutation</span>
          </div>
          <span class="risk-badge ${riskClass}">${approvalData.risk} Risk</span>
        </div>
        <div style="font-size: 12px; line-height: 1.4;">
          Action: <strong style="color: var(--accent-green); font-family: var(--font-mono);">${name}</strong><br>
          Target: <code style="font-family: var(--font-mono); font-size: 11px;">${approvalData.target}</code><br>
          <div style="color: var(--text-secondary); margin-top: 4px;">Reason: ${approvalData.reason}</div>
        </div>
        <div class="approval-actions">
          ${approvalData.diff ? '<button class="btn btn-secondary btn-sm" id="btn-view-diff-card">Inspect Diff</button>' : ''}
          <button class="btn btn-primary btn-sm" id="btn-approve-card" style="background: var(--accent-green); border-color: var(--accent-green); color: #000;">Approve Mutation</button>
          <button class="btn btn-secondary btn-sm" id="btn-deny-card">Reject</button>
        </div>
      `;
    }

    timeline.appendChild(card);
    card.scrollIntoView({ behavior: 'smooth' });

    if (approvalData.diff) {
      card.querySelector('#btn-view-diff-card')?.addEventListener('click', () => {
        openDiffModal(
          approvalData.arguments.path,
          approvalData.diff.old_content,
          approvalData.diff.new_content,
          () => finish(true),
          () => finish(false)
        );
      });
    }

    // I4: keyboard — Enter approves, Escape denies (only while the card is focused context)
    const keyHandler = (e) => {
      if (!document.body.contains(card)) { window.removeEventListener('keydown', keyHandler, true); return; }
      if (e.key === 'Enter') { e.preventDefault(); finish(true, rememberCheckbox.checked); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    };
    window.addEventListener('keydown', keyHandler, true);

    // I4: remember-this-decision checkbox
    const rememberRow = document.createElement('label');
    rememberRow.style.cssText = 'display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 10.5px; color: var(--text-secondary); cursor: pointer;';
    rememberRow.innerHTML = `<input type="checkbox" id="approval-remember"> Remember this decision for this session — always allow ${riskLabelFor(approvalData.name)}`;
    card.appendChild(rememberRow);
    const rememberCheckbox = rememberRow.querySelector('#approval-remember');

    // I4: inline previews — mini diff / delete content / command warning
    if (approvalData.commandWarning) {
      const warn = document.createElement('div');
      warn.style.cssText = 'margin-top: 6px; padding: 6px 8px; border-radius: 6px; background: rgba(255, 69, 58, 0.14); border: 1px solid rgba(255, 69, 58, 0.4); color: var(--accent-red); font-size: 11px;';
      warn.textContent = `⚠ This command ${approvalData.commandWarning}. Review carefully.`;
      card.appendChild(warn);
    }
    if (approvalData.diff?.diff_unified) {
      const mini = document.createElement('div');
      const lines = approvalData.diff.diff_unified.split('\n').slice(0, 10);
      mini.innerHTML = lines.map(l =>
        l.startsWith('+') ? `<div style="font-family: var(--font-mono); font-size: 9.5px; background: var(--diff-add-bg); color: var(--accent-green); white-space: pre-wrap;">${escapeHtml(l)}</div>`
        : l.startsWith('-') ? `<div style="font-family: var(--font-mono); font-size: 9.5px; background: var(--diff-del-bg); color: var(--accent-red); white-space: pre-wrap;">${escapeHtml(l)}</div>`
        : `<div style="font-family: var(--font-mono); font-size: 9.5px; color: var(--text-muted); white-space: pre-wrap;">${escapeHtml(l)}</div>`
      ).join('') + (approvalData.diff.diff_unified.split('\n').length > 10 ? '<div style="font-size: 9.5px; color: var(--text-muted); padding: 2px;">… use “Inspect Diff” for the full change</div>' : '');
      mini.style.cssText = 'margin-top: 6px; border: 1px solid var(--border-subtle); border-radius: 6px; overflow: hidden;';
      card.appendChild(mini);
    }
    if (approvalData.deletePreview) {
      const prev = document.createElement('details');
      prev.style.cssText = 'margin-top: 6px; border: 1px solid rgba(255,69,58,0.35); border-radius: 6px;';
      prev.innerHTML = `<summary style="padding: 4px 8px; font-size: 10.5px; color: var(--accent-red); cursor: pointer;">Show content that will be deleted</summary><pre style="margin: 0; padding: 6px 8px; font-size: 9.5px; max-height: 140px; overflow: auto; white-space: pre-wrap; color: var(--text-secondary);">${escapeHtml(approvalData.deletePreview)}</pre>`;
      card.appendChild(prev);
    }

    card.querySelector('#btn-approve-card')?.addEventListener('click', () => finish(true, rememberCheckbox.checked));
    card.querySelector('#btn-deny-card')?.addEventListener('click', () => finish(false));
  });
}

export function riskLabelFor(toolName) {
  if (['write_file', 'patch_file', 'create_directory', 'rename_file', 'rename_symbol_workspace'].includes(toolName)) return 'file writes';
  if (toolName === 'run_command') return 'this exact command';
  return 'this action';
}


export function parseMcpToolName(toolName) {
  if (!toolName || !toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice(5);
  const sep = rest.indexOf('__');
  if (sep === -1) return { server: 'mcp', tool: rest, title: rest };
  const server = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  const title = tool
    .split(/[_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
  return { server, tool, title: title || tool };
}

export function getToolCategory(toolName) {
  if (toolName && toolName.startsWith('mcp__')) {
    return { id: 'mcp', label: 'MCP TOOL', icon: '🔌', class: 'cat-mcp' };
  }
  if (['write_file', 'patch_file', 'edit_symbol_body', 'create_file', 'apply_patch', 'create_directory', 'rename_symbol_workspace'].includes(toolName)) {
    return { id: 'create', label: 'CREATE / WRITE', icon: '✏️', class: 'cat-create' };
  }
  if (['read_file', 'read_file_lines', 'read_multiple_files', 'workspace_info', 'list_files', 'search_files', 'search_codebase_index', 'find_symbol', 'get_project_structure', 'git_status', 'git_diff', 'git_log'].includes(toolName)) {
    return { id: 'read', label: 'READ / INSPECT', icon: '🔍', class: 'cat-read' };
  }
  if (['delete_file', 'delete_directory', 'delete_folder', 'batch_delete_files', 'delete_path'].includes(toolName)) {
    return { id: 'delete', label: 'DESTRUCTIVE DELETE', icon: '🗑️', class: 'cat-delete' };
  }
  if (['run_command', 'inspect_agent_terminals', 'kill_agent_terminal', 'run_tests', 'run_project_tests', 'run_build', 'run_linter', 'get_diagnostics', 'validate_changes', 'git_commit', 'git_push'].includes(toolName)) {
    return { id: 'command', label: 'EXECUTE / BUILD', icon: '⚙️', class: 'cat-command' };
  }
  if (['switch_mode', 'request_mode_change'].includes(toolName)) {
    return { id: 'mode', label: 'SECURITY / MODE', icon: '🛡️', class: 'cat-mode' };
  }
  return { id: 'generic', label: 'TOOL', icon: '⚡', class: 'cat-read' };
}

export function appendToolBox(name, args, risk) {
  const timeline = document.getElementById('agent-timeline');
  const targetParent = (runtimeState.activeTurnCard && typeof runtimeState.activeTurnCard.getActivityList === 'function')
    ? runtimeState.activeTurnCard.getActivityList()
    : timeline;

  const target = name === 'run_command' || name === 'run_tests'
    ? (args.command || '')
    : (args.path || args.query || args.url || args.symbol || (args.paths ? `${args.paths.length} files` : ''));

  // Cluster consecutive read-only reconnaissance calls into compact pills
  if (RECON_TOOLS.has(name) && targetParent) {
    if (runtimeState.activeReconCluster && runtimeState.activeReconCluster.parent === targetParent) {
      runtimeState.activeReconCluster.count++;
      if (name.includes('graph') || name.includes('symbol')) {
        runtimeState.activeReconCluster.symbols++;
      } else {
        runtimeState.activeReconCluster.files++;
      }
      const elapsed = Date.now() - runtimeState.activeReconCluster.startTime;
      if (runtimeState.activeReconCluster.labelEl) {
        runtimeState.activeReconCluster.labelEl.textContent = `Explored ${runtimeState.activeReconCluster.files} file${runtimeState.activeReconCluster.files > 1 ? 's' : ''}${runtimeState.activeReconCluster.symbols > 0 ? ` · ${runtimeState.activeReconCluster.symbols} symbol${runtimeState.activeReconCluster.symbols > 1 ? 's' : ''}` : ''} (${elapsed}ms)`;
      }
      const itemRow = document.createElement('div');
      itemRow.style.cssText = 'padding: 3px 0; font-family: var(--font-mono); font-size: 10px; color: var(--text-secondary); border-bottom: 1px dashed var(--border-subtle); display: flex; justify-content: space-between; gap: 8px;';
      itemRow.innerHTML = `<span style="color: var(--accent-cyan); font-weight: 600;">${escapeHtml(name)}</span><span style="opacity: 0.85; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(String(target || '').slice(0, 80))}</span>`;
      runtimeState.activeReconCluster.listEl?.appendChild(itemRow);
      return runtimeState.activeReconCluster.id;
    } else {
      const clusterBox = document.createElement('details');
      const id = 'recon_' + Math.random().toString(36).substring(2, 9);
      clusterBox.id = id;
      clusterBox.className = 'recon-cluster-pill';
      clusterBox.style.cssText = 'margin: 4px 0; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); background: var(--bg-surface); overflow: hidden;';
      clusterBox.innerHTML = `
        <summary style="padding: 5px 10px; font-size: 11px; font-weight: 500; cursor: pointer; display: flex; align-items: center; justify-content: space-between; user-select: none; color: var(--text-primary);">
          <span style="display: flex; align-items: center; gap: 6px;">
            <span>🔍</span>
            <span class="cluster-summary-label">Explored 1 file (0ms)</span>
          </span>
          <span style="font-size: 10px; color: var(--text-muted);">▾</span>
        </summary>
        <div class="cluster-item-list" style="padding: 6px 10px; max-height: 140px; overflow-y: auto; background: var(--bg-app); border-top: 1px solid var(--border-subtle);">
          <div style="padding: 3px 0; font-family: var(--font-mono); font-size: 10px; color: var(--text-secondary); border-bottom: 1px dashed var(--border-subtle); display: flex; justify-content: space-between; gap: 8px;">
            <span style="color: var(--accent-cyan); font-weight: 600;">${escapeHtml(name)}</span>
            <span style="opacity: 0.85; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(String(target || '').slice(0, 80))}</span>
          </div>
        </div>
      `;
      targetParent.appendChild(clusterBox);
      runtimeState.activeReconCluster = {
        id,
        parent: targetParent,
        element: clusterBox,
        labelEl: clusterBox.querySelector('.cluster-summary-label'),
        listEl: clusterBox.querySelector('.cluster-item-list'),
        count: 1,
        files: 1,
        symbols: (name.includes('graph') || name.includes('symbol')) ? 1 : 0,
        startTime: Date.now()
      };
      return id;
    }
  }

  // File mutations or command execution breaks the cluster
  runtimeState.activeReconCluster = null;

  const box = document.createElement('div');
  const id = 'toolbox_' + Math.random().toString(36).substring(2, 9);
  box.id = id;
  const category = getToolCategory(name);
  const mcpInfo = parseMcpToolName(name);
  box.className = `tool-box ox-tool-row collapsed ${category.class}`;
  box.dataset.startTime = String(Date.now());

  const rawPath = args.path || args.file_path || '';
  const targetHtml = rawPath
    ? `<button type="button" class="ox-file-chip ox-tool-file-chip" data-file-path="${escapeHtml(String(rawPath))}" title="Open ${escapeHtml(String(rawPath))}"><span class="ox-file-chip-icon">📄</span><span class="ox-file-chip-name">${escapeHtml(String(rawPath).split(/[\\/]/).pop() || String(rawPath))}</span></button>`
    : (target ? `<span class="tool-target ox-tool-target" title="${escapeHtml(String(target))}">${escapeHtml(String(target).slice(0, 80))}</span>` : '');

  const mcpBadgeHtml = mcpInfo
    ? `<span class="ox-mcp-server-badge" title="${escapeHtml(name)}">🔌 ${escapeHtml(mcpInfo.server)}</span>`
    : '';
  const displayName = mcpInfo ? mcpInfo.title : name;

  box.innerHTML = `
    <div class="tool-box-header ox-tool-row-header">
      <span class="ox-tool-row-left">
        <span class="ox-tool-dot running" id="${id}_dot"></span>
        ${mcpBadgeHtml}
        <span class="ox-tool-name" title="${escapeHtml(name)}">${escapeHtml(displayName)}</span>
        ${targetHtml}
      </span>
      <span class="ox-tool-row-right">
        <span class="tool-status-badge running" id="${id}_status">Running</span>
        <button type="button" class="tool-toggle-btn" id="${id}_toggle" title="Toggle arguments">
          <svg class="tool-toggle-icon" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
      </span>
    </div>
    <div class="tool-box-body ox-tool-row-body" id="${id}_body">${escapeHtml(typeof args === 'object' ? JSON.stringify(args, null, 2) : String(args ?? ''))}</div>
  `;

  // Clickable file chip inside tool row
  box.querySelector('.ox-tool-file-chip')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const p = e.currentTarget.dataset.filePath;
    if (!p) return;
    const isAbs = /^([a-zA-Z]:[\\/]|\/)/.test(p);
    const resolved = (!isAbs && state.workspacePath)
      ? `${state.workspacePath.replace(/[\\/]+$/, '')}/${p.replace(/^[\\/]+/, '')}`
      : p;
    try {
      const fileData = await invoke('read_file', { path: resolved });
      const monacoMod = await import('../editor/monaco.js');
      monacoMod.openFileInTab(fileData);
      monacoMod.getActiveEditor()?.focus();
    } catch (_) {}
  });

  // Clicking the row header or toggle expands/collapses the JSON drawer
  const toggleBtn = box.querySelector(`#${id}_toggle`);
  const headerEl = box.querySelector('.ox-tool-row-header');
  const toggleHandler = (e) => {
    if (e.target.closest('.ox-tool-file-chip')) return;
    e.stopPropagation();
    box.classList.toggle('collapsed');
  };
  toggleBtn?.addEventListener('click', toggleHandler);
  headerEl?.addEventListener('click', toggleHandler);

  if (targetParent) targetParent.appendChild(box);
  box.scrollIntoView({ behavior: 'smooth' });
  return id;
}

export function updateToolBoxStatus(boxId, statusText, statusType) {
  if (boxId && boxId.startsWith('recon_')) {
    if (runtimeState.activeReconCluster && runtimeState.activeReconCluster.id === boxId) {
      const elapsed = Date.now() - runtimeState.activeReconCluster.startTime;
      if (runtimeState.activeReconCluster.labelEl) {
        runtimeState.activeReconCluster.labelEl.textContent = `Explored ${runtimeState.activeReconCluster.files} file${runtimeState.activeReconCluster.files > 1 ? 's' : ''}${runtimeState.activeReconCluster.symbols > 0 ? ` · ${runtimeState.activeReconCluster.symbols} symbol${runtimeState.activeReconCluster.symbols > 1 ? 's' : ''}` : ''} (${elapsed}ms)`;
      }
    }
    return;
  }

  const statusElem = document.getElementById(`${boxId}_status`);
  const dotElem = document.getElementById(`${boxId}_dot`);
  const boxElem = document.getElementById(boxId);
  if (!statusElem) return;

  const elapsedMs = boxElem?.dataset?.startTime ? (Date.now() - Number(boxElem.dataset.startTime)) : null;
  const durSuffix = (elapsedMs !== null && Number.isFinite(elapsedMs) && statusType !== 'running')
    ? ` · ${elapsedMs < 1000 ? `${elapsedMs}ms` : `${(elapsedMs / 1000).toFixed(1)}s`}`
    : '';

  if (statusType === 'running') {
    statusElem.className = 'tool-status-badge running';
    statusElem.textContent = statusText || 'Running';
    if (dotElem) dotElem.className = 'ox-tool-dot running';
  } else if (statusType === 'success') {
    statusElem.className = 'tool-status-badge ok';
    statusElem.textContent = `✓ ${statusText}${durSuffix}`;
    if (dotElem) dotElem.className = 'ox-tool-dot ok';
  } else if (statusType === 'denied') {
    statusElem.className = 'tool-status-badge denied';
    statusElem.textContent = `⊘ ${statusText}${durSuffix}`;
    if (dotElem) dotElem.className = 'ox-tool-dot denied';
  } else {
    statusElem.className = 'tool-status-badge err';
    statusElem.textContent = `✗ ${statusText}${durSuffix}`;
    if (dotElem) dotElem.className = 'ox-tool-dot err';
  }

  if (statusType !== 'running') {
    document.getElementById(boxId)?.classList.add('collapsed');
  }
}

export function updateToolBoxLspBadge(boxId, newErrorCount) {
  const statusElem = document.getElementById(`${boxId}_status`);
  if (!statusElem || !statusElem.parentElement) return;
  let badge = document.getElementById(`${boxId}_lsp_badge`);
  if (!badge) {
    badge = document.createElement('span');
    badge.id = `${boxId}_lsp_badge`;
    statusElem.parentElement.insertBefore(badge, statusElem);
  }
  if (newErrorCount > 0) {
    badge.className = 'ox-lsp-check-badge has-errors';
    badge.textContent = `LSP Check: ${newErrorCount} new error${newErrorCount > 1 ? 's' : ''} — auto-fixing...`;
  } else {
    badge.className = 'ox-lsp-check-badge is-clean';
    badge.textContent = 'LSP Check: 0 errors';
  }
}

export function appendThinkingIndicator() {
  const timeline = document.getElementById('agent-timeline');
  const id = 'think_' + Math.random().toString(36).substring(2, 9);
  const div = document.createElement('div');
  div.id = id;
  div.style.cssText = 'display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--text-muted); padding: 4px;';
  div.innerHTML = `<div class="typing-indicator" aria-label="Thinking"><span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span></div> <span>Orbital X is thinking...</span>`;
  timeline.appendChild(div);
  div.scrollIntoView({ behavior: 'smooth' });
  return id;
}

export function removeThinkingIndicator(id) {
  document.getElementById(id)?.remove();
}


export function renderPlanCard(plan) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return null;

  const card = document.createElement('div');
  card.className = 'plan-card';
  card.id = plan.id;

  const { completedCount, totalCount, percentage } = calculateProgress(plan);

  card.innerHTML = `
    <div class="plan-header">
      <div class="plan-title">
        <span>📋</span>
        <span>${plan.title}</span>
      </div>
      <span class="plan-status-badge ${plan.status}" id="${plan.id}_badge">
        ${plan.status === 'in_progress' ? 'In Progress' : plan.status === 'completed' ? 'Completed' : plan.status === 'cancelled' ? 'Cancelled' : plan.status === 'failed' ? 'Failed' : plan.status === 'blocked' ? 'Blocked' : 'Pending Approval'}
      </span>
    </div>

    <div style="font-size: 12px; color: var(--text-secondary); line-height: 1.5;">
      <strong>Objective:</strong> ${plan.objective}
    </div>

    <!-- Progress Bar -->
    <div class="plan-progress-container">
      <div class="plan-progress-header">
        <span id="${plan.id}_progress_text">${completedCount} / ${totalCount} Tasks Completed (${percentage}%)</span>
        <span id="${plan.id}_timer_text" style="font-family: var(--font-mono);">Orchestrated</span>
      </div>
      <div class="plan-progress-track">
        <div class="plan-progress-fill" id="${plan.id}_progress_fill" style="width: ${percentage}%;"></div>
      </div>
    </div>

    <!-- Detected configs & entries -->
    <details style="font-size: 11px; background: rgba(255, 255, 255, 0.03); padding: 8px; border-radius: var(--radius-sm); border: 1px solid rgba(255, 255, 255, 0.06); cursor: pointer;">
      <summary style="font-weight: 600; color: var(--text-primary); user-select: none;">
        Detected Architecture &amp; Configs (${(plan.configs || []).length + (plan.inspectedFiles || []).length})
      </summary>
      <div style="margin-top: 6px; font-family: var(--font-mono); color: var(--accent-cyan); display: flex; flex-direction: column; gap: 3px;">
        ${(plan.configs || []).map(c => `<span>⚙️ ${c}</span>`).join('')}
        ${(plan.inspectedFiles || []).map(f => `<span>📄 ${f}</span>`).join('')}
      </div>
    </details>

    <!-- Ordered Tasks Breakdown -->
    <div style="display: flex; flex-direction: column; gap: 8px;">
      <div style="font-size: 11px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px;">
        Orchestrated Task Breakdown
      </div>
      ${plan.tasks.map((task) => `
        <div class="plan-step-item" id="${plan.id}_task_${task.id}">
          <span class="plan-step-dot" id="${plan.id}_dot_${task.id}">⚪</span>
          <div class="plan-step-content">
            <div class="plan-step-task">
              <span>${task.title}</span>
              <span style="font-size: 10px; font-family: var(--font-mono); color: var(--text-muted);">${task.id}</span>
            </div>
            <div class="plan-step-detail">${task.objective}</div>
            <div class="plan-step-meta">
              ${task.dependencies.length > 0 ? `<span>🔗 Needs: ${task.dependencies.join(', ')}</span>` : `<span>⚡ Root task</span>`}
              <span>🎯 ${task.criteria}</span>
            </div>
            <div class="plan-step-evidence" id="${plan.id}_evidence_${task.id}" style="display: none;"></div>
          </div>
        </div>
      `).join('')}
    </div>

    <div class="plan-actions" id="${plan.id}_actions">
      <button class="btn btn-primary btn-sm" id="${plan.id}_btn_approve">✓ Approve &amp; Execute</button>
      <button class="btn btn-secondary btn-sm" id="${plan.id}_btn_revise">✏️ Revise Plan</button>
      <button class="btn btn-danger btn-sm" id="${plan.id}_btn_cancel">✕ Cancel</button>
    </div>
  `;

  timeline.appendChild(card);
  card.scrollIntoView({ behavior: 'smooth' });

  // Bind actions
  card.querySelector(`#${plan.id}_btn_approve`)?.addEventListener('click', () => executePlanPhases(plan, card));
  card.querySelector(`#${plan.id}_btn_revise`)?.addEventListener('click', () => revisePlan(plan, card));
  card.querySelector(`#${plan.id}_btn_cancel`)?.addEventListener('click', () => cancelPlan(plan, card));

  return card;
}

export function updatePlanTaskInDOM(plan, taskId, status, evidence) {
  if (!plan) return;
  try {
    localStorage.setItem('orbital_last_plan', JSON.stringify({
      ...plan,
      filesModified: Array.from(plan.filesModified || [])
    }));
  } catch (_) {}
  const taskEl = document.getElementById(`${plan.id}_task_${taskId}`);
  const dotEl = document.getElementById(`${plan.id}_dot_${taskId}`);
  const evidenceEl = document.getElementById(`${plan.id}_evidence_${taskId}`);

  if (taskEl) {
    taskEl.classList.remove('active', 'completed', 'blocked', 'failed', 'cancelled');
    if (status === 'in_progress') taskEl.classList.add('active');
    else if (status === 'completed') taskEl.classList.add('completed');
    else if (status === 'blocked') taskEl.classList.add('blocked');
    else if (status === 'failed') taskEl.classList.add('failed');
    else if (status === 'cancelled') taskEl.classList.add('cancelled');
  }

  if (dotEl) {
    if (status === 'in_progress') dotEl.textContent = '🔵';
    else if (status === 'completed') dotEl.textContent = '🟢';
    else if (status === 'blocked') dotEl.textContent = '🟡';
    else if (status === 'failed') dotEl.textContent = '🔴';
    else if (status === 'cancelled') dotEl.textContent = '⚫';
    else dotEl.textContent = '⚪';
  }

  if (evidenceEl && evidence) {
    const taskObj = plan.tasks?.find(t => t.id === taskId);
    const psiNote = taskObj?.calibration ? ` <span style="font-size: 9px; opacity: 0.85; font-family: monospace;">(ψ=${taskObj.calibration.psi})</span>` : '';
    evidenceEl.innerHTML = `✓ ${escapeHtml(evidence)}${psiNote}`;
    evidenceEl.style.display = 'block';
  }

  const { completedCount, totalCount, percentage } = calculateProgress(plan);
  const progressFill = document.getElementById(`${plan.id}_progress_fill`);
  const progressText = document.getElementById(`${plan.id}_progress_text`);
  if (progressFill) progressFill.style.width = `${percentage}%`;
  if (progressText) progressText.textContent = `${completedCount} / ${totalCount} Tasks Completed (${percentage}%)`;
}

export function showStickyTaskProgress(taskIdx, totalTasks, taskTitle, opText = 'In progress') {
  const chipsBar = document.getElementById('composer-chips-bar');
  const stickyBar = document.getElementById('composer-task-sticky-bar');
  if (!stickyBar) return;

  if (chipsBar) chipsBar.style.display = 'none';
  stickyBar.style.display = 'flex';

  const badge = document.getElementById('task-sticky-badge');
  const title = document.getElementById('task-sticky-title');
  const op = document.getElementById('task-sticky-op');
  const fill = document.getElementById('task-sticky-progress-fill');
  const dot = stickyBar.querySelector('.task-sticky-dot');

  const safeTotal = Math.max(1, Number(totalTasks) || 1);
  const safeDone = Math.max(0, Math.min(safeTotal, Number(taskIdx) || 0));

  if (badge) badge.textContent = `${safeDone} / ${safeTotal}`;
  if (title) {
    title.textContent = taskTitle || 'Executing task...';
    title.title = taskTitle || '';
  }
  if (op) {
    op.textContent = `• ${opText}`;
    op.title = opText;
  }
  if (fill) {
    const pct = safeDone === 0 ? 5 : Math.max(5, Math.min(100, Math.round((safeDone / safeTotal) * 100)));
    fill.style.width = `${pct}%`;
  }
  if (dot) {
    const isDone = safeDone >= safeTotal && String(opText).toLowerCase().includes('completed');
    dot.style.background = isDone ? '#22c55e' : (String(opText).toLowerCase().includes('blocked') ? '#f59e0b' : 'var(--accent-cyan, #4F7CFF)');
  }
}

export function updateComposerStickyTaskBar(plan) {
  if (!plan || !Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    hideStickyTaskProgress();
    return;
  }
  const tasks = plan.tasks;
  const completedCount = tasks.filter(t => t.status === 'completed').length;
  const blockedCount = tasks.filter(t => t.status === 'blocked').length;
  const activeTask = tasks.find(t => t.status === 'in_progress')
    || tasks.find(t => t.status === 'pending')
    || tasks[tasks.length - 1];
  const label = activeTask?.title || activeTask?.label || plan.title || 'Executing tasks...';
  const statusPill = completedCount === tasks.length
    ? 'Completed'
    : (blockedCount > 0 && !tasks.some(t => t.status === 'in_progress') ? 'Blocked' : 'In Progress');
  showStickyTaskProgress(completedCount, tasks.length, label, statusPill);
}

if (typeof window !== 'undefined') {
  window.addEventListener('orbital:task-plan-updated', (e) => {
    updateComposerStickyTaskBar(e?.detail || null);
  });
}

export function hideStickyTaskProgress() {
  const chipsBar = document.getElementById('composer-chips-bar');
  const stickyBar = document.getElementById('composer-task-sticky-bar');
  if (stickyBar) stickyBar.style.display = 'none';
  if (chipsBar) chipsBar.style.display = 'flex';
}

export function showLiveActivityBar(taskTitle, operation = 'Starting execution...') {
  let bar = document.getElementById('live-activity-bar');
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;

  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'live-activity-bar';
    bar.className = 'live-activity-bar';
    timeline.appendChild(bar);
  }

  liveActivityStartTime = liveActivityStartTime || Date.now();
  if (!liveActivityTimerId) {
    liveActivityTimerId = setInterval(() => {
      const elapsedSec = Math.floor((Date.now() - liveActivityStartTime) / 1000);
      const min = Math.floor(elapsedSec / 60);
      const sec = elapsedSec % 60;
      const timerElem = document.getElementById('live-activity-timer-val');
      const stickyTimer = document.getElementById('task-sticky-timer');
      if (timerElem) {
        timerElem.textContent = `${min}:${sec < 10 ? '0' : ''}${sec}s`;
      }
      if (stickyTimer) {
        stickyTimer.textContent = `${min}:${sec < 10 ? '0' : ''}${sec}s`;
      }
      if (state.orchestrator.activePlan) {
        state.orchestrator.activePlan.elapsedSeconds = elapsedSec;
      }
    }, 1000);
  }

  bar.innerHTML = `
    <div class="live-activity-left">
      <span class="live-activity-dot"></span>
      <span class="live-activity-task" id="live-activity-task-title">${taskTitle}</span>
      <span class="live-activity-op" id="live-activity-op-text">• ${operation}</span>
    </div>
    <div class="live-activity-right">
      <span class="live-activity-timer" id="live-activity-timer-val">0:00s</span>
      <button class="btn btn-danger btn-sm" id="btn-cancel-activity" style="padding: 2px 7px; font-size: 10px; height: 20px;">Cancel</button>
    </div>
  `;

  bar.querySelector('#btn-cancel-activity')?.addEventListener('click', () => {
    runtimeState.isLoopRunning = false;
    _tcHooks.setAgentBusy?.(false);
    removeLiveActivityBar();
    if (state.orchestrator.activePlan) {
      state.orchestrator.activePlan.status = 'cancelled';
      persistPlanState(null);
    }
    updateStatusBarAgentStatus();
    _tcHooks.appendTimelineCard?.('assistant', '🛑 Orchestrated execution cancelled by user.');
  });

  bar.scrollIntoView({ behavior: 'smooth' });
}

export function updateLiveActivityOp(opText) {
  const opElem = document.getElementById('live-activity-op-text');
  if (opElem) {
    opElem.textContent = `• ${opText}`;
  }
  const stickyOp = document.getElementById('task-sticky-op');
  if (stickyOp) {
    stickyOp.textContent = `• ${opText}`;
    stickyOp.title = opText;
  }
}

export function removeLiveActivityBar() {
  if (liveActivityTimerId) {
    clearInterval(liveActivityTimerId);
    liveActivityTimerId = null;
  }
  liveActivityStartTime = null;
  document.getElementById('live-activity-bar')?.remove();
  hideStickyTaskProgress();
}

export function renderFinalSummaryCard(plan) {
  const timeline = document.getElementById('agent-timeline');
  if (!timeline) return;

  const card = document.createElement('div');
  const isSuccess = plan.status === 'completed';
  const isCancelled = plan.status === 'cancelled';
  card.className = `summary-card ${isSuccess || isCancelled ? '' : 'has-failed'}`;

  const { completedCount, totalCount } = calculateProgress(plan);
  const filesList = Array.from(plan.filesModified || []);
  const elapsed = plan.elapsedSeconds || Math.max(1, Math.round((Date.now() - (plan.startedAt || Date.now())) / 1000));

  const headerIcon = isSuccess ? '🎉' : (isCancelled ? '⏹️' : '⚠️');
  const headerText = isSuccess
    ? `Execution Complete: ${plan.title}`
    : (isCancelled ? `Stopped by User: ${plan.title}` : `Execution Blocked: ${plan.title}`);
  const badgeText = isSuccess ? 'Verified' : (isCancelled ? 'STOPPED' : plan.status.toUpperCase());

  card.innerHTML = `
    <div class="summary-header">
      <div class="summary-title">
        <span>${headerIcon}</span>
        <span>${headerText}</span>
      </div>
      <span class="plan-status-badge ${plan.status}">${badgeText}</span>
    </div>

    <div style="font-size: 12px; color: var(--text-secondary); line-height: 1.4;">
      <strong>Progress:</strong> ${completedCount} of ${totalCount} Tasks Completed (${Math.round((completedCount/totalCount)*100)}%) • Elapsed: ${elapsed}s
    </div>

    ${!isSuccess && plan.blockedTaskTitle ? `
      <div style="background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.25); border-radius: var(--radius-xs); padding: 8px; margin-top: 4px;">
        <div style="color: #ef4444; font-weight: 600; font-size: 11px;">⚠️ Blocked Task: ${plan.blockedTaskTitle}</div>
        <div style="color: var(--text-secondary); font-size: 11px; margin-top: 2px;">${plan.blockedReason || 'Execution halted. Resolve reported blocker or adjust task requirements to proceed.'}</div>
        <button class="btn btn-primary btn-sm" id="btn-resume-plan" style="margin-top: 6px; font-size: 11px;">▶️ Resume & Retry Blocked Task</button>
      </div>
    ` : ''}

    ${filesList.length > 0 ? `
      <div>
        <div style="font-size: 11px; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Verified Modified Files (${filesList.length})</div>
        <div class="summary-files-list">
          ${filesList.map(f => `<span class="summary-file-tag">📄 ${f}</span>`).join('')}
        </div>
      </div>
    ` : ''}

    <div style="font-size: 11px; color: var(--text-muted); padding-top: 6px; border-top: 1px solid rgba(255, 255, 255, 0.08);">
      ${isSuccess
        ? '✓ All phase criteria met and verified with project toolchain without regressions.'
        : '⚠️ Execution halted. You can click Resume to retry the task or adjust requirements.'}
    </div>
    ${renderPlanExecutionMeta(plan)}
  `;

  timeline.appendChild(card);
  card.scrollIntoView({ behavior: 'smooth' });

  card.querySelector('#btn-resume-plan')?.addEventListener('click', () => {
    card.remove();
    const planCard = document.getElementById(plan.id);
    if (plan.blockedTaskId) {
      const t = plan.tasks.find(x => x.id === plan.blockedTaskId);
      if (t) {
        t.retries = 0;
        t.status = 'pending';
      }
    }
    executePlanPhases(plan, planCard);
  });
}

/** I8: estimated (planned tasks) vs actual steps + most-used tools. */
export function renderPlanExecutionMeta(plan) {
  const topTools = Object.entries(sessionToolTally).sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([n, c]) => `${n}×${c}`).join(', ');
  const actual = Object.values(sessionToolTally).reduce((a, b) => a + b, 0);
  return `
    <div style="font-size: 10px; color: var(--text-muted); margin-top: 6px; display: flex; gap: 12px; flex-wrap: wrap;">
      <span title="Planned tasks vs agent steps taken">planned ${plan.tasks?.length || 0} tasks · ${actual} tool steps</span>
      ${topTools ? `<span title="Most-used tools this session">tools: ${escapeHtml(topTools)}</span>` : ''}
    </div>`;
}

