/**
 * Which repository build a session's `app` reference installs.
 *
 * `cloud:<package>` (with or without an activity) installs the NEWEST upload of the package; `cloud:uniqueName=<name>`
 * installs exactly that build. Two things need the answer before the session starts:
 *  - the Appium Grid ignores `digitalai:appReleaseVersion` / `appBuildVersion` (a release version no build has still
 *    started a session there, with the newest upload), so a version pin is turned into the build's unique name here;
 *  - a build whose minimum Android is known from an earlier failed install (src/utils/app-min-sdk.ts) narrows the
 *    default device query.
 */
import type { Application } from '../types/digital-ai.js';
import { getApplications } from './applications.js';

export interface CloudAppRef {
  kind: 'package' | 'uniqueName';
  /** Package name (Android) or bundle id (iOS) for kind "package". */
  id?: string;
  activity?: string;
  uniqueName?: string;
}

/** Reads `cloud:<package>[/<activity>]` and `cloud:uniqueName=<name>`; anything else (a URL, a path) is undefined. */
export function parseCloudAppRef(app: string | undefined): CloudAppRef | undefined {
  if (!app) return undefined;
  const byName = /^cloud:uniqueName=(.+)$/i.exec(app.trim());
  if (byName) return { kind: 'uniqueName', uniqueName: byName[1].trim() };
  const byId = /^cloud:([A-Za-z][\w.-]*)(?:\/([\w.$]+))?$/.exec(app.trim());
  if (byId && byId[1].includes('.')) return { kind: 'package', id: byId[1], ...(byId[2] ? { activity: byId[2] } : {}) };
  return undefined;
}

/**
 * The active project's builds for a reference, newest upload first. Undefined when the repository cannot be read: the
 * caller then changes nothing. A record without project assignments cannot be scoped (project-role keys get every
 * record with an empty project list although the list is already their project's), so it counts as this project's.
 */
export async function buildsForRef(platform: 'android' | 'ios', ref: CloudAppRef, activeProjectId: number | undefined): Promise<Application[] | undefined> {
  try {
    const os = platform === 'android' ? 'ANDROID' : 'IOS';
    const all = await getApplications(
      ref.kind === 'uniqueName' ? { uniqueName: ref.uniqueName } : platform === 'android' ? { packageName: ref.id } : { bundleIdentifier: ref.id },
    );
    if (!Array.isArray(all)) return undefined;
    const same = all
      .filter((a) => a.osType === os && (ref.kind === 'uniqueName'
        ? a.uniqueName?.trim() === ref.uniqueName
        : (platform === 'android' ? a.packageName : a.bundleIdentifier) === ref.id))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    if (activeProjectId === undefined || !same.some((a) => (a.projectsInfo ?? []).length > 0)) return same;
    return same.filter((a) => a.projectsInfo?.some((p) => p.id === activeProjectId));
  } catch {
    return undefined;
  }
}

const versionLabel = (a: Application) =>
  `${a.releaseVersion ?? '?'}${a.buildVersion ? ` (build ${a.buildVersion})` : ''}${a.uniqueName?.trim() ? `, unique name "${a.uniqueName.trim()}"` : ''}`;

export type VersionPin =
  | { status: 'no-pin' | 'unreadable' }
  /** The newest upload is the build asked for: the bare reference already installs it. */
  | { status: 'newest'; build: Application }
  /** Another build is asked for and it can be named: use `appRef`. */
  | { status: 'by-name'; build: Application; appRef: string }
  | { status: 'no-match' | 'no-unique-name'; message: string };

/**
 * Turns a release / build version into the build it names, for a platform that does not read the version capabilities.
 * `builds` is newest first (buildsForRef).
 */
export function pinByVersion(ref: CloudAppRef, builds: Application[] | undefined, pin: { releaseVersion?: string; buildVersion?: string }): VersionPin {
  if (ref.kind !== 'package' || (!pin.releaseVersion && !pin.buildVersion)) return { status: 'no-pin' };
  if (!builds) return { status: 'unreadable' };
  const wanted = [pin.releaseVersion && `release version ${pin.releaseVersion}`, pin.buildVersion && `build version ${pin.buildVersion}`].filter(Boolean).join(', ');
  const matches = builds.filter((a) => (!pin.releaseVersion || String(a.releaseVersion ?? '') === pin.releaseVersion) && (!pin.buildVersion || String(a.buildVersion ?? '') === pin.buildVersion));
  if (!matches.length) {
    const have = builds.slice(0, 8).map(versionLabel).join('; ');
    return {
      status: 'no-match',
      message: `No build of ${ref.id} in this project has ${wanted}. ${builds.length ? `Its builds, newest first: ${have}${builds.length > 8 ? `; and ${builds.length - 8} more (list_applications)` : ''}.` : `The project holds no build of ${ref.id} (list_applications).`} Nothing was started.`,
    };
  }
  const build = matches[0];
  if (build.id === builds[0].id) return { status: 'newest', build };
  const name = build.uniqueName?.trim();
  if (!name || builds.some((a) => a.id !== build.id && a.uniqueName?.trim() === name)) {
    return {
      status: 'no-unique-name',
      message: `An Appium Grid project does not select a build by version: cloud:${ref.id} installs the newest upload (${versionLabel(builds[0])}), and the build with ${wanted} has no unique name of its own to select it by. Upload that build again with a uniqueName and pass app: "cloud:uniqueName=<name>", or use an Appium Server project. Nothing was started.`,
    };
  }
  return { status: 'by-name', build, appRef: `cloud:uniqueName=${name}` };
}

/** The build a reference installs when nothing else selects one: the named build, or the newest upload of the package. */
export function buildInstalledBy(ref: CloudAppRef, builds: Application[] | undefined): Application | undefined {
  return builds?.[0] && (ref.kind === 'package' || builds.length === 1) ? builds[0] : undefined;
}
