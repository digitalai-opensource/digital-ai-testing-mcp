import { describe, it, afterEach } from 'vitest';
import { z } from 'zod';
import assert from 'node:assert/strict';
import { applyMaxResults, appendTruncationNotice, withPaging, DEFAULT_MAX_RESULTS, ABSOLUTE_MAX_RESULTS } from '../src/utils/pagination.js';
import { checkDestructiveGuard } from '../src/utils/destructive-guard.js';
import { validateOutputPath } from '../src/utils/path-guard.js';
import { writeDownloadFile } from '../src/utils/write-download.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatDeviceTimestamp } from '../src/utils/timestamp.js';
import { getStatusEmoji, formatProvisioningProfileList, formatTestReport, appUploadedAt } from '../src/utils/response-formatter.js';
import type { ProvisioningProfile, TestReport } from '../src/types/digital-ai.js';
import { getDeploymentMode, setContainerOverrideForTests } from '../src/utils/deployment-mode.js';
import { serverFsDownloadNotice, serverFsOutputParam, commandGeneratorNotice, staleBuildRemedy } from '../src/utils/locality.js';
import { caseInsensitiveEnum, osTypeLower, osTypeTitle } from '../src/utils/schema.js';

// ─── getDeploymentMode / locality notices ───────────────────────────────────

// path.isAbsolute() is OS-specific: a C:\ path is relative on the Linux CI runner. Build fixtures for the host OS.
const absPath = (p: string) => (process.platform === 'win32' ? `C:\\${p.replace(/\//g, '\\')}` : `/${p}`);

describe('getDeploymentMode', () => {
  const ORIGINAL = process.env.MCP_DEPLOYMENT_MODE;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.MCP_DEPLOYMENT_MODE;
    else process.env.MCP_DEPLOYMENT_MODE = ORIGINAL;
  });

  afterEach(() => setContainerOverrideForTests(undefined));

  it('unset: docker inside a container, local everywhere else', () => {
    delete process.env.MCP_DEPLOYMENT_MODE;
    setContainerOverrideForTests(true);
    assert.equal(getDeploymentMode(), 'docker');
    setContainerOverrideForTests(false);
    assert.equal(getDeploymentMode(), 'local');
    process.env.MCP_DEPLOYMENT_MODE = '  ';
    assert.equal(getDeploymentMode(), 'local'); // empty counts as unset
  });

  it('an explicit value wins over container detection', () => {
    setContainerOverrideForTests(true);
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    assert.equal(getDeploymentMode(), 'local');
    setContainerOverrideForTests(false);
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    assert.equal(getDeploymentMode(), 'docker');
  });

  it('resolves "local" case-insensitively', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'Local';
    assert.equal(getDeploymentMode(), 'local');
  });

  it('resolves "http"', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'http';
    assert.equal(getDeploymentMode(), 'http');
  });

  it('falls back to docker for an unrecognized value (a typo stays cautious, even outside a container)', () => {
    setContainerOverrideForTests(false);
    process.env.MCP_DEPLOYMENT_MODE = 'bogus';
    assert.equal(getDeploymentMode(), 'docker');
  });
});

