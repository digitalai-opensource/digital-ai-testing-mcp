import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getApplicationInfo, getApplications } from '../api/applications.js';
import { getMyAccountInfo } from '../api/users.js';
import { onShutdown } from '../api/shutdown.js';
import { exploreApp, resumableRoutes, reopenForWrites, judgeStored, FORBIDDEN_KINDS, type Manifest, type LoginRef } from '../api/app-crawl.js';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { proposeFlows, type ProposedFlow } from '../utils/exploration-flows.js';
import { maskEmails, maskEmailsDeep } from '../utils/app-exploration.js';
import { explorationRuns } from '../api/exploration-runs.js';
import { respond, outputFormatParam } from '../utils/output-format.js';
import { resolveAppLogin, loginEnvRefusal } from '../utils/app-logins.js';
import { setupCommand } from '../cli/clients.js';
import { parseExplorationFile, exportManifest, withoutAddresses, compareManifests } from '../utils/exploration-files.js';
import { validateInputPath, validateOutputPath } from '../utils/path-guard.js';
import { explorationDir, legacyExplorationDir } from '../utils/data-dir.js';
import { applyLocatorRepair, applyRouteRepair, findMovedScreen } from '../utils/map-repair.js';
import { mapStorageWarning } from '../utils/map-storage.js';
import { getDeploymentMode } from '../utils/deployment-mode.js';
import { missingBuildText, projectBuildIdsOf } from '../utils/missing-build.js';

/**
 * App exploration: map the USER'S app read-only into a manifest of screens, navigation and verified
 * locators, so the placeholder steps of a boilerplate can be written from what is really on the app. The first input is
 * always the app, its version and its OS; it is never the sample app outside a demo.
 * Runs as a background job in this server process; the agent checks status. See src/api/app-crawl.ts.
 */
interface Job { id: string; status: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: number; progress: string; progressAt?: number; manifest?: Manifest; error?: string; abort: AbortController; label: string; savedTo?: string; live?: Manifest }
const jobs = new Map<string, Job>();

// The folders maps are kept in live in src/utils/data-dir.ts (setup reads them too, without this module).
export { explorationDir, legacyExplorationDir } from '../utils/data-dir.js';
export function saveManifest(id: string, m: Manifest): string | undefined {
  try {
    const dir = explorationDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.json`);
    writeFileSync(file, JSON.stringify(m, null, 2), 'utf8');
    return file;
  } catch { return undefined; }
}
/**
 * The server is stopping (the AI client closed): save what each running exploration has mapped, so resumeFrom can continue
 * it.
 * The phone is released by the shutdown worker, like any open session. Synchronous: the process exits right after.
 */
export function saveRunningExplorations(reason: string): number {
  let saved = 0;
  for (const job of jobs.values()) {
    if (job.status !== 'running' || !job.live?.screens.length) continue;
    try {
      if (saveLive(job, (n) => `the MCP server stopped (${reason}) after ${n} screen(s); what was mapped is kept, and resumeFrom continues`)) saved++;
      job.status = 'cancelled';
      job.abort.abort();
    } catch { /* never block the shutdown */ }
  }
  return saved;
}

/**
 * Saves what a running exploration has mapped so far, under its job id, with why it stopped and the routes left. A copy:
 * the run may still be writing to the live map. Undefined when nothing was mapped yet or the file could not be written.
 */
function saveLive(job: Job, stoppedBecause: (screens: number) => string): Manifest | undefined {
  if (!job.live?.screens.length) return undefined;
  const m = structuredClone(job.live);
  m.stoppedBecause = stoppedBecause(m.screens.length);
  const pending = resumableRoutes(m);
  if (pending.length) m.frontier = pending;
  m.finishedAt = new Date().toISOString();
  const file = saveManifest(job.id, m);
  if (!file) return undefined;
  job.savedTo = file;
  return m;
}

/** Maps read from the user's project this server run (jobId → file), so accepting flows writes back to that file too. */
const projectFiles = new Map<string, string>();

type RootsProvider = () => Promise<string[]>;
let rootsProvider: RootsProvider | null = null;
/** The client's workspace folders (index.ts), used to read a RELATIVE explorationFile such as exploration/<jobId>.json. */
export function setExplorationRootsProvider(fn: RootsProvider | null): void { rootsProvider = fn; }

/**
 * An explorationFile as the agent wrote it, made absolute: agents name the map as it sits in the project
 * (exploration/<jobId>.json), which the path guard would otherwise refuse as not absolute. Local mode
 * only: the first client workspace folder that holds the file wins. Anything else is returned unchanged, so the path
 * guard still refuses it, with a hint.
 */
export async function absoluteExplorationPath(p: string | undefined): Promise<string | undefined> {
  if (!p || isAbsolute(p) || getDeploymentMode() !== 'local' || !rootsProvider) return p;
  let roots: string[] = [];
  try { roots = await rootsProvider(); } catch { return p; }
  for (const uri of roots) {
    let dir: string;
    try { dir = uri.startsWith('file:') ? fileURLToPath(uri) : uri; } catch { continue; }
    const file = resolve(dir, p);
    if (existsSync(file)) return file;
  }
  return p;
}

/** This server's own copy of an exploration (a job of this run, or its saved file), never the map file in a project. */
function serverCopy(id: string): Manifest | undefined {
  const inMemory = jobs.get(id)?.manifest;
  if (inMemory) return inMemory;
  const file = join(explorationDir(), `${id}.json`);
  if (!/^(?:explore|map)-[a-z0-9]+$/.test(id) || !existsSync(file)) return undefined;
  try { return parseExplorationFile(readFileSync(file, 'utf8'), file).manifest; } catch { return undefined; }
}

export function loadManifest(id: string): Manifest | undefined {
  const inMemory = jobs.get(id)?.manifest;
  if (inMemory) return inMemory;
  if (!/^(?:explore|map)-[a-z0-9]+$/.test(id)) return undefined;
  for (const file of [join(explorationDir(), `${id}.json`), projectFiles.get(id)].filter((f): f is string => !!f)) {
    if (!existsSync(file)) continue;
    try { return parseExplorationFile(readFileSync(file, 'utf8'), file).manifest; } catch { /* next */ }
  }
  // A map saved before 3.0 sits in the temp folder: read it and copy it to the current folder (the temp copy is left).
  const old = join(legacyExplorationDir(), `${id}.json`);
  if (old !== join(explorationDir(), `${id}.json`) && existsSync(old)) {
    try {
      const manifest = parseExplorationFile(readFileSync(old, 'utf8'), old).manifest;
      saveManifest(id, manifest);
      return manifest;
    } catch { /* unreadable */ }
  }
  return undefined;
}

/**
 * The map named by a job id, or read from a map file in the user's project (written next to generated tests as
 * exploration/<jobId>.json): another machine, a CI runner or a later session can extend or regenerate the tests from it
 * without a new crawl. Throws with what to do when neither is found.
 */
export function resolveManifest(a: { jobId?: string; explorationFile?: string; mapContent?: string }): { id: string; manifest: Manifest; file?: string } {
  // A map file's CONTENT handed back by the agent: under Docker the server cannot read a
  // file in the user's project, so a downloaded map would otherwise be a dead end. It is saved here, and its id works for
  // later calls (mapFrom, resumeFrom) while this server keeps it.
  if (a.mapContent) {
    const { jobId, manifest } = parseExplorationFile(a.mapContent, 'the map content');
    if (a.jobId && a.jobId !== jobId) throw new Error(`the map content is ${jobId}, not ${a.jobId}.`);
    saveManifest(jobId, manifest);
    return { id: jobId, manifest };
  }
  if (a.explorationFile) {
    const bad = validateInputPath(a.explorationFile);
    if (bad) throw new Error(isAbsolute(a.explorationFile) ? bad : `${bad} A relative path is read from the client's workspace folder, and none holds ${a.explorationFile}: give the full path.`);
    if (!existsSync(a.explorationFile)) throw new Error(`${a.explorationFile} does not exist on ${getDeploymentMode() === 'local' ? 'this machine' : 'the MCP server (it runs in a container: the path must be valid there)'}.`);
    const { jobId, manifest } = parseExplorationFile(readFileSync(a.explorationFile, 'utf8'), a.explorationFile);
    if (a.jobId && a.jobId !== jobId) throw new Error(`${a.explorationFile} holds exploration ${jobId}, not ${a.jobId}.`);
    projectFiles.set(jobId, a.explorationFile);
    return { id: jobId, manifest, file: a.explorationFile };
  }
  if (!a.jobId) throw new Error('give jobId (an exploration of this server or saved here) or explorationFile (a map saved with the tests, exploration/<jobId>.json).');
  const manifest = loadManifest(a.jobId);
  if (!manifest) throw new Error(`no exploration ${a.jobId} in this server run or in ${explorationDir()}. If the tests were generated earlier, pass explorationFile = the exploration/${a.jobId}.json saved with them.`);
  return { id: a.jobId, manifest, ...(projectFiles.has(a.jobId) ? { file: projectFiles.get(a.jobId) } : {}) };
}

/** A map's summary. `m` is judged by today's rules first (judgeStored): routes, frontier and the stop reason agree. */
/** The hand-off to the other mode: offered, never started without the user's yes. */
const guidedOffer = (id: string) => {
  const keep = mapStorageWarning();
  return `\nNext, if the user wants cases this map does not suggest: a GUIDED session can start from it (start_inspection_session mapFrom ${id}; go_to_screen replays any mapped screen). Ask the user first.${keep ? `\n${keep}` : ''}`;
};

/** One saved or running map, as the per-app list shows it. */
export interface MapEntry { jobId: string; appId: string; platform: string; build: string; repositoryId?: number; source: string; date: string; screens: number; accepted: number; routesLeft: number; status: string }

/** The build a map is of: release/build when known, else the version, else "unknown". */
const buildOf = (m: Manifest) => (m.app.appReleaseVersion || m.app.appBuildVersion ? [m.app.appReleaseVersion, m.app.appBuildVersion].filter(Boolean).join('/') : m.app.version) || 'unknown';

/**
 * What app_map_status waitSeconds waits for: during the crawl, the number of screens mapped
 * ("12 screen(s), 50 tap(s): following …" → "12 screen(s)"); before it (session start and the like), the whole line.
 * The tap count and the activity change every few seconds: returning on those made one crawl cost 40–150 status calls.
 */
