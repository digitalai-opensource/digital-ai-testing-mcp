/**
 * Language coverage report: whether the tests of one project (or one app, through `where`) run in every language the
 * way they run in the baseline language, for function tests, accessibility scans and performance transactions.
 *
 * Where a run's language comes from:
 * - a mobile session that sets appium:language / appium:locale gets report columns `language` / `locale`;
 * - a desktop browser session that sets digitalai:language / digitalai:locale gets `digitalai:language` / `digitalai:locale`;
 * - a run that set neither has no language. Its device's configured default (`defaultDeviceLanguage` on the device
 *   record) is shown SEPARATELY: it is today's setting, not proof of the language the run used, and parity is never
 *   computed from it.
 *
 * The layer follows the platform: on Android appium:language changes the whole device (the OS), on iOS only the app
 * under test for that session; a browser's language is the page's.
 */
import type { Section } from './report-render.js';
import { passRate, type StatusCounts } from './test-status.js';
import { addCounts, emptyCounts, longDate, testFamily, type BreakdownRow, type PoolDevice, type RecipeResult } from './report-recipes.js';

/**
 * The report columns a run's language is recorded in, the most specific first: the app's own language (a test that
 * sets the app's language and records it as digitalai:appLanguage, stored without the prefix), the mobile session's
 * language, then a desktop browser session's.
 */
export const LANGUAGE_KEYS = ['appLanguage', 'language', 'digitalai:language'] as const;
export type LanguageKey = (typeof LANGUAGE_KEYS)[number];

/** The language a grouped row recorded (values start with LANGUAGE_KEYS, in that order), or null. */
export function recordedLanguage(values: Array<string | null>): { key: LanguageKey; value: string } | null {
  for (let k = 0; k < LANGUAGE_KEYS.length; k++) {
    const v = values[k];
    if (v && languageCode(v)) return { key: LANGUAGE_KEYS[k], value: v };
  }
  return null;
}
/** Over this many runs with a recorded language, performance transactions are not joined run by run (one row per run). */
export const LANGUAGE_JOIN_MAX_RUNS = 20_000;
/** A language is at parity when each kind of testing reaches this share of the baseline's tests. */
export const PARITY_PERCENT = 80;
/** At most this many stored language values are read test by test (one grouped call each). */
export const MAX_LANGUAGE_VALUES = 20;

const n = (x: number) => x.toLocaleString('en-US');
const plural = (x: number, w: string) => `${n(x)} ${w}${x === 1 ? '' : 's'}`;
const pct1 = (x: number | null) => (x == null ? 'n/a' : `${x.toFixed(1)}%`);
const share = (v: number, of: number) => (of ? Math.round((v / of) * 1000) / 10 : 0);
/** A share as text: a few runs of very many is "under 0.1%", never "0.0%". */
const pctOf = (v: number, of: number) => (v > 0 && share(v, of) < 0.1 ? 'under 0.1%' : pct1(share(v, of)));
/** Below this many baseline tests a parity verdict rests on very little. */
const FEW_BASELINE_TESTS = 5;

/** "fr", "fr_FR", "fr-fr", "FR" → "fr". */
export function languageCode(v: string): string {
  return v.trim().split(/[-_\s.@]/)[0].toLowerCase();
}

let displayNames: Intl.DisplayNames | null | undefined;
/** "fr" → "French (fr)"; a code the runtime cannot name is shown as it is. */
export function languageLabel(code: string): string {
  if (displayNames === undefined) {
    try { displayNames = new Intl.DisplayNames(['en'], { type: 'language' }); } catch { displayNames = null; }
  }
  let name: string | undefined;
  try { name = displayNames?.of(code); } catch { name = undefined; }
  return name && name.toLowerCase() !== code.toLowerCase() ? `${name} (${code})` : code;
}

/** Which layer the recorded language was set at. */
export function languageLayer(key: string, os: string | null): string {
  if (key === 'digitalai:language') return 'Browser';
  if (key === 'appLanguage') return 'App';
  if (/^android$/i.test(os ?? '')) return 'Device (OS)';
  if (/^ios$/i.test(os ?? '')) return 'App';
  return 'Not known';
}

