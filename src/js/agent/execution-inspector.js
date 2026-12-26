// ==========================================================================
// Orbital X — Interactive Agent Execution & Architecture Inspector
// Captures 8-engine transitions, RAM virtual memory activity, tool steps,
// and cross-file dependency impacts; renders the Apple-HIG Inspector drawer.
// ==========================================================================

import { state } from '../state/store.js';
import { invoke } from '../services/tauri.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizePathKey(p) {
  return String(p || '').trim().replace(/\\/g, '/').toLowerCase();
}

function shortBaseName(p) {
  const s = String(p || '').replace(/\\/g, '/');
  return s.split('/').pop() || s;
}

function symbolCandidateFromPath(filePath) {
  const base = shortBaseName(filePath).replace(/\.[^.]+$/, '');
  return base.replace(/[^A-Za-z0-9_$-]/g, '');
}

export function initExecutionGraph({ turnId, prompt = '', mode = 'dev', interactionType = 'Chat' } = {}) {
  const graph = {
    turnId: turnId || `turn_${Date.now()}`,
    promptSummary: String(prompt || '').slice(0, 180),
    startedAt: Date.now(),
    finishedAt: null,
    mode,
    interactionType,
    engineNodes: [],
    ramActivity: {
      hits: 0,
      tokensSaved: 0,
      pagedInCount: 0,
      pagedOutCount: 0,
      chunkIds: [],
    },
    toolSteps: [],
    fileImpact: [],
  };
  if (state?.ai) {
    state.ai.activeExecutionGraph = graph;
  }
  return graph;
}

export function recordExecutionEngineNode({ name, stage = '', status = 'passed', latencyMs = 0, details = '' } = {}) {
  const graph = state?.ai?.activeExecutionGraph;
  if (!graph || !name) return;
  const normalizedStatus = ['passed', 'intervened', 'blocked'].includes(status) ? status : 'passed';
  graph.engineNodes.push({
    name: String(name),
    stage: String(stage || ''),
    status: normalizedStatus,
    latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
    details: String(details || '').slice(0, 320),
    timestamp: Date.now(),
  });
  if (graph.engineNodes.length > 96) {
    graph.engineNodes = graph.engineNodes.slice(-96);
  }
}

export function recordExecutionRamActivity({
  hitsDelta = 0,
  tokensSavedDelta = 0,
  pagedInDelta = 0,
  pagedOutDelta = 0,
  chunkIds = [],
} = {}) {
  const graph = state?.ai?.activeExecutionGraph;
  if (!graph) return;
  const ram = graph.ramActivity;
  ram.hits += Math.max(0, Number(hitsDelta) || 0);
  ram.tokensSaved += Math.max(0, Number(tokensSavedDelta) || 0);
  ram.pagedInCount += Math.max(0, Number(pagedInDelta) || 0);
  ram.pagedOutCount += Math.max(0, Number(pagedOutDelta) || 0);
  if (Array.isArray(chunkIds)) {
    const seen = new Set(ram.chunkIds);
    for (const id of chunkIds) {
      const s = String(id || '').trim();
      if (s && !seen.has(s) && ram.chunkIds.length < 32) {
        seen.add(s);
        ram.chunkIds.push(s);
      }
    }
  }
}

export function recordExecutionToolStep({
  id = '',
  name = 'tool',
  target = '',
  status = 'success',
  durationMs = 0,
  summaryHeader = '',
  lspCheck = null,
} = {}) {
  const graph = state?.ai?.activeExecutionGraph;
  if (!graph) return;
  graph.toolSteps.push({
    id: String(id || `step_${graph.toolSteps.length + 1}`),
    name: String(name || 'tool'),
    target: String(target || '').slice(0, 140),
    status: String(status || 'success'),
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    summaryHeader: String(summaryHeader || name).slice(0, 180),
    lspCheck: lspCheck ? String(lspCheck) : null,
    timestamp: Date.now(),
  });
  if (graph.toolSteps.length > 120) {
    graph.toolSteps = graph.toolSteps.slice(-120);
  }
}