export function progressMilestone(progress: string): string {
  return /^\d+ screen\(s\)/.exec(progress)?.[0] ?? progress;
}

/**
 * Waits until the run ends, or a new screen is recorded once at least `minMs` has passed, or `ms` passes. A new screen
 * alone used to end the wait, so a 40-screen crawl took 54 status calls, several in the same minute; the end of the
 * run still answers at once. `minMs` defaults to 80% of the wait, at most MILESTONE_MIN_WAIT_MS (with 30 s, a busy
 * 30-minute crawl still took 43 calls of 60 s). `stepMs` is a test seam.
 */
export const MILESTONE_MIN_WAIT_MS = 48_000;
export async function waitForMilestone(job: () => { status: string; progress: string }, ms: number, stepMs = 1000, minMs = Math.min(ms * 0.8, MILESTONE_MIN_WAIT_MS)): Promise<void> {
  const was = progressMilestone(job().progress);
  const started = Date.now();
  const until = started + ms;
  while (Date.now() < until && job().status === 'running' && (Date.now() - started < minMs || progressMilestone(job().progress) === was)) await new Promise((r) => setTimeout(r, stepMs));
}

/**
 * The map to use for each app, with why (one line): the one holding accepted flows (tests are written from them),
 * else the one with the most screens, else the newest. A newer but smaller map (a short re-run) must not hide a fuller
 * one. Only finished maps count. `maps` is newest first. Copies of one version in different repository builds (two
 * projects each hold one) are told apart by `held`: a project key can install only its own, and a map of the other
 * project's copy was marked "use this" on the Grid project.
 */
export function bestMaps(maps: MapEntry[], held: Map<string, boolean> = new Map()): Map<string, string> {
  // ONE map per app. A pick per build marked two maps of one app "use this": the one with the accepted flows, and a
  // guided-session map whose build is not known as "the most screens of this build". `held` (jobId → the active
  // project holds that repository build) leaves out another project's copy and prefers this project's.
  const apps = new Map<string, MapEntry[]>();
  for (const e of maps) if (e.status === 'done' && held.get(e.jobId) !== false) { const k = `${e.platform}|${e.appId}`; apps.set(k, [...(apps.get(k) ?? []), e]); }
  const out = new Map<string, string>();
  const byDate = (a: MapEntry, b: MapEntry) => (b.date ?? '').localeCompare(a.date ?? '');
  const sameBuild = (a: MapEntry, b: MapEntry) => a.build === b.build && (a.repositoryId ?? 0) === (b.repositoryId ?? 0);
  // This project's build, then any known build, then a map whose build is not known.
  const tier = (e: MapEntry) => (held.get(e.jobId) ? 2 : e.build !== 'unknown' ? 1 : 0);
  for (const all of apps.values()) {
    // Maps holding accepted flows first: the NEWEST is the user's latest choice (a count alone let an older 1-flow map
    // with more screens win over a newer one with 3). Without accepted flows: the build mapped last, there the most
    // screens, then the newest.
    const withFlows = all.filter((e) => e.accepted > 0);
    const pool = withFlows.length ? withFlows : all;
    const top = Math.max(...pool.map(tier));
    const first = pool.filter((e) => tier(e) === top);
    const newest = [...first].sort(byDate)[0];
    const pick = withFlows.length
      ? [...first].sort((a, b) => byDate(a, b) || b.accepted - a.accepted)[0]
      : first.filter((e) => sameBuild(e, newest)).sort((a, b) => b.screens - a.screens || byDate(a, b))[0];
    const list = all.filter((e) => sameBuild(e, pick));
    const of = pick.build === 'unknown' ? 'of this app (its build is not known)' : 'of this build';
    const othersWithFlows = list.filter((e) => e !== pick && e.accepted > 0);
    const why = list.length === 1 ? `the only finished map ${of}`
      : pick.accepted > 0 ? (othersWithFlows.length
        ? `the newest map ${of} with accepted flows (${pick.accepted}); ${othersWithFlows.slice(0, 2).map((e) => `${e.jobId} also holds ${e.accepted}`).join(', ')}${othersWithFlows.length > 2 ? ` and ${othersWithFlows.length - 2} more map(s) hold some` : ''}`
        : `it holds the ${pick.accepted} accepted flow(s) ${of}`)
      : list.some((e) => e !== pick && e.screens < pick.screens) ? `the most screens ${of} (${pick.screens})`
      : `the newest ${of}`;
    out.set(pick.jobId, why);
  }
  return out;
}

// Maps listed in full per app by app_map_status without jobId: one app's 49 maps answered 13,255 characters to find one.
const LIST_PER_APP = 8;
const LIST_PER_APP_ALL_APPS = 3;

/** Every map this server holds (running and finished in this run, and saved in the maps folder), newest first. */
export function listMaps(): MapEntry[] {
  const out = new Map<string, MapEntry>();
  const entry = (jobId: string, m: Manifest, status: string): MapEntry => ({
    jobId, appId: m.app.appId, platform: m.app.platform, build: buildOf(m), ...(m.app.repositoryId ? { repositoryId: m.app.repositoryId } : {}),
    source: m.source ?? 'exploration', date: m.finishedAt ?? m.startedAt, screens: m.screens.length,
    accepted: (m.acceptedFlows ?? []).length, routesLeft: status === 'running' ? 0 : resumableRoutes(judgeStored(structuredClone(m))).length, status,
  });
  const dir = explorationDir();
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => /^(?:explore|map)-[a-z0-9]+\.json$/.test(f)); } catch { /* no folder yet */ }
  for (const f of files) {
    try { const { jobId, manifest } = parseExplorationFile(readFileSync(join(dir, f), 'utf8'), f); out.set(jobId, entry(jobId, manifest, 'done')); } catch { /* unreadable: skipped */ }
  }
  for (const job of jobs.values()) {
    const m = job.manifest ?? job.live;
    if (m?.app?.appId) out.set(job.id, entry(job.id, m, job.status));
  }
  return [...out.values()].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
}

/** The newest finished map of the same app on ANOTHER build than `of` (what a new build is compared with). */
export function previousBuildMap(of: Manifest, ofId: string): MapEntry | undefined {
  const build = buildOf(of);
  return listMaps().find((e) => e.jobId !== ofId && e.status === 'done' && e.appId === of.app.appId && e.platform === of.app.platform && e.build !== build && e.screens > 0);
}

// Per screen in the default status answer. A finished map of a banking app (statement rows, 13 screens) answered with 63,000
// characters on one line, over the client's limit for a tool result; the whole map stays in the file and in detail: "full".
const COMPACT_ROUTES = 15;
const COMPACT_CHECKS = 8;
const COMPACT_FRONTIER = 20;
const capped = <T,>(list: T[] | undefined, n: number): { list: T[]; more?: number } => {
  const all = list ?? [];
  return all.length > n ? { list: all.slice(0, n), more: all.length - n } : { list: all };
};

// The whole default answer: a 40-screen crawl still made 59,000-68,000 characters with the per-screen caps, over the
// client's limit (it saved the answer to a file of one line and the agent spent about 6 calls searching it).
export const COMPACT_BUDGET = 20_000;

/**
 * The map in a size an agent can take in: every screen, its first routes, checks and untapped controls, with counts.
 * Over COMPACT_BUDGET the screens are given as a digest (title, how it is reached, counts, the destructive controls not
 * tapped), and if that is still too big the last screens are left out (`screensMore`). E-mail addresses (an account's
 * address as a screen title) are masked here, and in the full view too (withoutAddresses); only the server's saved map
 * keeps them, since its locators may hold them.
 */
/**
 * The screen a title names: the exact title (letter case aside) first, else the one title that contains the words. Several
 * or none: an error that lists the titles to choose from.
 */
export function pickScreen<S extends { title: string }>(screens: S[], wanted: string): { screen: S } | { error: string } {
  const w = wanted.trim().toLowerCase();
  const titles = (list: S[]) => list.map((s) => `"${s.title}"`).join(', ');
  if (!w) return { error: `screen is empty. The map's screens: ${titles(screens)}.` };
  const exact = screens.filter((s) => s.title.trim().toLowerCase() === w);
  if (exact.length >= 1) return { screen: exact[0] };
  const part = screens.filter((s) => s.title.toLowerCase().includes(w));
  if (part.length === 1) return { screen: part[0] };
  if (part.length > 1) return { error: `"${wanted}" is part of ${part.length} screen titles: ${titles(part)}. Name one of them.` };
  return { error: `No screen of this map is titled "${wanted}". Its screens: ${titles(screens)}.` };
}

export function compactManifest(m: Manifest, budget = COMPACT_BUDGET): Record<string, unknown> {
  const mask = (o: Record<string, unknown>) => JSON.parse(maskEmails(JSON.stringify(o))) as Record<string, unknown>;
  const full = mask(compactScreens(m));
  if (JSON.stringify(full).length <= budget) return full;
  const { screens, frontier, ...rest } = m;
  const f = capped(frontier, COMPACT_FRONTIER);
  const digest = screens.map((s) => {
    const destructive = untapped(s).filter((n) => n.kind === 'destructive').map((n) => n.label);
    return {
      title: s.title, ...(s.login ? { login: s.login } : {}),
      reachedBy: s.path.map((p) => p.label),
      routes: s.navigation.length, routeLabels: s.navigation.slice(0, 6).map((n) => n.label),
      checks: s.assertable?.length ?? 0, notTapped: untapped(s).length,
      ...(destructive.length ? { destructiveNotTapped: destructive } : {}),
    };
  });
  const out: Record<string, unknown> = {
    ...rest, frontier: f.list, ...(f.more ? { frontierMore: f.more } : {}), screens: digest,
    fullMap: `The map is too large to show whole (${screens.length} screens): each screen is a digest here. Every route, check and locator: app_map_status detail: "full", or the saved file.`,
  };
  let shown = mask(out);
  while (JSON.stringify(shown).length > budget && digest.length > 1) {
    digest.splice(Math.max(1, Math.floor(digest.length * 0.8)));
    out.screens = digest;
    out.screensMore = screens.length - digest.length;
    shown = mask(out);
  }
  return shown;
}

