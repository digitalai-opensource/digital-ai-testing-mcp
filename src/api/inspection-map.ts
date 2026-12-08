/**
 * Guided inspection sessions record a map as the user directs the agent: the same kind of map the
 * automatic exploration writes (map-recorder.ts), so the flows, test generation and comparison tools work on either, and
 * a later session does not start over. Recording is passive: the screen is read AFTER each action that can change it,
 * and that read is the screen "before" the next tap as long as no other command reached the phone in between, so a
 * tap is not held up by a read of its own. The read after an action runs in the BACKGROUND (recordAfterAction): the
 * tool answers at once, and the recorder's work is done one piece at a time, in order, so the next tap, a typed text
 * and the end of the session wait for it (inspectionMapIdle). A session's map is of ONE app: when another app is
 * launched, recording stops and the answer says so.
 *  - A tap on an element: the route from the screen before to the screen after, with the BEST locator for the tapped
 *    control (found on the screen by its rectangle), not the agent's raw selector. `by: 'user'`.
 *  - A tap by coordinates, Back, launching the app: the screen reached, with no route (a coordinate is never a route).
 *  - Coming back to a screen: compared with how it was left; a change marks the route the user took there as a write
 *    (`changedData` + `userWrite`), which an automatic run never replays.
 * Typed values are never recorded. MCP_INSPECTION_MAP=off turns recording off.
 */
import { getElementRect, getForegroundActivity, getForegroundBundleId, getForegroundPackage, getPageSource, screenCommandCount } from './webdriver.js';
import { createRecorder, fieldLocator, labelOf, type MapRecorder, type ScreenRead } from './map-recorder.js';
import { candidateTaps, crashDialog, onboardingContinue, isLoginSubmitLabel, locatorFor, loginParts, parseScreen, screenSignature, screenTitle, type ExplorePlatform, type ScreenElement } from '../utils/app-exploration.js';
import type { Manifest, ManifestScreen, ManifestStep } from './app-crawl.js';

interface GuidedMap {
  id: string;
  /** Element taps already in the map when the session began: a session that adds fewer than two saves no map. */
  startTaps: number;
  platform: ExplorePlatform;
  rec: MapRecorder;
  /** The app under test: from the session's app, launch_app, or the first app seen in front that is not a launcher. */
  appId: string | null;
  /** The mapped screen the phone showed last. */
  at?: ManifestScreen;
  /** How each screen looked when the user last left it (for the change guard), and the route they left by. */
  leftAs: Map<ManifestScreen, { els: ScreenElement[]; route: ManifestScreen['navigation'][number] }>;
  /** What the user typed this session (memory only, never saved): a field showing it is recorded by its caption instead. */
  typed: Set<string>;
  /** The recorder's last read, the count of screen-changing commands then, and when: the screen before the next tap. */
  last?: { read: ScreenRead; commands: number; at: number };
  /** Why recording stopped (another app was launched in the session), and the alert not yet given to the user. */
  stopped?: string;
  alert?: string;
  /** The recorder's work, one piece after the other (a read after an action, the look-up before a tap). */
  busy: Promise<unknown>;
  /** The line of an action recorded in the background, not yet shown to the agent. */
  unreported?: string;
  /** The session asked for a map (it continues one: mapFrom). */
  asked: boolean;
  /** Apps already said to be in front instead of the app (each is said once). */
  notedAway: Set<string>;
}

/**
 * Whether the map's warnings (another app in front, recording stopped) belong in the session's answers: the session asked
 * for a map (mapFrom), or it has walked the app by tapping an element. A session that only launches an app and presses
 * keys records quietly: warnings about a map nobody is making are noise.
 */
const mapVisible = (m: GuidedMap) => m.asked || m.rec.manifest.taps > m.startTaps;

/** Runs a piece of the recorder's work after the ones already under way, whatever their outcome. */
function inOrder<T>(m: GuidedMap, work: () => Promise<T>): Promise<T> {
  const p = m.busy.then(work, work);
  m.busy = p.catch(() => undefined);
  return p;
}

