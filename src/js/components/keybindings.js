import {
  DEFAULT_BINDINGS,
  getAllBindings,
  findConflict,
  setBinding,
  resetBinding,
  resetAllBindings,
  swapBindings,
  overrideBinding,
  comboFromEvent,
  getKeybindingStorageWarning,
  isValidCombo,
  isReservedCombo,
} from '../services/keybindings.js';
import { showConfirmDialog } from '../services/dialogs.js';

let modal;
let list;
let searchInput;
let scopeFilter;
let status;
let initialized = false;
let recordingId = null;
let recordingHandler = null;
let conflict = null;
let focusedBeforeOpen = null;
let focusBindingId = null;

const scopeLabels = {
  app: 'Global App',
  editor: 'Editor',
  terminal: 'Terminal',
};

function setStatus(message, kind = 'info') {
  if (!status) return;
  status.textContent = message;
  status.dataset.kind = kind;
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function makeButton(label, action, ariaLabel, className = 'btn btn-secondary btn-sm') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.setAttribute('aria-label', ariaLabel);
  button.addEventListener('click', action);
  return button;
}

function renderBindings() {
  if (!list) return;
  list.replaceChildren();

  const query = searchInput.value.trim().toLowerCase();
  const selectedScope = scopeFilter.value;
  const bindings = getAllBindings()
    .filter((binding) => selectedScope === 'all' || binding.scope === selectedScope)
    .filter((binding) => {
      if (!query) return true;
      return [
        binding.title,
        binding.combo || 'disabled',
        binding.scope,
        binding.group,
        binding.id,
      ].some((value) => String(value).toLowerCase().includes(query));
    })
    .sort((a, b) => a.group.localeCompare(b.group) || a.title.localeCompare(b.title));

  if (!bindings.length) {
    const empty = document.createElement('p');
    empty.className = 'keybindings-empty';
    empty.textContent = 'No shortcuts match this filter.';
    list.appendChild(empty);
    return;
  }

  for (const binding of bindings) {
    const row = document.createElement('article');
    row.className = 'keybindings-row';
    row.dataset.bindingId = binding.id;

    const description = document.createElement('div');
    description.className = 'keybindings-description';
    const title = document.createElement('strong');
    title.textContent = binding.title;
    description.appendChild(title);

    const details = document.createElement('span');
    details.className = 'keybindings-scope';
    details.textContent = `${scopeLabels[binding.scope] || binding.scope} · ${binding.group}`;
    description.appendChild(details);

    const combo = document.createElement('kbd');
    combo.className = 'keybindings-combo';
    combo.textContent = binding.combo || 'Disabled';

    const actions = document.createElement('div');
    actions.className = 'keybindings-actions';
    const recordButton = makeButton(
      recordingId === binding.id ? 'Listening…' : 'Record',
      () => startRecording(binding.id),
      `Record shortcut for ${binding.title}`,
      'btn btn-secondary btn-sm keybindings-record',
    );
    if (recordingId === binding.id) recordButton.disabled = true;
    actions.appendChild(recordButton);

    if (binding.isCustom) {
      actions.appendChild(makeButton(
        'Reset',
        () => resetOne(binding),
        `Reset ${binding.title} to its default shortcut`,
      ));
    }

    row.append(description, combo, actions);

    if (recordingId === binding.id) {
      const recordingNote = document.createElement('p');
      recordingNote.className = 'keybindings-recording';
      recordingNote.textContent = 'Press a key combination. Escape cancels; Tab moves focus.';
      row.appendChild(recordingNote);
      row.appendChild(makeButton(
        'Cancel',
        cancelRecording,
        'Cancel shortcut recording',
      ));
    }

    if (conflict && conflict.bindingId === binding.id) {
      const warning = document.createElement('div');
      warning.className = 'keybindings-conflict';
      warning.setAttribute('role', 'alert');
      const warningText = document.createElement('span');
      const conflictingBinding = getAllBindings().find((item) => item.id === conflict.conflictId);
      warningText.textContent = `${conflict.combo} conflicts with ${conflictingBinding?.title || conflict.conflictId}.`;
      warning.appendChild(warningText);
      warning.append(
        makeButton('Swap', () => resolveConflict('swap'), 'Swap the two shortcuts'),
        makeButton('Override', () => resolveConflict('override'), 'Disable the conflicting shortcut and assign this key'),
      );
      row.appendChild(warning);
    }

    list.appendChild(row);
  }
}

