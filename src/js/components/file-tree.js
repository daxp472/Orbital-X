// ==========================================================================
// Orbital X — File Tree Component (file-tree.js)
// ==========================================================================

import { state } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { openFileInTab } from '../editor/monaco.js';
import { showInputDialog, showConfirmDialog, showAlertDialog } from '../services/dialogs.js';

// L2/L3: recents + favorites state
let recentFiles = [];
try { recentFiles = JSON.parse(localStorage.getItem('orbital_recent_files') || '[]'); } catch (e) { recentFiles = []; }
let favorites = []; // { path, name }
let treeFilter = '';
// Persistent set of expanded folder relative paths to preserve user navigation state across agent mutations
const expandedDirectoryPaths = new Set();

export function getRecentFiles() { return recentFiles; }

function pushRecentFile(path, name) {
  recentFiles = [{ path, name }, ...recentFiles.filter(r => r.path !== path)].slice(0, 10);
  try { localStorage.setItem('orbital_recent_files', JSON.stringify(recentFiles)); } catch (e) { /* quota */ }
  renderExplorerTopSections();
}

async function loadFavorites() {
  try {
    const res = await invoke('read_file', { path: '.orbital/favorites.json' });
    const parsed = JSON.parse(res.content || '[]');
    favorites = Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    favorites = [];
  }
}

async function saveFavorites() {
  try {
    await invoke('save_file', {
      path: '.orbital/favorites.json',
      content: JSON.stringify(favorites, null, 2),
      description: 'Favorites update',
    });
  } catch (e) { console.warn('favorites save failed', e); }
}

// L1: extension → colored-letter icon map (no CDN dependency — CSP blocks
// external font styles; this keeps identical semantics to devicons mapping)
const EXT_ICON_MAP = {
  js: { c: '#f5de19', t: 'JS' }, mjs: { c: '#f5de19', t: 'JS' }, cjs: { c: '#f5de19', t: 'JS' },
  ts: { c: '#3178c6', t: 'TS' }, tsx: { c: '#3178c6', t: 'TS' },
  rs: { c: '#dea584', t: 'RS' }, py: { c: '#3572A5', t: 'PY' },
  html: { c: '#e34c26', t: '<>' }, css: { c: '#563d7c', t: 'CSS' }, scss: { c: '#c6538c', t: 'SCS' },
  json: { c: '#8bc34a', t: '{}' }, md: { c: '#8c959f', t: 'MD' },
  go: { c: '#00ADD8', t: 'GO' }, java: { c: '#b07219', t: 'JV' },
  toml: { c: '#9c4221', t: 'TML' }, yml: { c: '#cb171e', t: 'YML' }, yaml: { c: '#cb171e', t: 'YML' },
  lock: { c: '#6e7681', t: 'LCK' }, sql: { c: '#dd6b20', t: 'SQL' }, sh: { c: '#89e051', t: 'SH' },
};

export function getTypedFileIcon(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  const meta = EXT_ICON_MAP[ext];
  if (!meta) return { text: '·', color: 'var(--text-muted)' };
  return meta;
}
import { showToast } from '../services/notifications.js';

