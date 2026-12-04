/**
 * Test debugging, reproduction: when a test's locator finds nothing on the screen, the real elements that are most likely
 * the one it meant: the same label, an id that shares its words, a similar label. Pure: a parsed screen in, candidates
 * out, each with the locator the map would use for it (locatorFor). The intent (the step's label) weighs most: a control
 * that still says "Get started" is the one a renamed id meant.
 */
import { asWords, locatorFor, type ExplorePlatform, type Locator, type ScreenElement } from './app-exploration.js';

export interface LocatorCandidate { label: string; locator: Locator; why: string; score: number }

const norm = (t: string) => t.toLowerCase().replace(/&amp;/g, '&').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const words = (t: string) => new Set(norm(asWords(t)).split(' ').filter((w) => w.length > 1 && !/^(id|btn|button|view|text|txt|label|org|com|android|ios|widget|layout|item|container)$/.test(w)));

/** What a locator says about its element: the label it names (text, content-desc, label, name) and the words of its id. */
export function locatorClues(l: { using: string; value: string }): { labels: string[]; idWords: Set<string> } {
  const labels: string[] = [];
  const idWords = new Set<string>();
  const v = l.value;
  if (/accessibility[ _]id/i.test(l.using)) labels.push(v);
  for (const m of v.matchAll(/@(?:text|content-desc|label|name|value)\s*=\s*(['"])(.*?)\1/g)) labels.push(m[2]);
  for (const m of v.matchAll(/(?:@text|@label|@name),\s*(['"])(.*?)\1\)/g)) labels.push(m[2]); // contains(@text,'x')
  const ids = /^id$/i.test(l.using) ? [v] : [...v.matchAll(/@(?:resource-id|id|name)\s*=\s*(['"])(.*?)\1/g)].map((m) => m[2]);
  for (const id of ids) for (const w of words(id.replace(/^.*:id\//, ''))) idWords.add(w);
  return { labels: [...new Set(labels.map((x) => x.trim()).filter(Boolean))], idWords };
}

/** Similarity of two labels, 0..1: equal, one inside the other, or shared words. */
function labelSimilarity(a: string, b: string): number {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length >= 3 && y.length >= 3 && (x.includes(y) || y.includes(x))) return 0.7;
  const wa = new Set(x.split(' ')), wb = new Set(y.split(' '));
  const both = [...wa].filter((w) => wb.has(w)).length;
  return both ? (0.6 * both) / Math.max(wa.size, wb.size) : 0;
}

/**
 * The real elements a locator that finds nothing most likely meant, best first (at most `max`). `stepLabel` is what the
 * step says it taps or reads ("Get started"): the strongest clue when the id was renamed.
 */
export function nearestElements(els: ScreenElement[], platform: ExplorePlatform, wanted: { using: string; value: string }, stepLabel?: string, max = 3): LocatorCandidate[] {
  const clues = locatorClues(wanted);
  const wantLabels = [...new Set([...(stepLabel ? [stepLabel] : []), ...clues.labels])];
  const out: LocatorCandidate[] = [];
  for (const e of els) {
    const label = (e.text ?? e.description ?? e.innerText ?? '').trim();
    if (!label && !e.id) continue;
    if (!(e.clickable || e.id || label)) continue;
    let score = 0;
    const why: string[] = [];
    for (const w of wantLabels) {
      const sim = Math.max(labelSimilarity(w, label), labelSimilarity(w, e.description ?? ''), labelSimilarity(w, e.innerText ?? ''));
      if (sim >= 1) { score = Math.max(score, 3); why.push(`same label "${w}"`); break; }
      if (sim >= 0.6) { score = Math.max(score, 1.5 + sim); why.push(`similar label ("${label || e.description}" for "${w}")`); }
    }
    if (clues.idWords.size && e.id) {
      const mine = words(e.id.replace(/^.*:id\//, ''));
      const shared = [...clues.idWords].filter((w) => mine.has(w));
      if (shared.length) {
        const r = shared.length / Math.max(clues.idWords.size, mine.size);
        score += 1 + r;
        why.push(`its id shares "${shared.join(' ')}"`);
      }
    }
    if (!score) continue;
    if (e.clickable) score += 0.2; // a control, not a caption beside it
    const locator = locatorFor(e, platform, els);
    if (!locator) continue;
    out.push({ label: label || e.description || e.id || e.type, locator, why: why.join('; '), score: Math.round(score * 100) / 100 });
  }
  // One entry per locator, best first.
  const seen = new Set<string>();
  return out.sort((a, b) => b.score - a.score).filter((c) => !seen.has(c.locator.value) && !!seen.add(c.locator.value)).slice(0, max);
}
