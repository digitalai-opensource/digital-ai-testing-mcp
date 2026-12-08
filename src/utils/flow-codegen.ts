/**
 * App exploration: test steps for the flows the USER accepted, written into the framework structure of a
 * boilerplate template. Pure: a template, the flows (with the locators the exploration verified) in; the template with one
 * test per flow out. Each test starts from a fresh session (Java/Python/Robot open one per test; Node reloads it), so a
 * flow never depends on another. No step is invented: every locator comes from the exploration, every value a test types
 * comes from an environment variable named in the answer (never written into the file).
 */
import type { Locator } from './app-exploration.js';

export type CodegenLanguage = 'java-junit5' | 'java-testng' | 'python' | 'nodejs' | 'robot';

/** A tap, with the title of the screen it led to in the exploration (the step's expected outcome). */
/** once: the way past a first-launch screen; the app shows that screen once, so the test taps it only when it is shown. */
/** options: a drop-down's options as the exploration read them (named in the failure when no option matches). */
export interface FlowStep { label: string; locator: Locator; leadsTo?: string; scrollPage?: number; once?: true; options?: string[] }
export interface CodegenFlow {
  id: string;
  title: string;
  kind: 'login' | 'navigate' | 'form' | 'destructive';
  /** Taps from the start screen (after the login, when the app has one). */
  steps: FlowStep[];
  /** Element on the final screen that must be visible. */
  check?: FlowStep;
  /** Form fields, typed from environment variables. */
  fields?: FlowStep[];
  /** Drop-downs: an option is picked only when TEST_DATA_<FIELD> is set (its text); otherwise the value shown stays. */
  choices?: FlowStep[];
  /** The submit (form) or destructive control. */
  action?: FlowStep;
  /** The screen the flow ends on or acts on. */
  screen?: string;
  /** What the test is for, in the USER'S words (the use case); else one is derived from the flow. */
  purpose?: string;
}
export interface CodegenLogin { user: Locator; password: Locator; submit?: Locator }
export interface CodegenInput {
  language: CodegenLanguage;
  flows: CodegenFlow[];
  /** The app's login, done at the start of every test when the exploration logged in. */
  login?: CodegenLogin;
  /** Wraps one test body (reporting, steps group …), as the template's own decoration does. */
  decorate?: (body: string, indent: string) => string;
  /**
   * An Appium Grid project: its templates pin older clients (java-client 7.6 has MobileBy, not AppiumBy; the Python Grid
   * template's wait helper is _wait, wrapping the raw element dicts JWP sessions return).
   */
  grid?: boolean;
  /** One platform steps group per phase of a flow (log in, go to, fill in, submit, check): the reporting wrapper is on. */
  phaseGroups?: boolean;
  /** Android: each step looks past a first-use sheet (sheetHelper). */
  platform?: 'android' | 'ios';
}

export const LOGIN_USER_ENV = 'APP_TEST_USER';
export const LOGIN_PASSWORD_ENV = 'APP_TEST_PASSWORD';
/**
 * Said at every step that types a secret: the test report's step list records typed text.
 * validate_test_script warns about a typed secret without such a note.
 */
export const REPORT_NOTE = 'the report step list records typed text: use a test-only account';
const SECRET_FIELD = /pass(?:word|wd|code|phrase)|(?<![a-z])(?:pwd|pin(?:code)?|otp|cvv)(?![a-z])|secret|token|one[\s_-]?time|api[\s_-]?key|card[\s_-]?number/i;

/**
 * A field whose caption says the app does not need it ("Memo (optional)", "Note - optional", "if any"): its step types
 * only when its variable is set, so leaving it out is a valid run.
 */
const OPTIONAL_FIELD = /\boptional\b|\(opt\.?\)|\bif any\b|\bnot required\b/i;
export const isOptionalField = (label: string) => OPTIONAL_FIELD.test(label);

/** Environment variable for a form field's test data: TEST_DATA_<FIELD>. */
export function dataEnv(label: string): string {
  const base = label.replace(/\$?[\d.,]+/g, ' ').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase().slice(0, 40);
  return `TEST_DATA_${base || 'FIELD'}`;
}

