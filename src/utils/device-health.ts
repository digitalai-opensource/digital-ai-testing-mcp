/**
 * Per-device failure analysis over reporter runs (find_unhealthy_devices). Pure — fixture-tested.
 *
 * A device that is "Available" can still be the reason tests fail
 * (wrong screen left over, stuck dialog, broken network). Status-based health checks cannot see that; the reporter can.
 * The platform classifies every failure (errorCategory):
 * device / environment / network / framework_error point at infrastructure; assertion / script / application at the
 * test or the app. The strongest single signal is a test that FAILS on this device but PASSES on another device in the
 * same window — the test is fine, the device is not.
 */

import { causeGroupKey, causeQuote } from './failure-cause.js';

export interface RunRecord {
  name: string;
  status: string;
  start_time: string;
  serial: string | null;
  deviceName: string | null;
  deviceOs: string | null;
  cause: string | null;
  errorCategory: string | null;
}

export const INFRA_CATEGORIES = new Set(['device', 'environment', 'network', 'framework_error']);
export const FAILURE_STATUSES = new Set(['Failed', 'Error']);
/** Failure classes that point at the app or the test, not at the device. */
export const APP_OR_TEST_CATEGORIES = new Set(['application', 'assertion', 'script']);
/**
 * From this share of app / test failures a high fail ratio alone says nothing about the device. Devices were flagged
 * (and then tagged) at 68% failed where every failure was an app build that needs a newer Android, or one failing
 * assertion. Below it, infrastructure or unclassified failures are a material part and the ratio still flags.
 */
export const APP_OR_TEST_SHARE_BAR = 0.9;
const CAUSE_QUOTE_MAX = 120;

export interface DeviceHealth {
  serial: string;
  deviceName: string | null;
  deviceOs: string | null;
  runs: number;
  failures: number;
  failRatio: number;
  /** Share of this device's failures the platform classified as device/environment/network/framework_error. */
  infraShare: number;
  categories: Record<string, number>;
  topCauses: Array<{ cause: string; count: number }>;
  /** Test names that failed here but passed on at least one OTHER device in the window. */
  failsOnlyHere: string[];
  lastFailure: string | null;
  flagged: boolean;
  reasons: string[];
  /** Set when a signal is present (fail ratio over the threshold, or failsOnlyHere) but the device is not flagged for it. */
  notFlaggedBecause?: string;
}

export interface DeviceHealthOptions {
  minRuns: number;
  failRatioThreshold: number;
}

const ratio = (a: number, b: number) => (b === 0 ? 0 : Math.round((a / b) * 1000) / 1000);
// Grouped by the informative part of the cause, without session ids, UUIDs or times (failure-cause.ts).
const causeKey = (c: string | null) => causeGroupKey(c);

export function analyzeDeviceHealth(records: RunRecord[], opts: DeviceHealthOptions): { devices: DeviceHealth[]; baselineFailRatio: number; runsWithoutDevice: number } {
  const withDevice = records.filter((r) => r.serial);
  const passedOn = new Map<string, Set<string>>(); // test name → serials it passed on
  for (const r of withDevice) {
    if (r.status === 'Passed') {
      const set = passedOn.get(r.name) ?? new Set<string>();
      set.add(r.serial!);
      passedOn.set(r.name, set);
    }
  }

  const groups = new Map<string, RunRecord[]>();
  for (const r of withDevice) {
    const list = groups.get(r.serial!) ?? [];
    list.push(r);
    groups.set(r.serial!, list);
  }

  const devices: DeviceHealth[] = [];
  for (const [serial, runs] of groups) {
    const failed = runs.filter((r) => FAILURE_STATUSES.has(r.status));
    const categories: Record<string, number> = {};
    const causes = new Map<string, number>();
    // One real cause per group: the group key replaces run-specific values ("current version is #…"), which read as
    // a half-masked text when shown.
    const samples = new Map<string, string>();
    for (const f of failed) {
      const c = f.errorCategory ?? 'unclassified';
      categories[c] = (categories[c] ?? 0) + 1;
      const key = causeKey(f.cause);
      causes.set(key, (causes.get(key) ?? 0) + 1);
      if (f.cause && !samples.has(key)) samples.set(key, f.cause);
    }
    const infra = failed.filter((f) => INFRA_CATEGORIES.has(f.errorCategory ?? '')).length;
    const appOrTest = failed.filter((f) => APP_OR_TEST_CATEGORIES.has((f.errorCategory ?? '').toLowerCase())).length;
    // A test that never passed HERE but did pass on another device. A flaky test that passes and fails on every
    // device does not qualify — otherwise one flaky test would flag every device it ran on.
    const passedHere = new Set(runs.filter((r) => r.status === 'Passed').map((r) => r.name));
    const failsOnlyHere = [...new Set(failed.map((f) => f.name))]
      .filter((n) => !passedHere.has(n) && [...(passedOn.get(n) ?? [])].some((s) => s !== serial));
    const failRatio = ratio(failed.length, runs.length);
    const reasons: string[] = [];
    const enoughRuns = runs.length >= opts.minRuns;
    const overRatio = failed.length > 0 && failRatio >= opts.failRatioThreshold;
    const appsOrTestsFault = failed.length > 0 && appOrTest / failed.length >= APP_OR_TEST_SHARE_BAR;
    if (enoughRuns && overRatio && !appsOrTestsFault) reasons.push(`fail ratio ${Math.round(failRatio * 100)}% ≥ ${Math.round(opts.failRatioThreshold * 100)}%`);
    // A single failure is not evidence — the signal needs at least two failures on this device.
    if (enoughRuns && failed.length >= 2 && failsOnlyHere.length > 0) reasons.push(`${failsOnlyHere.length} test(s) fail here but pass on other devices`);
    const latest = failed.map((f) => f.start_time).sort().at(-1) ?? null;
    devices.push({
      serial,
      deviceName: runs.find((r) => r.deviceName)?.deviceName ?? null,
      deviceOs: runs.find((r) => r.deviceOs)?.deviceOs ?? null,
      runs: runs.length,
      failures: failed.length,
      failRatio,
      infraShare: ratio(infra, failed.length),
      categories,
      // Quoted short: three causes of 300 characters each made a 20-device answer 17,800 characters.
      topCauses: [...causes].sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([key, count]) => ({ cause: samples.has(key) ? causeQuote(samples.get(key)!, CAUSE_QUOTE_MAX) : key, count })),
      failsOnlyHere: failsOnlyHere.slice(0, 10),
      lastFailure: latest,
      flagged: reasons.length > 0,
      reasons,
      ...(reasons.length === 0 && (failsOnlyHere.length > 0 || overRatio)
        ? { notFlaggedBecause: !enoughRuns
            ? (failsOnlyHere.length > 0
              ? `only ${runs.length} run(s) — fails-only-here needs at least ${opts.minRuns} (minRuns)`
              : `only ${runs.length} run(s): the fail ratio counts from ${opts.minRuns} runs (minRuns)`)
            : overRatio
              ? `fail ratio ${Math.round(failRatio * 100)}% is over the threshold, but ${appOrTest} of ${failed.length} failures are classified application / assertion / script: the app's or the test's, not the device's`
              : `only ${failed.length} failure — fails-only-here needs at least 2 failures on the device` }
        : {}),
    });
  }

  devices.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.failRatio - a.failRatio || b.failures - a.failures);
  const allFailed = withDevice.filter((r) => FAILURE_STATUSES.has(r.status)).length;
  return { devices, baselineFailRatio: ratio(allFailed, withDevice.length), runsWithoutDevice: records.length - withDevice.length };
}
