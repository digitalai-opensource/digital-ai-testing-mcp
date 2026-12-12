import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { misdirectedArgs, SETUP_COMMANDS } from '../src/cli/misdirected.js';

const CMD = 'npx.cmd -y digital-ai-testing-mcp@3.0.3-beta.4 setup';

describe('arguments given to the server instead of setup', () => {
  it('starts the server as usual with no arguments', () => {
    expect(misdirectedArgs([], true, CMD, '1.0.0')).toBeNull();
    expect(misdirectedArgs([], false, CMD, '1.0.0')).toBeNull();
  });

  it('names the setup command for a setup command typed without "setup" in a terminal', () => {
    const hit = misdirectedArgs(['clients', 'add'], true, CMD, '1.0.0');
    expect(hit?.code).toBe(2);
    expect(hit?.text).toContain('"clients add" is a setup command');
    expect(hit?.text).toContain(`${CMD} clients add`);
  });

  it('points --help at setup help and anything else at setup help with a reason', () => {
    expect(misdirectedArgs(['--help'], true, CMD, '1.0.0')?.text).toContain(`${CMD} help`);
    const other = misdirectedArgs(['--stdio'], true, CMD, '1.0.0');
    expect(other?.code).toBe(2);
    expect(other?.text).toContain('takes no arguments');
    expect(other?.text).toContain(`${CMD} help`);
  });

  it('prints the version for --version, terminal or not', () => {
    expect(misdirectedArgs(['--version'], false, CMD, '3.0.3')).toEqual({ text: '3.0.3', code: 0 });
    expect(misdirectedArgs(['-v'], true, CMD, '3.0.3')?.code).toBe(0);
  });

  it('still starts the server when the arguments do not come from a terminal (a client)', () => {
    expect(misdirectedArgs(['clients', 'add'], false, CMD, '1.0.0')).toBeNull();
  });

  it('knows every command setup dispatches', () => {
    const src = readFileSync(new URL('../src/cli/setup.ts', import.meta.url), 'utf8');
    const dispatched = new Set([...src.matchAll(/command === '([a-z-]+)'/g)].map((m) => m[1]));
    for (const c of dispatched) expect(SETUP_COMMANDS).toContain(c);
  });
});