export function getFileSvgIcon(filename, isDir, isExpanded) {
  if (isDir) {
    const lower = (filename || '').toLowerCase();
    if (lower === '.github') {
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" class="tree-svg-icon" style="color: #94a3b8;"><path fill-rule="evenodd" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"></path></svg>`;
    }
    if (lower === '.agents' || lower === '.claude' || lower === '.orbital') {
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="#c084fc" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" class="tree-svg-icon"><circle cx="8" cy="8" r="5"/><path d="M8 5v6M5 8h6"/></svg>`;
    }
    if (lower === 'src' || lower === 'scripts') {
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><path d="M1.5 3A1.5 1.5 0 0 1 3 1.5h2.879a1.5 1.5 0 0 1 1.06.44l1.122 1.12a.5.5 0 0 0 .353.147H13A1.5 1.5 0 0 1 14.5 4.7v7.8a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12.5V3z" fill="#0284c7" opacity="0.85"/><path d="M5.5 8.5L4 10l1.5 1.5M10.5 8.5L12 10l-1.5 1.5" stroke="#fff" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    if (lower === 'node_modules') {
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="#22c55e" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" class="tree-svg-icon"><path d="M8 1.5L2.5 4.5v7L8 14.5l5.5-3v-7L8 1.5z"/><path d="M2.5 4.5L8 7.5l5.5-3M8 7.5v7"/></svg>`;
    }
    if (lower === 'target' || lower === 'dist' || lower === 'release' || lower === 'build') {
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><path d="M1.5 3A1.5 1.5 0 0 1 3 1.5h2.879a1.5 1.5 0 0 1 1.06.44l1.122 1.12a.5.5 0 0 0 .353.147H13A1.5 1.5 0 0 1 14.5 4.7v7.8a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12.5V3z" fill="#ec4899" opacity="0.85"/><circle cx="8" cy="8.5" r="2.5" stroke="#fff" stroke-width="1"/></svg>`;
    }
    if (isExpanded) {
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon folder-svg"><path d="M1.5 3A1.5 1.5 0 0 1 3 1.5h2.879a1.5 1.5 0 0 1 1.06.44l1.122 1.12a.5.5 0 0 0 .353.147H13A1.5 1.5 0 0 1 14.5 4.7v1.8H2V3.5a.5.5 0 0 1 .5-.5z" fill="#94a3b8"/><path d="M1.5 6.5h13a.5.5 0 0 1 .49.6l-1.3 6.5a1 1 0 0 1-.98.8H3.29a1 1 0 0 1-.98-.8l-1.3-6.5a.5.5 0 0 1 .49-.6z" fill="#cbd5e1" stroke="#64748b" stroke-width="0.6"/></svg>`;
    }
    return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon folder-svg"><path d="M1.5 3A1.5 1.5 0 0 1 3 1.5h2.879a1.5 1.5 0 0 1 1.06.44l1.122 1.12a.5.5 0 0 0 .353.147H13A1.5 1.5 0 0 1 14.5 4.7v7.8a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12.5V3z" fill="#8094ad" stroke="#64748b" stroke-width="0.5"/><path d="M2.5 4.8h11v7.2a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V4.8z" fill="#94a3b8" opacity="0.3"/></svg>`;
  }

  const ext = (filename || '').split('.').pop().toLowerCase();
  const lower = (filename || '').toLowerCase();

  if (lower.startsWith('license')) {
    return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><circle cx="8" cy="8" r="6" stroke="#eab308" stroke-width="1.2"/><path d="M8 5v4M8 11h.01" stroke="#eab308" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }
  if (lower === '.gitignore' || lower === '.gitmodules' || lower === '.gitattributes') {
    return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><rect x="8" y="1" width="8" height="8" rx="1.5" transform="rotate(45 8 1)" fill="#ef4444"/><circle cx="8" cy="6.6" r="1.3" fill="#fff"/><circle cx="5.6" cy="9" r="1.3" fill="#fff"/><circle cx="10.4" cy="9" r="1.3" fill="#fff"/></svg>`;
  }
  if (lower.endsWith('.lock') || lower === 'cargo.lock' || lower === 'package-lock.json' || lower === 'yarn.lock' || lower === 'pnpm-lock.yaml' || lower === 'gemfile.lock') {
    return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><rect x="3.5" y="6.5" width="9" height="7.5" rx="1.5" fill="#64748b"/><path d="M5.5 6.5V4.5a2.5 2.5 0 0 1 5 0v2" stroke="#94a3b8" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="10" r="1.2" fill="#fff"/></svg>`;
  }
  if (lower.startsWith('dockerfile') || lower.includes('docker-compose')) {
    return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="#38bdf8" stroke-width="1.2" class="tree-svg-icon"><rect x="2" y="6" width="12" height="7" rx="1.5"/><path d="M4 6V4h2v2M7 6V3h2v3M10 6V4h2v2"/></svg>`;
  }
  if (lower === 'makefile' || lower === 'gnumakefile') {
    return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="#f59e0b" stroke-width="1.2" stroke-linecap="round" class="tree-svg-icon"><circle cx="8" cy="8" r="3"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3.05 3.05l1.41 1.41M11.54 11.54l1.41 1.41M3.05 12.95l1.41-1.41M11.54 4.46l1.41-1.41"/></svg>`;
  }

  switch (ext) {
    case 'rs':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><circle cx="8" cy="8" r="6" stroke="#ea580c" stroke-width="1.4"/><circle cx="8" cy="8" r="2.2" fill="#ea580c"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" stroke="#ea580c" stroke-width="1.3" stroke-linecap="round"/></svg>`;
    case 'js':
    case 'mjs':
    case 'cjs':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><rect x="1.5" y="1.5" width="13" height="13" rx="2" fill="#eab308"/><text x="4" y="11.5" font-family="-apple-system, system-ui, sans-serif" font-size="8.5" font-weight="900" fill="#000">JS</text></svg>`;
    case 'ts':
    case 'mts':
    case 'cts':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><rect x="1.5" y="1.5" width="13" height="13" rx="2" fill="#3b82f6"/><text x="4" y="11.5" font-family="-apple-system, system-ui, sans-serif" font-size="8.5" font-weight="900" fill="#fff">TS</text></svg>`;
    case 'tsx':
    case 'jsx':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><ellipse cx="8" cy="8" rx="6.5" ry="2.5" stroke="#06b6d4" stroke-width="1.2" transform="rotate(30 8 8)"/><ellipse cx="8" cy="8" rx="6.5" ry="2.5" stroke="#06b6d4" stroke-width="1.2" transform="rotate(90 8 8)"/><ellipse cx="8" cy="8" rx="6.5" ry="2.5" stroke="#06b6d4" stroke-width="1.2" transform="rotate(150 8 8)"/><circle cx="8" cy="8" r="1.3" fill="#06b6d4"/></svg>`;
    case 'html':
    case 'htm':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><path d="M2.5 1.5h11l-1 11.5L8 14.5l-4.5-1.5-1-11.5z" fill="#f97316" opacity="0.2" stroke="#f97316" stroke-width="1.2"/><path d="M5.5 6L4 8l1.5 2M10.5 6l1.5 2-1.5 2M9 5l-2 6" stroke="#f97316" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case 'css':
    case 'scss':
    case 'sass':
    case 'less':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><path d="M2.5 1.5h11l-1 11.5L8 14.5l-4.5-1.5-1-11.5z" fill="#8b5cf6" opacity="0.2" stroke="#8b5cf6" stroke-width="1.2"/><text x="4.5" y="11" font-family="monospace" font-size="8" font-weight="900" fill="#a78bfa">#</text></svg>`;
    case 'json':
    case 'jsonc':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><text x="2" y="12" font-family="monospace" font-size="11" font-weight="800" fill="#eab308">{ }</text></svg>`;
    case 'md':
    case 'markdown':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><rect x="1.5" y="3" width="13" height="10" rx="1.5" stroke="#38bdf8" stroke-width="1.2"/><path d="M4 10V6l2 2 2-2v4M12 8.5l-1.5 1.5L9 8.5M10.5 6v4" stroke="#38bdf8" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case 'toml':
    case 'yaml':
    case 'yml':
    case 'conf':
    case 'config':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="#a855f7" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" class="tree-svg-icon"><circle cx="8" cy="8" r="2.5"/><path d="M8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.75 3.75l1.06 1.06M11.19 11.19l1.06 1.06M3.75 12.25l1.06-1.06M11.19 4.81l1.06-1.06"/></svg>`;
    case 'py':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><path d="M8 1.5a3.5 3.5 0 0 0-3.5 3.5v1.5H8V8H2.5A2.5 2.5 0 0 0 0 10.5" stroke="#3b82f6" stroke-width="1.2"/><path d="M8 14.5a3.5 3.5 0 0 0 3.5-3.5V9.5H8V8h5.5A2.5 2.5 0 0 0 16 5.5" stroke="#eab308" stroke-width="1.2"/></svg>`;
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'svg':
    case 'webp':
    case 'ico':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><rect x="2" y="2.5" width="12" height="11" rx="2" stroke="#c084fc" stroke-width="1.2"/><circle cx="5.5" cy="5.5" r="1.2" fill="#c084fc"/><path d="M2.5 11.5l3.5-3.5 2.5 2.5 3-3 2 2" stroke="#c084fc" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'cmd':
    case 'bat':
    case 'ps1':
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><rect x="2" y="2.5" width="12" height="11" rx="2" stroke="#22c55e" stroke-width="1.2"/><path d="M4.5 5.5l2.5 2.5-2.5 2.5M8 10.5h3.5" stroke="#22c55e" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    default:
      return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" class="tree-svg-icon"><path d="M3.5 2.5A1 1 0 0 1 4.5 1.5h5.586a1 1 0 0 1 .707.293l2.414 2.414a1 1 0 0 1 .293.707V13.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-11z" stroke="#94a3b8" stroke-width="1.2"/><polyline points="10 1.5 10 4.5 13 4.5" stroke="#94a3b8" stroke-width="1.2"/></svg>`;
  }
}

export function getFileIcon(filename, isDir, isExpanded) {
  return getFileSvgIcon(filename, isDir, isExpanded);
}

export async function loadWorkspace(rootPath, cachedMeta = null) {
  if (state.workspace.rootPath !== rootPath) {
    expandedDirectoryPaths.clear();
  }
  await loadFavorites();
  renderExplorerTopSections();
  try {
    const meta = cachedMeta || await invoke('set_workspace', { path: rootPath });
    if (meta) {
      state.workspace.rootPath = meta.root_path;
      state.workspace.name = meta.name;

      // Update UI headers
      const headerTitle = document.getElementById('header-workspace-name');
      if (headerTitle) headerTitle.textContent = meta.name;

      const sbWorkspace = document.getElementById('sb-workspace-text');
      if (sbWorkspace) sbWorkspace.textContent = meta.name;
    }

    await refreshFileTree();

    // STRICT WORKSPACE ISOLATION:
    // Flush & reload all workspace-scoped state cleanly
    try {
      const { onWorkspaceChanged: onChatWorkspaceChanged } = await import('./chat-sessions.js');
      await onChatWorkspaceChanged(state.workspace.rootPath);
    } catch (e) {
      console.warn("Failed to isolate chat sessions on workspace switch:", e);
    }

    try {
      const { onWorkspaceChanged: onMemWorkspaceChanged } = await import('./memory.js');
      await onMemWorkspaceChanged();
    } catch (e) {
      console.warn("Failed to isolate memory on workspace switch:", e);
    }

    try {
      const { onWorkspaceOpened: onTermWorkspaceOpened } = await import('./terminal.js');
      await onTermWorkspaceOpened(state.workspace.rootPath);
    } catch (e) {
      console.warn("Failed to isolate terminal on workspace switch:", e);
    }

    try {
      const { refreshSkills } = await import('./skills.js');
      await refreshSkills();
    } catch (e) {
      console.warn("Failed to refresh skills on workspace switch:", e);
    }
  } catch (e) {
    console.error("Could not open workspace:", e);
    throw e;
  }
}

let gitStatusMap = new Map(); // relPath -> 'M' | 'U' | 'D' | 'A'
let gitDirBubbles = new Set(); // relDirPath with modified/untracked/deleted descendants
let diagErrorPaths = new Set(); // relPath with Monaco error markers
let isFilterBarOpen = false;

function normalizeRelPath(p) {
  let s = String(p || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const root = String(state.workspace?.rootPath || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (root && s.toLowerCase().startsWith(root.toLowerCase() + '/')) {
    s = s.slice(root.length + 1);
  }
  return s.replace(/^\.\//, '').replace(/^\/+/, '');
}

let vfsStagedMap = new Map();

function mergeVfsStagedNodesIntoTree(treeNode) {
  if (!treeNode || !Array.isArray(treeNode.children) || vfsStagedMap.size === 0) return;
  for (const [relPath, kind] of vfsStagedMap.entries()) {
    if (!relPath || kind === 'deleted') continue;
    const parts = relPath.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    let cur = treeNode;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const isFile = i === parts.length - 1;
      const partialRel = parts.slice(0, i + 1).join('/');
      if (!Array.isArray(cur.children)) cur.children = [];
      let child = cur.children.find(c => String(c.name || '').toLowerCase() === seg.toLowerCase());
      if (!child) {
        child = {
          name: seg,
          path: partialRel,
          is_directory: !isFile,
          children: isFile ? null : [],
          is_vfs_staged: true,
        };
        cur.children.push(child);
        cur.children.sort((a, b) => {
          if (Boolean(a.is_directory) !== Boolean(b.is_directory)) return a.is_directory ? -1 : 1;
          return String(a.name || '').localeCompare(String(b.name || ''));
        });
      }
      cur = child;
    }
  }
}

async function refreshGitAndDiagMaps() {
  const nextStatus = new Map();
  const nextBubbles = new Set();
  try {
    const raw = await invoke('get_git_status');
    const lines = Array.isArray(raw) ? raw : String(raw || '').split(/\r?\n/);
    for (const line of lines) {
      if (!line || line.length < 3) continue;
      let code = '';
      let filePath = '';
      if (typeof line === 'object') {
        code = String(line.status || line.code || 'M').trim();
        filePath = normalizeRelPath(line.path || line.file || '');
      } else {
        const xy = line.slice(0, 2);
        filePath = normalizeRelPath(line.slice(3).trim().replace(/^"(.*)"$/, '$1').split(' -> ').pop());
        if (xy.includes('?')) code = 'U';
        else if (xy.includes('D')) code = 'D';
        else if (xy.includes('A')) code = 'A';
        else code = 'M';
      }
      if (!filePath) continue;
      nextStatus.set(filePath, code);
      const parts = filePath.split('/');
      for (let i = 1; i < parts.length; i++) {
        nextBubbles.add(parts.slice(0, i).join('/'));
      }
    }
  } catch (_) {}

  const nextDiags = new Set();
  try {
    if (typeof monaco !== 'undefined' && monaco?.editor?.getModelMarkers) {
      const markers = monaco.editor.getModelMarkers({});
      const root = normalizeRelPath(state.workspace.rootPath || '').toLowerCase();
      for (const m of markers) {
        if (m.severity >= 8 && m.resource) {
          let p = normalizeRelPath(m.resource.path || '');
          if (root && p.toLowerCase().startsWith(root + '/')) {
            p = p.slice(root.length + 1);
          }
          if (p) {
            nextDiags.add(p);
            const parts = p.split('/');
            for (let i = 1; i < parts.length; i++) nextDiags.add(parts.slice(0, i).join('/'));
          }
        }
      }
    }
  } catch (_) {}

  gitStatusMap = nextStatus;
  gitDirBubbles = nextBubbles;
  diagErrorPaths = nextDiags;

  const nextVfs = new Map();
  try {
    const diffs = await invoke('vfs_get_pending_diffs');
    if (Array.isArray(diffs)) {
      for (const d of diffs) {
        const rel = normalizeRelPath(d?.path || '');
        if (!rel) continue;
        const status = d?.is_deleted ? 'deleted' : (d?.is_new_file ? 'created' : 'modified');
        nextVfs.set(rel, status);
      }
    }
  } catch (_) {}
  vfsStagedMap = nextVfs;
}

export async function refreshFileTree() {
  const container = document.getElementById('file-tree-container');
  if (!container || !state.workspace.rootPath) return;

  // Preserve scroll position and active file selection across tree updates
  const savedScrollTop = container.scrollTop;
  const selectedNode = container.querySelector('.tree-node.selected');
  const selectedPath = selectedNode ? (selectedNode.dataset.path || null) : null;

  try {
    const [tree] = await Promise.all([
      invoke('get_file_tree', { max_depth: 4 }),
      refreshGitAndDiagMaps(),
    ]);
    state.workspace.files = tree;
    mergeVfsStagedNodesIntoTree(tree);
    renderTree(tree, container, { selectedPath, savedScrollTop });
    if (treeFilter) applyTreeFilter();
  } catch (e) {
    container.innerHTML = `<div style="padding: 12px; color: var(--accent-red); font-size: 12px;">Error loading tree: ${e}</div>`;
  }
}

function renderTree(treeNode, container, options = {}) {
  const { selectedPath = null, savedScrollTop = 0 } = options;

  if (!treeNode || !treeNode.children) {
    container.innerHTML = '<div style="padding: 12px; color: var(--text-muted); font-size: 12px;">Empty folder</div>';
    return;
  }

  const list = document.createElement('div');
  list.style.display = 'flex';
  list.style.flexDirection = 'column';

  treeNode.children.forEach(child => {
    buildNodeElement(child, list, 0);
  });

  // Targeted swap into container preserving exact scroll position and active selection
  container.innerHTML = '';
  container.appendChild(list);

  if (selectedPath) {
    try {
      const escaped = CSS.escape(selectedPath);
      const matching = container.querySelector(`.tree-node[data-path="${escaped}"]`);
      if (matching) matching.classList.add('selected');
    } catch (_) {}
  }
  container.scrollTop = savedScrollTop;
  wireTreeDragDrop();
}

function buildNodeElement(node, parentElem, indentLevel) {
  const nodeRow = document.createElement('div');
  nodeRow.className = 'tree-node';
  nodeRow.style.paddingLeft = `${indentLevel * 14 + 8}px`;

  // Preserve folder expansion: check if path is in persistent set
  let isExpanded = expandedDirectoryPaths.has(node.path);

  const arrow = document.createElement('span');
  arrow.className = `tree-arrow ${node.is_directory ? '' : 'leaf'} ${isExpanded ? 'expanded' : ''}`;
  arrow.innerHTML = node.is_directory
    ? '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="tree-chevron-svg"><polyline points="6 4 10 8 6 12"></polyline></svg>'
    : '';
  nodeRow.appendChild(arrow);

  const icon = document.createElement('span');
  icon.className = 'tree-icon';
  icon.innerHTML = getFileSvgIcon(node.name, node.is_directory, isExpanded);
  nodeRow.appendChild(icon);

  nodeRow.dataset.isDir = node.is_directory ? 'true' : 'false';
  nodeRow.dataset.path = node.path;
  nodeRow.dataset.name = node.name;
  nodeRow.draggable = true;

  nodeRow.addEventListener('dragstart', (e) => {
    if (e.target.closest('.tree-arrow')) {
      e.preventDefault();
      return;
    }
    e.stopPropagation();
    setDragSession({
      path: node.path,
      isDir: node.is_directory,
      name: node.name,
      el: nodeRow
    });
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData('text/plain', node.path);
      e.dataTransfer.setData('application/orbital-path', node.path);
      e.dataTransfer.setData('application/orbital-is-dir', node.is_directory ? 'true' : 'false');
    } catch (_) {}
    nodeRow.classList.add('dragging');
  });

  nodeRow.addEventListener('dragend', () => {
    cleanupDragSession();
  });
  const label = document.createElement('span');
  label.className = 'tree-label';
  label.textContent = node.name;
  label.style.overflow = 'hidden';
  label.style.textOverflow = 'ellipsis';
  label.style.whiteSpace = 'nowrap';
  nodeRow.appendChild(label);

  // Git status, VFS staged, & diagnostic badges (right-aligned)
  const relKey = normalizeRelPath(node.path);
  const gitCode = gitStatusMap.get(relKey);
  const vfsStatus = vfsStagedMap.get(relKey) || (node.is_vfs_staged && !node.is_directory ? 'created' : null);
  const hasDirBubble = node.is_directory && gitDirBubbles.has(relKey);
  const hasDiag = diagErrorPaths.has(relKey);

  if (gitCode || vfsStatus || hasDirBubble || hasDiag) {
    const badges = document.createElement('span');
    badges.className = 'tree-node-badges';
    if (vfsStatus) {
      const vfsEl = document.createElement('span');
      vfsEl.className = 'tree-vfs-badge';
      if (vfsStatus === 'deleted') {
        vfsEl.title = 'Deletion staged in VFS — pending Accept/Reject';
        vfsEl.textContent = 'Deleted (VFS)';
        vfsEl.style.cssText = 'font-size:9px;font-weight:600;padding:1px 5px;border-radius:4px;background:rgba(239,68,68,0.18);color:#fca5a5;border:1px solid rgba(239,68,68,0.35);white-space:nowrap;';
        label.style.textDecoration = 'line-through';
        label.style.opacity = '0.6';
      } else {
        vfsEl.title = `Staged in VFS (${vfsStatus}) — pending Accept/Reject`;
        vfsEl.textContent = 'Staged (VFS)';
        vfsEl.style.cssText = 'font-size:9px;font-weight:600;padding:1px 5px;border-radius:4px;background:rgba(79,124,255,0.18);color:#8ab4ff;border:1px solid rgba(79,124,255,0.35);white-space:nowrap;';
      }
      badges.appendChild(vfsEl);
    }
    if (hasDiag) {
      const diagEl = document.createElement('span');
      diagEl.className = 'tree-diag-badge';
      diagEl.title = 'Contains diagnostic errors';
      diagEl.textContent = '⚠';
      badges.appendChild(diagEl);
    }
    if (gitCode) {
      const gitEl = document.createElement('span');
      gitEl.className = `tree-git-badge git-${gitCode.toLowerCase()}`;
      gitEl.title = gitCode === 'U' ? 'Untracked' : gitCode === 'D' ? 'Deleted' : gitCode === 'A' ? 'Added' : 'Modified';
      gitEl.textContent = gitCode;
      badges.appendChild(gitEl);
      nodeRow.classList.add(`has-git-${gitCode.toLowerCase()}`);
    } else if (hasDirBubble) {
      const dotEl = document.createElement('span');
      dotEl.className = 'tree-git-dot';
      dotEl.title = 'Contains modified or untracked files';
      badges.appendChild(dotEl);
    }
    nodeRow.appendChild(badges);
  }

  parentElem.appendChild(nodeRow);

  // Subtree container for directories (with indentation guide CSS variable)
  let childContainer = null;
  if (node.is_directory && node.children && node.children.length > 0) {
    childContainer = document.createElement('div');
    childContainer.className = 'tree-subtree';
    childContainer.style.setProperty('--tree-guide-left', `${indentLevel * 14 + 14}px`);
    childContainer.style.display = isExpanded ? 'block' : 'none';
    node.children.forEach(c => buildNodeElement(c, childContainer, indentLevel + 1));
    parentElem.appendChild(childContainer);
  }

  nodeRow.dataset.path = node.path;
  nodeRow.classList.add('tree-node-row');

  // A5: single click = preview tab; double click = permanent tab
  let clickTimer = null;
  nodeRow.addEventListener('click', async (e) => {
    e.stopPropagation();

    // Toggle active row styling
    document.querySelectorAll('.tree-node.selected').forEach(el => el.classList.remove('selected'));
    nodeRow.classList.add('selected');

    if (node.is_directory) {
      if (childContainer) {
        isExpanded = !isExpanded;
        if (isExpanded) {
          expandedDirectoryPaths.add(node.path);
        } else {
          expandedDirectoryPaths.delete(node.path);
        }
        childContainer.style.display = isExpanded ? 'block' : 'none';
        arrow.classList.toggle('expanded', isExpanded);
        icon.innerHTML = getFileSvgIcon(node.name, true, isExpanded);
      }
      return;
    }

    // File click — wait to disambiguate single vs double click
    clearTimeout(clickTimer);
    clickTimer = setTimeout(async () => {
      try {
        const fileData = await invoke('read_file', { path: node.path });
        if (fileData.is_binary) {
          showToast("Cannot view binary files in the code editor.", "warning");
          return;
        }
        pushRecentFile(node.path, node.name);
        renderExplorerTopSections();
        openFileInTab(fileData, { preview: true });
      } catch (err) {
        console.error("Error opening file:", err);
        showToast("Error opening file: " + err, "error");
      }
    }, 200);
  });

  nodeRow.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    if (node.is_directory) return;
    clearTimeout(clickTimer);
    // Double click opens (or promotes) the tab as permanent
    import('../editor/monaco.js').then(async (m) => {
      // If a preview tab for this path exists, promote it
      const existing = (m.getPanelTabs?.(m.getActivePanel()) || []).find(t => t.path === node.path);
      if (existing && existing.isPreview) {
        existing.isPreview = false;
        m.renderTabs();
      }
      try {
        const fileData = await invoke('read_file', { path: node.path });
        if (!fileData.is_binary) { pushRecentFile(node.path, node.name); renderExplorerTopSections(); m.openFileInTab(fileData); }
      } catch (err) { console.warn(err); }
    });
  });

    // Right-click selects node; unified context-menu handles displaying the menu
  nodeRow.addEventListener('contextmenu', () => {
    document.querySelectorAll('.tree-node.selected').forEach(el => el.classList.remove('selected'));
    nodeRow.classList.add('selected');
  });
}