describe('locality notices vary by deployment mode', () => {
  const ORIGINAL = process.env.MCP_DEPLOYMENT_MODE;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.MCP_DEPLOYMENT_MODE;
    else process.env.MCP_DEPLOYMENT_MODE = ORIGINAL;
  });

  it('serverFsDownloadNotice warns about Docker under docker mode', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    assert.match(serverFsDownloadNotice(), /Docker/);
  });

  it('serverFsDownloadNotice does not warn about Docker under local mode', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    const text = serverFsDownloadNotice();
    assert.doesNotMatch(text, /Docker/);
    assert.match(text, /npm package/);
  });

  it('serverFsOutputParam gives a real local-path example under local mode', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    assert.doesNotMatch(serverFsOutputParam(), /NOT a path on your local machine/);
  });

  it('commandGeneratorNotice frames the generator as optional under local mode', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    const text = commandGeneratorNotice('download_repository_file', 'download');
    assert.match(text, /usually unnecessary/);
    assert.match(text, /download_repository_file/);
  });

  it('commandGeneratorNotice frames the generator as the Docker workaround under docker mode', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    const text = commandGeneratorNotice('download_repository_file', 'download');
    assert.match(text, /Docker\/remote/);
  });

  it('staleBuildRemedy gives the update steps for THIS install (a source checkout here; Docker under docker mode)', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    // The tests run from a git checkout, so installKind() is "source" — not `npm install -g` as it used to say.
    assert.match(staleBuildRemedy(), /git pull.*npm run build/);
    assert.doesNotMatch(staleBuildRemedy(), /npm install -g/);
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    assert.match(staleBuildRemedy(), /docker pull ghcr\.io\/digitalai-opensource\/digital-ai-testing-mcp:latest/);
  });
});

// ─── applyMaxResults ─────────────────────────────────────────────────────────

describe('applyMaxResults', () => {
  it('returns all items when count is within limit', () => {
    const items = [1, 2, 3];
    const result = applyMaxResults(items, 10);
    assert.equal(result.returned, 3);
    assert.equal(result.total, 3);
    assert.equal(result.truncated, false);
    assert.equal(result.truncationNotice, null);
    assert.deepEqual(result.items, [1, 2, 3]);
  });

  it('truncates and sets notice when items exceed maxResults', () => {
    const items = [1, 2, 3, 4, 5];
    const result = applyMaxResults(items, 3);
    assert.equal(result.returned, 3);
    assert.equal(result.total, 5);
    assert.equal(result.truncated, true);
    assert.ok(result.truncationNotice?.includes('3 of 5'));
    assert.deepEqual(result.items, [1, 2, 3]);
  });

  it('clamps maxResults to ABSOLUTE_MAX_RESULTS', () => {
    const items = Array.from({ length: ABSOLUTE_MAX_RESULTS + 10 }, (_, i) => i);
    const result = applyMaxResults(items, ABSOLUTE_MAX_RESULTS + 999);
    assert.equal(result.returned, ABSOLUTE_MAX_RESULTS);
    assert.equal(result.truncated, true);
  });

  it('clamps maxResults to minimum of 1', () => {
    const items = [1, 2, 3];
    const result = applyMaxResults(items, 0);
    assert.equal(result.returned, 1);
  });

  it('uses DEFAULT_MAX_RESULTS when maxResults is omitted', () => {
    const items = Array.from({ length: DEFAULT_MAX_RESULTS + 5 }, (_, i) => i);
    const result = applyMaxResults(items);
    assert.equal(result.returned, DEFAULT_MAX_RESULTS);
  });

  it('handles empty array', () => {
    const result = applyMaxResults([], 10);
    assert.equal(result.total, 0);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.items, []);
  });
});

describe('withPaging', () => {
  it('adds total/returned/truncated without overwriting existing keys', () => {
    const paged = applyMaxResults(Array.from({ length: 60 }, (_, i) => i), 50);
    assert.deepEqual(withPaging({ items: [] }, paged), { items: [], total: 60, returned: 50, truncated: true });
    assert.equal(withPaging({ total: 'devices' }, paged).total, 'devices', 'an existing total keeps its meaning');
  });
});

describe('appendTruncationNotice', () => {
  it('appends notice when truncated', () => {
    const items = [1, 2, 3, 4, 5];
    const result = applyMaxResults(items, 2);
    const text = appendTruncationNotice('hello', result);
    assert.ok(text.startsWith('hello\n\n'));
    assert.ok(text.includes('2 of 5'));
  });

  it('returns text unchanged when not truncated', () => {
    const result = applyMaxResults([1, 2], 10);
    assert.equal(appendTruncationNotice('hello', result), 'hello');
  });
});

// ─── checkDestructiveGuard ───────────────────────────────────────────────────

