/**
 * The platform's answer when a build needs a newer Android than the device has:
 * "INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #35 (current version is #34)". The generic session diagnostics
 * (busy pool, project assignment, "retry shortly") sent agents to retry on the same device; this says what to do.
 */

const SDK_TO_ANDROID: Record<number, string> = {
  36: '16', 35: '15', 34: '14', 33: '13', 32: '12L', 31: '12', 30: '11', 29: '10', 28: '9', 27: '8.1', 26: '8.0',
  25: '7.1', 24: '7.0', 23: '6.0', 22: '5.1', 21: '5.0',
};

export interface OlderSdk { needs: number; has: number }

export function olderSdk(detail: string): OlderSdk | null {
  // Only the two numbers of "newer sdk version #N (current version is #M)": the message also holds "line #7".
  const m = /INSTALL_FAILED_OLDER_SDK[\s\S]*?newer sdk version #(\d+)\s*\(current version is #(\d+)\)/i.exec(detail);
  return m ? { needs: Number(m[1]), has: Number(m[2]) } : null;
}

export function androidOfSdk(sdk: number): string {
  const v = SDK_TO_ANDROID[sdk];
  return v ? `Android ${v} (SDK ${sdk})` : `SDK ${sdk}`;
}

/**
 * The lowest Android version a device query can ask for that is sure to have this SDK, or undefined for an SDK not in the
 * table. A point release keeps its minor (8.1, 7.1): "8.0" would also pick SDK 26 phones. 12L (SDK 32) reports itself
 * as "12" like SDK 31, so only 13 is sure.
 */
export function queryVersionOfSdk(sdk: number): { version: string; major?: number } | undefined {
  const v = SDK_TO_ANDROID[sdk];
  if (!v) return undefined;
  if (/L$/i.test(v)) { const m = parseInt(v, 10) + 1; return { version: `${m}.0`, major: m }; }
  if (/^\d+\.[1-9]/.test(v)) return { version: v };
  const m = parseInt(v, 10);
  return { version: `${m}.0`, major: m };
}

/**
 * The lowest version a device that has this SDK reports. As queryVersionOfSdk, except 12L (SDK 32): such a device reports
 * "12", as an SDK 31 device does, so a device on "12" cannot be said to lack it.
 */
export function reportedVersionOfSdk(sdk: number): string | undefined {
  const v = SDK_TO_ANDROID[sdk];
  if (!v) return undefined;
  return /L$/i.test(v) ? `${parseInt(v, 10)}.0` : queryVersionOfSdk(sdk)?.version;
}

/**
 * What to tell the caller instead of the generic diagnostics. `appRef` is the session's `app` value, when there was
 * one: a bare `cloud:<package>` installs the NEWEST upload of the package, which may not be the build the caller meant.
 */
export function olderSdkAdvice(o: OlderSdk, appRef?: string, about: { afterSessionStart?: boolean; versionIgnored?: boolean } = {}): string {
  const q = queryVersionOfSdk(o.needs);
  const pick = q
    ? `${q.major ? `find_available_device with osVersion "${q.major}", or ` : ''}a deviceQuery with @version>='${q.version}'`
    : 'find_available_device with a higher osVersion';
  let text =
    `This build needs ${androidOfSdk(o.needs)} or newer; the device has ${androidOfSdk(o.has)}. ` +
    `Pick a device on ${q ? `Android ${SDK_TO_ANDROID[o.needs]}` : `SDK ${o.needs}`} or newer (${pick}), or install an older build of the app that supports this device. ` +
    'Do not retry on the same device: the result will not change.';
  // A failed start resets the phone: three retries on "this device" were refused (Cleanup) right after this advice.
  if (about.afterSessionStart) text += ' The failed start resets this phone, so it is refused (Cleanup) for a minute or two.';
  const bare = appRef ? /^cloud:([A-Za-z][\w.]*)(?:\/[\w.$]+)?$/.exec(appRef) : null;
  if (bare && bare[1].includes('.')) {
    text += about.versionIgnored
      ? ` The version passed did not change which build was installed: ${appRef} installed the newest upload of ${bare[1]} (an Appium Grid project does not select a build by version, and the repository could not be read to name the build). Name the build yourself: app "cloud:uniqueName=<its unique name>".`
      : ` ${appRef} installs the newest upload of ${bare[1]}; to use another build, name it by its unique name (cloud:uniqueName=<name>) or pass appReleaseVersion / appBuildVersion.`;
  }
  return text;
}

/**
 * The platform's answer when an iPhone runs an older iOS than the session's Appium version supports:
 * "DeviceOSVersionTooLow: … Have 16.5; need 17.0". It arrives after about a minute and a half, and the generic
 * diagnostics said "retry shortly".
 */
export interface IosTooOld { has: string; needs: string }

export function iosTooOld(detail: string): IosTooOld | null {
  const m = /DeviceOSVersionTooLow[\s\S]*?Have\s+(\d+(?:\.\d+)*)\s*;\s*need\s+(\d+(?:\.\d+)*)/i.exec(detail);
  return m ? { has: m[1], needs: m[2] } : null;
}

export function iosTooOldAdvice(o: IosTooOld): string {
  return `This iPhone runs iOS ${o.has}; the Appium version of this session needs iOS ${o.needs} or newer. ` +
    `Use a device query with @version>='${o.needs}' (for example "@os='iOS' and @category='PHONE' and @version>='${o.needs}'"). ` +
    'Do not retry unchanged: the same phone can be picked again.';
}
