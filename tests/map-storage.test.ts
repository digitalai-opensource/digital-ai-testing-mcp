/**
 * Where app maps are kept: the server's settings folder by default, the temp folder with
 * the credential store off, MCP_EXPLORATION_DIR when set; a warning under Docker unless that folder is mounted; and a
 * map's content handed back by the agent is usable again.
 */
import { describe, it, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { explorationDir, legacyExplorationDir } from '../src/tools/exploration-tools.js';
import { isMountedFolder, mapStorageWarning } from '../src/utils/map-storage.js';

const saved = { mode: process.env.MCP_DEPLOYMENT_MODE };
afterEach(() => { if (saved.mode === undefined) delete process.env.MCP_DEPLOYMENT_MODE; else process.env.MCP_DEPLOYMENT_MODE = saved.mode; });

describe('the map folder', () => {
  it('is the settings folder’s maps when the store is on, the temp folder when it is off, the variable when set', () => {
    assert.equal(explorationDir({ MCP_CREDENTIAL_STORE_DIR: join(tmpdir(), 'store-x') } as NodeJS.ProcessEnv), join(tmpdir(), 'store-x', 'maps'));
    assert.equal(explorationDir({ MCP_CREDENTIAL_STORE: 'off' } as NodeJS.ProcessEnv), legacyExplorationDir());
    assert.equal(explorationDir({ MCP_EXPLORATION_DIR: '/data/maps' } as NodeJS.ProcessEnv), '/data/maps');
  });
});

describe('the Docker warning', () => {
  it('none for a local install', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'local';
    assert.equal(mapStorageWarning({}, []), null);
  });
  it('under Docker: maps last until the container stops, unless the folder is mounted', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    assert.match(mapStorageWarning({}, ['/etc/hosts']) ?? '', /kept only until the container stops[\s\S]*-v <folder>:\/data with MCP_DATA_DIR=\/data/);
    assert.equal(mapStorageWarning({ MCP_EXPLORATION_DIR: '/data/maps' }, ['/etc/hosts', '/data/maps']), null);
    assert.equal(mapStorageWarning({ MCP_EXPLORATION_DIR: '/data/maps/team' }, ['/data/maps']), null, 'inside a mount');
  });
  it('the variable set without a mount is named: it does not keep maps', () => {
    process.env.MCP_DEPLOYMENT_MODE = 'docker';
    assert.match(mapStorageWarning({ MCP_EXPLORATION_DIR: '/data/maps' }, ['/etc/hosts']) ?? '', /MCP_EXPLORATION_DIR is set to \/data\/maps, but that is not a mounted folder/);
  });
  it('isMountedFolder matches the folder or one inside it, never a lookalike', () => {
    assert.ok(isMountedFolder('/data/maps', ['/data/maps']));
    assert.ok(!isMountedFolder('/data/maps-old', ['/data/maps']));
  });
});