/**
 * Resolves when the recorder has nothing under way for this session. Awaited before a text is typed (a read must never
 * catch a half-typed value) and before the session ends (the last screen is still being read).
 */
export async function inspectionMapIdle(handle: string): Promise<void> {
  await maps.get(handle)?.busy;
}

/** A read older than this is taken again before a tap: a screen can change by itself (a list that loads, a carousel). */
const LAST_READ_MS = 10_000;
/** After an action the screen is read until two reads match, at most this long. */
const SETTLE_MS = 3_000;
const SETTLE_POLL_MS = 400;

const maps = new Map<string, GuidedMap>();
const LAUNCHERS = /launcher|springboard|com\.android\.systemui|com\.google\.android\.apps\.nexuslauncher/i;

export const inspectionMapEnabled = (env: NodeJS.ProcessEnv = process.env) => !/^(off|false|0|no)$/i.test(env.MCP_INSPECTION_MAP?.trim() ?? '');

const newId = () => `map-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Opens a map for a new inspection session. `appId` when the session names its app. */
export function openInspectionMap(handle: string, a: { platform: ExplorePlatform; appId?: string | null; device: Manifest['device']; app?: string; activity?: string; continueMap?: { id: string; manifest: Manifest } }): void {
  if (!inspectionMapEnabled()) return;
  // Continuing a map (from an exploration or an earlier guided session): its screens are known and new ones extend it, but
  // it is saved as a NEW map that names the one it came from. A session (a reproduction, a look) never changes a map the
  // user's tests come from; that map changes only through an approved repair or an exploration resume.
  const cont = a.continueMap;
  const manifest: Manifest = cont ? {
    ...structuredClone(cont.manifest), device: a.device, runs: (cont.manifest.runs ?? 1) + 1,
    source: cont.manifest.source === 'inspection' ? 'inspection' : 'both', continuedFrom: cont.id,
    stoppedBecause: `a guided session that started from map ${cont.id}`,
    startedAt: new Date().toISOString(), acceptedFlows: undefined, dataChanges: undefined,
  } : {
    // A session that installed the app from the repository (its app capability) is a repository map: tests from it install
    // the app too. Without one, the app was already on the phone, so tests from such a map
    // must not install it.
    app: { platform: a.platform, appId: a.appId ?? '', ...(a.activity ? { activity: a.activity } : {}), ...(a.app?.startsWith('cloud:') ? { appRef: a.app, source: 'repository' as const } : { source: 'installed' as const }) },
    device: a.device,
    startedAt: new Date().toISOString(),
    stoppedBecause: 'a guided session: the screens the user went through',
    screens: [], taps: 0, notes: [], runs: 1, source: 'inspection',
    // Read-only classification: the map lists writes as writes, so a later automatic run from it stays read-only.
    settings: { allowWritePaths: false, maxDepth: 6 },
  };
  const m: GuidedMap = { id: newId(), startTaps: manifest.taps, platform: a.platform, appId: a.appId ?? cont?.manifest.app.appId ?? null, leftAs: new Map(), typed: new Set(), busy: Promise.resolve(), rec: undefined as unknown as MapRecorder, asked: !!cont, notedAway: new Set() };
  m.rec = createRecorder({
    manifest, platform: a.platform, allowWritePaths: false, domains: null,
    inApp: (r) => !!m.appId && (!r.pkg || r.pkg === m.appId) && !(r.els && crashDialog(r.els)),
    crashText: (els) => crashDialog(els),
  });
  maps.set(handle, m);
}

/**
 * The app the session works on (launch_app names it). A map is of one app: launching ANOTHER app once screens are
 * mapped stops the recording (the screens of two apps under one app's name would give tests and a resume the wrong
 * app). What was mapped is kept and saved when the session stops, and the next answer tells the user.
 */
export function setInspectionApp(handle: string, appId: string, activity?: string): void {
  const m = maps.get(handle);
  if (!m || m.stopped) return;
  const mapped = m.rec.manifest.app.appId;
  if (mapped && mapped !== appId) {
    const n = m.rec.manifest.screens.length;
    if (n) {
      m.stopped = `Recording stopped when ${appId} was launched in the session: this map covers ${mapped} only.`;
      m.rec.manifest.notes.push(m.stopped);
      // Said once, and only in a session whose map is shown (see mapVisible).
      if (mapVisible(m)) m.alert = `Map: RECORDING STOPPED. This session's map is of ${mapped} (${n} screen${n === 1 ? '' : 's'}), and ${appId} was launched: one map holds one app. The ${mapped} map is kept and saved when the session stops; nothing of ${appId} is mapped. Tell the user, and to map ${appId} start a new session for it.`;
      return;
    }
    // Nothing mapped yet: the session simply works on the app launched now.
    m.rec.manifest.app.appId = appId;
    delete m.rec.manifest.app.activity;
  }
  m.appId = appId;
  if (!m.rec.manifest.app.appId) m.rec.manifest.app.appId = appId;
  if (activity && !m.rec.manifest.app.activity && m.rec.manifest.app.appId === appId) m.rec.manifest.app.activity = activity;
}