export function initFileTreeHeaderActions() {
  const getTargetDirForCreate = () => {
    const sel = document.querySelector('#file-tree-container .tree-node.selected');
    if (!sel) return '';
    const p = sel.dataset.path || '';
    if (sel.dataset.isDir === 'true') return p;
    const parts = p.split('/');
    parts.pop();
    return parts.join('/');
  };

  // 1. New File Action (inline tree input)
  document.getElementById('btn-new-file')?.addEventListener('click', async () => {
    if (!state.workspace.rootPath) {
      await showAlertDialog("Workspace Required", "Please open a workspace folder first to create files.");
      return;
    }
    beginInlineTreeInput({ mode: 'new-file', dirPath: getTargetDirForCreate() });
  });

  // 2. New Folder Action (inline tree input)
  document.getElementById('btn-new-folder')?.addEventListener('click', async () => {
    if (!state.workspace.rootPath) {
      await showAlertDialog("Workspace Required", "Please open a workspace folder first to create folders.");
      return;
    }
    beginInlineTreeInput({ mode: 'new-folder', dirPath: getTargetDirForCreate() });
  });

  // 2b. Filter Files Toggle
  document.getElementById('btn-filter-files')?.addEventListener('click', () => {
    toggleExplorerFilter();
  });

  // 3. Refresh Action
  document.getElementById('btn-refresh-files')?.addEventListener('click', () => {
    refreshFileTree();
  });

  // 4. Collapse All Folders Action
  document.getElementById('btn-collapse-folders')?.addEventListener('click', () => {
    const container = document.getElementById('file-tree-container');
    if (!container) return;
    expandedDirectoryPaths.clear();
    container.querySelectorAll('.tree-subtree').forEach(el => { el.style.display = 'none'; });
    container.querySelectorAll('.tree-arrow.expanded').forEach(el => el.classList.remove('expanded'));
  });
}

