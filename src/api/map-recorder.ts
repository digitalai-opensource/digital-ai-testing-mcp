/**
 * The app map recorder (3.0): what turns screens read from a phone into a map (manifest). The automatic exploration uses
 * it today; guided inspection sessions use the same recorder, so both modes write one kind of map and
 * each can use what the other wrote. No device calls here: the caller reads the screen and hands it over.
 */
import type { ExplorePlatform, Locator, ScreenElement, TapClass } from '../utils/app-exploration.js';
import {
  candidateTaps, containerOf, dataChange, distinctTitle, hasWords, locatorFor, loginParts, pageHost, rowTemplate,
  baseLabel, choiceRows, screenTitle, scrollArea, similarScreen, siteOf, titleIsLive, typeOnlyLabel, cardLike, maskEmails,
} from '../utils/app-exploration.js';
import type { Manifest, ManifestScreen, ManifestStep } from './app-crawl.js';

/** A screen as read from the phone: its elements, the activity / app in front, and its structural signature. */
export interface ScreenRead {
  els: ScreenElement[];
  fg: string | null;
  pkg: string | null;
  sig: string;
  /** How long it took to stop changing after the action that reached it (ms), and whether it did. */
  settleMs?: number;
  settled?: boolean;
}

/** The "(+N similar rows)" a collapsed list route carries in its label: never part of a screen's title. */
const SIMILAR_ROWS = / \(\+\d+ similar rows\)$/;

/** A route's label as a screen title: at most 40 characters, cut at a word (a row's label joins its title and subtitle). */
export function titleFromRoute(label: string): string {
  const t = label.replace(/\s+/g, ' ').trim();
  if (t.length <= 40) return t;
  const cut = t.slice(0, 40);
  const space = cut.lastIndexOf(' ');
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s,;:.(-]+$/, '')}…`;
}

/** The "(+N similar)" a collapsed run of untapped controls carries in its label. */
export const SIMILAR_CONTROLS = / \(\+\d+ similar\)$/;

/**
 * Untapped controls of one kind that differ only by a number ("Navigate to year 2023" to "2044", none of which the crawl
 * may tap) are one entry with a count, as list rows are: 78 of them filled one screen's list in a map. Only controls left
 * untapped for the same reason, three or more; fields and drop-downs stay one by one (a test fills each), and so
 * do destructive controls (each can be a flow).
 *
 * The reason is compared without the control's own label at its start: a button's reason quotes its label
 * ('"Navigate to year 2023": a button whose effect is not known …'), so labelled buttons never fell into one group and
 * twenty year buttons stayed twenty entries. Accepted cost (owner decision): a later run that allows write paths follows
 * only the FIRST control of a collapsed group (reopenForWrites reopens the entry, which keeps one locator); the count
 * is kept in a note of the map.
 */
export function collapseAlike<T extends { label: string; kind: TapClass; reason: string }>(list: T[]): T[] {
  const groups = new Map<string, T[]>();
  const keyOf = (n: T) => ((n.kind === 'action' || n.kind === 'unknown') && /\d/.test(n.label) ? `${n.kind}|${n.reason.replace(/^"[^"]*"/, '')}|${baseLabel(n.label)}` : '');
  for (const n of list) { const k = keyOf(n); if (k) groups.set(k, [...(groups.get(k) ?? []), n]); }
  const out: T[] = [];
  for (const n of list) {
    const g = groups.get(keyOf(n));
    if (!g || g.length < 3) out.push(n);
    else if (g[0] === n) out.push({ ...n, label: `${n.label} (+${g.length - 1} similar)` });
  }
  return out;
}

/** The name a control is listed under in a map. */
export const labelOf = (e: ScreenElement) => (e.text ?? e.description ?? e.innerText ?? e.id ?? e.type.split('.').pop() ?? '?').slice(0, 60);

/**
 * A text field's own locator is often empty in Compose / SwiftUI apps. Then: its caption (the label drawn inside an
 * Android field; the label of an iOS field) when no other field on the screen has the same one, else its position among
 * the fields. Login steps of generated tests are written from this, and a position breaks as soon as another screen is
 * in front, so the caption comes first.
 */