/** One read of the screen: the page source and the app in front, asked for together. Remembered as the last read. */
async function readOnce(handle: string, m: GuidedMap): Promise<ScreenRead> {
  const commandsBefore = screenCommandCount(handle);
  const [xml, fg, pkg] = await Promise.all([
    getPageSource(handle),
    m.platform === 'android' ? getForegroundActivity(handle).catch(() => null) : null,
    (m.platform === 'android' ? getForegroundPackage(handle) : getForegroundBundleId(handle)).catch(() => null),
  ]);
  const els = scrubTyped(m, parseScreen(xml, m.platform, { keepSystemUi: pkg === 'com.android.systemui', ...(pkg && pkg === m.appId ? { appPackage: pkg } : {}) }));
  const read = { els, fg, pkg, sig: screenSignature(els, fg) };
  // A command that reached the phone WHILE it was being read (the recorder reads in the background) may or may not
  // show in this read: it is then never taken for the screen before the next tap.
  const commands = screenCommandCount(handle);
  m.last = { read, commands: commands === commandsBefore ? commands : -1, at: Date.now() };
  return read;
}

/** Reads the screen until two reads show the same (at most ~3 s): a tap's screen change takes a moment. */
async function readSettled(handle: string, m: GuidedMap): Promise<ScreenRead> {
  const shows = (r: ScreenRead) => r.els.map((e) => `${e.text ?? ''}|${e.description ?? ''}`).join('\n');
  const started = Date.now();
  let prev = await readOnce(handle, m);
  while (Date.now() - started < SETTLE_MS) {
    await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
    const cur = await readOnce(handle, m);
    if (cur.sig === prev.sig && shows(cur) === shows(prev)) return cur;
    prev = cur;
  }
  return prev;
}

/**
 * The screen a tap is about to be made on, without holding the tap up: the recorder's last read, when no command that
 * can change the screen was sent since and it is recent; otherwise null (the caller reads it now).
 */
function lastRead(handle: string, m: GuidedMap): ScreenRead | null {
  const l = m.last;
  return l && l.commands === screenCommandCount(handle) && Date.now() - l.at <= LAST_READ_MS ? l.read : null;
}

/**
 * A field still shows what the user typed (a user name, an amount): the map would keep it. Every text equal to a typed
 * value is replaced by the field's caption (or nothing) before anything is recorded, so a typed user name never becomes
 * a field's label in the map.
 */
