/**
 * Smaller answers after an action in an inspection session. Element trees were two thirds of the response text of an
 * interactive session, most of them read straight after a tap only to see what changed. Two cheaper forms:
 * - get_element_tree changedOnly: the table rows added and removed since the session's previous tree;
 * - tap_element screenSummary: the screen reached, as a title and its controls with a locator each.
 * Pure: no session, no network.
 */
import { parseScreen, screenTitle, locatorFor, type ExplorePlatform, type ScreenElement } from './app-exploration.js';

export interface RowDiff { added: string[]; removed: string[]; unchanged: number }

/** Rows added and removed, as multisets (a list can show the same row twice). */
export function diffRows(prev: string[], next: string[]): RowDiff {
  const left = new Map<string, number>();
  for (const r of prev) left.set(r, (left.get(r) ?? 0) + 1);
  const added: string[] = [];
  let unchanged = 0;
  for (const r of next) {
    const n = left.get(r) ?? 0;
    if (n > 0) { left.set(r, n - 1); unchanged++; } else added.push(r);
  }
  const removed: string[] = [];
  for (const r of prev) {
    const n = left.get(r) ?? 0;
    if (n > 0) { left.set(r, n - 1); removed.push(r); }
  }
  return { added, removed, unchanged };
}

/**
 * Whether the diff is worth showing instead of the whole table: not when the screen changed throughout (the added and
 * removed rows together would be longer than the new table itself).
 */
export function diffIsSmaller(d: RowDiff, nextRows: number): boolean {
  return d.added.length + d.removed.length < nextRows;
}

const CONTROL = /Button|EditText|TextField|SecureTextField|Switch|CheckBox|Toggle|Spinner|Cell|Link|Tab|SegmentedControl|Slider|Picker|SearchField|ImageView|Image/;

function what(e: ScreenElement): string {
  const label = e.password ? '' : (e.text ?? e.description ?? e.innerText ?? '');
  const type = e.type.replace(/^XCUIElementType/, '').replace(/^.*\./, '');
  return `${type}${label ? ` "${label.slice(0, 40)}"` : ''}${e.password ? ' (password)' : ''}`;
}

export interface ScreenSummary { title: string; controls: string[]; controlsMore: number; texts: number }

/** The screen as a title and its controls (each with a locator), for the answer of an action. */
export function summarizeScreen(xml: string, platform: ExplorePlatform, max = 25): ScreenSummary {
  // A password field is never located by its text: the locator would carry what the field holds. Its text is dropped
  // from every element of the screen (locatorFor narrows a shared or generated id by the element's text, and finds the
  // element among `all` by identity, so the copies are what both see).
  const all = parseScreen(xml, platform).map((e) => (e.password ? { ...e, text: null } : e));
  const title = screenTitle(all);
  const controls = all.filter((e) => e.enabled && (e.clickable || CONTROL.test(e.type)) &&
    (e.id || e.text || e.description || e.innerText));
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const e of controls) {
    const loc = locatorFor(e, platform, all);
    if (!loc) continue;
    const line = `${what(e)} → ${loc.using}: ${loc.value}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  const texts = all.filter((e) => !e.clickable && e.text).length;
  return { title, controls: lines.slice(0, max), controlsMore: Math.max(0, lines.length - max), texts };
}

export function formatScreenSummary(s: ScreenSummary, change?: RowDiff): string {
  const out = [`Screen now: ${s.title}${change ? ` (${change.added.length || change.removed.length
    ? `${change.added.length} row${change.added.length === 1 ? '' : 's'} added, ${change.removed.length} removed since the previous read`
    : 'no change since the previous read: the tap may not have worked, or the screen is still loading'})` : ''}`];
  if (s.controls.length) {
    out.push(`Controls (${s.controls.length + s.controlsMore}):`, ...s.controls.map((c) => `  ${c}`));
    if (s.controlsMore) out.push(`  … ${s.controlsMore} more: get_element_tree for all of them.`);
  } else out.push('No control with a locator on this screen: get_element_tree or take_inspection_screenshot.');
  if (s.texts) out.push(`${s.texts} text element${s.texts === 1 ? '' : 's'} not listed (get_element_tree shows them).`);
  return out.join('\n');
}
