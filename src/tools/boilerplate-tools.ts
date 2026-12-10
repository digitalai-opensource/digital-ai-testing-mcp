import { canonicalBrowserName } from '../utils/browser-name.js';
import { z } from 'zod';
import { caseInsensitiveEnum } from '../utils/schema.js';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, dirname, isAbsolute, resolve } from 'path';
import { fileURLToPath } from 'url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getMyAccountInfo } from '../api/users.js';
import { getApplicationInfo, getApplications } from '../api/applications.js';
import { missingBuildText, BUILD_NOT_FOUND_RE } from '../utils/missing-build.js';
import type { Application } from '../types/digital-ai.js';
import { buildsForRef } from '../api/app-builds.js';
import { chooseDemoBuild } from '../api/demo-builds.js';
import { getActiveUrl } from '../api/client.js';
import { listActiveSessions, AUTOMOTIVE_RESOLUTIONS, type AutomotiveResolution } from '../api/webdriver.js';
import { outputFormatParam, respond } from '../utils/output-format.js';
import { staleBuildRemedy, serverFsInstallNotice, serverFsProjectDirParam } from '../utils/locality.js';
import { isLocalFilesystem, getDeploymentMode } from '../utils/deployment-mode.js';
import { validateOutputPath, validateInputPath } from '../utils/path-guard.js';
import { resolveManifest, absoluteExplorationPath } from './exploration-tools.js';
import { exportManifest } from '../utils/exploration-files.js';
import { explorationDir } from '../utils/data-dir.js';
import { repairGuardIssues } from '../utils/repair-guard.js';
import { learnedMinSdk, learnedMinSdkNote, minVersionClause } from '../utils/app-min-sdk.js';
import type { Manifest } from '../api/app-crawl.js';
import { codegenInput } from '../utils/exploration-flows.js';
import { renderFlowTests, envVarsFor, optionalEnvVarsFor, optionHintsFor, expectEnvVarsFor, LOGIN_PASSWORD_ENV, type CodegenFlow, type CodegenLogin, type CodegenLanguage } from '../utils/flow-codegen.js';
import { decideFramework, existingFrameworkFits, MOBILE_LANGUAGES, WEB_LANGUAGES } from '../utils/framework-choice.js';
import { isLocalClient } from './report-tools.js';
import { projectNoteFor } from './application-tools.js';
import {
  ACCESS_KEY_ENV,
  JAVA_KEY_EXPR,
  PYTHON_KEY_EXPR,
  PYTHON_KEY_GUARD,
  addPythonKeyGuard,
  JS_KEY_EXPR,
  JS_KEY_GUARD,
  ROBOT_KEY_EXPR,
  ensurePythonImportOs,
  addJsKeyGuard,
  ENV_EXAMPLE_FILE,
  envExampleFor,
  CREDENTIAL_SETUP,
  CREDENTIAL_SETUP_TEXT,
  KEY_NOT_PASSED_NOTE,
} from '../utils/credential-env.js';
import {
  AGENT_PROJECT_PATH,
  CONFIG_TEMPLATE_PATH,
  GITIGNORE_ADVICE,
  JDK_TRUST_NOTE,
  LIB_GITIGNORE,
  LIB_GITIGNORE_PATH,
  ORCHESTRATOR_GITIGNORE,
  ORCHESTRATOR_GITIGNORE_PATH,
  addOrchestrationToGradle,
  addOrchestrationToMaven,
  buildConfigTemplate,
  decideOrchestration,
  resolveMaxRetryAttempts,
  type OrchestrationInfo,
} from '../utils/test-orchestrator.js';
import {
  buildAgentDownloadCommands,
  installAgentIntoProject,
  resolveAgentSource,
} from '../api/test-orchestrator.js';

type Platform = 'android' | 'ios';
type Language = 'java-junit5' | 'java-testng' | 'nodejs' | 'python' | 'robot';
type ProjectType = 'standalone-gradle' | 'standalone-maven' | 'android-gradle-submodule';
/** 'flat' = one test method with inline steps; 'page-objects' = one class per screen + a test that reads as the flow. */
type Structure = 'flat' | 'page-objects';

interface BoilerplateFile {
  /** Display name shown in output headings and JSON keys. */
  filename: string;
  /** Actual filename on disk inside the boilerplate directory. */
  diskName: string;
  /** Code fence language hint for human output. */
  lang: string;
  /** True when this is a setup-instructions prose file, not runnable source. */
  isInstructions?: boolean;
  /** Read from resources/boilerplate/shared/<sharedDir>/ instead of the platform/language folder. */
  sharedDir?: string;
}

/**
 * Maven's own JVM prints the test output and assertion messages. On Windows it wrote them in the ANSI code page, so an
 * app's "••3563" came out as "��3563" in Git Bash (Maven 3.9, JDK 21; the surefire argLine did not help, this file did).
 */
const MAVEN_JVM_CONFIG: BoilerplateFile = { filename: '.mvn/jvm.config', diskName: 'jvm.config', lang: 'text', sharedDir: 'maven' };

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOILERPLATE_DIR = join(PACKAGE_ROOT, 'resources', 'boilerplate');

const PLATFORM_DIR: Record<Platform, string> = {
  android: 'Android-Native',
  ios: 'iOS-Native',
};

const LANGUAGE_SUBDIR: Record<Platform, Record<Language, string>> = {
  android: {
    'java-junit5': 'Java JUnit5',
    'java-testng': 'java TestNG',
    'nodejs':      'NodeJS (WebDriver)',
    'python':      'Python',
    'robot':       'Robot Framework',
  },
  ios: {
    'java-junit5': 'java-JUnit5',
    'java-testng': 'java-TestNG',
    'nodejs':      'NodeJS (WebDriver)',
    'python':      'Python',
    'robot':       'Robot Framework',
  },
};

function getFilesForVariant(
  platform: Platform,
  language: Language,
  isAppiumOss: boolean,
  projectType?: ProjectType,
  structure: Structure = 'flat',
  placeholder = false
): BoilerplateFile[] {
  const testBase = platform === 'android' ? 'AndroidNative' : 'iOSNative';
  const ossSuffix = isAppiumOss ? '-oss' : '';
  // Page objects: Java needs java-client 11 / Selenium 4 (Appium Server templates); Node works on both modes.
  const po = structure === 'page-objects' && (language === 'nodejs' || ((language === 'java-junit5' || language === 'java-testng') && isAppiumOss));
  const javaScreens = (dir: string): BoilerplateFile[] =>
    (placeholder ? ['BaseScreen', 'AppScreen'] : ['BaseScreen', 'LoginScreen', 'DashboardScreen', 'PaymentScreen'])
      .map((c) => ({ filename: `${dir}screens/${c}.java`, diskName: `${c}.java`, lang: 'java', sharedDir: 'java-screens' }));
  const nodeScreens = (): BoilerplateFile[] =>
    (placeholder ? ['AppScreen', 'PlaceholderScreen'] : ['AppScreen', 'LoginScreen', 'DashboardScreen', 'PaymentScreen'])
      .map((c) => ({ filename: `test/screenobjects/${c}.js`, diskName: `${c}.js`, lang: 'javascript', sharedDir: 'node-screens' }));

  switch (language) {
    case 'java-junit5':
    case 'java-testng': {
      const javaClass = platform === 'android' ? 'LocalAndroidTest' : 'LocaliOSTest';
      const javaPath = `src/test/java/${javaClass}.java`;
      const testDisk = `${testBase}${ossSuffix}${po ? '-po' : ''}.java`;
      if (projectType === 'android-gradle-submodule') {
        return [
          { filename: `e2e-tests/${javaPath}`,   diskName: testDisk,             lang: 'java' },
          ...(po ? javaScreens('e2e-tests/src/test/java/') : []),
          { filename: 'e2e-tests/build.gradle',  diskName: `gradle${ossSuffix}`, lang: 'groovy' },
        ];
      }
      if (projectType === 'standalone-maven') {
        return [
          { filename: javaPath,   diskName: testDisk,            lang: 'java' },
          ...(po ? javaScreens('src/test/java/') : []),
          { filename: 'pom.xml',  diskName: `maven${ossSuffix}`, lang: 'xml' },
          MAVEN_JVM_CONFIG,
        ];
      }
      // standalone-gradle (default) — also return pom.xml so users have both options
      return [
        { filename: javaPath,       diskName: testDisk,             lang: 'java' },
        ...(po ? javaScreens('src/test/java/') : []),
        { filename: 'build.gradle', diskName: `gradle${ossSuffix}`, lang: 'groovy' },
        { filename: 'pom.xml',      diskName: `maven${ossSuffix}`,  lang: 'xml' },
        MAVEN_JVM_CONFIG,
      ];
    }
    case 'nodejs': {
      const shellDisk = platform === 'android'
        ? (isAppiumOss ? 'Shell-oss' : 'Shell')
        : (isAppiumOss ? 'Shell-oss.txt' : 'Shell.txt');
      return [
        { filename: 'package.json',   diskName: isAppiumOss ? 'package-oss.json' : 'package.json', lang: 'json' },
        { filename: 'wdio.conf.js',   diskName: isAppiumOss ? 'wdio-oss.conf.js' : 'wdio.conf.js', lang: 'javascript' },
        // Full path: wdio.conf.js loads ./test/specs/<Test>.js. A bare filename saved at the project root ran ZERO tests
        // ("0 spec files", no error).
        { filename: `test/specs/${testBase}.js`, diskName: `${testBase}${po ? '-po' : ''}.js`,      lang: 'javascript' },
        ...(po ? nodeScreens() : []),
        { filename: 'setup-steps.sh', diskName: shellDisk,                                          lang: 'sh', isInstructions: true },
      ];
    }
    case 'python': {
      const pipSuffix = isAppiumOss ? '-oss' : '';
      const pipExt = platform === 'android' ? '' : '.txt';
      return [
        { filename: `${testBase}.py`,   diskName: `${testBase}${ossSuffix}.py`,   lang: 'python' },
        { filename: 'requirements.txt', diskName: `pip${pipSuffix}${pipExt}`,     lang: 'text' },
      ];
    }
    case 'robot':
      // Appium Server only — the handler refuses Grid projects before this point.
      return [
        { filename: `tests/${testBase}.robot`,     diskName: `${testBase}-oss.robot`, lang: 'robotframework' },
        { filename: 'tests/DigitalAiReport.py',    diskName: 'DigitalAiReport.py',    lang: 'python' },
        { filename: 'requirements.txt',            diskName: 'pip-oss.txt',           lang: 'text' },
      ];
  }
}

// Gradle templates declare `repositories { mavenCentral() }` so the default standalone project resolves its
// dependencies (without it every standalone build failed: "no repositories are defined"). Inside an existing
// Android project the module must NOT declare repositories: they are centralised in settings.gradle, often with
// RepositoriesMode.FAIL_ON_PROJECT_REPOS, which turns a module-level block into a build error.
export function adaptGradleForProjectType(content: string, projectType?: ProjectType): string {
  if (projectType !== 'android-gradle-submodule') return content;
  return content.replace(
    /^\/\/ Standalone use only[^\n]*\r?\nrepositories \{ mavenCentral\(\) \}\r?\n(\r?\n)?/m,
    ''
  );
}

// ── Fabricated-test detector ──────────────────────────────────────
// A backstop for an agent that
// hand-writes (or fills) a test with invented selectors and ships it. Pure string
// scan, no network — unit-testable. High-severity hits mean the script is NOT
// runnable as-is and must not be delivered as finished.
export interface ScriptIssue {
  severity: 'high' | 'warn' | 'info';
  label: string;
  detail: string;
}

/**
 * A code line that locates an element — what a test with real steps has and a scaffold without its fail-guard has not.
 * The templates' own helpers do not match: they take the locator as a parameter (`find(By by)`, `$(selector)`,
 * `Click Element    ${locator}`), never a `By.x(…)` call or a literal.
 */
const SCRIPT_STEP_RE = new RegExp([
  // Java By.id(…) / Python By.ID, … — but not the Python Grid template's own helper bodies, "self._wait(By.ID, …)".
  String.raw`(?<!_wait\()\b(?:Appium|Mobile)?By\.\w+\s*[(,]`,
  String.raw`\b_?find(?:_xpath|Elements?|_elements?)?\(\s*["'\x60]`,            // find('…'), _find("…"), findElement("…")
  String.raw`\$\$?\(\s*["'\x60]`,                                               // WebdriverIO $('…')
  String.raw`\bpage\.(?:locator|getBy\w+|click|fill|type|press|check)\(`,       // Playwright
  String.raw`\bnew\s+\w+(?:Screen|Page)\(`,                                     // page objects
  String.raw`\bplatform\(\s*["'\x60]`,                                          // Node page-object screens: this.platform('id=…', '~…')
  String.raw`\s{2,}(?:id|xpath|css|accessibility_id|identifier|link|android|chain|predicate)[=:]\S`, // Robot locators
].join('|'));