export function fieldLocator(platform: ExplorePlatform, els: ScreenElement[], e: ScreenElement): Locator {
  const own = e.id ? locatorFor(e, platform, els) : null;
  if (own) return own;
  const fields = els.filter((x) => /EditText|TextField|SecureTextField/.test(x.type));
  const captionOf = (x: ScreenElement) => (platform === 'android' ? x.caption : x.description) ?? null;
  const cap = captionOf(e);
  if (cap && !cap.includes("'") && !cap.includes('"') && fields.filter((x) => captionOf(x) === cap).length === 1) {
    return platform === 'android'
      ? { using: 'xpath', value: `//*[contains(@class,'EditText')][.//*[@text='${cap}']]` }
      : { using: 'xpath', value: `//*[(self::XCUIElementTypeTextField or self::XCUIElementTypeSecureTextField) and @label='${cap}']` };
  }
  const cls = platform === 'android' ? "contains(@class,'EditText')" : '(self::XCUIElementTypeTextField or self::XCUIElementTypeSecureTextField)';
  return { using: 'xpath', value: `(//*[${cls}])[${fields.indexOf(e) + 1}]` };
}

/**
 * A drop-down's text is the value it shows, which a test changes: locate it by id, else by its position among the fields
 * (Compose draws it as an EditText) or among the drop-downs, never by the value.
 */
export function choiceLocator(platform: ExplorePlatform, els: ScreenElement[], e: ScreenElement): Locator {
  if (e.id) { const own = locatorFor(e, platform, els); if (own) return own; }
  if (/EditText|TextField/.test(e.type)) return fieldLocator(platform, els, e);
  const same = els.filter((x) => x.type === e.type);
  return { using: 'xpath', value: `(//${platform === 'android' ? `*[@class='${e.type}']` : e.type})[${same.indexOf(e) + 1}]` };
}

export interface RecorderOptions {
  manifest: Manifest;
  platform: ExplorePlatform;
  /** The session's write-path answer: how controls are classified (and what a later run may replay). */
  allowWritePaths: boolean;
  /** Allowed web domains; null = the site of the first web page seen (set then, and noted). */
  domains: string[] | null;
  /** Whether a read shows the app under test (not another app, not a crash dialog). Only such screens are recorded. */
  inApp: (r: { pkg: string | null; els?: ScreenElement[] }) => boolean;
  /** Why a read that is not the app cannot be recorded (a crash dialog's text, else undefined). */
  crashText?: (els: ScreenElement[]) => string | null | undefined;
  progress?: (text: string) => void;
}

export interface MapRecorder {
  readonly manifest: Manifest;
  /** The labels a screen's routes would be listed under (used to recognise it again). */
  navLabels(els: ScreenElement[]): string[];
  /** The mapped screen a read shows, by signature or by similarity (iOS tables, another phone), else undefined. */
  known(r: Pick<ScreenRead, 'sig' | 'els' | 'fg'>): ManifestScreen | undefined;
  /** Whether a read shows this mapped screen. */
  isScreen(r: Pick<ScreenRead, 'sig' | 'els' | 'fg'>, x: ManifestScreen): boolean;
  /** Records a new screen reached by `path` and returns it. */
  record(s: ScreenRead, path: ManifestStep[], login?: ManifestScreen['login']): ManifestScreen;
  /** Compares one screen before and after a route; a change that points at a write is recorded on the route. */
  sawChange(nav: ManifestScreen['navigation'][number], screen: ManifestScreen, before: { els: ScreenElement[] }, after: { els: ScreenElement[] }): void;
  /** The allowed web domains now (the default is set by the first web page recorded). */
  domains(): string[] | null;
}