// A label or an accessibility id can hold a line break (a two-line button, an iOS name read from its label): written raw
// it would end the string literal in the middle and the generated file would not compile. Line breaks, tabs and other
// control characters are written as escapes, which Java, Python and JavaScript read back as the same characters.
const control = (s: string) => s.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
  .replace(/[\x00-\x1f\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const jstr = (s: string) => `"${control(s.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))}"`;
const pystr = jstr;
const jsstr = (s: string) => `'${control(s.replace(/\\/g, '\\\\').replace(/'/g, "\\'"))}'`;

function javaBy(l: Locator, grid = false): string {
  if (l.using === 'id') return `By.id(${jstr(l.value)})`;
  if (l.using === 'accessibility id') return grid ? `MobileBy.AccessibilityId(${jstr(l.value)})` : `AppiumBy.accessibilityId(${jstr(l.value)})`;
  return `By.xpath(${jstr(l.value)})`;
}
function pyBy(l: Locator): string {
  if (l.using === 'id') return `By.ID, ${pystr(l.value)}`;
  if (l.using === 'accessibility id') return `AppiumBy.ACCESSIBILITY_ID, ${pystr(l.value)}`;
  return `By.XPATH, ${pystr(l.value)}`;
}
function jsSel(l: Locator): string {
  if (l.using === 'id') return jsstr(`id=${l.value}`);
  if (l.using === 'accessibility id') return jsstr(`~${l.value}`);
  return jsstr(l.value);
}
function robotLoc(l: Locator): string {
  // Robot separates cells by two spaces and rows by line breaks: a line break in a locator is written as its escape.
  const v = l.value.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t').replace(/ {2,}/g, ' ');
  if (l.using === 'id') return `id=${v}`;
  if (l.using === 'accessibility id') return `accessibility_id=${v}`;
  return `xpath=${v}`;
}

type Op = ({ kind: 'tap' | 'check'; at: Locator; note: string; scroll?: number; once?: true } | { kind: 'type'; at: Locator; env: string; note: string; scroll?: number; optional?: true } | { kind: 'choose'; at: Locator; env: string; note: string; scroll?: number; field: string; options?: string[] } | { kind: 'expect'; env: string; note: string }) & { phase: string };

/**
 * Variable for the text a form flow's result must show: TEST_EXPECT_<FLOW>. The exploration never submits a form, so it
 * cannot know what success looks like, and a test that ends at the submit tap passes even when the app refuses the input
 * The USER names the text; until then the test says the check is missing.
 */
export function expectEnv(flowId: string): string {
  return `TEST_EXPECT_${flowId.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase().slice(0, 40) || 'RESULT'}`;
}

/** Any element whose text, label or name CONTAINS the expected text; %s = the text. */
const EXPECT_XPATH = '//*[contains(@text,"%s") or contains(@label,"%s") or contains(@name,"%s") or contains(@content-desc,"%s")]';

/**
 * The operations of one test, in order: login, the route, the form, the check. Every note says what the step does and what
 * should happen ("-> expect: ..."), and every operation belongs to a phase, so whoever repairs the test after the app
 * changed can rebuild a step from its intent instead of guessing from a locator. ASCII only: a Grid Maven project
 * compiles with the platform encoding.
 */
/**
 * A field found only by its place among the fields (the map had no id or caption for it): it breaks when another screen
 * is in front or a field is added, so the step says so.
 */
function byPosition(at: { using: string; value: string }): string {
  return at.using === 'xpath' && /^\(\/\/\*\[.*(?:EditText|TextField).*\]\)\[\d+\]$/.test(at.value)
    ? ' [found by its position among the fields: the map has no id or caption for it; map the app again if this step fails]'
    : '';
}

export function flowOps(f: CodegenFlow, login?: CodegenLogin): Op[] {
  const ops: Op[] = [];
  const screen = f.screen ? `the ${f.screen} screen` : 'the next screen';
  // No "bring the app to the front" step: it showed no gain, and on some phones activating an app that was already in
  // front moved it to the background.
  if (login) {
    const phase = 'Log in';
    ops.push({ phase, kind: 'type', at: login.user, env: LOGIN_USER_ENV, note: `Enter the test user name (${LOGIN_USER_ENV})${byPosition(login.user)}` });
    ops.push({ phase, kind: 'type', at: login.password, env: LOGIN_PASSWORD_ENV, note: `Enter the test password (${LOGIN_PASSWORD_ENV}; ${REPORT_NOTE})${byPosition(login.password)}` });
    if (login.submit) ops.push({ phase, kind: 'tap', at: login.submit, note: "Log in -> expect: the app's start screen" });
  }
  const goTo = f.screen ? `Go to ${f.screen}` : 'Go to the screen';
  f.steps.forEach((st, i) => {
    const to = st.leadsTo ? `the ${st.leadsTo} screen` : i === f.steps.length - 1 ? screen : 'the next screen';
    ops.push(st.once
      ? { phase: goTo, kind: 'tap', at: st.locator, once: true, note: `Tap "${st.label}" if it is shown (a first-launch screen the app shows once) -> expect: ${to}` }
      : { phase: goTo, kind: 'tap', at: st.locator, note: `Tap "${st.label}" -> expect: ${to}`, ...(st.scrollPage ? { scroll: st.scrollPage + 2 } : {}) });
  });
  const fill = f.screen ? `Fill in ${f.screen}` : 'Fill in the form';
  // A control the exploration found below the fold is scrolled to first (the pages it was down, plus two for a smaller phone).
  const scrollOf = (st: FlowStep) => (st.scrollPage ? { scroll: st.scrollPage + 2 } : {});
  for (const fld of f.fields ?? []) {
    const optional = isOptionalField(fld.label);
    ops.push({ phase: fill, kind: 'type', at: fld.locator, env: dataEnv(fld.label), ...scrollOf(fld), ...(optional ? { optional: true as const } : {}), note: `Enter "${fld.label}" (${dataEnv(fld.label)}${optional ? ', optional: typed only when it is set' : ''}${SECRET_FIELD.test(`${fld.label} ${dataEnv(fld.label)}`) ? `; ${REPORT_NOTE}` : ''})${byPosition(fld.locator)} -> expect: the field holds it` });
  }
  for (const c of f.choices ?? []) ops.push({ phase: fill, kind: 'choose', at: c.locator, env: dataEnv(c.label), field: c.label, ...(c.options?.length ? { options: c.options } : {}), ...scrollOf(c), note: `${c.label} (drop-down)` });
  if (f.action) {
    const phase = f.kind === 'destructive' ? f.action.label : `Submit (${f.action.label})`;
    const after = f.kind === 'form' ? 'the app accepts the form' : 'the action is carried out';
    ops.push({ phase, kind: 'tap', at: f.action.locator, note: `Tap "${f.action.label}" -> expect: ${after}`, ...scrollOf(f.action) });
  }
  const check = 'Check the result';
  if (f.check) ops.push({ phase: check, kind: 'check', at: f.check.locator, note: `Check: "${f.check.label}" is shown, which proves ${f.kind === 'login' ? 'the login worked' : `${screen} opened`}` });
  // A form with no submit control on the map is filled and left: there is no result to check.
  if (f.kind === 'form' && f.action) ops.push({ phase: check, kind: 'expect', env: expectEnv(f.id), note: `the result of ${f.action.label}` });
  return ops;
}

/** What the test is for, where it starts and the outcome that means it passed: the documentation block of each test. */
export function flowIntent(f: CodegenFlow, login?: CodegenLogin): string[] {
  const screen = f.screen ? `the ${f.screen} screen` : 'its screen';
  const derived = f.kind === 'login' ? "Log in with the test login and reach the app's start screen."
    : f.kind === 'navigate' ? `Open ${screen} from the app's start screen.`
    : f.kind === 'form' ? (f.action ? `Fill in and submit the form on ${screen}.` : `Fill in the form on ${screen} (the map shows no submit control, so the test does not submit it).`)
    : `${f.action?.label ?? 'The action'} on ${screen} (destructive).`;
  const outcome = f.kind === 'login' ? (f.check ? `the start screen is shown ("${f.check.label}" is visible).` : 'the start screen is shown.')
    : f.kind === 'navigate' ? (f.check ? `${screen} is shown ("${f.check.label}" is visible).` : `${screen} is shown.`)
    : f.kind === 'form' ? (f.action ? `the app shows the text named in ${expectEnv(f.id)} after "${f.action.label}".` : 'every field holds its test data (nothing is submitted).')
    : `"${f.action?.label ?? 'the action'}" is carried out (the test does not check its result yet).`;
  return [
    `Use case: ${f.purpose ? f.purpose.replace(/\s+/g, ' ').trim().slice(0, 300) : derived}`,
    `Starts: the app's start screen in a fresh session${login && f.kind !== 'login' ? ', logged in with the test login' : ''}.`,
    `Expected outcome: ${outcome}`,
    `Exploration flow: ${f.id}. If a step breaks after an app change, keep this use case and outcome and rebuild the step from its comment, not from the old locator.`,
  ];
}

const ascii = (t: string) => t.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/[^\x20-\x7e]/g, '?');

/** The documentation block in each language's own place for it, escaped for that language. */
function intentBlock(lang: CodegenLanguage, lines: string[], ind: string): string {
  if (lang === 'python') {
    const safe = lines.map((l) => ascii(l).replace(/\\/g, '\\\\').replace(/"""/g, '"'));
    return `${ind}"""${safe[0]}\n\n${safe.slice(1).map((l) => `${ind}${l}`).join('\n')}\n${ind}"""\n`;
  }
  if (lang === 'robot') {
    const safe = lines.map((l) => ascii(l).replace(/\\/g, '\\\\').replace(/([$@&%])\{/g, '\\$1{').replace(/ {2,}/g, ' '));
    return `${ind}[Documentation]    ${safe[0]}\n${safe.slice(1).map((l) => `${ind}...    ${l}`).join('\n')}\n`;
  }
  const safe = lines.map((l) => ascii(l).replace(/\*\//g, '* /'));
  return `${ind}/**\n${safe.map((l) => `${ind} * ${l}`).join('\n')}\n${ind} */\n`;
}

/**
 * WebdriverIO: a new session for the next flow. After the first session wdio sends its requests to the address the
 * session answered with (direct connect), where reloadSession cannot create a new session.
 * Point wdio back at the hub from wdio.conf.js first.
 */
/**
 * The access key decides the project a session starts in. A test written from a map of an Appium Grid project, run with the
 * key of an Appium Server project (or the reverse), still ran and passed there, and its runs were missing from the
 * project the map belongs to. The session's own answer shows the kind of project: an Appium Grid session answers with
 * the platform's fields (reportFormat, test.type, device.os), an Appium Server session without them. Each test checks it
 * first and stops with a message that names the access key.
 */
export const GRID_MARKERS = ['reportFormat', 'test.type', 'device.os'];
function modeMessage(grid: boolean): string {
  const want = grid ? 'an Appium Grid' : 'an Appium Server';
  const got = grid ? 'an Appium Server' : 'an Appium Grid';
  return `This test was written for ${want} project, but the session started in ${got} project: DIGITAL_AI_ACCESS_KEY holds the key of another project. Set the access key of the project the app map was made in.`;
}
function modeHelper(lang: CodegenLanguage, ind: string, grid: boolean): string {
  const msg = modeMessage(grid);
  const kind = grid ? 'an Appium Grid' : 'an Appium Server';
  const lines = (() => {
    switch (lang) {
      case 'java-junit5':
      case 'java-testng':
        return [
          `// The access key decides the project: stop at once when the session is not in ${kind} project.`,
          'private void checkProjectMode() {',
          '    org.openqa.selenium.Capabilities caps = driver.getCapabilities();',
          `    boolean grid = ${GRID_MARKERS.map((k) => `caps.getCapability(${jstr(k)}) != null`).join(' || ')};`,
          `    if (grid != ${grid}) throw new IllegalStateException(${jstr(msg)});`,
          '}',
        ];
      case 'python':
        return [
          'def check_project_mode(self):',
          `    """The access key decides the project: stop at once when the session is not in ${kind} project."""`,
          '    caps = self.driver.capabilities or {}',
          `    grid = any(key in caps for key in (${GRID_MARKERS.map((k) => pystr(k)).join(', ')}))`,
          `    if grid != ${grid ? 'True' : 'False'}:`,
          `        raise AssertionError(${pystr(msg)})`,
        ];
      case 'nodejs':
        return [
          `// The access key decides the project: stop at once when the session is not in ${kind} project.`,
          'async function checkProjectMode() {',
          '  const caps = browser.capabilities || {};',
          `  const grid = [${GRID_MARKERS.map((k) => jsstr(k)).join(', ')}].some((key) => key in caps);`,
          `  if (grid !== ${grid}) throw new Error(${jsstr(msg)});`,
          '}',
        ];
      default:
        return [];
    }
  })();
  return lines.map((l) => (l ? ind + l : l)).join('\n');
}
/** The first line of every test: the project check (Robot has none: its client cannot start an Appium Grid session). */
function modeCall(lang: CodegenLanguage, ind: string): string {
  if (lang === 'java-junit5' || lang === 'java-testng') return `${ind}checkProjectMode(); // the session is in the kind of project this test was written for\n`;
  if (lang === 'python') return `${ind}self.check_project_mode()  # the session is in the kind of project this test was written for\n`;
  if (lang === 'nodejs') return `${ind}await checkProjectMode(); // the session is in the kind of project this test was written for\n`;
  return '';
}

const FRESH_SESSION = [
  '// A fresh session for each flow after the first, created through the hub URL in wdio.conf.js.',

  'async function freshSession() {',
  "  const { config } = require('../../wdio.conf.js');",
  '  Object.assign(browser.options, { protocol: config.protocol, hostname: config.hostname, port: config.port, path: config.path });',
  '  await browser.reloadSession();',
  '}',
].join('\n');

/**
 * Scrolls a list down until an element is on screen: a step the exploration found below the fold. One swipe per try,
 * from 80% to 30% of the window's height in its middle (a swipe, never a tap), at most `pages` swipes. Written for each
 * client the templates pin: Appium Server Java = W3C pointer actions (selenium 4); the Grid's java-client 7.6 =
 * TouchAction; Python = driver.swipe (both clients); wdio 9 = driver.swipe with coordinates (without them it looks for a
 * ScrollView and fails on a list); wdio 7 (Grid) = touchAction; Robot = AppiumLibrary's Swipe.
 */
function scrollHelper(lang: CodegenLanguage, ind: string, grid: boolean): string {
  const lines = (() => {
    switch (lang) {
      case 'java-junit5':
      case 'java-testng':
        return grid ? [
          '// Scrolls down until the element is on screen (a step the exploration found below the fold), at most `pages` swipes.',
          'private void scrollTo(By by, int pages) {',
          '    for (int i = 0; i < pages && driver.findElements(by).isEmpty(); i++) {',
          '        org.openqa.selenium.Dimension size = driver.manage().window().getSize();',
          '        int x = size.width / 2;',
          '        new io.appium.java_client.TouchAction<>(driver).press(io.appium.java_client.touch.offset.PointOption.point(x, size.height * 4 / 5))',
          '            .waitAction(io.appium.java_client.touch.WaitOptions.waitOptions(java.time.Duration.ofMillis(500)))',
          '            .moveTo(io.appium.java_client.touch.offset.PointOption.point(x, size.height * 3 / 10)).release().perform();',
          '    }',
          '}',
        ] : [
          '// Scrolls down until the element is on screen (a step the exploration found below the fold), at most `pages` swipes.',
          'private void scrollTo(By by, int pages) {',
          '    for (int i = 0; i < pages && driver.findElements(by).isEmpty(); i++) {',
          '        org.openqa.selenium.Dimension size = driver.manage().window().getSize();',
          '        int x = size.width / 2;',
          '        org.openqa.selenium.interactions.PointerInput finger = new org.openqa.selenium.interactions.PointerInput(org.openqa.selenium.interactions.PointerInput.Kind.TOUCH, "finger");',
          '        org.openqa.selenium.interactions.Sequence swipe = new org.openqa.selenium.interactions.Sequence(finger, 0)',
          '            .addAction(finger.createPointerMove(java.time.Duration.ZERO, org.openqa.selenium.interactions.PointerInput.Origin.viewport(), x, size.height * 4 / 5))',
          '            .addAction(finger.createPointerDown(org.openqa.selenium.interactions.PointerInput.MouseButton.LEFT.asArg()))',
          '            .addAction(finger.createPointerMove(java.time.Duration.ofMillis(500), org.openqa.selenium.interactions.PointerInput.Origin.viewport(), x, size.height * 3 / 10))',
          '            .addAction(finger.createPointerUp(org.openqa.selenium.interactions.PointerInput.MouseButton.LEFT.asArg()));',
          '        driver.perform(java.util.List.of(swipe));',
          '    }',
          '}',
        ];
      case 'python':
        return [
          'def scroll_to(self, by, value, pages):',
          '    """Scrolls down until the element is on screen (a step the exploration found below the fold)."""',
          '    for _ in range(pages):',
          '        if self.driver.find_elements(by, value):',
          '            return',
          '        size = self.driver.get_window_size()',
          '        x = size["width"] // 2',
          '        self.driver.swipe(x, size["height"] * 4 // 5, x, size["height"] * 3 // 10, 500)',
        ];
      case 'nodejs':
        return [
          '// Scrolls down until the element is on screen (a step the exploration found below the fold), at most `pages` swipes.',
          'async function scrollTo(selector, pages) {',
          '  for (let i = 0; i < pages && !(await $(selector).isExisting()); i++) {',
          '    const { width, height } = await driver.getWindowSize();',
          '    const x = Math.round(width / 2);',
          grid
            ? "    await driver.touchAction([{ action: 'press', x, y: Math.round(height * 0.8) }, { action: 'wait', ms: 500 }, { action: 'moveTo', x, y: Math.round(height * 0.3) }, 'release']);"
            : '    await driver.swipe({ from: { x, y: Math.round(height * 0.8) }, to: { x, y: Math.round(height * 0.3) } });',
          '  }',
          '}',
        ];
      case 'robot':
        return [
          'Scroll Until Visible',
          '    [Arguments]    ${locator}    ${pages}',
          '    # Scrolls down until the element is on screen (a step the exploration found below the fold).',
          '    FOR    ${i}    IN RANGE    ${pages}',
          '        ${found}=    Run Keyword And Return Status    Page Should Contain Element    ${locator}',
          '        IF    ${found}    RETURN',
          '        ${size}=    Get Window Size',
          "        ${x}=    Evaluate    int(${size}['width'] / 2)",
          "        ${from}=    Evaluate    int(${size}['height'] * 0.8)",
          "        ${to}=    Evaluate    int(${size}['height'] * 0.3)",
          '        Swipe    ${x}    ${from}    ${x}    ${to}    500',
          '    END',
        ];
    }
  })();
  return lines.map((l) => (l ? `${ind}${l}` : l)).join('\n') + '\n';
}

/**
 * A first-launch screen (a welcome, a tour, a notice) is shown once: on a phone that already passed it (an installed app
 * kept with noReset) the step is not there. The test taps it when it appears within 5 s and goes on when it does not,
 * printing that it was skipped. Same waits as each template's find(): Selenium 4 Duration on Appium Server, Selenium 3
 * seconds on the Grid's Java client, presence on JWP sessions.
 */
function onceHelper(lang: CodegenLanguage, ind: string, grid: boolean): string {
  const lines = (() => {
    switch (lang) {
      case 'java-junit5':
      case 'java-testng':
        return [
          '// A first-launch screen (a welcome, a tour): the app shows it once, so it is tapped only when it is shown (5 s).',
          'private void tapIfShown(By by) {',
          '    try {',
          grid
            ? '        new WebDriverWait(driver, 5).until(ExpectedConditions.presenceOfElementLocated(by)).click();'
            : '        new WebDriverWait(driver, Duration.ofSeconds(5)).until(ExpectedConditions.elementToBeClickable(by)).click();',
          '    } catch (org.openqa.selenium.TimeoutException e) {',
          '        System.out.println("Not shown, skipped (the app is past it): " + by);',
          '    }',
          '}',
        ];
      case 'python':
        return [
          'def tap_if_shown(self, by, value, timeout=5):',
          '    """A first-launch screen (a welcome, a tour): the app shows it once, so it is tapped only when it is shown."""',
          '    try:',
          `        element = ${grid ? 'self._wait' : 'self.find'}(by, value, timeout)`,
          '    except TimeoutException:',
          '        print(f"Not shown, skipped (the app is past it): {value}")',
          '        return',
          '    element.click()',
        ];
      case 'nodejs':
        return [
          '// A first-launch screen (a welcome, a tour): the app shows it once, so it is tapped only when it is shown (5 s).',
          'async function tapIfShown(selector) {',
          '  const el = await $(selector);',
          `  const shown = await el.${grid ? 'waitForExist' : 'waitForDisplayed'}({ timeout: 5000 }).then(() => true, () => false);`,
          '  if (shown) await el.click();',
          '  else console.log(`Not shown, skipped (the app is past it): ${selector}`);',
          '}',
        ];
      case 'robot':
        return [
          'Tap If Shown',
          '    [Arguments]    ${locator}',
          '    # A first-launch screen (a welcome, a tour): the app shows it once, so it is tapped only when it is shown.',
          '    ${shown}=    Run Keyword And Return Status    Wait Until Element Is Visible    ${locator}    5s',
          '    IF    ${shown}    Click Element    ${locator}',
          '    IF    not ${shown}    Log    Not shown, skipped (the app is past it): ${locator}    console=True',
        ];
    }
  })();
  return lines.map((l) => (l ? `${ind}${l}` : l)).join('\n') + '\n';
}

/** Android's modal bottom sheet (the Material library's ids, with the app's own package prefix). */
const SHEET_XPATH = "//*[contains(@resource-id,':id/design_bottom_sheet') or contains(@resource-id,':id/touch_outside')]";

/**
 * A sheet an app shows over a screen on first use ("A faster way to search") hides the whole screen behind it: nothing
 * under it can be found until it is closed, and the exploration may never have seen it. On Android, when a step's element
 * is not found and such a sheet is in front, Back closes it (Back never accepts anything) and the element is looked for
 * again; the test prints that it did. An element that is really missing still fails the step.
 */
function sheetHelper(lang: CodegenLanguage, ind: string, grid: boolean): string {
  const lines = (() => {
    switch (lang) {
      case 'java-junit5':
      case 'java-testng':
        return [
          '// A sheet shown over the screen on first use hides it: when a step\'s element is not found and such a sheet is in',
          '// front, Back closes it (it accepts nothing) and the element is looked for again. A missing element still fails.',
          `private static final String SHEET = ${jstr(SHEET_XPATH)};`,
          'private WebElement findPastSheet(By by) {',
          '    try {',
          '        return find(by);',
          '    } catch (org.openqa.selenium.TimeoutException e) {',
          '        if (driver.findElements(By.xpath(SHEET)).isEmpty()) throw e;',
          '        System.out.println("A sheet covered the screen; closed it with Back: " + by);',
          '        driver.navigate().back();',
          '        return find(by);',
          '    }',
          '}',
        ];
      case 'python':
        return [
          `SHEET = ${pystr(SHEET_XPATH)}`,
          '',
          'def find_past_sheet(self, by, value, timeout=20):',
          '    """A sheet shown over the screen on first use hides it: when the element is not found and such a sheet is in',
          '    front, Back closes it (it accepts nothing) and the element is looked for again. A missing element still fails."""',
          '    try:',
          `        return ${grid ? 'self._wait' : 'self.find'}(by, value, timeout)`,
          '    except TimeoutException:',
          '        if not self.driver.find_elements(By.XPATH, self.SHEET):',
          '            raise',
          '        print(f"A sheet covered the screen; closed it with Back: {value}")',
          '        self.driver.back()',
          `        return ${grid ? 'self._wait' : 'self.find'}(by, value, timeout)`,
        ];
      case 'nodejs':
        return [
          '// A sheet shown over the screen on first use hides it: when a step\'s element is not found and such a sheet is in',
          '// front, Back closes it (it accepts nothing) and the element is looked for again. A missing element still fails.',
          `const SHEET = ${jsstr(SHEET_XPATH)};`,
          'async function findPastSheet(selector) {',
          '  try {',
          '    return await find(selector);',
          '  } catch (e) {',
          '    if (!(await $(SHEET).isExisting())) throw e;',
          '    console.log(`A sheet covered the screen; closed it with Back: ${selector}`);',
          '    await driver.back();',
          '    return find(selector);',
          '  }',
          '}',
        ];
      case 'robot':
        return [
          'Find Past Sheet',
          '    [Arguments]    ${locator}',
          '    # A sheet shown over the screen on first use hides it: when the element is not found and such a sheet is in',
          '    # front, Back closes it (it accepts nothing) and the element is looked for again. A missing element still fails.',
          '    ${shown}=    Run Keyword And Return Status    Wait Until Element Is Visible    ${locator}    20s',
          '    IF    ${shown}    RETURN',
          `    \${sheet}=    Run Keyword And Return Status    Page Should Contain Element    xpath=${SHEET_XPATH}`,
          '    IF    not ${sheet}    Fail    Element ${locator} is not visible after 20s',
          '    Log    A sheet covered the screen; closed it with Back: ${locator}    console=True',
          '    Go Back',
          '    Wait Until Element Is Visible    ${locator}    20s',
        ];
    }
  })();
  return lines.map((l) => (l ? `${ind}${l}` : l)).join('\n') + '\n';
}

