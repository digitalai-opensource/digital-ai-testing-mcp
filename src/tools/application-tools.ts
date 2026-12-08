import { olderSdk, olderSdkAdvice, queryVersionOfSdk } from '../utils/older-sdk.js';
import { learnedMinSdk, androidBelowSdk, learnedMinSdkNote } from '../utils/app-min-sdk.js';
import { z } from 'zod';
import { osTypeLower } from '../utils/schema.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  getApplications,
  getApplicationInfo,
  uploadApplication,
  uploadApplicationFromUrl,
  deleteApplication,
  updateApplicationPlugins,
  installApplication,
  uninstallApplication,
  uninstallApplicationByPackage,
  uninstallApplicationByPackageFromDevices,
  extractLanguageFiles,
  rememberOlderSdk,
  installFailureAdvice,
} from '../api/applications.js';
import { getAllDevices } from '../api/devices.js';
import { getDevicesInDeviceGroup } from '../api/device-groups.js';
import { getMyAccountInfo } from '../api/users.js';
import { listActiveSessions } from '../api/webdriver.js';
import { resolveDevice } from '../utils/device-resolver.js';
import { checkDestructiveGuard } from '../utils/destructive-guard.js';
import { validateOutputPath, validateInputPath } from '../utils/path-guard.js';
import { serverFsDownloadNotice, serverFsOutputParam, commandGeneratorNotice, localPlatformParamNotice } from '../utils/locality.js';
import { getDeploymentMode } from '../utils/deployment-mode.js';
import { buildDownloadCommand } from '../utils/download-command.js';
import { applyMaxResults, appendTruncationNotice, withPaging } from '../utils/pagination.js';
import { formatApplicationList, appUploadedAt } from '../utils/response-formatter.js';
import { outputFormatParam, respond } from '../utils/output-format.js';
import { commandPayload, PLAINTEXT_KEY_WARNING } from '../utils/command-payload.js';
import { getActiveAccessKey, getActiveUrl, getActiveAuthScheme, getActiveProfileName } from '../api/client.js';
import { peekActiveAccessInfo, getAccessInfo } from '../api/access-level.js';
import { isKnownNotCloudAdmin } from '../utils/access-level.js';
import { missingBuildText } from '../utils/missing-build.js';

// Structured (not prose) test-creation guidance, attached to the entry-point
// tools an agent calls first when building a test. Agents treat a
// structured response field as fact to act on, but treat description prose as background
// context. `liveInspectionSession` is the one selector source the MCP can actually verify.
function testCreationGuidance() {
  return {
    decideModeFirst:
      'If you are creating a test: INTERACTIVE (start_inspection_session) when intent is vague, you lack the app source, ' +
      'or you have no captured element IDs; AUTONOMOUS (get_test_boilerplate) only with specific intent AND a real selector source.',
    liveInspectionSession: listActiveSessions().length > 0,
    prohibited:
      'Authoring a test from guessed/placeholder element IDs or fabricated credentials and presenting it as finished — ' +
      'including by writing the file yourself instead of using get_test_boilerplate.',
    appNotInRepository:
      'If the app the user named (by name, package or bundle id) is not in this list, STOP and tell them so, then ask how to proceed ' +
      '(upload the build with get_application_upload_command, or install from a public store). Never substitute a similarly named app, ' +
      'a demo app, or one whose package/activity merely resembles what they described — a matching ".LoginActivity" is not evidence it is their app.',
    beforeDelivering: 'Run validate_test_script on any test you produce; do not present a script it flags.',
  };
}

type App = Awaited<ReturnType<typeof getApplications>>[number];
/**
 * The key's project. `hidesProjects`: a project role's key gets builds with an EMPTY project list although the list
 * is already scoped to its own project, so an empty list there means "not shown to this role", not "in no project".
 */
interface ActiveProject { id: number; name: string; hidesProjects: boolean }
const projectsHidden = (a: App, project: ActiveProject) => project.hidesProjects && !(a.projectsInfo?.length);
const inProject = (a: App, project: ActiveProject) => (a.projectsInfo ?? []).some((p) => p.id === project.id) || projectsHidden(a, project);
export const HIDDEN_PROJECTS_NOTE = (name: string) =>
  `The project list of a build is not visible to this role; this list holds the builds of your project "${name}".`;

async function activeProjectOf(): Promise<ActiveProject | undefined> {
  try {
    const me = await getMyAccountInfo();
    return me?.project?.id != null ? { id: me.project.id, name: me.project.name, hidesProjects: !!me.role && me.role !== 'Admin' } : undefined;
  } catch {
    return undefined; // unknown project: list everything, as before
  }
}

/**
 * The active project's matches when it has any; otherwise every match, with a note that they are in other projects.
 * Undefined (no scoping) when the project is unknown or the records carry no project assignments.
 */
async function projectScope(apps: App[], project: ActiveProject | undefined): Promise<{ apps: App[]; info: Record<string, unknown> & { note: string } } | undefined> {
  if (!apps.length || !apps.some((a) => a.projectsInfo)) return undefined;
  if (!project) return undefined;
  const mine = apps.filter((a) => inProject(a, project));
  const elsewhere = apps.length - mine.length;
  if (mine.length) {
    return {
      apps: mine,
      info: {
        project: project.name, searched: 'active project', otherProjectMatches: elsewhere,
        note: `Searched your active project "${project.name}".` +
          (elsewhere ? ` ${elsewhere} more match(es) are in other projects only (allProjects: true lists them).` : ''),
      },
    };
  }
  return {
    apps,
    info: {
      project: project.name, searched: 'all projects (none in the active project)', otherProjectMatches: elsewhere,
      note: `Nothing in your active project "${project.name}" matches; these are in OTHER projects. Install, inspection and ` +
        `exploration run in "${project.name}" and cannot use them as they are: ASK THE USER whether to assign one to ` +
        `"${project.name}" (assign_app_to_project) or upload the build there. Never switch_environment on your own.`,
    },
  };
}

/** When the build is not in the active project: names the same build there (same identifier, release and build), if any. */
export async function projectNoteFor(app: App): Promise<string | undefined> {
  if (!app.projectsInfo) return undefined;
  const project = await activeProjectOf();
  if (!project || inProject(app, project)) return undefined;
  const same = await getApplications(app.packageName ? { packageName: app.packageName } : app.bundleIdentifier ? { bundleIdentifier: app.bundleIdentifier } : {})
    .then((l) => l.filter((a) => a.id !== app.id && inProject(a, project) && a.osType === app.osType &&
      String(a.releaseVersion) === String(app.releaseVersion) && String(a.buildVersion) === String(app.buildVersion)))
    .catch(() => [] as App[]);
  if (same.length) {
    return `This build is not in your active project "${project.name}". The same build (release ${app.releaseVersion}, build ` +
      `${app.buildVersion}) IS there: use ID ${same.map((a) => a.id).join(' or ')} instead.`;
  }
  return `This build is not in your active project "${project.name}": install, inspection and exploration run there and ` +
    `cannot use it. ASK THE USER whether to assign it to "${project.name}" (assign_app_to_project) or upload the build there. ` +
    'Never switch_environment on your own.';
}

/**
 * After an install of an Android build that has a unique name: a later session that names only the package gets the
 * newest upload of that package, which may be another build. '' when the record cannot be read (the install stands).
 */
async function keepThisBuildNote(applicationId: number): Promise<string> {
  try {
    const app = await getApplicationInfo(applicationId);
    if (app.osType !== 'ANDROID' || !app.packageName || !app.uniqueName) return '';
    return `\nA later session with app "cloud:${app.packageName}" installs the newest upload of that package, not necessarily ` +
      `this build; to keep this build use app "cloud:uniqueName=${app.uniqueName}".`;
  } catch {
    return '';
  }
}

