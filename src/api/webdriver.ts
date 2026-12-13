import { deviceNameHint } from './device-name-hint.js';
import { olderSdk, olderSdkAdvice, iosTooOld, iosTooOldAdvice } from '../utils/older-sdk.js';
import { anyLearnedFor, clearIosMinMemoryForTests, learnedIosMin, learnedMinSdk, learnedMinSdkNote, minVersionClause, rememberIosMin, rememberMinSdk } from '../utils/app-min-sdk.js';
import { buildInstalledBy, buildsForRef, parseCloudAppRef, pinByVersion } from './app-builds.js';
import { chooseDemoBuild, isDemoPackage } from './demo-builds.js';
import axios, { AxiosInstance } from 'axios';
import type { Application, InspectionSession } from '../types/digital-ai.js';
import { deleteTests, listTests } from './reporting.js';
import { getMyAccountInfo } from './users.js';
import { getActiveUrl, getActiveAccessKey } from './client.js';
import { checkDeleteAllowed } from './access-level.js';
import { isEmulatorQuery } from '../utils/device-query.js';
import { androidIdLocator, installedVersion } from '../utils/app-exploration.js';
import { androidNodesByBounds, sourceNodeFor, type SourceNode, type TellingAttribute } from '../utils/source-attributes.js';
import { stopBrowserEventCapture, hasBrowserEventCapture, bidiScreenshot } from './browser-events.js';

// In-process session registry — cleared on MCP server restart
const sessionRegistry = new Map<string, InspectionSession>();
// All report IDs created this process lifetime, mapped to the project name they
// were created under — for orphan cleanup. Sessions started under a non-default
// profile create reports in that project's reporter instance; deleting them
// later (e.g. after switching back to the admin key) MUST scope by projectName
// or the same numeric test_id in the default reporter scope gets deleted instead.
const allReports = new Map<number, string | undefined>();

function gridBase(): string {
  // getActiveUrl (not process.env) — the Grid must follow switch_environment.
  const base = getActiveUrl();
  if (!base) throw new Error('DIGITAL_AI_BASE_URL not configured');
  return `${base}/wd/hub`;
}

/**
 * Commands sent to each session that can change what the phone shows: every request that is not a read (GET) or an
 * element lookup. The map recorder of a guided session compares this count with the one at its last read: unchanged
 * means the screen it read is still the screen in front, so it need not be read again before the next tap.
 */
const screenCommands = new Map<string, number>();
const ELEMENT_LOOKUP = /\/elements?$/;
/** Scripts that only read the device's state (the recorder itself asks which app is in front with the first three). */
const READ_ONLY_SCRIPT = /^mobile: ?(getCurrentPackage|getCurrentActivity|activeAppInfo|queryAppState|isAppInstalled|getContexts|isKeyboardShown|isLocked|deviceInfo|batteryInfo|getPermissions|getDeviceTime)$/;
const isReadOnlyScript = (path: string, data: unknown) =>
  /\/execute(\/sync)?$/.test(path) && READ_ONLY_SCRIPT.test(String((data as { script?: unknown } | undefined)?.script ?? ''));
function makeClient(): AxiosInstance {
  const client = axios.create({
    baseURL: gridBase(),
    timeout: 120_000,
    headers: { 'Content-Type': 'application/json' },
  });
  client.interceptors.request.use((cfg) => {
    const m = /\/session\/([^/]+)(\/.*)?$/.exec(cfg.url ?? '');
    const path = m?.[2] ?? '';
    if (m && (cfg.method ?? 'get').toLowerCase() !== 'get' && !ELEMENT_LOOKUP.test(path) && !isReadOnlyScript(path, cfg.data)) screenCommands.set(m[1], (screenCommands.get(m[1]) ?? 0) + 1);
    return cfg;
  });
  return client;
}

/** How many commands that can change the screen this session has been sent so far (0 for an unknown session). */
export function screenCommandCount(handle: string): number {
  const session = sessionRegistry.get(handle);
  return session ? screenCommands.get(session.gridSessionId) ?? 0 : 0;
}

export interface InspectionSessionOptions {
  platform?: 'android' | 'ios';
  deviceQuery?: string;
  /** Serial numbers the DEFAULT query leaves out (ignored with deviceQuery). */
  excludeSerials?: string[];
  region?: string;
  app?: string;
  appPackage?: string;
  appActivity?: string;
  noReset?: boolean;
  testName?: string;
  /** Android Auto / CarPlay projection resolution (digitalai:automotiveProjection) — projection runs for the whole session. */
  automotiveProjection?: AutomotiveResolution;
  /** iOS CarPlay only: instrument cluster content (digitalai:instrumentCluster). */
  instrumentCluster?: InstrumentClusterContent;
  /** Seconds without a command before the platform ends the session (appium:newCommandTimeout). */
  idleTimeoutSeconds?: number;
  /** Which build of the app to install when several share its package (digitalai:appReleaseVersion / appBuildVersion). */
  appReleaseVersion?: string;
  appBuildVersion?: string;
}

/**
 * Idle limit sent as newCommandTimeout. Without it the platform can end an idle session after about a minute,
 * shorter than a user's pause between prompts, so interactive
 * sessions could end while the user was reading. With newCommandTimeout 300 a session stays held through such pauses
 * and the next command works. The trade-off: an abandoned session holds a shared
 * device this long — clean client exits are covered by the shutdown handler, a crashed client is not.
 */
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 300;
export const MIN_IDLE_TIMEOUT_SECONDS = 60;
export const MAX_IDLE_TIMEOUT_SECONDS = 1800;

/** The explicit value, else MCP_SESSION_IDLE_TIMEOUT_SECONDS, else the default — clamped to 60–1800 s. */
export function idleTimeoutSeconds(requested?: number, env: NodeJS.ProcessEnv = process.env): number {
  const fromEnv = Number(env.MCP_SESSION_IDLE_TIMEOUT_SECONDS);
  const value = requested ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_IDLE_TIMEOUT_SECONDS);
  return Math.min(MAX_IDLE_TIMEOUT_SECONDS, Math.max(MIN_IDLE_TIMEOUT_SECONDS, Math.round(value)));
}

/** Android Auto supports all three; CarPlay supports 800x480 only (platform docs). */
export const AUTOMOTIVE_RESOLUTIONS = ['800x480', '1280x720', '1920x1080'] as const;
export type AutomotiveResolution = (typeof AUTOMOTIVE_RESOLUTIONS)[number];
export const INSTRUMENT_CLUSTER_CONTENT = ['Instruction Card', 'Map', 'Navigation App'] as const;
export type InstrumentClusterContent = (typeof INSTRUMENT_CLUSTER_CONTENT)[number];

/** The platform rejects longer device queries ("Device query length restricted to 255"). */
export const DEVICE_QUERY_MAX_LENGTH = 255;

/** Same wording as the platform, plus the length, so the caller can shorten it without a round trip. */
export function deviceQueryLengthError(query: string): string | null {
  return query.length > DEVICE_QUERY_MAX_LENGTH
    ? `Device query length restricted to ${DEVICE_QUERY_MAX_LENGTH} characters (this one is ${query.length}, including any region clause). Shorten it — e.g. drop redundant clauses or match a shorter part of the name with contains().`
    : null;
}

const DEFAULT_SESSION_CREATE_TIMEOUT_MS = 120_000;
const LONG_SESSION_CREATE_TIMEOUT_MS = 240_000;

/**
 * How long to wait for POST /session. Emulators/simulators boot (and install the app) inside the request: a Java test
 * can take 60–130 s for an iOS simulator, longer than the 120 s default. A projection
 * session needs the platform's own failure to arrive (see below). INSPECTION_SESSION_TIMEOUT_MS overrides both.
 */
export function sessionCreateTimeoutMs(query: string, automotiveProjection: boolean, env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.INSPECTION_SESSION_TIMEOUT_MS);
  if (Number.isFinite(override) && override > 0) return override;
  if (automotiveProjection || isEmulatorQuery(query)) return LONG_SESSION_CREATE_TIMEOUT_MS;
  return DEFAULT_SESSION_CREATE_TIMEOUT_MS;
}

/**
 * digitalai:newSessionWaitTimeout (seconds) — how long the platform waits for a matching free device. Without it the
 * platform can keep an unmatchable query waiting for minutes, so the client times out with no reason; with it the platform
 * answers "No available device matching the query: …" (Grid and Appium Server). It is set
 * 15 s under the client timeout so the platform's answer always arrives first.
 */
export function newSessionWaitSeconds(clientTimeoutMs: number): number {
  return Math.max(10, Math.floor(clientTimeoutMs / 1000) - 15);
}

/**
 * "No available device matching the query … [Available: 5, In Use: 4]": the bracketed counts are not the devices that
 * match the query (2 matching phones, both in use, were once answered with "Available: 5"), but they read as if matching
 * phones were free. What the platform counts there is not verified, so the note says only what they are not.
 */
export function platformCountsNote(detail: string): string {
  return /\[\s*Available:\s*\d+\s*,\s*In Use:\s*\d+\s*\]/i.test(detail)
    ? ' The counts in brackets are the platform\'s own and are NOT the devices that match this query: none of those ' +
      'was free. find_available_device with the same filters lists the matching devices and their status.'
    : '';
}

/**
 * The lowest iOS a default-query start may pick, per cloud and project, learned from a refused start. Kept in the data
 * folder (app-min-sdk.ts) for 30 days: most agent sessions start a new server run, and a memory of
 * this run alone let every new run pick an iPhone the project's Appium cannot drive again. The need comes from the
 * project's Appium version, which platform upgrades change, hence the expiry.
 */
/** Tests only. */
export function clearIosMinForTests(): void { clearIosMinMemoryForTests(); }

export async function createInspectionSession(
  opts: InspectionSessionOptions
): Promise<InspectionSession> {
  // getActiveAccessKey (not process.env) — the session must be created with the
  // active profile's credential so canDeleteReport is derived from the same credential.
  const accessKey = getActiveAccessKey();
  if (!accessKey) throw new Error('DIGITAL_AI_ACCESS_KEY not configured');

  const platform = opts.platform ?? 'android';
  let query =
    opts.deviceQuery ??
    (platform === 'ios' ? "@os='iOS' and @category='PHONE'" : "@os='android' and @category='PHONE'");
  // Android Auto projection needs Android 10+, so the default query asks for it.
  // The query compares versions numerically.
  // Only the default is narrowed; an explicit query or a pinned device stays the caller's choice.
  if (!opts.deviceQuery && opts.automotiveProjection && platform === 'android') query = `${query} and @version>='10.0'`;
  if (opts.region) query = `${query} and @region='${opts.region}'`;
  const tooLong = deviceQueryLengthError(query);
  if (tooLong) throw new Error(tooLong);

  // Capture the active profile's project — the session's report is created in
  // this project's reporter instance and any later delete must scope to it.
  let projectName: string | undefined;
  let projectId: number | undefined;
  let appiumServerProject: boolean | undefined;
  try {
    const project = (await getMyAccountInfo()).project;
    projectName = project?.name;
    projectId = project?.id;
    appiumServerProject = project?.isAppiumOss;
  } catch {
    // Non-fatal — deletes fall back to the default reporter scope
  }

  // Which repository build this start installs, in the two cases where that must be known first.
  const startNotes: string[] = [];
  let app = opts.app;
  let appPackage = opts.appPackage;
  let appActivity = opts.appActivity;
  let pinRelease = opts.appReleaseVersion;
  let pinBuild = opts.appBuildVersion;
  const ref = parseCloudAppRef(opts.app);
  const pinned = !!(ref && (pinRelease || pinBuild));
  // A build whose minimum Android a failed install taught narrows the DEFAULT query only (the caller's own query or
  // pinned device stays the caller's choice). The repository is read only when something is known for this app.
  const mayNarrow = !!ref && platform === 'android' && !opts.deviceQuery &&
    anyLearnedFor(getActiveUrl(), ref.kind === 'uniqueName' ? { uniqueName: ref.uniqueName } : { packageName: ref.id });
  let installs: Application | undefined;
  let buildsRead: Application[] | undefined;
  // An Appium Grid start with a version whose build could not be looked up: the Grid then installs the newest upload.
  let gridPinUnread = false;
  // The sample app by its package alone: a build demo runs skip (a custom upload under the same package) is not
  // installed just because it is the newest; the newest other build is named. A version or unique name is the
  // caller's own choice and is left alone.
  let demoInstalls: Application | undefined;
  if (ref?.kind === 'package' && isDemoPackage(ref.id) && !pinned) {
    buildsRead = await buildsForRef(platform, ref, projectId);
    const choice = chooseDemoBuild(buildsRead, { gridProject: appiumServerProject === false });
    if (choice.status === 'named') {
      demoInstalls = choice.use;
      if (choice.appRef) {
        app = choice.appRef;
        appPackage ??= ref.id;
        appActivity ??= ref.activity;
      } else {
        pinRelease = choice.use.releaseVersion || undefined;
        pinBuild = choice.use.buildVersion || undefined;
      }
      startNotes.push(choice.note);
    } else if (choice.status === 'only-avoided') {
      startNotes.push(choice.note);
    }
  }
  if (ref && ((pinned && appiumServerProject === false) || mayNarrow)) {
    buildsRead ??= await buildsForRef(platform, ref, projectId);
    if (pinned) {
      const pin = pinByVersion(ref, buildsRead, { releaseVersion: pinRelease, buildVersion: pinBuild });
      // The Appium Grid ignores the version capabilities: a release version no build has still started a session
      // there, with the newest upload, and nothing said so. The build is named by its unique name instead.
      if (appiumServerProject === false) {
        if (pin.status === 'no-match' || pin.status === 'no-unique-name') throw new Error(pin.message);
        if (pin.status === 'by-name') {
          app = pin.appRef;
          appPackage ??= ref.id;
          appActivity ??= ref.activity;
          pinRelease = pinBuild = undefined;
          startNotes.push(`An Appium Grid project does not select a build by version, so the build was named by its unique name (${pin.appRef}).`);
        }
        gridPinUnread = pin.status === 'unreadable';
      }
      if (pin.status === 'newest' || pin.status === 'by-name') installs = pin.build;
      // A build named by its unique name is that build, with or without a version beside it.
      else if (pin.status === 'no-pin') installs = buildInstalledBy(ref, buildsRead);
    } else {
      installs = buildInstalledBy(ref, buildsRead);
    }
  }
  if (demoInstalls) installs = demoInstalls;
  const learned = mayNarrow && installs ? learnedMinSdk(getActiveUrl(), installs.id) : undefined;
  const learnedClause = learned ? minVersionClause(learned.sdk) : undefined;
  if (learned && learnedClause && !deviceQueryLengthError(`${query} and ${learnedClause}`)) {
    query = `${query} and ${learnedClause}`;
    startNotes.push(`The default device query asks for ${learnedClause}: ${learnedMinSdkNote(learned)}. Pass deviceQuery to choose the device yourself.`);
  }
  // An iPhone below the iOS this cloud's Appium needs was refused earlier in this server run: the default query skips them.
  const iosLearned = platform === 'ios' && !opts.deviceQuery ? learnedIosMin(getActiveUrl(), projectName) : undefined;
  const iosMin = iosLearned?.needs;
  if (iosMin && !deviceQueryLengthError(`${query} and @version>='${iosMin}'`)) {
    query = `${query} and @version>='${iosMin}'`;
    startNotes.push(`The default device query asks for @version>='${iosMin}': a start on ${iosLearned.learnedAt.slice(0, 10)} was refused on an older iPhone (the Appium version of this project's sessions needs iOS ${iosMin} or newer). Pass deviceQuery to choose the device yourself.`);
  }
  // Phones to leave out of the DEFAULT query (a resume avoids the phone an earlier run had trouble on), added after the
  // learned narrowing so that stays; skipped when the query would pass the platform's length limit.
  if (!opts.deviceQuery) {
    for (const serial of opts.excludeSerials ?? []) {
      const clause = `@serialnumber!='${serial.replace(/'/g, '')}'`;
      if (!deviceQueryLengthError(`${query} and ${clause}`)) query = `${query} and ${clause}`;
    }
  }

  const desiredCapabilities: Record<string, unknown> = {
    'digitalai:accessKey': accessKey,
    'digitalai:deviceQuery': query,
    'digitalai:testName': opts.testName ?? '[MCP Inspection]',
    'platformName': platform === 'ios' ? 'iOS' : 'Android',
    'noReset': opts.noReset ?? true,
  };
  // iOS identifies the app by bundleId (XCUITest capability reference); appPackage/appActivity are Android-only.
  const appIdCap = platform === 'ios' ? 'bundleId' : 'appPackage';
  if (app) {
    desiredCapabilities['app'] = app;
    if (appPackage) desiredCapabilities[appIdCap] = appPackage;
    if (appActivity && platform !== 'ios') desiredCapabilities['appActivity'] = appActivity;
  } else if (appPackage) {
    desiredCapabilities[appIdCap] = appPackage;
    if (appActivity && platform !== 'ios') desiredCapabilities['appActivity'] = appActivity;
  }
  if (app && pinRelease) desiredCapabilities['digitalai:appReleaseVersion'] = pinRelease;
  if (app && pinBuild) desiredCapabilities['digitalai:appBuildVersion'] = pinBuild;
  if (opts.automotiveProjection) desiredCapabilities['digitalai:automotiveProjection'] = opts.automotiveProjection;
  if (opts.instrumentCluster) desiredCapabilities['digitalai:instrumentCluster'] = opts.instrumentCluster;
  const timeout = sessionCreateTimeoutMs(query, !!opts.automotiveProjection);
  desiredCapabilities['digitalai:newSessionWaitTimeout'] = newSessionWaitSeconds(timeout);
  const idleLimit = idleTimeoutSeconds(opts.idleTimeoutSeconds);
  desiredCapabilities['newCommandTimeout'] = idleLimit;
  // An iOS session started WITHOUT an app has no app under test, and XCUITest then lists no webview of an app opened
  // later with launch_app; with additionalWebviewBundleIds ['*'] (or the app's bundle id) its webviews are listed.
  // That is the documented way to keep app data (no app cap + launch_app), so such sessions ask for every
  // app's webviews. It must be in desiredCapabilities: with this dual-protocol body the platform read only that half
  // (the key only in alwaysMatch has no effect). Appium Server projects only — the Grid lists NATIVE_APP anyway,
  // and an unknown capability is not worth risking there; an unknown project mode (account lookup failed) skips it too.
  if (platform === 'ios' && !opts.app && !opts.appPackage && appiumServerProject === true) {
    desiredCapabilities['additionalWebviewBundleIds'] = ['*'];
  }

  // Dual-protocol session request: the proprietary Grid (JWP) reads
  // desiredCapabilities; standard Appium Server (W3C) reads capabilities.alwaysMatch
  // and requires non-standard caps to carry the appium: vendor prefix.
  const W3C_STANDARD_CAPS = new Set(['platformName', 'browserName', 'browserVersion']);
  const alwaysMatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(desiredCapabilities)) {
    if (W3C_STANDARD_CAPS.has(key) || key.includes(':')) {
      alwaysMatch[key] = value;
    } else {
      alwaysMatch[`appium:${key}`] = value;
    }
  }

  const client = makeClient();
  const testName = desiredCapabilities['digitalai:testName'] as string;
  const requestedAt = Date.now();
  let res;
  try {
    // A projection session can take longer than the client default: the platform's projection start has its own 60 s
    // deadline on the device host, and a failed start can arrive after
    // the 120 s default; a client that timed out first would never see the platform's reason, and the failed-start cleanup
    // below would never run. `timeout` (sessionCreateTimeoutMs, above) waits long enough to receive the platform's answer.
    res = await client.post('/session', {
      desiredCapabilities,
      capabilities: { alwaysMatch, firstMatch: [{}] },
    }, { timeout });
  } catch (e) {
    const detail = describeWdError(e);
    // What the server itself changed in the request: a start that fails must say so, or "no available device" reads
    // as the caller's own query and the way out (deviceQuery) stays unknown.
    const changed = startNotes.length ? ` Note: ${startNotes.join(' ')}` : '';
    // Our own client gave up, but the platform did not: it may still be booting an emulator/simulator and will create
    // the session (and its report) seconds or minutes later, unknown to this process. Nothing exists to clean up yet,
    // so the start is remembered and cleanup_inspection_sessions sweeps whatever it left (sweepTimedOutStarts).
    if (/timeout of \d+ms exceeded/i.test(detail)) {
      timedOutStarts.push({ testName, projectName, requestedAt });
      const timeouts = (timedOutQueries.get(query) ?? 0) + 1;
      timedOutQueries.set(query, timeouts);
      // Say the start can still fail (for example "Failed to boot emulator") and steer away from an identical retry.
      const emulator = isEmulatorQuery(query);
      throw new Error(
        (timeouts > 1 ? `This query has now timed out ${timeouts} times in this session — do not retry it unchanged. ` : '') +
        `Session creation failed: no answer from the platform within ${Math.round(timeout / 1000)} s. ` +
        (emulator
          ? `Emulators/simulators boot and install the app inside this request and can take 60–130 s or more, but one ` +
            `that has not answered by now may also fail to boot. ` +
            `Rather than repeating the same query, try another emulator model or OS version (list_virtual_device_templates) or a real device. `
          : `The platform may still be waiting on the device or fail the start; rather than repeating the same query, widen it or pick another device. `) +
        `To wait longer instead, set INSPECTION_SESSION_TIMEOUT_MS (ms) in the MCP server's environment. ` +
        `The platform may still finish this start: the session would then hold the device unattended until its idle ` +
        `timeout (${idleLimit} s) and leave a report "${testName}" (its status and cause show the platform's final outcome — ` +
        `find_latest_test_for_name) — run cleanup_inspection_sessions afterwards to delete it.` +
        changed
      );
    }
    // A start that fails after a device was allocated still leaves an "Error" report.
    const leftover = await cleanUpFailedSessionReport(testName, projectName, requestedAt);
    // Automotive projection failures have specific causes the generic advice below doesn't cover.
    // The platform already said what is wrong: the build needs a newer Android. The generic advice below (busy pool,
    // retry shortly) sent agents to retry on the same device.
    const sdk = olderSdk(detail);
    if (sdk) {
      // Remember what this build needs, so the next default query (in any server run) asks for it. Best effort.
      if (ref) {
        try {
          buildsRead ??= await buildsForRef(platform, ref, projectId);
          let build = installs;
          if (!build) {
            // The build the platform installed. The version capabilities select it on Appium Server only: the Grid
            // (its reference not renamed above) installed the newest upload whatever version was passed, and with the
            // project's mode unknown only a version that IS the newest upload is certain.
            const pin = pinned ? pinByVersion(ref, buildsRead, { releaseVersion: opts.appReleaseVersion, buildVersion: opts.appBuildVersion }) : undefined;
            const byVersion = pin && (pin.status === 'newest' || pin.status === 'by-name') ? pin.build : undefined;
            if (!pin || pin.status === 'no-pin' || appiumServerProject === false) build = buildInstalledBy(ref, buildsRead);
            else if (appiumServerProject === true) build = byVersion;
            else build = pin.status === 'newest' ? byVersion : undefined;
          }
          if (build) rememberMinSdk(getActiveUrl(), build.id, sdk.needs, { packageName: build.packageName ?? undefined, uniqueName: build.uniqueName?.trim() || undefined });
        } catch { /* the advice below does not depend on it */ }
      }
      // A version was passed, the project is on the Appium Grid and the repository could not be read: the version
      // changed nothing, and the caller must hear that instead of the same advice again. A version that names the
      // newest upload was read and honoured: the bare reference installed the build asked for.
      const versionIgnored = gridPinUnread;
      throw new Error(`Session creation failed: ${detail}. ${olderSdkAdvice(sdk, pinned && !versionIgnored ? undefined : opts.app, { afterSessionStart: true, versionIgnored })}${leftover}`);
    }
    // An iPhone below the iOS the session's Appium version supports: the generic advice ("retry shortly") picked the
    // same kind of phone again.
    const ios = iosTooOld(detail);
    if (ios) {
      // Learned from any refusal: the need belongs to the project's Appium version, whatever query found the phone.
      rememberIosMin(getActiveUrl(), projectName, ios.needs);
      throw new Error(`Session creation failed: ${detail}. ${iosTooOldAdvice(ios)}${leftover}`);
    }
    const automotive = automotiveSessionHint(detail);
    if (automotive) throw new Error(`Session creation failed: ${detail}. ${automotive}${leftover}`);
    // An emulator/simulator query is not helped by the real-device advice below: idle templates are not devices, so
    // find_available_device shows nothing for them, and "prefer a generic @os/@category query" leads to a real phone.
    // The two platform answers handled here need emulator-specific advice instead.
    if (isEmulatorQuery(query)) {
      const advice = /No available device matching/i.test(detail)
        ? `The platform waited its whole ${newSessionWaitSeconds(timeout)} s for a match. Check the query against ` +
          `list_virtual_device_templates and use a template's own deviceQuery (model AND OS version must exist) — idle ` +
          `templates are not devices, so find_available_device and list_devices do not show them. If a template does ` +
          `match, emulator capacity or the project's emulator license limit may be used up (get_license_utilization). ` +
          `Do not repeat the query unchanged.`
        : /Failed to boot/i.test(detail)
          ? `The template was found but did not boot; do not retry it unchanged. ` +
            `Pick another OS version or model from list_virtual_device_templates, or use a real device.`
          : `For an emulator/simulator: (1) check the query against list_virtual_device_templates — idle templates are ` +
            `not devices, so find_available_device and list_devices do not show them; (2) if launching an app, verify ` +
            `it is assigned to your ACTIVE project (get_application_info → projectsInfo); (3) a bare 500 usually means ` +
            `a temporary condition: retry shortly, or use a real device.`;
      throw new Error(`Session creation failed: ${detail}. ${advice}${leftover}`);
    }
    // A bare 500 with no body is often temporary:
    // give the caller a diagnosis path instead of a status code.
    const nameHint = /No available device matching/i.test(detail) ? await deviceNameHint(query) : '';
    throw new Error(
      `Session creation failed: ${detail}.${nameHint}${platformCountsNote(detail)} Diagnostics: ` +
      (platform === 'ios'
        ? '(1) run check_ios_readiness — if available is 0, the device pool or platform agents are busy; '
        : '(1) run find_available_device(os: "android") or get_device_health_summary — if nothing is available, the device pool or platform agents are busy; ') +
      `(2) if launching an app, verify it is assigned to your ACTIVE project (get_application_info → projectsInfo) — a successful install does NOT imply the session can use the app; ` +
      `(3) specific-device queries (@name/@serialNumber) can time out — prefer a generic @os/@category query with the region param. ` +
      `A bare 500 is usually temporary: retry shortly.` +
      changed +
      leftover
    );
  }

  // JWP response:  { sessionId: "CLOUD-SID:...", value: { caps... }, status: 0 }
  // W3C response:  { value: { sessionId: "uuid...", capabilities: { caps... } } }
  const isW3c = res.data.value?.capabilities != null;
  const caps: Record<string, unknown> =
    res.data.value?.capabilities ?? res.data.value ?? {};

  const rawId = caps['digitalai:reportTestId'];
  const reportTestId = rawId ? parseInt(String(rawId), 10) : 0;
  // Track the report before any validation throw — if the session response is
  // malformed the Grid session times out on its own, but the reporter record is
  // permanent and must stay reachable by cleanup_inspection_sessions.
  if (reportTestId > 0) allReports.set(reportTestId, projectName);

  const gridSessionId: string =
    res.data.sessionId ?? res.data.value?.sessionId ?? '';
  if (!gridSessionId) {
    throw new Error(
      'Session created but no sessionId in response' +
      (reportTestId > 0
        ? ` — orphaned report ${reportTestId} is tracked; run cleanup_inspection_sessions to delete it`
        : '')
    );
  }

  // Reporter deletes need Cloud Admin, or a project role on a project with allowUsersDeleteTests=true.
  // Level and flag come from the API (not the key format); if either can't be determined we try anyway
  // (a failed delete below is non-fatal and the report stays tracked for cleanup).
  const canDeleteReport = (await checkDeleteAllowed(projectName)) === null;

  const handle = crypto.randomUUID().slice(0, 8).toUpperCase();
  // Field names differ: JWP Grid uses dot-notation (device.name, device.os),
  // W3C Appium 2.x uses flat names (digitalai:cloudDeviceName, platformName, platformVersion).
  const session: InspectionSession = {
    handle,
    gridSessionId,
    reportTestId,
    reportUrl: String(caps['digitalai:reportUrl'] ?? ''),
    cloudViewLink: caps['digitalai:cloudViewLink'] ? String(caps['digitalai:cloudViewLink']) : null,
    deviceUDID: String(caps['deviceUDID'] ?? caps['device.serialNumber'] ?? caps['udid'] ?? ''),
    deviceName: String(caps['device.name'] ?? caps['digitalai:cloudDeviceName'] ?? ''),
    // The platform's public model name first: on W3C sessions device.model can name another phone (a Galaxy S24 came back
    // as an LG K4).
    deviceModel: String(caps['digitalai:publicModel'] ?? caps['device.model'] ?? ''),
    deviceOs: String(caps['device.os'] ?? caps['platformName'] ?? 'Android'),
    deviceVersion: String(caps['device.version'] ?? caps['platformVersion'] ?? ''),
    appPackage: String(caps['appPackage'] ?? caps['bundleId'] ?? opts.appPackage ?? ''),
    startedAt: Date.now(),
    lastUsedAt: Date.now(),
    idleTimeoutSeconds: idleLimit,
    canDeleteReport,
    sessionFormat: isW3c ? 'w3c' : 'jwp',
    platform,
    projectName,
    ...(opts.automotiveProjection ? { automotiveMode: 'capability' as const, automotiveRunning: true } : {}),
    ...(startNotes.length ? { startNotes } : {}),
  };

  // The device record names the phone the cloud lists; the session capabilities have named another model (a
  // Galaxy S24 came back as an LG K4 through both fields). Best effort, at most 5 s; the capability stays otherwise.
  if (session.deviceUDID) {
    try {
      const { getDevicesByQuery } = await import('./devices.js');
      const found = await Promise.race([
        getDevicesByQuery(`@serialnumber='${session.deviceUDID.replace(/'/g, '')}'`),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5_000).unref?.()),
      ]);
      if (found.length === 1 && found[0].model) session.deviceModel = found[0].model;
    } catch { /* keep the capability's model */ }
  }

  sessionRegistry.set(handle, session);

  return session;
}

