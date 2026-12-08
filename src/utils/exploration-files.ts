/**
 * App exploration maps that live WITH the tests: a map written next to the generated
 * tests can be read back on another machine or months later (no new crawl), and two maps can be compared to see what a
 * new build changed and which accepted flows it touches. Pure: no device, no file system.
 *
 * The exported map is safe to commit: it never holds a login value (only the NAME of a saved login), and text that looks
 * like an e-mail address (for example an account screen titled with the signed-in user's address) is masked.
 */
import type { Manifest, ManifestScreen } from '../api/app-crawl.js';
import { similarScreen, usableAndroidLocator, holdsEmail, maskEmailsDeep } from './app-exploration.js';
import { proposeFlows } from './exploration-flows.js';

export const EXPLORATION_FILE_VERSION = 1;

const isLocator = (v: object): v is { using: string; value: string } => typeof (v as { using?: unknown }).using === 'string' && typeof (v as { value?: unknown }).value === 'string';

/**
 * Takes every locator that holds an e-mail address out of a map (in place), so the exported file holds none and no
 * locator is left that could not work: a check on such an element is dropped, a control keeps its entry without a
 * locator (it is then listed, never tapped), and a screen whose route passes through such a step has no usable route.
 */
function dropAddressLocators(m: Manifest): void {
  const bad = (l: { value: string } | null | undefined) => !!l && holdsEmail(l.value);
  for (const s of m.screens) {
    s.assertable = s.assertable.filter((a) => !bad(a.locator));
    for (const n of s.navigation) {
      if (bad(n.locator)) n.locator = null;
      if (n.rows) n.rows = n.rows.filter((r) => !bad(r.locator));
      if (n.rowProbe) n.rowProbe.rest = n.rowProbe.rest.filter((r) => !bad(r.locator));
    }
    for (const n of s.notVisited) if (bad(n.locator)) delete n.locator;
    if (s.path.some((st) => bad(st.locator))) { s.path = []; s.noRoute = true; }
    const ll = s.loginLocators;
    if (ll && (bad(ll.user) || bad(ll.password))) delete s.loginLocators;
    else if (ll && bad(ll.submit)) delete ll.submit;
  }
}

export interface ExplorationFile extends Manifest { jobId: string; fileVersion: number; exportedAt: string }

/**
 * A copy of a map with no e-mail address in it: locators that hold one are taken out and every text is masked. This is
 * the form in which a map is SHOWN or written into a project. The server's own saved map stays as recorded, since a
 * resume and go_to_screen replay its locators.
 */
export function withoutAddresses(m: Manifest): Manifest {
  const copy = structuredClone(m);
  dropAddressLocators(copy);
  return maskEmailsDeep(copy);
}

/** The map as written into the user's project: the job id, a format version, and no e-mail addresses. */
export function exportManifest(m: Manifest, jobId: string, now = new Date()): ExplorationFile {
  return { fileVersion: EXPLORATION_FILE_VERSION, jobId, exportedAt: now.toISOString(), ...withoutAddresses(m) };
}

/** A map read from a file: checked for the fields every tool relies on. Throws with what is missing. */
export function parseExplorationFile(text: string, name: string): { jobId: string; manifest: Manifest } {
  let data: Partial<ExplorationFile>;
  try { data = JSON.parse(text) as Partial<ExplorationFile>; } catch (e) { throw new Error(`${name} is not JSON (${(e as Error).message.replace(/ in JSON at.*$/, '')}).`); }
  if (!data || typeof data !== 'object' || !data.app || !Array.isArray(data.screens) || !data.device) throw new Error(`${name} is not an exploration map (it needs app, device and screens).`);
  const jobId = typeof data.jobId === 'string' && /^(?:explore|map)-[a-z0-9]+$/.test(data.jobId) ? data.jobId : /(?:explore|map)-[a-z0-9]+/.exec(name)?.[0];
  if (!jobId) throw new Error(`${name} names no exploration (no jobId, and the file name holds none).`);
  let manifest: Record<string, unknown> = { ...data };
  for (const k of ['jobId', 'fileVersion', 'exportedAt']) delete manifest[k];
  if (data.app.platform === 'android') manifest = upgradeLocators(manifest);
  return { jobId, manifest: manifest as unknown as Manifest };
}

/** Every Android locator of a map read from a file in the form that works (usableAndroidLocator): resume, go_to_screen and tests replay them. */
function upgradeLocators<T>(v: T): T {
  if (Array.isArray(v)) return v.map(upgradeLocators) as T;
  if (v && typeof v === 'object') return (isLocator(v) ? usableAndroidLocator(v) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, upgradeLocators(x)]))) as T;
  return v;
}

