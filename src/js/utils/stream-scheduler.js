/**
 * Orbital X — 60fps Stream Frame Scheduler & Incremental Markdown Block Splitter
 *
 * Pure DOM-free utilities shared by live response streaming and unit tests:
 * 1. `StreamFrameScheduler`: Coalesces high-frequency token chunks into at most
 *    one `requestAnimationFrame` callback per display frame (`<= 16.6ms`), with
 *    immediate `flushNow()` support on completion, error, or tool-call boundaries.
 * 2. `splitStableMarkdownBlocks`: Partitions markdown into immutable closed
 *    top-level paragraphs / fenced code blocks plus a small active trailing block,
 *    preventing O(N^2) full-document re-parsing during fast local streams.
 */

export class StreamFrameScheduler {
  /**
   * @param {object} opts
   * @param {(payload: { delta: string, fullText: string }) => void} opts.onFlush
   * @param {(cb: FrameRequestCallback) => any} [opts.requestFrame]
   * @param {(id: any) => void} [opts.cancelFrame]
   */
  constructor({ onFlush, requestFrame, cancelFrame } = {}) {
    if (typeof onFlush !== 'function') {
      throw new TypeError('StreamFrameScheduler requires an onFlush callback');
    }
    this.onFlush = onFlush;
    this._requestFrame =
      requestFrame ||
      (typeof globalThis.requestAnimationFrame === 'function'
        ? (cb) => globalThis.requestAnimationFrame(cb)
        : (cb) => setTimeout(() => cb(Date.now()), 16));
    this._cancelFrame =
      cancelFrame ||
      (typeof globalThis.cancelAnimationFrame === 'function'
        ? (id) => globalThis.cancelAnimationFrame(id)
        : (id) => clearTimeout(id));

    this._pendingDelta = '';
    this.fullText = '';
    this._rafId = null;
  }

  hasPending() {
    return this._pendingDelta.length > 0 || this._rafId !== null;
  }

  enqueue(delta) {
    if (typeof delta !== 'string' || delta.length === 0) return;
    this._pendingDelta += delta;
    this.fullText += delta;
    if (this._rafId === null) {
      this._rafId = this._requestFrame(() => {
        this._rafId = null;
        this._dispatchFlush();
      });
    }
  }

  flushNow() {
    if (this._rafId !== null) {
      this._cancelFrame(this._rafId);
      this._rafId = null;
    }
    if (this._pendingDelta.length > 0) {
      this._dispatchFlush();
    }
  }

  cancel() {
    if (this._rafId !== null) {
      this._cancelFrame(this._rafId);
      this._rafId = null;
    }
    this._pendingDelta = '';
  }

  reset() {
    this.cancel();
    this.fullText = '';
  }

  _dispatchFlush() {
    const delta = this._pendingDelta;
    this._pendingDelta = '';
    if (!delta) return;
    this.onFlush({ delta, fullText: this.fullText });
  }
}

/**
 * Splits markdown into completed immutable top-level blocks (`frozenBlocks`)
 * and the single growing trailing block (`activeTail`).
 *
 * A fenced code block freezes as soon as its closing fence line finishes with `\n`.
 * Outside fences, paragraphs/headings/lists/tables freeze after a blank separator line.
 */
export function splitStableMarkdownBlocks(markdownText) {
  const src = String(markdownText ?? '');
  if (!src) {
    return { frozenBlocks: [], activeTail: '', frozenCharLength: 0 };
  }

  const frozenBlocks = [];
  let blockStart = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let sawTableRow = false;
  let idx = 0;
  const len = src.length;

  while (idx < len) {
    const nlIdx = src.indexOf('\n', idx);
    const hasNewline = nlIdx !== -1;
    const lineEnd = hasNewline ? nlIdx + 1 : len;
    const rawLine = src.slice(idx, hasNewline ? nlIdx : len);
    const trimmed = rawLine.replace(/\r$/, '').trim();

    if (!inFence) {
      const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (openMatch) {
        // Freeze prose right before a fenced code block so prose stabilizes immediately
        const preceding = src.slice(blockStart, idx);
        if (preceding.trim().length > 0) {
          frozenBlocks.push(preceding);
          blockStart = idx;
        }
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        sawTableRow = false;
      } else if (trimmed.length === 0 && hasNewline) {
        const candidate = src.slice(blockStart, lineEnd);
        if (candidate.trim().length > 0) {
          frozenBlocks.push(candidate);
          blockStart = lineEnd;
        } else {
          // Collapse leading blank lines into next block start
          blockStart = lineEnd;
        }
        sawTableRow = false;
      } else if (/^\|.+\|$/.test(trimmed)) {
        sawTableRow = true;
      } else if (sawTableRow && hasNewline) {
        sawTableRow = false;
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed) && hasNewline) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        const closedFenceBlock = src.slice(blockStart, lineEnd);
        if (closedFenceBlock.trim().length > 0) {
          frozenBlocks.push(closedFenceBlock);
        }
        blockStart = lineEnd;
      }
    }

    idx = lineEnd;
  }

  return {
    frozenBlocks,
    activeTail: src.slice(blockStart),
    frozenCharLength: blockStart,
  };
}

/**
 * Returns true only when the container is already pinned near the bottom
 * (default threshold < 80px), preventing auto-scroll from fighting manual reading.
 */
export function isPinnedNearBottom(scrollMetrics, thresholdPx = 80) {
  if (!scrollMetrics) return true;
  const scrollHeight = Number(scrollMetrics.scrollHeight) || 0;
  const scrollTop = Number(scrollMetrics.scrollTop) || 0;
  const clientHeight = Number(scrollMetrics.clientHeight) || 0;
  return (scrollHeight - scrollTop - clientHeight) < thresholdPx;
}