function scrubTyped(m: GuidedMap, els: ScreenElement[]): ScreenElement[] {
  if (!m.typed.size) return els;
  const hit = (t: string | null) => !!t && m.typed.has(t.trim());
  return els.map((e) => {
    if (!hit(e.text) && !hit(e.description) && !e.innerParts.some((x) => hit(x))) return e;
    const parts = e.innerParts.filter((x) => !hit(x));
    return { ...e, text: hit(e.text) ? (e.caption ?? null) : e.text, description: hit(e.description) ? null : e.description, innerParts: parts, innerText: parts.length ? parts.join(' ') : null };
  });
}

/** What the user typed into a field (kept in memory for this session only, to keep it out of the map). */
export function noteInspectionTyping(handle: string, text: string): void {
  const t = text.trim();
  if (t) maps.get(handle)?.typed.add(t);
}

/**
 * The current screen, recorded if new. A new screen reached by anything other than a tap on an element (a tap on a
 * point, a swipe, a key, a deep link), or from a screen that has no route itself, has no known route: it is marked
 * `noRoute` instead of taking the route of the screen before. Two cases keep a route: a launch shows the start screen
 * (an empty route), and a screen with the title of the one before is a state of it (scrolled, a sheet open) and keeps
 * that screen's route.
 */
function place(m: GuidedMap, r: ScreenRead, step?: ManifestStep, launched = false): { screen: ManifestScreen; isNew: boolean } | null {
  if (!m.appId && r.pkg && !LAUNCHERS.test(r.pkg)) setAppFrom(m, r.pkg);
  if (!m.appId || (r.pkg && r.pkg !== m.appId) || crashDialog(r.els)) return null;
  const known = m.rec.known(r);
  if (known) return { screen: known, isNew: false };
  // Past the login the app starts over: screens reached from the login screen are the start (as in an exploration map,
  // where the generated tests log in first and then follow the routes).
  const afterLogin = m.at?.login === 'done';
  const state = !step && !!m.at && screenTitle(r.els) === (m.at.rawTitle ?? m.at.title);
  const lost = !afterLogin && !launched && !!m.at && (!!m.at.noRoute || (!step && !state));
  const path = afterLogin || launched || lost || !m.at ? [] : step ? [...m.at.path, step] : m.at.path;
  const screen = m.rec.record(r, path);
  if (lost) screen.noRoute = true;
  return { screen, isNew: true };
}
function setAppFrom(m: GuidedMap, pkg: string) { m.appId = pkg; if (!m.rec.manifest.app.appId) m.rec.manifest.app.appId = pkg; }

/**
 * Before a tap on an element: the screen it is tapped on (recorded if new) and the tapped control's best locator, found on
 * the screen by the element's rectangle. Null when recording is off or the control cannot be matched (then no route).
 */
export async function beforeInspectionTap(handle: string, elementId: string): Promise<ManifestStep | null> {
  const m = maps.get(handle);
  if (!m || m.stopped) return null;
  return inOrder(m, () => lookUpTapped(handle, m, elementId));
}
async function lookUpTapped(handle: string, m: GuidedMap, elementId: string): Promise<ManifestStep | null> {
  try {
    const known = lastRead(handle, m);
    // The element's rectangle (one cheap call), and a read only when the last one cannot be trusted.
    const [rect, fresh] = await Promise.all([getElementRect(handle, elementId), known ? null : readOnce(handle, m)]);
    const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
    const near = (b: [number, number, number, number]) => Math.abs(b[0] - rect.x) <= 3 && Math.abs(b[1] - rect.y) <= 3 && Math.abs(b[2] - (rect.x + rect.width)) <= 3 && Math.abs(b[3] - (rect.y + rect.height)) <= 3;
    const area = (b: [number, number, number, number]) => (b[2] - b[0]) * (b[3] - b[1]);
    const find = (els: ScreenElement[]) => {
      const exact = els.filter((e) => e.bounds && near(e.bounds));
      const containing = els.filter((e) => e.clickable && e.bounds && e.bounds[0] <= cx && cx <= e.bounds[2] && e.bounds[1] <= cy && cy <= e.bounds[3]).sort((a, b) => area(a.bounds!) - area(b.bounds!));
      return exact.find((e) => e.clickable) ?? exact[0] ?? containing[0];
    };
    let r = known ?? fresh!;
    let el = find(r.els);
    // The remembered screen has no control there: the screen changed by itself since. Read it now.
    if (!el && known) { r = await readOnce(handle, m); el = find(r.els); }
    const here = place(m, r);
    if (!here) return null;
    m.at = here.screen;
    const locator = el ? locatorFor(el, m.platform, r.els) : null;
    if (!el || !locator) return null;
    // The way past a first-launch screen: the app may not show it again, so a test taps it only when it is shown.
    const step: ManifestStep = { label: labelOf(el), locator, ...(onboardingContinue(r.els) === el ? { once: true as const } : {}) };
    m.leftAs.set(here.screen, { els: r.els, route: routeOn(here.screen, step) });
    return step;
  } catch { return null; }
}

