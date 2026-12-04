/**
 * What a test was MEANT to do, read from its own source.
 * Generated tests carry a documentation block (Use case / Starts / Expected outcome / Exploration flow, from
 * flowIntent in flow-codegen.ts) and a comment per step ("Tap \"Bill Pay\" -> expect: the Bill Pay screen"). Hand-written
 * tests may carry the same lines. Pure: in the files, out the lines; nothing else of the script leaves.
 */
import { sameLocator } from './report-steps.js';

export interface ScriptFile { fileName: string; content: string }

export interface ScriptIntent {
  fileName: string;
  useCase?: string;
  expectedOutcome?: string;
  flowId?: string;
  /** The comment of the step that uses the failing locator ("Tap \"X\" -> expect: Y"), when found. */
  stepNote?: string;
  /** The line the failing locator appears on (1-based). */
  stepLine?: number;
}

const clean = (s: string) => s.replace(/^[\s*#/"]+|["\s*/]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
const field = (text: string, name: string) => {
  const m = new RegExp(`(?:^|\\n)[\\s*#/"]*(?:\\.\\.\\.\\s+)?${name}:\\s*([^\\n]+)`, 'i').exec(text);
  return m ? clean(m[1]) : undefined;
};

/** Locator values as they are written in code: quoted strings. */
const quoted = (line: string): string[] => [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)].map((m) => (m[1] ?? m[2]).replace(/\\(["'\\])/g, '$1'));

/**
 * The intent of the test that failed: the file whose doc block names the flow (when known), else the one that uses the
 * failing locator, else the first with a doc block. The step note is the nearest "->" comment at or above the line that
 * uses the locator (generated tests put it on the line before the call).
 */
export function scriptIntent(files: ScriptFile[], opts: { flowId?: string; locator?: string; testName?: string } = {}): ScriptIntent | undefined {
  const scored = files.map((f) => {
    const lines = f.content.split(/\r?\n/);
    const locLine = opts.locator ? lines.findIndex((l) => quoted(l).some((q) => sameLocator(q, opts.locator))) : -1;
    const flowBlock = opts.flowId ? f.content.search(new RegExp(`Exploration flow:\\s*${opts.flowId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)) : -1;
    return { f, lines, locLine, flowBlock, score: (flowBlock >= 0 ? 4 : 0) + (locLine >= 0 ? 2 : 0) + (/Use case:/i.test(f.content) ? 1 : 0) };
  }).filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best) return undefined;
  // The doc block of the test that holds the locator (or names the flow): the nearest "Use case:" at or before it.
  const anchor = best.flowBlock >= 0 ? best.f.content.slice(0, best.flowBlock).split(/\r?\n/).length - 1 : best.locLine;
  let blockText = best.f.content;
  if (anchor >= 0) {
    const start = [...best.lines.slice(0, anchor + 1).keys()].reverse().find((k) => /Use case:/i.test(best.lines[k]));
    if (start != null) blockText = best.lines.slice(start, Math.min(best.lines.length, start + 12)).join('\n');
  }
  let stepNote: string | undefined;
  if (best.locLine >= 0) {
    for (let k = best.locLine; k >= Math.max(0, best.locLine - 3); k--) {
      const c = /(?:\/\/|#)\s*(.*->\s*expect:.*)$/.exec(best.lines[k]);
      if (c) { stepNote = clean(c[1]); break; }
    }
  }
  const useCase = field(blockText, 'Use case');
  const expectedOutcome = field(blockText, 'Expected outcome');
  const flowId = field(blockText, 'Exploration flow')?.replace(/[.\s].*$/, '');
  if (!useCase && !expectedOutcome && !stepNote) return undefined;
  return {
    fileName: best.f.fileName,
    ...(useCase ? { useCase } : {}), ...(expectedOutcome ? { expectedOutcome } : {}), ...(flowId ? { flowId } : {}),
    ...(stepNote ? { stepNote } : {}), ...(best.locLine >= 0 ? { stepLine: best.locLine + 1 } : {}),
  };
}
