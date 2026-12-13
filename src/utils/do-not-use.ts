/**
 * Devices other teams have set aside, by convention, through a tag or the device name ("DoNotTake", "DONTTAKE",
 * "Do Not Use", "DO NOT TOUCH", "Reserved"). find_available_device returned such devices as its first pick and the agent
 * had to choose by hand. They are skipped unless nothing else is available or the caller
 * opts in with includeDoNotUse.
 */
export const DO_NOT_USE_RE = /\b(do[\s_-]*n[o']?t[\s_-]*(take|use|touch)|dont[\s_-]*(take|use|touch)|reserved|occupied)\b/i;
export function isDoNotUse(d: { tags?: string[]; deviceName?: string }): boolean {
  return (d.tags ?? []).some((t) => DO_NOT_USE_RE.test(t)) || DO_NOT_USE_RE.test(d.deviceName ?? '');
}

/**
 * The lab's own monitor renames a device it has flagged as possibly faulty so that the name starts with
 * "acknowledged". Such a device may still show Available, but a run on it is likely to fail for the device's sake.
 * Skipped like a set-aside device, picked last, and named with its own reason.
 */
export const LAB_FLAGGED_RE = /^\s*acknowledged/i;
export function isLabFlagged(d: { deviceName?: string }): boolean {
  return LAB_FLAGGED_RE.test(d.deviceName ?? '');
}

/** Why find_available_device passes over a device by default, or undefined when it does not. */
export function skipReason(d: { tags?: string[]; deviceName?: string }): 'lab-flagged' | 'do-not-use' | undefined {
  if (isLabFlagged(d)) return 'lab-flagged';
  if (isDoNotUse(d)) return 'do-not-use';
  return undefined;
}
