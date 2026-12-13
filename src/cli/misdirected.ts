/**
 * Arguments given to the SERVER (not to `setup`). AI clients start the server with no arguments, so arguments mean a
 * person typed a command, usually a setup command without the word `setup` (`npx … clients add`). In a terminal the
 * server would otherwise sit silently waiting for MCP messages on stdin, which looks like a hang.
 */

/** The first words `setup` understands (src/cli/setup.ts). */
export const SETUP_COMMANDS = [
  'add', 'list', 'default', 'remove', 'test', 'path', 'repair', 'reset', 'doctor', 'clients', 'options', 'option', 'prune',
  'app-login', 'app-logins', 'reports', 'update-policy', 'cleanup', 'uninstall', 'migrate', 'help',
];

/** What to print, and the exit code, for arguments the server does not take. null = start the server as usual. */
export function misdirectedArgs(
  args: string[],
  stdinIsTTY: boolean,
  setupCmd: string,
  version: string
): { text: string; code: number } | null {
  if (args.length === 0) return null;
  const first = args[0];
  if (first === '--version' || first === '-v') return { text: version, code: 0 };
  // A client that passes arguments (none of ours does) is not a person at a terminal: start as before.
  if (!stdinIsTTY) return null;
  const typed = args.join(' ');
  if (SETUP_COMMANDS.includes(first) || first === '--help' || first === '-h') {
    const rest = first === '--help' || first === '-h' ? 'help' : typed;
    return {
      text: `"${typed}" is a setup command. Run it with "setup" in front:\n  ${setupCmd} ${rest}\n`,
      code: 2,
    };
  }
  return {
    text:
      `The server takes no arguments ("${typed}"): an AI client starts it and talks to it over stdin.\n` +
      `To manage profiles and AI clients, run:\n  ${setupCmd} help\n`,
    code: 2,
  };
}