async function refreshEditorBindings() {
  try {
    const { rebindEditorCommands } = await import('../editor/monaco.js');
    rebindEditorCommands();
    return true;
  } catch (error) {
    setStatus(`Shortcut saved, but editor bindings could not be refreshed: ${errorText(error)}`, 'error');
    return false;
  }
}

function stopRecording() {
  if (recordingHandler) {
    window.removeEventListener('keydown', recordingHandler, true);
  }
  recordingHandler = null;
  recordingId = null;
}

function cancelRecording() {
  stopRecording();
  conflict = null;
  setStatus('Shortcut recording cancelled.');
  renderBindings();
  focusRecordButton(focusBindingId);
}

async function handleRecordedCombo(event) {
  if (!recordingId) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelRecording();
    return;
  }
  if (event.key === 'Tab') return;

  const combo = comboFromEvent(event);
  if (!combo) return;

  event.preventDefault();
  event.stopPropagation();
  const bindingId = recordingId;
  if (!isValidCombo(combo)) {
    setStatus(`${combo} is not a supported shortcut. Choose another key combination.`, 'error');
    return;
  }
  if (isReservedCombo(combo)) {
    setStatus(`${combo} is reserved by the operating system or webview. Choose another shortcut.`, 'error');
    return;
  }

  const conflictId = findConflict(bindingId, combo);
  if (conflictId) {
    stopRecording();
    conflict = { bindingId, conflictId, combo };
    setStatus(`Resolve the conflict for ${combo}.`, 'error');
    renderBindings();
    return;
  }

  try {
    if (!setBinding(bindingId, combo)) {
      setStatus(`Could not assign ${combo}; the shortcut conflicts with another binding.`, 'error');
      return;
    }
    stopRecording();
    conflict = null;
    renderBindings();
    if (await refreshEditorBindings()) {
      setStatus(`Shortcut saved: ${combo}.`, 'success');
    }
    focusRecordButton(bindingId);
  } catch (error) {
    stopRecording();
    setStatus(`Could not save shortcut: ${errorText(error)}`, 'error');
    renderBindings();
    focusRecordButton(bindingId);
  }
}

function startRecording(bindingId) {
  stopRecording();
  conflict = null;
  recordingId = bindingId;
  focusBindingId = bindingId;
  recordingHandler = (event) => {
    handleRecordedCombo(event);
  };
  window.addEventListener('keydown', recordingHandler, true);
  setStatus('Recording shortcut. Press Escape to cancel.');
  renderBindings();
  focusRecordButton(bindingId);
}

function focusRecordButton(bindingId) {
  if (!bindingId) return;
  const row = Array.from(list.children).find((element) => element.dataset.bindingId === bindingId);
  row?.querySelector('.keybindings-record')?.focus();
}

async function resolveConflict(strategy) {
  if (!conflict) return;
  const currentConflict = conflict;
  try {
    const resolved = strategy === 'swap'
      ? swapBindings(currentConflict.bindingId, currentConflict.conflictId)
      : overrideBinding(currentConflict.bindingId, currentConflict.conflictId, currentConflict.combo);
    if (!resolved) {
      setStatus('The conflict could not be resolved. Refresh the list and try again.', 'error');
      return;
    }
    conflict = null;
    renderBindings();
    if (await refreshEditorBindings()) {
      setStatus(strategy === 'swap' ? 'Shortcuts swapped.' : 'Shortcut assigned; the conflicting binding is disabled.', 'success');
    }
    focusRecordButton(currentConflict.bindingId);
  } catch (error) {
    setStatus(`Could not save shortcut changes: ${errorText(error)}`, 'error');
  }
}

