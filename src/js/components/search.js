// ==========================================================================
// Orbital X — Global Find & Replace (search.js)
//
// Workspace search previews are tied to the exact disk snapshot returned for
// each file; replacements use backend byte offsets and the normal save path.
// ==========================================================================

import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { applyByteRangeReplacements, matchesSearchSnapshot } from '../utils/search-preview.js';

const HISTORY_KEY = 'orbital_search_history';
const HISTORY_LIMIT = 20;

const searchState = {
  regex: false,
  caseSensitive: false,
  wholeWord: false,
  results: [],
  byFile: new Map(),
  snapshots: new Map(),
  snapshotErrors: new Map(),
  staleFiles: new Set(),
  history: [],
  config: null,
  searchVersion: 0,
  previewStale: false,
  files: 0,
  total: 0,
};

export function initSearchPanel() {
  renderPanelShell();

  const input = document.getElementById('sf-query');
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runSearch(); }
  });
  document.getElementById('sf-toggle-regex')?.addEventListener('click', () => toggle('regex', 'sf-toggle-regex'));
  document.getElementById('sf-toggle-case')?.addEventListener('click', () => toggle('caseSensitive', 'sf-toggle-case'));
  document.getElementById('sf-toggle-word')?.addEventListener('click', () => toggle('wholeWord', 'sf-toggle-word'));
  document.getElementById('sf-run')?.addEventListener('click', runSearch);
  document.getElementById('sf-replace-all')?.addEventListener('click', replaceAll);
  document.getElementById('sf-include')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });
  document.getElementById('sf-exclude')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });
  document.getElementById('sf-history')?.addEventListener('change', restoreHistoryEntry);
  for (const id of ['sf-query', 'sf-replace', 'sf-include', 'sf-exclude', 'sf-max-size']) {
    document.getElementById(id)?.addEventListener('input', markPreviewStale);
  }

  try {
    searchState.history = readHistory();
    renderHistory();
  } catch (error) {
    setStatus(`Could not load search history: ${String(error)}`, true);
  }
}

function toggle(key, btnId) {
  searchState[key] = !searchState[key];
  const button = document.getElementById(btnId);
  button?.classList.toggle('active', searchState[key]);
  button?.setAttribute('aria-pressed', String(searchState[key]));
  markPreviewStale();
}

function renderPanelShell() {
  const view = document.getElementById('view-search');
  if (!view) return;
  view.innerHTML = `
    <div class="sidebar-header"><span>Search &amp; Replace</span></div>
    <div class="sf-controls">
      <div class="sf-control-row">
        <input type="text" class="input-text sf-query" id="sf-query" aria-label="Search query" placeholder="Search in files" />
        <button type="button" class="btn btn-secondary btn-sm sf-toggle" id="sf-toggle-regex" title="Use regular expression" aria-label="Use regular expression" aria-pressed="false">.*</button>
        <button type="button" class="btn btn-secondary btn-sm sf-toggle" id="sf-toggle-case" title="Match case" aria-label="Match case" aria-pressed="false">Aa</button>
        <button type="button" class="btn btn-secondary btn-sm sf-toggle" id="sf-toggle-word" title="Match whole word" aria-label="Match whole word" aria-pressed="false">ab</button>
        <button type="button" class="btn btn-primary btn-sm" id="sf-run" title="Run search">Search</button>
      </div>
      <div class="sf-control-row">
        <input type="text" class="input-text sf-replace" id="sf-replace" aria-label="Replacement text" placeholder="Replace with" />
        <button type="button" class="btn btn-secondary btn-sm sf-replace-all" id="sf-replace-all">Replace All</button>
      </div>
      <div class="sf-control-row">
        <input type="text" class="input-text" id="sf-include" aria-label="Glob include patterns" placeholder="Include globs: src/**/*.rs" />
        <input type="text" class="input-text" id="sf-exclude" aria-label="Glob exclude patterns" placeholder="Exclude globs: !node_modules, !dist" />
      </div>
      <label class="sf-size-limit" for="sf-max-size">
        <span>Max file size (KiB)</span>
        <input type="number" class="input-text" id="sf-max-size" min="1" step="1" value="500" />
      </label>
      <label class="sf-history-label" for="sf-history">Recent searches</label>
      <select class="input-text sf-history" id="sf-history" aria-label="Recent search history">
        <option value="">Choose a recent search</option>
      </select>
      <div class="sf-status" id="sf-status" role="status" aria-live="polite"></div>
    </div>
    <div class="sidebar-content sf-results" id="sf-results">
      <div class="pack-empty">Enter a query and press Search to find workspace files.</div>
    </div>
  `;
  for (const [key, id] of [
    ['regex', 'sf-toggle-regex'],
    ['caseSensitive', 'sf-toggle-case'],
    ['wholeWord', 'sf-toggle-word'],
  ]) {
    const button = document.getElementById(id);
    button?.classList.toggle('active', searchState[key]);
    button?.setAttribute('aria-pressed', String(searchState[key]));
  }
}

