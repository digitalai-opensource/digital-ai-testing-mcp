/**
 * Pass rates per test and platform for get_cross_platform_divergence.
 *
 * The platform stores the OS as each client sent it ("ANDROID", "Android", "IOS", "iOS"), so the platform value is
 * read case-blind and the counts of every spelling are summed. The rate counts only runs with a verdict (see
 * passRate), so the run count shown next to it is the same denominator (`decided`); `total` keeps every run.
 */
import { countsFromPivotRow, emptyStatusCounts, passRate, type StatusCounts } from './test-status.js';

export type Platform = 'Android' | 'iOS';
export interface PlatformStat { rate: number | null; decided: number; total: number }

const PLATFORM: Record<string, Platform> = { android: 'Android', ios: 'iOS' };

export function platformOf(value: unknown): Platform | null {
  return typeof value === 'string' ? PLATFORM[value.trim().toLowerCase()] ?? null : null;
}

/** testName → platform → counts, from rows grouped by name + device.os and pivoted by status. */
export function statsByTestAndPlatform(rows: Array<Record<string, unknown>>): Map<string, Partial<Record<Platform, PlatformStat>>> {
  const sums = new Map<string, Partial<Record<Platform, StatusCounts>>>();
  for (const row of rows) {
    const name = String(row['name'] ?? '');
    const os = platformOf(row['device.os']);
    if (!name || !os) continue;
    const c = countsFromPivotRow(row);
    const byOs = sums.get(name) ?? {};
    sums.set(name, byOs);
    const acc = byOs[os] ?? emptyStatusCounts();
    for (const k of Object.keys(acc) as Array<keyof StatusCounts>) acc[k] += c[k];
    byOs[os] = acc;
  }
  const out = new Map<string, Partial<Record<Platform, PlatformStat>>>();
  for (const [name, byOs] of sums) {
    const stats: Partial<Record<Platform, PlatformStat>> = {};
    for (const os of Object.keys(byOs) as Platform[]) {
      const c = byOs[os]!;
      stats[os] = { rate: passRate(c), decided: c.passed + c.healed + c.failed + c.error, total: c.total };
    }
    out.set(name, stats);
  }
  return out;
}