/** The navigation entry for a route on a screen: the existing one with the same locator, else a new one taken by the user. */
function routeOn(screen: ManifestScreen, step: ManifestStep): ManifestScreen['navigation'][number] {
  const same = screen.navigation.find((n) => n.locator?.value === step.locator.value);
  if (same) { same.by ??= 'user'; return same; }
  const nav = { label: step.label, locator: step.locator, by: 'user' as const, ...(step.once ? { once: true as const } : {}) };
  screen.navigation.push(nav);
  return nav;
}

/**
 * After an action (tap, Back, launch; `how: 'launch'` for a launch): the screen reached, recorded or recognised, the route linked, and the change guard
 * run when the user came back to a screen they had left. Returns one line for the tool's answer, or null.
 */
export async function afterInspectionAction(handle: string, step?: ManifestStep | null, how?: 'launch'): Promise<string | null> {
  const m = maps.get(handle);
  if (!m) return null;
  // Recording stopped (another app was launched): said once, then nothing more is recorded.
  if (m.stopped) { const alert = m.alert; m.alert = undefined; return alert ?? null; }
  return inOrder(m, () => recordReached(handle, m, step, how));
}

/**
 * The same, without waiting: the screen is read in the background and the tool answers at once (reading a screen
 * until it settles takes seconds, most of all on iOS). Returns what there is to say NOW: the alert that recording
 * stopped, else the line of the action before this one once its read has finished, else null.
 */
export function recordAfterAction(handle: string, step?: ManifestStep | null, how?: 'launch', action?: string): string | null {
  const m = maps.get(handle);
  if (!m) return null;
  if (m.stopped) { const alert = m.alert; m.alert = undefined; return alert ?? null; }
  const earlier = m.unreported;
  m.unreported = undefined;
  // The line describes THIS action's result but is shown with the NEXT answer: name the action, or an agent reads it
  // as the result of the call it came with (a tap was reported as leading to the screen of the tap before it).
  // `action` is the tool's own description of the call (never typed text) for a tap the recorder has no label for.
  const what = step?.label ? `your previous tap ("${step.label}")` : how === 'launch' ? 'the app launch (the screen the session was on before this action)'
    : action ? `your previous ${action}` : 'your previous action';
  void inOrder(m, () => recordReached(handle, m, step, how)).then((line) => { if (line) m.unreported = line.replace(/^Map: /, `Map, after ${what}: `); }, () => undefined);
  return earlier ?? null;
}