/**
 * The option of an open drop-down whose text (Android) or label (iOS) STARTS WITH the value; %s = the value. Options can
 * carry live values (an account option such as "Checking ($1,000.00)"), so TEST_DATA_FROM_ACCOUNT=Checking
 * must match, and an exact match would break after the first transfer. The field itself (an EditText showing the current
 * value) is excluded so the tap lands on the list.
 */
const OPTION_XPATH = '//*[not(contains(@class,"EditText"))][starts-with(@text,"%s") or starts-with(@label,"%s")]';

/** At most this many options are named in a drop-down's failure message and in .env.example. */
const MAX_OPTIONS_NAMED = 10;

/** The options a drop-down step names, clipped (ASCII "..." after the first MAX_OPTIONS_NAMED). */
export function optionList(options: string[] | undefined, sep = ', '): string {
  if (!options?.length) return '';
  const named = options.slice(0, MAX_OPTIONS_NAMED).map((o) => o.replace(/\s+/g, ' ').trim());
  return named.join(sep) + (options.length > MAX_OPTIONS_NAMED ? `${sep}...` : '');
}

/** Non-ASCII written as \uXXXX in a Java/Python/JavaScript string literal (a Grid Maven project compiles with the platform encoding). */
const asciiOnly = (lit: string) => lit.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * A drop-down's failure when no option starts with the test value: the field, the value and the options the exploration
 * saw, so the run says what to change instead of a bare wait timeout. Returned as the text before and after the value.
 */