export function detectFabricationIssues(content: string): ScriptIssue[] {
  const issues: ScriptIssue[] = [];
  const add = (severity: ScriptIssue['severity'], label: string, detail: string) =>
    issues.push({ severity, label, detail });

  // 1. Unfilled angle-bracket placeholders the scaffold emits, e.g. <resource-id from get_element_tree>, <value>, <visible text>.
  // Only flag genuine placeholder phrasing — not bare single-token identifiers like Java/TS generic
  // type parameters (`AndroidDriver<AndroidElement>`, `List<Value>`), which contain the same keyword
  // substrings but aren't placeholders.
  const PLACEHOLDER_KEYWORDS = /\b(resource-id|selector|element|value|visible text|udid|enter|your)\b/i;
  const BARE_PLACEHOLDER_WORDS = new Set(['resource-id', 'selector', 'element', 'value', 'udid']);
  // Comment lines are skipped: the scaffold's commented examples ("// await page.fill('<selector>', '<value>')") are not
  // steps, and flagging them would keep a filled-in test failing.
  const isComment = (l: string) => /^\s*(\/\/|#|\*|\/\*)/.test(l);
  const lines = content.split('\n');
  const code = lines.filter((l) => !isComment(l)).join('\n');
  const comments = lines.filter(isComment).join('\n');
  const placeholderTokens = (text: string) => (text.match(/<[^>\n]+>/g) || []).filter((m) => {
    const inner = m.slice(1, -1).trim();
    if (!PLACEHOLDER_KEYWORDS.test(inner)) return false;
    // Markup in a string (an HTML snippet in a web test: <input value='x'>, <option value=1>) is not a placeholder.
    if (/[="']/.test(inner)) return false;
    // A single token with no whitespace is only a placeholder if it's an exact, lowercase, known
    // placeholder word — otherwise it's a bare identifier (a generic type parameter, a class name, etc.).
    if (!/\s/.test(inner)) return BARE_PLACEHOLDER_WORDS.has(inner);
    return true;
  });
  const angle = placeholderTokens(code);
  if (angle.length) add('high', 'placeholder selectors', `Unreplaced placeholder token(s): ${[...new Set(angle)].slice(0, 4).join(', ')}`);

  // 2. The deliberate scaffold fail-guard / "not a real test" markers left in place.
  // The scaffold's own texts only: a bare "raise NotImplementedError" is ordinary in customer base classes and page objects.
  const guardPresent = /PLACEHOLDER TEST BODY|NOT A RUNNABLE TEST|NOT A FINISHED TEST|Replace this placeholder/i.test(content);
  if (guardPresent) {
    add('high', 'scaffold guard present', 'The deliberate placeholder fail-guard is still in the body — the test was never filled in with real steps.');
  }

  // 2b. The guard was stripped but nothing replaced it: the scaffold's example comments (with their <…> tokens) are
  //     still there and no code line locates an element. Skipping comment lines in check 1 would otherwise let this
  //     through — and an agent deleting the fail() and delivering the scaffold is the failure this validator exists for.
  //     A filled-in test that merely kept the example comments has locator steps, so it stays clean.
  if (!guardPresent && placeholderTokens(comments).length && !SCRIPT_STEP_RE.test(code)) {
    add('high', 'scaffold with no steps',
      'The scaffold\'s example comments (with <…> placeholders) are still in the file and no code line locates an element — ' +
      'the fail-guard was removed without real steps being written. Build the steps from inspected selectors. ' +
      '(If the test does have real steps in a form this check cannot see, delete the leftover example comment lines.)');
  }

  // 3. Credential placeholders / obvious fabricated logins. Bracketed placeholders are read from code lines only, like
  //    the <…> tokens: the web scaffold's "[Enter target URL here]" exists ONLY in its commented example lines, so
  //    matching comments kept a filled-in test (examples left in place) failing as "placeholder URL".
  const bracketed = code.match(/\[Enter [^\]]*\]/gi) || [];
  const urlPlaceholders = bracketed.filter((b) => /\burl\b/i.test(b));
  if (urlPlaceholders.length) add('high', 'placeholder URL', `Target URL never filled in: ${[...new Set(urlPlaceholders)].slice(0, 4).join(', ')}. Pass url to get_web_test_boilerplate, or replace it with the site under test.`);
  const cred = [
    ...(content.match(/YOUR_ACCESS_KEY_HERE|YOUR_PASSWORD|<password>|changeme|password123/gi) || []),
    ...bracketed.filter((b) => !/\burl\b/i.test(b)),
  ];
  if (cred.length) add('high', 'placeholder credentials', `Credential placeholder(s): ${[...new Set(cred)].slice(0, 4).join(', ')}`);

  // 4. Commonly invented example IDs (illustrative, not exhaustive).
  const knownFab = content.match(/\b(nav_catalog|home_container)\b/g);
  // A warning, not a failure: home_container is also an ordinary id in real apps.
  if (knownFab) add('warn', 'known fabricated IDs', `Resource IDs often invented in place of inspected ones: ${[...new Set(knownFab)].join(', ')}. Confirm these came from a live inspection, not a guess.`);

  // 4b. ExperiBank (the sample app) leftovers. Its code belongs only in a test the user asked to build against ExperiBank;
  //     in a test of another app it means the demo was edited instead of the app being inspected.
  const demoMarks = content.match(/com\.experitest\.ExperiBank|\b(?:usernameTextField|passwordTextField|makePaymentButton|sendPaymentButton|countryButton)\b|quickStart(?:Android|iOS|Ios)NativeDemo/g);
  if (demoMarks) {
    const otherApp = (content.match(/(?:appPackage|bundleId|setAppPackage|setBundleId|APP_PACKAGE|BUNDLE_ID)\W{1,6}["']?[A-Za-z][\w]*\.[\w.]+/g) ?? [])
      .some((m) => !/experibank/i.test(m));
    if (otherApp) add('high', 'ExperiBank leftovers', `This test targets another app but still holds ExperiBank sample-app code (${[...new Set(demoMarks)].slice(0, 3).join(', ')}). Build its steps from an inspection of the app under test; never adapt the ExperiBank demo.`);
    else add('info', 'ExperiBank sample app', 'This is an ExperiBank (sample app) test: right for training or trying the platform, not as a test of the user’s own app.');
  }

  // 5. Web-specific: placeholder CSS selectors that were never filled in.
  const webPlaceholder = content.match(/#YOUR_SELECTOR|\.your-class|\[data-testid="placeholder"\]|\[data-testid='placeholder'\]|YOUR_ELEMENT_ID|YOUR_CSS_SELECTOR/gi);
  if (webPlaceholder) add('high', 'placeholder CSS selectors', `Unreplaced placeholder CSS selector(s): ${[...new Set(webPlaceholder)].slice(0, 4).join(', ')}`);

  // 6. Practices that make a runnable test flaky — warn (never block). Each one was confirmed against the Appium driver
  //    and client documentation.
  const sleeps = content.match(/\bThread\.sleep\s*\(|\btime\.sleep\s*\(|\b(?:browser|driver)\.pause\s*\(|^\s*Sleep\s{2,}\d/gim);
  if (sleeps) add('warn', 'fixed sleeps', `${sleeps.length} fixed sleep(s) (${[...new Set(sleeps.map((x) => x.trim()))].slice(0, 3).join(', ')}). Replace with an explicit wait on the element the next step needs (WebDriverWait / waitForDisplayed / Wait Until Element Is Visible).`);

  // Only XPath literals (quoted, or Robot's xpath=…) — a bare `//` would also match every Java/JS line comment with [N].
  // `\(*` also catches the grouped form "(//android.widget.EditText)[1]".
  const indexXpath = content.match(/(?<=['"`]|xpath=)\(*\/\/[^'"`\n]*\[\d+\][^'"`\n]*/g);
  if (indexXpath) add('warn', 'index-based XPath', `Positional XPath (${[...new Set(indexXpath)].slice(0, 3).join(', ')}) breaks when siblings move or a header appears. Prefer accessibility id / resource-id, then an attribute match (@text, @label, @content-desc).`);

  const sharedDriver = content.match(/\bstatic\s+(?:final\s+)?(?:Android|IOS|Appium|Remote|Web)Driver\b[^\n;]*\bdriver\b|@Before(?:All|Suite|Class)\b[\s\S]{0,400}?driver\s*=\s*new\s+(?:Android|IOS|Appium)Driver|def setUpClass[\s\S]{0,400}?webdriver\.Remote\(/g);
  if (sharedDriver) add('warn', 'shared driver', 'The driver is static or created once per suite/class. One session per test method (per thread) is the pattern that survives parallel runs — a shared driver is the most common cause of intermittent parallel failures.');

  if (/implicitly_wait\s*\(|implicitlyWait\s*\(|setImplicitWaitTimeout|implicit:\s*\d/.test(content) && /WebDriverWait|waitForDisplayed|waitForExist|Wait Until Element/.test(content)) {
    add('info', 'implicit + explicit waits', 'Both an implicit wait and explicit waits are set. Every miss then waits implicit + explicit and the real timeout is unpredictable — drop the implicit wait and keep the explicit ones.');
  }

  const removedApis = content.match(/\bTouchAction\b|\bMobileBy\b|\bAndroidElement\b|\bIOSElement\b|\bMobileElement\b|\.launch_app\s*\(|\.close_app\s*\(|\.reset\s*\(\)|\.start_activity\s*\(|\.launchApp\s*\(|\.closeApp\s*\(|\.resetApp\s*\(|\bdesired_capabilities\s*=|\bDesiredCapabilities\b/g);
  if (removedApis) {
    const names = [...new Set(removedApis.map((x) => x.replace(/\s*\(.*$/, '').replace(/^\./, '')))].slice(0, 5).join(', ');
    add('info', 'legacy client API', `${names}: removed in the current Appium clients (java-client 9+/11, Appium-Python-Client 3+/6). Correct ONLY for an Appium Grid project pinned to java-client 7.x / Appium-Python-Client 2.2.0 (the generated Grid templates); on an Appium Server project use the Options classes, AppiumBy and mobile: commands.`);
  }

  const iosScript = /XCUITest|bundleId|IOSDriver|platformName['":\s]+['"]?iOS/i.test(content);
  const nameXpath = content.match(/\/\/\*\[@name=/g);
  if (iosScript && nameXpath && !/accessibility[ _]?id|AccessibilityId|ACCESSIBILITY_ID|\$\(['"]~/i.test(content)) {
    add('warn', 'XPath for iOS names', `${nameXpath.length} locator(s) use //*[@name=...] XPath. On iOS "accessibility id" IS the name attribute (identifier, else label) — same match, no tree walk (the driver docs measure XPath as up to 10x slower). Use AppiumBy.accessibilityId / AppiumBy.ACCESSIBILITY_ID / $('~name') / accessibility_id=.`);
  }

  const bareIds = bareAndroidIdIssue(content, iosScript);
  if (bareIds) issues.push(bareIds);

  // 6b. Intent: a test states what it is for and each step says what it does and what should
  //     happen, so a test broken by an app change is repaired from its intent, not step by step from an old locator.
  //     A warning, never a failure; only for a file that holds tests (a screen class's method name is its intent).
  issues.push(...intentIssues(lines));
  issues.push(...typedSecretIssues(lines));

  // 7. Soft signal: no inspection session ran in this process — can't be a hard fail
  // (selectors may be source-derived or captured in a since-closed session), but worth surfacing.
  // Only for a file that locates elements: a config file or a base class has no selector to doubt, and the item came
  // back for every file of a generated page-objects project.
  // Code lines only: a scaffold whose example locators sit in comments locates nothing.
  // Tests written from an exploration carry its report key: their locators were verified on a device by the crawl, so
  // "no live inspection session" would only cast doubt on them.
  if (listActiveSessions().length === 0 && SCRIPT_STEP_RE.test(code) && !/digitalai:explorationRun/.test(code)) {
    add('info', 'no live inspection session', 'No inspection session is active in this MCP process (this item depends on that, so the same file can come back without it while a session is open). If the selectors here were not captured from an inspection or taken from authoritative app source, they are guesses — re-verify before delivering.');
  }

  return issues;
}

/** Where a test's login comes from: never the chat. */
export const CREDENTIALS_RULE =
  'Credentials: the test reads them from environment variables the user sets in their own terminal; in a live session type a ' +
  'saved test login (setup app-login <name>, then type_into_element with testLogin and part). Never ask for a password in the chat and never invent one.';

/** The same rule for a browser test. */
const WEB_CREDENTIALS_RULE =
  'Credentials: the test reads them from environment variables the user sets in their own terminal. Never ask for a password in the chat and never invent one.';

/** Signs that a script drives an app on a phone (capabilities naming the app, the Appium app libraries). */
const APP_SCRIPT_RE = /appPackage|appActivity|bundleId|setApp\(|['"](?:appium:)?app['"]\s*[:,]|appium:app=|AppiumLibrary|UiAutomator2Options|XCUITestOptions|AndroidDriver|IOSDriver|\bOpen Application\b|platformName['"]?\s*[:=,]\s*['"]?(?:android|ios)\b(?![\s\S]{0,400}browserName)/i;
/** Signs of a browser test: Playwright, Selenium web drivers, WebdriverIO's browser.url, Robot SeleniumLibrary. */
const WEB_SCRIPT_RE = /@playwright\/test|from playwright|playwright\.(?:sync|async)_api|\bpage\.goto\(|SeleniumLibrary|^\s*Open Browser\b|\bbrowser\.url\(|\bdriver\.get\(|\bwebdriver\.(?:Chrome|Firefox|Edge|Safari)\b|\b(?:Chrome|Firefox|Edge|Safari)Options\b|browserName/m;

/** A browser test (Selenium web, Playwright, WebdriverIO in a browser, Robot SeleniumLibrary), not a test of an app. */
export function isWebScript(content: string): boolean {
  return WEB_SCRIPT_RE.test(content) && !APP_SCRIPT_RE.test(content);
}

/** What to do about a failed script: the inspection tools for its kind (browser or app), and where credentials come from. */
export function fixGuidance(web: boolean): string {
  return web
    // No "type a saved test login (type_into_element)" here: that is the mobile session's tool.
    ? `Replace every flagged placeholder with selectors captured from a live browser inspection (start_browser_inspection_session -> get_page_dom / find_web_elements). ${WEB_CREDENTIALS_RULE}`
    : `Replace every flagged placeholder with element IDs captured from a live inspection (start_inspection_session -> get_element_tree, or open_mobile_studio). ${CREDENTIALS_RULE}`;
}

/** The Grid's JWP-era clients: a script in this form runs on the Appium Grid, which accepts an id the app sets itself. */
const GRID_SCRIPT_RE = /\bDesiredCapabilities\b|\bdesired_capabilities\b|\bMobileBy\b|\bAndroidElement\b/;

/**
 * Android locators by the id strategy whose value is an id the app sets itself (a Compose testTag, React Native testID):
 * no "<package>:id/" and a character an Android resource name cannot hold (a dot, a hyphen). On Appium Server the id
 * strategy looks the value up as "<app package>:id/<value>", so such an id finds nothing; an attribute XPath or a
 * UiSelector finds it. A plain name (login_button) is left alone: it is a classic resource id the prefix completes.
 * The Appium Grid accepts the bare id, so a script in the Grid's client form is not flagged; iOS has no such prefix.
 */
export function bareAndroidIdIssue(content: string, iosScript: boolean): ScriptIssue | undefined {
  if (iosScript || isWebScript(content) || GRID_SCRIPT_RE.test(content)) return undefined;
  const values: string[] = [];
  const patterns = [
    /\b(?:Appium|Mobile)?By\.(?:id|ID)\s*\(\s*["']([^"'\n]+)["']/g,          // Java By.id("x"), AppiumBy.id("x")
    /\b(?:Appium)?By\.ID\s*,\s*["']([^"'\n]+)["']/g,                          // Python (By.ID, "x"), (AppiumBy.ID, "x")
    /\bfind_element(?:s)?_by_id\(\s*["']([^"'\n]+)["']/g,                     // old Python clients
    /["'`]id=([^"'`\s]+)["'`]/g,                                             // WebdriverIO $('id=x')
    /(?:^|\s{2,}|\t)id[=:]([^\s"'`]+)/gm,                                    // Robot id=x / id:x
  ];
  // Comment lines are not locators: a demo file's comment ('resource-id ("id=…")') once raised this warning.
  const code = content.split(/\r?\n/).filter((l) => !/^\s*(?:\/\/|#|\*|\/\*)/.test(l)).join('\n');
  for (const re of patterns) for (const m of code.matchAll(re)) values.push(m[1]);
  const appSet = [...new Set(values)].filter((v) => !v.includes(':id/') && !/[<>${}]/.test(v) && /[A-Za-z]/.test(v) && /[^A-Za-z0-9_]/.test(v));
  if (!appSet.length) return undefined;
  const v = appSet[0];
  return {
    severity: 'warn',
    label: 'id the app sets itself',
    detail: `${appSet.length} Android locator(s) use the id strategy with an id that has no ":id/" (${appSet.slice(0, 3).join(', ')}): an id the app sets itself, such as a Compose testTag. ` +
      `On Appium Server the id strategy does not match ids an app sets itself (it looks for "<app package>:id/${v}"), so the step finds nothing. ` +
      `Use //*[@resource-id='${v}'] (XPath) instead (a UiSelector, -android uiautomator, also finds it but is deprecated upstream and will eventually stop working). The Appium Grid accepts the bare id.`,
  };
}

/** A line that types text into the app (every client's typing calls and the Robot keywords). */
const TYPING_RE = /(?:\.|\b)(?:sendKeys|send_keys|setValue|addValue|replaceValue|replace_value|fill|type)\s*\(|^\s*(?:Wait And Input|Input Text|Input Password|Input Value|Type Text)\b/i;
/** A password, PIN, token or similar secret: in the locator of the field or in the name of the value typed. */
// Short words between non-letters (APP_PIN, user_pwd); "\b" would miss them, since "_" is a word character.
const SECRET_RE = /pass(?:word|wd|code|phrase)|(?<![a-z])(?:pwd|pin(?:code)?|otp|cvv)(?![a-z])|secret|token|one[\s_-]?time|api[\s_-]?key|card[\s_-]?number/i;
/** The platform's own access key is a capability, never typed: a line that only names it is not a typed secret. */
const ACCESS_KEY_RE = /DIGITAL_AI_ACCESS_KEY|accessKey|access_key/g;
/** A note at the step saying the reviewer knows the report keeps typed text. */
const TYPED_NOTE_RE = /report/i;
const TYPED_NOTE_RE2 = /record|plain[\s-]?text|readable/i;

/**
 * A test that types a password or another secret. A test report's step list records the text a test types, so the value
 * can be read by anyone who opens the report. Never a failure (a login
 * has to type its password); the warning goes away once the step carries a note saying so, on it or up to 3 lines above,
 * which is what generated tests do.
 */
export function typedSecretIssues(lines: string[]): ScriptIssue[] {
  const hits: string[] = [];
  lines.forEach((l, i) => {
    if (COMMENT_ONLY_RE.test(l) || !TYPING_RE.test(l)) return;
    const bare = l.replace(ACCESS_KEY_RE, '');
    // Robot: the locator or the value may sit on the keyword's own line only.
    if (!SECRET_RE.test(bare)) return;
    const near = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
    if (TYPED_NOTE_RE.test(near) && TYPED_NOTE_RE2.test(near)) return;
    hits.push(`line ${i + 1}`);
  });
  if (!hits.length) return [];
  return [{
    severity: 'warn',
    label: 'typed secret in the report',
    detail: `${hits.length} step(s) type a password or another secret (${hits.slice(0, 4).join(', ')}${hits.length > 4 ? ', ...' : ''}). ` +
      'The test report\'s step list records the text a test types, so treat this value as visible to anyone who can open the report. ' +
      'Use a test-only account that reaches no real data, limit who can open the project\'s reports, and change the credential if a report was shared. ' +
      'Have the user\'s own testing or security reviewer confirm this, then add a comment at the step saying the report records it.',
  }];
}

/** A line that acts on the app: a tap, typed text, a swipe. Waits, finds without an action and asserts are not counted. */
const ACTION_RE = /\.(?:click|tap|sendKeys|send_keys|setValue|addValue|clear|doubleClick|longPress)\s*\(|^\s*(?:Wait And (?:Click|Input)|Click (?:Element|Button|Text)|Input (?:Text|Password)|Tap|Swipe|Long Press)\b/;
const COMMENT_ONLY_RE = /^\s*(?:\/\/|#|\*|\/\*)/;
/**
 * A comment after code. String literals are removed first (an XPath holds "//"), so a quote INSIDE the comment ("the
 * app's start screen") does not hide it.
 */
const hasTrailingComment = (l: string) => {
  const code = l.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""').replace(/\bxpath[=:]\S+/gi, '');
  return /\/\/\s*\S|(?:^|\s)#\s*\S/.test(code);
};
const TRAILING_COMMENT_RE = { test: hasTrailingComment };

/**
 * Tests without a stated purpose, and action steps without a comment. Each test needs a documentation block (Javadoc /
 * JSDoc / docstring / Robot [Documentation], or a comment right above or at the top of the test) and each action line a
 * comment on it or on the line above.
 */
export function intentIssues(lines: string[]): ScriptIssue[] {
  const text = lines.join('\n');
  const robot = /^\*{3}\s*Test Cases\s*\*{3}/im.test(text);
  const hasTests = robot || /@Test\b|^\s*def test_\w*\s*\(|^\s*(?:it|test)\s*\(\s*['"`]/m.test(text);
  if (!hasTests) return [];
  const isComment = (l: string | undefined) => !!l && (COMMENT_ONLY_RE.test(l) || /^\s*("""|''')/.test(l) || /^\s*\[Documentation\]/.test(l) || /^\s*\.\.\.\s/.test(l));
  // A statement of intent, wherever the language keeps it: a doc block or comment just above the test, a docstring /
  // [Documentation], or a comment in the test that names its use case or expected outcome. The reporting wrapper's own
  // comment ("Report the test's own outcome …") is not one.
  const INTENT = /\b(use case|intent|purpose|expected (?:outcome|result)|scenario|goal|verif(?:y|ies) that|checks? that|tests? that)\b/i;
  const docAbove = (i: number) => {
    let j = i - 1;
    while (j >= 0 && (!lines[j].trim() || /^\s*@\w+/.test(lines[j]))) j--;
    if (j < 0) return false;
    if (/^\s*\*\/\s*$/.test(lines[j])) return true;
    // A run of line comments right above the test: one of them states the intent.
    for (let k = j; k >= 0 && COMMENT_ONLY_RE.test(lines[k]); k--) if (INTENT.test(lines[k])) return true;
    return false;
  };
  const intentWithin = (from: number, to: number) => lines.slice(from, to).some((x) => (isComment(x) || TRAILING_COMMENT_RE.test(x)) && INTENT.test(x));
  const missing: string[] = [];
  if (robot) {
    let inCases = false;
    lines.forEach((l, i) => {
      if (/^\*{3}/.test(l)) { inCases = /Test Cases/i.test(l); return; }
      if (!inCases || !l.trim() || /^\s/.test(l) || /^#/.test(l)) return;
      let j = i + 1; let documented = false;
      for (; j < lines.length && (/^\s/.test(lines[j]) || !lines[j].trim()); j++) if (/^\s+\[Documentation\]/.test(lines[j]) || (/^\s+#/.test(lines[j]) && INTENT.test(lines[j]))) documented = true;
      if (!documented) missing.push(l.trim());
    });
  } else {
    const starts = lines.map((l, i) => (/^\s*@Test\b|^\s*def test_\w*\s*\(|^\s*(?:it|test)\s*\(\s*['"`]/.test(l) ? i : -1)).filter((i) => i >= 0);
    starts.forEach((i, n) => {
      const l = lines[i];
      const end = Math.min(starts[n + 1] ?? lines.length, i + 80);
      let name: string;
      if (/^\s*@Test\b/.test(l)) name = lines.slice(i + 1, i + 4).map((x) => x.match(/void\s+(\w+)/)?.[1]).find(Boolean) ?? 'test';
      else if (/def test_/.test(l)) name = l.match(/def (test_\w*)/)![1];
      else name = l.match(/\(\s*['"`]([^'"`]*)/)![1];
      if (docAbove(i) || intentWithin(i, end)) return;
      if (/def test_/.test(l) && /^\s*("""|''')/.test(lines[i + 1] ?? '')) return;
      // it('name', flowN): the documentation sits with the named function.
      const fn = l.match(/,\s*([A-Za-z_$][\w$]*)\s*\)/)?.[1];
      const def = fn ? lines.findIndex((x) => new RegExp(`function\\s+${fn}\\s*\\(`).test(x)) : -1;
      if (def >= 0 && (docAbove(def) || intentWithin(def, Math.min(def + 80, lines.length)))) return;
      missing.push(name);
    });
  }
  const issues: ScriptIssue[] = [];
  const unfilled = lines.filter((l) => /(?:Use case|Expected outcome):\s*<[^>]+>/.test(l));
  if (unfilled.length) {
    issues.push({ severity: 'warn', label: 'intent not filled in', detail: `The scaffold's intent line(s) are still placeholders (${unfilled[0].trim().slice(0, 80)}). Fill them in with what the USER said the test is for and what the app shows when it passes.` });
  }
  if (missing.length) {
    issues.push({ severity: 'warn', label: 'test intent missing', detail: `${missing.length} test(s) do not say what they are for (${missing.slice(0, 4).join(', ')}${missing.length > 4 ? ', ...' : ''}). Open each test with its use case and expected outcome (Javadoc / JSDoc / docstring / Robot [Documentation]): when an app change breaks a step, it is repaired from that intent, not guessed from the old locator.` });
  }
  // Steps inside tests only: a helper (Wait And Click's own Click Element, a find() wrapper) is not a step of a test.
  const inTest = new Array<boolean>(lines.length).fill(false);
  if (robot) {
    let inCases = false;
    lines.forEach((l, i) => { if (/^\*{3}/.test(l)) inCases = /Test Cases/i.test(l); else inTest[i] = inCases; });
  } else {
    const starts = lines.map((l, i) => (/^\s*@Test\b|^\s*def test_\w*\s*\(|^\s*(?:it|test)\s*\(\s*['"`]/.test(l) ? i : -1)).filter((i) => i >= 0);
    for (const s of starts) {
      const fn = lines[s].match(/,\s*([A-Za-z_$][\w$]*)\s*\)/)?.[1];
      const def = fn ? lines.findIndex((x) => new RegExp(`function\\s+${fn}\\s*\\(`).test(x)) : -1;
      for (const from of def >= 0 ? [s, def] : [s]) {
        // The body: until the indentation returns to (or above) the test's own line.
        const base = (lines[from].match(/^\s*/)?.[0].length ?? 0);
        for (let k = from + 1; k < lines.length; k++) {
          const t = lines[k];
          if (t.trim() && (t.match(/^\s*/)?.[0].length ?? 0) <= base && !/^\s*[)}\]]/.test(t) && !/^\s*@/.test(t) && !(k === from + 1 && /^\s*(public|private|protected|void)\b/.test(t))) break;
          if (t.trim() && (t.match(/^\s*/)?.[0].length ?? 0) <= base && /^\s*[}\]]\)?;?\s*$/.test(t)) break;
          inTest[k] = true;
        }
      }
    }
  }
  const actions = lines.map((l, i) => ({ l, i })).filter(({ l, i }) => inTest[i] && !isComment(l) && ACTION_RE.test(l));
  // A comment on the step or on its own line just above it (a docstring or [Documentation] above is the test's, not the step's).
  // A step inside a condition ("if the optional field's variable is set") may carry it on, or above, the condition; a
  // step's own preparation (Robot's "Find Past Sheet" wait in tests made from an app map) sits under the same comment.
  const CONDITION = /^\s*(?:if\b|IF\s|elif\b|ELSE IF\s|else\b|ELSE\b|\}\s*else\b|Find Past Sheet\s)/;
  const commentAbove = (i: number) => {
    let j = i - 1;
    for (; j >= 0 && CONDITION.test(lines[j]); j--) if (TRAILING_COMMENT_RE.test(lines[j])) return true;
    return COMMENT_ONLY_RE.test(lines[j] ?? '');
  };
  const bare = actions.filter(({ l, i }) => !TRAILING_COMMENT_RE.test(l) && !commentAbove(i));
  if (bare.length) {
    issues.push({ severity: 'warn', label: 'steps without intent', detail: `${bare.length} of ${actions.length} action step(s) carry no comment (first at line ${bare[0].i + 1}: ${bare[0].l.trim().slice(0, 80)}). Give each step a comment saying what it does and what should happen next ("Tap Pay -> expect: the confirmation screen").` });
  }
  return issues;
}

// Pattern matches the [BEGIN_DEMO_STEPS] ... [END_DEMO_STEPS] block including its leading indent.
const DEMO_STEP_PATTERN = /([^\S\n]*)(?:\/\/|#) \[BEGIN_DEMO_STEPS\]\n[\s\S]*?[^\S\n]*(?:\/\/|#) \[END_DEMO_STEPS\]/;

// Pattern to capture the content between the demo step markers (for wrapping without clearing).
const DEMO_INNER_PATTERN = /(?<=(?:\/\/|#) \[BEGIN_DEMO_STEPS\]\n)([\s\S]*?)(?=\n[^\S\n]*(?:\/\/|#) \[END_DEMO_STEPS\])/;

function wrapWithPerformanceTransaction(language: Language, indent: string, core: string): string {
  if (language === 'java-junit5' || language === 'java-testng') {
    return [
      `${indent}// startPerformanceTransaction arg = NV network profile ("Monitor" = observe without throttling)`,
      `${indent}// endPerformanceTransaction arg   = transaction name (appears in reporter + list_transactions)`,
      `${indent}// Data appears in the reporter ~1 min after endPerformanceTransaction. Pre-req: NV server must be`,
      `${indent}// ONLINE and tunnel-connected in the device region — verify with list_nv_servers(region=<region>).`,
      `${indent}driver.executeScript("seetest:client.startPerformanceTransaction", "Monitor");`,
      core,
      `${indent}driver.executeScript("seetest:client.endPerformanceTransaction", "My Transaction");`,
    ].join('\n');
  }
  if (language === 'python') {
    return [
      `${indent}# startPerformanceTransaction arg = NV network profile ("Monitor" = observe without throttling)`,
      `${indent}# endPerformanceTransaction arg   = transaction name (appears in reporter + list_transactions)`,
      `${indent}# Data appears in the reporter ~1 min after endPerformanceTransaction. Pre-req: NV server must be`,
      `${indent}# ONLINE and tunnel-connected in the device region — verify with list_nv_servers(region=<region>).`,
      `${indent}self.driver.execute_script("seetest:client.startPerformanceTransaction", "Monitor")`,
      core,
      `${indent}self.driver.execute_script("seetest:client.endPerformanceTransaction", "My Transaction")`,
    ].join('\n');
  }
  // nodejs
  return [
    `${indent}// startPerformanceTransaction arg = NV network profile ("Monitor" = observe without throttling)`,
    `${indent}// endPerformanceTransaction arg   = transaction name (appears in reporter + list_transactions)`,
    `${indent}// Data appears in the reporter ~1 min after endPerformanceTransaction. Pre-req: NV server must be`,
    `${indent}// ONLINE and tunnel-connected in the device region — verify with list_nv_servers(region=<region>).`,
    `${indent}await browser.execute('seetest:client.startPerformanceTransaction', 'Monitor');`,
    core,
    `${indent}await browser.execute('seetest:client.endPerformanceTransaction', 'My Transaction');`,
  ].join('\n');
}

/**
 * Android 13 or later: runs the app in `tag` (e.g. fr-FR) while the device keeps its own language. The per-app locale
 * is set through the shell, the app is stopped and brought back so it reads it, and the steps run inside a
 * try/finally that clears it again: the setting stays on the phone otherwise. An older Android has no per-app
 * language; the read-back then fails the test with that reason before any step. Appium Server only (mobile: shell).
 */
function wrapWithAppLanguage(language: Language, indent: string, core: string, pkg: string, tag: string): string {
  const set = `cmd locale set-app-locales ${pkg} --locales ${tag}; am force-stop ${pkg}; cmd locale get-app-locales ${pkg}`;
  const reset = `cmd locale set-app-locales ${pkg} --locales ""`;
  const inner = core.split('\n').map((l) => (l.trim() ? `    ${l}` : l)).join('\n');
  const why = `the app's own language (Android 13 or later; the device keeps its language)`;
  const fail = `appLanguage ${tag} needs Android 13 or later (per-app languages): run on a newer phone`;
  // The set runs inside the try: if it half-worked and then failed, the finally still clears it. The clearing step
  // swallows its own error, so it never hides the test's real failure.
  const i2 = `${indent}    `;
  if (language === 'java-junit5' || language === 'java-testng') {
    return [
      `${indent}try {`,
      `${i2}// Run the app in ${tag}: ${why} -> expect: the read-back names ${tag}`,
      `${i2}Object appLocales = driver.executeScript("mobile: shell", java.util.Map.of("command", "${set}", "args", java.util.List.of()));`,
      `${i2}if (!String.valueOf(appLocales).contains("${tag}")) throw new IllegalStateException("${fail}");`,
      `${i2}// Bring the app back so it starts in ${tag} -> expect: the app's first screen, in ${tag}`,
      `${i2}driver.executeScript("mobile: activateApp", java.util.Map.of("appId", "${pkg}"));`,
      inner,
      `${indent}} finally {`,
      `${i2}// Clear the app's language again -> expect: the app follows the device language for the next test`,
      `${i2}try {`,
      `${i2}    driver.executeScript("mobile: shell", java.util.Map.of("command", "${reset.replace(/"/g, '\\"')}", "args", java.util.List.of()));`,
      `${i2}} catch (RuntimeException clearFailed) {`,
      `${i2}    // The session may be gone already -> expect: the test's own result is kept`,
      `${i2}    System.err.println("Could not clear the app language: " + clearFailed.getMessage());`,
      `${i2}}`,
      `${indent}}`,
    ].join('\n');
  }
  if (language === 'python') {
    return [
      `${indent}try:`,
      `${i2}# Run the app in ${tag}: ${why} -> expect: the read-back names ${tag}`,
      `${i2}app_locales = self.driver.execute_script("mobile: shell", {"command": "${set}", "args": []})`,
      `${i2}if "${tag}" not in str(app_locales):`,
      `${i2}    raise RuntimeError("${fail}")`,
      `${i2}# Bring the app back so it starts in ${tag} -> expect: the app's first screen, in ${tag}`,
      `${i2}self.driver.execute_script("mobile: activateApp", {"appId": "${pkg}"})`,
      inner,
      `${indent}finally:`,
      `${i2}# Clear the app's language again -> expect: the app follows the device language for the next test`,
      `${i2}try:`,
      `${i2}    self.driver.execute_script("mobile: shell", {"command": '${reset}', "args": []})`,
      `${i2}except Exception as clear_failed:  # the session may be gone already -> expect: the test's own result is kept`,
      `${i2}    print(f"Could not clear the app language: {clear_failed}")`,
    ].join('\n');
  }
  // nodejs
  return [
    `${indent}try {`,
    `${i2}// Run the app in ${tag}: ${why} -> expect: the read-back names ${tag}`,
    `${i2}const appLocales = await browser.execute('mobile: shell', { command: '${set}', args: [] });`,
    `${i2}if (!String(appLocales).includes('${tag}')) throw new Error('${fail}');`,
    `${i2}// Bring the app back so it starts in ${tag} -> expect: the app's first screen, in ${tag}`,
    `${i2}await browser.execute('mobile: activateApp', { appId: '${pkg}' });`,
    inner,
    `${indent}} finally {`,
    `${i2}// Clear the app's language again -> expect: the app follows the device language for the next test`,
    `${i2}try {`,
    `${i2}    await browser.execute('mobile: shell', { command: '${reset}', args: [] });`,
    `${i2}} catch (clearFailed) {`,
    `${i2}    // The session may be gone already -> expect: the test's own result is kept`,
    `${i2}    console.error('Could not clear the app language:', clearFailed);`,
    `${i2}}`,
    `${indent}}`,
  ].join('\n');
}

function appendAxeScan(language: Language, indent: string, apiKey: string): string {
  const key = apiKey || '[Enter AXE_DEVTOOLS_API_KEY here]';
  if (language === 'java-junit5' || language === 'java-testng') {
    return [
      `${indent}// Axe DevTools accessibility scan — scans the current screen state`,
      `${indent}java.util.Map<String, Object> axeSettings = new java.util.HashMap<>();`,
      `${indent}axeSettings.put("apiKey", "${key}");`,
      `${indent}axeSettings.put("scanName", "Accessibility Scan");`,
      `${indent}axeSettings.put("tags", new java.util.ArrayList<>());`,
      `${indent}driver.executeScript("mobile: axeScan", axeSettings);`,
    ].join('\n');
  }
  if (language === 'python') {
    return [
      `${indent}# Axe DevTools accessibility scan — scans the current screen state`,
      `${indent}axe_settings = {"apiKey": "${key}", "scanName": "Accessibility Scan", "tags": []}`,
      `${indent}self.driver.execute_script("mobile: axeScan", axe_settings)`,
    ].join('\n');
  }
  // nodejs
  return [
    `${indent}// Axe DevTools accessibility scan — scans the current screen state`,
    `${indent}const axeSettings = { apiKey: '${key}', scanName: 'Accessibility Scan', tags: [] };`,
    `${indent}await browser.execute('mobile: axeScan', axeSettings);`,
  ].join('\n');
}

// Android Auto / CarPlay head-unit check, appended after the test steps when automotiveProjection is set. The capability
// (injected separately) keeps projection on for the whole session , the supported route (rather than starting
// projection mid-session with digitalai:automotive.start). No selectors are involved:
// it captures the head unit and leaves the tap as a commented template, so nothing fabricated is presented as a step.
function appendAutomotiveCheck(language: Language, indent: string): string {
  if (language === 'java-junit5' || language === 'java-testng') {
    return [
      `${indent}// Android Auto / CarPlay head unit (digitalai:automotiveProjection is on for this whole session).`,
      `${indent}// getScreenshot returns a base64 PNG of the projected display; tap takes head-unit coordinates.`,
      `${indent}String headUnitPng = (String) driver.executeScript("digitalai:automotive.getScreenshot");`,
      `${indent}System.out.println("Head unit screenshot: " + headUnitPng.length() + " base64 chars");`,
      `${indent}// driver.executeScript("digitalai:automotive.tap", x, y);  // coordinates within the projection resolution`,
    ].join('\n');
  }
  if (language === 'python') {
    return [
      `${indent}# Android Auto / CarPlay head unit (digitalai:automotiveProjection is on for this whole session).`,
      `${indent}# getScreenshot returns a base64 PNG of the projected display; tap takes head-unit coordinates.`,
      `${indent}head_unit_png = self.driver.execute_script("digitalai:automotive.getScreenshot")`,
      `${indent}print(f"Head unit screenshot: {len(head_unit_png)} base64 chars")`,
      `${indent}# self.driver.execute_script("digitalai:automotive.tap", x, y)  # coordinates within the projection resolution`,
    ].join('\n');
  }
  return [
    `${indent}// Android Auto / CarPlay head unit (digitalai:automotiveProjection is on for this whole session).`,
    `${indent}// getScreenshot returns a base64 PNG of the projected display; tap takes head-unit coordinates.`,
    `${indent}const headUnitPng = await browser.execute('digitalai:automotive.getScreenshot');`,
    `${indent}console.log(\`Head unit screenshot: \${headUnitPng.length} base64 chars\`);`,
    `${indent}// await browser.execute('digitalai:automotive.tap', x, y);  // coordinates within the projection resolution`,
  ].join('\n');
}

/**
 * Wrap the test steps so the platform report carries the test's own outcome:
 *  - the platform sets the report status from WebDriver errors, not from the test's own assertions, so the
 *    catch block sets Failed with the error message (seetest:client.setReportStatus works on Grid and Appium Server);
 *  - the steps sit in a named steps group on both modes. The Grid parses arguments out of the script string, so its
 *    0-argument stop is written inline — "seetest:client.stopStepsGroup()"; Appium Server
 *    takes the bare command name. Commands WITH arguments pass them separately on both modes.
 */
function wrapWithReporting(language: Language, indent: string, core: string, isAppiumOss: boolean, stepsGroup = true): string {
  // Robot templates report through their own Test Teardown (Report Test Outcome) and steps-group keywords.
  if (language === 'robot') return core;
  const inner = core.split('\n').map((l) => (l.trim() ? `    ${l}` : l)).join('\n');
  const group = 'Test steps';
  if (language === 'java-junit5' || language === 'java-testng') {
    return [
      `${indent}// Report the test's own outcome (including assertion failures) as the platform report status.`,
      `${indent}try {`,
      stepsGroup ? `${indent}    driver.executeScript("seetest:client.startStepsGroup", "${group}");` : null,
      inner,
      // The Grid parses arguments out of the script string, so a 0-arg command is written inline there.
      !stepsGroup ? null : isAppiumOss ? `${indent}    driver.executeScript("seetest:client.stopStepsGroup");` : `${indent}    driver.executeScript("seetest:client.stopStepsGroup()");`,
      `${indent}    driver.executeScript("seetest:client.setReportStatus", "Passed", "All steps completed");`,
      // A skipped test (JUnit 5 Assumptions / TestNG SkipException) is a RuntimeException — report Skipped, not Failed
      // (the platform accepts "Skipped").
      `${indent}} catch (${language === 'java-testng' ? 'org.testng.SkipException' : 'org.opentest4j.TestAbortedException'} e) {`,
      `${indent}    try { driver.executeScript("seetest:client.setReportStatus", "Skipped", String.valueOf(e)); } catch (RuntimeException ignored) {}`,
      `${indent}    throw e;`,
      `${indent}} catch (RuntimeException | AssertionError e) {`,
      `${indent}    try { driver.executeScript("seetest:client.setReportStatus", "Failed", String.valueOf(e.getMessage())); } catch (RuntimeException ignored) {}`,
      `${indent}    throw e;`,
      `${indent}}`,
    ].filter((l) => l !== null).join('\n');
  }
  if (language === 'python') {
    return [
      `${indent}# Report the test's own outcome (including assertion failures) as the platform report status.`,
      `${indent}try:`,
      stepsGroup ? `${indent}    self.driver.execute_script("seetest:client.startStepsGroup", "${group}")` : null,
      inner,
      !stepsGroup ? null : isAppiumOss ? `${indent}    self.driver.execute_script("seetest:client.stopStepsGroup")` : `${indent}    self.driver.execute_script("seetest:client.stopStepsGroup()")`,
      `${indent}    self.driver.execute_script("seetest:client.setReportStatus", "Passed", "All steps completed")`,
      `${indent}except unittest.SkipTest as e:`,
      `${indent}    try:`,
      `${indent}        self.driver.execute_script("seetest:client.setReportStatus", "Skipped", str(e)[:500])`,
      `${indent}    except Exception:`,
      `${indent}        pass`,
      `${indent}    raise`,
      `${indent}except Exception as e:`,
      `${indent}    try:`,
      `${indent}        self.driver.execute_script("seetest:client.setReportStatus", "Failed", f"{type(e).__name__}: {e}"[:500])`,
      `${indent}    except Exception:`,
      `${indent}        pass`,
      `${indent}    raise`,
    ].filter((l) => l !== null).join('\n');
  }
  return [
    `${indent}// Report the real outcome: without this a failed assertion still shows as Passed in the platform report.`,
    `${indent}try {`,
    stepsGroup ? `${indent}    await browser.execute('seetest:client.startStepsGroup', '${group}');` : null,
    inner,
    !stepsGroup ? null : isAppiumOss ? `${indent}    await browser.execute('seetest:client.stopStepsGroup');` : `${indent}    await browser.execute('seetest:client.stopStepsGroup()');`,
    `${indent}    await browser.execute('seetest:client.setReportStatus', 'Passed', 'All steps completed');`,
    `${indent}} catch (e) {`,
    `${indent}    // this.skip() throws mocha's Pending — report Skipped, not Failed.`,
    `${indent}    const skipped = !!(e && e.constructor && e.constructor.name === 'Pending');`,
    `${indent}    await browser.execute('seetest:client.setReportStatus', skipped ? 'Skipped' : 'Failed', String(e && e.name ? e.name + ': ' + e.message : e).slice(0, 500)).catch(() => {});`,
    `${indent}    throw e;`,
    `${indent}}`,
  ].filter((l) => l !== null).join('\n');
}

/** Report-key names and values end up inside generated source — keep them to a safe character set. */
export const REPORT_KEY_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,49}$/;
/** Single spaces only: two or more separate cells in Robot Framework and would split the &{CAPABILITIES} row. */
export const REPORT_KEY_VALUE_RE = /^(?=.{1,100}$)[A-Za-z0-9_.:/@+-]+(?: [A-Za-z0-9_.:/@+-]+)*$/;
/**
 * digitalai:* capabilities the templates or other parameters already set — a report key with one of these names would
 * be a second capability that silently overrides the first (the later entry wins).
 */
export const RESERVED_REPORT_KEYS = new Set([
  'accessKey', 'testName', 'deviceQuery', 'appiumVersion', 'newSessionWaitTimeout', 'automotiveProjection',
  'instrumentCluster', 'instrumentApp', 'reportTestId', 'reportUrl', 'releaseDevice', 'report.disable',
  'reservationDuration', 'devicePool', 'commandScreenshot', 'dontGoHomeOnQuit',
].map((k) => k.toLowerCase()));

type CapValue = string | number | boolean;

/**
 * Remove the `app` capability line (`options.setApp("cloud:…")`, `'appium:app': 'cloud:…'`, `appium:app=cloud:…`, …).
 * With it the platform uninstalls and reinstalls the app at EVERY session start (with or without noReset)
 * so keeping app data means launching the
 * already-installed app by package / bundle id instead.
 */
export function removeAppCapability(content: string): string {
  return content.replace(/\n[^\n]*(?:setApp\(|MobileCapabilityType\.APP,|['"](?:appium:)?app['"]\s*[:,\]]|appium:app=)[^\n]*cloud:[^\n]*/, '');
}

/** Remove the appActivity capability line (every client's form); used when the activity is unknown and need not be named. */
export function removeActivityCapability(content: string): string {
  return content.replace(/\n[^\n]*(?:setAppActivity\(|APP_ACTIVITY,|['"](?:appium:)?appActivity['"]\s*[:,\]]|appium:appActivity=)[^\n]*/, '');
}

/**
 * The deviceQuery clause for an OS version the user named: its major version as a range ("15" or "15.0.1" ->
 * @version>='15.0' and @version<'16.0'), the decimal form the platform's device queries need, so a phone on 15.0.1 or
 * an iPhone on 17.3.1 still matches.
 */
export function osVersionQuery(osVersion: string): string | undefined {
  const major = Number(/^\s*(\d+)/.exec(osVersion)?.[1]);
  if (!Number.isFinite(major)) return undefined;
  return `@version>='${major}.0' and @version<'${major + 1}.0'`;
}

/**
 * The deviceQuery clause for "this OS version or newer" ("15" -> @version>='15.0', "8.1" -> @version>='8.1'): no upper
 * bound. A test generated with the found device's version as osVersion matched the phones of one major version only,
 * and a parallel run waited ten minutes for a single device.
 */
export function minOsVersionQuery(minOsVersion: string): string | undefined {
  const m = /^\s*(\d+)(?:\.(\d+))?/.exec(minOsVersion);
  return m ? `@version>='${Number(m[1])}.${Number(m[2] ?? 0)}'` : undefined;
}

/** "en_US" / "en-US" → Android (language en + locale US) and iOS (language en + locale en_US) capabilities. */
export const DEVICE_LANGUAGE_RE = /^([a-z]{2,3})[_-]([A-Z]{2})$/;
export function languageCaps(platform: Platform, tag: string): Record<string, string> {
  const m = DEVICE_LANGUAGE_RE.exec(tag);
  if (!m) return {};
  return { 'appium:language': m[1], 'appium:locale': platform === 'android' ? m[2] : `${m[1]}_${m[2]}` };
}

/**
 * Platform options (digitalai:* session capabilities from the platform's supported-capabilities page) that generated
 * tests may set. A typed allow-list, so a typo fails here instead of becoming a silently ignored capability.
 */
export const PLATFORM_OPTION_DESCRIPTIONS = {
  releaseDevice: 'boolean (default true) — false keeps a SHARED device reserved after the test for the next test in a sequence; the last test sets true (or call release_device)',
  reservationDuration: 'integer minutes — how long the shared device is reserved for this session; above the project maximum the start fails with "Reservation time in minutes too long"',
  devicePool: '"shared" | "dedicated" | "any" — which device pool to allocate from ("any" prefers dedicated)',
  commandScreenshot: 'boolean — a screenshot before and after every command in the report (slower, larger reports)',
  dontGoHomeOnQuit: "boolean — leave the device on the app's last screen instead of going home at the end",
} as const;

/**
 * Add capabilities next to the existing ones, for every language and both server modes (the same anchors the Axe
 * option uses: the driver construction line for Java/Python, the deviceQuery entry in the wdio config for Node).
 * Values are strings or numbers; names must already be valid capability names.
 */
function injectCapabilities(content: string, language: Language, isAppiumOss: boolean, caps: Record<string, CapValue>): string {
  const entries = Object.entries(caps);
  if (entries.length === 0) return content;
  const lit = (v: CapValue, q: '"' | "'") =>
    typeof v === 'boolean' ? (language === 'python' ? (v ? 'True' : 'False') : String(v))
      : typeof v === 'number' ? String(v) : `${q}${v}${q}`;
  if (language === 'robot') {
    // &{CAPABILITIES} dictionary rows; numbers/booleans as ${…} so Robot passes an int/bool, not a string.
    const robotLit = (v: CapValue) => (typeof v === 'number' ? `\${${v}}` : typeof v === 'boolean' ? `\${${v ? 'True' : 'False'}}` : v);
    return content.replace(/(\n(\.\.\. +)digitalai:deviceQuery=[^\n]*)/, (m, _line, cont) =>
      m + entries.map(([k, v]) => `\n${cont}${k}=${robotLit(v)}`).join(''));
  }
  if (language === 'java-junit5' || language === 'java-testng') {
    const obj = isAppiumOss ? 'options' : 'dc';
    return content.replace(/\n( +)(driver = new (?:Android|IOS|iOS)Driver)/, (_m, sp, line) =>
      '\n' + entries.map(([k, v]) => `${sp}${obj}.setCapability("${k}", ${lit(v, '"')});\n`).join('') + `${sp}${line}`);
  }
  if (language === 'python') {
    const viaOptions = content.includes('options=options');
    return content.replace(/\n( +)(self\.driver = webdriver\.Remote\()/, (_m, sp, line) =>
      '\n' + entries.map(([k, v]) => viaOptions
        ? `${sp}options.set_capability('${k}', ${lit(v, "'")})\n`
        : `${sp}desired_caps['${k}'] = ${lit(v, "'")}\n`).join('') + `${sp}${line}`);
  }
  return content.replace(/('digitalai:deviceQuery': [^\n]+)/, (m) =>
    m + entries.map(([k, v]) => `\n        '${k}': ${lit(v, "'")},`).join(''));
}

// The cleared-body placeholder is a deliberate ANTI-fabrication guard.
// Three properties matter: (1) a loud banner so the scaffold is never mistaken
// for a finished test; (2) an EXECUTABLE fail/raise as the first statement so a
// scaffold delivered unmodified fails immediately with an explanatory message
// instead of silently running fabricated selectors; (3) example selectors use
// <…> tokens — NOT the real package name — so they cannot be copy-pasted and
// passed off as verified locators (a real package name inside fake IDs makes
// fabricated selectors look real).
function failGuard(language: Language, indent: string): string {
  const msg = 'Replace this placeholder body with real element selectors captured from a live inspection (start_inspection_session -> get_element_tree, or open_mobile_studio) before running. Do not run the scaffold as-is.';
  switch (language) {
    case 'java-junit5':
      return `${indent}org.junit.jupiter.api.Assertions.fail("${msg}");`;
    case 'java-testng':
      return `${indent}org.testng.Assert.fail("${msg}");`;
    case 'python':
      return `${indent}raise NotImplementedError("${msg}")`;
    case 'nodejs':
      return `${indent}throw new Error('${msg}');`;
    case 'robot':
      return `${indent}Fail    ${msg}`;
  }
}

function buildPlaceholder(language: Language, platform: Platform, indent: string, isAppiumOss = true, pageObjects = false): string {
  const c = language === 'python' || language === 'robot' ? '#' : '//';
  if (pageObjects) {
    const screen = language === 'nodejs' ? 'PlaceholderScreen' : 'AppScreen';
    const lines = [
      `${indent}${c} ⛔ PLACEHOLDER TEST BODY — NOT A RUNNABLE TEST. ${screen} holds <…> locators that are NOT real.`,
      `${indent}${c} Replace them with values discovered LIVE (start_inspection_session -> get_element_tree / find_elements),`,
      `${indent}${c} one screen class per screen, then write the flow here. NEVER guess a locator; NEVER invent credentials.`,
      // The same intent lines as the flat scaffold: a page-object test is repaired from its intent too.
      `${indent}${c} Use case: <what the user said this test is for>`,
      `${indent}${c} Expected outcome: <what the app shows when the test passes>`,
      failGuard(language, indent),
      `${indent}${c} Example shape only — every <…> inside ${screen} must be replaced first:`,
      language === 'nodejs'
        ? `${indent}${c}   const screen = new ${screen}(); await screen.enterValue('<value the user gave you>'); await screen.tapPrimaryButton();`
        : `${indent}${c}   new ${screen}(driver).enterValue("<value the user gave you>").tapPrimaryButton();`,
    ];
    return lines.join('\n');
  }
  const idTerm = platform === 'android' ? 'resource-id' : 'accessibility id';
  const banner = [
    `${indent}${c} ============================================================================`,
    `${indent}${c} ⛔ PLACEHOLDER TEST BODY — NOT A RUNNABLE TEST. This is scaffolding only.`,
    `${indent}${c} The example locators below are NOT real. Do NOT deliver this file as a finished test.`,
    `${indent}${c} Replace this entire block with steps built from selectors discovered LIVE:`,
    `${indent}${c}   start_inspection_session -> get_element_tree / find_elements, or open_mobile_studio.`,
    `${indent}${c} NEVER guess a ${idTerm} from the package name or naming conventions.`,
    ...(platform === 'ios'
      ? [`${indent}${c} Locator ladder (iOS): accessibility id (= the name attribute: identifier, else label) -> `,
         `${indent}${c}   -ios predicate string on type/label (Appium Server only) -> attribute XPath last. Never index XPath.`]
      : [`${indent}${c} Locator ladder (Android): resource-id -> accessibility id (content-desc) -> @text XPath last. Never index XPath.`]),
    `${indent}${c} Every step goes through ${language === 'robot' ? 'the Wait And Click / Wait And Input keywords' : 'the find() helper above'}: it waits explicitly for the element — never add sleeps.`,
    `${indent}${c} NEVER invent credentials: the test reads them from environment variables the user sets (never ask for a password in the chat).`,
    `${indent}${c} State the intent: keep the two lines below, filled in with what the USER said the test is for, and`,
    `${indent}${c} comment every step with what it does and what should happen ("Tap Pay -> expect: the receipt").`,
    `${indent}${c} A test broken by an app change is then repaired from its intent, not guessed from an old locator.`,
    `${indent}${c} The fail()/raise below is intentional: it stops this scaffold from being mistaken`,
    `${indent}${c} for a passing test until you replace it with verified steps.`,
    `${indent}${c} ============================================================================`,
  ];

  // Example shapes use <…> tokens so they read as obviously-unfilled, never as real selectors.
  let examples: string[];
  if (language === 'robot') {
    const id = platform === 'android' ? 'id=<resource-id from get_element_tree>' : 'accessibility_id=<accessibility id from get_element_tree>';
    const field = platform === 'android' ? 'id=<resource-id>' : 'accessibility_id=<accessibility id>';
    examples = [
      `${indent}${c} Example shape only — every <…> must be replaced with a value from inspection:`,
      `${indent}${c}   Wait And Click    ${id}`,
      `${indent}${c}   Wait And Input    ${field}    <value the user gave you>`,
      `${indent}${c}   Expect Text    <visible text>    visible    timeout=20s`,
    ];
  } else if (platform === 'android') {
    if (language === 'java-junit5' || language === 'java-testng') {
      examples = [
        `${indent}${c} Example shape only — every <…> must be replaced with a value from inspection:`,
        `${indent}${c}   find(By.id("<resource-id from get_element_tree>")).click();`,
        `${indent}${c}   find(By.id("<resource-id>")).sendKeys("<value the user gave you>");`,
        `${indent}${c}   find(By.xpath("//*[@text='<visible text>']")); // waits until visible = the assertion`,
      ];
    } else if (language === 'nodejs') {
      examples = [
        `${indent}${c} Example shape only — every <…> must be replaced with a value from inspection:`,
        `${indent}${c}   const btn = await find('id=<resource-id from get_element_tree>'); await btn.click();`,
        `${indent}${c}   const field = await find('id=<resource-id>'); await field.setValue('<value>');`,
        `${indent}${c}   await expect($('//*[@text="<visible text>"]')).toBeDisplayed();`,
        // wdio 9 native gesture on Appium Server: without scrollableElement it looks for an
        // android.widget.ScrollView and fails on a ListView/RecyclerView ("Default scrollable element ... was not found").
        ...(isAppiumOss ? [`${indent}${c}   await driver.swipe({ direction: 'up', scrollableElement: await $('<scrollable list from get_element_tree>') });`] : []),
        // element.scrollIntoView with an explicit scrollable list (Appium Server).
        ...(isAppiumOss ? [`${indent}${c}   await $('<off-screen item>').scrollIntoView({ direction: 'up', maxScrolls: 15, scrollableElement: $('<scrollable list>') });`] : []),
      ];
    } else {
      examples = [
        `${indent}${c} Example shape only — every <…> must be replaced with a value from inspection:`,
        `${indent}${c}   self.${isAppiumOss ? 'find(By.ID, "' : '_find("'}<resource-id from get_element_tree>").click()`,
        `${indent}${c}   self.${isAppiumOss ? 'find(By.ID, "' : '_find("'}<resource-id>").send_keys('<value>')`,
        `${indent}${c}   self.${isAppiumOss ? 'find(By.XPATH, ' : '_find_xpath('}"//*[@text='<visible text>']")  # waits until visible = the assertion`,
      ];
    }
  } else {
    if (language === 'java-junit5' || language === 'java-testng') {
      examples = [
        `${indent}${c} Example shape only — every <…> must be replaced with a value from inspection:`,
        `${indent}${c}   find(${isAppiumOss ? 'AppiumBy.accessibilityId' : 'MobileBy.AccessibilityId'}("<accessibility id from get_element_tree>")).click();`,
        `${indent}${c}   find(${isAppiumOss ? 'AppiumBy.accessibilityId' : 'MobileBy.AccessibilityId'}("<accessibility id>")).sendKeys("<value the user gave you>");`,
        `${indent}${c}   find(By.xpath("//*[@label='<visible label>']")); // waits until visible = the assertion`,
      ];
    } else if (language === 'nodejs') {
      examples = [
        `${indent}${c} Example shape only — every <…> must be replaced with a value from inspection:`,
        `${indent}${c}   const btn = await find('~<accessibility id from get_element_tree>'); await btn.click();`,
        `${indent}${c}   const field = await find('~<accessibility id>'); await field.setValue('<value>');`,
        `${indent}${c}   await expect($('//*[@label="<visible label>"]')).toBeDisplayed();`,
      ];
    } else {
      examples = [
        `${indent}${c} Example shape only — every <…> must be replaced with a value from inspection:`,
        `${indent}${c}   self.${isAppiumOss ? "find(AppiumBy.ACCESSIBILITY_ID, '" : '_find("'}<accessibility id from get_element_tree>${isAppiumOss ? "')" : '")'}.click()`,
        `${indent}${c}   self.${isAppiumOss ? "find(AppiumBy.ACCESSIBILITY_ID, '" : '_find("'}<accessibility id>${isAppiumOss ? "')" : '")'}.send_keys('<value>')`,
        `${indent}${c}   self.${isAppiumOss ? 'find(By.XPATH, ' : '_find_xpath('}"//*[@label='<visible label>']")  # waits until visible = the assertion`,
      ];
    }
  }

  const intent = [
    `${indent}${c} Use case: <what the user said this test is for>`,
    `${indent}${c} Expected outcome: <what the app shows when the test passes>`,
  ];
  return [...banner, ...intent, failGuard(language, indent), ...examples].join('\n');
}

function readBoilerplateFile(platform: Platform, language: Language, diskName: string, sharedDir?: string): string {
  const dir = sharedDir ? join(BOILERPLATE_DIR, 'shared', sharedDir) : join(BOILERPLATE_DIR, PLATFORM_DIR[platform], LANGUAGE_SUBDIR[platform][language]);
  // Normalize to LF: the marker/injection patterns (DEMO_STEP_PATTERN etc.) match "\n" only. Git stores the templates
  // with LF, but a Windows checkout with core.autocrlf materializes some as CRLF — and then, for those files, the
  // custom-app placeholder never replaced the ExperiBank demo steps (the anti-fabrication guard silently did nothing)
  // and includeAxeScan / includePerformanceTransactions / automotiveProjection were no-ops. Affects local runs and any
  // Docker image built from a Windows working tree.
  return readFileSync(join(dir, diskName), 'utf-8').replace(/\r\n/g, '\n');
}

/** The demo's identity: used only when the user asked for the ExperiBank demo. */
export const DEMO_APP = { packageName: 'com.experitest.ExperiBank', activity: '.LoginActivity', bundleId: 'com.experitest.ExperiBank' };

/** A test method name in the language's own style, from the test name (camelCase, test_snake_case, or as written). */
export function testMethodName(language: Language, testName: string): string {
  const words = testName.replace(/\[[^\]]*\]/g, ' ').split(/[^A-Za-z0-9]+/).filter(Boolean);
  const base = words.length ? words : ['app', 'test'];
  if (language === 'robot' || language === 'nodejs') return words.length ? testName.replace(/'/g, '') : 'App test';
  if (language === 'python') return 'test_' + base.map((w) => w.toLowerCase()).join('_');
  const camel = base.map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1) : w.charAt(0).toUpperCase() + w.slice(1))).join('');
  return /^[0-9]/.test(camel) ? `test${camel}` : camel;
}

/**
 * What fills the identity tokens. Demo → ExperiBank. Otherwise the customer's package / activity / bundle id, and a
 * <…> placeholder for anything unknown (never the demo's ".LoginActivity", which would stop the
 * session from starting).
 */
export function appIdentity(platform: Platform, language: Language, vars: { demo?: boolean; packageName?: string; mainActivity?: string; bundleIdentifier?: string; testName: string }) {
  if (vars.demo) {
    const testMethod = platform === 'android'
      ? ({ python: 'testQuickStartAndroidNativeDemo', robot: 'Quick Start Android Native Demo', nodejs: 'quickStartAndroidNativeDemo' } as Record<string, string>)[language] ?? 'quickStartAndroidNativeDemo'
      : ({ python: 'testQuickStartIosNativeDemo', robot: 'Quick Start iOS Native Demo', nodejs: 'quickStartiOSNativeDemo' } as Record<string, string>)[language] ?? 'quickStartiOSNativeDemo';
    return {
      packageName: DEMO_APP.packageName, activity: DEMO_APP.activity, bundleId: DEMO_APP.bundleId, testMethod,
      cloudRef: platform === 'android' ? `cloud:${DEMO_APP.packageName}/${DEMO_APP.activity}` : `cloud:${DEMO_APP.bundleId}`,
    };
  }
  const packageName = vars.packageName ?? '<your app package from get_application_info>';
  const activity = vars.mainActivity ?? '<your main activity from get_application_info>';
  const bundleId = vars.bundleIdentifier ?? '<your bundle id from get_application_info>';
  return {
    packageName, activity, bundleId, testMethod: testMethodName(language, vars.testName),
    cloudRef: platform === 'android' ? `cloud:${packageName}/${activity}` : `cloud:${bundleId}`,
  };
}

function substitute(
  content: string,
  language: Language,
  platform: Platform,
  vars: {
    instanceUrl: string;
    instanceHost: string;
    testName: string;
    deviceCategory: string;
    packageName?: string;
    mainActivity?: string;
    bundleIdentifier?: string;
    clearTestBody?: boolean;
    /** The user asked for the ExperiBank demo: the template's demo identity, name and steps are kept. */
    demo?: boolean;
    region?: string;
    performanceTransactions?: boolean;
    axeScan?: boolean;
    axeApiKey?: string;
    isAppiumOss?: boolean;
    /** Appium Server only — the caller drops it for Grid projects. */
    automotiveProjection?: AutomotiveResolution;
    /** Wrap the steps so the platform report shows the real outcome (and a steps group on Appium Server). */
    reportStatus?: boolean;
    /** Android, Appium Server: run the app in this language (e.g. fr-FR) through the per-app language of Android 13+. */
    appLanguage?: string;
    /** Extra capabilities (appiumVersion, newSessionWaitTimeout, report keys, reset/language/alert/platform options), already validated. */
    extraCaps?: Record<string, CapValue>;
    /** Replaces the app reference: the build to install named by its unique name (an Appium Grid project). */
    appRef?: string;
    /** appReset "keep-data": drop the app capability and launch the installed app instead of reinstalling it. */
    keepAppData?: boolean;
    /** Android, installed app, activity unknown: leave out the appActivity capability (Appium Server launches the default one). */
    omitAppActivity?: boolean;
    /** The deviceQuery's OS version clause (one major version, or a minimum with no upper bound), already built. */
    versionClause?: string;
    /** The test is the page-object variant (placeholder refers to the screen class). */
    pageObjects?: boolean;
    /** Tests from an app exploration: one test per accepted flow, from verified locators (replaces the placeholder). */
    flowTests?: { flows: CodegenFlow[]; login?: CodegenLogin };
  }
): string {
  let result = content;

  // Handle demo step markers before other substitutions so package name replacement
  // doesn't corrupt the placeholder comment text.
  if (DEMO_STEP_PATTERN.test(result)) {
    const indentMatch = result.match(/([^\S\n]*)(?:\/\/|#) \[BEGIN_DEMO_STEPS\]/);
    const indent = indentMatch?.[1] ?? '        ';
    // Layers, innermost first: steps (or the placeholder) → Axe scan / automotive check → performance transaction →
    // report status / steps group.
    const decorate = (core: string): string => {
      let content = core;
      if (vars.axeScan) content += '\n' + appendAxeScan(language, indent, vars.axeApiKey ?? '');
      if (vars.automotiveProjection) content += '\n' + appendAutomotiveCheck(language, indent);
      if (vars.performanceTransactions) content = wrapWithPerformanceTransaction(language, indent, content);
      if (vars.appLanguage && platform === 'android') content = wrapWithAppLanguage(language, indent, content, appIdentity(platform, language, vars).packageName, vars.appLanguage);
      // Tests from exploration flows open one steps group per phase of the flow (log in, go to, fill in, check).
      if (vars.reportStatus) content = wrapWithReporting(language, indent, content, !!vars.isAppiumOss, !vars.flowTests);
      return content;
    };
    if (vars.flowTests) {
      const rendered = renderFlowTests(result, { language: language as CodegenLanguage, flows: vars.flowTests.flows, login: vars.flowTests.login, decorate: (b) => decorate(b), grid: vars.isAppiumOss === false, phaseGroups: !!vars.reportStatus, platform });
      if (!rendered) throw new Error(`this ${language} template has no test method the exploration flows can replace`);
      result = rendered;
    } else if (vars.clearTestBody) {
      result = result.replace(DEMO_STEP_PATTERN, () => decorate(buildPlaceholder(language, platform, indent, vars.isAppiumOss !== false, vars.pageObjects === true)));
      // Node page objects: the placeholder variant ships PlaceholderScreen instead of LoginScreen, so the spec must
      // require the file that is actually generated (a missing module fails at load, before the fail-guard runs).
      if (vars.pageObjects && language === 'nodejs') {
        result = result.replace(/const LoginScreen = require\('\.\.\/screenobjects\/LoginScreen'\);/, "const PlaceholderScreen = require('../screenobjects/PlaceholderScreen');");
      }
    } else {
      result = result.replace(DEMO_INNER_PATTERN, (inner) => decorate(inner));
      result = result.replace(/[^\S\n]*(?:\/\/|#) \[BEGIN_DEMO_STEPS\]\n/, '');
      result = result.replace(/\n[^\S\n]*(?:\/\/|#) \[END_DEMO_STEPS\]/, '');
    }
  }

  // The key is read from DIGITAL_AI_ACCESS_KEY at run time — no generated file carries it (src/utils/credential-env.ts).
  const hadKeyPlaceholder = result.includes('[Enter Your Access key here]');
  result = result
    .replaceAll(`%{${ACCESS_KEY_ENV}=[Enter Your Access key here]}`, ROBOT_KEY_EXPR)
    .replaceAll('"[Enter Your Access key here]"', language === 'python' ? PYTHON_KEY_EXPR : JAVA_KEY_EXPR)
    .replaceAll("'[Enter Your Access key here]'", JS_KEY_EXPR);
  if (hadKeyPlaceholder && language === 'python') result = addPythonKeyGuard(ensurePythonImportOs(result));
  if (hadKeyPlaceholder && language === 'nodejs') result = addJsKeyGuard(result);
  result = result
    .replaceAll('[Enter Instance here]', vars.instanceUrl)
    .replaceAll('[Enter Instance HOST here]', vars.instanceHost)
    .replaceAll('[Enter Test Name here]', vars.testName)
    .replaceAll('[Enter TestName here]', vars.testName)   // iOS Python variant
    .replaceAll('[testNameHere]', vars.testName)          // iOS NodeJS variant
    .replaceAll('[Enter PHONE/TABLET here]', vars.deviceCategory);

  // The templates carry neutral tokens for the app's identity and the test method: ExperiBank values are
  // filled in ONLY for the demo the user asked for. A customer app gets its own values, or a <…> placeholder that
  // validate_test_script reports, never the demo's.
  const ident = appIdentity(platform, language, vars);
  result = result
    .replaceAll('[APP_CLOUD_REF]', vars.appRef ?? ident.cloudRef)
    .replaceAll('[APP_PACKAGE]', ident.packageName)
    .replaceAll('[APP_ACTIVITY]', ident.activity)
    .replaceAll('[BUNDLE_ID]', ident.bundleId)
    .replaceAll('[TEST_METHOD]', ident.testMethod);

  if (vars.region) {
    // Append region to the deviceQuery — fires after the PHONE/TABLET substitution has already run.
    result = result.replace(
      /@category='(PHONE|TABLET|FOLDABLE)'/g,
      `@category='$1' and @region='${vars.region}'`
    );
  }

  if (vars.versionClause) {
    const clause = vars.versionClause;
    result = result.replace(/@category='(PHONE|TABLET|FOLDABLE)'/g, (m) => `${m} and ${clause}`);
  }

  if (vars.axeScan) {
    const automationName = platform === 'android' ? 'AxeUiAutomator2' : 'AxeXCUITest';
    if (language === 'java-junit5' || language === 'java-testng') {
      const obj = vars.isAppiumOss ? 'options' : 'dc';
      result = result.replace(
        /\n( +)(driver = new (?:Android|IOS|iOS)Driver)/,
        (_m, sp, line) =>
          `\n${sp}${obj}.setCapability("appium:automationName", "${automationName}");\n` +
          `${sp}${obj}.setCapability("${vars.isAppiumOss ? 'digitalai:appiumVersion' : 'appiumVersion'}", "2.16.2");\n` +
          `${sp}${line}`
      );
    } else if (language === 'python') {
      if (result.includes('options=options')) {
        result = result.replace(
          /\n( +)(self\.driver = webdriver\.Remote\()/,
          (_m, sp, line) =>
            `\n${sp}options.set_capability('appium:automationName', '${automationName}')\n` +
            `${sp}options.set_capability('digitalai:appiumVersion', '2.16.2')\n` +
            `${sp}${line}`
        );
      } else {
        result = result.replace(
          /\n( +)(self\.driver = webdriver\.Remote\()/,
          (_m, sp, line) =>
            `\n${sp}desired_caps['appium:automationName'] = '${automationName}'\n` +
            `${sp}desired_caps['appiumVersion'] = '2.16.2'\n` +
            `${sp}${line}`
        );
      }
    } else if (language === 'nodejs') {
      // The Appium Server wdio configs already name the driver — drop that line so the Axe driver is the only one.
      result = result.replace(/\n[ \t]*'appium:automationName': '(?:UiAutomator2|XCUITest)',/, '');
      result = result.replace(
        /('digitalai:deviceQuery': [^\n]+)/,
        (match) =>
          `${match}\n        'appium:automationName': '${automationName}',\n        '${vars.isAppiumOss ? 'digitalai:appiumVersion' : 'appiumVersion'}': '2.16.2',`
      );
    }
  }

  if (vars.automotiveProjection) {
    const res = vars.automotiveProjection;
    if (language === 'java-junit5' || language === 'java-testng') {
      result = result.replace(
        /\n( +)(driver = new (?:Android|IOS|iOS)Driver)/,
        (_m, sp, line) => `\n${sp}options.setCapability("digitalai:automotiveProjection", "${res}");\n${sp}${line}`
      );
    } else if (language === 'python') {
      result = result.replace(
        /\n( +)(self\.driver = webdriver\.Remote\()/,
        (_m, sp, line) => `\n${sp}options.set_capability('digitalai:automotiveProjection', '${res}')\n${sp}${line}`
      );
    } else if (language === 'nodejs') {
      result = result.replace(
        /('digitalai:deviceQuery': [^\n]+)/,
        (match) => `${match}\n        'digitalai:automotiveProjection': '${res}',`
      );
    }
  }

  let extraCaps = vars.extraCaps;
  if (vars.keepAppData) {
    result = removeAppCapability(result);
    if (vars.omitAppActivity) result = removeActivityCapability(result);
    // The Java Appium Server iOS templates name the app only through setApp — keep-data needs the bundle id instead.
    if (platform === 'ios' && !/bundleId|BundleId/.test(result)) {
      extraCaps = { 'appium:bundleId': appIdentity(platform, language, vars).bundleId, ...(extraCaps ?? {}) };
    }
  }
  if (extraCaps) result = injectCapabilities(result, language, !!vars.isAppiumOss, extraCaps);

  return result;
}

/**
 * Every template already creates one session per test method (setUp/tearDown, @BeforeEach/@AfterEach, @BeforeMethod,
 * a wdio session per spec, Robot Test Setup/Teardown) — the shape that survives parallel runs. A static or
 * suite-level driver is the most common cause of intermittent parallel failures (validate_test_script warns on it).
 */
function parallelNote(language: Language, isAppiumOss: boolean): string {
  const cap = 'Check the project\'s concurrency limit first (get_project_admin_settings → maxDevelopmentLicense) and that enough matching devices are free (find_available_device): a worker that finds no device waits for newSessionWaitTimeout and then fails.';
  switch (language) {
    case 'python':
      return `Each test method has its own setUp/tearDown session — no code changes needed. pip install pytest-xdist, then: pytest -n auto -v <test file>.py (name the file — pytest only collects test_*.py on its own; one worker per test). ${cap}`;
    case 'java-junit5':
      return `Each @Test has its own @BeforeEach/@AfterEach session. Enable JUnit 5 parallelism with src/test/resources/junit-platform.properties: junit.jupiter.execution.parallel.enabled=true, junit.jupiter.execution.parallel.mode.default=concurrent, junit.jupiter.execution.parallel.config.strategy=fixed, junit.jupiter.execution.parallel.config.fixed.parallelism=<workers>. Never make the driver static. ${cap}`;
    case 'java-testng':
      return `Each @Test has its own @BeforeMethod/@AfterMethod session. Run methods in parallel with a TestNG suite file (<suite parallel="methods" thread-count="<workers>">) or Surefire's <parallel>methods</parallel> + <threadCount>; the driver must stay an instance field (one per thread). ${cap}`;
    case 'nodejs':
      return `WebdriverIO runs spec files in parallel: raise maxInstances in wdio.conf.js (one session per spec file) and split tests across spec files${isAppiumOss ? '' : ' (wdio 7 on the Grid behaves the same)'}. ${cap}`;
    case 'robot':
      return `pip install robotframework-pabot, then: pabot --processes <workers> --outputdir results tests/ (one session per suite file). ${cap}`;
  }
}

/**
 * Node projects: the folder layout and the mkdir line come from the files actually emitted — page objects add
 * test/screenobjects/, and a hardcoded "test/specs only" layout left the spec's require() pointing at a folder the user
 * never created.
 */
function nodeLayout(filenames: string[]): { layout: string; dirs: string[] } {
  const listed = filenames.filter((f) => !f.endsWith('.sh'));
  const layout = listed.map((f) => (f.includes('/') ? `  ${f}` : `  ${f.padEnd(22)}← project root`)).join('\n');
  const dirs = [...new Set(listed.filter((f) => f.includes('/')).map((f) => f.slice(0, f.lastIndexOf('/'))))];
  return { layout, dirs };
}

function setupNote(language: Language, isAppiumOss: boolean, projectType?: ProjectType, emitted: string[] = []): string {
  switch (language) {
    case 'java-junit5':
    case 'java-testng':
      if (projectType === 'android-gradle-submodule') {
        return (
          'Gradle submodule layout — add the generated files under your existing Android project:\n' +
          '  1. Add  include \':e2e-tests\'  to your root settings.gradle\n' +
          '  2. File → Sync Project with Gradle Files in Android Studio\n' +
          '  3. Open the test file → click the green run gutter icon next to the @Test method → Run'
        );
      }
      if (projectType === 'standalone-maven') {
        return (
          'Standalone Maven project:\n' +
          '  Place pom.xml at the project root and the .java file under src/test/java/\n' +
          '  Then run:  mvn test'
        );
      }
      return (
        'PRIMARY — Android Studio (no additional tools required):\n' +
        '  1. File → Sync Project with Gradle Files\n' +
        '  2. Open the test file → click the green run gutter icon next to the @Test method → Run\n\n' +
        'SECONDARY — command line (requires a standalone install):\n' +
        '  gradle test   — requires Gradle installed globally\n' +
        '  mvn test      — requires Maven installed\n\n' +
        'NOTE: ./gradlew requires gradle/wrapper/gradle-wrapper.jar which is NOT generated\n' +
        '  by this tool (gitignored by default in Android projects). To bootstrap it:\n' +
        '  run  gradle wrapper  (requires a standalone Gradle install), then use ./gradlew test.\n' +
        '  Alternatively, use the Android Studio primary path above — no wrapper jar needed.\n\n' +
        'To use as a Gradle submodule inside an existing Android Studio project:\n' +
        '  - Root settings.gradle: add  include \':e2e-tests\'\n' +
        '  - Place files under e2e-tests/src/test/java/ and e2e-tests/build.gradle\n' +
        '  (Use projectType: android-gradle-submodule to generate paths pre-scoped to e2e-tests/.)'
      );
    case 'nodejs': {
      const { layout, dirs } = emitted.length
        ? nodeLayout(emitted)
        : { layout: '  package.json          ← project root\n  wdio.conf.js          ← project root\n  test/specs/<TestFile>.js', dirs: ['test/specs'] };
      const head =
        'Create a project folder and save the provided files in this layout:\n' +
        `${layout}\n` +
        `(create the folders first: mkdir -p ${dirs.join(' ')})\n\n`;
      if (isAppiumOss) {
        return (
          head +
          'Then run:\n' +
          '  npm install && npm run wdio'
        );
      }
      return (
        head +
        'Then run:\n' +
        '  npm install && npm run wdio\n\n' +
        'IMPORTANT: Do NOT run npm init wdio — it installs wdio v9, which this project\'s Appium Grid rejects\n' +
        '  ("Cant run Appium Grid with Appium client 8+"). The Grid requires the legacy desiredCapabilities in the\n' +
        '  session request; wdio v8+ sends W3C capabilities only. The package.json above pins wdio v7.40.0, the last\n' +
        '  release that still sends them. Appium Server projects use wdio v9.'
      );
    }
    case 'python': {
      // pytest collects only test_*.py / *_test.py on its own; the generated module is AndroidNative.py / iOSNative.py,
      // so a bare "python -m pytest" runs nothing ("no tests ran"). Name the file.
      const py = emitted.find((e) => e.endsWith('.py')) ?? '<test file>.py';
      return isAppiumOss
        ? `Install the dependency with: pip install -r requirements.txt  (Appium-Python-Client ~=6.0), then run: python -m pytest ${py}\n\n` +
          'Waits: every step goes through find(), an explicit WebDriverWait — there is no implicit wait, and adding one would make every miss wait both timeouts.\n\n' +
          'Parallel execution (recommended on device farms — each test gets its own device):\n' +
          '  pip install pytest-xdist\n' +
          `  pytest -n auto -v ${py}   # spawns one worker per test method; each creates its own Appium session`
        : '⚠️  APPIUM GRID: This project uses Digital.ai Appium Grid, which uses the JSON Wire Protocol\n' +
          '(JWP) session format. It is NOT the same as standard Appium Server.\n' +
          'The settings below are required by that protocol, not by Python version conflicts.\n\n' +
          'Install: pip install -r requirements.txt  (appium-python-client==2.2.0 + selenium==4.9.0)\n' +
          `Run:     python -m pytest ${py}\n\n` +
          'Parallel execution (recommended — each test method gets its own device from the farm pool):\n' +
          '  pip install pytest-xdist\n' +
          `  pytest -n auto -v ${py}   # safe: each worker process creates its own setUp/tearDown session\n` +
          '  Check project concurrency limits first: get_project_admin_settings → maxDevelopmentLicense\n\n' +
          'Protocol requirements (Appium Grid only):\n' +
          '  • desired_capabilities= dict (JWP format) — W3C options= triggers grid rejection\n' +
          '  • Both packages must be pinned — Selenium 4.10+ removed desired_capabilities entirely\n' +
          '  • _elem() wrapper required — JWP sessions return raw dicts from find_element()\n' +
          '  • Use appium.webdriver.webelement.WebElement (not selenium\'s) for is_displayed()\n\n' +
          
          'Error "Cant run Appium Grid with Appium client 8+" = W3C format rejected by grid (not a version issue).';
    }
    case 'robot':
      return (
        'Save the files in this layout:\n' +
        '  requirements.txt        ← project root\n' +
        '  tests/<Suite>.robot\n' +
        '  tests/DigitalAiReport.py ← next to the suite (it is imported by relative path)\n\n' +
        'Then run:\n' +
        '  pip install -r requirements.txt   (robotframework 7.5 + robotframework-appiumlibrary 3.2.1)\n' +
        '  robot --outputdir results tests/\n\n' +
        'Set DIGITAL_AI_ACCESS_KEY first — the suite reads the access key from it and stops if it is missing. The Test Teardown sets the platform report to Passed / Failed / Skipped from Robot\'s ' +
        'own result, and the steps run inside a named steps group. Run suites in parallel with pabot (pip install robotframework-pabot).'
      );
  }
}

// Why a repository build cannot be read: one wording for every tool (src/utils/missing-build.ts).
export { missingBuildText };

/**
 * The builds of an app (by package / bundle id) in the active project, and the names of other projects that hold one.
 * Undefined when the repository cannot be read: the caller then changes nothing.
 */
export async function repositoryBuildsOf(platform: Platform, id: string, activeProjectId: number | undefined): Promise<{ mine: Application[]; elsewhere: string[] } | undefined> {
  try {
    const all = await getApplications(platform === 'android' ? { packageName: id } : { bundleIdentifier: id });
    if (!Array.isArray(all)) return undefined;
    const same = all
      .filter((a) => (platform === 'android' ? a.packageName === id : a.bundleIdentifier === id) && a.osType === (platform === 'android' ? 'ANDROID' : 'IOS'))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    // A record without project assignments (or an unknown project) cannot be scoped: every build counts as this project's.
    // Project-role keys get every record with an empty project list although the list is scoped to their project, so
    // a list where no record names a project is read as "all this project's".
    if (activeProjectId === undefined || !same.some((a) => (a.projectsInfo ?? []).length > 0)) return { mine: same, elsewhere: [] };
    const mine = same.filter((a) => a.projectsInfo?.some((p) => p.id === activeProjectId));
    const elsewhere = [...new Set(same.filter((a) => !mine.includes(a)).flatMap((a) => (a.projectsInfo ?? []).map((p) => p.name)))];
    return { mine, elsewhere };
  } catch {
    return undefined;
  }
}

/** The capability note for an app the project's repository does not hold: the test launches the copy on the phone. */
function installedAppNote(platform: Platform, id: string, project: string | undefined, elsewhere: string[], isAppiumOss: boolean, activityKnown: boolean): string {
  const where = project ? `project "${project}"` : 'this project';
  const launch = platform === 'android'
    ? activityKnown
      ? 'appPackage and appActivity'
      : isAppiumOss
        ? 'appPackage alone (no appActivity: Appium starts the app\'s default launcher activity)'
        : 'appPackage and appActivity (the Appium Grid needs the activity: replace <your main activity …> with it)'
    : 'bundleId';
  return `${id} is not in the repository of ${where}, so the test cannot have the cloud install it: it launches the copy ALREADY ON THE PHONE ` +
    `(no app capability, ${launch}, noReset). A phone without the app fails at launch: pin a phone that has it (@serialnumber), or ` +
    `upload the build to ${where}'s repository (get_application_upload_command) and call again with its appId to get the form that installs it.` +
    (elsewhere.length ? ` A build of it is in ${elsewhere.slice(0, 3).map((n) => `"${n}"`).join(', ')}: ASK THE USER whether to assign it to ${where} (assign_app_to_project).` : '');
}

function appNote(
  platform: Platform,
  packageName?: string,
  bundleIdentifier?: string,
  mainActivity?: string,
  resolvedFromAppId?: boolean,
  demo?: boolean,
  mapId?: string,
  launch?: 'installed' | 'installed-no-activity'
): string {
  if (demo) {
    return 'DEMO — the ExperiBank sample app that every environment starts with, with verified steps, for learning and trying ' +
      'the platform. It is not the user’s app: for their app call again with appId / packageName / bundleIdentifier (and no demo) ' +
      'to get the framework structure with placeholder steps. Never edit this demo into a test of another app.';
  }
  const source = resolvedFromAppId ? ' (from the app record)' : '';
  // Tests from an exploration have real steps: the placeholder sentence told the agent the opposite of `runnable: true`
  const steps = mapId
    ? `The steps are the flows the user accepted in exploration ${mapId}, with locators the crawl verified on a device.`
    : 'The steps are a PLACEHOLDER that fails by design: replace it with steps built from selectors captured in a live inspection of this app, then run validate_test_script.';
  const installed = launch ? ' The app is not in the project repository: the test launches the copy already on the phone (see capabilityNotes).' : '';
  if (launch === 'installed-no-activity' && packageName) return `App package filled: ${packageName}; no appActivity, so Appium starts the app's default launcher activity.${installed} ${steps}`;
  if (platform === 'android') {
    if (packageName && mainActivity) return `App capabilities filled${source}: package=${packageName}, activity=${mainActivity}.${installed} ${steps}`;
    if (packageName) return `App package filled${source}: ${packageName}. The main activity is unknown: replace <your main activity …> with it (get_application_info shows it).${installed} ${steps}`;
    return `No app was given: replace <your app package …> and <your main activity …> with the user’s app (ask them which one; list_applications / get_application_info). ${steps}`;
  }
  if (bundleIdentifier) return `Bundle id filled${source}: ${bundleIdentifier}.${installed} ${steps}`;
  return `No app was given: replace <your bundle id …> with the user’s app (ask them which one; list_applications / get_application_info). ${steps}`;
}

/**
 * get_web_test_boilerplate guidance on choosing the browser. With targetBrowser the generated code names the browser and
 * never reads BROWSER.
 */
export function webBrowserGuidance(targetBrowser: string | undefined, language: 'java' | 'python' | 'nodejs' | 'robot'): string {
  if (language === 'robot') {
    return targetBrowser
      ? `The browser is set to ${targetBrowser} in the suite's \${BROWSER} variable; the BROWSER environment variable is not read. Override it for one run with robot --variable BROWSER:firefox.`
      : 'Choose the browser at run time with the BROWSER environment variable: chrome | firefox | edge | safari (SeleniumLibrary names, so edge and not MicrosoftEdge: Open Browser sends edge as browserName "MicrosoftEdge"; default chrome).';
  }
  return targetBrowser
    ? `The browser is fixed to ${targetBrowser} (targetBrowser); the BROWSER environment variable is not read. To choose the browser at run time instead, generate the test again without targetBrowser.`
    : 'Choose the browser at run time with the BROWSER environment variable: chrome | firefox | MicrosoftEdge | safari | opera (default chrome). The same script runs on each.';
}

/**
 * What the project's Appium mode means for the client of the REQUESTED language only: a Python answer opened with the
 * Java client's details, and a Node answer on the Grid described Java and Python and said nothing about WebdriverIO.
 */
export function serverModeNote(language: Language, isAppiumOss: boolean): string {
  const java = language === 'java-junit5' || language === 'java-testng';
  if (isAppiumOss) {
    const client = java
      ? 'Java: java-client 11.x + selenium-java 4.51 (Java 11+; a Java 17 or 21 JDK only when the Test Orchestrator agent is attached), UiAutomator2Options/XCUITestOptions, AppiumBy, URI.create(...).toURL() (no DesiredCapabilities, no MobileBy).'
      : language === 'python' ? 'Python: Appium-Python-Client 6.x, UiAutomator2Options / XCUITestOptions.'
        : language === 'nodejs' ? 'Node.js: WebdriverIO 9, capabilities with the appium: / digitalai: prefixes.'
          : 'Robot Framework 7.5 + AppiumLibrary 3.2.1.';
    return `Appium Server (OSS) — standard W3C WebDriver protocol. ${client} If you need Grid mode, switch to a Grid-enabled profile and regenerate — the APIs are incompatible.`;
  }
  const client = java
    ? 'Java: java-client 7.6.0, Java 8+, DesiredCapabilities + AndroidElement.'
    : language === 'python' ? 'Python: appium-python-client 2.2.0 + selenium 4.9.0 pinned, desired_capabilities= dict.'
      : language === 'nodejs' ? 'Node.js: WebdriverIO 7.40 pinned (it still sends the desiredCapabilities session format; do not upgrade to 9), capabilities with the appium: prefix.'
        : 'Robot Framework is generated for Appium Server projects only.';
  return `Appium Grid: the Digital.ai JSON Wire Protocol (JWP) session format, NOT standard Appium Server. ${client} ` +
    'The pinned client and capability format in this boilerplate are required by this protocol. ' +
    'Switching to an OSS profile requires regenerating the boilerplate — the client versions and capability classes differ.';
}

/** For a client that cannot run code on the user's machine (a chat client in a cloud sandbox, e.g. Claude Desktop). */
const RUN_NOTE = 'This client cannot run the test on the user’s machine. Tell the user so, and that running and validating it is seamless ' +
  'from a coding agent in an IDE opened on the test project; give them the run command meanwhile. Never repeat a ' +
  'credential the user typed (a password, a PIN) in your answers or files: the test reads it from environment variables.';

export function registerBoilerplateTools(server: McpServer): void {
  server.tool(
    'get_test_boilerplate',
    // Kept under 4,096 characters: some clients (Xcode's agent) cut every tool description there.
    'Generates the FRAMEWORK STRUCTURE of a mobile test project for the user\'s app: build/dependency files, capabilities and ' +
    'session setup (Appium Server or Appium Grid, read from the project), explicit-wait helpers, status reporting, credentials ' +
    'from the environment, page-object scaffolding. The app\'s FLOW is placeholders (a marked step block with a fail guard), ' +
    'because steps must come from the user\'s real app: fill it from a live inspection (start_inspection_session → ' +
    'get_element_tree) or pass mapId for one test per flow the user accepted in an app map, then run validate_test_script. ' +
    'Never deliver the structure as a finished test.\n\n' +
    'FRAMEWORK CHOICE: the USER picks the language, once per project; never pick it yourself. The first call for a project ' +
    'returns an analysis and recommendation with no code (or asks the user where the client can). Ask, then call again with ' +
    'language and confirmedByUser: true. A second framework next to an existing one needs newFramework: true; when the ' +
    'project already has the framework, build files come back under referenceFiles (to compare, not overwrite).\n\n' +
    'THE APP: appId (from list_applications), or packageName (+ mainActivity) for Android, or bundleIdentifier for iOS. An ' +
    'app that cannot be found is an error, never a fallback to another app. No app → <your app …> placeholders: ask which app.\n\n' +
    'DEMO: demo: true (or naming ExperiBank) returns a runnable test for the ExperiBank sample app, ONLY when the user asks ' +
    'to build against it. Never as a stand-in or starting point for the user\'s own app.\n\n' +
    'SELECTORS AND CREDENTIALS: never fabricate either. Tests read logins from environment variables the user sets; never ask ' +
    'for a password in the chat. Source code is authoritative only for static ids (Android XML android:id, iOS ' +
    'accessibilityIdentifier); Compose, SwiftUI, Flutter and React Native apps often expose none, and the installed build may ' +
    'be older than the source. When in doubt, inspect live.\n\n' +
    'BEFORE CALLING: confirm the app (get_application_info / list_applications); find_available_device per OS, and pass the ' +
    'region and osVersion from its RESPONSE (region; minOsVersion for "this version or newer", osVersion to pin one major); ' +
    'never guess versions or use @osVersion/@deviceName. Install the app (install_application) before an inspection session.\n\n' +
    'OUTPUT: with file tools, write the files as a local test project (all files are returned); in a chat-only client, show ' +
    'them inline. The server URL is filled in; the access key is read from DIGITAL_AI_ACCESS_KEY at run time, never written ' +
    'into a file. Do NOT run the generated project as a discovery step: without real selectors it leaves Incomplete reports ' +
    'the whole team sees.\n\n' +
    'OPTIONS (see each parameter): projectType, includePerformanceTransactions (CPU/memory/battery/Speed Index around the ' +
    'flow), includeAxeScan (accessibility scan), structure (page objects).\n\n' +
    'A suite that passed and now fails with NoSuchElementException on elements other tests find is a device health signal: ' +
    'check get_device_health_summary before changing code. Telephony (calls, SMS, call audio) has no template: adapt ' +
    'https://github.com/dai-continuous-testing/UseCase-SIM-Card-Tests.',
    {
      platform: caseInsensitiveEnum(['android', 'ios'])
        .describe("Target mobile platform: 'android' or 'ios'."),
      language: z
        .enum(['java-junit5', 'java-testng', 'nodejs', 'python', 'robot'])
        .optional()
        .describe("The framework THE USER chose: 'java-junit5', 'java-testng', 'nodejs' (WebdriverIO), 'python' (Appium), or 'robot' (Robot Framework + AppiumLibrary — Appium Server projects only; not combinable with includePerformanceTransactions, includeAxeScan or automotiveProjection). Omit on the first call for a project to get the analysis and recommendation; never choose it yourself."),
      confirmedByUser: z
        .boolean()
        .optional()
        .describe('true only when the USER chose this language (you asked them). Saves it as the project\'s framework; later calls reuse it. Over an earlier saved choice it is used for that call only, unless replaceChoice.'),
      newFramework: z
        .boolean()
        .optional()
        .describe('true only when the user wants a SECOND test framework in a project that already has one.'),
      replaceChoice: z.boolean().optional().describe('true only when the user changed the project\'s framework: the confirmed language replaces the saved choice.'),
      demo: z
        .boolean()
        .optional()
        .describe('true only when the user asks to build against the ExperiBank sample app (training, trying the platform): returns its runnable test with verified steps. Never for the user\'s own app.'),
      mapId: z.string().regex(/^(?:explore|map)-[a-z0-9]+$/).optional()
        .describe('An exploration whose flows THE USER accepted (app_map_flows). Returns one test per accepted flow, with steps from the locators the exploration verified (no placeholder), the app taken from the exploration, and the report key digitalai:explorationRun so the run can be found afterwards. Appium Server and Appium Grid projects.'),
      explorationFile: z.string().optional()
        .describe('Instead of mapId: the map saved with earlier tests (exploration/<jobId>.json in the project), to add or regenerate tests without a new exploration.'),
      mapContent: z.string().optional()
        .describe('Instead of mapId / explorationFile: the CONTENT of a map file, for a server in a Docker container (it cannot read files in the project).'),
      includeMap: z.boolean().optional()
        .describe('Only when the USER asks for the exploration map file (exploration/<jobId>.json, to regenerate or compare on another machine). A map is tens to hundreds of KB: the server writes it to a file and names the path (with mapOutputDir: straight into the project); a server in a Docker container sends it in the answer, which can then be too large for the client.'),
      mapOutputDir: z.string().optional()
        .describe(isLocalFilesystem()
          ? 'Absolute path on your machine of the PROJECT folder the tests are saved in (e.g. "C:\\Users\\you\\projects\\app-tests" or "/Users/you/projects/app-tests"): the server writes the map to <mapOutputDir>/exploration/<mapId>.json itself, so nothing needs copying. Implies includeMap.'
          : 'Ignored under Docker/remote: the server cannot reach your project folder. Use includeMap; the map comes back in the answer.'),
      flows: z.array(z.string()).optional()
        .describe('With mapId: only these accepted flow ids (default: every accepted flow).'),
      appId: z
        .number()
        .optional()
        .describe(
          'Numeric application ID from list_applications: fills the app capabilities (package and main activity, or ' +
          'bundle id) from the app record. The steps stay placeholders. An unknown id is an error.'
        ),
      deviceCategory: z
        .enum(['PHONE', 'TABLET', 'FOLDABLE'])
        .optional()
        .default('PHONE')
        .describe("Device form factor to target: 'PHONE' (default), 'TABLET' or 'FOLDABLE' (platform 26.10+; foldables are not in PHONE)."),
      testName: z
        .string()
        .optional()
        .default('My First Mobile Test')
        .describe('Name for the test run as it will appear in the Digital.ai reporting portal. Defaults to "My First Mobile Test".'),
      packageName: z
        .string()
        .optional()
        .describe('(Android only) App package name, e.g. com.mycompany.app. Fills the appPackage capability. Prefer appId.'),
      mainActivity: z
        .string()
        .optional()
        .describe(
          '(Android only) Main activity, e.g. .MainActivity or com.mycompany.app.MainActivity. Pre-fills the appActivity capability. Requires packageName. ' +
          'If the app shows a splash or login activity before the one Appium waits for, add appWaitActivity to the generated ' +
          'capabilities (the real activity, a comma list, or "*"). A WRONG appWaitActivity fails the session start with an ' +
          'error such as "The Appium server failed to respond" / "Could not forward request"; check it first when that appears.'
        ),
      bundleIdentifier: z
        .string()
        .optional()
        .describe('(iOS only) App bundle identifier, e.g. com.mycompany.app. Fills the bundleId capability. Prefer appId.'),
      structure: z
        .enum(['flat', 'page-objects'])
        .optional()
        .describe(
          "Test layout. 'flat' (default): one test method with inline steps. 'page-objects': one class per screen " +
          '(BaseScreen with the explicit-wait helpers and a per-platform locator chooser, so ONE screen class serves ' +
          'Android and iOS) plus a test that reads as the user flow — the shape to use once a suite grows past one ' +
          'test. Available for java-junit5 / java-testng on Appium Server projects and for nodejs (both modes); other ' +
          'combinations fall back to flat with a note. With a real app the screen class is a placeholder with <…> ' +
          'locators that validate_test_script flags until they are replaced from a live inspection.'
        ),
      projectType: z
        .enum(['standalone-gradle', 'standalone-maven', 'android-gradle-submodule'])
        .optional()
        .describe(
          'Controls output structure for Java variants (ignored for nodejs/python). ' +
          'standalone-gradle (default): src/test/java/ layout with build.gradle + pom.xml. ' +
          'standalone-maven: src/test/java/ layout with pom.xml only. ' +
          'android-gradle-submodule: paths scoped to e2e-tests/ (e2e-tests/src/test/java/ + e2e-tests/build.gradle) for embedding inside an existing Android Studio project.'
        ),
      region: z
        .string()
        .optional()
        .describe(
          'Region code to scope the generated deviceQuery (e.g. "US2", "SG1"). ' +
          'When provided, appends `and @region=\'<value>\'` to the digitalai:deviceQuery capability in the output. ' +
          'STRONGLY RECOMMENDED: pass the region returned by find_available_device. Without this, the deviceQuery ' +
          'is evaluated against all devices in all regions, ' +
          'so a session can land on a device you did not intend, and the failure can look like a test logic error.'
        ),
      osVersion: z
        .string()
        .regex(/^\d+(\.\d+){0,2}$/, 'Use a version number such as "15" or "17.3".')
        .optional()
        .describe(
          'Pins the deviceQuery to ONE major OS version (e.g. "15" -> @version>=\'15.0\' and @version<\'16.0\'): for a version ' +
          'the user named, or the exact osVersion of the device find_available_device returned when the aim is to reproduce on ' +
          'that version. It narrows the device pool to that version. For "the app needs this Android / iOS or newer" use ' +
          'minOsVersion instead. Omit both to run on any version.'
        ),
      minOsVersion: z
        .string()
        .regex(/^\d+(\.\d+){0,2}$/, 'Use a version number such as "15" or "8.1".')
        .optional()
        .describe(
          'The lowest OS version the test may run on (e.g. "15", "8.1"): the deviceQuery gets @version>=\'15.0\' with no upper ' +
          'bound, so every newer device matches. Not together with osVersion.'
        ),
      includePerformanceTransactions: z
        .boolean()
        .optional()
        .describe(
          'Wrap the generated test body with startPerformanceTransaction / endPerformanceTransaction calls. ' +
          'The start arg is the NV network profile name ("Monitor" = observe without throttling, no bandwidth changes). ' +
          'The end arg is the transaction name that appears in the reporter and is queryable via list_transactions. ' +
          'Results appear in the reporter Transactions tab approximately 1 minute after endPerformanceTransaction. ' +
          'Pre-requisite: an NV server must be ONLINE and tunnel-connected in the device region — ' +
          'call list_nv_servers(region=<target region>) and verify before running instrumented tests. ' +
          'CONTROLLED COMPARISON REQUIREMENTS: (1) a comparison needs ≥4 samples per side or outlier detection is ' +
          'skipped (detect_performance_outliers / compare_performance_transactions) — plan ≥10 samples for short ' +
          'transactions, ≥5 for long ones. (2) A deviceQuery that matches multiple OS versions can also match multiple ' +
          'HARDWARE models, which confounds the result; pin hardware by adding an exact @model constraint (e.g. ' +
          'and @model=\'SM-G991U\'), or pin a single physical device with @serialNumber=\'<udid>\', so every sample ' +
          'runs on the same hardware. ' +
          'NOTE: use startPerformanceTransaction / endPerformanceTransaction only; startTransaction / endTransaction are not the performance transaction API and record no transaction data. ' +
          'There is no stopTransaction command.'
        ),
      includeAxeScan: z
        .boolean()
        .optional()
        .describe(
          'Add a Deque Axe DevTools accessibility scan to the generated test. ' +
          'When enabled: (1) sets appium:automationName to AxeUiAutomator2 (Android) or AxeXCUITest (iOS) ' +
          'and appiumVersion to "2.16.2" in setUp — required for the Axe integration to function; ' +
          'do NOT raise appiumVersion to 3.3.0 or later — the Axe driver is unavailable on Appium Server >=3.3.0; ' +
          '(2) injects driver.executeScript("mobile: axeScan", settings) into the test body after the test steps. ' +
          'The Axe API key is read from AXE_DEVTOOLS_API_KEY in the MCP environment; if not set, a placeholder is used. ' +
          'Scan results appear in the Axe DevTools Mobile dashboard. ' +
          'Can be combined with includePerformanceTransactions — the scan runs inside the performance transaction boundary.'
        ),
      reportStatus: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Default true. Wraps the test steps so the platform report shows the REAL outcome: a failure sets the report to ' +
          'Failed with the error message (without this, the report status reflects WebDriver errors only, not ' +
          'the assertions of the test), and the steps are grouped in a named steps group (on the Grid the 0-argument group stop is written inline, "seetest:client.stopStepsGroup()"). ' +
          'Set false only when the user wants the bare steps.'
        ),
      appiumVersion: z
        .string()
        .regex(/^\d+\.\d+(\.\d+)?$/, 'Use a version number such as "2.18.0".')
        .optional()
        .describe(
          'Appium Server projects only: pin the Appium version the session runs on (digitalai:appiumVersion). Omit to use ' +
          'the platform default. An unavailable version fails the session at start with the list of versions the platform ' +
          'offers. 3.8.1 (platform 26.9+) needs iOS 17+ — on iOS 15/16 the session fails after about a minute with ' +
          '"DeviceOSVersionTooLow"; use 3.8.0 there. Not combinable with includeAxeScan, which pins 2.16.2 itself.'
        ),
      newSessionWaitTimeout: z
        .number()
        .int()
        .min(10)
        .max(3600)
        .optional()
        .describe(
          'Seconds the platform may wait for a free matching device before failing the session (digitalai:newSessionWaitTimeout). ' +
          'Without it, a device query that matches nothing or a busy pool keeps the test waiting for 5+ minutes with no ' +
          'reason; with it the session fails with "No available device matching the query: …". E.g. 300 for CI. ' +
          'Works on Appium Server and Appium Grid.'
        ),
      reportKeys: z
        .record(z.string().regex(REPORT_KEY_NAME_RE, 'Key names: letters, digits, _ . - (start with a letter).'), z.string().regex(REPORT_KEY_VALUE_RE, 'Values: up to 100 of letters, digits, single spaces and _ . : / @ + -'))
        .optional()
        .describe(
          'Custom report keys, e.g. {"runId": "nightly-42", "build": "1.4.0"}. Each is sent as a digitalai:<key> capability and ' +
          'stored on the platform report — find the runs later with list_test_reports filter [{property: "runId", operator: "=", ' +
          'value: "nightly-42"}] (and keys: ["runId"] to see the value). Works on Appium Server and Appium Grid.'
        ),
      appReset: z
        .enum(['reinstall', 'keep-data'])
        .optional()
        .describe(
          'Appium Server projects only. "reinstall" (default — what the templates do): the test names the app ' +
          '(app: cloud:…) and the platform uninstalls and reinstalls it at EVERY session start, so each test starts ' +
          'with clean app data — noReset cannot change that. "keep-data": the app capability is dropped and the ' +
          'ALREADY-INSTALLED app is launched by package / bundle id with appium:noReset=true, so logins and settings ' +
          'from the previous test survive; install it first (install_application, or one "reinstall" run). ' +
          'fullReset is forced to false by the platform; there is no separate "clear data" mode — reinstall already clears it.'
        ),
      deviceLanguage: z
        .string()
        .regex(DEVICE_LANGUAGE_RE, 'Use language_COUNTRY, e.g. "en_US", "fr_FR", "de_DE".')
        .optional()
        .describe(
          'Appium Server projects only: pin the language the app runs in, e.g. "en_US", so a shared device someone left ' +
          'in French does not break text-based locators. iOS: applies to the app under test only (appium:language + ' +
          'appium:locale; the next session is back to the device language). ANDROID: changes the WHOLE DEVICE and the ' +
          'change PERSISTS after the test — on shared devices pin the language you expect, usually ' +
          'en_US, and pin it back after a localisation run.'
        ),
      appLanguage: z
        .string()
        .regex(DEVICE_LANGUAGE_RE, 'Use language_COUNTRY, e.g. "fr_FR", "de_DE", "ja_JP".')
        .optional()
        .describe(
          'Appium Server projects only: run the APP in this language while the device keeps its own, e.g. "fr_FR", and ' +
          'record it in the report (digitalai:appLanguage → the appLanguage column, which the language coverage report ' +
          'counts at the app layer). ANDROID 13 or later: the test sets the app\'s own language through the shell, ' +
          'restarts the app, and clears it again at the end; the deviceQuery asks for Android 13+ unless an OS version is ' +
          'given. iOS: appium:language + appium:locale (the app only, for that session); not with deviceLanguage on iOS. ' +
          'Robot Framework: iOS only.'
        ),
      autoAcceptAlerts: z
        .boolean()
        .optional()
        .describe(
          'iOS, Appium Server projects only — opt in: appium:autoAcceptAlerts accepts every native alert as it appears ' +
          '(permission prompts, JavaScript alerts). Convenient for flows that are not ABOUT the alert, but it also hides ' +
          'alerts the test should check, so it is off by default. The Android templates already dismiss alerts ' +
          '(autoDismissAlerts) and grant permissions (autoGrantPermissions).'
        ),
      platformOptions: z
        .strictObject({
          releaseDevice: z.boolean().optional(),
          reservationDuration: z.number().int().min(1).max(1440).optional(),
          devicePool: z.enum(['shared', 'dedicated', 'any']).optional(),
          commandScreenshot: z.boolean().optional(),
          dontGoHomeOnQuit: z.boolean().optional(),
        })
        .optional()
        .describe(
          'Appium Server projects only: Digital.ai session options, each sent as digitalai:<name>. ' +
          Object.entries(PLATFORM_OPTION_DESCRIPTIONS).map(([k, v]) => `${k}: ${v}`).join('. ') + '.'
        ),
      automotiveProjection: z
        .enum(AUTOMOTIVE_RESOLUTIONS)
        .optional()
        .describe(
          'Android Auto (Android) / CarPlay (iOS) projection test: sets digitalai:automotiveProjection to this head-unit resolution ' +
          '(projection stays on for the whole session) and appends a head-unit screenshot step plus a commented tap template ' +
          'after the test steps. CarPlay supports 800x480 only. Appium Server projects only — on Appium Grid the classic ' +
          'boilerplate is returned with a note. Build head-unit steps from automotive_control screenshots in an inspection session.'
        ),
      confirmSelectorsVerified: z
        .boolean()
        .optional()
        .describe(
          'No longer needed: the structure is always returned and the steps are always placeholders until you fill them ' +
          'from real selectors. Accepted for older callers; it changes nothing.'
        ),
      orchestration: z
        .enum(['auto', 'on', 'off'])
        .optional()
        .default('auto')
        .describe(
          'Digital.ai Test Orchestrator (a JVM agent: automatic retries of failed tests, Reporter status sync, test ' +
          'selection, fail-fast, Build/Run IDs — test code unchanged). "auto" (default): ON for Java (java-junit5 / ' +
          'java-testng) on an Appium Server project, OFF otherwise (Appium Grid, Python and NodeJS are not supported). ' +
          '"off": the classic non-orchestrated boilerplate — use when the user explicitly asks for it. "on": require it ' +
          '(an unsupported combination returns the classic output with an explanation). Orchestrated projects attach ' +
          'the agent only when lib/smart-agent.jar is present — install it with install_test_orchestrator_agent.'
        ),
      orchestrationMaxRetries: z
        .number()
        .int()
        .min(0)
        .max(5)
        .optional()
        .describe(
          'Orchestrated projects only: run.maxRetryAttempts in the agent config. Default 2 — or 0 when the test body is ' +
          'a placeholder (fails by design) or includePerformanceTransactions is set (retries would skew samples).'
        ),
      outputFormat: outputFormatParam,
    },
    async ({ platform, language: requestedLanguage, confirmedByUser, newFramework, replaceChoice, demo: demoRequested, mapId: givenJobId, explorationFile, mapContent, includeMap, mapOutputDir, flows: flowIds, appId, deviceCategory, testName, packageName, mainActivity, bundleIdentifier, structure, projectType, region, osVersion, minOsVersion, includePerformanceTransactions, includeAxeScan, reportStatus, appiumVersion, newSessionWaitTimeout, reportKeys, appReset, deviceLanguage, appLanguage, autoAcceptAlerts, platformOptions, automotiveProjection, orchestration, orchestrationMaxRetries, outputFormat }) => {
      // Parameter errors come before the framework question: nobody is asked about a call that cannot run.
      if (osVersion && minOsVersion) {
        return { content: [{ type: 'text', text: 'Error: pass osVersion (one major OS version) or minOsVersion (that version or newer), not both. Nothing was generated.' }], isError: true };
      }
      // The project copy of the map is written by the server only where its disk is the user's.
      const mapDirUsable = mapOutputDir !== undefined && getDeploymentMode() === 'local';
      if (mapDirUsable) {
        const bad = validateOutputPath(mapOutputDir!);
        if (bad) return { content: [{ type: 'text', text: `Error: mapOutputDir: ${bad} Give the full path of the project folder. Nothing was generated.` }], isError: true };
      }
      // ── The framework is the USER's choice, once per project ──
      const choice = await decideFramework({ kind: 'mobile', options: MOBILE_LANGUAGES, requested: requestedLanguage, confirmedByUser, newFramework, replaceChoice, tool: 'get_test_boilerplate' });
      if (!choice.ok) return respond(outputFormat, choice.answer, choice.text);
      const language = choice.language as Language;

      // ── Tests from an exploration's accepted flows ─────────────────────
      let flowTests: { flows: CodegenFlow[]; login?: CodegenLogin } | undefined;
      let flowSkipped: string[] = [];
      let explorationApp: string | undefined;
      let explorationBuild: { release?: string; build?: string } | undefined;
      let mapId = givenJobId;
      let explorationMap: { filename: string; content: string } | undefined;
      let mapExportPath: string | undefined;
      let mapForProject: string | undefined;
      let mapProjectPath: string | undefined;
      let mapDirNote: string | undefined;
      let learnedMin: { clause: string; note: string } | undefined;
      let buildNote: string | undefined;
      let installedFromExploration = false;
      if (mapId || explorationFile || mapContent) {
        const fail = (t: string) => ({ content: [{ type: 'text' as const, text: `Error: ${t} Nothing was generated.` }], isError: true });
        let m: Manifest;
        const mapFile = await absoluteExplorationPath(explorationFile);
        try { const r = resolveManifest({ jobId: mapId, explorationFile: mapFile, mapContent }); m = r.manifest; mapId = r.id; } catch (e) { return fail((e as Error).message); }
        // The map goes with the tests (no secrets; e-mail addresses masked): another machine can extend or regenerate them
        // from it, and app_map_compare can compare it with a later exploration.
        // Only on request, never when it was read from the project's own file (a large map can make the answer
        // too large for a client's limit on one tool result, and the project already holds it).
        // mapOutputDir: the server writes the project's copy itself. A sandboxed coding agent could not copy the file from
        // the server's data folder, and a 279 KB map was too large for its read and write tools: the project never got it.
        const alreadyThere = mapDirUsable && !!mapFile && resolve(mapFile) === resolve(mapOutputDir!, 'exploration', `${mapId}.json`);
        if (mapDirUsable && !alreadyThere) {
          // Written once the call goes on to return files (below): a refused call leaves nothing in the project.
          mapForProject = JSON.stringify(exportManifest(m, mapId!), null, 2);
        } else if ((includeMap || mapOutputDir !== undefined) && !explorationFile) {
          const content = JSON.stringify(exportManifest(m, mapId!), null, 2);
          // Local: the server writes the map file and names it (a 72 KB map inside the answer overflowed a client's limit
          // and cost five calls); the agent copies it into the project. Docker: the file system is not the user's, so sent.
          const saved = getDeploymentMode() === 'local' ? writeMapExport(mapId!, content) : undefined;
          if (saved) mapExportPath = saved;
          else explorationMap = { filename: `exploration/${mapId}.json`, content };
          if (mapOutputDir !== undefined) mapDirNote = 'mapOutputDir was not used: the server runs in a container and cannot reach the project folder.';
        }
        // A build known to need a newer Android (learned from a failed install): its tests ask for such a device unless
        // the caller named a version, instead of failing the install on the first older phone the query matches.
        if (platform === 'android' && !osVersion && !minOsVersion && m.app.repositoryId) {
          const known = learnedMinSdk(getActiveUrl(), m.app.repositoryId);
          const clause = known ? minVersionClause(known.sdk) : undefined;
          if (known && clause) learnedMin = { clause, note: `deviceQuery asks for ${clause}: ${learnedMinSdkNote(known)}. Pass minOsVersion or osVersion to change it.` };
        }
        if (m.app.platform !== platform) return fail(`exploration ${mapId} is of a ${m.app.platform} app, not ${platform}.`);
        if (demoRequested) return fail('demo cannot be combined with an exploration of the user\'s app.');
        const accepted = (m.acceptedFlows ?? []).map((a) => a.id);
        if (!accepted.length) return fail(`no flow of ${mapId} has been accepted yet: list them with app_map_flows, let the USER choose, and record the choice with accept.`);
        const notAccepted = (flowIds ?? []).filter((f) => !accepted.includes(f));
        if (notAccepted.length) return fail(`only flows the user accepted can be generated; not accepted: ${notAccepted.join(', ')}.`);
        const given = platform === 'android' ? packageName : bundleIdentifier;
        if (given && given !== m.app.appId) return fail(`the exploration is of ${m.app.appId}, not ${given}.`);
        const ci = codegenInput(m, flowIds ?? accepted);
        if (!ci.flows.length) return fail(`none of the chosen flows has verified locators for every step: ${ci.skipped.join('; ')}.`);
        flowTests = { flows: ci.flows, ...(ci.login ? { login: ci.login } : {}) };
        // The tests install the explored build by its versions from the ACTIVE project: a build of another project (or one
        // deleted since) makes every test fail at session start, so say it now (Grid tests pinned a build the Grid
        // project did not hold). Best effort, at most 8 s.
        if (m.app.repositoryId) {
          const repoId = m.app.repositoryId;
          buildNote = await Promise.race([
            getApplicationInfo(repoId).then((a) => projectNoteFor(a)).catch(async (e: Error) => (BUILD_NOT_FOUND_RE.test(e.message) ? `${await missingBuildText(repoId, e.message, 'explored build', { platform: m.app.platform === 'ios' ? 'ios' : 'android', id: m.app.appId })} Until then the tests cannot install it.` : undefined)),
            new Promise<undefined>((r) => setTimeout(() => r(undefined), 8_000).unref?.()),
          ]);
        }
        flowSkipped = ci.skipped;
        explorationApp = m.app.appId;
        explorationBuild = m.app.source === 'installed' ? undefined : { release: m.app.appReleaseVersion ?? m.app.version, build: m.app.appBuildVersion };
        // An app the exploration found already on the phone is not in the repository: its tests launch the installed app
        // (no app capability, noReset) instead of asking the cloud to install it, which fails the session (the app is not in the repository).
        // The start
        // activity is the one the exploration saw in front on its start screen.
        if (m.app.source === 'installed') {
          appReset = 'keep-data';
          installedFromExploration = true;
          if (platform === 'android') mainActivity = mainActivity ?? m.app.activity ?? m.screens.find((x) => !x.login && x.path.length === 0)?.foreground ?? undefined;
        }
        if (appId === undefined && !given) {
          if (platform === 'android') { packageName = m.app.appId; mainActivity = mainActivity ?? m.app.activity; } else bundleIdentifier = m.app.appId;
        }
      }

      // ── Which app ─────────────────────────────────────────────────────────────
      // The ExperiBank demo ONLY when the user asked for it (demo: true, or they named ExperiBank). A customer app gets
      // the framework structure with placeholder steps; no app at all gets <your app …> placeholders.
      const isDemoId = (v?: string) => !!v && /^com\.experitest\.experibank/i.test(v);
      const namesDemo = isDemoId(packageName) || isDemoId(bundleIdentifier);
      const targetsCustomApp = !namesDemo && (appId !== undefined || Boolean(packageName) || Boolean(bundleIdentifier));

      // Active-profile accessor (not process.env) — the generated files point at the active profile's cloud. No access
      // key is read here: generated files never carry one (src/utils/credential-env.ts).
      const rawBaseUrl = getActiveUrl();

      let instanceHost = rawBaseUrl;
      try {
        instanceHost = new URL(rawBaseUrl).hostname;
      } catch {
        // leave as raw value if URL parsing fails
      }

      // Auto-detect server mode via my-account-info (project.isAppiumOss) — works for all user roles.
      // undefined = lookup failed. Templates fall back to Grid (the conservative choice), but the orchestration
      // decision must not then claim the project IS Grid — it reports that the mode could not be determined.
      let detectedAppiumOss: boolean | undefined;
      let activeProject: { id: number; name: string } | undefined;
      try {
        const me = await getMyAccountInfo();
        detectedAppiumOss = me.project.isAppiumOss ?? false;
        if (me.project?.id != null) activeProject = { id: me.project.id, name: me.project.name };
      } catch {
        // don't fail boilerplate generation on lookup error
      }
      const isAppiumOss = detectedAppiumOss ?? false;
      // The workspace's framework of this language counts as "existing" only when it is built for this project's Appium
      // mode: a Grid test (java-client 7.x) cannot join an Appium Server build (java-client 11), or the reverse.
      const modeFit = choice.addToExisting && detectedAppiumOss !== undefined
        ? existingFrameworkFits(choice.analysis, language, isAppiumOss ? 'oss' : 'grid')
        : { fits: true as const, note: undefined };
      const addToExisting = choice.addToExisting && modeFit.fits;
      // Appium Grid projects get the same tests from the Grid templates (so that an agent never hand-writes
      // Grid tests from a map). An undetermined mode is still refused: the two template sets
      // differ in client versions, and guessing would hand over tests that cannot start.
      if (flowTests && detectedAppiumOss === undefined) {
        return { content: [{ type: 'text', text: 'Error: this project\'s mode (Appium Server or Appium Grid) could not be determined, and the tests differ between the two. Nothing was generated: check the connection (check_connectivity) and try again. Do not write the tests by hand from the exploration map.' }], isError: true };
      }

      // Automotive projection is verified on Appium Server only; Grid sessions run a different execute layer.
      let automotive: { resolution: AutomotiveResolution; applied: boolean; note: string } | undefined;
      if (automotiveProjection) {
        if (platform === 'ios' && automotiveProjection !== '800x480') {
          return { content: [{ type: 'text', text: 'Error: CarPlay supports automotiveProjection "800x480" only.' }], isError: true };
        }
        automotive = isAppiumOss
          ? { resolution: automotiveProjection, applied: true, note: `digitalai:automotiveProjection=${automotiveProjection} set; the test captures the ${platform === 'ios' ? 'CarPlay' : 'Android Auto'} head unit after its steps. Use automotive_control in an inspection session to explore the head unit and pick tap coordinates.` }
          : { resolution: automotiveProjection, applied: false, note: detectedAppiumOss === undefined ? 'the project mode could not be determined, and projection is only supported here for Appium Server projects.' : 'this project runs on Appium Grid; automotive projection is supported for Appium Server projects only.' };
      }

      // Extra capabilities. appiumVersion is honoured by Appium Server only (an unavailable version fails
      // the session with the platform's version list); report keys work on both modes and become report columns.
      // Robot Framework: Appium Server only (AppiumLibrary 3 sends W3C capabilities, which the Grid rejects), and the
      // performance / Axe / automotive injections have no Robot form yet.
      if (language === 'robot') {
        if (!isAppiumOss) {
          return { content: [{ type: 'text', text: `Error: Robot Framework boilerplate supports Appium Server projects only — ${detectedAppiumOss === undefined ? 'this project\'s mode could not be determined' : 'this project runs on Appium Grid'}. AppiumLibrary 3 sends W3C capabilities, which the Grid rejects. Use python, java-junit5, java-testng or nodejs, or switch to an Appium Server project.` }], isError: true };
        }
        const unsupported = [includePerformanceTransactions && 'includePerformanceTransactions', includeAxeScan && 'includeAxeScan', automotiveProjection && 'automotiveProjection', platform === 'android' && appLanguage && 'appLanguage on Android'].filter(Boolean);
        if (unsupported.length) {
          return { content: [{ type: 'text', text: `Error: ${unsupported.join(', ')} ${unsupported.length > 1 ? 'are' : 'is'} not available for Robot Framework yet — use python, java-junit5, java-testng or nodejs for that.` }], isError: true };
        }
      }
      if (appiumVersion && includeAxeScan) {
        return { content: [{ type: 'text', text: 'Error: appiumVersion cannot be combined with includeAxeScan — the Axe driver needs Appium 2.16.2, which includeAxeScan pins itself.' }], isError: true };
      }
      const reserved = Object.keys(reportKeys ?? {}).filter((k) => RESERVED_REPORT_KEYS.has(k.toLowerCase()));
      if (reserved.length) {
        return { content: [{ type: 'text', text: `Error: reportKeys ${reserved.join(', ')} ${reserved.length > 1 ? 'are' : 'is a'} reserved capability name${reserved.length > 1 ? 's' : ''} (it would override the generated digitalai:${reserved[0]}). Use a different key name, e.g. runId, build, suite.` }], isError: true };
      }
      const extraCaps: Record<string, CapValue> = {};
      const capNotes: string[] = [];
      if (appLanguage && deviceLanguage && platform === 'ios') {
        return { content: [{ type: 'text', text: 'Error: on iOS appLanguage and deviceLanguage both set the app\'s language (appium:language); give one of them.' }], isError: true };
      }
      let appLanguageTag: string | undefined;
      if (appiumVersion) {
        if (isAppiumOss) extraCaps['digitalai:appiumVersion'] = appiumVersion;
        else capNotes.push(`appiumVersion ignored: this project runs on Appium Grid, which does not choose an Appium Server version.`);
      }
      if (newSessionWaitTimeout !== undefined) extraCaps['digitalai:newSessionWaitTimeout'] = newSessionWaitTimeout;
      for (const [k, v] of Object.entries(reportKeys ?? {})) extraCaps[`digitalai:${k}`] = v;
      // Ties every run of a generated test back to its exploration (a report column the MCP can filter on).
      if (mapId && flowTests) {
        extraCaps['digitalai:explorationRun'] = mapId;
        // The build the exploration mapped: the platform picks a build by package + these (never by repository id), and
        // without them a test can run on a newer or older build than the one its locators were verified on.
        if (explorationBuild?.release) extraCaps['digitalai:appReleaseVersion'] = explorationBuild.release;
        if (explorationBuild?.build) extraCaps['digitalai:appBuildVersion'] = explorationBuild.build;
      }
      // Session options are supported on Appium Server only — a Grid project gets the classic output with a note.
      // A map of an app that was already on the phone is the exception: its tests launch the installed app on either
      // server mode. A Grid session starts with the package and activity (Android) or the bundle id (iOS) alone and
      // brings the installed app to the front; with the app capability it would ask for a build the repository lacks.
      // A package / bundle id given without appId: the test can have the cloud install the app only when this project's
      // repository holds a build of it. Otherwise the app must already be on the phone and the test launches it there
      // (no app capability, noReset: the keep-data route); naming an app the repository lacks fails every session start.
      // A lookup that fails changes nothing.
      let installedNotInRepo: { elsewhere: string[] } | undefined;
      const givenAppId = platform === 'android' ? packageName : bundleIdentifier;
      if (appId === undefined && givenAppId && !flowTests && !isDemoId(givenAppId)) {
        const repo = await repositoryBuildsOf(platform, givenAppId, activeProject?.id);
        if (repo && !repo.mine.length) {
          installedNotInRepo = { elsewhere: repo.elsewhere };
          appReset = 'keep-data';
        } else if (repo && platform === 'android' && !mainActivity) {
          mainActivity = repo.mine.find((a) => a.mainActivity)?.mainActivity ?? undefined;
        }
      }
      const launchesInstalled = installedFromExploration || !!installedNotInRepo;
      const serverOnly = [
        appReset === 'keep-data' && !launchesInstalled && 'appReset',
        deviceLanguage && 'deviceLanguage',
        appLanguage && 'appLanguage',
        autoAcceptAlerts && 'autoAcceptAlerts',
        platformOptions && Object.keys(platformOptions).length > 0 && 'platformOptions',
      ].filter(Boolean) as string[];
      const keepAppData = appReset === 'keep-data' && (isAppiumOss || launchesInstalled);
      if (keepAppData) {
        // The Grid's Java and Python clients send the capability under its plain name. Node keeps the prefix on the
        // Grid too: wdio 7's validator rejects an unprefixed capability, as the Grid config's own comments say.
        extraCaps[isAppiumOss || language === 'nodejs' ? 'appium:noReset' : 'noReset'] = true;
        capNotes.push(installedFromExploration
          ? 'The app was explored as it is installed on the phones (not from the repository): the tests launch the installed app with noReset; a phone without it fails at launch.'
          : installedNotInRepo
            ? installedAppNote(platform, givenAppId!, activeProject?.name, installedNotInRepo.elsewhere, isAppiumOss, !!mainActivity)
            : 'appReset keep-data: the app capability is removed and the INSTALLED app is launched with noReset: install it on the devices first (install_application), or the launch fails.');
      }
      if (!isAppiumOss && serverOnly.length) {
        capNotes.push(`${serverOnly.join(', ')} ignored: supported on Appium Server projects only, and this project runs on Appium Grid.`);
      } else {
        if (appLanguage) {
          const m = DEVICE_LANGUAGE_RE.exec(appLanguage)!;
          appLanguageTag = `${m[1]}-${m[2]}`;
          extraCaps['digitalai:appLanguage'] = appLanguageTag;
          if (platform === 'ios') {
            Object.assign(extraCaps, languageCaps(platform, appLanguage));
            capNotes.push(`appLanguage ${appLanguageTag}: on iOS the language (appium:language / appium:locale) applies to the app only, for that session; the device keeps its own language.`);
          } else capNotes.push(`appLanguage ${appLanguageTag}: the test sets the app's own language (Android 13 or later), restarts the app, and clears the setting at the end; the device keeps its language. A phone older than Android 13 fails the test before its first step.`);
        }
        if (deviceLanguage) {
          Object.assign(extraCaps, languageCaps(platform, deviceLanguage));
          if (platform === 'android') capNotes.push(`deviceLanguage ${deviceLanguage}: on Android this changes the whole device and stays after the test — on shared devices pin back to the usual language afterwards.`);
        }
        if (autoAcceptAlerts) {
          if (platform === 'ios') extraCaps['appium:autoAcceptAlerts'] = true;
          else capNotes.push('autoAcceptAlerts ignored on Android: the template already sets autoDismissAlerts and autoGrantPermissions.');
        }
        for (const [k, v] of Object.entries(platformOptions ?? {})) if (v !== undefined) extraCaps[`digitalai:${k}`] = v;
        if (platformOptions?.releaseDevice === false) capNotes.push('releaseDevice false: the shared device stays reserved after the test — the last test of the sequence should set it true, or release it with release_device.');
      }
      if (reportKeys && Object.keys(reportKeys).length > 0) {
        const [k, v] = Object.entries(reportKeys)[0];
        capNotes.push(`Report keys set (${Object.keys(reportKeys).join(', ')}). Find these runs with list_test_reports filter [{"property":"${k}","operator":"=","value":"${v}"}], keys ["${k}"].`);
      }

      // Resolve app capabilities from appId if provided.
      let resolvedPackageName = packageName;
      let resolvedMainActivity = mainActivity;
      let resolvedBundleIdentifier = bundleIdentifier;
      let resolvedFromAppId = false;

      let appIsDemo = false;
      let namedDemoBuild: Application | undefined;
      let pinnedBuild: { releaseVersion?: string; buildVersion?: string } | undefined;
      if (appId !== undefined) {
        let app: Awaited<ReturnType<typeof getApplicationInfo>>;
        try {
          app = await getApplicationInfo(appId);
        } catch (e) {
          return {
            content: [{
              type: 'text',
              text: `Error: ${await missingBuildText(appId, (e as Error).message, 'application')}

Nothing was generated; no other app is used in its place.`,
            }],
            isError: true,
          };
        }
        // The app record must carry the identifier this platform launches by. A missing one (an iOS build
        // asked for as android, an incomplete record) is an error, never a fallback to another app.
        const id = platform === 'android' ? app.packageName : app.bundleIdentifier;
        if (!id) {
          const has = app.packageName ? `Android package ${app.packageName}` : app.bundleIdentifier ? `iOS bundle id ${app.bundleIdentifier}` : 'no package or bundle id';
          return { content: [{ type: 'text', text: `Error: application ${appId} has no ${platform === 'android' ? 'Android package name' : 'iOS bundle id'} (its record has ${has}). Check that platform "${platform}" is right for this app, or pass ${platform === 'android' ? 'packageName' : 'bundleIdentifier'} yourself. Nothing was generated.` }], isError: true };
        }
        if (platform === 'android') {
          resolvedPackageName = app.packageName ?? undefined;
          if (app.mainActivity) resolvedMainActivity = app.mainActivity;
        } else {
          resolvedBundleIdentifier = app.bundleIdentifier ?? undefined;
        }
        appIsDemo = isDemoId(id);
        if (appIsDemo) namedDemoBuild = app;
        resolvedFromAppId = true;
        // The platform installs a build by its identifier and these versions, never by repository id: without them a
        // run can install any other build of the app the project holds.
        if (!keepAppData && !appIsDemo) {
          const release = app.releaseVersion != null && String(app.releaseVersion).trim() ? String(app.releaseVersion).trim() : undefined;
          const build = app.buildVersion != null && String(app.buildVersion).trim() ? String(app.buildVersion).trim() : undefined;
          if (release && !('digitalai:appReleaseVersion' in extraCaps)) extraCaps['digitalai:appReleaseVersion'] = release;
          if (build && !('digitalai:appBuildVersion' in extraCaps)) extraCaps['digitalai:appBuildVersion'] = build;
          if ((release || build) && !flowTests) {
            pinnedBuild = { releaseVersion: release, buildVersion: build };
            capNotes.push(`Build pinned: digitalai:appReleaseVersion ${release ?? '(none)'} / digitalai:appBuildVersion ${build ?? '(none)'}, the build of application ${appId}. The platform picks a build by the app's identifier and these versions; without them a run can install another build of the app. Remove them to run on whichever build the project holds.`);
          }
        }
        if (explorationApp && id !== explorationApp) {
          return { content: [{ type: 'text', text: `Error: application ${appId} is ${id}, but the exploration is of ${explorationApp}. Nothing was generated.` }], isError: true };
        }
      }

      // The demo only when the user asked for it: demo: true, or they named ExperiBank (its package, bundle id or app id).
      if (demoRequested && targetsCustomApp && !appIsDemo) {
        return { content: [{ type: 'text', text: 'Error: demo: true builds the ExperiBank sample app; it cannot be combined with another app. Leave out demo for the user’s own app.' }], isError: true };
      }
      const demo = demoRequested === true || namesDemo || appIsDemo;
      // The sample app is installed by its package alone, which takes the project's newest upload: a build demo runs
      // skip is not taken just because it is the newest (src/api/demo-builds.ts), and a build named by appId is pinned.
      let demoAppRef: string | undefined;
      if (demo && !keepAppData && !flowTests && !('digitalai:appReleaseVersion' in extraCaps) && !('digitalai:appBuildVersion' in extraCaps)) {
        const builds = await buildsForRef(platform, { kind: 'package', id: DEMO_APP.packageName }, activeProject?.id);
        const pick = chooseDemoBuild(builds, { named: namedDemoBuild, gridProject: detectedAppiumOss === false });
        if (pick.status === 'named') {
          if (pick.appRef) demoAppRef = pick.appRef;
          else {
            if (pick.use.releaseVersion) extraCaps['digitalai:appReleaseVersion'] = pick.use.releaseVersion;
            if (pick.use.buildVersion) extraCaps['digitalai:appBuildVersion'] = pick.use.buildVersion;
          }
          capNotes.push(pick.note);
        } else if (pick.status === 'only-avoided') capNotes.push(pick.note);
      }
      const clearTestBody = !demo;
      const placeholder = clearTestBody && !flowTests;
      const pageObjectsRequested = structure === 'page-objects' && !flowTests;
      const pageObjectsApplied = pageObjectsRequested && (language === 'nodejs' || ((language === 'java-junit5' || language === 'java-testng') && isAppiumOss));
      const structureNote = pageObjectsRequested && !pageObjectsApplied
        ? (language === 'python' || language === 'robot'
          ? `structure: "page-objects" is available for Java (Appium Server) and nodejs only — ${language} is generated flat.`
          : 'structure: "page-objects" needs an Appium Server project for Java (java-client 11 / Selenium 4); this Grid project is generated flat.')
        : undefined;

      // An app launched from the phone with no known activity: Appium Server starts the package's launcher activity, so
      // the appActivity line is left out instead of carrying a placeholder that fails the session.
      const omitAppActivity = !!installedNotInRepo && isAppiumOss && platform === 'android' && !resolvedMainActivity;
      // Per-app languages arrived in Android 13: a test that sets one asks for such a phone unless an OS version is given.
      const appLanguageMin = appLanguageTag && platform === 'android' && !osVersion && !minOsVersion
        && !(learnedMin && Number(/[\d.]+/.exec(learnedMin.clause)?.[0]) >= 13) ? minOsVersionQuery('13') : undefined;
      const versionClause = osVersion ? osVersionQuery(osVersion) : minOsVersion ? minOsVersionQuery(minOsVersion) : appLanguageMin ?? learnedMin?.clause;
      const osLabel = platform === 'android' ? 'Android' : 'iOS';
      const versionNote = !versionClause ? undefined
        : osVersion ? `deviceQuery pinned to OS ${osLabel} ${versionClause.match(/\d+/)![0]} (${versionClause}).`
          : minOsVersion ? `deviceQuery asks for ${osLabel} ${versionClause.match(/[\d.]+/)![0]} or newer (${versionClause}), with no upper bound.`
            : appLanguageMin ? `deviceQuery asks for Android 13 or newer (${versionClause}): appLanguage needs per-app languages.`
              : learnedMin!.note;
      const vars = {
        instanceUrl: rawBaseUrl,
        instanceHost,
        // Tests from an exploration are named after the app, not the template's "My First Mobile Test";
        // the explorationFlow column tells the flows apart.
        testName: flowTests && testName === 'My First Mobile Test' ? `${explorationApp} - explored flows` : testName,
        deviceCategory,
        packageName: platform === 'android' ? resolvedPackageName : undefined,
        mainActivity: platform === 'android' ? resolvedMainActivity : undefined,
        bundleIdentifier: platform === 'ios' ? resolvedBundleIdentifier : undefined,
        clearTestBody,
        demo,
        region,
        performanceTransactions: includePerformanceTransactions,
        axeScan: includeAxeScan,
        axeApiKey: process.env.AXE_DEVTOOLS_API_KEY,
        isAppiumOss,
        automotiveProjection: automotive?.applied ? automotive.resolution : undefined,
        reportStatus: reportStatus !== false,
        extraCaps,
        appRef: demoAppRef,
        keepAppData,
        omitAppActivity,
        versionClause,
        ...(appLanguageTag && platform === 'android' ? { appLanguage: appLanguageTag } : {}),
        pageObjects: pageObjectsApplied,
        ...(flowTests ? { flowTests } : {}),
      };

      // The build tool the project already uses (a Maven-only folder was answered "standalone-gradle").
      const evidence = choice.ok ? choice.analysis.testFrameworks.flatMap((f) => f.evidence) : [];
      const mavenOnly = evidence.some((e) => /(^|\/)pom\.xml$/i.test(e)) && !evidence.some((e) => /(^|\/)build\.gradle(\.kts)?$/i.test(e));
      const effProjectType: ProjectType = projectType ?? (mavenOnly ? 'standalone-maven' : 'standalone-gradle');
      const files = getFilesForVariant(platform, language, isAppiumOss, effProjectType, pageObjectsApplied ? 'page-objects' : 'flat', clearTestBody);

      // Grid scripts carry non-obvious requirements (pinned clients, JWP capability
      // format, element wrappers). Once the file leaves this response, the
      // serverModeNote leaves with it — so the explanation must live IN the source.
      const gridHeader = (filename: string): string => {
        const isSource =
          filename.endsWith('.java') ||
          filename.endsWith('.py') ||
          (filename.endsWith('.js') && !filename.includes('wdio.conf'));
        if (isAppiumOss || !isSource) return '';
        const text =
          'WHY THIS LOOKS DIFFERENT FROM STANDARD APPIUM DOCS:\n' +
          'This script targets the Digital.ai Appium Grid, which uses the JSON Wire Protocol (JWP),\n' +
          'not the W3C WebDriver format. The pinned client versions, desired-capabilities\n' +
          'session format, and element handling below are REQUIRED by that protocol.\n' +
          'Do not "upgrade" them to match current Appium documentation — the Grid will reject\n' +
          'the session (the error "Cant run Appium Grid with Appium client 8+" means the W3C\n' +
          'request format was rejected, not that your client is too new).\n' +
          'Projects configured for Appium Server (OSS) get standard W3C boilerplate instead.';
        if (filename.endsWith('.py')) {
          return text.split('\n').map(l => `# ${l}`).join('\n') + '\n\n';
        }
        return '/*\n' + text.split('\n').map(l => ` * ${l}`).join('\n') + '\n */\n\n';
      };

      try {
        const resolved = files.map(f => {
          const raw = readBoilerplateFile(platform, language, f.diskName, f.sharedDir);
          const substituted = substitute(raw, language, platform, vars);
          const content = f.diskName.startsWith('gradle')
            ? adaptGradleForProjectType(substituted, effProjectType)
            : substituted;
          return { ...f, content: gridHeader(f.filename) + content };
        });

        if (language === 'nodejs') {
          const emittedNames = resolved.filter((f) => !f.isInstructions).map((f) => f.filename);
          const { layout, dirs } = nodeLayout(emittedNames);
          for (const f of resolved.filter((x) => x.isInstructions)) {
            f.content = f.content
              .replace(/# 2\. Save the provided files into this layout:\n(?:#[^\n]*\n)+/, `# 2. Save the provided files into this layout:\n${layout.split('\n').map((l) => `#  ${l}`).join('\n')}\n`)
              .replace(/mkdir -p test\/specs/, `mkdir -p ${dirs.join(' ')}`);
          }
        }

        // ── Test Orchestrator (default ON for Java on Appium Server) ─────────────
        const decision = decideOrchestration({ mode: orchestration, language, isAppiumOss: detectedAppiumOss });
        let orchestrationInfo: OrchestrationInfo = { enabled: false, mode: orchestration, reason: decision.reason };
        if (decision.enabled) {
          const retries = resolveMaxRetryAttempts({
            requested: orchestrationMaxRetries,
            placeholderBody: placeholder,
            performanceTransactions: includePerformanceTransactions === true,
          });
          const prefix = effProjectType === 'android-gradle-submodule' ? 'e2e-tests/' : '';
          for (const f of resolved) {
            if (f.diskName.startsWith('gradle')) f.content = addOrchestrationToGradle(f.content);
            else if (f.diskName.startsWith('maven')) f.content = addOrchestrationToMaven(f.content);
          }
          // No root .gitignore is emitted (it would overwrite the user's). The two files that matter — the rendered
          // key-bearing config and the agent JAR — are ignored by .gitignore files inside directories we own.
          resolved.push(
            {
              filename: `${prefix}${CONFIG_TEMPLATE_PATH}`,
              diskName: '(generated)',
              lang: 'yaml',
              content: buildConfigTemplate({ instanceUrl: rawBaseUrl, maxRetryAttempts: retries.value }),
            },
            { filename: `${prefix}${ORCHESTRATOR_GITIGNORE_PATH}`, diskName: '(generated)', lang: 'gitignore', content: ORCHESTRATOR_GITIGNORE },
            { filename: `${prefix}${LIB_GITIGNORE_PATH}`, diskName: '(generated)', lang: 'gitignore', content: LIB_GITIGNORE },
          );
          // The agent manifest is only needed for a display string here — a missing/corrupt manifest must never sink
          // the boilerplate itself (install_test_orchestrator_agent reports the real error when it is actually needed).
          let agentSource = 'unknown — agent manifest unreadable; install_test_orchestrator_agent will report the cause';
          try {
            const src = resolveAgentSource();
            agentSource = src.label;
          } catch {
            // degrade to the label above
          }
          orchestrationInfo = {
            enabled: true,
            mode: orchestration,
            reason: decision.reason,
            maxRetryAttempts: retries.value,
            ...(retries.note && { maxRetryAttemptsNote: retries.note }),
            agent: {
              projectPath: `${prefix}${AGENT_PROJECT_PATH}`,
              installedByThisTool: false,
              howToInstall:
                'Call install_test_orchestrator_agent with this project\'s directory' +
                (prefix ? ' (the e2e-tests directory, not the Android root)' : '') +
                ` — it places the agent at ${prefix}${AGENT_PROJECT_PATH}. Until it is present the build runs WITHOUT orchestration (and says so).`,
              source: agentSource,
            },
            activation:
              'The agent attaches — and the Java 17 compile level applies — only when the JAR is present AND the DIGITAL_AI_ACCESS_KEY ' +
              'environment variable is set (the agent config requires the key; it is rendered from the env var at build time into ' +
              'orchestrator/rendered/, which is git-ignored, never into a tracked file). Otherwise the project builds and runs exactly like the classic boilerplate.',
            runCommands: { gradle: 'gradle test', maven: 'mvn test' },
            buildId: 'Set BUILD_ID (CI usually does) to group a build\'s results in Reporter; defaults to "local".',
            requirements: 'When attached: Java 17 or 21 JDK; JUnit 5 / TestNG 7+; Appium java-client 8–11 (this boilerplate uses 11.0.0 + selenium-java 4.51.0).',
            jdkTrustNote: JDK_TRUST_NOTE,
            gitignore: GITIGNORE_ADVICE,
            logs: 'smart-agent/<run-id>/smartagent-main.log — add smart-agent/ to your .gitignore.',
          };
        }

        // The project already has this framework: return the test (and screen) files only; build files come back as
        // references, so a second framework or an overwritten build file never happens by accident.
        const isProjectFile = (f: { diskName: string; filename: string; isInstructions?: boolean }) =>
          !!f.isInstructions || /^(gradle|maven|pip|package)/.test(f.diskName) || /wdio(-oss)?\.conf\.js$/.test(f.filename);
        const reference = addToExisting ? resolved.filter(isProjectFile) : [];
        if (reference.length) for (const r of reference) resolved.splice(resolved.indexOf(r), 1);
        // Files are returned from here on: the confirmed framework choice is saved now, never by a call that was refused.
        const frameworkNote = choice.commit();
        if (mapForProject !== undefined) {
          try {
            const file = join(mapOutputDir!, 'exploration', `${mapId}.json`);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, mapForProject, 'utf8');
            mapProjectPath = file;
          } catch (e) {
            // The project folder cannot be written: the map goes to the server's own folder, as without mapOutputDir.
            mapDirNote = `The map could not be written to ${mapOutputDir} (${(e as Error).message}).`;
            const saved = writeMapExport(mapId!, mapForProject);
            if (saved) mapExportPath = saved;
            else explorationMap = { filename: `exploration/${mapId}.json`, content: mapForProject };
          }
        }
        const appUnderTest = demo
          ? { kind: 'demo', name: 'ExperiBank (sample app)', note: 'Training/demo only — not the user’s app.' }
          : targetsCustomApp
            ? { kind: 'customer', ...(vars.packageName ? { packageName: vars.packageName } : {}), ...(vars.mainActivity ? { mainActivity: vars.mainActivity } : {}), ...(vars.bundleIdentifier ? { bundleId: vars.bundleIdentifier } : {}), ...(appId !== undefined ? { appId } : {}), ...(pinnedBuild ? { build: pinnedBuild } : {}), ...(installedNotInRepo ? { install: 'not in the project repository: the test launches the copy already on the phone (noReset)' } : {}) }
            : { kind: 'unspecified', note: 'No app was given: ask the user which app, and fill the <your app …> placeholders.' };
        const structured = {
          appUnderTest,
          runnable: demo || !!flowTests,
          ...(flowTests ? { exploration: {
            jobId: mapId,
            tests: flowTests.flows.map((f) => ({ flow: f.id, title: f.title, kind: f.kind })),
            ...(flowSkipped.length ? { skipped: flowSkipped } : {}),
            testData: envVarsFor(flowTests.flows, flowTests.login),
            ...(optionalEnvVarsFor(flowTests.flows).length + expectEnvVarsFor(flowTests.flows).length ? {
              optionalTestData: [...optionalEnvVarsFor(flowTests.flows), ...expectEnvVarsFor(flowTests.flows)],
              optionalTestDataNote: [
                optionalEnvVarsFor(flowTests.flows).length ? 'Drop-downs: each keeps the value it shows unless its variable is set to the start of one of its options (app_map_flows lists the options the exploration read). A field whose caption says optional is typed only when its variable is set.' : '',
                expectEnvVarsFor(flowTests.flows).length ? `Result checks: ${expectEnvVarsFor(flowTests.flows).join(', ')} = a text the app shows after that form is submitted successfully (a confirmation message, the next screen's title). Never a value that changes per run or per user (an amount, a balance, a date, a greeting with a name). Until set, the test passes after the submit tap and prints that the result is not checked.` : '',
              ].filter(Boolean).join(' '),
            } : {}),
            ...(explorationBuild?.release || explorationBuild?.build ? { build: { releaseVersion: explorationBuild.release, buildVersion: explorationBuild.build, note: 'The tests run on the build the exploration mapped (digitalai:appReleaseVersion / appBuildVersion). Remove those capabilities to run them on whichever build the project holds.' } } : {}),
            ...(flowTests.login ? { loginNote: `The test report's step list records the text a test types, so treat ${LOGIN_PASSWORD_ENV} as visible to anyone who opens these reports. Tell the user: use a test-only account that reaches no real data, and have their own testing or security reviewer check the tests before they run in a shared project.` } : {}),
            ...(buildNote ? { buildWarning: buildNote } : {}),
            reportKey: `digitalai:explorationRun = ${mapId}`,
            map: mapProjectPath
              ? `Written to ${mapProjectPath}: it is in the project, nothing needs copying.`
              : mapExportPath
              ? `${mapDirNote ? `${mapDirNote} ` : ''}Written to ${mapExportPath}: copy that file into the project as exploration/${mapId}.json (do not read it into the conversation), or call again with mapOutputDir: <the project folder> and the server writes it there itself. explorationFile also accepts this path.`
              : explorationMap
              ? `${mapDirNote ? `${mapDirNote} ` : ''}Included as ${explorationMap.filename}: keep it with the tests.`
              : explorationFile
                ? `Read from ${explorationFile}; not sent back.`
                : getDeploymentMode() === 'local'
                  ? `Not included. If the project has no exploration/${mapId}.json yet, call again with mapOutputDir: <the project folder>: the server writes the map there itself, nothing to copy (another machine can regenerate or compare from it). explorationFile also accepts a map file outside the project, by its full path.`
                  : `Not included. If the project has no exploration/${mapId}.json yet, call again with includeMap: true to keep it with the tests (another machine can regenerate or compare from it).`,
            next: (getDeploymentMode() === 'local' ? 'Save the files, then validate_test_script paths: [the saved test file(s)] (the server reads them; do not send their content). ' : '') + 'First check which variables are already set in your shell (names only, never print values): DIGITAL_AI_ACCESS_KEY (the key of the project the tests report into) and the testData variables; ask the user only for the missing ones, and never choose test data (amounts, payees) or result texts yourself or write them into a file. ' + KEY_NOT_PASSED_NOTE + ' The USER sets the login variables in their own terminal: never read a saved test login (setup app-login) out of the keychain, the credential store or any file to set them, and never ask for the password in the chat. Then run the tests, then call app_map_flows with this jobId and view: "runs": it lists the accepted flows\' runs (found by the report key) and their results.' + (flowTests.flows.some((f) => f.kind === 'form') ? ` Form flows: the exploration never submitted the form; ask the USER what the app shows after a successful submit and have them set ${expectEnvVarsFor(flowTests.flows).join(' / ')}.` : ''),
          } } : {}),
          // A client in a cloud sandbox cannot run the test it wrote: say so and give the run command.
          ...(isLocalClient() ? {} : { runNote: RUN_NOTE }),
          framework: {
            language, choice: frameworkNote,
            // "only test/screen files" was not true for Java: the Test Orchestrator's support files come back too.
            ...(addToExisting ? { addedToExistingFramework: true, note: `The project already has this framework: no build file is returned; the files are the tests and screens${orchestrationInfo.enabled ? ', plus the Test Orchestrator support files (orchestrator/, lib/.gitignore)' : ''}. Compare referenceFiles with your build files for missing dependencies.` } : {}),
            ...(modeFit.note ? { addedToExistingFramework: false, otherModeFramework: modeFit.note } : {}),
          },
          platform,
          language,
          serverMode: isAppiumOss ? 'oss' : 'grid',
          serverModeNote: serverModeNote(language, isAppiumOss),
          deviceCategory,
          region: region ?? null,
          deviceQueryNote: (region
            ? `deviceQuery scoped to region '${region}' — sessions will only route to devices in that region.`
            : "deviceQuery is region-unscoped. Sessions may route to devices in any region. Call find_available_device first to get a healthy region, then re-call get_test_boilerplate with that region value.")
            + (learnedMin && versionClause === learnedMin.clause ? ` ${learnedMin.note}` : ''),
          ...(versionNote && osVersion ? { osVersion, osVersionNote: versionNote } : {}),
          ...(versionNote && minOsVersion ? { minOsVersion, osVersionNote: versionNote } : {}),
          testName: vars.testName,
          ...(language.startsWith('java') ? { projectType: effProjectType } : {}),
          structure: pageObjectsApplied ? 'page-objects' : 'flat',
          ...(structureNote ? { structureNote } : {}),
          files: [...resolved.map(f => ({ filename: f.filename, content: f.content })), ...(addToExisting ? [] : [flowTests ? envExampleFor(envVarsFor(flowTests.flows, flowTests.login), [...optionalEnvVarsFor(flowTests.flows), ...expectEnvVarsFor(flowTests.flows)], optionHintsFor(flowTests.flows)) : ENV_EXAMPLE_FILE]), ...(explorationMap ? [explorationMap] : [])],
          ...(reference.length ? { referenceFiles: reference.map((f) => ({ filename: f.filename, content: f.content })) } : {}),
          orchestration: orchestrationInfo,
          ...(automotive ? { automotive } : {}),
          ...(capNotes.length ? { capabilityNotes: capNotes } : {}),
          setupNote: setupNote(language, isAppiumOss, effProjectType, resolved.filter((f) => !f.isInstructions).map((f) => f.filename)),
          appNote: appNote(platform, vars.packageName, vars.bundleIdentifier, vars.mainActivity, resolvedFromAppId, demo, flowTests ? mapId : undefined, installedNotInRepo ? (omitAppActivity ? 'installed-no-activity' : 'installed') : undefined),
          parallelNote: parallelNote(language, isAppiumOss),
          credentialSetup: CREDENTIAL_SETUP,
          // When a custom app is targeted the test body is a placeholder, NOT a finished test.
          requiresVerifiedSelectors: placeholder,
          ...(placeholder && {
            placeholderWarning:
              'THIS IS NOT A RUNNABLE TEST. The test body is a placeholder with a deliberate fail()/raise guard and ' +
              'non-real <…> example selectors. Before this is usable you MUST replace the placeholder block with steps ' +
              'using element IDs captured from a live inspection (start_inspection_session -> get_element_tree, or ' +
              'open_mobile_studio); the test reads credentials from environment variables. Two ways to get the selectors, the USER chooses: ' +
              'GUIDED (start_inspection_session: they lead screen by screen) or AUTOMATIC (start_app_exploration maps every ' +
              'reachable screen, then get_test_boilerplate mapId writes the tests); ask if they have not said. ' +
              'Logins come from a saved test login (setup app-login), never the chat. NEVER guess selectors from the package ' +
              'name and NEVER invent credentials. Do NOT present this scaffold to the user as a completed test.',
          }),
        };

        const platformLabel = platform === 'android' ? 'Android' : 'iOS';
        const langLabel: Record<Language, string> = {
          'java-junit5': 'Java JUnit5',
          'java-testng': 'Java TestNG',
          'nodejs':      'NodeJS (WebDriverIO)',
          'python':      'Python (Appium)',
          'robot':       'Robot Framework (AppiumLibrary)',
        };

        const serverModeLabel = isAppiumOss ? 'Appium Server (OSS)' : 'Appium Grid';
        const regionLabel = region ? `Region: ${region}` : 'Region: unscoped (all regions)';
        const lines: string[] = [
          demo ? `# DEMO — ExperiBank sample app: ${platformLabel} — ${langLabel[language]} (${serverModeLabel})` : `# ${platformLabel} — ${langLabel[language]} framework structure (${serverModeLabel})`,
          '',
          `> **Framework:** ${frameworkNote}`,
          ...(isLocalClient() ? [] : [`> **Running it:** ${RUN_NOTE}`]),
          `> **Setup:** ${setupNote(language, isAppiumOss, effProjectType, resolved.filter((f) => !f.isInstructions).map((f) => f.filename))}`,
          `> **App:** ${appNote(platform, vars.packageName, vars.bundleIdentifier, vars.mainActivity, resolvedFromAppId, demo, flowTests ? mapId : undefined, installedNotInRepo ? (omitAppActivity ? 'installed-no-activity' : 'installed') : undefined)}`,
          `> **Device query:** ${regionLabel}${region ? '' : ' — re-call with region=<value> from find_available_device to scope to healthy devices only.'}${versionNote ? ` ${versionNote}` : ''}`,
          `> ${CREDENTIAL_SETUP_TEXT}`,
          '',
        ];
        if (orchestrationInfo.enabled && orchestrationInfo.agent) {
          lines.push(
            `> 🔁 **Test Orchestrator: ON** — retries failed tests up to ${orchestrationInfo.maxRetryAttempts}×, syncs real pass/fail to Reporter, ` +
            `groups runs by Build ID. Install the agent with \`install_test_orchestrator_agent\` (→ \`${orchestrationInfo.agent.projectPath}\`) and ` +
            'set `DIGITAL_AI_ACCESS_KEY`; until both are in place the project builds and runs exactly like the classic boilerplate (Gradle prints why). ' +
            'Pass `orchestration: "off"` for the classic boilerplate.' + (orchestrationInfo.maxRetryAttemptsNote ? ` ${orchestrationInfo.maxRetryAttemptsNote}` : ''),
            '> **Java/TLS:** when attached, the agent needs Java 17/21 — use a current update. Older builds (e.g. 21.0.2) lack the cloud\'s root CA ' +
              '("SSL.com TLS RSA Root CA 2022"), so the agent\'s Reporter status sync fails silently.',
            `> **.gitignore:** ${GITIGNORE_ADVICE}`,
            '',
          );
        } else if (decision.requestedButNotApplied) {
          lines.push(`> ⚠️ **Test Orchestrator requested but not applied:** ${decision.reason} Generated the classic boilerplate instead.`, '');
        }
        if (automotive) {
          lines.push(automotive.applied
            ? `> 🚗 **Automotive projection: ON** — ${automotive.note}`
            : `> ⚠️ **Automotive projection requested but not applied:** ${automotive.note} Generated the classic boilerplate instead.`, '');
        }
        if (modeFit.note) lines.push(`> **Framework:** ${modeFit.note}`, '');
        for (const note of capNotes) lines.push(`> **Capabilities:** ${note}`, '');
        if (flowTests) {
          lines.push(`> ✅ **Tests from exploration ${mapId}:** one test per flow the user accepted (${flowTests.flows.map((f) => f.title).join('; ')}), steps from verified locators. Test data from: ${envVarsFor(flowTests.flows, flowTests.login).join(', ') || 'none'}.${optionalEnvVarsFor(flowTests.flows).length ? ` Optional (drop-downs keep the value shown unless set to an option's text; optional fields are typed only when set): ${optionalEnvVarsFor(flowTests.flows).join(', ')}.` : ''} Runs carry digitalai:explorationRun = ${mapId}; afterwards app_map_flows lists them.${flowSkipped.length ? ` Skipped: ${flowSkipped.join('; ')}.` : ''}`, '');
          // The same facts the structured answer carries: the plain-text answer left out where the map went, so the
          // agent had to list the project folder to find it.
          const ex = structured.exploration as { map: string; build?: { note: string }; loginNote?: string; buildWarning?: string; next: string } | undefined;
          if (ex) {
            lines.push(`> **Map:** ${ex.map}`, '');
            if (ex.build) lines.push(`> **Build:** ${ex.build.note}`, '');
            if (ex.buildWarning) lines.push(`> ⚠️ **Build:** ${ex.buildWarning}`, '');
            if (ex.loginNote) lines.push(`> **Login:** ${ex.loginNote}`, '');
            lines.push(`> **Next:** ${ex.next}`, '');
          }
        }
        if (placeholder) {
          lines.push(
            '> ⛔ **NOT A FINISHED TEST.** The test body is a placeholder with a deliberate fail-guard and ' +
            'non-real `<…>` example selectors. Replace it with steps using element IDs from a live inspection ' +
            '(`start_inspection_session` → `get_element_tree`, or `open_mobile_studio`); the test reads credentials from ' +
            'environment variables (a live session types a saved test login: setup app-login). Never ask for a password in the chat; never guess selectors from the package name; never invent credentials; never deliver this scaffold as-is.',
            '',
          );
        }

        for (const f of resolved) {
          if (f.isInstructions) {
            lines.push(`## Setup Steps`);
            lines.push('');
            lines.push('```sh');
            lines.push(f.content.trim());
            lines.push('```');
          } else {
            lines.push(`## ${f.filename}`);
            lines.push('');
            lines.push('```' + f.lang);
            lines.push(f.content.trim());
            lines.push('```');
          }
          lines.push('');
        }

        return respond(outputFormat, structured, lines.join('\n'));
      } catch (e) {
        return {
          content: [{
            type: 'text',
            text: `Failed to read boilerplate files: ${(e as Error).message}\n\nEnsure the running build is up to date — the resources/boilerplate directory must be present. ${staleBuildRemedy()}`,
          }],
          isError: true,
        };
      }
    }
  );

  // ── install_test_orchestrator_agent ──────────────────────────────────────────
  // The agent JAR is binary (~12 MB) and cannot travel inside get_test_boilerplate's text response. Under the
  // npm/local install the server can write it straight into the user's project; under Docker/remote it cannot
  // reach the user's filesystem, so it returns a checksum-verifying download command instead. Mode-dependent
  // wording comes from the shared locality builders (evaluated once, at registration).
  const localFs = isLocalFilesystem();
  server.tool(
    'install_test_orchestrator_agent',
    'Install the Digital.ai Test Orchestrator agent (smart-agent.jar) into a test project generated by ' +
    'get_test_boilerplate with orchestration enabled — it belongs at <projectDir>/lib/smart-agent.jar, where the ' +
    'generated Gradle/Maven wiring looks for it (for android-gradle-submodule that is the e2e-tests directory, NOT the ' +
    'Android root). The JAR is not shipped with this server: it is downloaded on demand and always verified against a ' +
    'pinned SHA-256 before it is used — by default from the Digital.ai sample repository at a fixed commit, or from ' +
    'TEST_ORCHESTRATOR_JAR_URL + TEST_ORCHESTRATOR_JAR_SHA256 when configured. If the download fails, the response says ' +
    'where to get the file and how to verify it; the generated project keeps working without it. ' + serverFsInstallNotice(),
    {
      projectDir: z.string().optional().describe(serverFsProjectDirParam()),
      outputFormat: outputFormatParam,
    },
    async ({ projectDir, outputFormat }) => {
      let source;
      try {
        source = resolveAgentSource();
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Error: cannot resolve the Test Orchestrator agent: ${(e as Error).message} ${staleBuildRemedy()}` }], isError: true };
      }

      if (!localFs) {
        const cmds = buildAgentDownloadCommands(source);
        const structured = {
          installed: false,
          reason: 'MCP server runs in Docker/remote — it cannot write to your filesystem.',
          source: source.kind,
          downloadUrl: source.downloadUrl,
          sha256: source.sha256,
          commands: cmds,
          target: AGENT_PROJECT_PATH,
          sourceLabel: source.label,
          ...(source.homepage && { homepage: source.homepage }),
          runFrom: 'the directory that must receive lib/smart-agent.jar: the generated test project root — for an android-gradle-submodule project, the e2e-tests directory, not the Android root.',
        };
        const human = [
          'Run ONE of these from the directory that must receive lib/smart-agent.jar — the generated test project root',
          '(for an android-gradle-submodule project: the e2e-tests directory, NOT the Android root):',
          '',
          'bash / Git Bash / macOS:',
          '```sh',
          cmds.bash,
          '```',
          'PowerShell:',
          '```powershell',
          cmds.powershell,
          '```',
          `Both verify SHA-256 ${source.sha256} and delete the file on a mismatch, so an unverified JAR is never left where the build would attach it.`,
          `Source: ${source.label}${source.homepage ? ` — ${source.homepage}` : ''}. Without it the project still builds and runs, just without orchestration.`,
        ].join('\n');
        return respond(outputFormat, structured, human);
      }

      if (!projectDir) {
        return { content: [{ type: 'text' as const, text: 'Error: projectDir is required — pass the absolute path of the generated project root (it must already exist).' }], isError: true };
      }
      const pathError = validateOutputPath(projectDir);
      if (pathError) return { content: [{ type: 'text' as const, text: `Error: ${pathError}` }], isError: true };

      try {
        const result = await installAgentIntoProject(projectDir, source);
        const warning = result.buildFileFound
          ? undefined
          : `⚠️ No build.gradle / build.gradle.kts / pom.xml found in ${projectDir}. The agent was written, but the generated wiring only looks for lib/smart-agent.jar in the project root (for android-gradle-submodule: the e2e-tests directory). Check the path.`;
        const structured = {
          installed: true,
          path: result.path,
          bytes: result.bytes,
          sha256: result.sha256,
          replacedExisting: result.replaced,
          buildFileFound: result.buildFileFound,
          ...(warning && { warning }),
          source: { kind: source.kind, label: source.label, url: source.downloadUrl },
          nextStep: 'Set DIGITAL_AI_ACCESS_KEY in the environment, then run gradle test / mvn test — the agent attaches automatically.',
        };
        const human =
          `✅ Test Orchestrator agent ${result.replaced ? 'updated' : 'installed'}: ${result.path} (${(result.bytes / 1048576).toFixed(1)} MB, sha256 ${result.sha256}).\n` +
          `Source: ${source.label} (SHA-256 verified).\n` +
          (warning ? warning + '\n' : '') +
          'Next: set DIGITAL_AI_ACCESS_KEY, then run `gradle test` or `mvn test`.';
        return respond(outputFormat, structured, human);
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Error installing the Test Orchestrator agent: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── validate_test_script (delivery backstop) ───────────────────
  server.tool(
    'validate_test_script',
    'Backstop check for a generated or hand-written mobile test BEFORE you present or save it. ' +
    'Pass the full script content (or files: [{fileName, content}] for a project of several files, one call for all); this scans for the markers of a non-functional test: unreplaced ' +
    '<…> placeholder selectors, the deliberate scaffold fail-guard (or a scaffold whose guard was removed without any ' +
    'real step being written), placeholder/fabricated credentials, ' +
    'and commonly invented example resource IDs. Returns isError when any high-severity ' +
    'pattern is found — a test that fails this is NOT runnable and must not be delivered as finished. ' +
    'It also WARNS (never blocks) on flakiness patterns: fixed sleeps, index-based XPath, a static/suite-level ' +
    'shared driver, implicit + explicit waits mixed, iOS //*[@name=] XPath where accessibility id is the same match, ' +
    'and client APIs removed from the current Appium clients (correct only for Appium Grid projects); and on INTENT: a test that does not state its use case and expected outcome, and action steps without a comment saying what they do and what should happen. Write the intent from what the USER said the test is for. ' +
    'It also catches a script you wrote yourself with guessed ' +
    'selectors. A clean result is necessary but not sufficient — it cannot confirm selectors are REAL, only ' +
    'that obvious placeholders are gone; the authoritative source for selectors is still a live inspection.',
    {
      scriptContent: z.string().optional().describe('The full text of ONE test script to validate. For a project of several files use files instead.'),
      originalContent: z.string().optional().describe('Test debugging: the same test file BEFORE a repair. The repaired file (scriptContent, or the one file in files / paths) must keep every check and expected value, its use case and expected outcome word for word, and add no skip; a repair changes only how a step is done.'),
      fileName: z.string().optional().describe('Optional file name, used only to label the result.'),
      files: z.array(z.object({ fileName: z.string(), content: z.string() })).min(1).max(40).optional()
        .describe('Several files in ONE call (a page-objects project, a spec plus its config): each gets its own verdict and the answer an overall one. Use instead of scriptContent.'),
      paths: z.array(z.string()).min(1).max(40).optional()
        .describe('Files already saved in the project, read by the server (relative to the workspace folder, or full paths): use instead of sending their content. Not under Docker.'),
      outputFormat: outputFormatParam,
    },
    async ({ scriptContent, fileName, files: givenFiles, paths, originalContent, outputFormat }) => {
      let files = givenFiles;
      if (paths) {
        // A 24 KB generated spec sent back as an argument made agents shorten it, or send a placeholder by mistake
        // The server reads the saved files instead (local installs: its disk is the user's).
        if (getDeploymentMode() !== 'local') return { content: [{ type: 'text' as const, text: 'Error: paths needs the server on this machine (it runs in a container here): pass files [{ fileName, content }] instead.' }], isError: true };
        const read: Array<{ fileName: string; content: string }> = [];
        for (const p of paths) {
          const abs = (await absoluteExplorationPath(p)) ?? p;
          const bad = validateInputPath(abs);
          if (bad) return { content: [{ type: 'text' as const, text: `Error: ${bad}${isAbsolute(abs) ? '' : ' A relative path is read from the client\'s workspace folder, and none holds it: give the full path.'}` }], isError: true };
          if (!existsSync(abs)) return { content: [{ type: 'text' as const, text: `Error: ${abs} does not exist.` }], isError: true };
          read.push({ fileName: p, content: readFileSync(abs, 'utf8') });
        }
        files = [...(files ?? []), ...read];
      }
      if (!files && scriptContent === undefined) {
        return { content: [{ type: 'text' as const, text: 'Error: pass paths (saved files), scriptContent (one file) or files ([{ fileName, content }], several files in one call).' }], isError: true };
      }
      // A repaired test against the file before the repair: the guard runs first, and blocks on its own.
      let guard: ReturnType<typeof repairGuardIssues> = [];
      if (originalContent !== undefined) {
        const repaired = scriptContent ?? (files?.length === 1 ? files[0].content : undefined);
        if (repaired === undefined) return { content: [{ type: 'text' as const, text: 'Error: originalContent compares ONE repaired file: pass it as scriptContent, or as the only file in files / paths.' }], isError: true };
        guard = repairGuardIssues(originalContent, repaired);
        if (files?.length === 1) { scriptContent = files[0].content; fileName = fileName ?? files[0].fileName; files = undefined; }
      }
      if (files) {
        // One call for a multi-file project, instead of one call per file.
        const perFile = files.map((f) => {
          const found = detectFabricationIssues(f.content);
          const highN = found.filter((i) => i.severity === 'high').length;
          return { fileName: f.fileName, verdict: highN > 0 ? 'fail' : 'pass', highSeverityCount: highN, warningCount: found.filter((i) => i.severity === 'warn').length, issues: found };
        });
        const highTotal = perFile.reduce((n, f) => n + f.highSeverityCount, 0);
        const overall = highTotal > 0 ? 'fail' : 'pass';
        const structuredAll = {
          verdict: overall,
          fileCount: perFile.length,
          failedFiles: perFile.filter((f) => f.verdict === 'fail').map((f) => f.fileName),
          highSeverityCount: highTotal,
          warningCount: perFile.reduce((n, f) => n + f.warningCount, 0),
          files: perFile,
          guidance: overall === 'fail'
            ? `Do NOT present these files as a finished test. ${fixGuidance(isWebScript(files.map((f) => f.content).join('\n')))}`
            : 'No placeholder/fabrication markers found in any file. This does NOT prove the selectors are real — only that obvious ' +
              'placeholders are absent. If you did not capture these from an inspection or app source, verify before delivering.',
        };
        const out = [
          `${overall === 'fail' ? '⛔ FAIL' : '✅ PASS'} — validate_test_script (${perFile.length} files)`,
          '',
          ...perFile.flatMap((f) => [
            `${f.verdict === 'fail' ? '⛔' : '✅'} ${f.fileName}${f.issues.length ? '' : ' — no issues'}`,
            ...f.issues.map((i) => `    ${i.severity === 'high' ? '⛔' : i.severity === 'warn' ? '⚠️' : 'ℹ️'} [${i.label}] ${i.detail}`),
          ]),
          '',
          structuredAll.guidance,
        ];
        const resAll = respond(outputFormat, structuredAll, out.join('\n'));
        return highTotal > 0 ? { ...resAll, isError: true } : resAll;
      }
      const issues = [...guard, ...detectFabricationIssues(scriptContent ?? '')];
      const high = issues.filter((i) => i.severity === 'high');
      const label = fileName ? ` (${fileName})` : '';
      const verdict = high.length > 0 ? 'fail' : 'pass';

      const structured = {
        verdict,
        highSeverityCount: high.length,
        warningCount: issues.filter((i) => i.severity === 'warn').length,
        issues,
        guidance:
          high.length > 0
            ? `Do NOT present this script as a finished test. ${fixGuidance(isWebScript(scriptContent ?? ''))}`
            : 'No placeholder/fabrication markers found. This does NOT prove the selectors are real — only that obvious ' +
              'placeholders are absent. If you did not capture these from an inspection or app source, verify before delivering.',
      };

      const lines = [
        `${verdict === 'fail' ? '⛔ FAIL' : '✅ PASS'} — validate_test_script${label}`,
        '',
        ...(issues.length
          ? issues.map((i) => `  ${i.severity === 'high' ? '⛔' : i.severity === 'warn' ? '⚠️' : 'ℹ️'} [${i.label}] ${i.detail}`)
          : ['  No issues detected.']),
        '',
        structured.guidance,
      ];

      const res = respond(outputFormat, structured, lines.join('\n'));
      return high.length > 0 ? { ...res, isError: true } : res;
    }
  );

  // ── get_web_test_boilerplate ───────────────────────────────────────────────
  server.tool(
    'get_web_test_boilerplate',
    'Generate a Selenium WebDriver test script for web browser automation against the Digital.ai Selenium Grid. ' +
    '\n\n' +
    'Returns the FRAMEWORK STRUCTURE (dependencies, session setup, waits, reporting); the page steps are a placeholder with a ' +
    'fail guard until you fill them with selectors captured in a live browser session (start_browser_inspection_session → ' +
    'get_page_dom / find_web_elements). url only fills the navigate line.\n\n' +
    'FRAMEWORK CHOICE — the USER decides the language/framework, once per project; do not pick one yourself. The first call for ' +
    'a project returns the project analysis and a recommendation with no code (or asks the user directly where the client ' +
    'supports it); ask the user, then call again with language and confirmedByUser: true. A second framework next to an existing ' +
    'one needs newFramework: true.\n\n' +
    'By default, the generated test is BROWSER-NEUTRAL — it reads the browser name from an environment variable ' +
    'or config at runtime, so a single script runs on Chrome, Firefox, Edge, or Safari without code changes. ' +
    'Set targetBrowser to generate browser-specific setup code (ChromeOptions, FirefoxOptions, etc.).\n\n' +
    'When shadowDomSupport is enabled, a shadowQuery() helper is included for interacting with elements ' +
    'inside Shadow DOM trees (React, Angular, Web Components).',
    {
      confirmedByUser: z.boolean().optional().describe('true only when the USER chose this language (you asked them). Saves it as the project’s framework.'),
      newFramework: z.boolean().optional().describe('true only when the user wants a SECOND test framework in a project that already has one.'),
      replaceChoice: z.boolean().optional().describe('true only when the user changed the project\'s framework: the confirmed language replaces the saved choice (without it, another confirmed language is used for that call only).'),
      language: z
        .enum(['java-junit5', 'java-testng', 'nodejs', 'python', 'robot', 'playwright'])
        .optional()
        .describe('The framework THE USER chose (omit on the first call for a project to get the recommendation; never choose it yourself). "robot" = Robot Framework + SeleniumLibrary (no shadowQuery helper; Opera unsupported). "playwright" = Playwright Test driving Chrome or Edge on the Digital.ai Selenium agent (EXPERIMENTAL platform feature; works with @playwright/test 1.65.0; the cloud report holds one record per browser session, so read pass/fail from the Playwright report). For firefox/webkit or cloud-side runs use execute_playwright_run.'),
      testName: z
        .string()
        .optional()
        .default('WebTest')
        .describe('Name for the generated test class/function. Default: "WebTest".'),
      url: z
        .string()
        .optional()
        .describe('Target URL being tested, e.g. "https://our-app.com". Used to fill in navigate calls.'),
      targetBrowser: z
        .string()
        .optional()
        .describe(
          'Generate browser-specific setup code for this browser: "chrome", "firefox", "MicrosoftEdge", "safari" or "opera" ' +
          '(names as list_available_browsers returns them; "edge" is accepted for MicrosoftEdge). ' +
          'If omitted (default), generates browser-neutral code using a BROWSER environment variable.'
        ),
      shadowDomSupport: z
        .enum(['auto', 'always', 'never'])
        .optional()
        .default('auto')
        .describe(
          '"auto" (default): include shadow DOM helper when a live session detected shadow roots. ' +
          '"always": always include the shadowQuery helper. ' +
          '"never": omit the shadow DOM helper.'
        ),
      confirmSelectorsVerified: z
        .boolean()
        .optional()
        .describe('No longer needed: the structure is always returned with placeholder steps. Accepted for older callers; it changes nothing.'),
      acceptInsecureCerts: z
        .boolean()
        .optional()
        .describe(
          'Add the W3C acceptInsecureCerts capability so the test can open a site with a self-signed, expired or ' +
          'untrusted-CA certificate (staging/dev). Verified on Chrome, Firefox, MicrosoftEdge and Safari. Omit for ' +
          'sites with a valid certificate.'
        ),
      outputFormat: outputFormatParam,
    },
    async (args) => {
      const choice = await decideFramework({ kind: 'web', options: WEB_LANGUAGES, requested: args.language, confirmedByUser: args.confirmedByUser, newFramework: args.newFramework, replaceChoice: args.replaceChoice, tool: 'get_web_test_boilerplate' });
      if (!choice.ok) return respond(args.outputFormat, choice.answer, choice.text);
      const language = choice.language;
      const insecure = args.acceptInsecureCerts === true;
      const testName = args.testName ?? 'WebTest';
      const targetUrl = args.url ?? '';
      // The grid matches browserName case-sensitively: "microsoftedge" → 400 "No browser found matching the desired
      // capabilities"), so a plain toLowerCase() would break Edge. Map to the names
      // list_available_browsers returns; anything else passes through unchanged.
      const targetBrowser = canonicalBrowserName(args.targetBrowser);
      const shadowDomSupport = args.shadowDomSupport ?? 'auto';
      // No selector gate: the output is always the structure with a placeholder body; url fills the navigate line.

      // No access key in any generated file — every template reads DIGITAL_AI_ACCESS_KEY (src/utils/credential-env.ts).
      const baseUrl = getActiveUrl() || '[Enter Instance here]';
      const gridUrl = `${baseUrl}/wd/hub`;

      // Decide whether to include shadow DOM helper.
      // For 'auto', approximate: include it when any live browser session is open.
      let includeShadowHelper = false;
      if (shadowDomSupport === 'always') {
        includeShadowHelper = true;
      } else if (shadowDomSupport === 'auto') {
        const browserSession = listActiveSessions().find((s) => s.platform === 'web');
        // We can't detect shadow DOM without the session's DOM result, so 'auto' includes
        // the helper if a browser session is open in this process (they likely encountered SPAs).
        includeShadowHelper = !!browserSession;
      }

      // ── Inline templates ────────────────────────────────────────────────────

      function webFailGuard(lang: string, indent: string): string {
        const msg = 'Replace this placeholder with real CSS selectors captured from get_page_dom / find_web_elements. Do not run the scaffold as-is.';
        switch (lang) {
          case 'java-junit5':
            return `${indent}org.junit.jupiter.api.Assertions.fail("${msg}");`;
          case 'java-testng':
            return `${indent}org.testng.Assert.fail("${msg}");`;
          case 'python':
            return `${indent}raise NotImplementedError("${msg}")`;
          case 'robot':
            return `${indent}Fail    ${msg}`;
          default:
            return `${indent}throw new Error('${msg}');`;
        }
      }

      function webPlaceholderBody(lang: string, indent: string, url: string): string {
        const c = lang === 'python' || lang === 'robot' ? '#' : '//';
        const banner = [
          `${indent}${c} ============================================================================`,
          `${indent}${c} ⛔ PLACEHOLDER TEST BODY — NOT A RUNNABLE TEST. This is scaffolding only.`,
          `${indent}${c} Replace this block with steps built from selectors discovered LIVE:`,
          `${indent}${c}   start_browser_inspection_session -> get_page_dom / find_web_elements`,
          `${indent}${c} NEVER guess CSS selectors from the page title or URL.`,
          `${indent}${c} NEVER invent credentials: the test reads them from environment variables the user sets (never ask for a password in the chat).`,
          `${indent}${c} State the intent: keep the two lines below, filled in with what the USER said the test is for, and`,
          `${indent}${c} comment every step with what it does and what should happen ("Click Pay -> expect: the receipt").`,
          `${indent}${c} A test broken by a page change is then repaired from its intent, not guessed from an old selector.`,
          `${indent}${c} ============================================================================`,
          // The same intent lines as the mobile scaffolds.
          `${indent}${c} Use case: <what the user said this test is for>`,
          `${indent}${c} Expected outcome: <what the page shows when the test passes>`,
        ].join('\n');

        const nav = url ? `"${url}"` : '"[Enter target URL here]"';
        let examples: string;
        if (lang === 'robot') {
          examples = [
            `${indent}${c} Example shape — replace <…> with selectors from get_page_dom / find_web_elements:`,
            `${indent}${c}   Go To    ${url || '[Enter target URL here]'}`,
            `${indent}${c}   Click Element    css=<CSS selector from find_web_elements>`,
            `${indent}${c}   Input Text    css=input[name='<name attr>']    <value>`,
            `${indent}${c}   Page Should Contain    <visible text>`,
          ].join('\n');
        } else if (lang === 'java-junit5' || lang === 'java-testng') {
          examples = [
            `${indent}${c} Example shape — replace <…> with selectors from get_page_dom / find_web_elements:`,
            `${indent}${c}   driver.get(${nav});`,
            `${indent}${c}   find(By.cssSelector("<CSS selector from find_web_elements>")).click();`,
            `${indent}${c}   find(By.cssSelector("input[name='<name attr>']")).sendKeys("<value>");`,
            `${indent}${c}   find(By.id("<id from get_page_dom>")).click();   // find() waits up to 20 s — never add sleeps`,
          ].join('\n');
        } else if (lang === 'python') {
          examples = [
            `${indent}${c} Example shape — replace <…> with selectors from get_page_dom / find_web_elements:`,
            `${indent}${c}   self.driver.get(${nav})`,
            `${indent}${c}   self.find(By.CSS_SELECTOR, "<CSS selector from find_web_elements>").click()`,
            `${indent}${c}   self.find(By.CSS_SELECTOR, "input[name='<name attr>']").send_keys("<value>")`,
            `${indent}${c}   self.find(By.ID, "<id from get_page_dom>").click()  # find() waits up to 20 s — never add sleeps`,
          ].join('\n');
        } else if (lang === 'playwright') {
          examples = [
            `${indent}${c} Example shape — replace <…> with selectors from get_page_dom / find_web_elements:`,
            `${indent}${c}   await page.goto(${nav});`,
            `${indent}${c}   await page.locator('<CSS selector from find_web_elements>').click();`,
            `${indent}${c}   await page.locator("input[name='<name attr>']").fill('<value>');`,
            `${indent}${c}   await expect(page.locator('#<id from get_page_dom>')).toBeVisible();  // auto-waits — never add sleeps`,
          ].join('\n');
        } else {
          examples = [
            `${indent}${c} Example shape — replace <…> with selectors from get_page_dom / find_web_elements:`,
            `${indent}${c}   await browser.url(${nav});`,
            `${indent}${c}   await $('<CSS selector from find_web_elements>').click();`,
            `${indent}${c}   await $("input[name='<name attr>']").setValue('<value>');`,
            `${indent}${c}   await $('#<id from get_page_dom>').click();`,
          ].join('\n');
        }

        return [banner, webFailGuard(lang, indent), examples].join('\n');
      }

      function shadowHelperJava(): string {
        return [
          `    // Shadow DOM traversal helper — use when elements are inside a custom element's shadowRoot`,
          `    // (React, Angular, Vue, Web Components). Host = the custom element; selector = CSS inside shadow root.`,
          `    private WebElement shadowQuery(WebElement host, String cssSelector) {`,
          `        return (WebElement) ((JavascriptExecutor) driver)`,
          `            .executeScript("return arguments[0].shadowRoot.querySelector(arguments[1])", host, cssSelector);`,
          `    }`,
          `    // Usage: WebElement btn = shadowQuery(driver.findElement(By.tagName("my-component")), "button.submit");`,
        ].join('\n');
      }

      function shadowHelperPython(): string {
        return [
          `    # Shadow DOM traversal helper — use when elements are inside a custom element's shadow root`,
          `    # Host = the custom element; selector = CSS inside shadow root.`,
          `    def shadow_query(self, host, css_selector):`,
          `        return self.driver.execute_script(`,
          `            "return arguments[0].shadowRoot.querySelector(arguments[1])", host, css_selector`,
          `        )`,
          `    # Usage: btn = self.shadow_query(self.driver.find_element(By.TAG_NAME, "my-component"), "button.submit")`,
        ].join('\n');
      }

      function shadowHelperNodejs(): string {
        return [
          `// Shadow DOM traversal helper — use when elements are inside a custom element's shadow root`,
          `async function shadowQuery(host, cssSelector) {`,
          `    return await browser.execute(`,
          `        (el, sel) => el.shadowRoot.querySelector(sel), host, cssSelector`,
          `    );`,
          `}`,
          `// Usage: const btn = await shadowQuery(await $('my-component'), 'button.submit');`,
          `// Note: shadow DOM elements cannot be found with $() — use shadowQuery() then interact via .click()/.setValue().`,
        ].join('\n');
      }

      function browserCapJava(browser: string | undefined): string {
        if (!browser) {
          return [
            `        // BROWSER-NEUTRAL: reads browser name from BROWSER env var at runtime.`,
            `        // Change BROWSER=chrome / firefox / MicrosoftEdge / safari / opera without touching this file.`,
            `        String browserName = System.getenv().getOrDefault("BROWSER", "chrome");`,
            `        MutableCapabilities caps = new MutableCapabilities();`,
            `        caps.setCapability("browserName", browserName);`,
          ].join('\n');
        }
        switch (browser) {
          case 'chrome':
            return [
              `        ChromeOptions caps = new ChromeOptions();`,
            ].join('\n');
          case 'firefox':
            return [
              `        FirefoxOptions caps = new FirefoxOptions();`,
            ].join('\n');
          case 'safari':
            return [
              `        SafariOptions caps = new SafariOptions();`,
            ].join('\n');
          default:
            return [
              `        // Browser: ${browser}`,
              `        MutableCapabilities caps = new MutableCapabilities();`,
              `        caps.setCapability("browserName", "${browser}");`,
            ].join('\n');
        }
      }

      function browserImportsJava(browser: string | undefined): string {
        if (!browser) return 'import org.openqa.selenium.MutableCapabilities;';
        switch (browser) {
          case 'chrome':  return 'import org.openqa.selenium.chrome.ChromeOptions;';
          case 'firefox': return 'import org.openqa.selenium.firefox.FirefoxOptions;';
          case 'safari':  return 'import org.openqa.selenium.safari.SafariOptions;';
          default: return 'import org.openqa.selenium.MutableCapabilities;';
        }
      }

      // ── Generate the template ───────────────────────────────────────────────

      let code: string;
      let filename: string;
      // "ExampleWebTest" must not become "ExampleWebTestTest" — add the suffix only when missing.
      const testClass = /Test$/.test(testName) ? testName : `${testName}Test`;

      if (language === 'java-junit5' || language === 'java-testng') {
        const framework = language === 'java-junit5' ? 'junit5' : 'testng';
        filename = `${testClass}.java`;
        const isJunit5 = language === 'java-junit5';
        // TestNG: one session per test method (@BeforeMethod, instance methods). A static @BeforeClass would reference the
        // instance driver and not compile.
        const beforeAnn  = isJunit5 ? '@BeforeAll' : '@BeforeMethod';
        const afterAnn   = isJunit5 ? '@AfterAll' : '@AfterMethod';
        const testAnn    = '@Test';
        const lifecycle  = isJunit5 ? '@TestInstance(TestInstance.Lifecycle.PER_CLASS)\n' : '';
        const assertion  = isJunit5 ? 'import org.junit.jupiter.api.*;' : 'import org.testng.annotations.*;';
        const byImport   = 'import org.openqa.selenium.By;';
        const browserCap = browserCapJava(targetBrowser);
        const browserImp = browserImportsJava(targetBrowser);
        const shadowHelper = includeShadowHelper ? '\n\n' + shadowHelperJava() : '';
        const placeholder = wrapWithReporting(language, '        ', webPlaceholderBody(language, '        ', targetUrl), true);

        code = [
          `package com.example.tests;`,
          ``,
          `${assertion}`,
          `${byImport}`,
          `import org.openqa.selenium.JavascriptExecutor;`,
          `import org.openqa.selenium.WebElement;`,
          `import org.openqa.selenium.remote.RemoteWebDriver;`,
          `import org.openqa.selenium.support.ui.ExpectedConditions;`,
          `import org.openqa.selenium.support.ui.WebDriverWait;`,
          `${browserImp}`,
          ``,
          `import java.net.MalformedURLException;`,
          `import java.net.URL;`,
          `import java.time.Duration;`,
          ``,
          `${lifecycle}public class ${testClass} {`,
          ``,
          `    private RemoteWebDriver driver;`,
          ``,
          `    private static final String ACCESS_KEY = ${JAVA_KEY_EXPR};`,
          `    private static final String GRID_URL   = "${gridUrl}";`,
          ``,
          `    ${beforeAnn}`,
          `    ${isJunit5 ? '' : 'public '}void setUp() throws MalformedURLException {`,
          `${browserCap}`,
          `        caps.setCapability("digitalai:accessKey", ACCESS_KEY);`,
          `        caps.setCapability("digitalai:testName", "${testName}");`,
          ...(insecure ? [`        caps.setCapability("acceptInsecureCerts", true); // site uses a self-signed/untrusted certificate`] : []),
          ``,
          `        driver = new RemoteWebDriver(new URL(GRID_URL), caps);`,
          `        driver.manage().window().maximize();`,
          `    }`,
          ``,
          `    // Explicit wait (20 s) until the element is visible, then return it. There is no implicit wait — adding one`,
          `    // would make every miss wait both timeouts. Use find(...) for every step.`,
          `    private WebElement find(By by) {`,
          `        return new WebDriverWait(driver, Duration.ofSeconds(20)).until(ExpectedConditions.visibilityOfElementLocated(by));`,
          `    }`,
          ``,
          `    ${afterAnn}`,
          `    ${isJunit5 ? '' : 'public '}void tearDown() {`,
          `        if (driver != null) driver.quit();`,
          `    }${shadowHelper}`,
          ``,
          `    ${testAnn}`,
          `    ${isJunit5 ? 'void' : 'public void'} testScenario() {`,
          `${placeholder}`,
          `    }`,
          `}`,
        ].join('\n');

        // Build script (Maven pom.xml only — no Gradle file is emitted for web tests)
        const pom = [
          `<project>`,
          `  <modelVersion>4.0.0</modelVersion>`,
          `  <groupId>com.example</groupId>`,
          `  <artifactId>selenium-tests</artifactId>`,
          `  <version>1.0</version>`,
          `  <properties>`,
          `    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>`,
          `  </properties>`,
          `  <dependencies>`,
          `    <dependency>`,
          `      <groupId>org.seleniumhq.selenium</groupId>`,
          `      <artifactId>selenium-java</artifactId>`,
          `      <version>4.51.0</version>`,
          `    </dependency>`,
          framework === 'junit5' ? [
            `    <dependency>`,
            `      <groupId>org.junit.jupiter</groupId>`,
            `      <artifactId>junit-jupiter</artifactId>`,
            `      <version>5.10.0</version>`,
            `      <scope>test</scope>`,
            `    </dependency>`,
          ].join('\n') : [
            `    <dependency>`,
            `      <groupId>org.testng</groupId>`,
            `      <artifactId>testng</artifactId>`,
            `      <version>7.9.0</version>`,
            `      <scope>test</scope>`,
            `    </dependency>`,
          ].join('\n'),
          `  </dependencies>`,
          `</project>`,
        ].join('\n');

        const structured = { framework: { language, choice: choice.commit(),...(choice.addToExisting ? { addedToExistingFramework: true, note: "The project already has this framework: add the test file to it; do not overwrite its build files (compare them for missing dependencies)." } : {}) },
          language,
          testName,
          targetBrowser: targetBrowser ?? 'browser-neutral (env var BROWSER)',
          shadowDomSupportIncluded: includeShadowHelper,
          files: [
            { filename, language: 'java', content: code },
            { filename: 'pom.xml', language: 'xml', content: pom },
            { filename: MAVEN_JVM_CONFIG.filename, language: 'text', content: readBoilerplateFile('android', 'java-junit5', MAVEN_JVM_CONFIG.diskName, MAVEN_JVM_CONFIG.sharedDir) },
            ENV_EXAMPLE_FILE,
          ],
          credentialSetup: CREDENTIAL_SETUP,
          guidance: [
            'Replace the placeholder test body with selectors from get_page_dom / find_web_elements.',
            webBrowserGuidance(targetBrowser, 'java'),
            `Grid URL: ${gridUrl}`,
            includeShadowHelper ? 'Shadow DOM helper included — use shadowQuery(hostEl, cssSelector) for Web Components.' : '',
          ].filter(Boolean),
        };

        const humanText = [
          CREDENTIAL_SETUP_TEXT,
          `Generated: ${filename}`,
          `Browser: ${targetBrowser ?? 'neutral (BROWSER env var)'}`,
          includeShadowHelper ? 'Shadow DOM helper: included' : '',
          ``,
          '```java',
          code,
          '```',
          ``,
          '```xml',
          pom,
          '```',
        ].filter((l) => l !== undefined).join('\n');

        const res = respond(args.outputFormat, structured, humanText);
        return res;
      }

      if (language === 'python') {
        filename = `test_${testName.toLowerCase()}.py`;
        // Joined with the 8-space body indent — the elements themselves carry none (indenting them too would double-indent
        // the browser-neutral variant into an IndentationError).
        const browserCap = targetBrowser
          ? `caps["browserName"] = "${targetBrowser}"`
          : [
              `# BROWSER-NEUTRAL: reads browser name from BROWSER env var at runtime.`,
              `browser_name = os.environ.get("BROWSER", "chrome")`,
              `caps["browserName"] = browser_name`,
            ].join('\n        ');
        const shadowHelper = includeShadowHelper ? '\n\n' + shadowHelperPython() : '';
        const placeholder = wrapWithReporting(language, '        ', webPlaceholderBody(language, '        ', targetUrl), true);

        code = [
          `import os`,
          `import unittest`,
          `from selenium import webdriver`,
          `from selenium.webdriver.common.by import By`,
          `from selenium.webdriver.common.options import ArgOptions`,
          `from selenium.webdriver.support.ui import WebDriverWait`,
          `from selenium.webdriver.support import expected_conditions as EC`,
          ``,
          PYTHON_KEY_GUARD,
          ``,
          ``,
          `class ${testClass}(unittest.TestCase):`,
          ``,
          `    ACCESS_KEY = ${PYTHON_KEY_EXPR}`,
          `    GRID_URL   = "${gridUrl}"`,
          ``,
          `    def setUp(self):`,
          `        caps = {}`,
          `        ${browserCap}`,
          `        caps["digitalai:accessKey"] = self.ACCESS_KEY`,
          `        caps["digitalai:testName"] = "${testName}"`,
          ...(insecure ? [`        caps["acceptInsecureCerts"] = True  # site uses a self-signed/untrusted certificate`] : []),
          ``,
          `        # Selenium 4.10+ removed desired_capabilities — capabilities go through an Options object.`,
          `        options = ArgOptions()`,
          `        for name, value in caps.items():`,
          `            options.set_capability(name, value)`,
          `        self.driver = webdriver.Remote(command_executor=self.GRID_URL, options=options)`,
          `        self.driver.maximize_window()`,
          ``,
          `    def find(self, by, locator, timeout=20):`,
          `        # Explicit wait until the element is visible. There is no implicit wait — adding one would make every`,
          `        # miss wait both timeouts. Use self.find(...) for every step.`,
          `        return WebDriverWait(self.driver, timeout).until(EC.visibility_of_element_located((by, locator)))`,
          ``,
          `    def tearDown(self):`,
          `        if self.driver:`,
          `            self.driver.quit()${shadowHelper}`,
          ``,
          `    def test_scenario(self):`,
          `${placeholder}`,
          ``,
          ``,
          `if __name__ == "__main__":`,
          `    unittest.main()`,
        ].join('\n');

        const requirements = [
          `selenium>=4.51.0,<5`,
        ].join('\n');

        const structured = { framework: { language, choice: choice.commit(),...(choice.addToExisting ? { addedToExistingFramework: true, note: "The project already has this framework: add the test file to it; do not overwrite its build files (compare them for missing dependencies)." } : {}) },
          language,
          testName,
          targetBrowser: targetBrowser ?? 'browser-neutral (env var BROWSER)',
          shadowDomSupportIncluded: includeShadowHelper,
          files: [
            { filename, language: 'python', content: code },
            { filename: 'requirements.txt', language: 'text', content: requirements },
            ENV_EXAMPLE_FILE,
          ],
          credentialSetup: CREDENTIAL_SETUP,
          guidance: [
            'Replace the placeholder test body with selectors from get_page_dom / find_web_elements.',
            webBrowserGuidance(targetBrowser, 'python'),
            `Grid URL: ${gridUrl}`,
          ],
        };

        const humanText = [
          CREDENTIAL_SETUP_TEXT,
          `Generated: ${filename}`,
          `Browser: ${targetBrowser ?? 'neutral (BROWSER env var)'}`,
          ``,
          '```python',
          code,
          '```',
          ``,
          '```text',
          requirements,
          '```',
        ].join('\n');

        return respond(args.outputFormat, structured, humanText);
      }

      if (language === 'robot') {
        // SeleniumLibrary names browsers differently from the grid: it builds EdgeOptions for "edge" (browserName
        // "MicrosoftEdge" on the wire). Opera has no SeleniumLibrary driver.
        const slBrowser = targetBrowser === 'MicrosoftEdge' ? 'edge' : targetBrowser;
        if (slBrowser === 'opera') {
          return { content: [{ type: 'text', text: 'Error: SeleniumLibrary cannot drive Opera. Choose chrome, firefox, edge or safari for Robot Framework (targetBrowser "MicrosoftEdge" is read as "edge": Open Browser takes "edge" and sends browserName "MicrosoftEdge" to the cloud).' }], isError: true };
        }
        const suiteFile = `tests/${testName.replace(/[^\w-]/g, '_')}.robot`;
        const body = webPlaceholderBody(language, '    ', targetUrl);
        const suite = [
          `*** Settings ***`,
          `Documentation     ${testName} — web test on the Digital.ai Selenium Grid, generated by the Digital.ai Testing MCP.`,
          `...               Run:  pip install -r requirements.txt  then  robot ${suiteFile}`,
          `Library           SeleniumLibrary    timeout=10`,
          `Library           DigitalAiWebReport.py`,
          `Test Setup        Open Cloud Browser`,
          `Test Teardown     Close Cloud Browser`,
          ``,
          `*** Variables ***`,
          `\${GRID_URL}       ${gridUrl}`,
          `# The access key comes from the DIGITAL_AI_ACCESS_KEY environment variable (Robot stops if it is not set).`,
          `\${ACCESS_KEY}     ${ROBOT_KEY_EXPR}`,
          slBrowser
            ? `\${BROWSER}        ${slBrowser}`
            : `# BROWSER-NEUTRAL: set BROWSER=chrome / firefox / edge / safari (SeleniumLibrary names; edge reaches the cloud as MicrosoftEdge) at run time.\n\${BROWSER}        %{BROWSER=chrome}`,
          `\${TEST_NAME}      ${testName}`,
          ``,
          `*** Test Cases ***`,
          `${testName}`,
          `    Start Steps Group    Test steps`,
          body,
          `    Stop Steps Group`,
          ``,
          `*** Keywords ***`,
          `Open Cloud Browser`,
          `    # INFO while the session opens: at DEBUG/TRACE, Robot and Selenium write the capabilities — the access key —`,
          `    # into output.xml / log.html. The previous level comes back in the teardown, also when opening fails.`,
          `    \${level}=    Set Log Level    INFO`,
          `    Open Browser    about:blank    \${BROWSER}    remote_url=\${GRID_URL}`,
          `    ...    options=set_capability("digitalai:accessKey", "\${ACCESS_KEY}");set_capability("digitalai:testName", "\${TEST_NAME}")${insecure ? ';set_capability("acceptInsecureCerts", True)' : ''}`,
          `    [Teardown]    Set Log Level    \${level}`,
          ``,
          `Close Cloud Browser`,
          `    # Report Robot's own outcome (including failed steps and assertions) as the platform report status.`,
          `    Run Keyword And Ignore Error    Report Test Outcome    \${TEST STATUS}    \${TEST MESSAGE}`,
          `    Close Browser`,
        ].join('\n');
        const library = readFileSync(join(BOILERPLATE_DIR, 'Web', 'Robot Framework', 'DigitalAiWebReport.py'), 'utf-8').replace(/\r\n/g, '\n');
        const requirements = 'robotframework==7.5\nrobotframework-seleniumlibrary==6.9.0';
        const structured = { framework: { language, choice: choice.commit(),...(choice.addToExisting ? { addedToExistingFramework: true, note: "The project already has this framework: add the test file to it; do not overwrite its build files (compare them for missing dependencies)." } : {}) },
          language,
          testName,
          targetBrowser: targetBrowser ?? 'browser-neutral (env var BROWSER)',
          shadowDomSupportIncluded: false,
          files: [
            { filename: suiteFile, language: 'robotframework', content: suite },
            { filename: 'tests/DigitalAiWebReport.py', language: 'python', content: library },
            { filename: 'requirements.txt', language: 'text', content: requirements },
            ENV_EXAMPLE_FILE,
          ],
          credentialSetup: CREDENTIAL_SETUP,
          guidance: [
            'Replace the placeholder test body with selectors from get_page_dom / find_web_elements.',
            'pip install -r requirements.txt, then robot --outputdir results tests/',
            webBrowserGuidance(slBrowser, 'robot'),
            'The Test Teardown sets the platform report to Passed / Failed / Skipped from Robot\'s own result.',
            `Grid URL: ${gridUrl}`,
          ],
        };
        const humanText = [
          CREDENTIAL_SETUP_TEXT,
          `Generated: ${suiteFile}, tests/DigitalAiWebReport.py, requirements.txt`,
          `Browser: ${targetBrowser ?? 'neutral (BROWSER env var)'}`,
          '',
          '```robotframework', suite, '```',
          '',
          '```python', library, '```',
          '',
          '```text', requirements, '```',
        ].join('\n');
        return respond(args.outputFormat, structured, humanText);
      }

      // Playwright on the Selenium agent (EXPERIMENTAL platform feature — Chrome and Edge only). With
      // @playwright/test, SELENIUM_REMOTE_URL +
      // SELENIUM_REMOTE_CAPABILITIES ('digitalai:options': { accessKey, testName }) runs the tests with no local
      // browser. connectOptions.wsEndpoint is not used: <cloud>/wd/hub is a Selenium endpoint, not a Playwright server.
      // The cloud keeps one report per worker session; per-test results are in the Playwright report.
      if (language === 'playwright') {
        if (targetBrowser && targetBrowser !== 'chrome' && targetBrowser !== 'MicrosoftEdge') {
          return { content: [{ type: 'text', text: `Error: Playwright on the Digital.ai Selenium agent drives chrome or MicrosoftEdge only (got ${targetBrowser}). For firefox/webkit run the project in the cloud's Playwright containers with execute_playwright_run.` }], isError: true };
        }
        const specFile = `tests/${testName.replace(/[^\w-]/g, '_')}.spec.js`;
        const placeholder = webPlaceholderBody(language, '  ', targetUrl);
        // Two targets from one config: the Selenium agent (default; key required) or Playwright's own browsers — inside
        // the Playwright container execute_playwright_run uses (Microsoft's image sets PLAYWRIGHT_BROWSERS_PATH; there is
        // no key there) or locally with DIGITAL_AI_PLAYWRIGHT_TARGET=local.
        const pwConfig = [
          `// playwright.config.js — two targets:`,
          `//  • Digital.ai Selenium agent (default; EXPERIMENTAL platform feature): Chrome or Edge in the cloud, driven from`,
          `//    this machine — npx playwright test, no local browser. Needs ${ACCESS_KEY_ENV}; DIGITAL_AI_CLOUD_URL and`,
          `//    BROWSER (chrome | MicrosoftEdge) override the defaults below.`,
          `//  • Playwright's own browsers (chromium, firefox, webkit): automatically inside the Playwright container that`,
          `//    execute_playwright_run uploads this project to, or locally with DIGITAL_AI_PLAYWRIGHT_TARGET=local.`,
          `const { defineConfig, devices } = require('@playwright/test');`,
          ``,
          `const IN_PLAYWRIGHT_CONTAINER = !!process.env.PLAYWRIGHT_BROWSERS_PATH; // set by Microsoft's Playwright image`,
          `const ON_SELENIUM_AGENT = !IN_PLAYWRIGHT_CONTAINER && process.env.DIGITAL_AI_PLAYWRIGHT_TARGET !== 'local';`,
          `const BROWSER = process.env.BROWSER || '${targetBrowser ?? 'chrome'}';`,
          ``,
          `if (ON_SELENIUM_AGENT) {`,
          `  ${JS_KEY_GUARD}`,
          `  const CLOUD_URL = process.env.DIGITAL_AI_CLOUD_URL || '${baseUrl}';`,
          `  const ACCESS_KEY = ${JS_KEY_EXPR};`,
          `  // Playwright launches Chromium-family browsers on a Selenium Grid when these are set (read by every worker).`,
          `  process.env.SELENIUM_REMOTE_URL = \`\${CLOUD_URL}/wd/hub\`;`,
          `  process.env.SELENIUM_REMOTE_CAPABILITIES = JSON.stringify({`,
          `    browserName: BROWSER,`,
          `    'digitalai:options': { accessKey: ACCESS_KEY, testName: '${testName}' },`,
          ...(insecure ? [`    acceptInsecureCerts: true, // site uses a self-signed/untrusted certificate`] : []),
          `  });`,
          `}`,
          ``,
          `module.exports = defineConfig({`,
          `  testDir: './tests',`,
          `  timeout: 60_000,`,
          `  reporter: [['list'], ['html', { open: 'never' }]],`,
          `  use: { trace: 'retain-on-failure'${insecure ? ', ignoreHTTPSErrors: true' : ''} },`,
          `  projects: ON_SELENIUM_AGENT`,
          `    ? [BROWSER === 'MicrosoftEdge'`,
          `        ? { name: 'edge', use: { ...devices['Desktop Edge'], channel: 'msedge' } }`,
          `        : { name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } }]`,
          `    : [`,
          `        { name: 'chromium', use: { ...devices['Desktop Chrome'] } },`,
          `        { name: 'firefox', use: { ...devices['Desktop Firefox'] } },`,
          `        { name: 'webkit', use: { ...devices['Desktop Safari'] } },`,
          `      ],`,
          `});`,
        ].join('\n');
        code = [
          `// ${specFile}`,
          `const { test, expect } = require('@playwright/test');`,
          ``,
          `test('${testName}', async ({ page }) => {`,
          placeholder,
          `});`,
        ].join('\n');
        const pkg = JSON.stringify({ scripts: { test: 'playwright test' }, devDependencies: { '@playwright/test': '1.65.0' } }, null, 2);
        const guidance = [
          'EXPERIMENTAL platform feature: Playwright drives Chrome or Edge on the Digital.ai Selenium agent.',
          'npm install, then npx playwright test — no "npx playwright install" needed (the browser runs in the cloud).',
          'The Digital.ai report is one record per browser session, not per test; the Playwright list/HTML report is the source of truth for pass/fail.',
          'Keep @playwright/test close to the cloud browser version (Playwright talks CDP); 1.65.0 was verified against Chrome 158 and Edge 157.',
          'The same project runs with execute_playwright_run too: inside the Playwright container the config switches to chromium, firefox and webkit and needs no key. Locally, DIGITAL_AI_PLAYWRIGHT_TARGET=local does the same (after npx playwright install).',
          'Replace the placeholder with selectors from get_page_dom / find_web_elements. Playwright CSS locators pierce shadow DOM on their own.',
        ];
        const structured = { framework: { language, choice: choice.commit(),...(choice.addToExisting ? { addedToExistingFramework: true, note: "The project already has this framework: add the test file to it; do not overwrite its build files (compare them for missing dependencies)." } : {}) },
          language,
          testName,
          targetBrowser: targetBrowser ?? 'chrome (BROWSER env var: chrome | MicrosoftEdge)',
          experimental: true,
          files: [
            { filename: 'playwright.config.js', language: 'javascript', content: pwConfig },
            { filename: specFile, language: 'javascript', content: code },
            { filename: 'package.json', language: 'json', content: pkg },
            ENV_EXAMPLE_FILE,
          ],
          credentialSetup: CREDENTIAL_SETUP,
          guidance,
        };
        const humanText = [
          CREDENTIAL_SETUP_TEXT,
          `Generated: playwright.config.js, ${specFile}, package.json (Playwright → Digital.ai Selenium agent, EXPERIMENTAL)`,
          ...guidance.map((g) => `• ${g}`),
          '',
          '```javascript',
          pwConfig,
          '```',
          '',
          '```javascript',
          code,
          '```',
        ].join('\n');
        return respond(args.outputFormat, structured, humanText);
      }

      // Node.js / WebdriverIO
      filename = `test.${testName.toLowerCase()}.js`;
      const shadowHelper = includeShadowHelper ? '\n\n' + shadowHelperNodejs() : '';
      const placeholder = wrapWithReporting(language, '    ', webPlaceholderBody(language, '    ', targetUrl), true);
      const browserCapNode = targetBrowser
        ? `browserName: '${targetBrowser}'`
        : [
            `// BROWSER-NEUTRAL: reads browser name from BROWSER env var at runtime.`,
            `            browserName: process.env.BROWSER || 'chrome'`,
          ].join('\n            ');

      const wdioConf = [
        `// wdio.conf.js — Digital.ai Selenium Grid configuration`,
        JS_KEY_GUARD,
        `exports.config = {`,
        `    hostname: '${baseUrl.replace(/^https?:\/\//, '')}',`,
        `    path: '/wd/hub',`,
        `    port: 443,`,
        `    protocol: 'https',`,
        `    capabilities: [{`,
        `        ${browserCapNode},`,
        `        'digitalai:accessKey': ${JS_KEY_EXPR},`,
        `        'digitalai:testName': '${testName}',`,
        `        // Keep classic WebDriver: under WebDriver BiDi (wdio 9+'s default) browser.execute('seetest:client.…') runs as`,
        `        // page JavaScript, so the report status the test sets would not reach the cloud.`,
        `        'wdio:enforceWebDriverClassic': true,`,
        ...(insecure ? [`        acceptInsecureCerts: true, // site uses a self-signed/untrusted certificate`] : []),
        `    }],`,
        `    framework: 'mocha',`,
        `    reporters: ['spec'],`,
        `    specs: ['./test.*.js'],`,
        `    mochaOpts: { timeout: 60000 },`,
        `};`,
      ].join('\n');

      code = [
        `// ${filename}`,
        targetBrowser
          ? `// Digital.ai Selenium Grid — ${targetBrowser} web test (browser set in wdio.conf.js)`
          : `// Digital.ai Selenium Grid — browser-neutral web test (BROWSER env var, read in wdio.conf.js)`,
        `// Run: npx wdio run wdio.conf.js`,
        `${shadowHelper}`,
        `describe('${testName}', () => {`,
        `    it('test scenario', async () => {`,
        `${placeholder}`,
        `    });`,
        `});`,
      ].join('\n');

      const structured = { framework: { language, choice: choice.commit(),...(choice.addToExisting ? { addedToExistingFramework: true, note: "The project already has this framework: add the test file to it; do not overwrite its build files (compare them for missing dependencies)." } : {}) },
        language,
        testName,
        targetBrowser: targetBrowser ?? 'browser-neutral (env var BROWSER)',
        shadowDomSupportIncluded: includeShadowHelper,
        files: [
          { filename: 'wdio.conf.js', language: 'javascript', content: wdioConf },
          { filename, language: 'javascript', content: code },
          { filename: 'package.json', language: 'json', content: JSON.stringify({ scripts: { test: 'npx wdio run wdio.conf.js' }, devDependencies: { '@wdio/cli': '^9.0.0', '@wdio/local-runner': '^9.0.0', '@wdio/mocha-framework': '^9.0.0', '@wdio/spec-reporter': '^9.0.0' } }, null, 2) },
          ENV_EXAMPLE_FILE,
        ],
        credentialSetup: CREDENTIAL_SETUP,
        guidance: [
          'Replace the placeholder test body with selectors from get_page_dom / find_web_elements.',
          webBrowserGuidance(targetBrowser, 'nodejs'),
          'WebdriverIO 9 needs Node.js 18.20.8+, 20.20.2+, 22.23.4+, 24.22.1+ or 26.12.1+. Keep wdio:enforceWebDriverClassic in wdio.conf.js — ' +
            'without it (wdio 9+ default) the report status the test sets does not reach the cloud report.',
          `Grid URL: ${gridUrl}`,
        ],
      };

      const humanText = [
        CREDENTIAL_SETUP_TEXT,
        `Generated: ${filename}`,
        `Browser: ${targetBrowser ?? 'neutral (BROWSER env var)'}`,
        ``,
        '```javascript',
        wdioConf,
        '```',
        ``,
        '```javascript',
        code,
        '```',
      ].join('\n');

      return respond(args.outputFormat, structured, humanText);
    }
  );
}

/** The project copy of a map, written beside the saved maps (local mode); undefined when it cannot be written. */
function writeMapExport(mapId: string, content: string): string | undefined {
  try {
    const dir = join(explorationDir(), 'for-projects');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${mapId}.json`);
    writeFileSync(file, content, 'utf8');
    return file;
  } catch {
    return undefined;
  }
}