/**
 * Devices this server released, by serial, with the time. Right after a stop the platform still shows the device as
 * "In Use" and then "Cleanup" for a while; a start pinned to it
 * then says so, and that the wait is the platform's reset after its own session.
 */
const releasedDevices = new Map<string, number>();
export function recordReleasedDevice(serial: string | undefined, at = Date.now()): void {
  if (serial) releasedDevices.set(serial.toLowerCase(), at);
}
/** Seconds since this server released the device, or null when it did not (in the last 10 minutes). */
export function secondsSinceReleased(serial: string | undefined, now = Date.now()): number | null {
  const at = serial ? releasedDevices.get(serial.toLowerCase()) : undefined;
  return at != null && now - at < 600_000 ? Math.max(0, Math.round((now - at) / 1000)) : null;
}

/**
 * Why a session report could not be deleted, worded for the reader. A 403 on the reporter delete is the project's
 * "allow users to delete tests" setting (allowUsersDeleteTests) refusing a project role, not a missing Cloud Admin
 * role in general: the client's generic 403 hint ("may require Cloud Admin access") would send the reader elsewhere.
 */
export function reportDeleteReason(message: string): string {
  if (message.includes('TestTransactionServer')) {
    return 'the report holds a performance transaction, and such a report cannot be deleted; the report stays';
  }
  if (/\[403\]|\b403\b|no permission to delete/i.test(message)) {
    return 'the platform refused the delete (403). A project role (Project Admin or User) cannot delete reports unless a ' +
      'Cloud Admin turns on "allow users to delete tests" (allowUsersDeleteTests) for this project. The report stays; ' +
      'a Cloud Admin can delete it, or turn that setting on';
  }
  return message;
}

export async function quitInspectionSession(
  handle: string,
  keepReport = false
): Promise<{
  reportDeleted: boolean;
  /** Why the report could not be deleted (it is still in the reporter). */
  reportDeleteError?: string;
  reportKept: boolean;
  canDeleteReport: boolean;
  reportTestId: number;
  reportUrl: string;
  /** Set when a simulated location was active: true = reset before quitting, false = the reset failed. */
  geolocationReset?: boolean;
}> {
  const session = requireSession(handle);
  stopBrowserEventCapture(handle); // browser sessions: close the BiDi socket (no-op otherwise)

  const client = makeClient();
  // A HAR / device-log capture left running would never be finalised once the session is gone — stop it first
  // (best-effort: the session may already be dead).
  for (const [field, script] of [
    ['harRecording', 'seetest:client.stopHarRecording'],
    ['deviceLogRecording', 'seetest:client.stopLoggingDevice'],
  ] as const) {
    if (!session[field]) continue;
    try {
      await execScript(client, session, script, [], 15_000);
    } catch {
      // Best-effort
    }
    session[field] = undefined;
  }
  // A simulated location outlives the session on the device (iOS keeps it until resetSimulatedLocation) — the next
  // user of a shared phone would inherit it. Reset it before quitting (best-effort).
  let geolocationReset: boolean | undefined;
  if (session.geolocationSet) {
    try {
      await resetGeolocation(handle);
      geolocationReset = true;
    } catch {
      geolocationReset = false;
    }
  }
  try {
    await client.delete(`/session/${session.gridSessionId}`, { timeout: 30_000 });
  } catch {
    // Best-effort — session may already be expired
  }

  recordReleasedDevice(session.deviceUDID);
  sessionRegistry.delete(handle);
  screenCommands.delete(session.gridSessionId);

  let reportDeleted = false;
  let reportDeleteError: string | undefined;
  let reportKept = false;
  if (session.reportTestId > 0 && keepReport) {
    // Deliberately preserved (e.g. for the platform's session video recording) —
    // remove from the orphan registry so cleanup_inspection_sessions won't delete it.
    allReports.delete(session.reportTestId);
    reportKept = true;
  } else if (session.reportTestId > 0 && session.canDeleteReport) {
    try {
      // Scope to the project the session was created under — without projectName
      // the delete resolves the test_id in the default reporter scope.
      await deleteTests([session.reportTestId], undefined, session.projectName);
      allReports.delete(session.reportTestId);
      reportDeleted = true;
    } catch (e) {
      // A report that carries a performance transaction cannot be deleted while the transaction exists — the platform
      // answers 400 with a message naming TestTransactionServer.
      // Keep the reason so the caller knows the record is still there.
      reportDeleteError = reportDeleteReason((e as Error).message);
      // Non-fatal — user can delete via reporter UI
    }
  }

  return {
    reportDeleted,
    ...(reportDeleteError ? { reportDeleteError } : {}),
    reportKept,
    canDeleteReport: session.canDeleteReport,
    reportTestId: session.reportTestId,
    reportUrl: session.reportUrl,
    ...(geolocationReset !== undefined ? { geolocationReset } : {}),
  };
}

export async function captureScreenshot(
  handle: string
): Promise<{ data: string; mimeType: string }> {
  const session = requireSession(handle);
  const client = makeClient();
  // Desktop browser: capture the session's own browsing context over BiDi when the socket is open; otherwise bring the
  // session's window to the front first, so the classic capture shows this session's own window. Keep both steps.
  if (session.platform === 'web' && !session.mobileOs) {
    let windowHandle: string | undefined;
    try {
      const w = await client.get(`/session/${session.gridSessionId}/window`, { timeout: 10_000 });
      windowHandle = typeof w.data?.value === 'string' ? w.data.value : undefined;
    } catch { /* fall through to the classic capture */ }
    if (windowHandle) {
      if (hasBrowserEventCapture(handle)) {
        try {
          return { data: await bidiScreenshot(handle, windowHandle), mimeType: 'image/png' };
        } catch { /* fall back to the classic capture */ }
      }
      try {
        await client.post(`/session/${session.gridSessionId}/window`, { handle: windowHandle }, { timeout: 10_000 });
      } catch { /* best effort */ }
    }
  }
  let res;
  try {
    res = await client.get(`/session/${session.gridSessionId}/screenshot`, {
      timeout: 30_000,
    });
  } catch (e) {
    throw new Error(sessionAwareError(e, handle));
  }
  if (!res.data.value) throw new Error('Screenshot returned empty response');
  const data = res.data.value as string;
  // Detect image format from base64 prefix — Grid returns PNG, OSS Appium may return JPEG
  const mimeType = data.startsWith('/9j/') ? 'image/jpeg' : 'image/png';
  return { data, mimeType };
}

// Augment a WebDriver error with a dead-session hint — a 404 on an established
// session usually means the session ended (idle timeout or a lost device connection).
/** A 404 means a dead session only when the body says so — Appium 2/3 also answer 404 ("unknown command") for a route
 *  the driver lacks, and a failed seetest:client command is answered the same way. */
function looksLikeDeadSession(e: unknown): boolean {
  const err = e as { response?: { status?: number; data?: { value?: { error?: string; message?: string } } } };
  const v = err.response?.data?.value;
  const msg = `${v?.error ?? ''} ${v?.message ?? ''}`.toLowerCase();
  // An expired DESKTOP browser session answered 400 "Could not find session information for sessionId …" (Chrome,
  // Safari) or 404 "Session … could not be found".
  if (err.response?.status === 400 && /could not find session information/.test(msg)) return true;
  if (err.response?.status !== 404) return false;
  if (!v || (v.error == null && v.message == null)) return true; // bare route 404: nothing to proxy to
  if (/invalid session id|no such session|session .*(not found|could not be found|terminated|expired|does not exist|has ended|is not running)/.test(msg)) return true;
  // 'unknown command' covers both a route the driver lacks and a wrapped seetest:client failure — neither is a dead session.
  // The other W3C errors answered with 404 (stale element, missing frame/window/shadow root/cookie) concern one element
  // or browsing context of a LIVE session.
  return !LIVE_SESSION_404_ERRORS.has(v.error ?? '');
}

const LIVE_SESSION_404_ERRORS: ReadonlySet<string> = new Set([
  'unknown command', 'no such element', 'no such alert', 'invalid argument',
  'stale element reference', 'no such frame', 'no such window', 'no such shadow root', 'detached shadow root', 'no such cookie',
]);

/** Recovery advice when `e` shows the session is gone (idle limit or lost connection), else null. Worded per session kind. */
export function deadSessionAdvice(e: unknown, handle: string): string | null {
  if (!looksLikeDeadSession(e)) return null;
  const s = sessionRegistry.get(handle);
  const browser = s?.platform === 'web';
  const desktop = browser && !s?.mobileOs;
  const [stopTool, startTool] = browser
    ? ['stop_browser_inspection_session', 'start_browser_inspection_session']
    : ['stop_inspection_session', 'start_inspection_session'];
  const idleNote =
    s?.lastIdleMs != null && s.lastIdleMs > 60_000
      ? ` The session was idle for ${Math.round(s.lastIdleMs / 1000)} s before this command — ` +
        (desktop
          ? `the platform ends a desktop browser session after ${Math.floor((s.idleTimeoutSeconds ?? 300) / 60)} minutes without a command; it cannot be raised.`
          : s.idleTimeoutSeconds
            ? `it was started with a ${s.idleTimeoutSeconds} s idle limit (${startTool} idleTimeoutSeconds raises it).`
            : 'the platform ends a session after about a minute without a command.')
      : '';
  return (
    ` — the session has likely ended (idle timeout or a lost device connection).${idleNote} ` +
    `The handle "${handle}" is no longer usable: call ${stopTool} to clean up, then ${startTool} for a fresh session.`
  );
}

/** The request was given up by this client (axios timeout), not answered with an error by the driver. */
function isClientTimeout(e: unknown): boolean {
  const err = e as { code?: string; message?: string; response?: unknown };
  return !err?.response && (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout of \d+ms exceeded/i.test(err?.message ?? ''));
}

function sessionAwareError(e: unknown, handle: string): string {
  return describeWdError(e) + (deadSessionAdvice(e, handle) ?? '');
}

export async function getPageSource(handle: string): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  const res = await client.get(`/session/${session.gridSessionId}/source`, {
    timeout: 30_000,
  });
  return (res.data.value as string) ?? '';
}

export interface WdElement {
  elementId: string;
  className: string | null;
  resourceId: string | null;
  contentDesc: string | null;
  text: string | null;
  bounds: string | null;
  clickable: boolean | null;
  enabled: boolean | null;
  // iOS locator attributes (null on Android)
  name: string | null;
  label: string | null;
  value: string | null;
  /** iOS only: XCUITest's tap-ability flag. `clickable` mirrors `visible` (accessibility-layer visibility); an element
   *  can be visible yet not hittable (covered, off the hit-test path). */
  hittable?: boolean | null;
  /** false when the match is beyond the attribute cap/time budget — only elementId is set. */
  enriched?: boolean;
}

export interface FindElementsOptions {
  /** Fetch attributes for at most this many matches (default 20); the rest come back as IDs only. */
  maxEnriched?: number;
  /** Stop fetching attributes after this long (default 35 s; 12 s on the Appium Grid) so the call stays under MCP client timeouts (~60 s). */
  budgetMs?: number;
}

