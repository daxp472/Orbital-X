const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function applyByteRangeReplacements(content, patches) {
  if (typeof content !== 'string') {
    throw new TypeError('Content must be a string');
  }
  if (!Array.isArray(patches)) {
    throw new TypeError('Patches must be an array');
  }

  const contentBytes = encoder.encode(content);
  const ordered = patches.map((patch) => {
    if (!Number.isInteger(patch?.start) || !Number.isInteger(patch?.end)
      || patch.start < 0 || patch.end < patch.start || patch.end > contentBytes.length) {
      throw new RangeError('Patch range is outside the content bounds');
    }
    if (typeof patch.replacement !== 'string') {
      throw new TypeError('Patch replacement must be a string');
    }
    return {
      start: patch.start,
      end: patch.end,
      replacementBytes: encoder.encode(patch.replacement),
    };
  }).sort((left, right) => left.start - right.start || left.end - right.end);

  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].start < ordered[index - 1].end) {
      throw new RangeError('Patch ranges must not overlap');
    }
  }

  let output = contentBytes;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const patch = ordered[index];
    const next = new Uint8Array(
      output.length - (patch.end - patch.start) + patch.replacementBytes.length,
    );
    next.set(output.subarray(0, patch.start), 0);
    next.set(patch.replacementBytes, patch.start);
    next.set(output.subarray(patch.end), patch.start + patch.replacementBytes.length);
    output = next;
  }

  try {
    return decoder.decode(output);
  } catch {
    throw new RangeError('Patch range must align with UTF-8 character boundaries');
  }
}
