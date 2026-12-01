// ==========================================================================
// Orbital X — Cursor-Style Diff Review Deck (diff-deck.js)
//
// Docked review bar above the composer:
//   `X files changed · +A / -R lines` | Prev/Next | Accept All | Reject All
// ==========================================================================

export class DiffDeckController {
  constructor({ invoke, showToast, openDiffPreview }) {
    this.invoke = invoke;
    this.showToast = showToast;
    this.openDiffPreview = openDiffPreview;
    this.diffs = [];
    this.currentIndex = 0;
  }

  async refresh() {
    try {
      const pending = await this.invoke('get_pending_vfs_diffs');
      this.diffs = Array.isArray(pending) ? pending : [];
      if (this.currentIndex >= this.diffs.length) {
        this.currentIndex = Math.max(0, this.diffs.length - 1);
      }
      this.render();
    } catch (_) {
      this.diffs = [];
      this.render();
    }
  }

  render() {
    const bar = document.getElementById('composer-review-dock') || document.getElementById('vfs-review-bar');
    if (!bar) return;

    if (!bar.dataset.dockBound) {
      bar.dataset.dockBound = '1';
      bar.querySelector('[data-dock-act="prev"]')?.addEventListener('click', () => this.stepFile(-1));
      bar.querySelector('[data-dock-act="next"]')?.addEventListener('click', () => this.stepFile(1));
      bar.querySelector('[data-dock-act="accept"]')?.addEventListener('click', () => this.acceptAll());
      bar.querySelector('[data-dock-act="reject"]')?.addEventListener('click', () => this.rejectAll());
      bar.querySelector('.ox-diff-file-select')?.addEventListener('change', (e) => {
        const idx = parseInt(e.target.value, 10);
        if (!isNaN(idx) && this.diffs[idx]) {
          this.currentIndex = idx;
          this.render();
          this.openDiffPreview?.(this.diffs[idx]);
        }
      });
    }

    if (this.diffs.length === 0) {
      bar.style.display = 'none';
      return;
    }

    let added = 0;
    let removed = 0;
    for (const d of this.diffs) {
      added += Number(d.lines_added || d.added || 0);
      removed += Number(d.lines_removed || d.removed || 0);
    }

    bar.style.display = 'flex';
    const summaryEl = bar.querySelector('.ox-diff-summary');
    if (summaryEl) {
      summaryEl.innerHTML = `<strong>${this.diffs.length}</strong> file${this.diffs.length === 1 ? '' : 's'} changed <span class="ox-diff-add">+${added}</span> <span class="ox-diff-del">-${removed}</span>`;
    }

    const selectEl = bar.querySelector('.ox-diff-file-select');
    if (selectEl) {
      selectEl.innerHTML = this.diffs
        .map((d, i) => {
          const name = (d.path || '').split(/[\\/]/).pop() || d.path || `File ${i + 1}`;
          return `<option value="${i}"${i === this.currentIndex ? ' selected' : ''}>${name}</option>`;
        })
        .join('');
    }

    const fileLabel = bar.querySelector('.ox-diff-current-file');
    if (fileLabel && this.diffs[this.currentIndex]) {
      fileLabel.textContent = this.diffs[this.currentIndex].path || '';
    }
  }

  stepFile(delta) {
    if (this.diffs.length === 0) return;
    this.currentIndex = (this.currentIndex + delta + this.diffs.length) % this.diffs.length;
    this.render();
    const target = this.diffs[this.currentIndex];
    if (target && this.openDiffPreview) {
      this.openDiffPreview(target);
    }
  }

  async acceptAll() {
    try {
      await this.invoke('commit_vfs_all');
      this.showToast?.(`✓ Accepted ${this.diffs.length} staged file change(s)`, 'success', 2500);
      await this.refresh();
    } catch (e) {
      this.showToast?.(`Accept All failed: ${e}`, 'error', 3500);
    }
  }

  async rejectAll() {
    try {
      await this.invoke('rollback_vfs_all');
      this.showToast?.('↺ Rejected all staged file changes', 'info', 2500);
      await this.refresh();
    } catch (e) {
      this.showToast?.(`Reject All failed: ${e}`, 'error', 3500);
    }
  }
}