/**
 * Attribute budget of a find on an Appium Grid session. The Grid answers every command slowly (about a second each) and
 * runs one session's commands one after another, so a find that spent 35 s on attributes held up the agent's next
 * finds: three parallel finds on one Grid session all hit the 20 s find timeout, a find of an absent element too.
 * Partial results (the rest as element ids) come back instead. Seven attribute reads per Android element did not fit
 * this budget for even one match, so an Android find there takes the attributes from one page-source read (see
 * findElementsNow), and the first match is always read to the end.
 */
export const GRID_FIND_BUDGET_MS = 12_000;

/** How long a find may spend reading attributes: the caller's budget, else 12 s on the Appium Grid and 35 s elsewhere. */
export function findAttributeBudgetMs(sessionFormat: InspectionSession['sessionFormat'], budgetMs?: number): number {
  return budgetMs ?? (sessionFormat === 'jwp' ? findTimeouts.gridBudget : 35_000);
}

/**
 * Client timeouts of a native find and of its one retry after a timeout. The Appium Grid (`grid`) gets one longer try
 * and no retry: it runs one command at a time, so a retry only queued behind the find it abandoned (a find of 123
 * matches answered after 51 s that way, with no time left for any detail).
 */
const FIND_TIMEOUTS = { first: 20_000, retry: 25_000, grid: 45_000, gridBudget: GRID_FIND_BUDGET_MS };
const findTimeouts = { ...FIND_TIMEOUTS };
/** Test seam: shorter find timeouts (and Grid attribute budget) so a timed-out find can be tested quickly. */
export function setFindTimeoutsForTests(t: { first?: number; retry?: number; grid?: number; gridBudget?: number } | null): void {
  Object.assign(findTimeouts, FIND_TIMEOUTS, t ?? {});
}

/**
 * Appium Settings API (Appium Server / W3C sessions only): one POST per session makes every `POST /elements` answer
 * carry attributes inline. What each driver honours in `elementResponseAttributes`:
 *   UiAutomator2: name, text, rect, enabled, displayed, selected (NOT class / resource-id / content-desc / clickable)
 *   XCUITest:     type, label, rect, enabled, displayed (NOT value / visible / hittable; and its inline `name` is the
 *                 element TYPE, not the accessibility id — only `label` carries the identifier-or-label)
 * So the inline answer replaces 3 (Android) / 4 (iOS, incl. the rect call) of the 7–8 per-element GETs; the rest are
 * still fetched.
 * A session where the settings call fails keeps the GET path (`inlineAttributes: false`, tried once).
 */
async function ensureInlineAttributes(client: AxiosInstance, session: InspectionSession): Promise<boolean> {
  if (session.sessionFormat !== 'w3c' || session.platform === 'web') return false;
  if (session.inlineAttributes != null) return session.inlineAttributes;
  const attrs = session.platform === 'ios' ? 'type,label,rect,enabled,displayed' : 'name,text,rect,enabled,displayed';
  try {
    await client.post(
      `/session/${session.gridSessionId}/appium/settings`,
      { settings: { shouldUseCompactResponses: false, elementResponseAttributes: attrs } },
      { timeout: 10_000 }
    );
    session.inlineAttributes = true;
  } catch {
    session.inlineAttributes = false;
  }
  return session.inlineAttributes;
}

const rectToBounds = (r: unknown): string | null => {
  const o = r as { x?: number; y?: number; width?: number; height?: number } | null;
  if (!o || o.x == null || o.width == null) return null;
  // Web elements report fractional CSS pixels (e.g. 165.23809814453125) — round for readability.
  const n = (v: number) => Math.round(v);
  const y = o.y ?? 0;
  return `[${n(o.x)},${n(y)}][${n(o.x + o.width)},${n(y + (o.height ?? 0))}]`;
};
const asBool = (v: unknown): boolean | null => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null);
const asStr = (v: unknown): string | null => (v == null ? null : String(v));

/** The last find of each Appium Grid session still running or waiting, by handle; an entry goes when its queue is empty. */
const gridFindQueue = new Map<string, Promise<void>>();
/** Test seam: how many Appium Grid sessions have finds running or waiting. */
export const gridFindQueueSizeForTests = (): number => gridFindQueue.size;

/**
 * Attribute enrichment costs 7–9 requests per element. Done one element at a time with no cap, 48 iOS home-screen
 * icons could take minutes, past the ~60 s MCP client timeout. So: a cap, a time budget, and
 * bounded parallelism (iOS kept low to keep WebDriverAgent responsive). Elements beyond the cap
 * or budget are still returned, with `enriched: false` and null attributes.
 *
 * Appium Grid (JWP) sessions: the Grid answers one command of a session at a time, so finds sent together shared one
 * attribute budget (three finds at once each came back with attributes for 0 of 1 match: their reads queued behind
 * each other). There the finds of a session run one after the other, each with its own budget from the start of its turn.
 */
export async function findElements(
  handle: string,
  using: string,
  value: string,
  opts: FindElementsOptions = {}
): Promise<WdElement[]> {
  if (requireSession(handle).sessionFormat !== 'jwp') return findElementsNow(handle, using, value, opts);
  const run = (gridFindQueue.get(handle) ?? Promise.resolve()).then(() => findElementsNow(handle, using, value, opts));
  // A failed find must not hold up the finds behind it.
  const tail = run.then(() => undefined, () => undefined);
  gridFindQueue.set(handle, tail);
  void tail.then(() => { if (gridFindQueue.get(handle) === tail) gridFindQueue.delete(handle); });
  return run;
}

async function findElementsNow(
  handle: string,
  using: string,
  value: string,
  opts: FindElementsOptions
): Promise<WdElement[]> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;
  const inline = await ensureInlineAttributes(client, session);
  // Browser sessions (desktop or a phone's browser) hold web elements too — read them the web way.
  const inWebview = isWebviewContext(session) || session.platform === 'web';

  let res;
  let retried = false;
  const started = Date.now();
  try {
    res = await client.post(
      `/session/${sid}/elements`,
      { using, value },
      // A WEBVIEW find on a heavy page can exceed 20 s; native finds answer in well under 1 s (the Grid: see findTimeouts).
      { timeout: inWebview ? 60_000 : session.sessionFormat === 'jwp' ? findTimeouts.grid : findTimeouts.first }
    );
  } catch (e) {
    if (session.sessionFormat === 'jwp' && !inWebview && isClientTimeout(e)) {
      throw new Error(`${sessionAwareError(e, handle)} (the Appium Grid did not answer the find within ${Math.round(findTimeouts.grid / 1000)} s: a selector matching many elements, such as //*, is slow there; narrow it, e.g. by id or a class name)`);
    }
    // A native find that hit the client timeout right after a screen change: the driver was still waiting for the new
    // screen to go idle, and the same find answers once it has (a screenshot and a retry worked). One retry, with a
    // shorter attribute budget below so the call stays under the MCP client's timeout.
    if (inWebview || !isClientTimeout(e)) throw new Error(sessionAwareError(e, handle));
    retried = true;
    try {
      res = await client.post(`/session/${sid}/elements`, { using, value }, { timeout: findTimeouts.retry });
    } catch (e2) {
      throw new Error(`${sessionAwareError(e2, handle)} (the find timed out twice: the screen may still be loading or animating; take_inspection_screenshot shows it, then try again)`);
    }
  }

  const rawList: Record<string, unknown>[] = res.data.value ?? [];
  const rawById = new Map<string, Record<string, unknown>>();
  const ids: string[] = [];
  for (const raw of rawList) {
    const id = (raw['ELEMENT'] ?? raw['element-6066-11e4-a52e-4f735466cecf']) as string | undefined;
    // The same element reference listed twice is one element.
    if (!id || rawById.has(id)) continue;
    rawById.set(id, raw);
    ids.push(id);
  }

  const bare = (elementId: string): WdElement => ({
    elementId, className: null, resourceId: null, contentDesc: null, text: null, bounds: null,
    clickable: null, enabled: null, name: null, label: null, value: null, enriched: false,
  });

  // Attribute reads of one element. W3C: together. JWP (Appium Grid): the Grid answers one command at a time, so reads
  // sent together only queue up and the budget was overrun by a whole batch (123 matches: 4 detailed in 53 s); there
  // they go one by one, and an element the deadline cuts short comes back null (listed by id, not half-filled).
  // The FIRST match is always read to the end there (`must`, up to the hard stop): a find whose first element used up
  // the budget came back with no attributes at all, alone on the session too.
  const readAll = async (reads: Array<() => Promise<unknown>>, must = false): Promise<unknown[] | null> => {
    if (session.sessionFormat !== 'jwp') {
      return Promise.allSettled(reads.map((f) => f())).then((rs) => rs.map((r) => (r.status === 'fulfilled' ? r.value : null)));
    }
    const out: unknown[] = [];
    for (const f of reads) {
      if (Date.now() >= (must ? hardStop : deadline)) return null;
      out.push(await f().catch(() => null));
    }
    return out;
  };

  // Appium Grid, Android: the page source of the screen, read once per find, gives every attribute of a match whose
  // bounds are known (utils/source-attributes.ts): one command per match, a few when nodes share its bounds, in place of seven. null = the source
  // could not be read; the attributes are then read one by one, as before.
  let fromSource: Promise<Map<string, SourceNode[]> | null> | undefined;
  const sourceNodes = () => (fromSource ??= client.get(`/session/${sid}/source`, { timeout: 15_000 })
    .then((r) => (typeof r.data?.value === 'string' ? androidNodesByBounds(r.data.value as string) : null))
    .catch(() => null));

  const enrich = async (elementId: string, must = false): Promise<WdElement> => {
    const raw = rawById.get(elementId) ?? {};
    if (inWebview) {
      // Web element inside a WEBVIEW context: tag, text, id/class attributes and geometry (W3C routes).
      const [tag, text, id, cls, rect] = await Promise.allSettled([
        client.get(`/session/${sid}/element/${elementId}/name`, { timeout: 10_000 }).then((r) => asStr(r.data.value)),
        client.get(`/session/${sid}/element/${elementId}/text`, { timeout: 10_000 }).then((r) => asStr(r.data.value)),
        getAttr(client, sid, elementId, 'id'),
        getAttr(client, sid, elementId, 'class'),
        client.get(`/session/${sid}/element/${elementId}/rect`, { timeout: 10_000 }).then((r) => r.data.value),
      ]).then((rs) => rs.map((r) => (r.status === 'fulfilled' ? r.value : null)));
      return {
        elementId, className: tag as string | null, resourceId: id as string | null, contentDesc: cls as string | null,
        text: text as string | null, bounds: rectToBounds(rect), clickable: null, enabled: null, name: null, label: null, value: null, enriched: true,
      };
    }
    if (session.platform === 'ios' && inline && 'type' in raw) {
      // Inline: type, label, rect, enabled, displayed. Still fetched: name (identifier), value, visible, hittable.
      const [name, val, visible, hittable] = await Promise.allSettled([
        getAttr(client, sid, elementId, 'name'),
        getAttr(client, sid, elementId, 'value'),
        getAttr(client, sid, elementId, 'visible'),
        getAttr(client, sid, elementId, 'hittable'),
      ]).then((rs) => rs.map((r) => (r.status === 'fulfilled' ? r.value : null)));
      return {
        elementId,
        className: asStr(raw['type']),
        resourceId: null,
        contentDesc: null,
        text: null,
        bounds: rectToBounds(raw['rect']),
        clickable: visible === 'true' ? true : visible === 'false' ? false : asBool(raw['displayed']),
        enabled: asBool(raw['enabled']),
        name: name ?? asStr(raw['label']),
        label: asStr(raw['label']),
        value: val,
        hittable: hittable === 'true' ? true : hittable === 'false' ? false : null,
        enriched: true,
      };
    }
    if (session.platform === 'android' && inline && 'text' in raw) {
      // Inline: text, rect, enabled, displayed. Still fetched: class, resource-id, content-desc, clickable.
      const [className, resourceId, contentDesc, clickable] = await Promise.allSettled([
        getAttr(client, sid, elementId, 'class'),
        getAttr(client, sid, elementId, 'resource-id'),
        getAttr(client, sid, elementId, 'content-desc'),
        getAttr(client, sid, elementId, 'clickable'),
      ]).then((rs) => rs.map((r) => (r.status === 'fulfilled' ? r.value : null)));
      return {
        elementId, className, resourceId, contentDesc: contentDesc === 'null' ? null : contentDesc,
        text: asStr(raw['text']), bounds: rectToBounds(raw['rect']),
        clickable: clickable === 'true' ? true : clickable === 'false' ? false : null,
        enabled: asBool(raw['enabled']), name: null, label: null, value: null, enriched: true,
      };
    }
    if (session.platform === 'ios') {
      // iOS attribute model: name/label/value/type. XCUITest rejects Android
      // names (class, text, bounds) outright; the Grid exposes `class` instead
      // of `type` — fetch both and take whichever resolves.
      const read = await readAll(['name', 'label', 'value', 'type', 'class', 'enabled', 'visible', 'hittable']
        .map((a) => () => getAttr(client, sid, elementId, a)), must);
      if (!read) return bare(elementId);
      const [name, label, val, type, cls, enabled, visible, hittable] = read as Array<string | null>;

      let bounds: string | null = null;
      // On the Grid the geometry is one or two more commands: skipped once the budget is spent.
      if (session.sessionFormat !== 'jwp' || Date.now() < (must ? hardStop : deadline)) {
        try {
          const { x, y, width, height } = await elementRect(client, session, elementId);
          bounds = `[${x},${y}][${x + width},${y + height}]`;
        } catch {
          // Non-fatal — element is still usable without geometry
        }
      }

      return {
        elementId,
        className: type ?? cls,
        resourceId: null,
        contentDesc: null,
        text: null,
        bounds,
        clickable: visible === 'true' ? true : visible === 'false' ? false : null,
        enabled: enabled === 'true' ? true : enabled === 'false' ? false : null,
        name,
        label,
        value: val,
        hittable: hittable === 'true' ? true : hittable === 'false' ? false : null,
        enriched: true,
      };
    }

    if (session.sessionFormat === 'jwp') {
      const nodes = await sourceNodes();
      if (nodes?.size && Date.now() < (must ? hardStop : deadline)) {
        const at = await getAttr(client, sid, elementId, 'bounds');
        // Nested containers often share their bounds: the class, the id or the text then settles which node it is,
        // one read each, and only as many as it takes.
        const known: Partial<Record<TellingAttribute, string | null>> = {};
        let node = sourceNodeFor(nodes, at, known);
        while (node && 'read' in node && Date.now() < (must ? hardStop : deadline)) {
          known[node.read] = await getAttr(client, sid, elementId, node.read);
          node = sourceNodeFor(nodes, at, known);
        }
        if (node && !('read' in node)) {
          return {
            elementId, className: node.className, resourceId: node.resourceId, contentDesc: node.contentDesc, text: node.text,
            bounds: node.bounds, clickable: node.clickable, enabled: node.enabled, name: null, label: null, value: null, enriched: true,
          };
        }
      }
    }

    // Android: Appium 1.x JWP uses XML-matching hyphenated attribute names
    const read = await readAll(['class', 'resource-id', 'content-desc', 'text', 'bounds', 'clickable', 'enabled']
      .map((a) => () => getAttr(client, sid, elementId, a)), must);
    if (!read) return bare(elementId);
    const [className, resourceId, contentDesc, text, bounds, clickable, enabled] = read as Array<string | null>;

    return {
      elementId,
      className,
      resourceId,
      contentDesc,
      text,
      bounds,
      clickable: clickable === 'true' ? true : clickable === 'false' ? false : null,
      enabled: enabled === 'true' ? true : enabled === 'false' ? false : null,
      name: null,
      label: null,
      value: null,
      enriched: true,
    };
  };

  const maxEnriched = Math.max(0, opts.maxEnriched ?? 20);
  // After a retried find, the attribute reads get what is left of ~50 s since the call began.
  const budget = findAttributeBudgetMs(session.sessionFormat, opts.budgetMs);
  // The same 50 s cap on the Grid, whose single find may take most of its 45 s.
  const deadline = retried || session.sessionFormat === 'jwp' ? Math.min(Date.now() + budget, started + 50_000) : Date.now() + budget;
  // The Grid's first match is read past the budget, but never past this: the call must answer before the client gives up.
  const hardStop = started + 55_000;
  const firstAlways = session.sessionFormat === 'jwp' && !inWebview;
  // JWP: one element at a time (see readAll).
  const concurrency = session.sessionFormat === 'jwp' ? 1 : session.platform === 'ios' ? 2 : 4;
  const elements = ids.map(bare);
  let next = 0;
  const worker = async () => {
    while (next < Math.min(ids.length, maxEnriched) && ((firstAlways && next === 0) || Date.now() < deadline)) {
      const i = next++;
      elements[i] = await enrich(ids[i], firstAlways && i === 0);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return elements;
}

// Lightweight single-element lookup: one round trip via the singular /element
// route, no attribute enrichment. Returns null when nothing matches ("no such
// element" 404). Used by internal helpers (e.g. press_back's nav-bar lookup)
// where the full findElements enrichment (7–9 requests/element) is wasteful.
export async function findFirstElementId(
  handle: string,
  using: string,
  value: string
): Promise<string | null> {
  const session = requireSession(handle);
  const client = makeClient();
  try {
    const res = await client.post(
      `/session/${session.gridSessionId}/element`,
      { using, value },
      { timeout: 20_000 }
    );
    const raw: Record<string, string> = res.data.value ?? {};
    return raw['ELEMENT'] ?? raw['element-6066-11e4-a52e-4f735466cecf'] ?? null;
  } catch (e) {
    const detail = describeWdError(e).toLowerCase();
    if (detail.includes('no such element') || detail.includes('an element could not be located')) {
      return null;
    }
    throw new Error(describeWdError(e));
  }
}

/**
 * How many elements a locator finds right now: one find-elements call, ids only (no attribute reads). An invalid locator
 * throws with the driver's message.
 */
export async function countElements(handle: string, using: string, value: string): Promise<number> {
  const session = requireSession(handle);
  try {
    const res = await makeClient().post(`/session/${session.gridSessionId}/elements`, { using, value }, { timeout: 20_000 });
    return Array.isArray(res.data?.value) ? res.data.value.length : 0;
  } catch (e) {
    const detail = describeWdError(e).toLowerCase();
    if (detail.includes('no such element') || detail.includes('an element could not be located')) return 0;
    throw new Error(describeWdError(e));
  }
}

/**
 * The attribute form of an Android id the app sets itself (no "<package>:id/", e.g. a Compose testTag exposed as the
 * whole resource-id). Appium Server's id strategy prefixes the app's package to such an id and finds nothing; the Grid
 * finds it. Null when the locator is not that case (another strategy, iOS, a webview, a "<package>:id/" id).
 */
export function appSetIdFallback(handle: string, using: string, value: string): string | null {
  const session = requireSession(handle);
  if (using !== 'id' || session.platform !== 'android' || isWebviewContext(session) || value.includes(':id/')) return null;
  const l = androidIdLocator(value);
  return l.using === 'xpath' ? l.value : null;
}

/** What an answer says when a bare Android id was found by attribute instead. */
export function appSetIdNote(value: string, xpath: string): string {
  return `Found by @resource-id: the id strategy does not match ids an app sets itself (no "<package>:id/"), such as ` +
    `Compose testTags. Use xpath ${xpath} in tests, not id "${value}" (a UiSelector also finds it, but -android uiautomator is deprecated upstream and will eventually stop working).`;
}

/** An element's rectangle in the session's own coordinates (the map recorder finds the tapped control by it). */
export async function getElementRect(handle: string, elementId: string): Promise<{ x: number; y: number; width: number; height: number }> {
  return elementRect(makeClient(), requireSession(handle), elementId);
}

// Element geometry that works on every agent: W3C agents route GET /element/{id}/rect;
// JWP agents (incl. the Grid, both platforms) route /location + /size.
async function elementRect(
  client: AxiosInstance,
  session: InspectionSession,
  elementId: string
): Promise<{ x: number; y: number; width: number; height: number }> {
  const sid = session.gridSessionId;
  const rect = async () => {
    const r = await client.get(`/session/${sid}/element/${elementId}/rect`, { timeout: 10_000 });
    const v = r.data.value;
    if (v?.width == null) throw new Error('rect route returned no geometry');
    return { x: Number(v.x), y: Number(v.y), width: Number(v.width), height: Number(v.height) };
  };
  const locSize = async () => {
    const [loc, size] = await Promise.all([
      client.get(`/session/${sid}/element/${elementId}/location`, { timeout: 10_000 }),
      client.get(`/session/${sid}/element/${elementId}/size`, { timeout: 10_000 }),
    ]);
    return {
      x: Number(loc.data.value?.x),
      y: Number(loc.data.value?.y),
      width: Number(size.data.value?.width),
      height: Number(size.data.value?.height),
    };
  };
  const [primary, fallback] = session.sessionFormat === 'w3c' ? [rect, locSize] : [locSize, rect];
  try {
    return await primary();
  } catch {
    return await fallback();
  }
}

async function getAttr(
  client: AxiosInstance,
  sessionId: string,
  elementId: string,
  attr: string
): Promise<string | null> {
  try {
    const res = await client.get(
      `/session/${sessionId}/element/${elementId}/attribute/${attr}`,
      { timeout: 10_000 }
    );
    return res.data.value != null ? String(res.data.value) : null;
  } catch {
    return null;
  }
}

export async function tapElement(handle: string, elementId: string): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  await client.post(
    `/session/${session.gridSessionId}/element/${elementId}/click`,
    {},
    { timeout: 15_000 }
  );
}