function optionMiss(op: { field: string; env: string; options?: string[] }): [string, string] {
  const saw = optionList(op.options);
  return [`${op.field}: no option starts with "`, `"${saw ? `; the exploration saw: ${saw}` : ''}. Set ${op.env} to the start of one of them.`];
}

const clip = (s: string) => s.replace(/\s+/g, ' ').replace(/\*\//g, '').slice(0, 140);

/**
 * A platform steps group: the report then shows each phase by its intent ("Go to Bill Pay"), so a failed run names the
 * phase that broke, not only a locator. The Grid parses arguments out of the script string: its 0-arg stop is inline.
 */
function groupLines(lang: CodegenLanguage, indent: string, phase: string | null, grid: boolean): string[] {
  const stop = phase === null;
  switch (lang) {
    case 'java-junit5':
    case 'java-testng':
      return [stop ? `${indent}driver.executeScript("seetest:client.stopStepsGroup${grid ? '()' : ''}");` : `${indent}driver.executeScript("seetest:client.startStepsGroup", ${jstr(clip(phase))});`];
    case 'python':
      return [stop ? `${indent}self.driver.execute_script("seetest:client.stopStepsGroup${grid ? '()' : ''}")` : `${indent}self.driver.execute_script("seetest:client.startStepsGroup", ${pystr(clip(phase))})`];
    case 'nodejs':
      return [stop ? `${indent}await browser.execute('seetest:client.stopStepsGroup${grid ? '()' : ''}');` : `${indent}await browser.execute('seetest:client.startStepsGroup', ${jsstr(clip(phase))});`];
    case 'robot':
      return [stop ? `${indent}Stop Steps Group` : `${indent}Start Steps Group    ${clip(phase).replace(/ {2,}/g, ' ')}`];
  }
}

function body(lang: CodegenLanguage, ops: Op[], indent: string, f: CodegenFlow, grid = false, groups = false, sheet = false): string {
  const c = lang === 'python' || lang === 'robot' ? '#' : '//';
  const jBy = (l: Locator) => javaBy(l, grid);
  const pyFind = grid ? 'self._wait' : 'self.find';
  // Android: a step's element is looked for past a first-use sheet (sheetHelper).
  const jFind = sheet ? 'findPastSheet' : 'find';
  const pyStep = sheet ? 'self.find_past_sheet' : pyFind;
  const jsFind = sheet ? 'findPastSheet' : 'find';
  const out: string[] = [`${indent}${c} Flow "${clip(f.title)}" from the app exploration: every locator was verified on the app.`];
  if (f.kind === 'form' && !f.action) out.push(`${indent}${c} The map shows no control that submits this form: the test fills it and stops (it never guesses a submit).`);
  if (f.kind === 'form' && f.action) out.push(`${indent}${c} The exploration never submitted this form: the result is checked only when ${expectEnv(f.id)} names a text the app shows on success.`);
  if (f.kind === 'destructive') out.push(`${indent}${c} Destructive action, accepted by the user: run it only with a test account.`);
  // The flow id as a report column (explorationFlow), so each run is matched to its flow afterwards.
  if (lang === 'java-junit5' || lang === 'java-testng') out.push(`${indent}driver.executeScript("seetest:client.addTestProperty", "explorationFlow", ${jstr(f.id)});`);
  else if (lang === 'python') out.push(`${indent}self.driver.execute_script("seetest:client.addTestProperty", "explorationFlow", ${pystr(f.id)})`);
  else if (lang === 'nodejs') out.push(`${indent}await browser.execute('seetest:client.addTestProperty', 'explorationFlow', ${jsstr(f.id)});`);
  else out.push(`${indent}Add Test Property    explorationFlow    ${f.id}`);
  let phase: string | null = null;
  for (const op of ops) {
    if (op.phase !== phase) {
      if (groups && phase !== null) out.push(...groupLines(lang, indent, null, grid));
      phase = op.phase;
      out.push(groups ? groupLines(lang, indent, phase, grid)[0] : `${indent}${c} ${clip(phase)}`);
    }
    const note = clip(op.note);
    // Robot cannot put a comment after a keyword's arguments without it reading as one: the step's comment goes above it.
    const commented = lang === 'robot' && op.kind !== 'choose' && op.kind !== 'expect' && !(op.kind === 'type' && op.env === LOGIN_PASSWORD_ENV);
    if (commented) out.push(`${indent}# ${note}`);
    if (op.kind === 'expect') { out.push(...expectLines(lang, op.env, note, indent, pyFind)); continue; }
    // A control the exploration found below the fold: scroll the list until it is on screen first.
    if ((op.kind === 'tap' || op.kind === 'type' || op.kind === 'choose') && op.scroll) {
      const why = 'below the fold: scroll until it is on screen';
      if (lang === 'java-junit5' || lang === 'java-testng') out.push(`${indent}scrollTo(${jBy(op.at)}, ${op.scroll}); // ${why}`);
      else if (lang === 'python') out.push(`${indent}self.scroll_to(${pyBy(op.at)}, ${op.scroll})  # ${why}`);
      else if (lang === 'nodejs') out.push(`${indent}await scrollTo(${jsSel(op.at)}, ${op.scroll}); // ${why}`);
      // Robot: above the step's own comment, which stays right above its keyword.
      else out.splice(commented ? out.length - 1 : out.length, 0, `${indent}Scroll Until Visible    ${robotLoc(op.at)}    ${op.scroll}`);
    }
    switch (lang) {
      case 'java-junit5':
      case 'java-testng':
        if (op.kind === 'tap' && op.once) out.push(`${indent}tapIfShown(${jBy(op.at)}); // ${note}`);
        else if (op.kind === 'tap') out.push(`${indent}${jFind}(${jBy(op.at)}).click(); // ${note}`);
        else if (op.kind === 'type' && op.optional) out.push(`${indent}if (System.getenv(${jstr(op.env)}) != null) ${jFind}(${jBy(op.at)}).sendKeys(System.getenv(${jstr(op.env)})); // ${note}`);
        else if (op.kind === 'type') out.push(`${indent}${jFind}(${jBy(op.at)}).sendKeys(java.util.Objects.requireNonNull(System.getenv(${jstr(op.env)}), ${jstr(`Set ${op.env} (test data; never written into the test)`)})); // ${note}`);
        else if (op.kind === 'choose') out.push(
          `${indent}if (System.getenv(${jstr(op.env)}) != null) { // ${note}: pick the option named in ${op.env}, else keep the value shown`,
          `${indent}    find(${jBy(op.at)}).click(); // Open the drop-down -> expect: its options`,
          `${indent}    try {`,
          `${indent}        find(By.xpath(${jstr(OPTION_XPATH)}.replace("%s", System.getenv(${jstr(op.env)})))).click(); // Pick that option -> expect: the field shows it`,
          `${indent}    } catch (org.openqa.selenium.TimeoutException e) {`,
          `${indent}        throw new AssertionError(${asciiOnly(jstr(optionMiss(op)[0]))} + System.getenv(${jstr(op.env)}) + ${asciiOnly(jstr(optionMiss(op)[1]))}, e);`,
          `${indent}    }`,
          `${indent}}`);
        else out.push(`${indent}${jFind}(${jBy(op.at)}); // ${note} (waits until visible)`);
        break;
      case 'python':
        if (op.kind === 'tap' && op.once) out.push(`${indent}self.tap_if_shown(${pyBy(op.at)})  # ${note}`);
        else if (op.kind === 'tap') out.push(`${indent}${pyStep}(${pyBy(op.at)}).click()  # ${note}`);
        else if (op.kind === 'type' && op.optional) out.push(`${indent}# ${note}`, `${indent}if os.environ.get(${pystr(op.env)}):`, `${indent}    ${pyStep}(${pyBy(op.at)}).send_keys(os.environ[${pystr(op.env)}])`);
        else if (op.kind === 'type') out.push(`${indent}${pyStep}(${pyBy(op.at)}).send_keys(os.environ[${pystr(op.env)}])  # ${note}`);
        else if (op.kind === 'choose') out.push(
          `${indent}if os.environ.get(${pystr(op.env)}):  # ${note}: pick the option named in ${op.env}, else keep the value shown`,
          `${indent}    ${pyFind}(${pyBy(op.at)}).click()  # Open the drop-down -> expect: its options`,
          `${indent}    try:`,
          `${indent}        ${pyFind}(By.XPATH, ${pystr(OPTION_XPATH)}.replace("%s", os.environ[${pystr(op.env)}])).click()  # Pick that option -> expect: the field shows it`,
          `${indent}    except TimeoutException:`,
          `${indent}        raise AssertionError(${asciiOnly(pystr(optionMiss(op)[0]))} + os.environ[${pystr(op.env)}] + ${asciiOnly(pystr(optionMiss(op)[1]))}) from None`);
        else out.push(`${indent}${pyStep}(${pyBy(op.at)})  # ${note} (waits until visible)`);
        break;
      case 'nodejs':
        if (op.kind === 'tap' && op.once) out.push(`${indent}await tapIfShown(${jsSel(op.at)}); // ${note}`);
        else if (op.kind === 'tap') out.push(`${indent}await (await ${jsFind}(${jsSel(op.at)})).click(); // ${note}`);
        else if (op.kind === 'type' && op.optional) out.push(`${indent}if (process.env[${jsstr(op.env)}]) await (await ${jsFind}(${jsSel(op.at)})).setValue(process.env[${jsstr(op.env)}]); // ${note}`);
        else if (op.kind === 'type') out.push(`${indent}await (await ${jsFind}(${jsSel(op.at)})).setValue(testData(${jsstr(op.env)})); // ${note}`);
        else if (op.kind === 'choose') out.push(
          `${indent}if (process.env[${jsstr(op.env)}]) { // ${note}: pick the option named in ${op.env}, else keep the value shown`,
          `${indent}  await (await find(${jsSel(op.at)})).click(); // Open the drop-down -> expect: its options`,
          `${indent}  let option;`,
          `${indent}  try {`,
          `${indent}    option = await find(${jsstr(OPTION_XPATH)}.replaceAll('%s', process.env[${jsstr(op.env)}]));`,
          `${indent}  } catch (e) {`,
          `${indent}    throw new Error(${asciiOnly(jsstr(optionMiss(op)[0]))} + process.env[${jsstr(op.env)}] + ${asciiOnly(jsstr(optionMiss(op)[1]))}, { cause: e });`,
          `${indent}  }`,
          `${indent}  await option.click(); // Pick that option -> expect: the field shows it`,
          `${indent}}`);
        else out.push(`${indent}await ${jsFind}(${jsSel(op.at)}); // ${note} (waits until displayed)`);
        break;
      case 'robot':
        // Android: wait for the element past a first-use sheet first; the step's own keyword then finds it at once.
        // An optional field: its steps run only when its variable is set (Robot reads %{X} without a default as required).
        if (op.kind === 'type' && op.optional) {
          out.push(`${indent}IF    os.environ.get('${op.env}')`, ...(sheet ? [`${indent}    Find Past Sheet    ${robotLoc(op.at)}`] : []), `${indent}    Wait And Input    ${robotLoc(op.at)}    %{${op.env}}`, `${indent}END`);
          break;
        }
        if (sheet && !(op.kind === 'tap' && op.once) && (op.kind === 'tap' || op.kind === 'type' || op.kind === 'check')) out.push(`${indent}Find Past Sheet    ${robotLoc(op.at)}`);
        if (op.kind === 'tap' && op.once) out.push(`${indent}Tap If Shown    ${robotLoc(op.at)}`);
        else if (op.kind === 'tap') out.push(`${indent}Wait And Click    ${robotLoc(op.at)}`);
        // Input Text writes the text into log.html; the password goes through Input Password, which does not.
        else if (op.kind === 'type' && op.env === LOGIN_PASSWORD_ENV) out.push(`${indent}Wait Until Element Is Visible    ${robotLoc(op.at)}    20s`, `${indent}# ${note}`, `${indent}Input Password    ${robotLoc(op.at)}    %{${op.env}}`);
        else if (op.kind === 'type') out.push(`${indent}Wait And Input    ${robotLoc(op.at)}    %{${op.env}}`);
        else if (op.kind === 'choose') out.push(
          `${indent}# ${note}: pick the option named in ${op.env}, else keep the value shown`,
          `${indent}IF    os.environ.get('${op.env}')`,
          `${indent}    # Open the drop-down -> expect: its options`,
          `${indent}    Wait And Click    ${robotLoc(op.at)}`,
          `${indent}    \${picked}=    Run Keyword And Return Status    Wait Until Element Is Visible    xpath=${OPTION_XPATH.split('%s').join(`%{${op.env}}`)}    20s`,
          `${indent}    IF    not \${picked}    Fail    ${robotText(optionMiss(op)[0])}%{${op.env}}${robotText(optionMiss(op)[1])}`,
          `${indent}    # Pick that option -> expect: the field shows it`,
          `${indent}    Click Element    xpath=${OPTION_XPATH.split('%s').join(`%{${op.env}}`)}`,
          `${indent}END`);
        else out.push(`${indent}Wait Until Element Is Visible    ${robotLoc(op.at)}    20s`);
        break;
    }
  }
  if (groups && phase !== null) out.push(...groupLines(lang, indent, null, grid));
  return out.join('\n');
}

/** Literal text in a Robot argument: no variable syntax, no comment sign, no run of spaces (a cell separator). */
function robotText(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/[\\#$@%&]/g, (c) => `\\${c}`);
}

/** The outcome check of a form flow: the text named in its TEST_EXPECT_ variable, else a warning that it is missing. */
function expectLines(lang: CodegenLanguage, env: string, note: string, indent: string, pyFind: string): string[] {
  const missing = `No result check: set ${env} to a text the app shows after a successful submit.`;
  switch (lang) {
    case 'java-junit5':
    case 'java-testng':
      return [
        `${indent}if (System.getenv(${jstr(env)}) != null) { // ${note}: the text the user named appears`,
        `${indent}    find(By.xpath(${jstr(EXPECT_XPATH)}.replace("%s", System.getenv(${jstr(env)}))));`,
        `${indent}} else {`,
        `${indent}    System.out.println(${jstr(missing)});`,
        `${indent}}`,
      ];
    case 'python':
      return [
        `${indent}if os.environ.get(${pystr(env)}):  # ${note}: the text the user named appears`,
        `${indent}    ${pyFind}(By.XPATH, ${pystr(EXPECT_XPATH)}.replace("%s", os.environ[${pystr(env)}]))`,
        `${indent}else:`,
        `${indent}    print(${pystr(missing)})`,
      ];
    case 'nodejs':
      return [
        `${indent}if (process.env[${jsstr(env)}]) { // ${note}: the text the user named appears`,
        `${indent}  await find(${jsstr(EXPECT_XPATH)}.replaceAll('%s', process.env[${jsstr(env)}]));`,
        `${indent}} else {`,
        `${indent}  console.warn(${jsstr(missing)});`,
        `${indent}}`,
      ];
    case 'robot':
      return [
        `${indent}# ${note}: the text the user named appears`,
        `${indent}IF    os.environ.get('${env}')`,
        `${indent}    Wait Until Element Is Visible    xpath=${EXPECT_XPATH.split('%s').join(`%{${env}}`)}    20s`,
        `${indent}ELSE`,
        `${indent}    Log    ${missing}    WARN`,
        `${indent}END`,
      ];
  }
}

function methodName(lang: CodegenLanguage, title: string, used: Set<string>): string {
  const words = title.replace(/\(.*?\)/g, ' ').split(/[^A-Za-z0-9]+/).filter(Boolean).slice(0, 8);
  let name: string;
  if (lang === 'python') name = 'test_' + (words.length ? words.map((w) => w.toLowerCase()).join('_') : 'flow');
  else if (lang === 'robot' || lang === 'nodejs') name = words.join(' ') || 'Flow';
  else {
    const camel = words.map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1) : w.charAt(0).toUpperCase() + w.slice(1))).join('') || 'flow';
    name = /^[0-9]/.test(camel) ? `flow${camel}` : camel;
  }
  let n = name;
  for (let i = 2; used.has(n); i++) n = lang === 'robot' || lang === 'nodejs' ? `${name} ${i}` : `${name}${i}`;
  used.add(n);
  return n;
}