export async function finalizeExecutionGraph(modifiedFilesMap, opts = {}) {
  const graph = state?.ai?.activeExecutionGraph;
  if (!graph) return null;
  graph.finishedAt = Date.now();

  const invokeFn = opts.invokeFn || invoke;
  const entries = modifiedFilesMap instanceof Map
    ? Array.from(modifiedFilesMap.entries())
    : [];

  const fileImpact = await Promise.all(
    entries.map(async ([filePath, info]) => {
      const oldText = typeof info?.oldContent === 'string' ? info.oldContent : '';
      const newText = typeof info?.newContent === 'string' ? info.newContent : '';
      const additions = info?.diff?.additions ?? Math.max(0, newText.split('\n').length - oldText.split('\n').length);
      const deletions = info?.diff?.deletions ?? Math.max(0, oldText.split('\n').length - newText.split('\n').length);
      const action = info?.action || (info?.isNew ? 'Created' : 'Modified');
      const lspErrors = typeof info?.lspErrors === 'number' ? info.lspErrors : 0;

      let importers = [];
      const queryTarget = info?.primarySymbol || symbolCandidateFromPath(filePath);
      if (queryTarget && typeof invokeFn === 'function') {
        try {
          const callers = await Promise.race([
            invokeFn('graph_get_callers', { target: queryTarget }),
            new Promise((resolve) => setTimeout(() => resolve([]), 240)),
          ]);
          if (Array.isArray(callers)) {
            const selfNorm = normalizePathKey(filePath);
            const seenImp = new Set();
            for (const c of callers) {
              const cp = c?.file_path || c?.file || c?.path || c?.name || '';
              if (!cp || normalizePathKey(cp) === selfNorm || seenImp.has(cp)) continue;
              seenImp.add(cp);
              importers.push(cp);
              if (importers.length >= 8) break;
            }
          }
        } catch (_) {}
      }

      return {
        path: filePath,
        action,
        additions,
        deletions,
        lspErrors,
        reviewStatus: info?.reviewStatus || (action === 'Deleted' ? 'Accepted' : 'Pending'),
        importers,
      };
    })
  );

  graph.fileImpact = fileImpact;

  // Snapshot cleanly so subsequent turns don't mutate historical graphs
  const snapshot = JSON.parse(JSON.stringify(graph));
  state.ai.activeExecutionGraph = null;
  return snapshot;
}

export function updateExecutionFileReviewStatus(executionGraph, targetPath, newStatus) {
  if (!executionGraph || !Array.isArray(executionGraph.fileImpact)) return;
  const targetNorm = targetPath ? normalizePathKey(targetPath) : null;
  for (const item of executionGraph.fileImpact) {
    if (!targetNorm) {
      item.reviewStatus = newStatus;
    } else {
      const itemNorm = normalizePathKey(item.path);
      if (itemNorm === targetNorm || itemNorm.endsWith('/' + targetNorm) || targetNorm.endsWith('/' + itemNorm)) {
        item.reviewStatus = newStatus;
      }
    }
  }
}

function buildMetricsSummaryHtml(graph) {
  const engineCount = Array.isArray(graph.engineNodes) ? graph.engineNodes.length : 0;
  const ramHits = graph.ramActivity?.hits || 0;
  const savedTok = graph.ramActivity?.tokensSaved || 0;
  const fileCount = Array.isArray(graph.fileImpact) ? graph.fileImpact.length : 0;
  const stepCount = Array.isArray(graph.toolSteps) ? graph.toolSteps.length : 0;
  const totalMs = graph.finishedAt && graph.startedAt
    ? Math.max(1, graph.finishedAt - graph.startedAt)
    : graph.toolSteps.reduce((acc, s) => acc + (s.durationMs || 0), 0);

  return `
    <span class="ox-ei-metric"><strong>${engineCount}</strong> engines</span>
    <span class="ox-ei-metric"><strong>${stepCount}</strong> tools</span>
    <span class="ox-ei-metric"><strong>${ramHits}</strong> RAM hits${savedTok > 0 ? ` · ${savedTok.toLocaleString()} tok saved` : ''}</span>
    <span class="ox-ei-metric"><strong>${fileCount}</strong> file${fileCount === 1 ? '' : 's'}</span>
    ${totalMs > 0 ? `<span class="ox-ei-metric is-dur">${totalMs < 1000 ? `${totalMs}ms` : `${(totalMs / 1000).toFixed(1)}s`}</span>` : ''}
  `;
}

