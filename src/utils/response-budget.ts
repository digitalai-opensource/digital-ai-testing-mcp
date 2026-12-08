/**
 * A size limit for answers that list rows (groups, transactions). A client keeps only so much of one answer in context:
 * a 930k-character answer is cut or spilled to a file by the client, and its tokens are spent either way. Above the
 * limit the answer keeps as many rows as fit, says how many were left out and how to get them (narrow the question,
 * or `outputPath` for a file with every row).
 */
import { writeDownloadFile } from './write-download.js';
import { validateOutputPath } from './path-guard.js';

/** Characters one answer may hold before rows are left out. MCP_RESPONSE_BUDGET_CHARS changes it (10,000 at least). */
export const DEFAULT_RESPONSE_BUDGET = 100_000;
/** Room kept for the note a cut answer adds after its rows were fitted. */
const NOTE_ROOM = 800;

export function responseBudget(): number {
  const n = Number(process.env.MCP_RESPONSE_BUDGET_CHARS);
  return Number.isFinite(n) && n >= 10_000 ? Math.floor(n) : DEFAULT_RESPONSE_BUDGET;
}

/**
 * The longest prefix of `rows` whose answer (`render`) fits in `budget` characters, found by halving. The first row is
 * always kept, even when it alone is larger: an answer with no row says nothing.
 */
export function fitRows<T>(rows: T[], render: (rows: T[]) => string, budget = responseBudget() - NOTE_ROOM): { rows: T[]; cut: boolean } {
  // One row is the floor: it is returned whole whatever its size, so nothing was cut.
  if (rows.length <= 1 || render(rows).length <= budget) return { rows, cut: false };
  let lo = 1, hi = rows.length - 1; // lo always fits (or is the floor); hi + 1 does not
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (render(rows.slice(0, mid)).length <= budget) lo = mid; else hi = mid - 1;
  }
  return { rows: rows.slice(0, lo), cut: true };
}

/** The sentence an answer cut by the budget carries. `narrow` names the tool's own ways to ask for less. */
export function budgetNote(shown: number, total: number, what: string, narrow: string): string {
  const n = (x: number) => x.toLocaleString('en-US');
  return `The answer was cut to fit ${n(responseBudget())} characters: ${n(shown)} of ${n(total)} ${what} are shown. ` +
    `To get the rest, ${narrow}, or pass outputPath to write every one of them to a file (.csv or .json).`;
}

/** One CSV cell: quoted when it holds a comma, quote or line break; objects as JSON. */
function cell(v: unknown): string {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows as CSV, with a header made of every key any row has (in first-seen order). */
export function rowsToCsv(rows: Array<Record<string, unknown>>): string {
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  return [cols.map(cell).join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}

/**
 * Write every row to `outputPath`: CSV when the name ends in .csv, else JSON (`meta` plus the rows). Returns an error
 * text for a path the guard refuses, else undefined.
 */
export async function writeRowsFile(outputPath: string, rows: Array<Record<string, unknown>>, meta: Record<string, unknown> = {}): Promise<string | undefined> {
  const err = validateOutputPath(outputPath);
  if (err) return err;
  const body = /\.csv$/i.test(outputPath) ? rowsToCsv(rows) : JSON.stringify({ ...meta, rows }, null, 1);
  await writeDownloadFile(outputPath, body);
  return undefined;
}