describe('checkDestructiveGuard', () => {
  it('returns null when confirmDeletion is true', () => {
    assert.equal(checkDestructiveGuard(true, 'Delete foo'), null);
  });

  it('returns warning message when confirmDeletion is false', () => {
    const msg = checkDestructiveGuard(false, 'Delete foo');
    assert.ok(msg !== null);
    assert.ok(msg.includes('Delete foo'));
    assert.ok(msg.includes('confirmDeletion: true'));
  });

  it('returns warning message when confirmDeletion is undefined', () => {
    const msg = checkDestructiveGuard(undefined, 'Delete bar');
    assert.ok(msg !== null);
    assert.ok(msg.includes('Delete bar'));
  });
});

// ─── validateOutputPath ──────────────────────────────────────────────────────

describe('validateOutputPath', () => {
  it('accepts valid absolute paths', () => {
    assert.equal(validateOutputPath('/tmp/output.zip'), null);
    assert.equal(validateOutputPath(absPath('Users/test/output.zip')), null);
  });

  it('rejects relative paths', () => {
    const err = validateOutputPath('relative/path.zip');
    assert.ok(err !== null);
    assert.ok(err.includes('absolute'));
  });

  it('rejects paths with traversal sequences', () => {
    const err = validateOutputPath('/tmp/../etc/passwd');
    assert.ok(err !== null);
    assert.ok(err.includes('traversal'));
  });
});

// ─── formatDeviceTimestamp ───────────────────────────────────────────────────