export interface LanguageRuns {
  /** The report column the value was read from. */
  key: string;
  /** The value as stored. */
  value: string;
  /** The platform's counts for that value by [name, accessibility_report] or [name, accessibility_report, test_id]. */
  rows: BreakdownRow[];
}

export interface LanguageCoverageInput {
  /** Counts by [...LANGUAGE_KEYS, device.os, accessibility_report]. */
  byLanguage: BreakdownRow[];
  /** Counts by [...LANGUAGE_KEYS, device.serialNumber]. */
  bySerial: BreakdownRow[];
  /** One entry per stored language value (at most MAX_LANGUAGE_VALUES). */
  runs: LanguageRuns[];
  /** Stored values that were not read test by test (over MAX_LANGUAGE_VALUES). */
  valuesNotRead?: number;
  devices: PoolDevice[];
  /** Performance transactions of the range; joined to runs through their run id. */
  transactions: Array<{ name: string; testId?: number | null }>;
  /** Set when the runs were too many to read one by one: the transactions are not joined and the report says why. */
  perfNotJoined?: { recordedRuns: number; limit: number };
  /** Language code of the baseline (default en). */
  baseline?: string;
  from: number | null;
  to: number;
  days: number | null;
  projectName?: string;
}

interface Lang {
  code: string;
  spellings: Set<string>;
  counts: StatusCounts;
  layers: Map<string, StatusCounts>;
  scanRuns: number;
  tests: Set<string>;
  scanned: Set<string>;
  runIds: Set<number>;
  perf: Set<string>;
  perfCount: number;
  /** Whether a stored value of this language was read test by test (at most MAX_LANGUAGE_VALUES are). */
  read: boolean;
}

type Standing = 'Baseline' | 'At parity' | 'Partial' | 'Gap' | 'Not known';
const KINDS = ['Function tests', 'Accessibility scans', 'Performance transactions'] as const;

