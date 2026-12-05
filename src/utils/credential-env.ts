/**
 * Generated tests read the Digital.ai access key from the environment — never from a literal in the files.
 * No generated file carries the key, not even as a fallback; a missing variable
 * fails fast with a message that says what to set.
 * The Test Orchestrator wiring reads the same variable.
 */

export const ACCESS_KEY_ENV = 'DIGITAL_AI_ACCESS_KEY';
const MISSING = `Set the ${ACCESS_KEY_ENV} environment variable to your Digital.ai access key`;

/** Java: fails at class initialisation with the message instead of sending a null capability. */
export const JAVA_KEY_EXPR = `java.util.Objects.requireNonNull(System.getenv("${ACCESS_KEY_ENV}"), "${MISSING}")`;
/** Python: needs `import os`; PYTHON_KEY_GUARD runs first, so a missing variable never reaches it as a bare KeyError. */
export const PYTHON_KEY_EXPR = `os.environ["${ACCESS_KEY_ENV}"]`;
/**
 * Python: right after the imports, so a missing key stops the run with what to set. Without it the module stopped at
 * load with a bare `KeyError: 'DIGITAL_AI_ACCESS_KEY'`, which read as a bug in the test.
 */
export const PYTHON_KEY_GUARD = [
  `if not os.environ.get("${ACCESS_KEY_ENV}"):`,
  `    raise RuntimeError("${MISSING} (from the Digital.ai Testing portal) before running the tests.")`,
].join('\n');
export const JS_KEY_EXPR = `process.env.${ACCESS_KEY_ENV}`;
/** First line of a generated JS config: stop before any session request when the key is missing. */
export const JS_KEY_GUARD = `if (!process.env.${ACCESS_KEY_ENV}) throw new Error('${MISSING} before running the tests.');`;
/** Robot Framework: `%{VAR}` without a default fails with "Environment variable '%{…}' not found". */
export const ROBOT_KEY_EXPR = `%{${ACCESS_KEY_ENV}}`;

/** Add `import os` to a Python module that lacks it (before the first import). */
export function ensurePythonImportOs(src: string): string {
  if (/^import os\s*$/m.test(src)) return src;
  return /^(import |from )/m.test(src) ? src.replace(/^(import |from )/m, 'import os\n$1') : `import os\n${src}`;
}

/** Add the Python guard after the module's first block of imports (once). Needs `import os` there. */
export function addPythonKeyGuard(src: string): string {
  if (src.includes(PYTHON_KEY_GUARD)) return src;
  const lines = src.split('\n');
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^(import|from)\s/.test(lines[i])) last = i;
    else if (/^(class|def|async def|@)\b|^[A-Za-z_]\w*\s*=/.test(lines[i])) break;
  }
  lines.splice(last + 1, 0, '', PYTHON_KEY_GUARD);
  return lines.join('\n');
}

/** Prepend the JS guard after any leading comment lines. */
export function addJsKeyGuard(src: string): string {
  if (src.includes(JS_KEY_GUARD)) return src;
  const lines = src.split('\n');
  let i = 0;
  while (i < lines.length && /^\s*(\/\/.*)?$/.test(lines[i])) i++;
  lines.splice(i, 0, JS_KEY_GUARD);
  return lines.join('\n');
}

/**
 * Where the key of a test run in a terminal comes from. The server's own key lives in its saved profile (OS keychain)
 * and is never exported: agents that found the variable unset stopped with nothing to tell the user.
 */
export const KEY_NOT_PASSED_NOTE =
  `This server's own key (its saved profile, kept in the OS keychain) is NOT passed to tests run in a terminal: when ${ACCESS_KEY_ENV} is not set there, ` +
  'the USER sets it in their own shell or CI secrets, with their access key from the Digital.ai Testing web portal. ' +
  "Never read it out of the keychain, the credential store or the server's settings, and never ask for it in the chat. " +
  'The key set there also decides which project the runs are reported in: use a key of the project the build is in.';

/** A key-free .env.example listing what the generated project needs. */
export const ENV_EXAMPLE_FILE = {
  filename: '.env.example',
  content: [
    '# Environment the generated tests need. Never commit real values.',
    `# Set it in your shell or CI secrets; if you copy this to .env, add .env to .gitignore first.`,
    `${ACCESS_KEY_ENV}=`,
    '',
  ].join('\n'),
};

/**
 * The .env.example of tests written from an exploration: every variable they read, EMPTY, so an agent does not
 * write its own file with values nobody chose.
 */
export function envExampleFor(required: string[], optional: string[] = [], hints: Record<string, string> = {}): { filename: string; content: string } {
  return {
    filename: '.env.example',
    content: [
      '# Environment the generated tests need. Never commit real values; the user fills these in, nobody else.',
      `# Set them in your shell or CI secrets; if you copy this to .env, add .env to .gitignore first.`,
      `${ACCESS_KEY_ENV}=`,
      ...required.filter((v) => v !== ACCESS_KEY_ENV).map((v) => `${v}=`),
      ...(optional.length ? [
        '',
        '# Optional. TEST_DATA_* of a drop-down: it keeps the value it shows unless set to the start of one of its options.',
        '# TEST_EXPECT_*: a text the app shows after that form is submitted successfully; the result is not checked until set.',
        ...optional.map((v) => `# ${v}=${hints[v] ? `   (${hints[v]})` : ''}`),
      ] : []),
      '',
    ].join('\n'),
  };
}

export interface CredentialSetup {
  envVar: string;
  bash: string;
  powershell: string;
  ci: string;
  gitignore: string;
  /** The server's own key is not the test run's: see KEY_NOT_PASSED_NOTE. */
  serverKey: string;
}

export const CREDENTIAL_SETUP: CredentialSetup = {
  envVar: ACCESS_KEY_ENV,
  bash: `export ${ACCESS_KEY_ENV}='<your access key>'`,
  powershell: `$env:${ACCESS_KEY_ENV} = '<your access key>'   # current session; setx ${ACCESS_KEY_ENV} "<key>" to persist`,
  ci: `Store the key as a CI secret and expose it as ${ACCESS_KEY_ENV} to the test step.`,
  gitignore: 'The generated files contain no key. If you keep the key in a .env file, add .env to .gitignore before committing.',
  serverKey: KEY_NOT_PASSED_NOTE,
};

/** One paragraph for the human-readable output. */
export const CREDENTIAL_SETUP_TEXT =
  `**Access key:** the generated files contain no key — they read \`${ACCESS_KEY_ENV}\` and stop with a clear message if ` +
  `it is unset. Set it before the first run: \`${CREDENTIAL_SETUP.bash}\` (macOS/Linux) or ` +
  `\`$env:${ACCESS_KEY_ENV} = '<your access key>'\` (PowerShell). In CI, store it as a secret. Use the key from your ` +
  'Digital.ai profile — the agent should ask the user rather than paste it into chat or files. ' + KEY_NOT_PASSED_NOTE;