async function recordReached(handle: string, m: GuidedMap, step?: ManifestStep | null, how?: 'launch'): Promise<string | null> {
  try {
    const r = await readSettled(handle, m);
    const from = m.at;
    const here = place(m, r, step ?? undefined, how === 'launch');
    if (!here) {
      // Another app in front (the launcher after Home, a system screen): said once per app, and only when the map is shown.
      const away = r.pkg ?? 'another app';
      if (!m.appId || !mapVisible(m) || m.notedAway.has(away)) return null;
      m.notedAway.add(away);
      return `Map: ${away} is in front, not the app: not mapped.`;
    }
    if (step && from && from !== here.screen) {
      // Leaving a login screen (a user name and a password field) by its submit: that screen is the login, as in an
      // exploration, with its field locators, so tests from this map log in first. The typed values are never kept.
      // Only the login's own submit makes the screen the login: the tapped control is the submit the screen shows, or its
      // label is one a login is submitted with, or the user typed into the form first. Any other way off the screen (a
      // "Forgot password" link, a Register button, Back) is an ordinary route, and a map has one login screen.
      const parts = from.login || m.rec.manifest.screens.some((x) => x.login) ? null : loginParts(m.leftAs.get(from)?.els ?? []);
      const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
      const lp = parts && ((parts.submit && same(labelOf(parts.submit), step.label)) || isLoginSubmitLabel(step.label) || m.typed.size > 0) ? parts : null;
      if (lp) {
        const els = m.leftAs.get(from)!.els;
        from.login = 'done';
        from.loginLocators = { user: fieldLocator(m.platform, els, lp.user), password: fieldLocator(m.platform, els, lp.password), submit: step.locator };
        m.leftAs.delete(from);
        if (here.isNew || here.screen.noRoute) { here.screen.path = []; delete here.screen.noRoute; }
      } else {
        const nav = routeOn(from, step);
        nav.leadsTo = here.screen.title;
        // A screen first reached without a route, now reached by a tap on an element from a screen that has one.
        if (here.screen.noRoute && !from.noRoute) { here.screen.path = [...from.path, step]; delete here.screen.noRoute; }
      }
    }
    // Back on a screen the user left earlier: did the visit change it?
    const left = m.leftAs.get(here.screen);
    if (left && from !== here.screen) {
      m.rec.sawChange(left.route, here.screen, { els: left.els }, r);
      if (left.route.changedData) left.route.userWrite = true;
      m.leftAs.delete(here.screen);
    }
    m.at = here.screen;
    m.rec.manifest.taps += step ? 1 : 0;
    const n = m.rec.manifest.screens.length;
    return `Map: ${here.isNew ? 'new screen' : 'screen'} "${here.screen.title}" (${n} screen${n === 1 ? '' : 's'} mapped${step ? '' : ''}).`;
  } catch { return null; }
}

/** Ends recording: the map to save (null when nothing was mapped). */
/** Fewer element taps than this in a session: a look or a check, not a walk worth keeping; no map is saved. */
export const MIN_SESSION_TAPS = 2;

export function closeInspectionMap(handle: string, minTaps = MIN_SESSION_TAPS): { id: string; manifest: Manifest } | { notSaved: string } | null {
  const m = maps.get(handle);
  maps.delete(handle);
  if (!m || !m.rec.manifest.screens.length) return null;
  const taps = m.rec.manifest.taps - m.startTaps;
  if (taps < minTaps) return { notSaved: `this session tapped ${taps} element(s) on the way (fewer than ${minTaps}), so it was a look, not a walk worth keeping${m.rec.manifest.continuedFrom ? `; map ${m.rec.manifest.continuedFrom} is unchanged` : ''}` };
  m.rec.manifest.finishedAt = new Date().toISOString();
  const lost = m.rec.manifest.screens.filter((x) => x.noRoute).map((x) => `"${x.title}"`);
  const note = /^No route is known to /;
  m.rec.manifest.notes = m.rec.manifest.notes.filter((n) => !note.test(n));
  if (lost.length) m.rec.manifest.notes.push(`No route is known to ${lost.join(', ')}: reached by a tap on a point, a swipe or a key, not by a tap on an element. No test or go_to_screen goes there until a session reaches it by tapping an element.`);
  return { id: m.id, manifest: m.rec.manifest };
}

/**
 * The phone's screen now, read once, against a screen of the session's map: whether it is that screen, and what differs
 * (routes and fields added or gone, controls whose locator changed for the same label). Also returns the read, so a
 * caller can look for candidates in it. Null when the session has no map.
 */