// ==========================================================================
// Dismiss Context Menu
export function dismissFileTreeContextMenu() {
  import('../services/context-menu.js').then(c => c.dismissContextMenu?.());
}

// ==========================================================================
// Quick Open (Ctrl+P) Command Palette Implementation
// ==========================================================================

export function dismissQuickOpen() {
  document.getElementById('quick-open-overlay')?.remove();
}

export function openQuickOpen() {
  dismissQuickOpen();
  dismissFileTreeContextMenu();

  let allFiles = [];
  let selectedIndex = 0;
  let filteredFiles = [];

  const backdrop = document.createElement('div');
  backdrop.className = 'quick-open-backdrop';
  backdrop.id = 'quick-open-overlay';

  const container = document.createElement('div');
  container.className = 'quick-open-container';
  container.innerHTML = `
    <div class="quick-open-header">
      <span style="opacity: 0.6; font-size: 13px;">🔍</span>
      <input type="text" class="quick-open-input" id="quick-open-input" placeholder="Type file name to open..." />
    </div>
    <div class="quick-open-results" id="quick-open-results">
      <div class="quick-open-empty">Loading workspace files...</div>
    </div>
  `;

  backdrop.appendChild(container);
  document.body.appendChild(backdrop);

  const input = container.querySelector('#quick-open-input');
  const resultsContainer = container.querySelector('#quick-open-results');

  setTimeout(() => input?.focus(), 15);

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) {
      dismissQuickOpen();
    }
  });

  async function openSelectedFile(file) {
    if (!file) return;
    dismissQuickOpen();
    try {
      const fileData = await invoke('read_file', { path: file.path });
      if (fileData.is_binary) {
        showToast("Cannot view binary files in code editor.", "warning", 2500);
        return;
      }
      openFileInTab(fileData);
    } catch (e) {
      await showAlertDialog("Error Opening File", String(e));
    }
  }

  function renderResults() {
    resultsContainer.innerHTML = '';
    if (filteredFiles.length === 0) {
      resultsContainer.innerHTML = '<div class="quick-open-empty">No matching files found.</div>';
      return;
    }

    filteredFiles.forEach((file, index) => {
      const item = document.createElement('div');
      item.className = `quick-open-item ${index === selectedIndex ? 'selected' : ''}`;
      item.innerHTML = `
        <span style="font-size: 13px;">${getFileIcon(file.name, false)}</span>
        <span style="font-weight: 500;">${file.name}</span>
        <span class="quick-open-item-path" title="${file.relativePath}">${file.relativePath}</span>
      `;
      item.addEventListener('click', () => {
        openSelectedFile(file);
      });
      resultsContainer.appendChild(item);
    });

    const activeEl = resultsContainer.children[selectedIndex];
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function filterList(query) {
    const q = query.trim().toLowerCase();
    if (!q) {
      filteredFiles = allFiles.slice(0, 25);
    } else {
      filteredFiles = allFiles.filter(f =>
        f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
      ).slice(0, 25);
    }
    selectedIndex = 0;
    renderResults();
  }

  input?.addEventListener('input', () => {
    filterList(input.value);
  });

  input?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredFiles.length > 0) {
        selectedIndex = (selectedIndex + 1) % filteredFiles.length;
        renderResults();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredFiles.length > 0) {
        selectedIndex = (selectedIndex - 1 + filteredFiles.length) % filteredFiles.length;
        renderResults();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (filteredFiles.length > 0 && filteredFiles[selectedIndex]) {
        openSelectedFile(filteredFiles[selectedIndex]);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      dismissQuickOpen();
    }
  });

  // Fetch workspace files
  (async () => {
    let tree = null;
    try {
      tree = await invoke('get_file_tree', { max_depth: 5 });
    } catch (e) {
      try {
        tree = await invoke('execute_tool', {
          name: 'list_files',
          arguments: { max_depth: 5 },
          mode: 'agent_pro'
        });
      } catch (err) {
        console.warn("Could not load tree for quick open:", err);
      }
    }

    allFiles = [];
    function traverse(node, relPath = '') {
      if (!node) return;
      const currentRel = relPath ? `${relPath}/${node.name}` : (node.name || '');
      if (!node.is_directory) {
        allFiles.push({
          name: node.name,
          path: node.path,
          relativePath: node.relative_path || currentRel || node.name
        });
      }
      if (node.children && Array.isArray(node.children)) {
        node.children.forEach(child => traverse(child, node.name ? currentRel : ''));
      }
    }

    traverse(tree);
    filteredFiles = allFiles.slice(0, 25);
    renderResults();
  })();
}

// Global Ctrl+P shortcut
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'p') {
    e.preventDefault();
    openQuickOpen();
  }
});

// ---------------------------------------------------------------------------
// Reveal a file path in the tree: expands ancestors, scrolls, and flashes it.
// Used by the tab context menu ("Reveal in File Explorer") and Ctrl+T results.
// ---------------------------------------------------------------------------
export function revealPathInTree(targetPath) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
  const target = norm(targetPath);
  if (!target) return;

  // Expand every ancestor directory row, root first
  const parts = target.split('/');
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join('/');
    const row = document.querySelector(`.tree-node[data-path]`);
    // find matching row (paths may differ in case/slash form)
    const rows = Array.from(document.querySelectorAll('.tree-node'));
    const dirRow = rows.find(r => norm(r.dataset.path) === prefix);
    if (dirRow) {
      // If its subtree is hidden, click to expand
      const next = dirRow.nextElementSibling;
      if (next && next.style && next.style.display === 'none') {
        dirRow.click();
      }
    }
  }

  const allRows = Array.from(document.querySelectorAll('.tree-node'));
  const fileRow = allRows.find(r => norm(r.dataset.path) === target);
  if (fileRow) {
    fileRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
    document.querySelectorAll('.tree-node.selected').forEach(el => el.classList.remove('selected'));
    fileRow.classList.add('selected');
    fileRow.classList.add('reveal-flash');
    setTimeout(() => fileRow.classList.remove('reveal-flash'), 1200);
  }
}