async function resetOne(binding) {
  try {
    if (!resetBinding(binding.id)) {
      setStatus(`Cannot reset ${binding.title}; its default shortcut conflicts with another binding. Resolve that conflict first.`, 'error');
      return;
    }
    renderBindings();
    if (await refreshEditorBindings()) {
      setStatus(`Reset ${binding.title} to ${DEFAULT_BINDINGS[binding.id].combo || 'disabled'}.`, 'success');
    }
  } catch (error) {
    setStatus(`Could not reset shortcut: ${errorText(error)}`, 'error');
  }
}

async function resetAll() {
  const confirmed = await showConfirmDialog(
    'Reset Keyboard Shortcuts',
    'Reset every custom shortcut to its default?',
    'Reset All',
    true,
  );
  if (!confirmed) return;
  try {
    resetAllBindings();
    conflict = null;
    stopRecording();
    renderBindings();
    if (await refreshEditorBindings()) setStatus('All shortcuts reset to defaults.', 'success');
  } catch (error) {
    setStatus(`Could not reset shortcuts: ${errorText(error)}`, 'error');
  }
}

function closeModal() {
  if (!modal) return;
  stopRecording();
  conflict = null;
  modal.style.display = 'none';
  focusedBeforeOpen?.focus?.();
  focusedBeforeOpen = null;
}

function onModalEscape(event) {
  if (
    event.key === 'Escape' &&
    modal?.style.display !== 'none' &&
    !recordingId
  ) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeModal();
  }
}

function onModalTab(event) {
  if (event.key !== 'Tab' || modal?.style.display === 'none') return;
  const openModals = Array.from(document.querySelectorAll('.modal-backdrop'))
    .filter((element) => element.style.display && element.style.display !== 'none');
  const focusScope = openModals[openModals.length - 1] || modal;
  const focusable = Array.from(focusScope.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
  )).filter((element) => element.offsetWidth > 0 || element.offsetHeight > 0 || element === document.activeElement);
  if (!focusable.length) return;

  event.stopPropagation();
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && (document.activeElement === first || !focusScope.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (document.activeElement === last || !focusScope.contains(document.activeElement))) {
    event.preventDefault();
    first.focus();
  }
}

export function initKeybindings() {
  if (initialized) return;
  modal = document.getElementById('modal-keybindings');
  if (!modal) return;
  list = document.getElementById('keybindings-list');
  searchInput = document.getElementById('keybindings-search');
  scopeFilter = document.getElementById('keybindings-scope');
  status = document.getElementById('keybindings-status');
  if (!list || !searchInput || !scopeFilter || !status) return;
  initialized = true;

  document.getElementById('keybindings-close')?.addEventListener('click', closeModal);
  document.getElementById('keybindings-reset-all')?.addEventListener('click', resetAll);
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });
  searchInput.addEventListener('input', renderBindings);
  scopeFilter.addEventListener('change', renderBindings);
  window.addEventListener('keydown', onModalEscape, true);
  window.addEventListener('keydown', onModalTab, true);
}

export function openKeybindingsModal(bindingId) {
  if (!initialized) initKeybindings();
  if (!modal) return;
  focusedBeforeOpen = document.activeElement;
  focusBindingId = bindingId || null;
  conflict = null;
  stopRecording();
  searchInput.value = '';
  scopeFilter.value = 'all';
  const storageWarning = getKeybindingStorageWarning();
  setStatus(storageWarning || '', storageWarning ? 'error' : 'info');
  renderBindings();
  modal.style.display = 'flex';

  requestAnimationFrame(() => {
    if (bindingId) {
      const row = Array.from(list.children).find((element) => element.dataset.bindingId === bindingId);
      row?.scrollIntoView({ block: 'nearest' });
      focusRecordButton(bindingId);
    } else {
      searchInput.focus();
    }
  });
}