export async function typeIntoElement(
  handle: string,
  elementId: string,
  text: string
): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  // Send both formats: JWP (value: charArray) and W3C (text: string)
  // Appium accepts both across protocol versions
  await client.post(
    `/session/${session.gridSessionId}/element/${elementId}/value`,
    { value: text.split(''), text },
    { timeout: 15_000 }
  );
}

export async function clearElement(handle: string, elementId: string): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  await client.post(
    `/session/${session.gridSessionId}/element/${elementId}/clear`,
    {},
    { timeout: 15_000 }
  );
}

// ─── Gestures & app management ───────────────────────────────────────────────
// W3C agents (Appium 2/3) use POST /actions and `mobile:` execute commands —
// Appium 3 removed every legacy JWP route (touch/perform, /appium/device/*).
// JWP agents (Appium 1.x) only have the legacy routes — the `mobile:` gesture
// family arrived in the Appium 1.22 era. Each helper tries the session's
// native format first and falls back to the other on unknown-command errors,
// because a session's reported protocol and the routes its agent accepts can differ.

/**
 * After a failed session start, find the report that attempt created — same test name, started after the request was
 * sent — and delete it the way stop_inspection_session does. If deleting isn't allowed, name it so the caller can.
 * Returns a sentence to append to the error ('' when nothing was left or the lookup failed). Never throws.
 */
export async function cleanUpFailedSessionReport(testName: string, projectName: string | undefined, requestedAt: number): Promise<string> {
  try {
    const find = async () => {
      const batch = await listTests({ limit: 10, filter: [{ property: 'name', operator: '=', value: testName }] }, undefined, projectName);
      // 15 s of slack for clock skew. Only Error records (what a failed start leaves), and never a report that belongs to
      // a live session in this process — the default test name is shared, so a parallel session could match otherwise.
      return (batch.data ?? [])
        .filter((r) => r.status === 'Error' && new Date(r.start_time).getTime() >= requestedAt - 15_000 && !allReports.has(r.test_id))
        .map((r) => r.test_id);
    };
    let ids = await find();
    if (ids.length === 0) {
      await new Promise((r) => setTimeout(r, 2_000)); // the record can land a moment after the failure
      ids = await find();
    }
    if (ids.length === 0) return '';
    if ((await checkDeleteAllowed(projectName)) === null) {
      await deleteTests(ids, undefined, projectName);
      return ` The report this attempt created (${ids.join(', ')}) was deleted.`;
    }
    return ` This attempt left report ${ids.join(', ')} behind — delete it with delete_test_reports if you don't need it.`;
  } catch {
    return '';
  }
}

/**
 * Specific guidance for automotive projection failures, or null. These messages come back when
 * a session was started with digitalai:automotiveProjection on a device that can't project.
 */
export function automotiveSessionHint(detail: string): string | null {
  // DEADLINE_EXCEEDED: the projection start did not finish inside the platform's own 60 s deadline. A one-time iOS
  // consent dialog
  // ("Allow CarPlay with 'CarPlay Simulator' while phone is locked?") can block it; if accepting it does not help,
  // the device host needs the platform admin's attention.
  if (/DEADLINE_EXCEEDED|deadline exceeded/i.test(detail)) {
    return 'CarPlay / Android Auto projection did not start within the platform\'s 60 s ' +
      'deadline. Start a plain session on the same device and take_inspection_screenshot: if the phone shows "Allow CarPlay ' +
      'with \'CarPlay Simulator\' while phone is locked?", tap Allow (it is a one-time consent) and retry projection in a NEW ' +
      'session. If the deadline repeats after that, report the device\'s host name ' +
      'to your platform admin; retrying will fail the same way.';
  }
  if (/Apple Silicon Device Host/i.test(detail)) {
    return 'Automotive projection only works on devices attached to an Apple Silicon device host, and this device\'s host ' +
      'is not one. This is a property of the device, not your request: try another device or region, or ask your platform ' +
      'admin which devices support Android Auto / CarPlay projection. Retrying the same device will fail the same way.';
  }
  // Messages: "Timeout while waiting for the DHU process to connect", and a "no head unit server"
  // failure on a device without Android Auto set up.
  if (/\bDHU\b|head ?unit server/i.test(detail)) {
    return 'The Android Auto head unit (DHU) never connected — usually Android Auto isn\'t set up on this device or its ' +
      'head-unit server didn\'t start. This is a property of the device: try another device or region; retrying the same ' +
      'device usually fails the same way.';
  }
  if (/automotive dev mode|start Android Auto/i.test(detail)) {
    return 'The device could not switch on Android Auto developer mode. It needs Android 10 or later, and not every device ' +
      'or host supports projection. A retry with the same ' +
      'deviceQuery can land on the same phone: pin a different PHONE with device (find_available_device), or ask your ' +
      'platform admin which devices support it.';
  }
  return null;
}

// Extract a readable error from an Axios/WebDriver failure — the agent's actual
// message (e.g. "No alert is present on the screen") lives in the response body,
// which axios's default "Request failed with status code N" hides entirely.
function describeWdError(e: unknown): string {
  const err = e as { response?: { status?: number; data?: unknown }; message?: string };
  const status = err.response?.status;
  if (!status) return err.message ?? String(e);
  const data = err.response?.data as { value?: { message?: string; error?: string } } | undefined;
  const detail = data?.value?.message ?? data?.value?.error;
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}

function isUnknownCommand(e: unknown): boolean {
  const err = e as { response?: { status?: number; data?: unknown } };
  const status = err.response?.status;
  if (status === 404 || status === 405 || status === 501) return true;
  const text = JSON.stringify(err.response?.data ?? '').toLowerCase();
  return (
    text.includes('unknown command') ||
    text.includes('unknown mobile command') ||
    text.includes('not implemented') ||
    text.includes('could not find a route')
  );
}

/**
 * Run a gesture through the session's native mechanism, falling back to the other protocol on an unknown-command
 * error. W3C sessions (Appium 2/3) use POST /actions; JWP sessions (the Grid) use POST /touch/perform.
 *
 * Appium 3 removed /touch/perform. When a W3C gesture fails and the
 * fallback 404s too, reporting only the FALLBACK's error ("touch/perform not found") would hide why
 * /actions failed, so both errors are reported, the primary first. The primary error's HTTP response stays attached
 * so sessionAwareError can still recognise a dead session (404 on every route).
 */
async function gestureWithFallback(
  session: InspectionSession,
  w3c: () => Promise<unknown>,
  jwp: () => Promise<unknown>
): Promise<'w3c-actions' | 'jwp-touch'> {
  const order: Array<['w3c-actions' | 'jwp-touch', () => Promise<unknown>]> =
    session.sessionFormat === 'w3c' ? [['w3c-actions', w3c], ['jwp-touch', jwp]] : [['jwp-touch', jwp], ['w3c-actions', w3c]];
  try {
    await order[0][1]();
    return order[0][0];
  } catch (e) {
    if (!isUnknownCommand(e)) throw e;
    try {
      await order[1][1]();
      return order[1][0];
    } catch (e2) {
      const note = order[1][0] === 'jwp-touch' ? ' (the legacy /touch/perform route does not exist on Appium 3)' : '';
      const combined = new Error(
        `${order[0][0] === 'w3c-actions' ? 'W3C /actions' : 'JWP /touch/perform'} failed: ${describeWdError(e)}; ` +
        `fallback ${order[1][0] === 'w3c-actions' ? 'W3C /actions' : 'JWP /touch/perform'} failed: ${describeWdError(e2)}${note}`
      ) as Error & { response?: unknown };
      combined.response = (e as { response?: unknown }).response;
      throw combined;
    }
  }
}

export async function getWindowSize(
  handle: string
): Promise<{ width: number; height: number }> {
  const session = requireSession(handle);
  const client = makeClient();
  // W3C route first, JWP route as fallback
  try {
    const res = await client.get(`/session/${session.gridSessionId}/window/rect`, {
      timeout: 15_000,
    });
    const v = res.data.value;
    if (v?.width != null) return { width: Number(v.width), height: Number(v.height) };
  } catch (e) {
    if (!isUnknownCommand(e)) throw e;
  }
  const res = await client.get(
    `/session/${session.gridSessionId}/window/current/size`,
    { timeout: 15_000 }
  );
  return { width: Number(res.data.value.width), height: Number(res.data.value.height) };
}

export async function swipeScreen(
  handle: string,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  durationMs = 300
): Promise<'w3c-actions' | 'jwp-touch'> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;

  // W3C Actions — the initial 200ms pause after pointerDown makes the gesture
  // register as a drag/scroll rather than a fling.
  const w3c = () =>
    client.post(
      `/session/${sid}/actions`,
      {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: startX, y: startY },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 200 },
              { type: 'pointerMove', duration: durationMs, x: endX, y: endY },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      },
      { timeout: 30_000 }
    );

  // JWP TouchAction — moveTo coordinates are absolute since Appium 1.8.0.
  const jwp = () =>
    client.post(
      `/session/${sid}/touch/perform`,
      {
        actions: [
          { action: 'press', options: { x: startX, y: startY } },
          { action: 'wait', options: { ms: durationMs } },
          { action: 'moveTo', options: { x: endX, y: endY } },
          { action: 'release', options: {} },
        ],
      },
      { timeout: 30_000 }
    );

  return gestureWithFallback(session, w3c, jwp);
}

export async function launchApp(
  handle: string,
  packageName: string,
  activity?: string,
  launchArguments?: string[]
): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;

  // iOS launch arguments (e.g. -AppleLanguages (de), feature flags) — XCUITest `mobile: launchApp {arguments}`. A RUNNING
  // app ignores them, so the app is terminated first.
  // Appium Server only — the Grid has no equivalent.
  if (launchArguments && launchArguments.length > 0) {
    if (session.platform !== 'ios') throw new Error('launchArguments is iOS only. On Android, pass extras through the activity intent or a deep link.');
    if (session.sessionFormat !== 'w3c') throw new Error('launchArguments needs an Appium Server session; Appium Grid has no launch-arguments command.');
    try {
      await client.post(`/session/${sid}/execute/sync`, { script: 'mobile: terminateApp', args: [{ bundleId: packageName }] }, { timeout: 30_000 });
    } catch { /* not running — fine */ }
    try {
      await client.post(
        `/session/${sid}/execute/sync`,
        { script: 'mobile: launchApp', args: [{ bundleId: packageName, arguments: launchArguments }] },
        { timeout: 30_000 }
      );
    } catch (e) {
      // Same shape as the other launch paths: the driver's own message, not a bare "status code 500".
      throw new Error(`Could not launch ${packageName} with arguments: mobile: launchApp → ${describeWdError(e)}`);
    }
    return `Relaunched ${packageName} with arguments ${JSON.stringify(launchArguments)} via mobile: launchApp (terminated first — a running app ignores launch arguments)`;
  }

  // For app launch the Digital.ai Grid (proprietary JWP proxy) accepts only
  // seetest:client.* execute commands — the legacy start_activity / activate_app
  // routes return 500/404 (other /appium/device/* routes such as press_keycode do
  // work there) and `mobile:` commands fail with "missing 'client.' prefix".
  // seetest:client.launch(activityURL, instrument, stopIfRunning)
  // with exactly 3 args is the working mechanism on the Grid. Standalone Appium
  // agents need `mobile:` commands (Appium 2/3) or the legacy routes (Appium 1.x),
  // so each mechanism is tried in order and all failures are reported together.
  type Mechanism = [string, () => Promise<unknown>];
  const errors: string[] = [];

  const tryAll = async (mechanisms: Mechanism[]): Promise<string> => {
    for (const [desc, fn] of mechanisms) {
      try {
        await fn();
        return desc;
      } catch (e) {
        const err = e as { response?: { data?: unknown }; message?: string };
        const detail = err.response?.data
          ? JSON.stringify(err.response.data).slice(0, 200)
          : err.message ?? String(e);
        errors.push(`${desc}: ${detail}`);
      }
    }
    // On Appium Grid an app that is not installed on the allocated device fails with a generic "javascript error …
    // status='false'"
    // so name the most likely cause instead of leaving the caller with the raw message.
    throw new Error(
      `All launch mechanisms failed:\n  ${errors.join('\n  ')}\n` +
      'Most common cause: the app is not installed on THIS device. Install it first (install_application on this device ' +
      'before the session, or start the session with app="cloud:<package>/<activity>"), and pass the exact activity from ' +
      'get_application_info.mainActivity.'
    );
  };

  if (session.platform === 'ios') {
    // iOS launches by bundle ID — there is no activity concept.
    const seetest: Mechanism = ['seetest:client.launch', () =>
      client.post(
        `/session/${sid}/execute`,
        { script: 'seetest:client.launch', args: [packageName, false, true] },
        { timeout: 30_000 }
      )];
    const w3cLaunch: Mechanism = ['mobile: launchApp', () =>
      client.post(
        `/session/${sid}/execute/sync`,
        { script: 'mobile: launchApp', args: [{ bundleId: packageName }] },
        { timeout: 30_000 }
      )];
    const w3cActivate: Mechanism = ['mobile: activateApp', () =>
      client.post(
        `/session/${sid}/execute/sync`,
        { script: 'mobile: activateApp', args: [{ bundleId: packageName }] },
        { timeout: 30_000 }
      )];

    const order = session.sessionFormat === 'w3c'
      ? [w3cLaunch, w3cActivate, seetest]
      : [seetest, w3cLaunch, w3cActivate];
    const used = await tryAll(order);
    return `Launched ${packageName} via ${used}`;
  }

  if (activity) {
    // Normalise: ".LoginActivity" and "com.full.path.LoginActivity" both valid.
    const fullActivity = activity.startsWith('.') || activity.includes('.')
      ? activity
      : `.${activity}`;
    const activityUrl = `${packageName}/${fullActivity}`;

    const seetest: Mechanism = ['seetest:client.launch', () =>
      client.post(
        `/session/${sid}/execute`,
        { script: 'seetest:client.launch', args: [activityUrl, false, true] },
        { timeout: 30_000 }
      )];
    const w3c: Mechanism = ['mobile: startActivity', () =>
      client.post(
        `/session/${sid}/execute/sync`,
        // stop: true — without it an already-running app only gets the intent "delivered to currently running top-most
        // instance" (no restart); with it the launch is COLD, matching the Grid's
        // seetest:client.launch(..., stopIfRunning = true) used below.
        { script: 'mobile: startActivity', args: [{ intent: activityUrl, wait: true, stop: true }] },
        { timeout: 30_000 }
      )];
    const legacy: Mechanism = ['legacy start_activity', () =>
      client.post(
        `/session/${sid}/appium/device/start_activity`,
        { appPackage: packageName, appActivity: fullActivity },
        { timeout: 30_000 }
      )];

    const order = session.sessionFormat === 'w3c' ? [w3c, seetest, legacy] : [seetest, w3c, legacy];
    const used = await tryAll(order);
    return `Launched ${activityUrl} via ${used}`;
  }

  // No activity — bring an installed app to the foreground. NOTE: the Digital.ai
  // Grid has no activate-by-package command — pass the activity for Grid sessions.
  const w3cActivate: Mechanism = ['mobile: activateApp', () =>
    client.post(
      `/session/${sid}/execute/sync`,
      { script: 'mobile: activateApp', args: [{ appId: packageName }] },
      { timeout: 30_000 }
    )];
  const legacyActivate: Mechanism = ['legacy activate_app', () =>
    client.post(
      `/session/${sid}/appium/device/activate_app`,
      { appId: packageName },
      { timeout: 30_000 }
    )];

  const order = session.sessionFormat === 'w3c'
    ? [w3cActivate, legacyActivate]
    : [legacyActivate, w3cActivate];
  const used = await tryAll(order);
  return `Activated ${packageName} via ${used} (foregrounded)`;
}

export async function pressBack(handle: string): Promise<string> {
  const session = requireSession(handle);
  if (session.platform === 'ios') {
    // iOS has no Back button. Primary: tap the navigation bar's back button —
    // present on every pushed screen (single cheap lookup, no enrichment).
    // Fallback: the left-edge swipe, which only helps in gesture-driven apps
    // (synthetic touches often don't trigger the system edge recognizer —
    // on the Grid).
    try {
      // A button that says back / close / cancel first; the first nav-bar button only when it is not a logout, sign-out or
      // delete (the first nav-bar button of a screen can be Logout).
      const said = "contains(@name,'Back') or contains(@label,'Back') or @name='Close' or @label='Close' or @name='Cancel' or @label='Cancel'";
      const harmful = ['ogout', 'og out', 'og Out', 'ign out', 'ign Out', 'elete', 'emove'].map((w) => `contains(@name,'${w}') or contains(@label,'${w}')`).join(' or ');
      const backButton =
        (await findFirstElementId(handle, 'xpath', `//XCUIElementTypeNavigationBar/XCUIElementTypeButton[${said}]`)) ??
        (await findFirstElementId(handle, 'xpath', `//XCUIElementTypeNavigationBar/XCUIElementTypeButton[1][not(${harmful})]`));
      if (backButton) {
        await tapElement(handle, backButton);
        return 'Tapped the navigation bar back button';
      }
    } catch {
      // Fall through to the edge swipe
    }
    const { width, height } = await getWindowSize(handle);
    const midY = Math.round(height / 2);
    await swipeScreen(handle, 2, midY, Math.round(width * 0.6), midY, 300);
    return 'No navigation bar back button found — attempted the left-edge back swipe (may not navigate in all apps; if the screen is unchanged, look for an on-screen close/back element)';
  }
  const client = makeClient();
  // POST /back is a standard WebDriver route — works on JWP and W3C alike.
  await client.post(`/session/${session.gridSessionId}/back`, {}, { timeout: 15_000 });
  return 'Back pressed';
}

// Execute a script via the protocol-appropriate endpoint.
// JWP agents route /execute; W3C agents (Appium 2/3) only route /execute/sync.
function execScript(
  client: AxiosInstance,
  session: InspectionSession,
  script: string,
  args: unknown[] = [{}],
  timeoutMs = 30_000
): Promise<{ data: { value: unknown } }> {
  const path = session.sessionFormat === 'w3c' ? 'execute/sync' : 'execute';
  // Appium Grid: a seetest:client command with NO arguments must be written inline — "seetest:client.cmd()" — because
  // the Grid parses arguments out of the script string ("invalid parameters delimiter" for the bare form).
  // Commands such as report("x", true), startStepsGroup("g"), stopStepsGroup(), setLocation("37.33","-122.03"),
  // clearLocation(), addTestProperty("k","v"), hybridClearCache() and getNetworkConnection("wifi") all run inline on the
  // Grid, so every 0-arg command is reachable there.
  const inline = session.sessionFormat === 'jwp' && script.startsWith('seetest:client.') && args.length === 0 && !script.endsWith(')');
  return client.post(
    `/session/${session.gridSessionId}/${path}`,
    inline ? { script: `${script}()`, args: [] } : { script, args },
    { timeout: timeoutMs }
  );
}

// ─── Android Auto / CarPlay projection ────────────────────────────────────────
// digitalai:automotive.* execute commands (platform 26.4+) on Appium Server Android phones:
// start("800x480") takes about 20 s and brings up the Android Auto head unit (DHU); getScreenshot
// returns a base64 PNG of the projected display; tap(x, y) is in projection coordinates; stop ends it and the phone
// stays drivable; start works again after stop (any supported resolution). getDump is iOS-only ("not implemented for
// Android devices"); getScreenshot("cluster") is the CarPlay instrument cluster (on Android it returns the main display).
// When the session was created with digitalai:automotiveProjection, the platform refuses start AND stop. The capability
// is the more reliable route: some devices fail a mid-session start yet project fine with it.
// Android Automotive OS emulators (e.g. @emulator='true' and @model='automotive_1024p_landscape') are NOT projection
// targets — the head unit IS the device, driven with the normal inspection tools; these commands fail there.

export type AutomotiveAction = 'start' | 'stop' | 'screenshot' | 'tap' | 'dump';