// ==========================================================================
// Parts L — recents, favorites, filter, multi-select actions, DnD move,
// inline create, properties panel
// ==========================================================================

let multiSelectedPaths = new Set();
let lastClickedPath = null;

function explorerHost() {
  return document.getElementById('view-explorer');
}

export function toggleExplorerFilter(forceState = null) {
  isFilterBarOpen = forceState !== null ? !!forceState : !isFilterBarOpen;
  if (!isFilterBarOpen) {
    treeFilter = '';
    applyTreeFilter();
  }
  renderExplorerTopSections();
  const btn = document.getElementById('btn-filter-files');
  if (btn) btn.classList.toggle('active', isFilterBarOpen);
  if (isFilterBarOpen) {
    document.getElementById('explorer-filter-input')?.focus();
  }
}

/** Renders optional filter bar above tree when active (L2/L3/L1). */
export function renderExplorerTopSections() {
  const host = explorerHost();
  if (!host) return;
  let top = document.getElementById('explorer-top-sections');
  if (!top) {
    top = document.createElement('div');
    top.id = 'explorer-top-sections';
    const treeContainer = document.getElementById('file-tree-container') || host.querySelector('.sidebar-content');
    if (treeContainer) host.insertBefore(top, treeContainer);
    else host.appendChild(top);
  }

  // Clean, uncluttered tree: keep top section hidden unless filter bar or active filter is engaged
  if (!isFilterBarOpen && !treeFilter) {
    top.innerHTML = '';
    top.style.display = 'none';
    return;
  }

  top.style.display = 'block';
  top.innerHTML = '';

  const wrap = document.createElement('div');
  wrap.className = 'explorer-filter-bar';

  const filter = document.createElement('input');
  filter.id = 'explorer-filter-input';
  filter.type = 'text';
  filter.className = 'input-text explorer-filter-input';
  filter.placeholder = 'Filter files by name…';
  filter.value = treeFilter;
  filter.addEventListener('input', () => {
    treeFilter = filter.value.trim().toLowerCase();
    applyTreeFilter();
  });
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      toggleExplorerFilter(false);
    }
  });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'explorer-filter-clear';
  clearBtn.title = 'Clear & close filter';
  clearBtn.textContent = '✕';
  clearBtn.addEventListener('click', () => toggleExplorerFilter(false));

  wrap.append(filter, clearBtn);
  top.appendChild(wrap);
}

function escapeHtmlAttr(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** L1: hide non-matching rows, keep folder hierarchy, highlight substring. */
function applyTreeFilter() {
  const host = explorerHost();
  if (!host) return;
  const rows = [...host.querySelectorAll('.tree-node')];
  if (!treeFilter) {
    rows.forEach(r => {
      r.style.display = '';
      unhighlight(r);
      const path = r.dataset.path;
      const next = r.nextElementSibling;
      if (next && next.classList?.contains('tree-subtree')) {
        next.style.display = expandedDirectoryPaths.has(path) ? 'block' : 'none';
      }
    });
    return;
  }
  rows.forEach(r => {
    const path = (r.dataset.path || '').toLowerCase();
    const isDir = r.dataset.isDir === 'true';
    const name = path.split('/').pop();
    if (isDir) {
      r.style.display = '';
    } else {
      const match = name.includes(treeFilter) || path.includes(treeFilter);
      r.style.display = match ? '' : 'none';
      if (match) highlightRow(r, treeFilter);
      else unhighlight(r);
    }
  });
  // Second pass: show & expand folders that have a visible descendant
  rows.filter(r => r.dataset.isDir === 'true').forEach(r => {
    const prefix = (r.dataset.path || '').toLowerCase() + '/';
    const hasVisible = rows.some(x =>
      x.dataset.isDir !== 'true' && x.style.display !== 'none' &&
      (x.dataset.path || '').toLowerCase().startsWith(prefix));
    r.style.display = hasVisible ? '' : 'none';
    const next = r.nextElementSibling;
    if (next && next.classList?.contains('tree-subtree')) {
      next.style.display = hasVisible ? 'block' : 'none';
    }
  });
}

function highlightRow(row, term) {
  const label = row.querySelector('.tree-label') || row.querySelector('span:last-child');
  if (!label) return;
  unhighlight(row);
  const text = label.textContent;
  const idx = text.toLowerCase().indexOf(term);
  if (idx === -1) return;
  label.innerHTML = `${escapeHtmlAttr(text.slice(0, idx))}<mark style="background: color-mix(in srgb, var(--accent-cyan) 40%, transparent); color: inherit; border-radius: 2px;">${escapeHtmlAttr(text.slice(idx, idx + term.length))}</mark>${escapeHtmlAttr(text.slice(idx + term.length))}`;
}

function unhighlight(row) {
  const label = row.querySelector('.tree-label');
  if (label && label.querySelector('mark')) {
    label.textContent = label.textContent; // strips mark, keeps text
  }
}

// ---------------------------------------------------------------
// L1: multi-select + extended context menu wiring
// ---------------------------------------------------------------

document.addEventListener('click', (e) => {
  const row = e.target.closest('.tree-node');
  if (!row || !row.dataset.path) return;
  const isDir = row.dataset.isDir === 'true';
  if (isDir) { multiSelectedPaths.clear(); lastClickedPath = null; syncMultiSelectUI(); return; }

  const path = row.dataset.path;
  if (e.ctrlKey || e.metaKey) {
    if (multiSelectedPaths.has(path)) multiSelectedPaths.delete(path);
    else multiSelectedPaths.add(path);
    lastClickedPath = path;
  } else if (e.shiftKey && lastClickedPath) {
    const rows = [...document.querySelectorAll('.tree-node[data-path]')].filter(r => r.dataset.isDir !== 'true');
    const from = rows.findIndex(r => r.dataset.path === lastClickedPath);
    const to = rows.findIndex(r => r.dataset.path === path);
    if (from !== -1 && to !== -1) {
      multiSelectedPaths.clear();
      for (const r of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) {
        multiSelectedPaths.add(r.dataset.path);
      }
    }
  } else {
    multiSelectedPaths.clear();
    multiSelectedPaths.add(path);
    lastClickedPath = path;
  }
  syncMultiSelectUI();
});

function syncMultiSelectUI() {
  document.querySelectorAll('.tree-node').forEach(r => {
    r.classList.toggle('multi-selected', multiSelectedPaths.has(r.dataset.path));
  });
  if (multiSelectedPaths.size > 1) {
    showToast(`${multiSelectedPaths.size} files selected — right-click for bulk actions`, 'info', 2000);
  }
}

// ---------------------------------------------------------------
// L1: inline new file / folder creation & F2 inline rename
// ---------------------------------------------------------------

export function beginInlineTreeInput({ mode = 'new-file', dirPath = '', targetRow = null, initialName = '' } = {}) {
  const container = document.getElementById('file-tree-container');
  if (!container) return;
  container.querySelector('.tree-inline-row')?.remove();

  const isDir = mode === 'new-folder' || (mode === 'rename' && targetRow?.dataset.isDir === 'true');
  let finished = false;

  if (mode === 'rename' && targetRow) {
    const labelEl = targetRow.querySelector('.tree-label');
    const iconEl = targetRow.querySelector('.tree-icon');
    const oldPath = targetRow.dataset.path || '';
    const oldName = initialName || targetRow.dataset.name || oldPath.split('/').pop() || '';
    if (!labelEl) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tree-inline-input';
    input.value = oldName;
    labelEl.style.display = 'none';
    targetRow.insertBefore(input, labelEl.nextSibling);

    const dotIdx = !isDir ? oldName.lastIndexOf('.') : -1;
    input.focus();
    input.setSelectionRange(0, dotIdx > 0 ? dotIdx : oldName.length);

    const cleanup = () => {
      if (input.parentNode) input.remove();
      labelEl.style.display = '';
      if (iconEl) iconEl.innerHTML = getFileSvgIcon(oldName, isDir, expandedDirectoryPaths.has(oldPath));
    };

    const commit = async () => {
      if (finished) return;
      finished = true;
      const nextName = input.value.trim();
      if (!nextName || nextName === oldName) {
        cleanup();
        return;
      }
      const parent = oldPath.split('/').slice(0, -1).join('/');
      const newPath = parent ? `${parent}/${nextName}` : nextName;
      try {
        await invoke('execute_tool', { name: 'rename_file', arguments: { from: oldPath, to: newPath }, mode: state.agentMode });
        showToast(`Renamed to ${nextName}`, 'success', 1800);
        await refreshFileTree();
      } catch (e) {
        cleanup();
        showToast(`Rename failed: ${e}`, 'error', 3000);
      }
    };

    input.addEventListener('input', () => {
      if (iconEl) iconEl.innerHTML = getFileSvgIcon(input.value || oldName, isDir, false);
    });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') commit();
      else if (e.key === 'Escape') { finished = true; cleanup(); }
    });
    input.addEventListener('blur', () => {
      if (!finished) { finished = true; cleanup(); }
    });
    return;
  }

  // New File / New Folder inline row
  let mountParent = container.firstElementChild || container;
  let indentLevel = 0;

  if (dirPath) {
    try {
      const dirRow = container.querySelector(`.tree-node[data-path="${CSS.escape(dirPath)}"]`);
      if (dirRow) {
        expandedDirectoryPaths.add(dirPath);
        dirRow.querySelector('.tree-arrow')?.classList.add('expanded');
        let subtree = dirRow.nextElementSibling;
        if (!subtree || !subtree.classList?.contains('tree-subtree')) {
          subtree = document.createElement('div');
          subtree.className = 'tree-subtree';
          dirRow.after(subtree);
        }
        subtree.style.display = 'block';
        mountParent = subtree;
        const pad = parseInt(dirRow.style.paddingLeft || '8', 10);
        indentLevel = Math.max(1, Math.round((pad - 8) / 14) + 1);
      }
    } catch (_) {}
  }

  const row = document.createElement('div');
  row.className = 'tree-node tree-inline-row';
  row.style.paddingLeft = `${indentLevel * 14 + 8}px`;

  const arrow = document.createElement('span');
  arrow.className = `tree-arrow ${isDir ? '' : 'leaf'}`;
  const icon = document.createElement('span');
  icon.className = 'tree-icon';
  icon.innerHTML = getFileSvgIcon(isDir ? 'folder' : 'untitled.txt', isDir, false);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-inline-input';
  input.placeholder = isDir ? 'Folder name…' : 'File name (e.g. app.js)…';

  row.append(arrow, icon, input);
  mountParent.prepend(row);
  input.focus();

  const commit = async () => {
    if (finished) return;
    finished = true;
    const raw = input.value.trim().replace(/^[/\\]+/, '');
    if (!raw) { row.remove(); return; }
    const fullPath = dirPath ? `${dirPath}/${raw}` : raw;
    try {
      if (isDir) {
        await invoke('create_directory', { path: fullPath });
        showToast(`Created folder ${fullPath}`, 'success', 2000);
        await refreshFileTree();
      } else {
        const diff = await invoke('save_file', { path: fullPath, content: '', description: 'Created via Explorer' });
        showToast(`Created ${fullPath}`, 'success', 2000);
        await refreshFileTree();
        const fileData = await invoke('read_file', { path: fullPath });
        if (diff?.cursor_offset !== undefined && fileData.cursor_offset === undefined) {
          fileData.cursor_offset = diff.cursor_offset;
        }
        openFileInTab(fileData);
      }
    } catch (e) {
      row.remove();
      showToast(`Create failed: ${e}`, 'error', 3000);
    }
  };

  input.addEventListener('input', () => {
    icon.innerHTML = getFileSvgIcon(input.value || (isDir ? 'folder' : 'untitled.txt'), isDir, false);
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') commit();
    else if (e.key === 'Escape') { finished = true; row.remove(); }
  });
  input.addEventListener('blur', () => {
    if (!finished) { finished = true; row.remove(); }
  });
}