function renderPipelineTabHtml(graph) {
  const engines = Array.isArray(graph.engineNodes) ? graph.engineNodes : [];
  const steps = Array.isArray(graph.toolSteps) ? graph.toolSteps : [];
  const ram = graph.ramActivity || {};

  const engineRows = engines.length > 0
    ? engines.map((n) => {
        const stCls = n.status === 'blocked' ? 'is-blocked' : (n.status === 'intervened' ? 'is-intervened' : 'is-passed');
        const stLabel = n.status === 'blocked' ? 'Blocked' : (n.status === 'intervened' ? 'Intervened' : 'Passed');
        return `
          <div class="ox-ei-node">
            <span class="ox-ei-dot ${stCls}" aria-hidden="true"></span>
            <div class="ox-ei-node-body">
              <div class="ox-ei-node-top">
                <span class="ox-ei-node-name">${escapeHtml(n.name)}</span>
                ${n.stage ? `<span class="ox-ei-stage">${escapeHtml(n.stage)}</span>` : ''}
                <span class="ox-ei-pill ${stCls}">${stLabel}</span>
                <span class="ox-ei-ms">${n.latencyMs || 0}ms</span>
              </div>
              ${n.details ? `<div class="ox-ei-node-detail">${escapeHtml(n.details)}</div>` : ''}
            </div>
          </div>`;
      }).join('')
    : '<div class="ox-ei-empty">No engine transitions recorded for this turn.</div>';

  const chunkPills = Array.isArray(ram.chunkIds) && ram.chunkIds.length > 0
    ? `<div class="ox-ei-chunks">${ram.chunkIds.slice(0, 8).map(c => `<code>${escapeHtml(c)}</code>`).join('')}${ram.chunkIds.length > 8 ? `<span>+${ram.chunkIds.length - 8} more</span>` : ''}</div>`
    : '';

  const ramCard = `
    <div class="ox-ei-ram-strip">
      <div class="ox-ei-ram-hdr">
        <span class="ox-ei-ram-title">Virtual Memory (RAM) Paging</span>
        <span class="ox-ei-ram-stats">${ram.hits || 0} hits · ${(ram.tokensSaved || 0).toLocaleString()} tokens saved · ↑${ram.pagedOutCount || 0} paged out · ↓${ram.pagedInCount || 0} swapped in</span>
      </div>
      ${chunkPills}
    </div>`;

  const toolRows = steps.length > 0
    ? steps.map((s) => {
        const cls = s.status === 'error' ? 'is-blocked' : (s.status === 'blocked' ? 'is-intervened' : 'is-passed');
        return `
          <div class="ox-ei-tool-row">
            <span class="ox-ei-pill ${cls}">${escapeHtml(s.status)}</span>
            <span class="ox-ei-tool-name">${escapeHtml(s.summaryHeader || s.name)}</span>
            ${s.lspCheck ? `<span class="ox-ei-lsp-tag">LSP: ${escapeHtml(s.lspCheck)}</span>` : ''}
            <span class="ox-ei-ms">${s.durationMs || 0}ms</span>
          </div>`;
      }).join('')
    : '<div class="ox-ei-empty">No tool executions recorded.</div>';

  return `
    <div class="ox-ei-section">
      <div class="ox-ei-sec-title">Rust Engine Pipeline (${engines.length})</div>
      <div class="ox-ei-tree">${engineRows}</div>
    </div>
    ${ramCard}
    <div class="ox-ei-section">
      <div class="ox-ei-sec-title">Execution Steps (${steps.length})</div>
      <div class="ox-ei-tool-list">${toolRows}</div>
    </div>
  `;
}