// ─── Audio (play into / record from the device's audio line) ───────────────────
// seetest:client.startAudioPlay / stopAudioPlay / startAudioRecording / stopAudioRecording, on
// an Appium Server Android phone whose audio line is configured (device.bluetooth.state = PAIRED):
//  - play takes "cloud:<repository uniqueName>" of an uploaded audio file; it feeds the device's audio INPUT
//  - recording captures the device's audio OUTPUT into a NEW repository file "cloud:<name>"; when the device plays
//    nothing the file is a 44-byte header-only WAV
//  - a device without an audio line fails every command: "Audio line is not configured for device: <udid>"
//  - digitalai:instrumentApp was not needed for the commands to run
//  - waitForAudioPlayEnd returns immediately, so "play for N seconds" sleeps here instead
// Both stop commands take no arguments. The Grid runs 0-arg commands in the inline form (execScript), but audio on a
// Grid session is not supported by this tool, so it refuses there.

export type AudioAction = 'play' | 'stop_play' | 'record_start' | 'record_stop';
export const WAV_HEADER_ONLY_BYTES = 44;

const cloudRef = (name: string) => (name.startsWith('cloud:') ? name : `cloud:${name}`);
const bareName = (name: string) => name.replace(/^cloud:/, '');

export async function audioControl(
  handle: string,
  action: AudioAction,
  opts: { file?: string; durationSeconds?: number; recordingName?: string } = {},
  deps: {
    /** Looked up in the session's project — "cloud:<name>" resolves within that project. */
    findRepositoryFile: (uniqueName: string, projectName?: string) => Promise<{ id: number; uniqueName: string; size: number } | undefined>;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<{ message: string; recording?: { id: number | null; name: string; size: number | null; headerOnly: boolean } }> {
  const session = requireSession(handle);
  if (session.platform === 'web') throw new Error('audio_control needs a mobile inspection session, not a browser session.');
  if (session.sessionFormat === 'jwp') {
    throw new Error('audio_control runs on Appium Server sessions only; use an Appium Server project.');
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const client = makeClient();
  const run = (script: string, args: unknown[] = []) => execScript(client, session, script, args, 60_000);
  try {
    switch (action) {
      case 'play': {
        if (!opts.file) throw new Error('play needs file: the repository uniqueName of an audio file (see list_repository_files).');
        const found = await deps.findRepositoryFile(bareName(opts.file), session.projectName);
        if (!found) throw new Error(`No repository file named "${bareName(opts.file)}" — upload it with upload_repository_file, or pick one from list_repository_files.`);
        await run('seetest:client.startAudioPlay', [cloudRef(found.uniqueName)]);
        if (!opts.durationSeconds) {
          return { message: `Playing "${found.uniqueName}" into the device's audio input. Call stop_play when done (playback continues until stopped).` };
        }
        await sleep(opts.durationSeconds * 1000);
        await run('seetest:client.stopAudioPlay');
        return { message: `Played "${found.uniqueName}" for ${opts.durationSeconds} s, then stopped.` };
      }
      case 'stop_play':
        await run('seetest:client.stopAudioPlay');
        return { message: 'Playback stopped.' };
      case 'record_start': {
        if (session.audioRecording) throw new Error(`A recording ("${session.audioRecording}") is already running — record_stop it first.`);
        const name = bareName(opts.recordingName ?? `mcp-recording-${session.handle}-${Date.now()}.wav`);
        await run('seetest:client.startAudioRecording', [cloudRef(name)]);
        session.audioRecording = name;
        return { message: `Recording the device's audio output to repository file "${name}". Call record_stop to finish.` };
      }
      case 'record_stop': {
        const name = session.audioRecording;
        await run('seetest:client.stopAudioRecording');
        session.audioRecording = undefined;
        if (!name) return { message: 'Recording stopped (it was not started through audio_control, so the file name is unknown — check list_repository_files).' };
        let file: { id: number; uniqueName: string; size: number } | undefined;
        // The file can take a moment to be indexed — up to 5 lookups, sleeping only BETWEEN them.
        for (let i = 0; i < 5; i++) {
          if (i > 0) await sleep(2000);
          file = await deps.findRepositoryFile(name, session.projectName);
          if (file) break;
        }
        const headerOnly = !!file && file.size <= WAV_HEADER_ONLY_BYTES;
        const where = file ? `saved as repository file "${name}" (id ${file.id}, ${file.size} bytes) — download_repository_file to fetch it` : `not found in the repository yet under "${name}" — check list_repository_files shortly`;
        return {
          message: `Recording stopped, ${where}.` + (headerOnly ? ' ⚠️ The recording is EMPTY (header only): the device played no sound while recording. Recording captures the device\'s audio OUTPUT — start the media/call that produces sound before record_start.' : ''),
          recording: { id: file?.id ?? null, name, size: file?.size ?? null, headerOnly },
        };
      }
    }
  } catch (e) {
    throw new Error(`audio ${action} failed: ${describeWdError(e)}${/Audio line is not configured/i.test(describeWdError(e)) ? ' — this device has no audio line. Pick one with find_available_device(requireAudioLine: true).' : ''}`);
  }
}

export async function automotiveControl(
  handle: string,
  action: AutomotiveAction,
  opts: { resolution?: AutomotiveResolution; clusterContent?: InstrumentClusterContent; x?: number; y?: number; display?: 'main' | 'cluster' } = {}
): Promise<{ message: string; image?: { data: string; mimeType: string }; dump?: string }> {
  const session = requireSession(handle);
  if (session.platform === 'web') throw new Error('automotive_control needs a mobile inspection session (Android Auto / CarPlay), not a browser session.');
  const client = makeClient();
  const run = (script: string, args: unknown[], timeoutMs?: number) => execScript(client, session, script, args, timeoutMs);
  try {
    switch (action) {
      case 'start': {
        if (session.automotiveMode === 'capability') {
          return { message: 'Projection is already running — this session was started with automotiveProjection, and the platform refuses start/stop for such sessions.' };
        }
        if (session.automotiveRunning) return { message: 'Projection is already running for this session — call stop first to change resolution.' };
        const resolution = opts.resolution ?? '800x480';
        const args: unknown[] = [resolution];
        if (opts.clusterContent) {
          if (session.platform !== 'ios') throw new Error('clusterContent (instrument cluster) is CarPlay / iOS only.');
          args.push(opts.clusterContent);
        }
        await run('digitalai:automotive.start', args, 180_000);
        session.automotiveMode = 'command';
        session.automotiveRunning = true;
        return { message: `Projection started at ${resolution}${opts.clusterContent ? ` with cluster content "${opts.clusterContent}"` : ''}. Use action "screenshot" to see the head unit.` };
      }
      case 'stop': {
        if (session.automotiveMode === 'capability') {
          return { message: 'This session was started with automotiveProjection — projection stays on until the session ends (the platform refuses stop).' };
        }
        await run('digitalai:automotive.stop', [], 120_000);
        session.automotiveRunning = false;
        return { message: 'Projection stopped. The phone remains controllable with the normal inspection tools.' };
      }
      case 'screenshot': {
        const args = opts.display === 'cluster' ? ['cluster'] : [];
        const res = await run('digitalai:automotive.getScreenshot', args, 60_000);
        const data = String(res.data.value ?? '');
        if (!data) throw new Error('the platform returned an empty projection screenshot');
        const mimeType = data.startsWith('/9j/') ? 'image/jpeg' : 'image/png';
        const note = opts.display === 'cluster' && session.platform !== 'ios' ? ' (the instrument cluster is CarPlay-only — Android returns the main display)' : '';
        return { message: `Projection screenshot captured${note}.`, image: { data, mimeType } };
      }
      case 'tap': {
        if (opts.x == null || opts.y == null) throw new Error('tap needs x and y in projection-display coordinates (e.g. 0–800 × 0–480 at 800x480).');
        await run('digitalai:automotive.tap', [opts.x, opts.y], 30_000);
        return { message: `Tapped the projected display at (${opts.x}, ${opts.y}).` };
      }
      case 'dump': {
        if (session.platform !== 'ios') throw new Error('dump is CarPlay / iOS only — the platform does not implement it for Android. Use action "screenshot" instead.');
        const res = await run('digitalai:automotive.getDump', [], 60_000);
        return { message: 'Projection element dump captured.', dump: String(res.data.value ?? '') };
      }
    }
  } catch (e) {
    throw new Error(`automotive_control ${action} failed: ${automotiveError(e, handle)}`);
  }
}

// The platform answers automotive commands it can't run with 404/500 + a specific message — NOT a dead session. Only
// fall back to the dead-session diagnosis (sessionAwareError) when the message is not one of these.
function automotiveError(e: unknown, handle: string): string {
  const detail = describeWdError(e);
  // DEADLINE_EXCEEDED: the projection start did not finish inside the platform's own 60 s deadline.
  if (/DEADLINE_EXCEEDED|deadline exceeded/i.test(detail)) {
    return (
      `${detail}: projection did not answer within the platform's 60 s deadline. ` +
      'Call take_inspection_screenshot: if the phone shows "Allow CarPlay with \'CarPlay Simulator\' while phone is locked?", ' +
      'tap Allow (one-time consent) — then stop this session and start a NEW one before retrying, because the platform ' +
      'counts this start as executed. If it repeats, report the device\'s host to ' +
      'your platform admin.'
    );
  }
  // The platform marks start as executed even when it failed, so a session gets ONE start attempt.
  if (/start command was already executed/i.test(detail)) {
    return (
      `${detail} — the platform allows one projection start per session, even after a failed attempt. ` +
      'stop_inspection_session, then start_inspection_session again (or start it with automotiveProjection) and retry.'
    );
  }
  if (/start\("?LOW"?\)|Failed to execute start/i.test(detail)) {
    return (
      `${detail} — the mid-session start command is not supported on this device. Start a new session with ` +
      `automotiveProjection instead (some devices refuse this command but project fine with the ` +
      `capability). An Android Automotive OS emulator is not a projection target at all — drive it ` +
      `with the normal inspection tools.`
    );
  }
  if (/hybridRunJavascript/i.test(detail)) {
    // Appium Grid does not run digitalai:automotive.* commands, so every automotive command fails there
    // with or without the automotiveProjection capability.
    return (
      'Appium Grid does not support Android Auto / CarPlay projection commands. ' +
      'Use a project on Appium Server, where projection is supported.'
    );
  }
  if (/automotive|projection|DHU|cluster|GetDump/i.test(detail)) return detail;
  return sessionAwareError(e, handle);
}

// Start or end a Digital.ai performance transaction inside a live inspection
// session. The platform records CPU/memory/battery/network + Speed Index for
// the window between start and end; the agent runs the UI steps to measure in
// between using the normal tap/type/launch tools.
//
// These are seetest:client.* commands — the Digital.ai cloud proxy interprets
// them, not Appium, so they route through execScript on both Grid (/execute)
// and Appium Server / OSS (/execute/sync). The Grid execute parser cannot
// express a zero-argument seetest command in the bare form (the inline "cmd()" form does run there, see execScript), and
// the platform treats an empty profile as "3G-average" — so start REQUIRES an explicit network profile.
export async function performanceTransaction(
  handle: string,
  action: 'start' | 'end',
  opts: { networkProfile?: string; transactionName?: string; forApplication?: string }
): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  try {
    if (action === 'start') {
      if (!opts.networkProfile) {
        throw new Error(
          'networkProfile is required to start a performance transaction. Use "Monitor" to observe WITHOUT ' +
          'throttling (the usual choice when you just want to measure current performance). Throttling profiles ' +
          '("3G-average", "wifi", etc.) apply network conditions and must exist on your NV server — obtain valid ' +
          'names from your platform admin; only "Monitor" is broadly guaranteed. The NV server for the device\'s ' +
          'region must be ONLINE and tunnel-connected (verify with list_nv_servers) or the transaction records nothing.'
        );
      }
      // Per-application variant: CPU/memory/battery are sampled for ONE app
      // (the one named) instead of the whole device; the start call takes much longer (vs the
      // device-wide form) — the platform attaches to the process first. Platform docs: a transaction is capped at
      // 5 minutes, cancelled when the session quits, "NONE" means no NV profile, and no HAR is recorded while NV
      // tunneling is on.
      if (opts.forApplication) {
        await execScript(client, session, 'seetest:client.startPerformanceTransactionForApplication', [opts.forApplication, opts.networkProfile], 60_000);
      } else {
        await execScript(client, session, 'seetest:client.startPerformanceTransaction', [opts.networkProfile]);
      }
      const isMonitor = opts.networkProfile.toLowerCase() === 'monitor';
      const throttleNote = isMonitor
        ? `"Monitor" is pass-through — no throttling is applied, so there is no ANR risk from network shaping. `
        : `⚠️ NV throttling is now ACTIVE — if the app makes background network calls during this window it may ANR/crash; keep the measured window tight. `;
      return (
        `Started ${opts.forApplication ? `per-application performance transaction for ${opts.forApplication}` : 'performance transaction'} with NV profile "${opts.networkProfile}". ` +
        throttleNote +
        `Perform ONLY the UI steps you want measured, then call action:"end" (within 5 minutes — the platform cancels longer transactions, and quitting the session cancels it too).`
      );
    }
    if (!opts.transactionName) {
      throw new Error('transactionName is required to end a performance transaction.');
    }
    const res = await execScript(client, session, 'seetest:client.endPerformanceTransaction', [opts.transactionName]);
    const value = (res?.data as { value?: unknown })?.value;
    const perfJson = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    return (
      `Ended performance transaction "${opts.transactionName}". The platform is writing the record — it appears in ` +
      `the reporter within ~1 minute (not instantly). Retrieve it with list_transactions(transactionName:"${opts.transactionName}", ` +
      `deviceName, startDate=today) then get_transaction(id) for the Speed Index and telemetry. ` +
      `Raw perf payload (truncated): ${perfJson.slice(0, 400)}`
    );
  } catch (e) {
    throw new Error(sessionAwareError(e, handle));
  }
}

async function resolvePoint(
  client: AxiosInstance,
  session: InspectionSession,
  opts: { elementId?: string; x?: number; y?: number }
): Promise<{ x: number; y: number }> {
  if (opts.elementId) {
    const { x, y, width, height } = await elementRect(client, session, opts.elementId);
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  }
  if (opts.x != null && opts.y != null) return { x: opts.x, y: opts.y };
  throw new Error('Provide either elementId or both x and y.');
}

export async function longPress(
  handle: string,
  opts: { elementId?: string; x?: number; y?: number },
  durationMs = 1500
): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  const { x, y } = await resolvePoint(client, session, opts);
  const sid = session.gridSessionId;

  const jwp = () =>
    client.post(
      `/session/${sid}/touch/perform`,
      {
        actions: [
          { action: 'longPress', options: { x, y } },
          { action: 'wait', options: { ms: durationMs } },
          { action: 'release', options: {} },
        ],
      },
      { timeout: 30_000 }
    );
  const w3c = () =>
    client.post(
      `/session/${sid}/actions`,
      {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x, y },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: durationMs },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      },
      { timeout: 30_000 }
    );

  await gestureWithFallback(session, w3c, jwp);
}

export async function doubleTap(
  handle: string,
  opts: { elementId?: string; x?: number; y?: number }
): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  const { x, y } = await resolvePoint(client, session, opts);
  const sid = session.gridSessionId;

  // JWP TouchAction tap supports a count option.
  const jwp = () =>
    client.post(
      `/session/${sid}/touch/perform`,
      { actions: [{ action: 'tap', options: { x, y, count: 2 } }] },
      { timeout: 30_000 }
    );
  const w3c = () =>
    client.post(
      `/session/${sid}/actions`,
      {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x, y },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
              { type: 'pause', duration: 100 },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      },
      { timeout: 30_000 }
    );

  await gestureWithFallback(session, w3c, jwp);
}

/** Single tap at a screen point — W3C pointer actions, JWP touch/perform on the Grid (same fallback as doubleTap). */
export async function tapAt(handle: string, x: number, y: number): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;
  const jwp = () => client.post(`/session/${sid}/touch/perform`, { actions: [{ action: 'tap', options: { x, y } }] }, { timeout: 30_000 });
  const w3c = () =>
    client.post(
      `/session/${sid}/actions`,
      {
        actions: [{
          type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x, y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 80 },
            { type: 'pointerUp', button: 0 },
          ],
        }],
      },
      { timeout: 30_000 }
    );
  await gestureWithFallback(session, w3c, jwp);
}

/**
 * Android app runtime permissions (Appium Server, UiAutomator2):
 * mobile: getPermissions {type, appPackage} lists requested / granted / denied; mobile: changePermissions grants or
 * revokes. Only permissions the app declares can change (granting an undeclared CAMERA was a silent no-op), and
 * REVOKING kills the app process — Android does that to any app whose permission is revoked.
 */
/**
 * Why a session cannot list or change permissions, or null when it can. One message used to cover both cases, so an
 * Android session on the Appium Grid was told what to do on iOS.
 */
export function permissionsRefusal(session: Pick<InspectionSession, 'platform' | 'sessionFormat'>): string | null {
  if (session.platform === 'android') {
    return session.sessionFormat === 'w3c' ? null
      : 'This session is on an Appium Grid project; permissions need an Appium Server project. A permission dialog on screen is a normal element: find and tap it.';
  }
  if (session.platform === 'ios') {
    // The Appium Grid has no alert routes: there the dialog's buttons are tapped like any element.
    return session.sessionFormat === 'w3c'
      ? 'On iOS the system permission dialog is an alert: use device_control accept_alert / dismiss_alert.'
      : 'On iOS the system permission dialog is on screen: find its button and tap it.';
  }
  return 'Permissions need an Android app session on an Appium Server project.';
}

export async function appPermissions(
  handle: string,
  action: 'list' | 'grant' | 'revoke',
  appPackage: string,
  permissions: string[] = []
): Promise<{ requested: string[]; granted: string[]; denied: string[] }> {
  const session = requireSession(handle);
  const refused = permissionsRefusal(session);
  if (refused) throw new Error(refused);
  const client = makeClient();
  if (action !== 'list') {
    await execScript(client, session, 'mobile: changePermissions', [{ permissions, appPackage, action }], 30_000);
  }
  const get = async (type: string) => {
    const r = await execScript(client, session, 'mobile: getPermissions', [{ type, appPackage }], 30_000);
    return Array.isArray(r.data.value) ? (r.data.value as string[]) : [];
  };
  return { requested: await get('requested'), granted: await get('granted'), denied: await get('denied') };
}

export async function dragAndDrop(
  handle: string,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  holdMs = 600,
  moveMs = 1200
): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;

  const jwp = () =>
    client.post(
      `/session/${sid}/touch/perform`,
      {
        actions: [
          { action: 'longPress', options: { x: startX, y: startY } },
          { action: 'wait', options: { ms: holdMs } },
          { action: 'moveTo', options: { x: endX, y: endY } },
          { action: 'wait', options: { ms: 150 } },
          { action: 'release', options: {} },
        ],
      },
      { timeout: 30_000 }
    );
  const w3c = () =>
    client.post(
      `/session/${sid}/actions`,
      {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: startX, y: startY },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: holdMs },
              { type: 'pointerMove', duration: moveMs, x: endX, y: endY },
              { type: 'pause', duration: 150 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      },
      { timeout: 30_000 }
    );

  await gestureWithFallback(session, w3c, jwp);
}

export async function pinchZoom(
  handle: string,
  direction: 'in' | 'out',
  centerX?: number,
  centerY?: number,
  distance = 300,
  durationMs = 400
): Promise<void> {
  const session = requireSession(handle);
  // the Grid's JWP proxy 501s multi-touch (touch/multi/perform)
  // and does not route /actions — pinch is Appium Server (W3C) only.
  if (session.sessionFormat === 'jwp') {
    throw new Error(
      'Pinch/zoom is not supported on Appium Grid sessions (the Grid rejects multi-touch). ' +
      'It works on Appium Server (OSS) project sessions.'
    );
  }
  const client = makeClient();
  const sid = session.gridSessionId;

  let cx = centerX;
  let cy = centerY;
  if (cx == null || cy == null) {
    const { width, height } = await getWindowSize(handle);
    cx = Math.round(width / 2);
    cy = Math.round(height / 2);
  }

  // 'in' = zoom in = fingers diverge from center; 'out' = zoom out = fingers converge.
  const near = 60;
  const [f1Start, f1End, f2Start, f2End] =
    direction === 'in'
      ? [cx - near, cx - near - distance, cx + near, cx + near + distance]
      : [cx - near - distance, cx - near, cx + near + distance, cx + near];

  const finger = (id: string, startX: number, endX: number) => ({
    type: 'pointer',
    id,
    parameters: { pointerType: 'touch' },
    actions: [
      { type: 'pointerMove', duration: 0, x: startX, y: cy },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: 100 },
      { type: 'pointerMove', duration: durationMs, x: endX, y: cy },
      { type: 'pointerUp', button: 0 },
    ],
  });

  await client.post(
    `/session/${sid}/actions`,
    { actions: [finger('finger1', f1Start, f1End), finger('finger2', f2Start, f2End)] },
    { timeout: 30_000 }
  );
}

