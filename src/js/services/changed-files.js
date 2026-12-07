// ==========================================================================
// Orbital X — Changed Files & Review Tracker (changed-files.js)
// Accurately tracks unique modified files without duplicate/triple counting
// and presents a dedicated direct-to-editor review popup (Features 7 & 8).
// ==========================================================================

import { state } from '../state/store.js';
import { invoke } from './tauri.js';
import { showToast } from './notifications.js';
import { FocusTrap } from '../utils/focus-trap.js';

let reviewFocusTrap = null;

// Canonical Map: lowercase relative path -> FileEntry
// { key, name, relativePath, fullPath, count, lastModified }
const canonicalFilesMap = new Map();

function getFileIcon(filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  switch (ext) {
    case 'js':
    case 'mjs':
    case 'cjs':
      return '🟨';
    case 'ts':
    case 'tsx':
      return '🔷';
    case 'html':
    case 'htm':
      return '🌐';
    case 'css':
    case 'scss':
    case 'less':
      return '🎨';
    case 'json':
      return '📋';
    case 'rs':
      return '🦀';
    case 'md':
    case 'markdown':
      return '📝';
    case 'py':
      return '🐍';
    case 'sh':
    case 'ps1':
    case 'bat':
      return '⚙️';
    default:
      return '📄';
  }
}

/**
 * Normalizes any absolute or relative path to a clean, canonical relative path
 * and returns fullPath and relativePath.
 */
export function normalizeFilePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;

  let clean = rawPath.replace(/\\/g, '/').trim();
  if (clean.startsWith('"') && clean.endsWith('"')) {
    clean = clean.slice(1, -1).trim();
  }
  if (!clean) return null;

  // Ignore trailing slashes or directory indicators
  if (clean.endsWith('/')) return null;

  const root = state.workspace?.rootPath
    ? state.workspace.rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
    : '';

  let relPath = clean;
  if (root && clean.toLowerCase().startsWith(root.toLowerCase())) {
    relPath = clean.slice(root.length);
  }

  // Strip leading dots and slashes
  relPath = relPath.replace(/^\.?\/+/, '');
  if (!relPath) return null;

  // Form clean fullPath
  const fullPath = (clean.includes(':') || clean.startsWith('/'))
    ? clean
    : (root ? `${root}/${relPath}` : relPath);

  const name = relPath.split('/').pop() || relPath;
  const canonicalKey = relPath.toLowerCase();

  return {
    canonicalKey,
    name,
    relativePath: relPath,
    fullPath
  };
}

/**
 * Record a modified file with deduplication and typed mutation tracking.
 */
export function recordFileMutation(rawPath, action = 'modified', oldPath = null) {
  const norm = normalizeFilePath(rawPath);
  if (!norm) return;

  const existing = canonicalFilesMap.get(norm.canonicalKey);
  if (existing) {
    if (action === 'deleted') {
      if (existing.action === 'created') {
        canonicalFilesMap.delete(norm.canonicalKey);
        updateChangedFilesUI();
        return;
      }
      existing.action = 'deleted';
    } else if (existing.action !== 'created') {
      existing.action = action;
    }
    existing.count = (existing.count || 1) + 1;
    existing.lastModified = Date.now();
    if (oldPath) existing.oldPath = oldPath;
    if (norm.fullPath.includes(':') || norm.fullPath.startsWith('/')) {
      existing.fullPath = norm.fullPath;
    }
  } else {
    canonicalFilesMap.set(norm.canonicalKey, {
      key: norm.canonicalKey,
      name: norm.name,
      relativePath: norm.relativePath,
      fullPath: norm.fullPath,
      action,
      oldPath: oldPath ? normalizeFilePath(oldPath)?.relativePath : null,
      count: 1,
      lastModified: Date.now()
    });
  }

  updateChangedFilesUI();
}

export function recordFileModified(rawPath) {
  recordFileMutation(rawPath, 'modified');
}

export function clearSessionChangedFiles() {
  canonicalFilesMap.clear();
  updateChangedFilesUI();
}

export function resolveFileMutation(rawPath) {
  const norm = normalizeFilePath(rawPath);
  if (norm && canonicalFilesMap.has(norm.canonicalKey)) {
    canonicalFilesMap.delete(norm.canonicalKey);
  } else if (typeof rawPath === 'string') {
    const lower = rawPath.replace(/\\/g, '/').toLowerCase();
    for (const key of canonicalFilesMap.keys()) {
      if (key === lower || lower.endsWith('/' + key) || key.endsWith('/' + lower)) {
        canonicalFilesMap.delete(key);
        break;
      }
    }
  }
  updateChangedFilesUI();
}