/** Variables a generated test reads: the login and each form field. */
export function envVarsFor(flows: CodegenFlow[], login?: CodegenLogin): string[] {
  const names = new Set<string>();
  if (login) { names.add(LOGIN_USER_ENV); names.add(LOGIN_PASSWORD_ENV); }
  for (const f of flows) for (const fld of f.fields ?? []) if (!isOptionalField(fld.label)) names.add(dataEnv(fld.label));
  return [...names];
}

/**
 * Optional variables: a drop-down keeps the value it shows unless its variable names an option; a field whose caption
 * says optional is typed only when its variable is set.
 */
export function optionalEnvVarsFor(flows: CodegenFlow[]): string[] {
  return [...new Set(flows.flatMap((f) => [
    ...(f.fields ?? []).filter((fld) => isOptionalField(fld.label)).map((fld) => dataEnv(fld.label)),
    ...(f.choices ?? []).map((c) => dataEnv(c.label)),
  ]))];
}

/** The options the exploration read for each drop-down variable, for the comments of .env.example. */
export function optionHintsFor(flows: CodegenFlow[]): Record<string, string> {
  const hints: Record<string, string> = {};
  for (const f of flows) for (const c of f.choices ?? []) if (c.options?.length && !hints[dataEnv(c.label)]) hints[dataEnv(c.label)] = `options seen: ${optionList(c.options, ' | ')}`;
  return hints;
}