export async function promptNewFile(dirPath) {
  beginInlineTreeInput({ mode: 'new-file', dirPath: dirPath || '' });
}

export async function promptNewFolder(dirPath) {
  beginInlineTreeInput({ mode: 'new-folder', dirPath: dirPath || '' });
}

function refreshTreeAfterMutation() {
  document.getElementById('btn-refresh-files')?.click();
}


// ---------------------------------------------------------------
// Explorer Clipboard (Cut, Copy, Paste) & Native Move/Copy IPC
// ---------------------------------------------------------------

let explorerClipboard = null; // { path: string, isDir: boolean, op: 'cut' | 'copy' }

export function getExplorerClipboard() {
  return explorerClipboard;
}

export function cancelCut() {
  document.querySelectorAll('.tree-node.cut-pending').forEach(el => el.classList.remove('cut-pending'));
}

export function cutEntry(path, isDir) {
  if (!path) return;
  cancelCut();
  explorerClipboard = { path, isDir: !!isDir, op: 'cut' };
  const row = document.querySelector(`.tree-node[data-path="${CSS.escape(path)}"]`);
  if (row) row.classList.add('cut-pending');
  showToast(`Cut "${path.split('/').pop()}". Navigate and Paste (Ctrl+V) or Esc to cancel.`, 'info', 2200);
}

export function copyEntry(path, isDir) {
  if (!path) return;
  cancelCut();
  explorerClipboard = { path, isDir: !!isDir, op: 'copy' };
  showToast(`Copied "${path.split('/').pop()}" to clipboard (Ctrl+V to paste).`, 'info', 1800);
}

export async function pasteEntry(targetDir) {
  if (!explorerClipboard) {
    showToast('Clipboard is empty. Copy or cut a file first.', 'info', 1600);
    return;
  }
  const { path: srcPath, isDir, op } = explorerClipboard;
  const cleanTarget = (targetDir || '').replace(/^[\\/]+|[\\/]+$/g, '');
  const basename = srcPath.split(/[\\/]/).pop();

  if (isDir && cleanTarget && (cleanTarget === srcPath || cleanTarget.startsWith(srcPath + '/'))) {
    showToast('Cannot paste a directory into itself or its own subdirectory.', 'error', 2600);
    return;
  }

  let destPath = cleanTarget ? `${cleanTarget}/${basename}` : basename;

  try {
    if (op === 'cut') {
      if (destPath === srcPath) {
        showToast('Source and destination are identical.', 'warning', 1800);
        return;
      }
      await invoke('move_workspace_entry', { from: srcPath, to: destPath });
      showToast(`Moved "${basename}" to ${cleanTarget || 'workspace root'}`, 'success', 2200);
      cancelCut();
      explorerClipboard = null;
    } else {
      if (destPath === srcPath) {
        if (isDir) {
          destPath = cleanTarget ? `${cleanTarget}/${basename}_copy` : `${basename}_copy`;
        } else {
          const parts = basename.split('.');
          if (parts.length > 1) {
            const ext = parts.pop();
            destPath = cleanTarget ? `${cleanTarget}/${parts.join('.')}_copy.${ext}` : `${parts.join('.')}_copy.${ext}`;
          } else {
            destPath = cleanTarget ? `${cleanTarget}/${basename}_copy` : `${basename}_copy`;
          }
        }
      }
      await invoke('copy_workspace_entry', { from: srcPath, to: destPath });
      showToast(`Copied "${basename}" to ${cleanTarget || 'workspace root'}`, 'success', 2200);
    }
    refreshTreeAfterMutation();
  } catch (err) {
    showToast(`Paste failed: ${err}`, 'error', 3200);
  }
}

function wireExplorerKeyboardShortcuts() {
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.closest('.monaco-editor')) {
      return;
    }

    const selectedRow = document.querySelector('.tree-node.selected');
    const isExplorerFocused = document.activeElement?.closest('#view-explorer') || selectedRow;

    if (e.key === 'Escape') {
      if (explorerClipboard?.op === 'cut') {
        cancelCut();
        explorerClipboard = null;
        showToast('Cut cancelled', 'info', 1400);
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && isExplorerFocused) {
      const path = selectedRow?.dataset.path;
      const isDir = selectedRow?.dataset.isDir === 'true';

      if (e.key === 'c' || e.key === 'C') {
        if (path) {
          e.preventDefault();
          copyEntry(path, isDir);
        }
      } else if (e.key === 'x' || e.key === 'X') {
        if (path) {
          e.preventDefault();
          cutEntry(path, isDir);
        }
      } else if (e.key === 'v' || e.key === 'V') {
        if (explorerClipboard) {
          e.preventDefault();
          const targetDir = isDir ? path : (path ? path.split('/').slice(0, -1).join('/') : '');
          pasteEntry(targetDir);
        }
      }
    } else if (isExplorerFocused && selectedRow) {
      const path = selectedRow.dataset.path;
      const isDir = selectedRow.dataset.isDir === 'true';
      if (e.key === 'F2' && path) {
        e.preventDefault();
        beginInlineTreeInput({ mode: 'rename', targetRow: selectedRow });
      } else if (e.key === 'Delete' && path) {
        e.preventDefault();
        import('../services/dialogs.js').then(async ({ showConfirmDialog }) => {
          const name = path.split('/').pop();
          const ok = await showConfirmDialog('Delete', 'Are you sure you want to delete ' + name + '?');
          if (ok) {
            try {
              const tool = isDir ? 'delete_directory' : 'delete_file';
              const toolArgs = isDir ? { path, recursive: true } : { path };
              const res = await invoke('execute_tool', { name: tool, arguments: toolArgs, mode: 'agent_pro' });
              if (res?.error) {
                showToast(`Delete failed: ${res.error}`, 'error', 3500);
              } else {
                const { closeDeletedFileTabs } = await import('../editor/monaco.js');
                closeDeletedFileTabs(path);
                await refreshFileTree();
                showToast(`Deleted ${name}`, 'success', 2000);
              }
            } catch (err) {
              showToast(`Delete failed: ${err?.message || err}`, 'error', 3500);
            }
          }
        });
      }
    }
  });
}
wireExplorerKeyboardShortcuts();