async function runSearch() {
  const searchVersion = ++searchState.searchVersion;
  const config = readFormConfig();
  if (!config.query.trim()) {
    setStatus('Enter a search query.', true);
    document.getElementById('sf-query')?.focus();
    return;
  }
  if (!Number.isSafeInteger(config.maxFileSizeKb) || config.maxFileSizeKb < 1) {
    setStatus('Maximum file size must be a positive whole number of KiB.', true);
    document.getElementById('sf-max-size')?.focus();
    return;
  }

  searchState.config = config;
  searchState.previewStale = false;
  searchState.staleFiles = new Set();
  searchState.snapshots = new Map();
  searchState.snapshotErrors = new Map();
  searchState.results = [];
  searchState.byFile = new Map();
  searchState.files = 0;
  searchState.total = 0;
  setStatus('Searching…');
  renderResults();

  try {
    const results = await invoke('search_workspace_advanced', {
      query: config.query,
      isRegex: config.regex,
      caseSensitive: config.caseSensitive,
      wholeWord: config.wholeWord,
      include: config.include || null,
      exclude: config.exclude || null,
      maxFileSizeKb: config.maxFileSizeKb,
      replaceWith: config.replaceWith,
      maxResults: 200,
    });
    if (searchVersion !== searchState.searchVersion) return;
    if (!Array.isArray(results)) {
      throw new Error('Search returned an invalid result set.');
    }

    searchState.results = results;
    for (const match of results) {
      if (!searchState.byFile.has(match.file)) searchState.byFile.set(match.file, []);
      searchState.byFile.get(match.file).push(match);
    }
    searchState.files = searchState.byFile.size;
    searchState.total = searchState.results.length;
    const snapshots = await Promise.all([...searchState.byFile.keys()].map(async (file) => {
      try {
        const fileData = await invoke('read_file', { path: file });
        if (fileData.is_binary) throw new Error('File is binary and cannot be replaced.');
        if (!await matchesSearchSnapshot(fileData.content, searchState.byFile.get(file) || [])) {
          throw new Error('File changed while search results were collected; run Search again before replacing matches.');
        }
        return { file, content: fileData.content };
      } catch (error) {
        return { file, error: String(error) };
      }
    }));
    if (searchVersion !== searchState.searchVersion) return;
    for (const item of snapshots) {
      if (item.error) searchState.snapshotErrors.set(item.file, item.error);
      else searchState.snapshots.set(item.file, item.content);
    }
    if (!configMatchesCurrentForm()) searchState.previewStale = true;
    renderResults();
    const historyError = persistHistory(config);
    const unavailable = searchState.snapshotErrors.size;
    const resultStatus = searchState.previewStale
      ? 'Search settings changed while the search was running. Run Search again before replacing matches.'
      : unavailable
      ? `${searchState.total} matches found. ${unavailable} file(s) could not be previewed; see the affected file group.`
      : `${searchState.files} file(s), ${searchState.total} match(es).`;
    setStatus(historyError
      ? `${resultStatus} Search history could not be saved: ${historyError}`
      : resultStatus, Boolean(historyError));
  } catch (e) {
    if (searchVersion !== searchState.searchVersion) return;
    searchState.results = [];
    searchState.byFile = new Map();
    renderResults();
    setStatus(`Search failed: ${String(e)}`, true);
  }
}