function compactScreens(m: Manifest): Record<string, unknown> {
  const { screens, frontier, ...rest } = m;
  const writes = m.settings?.allowWritePaths ?? false;
  const f = capped(frontier, COMPACT_FRONTIER);
  return {
    ...rest,
    frontier: f.list,
    ...(f.more ? { frontierMore: f.more } : {}),
    // A screen's route repeats the locators of the screens before it, and its checks and untapped controls carry one
    // locator each: 17 screens of a banking app still made 44,000 characters. Here: route labels, routes with their
    // locators, checks and untapped controls by label.
    screens: screens.map((s) => {
      const nav = capped(s.navigation, COMPACT_ROUTES);
      const checks = capped(s.assertable, COMPACT_CHECKS);
      const nv = capped(untapped(s), COMPACT_CHECKS);
      return {
        ...s,
        path: s.path.map((p) => p.label),
        navigation: nav.list.map(({ rows, ...n }) => ({ ...n, ...(rows?.length ? { similarRows: rows.length } : {}) })),
        ...(nav.more ? { navigationMore: nav.more } : {}),
        assertable: checks.list.map((a) => a.label),
        ...(checks.more ? { assertableMore: checks.more } : {}),
        notVisited: nv.list.map((n) => `${n.label} (${notTappedWords(n, writes)})`),
        ...(nv.more ? { notVisitedMore: nv.more } : {}),
      };
    }),
    fullMap: 'Lists are cut here (…More = how many were left out). The whole map: app_map_status detail: "full", or the saved file.',
  };
}

/** What an untapped control's kind means, in words ("unknown" read as "the effect of this is not known to anyone"). */
const KIND_WORDS: Record<string, string> = { unknown: 'effect not known: not tapped', action: 'may change data: not tapped', destructive: 'destructive: never tapped without the user', input: 'text field', choice: 'drop-down' };
const kindWords = (k: string) => KIND_WORDS[k] ?? k;

type Untapped = Manifest['screens'][number]['notVisited'][number];
/**
 * Why a control was not tapped, from the map's own reason. The kind alone called a link to another web site, a switch
 * and a form's save button all "may change data: not tapped", also in a run that allowed write paths. Only the two
 * reasons a read-only run gives every button (write paths not allowed) keep the short kind words.
 */