describe('writeDownloadFile', () => {
  it('creates the folder it is asked to write into (a new folder used to give a raw ENOENT)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dl-'));
    try {
      const target = join(base, 'new', 'deeper', 'file.log');
      await writeDownloadFile(target, Buffer.from('hello'));
      assert.equal(readFileSync(target, 'utf8'), 'hello');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('formatDeviceTimestamp', () => {
  it('formats a UTC date correctly', () => {
    // 2024-03-15 13:05:09 UTC
    const date = new Date('2024-03-15T13:05:09Z');
    assert.equal(formatDeviceTimestamp(date), '2024-03-15-13-05-09');
  });

  it('uses UTC hours — not local time', () => {
    // A date at exactly midnight UTC
    const date = new Date('2024-06-01T00:00:00Z');
    const result = formatDeviceTimestamp(date);
    assert.ok(result.startsWith('2024-06-01-00-'), `Expected UTC midnight, got: ${result}`);
  });

  it('pads single-digit month, day, hour, minute, second', () => {
    const date = new Date('2024-01-02T03:04:05Z');
    assert.equal(formatDeviceTimestamp(date), '2024-01-02-03-04-05');
  });
});

// ─── getStatusEmoji ──────────────────────────────────────────────────────────

describe('getStatusEmoji', () => {
  it('returns green for available', () => {
    assert.equal(getStatusEmoji('available'), '🟢');
    assert.equal(getStatusEmoji('AVAILABLE'), '🟢');
  });

  it('returns yellow for reserved', () => {
    assert.equal(getStatusEmoji('reserved'), '🟡');
  });

  it('returns red for offline', () => {
    assert.equal(getStatusEmoji('offline'), '🔴');
  });

  it('returns fallback for unknown status', () => {
    assert.equal(getStatusEmoji('unknown-status'), '⚪');
  });
});

// ─── formatProvisioningProfileList ──────────────────────────────────────────

describe('formatProvisioningProfileList', () => {
  it('returns empty message for empty array', () => {
    assert.equal(formatProvisioningProfileList([]), 'No provisioning profiles found.');
  });

  it('marks expired profiles with red indicator', () => {
    const expired: ProvisioningProfile = {
      profileName: 'OldProfile',
      profileUUID: 'abc-123',
      applicationPrefix: 'TEAM',
      expirationDate: '2020-01-01T00:00:00Z',
    };
    const result = formatProvisioningProfileList([expired]);
    assert.ok(result.includes('🔴'));
    assert.ok(result.includes('EXPIRED'));
  });

  it('marks profiles expiring within 30 days with yellow indicator', () => {
    const soon = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString();
    const expiringSoon: ProvisioningProfile = {
      profileName: 'SoonProfile',
      profileUUID: 'def-456',
      applicationPrefix: 'TEAM',
      expirationDate: soon,
    };
    const result = formatProvisioningProfileList([expiringSoon]);
    assert.ok(result.includes('🟡'));
    assert.ok(result.includes('EXPIRING SOON'));
  });

  it('marks valid profiles with green indicator', () => {
    const future = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString();
    const valid: ProvisioningProfile = {
      profileName: 'GoodProfile',
      profileUUID: 'ghi-789',
      applicationPrefix: 'TEAM',
      expirationDate: future,
    };
    const result = formatProvisioningProfileList([valid]);
    assert.ok(result.includes('🟢'));
    assert.ok(result.includes('VALID'));
  });
});

describe('formatTestReport', () => {
  const base: TestReport = {
    uuid: 'u', test_id: 1, name: 'Axe Test', status: 'Passed', status_code: 0, success: true,
    start_time: '2026-06-10T13:52:49.656Z', create_time: '2026-06-10T13:52:49.656Z', duration: 1000, project_id: 1,
    has_attachment: 'N', attachment_count: 0, attachments_size: 0,
  };
  it('shows an accessibility line only when the run has an Axe report', () => {
    assert.match(formatTestReport({ ...base, accessibility_report: true }), /Accessibility: Axe report/);
    assert.doesNotMatch(formatTestReport({ ...base, accessibility_report: false }), /Accessibility/);
  });
  it('says a duration of decades is no real duration, and shows a normal one in seconds', () => {
    assert.match(formatTestReport(base), /Duration: 1\.0s \|/);
    assert.match(formatTestReport({ ...base, duration: 1_796_256_322_750 }), /not a real duration: the platform recorded no start/);
  });
  it('an application upload time carries its zone', () => {
    assert.equal(appUploadedAt({ createdAt: Date.UTC(2026, 11, 3, 2, 10, 9), createdAtFormatted: '2026-12-03 02:10:09' }), '2026-12-03 02:10 UTC');
    assert.equal(appUploadedAt({ createdAt: 0, createdAtFormatted: '2026-12-03 02:10:09' }), '2026-12-03 02:10:09');
  });
});

describe('caseInsensitiveEnum', () => {
  it('normalises casing and whitespace to the canonical value and still rejects unknown values', () => {
    assert.equal(osTypeLower().parse('ANDROID'), 'android');
    assert.equal(osTypeLower().parse(' iOS '), 'ios');
    assert.equal(osTypeTitle().parse('android'), 'Android');
    assert.equal(osTypeTitle().parse('IOS'), 'iOS');
    assert.equal(caseInsensitiveEnum(['a', 'B']).parse('b'), 'B');
    assert.equal(osTypeLower().optional().parse(undefined), undefined);
    assert.throws(() => osTypeLower().parse('windows'));
    assert.throws(() => osTypeLower().parse(7));
  });

  it('keeps a default in the published JSON schema when passed as an option (chaining .default() on the wrapper drops it)', () => {
    const withDefault = caseInsensitiveEnum(['android', 'ios'], { default: 'android' });
    const schema = z.toJSONSchema(z.object({ platform: withDefault }), { io: 'input' }) as { properties: Record<string, { default?: string; enum?: string[] }> };
    assert.equal(schema.properties.platform.default, 'android');
    assert.deepEqual(schema.properties.platform.enum, ['android', 'ios']);
    assert.equal(z.object({ platform: withDefault }).parse({}).platform, 'android');
    assert.equal(z.object({ platform: withDefault }).parse({ platform: 'IOS' }).platform, 'ios');
    assert.equal(withDefault.isOptional(), true, 'signatures must not star it as required');
  });
});