// ---------------------------------------------------------------
// ---------------------------------------------------------------
// Enhanced Drag & Drop (Folders, Files, and Root Drops)
// ---------------------------------------------------------------

let currentDragSession = null; // { path: string, isDir: boolean, name: string, el: HTMLElement }
let lastDragPayload = null;

export function setDragSession(session) {
  currentDragSession = session;
  if (session) {
    lastDragPayload = { ...session };
  }
}

export function getDragSession() {
  return currentDragSession || lastDragPayload;
}

export function cleanupDragSession() {
  currentDragSession = null;
  setTimeout(() => {
    lastDragPayload = null;
  }, 350);
  document.querySelectorAll('.tree-node.dragging').forEach(el => el.classList.remove('dragging'));
  document.querySelectorAll('.tree-node.drop-into').forEach(el => el.classList.remove('drop-into'));
  document.getElementById('file-tree-container')?.classList.remove('drop-root');
  document.getElementById('sidebar-root-header')?.classList.remove('drop-root');
}

export function wireTreeDragDrop() {
  const host = explorerHost();
  if (!host || host.dataset.dndWired) return;
  host.dataset.dndWired = '1';

  // Drag over handler
  host.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!currentDragSession) return;

    e.dataTransfer.dropEffect = 'move';

    const row = e.target.closest('.tree-node');
    const rootHeader = e.target.closest('#sidebar-root-header');
    const treeContainer = e.target.closest('#file-tree-container');

    // Remove drop indicators on non-targeted nodes
    document.querySelectorAll('.tree-node.drop-into').forEach(el => {
      if (el !== row) el.classList.remove('drop-into');
    });

    if (row && row.dataset.path) {
      document.getElementById('file-tree-container')?.classList.remove('drop-root');
      document.getElementById('sidebar-root-header')?.classList.remove('drop-root');

      const targetPath = row.dataset.path;
      const targetIsDir = row.dataset.isDir === 'true';

      // Cannot drop on self
      if (targetPath === currentDragSession.path) {
        e.dataTransfer.dropEffect = 'none';
        row.classList.remove('drop-into');
        return;
      }

      // Cannot drop folder into itself or its descendant
      if (currentDragSession.isDir && (targetPath === currentDragSession.path || targetPath.startsWith(currentDragSession.path + '/'))) {
        e.dataTransfer.dropEffect = 'none';
        row.classList.remove('drop-into');
        return;
      }

      row.classList.add('drop-into');
    } else if (treeContainer || rootHeader) {
      document.querySelectorAll('.tree-node.drop-into').forEach(el => el.classList.remove('drop-into'));

      // If item is already at root, don't show root drop indicator
      const isAlreadyRoot = !currentDragSession.path.includes('/');
      if (isAlreadyRoot) {
        e.dataTransfer.dropEffect = 'none';
        document.getElementById('file-tree-container')?.classList.remove('drop-root');
        document.getElementById('sidebar-root-header')?.classList.remove('drop-root');
      } else {
        document.getElementById('file-tree-container')?.classList.add('drop-root');
        if (rootHeader) rootHeader.classList.add('drop-root');
      }
    }
  });

  // Drag leave handler: only clear visual indicators, preserve active session
  host.addEventListener('dragleave', (e) => {
    const related = e.relatedTarget;
    if (!host.contains(related)) {
      document.querySelectorAll('.tree-node.drop-into').forEach(el => el.classList.remove('drop-into'));
      document.getElementById('file-tree-container')?.classList.remove('drop-root');
      document.getElementById('sidebar-root-header')?.classList.remove('drop-root');
    }
  });

  // Drop handler
  host.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();

    const session = currentDragSession || lastDragPayload;
    let srcPath = session?.path || e.dataTransfer.getData('application/orbital-path') || e.dataTransfer.getData('text/plain');
    const isDir = session?.isDir ?? (e.dataTransfer.getData('application/orbital-is-dir') === 'true');
    const basename = session?.name || (srcPath ? srcPath.split(/[\\/]/).pop() : '');

    cleanupDragSession();

    // Check if external OS files were dropped from Windows Explorer
    if (!srcPath && e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      const row = e.target.closest('.tree-node');
      let destDir = '';
      if (row && row.dataset.path) {
        destDir = row.dataset.isDir === 'true' ? row.dataset.path : row.dataset.path.split('/').slice(0, -1).join('/');
      }
      for (const file of e.dataTransfer.files) {
        try {
          const text = await file.text();
          const targetRel = destDir ? `${destDir}/${file.name}` : file.name;
          await invoke('save_file', {
            path: targetRel,
            content: text,
            description: `Imported ${file.name} via explorer drop`
          });
          showToast(`Imported "${file.name}"`, 'success', 2200);
        } catch (err) {
          showToast(`Could not import "${file.name}": ${err}`, 'error', 3000);
        }
      }
      await refreshFileTree();
      return;
    }

    if (!srcPath) return;

    const row = e.target.closest('.tree-node');
    let destDir = '';

    if (row && row.dataset.path) {
      const targetIsDir = row.dataset.isDir === 'true';
      if (targetIsDir) {
        destDir = row.dataset.path;
      } else {
        // Dropping onto a file moves item into that file's parent folder
        const parts = row.dataset.path.split('/');
        parts.pop();
        destDir = parts.join('/');
      }
    } else {
      // Empty explorer container or header -> move to workspace root
      destDir = '';
    }

    // Safety checks
    if (isDir && destDir && (destDir === srcPath || destDir.startsWith(srcPath + '/'))) {
      showToast('Cannot move a directory into itself or its own subfolder', 'warning', 2500);
      return;
    }

    const destPath = destDir ? `${destDir}/${basename}` : basename;
    if (destPath === srcPath) return;

    try {
      await invoke('move_workspace_entry', { from: srcPath, to: destPath });
      showToast(`Moved "${basename}" to ${destDir ? '/' + destDir : 'workspace root'}`, 'success', 2200);
      window.dispatchEvent(new CustomEvent('orbital:files-changed', { detail: { path: destPath, action: 'moved', source: 'human' } }));
      await refreshFileTree();
    } catch (err) {
      showToast(`Move failed: ${err}`, 'error', 3000);
    }
  });
}

setTimeout(wireTreeDragDrop, 400);

export async function showFileProperties(path) {
  document.getElementById('file-properties-modal')?.remove();
  let info = {};
  try {
    const fileData = await invoke('read_file', { path });
    info = {
      size: fileData.size_bytes,
      lines: fileData.total_lines,
      binary: fileData.is_binary,
      language: (path.split('.').pop() || '').toUpperCase(),
    };
  } catch (e) {
    showToast(`Could not read ${path}: ${e}`, 'error', 3000);
    return;
  }
  let gitStatus = 'clean';
  try {
    const st = await invoke('get_git_status');
    if (st?.is_repo) {
      const match = (st.raw || '').split('\n').find(l => l.slice(3).trim().includes(path.split('/').pop()));
      if (match) gitStatus = match.startsWith('??') ? 'untracked' : 'modified';
    }
  } catch (e) { /* not a repo */ }

  const fmtSize = (b) => {
    if (!Number.isFinite(b)) return '—';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / 1048576).toFixed(2)} MB`;
  };

  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.id = 'file-properties-modal';
  modal.style.display = 'flex';
  modal.innerHTML = `
    <div class="modal-container" style="width: 420px; max-width: 92vw; padding: 16px;">
      <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 10px;">
        <strong style="font-size: 13px;">Properties</strong>
        <button class="icon-btn" id="props-close" style="margin-left: auto;">✕</button>
      </div>
      <div style="font-size: 11.5px; color: var(--text-secondary); display: flex; flex-direction: column; gap: 6px;">
        <div><strong style="color: var(--text-primary);">Path:</strong> <span style="font-family: var(--font-mono); word-break: break-all;">${escapeHtmlAttr(path)}</span></div>
        <div><strong style="color: var(--text-primary);">Size:</strong> ${fmtSize(info.size)}</div>
        <div><strong style="color: var(--text-primary);">Lines:</strong> ${info.binary ? '— (binary)' : info.lines ?? '—'}</div>
        <div><strong style="color: var(--text-primary);">Language:</strong> ${info.binary ? 'Binary' : escapeHtmlAttr(info.language || 'unknown')}</div>
        <div><strong style="color: var(--text-primary);">Encoding:</strong> UTF-8</div>
        <div><strong style="color: var(--text-primary);">Git status:</strong> ${escapeHtmlAttr(gitStatus)}</div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  modal.querySelector('#props-close').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
}

/** Bulk actions on the current multi-selection (L1). */
export async function bulkDeleteSelected() {
  const paths = [...multiSelectedPaths];
  if (paths.length === 0) { showToast('Nothing selected', 'info', 1600); return; }
  if (!(await showConfirmDialog('Delete Files', `Delete ${paths.length} file(s)?`, 'Delete All', true))) return;
  try {
    const manifest = await invoke('execute_tool', {
      name: 'batch_delete_files',
      arguments: { paths },
      mode: 'dev',
    });
    const approved = await showConfirmDialog("Confirm Deletion", `Deletion manifest verified: ${manifest.total_files} files (${Math.round(manifest.total_bytes / 1024)} KB).\n\nConfirm irreversible deletion?`, "Delete Permanently", true);
    if (!approved) { showToast('Deletion cancelled', 'info', 1800); return; }
    const res = await invoke('execute_tool', {
      name: 'batch_delete_files',
      arguments: { manifest_id: manifest.manifest_id },
      mode: 'dev',
    });
    showToast(`Deleted ${res.total_deleted} file(s)`, 'success', 2600);
    multiSelectedPaths.clear();
    refreshTreeAfterMutation();
  } catch (e) {
    showToast(`Bulk delete failed: ${e}`, 'error', 3500);
  }
}

