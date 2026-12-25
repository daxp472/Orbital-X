// ==========================================================================
// Orbital X — Shared XSS-Safe File:Line Stack-Trace & Compiler Linkifier
// ==========================================================================

const FILE_LINE_REGEX = /(?:^|[\s(>'"`])([A-Za-z0-9_.\-\\/]+?\.(?:js|jsx|ts|tsx|mjs|cjs|rs|py|css|scss|html|json|toml|md)):(\d+)(?::(\d+))?/g;

/**
 * Linkifies `path/to/file.ext:line(:col)` inside ALREADY-HTML-ESCAPED text.
 * Never passes unescaped strings into DOM attributes.
 */
export function linkifyEscapedText(escapedText) {
  if (!escapedText || typeof escapedText !== 'string') return escapedText || '';
  return escapedText.replace(FILE_LINE_REGEX, (full, filePath, lineStr, colStr) => {
    const cleanPath = String(filePath).replace(/\\/g, '/');
    if (cleanPath.startsWith('http') || cleanPath.includes('://')) return full;
    const prefixChar = full.slice(0, full.length - `${filePath}:${lineStr}${colStr ? `:${colStr}` : ''}`.length);
    const colAttr = colStr ? ` data-col="${colStr}"` : '';
    const displayLoc = `${filePath}:${lineStr}${colStr ? `:${colStr}` : ''}`;
    return `${prefixChar}<a href="#" class="ox-file-line-link" data-file-path="${cleanPath}" data-file-line="${lineStr}"${colAttr} title="Open ${cleanPath} at line ${lineStr}">${displayLoc}</a>`;
  });
}

/**
 * Binds click handlers on `.ox-file-line-link` elements inside `container`
 * to jump directly to the exact line/column inside Monaco Editor.
 */
export function bindFileLineLinks(container, invokeFn, openFileFn, revealLineFn, showToastFn) {
  if (!container) return;
  container.querySelectorAll('.ox-file-line-link:not([data-link-bound])').forEach((link) => {
    link.dataset.linkBound = '1';
    link.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const fp = link.dataset.filePath;
      const ln = parseInt(link.dataset.fileLine || '1', 10);
      const col = parseInt(link.dataset.col || '1', 10);
      if (!fp) return;
      try {
        const fd = await invokeFn('read_file', { path: fp });
        openFileFn(fd);
        revealLineFn?.(fp, ln, col);
      } catch (_) {
        showToastFn?.(`Could not open ${fp}:${ln}`, 'warning', 2000);
      }
    });
  });
}
