/**
 * App exploration: a crawl of the user's app into a manifest, run on the server as a background job
 * (an agent driving it call by call would spend hundreds of calls and element trees in tokens). Pure parts live in
 * src/utils/app-exploration.ts; this file drives the inspection session.
 *
 * Safety: only navigation taps from the allow-list are made. Taps that could write data are
 * recorded, never made, unless the user allowed write paths for the session; destructive
 * taps always need the user's confirmation one by one. A login is done only with a test login the user named.
 */
import { createInspectionSession, swipeScreen, quitInspectionSession, getPageSource, findFirstElementId, tapElement, typeIntoElement, clearElement, pressBack, launchApp, appControl, getForegroundActivity, getForegroundPackage, getForegroundBundleId, adbShell, getAlertInfo, handleAlert, installedAppVersion } from './webdriver.js';
import { olderSdk, iosTooOld } from '../utils/older-sdk.js';
import { createRecorder, labelOf, fieldLocator as fieldLocatorFor, choiceLocator as choiceLocatorFor, SIMILAR_CONTROLS } from './map-recorder.js';
import { choiceRows } from '../utils/app-exploration.js';
import { parseScreen, rowTemplate, scrolledView, pageHost, hostAllowed, screenSignature, isLoading, hasWords, baseLabel, backControl, systemDialogAnswer, systemPicker, versionFromDumpsys, installedVersion, crashDialog, candidateTaps, locatorFor, loginParts, screenTitle, unsafeStoredRoute, storedSystemPicker, storedHoldsForm, isCommitLabel, isBackRoute, sameKindOfScreen, startShownById, looksLikeCardLabel, maskEmails, isDisplayToggle, typedInto, looksGeneratedId, type ExplorePlatform, type Locator, type ScreenElement, type TapClass } from '../utils/app-exploration.js';

export interface ExploreTarget {
  platform: ExplorePlatform;
  /** Android package or iOS bundle id. */
  appId: string;
  /** Android launch activity. */
  activity?: string;
  /** Repository app id and version, recorded in the manifest. */
  repositoryId?: number;
  version?: string;
  /** Pins the installed build (the platform picks a build by package + these, never by repository id). */
  appReleaseVersion?: string;
  appBuildVersion?: string;
  /** The exact build by its repository reference ("cloud:uniqueName=…"); the version pin is not sent with it. */
  appRef?: string;
  /** The app is already on the phone (preinstalled, or installed outside the repository): launched, never installed. */
  installed?: boolean;
  deviceQuery?: string;
  region?: string;
}

export interface ExploreOptions {
  maxScreens: number;
  maxMinutes: number;
  maxDepth: number;
  /** The user's answer at the start: may paths that could write data be followed? Destructive taps never are. */
  allowWritePaths: boolean;
  /** A test login, read by the server (never through the model). */
  login?: { username: string; password: string; source: string };
  /** Where the login comes from, by NAME only (kept in the manifest so a resume can read it again). */
  loginRef?: LoginRef;
  /** Continue this manifest: screens already mapped are kept; its open routes are followed. */
  resume?: Manifest;
  /**
   * Web pages the crawl may follow: these domains and their subdomains ("*" = any). Unset: the site of the first web page
   * the app shows. A link to another site is recorded, not followed.
   */
  allowedDomains?: string[];
  /** Hands over the map while it is being made, so a server that stops mid-run can still save what was mapped. */
  onManifest?: (m: Manifest) => void;
}

export interface LoginRef { testLogin?: string; userEnv?: string; passwordEnv?: string }

/**
 * scrollPage: the control was found that many pages down its screen's list (scrolled to before the tap). once: the way past
 * a first-launch screen; the app may not show it again (a test taps it only when it is shown).
 */
export interface ManifestStep { label: string; locator: Locator; scrollPage?: number; once?: true }
export interface ManifestScreen {
  signature: string;
  title: string;
  /** The title as read from the screen, when `title` had to be made distinct from another screen's. */
  rawTitle?: string;
  /** The screen's named container, when the app names one (tells screens with one title apart). */
  container?: string;
  foreground: string | null;
  /** How to get here from the start screen. */
  path: ManifestStep[];
  /**
   * A guided session reached this screen by something other than a tap on an element (a tap on a point, a swipe, a key,
   * a deep link): no route to it is known, so `path` is empty and means nothing. No test, go_to_screen or resume uses
   * such a screen until a later tap on an element reaches it. Also set in a map file whose route to the screen had a
   * step located by an e-mail address (the file holds none).
   */
  noRoute?: true;
  elements: number;
  /** Locators worth asserting on: unique ids and visible texts. */
  assertable: Array<{ label: string; locator: Locator }>;
  /** changedData: following this route changed the app (seen on this screen afterwards); read-only runs never follow it again. */
  navigation: Array<{ label: string; locator: Locator | null; leadsTo?: string; note?: string; settleMs?: number; unlabeled?: true; changedData?: string;
    /** The other rows of a collapsed list (followed when the list turns out to be a menu). */
    rows?: ManifestStep[];
    /** This row checks whether the list is a menu: it leads elsewhere than `first` → the `rest` are followed too. */
    rowProbe?: { first: string; rest: ManifestStep[]; probes?: number };
    /** Who took this route: the user in a guided session, or the crawl. */
    by?: 'user' | 'crawl';
    /** A route the user took in a guided session that changed the app (a deliberate write): never replayed automatically. */
    userWrite?: true;
    /** A row of a list of options with one selected: tapping it chooses that option. Never followed read-only. */
    selects?: true;
    /** Found below the fold: that many pages down the list. */
    scrollPage?: number;
    /** The way past a first-launch screen: the app may not show that screen again. */
    once?: true;
    /** The list template of a row (rows found further down that share it join `rows`). */
    template?: string;
    /** A tab or bottom-navigation item: on screens other than the start screen it is followed from the start screen. */
    tab?: true;
    /** A card that shows a value (an account with its balance): followed after the screen's own buttons and tabs. */
    card?: true;
    /** A row added when its list turned out to be a menu: names that menu (where its first row led, else the probe row). */
    menuOf?: string }>;
  /** How long the screen took to stop changing after the tap that first reached it (ms). */
  settleMs?: number;
  /** It never stopped changing within the settle limit (animation, ticker, endless loader). */
  unstable?: true;
  /** Where its list scrolls, and how many pages below the first were read (the crawl scrolls long lists). */
  scrollArea?: [number, number, number, number];
  pages?: number;
  /** `field` = the control's caption ("Payee"), `options` = a drop-down's choices as read by the crawl (Android). */
  notVisited: Array<{ label: string; kind: TapClass; reason: string; locator?: Locator; field?: string; options?: string[];
    /** Found below the fold: that many pages down the screen (a test scrolls to it first). */
    scrollPage?: number }>;
  /** The login screen's fields and submit control (for the tests generated from the map). */
  loginLocators?: { user: Locator; password: Locator; submit?: Locator };
  login?: 'done' | 'needed';
}
export interface Manifest {
  /** Which mode made the map: the automatic exploration, a guided inspection session, or both (3.0). Older maps: exploration. */
  source?: 'exploration' | 'inspection' | 'both';
  /** A guided session that started from another map (mapFrom) saves a new map naming that one; the source is left as it was. */
  continuedFrom?: string;
  app: { platform: ExplorePlatform; appId: string; activity?: string; repositoryId?: number; version?: string; appReleaseVersion?: string; appBuildVersion?: string; appRef?: string; source?: 'repository' | 'installed' };
  device: { name: string; os: string; version: string; serial?: string };
  startedAt: string;
  finishedAt?: string;
  stoppedBecause: string;
  screens: ManifestScreen[];
  taps: number;
  notes: string[];
  /** Settle times of every transition, for the wait timeouts of generated tests. */
  timing?: { transitions: number; medianSettleMs: number; slowestSettleMs: number; unstable: number };
  /** Settings a resume reuses: login source (names only), write-path answer, depth. */
  settings?: { allowWritePaths: boolean; maxDepth: number; allowedDomains?: string[]; loginRef?: LoginRef; deviceQuery?: string; region?: string };
  /** Routes seen but not followed when the run stopped: what a resume continues with. */
  frontier?: Array<{ screen: string; label: string }>;
  /** The flows the USER accepted for test generation (app_map_flows), with when. */
  /** The flows the USER accepted; purpose = what the test is for, in their words (the use case its documentation states). */
  acceptedFlows?: Array<{ id: string; title: string; acceptedAt: string; purpose?: string;
    /** Repairs the user approved (test debugging): when, from which report, why, and what changed. */
    repairs?: Array<{ at: string; report?: string; verdict?: string; change: string; build?: string }> }>;
  /** How many runs built this manifest (1 + resumes). */
  runs?: number;
  /**
   * Changes the run SAW in the app after a route (a switch flipped, a label like "Add" became an address, a "Saved" message):
   * a write no word list predicted. The user should check the app (and the phone) for data the run left.
   */
  dataChanges?: Array<{ screen: string; route: string; change: string }>;
}

/** Settle reads: first look after this long, then every poll until two reads match; give up after the max. */
const SETTLE_FIRST_MS = 400;
const SETTLE_POLL_MS = 400;
const SETTLE_MAX_MS = 10_000;
const SETTLE_LAUNCH_MS = 20_000;
const SETTLE_UNCHANGED_MS = 2_000;
/** A loader that stays while the rest of the screen has not changed for this long is part of the screen. */
const LOADER_STABLE_MS = 2_500;
/** Pages of a long list read below the first (each one swipe). */
const MAX_SCROLL_PAGES = 8;
/** Rows of one collapsed list read below the fold before the rest of it is left (with two pages of only its rows). */
export const LONG_LIST_ROWS = 10;

/** Notes that describe how a run ended, not the app: a resume drops them and adds its own. */
/** The app stayed behind another screen (the phone's launcher) after two launches: a phone problem, not a route's. */
export class AppNotInFrontError extends Error {
  constructor(readonly shown: string) { super(`the app did not come to the front (the phone showed ${shown})`); }
}

/**
 * The message a login screen shows after a refused login ("Invalid username or password"), quoted: never a field's own
 * text (it can hold the user name) and with any e-mail address masked.
 */
export function loginMessage(els: ScreenElement[]): string {
  const said = els.filter((e) => !/EditText|TextField|SecureTextField/.test(e.type))
    .map((e) => (e.text ?? e.description ?? '').trim())
    .find((t) => /\b(invalid|incorrect|wrong|failed|error|try again|locked|not recogni[sz]ed|(does not|doesn.t) match|unable to)\b/i.test(t));
  return said ? `the app said "${said.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<e-mail>').replace(/\s+/g, ' ').slice(0, 120)}"` : '';
}

/** Rows of one menu that stay on the screen, one after another, before the rest of that menu is left untapped. */
export const NOOP_ROWS = 3;
/** Rows of a list judged a menu that led to screens of one kind, before the rest are left as rows of that list. */
export const SAME_KIND_ROWS = 3;

