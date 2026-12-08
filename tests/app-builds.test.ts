/**
 * Which repository build a session's `app` reference installs, and what a failed install taught about a build.
 * `cloud:<package>` installs the newest upload; an Appium Grid project ignores the version capabilities, so a version
 * is turned into the build's unique name; a build's minimum Android is remembered per build, never per package.
 */
import { describe, it, beforeEach, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCloudAppRef, pinByVersion, buildInstalledBy } from '../src/api/app-builds.js';
import { rememberMinSdk, learnedMinSdk, anyLearnedFor, minVersionClause, androidBelowSdk, learnedMinSdkNote, minSdkStorePath, clearMinSdkMemoryForTests } from '../src/utils/app-min-sdk.js';
import type { Application } from '../src/types/digital-ai.js';

const build = (id: number, releaseVersion: string, buildVersion: string, uniqueName?: string): Application =>
  ({ id, name: 'Shop', applicationName: 'Shop', packageName: 'com.example.shop', osType: 'ANDROID', releaseVersion, buildVersion, uniqueName, createdAt: id } as unknown as Application);
// Newest upload first, as buildsForRef returns them.
const BUILDS = [build(30, '3.0', '300', 'shop-3'), build(20, '2.0', '200', 'shop-2'), build(10, '1.0', '100')];
const REF = parseCloudAppRef('cloud:com.example.shop/.Main')!;

describe('parseCloudAppRef', () => {
  it('reads a package reference with and without an activity, and a unique name', () => {
    assert.deepEqual(parseCloudAppRef('cloud:com.example.shop/.Main'), { kind: 'package', id: 'com.example.shop', activity: '.Main' });
    assert.deepEqual(parseCloudAppRef('cloud:com.example.shop'), { kind: 'package', id: 'com.example.shop' });
    assert.deepEqual(parseCloudAppRef('cloud:uniqueName=Shop 2'), { kind: 'uniqueName', uniqueName: 'Shop 2' });
  });
  it('is undefined for anything else', () => {
    for (const v of [undefined, '', 'https://example.com/a.apk', 'cloud:Shop', 'com.example.shop']) assert.equal(parseCloudAppRef(v), undefined, String(v));
  });
});

describe('pinByVersion: a version on a platform that does not read the version capabilities', () => {
  it('names an older build by its unique name', () => {
    const p = pinByVersion(REF, BUILDS, { releaseVersion: '2.0' });
    assert.equal(p.status, 'by-name');
    assert.equal(p.status === 'by-name' && p.appRef, 'cloud:uniqueName=shop-2');
    assert.equal(p.status === 'by-name' && p.build.id, 20);
  });
  it('needs no rename when the newest upload is the build asked for', () => {
    const p = pinByVersion(REF, BUILDS, { releaseVersion: '3.0', buildVersion: '300' });
    assert.equal(p.status, 'newest');
  });
  it('refuses a version no build has, listing the versions the project holds', () => {
    const p = pinByVersion(REF, BUILDS, { releaseVersion: '9.9' });
    assert.equal(p.status, 'no-match');
    assert.match(p.status === 'no-match' ? p.message : '', /No build of com\.example\.shop in this project has release version 9\.9/);
    assert.match(p.status === 'no-match' ? p.message : '', /3\.0 \(build 300\), unique name "shop-3"; 2\.0 \(build 200\)/);
    assert.match(p.status === 'no-match' ? p.message : '', /Nothing was started/);
  });
  it('release and build version must both match', () => {
    assert.equal(pinByVersion(REF, BUILDS, { releaseVersion: '2.0', buildVersion: '300' }).status, 'no-match');
  });
  it('refuses a build that has no unique name of its own, saying what to do', () => {
    const p = pinByVersion(REF, BUILDS, { releaseVersion: '1.0' });
    assert.equal(p.status, 'no-unique-name');
    assert.match(p.status === 'no-unique-name' ? p.message : '', /does not select a build by version/);
    assert.match(p.status === 'no-unique-name' ? p.message : '', /cloud:uniqueName=<name>/);
    const twins = [build(30, '3.0', '300', 'shop'), build(20, '2.0', '200', 'shop')];
    assert.equal(pinByVersion(REF, twins, { releaseVersion: '2.0' }).status, 'no-unique-name');
  });
  it('changes nothing without a version, for a unique-name reference, or when the repository cannot be read', () => {
    assert.equal(pinByVersion(REF, BUILDS, {}).status, 'no-pin');
    assert.equal(pinByVersion(parseCloudAppRef('cloud:uniqueName=shop-2')!, BUILDS, { releaseVersion: '2.0' }).status, 'no-pin');
    assert.equal(pinByVersion(REF, undefined, { releaseVersion: '2.0' }).status, 'unreadable');
  });
});

