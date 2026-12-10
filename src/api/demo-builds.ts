/**
 * Builds of the sample app that a demo run must not pick up by itself (the reverse of a pin).
 *
 * `cloud:com.experitest.ExperiBank` installs the NEWEST upload of the package in the project, so any upload under that
 * package, including a custom build that is not the sample app, becomes the build every demo test and demo session
 * installs. The builds listed here are skipped unless the caller names one (an appId of that build, its versions, or
 * its unique name): the newest OTHER build of the project is named instead, and the answer says why.
 */
import type { Application } from '../types/digital-ai.js';
import { pinByVersion, type CloudAppRef } from './app-builds.js';

export const DEMO_PACKAGE = 'com.experitest.ExperiBank';

interface AvoidedBuild { os: 'ANDROID' | 'IOS'; buildVersion: string; why: string }

export const AVOIDED_DEMO_BUILDS: AvoidedBuild[] = [
  { os: 'ANDROID', buildVersion: '1013', why: 'a custom "Digital.ai Demo" build with other element ids that needs Android 15, not the sample app the demo test is written for' },
  { os: 'IOS', buildVersion: '13075', why: 'it closes at Send Payment' },
  { os: 'IOS', buildVersion: '13361', why: 'it closes at Send Payment' },
];

export const isDemoPackage = (id: string | undefined): boolean => !!id && id.toLowerCase() === DEMO_PACKAGE.toLowerCase();

/** Why a build is skipped, or undefined for a build demo runs may use. */
export function avoidedReason(a: Pick<Application, 'osType' | 'buildVersion' | 'packageName' | 'bundleIdentifier'>): string | undefined {
  if (!isDemoPackage(a.osType === 'IOS' ? a.bundleIdentifier ?? undefined : a.packageName ?? undefined)) return undefined;
  return AVOIDED_DEMO_BUILDS.find((b) => b.os === a.osType && String(a.buildVersion ?? '') === b.buildVersion)?.why;
}

const label = (a: Application) => `${a.releaseVersion ?? '?'} (build ${a.buildVersion ?? '?'}${a.uniqueName?.trim() ? `, unique name "${a.uniqueName.trim()}"` : ''})`;

export type DemoBuildChoice =
  /** The bare reference installs a build demo runs may use (or the repository could not be read): change nothing. */
  | { status: 'as-is' }
  /** Name `use` instead of the newest upload. `appRef` is set when the project cannot select by version (Appium Grid). */
  | { status: 'named'; use: Application; appRef?: string; note: string }
  /** Only skipped builds are left: nothing is changed and the note says what the run will install. */
  | { status: 'only-avoided'; note: string };

/**
 * What a demo run should install. `builds` is the project's builds of the demo package, newest first (buildsForRef).
 * `named` is the build the caller asked for (an appId), which is always used, skipped or not. `gridProject` turns the
 * choice into a unique name, since the Appium Grid ignores the version capabilities.
 */
export function chooseDemoBuild(builds: Application[] | undefined, opts: { named?: Application; gridProject?: boolean } = {}): DemoBuildChoice {
  if (!builds?.length) return { status: 'as-is' };
  const newest = builds[0];
  const newestWhy = avoidedReason(newest);
  const named = opts.named ? builds.find((b) => b.id === opts.named!.id) ?? opts.named : undefined;
  if (named && named.id === newest.id) return { status: 'as-is' };
  if (!named && !newestWhy) return { status: 'as-is' };
  const use = named ?? builds.find((b) => !avoidedReason(b));
  if (!use) return { status: 'only-avoided', note: `This project's only builds of the sample app are ones demo runs skip (the newest, ${label(newest)}: ${newestWhy}). The run installs it anyway; upload the sample app to the project or pass another app.` };
  const why = named
    ? `the build you named, ${label(use)}, is not the newest upload of the sample app in this project (${label(newest)}), which the app reference alone would install`
    : `the newest upload of the sample app in this project, ${label(newest)}, is ${newestWhy}, so the newest other build, ${label(use)}, is named instead. To run on ${newest.releaseVersion ?? 'that build'} on purpose, pass its appId`;
  if (opts.gridProject) {
    const ref: CloudAppRef = { kind: 'package', id: (use.osType === 'IOS' ? use.bundleIdentifier : use.packageName) ?? DEMO_PACKAGE };
    const pin = pinByVersion(ref, builds, { releaseVersion: use.releaseVersion ?? undefined, buildVersion: use.buildVersion ?? undefined });
    if (pin.status === 'by-name') return { status: 'named', use, appRef: pin.appRef, note: `Build: ${why} (an Appium Grid project selects a build by its unique name: ${pin.appRef}).` };
    if (pin.status === 'newest') return { status: 'as-is' };
    return { status: 'only-avoided', note: `Build: ${why}, but this Appium Grid project cannot select that build (it has no unique name of its own), so the run installs the newest upload.` };
  }
  return { status: 'named', use, note: `Build: ${why} (digitalai:appReleaseVersion / appBuildVersion).` };
}
