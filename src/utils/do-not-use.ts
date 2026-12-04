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