/** Result checks of form flows: TEST_EXPECT_<FLOW> = a text the app shows after a successful submit (optional). */
export function expectEnvVarsFor(flows: CodegenFlow[]): string[] {
  return flows.filter((f) => f.kind === 'form' && f.action).map((f) => expectEnv(f.id));
}

/**
 * Replaces the template's single placeholder test with one test per flow. Returns null when the template does not have
 * the expected shape (the caller then refuses rather than writing half a file).
 */
export function renderFlowTests(template: string, input: CodegenInput): string | null {
  const { language, flows, login } = input;
  if (!flows.length) return null;
  const decorate = input.decorate ?? ((b: string) => b);
  const groups = !!input.phaseGroups;
  // A step the exploration found below the fold needs the scroll helper (added once, only then).
  const scroll = flows.some((f) => [...f.steps, ...(f.fields ?? []), ...(f.choices ?? []), ...(f.action ? [f.action] : [])].some((st) => st.scrollPage));
  // A first-launch step needs the tap-if-shown helper (added once, only then).
  const once = flows.some((f) => f.steps.some((st) => st.once));
  const sheet = input.platform === 'android';
  // Helpers added once, before the tests: scroll, tap-if-shown, find-past-sheet.
  const helpers = (ind: string) => (language === 'robot' ? '' : modeHelper(language, ind, !!input.grid) + '\n') + (scroll ? scrollHelper(language, ind, !!input.grid) + '\n' : '') + (once ? onceHelper(language, ind, !!input.grid) + '\n' : '') + (sheet ? sheetHelper(language, ind, !!input.grid) + '\n' : '');
  const used = new Set<string>();
  let out = template;
  if (language === 'java-junit5' || language === 'java-testng') {
    const re = /([^\S\n]*)@Test\n[^\S\n]*public void \[TEST_METHOD\]\(\)[^{\n]*\{\n[\s\S]*?\[END_DEMO_STEPS\]\n[^\S\n]*\}\n/;
    const m = re.exec(out);
    if (!m) return null;
    const ind = m[1];
    const methods = flows.map((f) => `${intentBlock(language, flowIntent(f, login), ind)}${ind}@Test\n${ind}public void ${methodName(language, f.title, used)}() {\n${modeCall(language, ind + '    ')}${decorate(body(language, flowOps(f, login), ind + '    ', f, input.grid, groups, sheet), ind + '    ')}\n${ind}}\n`).join('\n');
    out = out.replace(re, () => helpers(ind) + methods);
    if (/AppiumBy\./.test(methods) && !/import io\.appium\.java_client\.AppiumBy;/.test(out)) out = `import io.appium.java_client.AppiumBy;\n${out}`;
    if (/MobileBy\./.test(methods) && !/import io\.appium\.java_client\.MobileBy;/.test(out)) out = `import io.appium.java_client.MobileBy;\n${out}`;
    // The demo steps replaced above used some imports (ScreenOrientation for driver.rotate): an import no line uses any
    // more is dropped, so the IDE shows no "never used" problem in a generated file.
    out = out.replace(/^import (?!static)[\w.]+\.([A-Z]\w*);\n/gm, (line, name: string) =>
      new RegExp(`\\b${name}\\b`).test(out.replace(line, '')) ? line : '');
    return out;
  }
  if (language === 'python') {
    const re = /([^\S\n]*)def \[TEST_METHOD\]\(self\):\n[\s\S]*?\[END_DEMO_STEPS\]\n/;
    const m = re.exec(out);
    if (!m) return null;
    const ind = m[1];
    const methods = flows.map((f) => `${ind}def ${methodName(language, f.title, used)}(self):\n${intentBlock(language, flowIntent(f, login), ind + '    ')}${modeCall(language, ind + '    ')}${decorate(body(language, flowOps(f, login), ind + '    ', f, input.grid, groups, sheet), ind + '    ')}\n`).join('\n');
    out = out.replace(re, () => helpers(ind) + methods);
    const choose = flows.some((f) => f.choices?.length);
    if ((once || sheet || choose) && !/^from selenium\.common\.exceptions import .*\bTimeoutException\b/m.test(out)) out = out.replace(/^(from selenium\.webdriver\.support\.ui import WebDriverWait\n)/m, '$1from selenium.common.exceptions import TimeoutException\n');
    if (/AppiumBy\./.test(methods) && !/from appium\.webdriver\.common\.appiumby import AppiumBy/.test(out)) out = out.replace(/^(from appium import webdriver\n)/m, '$1from appium.webdriver.common.appiumby import AppiumBy\n');
    if (/os\.environ/.test(methods) && !/^import os$/m.test(out)) out = `import os\n${out}`;
    return out;
  }
  if (language === 'nodejs') {
    const itRe = /it\('\[(?:TEST_METHOD|testNameHere)\]', myTest\)/;
    const fnRe = /([^\S\n]*)async function myTest\(\) \{\n[\s\S]*?\[END_DEMO_STEPS\]\n[^\S\n]*\}/;
    const m = fnRe.exec(out);
    if (!itRe.test(out) || !m) return null;
    const ind = m[1];
    const names = flows.map((f) => methodName(language, f.title, used));
    const its = names.map((n, i) => `it(${jsstr(n)}, flow${i + 1})`).join('\n    ');
    const helper = `${ind}// Test data from the environment, never written into the test.\n${ind}function testData(name) {\n${ind}  const v = process.env[name];\n${ind}  if (!v) throw new Error(\`Set \${name} (test data; never written into the test)\`);\n${ind}  return v;\n${ind}}\n`
      + (flows.length > 1 ? FRESH_SESSION.split('\n').map((l) => `${ind}${l}`).join('\n') + '\n' : '')
      + modeHelper(language, ind, !!input.grid) + '\n'
      + (scroll ? scrollHelper(language, ind, !!input.grid) : '')
      + (once ? onceHelper(language, ind, !!input.grid) : '')
      + (sheet ? sheetHelper(language, ind, !!input.grid) : '');
    const fns = flows.map((f, i) => {
      // One session per spec file in wdio: every flow after the first starts a fresh session (fresh install, start screen).
      const reload = i ? `${ind}  await freshSession(); // a fresh session: this flow starts from the app's start screen\n` : '';
      return `${intentBlock(language, flowIntent(f, login), ind)}${ind}async function flow${i + 1}() {\n${reload}${modeCall(language, ind + '  ')}${decorate(body(language, flowOps(f, login), ind + '  ', f, input.grid, groups, sheet), ind + '  ')}\n${ind}}`;
    }).join('\n');
    out = out.replace(itRe, () => its).replace(fnRe, () => `${helper}${fns}`);
    return out;
  }
  if (language === 'robot') {
    const re = /\[TEST_METHOD\]\n[\s\S]*?\[END_DEMO_STEPS\]\n(?:[^\S\n]*Stop Steps Group\n)?/;
    if (!re.test(out)) return null;
    // Robot reports through its own keywords: one steps group per phase, always.
    const cases = flows.map((f) => `${methodName(language, f.title, used)}\n${intentBlock(language, flowIntent(f, login), '    ')}${decorate(body(language, flowOps(f, login), '    ', f, input.grid, true, sheet), '    ')}\n`).join('\n');
    if (scroll) out = out.replace(/^\*\*\* Keywords \*\*\*\n/m, (h) => `${h}${scrollHelper(language, '', false)}\n`);
    if (once) out = out.replace(/^\*\*\* Keywords \*\*\*\n/m, (h) => `${h}${onceHelper(language, '', false)}\n`);
    if (sheet) out = out.replace(/^\*\*\* Keywords \*\*\*\n/m, (h) => `${h}${sheetHelper(language, '', false)}\n`);
    return out.replace(re, () => cases);
  }
  return null;
}