/** A record created this long before the upload call is an earlier upload, not this one (room for clock difference). */
const EARLIER_UPLOAD_MS = 2 * 60_000;
const MOCK_OPTIONS = ['camera', 'touchId', 'networkCaptureSupport'] as const;

/**
 * The ids the repository holds before an upload that sets one of the mock options, so the answer can tell a reused
 * record from a new one without comparing clocks. WHY: the platform's `created` flag is true for a reused record too
 * (probed: the same build uploaded twice under one unique name answered `created: true` and the same id both times),
 * and this machine's clock can differ from the platform's by minutes. Undefined when no option was passed or the list
 * cannot be read; the note then falls back to the record's creation time.
 */
export async function heldBeforeUpload(asked: { camera?: boolean; touchId?: boolean; networkCaptureSupport?: boolean }): Promise<Set<string> | undefined> {
  if (!MOCK_OPTIONS.some((k) => asked[k] !== undefined)) return undefined;
  try {
    return new Set((await getApplications()).map((a) => String(a.id)));
  } catch {
    return undefined;
  }
}

/**
 * After an upload that asked for camera, touchId or networkCaptureSupport: the platform answers an upload of a build it
 * already holds under the same unique name with the EXISTING record and keeps that record's options, so `camera: true`
 * on a second upload left cameraSupport false and the injected image never showed. The record has no field for touchId,
 * so a record the repository already held is the only sign there (`heldBefore`, else a creation time well before the
 * upload). One lookup, only when one of the options was passed; '' when nothing is wrong or the record cannot be read.
 */
export async function keptOptionsNote(
  applicationId: number | string,
  asked: { camera?: boolean; touchId?: boolean; networkCaptureSupport?: boolean },
  uploadStartedAt: number,
  heldBefore?: Set<string>,
): Promise<string> {
  const passed = MOCK_OPTIONS.filter((k) => asked[k] !== undefined);
  if (!passed.length) return '';
  try {
    const app = await getApplicationInfo(Number(applicationId));
    const cameraMissing = asked.camera === true && app.cameraSupport === false;
    const earlier = heldBefore
      ? heldBefore.has(String(applicationId))
      : typeof app.createdAt === 'number' && app.createdAt > 0 && app.createdAt < uploadStartedAt - EARLIER_UPLOAD_MS;
    if (!cameraMissing && !earlier) return '';
    return `⚠️ The repository already held this build and kept its earlier options${cameraMissing ? ' (camera support is off)' : ''}: ` +
      `${passed.join(', ')} from this upload ${passed.length === 1 ? 'does' : 'do'} not apply. Upload it under a new uniqueName, or delete this record first (delete_application), then upload again.`;
  } catch {
    return '';
  }
}

type InstallAnswer = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type InstallOptions = Parameters<typeof installApplication>[1];
/** One install the platform is working on or has answered. `answer` never rejects: a failure is an answer too. */
interface InstallJob { answer: Promise<InstallAnswer>; startedAt: number; settledAt?: number }

/**
 * Installs by what was asked (cloud, build, devices, options). An install can take two or three minutes and some MCP
 * clients give up on a tool call after about a minute: they never saw the result and started the install again while
 * it was still running. So the tool answers early and the same call, repeated, collects the result.
 */
const installJobs = new Map<string, InstallJob>();
/** A settled result nobody collected is dropped after this long. */
const INSTALL_RESULT_KEEP_MS = 10 * 60_000;

/** How long install_application waits before it answers "still running" (INSTALL_ANSWER_AFTER_MS, default 50 s). */
export function installAnswerAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const set = Number(env.INSTALL_ANSWER_AFTER_MS);
  return Number.isFinite(set) && set > 0 ? set : 50_000;
}

/** Tests only: forget installs that are running or not collected. */
export function clearInstallJobsForTests(): void {
  installJobs.clear();
}

function installJobKey(applicationId: number, o: InstallOptions): string {
  const list = (o.devicesList ?? '').split(',').map((d) => d.trim()).filter(Boolean).sort().join(',');
  // The profile too: two profiles of one cloud are two projects, and one must not collect the other's result.
  return [getActiveUrl(), getActiveProfileName(), applicationId, (o.deviceId ?? '').trim(), list, !!o.allDevices, !!o.instrument, !!o.keepData].join('|');
}

function installErrorAnswer(msg: string): InstallAnswer {
  let hint = '';
  if (msg.includes("long parameter 'deviceId' is invalid")) {
    hint = ' — deviceId must be the numeric platform ID (e.g. 12345), not the device serial number. ' +
      'Pass the serial as deviceId and this tool will resolve it, or use list_devices(@serialNumber=\'...\') to look up the ID.';
  } else if (olderSdk(msg) || installFailureAdvice(msg)) {
    // installApplication already added what to do; the generic 400 advice (assign, retry) would contradict it.
  } else if (msg.includes('400')) {
    hint = ' — 400 errors on install usually mean the app is not assigned to the target device\'s project ' +
      '(call assign_app_to_project(projectId, applicationId) and retry), or the device is currently reserved ' +
      '(e.g. by an rdb tunnel or an inspection session — release it first).';
  }
  return { content: [{ type: 'text', text: `Error: ${msg}${hint}` }], isError: true };
}

/**
 * The platform call and everything that follows from its result (what an older-SDK failure teaches, the advice, the
 * note on keeping this build), so it all happens whether or not a caller is still waiting. Never rejects.
 */
async function runInstall(applicationId: number, options: InstallOptions): Promise<InstallAnswer> {
  try {
    const result = await installApplication(applicationId, options);
    const lines = Object.entries(result).map(([device, status]) => `  • Device ${device}: ${status}`);
    const sdk = Object.values(result).map((st) => olderSdk(String(st))).find(Boolean);
    if (sdk) await rememberOlderSdk(applicationId, sdk.needs);
    return {
      content: [{
        type: 'text',
        text: `✅ Install results for app ${applicationId}:\n${lines.join('\n')}${sdk ? `\n${olderSdkAdvice(sdk)}` : await keepThisBuildNote(applicationId)}`,
      }],
    };
  } catch (e) {
    return installErrorAnswer((e as Error).message ?? String(e));
  }
}