function renderFilesImpactTabHtml(graph) {
  const files = Array.isArray(graph.fileImpact) ? graph.fileImpact : [];
  if (files.length === 0) {
    return '<div class="ox-ei-empty">No files were created, modified, or deleted during this turn.</div>';
  }
  return `<div class="ox-ei-files-list">${files.map((f) => {
    const base = shortBaseName(f.path);
    const st = f.reviewStatus || 'Pending';
    const stCls = st === 'Accepted' ? 'is-accepted' : (st === 'Rejected' ? 'is-rejected' : 'is-pending');
    const actCls = String(f.action || 'Modified').toLowerCase();
    const lspPill = f.lspErrors > 0
      ? `<span class="ox-ei-lsp-err">${f.lspErrors} LSP error${f.lspErrors === 1 ? '' : 's'}</span>`
      : '<span class="ox-ei-lsp-ok">LSP: 0</span>';
    const importersHtml = Array.isArray(f.importers) && f.importers.length > 0
      ? `<div class="ox-ei-importers"><span>Imported by:</span> ${f.importers.map(imp => `<code>${escapeHtml(shortBaseName(imp))}</code>`).join('')}</div>`
      : '<div class="ox-ei-importers is-none">No direct downstream callers indexed</div>';
    const actionBtns = st === 'Pending'
      ? `<button type="button" class="ox-ei-btn-accept" data-path="${escapeHtml(f.path)}">✓ Accept</button>
         <button type="button" class="ox-ei-btn-reject" data-path="${escapeHtml(f.path)}">✕ Reject</button>`
      : `<span class="ox-ei-status-pill ${stCls}">${st === 'Accepted' ? '✓ Accepted' : '✕ Reverted'}</span>`;

    return `
      <div class="ox-ei-file-card" data-file-path="${escapeHtml(f.path)}">
        <div class="ox-ei-file-top">
          <span class="ox-rf-action is-${escapeHtml(actCls)}">${escapeHtml(f.action || 'Modified')}</span>
          <button type="button" class="ox-ei-file-link" data-path="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">${escapeHtml(base)}</button>
          <span class="ox-rf-counts"><span class="is-add">+${f.additions ?? 0}</span> <span class="is-del">-${f.deletions ?? 0}</span></span>
          ${lspPill}
          <div class="ox-ei-file-actions">${actionBtns}</div>
        </div>
        <div class="ox-ei-file-path">${escapeHtml(f.path)}</div>
        ${importersHtml}
      </div>`;
  }).join('')}</div>`;
}