export function buildLanguageCoverage(i: LanguageCoverageInput): RecipeResult {
  const window = i.days == null ? 'all dates' : `last ${plural(i.days, 'day')}`;
  /** "in the last 30 days" / "on record". */
  const during = i.days == null ? 'on record' : `in the ${window}`;
  const scope = i.projectName ? `project ${i.projectName}` : 'the access key\'s own project';
  const langs = new Map<string, Lang>();
  const lang = (code: string): Lang => {
    let l = langs.get(code);
    if (!l) { l = { code, spellings: new Set(), counts: emptyCounts(), layers: new Map(), scanRuns: 0, tests: new Set(), scanned: new Set(), runIds: new Set(), perf: new Set(), perfCount: 0, read: false }; langs.set(code, l); }
    return l;
  };

  // Runs, layers and scans per language; runs with no recorded language are counted apart.
  let all = emptyCounts(), unrecorded = emptyCounts(), unrecordedScans = 0;
  for (const r of i.byLanguage) {
    all = addCounts(all, r.counts);
    const nk = LANGUAGE_KEYS.length;
    const scan = String(r.values[nk + 1] ?? '').toLowerCase() === 'true';
    const rec = recordedLanguage(r.values);
    if (!rec) { unrecorded = addCounts(unrecorded, r.counts); if (scan) unrecordedScans += r.counts.total; continue; }
    const l = lang(languageCode(rec.value));
    l.spellings.add(rec.value);
    l.counts = addCounts(l.counts, r.counts);
    const layer = languageLayer(rec.key, r.values[nk]);
    l.layers.set(layer, addCounts(l.layers.get(layer) ?? emptyCounts(), r.counts));
    if (scan) l.scanRuns += r.counts.total;
  }
  // Tests, scanned tests and run ids per language.
  for (const v of i.runs) {
    const code = languageCode(v.value);
    if (!code) continue;
    const l = lang(code);
    l.spellings.add(v.value);
    l.read = true;
    for (const r of v.rows) {
      if (!r.counts.total) continue;
      const name = r.values[0] == null ? '(no name)' : testFamily(r.values[0]);
      l.tests.add(name);
      if (String(r.values[1] ?? '').toLowerCase() === 'true') l.scanned.add(name);
      const id = Number(r.values[2]);
      if (Number.isFinite(id) && id > 0) l.runIds.add(id);
    }
  }
  // Performance transactions, through the run they belong to.
  const langOfRun = new Map<number, Lang>();
  for (const l of langs.values()) for (const id of l.runIds) langOfRun.set(id, l);
  let perfUnrecorded = 0;
  for (const t of i.perfNotJoined ? [] : i.transactions) {
    const l = t.testId != null ? langOfRun.get(Number(t.testId)) : undefined;
    if (!l) { perfUnrecorded++; continue; }
    l.perf.add(t.name || '(no name)');
    l.perfCount++;
  }

  const list = [...langs.values()].filter((l) => l.counts.total > 0 || l.tests.size > 0).sort((a, b) => b.counts.total - a.counts.total || a.code.localeCompare(b.code));
  const wanted = (i.baseline ? languageCode(i.baseline) : '') || 'en';
  const byTests = [...list].sort((a, b) => b.tests.size - a.tests.size || b.counts.total - a.counts.total);
  const base = list.find((l) => l.code === wanted) ?? (list.length > 1 ? byTests[0] : undefined);
  const baseFallback = !!base && base.code !== wanted;
  const others = list.filter((l) => l !== base);

  const covered = (mine: Set<string>, theirs: Set<string>) => [...theirs].filter((x) => mine.has(x)).length;
  const cell = (l: Lang, k: (typeof KINDS)[number]): number | null => {
    // A language none of whose stored values was read test by test (over MAX_LANGUAGE_VALUES) has no tests to compare:
    // not known, never a gap.
    if (!base || !l.read) return null;
    const [mine, theirs] = k === 'Function tests' ? [l.tests, base.tests] : k === 'Accessibility scans' ? [l.scanned, base.scanned] : [l.perf, base.perf];
    return theirs.size ? share(covered(mine, theirs), theirs.size) : null;
  };
  const standing = (l: Lang): Standing => {
    if (l === base) return 'Baseline';
    const cells = KINDS.map((k) => cell(l, k)).filter((x): x is number => x != null);
    if (!cells.length) return 'Not known';
    if (cells.some((c) => c === 0)) return 'Gap';
    return cells.every((c) => c >= PARITY_PERCENT) ? 'At parity' : 'Partial';
  };
  // Test names that carry the language ("Login fr") never match the baseline's: say so instead of calling it a gap.
  const namesDiffer = others.filter((l) => l.tests.size > 0 && base && base.tests.size > 0 && covered(l.tests, base.tests) === 0);

  // Runs with no recorded language: the device's configured default, from today's device list.
  const deviceOf = new Map(i.devices.map((d) => [d.serial.toLowerCase(), d]));
  const defaults = new Map<string, { counts: StatusCounts; devices: Set<string>; platforms: Set<string> }>();
  let noDevice = 0, notInPool = 0, noDefault = 0;
  for (const r of i.bySerial) {
    if (recordedLanguage(r.values)) continue;
    const serial = r.values[LANGUAGE_KEYS.length];
    if (!serial) { noDevice += r.counts.total; continue; }
    const d = deviceOf.get(serial.toLowerCase());
    if (!d) { notInPool += r.counts.total; continue; }
    const code = d.language ? languageCode(d.language) : '';
    if (!code) { noDefault += r.counts.total; continue; }
    const g = defaults.get(code) ?? { counts: emptyCounts(), devices: new Set<string>(), platforms: new Set<string>() };
    g.counts = addCounts(g.counts, r.counts);
    g.devices.add(serial.toLowerCase());
    if (d.os) g.platforms.add(/^ios$/i.test(d.os) ? 'iOS' : /^android$/i.test(d.os) ? 'Android' : d.os);
    defaults.set(code, g);
  }
  const defaultList = [...defaults].sort((a, b) => b[1].counts.total - a[1].counts.total);
  const byDefault = defaultList.reduce((s, [, g]) => s + g.counts.total, 0);
  const notKnown = noDevice + notInPool + noDefault;
  const poolWithout = i.devices.filter((d) => !d.language).length;

  const recordedRuns = all.total - unrecorded.total;
  const atParity = others.filter((l) => standing(l) === 'At parity');
  const gaps = others.filter((l) => standing(l) === 'Gap');

  const highlights = [
    recordedRuns
      ? `${plural(recordedRuns, 'run')} of ${n(all.total)} (${pctOf(recordedRuns, all.total)}) recorded a language ${during}: ${list.slice(0, 6).map((l) => `${languageLabel(l.code)} ${n(l.counts.total)}`).join(', ')}${list.length > 6 ? ', …' : ''}.`
      : `No run of ${scope} recorded a language ${during} (${plural(all.total, 'run')}), so parity cannot be measured.`,
    ...(base && others.length ? [`${atParity.length} of ${plural(others.length, 'language')} at parity with ${languageLabel(base.code)} (${PARITY_PERCENT}% of its tests in each kind of testing)${gaps.length ? `; a gap in ${gaps.map((l) => languageLabel(l.code)).join(', ')}` : ''}.`] : []),
    ...(base && others.length && base.tests.size < FEW_BASELINE_TESTS ? [`The baseline ran only ${plural(base.tests.size, 'test')}, so parity rests on very little: record the language in more ${languageLabel(base.code)} runs.`] : []),
    ...(baseFallback ? [`No run recorded ${languageLabel(wanted)}, so ${languageLabel(base!.code)} (the language with the most tests) is the baseline.`] : []),
    ...(unrecorded.total ? [`${plural(unrecorded.total, 'run')} recorded no language; by their device's configured default: ${defaultList.length ? defaultList.slice(0, 4).map(([c, g]) => `${languageLabel(c)} ${n(g.counts.total)}`).join(', ') : 'none known'}${notKnown ? `, not known ${n(notKnown)}` : ''}.`] : []),
  ];

  const sections: Section[] = [
    { title: 'At a Glance', blocks: [{ type: 'kpis', items: [
      { value: n(all.total), label: `Runs, ${window}` },
      { value: n(recordedRuns), label: 'With a recorded language', accent: recordedRuns ? 'teal' : 'fail' },
      { value: n(list.length), label: 'Languages recorded' },
      { value: base && others.length ? `${atParity.length} of ${others.length}` : 'n/a', label: base ? `At parity with ${languageLabel(base.code)}` : 'At parity' },
      { value: n(byDefault), label: 'Labelled by device default only' }] }] },
  ];

  if (!recordedRuns) {
    sections.push({ title: 'No Recorded Language', blocks: [{ type: 'callout', tone: 'warning', title: 'Parity cannot be measured yet',
      text: `None of the ${plural(all.total, 'run')} recorded the language it ran in. A run records it when the session sets it: appium:language and appium:locale on a mobile session ` +
        '(the language column), digitalai:language on a desktop browser session (the digitalai:language column), digitalai:appLanguage when a test sets the language of the app alone ' +
        '(the appLanguage column). Tests generated with get_test_boilerplate deviceLanguage or appLanguage set it. ' +
        'Until then the device defaults below are the only indication, and they show the device\'s setting today, not the language of each run.' }] });
  } else {
    if (base && others.length) {
      const heat = others.slice(0, 30);
      sections.push({ title: 'Parity with the Baseline', blocks: [
        { type: 'heatmap', rows: heat.map((l) => languageLabel(l.code)), columns: [...KINDS], values: heat.map((l) => KINDS.map((k) => cell(l, k))), unit: '%', decimals: 0 }],
      whatItMeans: `Each cell is the share of the tests run in ${languageLabel(base.code)} that also ran in that language: function tests by test name, accessibility by the tests that ran a scan, performance by transaction name. ` +
        `A language is at parity when every cell with a baseline reaches ${PARITY_PERCENT}%; an empty cell means the baseline has none of that kind. ` +
        (gaps.length ? `${gaps.map((l) => languageLabel(l.code)).join(', ')} ${gaps.length === 1 ? 'has' : 'have'} a kind of testing that never ran at all: start there.` : atParity.length === others.length ? 'Every language is at parity.' : 'No language has a kind of testing missing entirely.') +
        (base.tests.size < FEW_BASELINE_TESTS ? ` The baseline itself ran only ${plural(base.tests.size, 'test')} with its language recorded, so these shares rest on very little.` : '') +
        (namesDiffer.length ? ` No test name of ${namesDiffer.map((l) => languageLabel(l.code)).join(', ')} matches the baseline's: if test names carry the language, parity by name cannot be judged.` : '') });
    }
    sections.push({ title: 'Languages', blocks: [{ type: 'table', maxRows: 60, columns: [
      { key: 'language', label: 'Language' }, { key: 'spellings', label: 'Stored as', format: 'mono' }, { key: 'layers', label: 'Set at' },
      { key: 'runs', label: 'Runs', format: 'number' }, { key: 'rate', label: 'Pass rate' }, { key: 'tests', label: 'Tests', format: 'number' },
      { key: 'scanned', label: 'Tests with a scan', format: 'number' }, { key: 'perf', label: 'Performance transactions', format: 'number' }, { key: 'standing', label: 'Standing', format: 'status' }],
    rows: (base ? [base, ...others] : list).slice(0, 60).map((l) => ({ language: languageLabel(l.code), spellings: [...l.spellings].sort().join(', '),
      layers: [...l.layers.keys()].join(', '), runs: l.counts.total, rate: pct1(passRate(l.counts)), tests: l.tests.size, scanned: l.scanned.size, perf: l.perfCount, standing: base ? standing(l) : 'Not known' })) }],
    whatItMeans: (() => {
      const multi = list.filter((l) => l.spellings.size > 1);
      const rated = list.filter((l) => passRate(l.counts) != null);
      const low = base && passRate(base.counts) != null ? rated.filter((l) => l !== base && (passRate(l.counts) ?? 100) < (passRate(base.counts) ?? 0) - 10) : [];
      return (multi.length ? `${multi.map((l) => languageLabel(l.code)).join(', ')} ${multi.length === 1 ? 'is' : 'are'} stored in more than one spelling (${multi.map((l) => [...l.spellings].join(' / ')).join('; ')}); they are counted as one language. ` : '') +
        (low.length ? `${low.map((l) => `${languageLabel(l.code)} passes ${pct1(passRate(l.counts))}`).join(', ')}, more than 10 points under ${languageLabel(base!.code)} (${pct1(passRate(base!.counts))}): look for untranslated or clipped text, or locale formats.` : 'No language passes more than 10 points under the baseline.') +
        (i.valuesNotRead ? ` ${plural(i.valuesNotRead, 'stored value')} with the fewest runs ${i.valuesNotRead === 1 ? 'was' : 'were'} not read test by test (at most ${MAX_LANGUAGE_VALUES}).` : '');
    })() });
    const layerNames = ['Device (OS)', 'App', 'Browser', 'Not known'].filter((k) => list.some((l) => l.layers.has(k)));
    sections.push({ title: 'OS and App Layer', blocks: [{ type: 'table', maxRows: 60, columns: [{ key: 'language', label: 'Language' },
      ...layerNames.map((k) => ({ key: k, label: k, format: 'number' as const }))],
    rows: list.slice(0, 60).map((l) => ({ language: languageLabel(l.code), ...Object.fromEntries(layerNames.map((k) => [k, l.layers.get(k)?.total ?? 0])) })) }],
    whatItMeans: 'The layer follows the platform: on Android the session\'s language changes the whole device, so the OS and every app run in it (and the device keeps it for the next session ' +
      'until a test sets it back); on iOS it changes only the app under test, for that session; a browser\'s language is the page\'s. ' +
      'A run that recorded an app language (on Android 13 or later the language of one app, the device keeps its own) counts at the App layer on either platform. ' +
      (layerNames.length === 1 ? `Every recorded run is at one layer (${layerNames[0]}), so the other layer is untested.` : 'Compare a language across the columns: testing at one layer only leaves the other untested.') });
  }

  if (unrecorded.total) {
    sections.push({ title: 'Runs With No Recorded Language', blocks: [
      { type: 'share', label: 'By the device\'s configured default', parts: [
        ...defaultList.slice(0, 6).map(([c, g]) => ({ label: `${languageLabel(c)} (device default)`, value: g.counts.total, tone: 'info' as const })),
        ...(defaultList.length > 6 ? [{ label: 'Other device defaults', value: defaultList.slice(6).reduce((s, [, g]) => s + g.counts.total, 0), tone: 'info' as const }] : []),
        ...(notKnown ? [{ label: 'Not known', value: notKnown, tone: 'skip' as const }] : [])].filter((p) => p.value > 0) },
      ...(defaultList.length ? [{ type: 'table' as const, maxRows: 40, columns: [{ key: 'language', label: 'Device default' }, { key: 'platforms', label: 'Platform' },
        { key: 'devices', label: 'Devices', format: 'number' as const }, { key: 'runs', label: 'Runs', format: 'number' as const }, { key: 'rate', label: 'Pass rate' }],
      rows: defaultList.slice(0, 40).map(([c, g]) => ({ language: languageLabel(c), platforms: [...g.platforms].sort().join(', '), devices: g.devices.size, runs: g.counts.total, rate: pct1(passRate(g.counts)) })) }] : []),
      { type: 'callout', tone: 'note', title: 'Shown apart from the recorded languages', text: 'A device default is the language the device is set to today, read from the device list; it is not a record of the language a run used, ' +
        'and an Android test that changes the language leaves the device changed for the next session. These runs are therefore not counted toward parity.' }],
    whatItMeans: `${plural(unrecorded.total, 'run')} (${pctOf(unrecorded.total, all.total)}) recorded no language. ` +
      (byDefault ? `${n(byDefault)} ran on a device whose default is known${defaultList.length === 1 ? `, all ${languageLabel(defaultList[0][0])}` : ''}. ` : '') +
      (notKnown ? `For ${n(notKnown)} it is not known: ${[noDevice && `${n(noDevice)} had no device (web or no session)`, notInPool && `${n(notInPool)} ran on devices not in today's list (emulators, simulators or removed devices)`,
        noDefault && `${n(noDefault)} ran on devices with no default language set (${plural(poolWithout, 'device')} in today's list have none)`].filter(Boolean).join(', ')}.` : '') +
      (unrecordedScans ? ` ${plural(unrecordedScans, 'run')} with an accessibility scan recorded no language.` : '') +
      (perfUnrecorded ? ` ${plural(perfUnrecorded, 'performance transaction')} belong to runs with no recorded language.` : '') });
  }

  return {
    highlights,
    spec: {
      title: 'Language Coverage',
      subtitle: base ? `Testing in each language against ${languageLabel(base.code)}, ${window}` : `Languages the tests ran in, ${window}`,
      meta: [...(i.projectName ? [{ label: 'Project', value: i.projectName }] : []),
        { label: 'Range', value: i.from == null ? 'All dates' : `${longDate(i.from)} to ${longDate(i.to)}` },
        ...(base ? [{ label: 'Baseline', value: languageLabel(base.code) }] : [])],
      headline: base && others.length ? { value: `${atParity.length} of ${others.length}`, label: `Languages at parity (${PARITY_PERCENT}%)` }
        : { value: pctOf(recordedRuns, all.total), label: 'Of runs recorded a language' },
      sections,
      source: `Source: Digital.ai Testing reporter, the platform's own counts for ${scope}${i.from == null ? ', all dates' : `, ${longDate(i.from)} to ${longDate(i.to)}`} (nothing is sampled), ` +
        'by the language columns sessions record (appLanguage for an app set to a language, language for mobile sessions, digitalai:language for desktop browser sessions; one per run, in that order), merged by language code; tests by name with run ids and dates removed; ' +
        `accessibility by the accessibility_report column; ` +
        (i.perfNotJoined ? `performance transactions NOT counted: ${n(i.perfNotJoined.recordedRuns)} runs recorded a language, over the ${n(i.perfNotJoined.limit)} that can be joined to their transactions run by run; use a shorter range to count them. `
          : 'performance transactions joined to their run. ') +
        `Parity: every kind of testing the baseline has reaches ${PARITY_PERCENT}% of its tests. ` +
        'Device defaults come from the device list of the report date and are shown apart.',
    },
  };
}
