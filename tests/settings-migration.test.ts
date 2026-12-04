/**
 * Moving the server's own files into the data folder (`setup doctor --migrate`, src/utils/settings-migration.ts) and
 * removing old variables from an AI client's entry (removeEntryVars): only the server's files move, nothing is
 * overwritten, and only OUR entry's variables change.
 */
import { describe, it, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMoves, feedbackProjectOf, planMoves } from '../src/utils/settings-migration.js';
import { projectFolderName } from '../src/utils/remediation.js';
import { removeEntryVars } from '../src/cli/clients.js';

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'dai-migrate-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const put = (path: string, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };

describe('planMoves / applyMoves', () => {
  it('moves only the server\'s files, each kind to its place; feedback keeps its project', () => {
    const root = temp();
    const data = join(root, 'data');
    const app = join(root, 'my-app');
    put(join(app, 'remediation', '20261201093000-ab12.md'));
    put(join(app, 'remediation', '20261201093000-ab12.events.jsonl'));
    put(join(app, 'remediation', '.gitignore'));
    put(join(root, 'maps', 'map-x1.json'));
    put(join(root, 'maps', 'notes.json'));
    put(join(root, 'store', 'feedback', 'proj-abc123', '20261130120000-ffff.md'));
    put(join(root, 'store', 'test-frameworks.json'));
    const moves = planMoves([
      { kind: 'feedback', folder: join(app, 'remediation') },
      { kind: 'maps', folder: join(root, 'maps') },
      { kind: 'feedback', folder: join(root, 'store', 'feedback'), projectFolders: true },
      { kind: 'frameworks', folder: join(root, 'store') },
    ], data);
    const project = projectFolderName(app);
    assert.equal(feedbackProjectOf(join(app, 'remediation')), project);
    assert.deepEqual(moves.map((m) => m.to).sort(), [
      join(data, 'feedback', project, '20261201093000-ab12.events.jsonl'),
      join(data, 'feedback', project, '20261201093000-ab12.md'),
      join(data, 'feedback', 'proj-abc123', '20261130120000-ffff.md'),
      join(data, 'maps', 'map-x1.json'),
      join(data, 'test-frameworks.json'),
    ].sort());
    const r = applyMoves(moves);
    assert.equal(r.moved.length, 5);
    assert.ok(existsSync(join(app, 'remediation', '.gitignore')), 'not one of the server\'s files');
    assert.ok(existsSync(join(root, 'maps', 'notes.json')));
  });

  it('never overwrites, and a file already in place is not moved onto itself', () => {
    const root = temp();
    put(join(root, 'old', 'test-summary-20261201-0930.html'), 'old');
    put(join(root, 'data', 'reports', 'test-summary-20261201-0930.html'), 'new');
    put(join(root, 'data', 'reports', 'device-health-20261201-1000.html'));
    const moves = planMoves([{ kind: 'reports', folder: join(root, 'old') }, { kind: 'reports', folder: join(root, 'data', 'reports') }], join(root, 'data'));
    assert.equal(moves.length, 1, 'the data folder\'s own reports stay');
    const r = applyMoves(moves);
    assert.equal(r.kept.length, 1);
    assert.equal(readFileSync(join(root, 'data', 'reports', 'test-summary-20261201-0930.html'), 'utf8'), 'new');
    assert.equal(readFileSync(join(root, 'old', 'test-summary-20261201-0930.html'), 'utf8'), 'old');
  });
});

describe('removeEntryVars', () => {
  it('Codex TOML: only our .env table loses the named variables; other tables and keys stay', () => {
    const file = join(temp(), 'config.toml');
    writeFileSync(file, [
      'model = "x"', '',
      '[mcp_servers.digital-ai-testing]', 'command = "node"', 'args = ["a"]', '',
      '[mcp_servers.digital-ai-testing.env]', 'MCP_DEBUG_MODE = "true"', 'MCP_TOOLSETS = "core"', '',
      '[mcp_servers.other.env]', 'MCP_DEBUG_MODE = "true"', '',
    ].join('\n'));
    const r = removeEntryVars({ id: 'codex', label: 'Codex', format: 'codex-toml', file, detected: true }, ['MCP_DEBUG_MODE']);
    assert.deepEqual(r.removed, ['MCP_DEBUG_MODE']);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /MCP_TOOLSETS = "core"/);
    assert.match(text, /\[mcp_servers\.other\.env\]\nMCP_DEBUG_MODE = "true"/);
    assert.equal((text.match(/MCP_DEBUG_MODE/g) ?? []).length, 1);
    assert.match(text, /^model = "x"/);
    assert.ok(existsSync(`${file}.digital-ai-testing.bak`));
  });

  it('JSON: nothing to remove leaves the file untouched (no backup)', () => {
    const file = join(temp(), 'mcp.json');
    writeFileSync(file, JSON.stringify({ mcpServers: { 'digital-ai-testing': { command: 'n', env: { MCP_TOOLSETS: 'core' } } } }));
    const r = removeEntryVars({ id: 'cursor', label: 'Cursor', format: 'mcpServers', file, detected: true }, ['MCP_REPORT_DIR']);
    assert.deepEqual(r.removed, []);
    assert.equal(existsSync(`${file}.digital-ai-testing.bak`), false);
  });
});