// ── Comparing two maps ────────────────────────────────────────────────────────────────────────────────────────────

export interface ScreenChange {
  screen: string;
  routesAdded: string[];
  routesGone: string[];
  /** Locators of controls with the same label that changed (a test using the old one would fail). */
  locatorsChanged: Array<{ label: string; before: string; after: string }>;
  fieldsAdded: string[];
  fieldsGone: string[];
  optionsChanged: Array<{ field: string; added: string[]; gone: string[] }>;
}
export interface MapComparison {
  before: { jobId: string; version?: string; device: string; screens: number };
  after: { jobId: string; version?: string; device: string; screens: number };
  screensAdded: string[];
  screensGone: string[];
  /** Screens of the earlier map the new run never reached: it stopped with their route still to follow. Not gone. */
  screensNotReached: string[];
  changed: ScreenChange[];
  /** Accepted flows of the BEFORE map whose screens or controls changed or disappeared: their tests need a look. */
  flowsAffected: Array<{ id: string; title: string; why: string }>;
  /** Accepted flows whose screen the new run did not reach (route left to follow): unverified there, not broken. */
  flowsUnverified: Array<{ id: string; title: string; why: string }>;
  sameDevice: boolean;
  /** Locator pairs not compared, over all screens: their ids are generated per run. */
  generatedIdsIgnored: number;
  notes: string[];
}

/**
 * An id the app makes anew on every run (a list row's "tx.<uuid>"): it holds a UUID, a hex run of 16 or more with a
 * digit in it, or 8 or more digits. Two maps of ONE build listed about 70 "changed locators" that were only such ids.
 * Local to the comparison; a shared check of the same kind in app-exploration.ts can replace it.
 */
export function generatedId(value: string): boolean {
  return /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(value)
    || (value.match(/[0-9a-f]{16,}/gi) ?? []).some((run) => /\d/.test(run))
    || /\d{8,}/.test(value);
}

const routeLabel = (l: string) => l.replace(/ \(\+\d+ similar rows\)$/, '');
const diff = (a: string[], b: string[]) => ({ added: b.filter((x) => !a.includes(x)), gone: a.filter((x) => !b.includes(x)) });

/** The screen of `other` that is this one: same title + container, else the similarity rule used while crawling. */
function match(s: ManifestScreen, other: ManifestScreen[], used: Set<ManifestScreen>): ManifestScreen | undefined {
  const free = other.filter((o) => !used.has(o));
  const title = (x: ManifestScreen) => x.rawTitle ?? x.title;
  return free.find((o) => title(o) === title(s) && (o.container ?? '') === (s.container ?? '') && JSON.stringify(o.path.map((p) => p.label)) === JSON.stringify(s.path.map((p) => p.label)))
    ?? free.find((o) => title(o) === title(s) && (o.container ?? '') === (s.container ?? ''))
    ?? free.find((o) => similarScreen(
      { title: title(s), fg: s.foreground, labels: s.navigation.map((n) => n.label), container: s.container },
      { title: title(o), fg: o.foreground, labels: o.navigation.map((n) => n.label), container: o.container }));
}