export function renderExecutionInspectorDrawer(card, executionGraph, modifiedFilesMap = null, opts = {}) {
  if (!card || !executionGraph) return null;

  const hasContent =
    (executionGraph.engineNodes?.length || 0) > 0 ||
    (executionGraph.toolSteps?.length || 0) > 0 ||
    (executionGraph.fileImpact?.length || 0) > 0;
  if (!hasContent) return null;

  card.querySelector('.ox-exec-inspector')?.remove();
  card.querySelector('.ox-inspect-toggle-btn')?.remove();

  const headerRight = card.querySelector('.ox-card-header-right') || card.querySelector('.timeline-card-header');
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'ox-inspect-toggle-btn';
  toggleBtn.setAttribute('aria-expanded', String(Boolean(opts.expanded)));
  toggleBtn.textContent = 'Inspect Pipeline & Files';
  if (headerRight) {
    headerRight.prepend(toggleBtn);
  }

  const drawer = document.createElement('section');
  drawer.className = 'ox-exec-inspector';
  drawer.hidden = !opts.expanded;

  const hasPending = (executionGraph.fileImpact || []).some(f => (f.reviewStatus || 'Pending') === 'Pending');
  const batchActionsHtml = (executionGraph.fileImpact?.length || 0) > 0 && hasPending
    ? `<div class="ox-ei-batch-actions">
         <button type="button" class="ox-ei-btn-accept-all">✓ Accept All</button>
         <button type="button" class="ox-ei-btn-reject-all">✕ Reject All</button>
       </div>`
    : '';

  drawer.innerHTML = `
    <div class="ox-ei-header">
      <div class="ox-ei-tabs" role="tablist">
        <button type="button" class="ox-ei-tab is-active" role="tab" data-ei-tab="pipeline" aria-selected="true">Pipeline Timeline</button>
        <button type="button" class="ox-ei-tab" role="tab" data-ei-tab="files" aria-selected="false">Modified Files &amp; Dependency Impact</button>
      </div>
      ${batchActionsHtml}
    </div>
    <div class="ox-ei-metrics-bar">${buildMetricsSummaryHtml(executionGraph)}</div>
    <div class="ox-ei-body" data-ei-pane="pipeline">${renderPipelineTabHtml(executionGraph)}</div>
    <div class="ox-ei-body" data-ei-pane="files" hidden>${renderFilesImpactTabHtml(executionGraph)}</div>
  `;

  const anchor = card.querySelector('.timeline-card-body') || card.querySelector('.msg-action-bar');
  if (anchor && anchor.parentElement === card) {
    card.insertBefore(drawer, anchor.nextSibling);
  } else {
    card.appendChild(drawer);
  }

  const setExpanded = (open) => {
    drawer.hidden = !open;
    toggleBtn.setAttribute('aria-expanded', String(open));
    toggleBtn.classList.toggle('is-open', open);
    if (open) drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  toggleBtn.addEventListener('click', () => {
    setExpanded(drawer.hidden);
  });

  const tabs = Array.from(drawer.querySelectorAll('.ox-ei-tab'));
  const panes = Array.from(drawer.querySelectorAll('.ox-ei-body'));
  tabs.forEach((t) => {
    t.addEventListener('click', () => {
      const key = t.dataset.eiTab;
      tabs.forEach((x) => {
        const active = x === t;
        x.classList.toggle('is-active', active);
        x.setAttribute('aria-selected', String(active));
      });
      panes.forEach((p) => {
        p.hidden = p.dataset.eiPane !== key;
      });
    });
  });

  const getFileInfo = (filePath) => {
    if (modifiedFilesMap instanceof Map && modifiedFilesMap.has(filePath)) {
      return modifiedFilesMap.get(filePath);
    }
    return (executionGraph.fileImpact || []).find(f => normalizePathKey(f.path) === normalizePathKey(filePath)) || null;
  };

  const rebindFileTabHandlers = () => {
    const filesPane = drawer.querySelector('[data-ei-pane="files"]');
    if (!filesPane) return;

    filesPane.querySelectorAll('.ox-ei-file-link').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fp = btn.dataset.path;
        if (!fp) return;
        try {
          const { openFileInTab } = await import('../editor/monaco.js');
          const fd = await invoke('read_file', { path: fp });
          openFileInTab(fd);
        } catch (_) {}
      });
    });

    filesPane.querySelectorAll('.ox-ei-btn-accept').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fp = btn.dataset.path;
        if (!fp) return;
        const info = getFileInfo(fp);
        const { acceptVfsFile } = await import('../editor/monaco.js');
        await acceptVfsFile(fp, { newContent: info?.newContent });
        if (info) info.reviewStatus = 'Accepted';
        updateExecutionFileReviewStatus(executionGraph, fp, 'Accepted');
        filesPane.innerHTML = renderFilesImpactTabHtml(executionGraph);
        rebindFileTabHandlers();
        import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});
      });
    });

    filesPane.querySelectorAll('.ox-ei-btn-reject').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fp = btn.dataset.path;
        if (!fp) return;
        const info = getFileInfo(fp);
        const { rejectVfsFile } = await import('../editor/monaco.js');
        await rejectVfsFile(fp, {
          oldContent: info?.oldContent,
          isNew: Boolean(info?.isNew || info?.action === 'Created'),
        });
        if (info) info.reviewStatus = 'Rejected';
        updateExecutionFileReviewStatus(executionGraph, fp, 'Rejected');
        filesPane.innerHTML = renderFilesImpactTabHtml(executionGraph);
        rebindFileTabHandlers();
        import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});
      });
    });
  };

  rebindFileTabHandlers();

  drawer.querySelector('.ox-ei-btn-accept-all')?.addEventListener('click', async () => {
    const paths = (executionGraph.fileImpact || []).map(f => f.path).filter(Boolean);
    const { acceptAllVfsFiles } = await import('../editor/monaco.js');
    await acceptAllVfsFiles(paths);
    updateExecutionFileReviewStatus(executionGraph, null, 'Accepted');
    const filesPane = drawer.querySelector('[data-ei-pane="files"]');
    if (filesPane) {
      filesPane.innerHTML = renderFilesImpactTabHtml(executionGraph);
      rebindFileTabHandlers();
    }
    const batchBox = drawer.querySelector('.ox-ei-batch-actions');
    if (batchBox) batchBox.innerHTML = '<span class="ox-ei-status-pill is-accepted">✓ All Accepted</span>';
    import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});
  });

  drawer.querySelector('.ox-ei-btn-reject-all')?.addEventListener('click', async () => {
    const paths = (executionGraph.fileImpact || []).map(f => f.path).filter(Boolean);
    const { rejectAllVfsFiles } = await import('../editor/monaco.js');
    await rejectAllVfsFiles(paths);
    updateExecutionFileReviewStatus(executionGraph, null, 'Rejected');
    const filesPane = drawer.querySelector('[data-ei-pane="files"]');
    if (filesPane) {
      filesPane.innerHTML = renderFilesImpactTabHtml(executionGraph);
      rebindFileTabHandlers();
    }
    const batchBox = drawer.querySelector('.ox-ei-batch-actions');
    if (batchBox) batchBox.innerHTML = '<span class="ox-ei-status-pill is-rejected">✕ All Reverted</span>';
    import('../components/chat-sessions.js').then(m => m.saveActiveSession()).catch(() => {});
  });

  const vfsSync = (e) => {
    if (!drawer.isConnected) {
      window.removeEventListener('orbital:vfs-file-resolved', vfsSync);
      return;
    }
    const detail = e.detail || {};
    const status = detail.action === 'accepted' ? 'Accepted' : 'Rejected';
    updateExecutionFileReviewStatus(executionGraph, detail.all ? null : detail.path, status);
    const filesPane = drawer.querySelector('[data-ei-pane="files"]');
    if (filesPane) {
      filesPane.innerHTML = renderFilesImpactTabHtml(executionGraph);
      rebindFileTabHandlers();
    }
    if (detail.all) {
      const batchBox = drawer.querySelector('.ox-ei-batch-actions');
      if (batchBox) {
        batchBox.innerHTML = `<span class="ox-ei-status-pill ${status === 'Accepted' ? 'is-accepted' : 'is-rejected'}">${status === 'Accepted' ? '✓ All Accepted' : '✕ All Reverted'}</span>`;
      }
    }
  };
  window.addEventListener('orbital:vfs-file-resolved', vfsSync);

  return {
    toggle: setExpanded,
    openFilesTab: () => {
      setExpanded(true);
      drawer.querySelector('.ox-ei-tab[data-ei-tab="files"]')?.click();
    },
  };
}

export function openLatestExecutionInspector() {
  const buttons = Array.from(document.querySelectorAll('.ox-inspect-toggle-btn'));
  const latestBtn = buttons[buttons.length - 1];
  if (!latestBtn) return false;
  if (latestBtn.getAttribute('aria-expanded') !== 'true') {
    latestBtn.click();
  } else {
    latestBtn.closest('.timeline-card')?.querySelector('.ox-exec-inspector')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  return true;
}
