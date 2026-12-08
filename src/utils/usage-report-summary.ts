import type { ParsedCsv } from './csv.js';

// Pure in-memory aggregation over an already-parsed usage-report CSV. Exists so
// a caller can get "session counts by username" (or any other column) without
// ever writing the CSV to disk — the file-isolation problem (the
// MCP server's container filesystem is not the caller's, so a written file is
// frequently unreachable) doesn't apply when nothing is written at all.

export interface SummarizeOptions {
  groupBy: string;
  sumColumn?: string;
  topN?: number;
  /**
   * Split comma-separated cells into one bucket per value. Defaults to true for a tag column (the 26.2 "User Tag"
   * cell holds e.g. "team-a, team-b, mobile-qa") and false otherwise.
   */
  splitValues?: boolean;
}

export interface GroupResult {
  value: string;
  count: number;
  sum?: number;
}

export interface SummaryResult {
  totalRows: number;
  totalGroups: number;
  groups: GroupResult[];
  truncated: boolean;
  availableColumns: string[];
  /** True when multi-value cells were split — a row then counts (and sums) once in EACH of its values. */
  valuesSplit?: boolean;
  /** Every group has one row (the section holds one row per group): counts rank nothing, a sum does. */
  note?: string;
  /** Wall-clock time to fetch the CSV — minutes for a full unfiltered month, seconds when stopped after the first section. */
  fetchMs?: number;
  /** Bytes of CSV actually read (only the first section's when stopped early), discarded after aggregation. */
  csvBytes?: number;
  /** True when only the first (summary) section was read — the per-row section was never downloaded. */
  stoppedAfterFirstSection?: boolean;
}

const DEFAULT_TOP_N = 50;

/** Columns whose cells are comma-separated lists: User Tag, Device Tag, Device Group. */
export const MULTI_VALUE_COLUMN_RE = /\b(?:tags?|groups?)\b/i;

function findColumnIndex(headers: string[], name: string): number {
  const target = name.trim().toLowerCase();
  return headers.findIndex((h) => h.trim().toLowerCase() === target);
}

export function summarizeRows(parsed: ParsedCsv, opts: SummarizeOptions): SummaryResult {
  const { headers, rows } = parsed;

  const groupIdx = findColumnIndex(headers, opts.groupBy);
  if (groupIdx === -1) {
    throw new Error(`groupBy column "${opts.groupBy}" not found. Available columns: ${headers.join(', ')}`);
  }

  let sumIdx = -1;
  if (opts.sumColumn !== undefined) {
    sumIdx = findColumnIndex(headers, opts.sumColumn);
    if (sumIdx === -1) {
      throw new Error(`sumColumn "${opts.sumColumn}" not found. Available columns: ${headers.join(', ')}`);
    }
  }

  // User Tag, Device Tag and Device Group (26.10) cells hold comma-separated lists (one
  // Device Group cell can name several groups).
  const splitValues = opts.splitValues ?? MULTI_VALUE_COLUMN_RE.test(headers[groupIdx]);
  const buckets = new Map<string, { count: number; sum: number }>();
  let countedRows = 0;
  for (const row of rows) {
    if (row.every((cell) => cell === '')) continue; // skip fully-blank rows (trailing-newline artifacts)
    countedRows++;
    const cell = row[groupIdx] ?? '';
    const parts = splitValues ? cell.split(',').map((v) => v.trim()).filter(Boolean) : [cell];
    const n = sumIdx !== -1 ? Number(row[sumIdx]) : NaN;
    for (const key of parts.length ? parts : ['']) {
      const entry = buckets.get(key) ?? { count: 0, sum: 0 };
      entry.count += 1;
      if (!Number.isNaN(n)) entry.sum += n;
      buckets.set(key, entry);
    }
  }

  const sorted: GroupResult[] = [...buckets.entries()]
    .map(([value, { count, sum }]) => (sumIdx !== -1 ? { value, count, sum: Math.round(sum * 100) / 100 } : { value, count }))
    // With a sum the groups are ranked by it (hours of use), the count breaking ties; without one, by the count.
    .sort((a, b) => (sumIdx !== -1 ? (b.sum ?? 0) - (a.sum ?? 0) : 0) || b.count - a.count);

  const topN = opts.topN ?? DEFAULT_TOP_N;
  const truncated = sorted.length > topN;

  return {
    totalRows: countedRows,
    totalGroups: sorted.length,
    groups: sorted.slice(0, topN),
    truncated,
    availableColumns: headers,
    ...(splitValues ? { valuesSplit: true } : {}),
    // One row per group (a per-project summary section): a count of 1 everywhere ranks nothing; the hours do.
    ...(sumIdx === -1 && sorted.length > 1 && sorted.every((g) => g.count === 1)
      ? { note: `Every group has exactly one row, so the counts rank nothing. To rank by use, pass sumColumn with an hours or time column, e.g. ${headers.find((h) => /hour|time|duration/i.test(h)) ?? 'the hours column'}.` }
      : {}),
  };
}

/** True when this header row has every column the summary needs (groupBy, and sumColumn when given). */
export function sectionHasColumns(headers: string[], opts: SummarizeOptions): boolean {
  const wanted = [opts.groupBy, ...(opts.sumColumn !== undefined ? [opts.sumColumn] : [])];
  return wanted.every((name) => findColumnIndex(headers, name) !== -1);
}

/**
 * Picks the section of a multi-section report that has the requested columns (first match wins). Errors list every
 * section's columns so the caller can retry with a real name.
 */
export function pickSection(sections: ParsedCsv[], opts: SummarizeOptions): ParsedCsv {
  if (sections.length === 0) return { headers: [], rows: [] };
  const wanted = [opts.groupBy, ...(opts.sumColumn !== undefined ? [opts.sumColumn] : [])];
  const match = sections.find((sec) => sectionHasColumns(sec.headers, opts));
  if (match) return match;
  if (sections.length === 1) return sections[0]; // summarizeRows reports the missing column
  const listing = sections.map((sec, i) => `section ${i + 1}: ${sec.headers.join(', ')}`).join('; ');
  throw new Error(`No single section of this report has ${wanted.map((w) => `"${w}"`).join(' and ')}. Available columns — ${listing}`);
}