/** What changed between two maps of one app: screens, routes, locators, fields, drop-down options, affected flows. */
export function compareManifests(a: Manifest, aId: string, b: Manifest, bId: string): MapComparison {
  const notes: string[] = [];
  if (a.app.appId !== b.app.appId) throw new Error(`the maps are of different apps (${a.app.appId} and ${b.app.appId}).`);
  if (a.app.platform !== b.app.platform) throw new Error(`the maps are of different platforms (${a.app.platform} and ${b.app.platform}).`);
  const sameDevice = !!a.device.serial && a.device.serial === b.device.serial;
  if (!sameDevice) notes.push(`The maps were made on different phones (${a.device.name}, ${a.device.os} ${a.device.version}; ${b.device.name}, ${b.device.os} ${b.device.version}): some differences can come from the phone, not the app.`);
  if (a.settings?.allowWritePaths !== b.settings?.allowWritePaths) notes.push('One map followed write paths and the other did not: screens behind write paths appear in one only.');
  const used = new Set<ManifestScreen>();
  const pairs: Array<[ManifestScreen, ManifestScreen]> = [];
  const screensGone: string[] = [];
  const screensNotReached: string[] = [];
  for (const s of a.screens) {
    const o = match(s, b.screens, used);
    if (o) { used.add(o); pairs.push([s, o]); continue; }
    // A run that stopped at its limits lists the routes it did not follow (frontier): a screen behind one of them was not
    // reached, not gone: its flows are unverified there, not affected.
    const left = new Set((b.frontier ?? []).map((f) => routeLabel(f.label)));
    if (s.path.some((st) => left.has(routeLabel(st.label)))) screensNotReached.push(s.title); else screensGone.push(s.title);
  }
  const screensAdded = b.screens.filter((o) => !used.has(o)).map((o) => o.title);
  const changed: ScreenChange[] = [];
  let generatedIdsIgnored = 0;
  for (const [s, o] of pairs) {
    const r = diff(s.navigation.map((n) => routeLabel(n.label)), o.navigation.map((n) => routeLabel(n.label)));
    const locs = new Map<string, string>();
    for (const n of [...s.navigation, ...s.notVisited]) if (n.locator) locs.set(routeLabel(n.label), n.locator.value);
    const locatorsChanged: ScreenChange['locatorsChanged'] = [];
    let generated = 0;
    for (const n of [...o.navigation, ...o.notVisited]) {
      const before = locs.get(routeLabel(n.label));
      if (!before || !n.locator || before === n.locator.value) continue;
      // A per-run id on either side says nothing about the build: counted, not listed.
      if (generatedId(before) || generatedId(n.locator.value)) { generated++; continue; }
      locatorsChanged.push({ label: routeLabel(n.label), before, after: n.locator.value });
    }
    generatedIdsIgnored += generated;
    const fieldsOf = (x: ManifestScreen) => x.notVisited.filter((n) => n.kind === 'input' || n.kind === 'choice').map((n) => n.field ?? n.label);
    const f = diff(fieldsOf(s), fieldsOf(o));
    const optionsChanged: ScreenChange['optionsChanged'] = [];
    for (const n of s.notVisited.filter((x) => x.options)) {
      const m = o.notVisited.find((x) => (x.field ?? x.label) === (n.field ?? n.label) && x.options);
      if (!m) continue;
      const d = diff(n.options!, m.options!);
      if (d.added.length || d.gone.length) optionsChanged.push({ field: n.field ?? n.label, ...d });
    }
    if (r.added.length || r.gone.length || locatorsChanged.length || f.added.length || f.gone.length || optionsChanged.length) {
      changed.push({ screen: o.title, routesAdded: r.added, routesGone: r.gone, locatorsChanged, fieldsAdded: f.added, fieldsGone: f.gone, optionsChanged });
    }
  }
  // Accepted flows of the earlier map that cross a changed or missing screen, or use a control that moved or went.
  const flowsAffected: MapComparison['flowsAffected'] = [];
  const flowsUnverified: MapComparison['flowsUnverified'] = [];
  const accepted = new Set((a.acceptedFlows ?? []).map((x) => x.id));
  const byTitle = new Map(changed.map((c) => [c.screen, c]));
  const pairOf = new Map(pairs.map(([s, o]) => [s.title, o.title]));
  for (const fl of proposeFlows(a).filter((x) => accepted.has(x.id))) {
    if (screensNotReached.includes(fl.screen)) { flowsUnverified.push({ id: fl.id, title: fl.title, why: `the new run stopped before reaching "${fl.screen}"` }); continue; }
    if (screensGone.includes(fl.screen)) { flowsAffected.push({ id: fl.id, title: fl.title, why: `its screen "${fl.screen}" is not in the new map` }); continue; }
    const c = byTitle.get(pairOf.get(fl.screen) ?? fl.screen);
    const stepLabels = fl.steps.map((st) => routeLabel(st.label));
    const parentGone = changed.some((x) => x.routesGone.some((g) => stepLabels.includes(g)));
    const moved = changed.flatMap((x) => x.locatorsChanged).filter((l) => stepLabels.includes(l.label) || l.label === fl.action || fl.needsData?.includes(l.label));
    if (parentGone) flowsAffected.push({ id: fl.id, title: fl.title, why: 'a step of its route is no longer offered' });
    else if (moved.length) flowsAffected.push({ id: fl.id, title: fl.title, why: `its control(s) ${moved.map((l) => `"${l.label}"`).join(', ')} now have another locator` });
    else if (c && (c.fieldsGone.length || c.fieldsAdded.length) && fl.kind === 'form') flowsAffected.push({ id: fl.id, title: fl.title, why: `its form changed (${[...c.fieldsAdded.map((x) => `+${x}`), ...c.fieldsGone.map((x) => `-${x}`)].join(', ')})` });
  }
  return {
    before: { jobId: aId, version: a.app.version, device: a.device.name, screens: a.screens.length },
    after: { jobId: bId, version: b.app.version, device: b.device.name, screens: b.screens.length },
    screensAdded, screensGone, screensNotReached, changed, flowsAffected, flowsUnverified, sameDevice, generatedIdsIgnored, notes,
  };
}
