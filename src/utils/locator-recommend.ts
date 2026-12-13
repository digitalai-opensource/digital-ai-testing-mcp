/**
 * Recommended locator per element for get_element_tree — the locator ladder (docs/tools.md "Locators and waits in generated tests",
 * SERVER_INSTRUCTIONS item 7) applied to the actual screen, so the agent copies a selector instead of choosing one:
 *   Android: resource-id → accessibility id (content-desc) → @text XPath
 *   iOS:     accessibility id (name = identifier, else label) → @label XPath
 * A rung is used only when its value is UNIQUE on the screen; a duplicate falls through to the next rung, and when every
 * rung is duplicated the best one is returned with `matches > 1` so the caller can say "narrow it".
 */

import { androidIdLocator } from './app-exploration.js';

export interface LocatorElement {
  /** iOS: the XCUIElementType…; used for a type-qualified locator when a name or label is shared. */
  className?: string | null;
  resourceId?: string | null;
  contentDesc?: string | null;
  text?: string | null;
  name?: string | null;
  label?: string | null;
}

export interface Recommendation {
  strategy: 'id' | 'accessibility id' | 'xpath';
  selector: string;
  /** How many elements on this screen the selector matches (1 = unique). */
  matches: number;
  /** Other forms that find the same element (a UiSelector, a type-qualified iOS locator). */
  alternatives?: Array<{ strategy: string; selector: string; note?: string }>;
}

/**
 * UiSelector (-android uiautomator) is deprecated upstream: the UiAutomator2 driver warns once per session and says these
 * locators will eventually stop working, because the classes behind them are being removed from Android. It still
 * works on this cloud's Appium versions, so it is accepted and kept as a last resort, never the first suggestion.
 */
export const UISELECTOR_DEPRECATED = 'Deprecated upstream (it will eventually stop working): prefer the XPath above in new tests.';

/** XPath string literal, or null when the value holds both quote kinds (no XPath 1.0 literal can express it). */
export function xpathLiteral(v: string): string | null {
  if (!v.includes("'")) return `'${v}'`;
  if (!v.includes('"')) return `"${v}"`;
  return null;
}

function counter(values: Array<string | null | undefined>): Map<string, number> {
  const m = new Map<string, number>();
  for (const v of values) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  return m;
}

export function recommendLocators(elements: LocatorElement[], platform: 'android' | 'ios'): Array<Recommendation | null> {
  if (platform === 'ios') {
    const names = counter(elements.map((e) => e.name));
    const labels = counter(elements.map((e) => e.label));
    return elements.map((e) => {
      const rungs: Recommendation[] = [];
      if (e.name) rungs.push({ strategy: 'accessibility id', selector: e.name, matches: names.get(e.name) ?? 1 });
      const lit = e.label ? xpathLiteral(e.label) : null;
      if (e.label && lit) rungs.push({ strategy: 'xpath', selector: `//*[@label=${lit}]`, matches: labels.get(e.label) ?? 1 });
      const pick = rungs.find((r) => r.matches === 1) ?? rungs[0] ?? null;
      if (!pick || pick.matches === 1 || !e.className) return pick;
      // A name or label several elements share (a Cell and its own StaticText, a NavigationBar titled like the row that
      // opened it): the element's TYPE narrows it.
      const typed = typeQualified(e, elements);
      return typed ? { ...pick, alternatives: typed } : pick;
    });
  }
  const ids = counter(elements.map((e) => e.resourceId));
  const descs = counter(elements.map((e) => e.contentDesc));
  const texts = counter(elements.map((e) => e.text));
  return elements.map((e) => {
    const rungs: Recommendation[] = [];
    if (e.resourceId) {
      // An id the app sets itself (no "<package>:id/", e.g. a Compose testTag) is NOT found by the id strategy on
      // Appium Server; it is matched by attribute (the rule exploration uses, androidIdLocator).
      const l = androidIdLocator(e.resourceId);
      const r: Recommendation = { strategy: l.using === 'id' ? 'id' : 'xpath', selector: l.value, matches: ids.get(e.resourceId) ?? 1 };
      if (l.using !== 'id' && !e.resourceId.includes('"')) {
        r.alternatives = [{ strategy: '-android uiautomator', selector: `new UiSelector().resourceId("${e.resourceId}")`, note: UISELECTOR_DEPRECATED }];
      }
      rungs.push(r);
    }
    if (e.contentDesc) rungs.push({ strategy: 'accessibility id', selector: e.contentDesc, matches: descs.get(e.contentDesc) ?? 1 });
    const lit = e.text ? xpathLiteral(e.text) : null;
    if (e.text && lit) rungs.push({ strategy: 'xpath', selector: `//*[@text=${lit}]`, matches: texts.get(e.text) ?? 1 });
    return rungs.find((r) => r.matches === 1) ?? rungs[0] ?? null;
  });
}

/** iOS type-qualified forms of a shared name / label, when the type makes it unique on this screen. */
function typeQualified(e: LocatorElement, all: LocatorElement[]): Recommendation['alternatives'] | null {
  const type = e.className!;
  for (const attr of ['name', 'label'] as const) {
    const v = e[attr];
    const lit = v ? xpathLiteral(v) : null;
    if (!v || !lit) continue;
    if (all.filter((x) => x.className === type && x[attr] === v).length !== 1) continue;
    const alts: NonNullable<Recommendation['alternatives']> = [];
    if (!v.includes("'")) {
      alts.push({ strategy: '-ios predicate string', selector: `type == '${type}' AND ${attr} == '${v}'`, note: 'Appium Server' });
      alts.push({ strategy: '-ios class chain', selector: `**/${type}[\`${attr} == '${v}'\`]`, note: 'Appium Server' });
    }
    alts.push({ strategy: 'xpath', selector: `//${type}[@${attr}=${lit}]`, note: 'Appium Server and Grid' });
    return alts;
  }
  return null;
}

/** One line per recommendation, for the human-readable element table. */
export function formatRecommendation(r: Recommendation | null): string {
  if (!r) return '(no stable locator — use a parent with one, or ask for an accessibility id in the app)';
  const main = `${r.strategy}: ${r.selector}${r.matches > 1 ? `   ⚠ matches ${r.matches} elements here — narrow it` : ''}`;
  if (!r.alternatives?.length) return main;
  const alts = r.alternatives.map((a) => `${a.strategy}: ${a.selector}${a.note ? ` (${a.note})` : ''}`).join(' | ');
  return `${main}\n      ${r.matches > 1 ? 'unique by type' : 'or'}: ${alts}`;
}