export interface ScrollToElementResult {
  found: boolean;
  element: WdElement | null;
  swipesUsed: number;
  reachedEnd: boolean;
}

export async function scrollToElement(
  handle: string,
  using: string,
  value: string,
  direction: 'up' | 'down' = 'up',
  maxSwipes = 8
): Promise<ScrollToElementResult> {
  const session = requireSession(handle);
  const { width, height } = await getWindowSize(handle);
  const midX = Math.round(width / 2);
  // 'up' finger movement scrolls content forward/down — the common case for lists.
  const [startY, endY] =
    direction === 'up'
      ? [Math.round(height * 0.7), Math.round(height * 0.3)]
      : [Math.round(height * 0.3), Math.round(height * 0.7)];

  let swipesUsed = 0;
  const client = makeClient();

  // iOS Appium Server: XCUITest scrolls the application element to a name / predicate in ONE call (no page-source
  // polling). `mobile: scroll` only targets the app under test ("application ... is not running" when another app is
  // in front), so a failure here just falls through to the swipe loop below.
  if (session.sessionFormat === 'w3c' && session.platform === 'ios' && !isWebviewContext(session) &&
      (using === 'accessibility id' || using === '-ios predicate string')) {
    const args = using === 'accessibility id' ? { name: value, direction: direction === 'up' ? 'down' : 'up' } : { predicateString: value, direction: direction === 'up' ? 'down' : 'up' };
    try {
      await execScript(client, session, 'mobile: scroll', [args], 20_000);
      const found = await findElements(handle, using, value, { maxEnriched: 1 });
      if (found.length > 0) return { found: true, element: found[0], swipesUsed: 1, reachedEnd: false };
    } catch {
      // fall through to the generic loop
    }
  }

  // Android Appium Server: `mobile: scrollGesture` answers canScrollMore, a real end-of-list signal that replaces the
  // page-source diff (one full XML dump per swipe). `mobile: scroll` (UiScrollable) was tried first and dropped: it
  // fails with "Cannot scroll to UiSelector[...]" on the first scrollable it picks (Settings on Samsung/LG, the
  // ExperiBank country dialog).
  if (session.sessionFormat === 'w3c' && session.platform === 'android' && !isWebviewContext(session)) {
    const area = { left: Math.round(width * 0.1), top: Math.round(height * 0.15), width: Math.round(width * 0.8), height: Math.round(height * 0.7) };
    for (let i = 0; i <= maxSwipes; i++) {
      const found = await findElements(handle, using, value, { maxEnriched: 1 });
      if (found.length > 0) return { found: true, element: found[0], swipesUsed, reachedEnd: false };
      if (i === maxSwipes) break;
      let canScrollMore: boolean | null = null;
      try {
        // direction is the FINGER direction (same convention as swipeGesture): 'up' reveals the content below.
        // Mapping it the other way ends a scroll early with canScrollMore=false.
        const r = await execScript(client, session, 'mobile: scrollGesture', [{ ...area, direction, percent: 0.8 }], 20_000);
        canScrollMore = asBool(r.data.value);
      } catch {
        canScrollMore = null; // unknown-command (older agent) → use the raw swipe instead
      }
      if (canScrollMore == null) await swipeScreen(handle, midX, startY, midX, endY, 500);
      swipesUsed++;
      await new Promise((r) => setTimeout(r, 500));
      if (canScrollMore === false) {
        const last = await findElements(handle, using, value, { maxEnriched: 1 });
        return last.length > 0
          ? { found: true, element: last[0], swipesUsed, reachedEnd: false }
          : { found: false, element: null, swipesUsed, reachedEnd: true };
      }
    }
    return { found: false, element: null, swipesUsed, reachedEnd: false };
  }

  let lastSource = '';
  for (let i = 0; i <= maxSwipes; i++) {
    const found = await findElements(handle, using, value, { maxEnriched: 1 });
    if (found.length > 0) return { found: true, element: found[0], swipesUsed, reachedEnd: false };
    if (i === maxSwipes) break;

    const source = await getPageSource(session.handle);
    if (source === lastSource) {
      // Screen unchanged after a swipe — end of scrollable content.
      return { found: false, element: null, swipesUsed, reachedEnd: true };
    }
    lastSource = source;

    await swipeScreen(handle, midX, startY, midX, endY, 500);
    swipesUsed++;
    await new Promise((r) => setTimeout(r, 600)); // let the scroll settle
  }
  return { found: false, element: null, swipesUsed, reachedEnd: false };
}

// ─── Keys & keyboard ─────────────────────────────────────────────────────────

export const ANDROID_KEYCODES: Record<string, number> = {
  HOME: 3,
  BACK: 4,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  POWER: 26,
  TAB: 61,
  ENTER: 66,
  DELETE: 67,
  MENU: 82,
  SEARCH: 84,
  APP_SWITCH: 187,
};

// iOS physical buttons: XCUITest `mobile: pressButton` name → SeeTest deviceAction label.
// mobile: pressButton supports only home / volumeup / volumedown on a real device ("The button 'power' is not
// supported"). POWER is handled separately below with
// mobile: lock / unlock; the Grid's deviceAction("Lock") stays as its fallback.
const IOS_BUTTONS: Record<string, { w3c: string | null; grid: string }> = {
  HOME: { w3c: 'home', grid: 'Home' },
  VOLUME_UP: { w3c: 'volumeup', grid: 'Volume Up' },
  VOLUME_DOWN: { w3c: 'volumedown', grid: 'Volume Down' },
  POWER: { w3c: null, grid: 'Lock' },
};

export async function pressKey(
  handle: string,
  key?: string,
  keycode?: number,
  longPress = false
): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;
  if (longPress && (session.platform === 'ios' || session.sessionFormat !== 'w3c')) {
    throw new Error('longPress is available on Android Appium Server sessions only (mobile: pressKey isLongPress).');
  }

  if (session.platform === 'ios') {
    const button = key ? IOS_BUTTONS[key] : undefined;
    if (!button) {
      throw new Error(
        `${key ?? `keycode ${keycode}`} is not available on iOS. Supported: HOME, VOLUME_UP, VOLUME_DOWN, POWER. ` +
        `For ENTER, type "\\n" with type_into_element; iOS has no BACK button — press_back performs the edge-swipe instead.`
      );
    }
    let w3cResult = key!;
    const w3c = async () => {
      if (button.w3c) {
        await execScript(client, session, 'mobile: pressButton', [{ name: button.w3c }]);
        return;
      }
      // POWER = toggle the lock state: lock when unlocked, unlock when locked (a physical side-button press does both).
      const locked = (await execScript(client, session, 'mobile: isLocked', [{}])).data.value === true;
      await execScript(client, session, locked ? 'mobile: unlock' : 'mobile: lock', [{}]);
      w3cResult = locked ? 'POWER (device unlocked)' : 'POWER (device locked — press POWER again to unlock)';
    };
    const grid = () =>
      client.post(
        `/session/${sid}/execute`,
        { script: 'seetest:client.deviceAction', args: [button.grid] },
        { timeout: 15_000 }
      );
    const [primary, fallback] = session.sessionFormat === 'w3c' ? [w3c, grid] : [grid, w3c];
    try {
      await primary();
    } catch (e) {
      try {
        await fallback();
      } catch (e2) {
        throw new Error(`pressKey failed: ${describeWdError(e)}; fallback: ${describeWdError(e2)}`);
      }
    }
    return w3cResult;
  }

  const code = keycode ?? (key ? ANDROID_KEYCODES[key] : undefined);
  if (code == null) throw new Error('Provide a named key or an Android keycode.');

  // the Grid routes the legacy press_keycode endpoint.
  const jwp = () =>
    client.post(`/session/${sid}/appium/device/press_keycode`, { keycode: code }, { timeout: 15_000 });
  // isLongPress: a long HOME opens the assistant on Android.
  const w3c = () => execScript(client, session, 'mobile: pressKey', [longPress ? { keycode: code, isLongPress: true } : { keycode: code }]);
  if (longPress) {
    await w3c();
    return `${key ?? `keycode ${code}`} (long press)`;
  }

  const [primary, fallback] = session.sessionFormat === 'w3c' ? [w3c, jwp] : [jwp, w3c];
  try {
    await primary();
  } catch (e) {
    if (!isUnknownCommand(e)) throw e;
    await fallback();
  }
  return key ?? `keycode ${code}`;
}

export async function isKeyboardShown(handle: string): Promise<boolean> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;

  const w3c = async () => {
    const res = await execScript(client, session, 'mobile: isKeyboardShown', [{}]);
    return Boolean(res.data.value);
  };
  const jwp = async () => {
    const res = await client.get(`/session/${sid}/appium/device/is_keyboard_shown`, {
      timeout: 15_000,
    });
    return Boolean(res.data.value);
  };

  const [primary, fallback] = session.sessionFormat === 'w3c' ? [w3c, jwp] : [jwp, w3c];
  try {
    return await primary();
  } catch (e) {
    try {
      return await fallback();
    } catch (e2) {
      throw new Error(`isKeyboardShown failed: ${describeWdError(e)}; fallback: ${describeWdError(e2)}`);
    }
  }
}

export async function hideKeyboard(handle: string): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;

  const w3c = () => execScript(client, session, 'mobile: hideKeyboard', [{}]);
  const jwp = () =>
    client.post(`/session/${sid}/appium/device/hide_keyboard`, {}, { timeout: 15_000 });

  const [primary, fallback] = session.sessionFormat === 'w3c' ? [w3c, jwp] : [jwp, w3c];
  try {
    await primary();
  } catch (e) {
    try {
      await fallback();
    } catch (e2) {
      throw new Error(`hideKeyboard failed: ${describeWdError(e)}; fallback: ${describeWdError(e2)}`);
    }
  }
}

// ─── App control ─────────────────────────────────────────────────────────────

export type AppControlAction = 'terminate' | 'clear_data' | 'query_state' | 'deep_link' | 'background' | 'is_installed' | 'current' | 'install';

const APP_STATE_LABELS: Record<number, string> = {
  0: 'not installed',
  1: 'not running',
  2: 'running in background (suspended)',
  3: 'running in background',
  4: 'running in foreground',
};

export async function appControl(
  handle: string,
  action: AppControlAction,
  packageName?: string,
  url?: string,
  opts: { seconds?: number; appRef?: string } = {}
): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  const sid = session.gridSessionId;
  const isW3c = session.sessionFormat === 'w3c';

  const isIos = session.platform === 'ios';
  const idArg = (pkg: string) => (isIos ? { bundleId: pkg } : { appId: pkg });

  switch (action) {
    // Appium Server: backgroundApp returns after the
    // seconds elapse and the app is in the foreground again (queryAppState 4); isAppInstalled → true/false;
    // getCurrentActivity/getCurrentPackage (Android) and activeAppInfo (iOS); `mobile: installApp {appPath: "cloud:…"}`
    // installs from the Digital.ai repository mid-session (the `app` key is rejected: "required parameter appPath").
    case 'background': {
      const seconds = Math.max(1, Math.round(opts.seconds ?? 3));
      if (!isW3c) throw new Error('background is not available on Appium Grid sessions — press HOME (press_key) and relaunch with launch_app instead.');
      // backgroundApp acts on WHATEVER is in front and restores that — it said "brought back" for an app that was never
      // in front when the session had left the launcher showing. Name what was actually in front.
      const front = async (): Promise<string | null> => {
        if (!isIos) return getForegroundPackage(handle);
        try {
          const id = ((await execScript(client, session, 'mobile: activeAppInfo')).data.value as { bundleId?: string } | null)?.bundleId;
          return typeof id === 'string' && id ? id : null;
        } catch { return null; }
      };
      const before = await front();
      await execScript(client, session, 'mobile: backgroundApp', [{ seconds }], (seconds + 20) * 1000);
      const after = await front();
      if (packageName && before && before !== packageName) {
        return `${packageName} was NOT in the foreground (${before} was), so nothing of it was backgrounded — ${before} was sent to the background for ${seconds} s and ${after ?? 'an app'} is in front now. Open the app first with launch_app.`;
      }
      return `${before ?? 'The foreground app'} was sent to the background for ${seconds} s; ${after ? `${after} is in front now` : 'the foreground could not be read afterwards'}. Verify the restored screen with take_inspection_screenshot.`;
    }
    case 'is_installed': {
      if (!packageName) throw new Error('is_installed requires packageName (Android) or bundleIdentifier (iOS).');
      if (!isW3c) throw new Error('is_installed is not available on Appium Grid sessions — use list_applications / get_application_info, or launch_app and read the error.');
      const r = await execScript(client, session, 'mobile: isAppInstalled', [idArg(packageName)]);
      return `${packageName} is ${r.data.value === true ? '' : 'NOT '}installed on ${session.deviceName || 'this device'}.`;
    }
    case 'current': {
      if (isW3c && isIos) {
        const r = await execScript(client, session, 'mobile: activeAppInfo');
        const v = r.data.value as { bundleId?: string; name?: string; pid?: number };
        return `Foreground app: ${v.bundleId ?? 'unknown'}${v.name ? ` (${v.name})` : ''}${v.pid != null ? `, pid ${v.pid}` : ''}.`;
      }
      if (isW3c) {
        const [act, pkg] = await Promise.all([
          execScript(client, session, 'mobile: getCurrentActivity').then((r) => String(r.data.value ?? '')),
          execScript(client, session, 'mobile: getCurrentPackage').then((r) => String(r.data.value ?? '')),
        ]);
        return `Foreground: package ${pkg}, activity ${act}.`;
      }
      if (isIos) throw new Error('current is not available on Grid iOS sessions — use take_inspection_screenshot.');
      const res = await client.get(`/session/${sid}/appium/device/current_activity`, { timeout: 15_000 });
      return `Foreground activity: ${String(res.data.value ?? '')} (Grid sessions report the activity only).`;
    }
    case 'install': {
      const ref = opts.appRef ?? packageName;
      if (!ref) throw new Error('install requires appRef — a repository reference such as "cloud:com.example.app" (Android: "cloud:com.example.app/.MainActivity"), "cloud:uniqueName=<name>" or "cloud:<package>:releaseVersion=<v>".');
      const appPath = ref.startsWith('cloud:') ? ref : `cloud:${ref}`;
      if (!isW3c) throw new Error('install mid-session is not available on Appium Grid sessions — install_application before the session (the device must not be reserved).');
      await execScript(client, session, 'mobile: installApp', [{ appPath }], 180_000);
      return `Installed ${appPath} from the repository onto ${session.deviceName || 'the device'}. Use launch_app to open it.`;
    }
    case 'terminate': {
      if (!packageName) throw new Error('terminate requires packageName (Android) or bundleIdentifier (iOS).');
      if (isW3c) {
        // timeout: how long the driver waits for the process to disappear before answering false (UiAutomator2 default
        // 500 ms — a slow-exiting app was reported "was not running").
        const args = isIos ? { bundleId: packageName } : { appId: packageName, timeout: 3000 };
        const res = await execScript(client, session, 'mobile: terminateApp', [args]);
        return res.data.value
          ? `Terminated ${packageName}.`
          : `${packageName} was not running.`;
      }
      await execScript(client, session, 'seetest:client.applicationClose', [packageName]);
      return `Closed ${packageName}.`;
    }
    case 'clear_data': {
      if (!packageName) throw new Error('clear_data requires packageName.');
      if (isIos) {
        throw new Error(
          'iOS cannot clear app data (XCUITest has no equivalent of Android clearApp). ' +
          'Uninstall and reinstall the app instead: uninstall_application_by_package, then install_application.'
        );
      }
      if (isW3c) {
        await execScript(client, session, 'mobile: clearApp', [{ appId: packageName }]);
      } else {
        await execScript(client, session, 'seetest:client.applicationClearData', [packageName]);
      }
      return `Cleared app data for ${packageName}. The app is back to first-launch state.`;
    }
    case 'query_state': {
      if (!packageName) throw new Error('query_state requires packageName (Android) or bundleIdentifier (iOS).');
      if (isW3c) {
        const args = isIos ? { bundleId: packageName } : { appId: packageName };
        const res = await execScript(client, session, 'mobile: queryAppState', [args]);
        const code = Number(res.data.value);
        return `${packageName}: ${APP_STATE_LABELS[code] ?? `state ${code}`} (code ${code}).`;
      }
      if (isIos) {
        throw new Error(
          'query_state is not supported on Grid iOS sessions (no current-activity equivalent). ' +
          'Use take_inspection_screenshot to check what is in the foreground.'
        );
      }
      // The Android Grid has no queryAppState — report the foreground check instead.
      const res = await client.get(`/session/${sid}/appium/device/current_activity`, {
        timeout: 15_000,
      });
      const activity = String(res.data.value ?? '');
      const fg = activity.startsWith(packageName) || activity.startsWith('.')
        ? `current activity is "${activity}" — compare against the app's activities`
        : `current activity is "${activity}"`;
      return `${packageName}: Grid sessions can only check the foreground activity — ${fg}.`;
    }
    case 'deep_link': {
      if (!url) throw new Error('deep_link requires url.');
      if (isW3c) {
        const args: Record<string, unknown> = { url };
        // Android: the handler package. iOS: the bundle id of the app that should open it — com.apple.mobilesafari
        // opens a web URL straight in Safari with no "Open in …?" prompt, so no
        // address-bar typing is needed.
        if (packageName) args[isIos ? 'bundleId' : 'package'] = packageName;
        try {
          await execScript(client, session, 'mobile: deepLink', [args]);
        } catch (e) {
          // The bare "status code 500" hid the driver's reason. Below iOS 16.4 the driver cannot open a URL at all: an
          // iPhone on 16.0 refused it both in a named app and in the default app ("Device does not have the capability
          // to open the default app from a url"), so there is nothing to retry and the phone is named as the cause.
          const ver = parseFloat(session.deviceVersion ?? '');
          const old = isIos && ver > 0 && ver < 16.4;
          if (old) {
            throw new Error(`deep_link failed: ${describeWdError(e)} This phone runs iOS ${session.deviceVersion}: the driver opens URLs only on iOS 16.4 or later (in a named app or in the default one). Use a newer iPhone; for a web page, open Safari (launch_app com.apple.mobilesafari) and go to the address there.`);
          }
          // iOS 16.4+: once more without the app's bundle id, so iOS picks the app (a web URL opens in Safari unless an
          // app claims it). Agents made that second call themselves, every time.
          if (isIos && packageName) {
            try {
              await execScript(client, session, 'mobile: deepLink', [{ url }]);
              return `Opened deep link ${url}, chosen by iOS: naming the app (${packageName}) failed (${describeWdError(e)}). Check that the app you meant is in front (take_inspection_screenshot).`;
            } catch { /* report the first failure below */ }
          }
          throw new Error(`deep_link failed: ${describeWdError(e)}`);
        }
        return `Opened deep link ${url}.${await deepLinkFront(handle, packageName, url)}`;
      }
      // Best-effort on the Grid: seetest:client.launch accepts URLs but depends
      // on the device's default handler being in a usable state.
      await execScript(client, session, 'seetest:client.launch', [url, false, true]);
      return `Opened ${url} via seetest:client.launch (best-effort on Grid — depends on the device's default URL handler).`;
    }
  }
}

/**
 * What is in front after a deep link: the driver accepts the command before anything opens, and a run once answered
 * "Opened" over a blank page. Names the app in front (a different one than asked is said plainly) and asks for a look.
 */
async function deepLinkFront(handle: string, packageName: string | undefined, url: string): Promise<string> {
  await new Promise((r) => setTimeout(r, DEEP_LINK_SETTLE_MS));
  const session = requireSession(handle);
  const front = session.platform === 'ios' ? await getForegroundBundleId(handle) : await getForegroundPackage(handle);
  if (!front) return ' Could not tell which app is in front (the phone did not answer that query): check the screen (take_inspection_screenshot) before relying on it.';
  if (packageName && front !== packageName) return ` But ${front} is in front, not ${packageName}: the link did not open there. Check the screen (take_inspection_screenshot).`;
  return ` ${front} is in front; check that the ${/^https?:/i.test(url) ? 'page' : 'screen'} loaded (take_inspection_screenshot) before relying on it.`;
}
let DEEP_LINK_SETTLE_MS = 1500;
/** Tests: no wait after a deep link. */
export function setDeepLinkSettleForTests(ms: number): void { DEEP_LINK_SETTLE_MS = ms; }

// ─── Device control ──────────────────────────────────────────────────────────

export async function getOrientation(handle: string): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  const res = await client.get(`/session/${session.gridSessionId}/orientation`, {
    timeout: 15_000,
  });
  return String(res.data.value ?? '').toUpperCase();
}