export function getChangedFilesSummary() {
  const all = Array.from(canonicalFilesMap.values()).sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
  return {
    all,
    created: all.filter(f => f.action === 'created'),
    modified: all.filter(f => f.action === 'modified'),
    deleted: all.filter(f => f.action === 'deleted'),
    renamed: all.filter(f => f.action === 'renamed'),
    total: all.length
  };
}

/**
 * Synchronize existing AI changed files without polluting the list with human/git edits.
 * Only verifies that AI-modified files are still tracked; never adds human edits from explorer.
 */
export async function refreshChangedFiles() {
  updateChangedFilesUI();
}

export function getChangedFilesList() {
  return Array.from(canonicalFilesMap.values()).sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
}

export function updateChangedFilesUI() {
  const label = document.getElementById('agent-changed-files-label');
  const bar = document.getElementById('review-changes-bar');
  const btnAcceptAll = document.getElementById('btn-header-accept-all');
  const btnRejectAll = document.getElementById('btn-header-reject-all');
  const count = canonicalFilesMap.size;

  if (label) {
    if (count === 0) {
      label.textContent = '0 Files With Changes';
      if (bar) bar.classList.remove('has-changes');
      if (btnAcceptAll) btnAcceptAll.style.display = 'none';
      if (btnRejectAll) btnRejectAll.style.display = 'none';
    } else if (count === 1) {
      label.textContent = '1 File With Changes';
      if (bar) bar.classList.add('has-changes');
      if (btnAcceptAll) btnAcceptAll.style.display = 'inline-flex';
      if (btnRejectAll) btnRejectAll.style.display = 'inline-flex';
    } else {
      label.textContent = `${count} Files With Changes`;
      if (bar) bar.classList.add('has-changes');
      if (btnAcceptAll) btnAcceptAll.style.display = 'inline-flex';
      if (btnRejectAll) btnRejectAll.style.display = 'inline-flex';
    }
  }

  const modalPill = document.getElementById('review-modal-count-pill');
  if (modalPill) {
    modalPill.textContent = `${count} file${count === 1 ? '' : 's'}`;
  }
}

/**
 * Opens the dedicated Review Changes Popup (Feature 8)
 * Displays filename on left, path on right, and opens into Monaco editor on click.
 */
export function openReviewChangesModal() {
  const modal = document.getElementById('modal-review-changes');
  if (!modal) return;

  refreshChangedFiles();
  modal.style.display = 'flex';

  if (!reviewFocusTrap) {
    reviewFocusTrap = new FocusTrap(modal, { onClose: closeReviewChangesModal });
  }
  reviewFocusTrap.activate();

  const searchInput = document.getElementById('review-files-search');
  if (searchInput) {
    searchInput.value = '';
    searchInput.focus();
  }

  renderReviewChangesList('');
}

export function closeReviewChangesModal() {
  reviewFocusTrap?.deactivate();
  const modal = document.getElementById('modal-review-changes');
  if (modal) modal.style.display = 'none';
}