describe('buildInstalledBy', () => {
  it('a package reference installs the newest upload; a unique name only when one build carries it', () => {
    assert.equal(buildInstalledBy(REF, BUILDS)?.id, 30);
    const byName = parseCloudAppRef('cloud:uniqueName=shop')!;
    assert.equal(buildInstalledBy(byName, [build(20, '2.0', '200', 'shop')])?.id, 20);
    assert.equal(buildInstalledBy(byName, [build(30, '3.0', '300', 'shop'), build(20, '2.0', '200', 'shop')]), undefined);
    assert.equal(buildInstalledBy(REF, undefined), undefined);
    assert.equal(buildInstalledBy(REF, []), undefined);
  });
});

describe('the minimum Android a failed install taught', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dai-minsdk-'));
  const env = { MCP_DATA_DIR: dir } as NodeJS.ProcessEnv;
  const CLOUD = 'https://cloud.example.com/';
  beforeEach(() => clearMinSdkMemoryForTests());
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('is read back by build id in a later run (from the data folder), for the same cloud only', () => {
    rememberMinSdk(CLOUD, 30, 35, { packageName: 'com.example.shop', uniqueName: 'shop-3' }, env);
    assert.equal(minSdkStorePath(env), join(dir, 'app-requirements.json'));
    assert.equal(learnedMinSdk('https://CLOUD.example.com', 30, env)?.sdk, 35);
    assert.equal(learnedMinSdk('https://other.example.com', 30, env), undefined);
    // Nothing but ids, names and numbers is written.
    assert.doesNotMatch(readFileSync(join(dir, 'app-requirements.json'), 'utf-8'), /key|password|token/i);
  });
  it('another build of the same package has no requirement of its own', () => {
    rememberMinSdk(CLOUD, 30, 35, { packageName: 'com.example.shop', uniqueName: 'shop-3' }, env);
    assert.equal(learnedMinSdk(CLOUD, 20, env), undefined);
    assert.equal(anyLearnedFor(CLOUD, { packageName: 'com.example.shop' }, env), true);
    assert.equal(anyLearnedFor(CLOUD, { packageName: 'com.example.other' }, env), false);
    assert.equal(anyLearnedFor(CLOUD, { uniqueName: 'shop-3' }, env), true);
  });
  it('with no folder to write to it lasts for the server run', () => {
    const off = { MCP_CREDENTIAL_STORE: 'off' } as NodeJS.ProcessEnv;
    assert.equal(minSdkStorePath(off), undefined);
    rememberMinSdk(CLOUD, 77, 34, {}, off);
    assert.equal(learnedMinSdk(CLOUD, 77, off)?.sdk, 34);
    clearMinSdkMemoryForTests();
    assert.equal(learnedMinSdk(CLOUD, 77, off), undefined);
  });
  it('an unreadable file or a bad value never throws', () => {
    const bad = { MCP_DATA_DIR: join(dir, 'no', '\0bad') } as NodeJS.ProcessEnv;
    assert.doesNotThrow(() => rememberMinSdk(CLOUD, 1, 35, {}, bad));
    assert.doesNotThrow(() => rememberMinSdk(CLOUD, 1, Number.NaN, {}, env));
    assert.equal(learnedMinSdk(CLOUD, 1, env), undefined);
  });
  it('turns the SDK into a device-query clause and compares device versions', () => {
    assert.equal(minVersionClause(35), "@version>='15.0'");
    assert.equal(minVersionClause(27), "@version>='8.1'");
    assert.equal(minVersionClause(999), undefined);
    assert.equal(androidBelowSdk('14', 35), true);
    assert.equal(androidBelowSdk('14.0', 35), true);
    assert.equal(androidBelowSdk('15', 35), false);
    assert.equal(androidBelowSdk('16.0', 35), false);
    assert.equal(androidBelowSdk('8.0.0', 27), true);
    assert.equal(androidBelowSdk('8.1.0', 27), false);
    // 12L (SDK 32) reports "12", as SDK 31 does: a device on 12 cannot be said to lack it; one on 11 can.
    assert.equal(androidBelowSdk('12', 32), false);
    assert.equal(androidBelowSdk('11', 32), true);
    assert.equal(androidBelowSdk(undefined, 35), false);
    assert.equal(androidBelowSdk('', 35), false);
    assert.match(learnedMinSdkNote({ sdk: 35, learnedAt: '2026-01-02T03:04:05.000Z' }), /needs Android 15 \(SDK 35\) or newer \(learned from a failed install on 2026-01-02\)/);
  });
});