export async function setOrientation(
  handle: string,
  orientation: 'PORTRAIT' | 'LANDSCAPE'
): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  await client.post(
    `/session/${session.gridSessionId}/orientation`,
    { orientation },
    { timeout: 15_000 }
  );
}

export async function getClipboard(handle: string): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  let b64: string;
  try {
    if (session.sessionFormat === 'w3c') {
      const res = await execScript(client, session, 'mobile: getClipboard', [
        { contentType: 'plaintext' },
      ]);
      b64 = String(res.data.value ?? '');
    } else {
      const res = await client.post(
        `/session/${session.gridSessionId}/appium/device/get_clipboard`,
        { contentType: 'plaintext' },
        { timeout: 15_000 }
      );
      b64 = String(res.data.value ?? '');
    }
  } catch (e) {
    // Grid iOS devices report "This option is not supported on this device".
    throw new Error(describeWdError(e));
  }
  return b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';
}

export async function setClipboard(handle: string, text: string): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  const content = Buffer.from(text, 'utf8').toString('base64');
  try {
    if (session.sessionFormat === 'w3c') {
      await execScript(client, session, 'mobile: setClipboard', [
        { content, contentType: 'plaintext' },
      ]);
      return;
    }
    await client.post(
      `/session/${session.gridSessionId}/appium/device/set_clipboard`,
      { content, contentType: 'plaintext' },
      { timeout: 15_000 }
    );
  } catch (e) {
    throw new Error(describeWdError(e));
  }
}

export async function setGeolocation(
  handle: string,
  latitude: number,
  longitude: number
): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  if (session.sessionFormat === 'w3c') {
    // Legacy POST /location 500s on Appium Server. XCUITest uses
    // setSimulatedLocation; UiAutomator2 uses setGeolocation.
    const script = session.platform === 'ios' ? 'mobile: setSimulatedLocation' : 'mobile: setGeolocation';
    await execScript(client, session, script, [{ latitude, longitude }]);
    session.geolocationSet = true;
    return;
  }
  // On the Grid (both platforms): seetest:client.setLocation, string args.
  await execScript(client, session, 'seetest:client.setLocation', [
    String(latitude),
    String(longitude),
  ]);
  session.geolocationSet = true;
}

export async function resetGeolocation(handle: string): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  if (session.sessionFormat === 'jwp') {
    // seetest:client.clearLocation() — inline 0-arg form (execScript adds the parentheses on the Grid).
    await execScript(client, session, 'seetest:client.clearLocation', []);
    session.geolocationSet = false;
    return;
  }
  const script = session.platform === 'ios' ? 'mobile: resetSimulatedLocation' : 'mobile: resetGeolocation';
  await execScript(client, session, script, [{}]);
  session.geolocationSet = false;
}

/** Alert text and, on iOS Appium Server, its button labels (`mobile: alert getButtons` → e.g. ["Yes","No"]). */
export async function getAlertInfo(handle: string): Promise<{ text: string; buttons: string[] | null }> {
  const session = requireSession(handle);
  if (session.sessionFormat === 'jwp') {
    throw new Error('Alert routes are not supported on Appium Grid sessions (501) — dialogs are regular UI elements there: use get_element_tree / find_elements and tap_element.');
  }
  const client = makeClient();
  let text: string;
  try {
    const r = await client.get(`/session/${session.gridSessionId}/alert/text`, { timeout: 15_000 });
    text = String(r.data.value ?? '');
  } catch (e) {
    const detail = describeWdError(e).toLowerCase();
    if (detail.includes('no alert') || detail.includes('noalertopen') || detail.includes('modal dialog when one was not open')) throw new Error('No alert is present on the screen.');
    throw new Error(describeWdError(e));
  }
  let buttons: string[] | null = null;
  if (session.platform === 'ios') {
    try {
      const r = await execScript(client, session, 'mobile: alert', [{ action: 'getButtons' }]);
      buttons = Array.isArray(r.data.value) ? r.data.value.map(String) : null;
    } catch {
      buttons = null;
    }
  }
  return { text, buttons };
}

/**
 * An iOS system alert (location, notifications, an account prompt) open over the app. Such alerts belong to the
 * system and can be missing from the app's page source, so get_element_tree shows the screen under them and a tap by
 * label finds nothing. Appium Server only (the Grid has no alert routes); null when none is open or it cannot be asked.
 */
export async function openSystemAlert(handle: string): Promise<{ text: string; buttons: string[] } | null> {
  const session = requireSession(handle);
  if (session.platform !== 'ios' || session.sessionFormat !== 'w3c' || isWebviewContext(session)) return null;
  const info = await getAlertInfo(handle).catch(() => null);
  if (!info || (!info.text && !info.buttons?.length)) return null;
  return { text: info.text, buttons: info.buttons ?? [] };
}

/** What an inspection answer says about an open system alert: its buttons and how to press one. */
export function systemAlertNote(alert: { text: string; buttons: string[] }): string {
  const text = alert.text.replace(/\s+/g, ' ').trim().slice(0, 200);
  const first = alert.buttons[0];
  return `⚠️ A system alert is open over the app${text ? `: "${text}"` : ''}. It is not in the page source, so the elements ` +
    `listed may be covered and a tap by its label finds nothing.` +
    (alert.buttons.length ? ` Buttons: ${alert.buttons.map((b) => `"${b}"`).join(', ')}.` : '') +
    ` Press one with device_control action "accept_alert"${first ? ` and buttonLabel "${first}"` : ''} (XCUITest mobile: alert), ` +
    `or "dismiss_alert"; never tap it by coordinates. Choose the button the user wants (for a permission, "Allow Once" / ` +
    `"Don't Allow" leave nothing granted for good).`;
}

/**
 * An installed app's version. Android: `dumpsys package` through the shell (versionName / versionCode). iOS on Appium
 * Server: `mobile: listApps` (CFBundleShortVersionString / CFBundleVersion). Throws with the reason when the session
 * cannot read it (the Grid has no shell and no listApps).
 */
export async function installedAppVersion(handle: string, appId: string): Promise<{ name?: string; code?: string; source: string }> {
  const session = requireSession(handle);
  if (session.sessionFormat !== 'w3c') {
    throw new Error('the app version cannot be read on an Appium Grid session (no shell, no app list). get_application_info shows the version of a repository build; on the phone, the app\'s own About / Settings screen shows it.');
  }
  if (session.platform === 'android') {
    const out = await adbShell(handle, 'dumpsys', ['package', appId], 30_000);
    if (!/versionName=|versionCode=/.test(out)) throw new Error(`${appId} is not installed on this device (dumpsys package shows no version).`);
    return { ...installedVersion(out), source: 'dumpsys package' };
  }
  const client = makeClient();
  // The user apps first, then the system apps: Apple's own apps (Maps, Safari …) are only in the second list, and an
  // Apple Maps run was stopped as "not installed" on a phone that had it. Neither list decides that alone:
  // mobile: isAppInstalled does.
  const listed = async (applicationType: 'User' | 'System') => {
    const apps = (await execScript(client, session, 'mobile: listApps', [{ applicationType }], 30_000)).data.value;
    return apps && typeof apps === 'object' ? (apps as Record<string, Record<string, unknown>>)[appId] : undefined;
  };
  let rec: Record<string, unknown> | undefined;
  try {
    rec = (await listed('User')) ?? (await listed('System').catch(() => undefined));
  } catch (e) {
    throw new Error(`the app version is unavailable on this iOS session (mobile: listApps failed: ${describeWdError(e)}).`);
  }
  if (!rec) {
    const installed = await execScript(client, session, 'mobile: isAppInstalled', [{ bundleId: appId }], 30_000)
      .then((r) => r.data.value as unknown).catch(() => undefined);
    if (installed === false) throw new Error(`${appId} is not installed on this iPhone (mobile: isAppInstalled).`);
    throw new Error(`the version of ${appId} is unavailable: the phone's app lists (mobile: listApps) do not name it${installed === true ? ', though it is installed' : ''}.`);
  }
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return { name: str(rec.CFBundleShortVersionString), code: str(rec.CFBundleVersion), source: 'mobile: listApps' };
}

export async function handleAlert(
  handle: string,
  action: 'accept' | 'dismiss',
  buttonLabel?: string
): Promise<void> {
  const session = requireSession(handle);
  if (session.sessionFormat === 'jwp') {
    // all alert routes 501 on the Grid.
    throw new Error(
      'Alert handling is not supported on Appium Grid sessions (the Grid returns 501 Not Implemented). ' +
      'On Android, dialogs are regular UI elements — use get_element_tree to find the button and tap_element to dismiss it.'
    );
  }
  const client = makeClient();
  try {
    if (buttonLabel && session.platform === 'ios') {
      // XCUITest: pick the button by its label (plain /alert/accept presses the default one).
      await execScript(client, session, 'mobile: alert', [{ action, buttonLabel }]);
      return;
    }
    if (buttonLabel) {
      throw new Error('buttonLabel is iOS-only (mobile: alert). On Android tap the dialog button by text with find_elements + tap_element.');
    }
    await client.post(
      `/session/${session.gridSessionId}/alert/${action}`,
      {},
      { timeout: 15_000 }
    );
  } catch (e) {
    const detail = describeWdError(e).toLowerCase();
    if (
      detail.includes('no alert') ||
      detail.includes('noalertopen') ||
      detail.includes('modal dialog when one was not open')
    ) {
      throw new Error('No alert is present on the screen — nothing to accept/dismiss.');
    }
    throw new Error(describeWdError(e));
  }
}

export async function pushFileToDevice(
  handle: string,
  remotePath: string,
  base64Data: string
): Promise<void> {
  const session = requireSession(handle);
  const client = makeClient();
  if (session.sessionFormat === 'w3c') {
    await execScript(client, session, 'mobile: pushFile', [
      { remotePath, payload: base64Data },
    ]);
    return;
  }
  await client.post(
    `/session/${session.gridSessionId}/appium/device/push_file`,
    { path: remotePath, data: base64Data },
    { timeout: 60_000 }
  );
}

export async function pullFileFromDevice(
  handle: string,
  remotePath: string
): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  if (session.sessionFormat === 'w3c') {
    const res = await execScript(client, session, 'mobile: pullFile', [{ remotePath }]);
    return String(res.data.value ?? '');
  }
  const res = await client.post(
    `/session/${session.gridSessionId}/appium/device/pull_file`,
    { path: remotePath },
    { timeout: 60_000 }
  );
  return String(res.data.value ?? '');
}

// ─── Biometric authentication mock ───────────────────────────────────────────

export async function mockAuthentication(
  handle: string,
  reply: 'success' | 'failed' | 'cancel' | 'clear',
  delayMs: number
): Promise<string> {
  const session = requireSession(handle);
  if (session.platform === 'web') throw new Error('mock_authentication is not available for browser sessions.');
  const client = makeClient();

  // Both platforms take string replies (numeric LAError codes are refused on iOS:
  // "Invalid setAuthenticationReply() parameter 1 for iOS, possible values are: MockFullGUI, Success, StopMock,
  // AuthenticationFailedError, UserCancelError, UserFallbackError, SystemCancelError, PasscodeNotSetError,
  // TouchIDNotAvailableError, TouchIDNotEnrolledError, TouchIDLockoutError, AppCancelError, InvalidContextError";
  // Android: CLEAR_MOCK, AUTHENTICATION_SUCCEEDED, AUTHENTICATION_FAILED, ERROR_CANCELED, ERROR_HW_UNAVAILABLE,
  // ERROR_LOCKOUT, ERROR_NO_SPACE, ERROR_TIMEOUT, ERROR_UNABLE_TO_PROCESS, ERROR_VENDOR_BASE, FP_ACQUIRED_*).
  const replyValue: string =
    session.platform === 'ios'
      ? ({ success: 'Success', failed: 'AuthenticationFailedError', cancel: 'UserCancelError', clear: 'StopMock' } as const)[reply]
      : ({ success: 'AUTHENTICATION_SUCCEEDED', failed: 'AUTHENTICATION_FAILED', cancel: 'ERROR_CANCELED', clear: 'CLEAR_MOCK' } as const)[reply];

  // The platform rejects delay 0 ("Parameter delay must be a number greater than 0") on both platforms — so a zero
  // default would make every call fail. 1 ms is the smallest accepted value.
  const delay = Math.max(1, Math.floor(delayMs));

  try {
    await execScript(client, session, 'seetest:client.setAuthenticationReply', [replyValue, delay]);
  } catch (e) {
    const detail = describeWdError(e);
    if (/not instrumented/i.test(detail)) {
      throw new Error(
        `${detail}. The app under test must be instrumented: re-upload it with instrument=true (upload_application_file / ` +
        `upload_application_from_url) or start the session with the digitalai:instrumentApp capability, then launch it again.`
      );
    }
    throw new Error(detail);
  }

  if (reply === 'clear') return 'Authentication response cleared (no mock active). The next biometric prompt in the app behaves normally.';
  // The platform accepts the reply for a build uploaded without the biometric option too, and the real system prompt
  // then appears; the application record has no field for that option, so the answer can only say what to check.
  return (
    `Authentication response staged as "${reply}". ` +
    `The next biometric prompt in the instrumented app will respond automatically. ` +
    `If the system prompt still appears, the build was uploaded without touchId: upload it again with touchId: true under a new unique name and install it with instrument: true.`
  );
}

// ─── Session capture: HAR + device log into the file repository ──────────────
// seetest:client.startHarRecording("cloud:<name>.har") / stopHarRecording(), startLoggingDevice("cloud:<name>.log") /
// stopLoggingDevice() run on Appium Server (Android and iOS) and on the Grid (the 0-arg
// stops run inline there, see execScript). The HAR lands as a ZIP that contains `har.json`; with NV tunneling on the platform
// records no entries, so the ZIP is ~290 bytes — the tool says so instead of handing over an empty capture.

export type CaptureKind = 'har' | 'device_log';
/** Size of a device-log capture that holds no log line (header and footer only). */
export const DEVICE_LOG_EMPTY_BYTES = 120;

export async function sessionCapture(
  handle: string,
  kind: CaptureKind,
  action: 'start' | 'stop',
  name?: string
): Promise<{ file: string; repositoryFile?: { id: number; size: number }; note?: string }> {
  const session = requireSession(handle);
  const client = makeClient();
  const field = kind === 'har' ? 'harRecording' : 'deviceLogRecording';
  if (action === 'start') {
    if (session[field]) throw new Error(`A ${kind} capture ("${session[field]}") is already running — stop it first.`);
    const base = (name ?? `mcp-${kind}-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}`).replace(/^cloud:/, '');
    const file = kind === 'har' ? (base.endsWith('.har') ? base : `${base}.har`) : (base.endsWith('.log') ? base : `${base}.log`);
    try {
      await execScript(client, session, kind === 'har' ? 'seetest:client.startHarRecording' : 'seetest:client.startLoggingDevice', [`cloud:${file}`], 60_000);
    } catch (e) {
      throw new Error(sessionAwareError(e, handle));
    }
    session[field] = file;
    return { file };
  }
  const file = session[field];
  if (!file) throw new Error(`No ${kind} capture is running on this session — start one first.`);
  try {
    await execScript(client, session, kind === 'har' ? 'seetest:client.stopHarRecording' : 'seetest:client.stopLoggingDevice', [], 60_000);
  } catch (e) {
    throw new Error(sessionAwareError(e, handle));
  }
  session[field] = undefined;
  let repositoryFile: { id: number; size: number } | undefined;
  let note: string | undefined;
  try {
    const { listFiles } = await import('./repository.js');
    for (let i = 0; i < 5 && !repositoryFile; i++) {
      const hit = (await listFiles({ uniqueName: file })).find((f) => f.uniqueName === file); // a miss re-fetches (cache)
      if (hit) repositoryFile = { id: hit.id, size: Number(hit.size ?? 0) };
      else await new Promise((r) => setTimeout(r, 1500));
    }
  } catch {
    // listing is best-effort
  }
  if (kind === 'har' && repositoryFile && repositoryFile.size < 400) {
    note = 'The HAR holds no entries: the platform does not record HTTP traffic while NV tunneling is on for the device (platform docs). Use a performance transaction for network byte counts instead.';
  }
  // A device-log file with no log lines holds only the platform's header and footer (about 104 bytes).
  if (kind === 'device_log' && repositoryFile && repositoryFile.size <= DEVICE_LOG_EMPTY_BYTES) {
    note = 'The capture is EMPTY: the file holds only the platform header and footer, no log lines. A short window can come back like this; ' +
      'capture for longer with app activity in between, or read the log of this session directly with get_device_log.';
  }
  return { file, repositoryFile, note };
}

// ─── Network connection / conditions ─────────────────────────────────────────
// seetest:client.getNetworkConnection(kind) → boolean and setNetworkConnection(kind, enabled) for wifi / mobile_data /
// airplane_mode / bluetooth. iOS
// answered get wifi → true; set is Android-only per the platform docs. setNetworkConditions(profile, durationMs) applies
// an NV profile WITHOUT a transaction (0 = until changed); docs restrict it to Project Admin and above.

export type NetworkConnectionKind = 'wifi' | 'mobile_data' | 'airplane_mode' | 'bluetooth';

export async function networkConnection(
  handle: string,
  kind: NetworkConnectionKind,
  enabled?: boolean
): Promise<{ kind: NetworkConnectionKind; enabled: boolean }> {
  const session = requireSession(handle);
  if (enabled != null && session.platform === 'ios') {
    throw new Error('setNetworkConnection is Android-only (platform docs) — on iOS only the read-back works.');
  }
  const client = makeClient();
  try {
    if (enabled != null) {
      await execScript(client, session, 'seetest:client.setNetworkConnection', [kind, enabled]);
    }
    const r = await execScript(client, session, 'seetest:client.getNetworkConnection', [kind]);
    return { kind, enabled: r.data.value === true };
  } catch (e) {
    throw new Error(sessionAwareError(e, handle));
  }
}

export async function setNetworkConditions(handle: string, profile: string, durationMs = 0): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  try {
    await execScript(client, session, 'seetest:client.setNetworkConditions', [profile, Math.max(0, Math.round(durationMs))]);
  } catch (e) {
    throw new Error(sessionAwareError(e, handle));
  }
  return `NV profile "${profile}" applied to the device's traffic${durationMs > 0 ? ` for ${Math.round(durationMs / 1000)} s` : ' until changed (apply "Monitor" or quit the session to lift it)'}. No transaction is recorded — this only shapes the network.`;
}

// ─── Camera image injection ──────────────────────────────────────────────────
// seetest:client.simulateCapture(source): "cloud:<repository file>" or an http(s) URL; the platform checks the
// extension first ("Only the following are supported:[jpg, jpeg, png]") and needs the app under test
// instrumented (digitalai:instrumentApp=true / instrument=true at upload) — not instrumented → "application is not
// instrumented", the same gate as setAuthenticationReply.

export async function injectCameraImage(handle: string, source: string): Promise<string> {
  const session = requireSession(handle);
  const client = makeClient();
  const src = source.trim();
  if (!/\.(jpe?g|png)(\?.*)?$/i.test(src)) {
    throw new Error(`"${src}" is not a jpg/jpeg/png — the platform accepts only those extensions (a repository file "cloud:<uniqueName>.png" or an http(s) URL ending in .jpg/.jpeg/.png).`);
  }
  if (!/^(cloud:|https?:\/\/)/i.test(src)) {
    throw new Error('source must be "cloud:<repository uniqueName>" (upload the image with upload_repository_file first) or an http(s) URL.');
  }
  try {
    await execScript(client, session, 'seetest:client.simulateCapture', [src], 60_000);
  } catch (e) {
    const detail = describeWdError(e);
    if (/not instrumented/i.test(detail)) {
      throw new Error(`${detail}. Camera injection needs an instrumented build: re-upload the app with instrument=true, or start the session with digitalai:instrumentApp=true, then launch it again.`);
    }
    throw new Error(sessionAwareError(e, handle));
  }
  return `Camera injection armed with ${src}: the next camera capture in the instrumented app returns this image instead of the sensor frame.`;
}

export async function clearWebCache(handle: string): Promise<void> {
  const session = requireSession(handle);
  try {
    await execScript(makeClient(), session, 'seetest:client.hybridClearCache', [], 60_000);
  } catch (e) {
    throw new Error(sessionAwareError(e, handle));
  }
}

// ─── Device diagnostics (Appium Server) ──────────────────────────────────────
// Android `mobile: deviceInfo` (apiVersion, brand, model, locale, timeZone, realDisplaySize,
// displayDensity, carrierName, networks), `batteryInfo` {level, state}, `getSystemBars`, `getDisplayDensity`,
// `getDeviceTime`, `isLocked`, `getUiMode`/`setUiMode {mode:'night', value:'yes'|'no'}` (dark mode; getNotifications
// is not exposed). iOS `deviceInfo` (currentLocale, timeZone, userInterfaceStyle, thermalState,
// isSimulator, model), `batteryInfo`, `deviceScreenInfo` {statusBarSize, scale, screenSize}, `get/setAppearance
// {style:'dark'|'light'}`, `performAccessibilityAudit` (XCTest audit — array of findings), `isLocked`.
// Do not use the "-image" locator strategy: it is not supported on the cloud agents.