export function registerApplicationTools(server: McpServer): void {
  server.tool(
    'list_applications',
    'Lists and searches the app repository. Use nameContains to find apps by name (e.g. "shop", "checkout") without needing a bundle ID or package name. ' +
    'Returns app IDs needed by install_application, assign_app_to_project, and get_application_info. ' +
    'TEST-CREATION NOTE: if this lookup is the first step of creating a test, decide the MODE before going further — ' +
    'autonomous (get_test_boilerplate: specific intent + selectors from source or a session) vs interactive ' +
    '(start_inspection_session: vague intent, "let\'s decide as we go", no source access). If unsure, ask the user which they want. ' +
    'Searches YOUR ACTIVE PROJECT first (install, inspection and exploration run there and fail for apps assigned only elsewhere); ' +
    'only when nothing there matches does it list matches from other projects, and says so. allProjects: true lists every project. ' +
    'Also filterable by platform (ios/android), package name, bundle identifier, file type (apk/ipa/aab), and simulator flag. ' +
    'Covers the full app catalog — browse uploaded applications, or find a specific version of the user’s app.',
    {
      nameContains: z
        .string()
        .optional()
        .describe(
          'Filter by name — partial, case-insensitive match on the display name, package name, bundle identifier, ' +
          'unique name or internal name. E.g. "acme" also finds an app displayed as "Shop" whose package is com.acme.shop. ' +
          'Combine with osType to narrow to a platform.'
        ),
      osType: osTypeLower().optional().describe("Filter by platform: 'ios' or 'android'."),
      packageName: z.string().optional().describe('Filter by Android package name (exact server-side filter).'),
      bundleIdentifier: z.string().optional().describe('Filter by iOS bundle identifier (exact server-side filter).'),
      uniqueName: z.string().optional().describe('Filter by unique name alias.'),
      fileType: z
        .enum(['apk', 'ipa', 'aab', 'zip'])
        .optional()
        .describe("Filter by file type: 'apk', 'ipa', 'aab', or 'zip'."),
      isForSimulator: z.boolean().optional().describe('Filter simulator/emulator builds only.'),
      sortBy: z
        .enum(['applicationName', 'releaseVersion', 'buildVersion', 'createdAt', 'osType', 'fileType'])
        .optional()
        .describe('Sort results by this field (client-side). Default: newest first.'),
      sortOrder: z
        .enum(['asc', 'desc'])
        .optional()
        .default('desc')
        .describe("Sort direction: 'asc' or 'desc'. Default: 'desc' (newest first)."),
      maxResults: z
        .number()
        .optional()
        .default(50)
        .describe('Maximum number of results to return (default: 50, max: 500).'),
      allProjects: z
        .boolean()
        .optional()
        .describe('List matches from every project, not only your active one. Default false: the active project first, other projects only when it has no match.'),
      outputFormat: outputFormatParam,
    },
    async ({ nameContains, osType, packageName, bundleIdentifier, uniqueName, fileType, isForSimulator, sortBy, sortOrder, maxResults, allProjects, outputFormat }) => {
      try {
        let apps = await getApplications({
          osType,
          packageName,
          bundleIdentifier,
          uniqueName,
          fileType,
          isForSimulator,
        });
        if (nameContains) {
          // Display name alone is not enough: the Android ExperiBank demo is "SeeTestDemoApp" by display name and only
          // its package (com.experitest.ExperiBank) carries the name the user knows.
          const q = nameContains.toLowerCase();
          apps = apps.filter(a =>
            [a.applicationName, a.name, a.packageName, a.bundleIdentifier, a.uniqueName].some(v => (v ?? '').toLowerCase().includes(q))
          );
        }
        // Project first: a build in another project cannot be installed, inspected or explored from this one, and the
        // same build often exists in several projects.
        const project = await activeProjectOf();
        const scope = allProjects ? undefined : await projectScope(apps, project);
        if (scope) apps = scope.apps;
        // allProjects under a project role's key answered with that one project's builds (or none) and no word why.
        const access = allProjects ? await getAccessInfo().catch(() => undefined) : undefined;
        const ownProject = project?.name ?? access?.projectName;
        const oneProjectNote = access && isKnownNotCloudAdmin(access.level)
          ? `This key sees one project${ownProject ? ` ("${ownProject}")` : ''}: allProjects lists only its builds.`
          : undefined;
        if (sortBy) {
          apps = [...apps].sort((a, b) => {
            if (sortBy === 'createdAt') {
              const av = a.createdAt ?? 0;
              const bv = b.createdAt ?? 0;
              return sortOrder === 'desc' ? bv - av : av - bv;
            }
            const av = String(a[sortBy as keyof typeof a] ?? '').toLowerCase();
            const bv = String(b[sortBy as keyof typeof b] ?? '').toLowerCase();
            return sortOrder === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
          });
        } else {
          apps = [...apps].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
        }
        const paged = applyMaxResults(apps, maxResults);
        const hidden = project ? paged.items.some((a) => projectsHidden(a, project)) : false;
        const structured: Record<string, unknown> = {
          applications: paged.items.map(a => ({
            id: a.id,
            name: a.applicationName,
            identifier: a.osType === 'IOS' ? (a.bundleIdentifier ?? null) : (a.packageName ?? null),
            osType: a.osType,
            version: a.releaseVersion,
            ...(a.buildVersion != null && a.buildVersion !== '' ? { buildVersion: a.buildVersion } : {}),
            ...(a.uniqueName ? { uniqueName: a.uniqueName } : {}),
            ...(a.osType === 'IOS' && typeof a.isForSimulator === 'boolean' ? { isForSimulator: a.isForSimulator } : {}),
            uploadedAt: appUploadedAt(a),
            // Install/inspection run in the ACTIVE project context — pick a copy
            // assigned to it when several uploads share a name. A project role sees an empty list: left out, see projectsNote.
            ...(project && projectsHidden(a, project) ? {} : { projects: (a.projectsInfo ?? []).map(p => p.name) }),
          })),
          ...(hidden && project ? { projectsNote: HIDDEN_PROJECTS_NOTE(project.name) } : {}),
          ...(scope && { scope: scope.info }),
          ...(oneProjectNote && { allProjectsNote: oneProjectNote }),
          _testCreationGuidance: testCreationGuidance(),
        };
        const storeGuide = paged.total === 0 ? {
            appNotInRepository: true,
            requested: nameContains ?? packageName ?? bundleIdentifier ?? uniqueName ?? null,
            doNotSubstitute:
              'Tell the user this app is not in the repository and ASK how to proceed. Do not search for a look-alike and build against ' +
              'it: a different package with a similar name, a demo banking app, or a matching activity name is not the user\'s app ' +
              '(a shared activity name such as .LoginActivity is not evidence that two apps are the same).',
            suggestion: 'Ask the user if this is a public store app they want to test. If yes, install it directly onto a farm device without needing a repository upload.',
            androidFlow: 'start_inspection_session(no appId) → app_control(action:"deep_link", url:"market://details?id=<packageName>") — the call may report an error even though the Play Store opens on the device; continue → take_inspection_screenshot to verify Play Store opened → find_elements(xpath,"//*[@content-desc=\'Install\']") + tap_element',
            iosFlow: 'start_inspection_session(no appId) → launch_app(packageName:"com.apple.AppStore") — itms-apps:// deep links are not supported on Appium Grid iOS, use launch_app instead → take_inspection_screenshot — if consent/onboarding screen with disabled buttons appears, stop session and use open_mobile_studio for manual interaction → user taps GET (Face ID/Touch ID cannot be automated). iOS numeric App Store ID is in the apps.apple.com URL after /id.',
            iosAuthNote: 'iOS install requires human confirmation (Face ID, Touch ID, or Apple ID password) — cannot be automated. Use open_mobile_studio to hand control to the user for the GET tap.',
            repositoryNote: 'Installing from the store adds the app to that device only. It will not appear in list_applications and cannot be pushed to other devices via install_application.',
        } : undefined;
        if (storeGuide) structured._storeInstallGuidance = storeGuide;
        const humanText = appendTruncationNotice(
          `${scope ? `${scope.info.note}\n\n` : ''}${oneProjectNote ? `${oneProjectNote}\n\n` : ''}${hidden && project ? `${HIDDEN_PROJECTS_NOTE(project.name)}\n\n` : ''}Found ${paged.total} application(s):\n\n${formatApplicationList(paged.items)}` +
          // The steps live here, not in the server instructions: some clients cut those at 4,096 characters and some drop them.
          (storeGuide ? `\n\nAPP NOT IN REPOSITORY: ${storeGuide.doNotSubstitute} ${storeGuide.suggestion}\n` +
            `Android: ${storeGuide.androidFlow}\niOS: ${storeGuide.iosFlow}\n${storeGuide.repositoryNote}` : ''),
          paged
        );
        return respond(outputFormat, withPaging(structured, paged), humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_application_info',
    'Gets full details for a specific app by its numeric ID, including signing configuration, plugins, project assignments, ' +
    'and the launch activity (mainActivity, Android) needed for start_inspection_session and launch_app.',
    {
      applicationId: z.number().describe('The numeric application ID. Use list_applications to find it.'),
      outputFormat: outputFormatParam,
    },
    async ({ applicationId, outputFormat }) => {
      try {
        const app = await getApplicationInfo(applicationId);
        const projectNote = Array.isArray(app.projectsInfo) ? await projectNoteFor(app) : undefined;
        const viewer = Array.isArray(app.projectsInfo) && !app.projectsInfo.length ? await activeProjectOf() : undefined;
        const projectsNote = viewer && projectsHidden(app, viewer) ? HIDDEN_PROJECTS_NOTE(viewer.name) : undefined;
        const humanText = [
          projectNote ? `⚠️  ${projectNote}\n` : '',
          `📦 ${app.applicationName} (ID: ${app.id})`,
          `Platform: ${app.osType}`,
          `Version: ${app.releaseVersion} (build ${app.buildVersion})`,
          `File Type: ${app.fileType.toUpperCase()}`,
          `Package: ${app.packageName ?? app.bundleIdentifier ?? 'N/A'}`,
          app.mainActivity ? `Main Activity: ${app.mainActivity}` : '',
          `Unique Name: ${app.uniqueName ?? 'none'}`,
          `Camera Support: ${app.cameraSupport}`,
          `Network Capture: ${app.networkCaptureSupport}`,
          `For Simulator: ${app.isForSimulator}`,
          `Can Delete: ${app.canDelete}`,
          `Uploaded: ${appUploadedAt(app)}`,
          app.plugins && app.plugins.length > 0
            ? `Plugins: ${app.plugins.map((p) => `${p.name} (${p.uuid})`).join(', ')}`
            : '',
          app.projectsInfo && app.projectsInfo.length > 0
            ? `Projects: ${app.projectsInfo.map((p) => `${p.name} (${p.id})`).join(', ')}`
            : projectsNote ?? '',
        ]
          .filter(Boolean)
          .join('\n');
        return respond(outputFormat, { ...(projectNote && { projectWarning: projectNote }), ...app, ...(projectsNote && { projectsNote }), _testCreationGuidance: testCreationGuidance() }, humanText);
      } catch (e) {
        const msg = (e as Error).message;
        // The platform answers 403 "does not exist" both for a deleted build and, to a project-level key, for a build of
        // another project: only a Cloud Admin key can call it deleted (src/utils/missing-build.ts).
        const why = /does not exist/i.test(msg)
          ? `${/[.!?]$/.test(msg.trim()) ? '' : '.'} ${await missingBuildText(applicationId, msg, 'application')} find_latest_application or list_applications by package name finds the current build.`
          : '';
        return { content: [{ type: 'text', text: `Error: ${msg}${why}` }], isError: true };
      }
    }
  );

  server.tool(
    'upload_application_file',
    'Uploads an app binary (APK, IPA, AAB) from a local file path visible to the MCP server process.' +
    (getDeploymentMode() === 'local'
      ? ' This server runs locally via the npm package, so a normal path on your own machine (e.g. "C:\\Downloads\\app.apk" or "/Users/you/Downloads/app.apk") works directly.'
      : ' IMPORTANT: the MCP server runs in Docker — host machine paths (e.g. C:\\AppSec\\app.apk) are NOT accessible unless the directory is volume-mounted into the container. Mount the directory when starting the container (e.g. -v /host/apk-dir:/uploads) and pass the in-container path (e.g. /uploads/app.apk). If mounting is not possible, use upload_application_from_url instead with a direct artifact URL.'),
    {
      filePath: z.string().describe(
        getDeploymentMode() === 'local'
          ? 'Absolute path to the binary on your own machine. Example: "C:\\Downloads\\MyApp.apk" or "/Users/you/Downloads/MyApp.apk".'
          : 'Absolute path inside the MCP container (not the host path). Volume-mount the directory first. Example: /uploads/MyApp.apk'
      ),
      uniqueName: z.string().optional().describe('A short unique alias for this app (optional).'),
      camera: z.boolean().optional().describe('Camera support: inject_camera_image needs it.'),
      touchId: z.boolean().optional().describe('Biometric mocking (Touch ID / Face ID on iOS, fingerprint on Android): mock_authentication needs it.'),
      project: z.string().optional().describe('Project name to assign the app to. Cloud Admin only — project keys upload to their assigned project; this param is ignored.'),
      uuid: z.string().optional().describe('iOS provisioning profile UUID for signing.'),
      fixKeychainAccess: z.boolean().optional().describe('Fix keychain access for iOS.'),
      allowResign: z.boolean().optional().describe('Allow app re-signing for iOS.'),
      signPlugins: z.boolean().optional().describe('Sign app plugins/extensions for iOS.'),
      installMDM: z.boolean().optional().describe('Install via MDM for iOS.'),
      installAttributesMDM: z
        .string()
        .optional()
        .describe('MDM installation attributes as JSON string.'),
      autoTrustEnterpriseDeveloper: z
        .boolean()
        .optional()
        .describe('Auto-trust enterprise developer for iOS.'),
      keystorePassword: z.string().optional().describe('Keystore password for Android custom signing.'),
      keyAlias: z.string().optional().describe('Key alias for Android custom signing.'),
      keyPassword: z.string().optional().describe('Key password for Android custom signing.'),
      networkCaptureSupport: z.boolean().optional().describe('Enable network capture for Android.'),
    },
    async (params) => {
      const { filePath, installAttributesMDM, ...rest } = params;

      // Detect host-machine paths that are unreachable inside the Docker container.
      // Running locally via the npm package, the server's filesystem IS the host
      // machine's — these paths are exactly what's expected, so skip the check.
      const isWindowsHostPath = /^[A-Za-z]:[\\\/]/.test(filePath);
      const isHostHomePath = /^\/(Users|home|root)\//.test(filePath);
      if (getDeploymentMode() !== 'local' && (isWindowsHostPath || isHostHomePath)) {
        return {
          content: [{ type: 'text', text: JSON.stringify({
            error: 'HOST_PATH_UNREACHABLE',
            message: `The path '${filePath}' looks like a host machine path. The MCP server runs inside Docker and cannot access host filesystem paths unless the directory is volume-mounted into the container. ` +
              `Options: (1) Use upload_application_from_url with a publicly reachable artifact URL. ` +
              `(2) Mount the directory when starting the container: -v /host/apk-dir:/uploads, then pass /uploads/app.apk as the path.`,
          }) }],
          isError: true,
        };
      }

      const inputErr = validateInputPath(filePath);
      if (inputErr) return { content: [{ type: 'text', text: `Error: ${inputErr}` }], isError: true };

      try {
        const uploadParams = {
          ...rest,
          installAttributesMDM: installAttributesMDM
            ? (JSON.parse(installAttributesMDM) as Record<string, unknown>)
            : undefined,
        };
        const startedAt = Date.now();
        const heldBefore = await heldBeforeUpload(rest);
        const result = await uploadApplication(filePath, uploadParams);
        const text = [
          result.created ? '✅ Application uploaded successfully.' : '✅ Application updated (existing version replaced).',
          `App ID: ${result.id}`,
          result.name ? `Name: ${result.name}` : '',
          result.buildVersion ? `Build Version: ${result.buildVersion}` : '',
          result.releaseVersion ? `Release Version: ${result.releaseVersion}` : '',
          await keptOptionsNote(result.id, rest, startedAt, heldBefore),
        ]
          .filter(Boolean)
          .join('\n');
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'upload_application_from_url',
    'Uploads an app by having the Digital.ai platform fetch it from a URL. Ideal for CI/CD artifact servers. IMPORTANT: the URL must be a direct, stable, publicly reachable artifact URL — the platform fetches it server-side. Redirecting URLs (e.g. APKPure links, GitHub "latest" release assets, short URLs) and URLs that require authentication or cookies are likely to fail with a 400 validation error. Use a permanent direct download link from your artifact storage (Nexus, Artifactory, S3, Azure Blobs, etc.). Same signing options as upload_application_file.',
    {
      url: z.string().describe('Direct, stable artifact URL reachable by the Digital.ai platform server. Must not redirect or require authentication.'),
      uniqueName: z.string().optional().describe('A short unique alias for this app.'),
      camera: z.boolean().optional().describe('Camera support: inject_camera_image needs it.'),
      touchId: z.boolean().optional().describe('Biometric mocking (Touch ID / Face ID on iOS, fingerprint on Android): mock_authentication needs it.'),
      project: z.string().optional().describe('Project name to assign the app to. Cloud Admin only — project keys upload to their assigned project; this param is ignored.'),
      uuid: z.string().optional().describe('iOS provisioning profile UUID.'),
      fixKeychainAccess: z.boolean().optional().describe('Fix keychain access (iOS).'),
      allowResign: z.boolean().optional().describe('Allow re-signing (iOS).'),
      signPlugins: z.boolean().optional().describe('Sign plugins (iOS).'),
      installMDM: z.boolean().optional().describe('Install via MDM (iOS).'),
      autoTrustEnterpriseDeveloper: z.boolean().optional().describe('Auto-trust enterprise developer (iOS).'),
      networkCaptureSupport: z.boolean().optional().describe('Network capture support (Android).'),
    },
    async ({ url, ...rest }) => {
      try {
        const startedAt = Date.now();
        const heldBefore = await heldBeforeUpload(rest);
        const result = await uploadApplicationFromUrl(url, rest);
        const text = [
          result.created ? '✅ Application fetched and uploaded.' : '✅ Application updated from URL.',
          `App ID: ${result.id}`,
          result.name ? `Name: ${result.name}` : '',
          result.buildVersion ? `Build: ${result.buildVersion}` : '',
          await keptOptionsNote(result.id, rest, startedAt, heldBefore),
        ]
          .filter(Boolean)
          .join('\n');
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        const msg = (e as Error).message;
        if (msg.includes('[400]')) {
          return {
            content: [{
              type: 'text',
              text: `Error: URL upload rejected by platform (400 validation error).\n\n` +
                `Common causes:\n` +
                `  • Redirecting URL — the platform fetches server-side and does not follow redirects. Use a permanent direct download link.\n` +
                `  • Authentication required — URLs that need cookies, tokens, or login cannot be fetched by the platform.\n` +
                `  • Unsupported file type — only APK, IPA, AAB, and ZIP are accepted.\n` +
                `  • URL not reachable from the platform server — verify the artifact URL is publicly accessible.\n\n` +
                `Tested URL: ${url}\n\n` +
                `If you cannot provide a direct artifact URL, use upload_application_file with a volume-mounted local path instead.`,
            }],
            isError: true,
          };
        }
        return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_application_upload_command',
    'Generates a ready-to-run curl or PowerShell command for uploading an app binary directly from the user\'s local machine to the Digital.ai platform. ' +
    'The MCP server itself does not handle the binary — the user runs the generated command locally so the file never passes through the container. ' +
    commandGeneratorNotice('upload_application_file', 'upload') + '\n\n' +
    'WARNING: The generated command embeds the active access key in plaintext. ' +
    'Instruct the user to run it immediately and not save or share the output.',
    {
      localFilePath: z.string().describe(
        'Full path to the binary on the user\'s local machine, used verbatim in the generated command. ' +
        'Examples: "C:\\\\Downloads\\\\MyApp.apk" (Windows), "/Users/you/Downloads/MyApp.ipa" (macOS).'
      ),
      localPlatform: z.enum(['windows', 'macos', 'linux']).describe(
        'Platform of the machine where the command will be run. ' + localPlatformParamNotice()
      ),
      uniqueName: z.string().optional().describe('Short unique alias to assign to the uploaded app.'),
      project: z.string().optional().describe(
        'Project name to assign the app to. Cloud Admin only — project keys upload to their assigned project; this param is ignored.'
      ),
      camera: z.boolean().optional().describe('Camera support: inject_camera_image needs it.'),
      touchId: z.boolean().optional().describe('Biometric mocking (Touch ID / Face ID on iOS, fingerprint on Android): mock_authentication needs it.'),
      uuid: z.string().optional().describe('iOS provisioning profile UUID for signing.'),
      fixKeychainAccess: z.boolean().optional().describe('Fix keychain access for iOS.'),
      allowResign: z.boolean().optional().describe('Allow app re-signing for iOS.'),
      signPlugins: z.boolean().optional().describe('Sign app plugins/extensions for iOS.'),
      installMDM: z.boolean().optional().describe('Install via MDM (iOS).'),
      autoTrustEnterpriseDeveloper: z.boolean().optional().describe('Auto-trust enterprise developer (iOS).'),
      keystorePassword: z.string().optional().describe('Keystore password for Android custom signing. Will appear in plaintext in the generated command.'),
      keyAlias: z.string().optional().describe('Key alias for Android custom signing.'),
      keyPassword: z.string().optional().describe('Key password for Android custom signing. Will appear in plaintext in the generated command.'),
      networkCaptureSupport: z.boolean().optional().describe('Enable network capture for Android.'),
      outputFormat: outputFormatParam,
    },
    async ({
      localFilePath, localPlatform, uniqueName, project, camera, touchId, uuid,
      fixKeychainAccess, allowResign, signPlugins, installMDM, autoTrustEnterpriseDeveloper,
      keystorePassword, keyAlias, keyPassword, networkCaptureSupport, outputFormat,
    }) => {
      const accessKey = getActiveAccessKey();
      const baseUrl = getActiveUrl();
      // Header scheme only (how the credential is presented) — NOT a privilege check.
      const bearerOnly = getActiveAuthScheme() === 'bearer';
      const isWindows = localPlatform === 'windows';
      const endpoint = `${baseUrl}/api/v1/applications/new`;

      // Collect optional form fields in declaration order (mirrors upload_application_file)
      const fields: [string, string][] = [];
      if (uniqueName) fields.push(['uniqueName', uniqueName]);
      if (camera !== undefined) fields.push(['camera', String(camera)]);
      if (touchId !== undefined) fields.push(['touchId', String(touchId)]);
      if (project) fields.push(['project', project]);
      if (uuid) fields.push(['uuid', uuid]);
      if (fixKeychainAccess !== undefined) fields.push(['fixKeychainAccess', String(fixKeychainAccess)]);
      if (allowResign !== undefined) fields.push(['allowResign', String(allowResign)]);
      if (signPlugins !== undefined) fields.push(['signPlugins', String(signPlugins)]);
      if (installMDM !== undefined) fields.push(['installMDM', String(installMDM)]);
      if (autoTrustEnterpriseDeveloper !== undefined) fields.push(['autoTrustEnterpriseDeveloper', String(autoTrustEnterpriseDeveloper)]);
      if (keystorePassword) fields.push(['keystorePassword', keystorePassword]);
      if (keyAlias) fields.push(['keyAlias', keyAlias]);
      if (keyPassword) fields.push(['keyPassword', keyPassword]);
      if (networkCaptureSupport !== undefined) fields.push(['networkCaptureSupport', String(networkCaptureSupport)]);

      // curl — works on macOS, Linux, Git Bash, and WSL
      const curlFilePath = localFilePath.replace(/\\/g, '/');
      const curlLines: string[] = ['curl -X POST \\'];
      if (bearerOnly) {
        curlLines.push(`  -H "Authorization: Bearer ${accessKey}" \\`);
      } else {
        curlLines.push(`  -H "X-API-KEY: ${accessKey}" \\`);
        curlLines.push(`  -H "Authorization: Bearer ${accessKey}" \\`);
      }
      curlLines.push(`  -F "file=@${curlFilePath}" \\`);
      for (const [k, v] of fields) curlLines.push(`  -F "${k}=${v}" \\`);
      curlLines.push(`  "${endpoint}"`);
      const curlCommand = curlLines.join('\n');

      // PowerShell (Invoke-RestMethod) — Windows native
      const psLines: string[] = [];
      psLines.push('$headers = @{');
      if (bearerOnly) {
        psLines.push(`    "Authorization" = "Bearer ${accessKey}"`);
      } else {
        psLines.push(`    "X-API-KEY"     = "${accessKey}"`);
        psLines.push(`    "Authorization" = "Bearer ${accessKey}"`);
      }
      psLines.push('}');
      psLines.push('$form = @{');
      psLines.push(`    "file" = Get-Item "${localFilePath}"`);
      for (const [k, v] of fields) psLines.push(`    "${k}" = "${v}"`);
      psLines.push('}');
      psLines.push(`Invoke-RestMethod -Uri "${endpoint}" \``);
      psLines.push('    -Method POST `');
      psLines.push('    -Headers $headers `');
      psLines.push('    -Form $form');
      const psCommand = psLines.join('\n');

      // Build human-readable output
      const lines: string[] = [];
      lines.push('⚠️  WARNING: The commands below embed your access key in plaintext.');
      lines.push('   Run immediately — do not save, share, or commit this output.');
      lines.push('');

      // Privilege claim — from the API-derived level, not the key format. CACHE ONLY: this is a command
      // generator the user reaches for when the server may be unreachable, so it must never block on a probe.
      const knownLevel = peekActiveAccessInfo();
      if (project && knownLevel && isKnownNotCloudAdmin(knownLevel.level)) {
        lines.push('⚠️  NOTE: The "project" field requires Cloud Admin access. The active credential is project-level —');
        lines.push('   the platform will ignore "project" and upload to your default project.');
        lines.push('   To target a specific project: switch_environment("<admin-profile>") → re-run → switch back.');
        lines.push('');
      }

      if (isWindows) {
        lines.push('─── Git Bash / WSL / macOS curl ─────────────────────────────────');
        lines.push('');
        lines.push('```bash');
        lines.push(curlCommand);
        lines.push('```');
        lines.push('');
        lines.push('─── PowerShell (Invoke-RestMethod) ──────────────────────────────');
        lines.push('');
        lines.push('```powershell');
        lines.push(psCommand);
        lines.push('```');
      } else {
        lines.push('```bash');
        lines.push(curlCommand);
        lines.push('```');
      }

      return respond(outputFormat, { endpoint, curlCommand, psCommand: isWindows ? psCommand : null, credentialWarning: PLAINTEXT_KEY_WARNING }, lines.join('\n'));
    }
  );

  server.tool(
    'delete_application',
    'Permanently removes an app from the repository. Any test scripts using this app may break. Requires confirmDeletion: true.',
    {
      applicationId: z.number().describe('The numeric application ID to delete.'),
      confirmDeletion: z
        .boolean()
        .describe('Must be true to confirm this destructive, irreversible operation. No changes are made without this.'),
    },
    async ({ applicationId, confirmDeletion }) => {
      const guard = checkDestructiveGuard(confirmDeletion, `Delete application ${applicationId}`);
      if (guard) return { content: [{ type: 'text', text: guard }] };
      try {
        await deleteApplication(applicationId);
        return {
          content: [
            { type: 'text', text: `✅ Application ${applicationId} permanently deleted.` },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'update_application_plugins',
    "Updates the signing profiles (provisioning profiles) assigned to iOS app extensions/plugins. Use 'Auto' as the UUID to use the default profile. iOS only.",
    {
      applicationId: z.number().describe('The numeric iOS application ID.'),
      plugins: z
        .array(
          z.object({
            name: z.string().describe('Name of the plugin/extension.'),
            uuid: z.string().describe("Provisioning profile UUID, or 'Auto' for default."),
          })
        )
        .describe("List of plugins with their signing profile UUIDs. Use 'Auto' for the default profile."),
    },
    async ({ applicationId, plugins }) => {
      try {
        const result = await updateApplicationPlugins(applicationId, plugins);
        const lines = result.map((p) => `  • ${p.name}: ${p.uuid}`);
        return {
          content: [
            {
              type: 'text',
              text: `✅ App ${applicationId} plugins updated:\n${lines.join('\n')}`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'install_application',
    'Installs an app on one or more devices. The device(s) must be available and not reserved. ' +
    'IMPORTANT: If you plan to use get_remote_debug_command, install the app FIRST — installation fails ' +
    'while a device is reserved via an rdb tunnel. ' +
    'PREREQUISITE: The app must be assigned to a project that contains the target device. ' +
    'If you get a 400 error, call assign_app_to_project(projectId, applicationId) first, then retry. ' +
    'For Android, use keepData: true to upgrade the app without losing existing app data. ' +
    'A long install answers "still running" after about 50 s: call again with the same arguments to get the result (no second install is started).',
    {
      applicationId: z.number().describe('The numeric application ID.'),
      deviceId: z.string().optional().describe('Single device to install on — numeric platform ID, serial number/UDID, or unambiguous device name. Serials are resolved to the numeric ID automatically.'),
      devicesList: z
        .string()
        .optional()
        .describe('Comma-separated list of numeric device IDs (e.g. "8,235,54").'),
      allDevices: z
        .boolean()
        .optional()
        .describe('Install on all available matching devices.'),
      instrument: z.boolean().optional().default(false).describe('Instrument the app during install.'),
      keepData: z
        .boolean()
        .optional()
        .default(false)
        .describe('Keep existing app data during install (Android only).'),
    },
    async ({ applicationId, deviceId, devicesList, allDevices, instrument, keepData }) => {
      try {
        if (!deviceId && !devicesList && !allDevices) {
          return {
            content: [
              {
                type: 'text',
                text: 'Error: You must specify at least one of: deviceId, devicesList, or allDevices: true.',
              },
            ],
            isError: true,
          };
        }
        // The install endpoint requires the numeric platform ID — resolve serials/UDIDs/names.
        let resolvedDeviceId = deviceId;
        if (deviceId && !/^\d+$/.test(deviceId.trim())) {
          const resolved = await resolveDevice(deviceId);
          resolvedDeviceId = resolved.id;
        }
        // A build an earlier install showed to need a newer Android: the same failed install is not paid for again.
        const learned = resolvedDeviceId && !devicesList && !allDevices ? learnedMinSdk(getActiveUrl(), applicationId) : undefined;
        if (learned) {
          // A device whose record or version cannot be read is not refused: the platform decides.
          const device = await getAllDevices().then((l) => l.find((d) => String(d.id) === String(resolvedDeviceId).trim())).catch(() => undefined);
          if (device && /android/i.test(device.deviceOs ?? '') && androidBelowSdk(device.osVersion, learned.sdk)) {
            const major = queryVersionOfSdk(learned.sdk)?.major;
            const note = learnedMinSdkNote(learned);
            return {
              content: [{
                type: 'text',
                text: `Not installed: ${note}; ${device.deviceName} has Android ${device.osVersion}. ` +
                  `Pick a newer device (find_available_device with applicationId ${applicationId}${major ? ` or osVersion "${major}"` : ''}), ` +
                  'or install an older build of the app that supports this device.',
              }],
              isError: true,
            };
          }
        }
        // The same install still running, or settled and not collected yet, is joined: a repeat call never starts a second one.
        const now = Date.now();
        for (const [k, j] of installJobs) if (j.settledAt && now - j.settledAt > INSTALL_RESULT_KEEP_MS) installJobs.delete(k);
        const options = { deviceId: resolvedDeviceId, devicesList, allDevices, instrument, keepData };
        const key = installJobKey(applicationId, options);
        let job = installJobs.get(key);
        const joined = !!job;
        if (!job) {
          const started: InstallJob = { answer: runInstall(applicationId, options), startedAt: now };
          void started.answer.then(() => { started.settledAt = Date.now(); });
          installJobs.set(key, started);
          job = started;
        }
        let timer: NodeJS.Timeout | undefined;
        const waited = new Promise<null>((r) => { timer = setTimeout(() => r(null), installAnswerAfterMs()); });
        const answer = await Promise.race([job.answer, waited]);
        clearTimeout(timer);
        if (answer) {
          // Handed over once: the next same call is a new install.
          if (installJobs.get(key) === job) installJobs.delete(key);
          if (!joined) return answer;
          // A result an earlier call started: said, so a call meant as a NEW install (the result was never collected)
          // is not read as one that just ran.
          const ago = Math.max(1, Math.round((Date.now() - job.startedAt) / 1000));
          const note = `This is the result of the install an earlier call started ${ago} s ago; nothing was installed by this call. The same call again starts a new install.`;
          return { ...answer, content: [...answer.content, { type: 'text' as const, text: note }] };
        }
        const where = deviceId ? `device ${deviceId}` : devicesList ? `devices ${devicesList}` : 'all matching devices';
        return {
          content: [{
            type: 'text',
            text: `⏳ The install of app ${applicationId} is still running on ${where}. Call install_application again with the same ` +
              'arguments in about 30 s to get the result. Do not start it on another device meanwhile.',
          }],
        };
      } catch (e) {
        return installErrorAnswer((e as Error).message ?? String(e));
      }
    }
  );

  server.tool(
    'uninstall_application',
    'Uninstalls an app from one or more devices. App data on the device is lost. Requires confirmDeletion: true.',
    {
      applicationId: z.number().describe('The numeric application ID.'),
      deviceId: z.string().optional().describe('Single device ID.'),
      devicesList: z.string().optional().describe('Comma-separated device IDs.'),
      allDevices: z.boolean().optional().describe('Uninstall from all devices.'),
      confirmDeletion: z
        .boolean()
        .optional()
        .describe('Must be true to confirm this destructive operation. No changes are made without this.'),
    },
    async ({ applicationId, deviceId, devicesList, allDevices, confirmDeletion }) => {
      try {
        if (!deviceId && !devicesList && !allDevices) {
          return {
            content: [
              {
                type: 'text',
                text: 'Error: You must specify at least one of: deviceId, devicesList, or allDevices: true.',
              },
            ],
            isError: true,
          };
        }
        const target = allDevices ? 'ALL devices' : devicesList ? `devices ${devicesList}` : `device ${deviceId}`;
        const guard = checkDestructiveGuard(confirmDeletion, `Uninstall application ${applicationId} from ${target}`);
        if (guard) return { content: [{ type: 'text', text: guard }] };
        const result = await uninstallApplication(applicationId, {
          deviceId,
          devicesList,
          allDevices,
        });
        const lines = Object.entries(result).map(([device, status]) => `  • Device ${device}: ${status}`);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Uninstall results for app ${applicationId}:\n${lines.join('\n')}`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'uninstall_application_by_package',
    'Uninstalls an app from a single device using the package name (Android) or bundle ID (iOS), without needing the app\'s numeric ID. App data on the device is lost. Requires confirmDeletion: true.',
    {
      deviceId: z.string().describe('The numeric device ID.'),
      packageName: z
        .string()
        .describe('Android package name (e.g. com.mycompany.app) or iOS bundle identifier.'),
      confirmDeletion: z
        .boolean()
        .optional()
        .describe('Must be true to confirm this destructive operation. No changes are made without this.'),
    },
    async ({ deviceId, packageName, confirmDeletion }) => {
      try {
        const guard = checkDestructiveGuard(confirmDeletion, `Uninstall "${packageName}" from device ${deviceId}`);
        if (guard) return { content: [{ type: 'text', text: guard }] };
        await uninstallApplicationByPackage(deviceId, packageName);
        return {
          content: [
            {
              type: 'text',
              text: `✅ App "${packageName}" uninstalled from device ${deviceId}.`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'uninstall_application_by_package_from_devices',
    'Uninstalls an app from multiple devices at once using the package name or bundle ID. App data on the devices is lost. Requires confirmDeletion: true.',
    {
      devicesList: z
        .string()
        .describe('Comma-separated device IDs, e.g. "8,235,54".'),
      packageName: z
        .string()
        .describe('Android package name or iOS bundle identifier.'),
      confirmDeletion: z
        .boolean()
        .optional()
        .describe('Must be true to confirm this destructive operation. No changes are made without this.'),
    },
    async ({ devicesList, packageName, confirmDeletion }) => {
      try {
        const guard = checkDestructiveGuard(confirmDeletion, `Uninstall "${packageName}" from devices ${devicesList}`);
        if (guard) return { content: [{ type: 'text', text: guard }] };
        await uninstallApplicationByPackageFromDevices(devicesList, packageName);
        return {
          content: [
            {
              type: 'text',
              text: `✅ App "${packageName}" uninstall command sent to devices: ${devicesList}`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'find_latest_application',
    'Finds the most recently uploaded version of an app. ' +
    'Search by appName (partial, case-insensitive — e.g. "checkout") without needing the bundle ID or package name. ' +
    'Or search by bundleIdentifier (iOS) or packageName (Android) for exact matching. ' +
    'osType is optional when searching by appName; omit it to search across all platforms. ' +
    'PROJECT-AWARE: when several uploads match, the newest one assigned to your ACTIVE project is preferred ' +
    '(install/session run in the active project context — an app assigned only to another project will fail there). ' +
    'The response lists each app\'s project assignments; heed the projectWarning if present. ' +
    'Returns the app ID needed by assign_app_to_project. ' +
    'Use it to find the newest build of the user’s app before installing or assigning it.',
    {
      appName: z
        .string()
        .optional()
        .describe(
          'Find by app name — partial, case-insensitive match. E.g. "checkout" finds the latest upload whose name contains "checkout". ' +
          'Use this when you do not know the bundle identifier or package name.'
        ),
      osType: osTypeLower().optional().describe("Platform: 'ios' or 'android'. Optional when searching by appName alone."),
      packageName: z
        .string()
        .optional()
        .describe('Android package name (e.g. com.mycompany.app). Exact server-side filter.'),
      bundleIdentifier: z
        .string()
        .optional()
        .describe('iOS bundle identifier (e.g. com.mycompany.app). Exact server-side filter.'),
      outputFormat: outputFormatParam,
    },
    async ({ appName, osType, packageName, bundleIdentifier, outputFormat }) => {
      try {
        // Guard against mis-named parameters (e.g. name= / os=): with no criteria
        // this tool would otherwise "find" the newest app in the entire catalog.
        if (!appName && !packageName && !bundleIdentifier) {
          return {
            content: [{
              type: 'text',
              text: 'Error: provide at least one search criterion — appName (partial match), packageName (Android), or bundleIdentifier (iOS). ' +
                'Parameter names matter: use appName (not "name") and osType (not "os").',
            }],
            isError: true,
          };
        }

        let apps = await getApplications({ osType, packageName, bundleIdentifier });
        if (appName) {
          const q = appName.toLowerCase();
          apps = apps.filter(a => a.applicationName.toLowerCase().includes(q));
        }
        if (apps.length === 0) {
          return respond(outputFormat, { found: false }, 'No applications found matching your criteria.');
        }
        const sorted = apps.sort((a, b) => b.createdAt - a.createdAt);

        // Prefer the newest upload assigned to the ACTIVE project — install and
        // inspection sessions run in the active project context, so a copy that
        // only lives in another project will fail there.
        const project = await activeProjectOf();
        const activeProject = project ? { id: project.id, name: project.name } : undefined;
        const inActiveProject = project ? sorted.filter(a => inProject(a, project)) : [];
        const latest = inActiveProject[0] ?? sorted[0];
        const preferredOverNewer = inActiveProject[0] != null && inActiveProject[0].id !== sorted[0].id;
        const latestHidden = !!project && projectsHidden(latest, project);
        const projectWarning =
          project && !inProject(latest, project)
            ? `App ${latest.id} is NOT assigned to your active project "${project.name}" — install and inspection sessions will fail there. ` +
              `Assign it first (assign_app_to_project) or switch to a project that has it: ${(latest.projectsInfo ?? []).map(p => p.name).join(', ') || '(none)'}.`
            : undefined;

        // Build the ready-to-use `app` capability string for Appium
        let appCapabilityString: string | undefined;
        if (latest.uniqueName) {
          appCapabilityString = `cloud:${latest.uniqueName}`;
        } else if (latest.packageName) {
          appCapabilityString = `cloud:${latest.packageName}`;
        } else if (latest.bundleIdentifier) {
          appCapabilityString = `cloud:${latest.bundleIdentifier}`;
        }

        const structured = {
          ...latest,
          appCapabilityString,
          activeProject,
          ...(projectWarning && { projectWarning }),
          ...(latestHidden && project ? { projectsNote: HIDDEN_PROJECTS_NOTE(project.name) } : {}),
        };

        const humanText = [
          `📦 Latest: ${latest.applicationName}`,
          `ID: ${latest.id}`,
          `Version: ${latest.releaseVersion} (build ${latest.buildVersion})`,
          `File Type: ${latest.fileType.toUpperCase()}`,
          `Package: ${latest.packageName ?? latest.bundleIdentifier ?? 'N/A'}`,
          `Uploaded: ${appUploadedAt(latest)}`,
          `Unique Name: ${latest.uniqueName ?? 'none'}`,
          latestHidden && project ? HIDDEN_PROJECTS_NOTE(project.name) : `Projects: ${(latest.projectsInfo ?? []).map(p => p.name).join(', ') || '(none)'}`,
          appCapabilityString ? `App Capability: ${appCapabilityString}` : '',
          preferredOverNewer
            ? `\nNote: a newer upload exists (ID ${sorted[0].id}, ${appUploadedAt(sorted[0])}) but is not assigned to your active project "${activeProject?.name}" — returned the newest copy that is.`
            : '',
          projectWarning ? `\n⚠️  ${projectWarning}` : '',
          apps.length > 1
            ? `\nNote: ${apps.length - 1} other matching upload(s) in the repository.`
            : '',
        ]
          .filter(Boolean)
          .join('\n');
        return respond(outputFormat, structured, humanText);
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'extract_app_language_files',
    'Downloads the localization/language files from an app as a ZIP archive. Useful for reviewing or auditing app translations. APK and IPA only.' + serverFsDownloadNotice(),
    {
      applicationId: z.number().describe('The numeric application ID (APK or IPA only).'),
      localPath: z.string().describe(serverFsOutputParam()),
    },
    async ({ applicationId, localPath }) => {
      const pathErr = validateOutputPath(localPath);
      if (pathErr) return { content: [{ type: 'text', text: `Error: ${pathErr}` }], isError: true };
      try {
        await extractLanguageFiles(applicationId, localPath);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Language files for app ${applicationId} extracted to: ${localPath}`,
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_app_language_files_download_command',
    'Generates a ready-to-run curl or PowerShell command for downloading an app\'s localization/language-file ZIP directly to the user\'s local machine. ' +
    commandGeneratorNotice('extract_app_language_files', 'download') + ' APK and IPA only.\n\n' +
    'WARNING: The generated command embeds the active access key in plaintext. Instruct the user to run it immediately and not save or share the output.',
    {
      applicationId: z.number().describe('The numeric application ID (APK or IPA only).'),
      localPath: z.string().optional().default('language-files.zip').describe('Path on the user\'s local machine to save the ZIP. Default: "language-files.zip".'),
      localPlatform: z.enum(['windows', 'macos', 'linux']).describe('Platform of the machine that will run the command. ' + localPlatformParamNotice()),
      outputFormat: outputFormatParam,
    },
    async ({ applicationId, localPath, localPlatform, outputFormat }) => {
      const result = buildDownloadCommand({ path: `/api/v1/applications/${applicationId}/language-file`, localPath: localPath ?? 'language-files.zip', localPlatform });
      return respond(outputFormat, commandPayload(result), result.humanText);
    }
  );

  // ─── bulk_install_to_group ────────────────────────────────────────────────

  server.tool(
    'bulk_install_to_group',
    'Install an app on every device in a device group in a single call. Replaces the tedious one-device-at-a-time workflow when setting up a test run. Reports per-device success/failure so you can see which devices had problems.',
    {
      applicationId: z
        .number()
        .int()
        .describe('Numeric application ID to install. Use list_applications to find it.'),
      deviceGroupId: z
        .string()
        .describe('Device group ID whose devices will receive the app. Use list_device_groups to find it.'),
      instrument: z
        .boolean()
        .optional()
        .describe('If true, the app is instrumented for test automation. Default: false.'),
      keepData: z
        .boolean()
        .optional()
        .describe('If true, existing app data is preserved on reinstall. Default: false.'),
    },
    async ({ applicationId, deviceGroupId, instrument, keepData }) => {
      try {
        const devices = await getDevicesInDeviceGroup(deviceGroupId);

        if (devices.length === 0) {
          return { content: [{ type: 'text', text: `Device group ${deviceGroupId} has no devices.` }] };
        }

        const results: string[] = [`Installing app ${applicationId} on ${devices.length} device(s) in group ${deviceGroupId}:\n`];

        for (const device of devices) {
          try {
            await installApplication(applicationId, {
              deviceId: device.id,
              instrument: instrument ?? false,
              keepData: keepData ?? false,
            });
            results.push(`  ✅ ${device.deviceName} (ID: ${device.id})`);
          } catch (err) {
            results.push(`  ❌ ${device.deviceName} (ID: ${device.id}) — ${(err as Error).message}`);
          }
        }

        const succeeded = results.filter((l) => l.includes('✅')).length;
        const failed = results.filter((l) => l.includes('❌')).length;
        results.push(`\nDone: ${succeeded} succeeded, ${failed} failed.`);

        return { content: [{ type: 'text', text: results.join('\n') }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );
}
