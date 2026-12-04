/**
 * Test debugging, repair: an approved change recorded in the map, so the flow's test is regenerated from it (the intent
 * block and the phases come out the same by construction) and the next test from the map does not repeat the failure.
 * A locator change is applied everywhere the map uses the old locator (a route step, the control on its screen, a check),
 * and the repair is kept on the flow with when, from which report and why. Pure: a map in, the same map changed.
 */
import type { Manifest } from '../api/app-crawl.js';
import type { Locator } from './app-exploration.js';

export interface LocatorChange { from: { using: string; value: string }; to: Locator; label?: string }
export interface RepairRecord { at: string; report?: string; verdict?: string; change: string; build?: string }

const same = (l: { value: string } | null | undefined, from: { value: string }) => !!l && l.value === from.value;

/**
 * Applies locator changes to a map for an accepted flow. Returns how many places changed; throws when the flow is not
 * accepted or a change finds nothing (a change the map does not hold would be a repair of something else).
 */
export function applyLocatorRepair(m: Manifest, flowId: string, changes: LocatorChange[], meta: { report?: string; verdict?: string; build?: { appReleaseVersion?: string; appBuildVersion?: string }; now?: Date }): { replaced: number; record: RepairRecord } {
  const flow = m.acceptedFlows?.find((a) => a.id === flowId);
  if (!flow) throw new Error(`flow ${flowId} is not accepted in this map: only an accepted flow is repaired (app_map_flows lists them).`);
  if (!changes.length) throw new Error('no change given.');
  let replaced = 0;
  for (const c of changes) {
    if (c.from.value === c.to.value) throw new Error(`the change for ${c.from.value} keeps the same locator.`);
    let here = 0;
    const swap = <T extends { locator?: Locator | null }>(x: T) => { if (same(x.locator, c.from)) { x.locator = { ...c.to }; here++; } };
    for (const s of m.screens) {
      for (const st of s.path) if (same(st.locator, c.from)) { st.locator = { ...c.to }; here++; }
      for (const n of s.navigation) { swap(n); for (const r of n.rows ?? []) swap(r); }
      for (const n of s.notVisited) swap(n);
      for (const a of s.assertable) swap(a);
      const ll = s.loginLocators;
      if (ll) for (const k of ['user', 'password', 'submit'] as const) if (ll[k] && same(ll[k], c.from)) { ll[k] = { ...c.to }; here++; }
    }
    if (!here) throw new Error(`the map holds no locator ${c.from.using}=${c.from.value}: nothing to repair there.`);
    replaced += here;
  }
  const build = meta.build?.appReleaseVersion || meta.build?.appBuildVersion ? [meta.build.appReleaseVersion, meta.build.appBuildVersion].filter(Boolean).join('/') : undefined;
  if (build) {
    if (meta.build!.appReleaseVersion) m.app.appReleaseVersion = meta.build!.appReleaseVersion;
    if (meta.build!.appBuildVersion) m.app.appBuildVersion = meta.build!.appBuildVersion;
    m.app.version = meta.build!.appReleaseVersion ?? m.app.version;
    m.notes.push(`Repaired for build ${build}: the flows whose tests are generated from this map now run on that build.`);
  }
  const record: RepairRecord = {
    at: (meta.now ?? new Date()).toISOString(),
    ...(meta.report ? { report: meta.report } : {}), ...(meta.verdict ? { verdict: meta.verdict } : {}), ...(build ? { build } : {}),
    change: changes.map((c) => `${c.label ? `"${c.label}" ` : ''}${c.from.using}=${c.from.value} → ${c.to.using}=${c.to.value}`).join('; '),
  };
  const repairs = (flow as { repairs?: RepairRecord[] }).repairs ?? [];
  (flow as { repairs?: RepairRecord[] }).repairs = [...repairs, record];
  return { replaced, record };
}