export async function compareWithMapScreen(handle: string, title: string): Promise<{
  read: ScreenRead; known?: string; target?: string; shown: boolean;
  routesAdded: string[]; routesGone: string[]; fieldsAdded: string[]; fieldsGone: string[];
  locatorsChanged: Array<{ label: string; before: string; after: string }>;
} | null> {
  const m = maps.get(handle);
  if (!m) return null;
  await m.busy;
  const read = await readOnce(handle, m);
  const want = title.trim().toLowerCase();
  const target = m.rec.manifest.screens.find((x) => x.title.toLowerCase() === want) ?? m.rec.manifest.screens.find((x) => (x.rawTitle ?? '').toLowerCase() === want);
  const known = m.rec.known(read);
  const empty = { routesAdded: [], routesGone: [], fieldsAdded: [], fieldsGone: [], locatorsChanged: [] };
  if (!target) return { read, ...(known ? { known: known.title } : {}), shown: false, ...empty };
  const base = (l: string) => l.replace(/ \(\+\d+ similar rows\)$/, '');
  const { taps, unvisited } = candidateTaps(read.els, false);
  const nowRoutes = new Map(taps.map((t) => [base(labelOf(t.element)), locatorFor(t.element, m.platform, read.els)?.value ?? '']));
  const nowFields = unvisited.filter((u) => u.kind === 'input' || u.kind === 'choice').map((u) => labelOf(u.element));
  const wasRoutes = new Map(target.navigation.map((n) => [base(n.label), n.locator?.value ?? '']));
  const wasFields = target.notVisited.filter((n) => n.kind === 'input' || n.kind === 'choice').map((n) => n.field ?? n.label);
  return {
    read, ...(known ? { known: known.title } : {}), target: target.title, shown: known === target,
    routesAdded: [...nowRoutes.keys()].filter((l) => !wasRoutes.has(l)),
    routesGone: [...wasRoutes.keys()].filter((l) => !nowRoutes.has(l)),
    fieldsAdded: nowFields.filter((f) => !wasFields.includes(f)),
    fieldsGone: wasFields.filter((f) => !nowFields.includes(f)),
    locatorsChanged: [...wasRoutes].filter(([l, v]) => nowRoutes.has(l) && v && nowRoutes.get(l) && nowRoutes.get(l) !== v).map(([l, v]) => ({ label: l, before: v, after: nowRoutes.get(l)! })),
  };
}

/** For tests: the map a session is recording. */
export function inspectionMapFor(handle: string): Manifest | undefined { return maps.get(handle)?.rec.manifest; }
/** The map the session started from (mapFrom): the map a test came from, and the one a repair goes to. */
export function inspectionMapId(handle: string): string | undefined { return maps.get(handle)?.rec.manifest.continuedFrom; }

/**
 * Takes the session to a mapped screen by replaying its stored route: launch the app, log in with a
 * saved test login when the map has a login screen, then tap each step (scrolling down to a step found below the fold).
 * A route today's rules forbid (a write, a store page, a form's commit, a route that changed data) is refused with why; a
 * step that is not found means the app changed there.
 */