export const RUN_OUTCOME_NOTE = /The run ended early on |did not get past the login screen|could not be reached again|not explored further \(depth limit|did not close back onto the screen|Give a test login to explore past|after one replay of its route/;

const UNREACHED_NOTE = 'its screen could not be reached again by the stored route';

/**
 * Routes a resume would follow: not yet followed, and either never tried or skipped only because their screen could not be
 * reached again (a resume tries those once more). Routes today's rules forbid are left out. A run whose routes were all
 * skipped as unreachable must still be resumable.
 */
export function resumableRoutes(m: Manifest, allowWritePaths = m.settings?.allowWritePaths ?? false): Array<{ screen: string; label: string }> {
  const open = m.screens.filter((x) => !x.login && !x.noRoute).flatMap((x) => {
    const sheet = storedSystemPicker(x.navigation.map((n) => n.locator?.value), m.app.platform);
    if (sheet || unsafePath(m, x, allowWritePaths)) return [];
    return x.navigation
      // A way back (Back, Close, Cancel) leads to a screen already mapped: it is no route left to explore.
      .filter((n) => n.locator && !n.leadsTo && (!n.note || n.note === UNREACHED_NOTE) && !isBackRoute(n.label, n.locator.value) && !unsafeStep({ label: n.label, locator: n.locator }, x, allowWritePaths))
      // The same control already followed (another state of it, or the same row on another screen) is no route left.
      .filter((n) => !sameControlFollowed(m, x, n))
      .map((n) => ({ screen: x, nav: n }));
  });
  return oneEach(open).map((r) => ({ screen: r.screen.title, label: r.nav.label }));
}

/**
 * A stored map judged by TODAY's rules, in place: every route not yet followed that today's rules forbid gets "not tapped:
 * <why>", and `frontier` lists only what a resume would follow. A map saved under older rules can keep an old frontier
 * and an old "stopped short" text, which disagree with routesLeft.
 * Used by the resume and by every answer that shows a saved map.
 */
export const FORBIDDEN_KINDS = 'inside an app store page, install or buy something, save a form, write data in a read-only session, or are reached only through such a tap';

export function judgeStored(m: Manifest, allowWritePaths = m.settings?.allowWritePaths ?? false): Manifest {
  let covered = 0;
  for (const x of m.screens) {
    const sheet = storedSystemPicker(x.navigation.map((n) => n.locator?.value), m.app.platform);
    const unsafeRoute = unsafePath(m, x, allowWritePaths);
    for (const n of x.navigation) {
      if (n.leadsTo || (n.note && n.note !== UNREACHED_NOTE) || !n.locator) continue;
      const unsafe = sheet ? `inside the system ${sheet}: not mapped` : unsafeRoute ? `its screen is ${unsafeRoute}` : unsafeStep({ label: n.label, locator: n.locator }, x, allowWritePaths);
      if (unsafe) { n.note = `not tapped: ${unsafe}`; continue; }
      // A map saved before the rule: a route already followed from a screen of the same kind is no route left.
      const same = !x.login && !x.noRoute ? coveredByKind(m, x, n) ?? sameControlFollowed(m, x, n) : undefined;
      if (same) { n.note = coveredNote(same); covered++; }
    }
  }
  const listed = m.frontier ?? [];
  const before = listed.length;
  const open = resumableRoutes(m, allowWritePaths);
  m.frontier = open.length ? open : undefined;
  if (before > 0 && before !== open.length) {
    // The routes the run listed that are no longer open, and of those, the ones a screen of the same kind covers.
    const openNow = new Set(open.map((r) => `${r.screen}|${r.label}`));
    const gone = listed.filter((r) => !openNow.has(`${r.screen}|${r.label}`));
    const noteOf = (r: { screen: string; label: string }) => m.screens.find((x) => x.title === r.screen)?.navigation.find((n) => n.label === r.label)?.note;
    const same = covered ? gone.filter((r) => noteOf(r)?.startsWith('same as on ')).length : 0;
    // Still open, but one route with another listed one (the same row on two screens, the same control on screens of one kind).
    const merged = gone.filter((r) => { const n = noteOf(r); return !n || n === UNREACHED_NOTE; }).length;
    const forbidden = gone.length - same - merged;
    const why = [
      ...(forbidden ? [`${forbidden} ${forbidden === 1 ? 'is one' : 'are ones'} an exploration does not tap under today's rules (${FORBIDDEN_KINDS})`] : []),
      ...(same ? [`${same} ${same === 1 ? 'was' : 'were'} already followed from a screen of the same kind or under another label`] : []),
      ...(merged ? [`${merged} ${merged === 1 ? 'is' : 'are'} the same route as one still open (followed once)`] : []),
    ].join('; ');
    m.stoppedBecause = open.length
      ? `stopped short: ${open.length} route(s) left to follow under today's rules (the run listed ${before}${why ? `; ${why}` : ''}); they are listed in frontier, and resumeFrom follows them`
      : same
        ? `the ${before} route(s) it left need no tap: ${why}. The map is complete as it is`
        : `the ${before} route(s) it left are ones an exploration does not tap under today's rules (${FORBIDDEN_KINDS}): the map is complete as it is`;
  }
  return m;
}

/**
 * A resume that allows write paths where the earlier run did not: the controls that run left untapped ONLY because write
 * paths were not allowed (a button whose effect is not known, a write path) become routes again, in place, so the resume
 * follows them. Destructive controls, switches, fields, drop-downs and store links stay as they are. Returns how many.
 */
export function reopenForWrites(m: Manifest, allowWritePaths: boolean): number {
  if (!allowWritePaths || m.settings?.allowWritePaths) return 0;
  let n = 0;
  for (const x of m.screens) {
    if (x.login) continue;
    const keep: ManifestScreen['notVisited'] = [];
    for (const c of x.notVisited) {
      if ((c.kind === 'unknown' || c.kind === 'action') && c.locator && /write paths not allowed/.test(c.reason) && !x.navigation.some((r) => r.locator?.value === c.locator!.value)) {
        // A collapsed entry ("Go to year 2001 (+19 similar)") keeps one locator: the first control's. Only that one
        // is followed (accepted: the others are of the same kind); the note keeps how many it stands for.
        const alike = / \(\+(\d+) similar\)$/.exec(c.label);
        const label = c.label.replace(SIMILAR_CONTROLS, '');
        if (alike) m.notes.push(`"${x.title}": "${label}" stands for ${Number(alike[1]) + 1} controls of one kind; only this first one is followed.`);
        // A row of a list of options stays marked as one: a later read-only run of this map must not follow or replay it.
        const selects = /row of a list of options/.test(c.reason) ? { selects: true as const } : {};
        x.navigation.push({ label, locator: c.locator, ...(c.scrollPage ? { scrollPage: c.scrollPage } : {}), ...selects });
        n++;
      } else keep.push(c);
    }
    x.notVisited = keep;
  }
  return n;
}

/**
 * A route already covered on another screen of the same kind: two screens of one template (two transactions' detail
 * screens, two accounts) hold the same controls, and the same control leads to the same kind of screen from each. When
 * a route with this label (numbers aside) was followed from a screen of the same kind (sameKindOfScreen, tab bars left
 * out) and reached a mapped screen, following it again maps nothing new. A write-paths run spent its last minutes on
 * "Questions about this transaction?" from every transaction screen, and left four of them as routes when its time ran
 * out; three "Account details" sheets were each mapped from their own account. List rows are not judged here (the
 * list rules probe them), nor tabs or the way back. Returns the screen it was followed from and where it led.
 */
export function coveredByKind(m: Manifest, screen: ManifestScreen, nav: ManifestScreen['navigation'][number]): { on: string; leadsTo: string } | undefined {
  const isRow = (n: ManifestScreen['navigation'][number]) => !!(n.template || n.rowProbe || n.menuOf || n.tab);
  if (isRow(nav) || nav.leadsTo || isBackRoute(nav.label, nav.locator?.value ?? undefined)) return undefined;
  const label = baseLabel(nav.label).trim();
  if (!label) return undefined;
  const withoutTabs = (x: ManifestScreen) => ({ ...x, navigation: x.navigation.filter((n) => !n.tab) });
  for (const other of m.screens) {
    if (other === screen || other.login || other.noRoute) continue;
    const done = other.navigation.find((n) => !isRow(n) && !!n.leadsTo && n.leadsTo !== other.title && baseLabel(n.label).trim() === label);
    if (!done || !m.screens.some((x) => x.title === done.leadsTo)) continue;
    if (!sameKindOfScreen(withoutTabs(other), withoutTabs(screen))) continue;
    return { on: other.title, leadsTo: done.leadsTo! };
  }
  return undefined;
}

/** The note a covered route carries (it is no route left to follow). */
export const coveredNote = (c: { on: string; leadsTo: string }) => `same as on "${c.on}": leads to "${c.leadsTo}"`;

/** A locator that names the control by its text (a list row located by its merchant): the same locator is the same row. */
const namesText = (value: string) => /@(text|label|name|content-desc)\s*=\s*['"][^'"]+['"]/.test(value);

/**
 * The same control already followed under another label or from another screen. (1) The same locator on THIS screen that
 * was followed: one control read in two states (DAI Bank's card row "Balance $412.37" and, after "Hide balances",
 * "Balance $••••••" — the masked one was left as a route). (2) The same locator naming the control's text, followed from
 * ANOTHER screen to a mapped screen: one list row shown on two screens (a transaction on the home screen and in the
 * account's list). An id alone is not enough across screens: "Details" on two accounts opens two accounts' details.
 */
export function sameControlFollowed(m: Manifest, screen: ManifestScreen, nav: ManifestScreen['navigation'][number]): { on: string; leadsTo: string } | undefined {
  const value = nav.locator?.value;
  if (!value || nav.leadsTo) return undefined;
  const mapped = (t?: string) => !!t && m.screens.some((x) => x.title === t);
  const here = screen.navigation.find((n) => n !== nav && n.locator?.value === value && n.leadsTo && n.leadsTo !== screen.title && mapped(n.leadsTo));
  if (here) return { on: screen.title, leadsTo: here.leadsTo! };
  if (!namesText(value)) return undefined;
  for (const other of m.screens) {
    if (other === screen || other.login || other.noRoute) continue;
    const done = other.navigation.find((n) => n.locator?.value === value && n.leadsTo && n.leadsTo !== other.title && mapped(n.leadsTo));
    if (done) return { on: other.title, leadsTo: done.leadsTo! };
  }
  return undefined;
}

/**
 * Open routes that are one route: the same text-naming locator on two screens (one row shown on the home screen and in a
 * list), or the same label on screens of one kind (four transaction screens, each with "Questions about this
 * transaction?"). Following the first covers the others (sameControlFollowed / coveredByKind skip them then), so they
 * are listed once: a run that ran out of time listed 8 routes left where 4 needed a tap.
 */
function oneEach<T extends { screen: ManifestScreen; nav: ManifestScreen['navigation'][number] }>(open: T[]): T[] {
  const kept: T[] = [];
  for (const r of open) {
    const value = r.nav.locator?.value ?? '';
    const dup = kept.some((k) => {
      if (k.screen === r.screen) return k.nav.locator?.value === value && !!value;
      if (namesText(value) && k.nav.locator?.value === value) return true;
      const isRow = (n: typeof r.nav) => !!(n.template || n.rowProbe || n.menuOf || n.tab);
      if (isRow(r.nav) || isRow(k.nav)) return false;
      const label = baseLabel(r.nav.label).trim();
      return !!label && baseLabel(k.nav.label).trim() === label && sameKindOfScreen(
        { ...k.screen, navigation: k.screen.navigation.filter((n) => !n.tab) },
        { ...r.screen, navigation: r.screen.navigation.filter((n) => !n.tab) },
      );
    });
    if (!dup) kept.push(r);
  }
  return kept;
}

const samePath = (a: ManifestStep[], b: ManifestStep[]) => a.length === b.length && a.every((st, i) => st.label === b[i].label && st.locator.value === b[i].locator.value);

/**
 * The mapped screen a route prefix reaches. An app with a login has two screens with an empty route: the login screen
 * (recorded first) and the start screen behind it. Routes begin on the start screen, so the login screen is the answer
 * only when no other screen has that route.
 */
export function screenAtPath(m: Manifest, prefix: ManifestStep[]): ManifestScreen | undefined {
  return m.screens.find((s) => !s.login && !s.noRoute && samePath(s.path, prefix)) ?? m.screens.find((s) => !s.noRoute && samePath(s.path, prefix));
}

/**
 * Why a stored tap must not be made again under today's rules: a destructive / store / (read-only) write control, or the
 * button that commits a form on the screen it is tapped on. `from` is that screen.
 */
export function unsafeStep(step: { label: string; locator: Locator | null }, from: ManifestScreen | undefined, allowWritePaths: boolean): string | undefined {
  const wrote = from?.navigation?.find((n) => n.label === step.label && n.changedData);
  if (wrote && !allowWritePaths) return `following it changed the app (${wrote.changedData})`;
  // A row of a list of options that a run with write paths recorded as a route: choosing an option is a write.
  if (!allowWritePaths && from?.navigation?.some((n) => n.selects && n.label === step.label)) return 'it selects an option in a list of options (a setting changes)';
  if (from && isCommitLabel(step.label) && storedHoldsForm(from.notVisited, from.container)) return `"${baseLabel(step.label).replace(/#/g, '').trim() || step.label}" on a screen with a form saves what the form holds`;
  // A locator a write / destructive control of the same screen also has finds whichever comes first: maps made before
  // shared ids were narrowed can hold a navigation label with the id of a write control.
  const same = (l: { value: string } | null | undefined) => !!l && !!step.locator && l.value === step.locator.value;
  const twin = from?.notVisited.find((n) => (n.kind === 'action' || n.kind === 'destructive') && same(n.locator) && n.label !== step.label)
    ?? from?.navigation.find((n) => same(n.locator) && n.label !== step.label && !!unsafeStoredRoute(n.label, n.locator!.value, allowWritePaths));
  if (twin) return `its locator (${step.locator!.value}) also finds "${twin.label}", which is not tapped`;
  return unsafeStoredRoute(step.label, step.locator?.value, allowWritePaths);
}

/**
 * Why a stored screen cannot be reached safely: a step of its route is unsafe today. A resume replays routes, and a stored
 * route can pass through a tap that saved a form, so replaying that route
 * would save it again.
 */
export function unsafePath(m: Manifest, x: ManifestScreen, allowWritePaths: boolean): string | undefined {
  for (let k = 0; k < x.path.length; k++) {
    const from = screenAtPath(m, x.path.slice(0, k));
    const u = unsafeStep(x.path[k], from, allowWritePaths);
    if (u) return `reached only through "${x.path[k].label}" (${u})`;
  }
  return undefined;
}

/** Waits, or rejects as soon as the run is cancelled. The abort listener is removed when the wait ends: a long run sleeps thousands of times on one signal. */
export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(new Error('cancelled')); return; }
  const onAbort = () => { clearTimeout(t); reject(new Error('cancelled')); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** Crawls the app read-only and returns its manifest. `progress` reports what is happening; `signal` cancels. */
/** A run note that marks the phone as troubled, so a resume asks for another one. Maps saved before 3.0 say
 *  "phone stopped answering"; newer ones say "phone did not respond". An app that stopped running counts too: on
 *  iOS the app stopped twice on the same newest-iOS iPhone while other phones ran it, and the resume went back to it. */
export const TROUBLED_PHONE_NOTE = /could not be reached again|did not come to the front|phone stopped answering|phone did not respond|the app stopped running/;

/** Cuts a message at a word boundary near `max` characters and marks the cut, never in the middle of a word. */
export function clipAtWord(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.(-]+$/, '')}…`;
}

export async function exploreApp(target: ExploreTarget, opts: ExploreOptions, report: (t: string) => void, signal: AbortSignal): Promise<Manifest> {
  // Progress and status text never carry an e-mail address (a screen titled with the signed-in user's address).
  const progress = (t: string) => report(maskEmails(t));
  const started = Date.now();
  const deadline = started + opts.maxMinutes * 60_000;
  const p = target.platform;
  // A resume asks for the phone of the earlier run first: another model or OS version draws other element trees, and
  // the stored screens would not be recognised.
  // …unless that phone was the trouble: a run that could not get back to its screens there is resumed elsewhere.
  const troubled = (opts.resume?.notes ?? []).some((n) => TROUBLED_PHONE_NOTE.test(n));
  const earlierSerial = opts.resume?.device.serial?.replace(/'/g, '');
  const sameDevice = earlierSerial && !target.deviceQuery && !troubled ? `@serialnumber='${earlierSerial}'` : undefined;
  // The troubled phone is left out of the "any free phone" query, so the resume does not land on it again
  // (createInspectionSession adds it to its default query, after the learned OS minimums).
  const avoidSerial = earlierSerial && !target.deviceQuery && troubled ? earlierSerial : undefined;
  // Say what the session waits for, so a query no phone matches is visible while it waits.
  const which = sameDevice ? ` (the earlier run's ${opts.resume!.device.name} first)` : troubled && earlierSerial && !target.deviceQuery ? ` (not the earlier run's ${opts.resume!.device.name}, which gave the earlier run trouble)` : '';
  progress(`starting a session: waiting for ${target.deviceQuery ? `a phone matching ${target.deviceQuery}` : `any free ${p === 'ios' ? 'iPhone' : 'Android phone'}`}${target.region ? ` in ${target.region}` : ''}${which}`);
  // The region narrows every query except the one for the earlier run's own phone (a serial needs none). With no
  // earlier phone and no device query both are undefined, and the region must still apply.
  const forSamePhone = (deviceQuery: string | undefined) => sameDevice !== undefined && deviceQuery === sameDevice;
  const open = (deviceQuery: string | undefined, excludeSerials?: string[]) => createInspectionSession({
    platform: p, deviceQuery, ...(excludeSerials ? { excludeSerials } : {}), region: forSamePhone(deviceQuery) ? undefined : target.region, testName: `App exploration: ${target.appId}`,
    ...(target.installed ? {} : p === 'android' ? { app: target.appRef ?? `cloud:${target.appId}${target.activity ? `/${target.activity}` : ''}`, appPackage: target.appId, ...(target.activity ? { appActivity: target.activity } : {}) } : { app: target.appRef ?? `cloud:${target.appId}`, appPackage: target.appId }),
    ...(target.appRef || target.installed ? {} : { appReleaseVersion: target.appReleaseVersion, appBuildVersion: target.appBuildVersion }),
    // A repository build is installed fresh: with noReset the platform kept an older copy already on the phone, and a
    // whole run mapped DAI Bank 1.0 while the manifest said 2.0. The installed app keeps its data (that is its point).
    noReset: !!target.installed,
  }).catch((e: Error) => {
    // Say WHAT was asked for, so a failed start can be acted on.
    // A server error with no known cause (a build that needs a newer OS, no matching phone, our own timeout) is often
    // the platform failing to prepare that phone once: the start is tried once more before the job gives up.
    const retryable = /HTTP 5\d\d|could not forward request/i.test(e.message) && !olderSdk(e.message) && !iosTooOld(e.message)
      && !/no available device|no device match|could not find.*device|no answer from the platform/i.test(e.message);
    const asked = `device query ${deviceQuery ? `"${deviceQuery}"` : `any free ${p === 'ios' ? 'iPhone' : 'Android phone'}`}${forSamePhone(deviceQuery) || !target.region ? '' : ` in ${target.region}`}`;
    // The build needs a newer Android than the phone has: the message already says what to do; no "try again".
    if (olderSdk(e.message) || iosTooOld(e.message)) throw new Error(`${e.message} (session start; ${asked}).`);
    const failed = (text: string) => Object.assign(new Error(text), { retryable });
    // A session for an exact build that cannot start can fail with a generic 500: name the build and what to try.
    if (/could not forward request|HTTP 500(?!:)/i.test(e.message) && (target.appRef || target.appBuildVersion)) {
      throw failed(`${e.message.replace(/ Diagnostics:.*$/s, '')} — the platform could not start a session with this exact build (${target.appRef ?? `version ${target.appReleaseVersion} build ${target.appBuildVersion}`}; ${asked}). If it repeats, the build itself may not install or launch on these phones: try another build of the app, or retry later.`);
    }
    if (/no available device|no device match|could not find.*device/i.test(e.message)) {
      throw new Error(`${e.message.replace(/ Diagnostics:.*$/s, '')} — no phone matched the ${asked}. To use a phone from find_available_device, pass deviceQuery "@serialnumber='<its serialNumber>'"; or leave deviceQuery out for any free phone.`);
    }
    throw failed(`${e.message.replace(/ Diagnostics:.*$/s, '')} (session start; ${asked}). Try again, or another phone (deviceQuery) if it repeats on the same one.`);
  });
  // One more try for a start the platform could not prepare; a second failure says it happened twice.
  let retryNote: string | undefined;
  const openOrRetry = (deviceQuery: string | undefined) => open(deviceQuery).catch(async (e: Error & { retryable?: boolean }) => {
    if (!e.retryable) throw e;
    progress('the platform could not prepare a phone for the session; trying once more');
    return open(deviceQuery).then((s) => {
      retryNote = `The first session start failed with a platform error (${e.message.replace(/ \(session start;.*$/s, '').replace(/ — .*$/s, '').slice(0, 160)}); the second start worked.`;
      return s;
    }, (e2: Error) => {
      throw new Error(`${e2.message} The platform could not prepare a phone twice in a row: try another phone (deviceQuery, for example "@serialnumber='<serialNumber>'" from find_available_device), or try again later.`);
    });
  });
  let deviceNote: string | undefined;
  let session;
  if (sameDevice) {
    session = await open(sameDevice).catch((e: Error) => { deviceNote = `The earlier run's phone was not available (${e.message.slice(0, 120)}); another phone was used, so some stored screens may be mapped again.`; return undefined; });
  } else if (avoidSerial) {
    // Any free phone but the troubled one; a start that cannot be made (no other phone free) falls back to any phone.
    session = await open(undefined, [avoidSerial]).catch((e: Error) => { deviceNote = `A phone other than the earlier run's ${opts.resume!.device.name} could not be started (${e.message.slice(0, 120)}); the default query was used, which can give that phone again.`; return undefined; });
  }
  session ??= await openOrRetry(target.deviceQuery);
  const h = session.handle;
  progress(`session started on ${session.deviceName}`);
  const resuming = !!opts.resume;
  const manifest: Manifest = opts.resume
    ? { ...structuredClone(opts.resume), ...(opts.resume.source === 'inspection' ? { source: 'both' as const } : {}), device: { name: session.deviceName, os: session.deviceOs, version: session.deviceVersion, ...(session.deviceUDID ? { serial: session.deviceUDID } : {}) }, stoppedBecause: 'finished: every reachable screen within the limits was visited', frontier: undefined, runs: (opts.resume.runs ?? 1) + 1 }
    : {
        app: { platform: p, appId: target.appId, activity: target.activity, repositoryId: target.repositoryId, version: target.version, appReleaseVersion: target.appReleaseVersion, appBuildVersion: target.appBuildVersion, ...(target.appRef ? { appRef: target.appRef } : {}), source: target.installed ? 'installed' : 'repository' },
        device: { name: session.deviceName, os: session.deviceOs, version: session.deviceVersion, ...(session.deviceUDID ? { serial: session.deviceUDID } : {}) },
        startedAt: new Date(started).toISOString(), stoppedBecause: 'finished: every reachable screen within the limits was visited', screens: [], taps: 0, notes: [], runs: 1,
      };
  opts.onManifest?.(manifest);
  // Notes about how an earlier run ENDED are judged again by this one (re-added if they still hold).
  if (opts.resume) {
    manifest.notes = manifest.notes.filter((n) => !RUN_OUTCOME_NOTE.test(n));
    // Routes an earlier run skipped because their screen could not be reached are tried again.
    for (const x of manifest.screens) for (const n of x.navigation) if (n.note === UNREACHED_NOTE) delete n.note;
    // Write paths allowed now but not before: the controls skipped only for that reason are followed this time.
    const reopened = reopenForWrites(manifest, opts.allowWritePaths);
    if (reopened) manifest.notes.push(`Run ${manifest.runs} allows write paths: ${reopened} control(s) the earlier run left untapped for that reason are followed.`);
    // Stored routes are judged by TODAY's rules before anything is followed, so an unsafe one is never the reason to reach
    // its screen again.
    judgeStored(manifest, opts.allowWritePaths);
    manifest.frontier = undefined;
  }
  const domains: string[] | null = opts.allowedDomains?.length ? opts.allowedDomains : opts.resume?.settings?.allowedDomains ?? null;
  manifest.settings = { allowWritePaths: opts.allowWritePaths, maxDepth: opts.maxDepth, ...(domains ? { allowedDomains: domains } : {}), ...(opts.loginRef ? { loginRef: opts.loginRef } : {}), ...(target.deviceQuery ? { deviceQuery: target.deviceQuery } : {}), ...(target.region ? { region: target.region } : {}) };
  if (opts.resume && opts.resume.device.name !== session.deviceName) manifest.notes.push(`Run ${manifest.runs} used ${session.deviceName} (earlier runs: ${opts.resume.device.name}).`);
  if (deviceNote) manifest.notes.push(deviceNote);
  if (retryNote) manifest.notes.push(retryNote);
  // What the server changed in the session request (device query narrowed to the Android the build needs, build named).
  for (const n of session.startNotes ?? []) if (!manifest.notes.includes(n)) manifest.notes.push(n);
  const screensAtStart = manifest.screens.length;
  // The map itself (recognising screens, recording them, the change guard) is the shared recorder (map-recorder.ts).
  const rec = createRecorder({ manifest, platform: p, allowWritePaths: opts.allowWritePaths, domains, inApp: (r) => inApp(r), crashText: (els) => crashDialog(els), progress });
  const { navLabels, known, isScreen, record, sawChange } = rec;
  // Progress on every tap and every step of the run, not only when a screen is recorded: route retries, scroll searches
  // and replays can run for minutes without a new screen, and a status that does not move looks like a hang.
  let activity = '';
  // A tap before any activity was named (the login's submit) prints the counts alone, never a bare ": ".
  const tick = (what?: string) => { if (what) activity = what; progress(`${manifest.screens.length} screen(s), ${manifest.taps} tap(s)${activity ? `: ${activity}` : ''}`); };
  const sameRoute = (a: ManifestStep[], b: ManifestStep[]) => a.length === b.length && a.every((st, i) => st.label === b[i].label && st.locator.value === b[i].locator.value);
  /** How many steps of `path` the phone is already past (the screen shown is the one those steps reach), or -1. */
  const routeStepShown = (r: { sig: string; els: ScreenElement[]; fg: string | null }, path: ManifestStep[]): number => {
    for (let k = path.length; k >= 0; k--) {
      const at = k === 0 ? startScreen : manifest.screens.find((x) => sameRoute(x.path, path.slice(0, k)));
      if (at && isScreen(r, at)) return k;
    }
    return -1;
  };
  let stop: string | null = null;
  /** Content screens (reached through a list row) waiting until the structure is mapped. */
  const deferred: ManifestScreen[] = [];
  /** The deferred content screens, nearest the start screen first; each may defer more. */
  const visitDeferred = async () => {
    while (deferred.length && !stop) {
      deferred.sort((x, y) => x.path.length - y.path.length);
      const next = deferred.shift()!;
      await visit(next, next.path.length);
    }
  };
  let appLost = 0;
  let startScreen: ManifestScreen | undefined;
  const overBudget = () => {
    if (signal.aborted) return 'cancelled';
    if (Date.now() > deadline) return `the time budget (${opts.maxMinutes} min) was reached`;
    if (manifest.screens.length - screensAtStart >= opts.maxScreens) return `the screen budget (${opts.maxScreens}${resuming ? ' new screens in this run' : ''}) was reached`;
    return null;
  };

  const read = async () => {
    // One retry: iOS automation can answer 500 once while an app does heavy work;
    // a second failure ends the run with WHAT failed and where.
    let xml: string;
    try { xml = await getPageSource(h); } catch {
      await sleep(2000, signal);
      try { xml = await getPageSource(h); } catch (e2) {
        const msg = String((e2 as { response?: { data?: { value?: { message?: string } } } }).response?.data?.value?.message ?? (e2 as Error).message).replace(/\s+/g, ' ').slice(0, 160);
        throw new Error(`the screen of ${session.deviceName} (${session.deviceOs} ${session.deviceVersion}) could not be read twice (${msg}): the app or the phone's automation did not respond. Try again, or another phone (deviceQuery)`);
      }
    }
    const fg = p === 'android' ? await getForegroundActivity(h).catch(() => null) : null;
    let pkg = await (p === 'android' ? getForegroundPackage(h) : getForegroundBundleId(h)).catch(() => null);
    if (p === 'ios' && !pkg) pkg = iosAppFromSource(xml);
    const els = parseScreen(xml, p, { keepSystemUi: pkg === 'com.android.systemui', ...(pkg && pkg === target.appId ? { appPackage: pkg } : {}) });
    return { els, fg, pkg, sig: screenSignature(els, fg) };
  };
  // The Appium Grid reports no bundle id on iOS: the page source's root names the app in front instead. The home screen
  // is SpringBoard; another app is told apart by a name other than the one the app under test showed first.
  let iosAppName: string | null = null;
  const iosAppFromSource = (xml: string): string | null => {
    const name = /<XCUIElementTypeApplication\b[^>]*?\sname="([^"]*)"/.exec(xml)?.[1] ?? null;
    if (!name) return null;
    if (name === 'SpringBoard') return 'com.apple.springboard';
    iosAppName ??= name;
    return name === iosAppName ? null : `another app ("${name}")`;
  };
  type Read = Awaited<ReturnType<typeof read>> & { settleMs: number; settled: boolean };
  const settleTimes: number[] = [];
  let unstableCount = 0;
  // Reads until the screen's structure stops changing (two equal reads in a row, no loader), instead of a fixed sleep:
  // a slow screen read half-drawn would be recorded as a screen of its own, and a fixed wait long enough for the
  // slowest screen wastes time on every fast one. A progress indicator that never goes away (a determinate bar) is
  // accepted once the rest has been the same for four reads. settleMs = when the final state was first seen.
  // `before`: the screen's signature before a tap. A screen still equal to it is not accepted as settled until
  // SETTLE_UNCHANGED_MS: two equal reads can come BEFORE a slow phone starts the transition:
  // a tap would otherwise be recorded as "stays on this screen".
  // System permission dialogs over the app are answered with the most temporary choice (systemDialogAnswer) and noted
  // once each; up to three in a row (an app can ask for several permissions at start).
  const dialogsAnswered = new Set<string>();
  // iOS system alerts (location, notifications, tracking) belong to the system, not the app: on iOS 18 the location prompt
  // can be missing from the app's page source and block every tap.
  // On Appium Server the platform is asked directly; the answer follows the same rule as for dialogs in the
  // source. The Appium Grid does not support alert commands: there only the source is read.
  const iosAlerts = p === 'ios' && session.sessionFormat === 'w3c';
  const answerSystemAlert = async (): Promise<boolean> => {
    if (!iosAlerts) return false;
    const info = await getAlertInfo(h).catch(() => null);
    if (!info?.buttons?.length) return false;
    const pick = info.buttons.find((b) => /^(only this time|allow once)$/i.test(b.trim())) ?? info.buttons.find((b) => /^(don.?t allow|deny|not now|ask app not to track)$/i.test(b.trim()));
    if (!pick) return false;
    await handleAlert(h, 'accept', pick).catch(() => undefined);
    const key = `${info.text}→${pick}`;
    if (!dialogsAnswered.has(key)) { dialogsAnswered.add(key); manifest.notes.push(`System dialog "${info.text.replace(/\s+/g, ' ').slice(0, 100)}" answered "${pick}" (${/allow once|only this time/i.test(pick) ? 'the most temporary choice; nothing permanent is granted' : 'refused; nothing is granted'}).`); }
    return true;
  };
  const settle = async (maxMs = SETTLE_MAX_MS, before?: string): Promise<Read> => {
    let r = await settleScreen(maxMs, before);
    for (let i = 0; i < 3 && await answerSystemAlert(); i++) r = await settleScreen(maxMs, r.sig);
    for (let i = 0; i < 3; i++) {
      const d = systemDialogAnswer(r.els, r.pkg, p);
      if (!d) break;
      const loc = locatorFor(d.element, p, r.els);
      const id = loc ? await findFirstElementId(h, loc.using, loc.value) : null;
      if (!id) break;
      await tapElement(h, id);
      // The question, not the application element's name (such as "com.apple.springboard").
      const asked = d.element.text ? (r.els.find((e) => e.text && e.text.length > 20 && /\s/.test(e.text.trim()) && !e.clickable && !/Application$/.test(e.type) && !/^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/i.test(e.text))?.text ?? 'a system dialog') : 'a system dialog';
      const key = `${asked}→${d.answer}`;
      if (!dialogsAnswered.has(key)) { dialogsAnswered.add(key); manifest.notes.push(`System dialog "${asked.slice(0, 100)}" answered "${d.answer}" (${/allow once|only this time/i.test(d.answer) ? "the most temporary choice; nothing permanent is granted" : "refused; nothing is granted"}).`); }
      r = await settleScreen(maxMs, r.sig);
    }
    return r;
  };
  const settleScreen = async (maxMs = SETTLE_MAX_MS, before?: string): Promise<Read> => {
    const t0 = Date.now();
    await sleep(SETTLE_FIRST_MS, signal);
    let prev = await read();
    let prevAt = Date.now() - t0;
    let same = 0;
    while (Date.now() - t0 < maxMs) {
      await sleep(SETTLE_POLL_MS, signal);
      const cur = await read();
      if (cur.sig === prev.sig) {
        same++;
        const unchanged = before !== undefined && cur.sig === before;
        if (unchanged && Date.now() - t0 < SETTLE_UNCHANGED_MS) continue;
        // A loader still there while everything else has stayed the same for LOADER_STABLE_MS (or four reads) is part of the
        // screen (an activity indicator that spins for ever), not a load in progress: page-source reads can take a second
        // or more each, and four of them did not fit in the settle limit, so every visit of such a screen ran to the limit.
        const stableFor = Date.now() - t0 - prevAt;
        if (!isLoading(cur.els) || same >= 4 || (same >= 2 && stableFor >= LOADER_STABLE_MS)) { if (!unchanged) settleTimes.push(prevAt); return { ...cur, settleMs: prevAt, settled: true }; }
      } else { same = 0; prev = cur; prevAt = Date.now() - t0; }
    }
    unstableCount++;
    return { ...prev, settleMs: Date.now() - t0, settled: false };
  };
  // A tap the platform refuses ("found but not visible on Screen") is a control that cannot
  // be tapped, not the end of the run: the caller treats it as not found and notes why.
  let lastTapError = '';
  // One page of a list: a vertical swipe inside its scroll area, away from the edges (a swipe is not a tap).
  let scrollRefused = false;
  const swipePage = async (area: [number, number, number, number], down: boolean) => {
    const x = Math.round((area[0] + area[2]) / 2), h2 = area[3] - area[1];
    const low = Math.round(area[1] + h2 * 0.8), high = Math.round(area[1] + h2 * 0.25);
    try {
      await swipeScreen(h, x, down ? low : high, x, down ? high : low, 500);
      return true;
    } catch (e) {
      // A phone that refuses the swipe ends the scrolling, not the run.
      const msg = String((e as { response?: { data?: { value?: { message?: string } } } }).response?.data?.value?.message ?? (e as Error).message);
      if (/invalid session id|session .*(not found|terminated)|no such session/i.test(msg)) throw e;
      if (!scrollRefused) { scrollRefused = true; manifest.notes.push(`${manifest.device.name} refused a swipe (${msg.replace(/\s+/g, ' ').slice(0, 100)}): lists were not scrolled, so rows below the fold were not mapped.`); }
      return false;
    }
  };
  // A control found below the fold: scroll down until it is on screen (up to two pages past where it was found).
  const tapBy = async (loc: Locator, before?: string, scroll?: { page: number; area?: [number, number, number, number] }): Promise<Read | null> => {
    lastTapError = '';
    let id = await findFirstElementId(h, loc.using, loc.value);
    for (let i = 0; !id && scroll?.page && scroll.area && i < scroll.page + 2; i++) {
      if (!(await swipePage(scroll.area, true))) break;
      await sleep(600, signal);
      id = await findFirstElementId(h, loc.using, loc.value);
    }
    if (!id) return null;
    try { await tapElement(h, id); } catch (e) {
      const msg = String((e as { response?: { data?: { value?: { message?: string } } } }).response?.data?.value?.message ?? (e as Error).message);
      if (/invalid session id|session .*(not found|terminated)|no such session/i.test(msg)) throw e;
      lastTapError = (/found but not visible/i.test(msg) ? 'not visible on the screen' : msg.replace(/\s+/g, ' ')).slice(0, 160);
      return null;
    }
    manifest.taps++;
    tick();
    return settle(SETTLE_MAX_MS, before);
  };
  // Back one screen. Android: the system back. iOS has none: only a control that says back / close / cancel and is not
  // destructive is tapped (backControl); the first nav-bar button can be a logout.
  // Nothing suitable → the screen as it is (the caller relaunches when it must).
  const goBack = async (): Promise<Read> => {
    if (p === 'android') { await pressBack(h).catch(() => undefined); return settle(); }
    const cur = await read();
    const el = backControl(cur.els, opts.allowWritePaths);
    const loc = el ? locatorFor(el, p, cur.els) : null;
    if (!loc) return { ...cur, settleMs: 0, settled: true };
    return (await tapBy(loc, cur.sig)) ?? { ...cur, settleMs: 0, settled: true };
  };
  const fieldLocator = (els: ScreenElement[], e: ScreenElement): Locator => fieldLocatorFor(p, els, e);
  const choiceLocator = (els: ScreenElement[], e: ScreenElement): Locator => choiceLocatorFor(p, els, e);
  /**
   * The options of each drop-down on a screen (Android): open it, read the list, close it with Back. Nothing is picked.
   * Stops at the first drop-down that does not close back onto the screen (the visit's own recovery takes over).
   */
  const readOptions = async (screen: ManifestScreen): Promise<void> => {
    if (p !== 'android') return;
    const choices = screen.notVisited.filter((n) => n.kind === 'choice' && n.locator && !n.options).slice(0, 4);
    if (!choices.length) return;
    let here = await read();
    if (!isScreen(here, screen)) return;
    const at = (e: ScreenElement) => `${(e.text ?? '').trim()}@${e.bounds?.join(',') ?? ''}`;
    const onScreen = new Set(here.els.map(at));
    const baseEls = here.els;
    for (const c of choices) {
      const open = await tapBy(c.locator!, here.sig);
      if (!open || open.sig === here.sig || !inApp(open) || crashDialog(open.els)) { if (open && open.sig !== here.sig) await goBack(); break; }
      // The options are the texts the open list ADDED: by text AND position, since the Appium Grid's tree keeps the screen
      // under the list (an option the screen also shows would otherwise be dropped).
      const opts = [...new Set(open.els.filter((e) => !onScreen.has(at(e))).map((e) => (e.text ?? '').trim()).filter((t) => t && t.length <= 60 && /[\p{L}\p{N}]/u.test(t)))].slice(0, 25);
      if (opts.length) c.options = opts;
      here = await goBack();
      // Some menus ignore Back (a filter chip's pop-up menu); tapping the control that opened
      // it closes it in most toolkits. Never an option: that would pick a value.
      // Only when nothing the menu added covers the control's centre: otherwise the tap could land on an option.
      if (!isScreen(here, screen)) {
        const field = baseEls.find((e) => e.choice && JSON.stringify(choiceLocator(baseEls, e)) === JSON.stringify(c.locator));
        const cx = field?.bounds ? [(field.bounds[0] + field.bounds[2]) / 2, (field.bounds[1] + field.bounds[3]) / 2] : null;
        const covered = !cx || here.els.some((e) => !onScreen.has(at(e)) && e.bounds && e.bounds[0] <= cx[0] && cx[0] <= e.bounds[2] && e.bounds[1] <= cx[1] && cx[1] <= e.bounds[3]);
        if (!covered) { const again = await tapBy(c.locator!, here.sig); if (again) here = again; }
      }
      if (!isScreen(here, screen)) { manifest.notes.push(`"${screen.title}": the drop-down "${c.field ?? c.label}" did not close back onto the screen; its other drop-downs were not read`); return; }
    }
  };
  // Why the last login did not get past the login screen, when the crawl can tell (the note names it; before, it said
  // only "did not get past the login screen" and the agent spent calls guessing).
  let loginProblem = '';
  const doLogin = async (els: ScreenElement[]): Promise<boolean> => {
    loginProblem = '';
    const parts = loginParts(els);
    if (!parts || !opts.login) return false;
    const userId = await findFirstElementId(h, ...Object.values(fieldLocator(els, parts.user)) as [string, string]);
    const passId = await findFirstElementId(h, ...Object.values(fieldLocator(els, parts.password)) as [string, string]);
    if (!userId || !passId) return false;
    // Clear first: an app can keep the user name from the last login, and typing then appends to it (the login then fails).
    await clearElement(h, userId).catch(() => undefined);
    await typeIntoElement(h, userId, opts.login.username);
    await clearElement(h, passId).catch(() => undefined);
    await typeIntoElement(h, passId, opts.login.password);
    const submit = parts.submit ? locatorFor(parts.submit, p, els) : null;
    // Wait for the login to LEAVE the screen: the plain settle could see the login screen twice before a slow phone moved on.
    if (submit) {
      const pre = await read();
      if (!(await tapBy(submit, pre.sig))) loginProblem = lastTapError ? `the login button refused the tap (${lastTapError})` : 'the login button was not found again when it was to be tapped';
    } else {
      loginProblem = 'no Sign in / Log in button was found on the login screen, so nothing submitted the form';
      await settle();
    }
    return true;
  };
  // Launches the app and checks it is really in front, twice at most: a session can start on the launcher and a
  // launch can leave it there.
  // Whether a read is of the app under test. Nothing outside it is ever recorded or tapped: the app can leave the
  // screen right after the login.
  // A crash dialog over the app's window is not the app either (it can carry the app's package).
  const inApp = (r: { pkg: string | null; els?: ScreenElement[] }) => (!r.pkg || r.pkg === target.appId) && !(r.els && crashDialog(r.els));
  const launchInFront = async (): Promise<Read> => {
    let s: Read | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      await launchApp(h, target.appId, target.activity).catch(() => undefined);
      s = await settle(SETTLE_LAUNCH_MS);
      if (inApp(s)) return s;
      if (crashDialog(s.els)) await appControl(h, 'terminate', target.appId).catch(() => undefined);
      // Another app's screen on top (a system prompt can stay in front through a
      // relaunch): Back closes it more often than a relaunch does.
      else if (s.pkg && p === 'android') {
        await pressBack(h).catch(() => undefined);
        const back = await settle();
        if (inApp(back)) return back;
      }
    }
    return s!;
  };
  const relaunch = async (path: ManifestStep[]) => {
    tick(`relaunching the app to replay ${path.length ? `"${path.map((st) => st.label).join(' > ').slice(0, 80)}"` : 'to the start screen'}`);
    await appControl(h, 'terminate', target.appId).catch(() => undefined);
    let s: Read | null = await launchInFront();
    // Two launches and the app is still not in front (a phone that shows its launcher after a relaunch): no route can be
    // judged on this phone. The run ends with the map kept, and a resume uses another phone; reporting the route as
    // unreachable would blame the app.
    if (!inApp(s) && !loginParts(s.els)) throw new AppNotInFrontError(s.pkg ?? 'another screen');
    if (loginParts(s.els) && opts.login) { await doLogin(s.els); s = await settle(); }
    if (!inApp(s)) return s;
    // A route can begin with screens that are shown once (a first-launch welcome, "What's New", a login the app remembers):
    // after a relaunch the phone is already past them, and replaying from step 1 would fail.
    // Replay from
    // the deepest screen of this route the phone already shows.
    const from = routeStepShown(s, path);
    if (from < 0 && p === 'ios') {
      // iOS can reopen an app on the screen it showed last (state restoration);
      // back up to the start screen before replaying the route. Not Android: a relaunched Android app opens on its start
      // screen, and Back there leaves the app (Google Maps went to the launcher).
      for (let i = 0; i < 3 && startScreen && known(s) !== startScreen && !startShownById(s.els, startScreen.navigation) && inApp(s); i++) {
        s = await goBack();
      }
    }
    for (const [i, step] of path.entries()) {
      if (i < Math.max(0, from)) continue;
      // Never replay a step that is unsafe today (a commit on a form, a write under read-only): the screen behind it is
      // treated as unreachable (a second net; resume marks such screens before any visit).
      const stepFrom = screenAtPath(manifest, path.slice(0, i));
      if (unsafeStep(step, stepFrom, opts.allowWritePaths)) return null;
      const before: Read = s;
      const area = stepFrom?.scrollArea;
      const scroll = step.scrollPage ? { page: step.scrollPage, area } : undefined;
      s = await tapBy(step.locator, before.sig, scroll);
      // Right after a launch the first tap can land before the screen responds: one more try when nothing changed.
      if (s && s.sig === before.sig) { await sleep(1500, signal); s = await tapBy(step.locator, before.sig, scroll); }
      if (!s || !inApp(s)) return s;
    }
    return s;
  };

  /**
   * A long list is more than one screenful: the rows below the first screenful would never be
   * seen. The list is scrolled a page at a time (up to MAX_SCROLL_PAGES); every route and control that appears is added
   * with the page it was found on (rows of a template already on the screen join that template's rows, so a long menu is
   * expanded and a long product list stays collapsed). Scrolling stops when a page shows nothing new; then back to the top.
   */
  // What the screen SHOWS (its texts): the signature leaves text out, so two pages of one list have the same signature.
  const shows = (r: { els: ScreenElement[] }) => r.els.map((e) => `${e.text ?? ''}|${e.description ?? ''}`).join('\n');
  // Screens whose list scan stopped at LONG_LIST_ROWS, and those of them whose list then proved to be a menu (read again
  // to the end, the new rows followed as rows of that menu).
  const listCut = new Map<ManifestScreen, number>();
  const rescanAsMenu = new Map<ManifestScreen, { menuOf: string; readTo: number }>();
  /** `menuOf`: the list is a menu read again after a cut; its first `readTo` pages were read before (nothing new there). */
  const scanBelow = async (screen: ManifestScreen, menuOf?: string, readTo = 0) => {
    if (!screen.scrollArea || screen.pages !== undefined) return;
    const area = screen.scrollArea;
    const seen = new Set([...screen.navigation.flatMap((n) => [n.label, ...(n.rows ?? []).map((r) => r.label)]), ...screen.notVisited.map((n) => n.label)].map((l) => (l.replace(/ \(\+\d+ similar rows\)$/, '').replace(SIMILAR_CONTROLS, ''))));
    // The kinds of control the screen has: a label with its numbers left out ("Navigate to year #").
    const kinds = new Set([...seen].map(baseLabel));
    let prev = await read();
    // Only the screen itself is scanned: a resumed run starts elsewhere, and rows of the screen in front would be filed
    // under this one. Not scanned now = scanned when a visit has brought the phone here.
    if (!isScreen(prev, screen)) return;
    let pages = 0;
    let quiet = 0;
    let oneListPages = 0;
    // What the advertisements read so far say: a sponsored card cut by a page is still known by its words on the next.
    let ads = candidateTaps(prev.els, opts.allowWritePaths).ads;
    for (let page = 1; page <= MAX_SCROLL_PAGES && !overBudget(); page++) {
      tick(`reading "${screen.title}" below the fold (page ${page})`);
      if (!(await swipePage(area, true))) break;
      const cur = await settle();
      if (!inApp(cur) || shows(cur) === shows(prev)) break;
      pages = page;
      const found = candidateTaps(cur.els, opts.allowWritePaths, ads);
      const { taps, unvisited } = found;
      ads = found.ads;
      // Rows of a list of options found below the fold (followed only with write paths): marked like the recorder's.
      const optionsBelow = choiceRows(cur.els);
      let added = 0;
      let routes = 0;
      // Routes of this page that joined a list already on the screen (more rows of one collapsed template).
      let joined = 0;
      const joinedTo = new Set<ManifestScreen['navigation'][number]>();
      for (const e of taps.flatMap((t) => [t.element, ...(t.siblings ?? [])])) {
        const label = labelOf(e);
        const locator = label ? locatorFor(e, p, cur.els) : null;
        if (!label || !locator || seen.has(label)) continue;
        // A row cut by the fold shows no words yet and was listed under its id, a generated one ("tx.<uuid>"); drawn in
        // full it has words. The same row was then listed twice, once under the raw id: the entry gets
        // its words, and the locator built from them.
        const idLabel = e.id && looksGeneratedId(e.id) ? e.id.slice(0, 60) : '';
        if (idLabel && label !== idLabel && seen.has(idLabel)) {
          const stale = [...screen.navigation.filter((n) => !n.leadsTo && !n.note), ...screen.navigation.flatMap((n) => [...(n.rows ?? []), ...(n.rowProbe?.rest ?? [])])].find((r) => r.label === idLabel);
          if (stale) { stale.label = label; stale.locator = locator; stale.scrollPage = page; seen.add(label); continue; }
        }
        seen.add(label); kinds.add(baseLabel(label)); added++; routes++;
        const tpl = e.inList || e.row ? rowTemplate(e) : undefined;
        const group = tpl ? screen.navigation.find((n) => n.template === tpl) : undefined;
        // A list already judged a menu: every row is a route of that menu.
        if (group && menuOf) screen.navigation.push({ label, locator, scrollPage: page, menuOf });
        else if (group) { (group.rows ??= []).push({ label, locator, scrollPage: page }); joined++; joinedTo.add(group); }
        else screen.navigation.push({ label, locator, scrollPage: page, ...(tpl ? { template: tpl } : {}), ...(hasWords(e) ? {} : { unlabeled: true as const }), ...(optionsBelow.has(e) ? { selects: true as const } : {}) });
      }
      const fresh: ManifestScreen['notVisited'] = [];
      // Controls that belong to an entry the first screenful already collapsed ("Go to year 2001 (+5 similar)"): they
      // raise that entry's count, and are not listed one by one beside it.
      const again: Array<{ entry: ManifestScreen['notVisited'][number]; label: string }> = [];
      for (const u of unvisited) {
        const label = labelOf(u.element);
        if (!label || seen.has(label) || fresh.some((n) => n.label === label) || again.some((a) => a.label === label)) continue;
        const entry = u.kind === 'action' || u.kind === 'unknown'
          ? screen.notVisited.find((n) => n.kind === u.kind && SIMILAR_CONTROLS.test(n.label) && baseLabel(n.label.replace(SIMILAR_CONTROLS, '')) === baseLabel(label))
          : undefined;
        if (entry) { again.push({ entry, label }); continue; }
        // As on the first screenful: a field by its id or caption, a drop-down never by the value it shows. A locator by
        // position counts only the fields this page shows, so a test could not scroll to it: none is kept then.
        const own = u.kind === 'input' ? fieldLocator(cur.els, u.element) : u.kind === 'choice' ? choiceLocator(cur.els, u.element) : locatorFor(u.element, p, cur.els);
        const loc = own && !own.value.startsWith('(//') ? own : null;
        const field = (u.kind === 'input' || u.kind === 'choice') && u.element.caption && u.element.caption !== label ? u.element.caption.slice(0, 60) : undefined;
        fresh.push({ label, kind: u.kind, reason: u.reason, ...(loc ? { locator: loc } : {}), ...(field ? { field } : {}), scrollPage: page });
      }
      // A page that adds no route and only controls of a kind the screen already has (the same label once its numbers
      // are left out) is more of one list the crawl does not tap: a date picker's year list was read to the end, 8 pages
      // and 78 "Navigate to year …" controls, for 7 minutes of a 30-minute run.
      // Only controls the crawl lists and leaves (kinds action and unknown): a field, a drop-down or a destructive control
      // is listed one by one, so a page of "Address line 2" fields is read on (the form's submit is further down).
      const more = fresh.length + again.length;
      if (!routes && more && fresh.every((n) => (n.kind === 'action' || n.kind === 'unknown') && kinds.has(baseLabel(n.label)))) {
        manifest.notes.push(`"${screen.title}": its list goes on with more controls like "${(fresh[0] ?? again[0]).label}" (${more} on page ${page}): more of the same, not read further.`);
        break;
      }
      for (const a of again) {
        seen.add(a.label); added++;
        a.entry.label = a.entry.label.replace(/ \(\+(\d+) similar\)$/, (_m, c: string) => ` (+${Number(c) + 1} similar)`);
      }
      for (const n of fresh) { seen.add(n.label); kinds.add(baseLabel(n.label)); added++; screen.notVisited.push(n); }
      // Two pages in a row that only add rows to a list already collapsed, once that list holds LONG_LIST_ROWS rows: a long
      // list of one kind (transactions, products). Its rows lead to one kind of screen, and two of them are probed; the
      // rest is not read (DAI Bank's Checking and card lists were read 8 pages deep, ~50 s each, and the 30-minute run
      // ended with routes left). A list the probe finds to be a menu keeps the rows read so far.
      const onlyRows = joined > 0 && joined === routes && fresh.length === 0;
      oneListPages = onlyRows ? oneListPages + 1 : 0;
      const longest = Math.max(0, ...[...joinedTo].map((g) => (g.rows?.length ?? 0) + 1));
      if (!menuOf && oneListPages >= 2 && longest >= LONG_LIST_ROWS) {
        const g = [...joinedTo][0];
        manifest.notes.push(`"${screen.title}": its list goes on with more rows like "${g.label.replace(/ \(\+\d+ similar rows\)$/, '')}" (${longest} read by page ${page}): rows of one list, not read further.`);
        listCut.set(screen, page);
        pages = page;
        break;
      }
      // Two pages with nothing new: the rest of the list repeats what was seen (an endless feed).
      quiet = added || page <= readTo ? 0 : quiet + 1;
      if (quiet >= 2) break;
      prev = cur;
    }
    screen.pages = pages;
    if (pages) await toTop(screen);
  };
  /** Back to the top of a scrolled list: swipe down until the screen stops changing (at most its pages + 2). */
  const toTop = async (screen: ManifestScreen): Promise<Read> => {
    let r: Read = { ...(await read()), settleMs: 0, settled: true };
    if (!screen.scrollArea || !screen.pages) return r;
    for (let i = 0; i < screen.pages + 2; i++) {
      if (!(await swipePage(screen.scrollArea, false))) return r;
      const next = await settle();
      if (shows(next) === shows(r)) return next;
      r = next;
    }
    return r;
  };

  /** To this screen, so the scan below the fold reads it and not the one in front (back first, else a relaunch). */
  const toScreen = async (screen: ManifestScreen) => {
    let at: Awaited<ReturnType<typeof read>> = await read();
    for (let i = 0; i < 3 && !isScreen(at, screen) && inApp(at); i++) at = await goBack();
    if (!isScreen(at, screen)) await relaunch(screen.path);
  };
  const visit = async (screen: ManifestScreen, depth: number): Promise<void> => {
    // A resumed run (or a map from a guided session) visits screens the phone is not on: go there first.
    if (screen.scrollArea && screen.pages === undefined) await toScreen(screen);
    await readOptions(screen);
    if (depth >= opts.maxDepth) {
      await scanBelow(screen);
      manifest.notes.push(`"${screen.title}": not explored further (depth limit ${opts.maxDepth})`);
      return;
    }
    // The screen's own actions (buttons, tabs, menu entries) first, list rows and rows below the fold after them: a long
    // list followed in screen order used the budget before the buttons under it were reached.
    // Cards that show a value (an account with its balance and masked number) count as rows: followed after the buttons.
    const listRow = (n: ManifestScreen['navigation'][number]) => !!(n.template || n.rowProbe || n.menuOf || n.scrollPage || n.card || (!n.tab && looksLikeCardLabel(n.label)));
    // Rows of a menu that change nothing, one after another: after NOOP_ROWS of them the rest of that menu is not tapped
    // (a long list judged a menu had all its rows followed, each staying put: 118 routes left at the end of a run).
    const noop = new Map<string, number>();
    // Replays of this screen's route in this visit (each a relaunch). A screen that never settles is replayed once at most.
    let replays = 0;
    const leaveUnstable = (why: string) => {
      const left = screen.navigation.filter((n) => !n.leadsTo && !n.note);
      for (const n of left) n.note = UNREACHED_NOTE;
      if (left.length) manifest.notes.push(`"${screen.title}" keeps changing (it never settled) and ${why}: after one replay of its route its remaining ${left.length} route(s) were not followed (a resume tries them again).`);
    };
    // An index over the live list: rows a menu adds while it is followed are reached in the same pass.
    for (const pass of [1, 2]) for (let k = -1; k < screen.navigation.length; k++) {
      const nav = k < 0 ? null : screen.navigation[k];
      // Between the passes: the list below the fold is read (up to MAX_SCROLL_PAGES pages), after the screen's own routes
      // (two transaction lists paged to page 8 took much of a 30-minute run before their screens' buttons).
      if (!nav) {
        if (pass === 2 && screen.scrollArea && screen.pages === undefined && !(stop = overBudget())) { await toScreen(screen); await scanBelow(screen); }
        if (stop) return;
        continue;
      }
      if (nav.leadsTo || nav.note) continue; // already followed (a resumed run, or the first pass)
      if (pass === 1 && listRow(nav)) continue;
      // Every way out of this route (a continue, the end) checks whether its list is a menu.
      let topped = false;
      try {
      if ((stop = overBudget())) return;
      if (!nav.locator) { nav.note = 'no stable locator: not tapped'; continue; }
      // The way back (Back / Close …) leads to the screen this one was reached from; the crawl leaves through it anyway
      // (goBack). Followed as a route, it landed on that screen still scrolled, which was then recorded as a new screen.
      if (screen.path.length && isBackRoute(nav.label, nav.locator.value)) { nav.note = 'the way back'; continue; }
      // The tab bar repeats on every screen it belongs to: followed from the start screen, a tab reached from another tab
      // chained the tabs into one deep path (DAI Bank: Move Money → Cards → More → Statements, while the home screen's own
      // Transfer and Bill Pay were never reached in 30 minutes).
      if (nav.tab && startScreen && screen !== startScreen && startScreen.navigation.some((n) => n.tab && baseLabel(n.label) === baseLabel(nav.label))) { nav.note = 'a tab: followed from the start screen'; continue; }
      const unsafe = unsafeStep({ label: nav.label, locator: nav.locator }, screen, opts.allowWritePaths);
      if (unsafe) { nav.note = `not tapped: ${unsafe}`; continue; }
      // Followed already from a screen of the same kind, and it reached a mapped screen: nothing new behind it.
      const covered = coveredByKind(manifest, screen, nav) ?? sameControlFollowed(manifest, screen, nav);
      if (covered) { nav.note = coveredNote(covered); continue; }
      let here: Awaited<ReturnType<typeof read>> = await read();
      // Back up the navigation stack first (cheap, and on iOS a relaunch can restore the app's last screen instead of the
      // start); relaunch and replay the route only if that fails.
      // Never Back from the start screen: nothing is behind it in the app, and on Android it leaves the app.
      const onStart = (r: Awaited<ReturnType<typeof read>>) => !!startScreen && (isScreen(r, startScreen) || screenTitle(r.els) === (startScreen.rawTitle ?? startScreen.title)
        || (p === 'ios' && inApp(r) && startShownById(r.els, startScreen.navigation)));
      for (let i = 0; i < 3 && !isScreen(here, screen) && inApp(here) && !onStart(here); i++) {
        here = await goBack();
      }
      if (!isScreen(here, screen)) {
        // A screen that never settles (a recorder, a live view) is not left by Back as it was reached, so every route on it
        // cost a relaunch and a replay (minutes of "relaunching the app to replay …"): one replay, then the rest is left.
        if (screen.unstable && screen.path.length && replays >= 1) { leaveUnstable('Back did not return to it'); return; }
        replays++;
        const back = await relaunch(screen.path);
        // A start screen with live content (a map, a feed) shows other rows after a relaunch: with the app in front and
        // the same title, it is the start screen.
        // On Android a relaunch opens the app's start activity: the same activity in front is the start screen, even when
        // its title is live content too (Google Maps titles it with a place name: "Slough", then "Farnham Common").
        const sameStart = !!back && screen.path.length === 0 && inApp(back) && (screenTitle(back.els) === (screen.rawTitle ?? screen.title)
          || (p === 'android' && !!back.fg && back.fg === screen.foreground)
          // iOS: the start list read while still being drawn is titled by its first row and shows part of its labels;
          // the routes' accessibility ids are on screen all the same.
          || (p === 'ios' && startShownById(back.els, screen.navigation)));
        if (!back || !(isScreen(back, screen) || sameStart)) {
          // Say what WAS on screen: a launcher or another app in front points at the device, not the route.
          if (back && !inApp(back)) appLost++;
          if (appLost >= 2) { stop = `the app keeps leaving the front on ${manifest.device.name} (${back?.pkg} was in front): it may crash there; try another device`; return; }
          const shown = back ? new Set(navLabels(back.els).map(baseLabel)) : new Set<string>();
          const shared = screen.navigation.filter((n) => shown.has(baseLabel(n.label))).length;
          const saw = back ? `${screenTitle(back.els)}${back.pkg && back.pkg !== target.appId ? ` in ${back.pkg}` : ''}, with ${shared} of this screen's ${screen.navigation.length} routes among its ${shown.size}${shown.size ? ` (e.g. ${[...shown].slice(0, 2).join("; ")})` : ""}` : 'a step of the route was not found';
          manifest.notes.push(`"${screen.title}" could not be reached again${resuming ? ' by its stored route' : ''} (after a relaunch the phone showed: ${saw}); its remaining taps were skipped`);
          // A screen that never settles is not replayed again for each of its routes: they are marked at once.
          if (resuming || screen.unstable) for (const n of screen.navigation) if (!n.leadsTo && !n.note) n.note = UNREACHED_NOTE;
          return;
        }
        here = back;
      }
      // The screen as it is now: a stored route (a map made before options were recognised, or by another rule set) that
      // is a row of a list of options with one selected is not tapped read-only. Three such rows were tapped on a
      // preferences screen and the phone was left with another setting.
      if (!opts.allowWritePaths) {
        const at = nav.locator.value;
        if ([...choiceRows(here.els)].some((e) => locatorFor(e, p, here.els)?.value === at)) {
          nav.note = 'not tapped: it selects an option in a list of options (a setting changes; write paths not allowed for this session)';
          continue;
        }
      }
      tick(`following "${nav.label}" on "${screen.title}"`);
      const next = await tapBy(nav.locator, here.sig, nav.scrollPage ? { page: nav.scrollPage, area: screen.scrollArea } : undefined);
      if (!next) { nav.note = lastTapError ? `the tap was refused (${lastTapError})` : 'not found when tapped'; continue; }
      nav.settleMs = next.settleMs;
      if (!next.settled) nav.note = `the screen kept changing for ${Math.round(next.settleMs / 1000)} s (animation or endless loader): recorded as it was then`;
      const crashed = crashDialog(next.els);
      if (crashed) {
        nav.note = `crashes the app ("${crashed}"): not followed`;
        manifest.notes.push(`Tapping "${nav.label}" on "${screen.title}" crashed the app ("${crashed}").`);
        await appControl(h, 'terminate', target.appId).catch(() => undefined);
        await relaunch(screen.path);
        continue;
      }
      if (next.pkg && next.pkg !== target.appId) {
        nav.note = `opens another app (${next.pkg}): not followed`;
        // Back first: a relaunch can leave the other app in front.
        let back: Read | null = null;
        for (let i = 0; i < 2; i++) {
          back = await goBack();
          if (inApp(back)) break;
        }
        if (!back || !inApp(back) || !isScreen(back, screen)) await relaunch(screen.path);
        continue;
      }
      // A system picker or sheet inside the app's window is not the app: recorded on the control, closed, never mapped.
      const picker = systemPicker(next.els, p);
      if (picker) {
        nav.note = `opens the system ${picker}: not mapped`;
        const closed = await goBack();
        if (systemPicker(closed.els, p) || !isScreen(closed, screen)) await relaunch(screen.path);
        continue;
      }
      // A link to another site: recorded, not followed (the crawl maps the app, not the web).
      const site = pageHost(next.els);
      const domains = rec.domains();
      if (site && domains && !hostAllowed(site, domains)) {
        nav.note = `opens ${site}: outside the allowed domains (${domains.join(', ')}), not followed`;
        await goBack();
        continue;
      }
      // A tap that typed into a field (an on-screen key the word rules do not know, a "use maximum" button) made a state of
      // this screen, not a screen of its own: a decimal-point key left "0." in an amount field and the result was recorded
      // as "<title> (Decimal point .)", with flows of its own. The crawl never types: the route is noted, so no later run
      // taps it, and the app is relaunched so nothing typed stays in the form (a filled form can enable its submit).
      const typed = screenTitle(next.els) === screenTitle(here.els) ? typedInto(here.els, next.els) : null;
      if (typed) {
        nav.note = `types into the field "${typed.field}": not tapped again (the crawl never types)`;
        manifest.notes.push(`Tapping "${nav.label}" on "${screen.title}" typed into the field "${typed.field}"${typed.shows ? ` (it then showed "${typed.shows}")` : ''}: a state of that screen, not a screen of its own. The app was relaunched so nothing typed stays, and the control is not tapped again.`);
        await relaunch(screen.path);
        continue;
      }
      if (isScreen(next, screen)) {
        nav.note = 'stays on this screen';
        // A tap that stays put can still have written ("Add to Library" became "In Your Library").
        sawChange(nav, screen, here, next);
        continue;
      }
      // A tap that only scrolled the list (a row low on the screen) stays on this screen too; the list goes back to the
      // top so the next route starts where this one did.
      if (scrolledView(here.els, next.els)) {
        nav.note = 'stays on this screen';
        sawChange(nav, screen, here, next);
        if (screen.scrollArea) await toTop(screen).catch(() => undefined);
        continue;
      }
      // An unlabelled control (a drop-down arrow, a menu button) that leaves the same screen title opened a STATE of this
      // screen, not a screen of its own.
      if (nav.unlabeled && screenTitle(next.els) === (screen.rawTitle ?? screen.title)) {
        nav.note = 'opens a state of this screen (a drop-down or menu), not a screen of its own';
        await goBack();
        continue;
      }
      // A control that shows or hides content ("Show full number", "Expand", "See more") that leaves the same title shows
      // this screen in another display state, not a screen of its own (one was recorded as "<title> (Show full number)"
      // and a dozen taps were spent there). Back would leave the screen: nothing to undo.
      if (isDisplayToggle(nav.label) && screenTitle(next.els) === (screen.rawTitle ?? screen.title)) {
        nav.note = 'shows or hides content on this screen, not a screen of its own';
        sawChange(nav, screen, here, next);
        continue;
      }
      const seen = known(next);
      if (seen) { nav.leadsTo = seen.title; }
      else {
        const child = record(next, [...screen.path, { label: nav.label, locator: nav.locator, ...(nav.scrollPage ? { scrollPage: nav.scrollPage } : {}), ...(nav.once ? { once: true as const } : {}) }]);
        nav.leadsTo = child.title;
        // A screen reached through a list row is content (an article, a product, a message): it is explored after the
        // app's structure, nearest the start screen first, so a chain of linked content cannot use up the budget
        // before the tabs and menus are mapped. Structure (tabs, menus, buttons) is followed at once.
        if (nav.template || nav.rowProbe) deferred.push(child);
        else {
          await visit(child, depth + 1);
          if (stop) return;
        }
      }
      let back = await goBack();
      // A route below the fold leaves the list scrolled: back to the top before comparing or tapping the next route.
      if (nav.scrollPage && inApp(back)) { back = await toTop(screen); topped = true; }
      if (inApp(back) && isScreen(back, screen)) sawChange(nav, screen, here, back);
      } finally {
        if (!stop && nav.scrollPage && !topped) await toTop(screen).catch(() => undefined);
        // Rows of one list that stay on the screen, one after another: keyed by the menu, else the row template (the first
        // row and its probes), else the list below the fold. A list's rows that each stayed put were all probed with no note.
        const list = nav.menuOf ? `menu:${nav.menuOf}` : nav.template ? `row:${nav.template}` : nav.scrollPage ? 'scroll' : undefined;
        if (!stop && list) {
          const n = nav.leadsTo ? 0 : nav.note === 'stays on this screen' ? (noop.get(list) ?? 0) + 1 : noop.get(list) ?? 0;
          noop.set(list, n);
          if (n === NOOP_ROWS) {
            const same = (x: ManifestScreen['navigation'][number]) => (nav.menuOf ? x.menuOf === nav.menuOf : nav.template ? !x.menuOf && x.template === nav.template : !x.menuOf && !x.template && !!x.scrollPage);
            const left = screen.navigation.filter((x) => x !== nav && same(x) && !x.leadsTo && !x.note);
            for (const x of left) x.note = `not tapped: the ${NOOP_ROWS} rows of this list before it stayed on this screen`;
            // Rows not yet probed or listed (collapsed into this one) are not tapped either.
            const unprobed = (nav.rowProbe?.rest.length ?? 0) + (nav.rows?.length ?? 0);
            delete nav.rowProbe; delete nav.rows;
            const count = left.length + unprobed;
            if (count) manifest.notes.push(`"${screen.title}": ${NOOP_ROWS} rows of its list in a row stayed on the screen (they change something in place, not a screen of their own): the other ${count} were not tapped.`);
          }
        }
        if (!stop) expandMenu(nav, screen);
        if (!stop) menuOfOneKind(nav, screen);
        const asMenu = rescanAsMenu.get(screen);
        if (asMenu !== undefined && !stop && !(stop = overBudget())) {
          rescanAsMenu.delete(screen);
          // The "not read further" note no longer holds: the list is read to its end now.
          manifest.notes = manifest.notes.filter((t) => !t.startsWith(`"${screen.title}": its list goes on with more rows like `));
          delete screen.pages;
          // Inside the route's finally: a failure here must not hide the route's own error.
          try { await toScreen(screen); await scanBelow(screen, asMenu.menuOf, asMenu.readTo); } catch { screen.pages ??= 0; }
        }
        if (!stop) tick(`"${nav.label.slice(0, 60)}" on "${screen.title}": ${nav.leadsTo ? `leads to "${nav.leadsTo}"` : nav.note ?? 'followed'}`);
      }
    }
  };
  /**
   * The same screen before a route and after it: a change that points at a write (dataChange) is recorded on the route,
   * in the manifest's dataChanges and in the notes. Read-only runs never follow that route again (unsafeStep), nor replay
   * it on a resume. Word lists cannot name every control that writes; this catches the ones they miss by their effect.
   */
  /**
   * Rows of one list template are collapsed to the first: in a list of products or transactions they all lead to the
   * same kind of screen. In a MENU each row leads somewhere else.
   * After the first row, the second is followed; if it reaches another kind of screen than the first
   * (screens of one template match each other), the list is a menu and every row is followed.
   */
  const expandMenu = (nav: ManifestScreen['navigation'][number], screen: ManifestScreen) => {
    const at = screen.navigation.indexOf(nav);
    // The first row may open another app or stay put: the
    // second row is probed all the same; a screen it reaches that the first did not reach means a menu.
    if (nav.rows?.length && (nav.leadsTo || nav.note)) {
      const [second, ...rest] = nav.rows;
      delete nav.rows;
      // The probe carries the list's template: rows of one list that stay put are counted together (NOOP_ROWS).
      screen.navigation.splice(at + 1, 0, { label: second.label, locator: second.locator, ...(second.scrollPage ? { scrollPage: second.scrollPage } : {}), ...(nav.template ? { template: nav.template } : {}), ...(nav.selects ? { selects: true as const } : {}), rowProbe: { first: nav.leadsTo ?? '', rest } });
    } else if (nav.rowProbe) {
      const { first, rest } = nav.rowProbe;
      const probes = nav.rowProbe.probes ?? 1;
      delete nav.rowProbe;
      // A probe row that opened another app or stayed put tells nothing: the next row is probed, up to three in all
      // (a menu's first rows can open other apps).
      if (!nav.leadsTo && rest.length && probes < 3) {
        const [next, ...more] = rest;
        screen.navigation.splice(at + 1, 0, { label: next.label, locator: next.locator, ...(next.scrollPage ? { scrollPage: next.scrollPage } : {}), ...(nav.template ? { template: nav.template } : {}), ...(nav.selects ? { selects: true as const } : {}), rowProbe: { first, rest: more, probes: probes + 1 } });
        return;
      }
      // Another kind of screen than the first row's: a menu. Screens of one template differ in title (each transaction's
      // detail screen carries its merchant), so the kind is judged by structure (sameKindOfScreen).
      const byTitle = (t: string) => manifest.screens.find((x) => x.title === t);
      const a = byTitle(first), b = nav.leadsTo ? byTitle(nav.leadsTo) : undefined;
      const sameKind = !!a && !!b && (a === b || sameKindOfScreen(a, b));
      if (nav.leadsTo && nav.leadsTo !== first && rest.length && !sameKind) {
        screen.navigation.splice(at + 1, 0, ...rest.map((r) => ({ label: r.label, locator: r.locator, ...(r.scrollPage ? { scrollPage: r.scrollPage } : {}), ...(nav.selects ? { selects: true as const } : {}), menuOf: first || nav.label })));
        manifest.notes.push(`"${screen.title}": its list is a menu ("${nav.label}" leads elsewhere than the first row): every row is followed.`);
        // Its scan stopped as at a long list of one kind: the rest of the menu is read now.
        const cutAt = listCut.get(screen);
        if (cutAt !== undefined) { listCut.delete(screen); rescanAsMenu.set(screen, { menuOf: first || nav.label, readTo: cutAt }); }
      }
    }
  };

  /**
   * A list judged a menu whose rows lead to screens of one kind is a list after all: a list of transactions whose first
   * row (a pending one) opened a detail screen unlike the second's had every row followed, 17 detail screens of one kind
   * in a budget of 40, and whole areas of the app were never opened. Once SAME_KIND_ROWS followed rows of the list have
   * led to screens of one kind, the rows not yet followed are left, with a note.
   */
  const menuOfOneKind = (nav: ManifestScreen['navigation'][number], screen: ManifestScreen) => {
    if (!nav.menuOf || !nav.leadsTo) return;
    const byTitle = (t?: string) => (t ? manifest.screens.find((x) => x.title === t) : undefined);
    const mine = byTitle(nav.leadsTo);
    if (!mine) return;
    // The rows of this list: its first row and the probes (they carry the list's template), and the rows the menu added.
    const firstRow = screen.navigation.find((n) => !!n.template && !n.menuOf && (n.leadsTo === nav.menuOf || n.label === nav.menuOf));
    const rows = screen.navigation.filter((n) => n.leadsTo && (n.menuOf === nav.menuOf || (!!firstRow && !n.menuOf && n.template === firstRow.template)));
    const alike = rows.map((n) => byTitle(n.leadsTo)).filter((x): x is ManifestScreen => !!x && (x === mine || sameKindOfScreen(x, mine)));
    if (alike.length < SAME_KIND_ROWS) return;
    const left = screen.navigation.filter((n) => n.menuOf === nav.menuOf && !n.leadsTo && !n.note);
    if (!left.length) return;
    for (const n of left) n.note = `not tapped: a row of a list (${SAME_KIND_ROWS} rows of it led to screens of one kind)`;
    manifest.notes.push(`"${screen.title}": ${SAME_KIND_ROWS} rows of its list led to screens of one kind (${[...new Set(alike.map((x) => `"${x.title}"`))].slice(0, 3).join(', ')}): the other ${left.length} are rows of that list and were not followed.`);
  };

  try {
    if (target.installed) {
      // The app is not installed by the session: check it is on this phone, read its version, then launch it.
      if (p === 'android' && session.sessionFormat !== 'w3c') {
        // The Appium Grid runs no shell: the app is launched, and the in-front check below tells whether it is there.
        manifest.notes.push('On the Appium Grid the installed version cannot be read from the phone: the manifest names no version.');
      } else if (p === 'android') {
        const where = await adbShell(h, 'pm', ['path', target.appId], 20_000).catch(() => '');
        if (!/package:/.test(where)) {
          manifest.stoppedBecause = `the app (${target.appId}) is not installed on ${manifest.device.name}: choose a phone that has it (deviceQuery), or upload the app to the repository so the session installs it`;
          return manifest;
        }
        const v = versionFromDumpsys(await adbShell(h, 'dumpsys', ['package', target.appId], 30_000).catch(() => ''));
        if (v) {
          if (target.version && target.version !== v) manifest.notes.push(`Version ${target.version} was named; the phone has ${v}, which is what was explored.`);
          manifest.app.version = v;
        }
      } else if (session.sessionFormat === 'w3c') {
        // iOS on Appium Server: the phone's app lists (mobile: listApps, user then system apps) hold its version. Only
        // mobile: isAppInstalled saying no stops the run; any other failure leaves the version unnamed.
        try {
          const v = await installedAppVersion(h, target.appId);
          if (v.name) {
            if (target.version && target.version !== v.name) manifest.notes.push(`Version ${target.version} was named; the phone has ${v.name}, which is what was explored.`);
            manifest.app.version = v.name;
          }
        } catch (e) {
          if (/is not installed on this iPhone/.test((e as Error).message)) {
            manifest.stoppedBecause = `the app (${target.appId}) is not installed on ${manifest.device.name}: choose a phone that has it (deviceQuery), or upload the app to the repository so the session installs it`;
            return manifest;
          }
          if (!target.version) manifest.notes.push(`The installed version could not be read from the iPhone (${(e as Error).message}): the manifest names no version.`);
        }
      } else if (!target.version) manifest.notes.push('The installed version could not be read from the iPhone on the Appium Grid: the manifest names no version.');
      await launchApp(h, target.appId, target.activity).catch(() => undefined);
    } else if (p === 'android' && session.sessionFormat === 'w3c' && (target.appReleaseVersion || target.appBuildVersion)) {
      // The build on the phone must be the build named: never map one build under another's name.
      const on = installedVersion(await adbShell(h, 'dumpsys', ['package', target.appId], 30_000).catch(() => ''));
      const wrong = (target.appReleaseVersion && on.name && on.name !== target.appReleaseVersion) || (target.appBuildVersion && on.code && on.code !== target.appBuildVersion);
      if (wrong) {
        manifest.stoppedBecause = `the phone runs ${target.appId} version ${on.name ?? '?'} (build ${on.code ?? '?'}), not the requested ${target.appReleaseVersion ?? '?'} (build ${target.appBuildVersion ?? '?'}): the session did not install the requested build, so nothing was mapped. Try again, or another phone (deviceQuery)`;
        return manifest;
      }
    }
    let first: Awaited<ReturnType<typeof read>> = await settle(SETTLE_LAUNCH_MS);
    // The app must be in front before anything is recorded (a phone can show its launcher at the
    // start). Launch it once more; if it is still not in front, stop rather than map another app.
    if (!inApp(first)) {
      const crashed = crashDialog(first.els);
      manifest.notes.push(crashed ? `At the start the phone showed "${crashed}"; the app was launched again.` : `At the start ${first.pkg} was in front, not the app; it was launched again.`);
      if (crashed) await appControl(h, 'terminate', target.appId).catch(() => undefined);
      first = await launchInFront();
      if (!inApp(first)) {
        const again = crashDialog(first.els);
        manifest.stoppedBecause = again
          ? `the app crashed on ${manifest.device.name} ("${again}")${manifest.app.version ? ` with version ${manifest.app.version}` : ''}: try another phone or another build`
          : target.installed && session.sessionFormat !== 'w3c'
            ? `the app (${target.appId}) did not come to the front (${first.pkg} stayed in front): it may not be installed on ${manifest.device.name}; choose a phone that has it (deviceQuery), or upload the app to the repository`
            : `the app did not come to the front (${first.pkg} stayed in front): it may have crashed at start; try another device`;
        return manifest;
      }
    }
    // An app that opens on a prompt with nothing safe to tap (one that offers only options and
    // Save) is closed with Android's back, at most twice, and the crawl starts from what is underneath. A screen
    // still loading (a blank splash) is waited for first; a login screen is never backed out of. This runs BEFORE the login
    // check: an app on a blank splash must not be backed out of, or its login screen is recorded as
    // the start screen without being recognised.
    const backOffPrompts = async () => {
      if (resuming || p !== 'android') return;
      for (let i = 0; i < 2 && !loginParts(first.els) && !candidateTaps(first.els, opts.allowWritePaths).taps.length; i++) {
        const later = await settle(SETTLE_LAUNCH_MS);
        if (inApp(later) && later.sig !== first.sig) { first = later; continue; }
        const promptTitle = screenTitle(first.els);
        const under = await goBack();
        if (!inApp(under) || under.sig === first.sig) break;
        manifest.notes.push(`The app opened on "${promptTitle}" with nothing safe to tap; it was closed with Back.`);
        first = under;
      }
    };
    await backOffPrompts();
    let login: ManifestScreen['login'] | undefined;
    if (loginParts(first.els)) {
      if (opts.login && await doLogin(first.els)) {
        if (!known(first)) record(first, [], 'done');
        login = 'done';
        first = await settle();
        if (!inApp(first)) {
          manifest.notes.push(`After the login ${first.pkg} was in front, not the app; it was launched again.`);
          first = await launchInFront();
          if (inApp(first) && loginParts(first.els)) { await doLogin(first.els); first = await settle(); }
          if (!inApp(first)) {
            manifest.stoppedBecause = `the app does not stay in front on ${manifest.device.name} (after the login ${first.pkg} was in front): it may crash there; try another device`;
            return manifest;
          }
        }
        if (loginParts(first.els)) manifest.notes.push(`The test login (${opts.login.source}) did not get past the login screen: ${loginProblem || loginMessage(first.els) || 'the app stayed on the login screen with no message (a wrong user name or password, or the app refused the login)'}. Check it.`);
        else await backOffPrompts();
      } else {
        if (!known(first)) record(first, [], 'needed');
        if (opts.login) {
          // A login WAS given: asking for one would send the user to fix the wrong thing.
          manifest.stoppedBecause = `a login screen: the test login (${opts.login.source}) could not be entered, because the user name or password field was not found again by its locator`;
          manifest.notes.push(`The test login (${opts.login.source}) was not typed: its fields could not be found on the login screen. This is a defect of the exploration, not of the login.`);
        } else {
          manifest.stoppedBecause = 'a login screen: the app could not be explored past it without a test login';
          manifest.notes.push('Give a test login to explore past the login screen (the login is read by the server, never typed through the chat).');
        }
        return manifest;
      }
    }
    try {
    const root = known(first) ?? record(first, []);
    startScreen = root;
    if (login === 'done' && root.path.length === 0) root.path = [];
    if (resuming) {
      // Continue every screen that still has routes to follow, nearest the start screen first.
      // Not the login screen: it is only shown logged out, and its controls are the login form.
      const open = manifest.screens.filter((x) => !x.login && !x.noRoute && x.navigation.some((n) => n.locator && !n.leadsTo && !n.note)).sort((x, y) => x.path.length - y.path.length);
      for (const scr of open) { await visit(scr, scr.path.length); if (stop) break; }
    } else await visit(root, 0);
    await visitDeferred();
    } catch (e) {
      // A phone that stops responding mid-run (connection drops, page-source timeouts) must not lose what was mapped:
      // it is kept and saved; the resume goes to another phone.
      if (signal.aborted || manifest.screens.length <= screensAtStart) throw e;
      const msg = (e as Error).message;
      if (e instanceof AppNotInFrontError) {
        manifest.notes.push(`The run ended early on ${manifest.device.name}: the app did not come to the front after a relaunch (the phone showed ${e.shown}). A resume uses another phone.`);
        stop = `the app did not come to the front on ${manifest.device.name} after a relaunch, after ${manifest.screens.length} screen(s); what was mapped is kept, and resumeFrom continues on another phone`;
      } else if (/is not running|possibly crashed|has crashed|keeps stopping|has stopped/i.test(msg)) {
        // The app crashed. It may be the app's problem, but the same phone can make it crash again (seen on iOS), so a
        // resume prefers another phone; a deviceQuery on the resume still picks the phone.
        manifest.notes.push(`The run ended early on ${manifest.device.name}: the app stopped running (it may have crashed) after ${manifest.screens.length} screen(s). A resume uses another phone. Driver message: ${clipAtWord(msg, 300)}`);
        stop = `the app stopped running (it may have crashed) on ${manifest.device.name} after ${manifest.screens.length} screen(s); what was mapped is kept, and resumeFrom continues on another phone`;
      } else {
        manifest.notes.push(`The run ended early on ${manifest.device.name}: ${msg}. The phone did not respond; a resume uses another phone.`);
        stop = `the phone did not respond after ${manifest.screens.length} screen(s) (${clipAtWord(msg, 120)}); what was mapped is kept, and resumeFrom continues on another phone`;
      }
    }
    if (stop) manifest.stoppedBecause = stop;
    return manifest;
  } finally {
    const pending = resumableRoutes(manifest);
    if (pending.length) manifest.frontier = pending;
    // "Finished" only when nothing was left behind: a run that skipped routes must not say "every reachable screen … was visited"
    // while routes were never tried.
    const unreached = manifest.notes.filter((n) => /could not be reached again/.test(n)).length;
    if (!stop && pending.length && manifest.stoppedBecause.startsWith('finished')) {
      manifest.stoppedBecause = `stopped short: ${pending.length} route(s) were not followed${unreached ? ` (${unreached} screen(s) could not be reached again after a relaunch)` : ''}${manifest.notes.some((n) => /depth limit/.test(n)) ? ' or lie beyond the depth limit' : ''}; they are listed in frontier, and resumeFrom follows them`;
    }
    if (settleTimes.length) {
      const sorted = [...settleTimes].sort((x, y) => x - y);
      manifest.timing = { transitions: sorted.length, medianSettleMs: sorted[Math.floor(sorted.length / 2)], slowestSettleMs: sorted[sorted.length - 1], unstable: unstableCount };
    }
    // Each run re-adds what it sees (the version note, an answered system dialog): a map resumed twice listed them 3 times.
    manifest.notes = [...new Set(manifest.notes)];
    // The stop reason is shown as the run's status: no e-mail address in it (screen titles can hold one).
    manifest.stoppedBecause = maskEmails(manifest.stoppedBecause);
    manifest.finishedAt = new Date().toISOString();
    await quitInspectionSession(h).catch(() => undefined);
  }
}