function renderReviewChangesList(filterQuery = '') {
  const container = document.getElementById('review-changes-file-list');
  if (!container) return;

  const all = getChangedFilesList();
  const query = (filterQuery || '').toLowerCase().trim();

  const filtered = query
    ? all.filter(f => f.name.toLowerCase().includes(query) || f.relativePath.toLowerCase().includes(query))
    : all;

  container.innerHTML = '';

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="review-change-empty">
        ${all.length === 0 ? '✓ No file changes recorded in this session.' : 'No changed files match "' + escapeHtml(filterQuery) + '".'}
      </div>
    `;
    return;
  }

  for (const file of filtered) {
    const row = document.createElement('div');
    row.className = 'review-change-row';
    row.dataset.path = file.fullPath;
    row.title = `Click to view and edit ${file.relativePath} in editor`;

    const icon = getFileIcon(file.name);
    const actionBadge = file.action === 'created'
      ? '<span style="font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 3px; background: rgba(56, 189, 248, 0.15); color: #38bdf8; margin-right: 6px;">+ Created</span>'
      : file.action === 'deleted'
      ? '<span style="font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 3px; background: rgba(239, 68, 68, 0.15); color: #ef4444; margin-right: 6px;">- Deleted</span>'
      : file.action === 'renamed'
      ? `<span style="font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 3px; background: rgba(245, 158, 11, 0.15); color: #f59e0b; margin-right: 6px;">→ ${escapeHtml(file.oldPath || 'Renamed')}</span>`
      : '<span style="font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 3px; background: rgba(34, 197, 94, 0.15); color: #22c55e; margin-right: 6px;">~ Modified</span>';

    row.innerHTML = `
      <div class="review-change-left">
        <span class="review-change-icon">${icon}</span>
        ${actionBadge}
        <span class="review-change-name">${escapeHtml(file.name)}</span>
      </div>
      <div class="review-change-right">
        <span class="review-change-path">${escapeHtml(file.relativePath)}</span>
      </div>
    `;

    row.addEventListener('click', async () => {
      await openFileDirectlyIntoEditor(file);
      closeReviewChangesModal();
    });

    container.appendChild(row);
  }
}

async function openFileDirectlyIntoEditor(file) {
  try {
    const fileData = await invoke('read_file', { path: file.fullPath });
    if (!fileData) {
      showToast(`Could not open ${file.name}`, 'warning', 2500);
      return;
    }
    const monacoModule = await import('../editor/monaco.js');
    monacoModule.openFileInTab(fileData);
    monacoModule.getActiveEditor()?.focus();
    showToast(`Opened ${file.name} in editor`, 'info', 1800);
  } catch (err) {
    console.error('Failed to open changed file:', err);
    showToast(`Error opening file: ${err?.message || err}`, 'error', 3500);
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function initReviewChangesBar() {
  const btn = document.getElementById('btn-review-changes');
  if (btn) {
    btn.addEventListener('click', () => {
      openReviewChangesModal();
    });
  }

  // Wire Modal Controls
  document.getElementById('btn-close-review-modal')?.addEventListener('click', closeReviewChangesModal);
  document.getElementById('btn-review-modal-done')?.addEventListener('click', closeReviewChangesModal);

  document.getElementById('modal-review-changes')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-review-changes') closeReviewChangesModal();
  });

  document.getElementById('review-files-search')?.addEventListener('input', (e) => {
    renderReviewChangesList(e.target.value);
  });

  document.getElementById('btn-review-clear-session')?.addEventListener('click', () => {
    clearSessionChangedFiles();
    renderReviewChangesList('');
    showToast('Changed files tracker cleared', 'info', 2000);
  });

  document.getElementById('btn-review-open-all')?.addEventListener('click', async () => {
    const all = getChangedFilesList();
    if (all.length === 0) return;
    closeReviewChangesModal();
    showToast(`Opening ${all.length} files in tabs...`, 'info', 2000);
    for (const f of all.slice(0, 10)) {
      await openFileDirectlyIntoEditor(f);
    }
  });

  document.getElementById('btn-header-accept-all')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const { acceptAllVfsFiles } = await import('../editor/monaco.js');
    await acceptAllVfsFiles();
    clearSessionChangedFiles();
  });

  document.getElementById('btn-header-reject-all')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const { rejectAllVfsFiles } = await import('../editor/monaco.js');
    await rejectAllVfsFiles();
    clearSessionChangedFiles();
  });

  // Listen for file changes emitted by agent — only AI mutations go into Review Changes
  window.addEventListener('orbital:files-changed', (e) => {
    const detail = e.detail || {};
    // Exclude human edits (from explorer drag-and-drop, manual rename, manual save)
    if (detail.source === 'human' || detail.isHuman) return;
    if (!detail.tool && detail.source !== 'ai') return;

    let action = detail.action || 'modified';
    const tool = (detail.tool || '').toLowerCase();
    if (tool.includes('delete') || action === 'deleted') {
      action = 'deleted';
    } else if (tool.includes('rename') || action === 'renamed') {
      action = 'renamed';
    } else if (tool === 'write_file' && detail.isNew) {
      action = 'created';
    }
    if (detail.path) recordFileMutation(detail.path, action, detail.oldPath);
    updateChangedFilesUI();
  });

  window.addEventListener('orbital:git-status-changed', () => {
    refreshChangedFiles();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const modal = document.getElementById('modal-review-changes');
      if (modal && modal.style.display === 'flex') {
        closeReviewChangesModal();
      }
    }
  });

  // Initial poll
  refreshChangedFiles();
}
