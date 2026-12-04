/**
 * MCP_DATA_DIR: one folder for the server's own files (app maps, framework choices, the update-check state), with the
 * settings for one kind of file still winning, and the credential store, reports and the local copy of the server
 * deliberately left where they are. src/utils/data-dir.ts.
 */
import { describe, it, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dataFolderStatusLine, explorationDir, legacyExplorationDir } from '../src/utils/data-dir.js';
import { choiceStorePath } from '../src/utils/framework-choice.js';
import { updateStateFile } from '../src/utils/update-check.js';
import { storeDir } from '../src/utils/credential-store.js';
import { installRoot } from '../src/utils/managed-install.js';
import { mapStorageWarning } from '../src/utils/map-storage.js';
import { saveManifest } from '../src/tools/exploration-tools.js';

const E = (vars: Record<string, string>) => vars as NodeJS.ProcessEnv;
const data = join(tmpdir(), 'dai-data-x');
const store = join(tmpdir(), 'dai-store-x');

describe('the files MCP_DATA_DIR holds', () => {
  it('maps go to its maps/ folder; MCP_EXPLORATION_DIR still wins', () => {
    assert.equal(explorationDir(E({ MCP_DATA_DIR: data, MCP_CREDENTIAL_STORE_DIR: store })), join(data, 'maps'));
    assert.equal(explorationDir(E({ MCP_DATA_DIR: data, MCP_CREDENTIAL_STORE: 'off' })), join(data, 'maps'), 'also with the credential store off (Docker, CI)');
    assert.equal(explorationDir(E({ MCP_DATA_DIR: data, MCP_EXPLORATION_DIR: '/elsewhere/maps' })), '/elsewhere/maps');
  });

  it('framework choices go to it; MCP_FRAMEWORK_CHOICE_DIR still wins', () => {
    assert.equal(choiceStorePath(E({ MCP_DATA_DIR: data, MCP_CREDENTIAL_STORE_DIR: store })), join(data, 'test-frameworks.json'));
    assert.equal(choiceStorePath(E({ MCP_DATA_DIR: data, MCP_FRAMEWORK_CHOICE_DIR: '/elsewhere' })), join('/elsewhere', 'test-frameworks.json'));
  });

  it('the update-check state goes to it (once a day survives a container restart)', () => {
    assert.equal(updateStateFile(E({ MCP_DATA_DIR: data })), join(data, 'update-check.json'));
  });

  it('an empty or blank value counts as not set', () => {
    assert.equal(explorationDir(E({ MCP_DATA_DIR: '  ', MCP_CREDENTIAL_STORE_DIR: store })), join(store, 'maps'));
    assert.equal(updateStateFile(E({ MCP_DATA_DIR: '' })), join(tmpdir(), 'digital-ai-testing-mcp-update-check.json'));
  });
});

describe('without MCP_DATA_DIR nothing moves', () => {
  it('maps and framework choices stay in the settings folder, the update-check state in the temp folder', () => {
    assert.equal(explorationDir(E({ MCP_CREDENTIAL_STORE_DIR: store })), join(store, 'maps'));
    assert.equal(explorationDir(E({ MCP_CREDENTIAL_STORE: 'off' })), legacyExplorationDir());
    assert.equal(choiceStorePath(E({ MCP_CREDENTIAL_STORE_DIR: store })), join(store, 'test-frameworks.json'));
    assert.equal(updateStateFile(E({})), join(tmpdir(), 'digital-ai-testing-mcp-update-check.json'));
  });
});

describe('what MCP_DATA_DIR deliberately does not move', () => {
  it('the saved profiles and keys, and the local copy of the server', () => {
    const env = E({ MCP_DATA_DIR: data, MCP_CREDENTIAL_STORE_DIR: store });
    assert.equal(storeDir(env), store, 'the keychain names keys after the store folder: moving it would leave them behind');
    assert.equal(installRoot(env), join(store, 'server'), 'setup creates the local copy from a terminal that does not see the client settings');
  });
});