function readFormConfig() {
  const maxFileSizeKb = Number(document.getElementById('sf-max-size')?.value ?? 500);
  return {
    query: document.getElementById('sf-query')?.value ?? '',
    replaceWith: document.getElementById('sf-replace')?.value ?? '',
    regex: searchState.regex,
    caseSensitive: searchState.caseSensitive,
    wholeWord: searchState.wholeWord,
    include: document.getElementById('sf-include')?.value ?? '',
    exclude: document.getElementById('sf-exclude')?.value ?? '',
    maxFileSizeKb,
  };
}

function configMatchesCurrentForm() {
  if (!searchState.config) return false;
  const current = readFormConfig();
  return Object.keys(searchState.config).every((key) => current[key] === searchState.config[key]);
}

function markPreviewStale() {
  if (searchState.config && !configMatchesCurrentForm()) {
    searchState.previewStale = true;
    setStatus('Search settings changed. Run Search again before replacing matches.');
    renderResults();
  }
}

function setStatus(message, isError = false) {
  const status = document.getElementById('sf-status');
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function appendHighlightedText(container, text, config) {
  const source = String(text ?? '');
  if (!config?.query) {
    container.appendChild(document.createTextNode(source));
    return;
  }

  try {
    let pattern = config.regex ? config.query : config.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (config.wholeWord) pattern = `\\b(?:${pattern})\\b`;
    const matcher = new RegExp(pattern, config.caseSensitive ? 'g' : 'gi');
    let offset = 0;
    for (const match of source.matchAll(matcher)) {
      const start = match.index ?? 0;
      if (start > offset) container.appendChild(document.createTextNode(source.slice(offset, start)));
      const mark = document.createElement('mark');
      mark.textContent = match[0];
      container.appendChild(mark);
      offset = start + match[0].length;
    }
    if (offset < source.length) container.appendChild(document.createTextNode(source.slice(offset)));
  } catch {
    container.appendChild(document.createTextNode(source));
  }
}

function renderResults() {
  const resultsEl = document.getElementById('sf-results');
  if (!resultsEl) return;
  resultsEl.replaceChildren();

  if (searchState.previewStale) {
    const stale = document.createElement('div');
    stale.className = 'pack-empty';
    stale.textContent = 'Search settings changed. Run Search again to refresh the replacement preview.';
    resultsEl.appendChild(stale);
    updateReplaceAllButton();
    return;
  }

  if (searchState.total === 0) {
    const empty = document.createElement('div');
    empty.className = 'pack-empty';
    empty.textContent = 'No matches found.';
    resultsEl.appendChild(empty);
    updateReplaceAllButton();
    return;
  }

  const summary = document.createElement('div');
  summary.className = 'sf-summary';
  summary.textContent = `${searchState.files} file${searchState.files === 1 ? '' : 's'}, ${searchState.total} match${searchState.total === 1 ? '' : 'es'}`;
  resultsEl.appendChild(summary);

  for (const [file, matches] of searchState.byFile) {
    const group = document.createElement('section');
    group.className = 'sf-file-group';
    const header = document.createElement('button');
    header.type = 'button';
    header.className = 'sf-file-header';
    header.textContent = file;
    header.title = file;
    header.addEventListener('click', () => openAt(file, matches[0].line));
    group.appendChild(header);

    const snapshotError = searchState.snapshotErrors.get(file);
    const isStale = searchState.staleFiles.has(file);
    if (snapshotError || isStale) {
      const notice = document.createElement('div');
      notice.className = 'sf-file-notice';
      notice.textContent = isStale
        ? 'File changed since preview. Run Search again.'
        : `Preview unavailable: ${snapshotError}`;
      group.appendChild(notice);
    }

    for (const match of matches) {
      const result = document.createElement('article');
      result.className = 'sf-match';
      const snippet = document.createElement('button');
      snippet.type = 'button';
      snippet.className = 'sf-snippet';
      const line = document.createElement('span');
      line.className = 'sf-line-number';
      line.textContent = String(match.line);
      snippet.appendChild(line);
      appendHighlightedText(snippet, match.snippet, searchState.config);
      snippet.addEventListener('click', () => openAt(file, match.line));
      result.appendChild(snippet);

      const preview = document.createElement('div');
      preview.className = 'sf-preview';
      const before = document.createElement('div');
      before.className = 'sf-preview-before';
      before.textContent = `− ${match.before_line ?? match.snippet}`;
      const after = document.createElement('div');
      after.className = 'sf-preview-after';
      after.textContent = `+ ${match.after_line ?? match.snippet}`;
      preview.append(before, after);
      result.appendChild(preview);

      const replace = document.createElement('button');
      replace.type = 'button';
      replace.className = 'btn btn-secondary btn-sm sf-replace-one';
      replace.textContent = 'Replace match';
      replace.disabled = Boolean(snapshotError || isStale || searchState.previewStale
        || !searchState.snapshots.has(file));
      replace.addEventListener('click', () => replaceOne(file, match));
      result.appendChild(replace);
      group.appendChild(result);
    }
    resultsEl.appendChild(group);
  }
  updateReplaceAllButton();
}

function updateReplaceAllButton() {
  const button = document.getElementById('sf-replace-all');
  if (button) button.disabled = searchState.total === 0 || searchState.previewStale;
}

async function openAt(file, line) {
  try {
    const m = await import('../editor/monaco.js');
    const fileData = await invoke('read_file', { path: file });
    if (fileData.is_binary) return;
    m.openFileInTab(fileData);
    const ed = m.getActiveEditor();
    if (ed) {
      ed.revealLineInCenter(line);
      ed.setPosition({ lineNumber: line, column: 1 });
      ed.focus();
    }
  } catch (e) {
    showToast(`Could not open ${file}: ${e}`, 'error');
  }
}

function normalizePath(path) {
  return String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

async function hasDirtyTab(file) {
  const monaco = await import('../editor/monaco.js');
  const target = normalizePath(file);
  for (const panel of ['left', 'right']) {
    for (const tab of monaco.getPanelTabs(panel)) {
      const relativePath = normalizePath(tab.relativePath || '');
      const tabPath = normalizePath(tab.path || '');
      const sameFile = relativePath === target || tabPath.endsWith(`/${target}`);
      if (sameFile && (tab.isDirty || tab.content !== tab.originalContent)) return true;
    }
  }
  return false;
}

async function refreshOpenTabs(fileData, content) {
  const monaco = await import('../editor/monaco.js');
  for (const panel of ['left', 'right']) {
    const tabs = monaco.getPanelTabs(panel);
    const target = normalizePath(fileData.relative_path || '');
    for (const tab of tabs) {
      if (normalizePath(tab.relativePath || '') === target) {
        monaco.openFileInTab({ ...fileData, content }, { panel, silent: true });
      }
    }
  }
}

async function replaceOne(file, match) {
  const outcome = await replaceFileMatches(file, [match]);
  if (outcome.status !== 'saved') {
    reportReplaceOutcomes([outcome], 1);
    return;
  }
  setStatus('Match replaced. Refreshing preview…');
  await runSearch();
}

async function replaceAll() {
  if (searchState.total === 0 || !searchState.config) return;
  if (searchState.previewStale || !configMatchesCurrentForm()) {
    setStatus('Search settings changed. Run Search again before replacing matches.', true);
    return;
  }

  const { showConfirmDialog } = await import('../services/dialogs.js');
  const confirmed = await showConfirmDialog(
    'Replace All Matches',
    `Replace ${searchState.total} match${searchState.total === 1 ? '' : 'es'} across ${searchState.files} file${searchState.files === 1 ? '' : 's'}?`,
    'Replace All',
    true,
  );
  if (!confirmed) return;

  const outcomes = [];
  for (const [file, matches] of searchState.byFile) {
    outcomes.push(await replaceFileMatches(file, matches));
  }
  const report = reportReplaceOutcomes(outcomes, searchState.total);
  if (outcomes.some((outcome) => outcome.status === 'saved')) {
    await runSearch();
    setStatus(report.message, report.isError);
  }
}

async function replaceFileMatches(file, matches) {
  if (searchState.previewStale || !configMatchesCurrentForm()) {
    return { file, status: 'failed', message: 'Search settings changed; run Search again.' };
  }
  if (searchState.staleFiles.has(file)) {
    return { file, status: 'stale', message: 'Run Search again to refresh the preview.' };
  }
  if (searchState.snapshotErrors.has(file) || !searchState.snapshots.has(file)) {
    return {
      file,
      status: 'failed',
      message: searchState.snapshotErrors.get(file) || 'No preview snapshot is available.',
    };
  }

  try {
    if (await hasDirtyTab(file)) {
      return { file, status: 'dirty', message: 'Save the file and rerun search.' };
    }
    const fileData = await invoke('read_file', { path: file });
    if (fileData.is_binary) {
      return { file, status: 'failed', message: 'Binary files cannot be replaced.' };
    }
    if (fileData.content !== searchState.snapshots.get(file)) {
      searchState.staleFiles.add(file);
      renderResults();
      return { file, status: 'stale', message: 'File changed since preview; run Search again.' };
    }

    const after = applyByteRangeReplacements(fileData.content, matches.map((match) => ({
      start: match.start,
      end: match.end,
      replacement: searchState.config.replaceWith,
    })));
    if (after !== fileData.content) {
      await invoke('save_file', { path: file, content: after, description: 'Search & Replace' });
      await refreshOpenTabs(fileData, after);
    }
    return { file, status: 'saved', count: matches.length };
  } catch (error) {
    return { file, status: 'failed', message: String(error) };
  }
}

function reportReplaceOutcomes(outcomes, requestedMatches) {
  const saved = outcomes.filter((outcome) => outcome.status === 'saved');
  const dirty = outcomes.filter((outcome) => outcome.status === 'dirty');
  const stale = outcomes.filter((outcome) => outcome.status === 'stale');
  const failed = outcomes.filter((outcome) => outcome.status === 'failed');
  const replacedMatches = saved.reduce((total, outcome) => total + outcome.count, 0);
  const details = [];
  if (dirty.length) details.push(`${dirty.length} dirty file(s) skipped (${dirty.map(({ file }) => file).join(', ')}); save and rerun search`);
  if (stale.length) details.push(`${stale.length} stale file(s) skipped (${stale.map(({ file }) => file).join(', ')}); rerun search`);
  if (failed.length) details.push(`${failed.length} file(s) failed: ${failed.map(({ file, message }) => `${file}: ${message}`).join('; ')}`);
  const summary = `Replaced ${replacedMatches} of ${requestedMatches} match(es) in ${saved.length} file(s).`;
  const message = details.length ? `${summary} ${details.join('. ')}` : summary;
  const isError = failed.length > 0;
  setStatus(message, isError);
  if (failed.length) showToast(`${failed.length} file(s) could not be replaced. See Search status for details.`, 'error');
  return { message, isError };
}

function readHistory() {
  const stored = globalThis.localStorage.getItem(HISTORY_KEY);
  if (!stored) return [];
  const parsed = JSON.parse(stored);
  if (!Array.isArray(parsed)) throw new Error('Saved search history is not a list.');
  return parsed.filter((entry) => entry && typeof entry.query === 'string').slice(0, HISTORY_LIMIT);
}

function persistHistory(config) {
  try {
    const existing = readHistory();
    const next = [config, ...existing.filter((entry) => JSON.stringify(entry) !== JSON.stringify(config))]
      .slice(0, HISTORY_LIMIT);
    globalThis.localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    searchState.history = next;
    renderHistory();
    return null;
  } catch (error) {
    return String(error);
  }
}

function renderHistory() {
  const select = document.getElementById('sf-history');
  if (!select) return;
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Choose a recent search';
  select.appendChild(placeholder);
  searchState.history.forEach((entry, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = `${entry.query} → ${entry.replaceWith || '(no replacement)'}`;
    select.appendChild(option);
  });
}

function restoreHistoryEntry(event) {
  const index = Number(event.currentTarget.value);
  const entry = searchState.history[index];
  if (!entry) return;
  document.getElementById('sf-query').value = entry.query;
  document.getElementById('sf-replace').value = entry.replaceWith ?? '';
  document.getElementById('sf-include').value = entry.include ?? '';
  document.getElementById('sf-exclude').value = entry.exclude ?? '';
  document.getElementById('sf-max-size').value = String(entry.maxFileSizeKb ?? 500);
  searchState.regex = Boolean(entry.regex);
  searchState.caseSensitive = Boolean(entry.caseSensitive);
  searchState.wholeWord = Boolean(entry.wholeWord);
  for (const [key, id] of [
    ['regex', 'sf-toggle-regex'],
    ['caseSensitive', 'sf-toggle-case'],
    ['wholeWord', 'sf-toggle-word'],
  ]) {
    const button = document.getElementById(id);
    button?.classList.toggle('active', searchState[key]);
    button?.setAttribute('aria-pressed', String(searchState[key]));
  }
  markPreviewStale();
}
