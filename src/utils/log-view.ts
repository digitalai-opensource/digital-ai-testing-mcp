/**
 * Line selection for get_test_log — pure, so it is unit-tested without an attachment ZIP.
 * Appium log lines are long (capability JSON), so a line count alone is a poor size bound: 400 lines can be
 * ~80k characters. `contains` narrows to matching lines plus context; `maxChars` is the hard ceiling and keeps
 * the END of the selection (where the failure usually is).
 */

export const DEFAULT_LOG_MAX_CHARS = 40_000;
export const DEFAULT_LOG_CONTEXT = 3;

export interface LogViewOptions {
  /** Lines from the end; with `contains`, the number of MATCHES from the end (context lines come free). */
  maxLines: number;
  /** Case-insensitive substring; only matching lines (plus `context` lines either side) are kept. */
  contains?: string;
  context?: number;
  maxChars?: number;
  /**
   * Longest line shown; a longer one is cut and marked (0 or undefined: whole lines). A contains view of 20 matches was
   * 15,000 characters because every matching line was a 1,000-character response body.
   */
  maxLineChars?: number;
}

export const DEFAULT_LOG_LINE_CHARS = 300;

export interface LogView {
  text: string;
  totalLines: number;
  /** Lines in `text` (excluding "--" group separators). */
  shownLines: number;
  /** Lines that matched `contains`; undefined without a filter. */
  matches?: number;
  /** With `contains`: how many of the shown lines match (the rest are context). */
  shownMatches?: number;
  /** True when maxLines or maxChars cut the selection. */
  truncated: boolean;
  /** True when maxChars (not maxLines) was the limit that cut it. */
  charCapped: boolean;
  /** Shown lines cut at maxLineChars. */
  linesCut: number;
}

export function selectLogLines(content: string, opts: LogViewOptions): LogView {
  const lines = content.split('\n');
  // A log that ends with a newline is not one line longer: the empty piece after it is not a line.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const maxChars = opts.maxChars ?? DEFAULT_LOG_MAX_CHARS;

  // Each entry is a line index, or -1 for a "--" separator between non-adjacent match groups.
  let picked: number[];
  let matches: number | undefined;
  let truncated = false;
  let isMatch: boolean[] = [];
  if (opts.contains) {
    const needle = opts.contains.toLowerCase();
    const ctx = Math.max(0, opts.context ?? DEFAULT_LOG_CONTEXT);
    // Groups of adjacent kept lines, each holding at least one match; maxLines counts matches, so whole groups are
    // taken from the end until that many matches are in — context lines never use up the budget.
    isMatch = lines.map((l) => l.toLowerCase().includes(needle));
    matches = isMatch.filter(Boolean).length;
    const groups: number[][] = [];
    let current: number[] | null = null;
    for (let i = 0; i < lines.length; i++) {
      const near = isMatch.slice(Math.max(0, i - ctx), i + ctx + 1).some(Boolean);
      if (!near) { current = null; continue; }
      if (!current) { current = []; groups.push(current); }
      current.push(i);
    }
    const taken: number[][] = [];
    let matchCount = 0;
    for (let g = groups.length - 1; g >= 0; g--) {
      if (matchCount >= opts.maxLines) { truncated = true; break; }
      taken.unshift(groups[g]);
      matchCount += groups[g].filter((i) => isMatch[i]).length;
    }
    picked = taken.flatMap((g, n) => (n === 0 ? g : [-1, ...g]));
  } else {
    const start = Math.max(0, lines.length - opts.maxLines);
    truncated = start > 0;
    picked = lines.slice(start).map((_, i) => start + i);
  }

  // A long line is shown as its first maxLineChars characters, or as that many around the first match when the match
  // lies further in, with the number of characters left out.
  const cap = opts.maxLineChars && opts.maxLineChars > 0 ? opts.maxLineChars : 0;
  const needle = opts.contains?.toLowerCase();
  const cutIdx = new Set<number>();
  for (const idx of picked) {
    if (idx < 0 || !cap || lines[idx].length <= cap) continue;
    const full = lines[idx];
    const at = needle ? full.toLowerCase().indexOf(needle) : -1;
    const start = at >= 0 && at + needle!.length > cap ? Math.max(0, at - Math.floor(cap / 3)) : 0;
    lines[idx] = `${start ? '…' : ''}${full.slice(start, start + cap)}… [+${full.length - cap} chars]`;
    cutIdx.add(idx);
  }

  // Walk back from the end, keeping whole lines until maxChars characters.
  const kept: number[] = [];
  let real = 0;
  let size = 0;
  let charCapped = false;
  for (let k = picked.length - 1; k >= 0; k--) {
    const idx = picked[k];
    const len = (idx === -1 ? 2 : lines[idx].length) + 1;
    if (size + len > maxChars) {
      if (real > 0) { truncated = true; charCapped = true; break; }
      // The very last line alone exceeds the cap: keep its tail, and say so.
      truncated = true;
      charCapped = true;
    }
    kept.unshift(idx);
    size += len;
    if (idx >= 0) real++;
  }
  while (kept[0] === -1) kept.shift();

  const text = kept
    .map((idx) => (idx === -1 ? '--' : lines[idx].length > maxChars ? lines[idx].slice(-maxChars) : lines[idx]))
    .join('\n');
  const shownMatches = opts.contains ? kept.filter((idx) => idx >= 0 && isMatch[idx]).length : undefined;
  return { text, totalLines: lines.length, shownLines: real, matches, shownMatches, truncated, charCapped, linesCut: kept.filter((idx) => cutIdx.has(idx)).length };
}