export function notTappedWords(n: Pick<Untapped, 'label' | 'kind' | 'reason'>, allowWritePaths: boolean): string {
  if (n.kind !== 'action' && n.kind !== 'unknown') return kindWords(n.kind);
  let own = (n.reason ?? '').trim();
  if (own.startsWith(`"${n.label}"`)) own = own.slice(n.label.length + 2).replace(/^\s*:?\s*(?:is\s+)?/, '');
  if (/write paths not allowed/.test(own)) return allowWritePaths ? 'not tapped in an earlier read-only run' : kindWords(n.kind);
  // Without a reason (an older map): the kind, but never "may change data" where write paths were allowed.
  if (!own) return n.kind === 'action' && allowWritePaths ? 'not tapped' : kindWords(n.kind);
  return own.replace(/\s+\(.*$/s, '').slice(0, 100);
}
/**
 * A screen's untapped controls as the status answers list them: without the login's own submit control. The login used
 * that button, and "Sign In (effect not known: not tapped)" on the login screen read as a gap in the map.
 */
export function untapped(s: Manifest['screens'][number]): Untapped[] {
  const submit = s.loginLocators?.submit;
  const all = s.notVisited ?? [];
  if (!submit) return all;
  // The login may hold the button by its text while the untapped entry holds it by id: the same control when the
  // submit locator is, or quotes, the entry's label.
  const names = (label: string) => !!label && (submit.value === label || submit.value.includes(`'${label}'`) || submit.value.includes(`"${label}"`));
  return all.filter((n) => !((n.kind === 'unknown' || n.kind === 'action') && ((n.locator?.using === submit.using && n.locator.value === submit.value) || names(n.label))));
}

function summary(m: Manifest): string {
  const open = resumableRoutes(m);
  const lines = [
    // First, so it is never skimmed past: the run saw the app's data change. On a shared phone the user must check it.
    ...(m.dataChanges?.length ? [`⚠ THE APP CHANGED during this ${m.settings?.allowWritePaths ? '' : 'read-only '}run (${m.dataChanges.length}): ${m.dataChanges.map((c) => `after "${c.route}" on "${c.screen}", ${c.change}`).join('; ')}. Tell the user: check the app on ${m.device.name} and undo what was left${m.settings?.allowWritePaths ? '' : '; those routes are never followed again'}.`] : []),
    `App ${m.app.appId}${m.app.version ? ` version ${m.app.version}` : ''} (${m.app.platform}) on ${m.device.name} (${m.device.os} ${m.device.version}).`,
    `${m.screens.length} screen(s), ${m.taps} tap(s)${(m.runs ?? 1) > 1 ? ` over ${m.runs} runs` : ''}. Stopped: ${m.stoppedBecause}.`,
    ...(open.length ? [`Not yet followed: ${open.length} route(s), e.g. ${open.slice(0, 4).map((f) => `${f.label} on ${f.screen}`).join('; ')}. To continue: start_app_exploration with resumeFrom (and the same test login); screens already mapped are kept.`] : []),
    ...(m.timing ? [`Render timing: screens settled in ${(m.timing.medianSettleMs / 1000).toFixed(1)} s typically, ${(m.timing.slowestSettleMs / 1000).toFixed(1)} s at the slowest (${m.timing.transitions} transitions${m.timing.unstable ? `; ${m.timing.unstable} never stopped changing` : ''}). Generated tests wait for an element of the next screen (explicit waits, never sleeps), with a timeout well above the slowest.`] : []),
    '',
    ...m.screens.map((s, i) => {
      const route = s.path.length ? ` — reached by: ${s.path.map((p) => p.label).join(' → ')}` : ' — start screen';
      const nav = s.navigation.length ? `\n   navigation: ${s.navigation.slice(0, COMPACT_ROUTES).map((n) => `${n.label}${n.leadsTo ? ` → ${n.leadsTo}` : n.note ? ` (${n.note})` : ''}`).join('; ')}${s.navigation.length > COMPACT_ROUTES ? ` … +${s.navigation.length - COMPACT_ROUTES}` : ''}` : '';
      const left = untapped(s);
      const nv = left.length ? `\n   not tapped: ${left.slice(0, 8).map((n) => `${n.label} (${notTappedWords(n, m.settings?.allowWritePaths ?? false)})`).join('; ')}${left.length > 8 ? ` … +${left.length - 8}` : ''}` : '';
      return `${i + 1}. ${s.title}${s.login ? ` [login ${s.login}]` : ''}${route}${nav}${nv}`;
    }),
    ...(m.notes.length ? ['', 'Notes:', ...m.notes.map((n) => `- ${n}`)] : []),
    '',
    m.screens.length
      ? 'Next: confirm with the user which flows matter (use cases), then write test steps ONLY from the locators of this map (app_map_flows, then get_test_boilerplate mapId with the accepted flows; every locator: app_map_status detail: "full"), and validate_test_script.'
      : 'Nothing was mapped, so no map was saved: tell the user why it stopped (above) and what would fix it, then start again.',
  ];
  return maskEmails(lines.join('\n'));
}

let shutdownHooked = false;
export function registerExplorationTools(server: McpServer): void {
  if (!shutdownHooked) { shutdownHooked = true; onShutdown((reason) => { saveRunningExplorations(reason); }); }
  server.tool(
    'start_app_exploration',
    'AUTOMATIC mode of building tests (the GUIDED mode is start_inspection_session). ' +
    'App exploration (map my app, crawl the app, discover its screens): opens a session on a real device and maps THE USER\'S app ' +
    'read-only into a manifest of screens, how to reach each one, the navigation between them and locators verified on the app. ' +
    'Use it to turn the placeholder steps of get_test_boilerplate into steps from the real app. The FIRST input is always the ' +
    'user\'s app, its version and its OS: ask for them; never explore a sample app unless the user is learning with the demo. ' +
    'Runs in the background (default budget 30 minutes / 40 screens, one device held meanwhile): answers at once with a jobId; ' +
    'END YOUR TURN and check app_map_status later. Call it FIRST WITHOUT allowWritePaths: the server checks the app, the ' +
    'build and the test login, and either names what is wrong or answers with the ONE question to ask the user for the whole ' +
    'session: may it follow paths that could write data (allowWritePaths)? No: only navigation (tabs, menus, list rows, back) is ' +
    'tapped. Yes: buttons whose effect is unknown and write paths (pay, transfer, save) may be tapped too — but nothing is ever ' +
    'typed or submitted with data. Destructive actions (delete, remove, reset, sign out) are NEVER tapped by the crawl: each needs ' +
    'the user\'s own confirmation, so they are listed for the user. Switches and text fields are never touched. A login screen stops ' +
    'it unless the user named a test login: testLogin = the NAME of a login the user saved in a terminal with "setup app-login <name>" ' +
    '(password in the OS keychain), or loginUserEnv / loginPasswordEnv = names of environment variables set in this server\'s ' +
    'configuration. Never ask the user to type a password into the chat, and never repeat one. A large app: raise maxScreens / ' +
    'maxMinutes / maxDepth when the user asks for a deeper scan, or map it in chunks: a run that stops on its budget can be ' +
    'continued with resumeFrom = its jobId (also after a restart); only routes not yet followed are explored.',
    {
      platform: z.enum(['android', 'ios']).describe('The app\'s OS.'),
      appId: z.number().int().optional().describe('The app in the repository (list_applications): its package / bundle id, activity and version come from the record.'),
      packageName: z.string().optional().describe('Android package, when there is no repository id. Needs appVersion.'),
      mainActivity: z.string().optional().describe('Android launch activity, with packageName.'),
      bundleIdentifier: z.string().optional().describe('iOS bundle id, when there is no repository id. Needs appVersion.'),
      installedApp: z.boolean().optional().describe('The app is already on the phones (preinstalled like Google Maps or Apple Maps, or installed outside the repository): give packageName / bundleIdentifier; it is launched, never installed, and its version is read from the phone (Android). A phone without it stops the run with that reason.'),
      appVersion: z.string().optional().describe('The version being explored (from the record when appId is given).'),
      deviceQuery: z.string().optional().describe('Device query, e.g. "@os=\'android\' and @model=\'SM-G981U\'". To use a phone from find_available_device: "@serialnumber=\'<its serialNumber>\'" (not its id). Default: a free phone of the platform.'),
      region: z.string().optional().describe('Region code from find_available_device.'),
      maxScreens: z.number().int().min(1).max(200).optional().describe('Stop after this many screens (default 40).'),
      maxMinutes: z.number().int().min(2).max(120).optional().describe('Stop after this many minutes (default 30, up to 120). For more, continue with resumeFrom.'),
      maxDepth: z.number().int().min(1).max(10).optional().describe('How many taps deep from the start screen (default 6).'),
      resumeFrom: z.string().regex(/^(?:explore|map)-[a-z0-9]+$/).optional().describe('jobId of an earlier exploration of the SAME app to continue: its screens are kept and only the routes it did not follow are explored. The app and version come from it; give the same testLogin (or it is read from the earlier run). maxScreens / maxMinutes then count only THIS run (new screens), so keep the user\'s values: never raise a limit the user set without asking.'),
      mode: z.enum(['guided', 'automatic']).optional().describe('How the USER wants to build tests: automatic (this tool maps every reachable screen) or guided (start_inspection_session: they lead screen by screen). Pass it when their request said which; leave it out and the first answer gives the question to ask.'),
      allowWritePaths: z.boolean().optional().describe('The USER\'s answer, asked once per session: may the crawl follow paths that could write data? Never covers destructive actions. Leave it out on the first call: the server checks the app and the login, then gives the question to ask; call again with the answer.'),
      allowedDomains: z.array(z.string().regex(/^(\*|(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+)$/i)).optional().describe('Web pages the crawl may follow: these domains and their subdomains (example.com also allows help.example.com; ["*"] = any site). Default: the site of the first web page the app shows. A link to another site is recorded, not followed. Ask the user only if the app links to other sites they want mapped.'),
      testLogin: z.string().optional().describe('NAME of a test login the user saved with "setup app-login <name>" (e.g. "myapp"). The server reads it; the password is never returned.'),
      loginUserEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional().describe('NAME of the environment variable on the server that holds the test login\'s user name (e.g. "MYAPP_USER"). With loginPasswordEnv.'),
      loginPasswordEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional().describe('NAME of the environment variable that holds its password. The value is read by the server and never returned.'),
      outputFormat: outputFormatParam,
    },
    async (a) => {
      try {
        if (a.installedApp && a.appId !== undefined) throw new Error('installedApp is for an app that is NOT in the repository: give packageName / bundleIdentifier instead of appId (a repository app is installed by the session).');
        // A resume names the app through its saved map, so installedApp needs no package or bundle id with resumeFrom.
        if (a.installedApp && !a.resumeFrom && !(a.platform === 'android' ? a.packageName : a.bundleIdentifier)) throw new Error('installedApp needs packageName (Android) or bundleIdentifier (iOS).');
        const prev = a.resumeFrom ? loadManifest(a.resumeFrom) : undefined;
        if (a.resumeFrom && !prev) throw new Error(`no saved exploration ${a.resumeFrom} (looked in this server run and in ${explorationDir()}). Start a new exploration instead.`);
        if (prev && prev.app.platform !== a.platform) throw new Error(`exploration ${a.resumeFrom} is of a ${prev.app.platform} app, not ${a.platform}.`);
        if (prev && !prev.screens.length) throw new Error(`exploration ${a.resumeFrom} mapped no screens (${prev.stoppedBecause}), so there is nothing to continue: start a new exploration${/front|crash/.test(prev.stoppedBecause) ? ` on another phone (it ran on ${prev.device.name})` : ''}.`);
        // Judged as the resume will see it: with write paths allowed now, the controls skipped for that reason count.
        const resumeView = prev ? structuredClone(prev) : undefined;
        if (resumeView) reopenForWrites(resumeView, a.allowWritePaths ?? false);
        if (prev && resumeView && !resumableRoutes(resumeView, a.allowWritePaths ?? prev.settings?.allowWritePaths ?? false).length) {
          // A map made under older rules can list routes today's rules never tap (an App Store page, Get): say so, not "depth".
          const forbidden = prev.frontier?.length ?? 0;
          throw new Error(forbidden
            ? `exploration ${a.resumeFrom} has nothing left a resume may follow: the ${forbidden} route(s) it left are ones an exploration does not tap under today's rules (${FORBIDDEN_KINDS}). Its map is complete as it is; nothing was started.`
            : `exploration ${a.resumeFrom} has no routes left to follow: it is complete within its depth limit${prev.settings ? ` (${prev.settings.maxDepth} taps)` : ''}. A larger maxDepth needs a new exploration.`);
        }
        let appIdStr = prev ? prev.app.appId : a.platform === 'android' ? a.packageName : a.bundleIdentifier;
        let activity = a.mainActivity;
        let version = a.appVersion;
        let pin: { appReleaseVersion?: string; appBuildVersion?: string } = a.appVersion && !a.installedApp ? { appReleaseVersion: a.appVersion } : {};
        const buildNotes: string[] = [];
        let appRef: string | undefined;
        if (prev) {
          activity = prev.app.activity;
          appRef = prev.app.appRef;
          version = prev.app.version;
          pin = { appReleaseVersion: prev.app.appReleaseVersion, appBuildVersion: prev.app.appBuildVersion };
        } else if (a.appId !== undefined) {
          // A project key gets the same 403 "does not exist" for a deleted build and another project's: say which it can be.
          // One statement (missingBuildText): the answer used to stack "was not found", the failed call's name, the
          // platform's "The application does not exist" and then "may be deleted or assigned to another project".
          const app = await getApplicationInfo(a.appId).catch(async (e: Error) => {
            throw new Error(`${await missingBuildText(a.appId!, e.message, 'application')} Ask the user which app to explore; no other app is used in its place.`);
          });
          appIdStr = (a.platform === 'android' ? app.packageName : app.bundleIdentifier) ?? undefined;
          if (!appIdStr) throw new Error(`application ${a.appId} has no ${a.platform === 'android' ? 'Android package' : 'iOS bundle id'}: check the platform.`);
          activity = activity ?? app.mainActivity ?? undefined;
          version = version ?? app.releaseVersion ?? app.buildVersion ?? undefined;
          // The platform installs a build by package + version, not by repository id, and only from the session's own
          // project, so a build of another project is refused here: the map would name a build the session did not install.
          const project = await getMyAccountInfo().then((i) => i.project?.name).catch(() => undefined);
          const assigned = (app.projectsInfo ?? []).map((x) => x.name);
          if (project && assigned.length && !assigned.includes(project)) {
            const here = await getApplications({ packageName: appIdStr }).then((l) => l.filter((x) => (x.projectsInfo ?? []).some((q) => q.name === project))).catch(() => []);
            throw new Error(`build ${a.appId} is assigned to ${assigned.join(', ')}, not to the active project ${project}: a session here can only install that project's builds${here.length ? ` (${here.map((x) => `${x.id}: version ${x.releaseVersion ?? '?'} build ${x.buildVersion ?? '?'}`).join('; ')})` : ' (it has none of this app)'}. ASK THE USER which they want: explore one of those, or switch to a profile of ${assigned.join(' / ')}. If the user does not choose (skips the question), STOP: never explore a different build than the one they named, and never switch_environment on your own: it changes the profile for everything that follows.`);
          }
          pin = { appReleaseVersion: app.releaseVersion ?? undefined, appBuildVersion: app.buildVersion ?? undefined };
          // The exact build: by its unique name when no other build of this app in the project has it.
          // An unknown name is refused by the platform.
          // Builds with one version can still differ (for example signed variants of one release and build),
          // so version alone is only the fallback.
          // A project-role key sees records with empty project lists (the list is already its own project's).
          const inProject = project ? await getApplications({ packageName: appIdStr }).then((l) => (l.some((x) => (x.projectsInfo ?? []).length) ? l.filter((x) => (x.projectsInfo ?? []).some((q) => q.name === project)) : l)).catch(() => []) : [];
          const uniq = app.uniqueName?.trim();
          if (uniq && !inProject.some((x) => x.id !== a.appId && x.uniqueName?.trim() === uniq)) appRef = `cloud:uniqueName=${uniq}`;
          const twins = inProject.filter((x) => x.id !== a.appId && x.releaseVersion === app.releaseVersion && x.buildVersion === app.buildVersion);
          if (twins.length && !appRef) buildNotes.push(`${twins.length + 1} builds in ${project} share version ${app.releaseVersion} build ${app.buildVersion} and have no unique name of their own (${[a.appId, ...twins.map((x) => x.id)].join(', ')}): the session installs one of them, and which one cannot be chosen here.`);
        }
        if (!appIdStr) throw new Error('name the app to explore: appId (repository), or packageName / bundleIdentifier with appVersion. Ask the user for their app, its version and its OS.');
        if (!prev && a.appId === undefined && !version && !a.installedApp) throw new Error('appVersion is required with packageName / bundleIdentifier: a manifest describes one version of the app.');
        let login: { username: string; password: string; source: string } | undefined;
        if (a.testLogin && (a.loginUserEnv || a.loginPasswordEnv)) throw new Error('give testLogin OR loginUserEnv / loginPasswordEnv, not both.');
        // A resume reads the login the earlier run named (names only are kept), unless the caller names one.
        const ref: LoginRef | undefined = a.testLogin || a.loginUserEnv || a.loginPasswordEnv
          ? { testLogin: a.testLogin, userEnv: a.loginUserEnv, passwordEnv: a.loginPasswordEnv }
          : prev?.settings?.loginRef;
        const loginName = ref?.testLogin;
        const userEnv = ref?.userEnv;
        const passEnv = ref?.passwordEnv;
        if (loginName) {
          const r = resolveAppLogin(loginName, setupCommand());
          if (!r.username || !r.password) throw new Error(`${r.reason}. Never ask for the password in the chat.`);
          login = { username: r.username, password: r.password, source: `the saved test login ${loginName.trim().toLowerCase()}` };
        } else if (userEnv || passEnv) {
          // The values are typed into the app on a shared device: never the server's own credentials or settings, nor a
          // variable named as a key, token or secret.
          const refused = [['loginUserEnv', userEnv], ['loginPasswordEnv', passEnv]].map(([param, name]) => (name ? loginEnvRefusal(param!, name) : undefined)).find(Boolean);
          if (refused) throw new Error(refused);
          const u = userEnv ? process.env[userEnv] : undefined;
          const pw = passEnv ? process.env[passEnv] : undefined;
          if (!u || !pw) throw new Error(`the test login needs both a user-name and a password variable; not set for this server (or empty): ${[!userEnv ? 'loginUserEnv (not given)' : !u ? userEnv : '', !passEnv ? 'loginPasswordEnv (not given)' : !pw ? passEnv : ''].filter(Boolean).join(', ')}. AI clients usually pass only variables named in the server's own configuration (its env block), not the whole system environment. Simpler: the user saves the login once in a terminal with "${setupCommand()} app-login <name>" and you pass testLogin. Never ask for the password in the chat.`);
          login = { username: u, password: pw, source: `${userEnv} / ${passEnv}` };
        }
        // The write-paths question comes AFTER the app, build and login checks (so the user is never asked it
        // before a missing login is found).
        if (a.mode === 'guided') {
          const t = 'The user wants a GUIDED session: start_inspection_session (they lead you screen by screen; it records a map of the screens, saved when it stops, usable like an exploration\'s). Nothing was started here.';
          return respond(a.outputFormat, { status: 'use_inspection', nextStep: t }, t);
        }
        if (a.allowWritePaths === undefined) {
          const what = `${appIdStr}${version ? ` ${version}` : ''} (${a.platform})${login ? `, test login from ${login.source}` : ''}`;
          // The two ways to build tests are easy to confuse ("start a session to generate a test for app ABC"), so the
          // first answer asks which, together with the write-path question. Skipped when the
          // user's request already said which (the agent passes mode).
          const modeQ = a.mode === 'automatic' || a.resumeFrom ? '' :
            '1) GUIDED or AUTOMATIC? Guided: the user leads you screen by screen and tests are written for the cases they pick ' +
            '(start_inspection_session; it records a map too). Automatic: you map every screen you can reach read-only, in the ' +
            'background (up to 30 minutes), then propose tests from the map. Skip this question if their request already said ' +
            'which ("map / explore the app" = automatic; "let\'s go through it together" = guided). 2) If automatic: ';
          const ask =
            `Checked: ${what}. Nothing was started and no device is held. Now ask the user${modeQ ? ', in ONE message:' : ' ONE question for this session:'} ${modeQ}may the ` +
            'exploration tap buttons that could write data (transfer, pay, save, buttons whose effect is unknown)? No: navigation ' +
            'only (tabs, menus, list rows, back). Destructive actions (delete, sign out …) are never tapped either way, and nothing ' +
            'is typed except the test login. Then call start_app_exploration again with the same arguments, mode "automatic" and ' +
            'allowWritePaths = their answer' + (modeQ ? ', or start_inspection_session if they chose guided.' : '.');
          return respond(a.outputFormat, { status: 'needs_answer', app: what, question: modeQ ? 'mode+allowWritePaths' : 'allowWritePaths', nextStep: ask }, ask);
        }
        // Time + random, so two explorations started in the same millisecond never share an id.
        let id: string;
        do id = `map-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`; while (jobs.has(id) || loadManifest(id));
        const abort = new AbortController();
        const job: Job = { id, status: 'running', startedAt: Date.now(), progress: 'starting', abort, label: `${appIdStr}${version ? ` ${version}` : ''}` };
        jobs.set(id, job);
        const opts = {
          maxScreens: a.maxScreens ?? 40, maxMinutes: a.maxMinutes ?? 30, maxDepth: a.maxDepth ?? prev?.settings?.maxDepth ?? 6, login, allowWritePaths: a.allowWritePaths === true,
          ...(ref ? { loginRef: ref } : {}), ...(prev ? { resume: prev } : {}),
          ...(a.allowedDomains?.length ? { allowedDomains: a.allowedDomains } : {}),
          onManifest: (m: Manifest) => { job.live = m; },
        };
        exploreApp({ platform: a.platform, appId: appIdStr, activity, repositoryId: prev?.app.repositoryId ?? a.appId, version, ...pin, ...(appRef ? { appRef } : {}), ...(a.installedApp || prev?.app.source === 'installed' ? { installed: true } : {}), deviceQuery: a.deviceQuery ?? prev?.settings?.deviceQuery, region: a.region ?? prev?.settings?.region }, opts, (t) => { if (t !== job.progress) { job.progress = t; job.progressAt = Date.now(); } }, abort.signal)
          .then((m) => {
            for (const n of buildNotes) if (!m.notes.includes(n)) m.notes.push(n);
            // A run that was cancelled (by the user, or by a stopping server) was saved as it stood then, with that
            // reason: the copy stays.
            if (job.status !== 'running' && job.savedTo) return;
            // A run that mapped nothing (no phone had the app, the app never opened) leaves no map: it would only add an
            // empty entry to the user's map list.
            if (m.screens.length) job.savedTo = saveManifest(id, m);
            if (job.status === 'running') { job.status = 'done'; job.manifest = m; }
          })
          .catch((e: Error) => { if (job.status === 'running') { job.status = abort.signal.aborted ? 'cancelled' : 'failed'; job.error = e.message; } });
        const text = `${prev ? `Continuing exploration ${a.resumeFrom} (${prev.screens.length} screens mapped, ${resumableRoutes(prev).length} routes left) as` : 'Exploring'} ${job.label} (${a.platform}) in the background: jobId ${id}. Budget: ${opts.maxScreens} screens or ${opts.maxMinutes} minutes, ${opts.maxDepth} taps deep; one device is held meanwhile. ` +
          (opts.allowWritePaths
            ? 'Write paths allowed for this session (nothing is typed or submitted with data); destructive actions are never tapped. '
            : 'Read-only: navigation only; anything that could write data is recorded, not tapped. ') +
          `END YOUR TURN now and tell the user it is running; check app_map_status with jobId ${id} when they come back.` +
          (mapStorageWarning() ? `\n${mapStorageWarning()}` : '');
        // Never the login itself: only where it comes from.
        return respond(a.outputFormat, { jobId: id, status: 'running', app: job.label, ...(prev ? { resumes: a.resumeFrom } : {}), ...(pin.appReleaseVersion ? { build: { releaseVersion: pin.appReleaseVersion, buildVersion: pin.appBuildVersion, ...(appRef ? { installedBy: appRef } : {}) } } : {}), ...(buildNotes.length ? { buildNotes } : {}), budget: { maxScreens: opts.maxScreens, maxMinutes: opts.maxMinutes, maxDepth: opts.maxDepth }, allowWritePaths: opts.allowWritePaths, ...(login ? { testLogin: `from ${login.source}` } : {}) }, text);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'app_map_status',
    'Status of an app exploration started with start_app_exploration: progress while it runs; when done, the manifest (screens, how ' +
    'to reach each, navigation, what was not tapped and why, verified locators). cancel: true stops it and releases the device.',
    {
      jobId: z.string().optional().describe('From start_app_exploration (or a map saved earlier). Without it: the saved maps per app, the one to use marked (useThis); maps of other builds are counted (detail: "full" lists them).'),
      app: z.string().optional().describe('Without jobId: only maps of this app (its package or bundle id).'),
      cancel: z.boolean().optional().describe('Stop the exploration.'),
      detail: z.enum(['summary', 'full']).optional().describe('When done: summary (default) cuts long lists per screen and says how many were left out; full = the whole map (can be very large).'),
      screen: z.string().optional().describe('With jobId: ONE screen in full (routes, checks, locators, what was not tapped and why), by its title; a part of the title works when it names one screen. Use it instead of detail: "full" on a large map.'),
      waitSeconds: z.number().int().min(1).max(60).optional().describe('While it runs: wait up to this many seconds before answering: the end of the run answers at once, a new screen only after most of the wait (one call instead of many quick checks; tap counts alone do not end the wait).'),
      outputFormat: outputFormatParam,
    },
    async ({ jobId, app, cancel, detail, screen, waitSeconds, outputFormat }) => {
      if (screen !== undefined && !jobId) return { content: [{ type: 'text', text: 'Error: screen needs jobId (the map to read it from).' }], isError: true };
      if (screen !== undefined && jobId) {
        // One screen of a large map: the full view of a 40-screen map ran to 146,000-182,000 characters, more than a client
        // takes in one result, so the one screen the agent wanted could not be read.
        const live = jobs.get(jobId);
        const m = live?.manifest ?? (live && live.status === 'running' ? undefined : loadManifest(jobId));
        if (!m) return { content: [{ type: 'text', text: live?.status === 'running' ? `Error: ${jobId} is still running; its screens can be read one by one when it is done.` : `Error: no exploration ${jobId} in this server run or in ${explorationDir()}.` }], isError: true };
        const picked = pickScreen(withoutAddresses(judgeStored(structuredClone(m))).screens, screen);
        if ('error' in picked) return { content: [{ type: 'text', text: `Error: ${picked.error}` }], isError: true };
        const s = picked.screen;
        return respond(outputFormat, { jobId, screen: s }, `${s.title}${s.login ? ' (login screen)' : ''} in ${jobId}: reached by ${s.path.length ? s.path.map((p) => p.label).join(' > ') : 'launching the app'}; ${s.navigation.length} route(s), ${s.assertable?.length ?? 0} check(s), ${untapped(s).length} control(s) not tapped.`);
      }
      if (!jobId) {
        // The maps per app and build, so the agent picks the right one instead of asking the user for an id.
        const maps = listMaps().filter((e) => !app || e.appId.toLowerCase() === app.trim().toLowerCase());
        if (!maps.length) return respond(outputFormat, { maps: [] }, app ? `No map of ${app} is saved (${explorationDir()}). Map it with start_app_exploration, or in a guided session (start_inspection_session).` : `No map is saved yet (${explorationDir()}).`);
        const byApp = new Map<string, MapEntry[]>();
        for (const e of maps) byApp.set(`${e.appId} (${e.platform})`, [...(byApp.get(`${e.appId} (${e.platform})`) ?? []), e]);
        // Copies of one version in several repository builds (two projects each hold one): the builds this key can read
        // say which copy the active project holds, and only those keep "use this". One lookup per such app; a failed
        // lookup leaves the list as it was.
        const held = new Map<string, boolean>();
        for (const list of byApp.values()) {
          const ids = new Set(list.map((e) => e.repositoryId).filter((x): x is number => !!x));
          if (ids.size < 2) continue;
          const readable = await projectBuildIdsOf({ platform: list[0].platform as 'android' | 'ios', id: list[0].appId });
          if (!readable || ![...ids].some((x) => readable.has(x))) continue;
          for (const e of list) if (e.repositoryId) held.set(e.jobId, readable.has(e.repositoryId));
        }
        // The ONE map to use for each app (bestMaps): accepted flows first, then the most screens, then the newest.
        const best = bestMaps(maps, held);
        const perApp = app ? LIST_PER_APP : LIST_PER_APP_ALL_APPS;
        const lines: string[] = [];
        const listed: MapEntry[] = [];
        const notListed: Array<{ app?: string; of: string; maps: number }> = [];
        const notes: string[] = [];
        for (const [name, list] of byApp) {
          lines.push(`${name}:`);
          // In full: the maps of the build(s) this project holds when that is known, else all of them; the newest ones,
          // the map to use and a running one always. The others are counted per build.
          const mine = list.some((e) => held.get(e.jobId)) ? list.filter((e) => held.get(e.jobId)) : list;
          const shown = detail === 'full' ? list : list.filter((e) => best.has(e.jobId) || e.status === 'running' || (mine.includes(e) && mine.indexOf(e) < perApp));
          for (const e of shown) {
            const where = held.has(e.jobId) ? (held.get(e.jobId) ? ', in this project' : ', NOT in this project') : '';
            lines.push(`  - ${e.jobId}${best.has(e.jobId) ? ` [use this one: ${best.get(e.jobId)}]` : ''}: build ${e.build}${e.repositoryId ? ` (repository id ${e.repositoryId}${where})` : ''}, ${e.source === 'inspection' ? 'guided session' : e.source === 'both' ? 'exploration + guided session' : 'exploration'}, ${(e.date ?? '').slice(0, 16).replace('T', ' ')}, ${e.screens} screen(s)${e.accepted ? `, ${e.accepted} accepted flow(s)` : ''}${e.routesLeft ? `, ${e.routesLeft} route(s) left` : ''}${e.status !== 'done' ? ` (${e.status})` : ''}`);
          }
          listed.push(...shown);
          const counts = new Map<string, number>();
          for (const e of list.filter((x) => !shown.includes(x))) {
            const of = e.repositoryId ? `repository id ${e.repositoryId}${held.get(e.jobId) === false ? " (another project's build)" : ''}` : e.build === 'unknown' ? 'build unknown' : `build ${e.build}`;
            counts.set(of, (counts.get(of) ?? 0) + 1);
          }
          for (const [of, n] of counts) notListed.push({ ...(byApp.size > 1 ? { app: name } : {}), of, maps: n });
          if (counts.size) lines.push(`  Not listed: ${[...counts].map(([of, n]) => `${n} map(s) of ${of}`).join(', ')}. app_map_status app: "${list[0].appId}" detail: "full" lists them all.`);
          const builds = new Set(list.map((e) => e.build));
          const heldIds = [...new Set(list.filter((e) => held.get(e.jobId)).map((e) => e.repositoryId))];
          const about: string[] = [];
          if (heldIds.length) about.push(`Maps of different repository builds: this project holds repository id ${heldIds.join(', ')}; use a map of it. A project key cannot install another project's build.`);
          else if (new Set(list.map((e) => e.repositoryId).filter(Boolean)).size > 1) about.push(`Maps of different repository builds: use one whose repository id this project holds (list_applications by package); a project key cannot install another project's build.`);
          if (builds.size > 1) about.push(`Several builds are mapped: app_map_compare after: <the newer map> (before can be left out) shows what changed between them.`);
          lines.push(...about.map((t) => `  ${t}`));
          // The same sentences in the JSON answer: they were only in the text form, so a JSON reader never learned
          // which repository build this project holds.
          notes.push(...about.map((t) => (byApp.size > 1 ? `${name}: ${t}` : t)));
        }
        return respond(outputFormat, {
          maps: listed.map((e) => ({
            ...e, ...(held.has(e.jobId) ? { inThisProject: held.get(e.jobId) } : {}), useThis: best.has(e.jobId),
            ...(best.has(e.jobId) ? { useThisBecause: best.get(e.jobId) } : {}),
          })),
          ...(notListed.length ? { notListed, listAll: 'app_map_status app: <package or bundle id> detail: "full" lists every map of that app.' } : {}),
          ...(notes.length ? { notes } : {}),
        }, lines.join('\n'));
      }
      const job = jobs.get(jobId);
      if (!job) {
        const saved = loadManifest(jobId);
        if (saved) { const view = judgeStored(structuredClone(saved)); return respond(outputFormat, { jobId, status: 'done', routesLeft: resumableRoutes(view).length, manifest: detail === 'full' ? withoutAddresses(view) : compactManifest(view) }, summary(view) + guidedOffer(jobId)); }
        return { content: [{ type: 'text', text: `Error: no exploration ${jobId} in this server run or in ${explorationDir()}.` }], isError: true };
      }
      if (cancel && job.status === 'running') {
        // A cancel keeps what was mapped so far (the run itself ends with an error and returns no map): the user can
        // read it, generate tests from it or continue it with resumeFrom.
        try {
          const kept = saveLive(job, (n) => `cancelled after ${n} screen(s); what was mapped is kept, and resumeFrom continues`);
          if (kept) job.manifest = kept;
        } catch { /* the cancel still goes ahead */ }
        job.status = 'cancelled';
        job.abort.abort();
      }
      // Waiting here (up to waitSeconds) for the progress or the status to change: an agent that cannot pause otherwise
      // calls this in a tight loop (about 400 calls in one run).
      if (waitSeconds && job.status === 'running') await waitForMilestone(() => job, waitSeconds * 1000);
      const mins = Math.round((Date.now() - job.startedAt) / 60_000);
      const since = Math.round((Date.now() - (job.progressAt ?? job.startedAt)) / 1000);
      if (job.status === 'running') return respond(outputFormat, { jobId, status: 'running', progress: job.progress, minutes: mins, secondsSinceLastChange: since, next: 'call again with waitSeconds: 60 (the call waits for new screens or the end)' }, `Still exploring ${job.label} (${mins} min): ${job.progress} (${since} s ago). Check again with waitSeconds: 60 (the call waits for new screens or the end), or later.`);
      const keptOnCancel = job.status === 'cancelled' && !!job.manifest;
      if (job.status !== 'done' && !keptOnCancel) return respond(outputFormat, { jobId, status: job.status, error: job.error }, `Exploration ${job.status}${job.error ? `: ${job.error}` : ''}.`);
      const view = judgeStored(structuredClone(job.manifest!));
      return respond(outputFormat, { jobId, status: job.status, routesLeft: resumableRoutes(view).length, manifest: detail === 'full' ? withoutAddresses(view) : compactManifest(view), ...(job.savedTo ? { savedTo: job.savedTo } : {}) }, (keptOnCancel ? 'Exploration cancelled. What it had mapped is kept:\n' : '') + summary(view) + (job.savedTo ? `\nSaved to ${job.savedTo} (no login values in it).` : '') + guidedOffer(jobId));
    }
  );

  server.tool(
    'app_map_flows',
    'The test flows a finished exploration suggests (log in, open each screen, fill and submit ' +
    'each form, and each destructive action), for the USER to choose. Show the list to the user, ask which flows matter, ' +
    'and pass ONLY the ids the user chose in accept — never accept on the user\'s behalf, and a destructive flow only when the ' +
    'user explicitly asks for it. Accepted flows are saved with the exploration; test steps are then written only for them, ' +
    'from the locators the exploration verified. A form flow needs test data from the user (never invent it, never a real ' +
    'customer\'s).',
    {
      jobId: z.string().optional().describe('From start_app_exploration (a finished run, in this server run or saved).'),
      explorationFile: z.string().optional().describe('Instead of jobId: a map saved with generated tests (exploration/<jobId>.json in the project), e.g. on another machine or after the temp copy is gone.'),
      mapContent: z.string().optional().describe('Instead of jobId / explorationFile: the CONTENT of a map file (exploration/<jobId>.json). For a server in a Docker container, which cannot read files in the project: the map is saved on the server again, and its id works afterwards.'),
      accept: z.array(z.string()).optional().describe('The flow ids THE USER chose. Omit to list the proposals. Adds to the flows already accepted, never removes one: to record purposes, pass just the flows they are for.'),
      repair: z.object({
        flowId: z.string().describe('The accepted flow whose test failed.'),
        changes: z.array(z.object({
          from: z.object({ using: z.string(), value: z.string() }).describe('The locator the test has now.'),
          to: z.object({ using: z.enum(['id', 'accessibility id', 'xpath']), value: z.string() }).describe('The locator check_locators found for the same control (never typed by hand).'),
          label: z.string().optional().describe('What the step taps or reads ("GET STARTED").'),
        })).min(1).max(10).optional(),
        movedTo: z.object({
          newMap: z.string().describe('jobId of a map of the NEW build (start_app_exploration on it, or a guided session through it).'),
          screen: z.string().optional().describe('The screen the flow goes to, when it is not the flow\'s own screen.'),
          approved: z.boolean().optional().describe('true only after the user saw the old and new route (the first call without it shows them and changes nothing).'),
        }).optional().describe('Instead of changes, when the screen MOVED (its old route is gone): the screen is found in the new build\'s map by what it is (title, else its checks and fields), never by the old tap, and only the route to it (and to the screens behind it) is replaced.'),
        report: z.string().optional().describe('The failed run the repair comes from (its report id or uuid).'),
        verdict: z.string().optional().describe('The debugger\'s verdict for that run.'),
        appReleaseVersion: z.string().optional().describe('The build the repair is for (the failing run\'s): generated tests then run on it.'),
        appBuildVersion: z.string().optional(),
      }).optional().describe('Test debugging: record a repair THE USER APPROVED (old step -> new step, shown to them first). Each locator is replaced everywhere the map uses it, the flow keeps the repair with its report and verdict, and the flow\'s test is then regenerated from the map (get_test_boilerplate mapId flows [flowId]) with its use case and expected outcome unchanged. Never a check\'s expected text: a changed check is reported, not repaired.'),
      purposes: z.record(z.string(), z.string()).optional().describe('With accept: { flowId: what the test is for, in THE USER\'S words } ("let a customer pay a bill from checking"). Each generated test states it as its use case, so whoever repairs the test after an app change keeps its intent. Never write one yourself; a flow without one gets a use case derived from the flow.'),
      view: z.enum(['all', 'runs']).optional().describe('"runs": only the accepted flows and the runs of their tests, for "how did the tests do" (a small answer). Default "all": every proposed flow, accepted ones marked with their runs.'),
      detail: z.enum(['summary', 'full']).optional().describe('summary (default): per flow its id, title, kind, the data it needs and its drop-downs. full: also each flow\'s steps with locators and its check (large).'),
      outputFormat: outputFormatParam,
    },
    async ({ jobId: givenId, explorationFile, mapContent, accept, purposes, repair, view: listView, detail, outputFormat }) => {
      let jobId: string;
      let m: Manifest;
      let projectFile: string | undefined;
      try { ({ id: jobId, manifest: m, file: projectFile } = resolveManifest({ jobId: givenId, explorationFile: await absoluteExplorationPath(explorationFile), mapContent })); } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
      if (repair) {
        // The server's own copy takes the repair (a project file is an export: masked, some locators dropped).
        const own = serverCopy(jobId) ?? m;
        if (!repair.changes === !repair.movedTo) return { content: [{ type: 'text', text: 'Error: give repair.changes (a locator changed) or repair.movedTo (the screen moved), not both. Nothing was changed.' }], isError: true };
        let result: { replaced: number; record: { change: string; build?: string } };
        try {
          const meta = { report: repair.report, verdict: repair.verdict, build: { appReleaseVersion: repair.appReleaseVersion, appBuildVersion: repair.appBuildVersion } };
          if (repair.movedTo) {
            const flowScreen = repair.movedTo.screen ?? proposeFlows(own).find((p) => p.id === repair.flowId)?.screen;
            if (!flowScreen) throw new Error(`flow ${repair.flowId} names no screen: give movedTo.screen.`);
            const { manifest: next } = resolveManifest({ jobId: repair.movedTo.newMap });
            if (next.app.appId !== own.app.appId || next.app.platform !== own.app.platform) throw new Error(`map ${repair.movedTo.newMap} is of another app (${next.app.appId}, ${next.app.platform}).`);
            const found = findMovedScreen(own, next, flowScreen);
            if (!found) throw new Error(`no screen like "${flowScreen}" in map ${repair.movedTo.newMap}: explore further on the new build (resumeFrom), or walk to it in a guided session, which records the route.`);
            if ('candidates' in found) throw new Error(`several screens of map ${repair.movedTo.newMap} could be "${flowScreen}": ${found.candidates.join('; ')}. Ask the user which one it is, then walk to it in a guided session on the new build (it records the route) and repair from that map.`);
            const route = (p: { label: string }[]) => (p.length ? p.map((st) => st.label).join(' > ') : 'the start screen');
            if (!repair.movedTo.approved) {
              const text = [`"${flowScreen}" moved in the new build (found by its ${found.matchedBy === 'title' ? 'title' : 'checks and fields'} in map ${repair.movedTo.newMap}, as "${found.screen.title}").`, `Old route: ${route(found.oldPath)}`, `New route: ${route(found.newPath)}`, `Show the user both routes. Nothing was changed: on their yes, call again with movedTo.approved: true.`].join('\n');
              return respond(outputFormat, { jobId, flowId: repair.flowId, screen: flowScreen, matchedBy: found.matchedBy, newScreen: found.screen.title, oldRoute: found.oldPath.map((st) => st.label), newRoute: found.newPath.map((st) => st.label), changed: false }, text);
            }
            const r = applyRouteRepair(own, repair.flowId, flowScreen, found.newPath, meta);
            result = { replaced: r.moved, record: r.record };
          } else {
            result = applyLocatorRepair(own, repair.flowId, repair.changes!, meta);
          }
        } catch (e) { return { content: [{ type: 'text', text: `Error: ${(e as Error).message} Nothing was changed.` }], isError: true }; }
        const job = jobs.get(jobId);
        if (job?.manifest && job.manifest !== own) job.manifest = own;
        const savedTo = saveManifest(jobId, own);
        if (projectFile && !validateOutputPath(projectFile)) { try { writeFileSync(projectFile, JSON.stringify(exportManifest(own, jobId), null, 2), 'utf8'); } catch { /* the server copy has it */ } }
        const text = [
          `Repair recorded on flow ${repair.flowId} of ${jobId} (${result.replaced} place(s) in the map): ${result.record.change}${result.record.build ? `; build ${result.record.build}` : ''}.${savedTo ? ` Saved: ${savedTo}.` : ''}`,
          `Next: regenerate the test (get_test_boilerplate mapId ${jobId} flows ["${repair.flowId}"]; its use case and expected outcome stay word for word), check it with validate_test_script originalContent (the file before the repair), run it (Claude Code after the user's yes; elsewhere the user runs it), then debug_test_failure verify: true on the failed run.`,
        ].join('\n');
        return respond(outputFormat, { jobId, flowId: repair.flowId, replaced: result.replaced, repair: result.record, ...(savedTo ? { savedTo } : {}) }, text);
      }
      const flows = proposeFlows(m);
      // What is shown never holds an e-mail address (an account screen titled with the signed-in user's address): texts
      // are masked, and a locator that holds one is not shown. Flow ids and the saved map stay as they are.
      const shown = <T,>(v: T): T => maskEmailsDeep(v, true);
      const line = (f: ProposedFlow) => maskEmails(`- ${f.id}: ${f.title}${f.steps.length ? ` — ${f.steps.map((x) => x.label).join(' → ')}` : ''}${f.needsData ? ` — needs test data: ${f.needsData.join(', ')}` : ''}${f.choices ? ` — drop-downs: ${f.choices.map((c) => `${c.field} (shows ${c.shown}${c.options ? `; options: ${c.options.slice(0, 6).join(', ')}${c.options.length > 6 ? ', …' : ''}` : ''})`).join('; ')}` : ''}${f.caution ? ` (${f.caution})` : ''}`);
      // The JSON list without steps and locators: 50 proposed flows answered 28,851 characters whole, 8,653 as text.
      // A caution that every flow of a kind shares is given once (cautions), and on a flow only when it differs.
      const usual = new Map<string, string>();
      for (const f of flows) if (f.caution && !usual.has(f.kind)) usual.set(f.kind, f.caution);
      const brief = (f: ProposedFlow, extra: Record<string, unknown> = {}) => shown(detail === 'full' ? { ...f, ...extra } : {
        id: f.id, title: f.title, kind: f.kind,
        ...(f.needsData ? { needsData: f.needsData } : {}), ...(f.choices ? { choices: f.choices } : {}),
        ...(f.caution && f.caution !== usual.get(f.kind) ? { caution: f.caution } : {}), ...extra,
      });
      const briefNotes = (list: ProposedFlow[]) => (detail === 'full' ? {} : {
        ...(list.some((f) => f.caution) ? { cautions: Object.fromEntries([...usual].filter(([k]) => list.some((f) => f.kind === k))) } : {}),
        fullFlows: 'Steps, locators and checks are left out here: app_map_flows detail: "full" (tests are generated from the map itself, not from this list).',
      });
      if (!accept) {
        const accepted = new Set((m.acceptedFlows ?? []).map((a) => a.id));
        // The runs of the generated tests, found by their report key (only once flows were accepted).
        let runs: Awaited<ReturnType<typeof explorationRuns>> = [];
        let runsNote: string | undefined;
        // Name the project the runs were read from: "no run" is only true for that project.
        let runsWhere: string | undefined;
        if (accepted.size) {
          const since = Date.parse(m.finishedAt ?? m.startedAt) || Date.now() - 7 * 86_400_000;
          runs = await explorationRuns(jobId, since).catch((e: Error) => { runsNote = `runs could not be read: ${e.message}`; return []; });
          // Runs report in the project of the key the tests ran with, not this profile's.
          if (!runsNote) {
            const project = await getMyAccountInfo().then((i) => i.project?.name).catch(() => undefined);
            const where = project ? `project ${project}` : 'the active profile\'s project';
            runsWhere = where;
            runsNote = runs.length
              ? `Runs are read from ${where}. Tests run with another project's key report in that project (DIGITAL_AI_ACCESS_KEY where they ran): a run you expect but do not see here is there.`
              : `No runs of these tests in ${where} since the exploration; that does NOT mean they never ran. Tests report in the project of the key they run with (DIGITAL_AI_ACCESS_KEY in the shell or CI that ran them): if that is another project's key, the runs are there (switch_environment to that project to see them, or run with this project's key).`;
          }
        }
        const latest = new Map<string, (typeof runs)[number]>();
        for (const r of runs) if (r.flow && !latest.has(r.flow)) latest.set(r.flow, r);
        const runLine = (id: string) => { const r = latest.get(id); const n = runs.filter((x) => x.flow === id).length; return r ? `  [accepted; last run ${r.status}, ${n} run(s)]` : runsWhere ? `  [accepted; no run in ${runsWhere}]` : '  [accepted; runs not read]'; };
        // Repairs the user approved (test debugging), newest last: what changed and for which build.
        const repairLine = (id: string) => { const r = m.acceptedFlows?.find((a) => a.id === id)?.repairs ?? []; return r.length ? ` [repaired ${r.length} time(s); last: ${r[r.length - 1].change}${r[r.length - 1].build ? ` for build ${r[r.length - 1].build}` : ''}]` : ''; };
        const runsSummary = runs.length ? `Runs of the generated tests (report key explorationRun = ${jobId}): ${runs.length}, ${runs.filter((r) => /pass/i.test(r.status)).length} passed. Newest: ${runs.slice(0, 5).map((r) => `#${r.testId} ${r.flow ?? r.name} ${r.status}`).join('; ')}.` : undefined;
        if (listView === 'runs') {
          // Only the accepted flows and their runs: "how did the tests do" without every proposal.
          if (!accepted.size) return respond(outputFormat, { jobId, proposedFlows: flows.length, acceptedFlows: [], runs: [] }, `No flow of ${jobId} is accepted yet, so no test was generated from it. ${flows.length} flow(s) are proposed: call app_map_flows without view to list them for the user.`);
          const mine = (m.acceptedFlows ?? []).map((a) => {
            const last = latest.get(a.id);
            return { id: a.id, title: a.title, ...(a.purpose ? { purpose: a.purpose } : {}), runs: runs.filter((x) => x.flow === a.id).length, ...(last ? { lastRun: { testId: last.testId, status: last.status } } : {}), ...(a.repairs?.length ? { repairs: a.repairs.length } : {}) };
          });
          const text = [
            `${mine.length} accepted flow(s) of ${m.app.appId}${m.app.version ? ` ${m.app.version}` : ''} (${flows.length} proposed; app_map_flows without view lists them all):`,
            '', ...mine.map((f) => maskEmails(`- ${f.id}: ${f.title}`) + `${runLine(f.id)}${repairLine(f.id)}`),
            ...(runsSummary ? ['', runsSummary] : []),
            ...(runsNote ? ['', runsNote] : []),
          ].join('\n');
          return respond(outputFormat, { jobId, proposedFlows: flows.length, acceptedFlows: shown(mine), runs, ...(runsNote ? { runsNote } : {}) }, text);
        }
        const text = [
          `${flows.length} proposed flow(s) for ${m.app.appId}${m.app.version ? ` ${m.app.version}` : ''}. ${accepted.size ? 'Accepted flows show their runs (tests generated with get_test_boilerplate mapId).' : 'Ask the user which to keep, then call again with accept: [ids].'}`,
          '', ...flows.map((f) => line(f) + (accepted.has(f.id) ? runLine(f.id) + repairLine(f.id) : '')),
          ...(runsSummary ? ['', runsSummary] : []),
          ...(runsNote ? ['', runsNote] : []),
        ].join('\n');
        return respond(outputFormat, { jobId, flows: flows.map((f) => brief(f, accepted.has(f.id) ? { accepted: true } : {})), ...briefNotes(flows), ...(m.acceptedFlows ? { acceptedFlows: shown(m.acceptedFlows) } : {}), ...(accepted.size ? { runs } : {}), ...(runsNote ? { runsNote } : {}) }, text);
      }
      const unknown = accept.filter((a) => !flows.some((f) => f.id === a));
      if (unknown.length) return { content: [{ type: 'text', text: `Error: unknown flow id(s): ${unknown.join(', ')}. List the proposals first (no accept).` }], isError: true };
      const now = new Date().toISOString();
      const kept = new Map((m.acceptedFlows ?? []).map((a) => [a.id, a]));
      for (const id of accept) if (!kept.has(id)) kept.set(id, { id, title: flows.find((f) => f.id === id)!.title, acceptedAt: now });
      const strayPurposes = Object.keys(purposes ?? {}).filter((id) => !kept.has(id));
      if (strayPurposes.length) return { content: [{ type: 'text', text: `Error: purposes name flow(s) not accepted: ${strayPurposes.join(', ')}. Nothing was saved.` }], isError: true };
      for (const [id, text] of Object.entries(purposes ?? {})) {
        const t = text.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (t) kept.set(id, { ...kept.get(id)!, purpose: t });
      }
      m.acceptedFlows = [...kept.values()];
      const job = jobs.get(jobId);
      if (job?.manifest) job.manifest.acceptedFlows = m.acceptedFlows;
      // A map read from the project file is the EXPORTED one (addresses masked, some locators dropped). When this server
      // holds its own copy of the exploration, that copy takes the choice and stays as it is; the file's content never
      // replaces it.
      const own = projectFile ? serverCopy(jobId) : undefined;
      if (own) own.acceptedFlows = m.acceptedFlows;
      const savedTo = saveManifest(jobId, own ?? m);
      // A map read from the project gets the choice too: the next machine sees the same accepted flows.
      let projectNote = '';
      if (projectFile) {
        const bad = validateOutputPath(projectFile);
        if (bad) projectNote = `The map file in the project was NOT updated (${bad}).`;
        else {
          try { writeFileSync(projectFile, JSON.stringify(exportManifest(own ?? m, jobId), null, 2), 'utf8'); projectNote = `The map file in the project was updated with the accepted flows: ${projectFile}.`; }
          catch (e) { projectNote = `The map file in the project could not be updated (${(e as Error).message.slice(0, 120)}); the server's copy has the accepted flows.`; }
        }
      }
      const chosen = flows.filter((f) => kept.has(f.id));
      const noPurpose = chosen.filter((f) => !kept.get(f.id)?.purpose).map((f) => f.id);
      const text = [`Accepted ${chosen.length} flow(s)${savedTo ? ` (saved with the exploration: ${savedTo})` : ''}:`, ...chosen.map((f) => line(f) + (kept.get(f.id)?.purpose ? maskEmails(`  [use case: ${kept.get(f.id)!.purpose}]`) : '')), '',
        ...(projectNote ? [projectNote, ''] : []),
        ...(noPurpose.length ? [`Ask the user, in their own words, what each of these tests is for (${noPurpose.join(', ')}) and record it with accept + purposes: each test states it as its use case, so a later repair keeps the intent. Without one, a use case is derived from the flow.`, ''] : []),
        'Next: get_test_boilerplate mapId writes one test per accepted flow (each documents its use case, start and expected outcome, and comments every step with its expected result); then validate_test_script. Form flows need the user\'s test data.'].join('\n');
      return respond(outputFormat, { jobId, accepted: chosen.map((f) => brief(f, kept.get(f.id)?.purpose ? { purpose: kept.get(f.id)!.purpose } : {})), ...briefNotes(chosen), ...(savedTo ? { savedTo } : {}), ...(projectNote ? { projectFile: projectNote } : {}) }, text);
    }
  );

  server.tool(
    'app_map_compare',
    'Compare two explorations of the SAME app (typically an older build and a new one): screens added or gone, routes, ' +
    'controls whose locator changed, form fields and drop-down options, and which ACCEPTED flows of the older map are ' +
    'affected, so their tests can be checked before they fail. Give each side as a jobId or as a map file saved with the ' +
    'tests (exploration/<jobId>.json). Read-only: nothing runs on a device.',
    {
      before: z.string().optional().describe('jobId of the older exploration. Left out (with after given): the newest map of the same app on another build.'),
      beforeFile: z.string().optional().describe('Or the older map file (exploration/<jobId>.json in the project).'),
      after: z.string().optional().describe('jobId of the newer exploration.'),
      afterFile: z.string().optional().describe('Or the newer map file.'),
      outputFormat: outputFormatParam,
    },
    async ({ before, beforeFile, after, afterFile, outputFormat }) => {
      try {
        const b = resolveManifest({ jobId: after, explorationFile: await absoluteExplorationPath(afterFile) });
        let picked = '';
        if (!before && !beforeFile) {
          const prev = previousBuildMap(b.manifest, b.id);
          if (!prev) throw new Error(`no other build of ${b.manifest.app.appId} is mapped here (maps: app_map_status without jobId). Give before (a jobId) or beforeFile.`);
          before = prev.jobId;
          picked = `Compared with ${prev.jobId}, the newest map of build ${prev.build} (chosen because before was not given).`;
        }
        const a = resolveManifest({ jobId: before, explorationFile: await absoluteExplorationPath(beforeFile) });
        if (a.id === b.id) throw new Error('both sides are the same exploration.');
        const c = compareManifests(a.manifest, a.id, b.manifest, b.id);
        const ver = (x: { version?: string }) => (x.version ? ` (version ${x.version})` : '');
        const lines = [
          ...(picked ? [picked] : []),
          `${c.before.jobId}${ver(c.before)}: ${c.before.screens} screens on ${c.before.device} → ${c.after.jobId}${ver(c.after)}: ${c.after.screens} screens on ${c.after.device}.`,
          ...c.notes,
          ...(c.generatedIdsIgnored ? [`${c.generatedIdsIgnored} control(s) whose id is generated anew on every run were not compared: such an id is not a locator change.`] : []),
          c.screensAdded.length ? `New screens: ${c.screensAdded.join(', ')}.` : 'No new screens.',
          c.screensGone.length ? `Screens not in the new map: ${c.screensGone.join(', ')}.` : 'No screen went missing.',
          ...(c.screensNotReached.length ? [`Not reached by the new run (it stopped with their routes still to follow, so they are not gone): ${c.screensNotReached.join(', ')}. Resume that run to compare them: start_app_exploration resumeFrom: ${c.after.jobId} (same test login; it asks for the same phone and keeps what it mapped). Do not raise its limits unless the user asks.`] : []),
          ...c.changed.map((x) => `- ${x.screen}: ${[
            x.routesAdded.length ? `routes added ${x.routesAdded.join(', ')}` : '',
            x.routesGone.length ? `routes gone ${x.routesGone.join(', ')}` : '',
            x.locatorsChanged.length ? `locators changed ${x.locatorsChanged.map((l) => `"${l.label}"`).join(', ')}` : '',
            x.fieldsAdded.length ? `fields added ${x.fieldsAdded.join(', ')}` : '',
            x.fieldsGone.length ? `fields gone ${x.fieldsGone.join(', ')}` : '',
            ...x.optionsChanged.map((o) => `${o.field} options ${[...o.added.map((v) => `+${v}`), ...o.gone.map((v) => `-${v}`)].join(' ')}`),
          ].filter(Boolean).join('; ')}`),
          c.flowsAffected.length ? `Accepted flows to check: ${c.flowsAffected.map((f) => `${f.id} (${f.why})`).join('; ')}.` : (a.manifest.acceptedFlows?.length ? 'No accepted flow is affected.' : 'The older map has no accepted flows.'),
          ...(c.flowsUnverified.length ? [`Accepted flows not checked by the new run (their screen was not reached): ${c.flowsUnverified.map((f) => f.id).join(', ')}.`] : []),
        ];
        return respond(outputFormat, picked ? { ...c, picked } : c, lines.join('\n'));
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );
}
