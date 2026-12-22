export const DEFAULT_TERMINAL_SPLIT_RATIO = 0.5;
export const NARROW_TERMINAL_SPLIT_RATIO = 1 / 3;

export function normalizeTerminalSplitRatio(ratio) {
  if (ratio === NARROW_TERMINAL_SPLIT_RATIO) return NARROW_TERMINAL_SPLIT_RATIO;
  return DEFAULT_TERMINAL_SPLIT_RATIO;
}

export function clampTerminalSplitRatio(ratio) {
  const value = Number(ratio);
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_SPLIT_RATIO;
  return Math.max(0.25, Math.min(0.75, value));
}