describe('a map saved with MCP_DATA_DIR set', () => {
  const saved = { data: process.env.MCP_DATA_DIR, maps: process.env.MCP_EXPLORATION_DIR };
  const dir = mkdtempSync(join(tmpdir(), 'dai-data-real-'));
  afterEach(() => {
    for (const [k, v] of [['MCP_DATA_DIR', saved.data], ['MCP_EXPLORATION_DIR', saved.maps]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  });

  it('is written to <data>/maps, the folder created as needed', () => {
    process.env.MCP_DATA_DIR = dir;
    delete process.env.MCP_EXPLORATION_DIR;
    const file = saveManifest('map-datadir1', { app: { platform: 'android', appId: 'com.example.app' }, device: { name: 'P', os: 'Android', version: '14' }, startedAt: '', stoppedBecause: 'x', screens: [], taps: 0, notes: [] });
    assert.equal(file, join(dir, 'maps', 'map-datadir1.json'));
    assert.ok(existsSync(file!));
    assert.equal(JSON.parse(readFileSync(file!, 'utf8')).app.appId, 'com.example.app');
  });
});

describe('where the files are, as get_server_info and setup doctor say', () => {
  const paths = { maps: '/d/maps', frameworks: '/d/test-frameworks.json', updateCheck: '/d/update-check.json' };
  it('names the folder and the setting, and any file a narrower setting moved elsewhere', () => {
    assert.match(dataFolderStatusLine(paths, E({ MCP_DATA_DIR: '/d' })), /^Data folder: \/d \(MCP_DATA_DIR\): maps \/d\/maps; framework choices \/d\/test-frameworks\.json; update check \/d\/update-check\.json$/);
    assert.match(dataFolderStatusLine(paths, E({ MCP_DATA_DIR: '/d', MCP_EXPLORATION_DIR: '/m' })), /\(MCP_DATA_DIR\), except maps \(MCP_EXPLORATION_DIR\):/);
    assert.match(dataFolderStatusLine(paths, E({})), /^Data folder: not set \(MCP_DATA_DIR keeps these in one folder\): maps /);
  });
  it('names where feedback notes go even while feedback reporting is off', async () => {
    const { feedbackWhere } = await import('../src/utils/remediation.js');
    assert.match(dataFolderStatusLine({ ...paths, feedback: '/d/feedback/<project>' }, E({ MCP_DATA_DIR: '/d' })), /; feedback notes \/d\/feedback\/<project> \(written only while feedback reporting is on\)$/);
    assert.match(feedbackWhere(E({ MCP_DATA_DIR: '/d' })), /^[\\/]d[\\/]feedback[\\/]<project>$/);
    assert.equal(feedbackWhere(E({ MCP_FEEDBACK_DIR: '/notes' })), '/notes (MCP_FEEDBACK_DIR)');
    assert.equal(feedbackWhere(E({ MCP_CREDENTIAL_STORE: 'off' })), 'mcp-feedback/ in the project the client works in');
  });
  it('under Docker without MCP_DATA_DIR it says the files are lost with the container', () => {
    const saved = process.env.MCP_DEPLOYMENT_MODE;
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    try {
      assert.match(dataFolderStatusLine(paths, E({})), /lost when it stops: mount a folder and set MCP_DATA_DIR/);
      assert.doesNotMatch(dataFolderStatusLine(paths, E({ MCP_DATA_DIR: '/d' })), /lost/);
    } finally { if (saved === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = saved; }
  });
});

describe('the Docker warning with MCP_DATA_DIR', () => {
  const saved = process.env.MCP_DEPLOYMENT_MODE;
  afterEach(() => { if (saved === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = saved; });
  it('none when the data folder is mounted; named when it is set without a mount', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    assert.equal(mapStorageWarning(E({ MCP_DATA_DIR: '/data' }), ['/data']), null);
    assert.equal(mapStorageWarning(E({ MCP_DATA_DIR: '/data/' }), ['/data']), null, 'a trailing slash');
    assert.match(mapStorageWarning(E({ MCP_DATA_DIR: '/data' }), ['/etc/hosts']) ?? '', /MCP_DATA_DIR is set to \/data, but that is not a mounted folder/);
    // A map folder of its own wins: its mount is the one that counts.
    assert.match(mapStorageWarning(E({ MCP_DATA_DIR: '/data', MCP_EXPLORATION_DIR: '/maps' }), ['/data']) ?? '', /MCP_EXPLORATION_DIR is set to \/maps/);
  });
});

describe('reports in the data folder (MCP_REPORTS_IN_DATA_DIR)', async () => {
  const { configuredReportFolder, reportFolderStatusLine } = await import('../src/utils/report-folder.js');
  const saved = { data: process.env.MCP_DATA_DIR, sw: process.env.MCP_REPORTS_IN_DATA_DIR, rd: process.env.MCP_REPORT_DIR };
  afterEach(() => {
    for (const [k, v] of [['MCP_DATA_DIR', saved.data], ['MCP_REPORTS_IN_DATA_DIR', saved.sw], ['MCP_REPORT_DIR', saved.rd]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('with the switch on and a data folder named, reports go to <data>/reports', () => {
    assert.deepEqual(configuredReportFolder(E({ MCP_DATA_DIR: data, MCP_REPORTS_IN_DATA_DIR: 'true' })), { dir: join(data, 'reports'), source: 'data-dir' });
  });

  it('the switch alone picks nothing: the default settings folder was not chosen by the user', () => {
    assert.equal(configuredReportFolder(E({ MCP_REPORTS_IN_DATA_DIR: 'true', MCP_DEPLOYMENT_MODE: 'docker' })), null);
    process.env.MCP_REPORTS_IN_DATA_DIR = 'true';
    delete process.env.MCP_DATA_DIR; delete process.env.MCP_REPORT_DIR;
    assert.match(reportFolderStatusLine(), /MCP_REPORTS_IN_DATA_DIR is on, but MCP_DATA_DIR names no folder, so it does nothing/);
  });

  it('off, or not set: the data folder holds no reports', () => {
    assert.equal(configuredReportFolder(E({ MCP_DATA_DIR: data, MCP_REPORTS_IN_DATA_DIR: 'false', MCP_DEPLOYMENT_MODE: 'docker' })), null);
    assert.equal(configuredReportFolder(E({ MCP_DATA_DIR: data, MCP_DEPLOYMENT_MODE: 'docker' })), null);
  });

  it('MCP_REPORT_DIR, when an older entry still sets it, wins', () => {
    assert.deepEqual(configuredReportFolder(E({ MCP_DATA_DIR: data, MCP_REPORTS_IN_DATA_DIR: 'true', MCP_REPORT_DIR: '/team/reports' })), { dir: '/team/reports', source: 'env' });
  });

  it('get_server_info names it', () => {
    process.env.MCP_DATA_DIR = data; process.env.MCP_REPORTS_IN_DATA_DIR = 'yes'; delete process.env.MCP_REPORT_DIR;
    assert.equal(reportFolderStatusLine(), `Report folder: ${join(data, 'reports')} (MCP_REPORTS_IN_DATA_DIR, in MCP_DATA_DIR)`);
  });
});