/**
 * `mobile: batteryInfo` answers a 0–1 fraction and a numeric state ({"level":1,"state":5} on a full Android phone, which
 * an agent can misread as 1 %). The raw fields are kept; percent and stateName are added. States: iOS
 * UIDeviceBatteryState (0 unknown, 1 unplugged, 2 charging, 3 full); Android BatteryManager (1 unknown, 2 charging,
 * 3 discharging, 4 not charging, 5 full).
 */
export function describeBattery(raw: unknown, platform: 'android' | 'ios'): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const b = raw as { level?: unknown; state?: unknown };
  const level = typeof b.level === 'number' ? b.level : undefined;
  const states: Record<number, string> = platform === 'ios'
    ? { 0: 'unknown', 1: 'unplugged', 2: 'charging', 3: 'full' }
    : { 1: 'unknown', 2: 'charging', 3: 'discharging', 4: 'not charging', 5: 'full' };
  return {
    ...(raw as Record<string, unknown>),
    // A negative level (-1) is "unknown" on iOS simulators.
    ...(level !== undefined && level >= 0 && { percent: Math.round((level <= 1 ? level * 100 : level)) }),
    ...(typeof b.state === 'number' && states[b.state] && { stateName: states[b.state] }),
  };
}

export async function deviceDiagnostics(handle: string): Promise<Record<string, unknown>> {
  const session = requireSession(handle);
  if (session.sessionFormat !== 'w3c') throw new Error('device_info needs an Appium Server session (mobile: deviceInfo is not available on the Grid) — get_device_detail reads the platform record instead.');
  const client = makeClient();
  const call = async (script: string, args: unknown[] = [{}]) => { try { return (await execScript(client, session, script, args, 20_000)).data.value; } catch { return undefined; } };
  const info = (await call('mobile: deviceInfo')) as Record<string, unknown> | undefined;
  const battery = describeBattery(await call('mobile: batteryInfo'), session.platform === 'ios' ? 'ios' : 'android');
  const locked = await call('mobile: isLocked');
  if (session.platform === 'ios') {
    const screen = (await call('mobile: deviceScreenInfo')) as Record<string, unknown> | undefined;
    const appearance = (await call('mobile: getAppearance')) as { style?: string } | undefined;
    return {
      platform: 'iOS', model: info?.model, name: info?.name, locale: info?.currentLocale, timeZone: info?.timeZone,
      isSimulator: info?.isSimulator, thermalState: info?.thermalState, appearance: appearance?.style ?? info?.userInterfaceStyle,
      battery, screen, locked,
    };
  }
  const bars = await call('mobile: getSystemBars');
  const density = await call('mobile: getDisplayDensity');
  const time = await call('mobile: getDeviceTime', [{ format: 'YYYY-MM-DD HH:mm:ss Z' }]);
  const night = await call('mobile: getUiMode', [{ mode: 'night' }]);
  return {
    platform: 'Android', brand: info?.brand, model: info?.model, manufacturer: info?.manufacturer, apiVersion: info?.apiVersion,
    platformVersion: info?.platformVersion, locale: info?.locale, timeZone: info?.timeZone, carrier: info?.carrierName,
    realDisplaySize: info?.realDisplaySize, displayDensity: density ?? info?.displayDensity, systemBars: bars,
    appearance: night === 'yes' ? 'dark' : night === 'no' ? 'light' : undefined, deviceTime: time, battery, locked,
  };
}

export async function setAppearance(handle: string, style: 'dark' | 'light'): Promise<string> {
  const session = requireSession(handle);
  if (session.sessionFormat !== 'w3c') throw new Error('appearance is Appium Server only (mobile: setAppearance / setUiMode).');
  const client = makeClient();
  // Remember the appearance the session started with, so the tool reminds the caller to restore it only when the
  // device is left different.
  if (session.originalAppearance === undefined) {
    try {
      const before = session.platform === 'ios'
        ? String(((await execScript(client, session, 'mobile: getAppearance', [{}])).data.value as { style?: string })?.style ?? '')
        : ((await execScript(client, session, 'mobile: getUiMode', [{ mode: 'night' }])).data.value === 'yes' ? 'dark' : 'light');
      if (before === 'dark' || before === 'light') session.originalAppearance = before;
    } catch {
      // unknown — the reminder stays on
    }
  }
  if (session.platform === 'ios') {
    await execScript(client, session, 'mobile: setAppearance', [{ style }]);
    const r = await execScript(client, session, 'mobile: getAppearance', [{}]);
    return String((r.data.value as { style?: string })?.style ?? style);
  }
  await execScript(client, session, 'mobile: setUiMode', [{ mode: 'night', value: style === 'dark' ? 'yes' : 'no' }]);
  const r = await execScript(client, session, 'mobile: getUiMode', [{ mode: 'night' }]);
  return r.data.value === 'yes' ? 'dark' : 'light';
}

export async function accessibilityAudit(handle: string): Promise<Array<Record<string, unknown>>> {
  const session = requireSession(handle);
  if (session.platform !== 'ios' || session.sessionFormat !== 'w3c') {
    throw new Error('accessibility_audit runs XCTest\'s audit on iOS Appium Server sessions only. For Android (or a report-attached scan on either platform) generate the test with includeAxeScan.');
  }
  const r = await execScript(makeClient(), session, 'mobile: performAccessibilityAudit', [{}], 60_000);
  return Array.isArray(r.data.value) ? (r.data.value as Array<Record<string, unknown>>) : [];
}

/**
 * Run an adb shell command on an Android Appium Server session (`mobile: shell`). The Grid's
 * execute layer accepts only seetest:client.* (and seetest:client.run is "not implemented" on Appium Server), and iOS
 * has no shell. Callers must classify the command first (src/utils/adb-shell.ts) — this function does not guard.
 */
export async function adbShell(handle: string, command: string, args: string[] = [], timeoutMs = 60_000): Promise<string> {
  const session = requireSession(handle);
  if (session.platform !== 'android') throw new Error('shell is Android only — iOS devices have no adb shell.');
  if (session.sessionFormat !== 'w3c') {
    throw new Error('shell needs an Appium Server project: the Appium Grid only runs seetest:client commands. Use get_remote_debug_command for a full adb connection instead.');
  }
  try {
    const r = await execScript(makeClient(), session, 'mobile: shell', [{ command, args, timeout: timeoutMs }], timeoutMs + 5_000);
    return typeof r.data.value === 'string' ? r.data.value : JSON.stringify(r.data.value ?? '');
  } catch (e) {
    throw new Error(`adb shell "${[command, ...args].join(' ')}" failed: ${describeWdError(e)}`);
  }
}

// ─── Webview contexts ─────────────────────────────────────────────────────────
// Appium Server: ExperiBank iOS exposes "WEBVIEW_<pid>.1" (its balance page) once logged
// in; Chrome on Android exposes "WEBVIEW_chrome" with page titles/urls via `mobile: getContexts`, which also waits for
// a webview to appear (`waitForWebviewMs`) — GET /contexts immediately after an app switch listed none. An "OCR"
// context (plugin) is listed on Appium Server too. The Grid lists NATIVE_APP only.

export interface ContextInfo { id: string; title?: string; url?: string; bundleId?: string; package?: string }

export function isWebviewContext(session: InspectionSession): boolean {
  return !!session.currentContext && session.currentContext !== 'NATIVE_APP';
}

export async function listContexts(handle: string, waitMs = 3000): Promise<ContextInfo[]> {
  const session = requireSession(handle);
  const client = makeClient();
  if (session.sessionFormat === 'w3c') {
    try {
      const r = await execScript(client, session, 'mobile: getContexts', [{ waitForWebviewMs: waitMs }], waitMs + 20_000);
      const v = r.data.value;
      if (Array.isArray(v) && v.length) {
        const out: ContextInfo[] = [];
        for (const c of v as Array<Record<string, unknown>>) {
          if (typeof c === 'string') { out.push({ id: c }); continue; }
          if (c.id) { out.push({ id: String(c.id), title: c.title ? String(c.title) : undefined, url: c.url ? String(c.url) : undefined, bundleId: c.bundleId ? String(c.bundleId) : undefined }); continue; }
          // Android shape: { webview, info: { 'Android-Package' }, pages: [{ title, url, type }] }
          const pages = (c.pages as Array<Record<string, unknown>> | undefined)?.filter((pg) => pg.type === 'page') ?? [];
          const info = c.info as Record<string, unknown> | undefined;
          if (!c.webview) continue;
          out.push({ id: String(c.webview), package: info?.['Android-Package'] ? String(info['Android-Package']) : undefined, title: pages[0]?.title ? String(pages[0].title) : undefined, url: pages[0]?.url ? String(pages[0].url) : undefined });
        }
        if (!out.some((c) => c.id === 'NATIVE_APP')) out.unshift({ id: 'NATIVE_APP' });
        return out;
      }
    } catch {
      // fall back to the plain route
    }
  }
  const r = await client.get(`/session/${session.gridSessionId}/contexts`, { timeout: 15_000 });
  return (Array.isArray(r.data.value) ? r.data.value : []).map((c: unknown) => ({ id: String(c) }));
}

/**
 * No WEBVIEW context, but is a web view on screen in the native tree? Then the content exists and is not exposed for
 * inspection — a different cause from "no web content here". A session started without the app
 * used to list NATIVE_APP only even with an XCUIElementTypeWebView on screen
 * (handled in createInspectionSession with additionalWebviewBundleIds). What remains: a build that does not allow
 * web inspection. Null when it cannot tell (not in the native context, or the lookup failed).
 */
export async function nativeWebViewOnScreen(handle: string): Promise<boolean | null> {
  const session = requireSession(handle);
  if (isWebviewContext(session)) return null;
  try {
    const cls = session.platform === 'ios' ? 'XCUIElementTypeWebView' : 'android.webkit.WebView';
    return (await findFirstElementId(handle, 'class name', cls)) !== null;
  } catch {
    return null;
  }
}

export const WEBVIEW_NOT_EXPOSED =
  'A web view IS on screen in the native tree, but it is not exposed as a WEBVIEW context, so its HTML cannot be ' +
  'inspected here. The usual cause is a build that does not allow web inspection (iOS 16.4+: WKWebView.isInspectable; ' +
  'Android: WebView.setWebContentsDebuggingEnabled(true)) — release builds usually do not. ' +
  'Meanwhile the native ' +
  'tree (get_element_tree) shows the web view\'s text.';

export async function switchContext(
  handle: string,
  target: 'native' | 'auto' | string,
  waitMs = 3000
): Promise<{ context: string; title?: string; url?: string; available: string[] }> {
  const session = requireSession(handle);
  const client = makeClient();
  const contexts = await listContexts(handle, target === 'native' ? 0 : waitMs);
  const ids = contexts.map((c) => c.id);
  let name: string;
  if (target === 'native') name = 'NATIVE_APP';
  else if (target === 'auto') {
    const web = ids.find((id) => /^WEBVIEW/i.test(id));
    if (!web) {
      if (await nativeWebViewOnScreen(handle)) {
        throw new Error(`No WEBVIEW context is available (contexts: ${ids.join(', ') || 'none'}). ${WEBVIEW_NOT_EXPOSED}`);
      }
      throw new Error(
        `No WEBVIEW context is available (contexts: ${ids.join(', ') || 'none'}). The screen in front has no web content, ` +
        `or the webview is not debuggable (Android: WebView.setWebContentsDebuggingEnabled(true) in a debug build; ` +
        `iOS: the app must be built with web inspection allowed). Navigate to the hybrid screen first, then retry.`
      );
    }
    name = web;
  } else {
    if (!ids.includes(target)) throw new Error(`Context "${target}" is not available (contexts: ${ids.join(', ') || 'none'}).`);
    name = target;
  }
  try {
    await client.post(`/session/${session.gridSessionId}/context`, { name }, { timeout: 30_000 });
  } catch (e) {
    throw new Error(`Switching to ${name} failed: ${describeWdError(e)}`);
  }
  session.currentContext = name;
  const result: { context: string; title?: string; url?: string; available: string[] } = { context: name, available: ids };
  if (name !== 'NATIVE_APP') {
    try { result.title = String((await client.get(`/session/${session.gridSessionId}/title`, { timeout: 10_000 })).data.value ?? ''); } catch { /* optional */ }
    try { result.url = String((await client.get(`/session/${session.gridSessionId}/url`, { timeout: 10_000 })).data.value ?? ''); } catch { /* optional */ }
  }
  return result;
}

// ─── Device log (in-session) ─────────────────────────────────────────────────
// GET /log/types → Android: logcat, bugreport, server (Grid: logcat); iOS: syslog, crashlog, performance,
// safariConsole, safariNetwork, server. POST /log {type} returns every line captured so far (often thousands of lines),
// so the tail is cut here and `contains` filters before anything is returned.

export async function getDeviceLog(
  handle: string,
  type?: string,
  opts: { tail?: number; contains?: string } = {}
): Promise<{ type: string; totalLines: number; lines: string[]; types: string[] }> {
  const session = requireSession(handle);
  const client = makeClient();
  let types: string[] = [];
  try {
    const r = await client.get(`/session/${session.gridSessionId}/log/types`, { timeout: 15_000 });
    types = Array.isArray(r.data.value) ? r.data.value.map(String) : [];
  } catch {
    types = [];
  }
  const wanted = type ?? (session.platform === 'ios' ? 'syslog' : 'logcat');
  if (types.length && !types.includes(wanted)) {
    throw new Error(`Log type "${wanted}" is not available on this session. Available: ${types.join(', ')}.`);
  }
  let entries: Array<{ message?: string; timestamp?: number; level?: string }>;
  try {
    const r = await client.post(`/session/${session.gridSessionId}/log`, { type: wanted }, { timeout: 60_000 });
    entries = Array.isArray(r.data.value) ? r.data.value : [];
  } catch (e) {
    throw new Error(`Reading the ${wanted} log failed: ${describeWdError(e)}`);
  }
  let lines = entries.map((e) => (typeof e === 'string' ? e : String(e.message ?? '')));
  const totalLines = lines.length;
  if (opts.contains) {
    const needle = opts.contains.toLowerCase();
    lines = lines.filter((l) => l.toLowerCase().includes(needle));
  }
  const tail = Math.max(1, opts.tail ?? 200);
  return { type: wanted, totalLines, lines: lines.slice(-tail), types };
}

export function registerSession(session: InspectionSession): void {
  sessionRegistry.set(session.handle, session);
  if (session.reportTestId > 0) allReports.set(session.reportTestId, session.projectName);
}

/**
 * The Android activity in the foreground right now, or null when it cannot be read (iOS has no equivalent; a
 * failure here is never fatal). Used by start_inspection_session: with noReset=true (the default) an app that was
 * already running resumes on its LAST screen, not the activity the caller named — an agent that assumed the
 * login screen then wastes calls on "No element found".
 */
export async function getForegroundActivity(handle: string): Promise<string | null> {
  const session = requireSession(handle);
  if (session.platform !== 'android') return null;
  try {
    const res = await makeClient().get(`/session/${session.gridSessionId}/appium/device/current_activity`, { timeout: 15_000 });
    const activity = res.data?.value;
    return typeof activity === 'string' && activity ? activity : null;
  } catch {
    return null;
  }
}

/**
 * The iOS bundle id in the foreground right now (`mobile: activeAppInfo`, Appium Server), or null when it cannot be read —
 * always null on the Grid, which has no equivalent (never fatal).
 */
export async function getForegroundBundleId(handle: string): Promise<string | null> {
  const session = requireSession(handle);
  if (session.platform !== 'ios' || session.sessionFormat !== 'w3c') return null;
  try {
    const r = await execScript(makeClient(), session, 'mobile: activeAppInfo');
    const id = (r.data?.value as { bundleId?: string } | null)?.bundleId;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/** The Android package in the foreground right now, or null when it cannot be read (never fatal). */
export async function getForegroundPackage(handle: string): Promise<string | null> {
  const session = requireSession(handle);
  if (session.platform !== 'android') return null;
  const client = makeClient();
  try {
    const r = session.sessionFormat === 'w3c'
      ? await execScript(client, session, 'mobile: getCurrentPackage')
      : await client.get(`/session/${session.gridSessionId}/appium/device/current_package`, { timeout: 15_000 });
    const pkg = r.data?.value;
    return typeof pkg === 'string' && pkg ? pkg : null;
  } catch {
    return null;
  }
}

/** True when `current` is the activity the caller asked for — `.LoginActivity` vs `com.x.app.LoginActivity` are the same screen. */
export function isSameActivity(requested: string, current: string): boolean {
  const tail = (a: string) => a.split(/[./]/).filter(Boolean).pop()?.toLowerCase() ?? '';
  return tail(requested) === tail(current);
}

export function requireSession(handle: string): InspectionSession {
  const s = sessionRegistry.get(handle);
  if (!s)
    throw new Error(
      `No active inspection session "${handle}". Use list_inspection_sessions to see active sessions.`
    );
  // Track idle gaps — a session ends after its idle limit (newCommandTimeout) without a command,
  // so the gap preceding a failure is the key diagnostic.
  // A tool and the API function it calls both look the session up; the second lookup, milliseconds later, must not
  // replace the real gap with ~0.
  // Only a lookup within 1 s of the last MEASUREMENT keeps it: a chain of quick commands must not carry an old idle gap
  // forward indefinitely and blame a later failure on it.
  const now = Date.now();
  const gap = now - s.lastUsedAt;
  if (gap > 1000 || s.lastIdleMs == null || s.idleMeasuredAt == null || now - s.idleMeasuredAt > 1000) {
    s.lastIdleMs = gap;
    s.idleMeasuredAt = now;
  }
  s.lastUsedAt = now;
  return s;
}

export function listActiveSessions(): InspectionSession[] {
  return [...sessionRegistry.values()];
}

/** Shutdown worker only: re-registers a session handed over by the exiting server so quitInspectionSession can run. */
export function adoptSessionForShutdown(session: InspectionSession): void {
  sessionRegistry.set(session.handle, session);
  if (session.reportTestId > 0) allReports.set(session.reportTestId, session.projectName);
}

export function getPendingReportIds(): number[] {
  return [...allReports.keys()];
}

/** Session starts the client gave up on (POST /session timeout) — the platform may have completed them later. */
const timedOutStarts: Array<{ testName: string; projectName: string | undefined; requestedAt: number }> = [];
/** Client-side timeouts per device query in this process — a repeat gets an explicit "don't retry unchanged". */
const timedOutQueries = new Map<string, number>();

/**
 * Register the reports that timed-out starts created after the client stopped waiting, so cleanup_inspection_sessions
 * can delete them. Any status counts (the session may still be running or have idled out). A start whose report
 * has not appeared stays pending for the next sweep. Returns the newly tracked report IDs. Never throws.
 */
export async function sweepTimedOutStarts(): Promise<number[]> {
  const found: number[] = [];
  for (const start of [...timedOutStarts]) {
    try {
      const batch = await listTests({ limit: 10, filter: [{ property: 'name', operator: '=', value: start.testName }] }, undefined, start.projectName);
      const ids = (batch.data ?? [])
        .filter((r) => new Date(r.start_time).getTime() >= start.requestedAt - 15_000 && !allReports.has(r.test_id))
        .map((r) => r.test_id);
      for (const id of ids) {
        allReports.set(id, start.projectName);
        found.push(id);
      }
      if (ids.length > 0) timedOutStarts.splice(timedOutStarts.indexOf(start), 1);
    } catch {
      // Reporter unreachable — try again on the next sweep.
    }
  }
  return found;
}

export async function deleteAllTrackedReports(): Promise<{ deleted: number[]; failed: number[] }> {
  if (allReports.size === 0) return { deleted: [], failed: [] };
  // Group by originating project — each project's reports live in its own
  // reporter instance and must be deleted with a matching projectName scope.
  const byProject = new Map<string | undefined, number[]>();
  for (const [id, project] of allReports) {
    const list = byProject.get(project) ?? [];
    list.push(id);
    byProject.set(project, list);
  }
  // Tolerate per-project failures: one project's delete failing must not abort
  // the rest, and failed reports stay tracked so a later cleanup can retry them.
  const deleted: number[] = [];
  const failed: number[] = [];
  for (const [project, ids] of byProject) {
    try {
      await deleteTests(ids, undefined, project);
      for (const id of ids) {
        allReports.delete(id);
        deleted.push(id);
      }
    } catch {
      failed.push(...ids);
    }
  }
  return { deleted, failed };
}