export function createRecorder(o: RecorderOptions): MapRecorder {
  const { manifest, platform: p } = o;
  let domains = o.domains;
  const bySig = new Map<string, ManifestScreen>(manifest.screens.map((x) => [x.signature, x]));
  // A visit with an unseen structure can still be a known screen: iOS tables draw a varying set of cells, and a resume
  // may run on another phone. similarScreen compares title, foreground and navigation labels.
  const navLabels = (els: ScreenElement[]) => candidateTaps(els, o.allowWritePaths).taps.map((t) => labelOf(t.element));
  /**
   * Whether a read's title can name the stored screen. The structure (signature) leaves text out, so two screens of one
   * template ("Checking", "Savings") have one signature; their titles tell them apart. A title that is live content, a
   * screen with no title, or a title read from one of the stored screen's rows (a list left scrolled, an iOS table drawn
   * in part) says nothing against it.
   */
  const sameName = (r: Pick<ScreenRead, 'els'>, x: ManifestScreen): boolean => {
    const t = screenTitle(r.els), stored = x.rawTitle ?? x.title;
    if (t === stored || t === '(untitled screen)' || stored === '(untitled screen)') return true;
    const shown = r.els.flatMap((e) => [e.text, e.description, e.innerText]);
    const storedLabels = [...(x.notVisited ?? []).map((n) => n.label), ...(x.assertable ?? []).map((a) => a.label), ...x.navigation.map((n) => n.label)];
    const live = (title: string, texts: Array<string | null | undefined>) => titleIsLive(title, texts) || !/\p{L}/u.test(baseLabel(title));
    if (live(t, shown) || live(stored, storedLabels)) return true;
    const rowOf = (title: string, labels: Array<string | null | undefined>) => labels.some((l) => !!l && (baseLabel(l) === baseLabel(title) || baseLabel(l).startsWith(`${baseLabel(title)} `)));
    return rowOf(t, storedLabels) || rowOf(stored, shown);
  };
  const known: MapRecorder['known'] = (r) => {
    // Every stored screen with this structure (two account screens of one template share it), then one matched to it
    // earlier by similarity: the first whose title can name it.
    const alias = bySig.get(r.sig);
    const exact = [...manifest.screens.filter((x) => x.signature === r.sig), ...(alias ? [alias] : [])].find((x) => sameName(r, x));
    if (exact) return exact;
    // Like with like: a fresh read shows the first screenful, so it is compared with the routes the stored screen showed
    // there (not those a scroll found further down), and labels that are only a class name say nothing about the screen.
    const title = screenTitle(r.els);
    const shownTaps = candidateTaps(r.els, o.allowWritePaths).taps;
    const tabs = shownTaps.filter((t) => t.element.inNavigation === 'tabs').map((t) => labelOf(t.element));
    const me = { title, fg: r.fg, labels: shownTaps.map((t) => labelOf(t.element)).filter((l) => !typeOnlyLabel(l)), container: containerOf(r.els), liveTitle: titleIsLive(title, r.els.flatMap((e) => [e.text, e.description, e.innerText])), tabs };
    const match = manifest.screens.find((x) => {
      const stored = x.rawTitle ?? x.title;
      return similarScreen(me, {
        title: stored, fg: x.foreground, container: x.container,
        // Rows a menu added (menuOf) are one collapsed row on a fresh read: counted, they made the stored screen look
        // larger than any read of it.
        labels: x.navigation.filter((n) => !n.scrollPage && !n.menuOf && !typeOnlyLabel(n.label)).map((n) => n.label),
        tabs: x.navigation.filter((n) => n.tab).map((n) => n.label),
        liveTitle: titleIsLive(stored, [...(x.notVisited ?? []).map((n) => n.label), ...(x.assertable ?? []).map((a) => a.label), ...x.navigation.map((n) => n.label)]),
      });
    });
    if (match) bySig.set(r.sig, match);
    return match;
  };
  const isScreen: MapRecorder['isScreen'] = (r, x) => (r.sig === x.signature && sameName(r, x)) || known(r) === x;

  const record: MapRecorder['record'] = (s, path, login) => {
    const host = pageHost(s.els);
    if (host && !domains) {
      domains = [siteOf(host)];
      if (manifest.settings) manifest.settings.allowedDomains = domains;
      manifest.notes.push(`Web pages are limited to ${domains[0]} and its subdomains (the first site the app showed; allowedDomains changes it).`);
    }
    if (!o.inApp(s)) {
      const crash = o.crashText?.(s.els);
      throw new Error(crash ? `the app crashed ("${crash}") on ${manifest.device.name}` : `refused to record a screen of ${s.pkg}: not the app under test`);
    }
    const found = candidateTaps(s.els, o.allowWritePaths);
    const options = choiceRows(s.els);
    // The app's structure before its content: tabs and drawer items, then the navigation bar, then other controls, then
    // list rows (articles, products, messages). A depth-first crawl follows the routes in this order, so a screen whose
    // list comes before its tabs (a feed above a bottom bar) no longer spends the budget in the feed.
    // The screen's own controls come before the tabs: a depth-first crawl that took the tabs first spent its budget deep
    // in the first tab before the start screen's own buttons (a bank's Transfer and Bill Pay, one tap away).
    const rank = (e: ScreenElement) => (e.inNavigation === 'navbar' ? 1 : e.inNavigation === 'tabs' || e.inNavigation === 'drawer' ? 2.5 : e.inList || e.row ? 3 : 2);
    const taps = [...found.taps].sort((a, b) => rank(a.element) - rank(b.element));
    // The login screen's button the crawl logged in with is the login itself, recorded in loginLocators: listing it as a
    // control whose "effect is not known" ("Sign In (effect not known: not tapped)" on the login screen) read as a gap.
    const lp = login ? loginParts(s.els) : null;
    const unvisited = login === 'done' && lp?.submit ? found.unvisited.filter((u) => u.element !== lp.submit) : found.unvisited;
    const assertable = s.els.filter((e) => (e.id || (e.text && e.text.length <= 60)) && !/EditText|TextField/.test(e.type))
      .map((e) => ({ label: labelOf(e), locator: locatorFor(e, p, s.els) })).filter((a): a is { label: string; locator: Locator } => !!a.locator).slice(0, 25);
    // A screen with no title of its own (a chat whose top bar is a logo) is named after the route that reached it; the
    // untitled read stays in rawTitle, so it is still matched as an untitled screen.
    const own = screenTitle(s.els);
    const routeLabel = path.length ? path[path.length - 1].label.replace(SIMILAR_ROWS, '') : '';
    const named = own === '(untitled screen)' && routeLabel && !/^(back|go back|close|cancel|done|dismiss)$/i.test(routeLabel.trim()) ? titleFromRoute(routeLabel) : own;
    const screen: ManifestScreen = {
      signature: s.sig, title: distinctTitle(s.els, named, new Set(manifest.screens.map((x) => x.title)), (path.length ? path[path.length - 1].label : taps[0] ? labelOf(taps[0].element) : undefined)?.replace(SIMILAR_ROWS, '')), foreground: s.fg, path, elements: s.els.length, assertable,
      navigation: taps.map((t) => {
        // A row of a list of options, followed because write paths are allowed: marked, so a read-only run of this map
        // does not tap it or the list's other rows.
        const selects = options.has(t.element) ? { selects: true as const } : {};
        const rows = (t.siblings ?? []).slice(0, 15).map((e) => ({ label: labelOf(e), locator: locatorFor(e, p, s.els) })).filter((r): r is ManifestStep => !!r.locator && !!r.label);
        return { label: labelOf(t.element) + (t.collapsed ? ` (+${t.collapsed} similar rows)` : ''), locator: locatorFor(t.element, p, s.els), ...(hasWords(t.element) ? {} : { unlabeled: true as const }), ...(rows.length ? { rows } : {}), ...(t.element.inList || t.element.row ? { template: rowTemplate(t.element) } : {}), ...(t.once ? { once: true as const } : {}), ...(t.element.inNavigation === 'tabs' ? { tab: true as const } : {}), ...(!t.element.inList && !t.element.row && cardLike(t.element) ? { card: true as const } : {}), ...selects };
      }),
      notVisited: collapseAlike(unvisited.map((u) => {
        const loc = u.kind === 'input' ? fieldLocator(p, s.els, u.element) : u.kind === 'choice' ? choiceLocator(p, s.els, u.element) : locatorFor(u.element, p, s.els);
        const field = (u.kind === 'input' || u.kind === 'choice') && u.element.caption && u.element.caption !== labelOf(u.element) ? u.element.caption.slice(0, 60) : undefined;
        return { label: labelOf(u.element), kind: u.kind, reason: u.reason, ...(loc ? { locator: loc } : {}), ...(field ? { field } : {}) };
      })).slice(0, 40),
      ...(login ? { login } : {}),
      ...(s.settleMs !== undefined && path.length ? { settleMs: s.settleMs } : {}),
      ...(s.settled === false ? { unstable: true as const } : {}),
    };
    if (screen.title !== screenTitle(s.els)) screen.rawTitle = screenTitle(s.els);
    if (lp) { const sub = lp.submit ? locatorFor(lp.submit, p, s.els) : null; screen.loginLocators = { user: fieldLocator(p, s.els, lp.user), password: fieldLocator(p, s.els, lp.password), ...(sub ? { submit: sub } : {}) }; }
    const area = scrollArea(s.els);
    if (area) screen.scrollArea = area;
    const box = containerOf(s.els);
    if (box) screen.container = box;
    bySig.set(s.sig, screen);
    manifest.screens.push(screen);
    o.progress?.(maskEmails(`${manifest.screens.length} screen(s), ${manifest.taps} tap(s): ${screen.title}`));
    return screen;
  };

  /**
   * The same screen before a route and after it: a change that points at a write (dataChange) is recorded on the route, in
   * the map's dataChanges and in its notes. Read-only runs never follow that route again (unsafeStep), nor replay it.
   */
  const sawChange: MapRecorder['sawChange'] = (nav, screen, before, after) => {
    const change = dataChange(before.els, after.els);
    if (!change) return;
    nav.changedData = change;
    (manifest.dataChanges ??= []).push({ screen: screen.title, route: nav.label, change });
    manifest.notes.push(`Following "${nav.label}" on "${screen.title}" changed the app: ${change}.${o.allowWritePaths ? '' : ' This was a read-only run: the route is treated as a write from now on (never followed or replayed again); check the app on the phone for data it left.'}`);
  };

  return { manifest, navLabels, known, isScreen, record, sawChange, domains: () => domains };
}