export async function copySelectedPaths() {
  const paths = [...multiSelectedPaths];
  if (paths.length === 0) return;
  await navigator.clipboard.writeText(paths.join('\n'));
  showToast(`Copied ${paths.length} path(s)`, 'success', 1800);
}

// Legacy menu helper retired - unified context menu is used

// aria (N3): explorer tree semantics
export function initExplorerA11y() {
  const host = explorerHost();
  const treeContainer = document.getElementById('file-tree-container') || host?.querySelector('.sidebar-content');
  if (treeContainer && !treeContainer.getAttribute('role')) {
    treeContainer.setAttribute('role', 'tree');
    treeContainer.setAttribute('aria-label', 'File explorer');
  }
}
setTimeout(initExplorerA11y, 500);

// ==========================================================================
// FIX 3: auto-refresh the explorer whenever the agent (or the user) mutates
// the filesystem. The agent already dispatches orbital:file-written on every
// write; we also listen for a broader mutation event and refresh debounced.
// ==========================================================================

let treeRefreshTimer = null;

function scheduleTreeRefresh() {
  clearTimeout(treeRefreshTimer);
  treeRefreshTimer = setTimeout(async () => {
    try {
      await refreshFileTree();
      // Re-apply any active filter after the tree re-renders
      if (treeFilter) applyTreeFilter();
    } catch (e) {
      console.warn('Explorer auto-refresh failed:', e);
    }
  }, 350); // debounce: batch rapid mutations (multi-file writes) into one refresh
}

// Agent writes via the write/patch tools
window.addEventListener('orbital:file-written', scheduleTreeRefresh);
window.addEventListener('orbital:vfs-files-staged', scheduleTreeRefresh);
window.addEventListener('orbital:vfs-reviewed', scheduleTreeRefresh);

// Broader mutations: deletes, renames, directory creates, batch deletes,
// git operations that change the tree, checkpoint restores
window.addEventListener('orbital:files-changed', scheduleTreeRefresh);

// Hook into the agent's tool execution: after any filesystem-mutating tool
// completes, fire the refresh event
(function hookAgentToolRefresh() {
  const origDispatch = window.dispatchEvent.bind(window);
  // The agent already dispatches orbital:file-written for write_file/patch_file.
  // We piggyback on tool completion by watching for tool-box status changes:
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType === 1 && node.classList?.contains('tool-box')) {
          // A new tool box was added — watch its status for completion
          const statusEl = node.querySelector('.tool-status-badge');
          if (statusEl) {
            const watch = new MutationObserver(() => {
              const txt = statusEl.textContent || '';
              if (txt.includes('✓') || txt.includes('✗') || txt.includes('Deleted') || txt.includes('Renamed')) {
                // Check which tool it was by looking at the header
                const toolName = node.querySelector('.tool-name-badge')?.textContent || '';
                if (/write|patch|delete|rename|create_dir|batch|mkdir/i.test(toolName)) {
                  scheduleTreeRefresh();
                }
                watch.disconnect();
              }
            });
            watch.observe(statusEl, { childList: true, characterData: true, subtree: true });
          }
        }
      }
    }
  });
  const timeline = document.getElementById('agent-timeline');
  if (timeline) {
    observer.observe(timeline, { childList: true, subtree: true });
  }
})();

// ==========================================================================
// FIX 9: Functional Outline & Timeline sections in the explorer
// ==========================================================================

const SYMBOL_RE = /(?:^|\n)\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|struct|enum|trait|interface|const|let|var|def|fn|pub\s+fn|impl|type)\s+([A-Za-z_$][\w$]*)/g;

export function refreshOutline() {
  const host = document.getElementById('outline-symbols');
  if (!host) return;

  const m = null;
  import('../editor/monaco.js').then((mon) => {
    const ed = mon.getActiveEditor?.();
    const model = ed?.getModel();
    if (!model) {
      host.innerHTML = '<span style="color: var(--text-muted); font-size: 10px;">Open a file to see its symbols</span>';
      return;
    }

    const content = model.getValue();
    const lang = model.getLanguageId();
    const symbols = [];
    let match;
    const re = new RegExp(SYMBOL_RE.source, 'g');
    while ((match = re.exec(content)) !== null) {
      const line = content.substring(0, match.index).split('\n').length;
      const kind = /class|struct|interface|impl/.test(match[0]) ? 'class' :
                   /const|let|var/.test(match[0]) ? 'var' : 'fn';
      symbols.push({ name: match[1], line, kind });
    }

    if (symbols.length === 0) {
      host.innerHTML = '<span style="color: var(--text-muted); font-size: 10px;">No symbols found</span>';
      return;
    }

    const ICONS = { fn: 'ƒ', class: '◇', var: '▪' };
    const COLORS = { fn: 'var(--accent-cyan)', class: 'var(--accent-purple)', var: 'var(--accent-orange)' };
    host.innerHTML = '';
    for (const sym of symbols.slice(0, 50)) {
      const row = document.createElement('div');
      row.style.cssText = `display: flex; align-items: center; gap: 6px; padding: 1px 4px; cursor: pointer; border-radius: 3px; font-family: var(--font-mono);`;
      row.innerHTML = `<span style="color: ${COLORS[sym.kind]}; font-weight: 700; width: 14px; text-align: center; flex-shrink: 0;">${ICONS[sym.kind]}</span>
        <span style="color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1;">${sym.name}</span>
        <span style="color: var(--text-muted); font-size: 9px;">:${sym.line}</span>`;
      row.addEventListener('click', () => {
        ed.revealLineInCenter(sym.line);
        ed.setPosition({ lineNumber: sym.line, column: 1 });
        ed.focus();
      });
      host.appendChild(row);
    }
  }).catch(() => {});
}

export async function refreshTimeline() {
  const host = document.getElementById('timeline-commits');
  if (!host) return;

  const mon = await import('../editor/monaco.js');
  const ed = mon.getActiveEditor?.();
  const model = ed?.getModel();
  if (!model) {
    host.innerHTML = '<span style="color: var(--text-muted); font-size: 10px;">Open a file to see its git history</span>';
    return;
  }
  const panel = mon.getActivePanel();
  const tabs = mon.getPanelTabs(panel);
  const activeId = panel === 'left' ? state.editor.activeTabId : state.editor.rightActiveTabId;
  const tab = tabs.find(t => t.id === activeId);
  if (!tab) return;
  const relPath = tab.relativePath || tab.name;

  try {
    const res = await invoke('run_git_command', {
      args: ['log', '--no-color', '--pretty=format:%h|%ar|%s', '-10', '--', relPath],
    });
    const commits = (res.stdout || '').split('\n').filter(Boolean);
    if (commits.length === 0) {
      host.innerHTML = '<span style="color: var(--text-muted); font-size: 10px;">No commits for this file</span>';
      return;
    }
    host.innerHTML = '';
    for (const line of commits) {
      const [hash, when, ...msgParts] = line.split('|');
      const msg = msgParts.join('|');
      const row = document.createElement('div');
      row.style.cssText = 'display: flex; align-items: center; gap: 6px; padding: 2px 4px; cursor: pointer; border-radius: 3px; font-size: 10px;';
      row.innerHTML = `<span style="font-family: var(--font-mono); color: var(--accent-orange); flex-shrink: 0;">${hash}</span>
        <span style="color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1;">${msg}</span>
        <span style="color: var(--text-muted); font-size: 9px; flex-shrink: 0;">${when}</span>`;
      row.addEventListener('click', () => {
        import('./source-control.js').then(sc => {
          // Show the commit diff for this file
          invoke('run_git_command', { args: ['show', '--no-color', '--stat', '-p', hash, '--', relPath] }).then(res => {
            if (res.stdout) {
              showToast(`Commit ${hash} — see terminal for full diff`, 'info', 3000);
              // Write to terminal for inspection
              import('./terminal.js').then(t => {
                t.executeTerminalCommand(`git show ${hash} -- ${relPath}`);
              });
            }
          });
        });
      });
      host.appendChild(row);
    }
  } catch (e) {
    host.innerHTML = '<span style="color: var(--text-muted); font-size: 10px;">Not a git repository</span>';
  }
}

// Refresh outline + timeline whenever the active tab changes
window.addEventListener('orbital:tab-changed', () => {
  refreshOutline();
  refreshTimeline();
});

// Also refresh when the outline/timeline sections are opened
document.getElementById('outline-section')?.addEventListener('toggle', (e) => {
  if (e.target.open) refreshOutline();
});
document.getElementById('timeline-section')?.addEventListener('toggle', (e) => {
  if (e.target.open) refreshTimeline();
});
