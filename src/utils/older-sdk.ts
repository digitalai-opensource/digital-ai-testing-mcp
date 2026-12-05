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

/** The major Android version a device query can ask for, or undefined for an SDK not in the table. */
function majorOfSdk(sdk: number): number | undefined {
  const v = SDK_TO_ANDROID[sdk];
  return v ? parseInt(v, 10) : undefined;
}

/**
 * What to tell the caller instead of the generic diagnostics. `appRef` is the session's `app` value, when there was
 * one: a bare `cloud:<package>` installs the NEWEST upload of the package, which may not be the build the caller meant.
 */
export function olderSdkAdvice(o: OlderSdk, appRef?: string): string {
  const major = majorOfSdk(o.needs);
  const pick = major
    ? `find_available_device with osVersion "${major}", or a deviceQuery with @version>='${major}.0'`
    : 'find_available_device with a higher osVersion';
  let text =
    `This build needs ${androidOfSdk(o.needs)} or newer; the device has ${androidOfSdk(o.has)}. ` +
    `Pick a device on ${major ? `Android ${SDK_TO_ANDROID[o.needs]}` : `SDK ${o.needs}`} or newer (${pick}), or install an older build of the app that supports this device. ` +
    'Do not retry on the same device: the result will not change.';
  const bare = appRef ? /^cloud:([A-Za-z][\w.]*)(?:\/[\w.$]+)?$/.exec(appRef) : null;
  if (bare && bare[1].includes('.')) {
    text += ` ${appRef} installs the newest upload of ${bare[1]}; to use another build, name it by its unique name (cloud:uniqueName=<name>) or pass appReleaseVersion / appBuildVersion.`;
  }
  return text;
}
