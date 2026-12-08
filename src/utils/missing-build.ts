/**
 * Why a repository build cannot be read, in one place for every tool that reads one by id (get_application_info,
 * start_app_exploration, get_test_boilerplate).
 *
 * For a project-level key the platform answers the same 403 "The application does not exist" for a deleted build and
 * for one assigned to another project, so the two are told apart only for a Cloud Admin key, which sees every
 * project's builds. Calling a build "deleted" to a project key sent agents looking for a build that still existed.
 */
import { getAccessInfo } from '../api/access-level.js';
import { getApplications } from '../api/applications.js';

/** The platform's answer for a repository id the key cannot read: a deleted build and another project's build look alike. */
export const BUILD_NOT_FOUND_RE = /does not exist|not found|\b40[34]\b/i;

/** The app the missing build was of, when the caller knows it (an exploration map does): its visible builds are named. */
export interface SameApp { platform: 'android' | 'ios'; id: string }

export async function missingBuildText(repoId: number, message: string, subject: 'application' | 'explored build', sameApp?: SameApp): Promise<string> {
  const what = subject === 'application' ? `Application ${repoId}` : `The explored build (repository id ${repoId})`;
  // The failed call's own name ("getApplicationInfo failed:") is this server's code, not something the reader can act on.
  if (!BUILD_NOT_FOUND_RE.test(message)) return `${what} could not be read: ${message.replace(/^get\w+ failed:\s*/, '').replace(/[.\s]+$/, '')}. Check the connection, then verify the app with list_applications.`;
  const level = await getAccessInfo().then((a) => a.level).catch(() => 'unknown' as const);
  if (level === 'cloud-admin') {
    return `${what} is not in the repository (deleted, or the id is wrong): a Cloud Admin key sees every project's builds. list_applications shows the builds there; upload the build again if it is needed.`;
  }
  const visible = sameApp ? await visibleBuildsOf(sameApp, repoId) : '';
  return `${what} was not found in this project (it may be deleted or assigned to another project): list_applications shows this project's builds.${visible} ` +
    'If it is in another project, ASK THE USER whether to assign it to this one (assign_app_to_project) or upload it here. Never switch_environment on your own.';
}

/**
 * " This project holds <id> (version …) of <app>." for the builds of the same app the key can read (a project key's list
 * is its own project's), newest first, at most three; empty when there is none or the lookup fails. Naming one is not
 * choosing it: the caller's text still says to ask the user.
 */
async function visibleBuildsOf(app: SameApp, missingId: number): Promise<string> {
  try {
    const all = await buildsOf(app);
    if (!all) return '';
    const same = all
      .filter((a) => a.id !== missingId)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .slice(0, 3);
    if (!same.length) return '';
    const list = same.map((a) => `${a.id} (version ${a.releaseVersion ?? a.version ?? '?'} build ${a.buildVersion ?? '?'})`).join(', ');
    return ` This project holds ${same.length === 1 ? 'another build' : 'other builds'} of ${app.id}: ${list}.`;
  } catch {
    return '';
  }
}

/** The repository builds of one app (package or bundle id, and platform) the key can read; undefined when the list is not an array. */
async function buildsOf(app: SameApp) {
  const all = await getApplications(app.platform === 'android' ? { packageName: app.id } : { bundleIdentifier: app.id });
  if (!Array.isArray(all)) return undefined;
  return all.filter((a) => (app.platform === 'android' ? a.packageName === app.id : a.bundleIdentifier === app.id) && a.osType === (app.platform === 'android' ? 'ANDROID' : 'IOS'));
}

/**
 * The repository ids of one app the key can read. A project key's list is its own project's builds, so this tells which
 * copy of a version (two projects each hold one) the active project can install. Undefined when the lookup fails, and
 * for a Cloud Admin key: its list holds every project's builds, so it cannot tell which copy is this project's.
 */
export async function projectBuildIdsOf(app: SameApp): Promise<Set<number> | undefined> {
  try {
    const level = await getAccessInfo().then((a) => a.level).catch(() => 'unknown' as const);
    if (level === 'cloud-admin') return undefined;
    const all = await buildsOf(app);
    return all ? new Set(all.map((a) => a.id)) : undefined;
  } catch {
    return undefined;
  }
}