type Screen = Manifest['screens'][number];
type Step = Screen['path'][number];
const norm = (t: string | undefined) => (t ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
/** The words a screen shows that say what it is for: its checks and the fields and controls it holds. */
const contents = (s: Screen) => new Set([...s.assertable.map((a) => a.label), ...s.notVisited.map((n) => n.field ?? n.label)].map(norm).filter((l) => l && l.length <= 60));
const overlap = (a: Set<string>, b: Set<string>) => { const inter = [...a].filter((x) => b.has(x)).length; const union = new Set([...a, ...b]).size; return union ? inter / union : 0; };

export interface MovedScreen { screen: Screen; matchedBy: 'title' | 'contents'; oldPath: Step[]; newPath: Step[] }

/**
 * Where a screen is in another build's map, found by what it IS (its title, else what it holds), never by the old tap: a
 * step-by-step repair that looks for something like "Address" on the old screen can tap "Address book" or "Add". A title
 * that names one screen wins; otherwise the screen whose checks and fields overlap most (at least 60%, and clearly ahead
 * of the next). Null when nothing matches; `candidates` when several do (the user chooses).
 */
export function findMovedScreen(oldMap: Manifest, newMap: Manifest, title: string): MovedScreen | { candidates: string[] } | null {
  const old = oldMap.screens.find((s) => norm(s.title) === norm(title)) ?? oldMap.screens.find((s) => norm(s.rawTitle) === norm(title));
  if (!old) return null;
  const usable = newMap.screens.filter((s) => !s.noRoute && !s.login);
  const byTitle = usable.filter((s) => norm(s.title) === norm(old.title) || (old.rawTitle && norm(s.rawTitle ?? s.title) === norm(old.rawTitle)));
  if (byTitle.length === 1) return { screen: byTitle[0], matchedBy: 'title', oldPath: old.path, newPath: byTitle[0].path };
  const mine = contents(old);
  const pool = byTitle.length > 1 ? byTitle : usable;
  const scored = pool.map((s) => ({ s, score: overlap(mine, contents(s)) })).filter((x) => x.score >= 0.6).sort((a, b) => b.score - a.score);
  if (!scored.length) return byTitle.length > 1 ? { candidates: byTitle.map((s) => s.title) } : null;
  if (scored.length > 1 && scored[0].score - scored[1].score < 0.15) return { candidates: scored.map((x) => x.s.title) };
  return { screen: scored[0].s, matchedBy: 'contents', oldPath: old.path, newPath: scored[0].s.path };
}

const sameStep = (a: Step, b: Step) => a.label === b.label && a.locator.value === b.locator.value;
const startsWith = (path: Step[], prefix: Step[]) => prefix.length <= path.length && prefix.every((st, i) => sameStep(st, path[i]));
const routeText = (p: Step[]) => (p.length ? p.map((st) => st.label).join(' > ') : 'the start screen');

/**
 * A screen moved in a new build: its route (and the route of every screen reached through it) is replaced by the route
 * the new build's map holds, for an accepted flow, and the repair is kept on the flow. The screen's own controls, fields
 * and checks are left as the old map has them (the repair changes how the test gets there, never what it checks).
 */
export function applyRouteRepair(m: Manifest, flowId: string, screenTitle: string, newPath: Step[], meta: { report?: string; verdict?: string; build?: { appReleaseVersion?: string; appBuildVersion?: string }; now?: Date }): { moved: number; record: RepairRecord } {
  const flow = m.acceptedFlows?.find((a) => a.id === flowId);
  if (!flow) throw new Error(`flow ${flowId} is not accepted in this map: only an accepted flow is repaired (app_map_flows lists them).`);
  const target = m.screens.find((s) => norm(s.title) === norm(screenTitle)) ?? m.screens.find((s) => norm(s.rawTitle) === norm(screenTitle));
  if (!target) throw new Error(`the map has no screen "${screenTitle}".`);
  const oldPath = target.path;
  if (oldPath.length === newPath.length && oldPath.every((st, i) => sameStep(st, newPath[i]))) throw new Error(`the route to "${target.title}" is already ${routeText(newPath)}.`);
  let moved = 0;
  for (const s of m.screens) {
    if (!startsWith(s.path, oldPath)) continue;
    s.path = [...newPath.map((st) => ({ ...st, locator: { ...st.locator } })), ...s.path.slice(oldPath.length)];
    moved++;
  }
  // The control that led there on the old route no longer does: it is not a route to that screen any more.
  const parent = m.screens.find((s) => oldPath.length && s.path.length === oldPath.length - 1 && startsWith(oldPath, s.path) && s !== target);
  const stale = parent?.navigation.find((n) => n.leadsTo === target.title && n.label === oldPath[oldPath.length - 1].label);
  if (stale) { stale.note = `led to "${target.title}" before the repair; the screen moved`; delete stale.leadsTo; }
  const build = meta.build?.appReleaseVersion || meta.build?.appBuildVersion ? [meta.build.appReleaseVersion, meta.build.appBuildVersion].filter(Boolean).join('/') : undefined;
  if (build) {
    if (meta.build!.appReleaseVersion) m.app.appReleaseVersion = meta.build!.appReleaseVersion;
    if (meta.build!.appBuildVersion) m.app.appBuildVersion = meta.build!.appBuildVersion;
    m.app.version = meta.build!.appReleaseVersion ?? m.app.version;
    m.notes.push(`Repaired for build ${build}: the flows whose tests are generated from this map now run on that build.`);
  }
  const record: RepairRecord = {
    at: (meta.now ?? new Date()).toISOString(),
    ...(meta.report ? { report: meta.report } : {}), ...(meta.verdict ? { verdict: meta.verdict } : {}), ...(build ? { build } : {}),
    change: `route to "${target.title}": ${routeText(oldPath)} → ${routeText(newPath)}`,
  };
  (flow as { repairs?: RepairRecord[] }).repairs = [...((flow as { repairs?: RepairRecord[] }).repairs ?? []), record];
  return { moved, record };
}