export async function goToMappedScreen(handle: string, screenName: string, deps: {
  launch: (appId: string, activity?: string) => Promise<unknown>;
  find: (using: string, value: string) => Promise<string | null>;
  tap: (elementId: string) => Promise<void>;
  type: (elementId: string, text: string) => Promise<void>;
  swipeUp: () => Promise<void>;
  unsafePath: (m: Manifest, x: ManifestScreen) => string | undefined;
  login?: { username: string; password: string };
  /** How long to wait between looks for a control (tests pass 0). */
  pollMs?: number;
}): Promise<{ ok: boolean; text: string }> {
  const m = maps.get(handle);
  if (!m) return { ok: false, text: 'This session has no map (start it with mapFrom, or go through the screens first).' };
  await m.busy;
  const mf = m.rec.manifest;
  const want = screenName.trim().toLowerCase();
  const target = mf.screens.find((x) => x.title.toLowerCase() === want) ?? mf.screens.find((x) => (x.rawTitle ?? '').toLowerCase() === want)
    ?? mf.screens.find((x) => x.title.toLowerCase().includes(want));
  if (!target) return { ok: false, text: `No screen "${screenName}" in the map. Mapped screens: ${mf.screens.map((x) => x.title).join('; ')}.` };
  if (m.stopped) return { ok: false, text: `${m.stopped} go_to_screen follows that map only in a session of that app.` };
  if (target.noRoute) return { ok: false, text: `No route to "${target.title}" is known: the session reached it by a tap on a point, a swipe or a key, not by a tap on an element. Go there by hand; a tap on an element that opens it records the route.` };
  const unsafe = deps.unsafePath(mf, target);
  if (unsafe) return { ok: false, text: `"${target.title}" is not replayed: it is ${unsafe}. Go there by hand if the user wants it (each step is theirs to confirm).` };
  if (!m.appId) return { ok: false, text: 'The map names no app to launch.' };
  await deps.launch(m.appId, mf.app.activity);
  let r = await readSettled(handle, m);
  const loginScreen = mf.screens.find((x) => x.login === 'done' && x.loginLocators);
  // A login is recognised by what it shows (a user name and a password field), not by matching the stored screen: the map
  // recorded it with its fields filled in, and an empty form is laid out differently.
  if (loginScreen && loginParts(r.els)) {
    if (!deps.login) return { ok: false, text: `The app shows its login screen: give testLogin (a login saved with setup app-login) to go past it. Never a password from the chat.` };
    const ll = loginScreen.loginLocators!;
    for (const [loc, value] of [[ll.user, deps.login.username], [ll.password, deps.login.password]] as const) {
      const id = await deps.find(loc.using, loc.value);
      if (!id) return { ok: false, text: 'A login field was not found: the login screen changed.' };
      m.typed.add(value);
      await deps.type(id, value);
    }
    if (ll.submit) { const id = await deps.find(ll.submit.using, ll.submit.value); if (id) await deps.tap(id); }
    r = await readSettled(handle, m);
  }
  // A screen can still be loading after a tap (for example, data loaded after the login): each control is
  // looked for for up to ~10 s before it counts as missing.
  const findWaiting = async (using: string, value: string, tries = 10) => {
    for (let k = 0; k < tries; k++) {
      const id = await deps.find(using, value);
      if (id) return id;
      await new Promise((res) => setTimeout(res, deps.pollMs ?? 1000));
    }
    return null;
  };
  const skipped: string[] = [];
  for (const [i, step] of target.path.entries()) {
    // The way past a first-launch screen: the app shows it once, so a phone already past it skips the step.
    let id = await findWaiting(step.locator.using, step.locator.value, step.once ? 3 : 10);
    if (!id && step.once) { skipped.push(step.label); continue; }
    for (let k = 0; !id && step.scrollPage && k < step.scrollPage + 2; k++) { await deps.swipeUp(); id = await deps.find(step.locator.using, step.locator.value); }
    if (!id) return { ok: false, text: `Step ${i + 1} of ${target.path.length}, "${step.label}", was not found: the app changed here (or the phone shows another state). Stopped on the screen before it.` };
    await deps.tap(id);
    r = await readSettled(handle, m);
  }
  const here = m.rec.known(r);
  if (here) m.at = here;
  return here === target
    ? { ok: true, text: `On "${target.title}" (${target.path.length} step${target.path.length === 1 ? '' : 's'} replayed from the map${skipped.length ? `; not shown, so skipped: ${skipped.map((l) => `"${l}"`).join(', ')} (a first-launch screen the app shows once)` : ''}).` }
    : { ok: false, text: `The route was replayed but the phone shows ${here ? `"${here.title}"` : 'a screen that is not in the map'}, not "${target.title}": the app may have changed.` };
}
