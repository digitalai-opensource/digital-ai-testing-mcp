/**
 * Static checks on the Java boilerplate templates and the Gradle project-type adapter.
 *
 * Each case pins a bug that shipped in generated projects and was confirmed by actually building them:
 *  - every standalone Gradle build failed: "Cannot resolve external dependency … no repositories are defined";
 *  - with repositories fixed, JUnit 5 Gradle builds reported BUILD SUCCESSFUL while running ZERO tests,
 *    because `test { useJUnitPlatform() }` was missing;
 *  - TestNG templates used @BeforeTest/@AfterTest (one driver per suite <test> block) instead of one
 *    session per test method.
 * Pure file reads — no network, no .env.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { adaptGradleForProjectType, detectFabricationIssues } from '../src/tools/boilerplate-tools.js';
import { flowOps } from '../src/utils/flow-codegen.js';

const ROOT = join(__dirname, '..', 'resources', 'boilerplate');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const all = walk(ROOT);
const rel = (p: string) => p.slice(ROOT.length + 1).replace(/\\/g, '/');
const javaDirs = (re: RegExp) => all.filter((p) => re.test(rel(p)));

const gradleFiles = javaDirs(/\/[^/]*(junit5|testng)[^/]*\/gradle(-oss)?$/i);
const junit5Gradle = gradleFiles.filter((p) => /junit5/i.test(rel(p)));
const testngJava = javaDirs(/testng[^/]*\/[^/]+\.java$/i).filter((p) => !/-po\.java$/.test(p));

describe('Java Gradle templates', () => {
  it('found all 8 Gradle templates (Grid + Appium Server × JUnit5/TestNG × Android/iOS)', () => {
    assert.equal(gradleFiles.length, 8, gradleFiles.map(rel).join(', '));
  });

  for (const f of gradleFiles) {
    it(`${rel(f)} declares an ACTIVE mavenCentral repository`, () => {
      assert.match(readFileSync(f, 'utf8'), /^repositories \{ mavenCentral\(\) \}/m);
    });
  }

  for (const f of junit5Gradle) {
    it(`${rel(f)} runs tests on the JUnit Platform`, () => {
      assert.match(readFileSync(f, 'utf8'), /test\s*\{\s*useJUnitPlatform\(\)\s*\}/);
    });
  }
});

describe('TestNG templates use one session per test method', () => {
  it('found all 4 TestNG templates', () => {
    assert.equal(testngJava.length, 4, testngJava.map(rel).join(', '));
  });
  for (const f of testngJava) {
    it(`${rel(f)} uses @BeforeMethod/@AfterMethod, never @BeforeTest/@AfterTest`, () => {
      const s = readFileSync(f, 'utf8');
      assert.match(s, /@BeforeMethod/);
      assert.match(s, /@AfterMethod/);
      assert.doesNotMatch(s, /@(Before|After)Test\b/);
    });
  }
});

describe('WebdriverIO configs (Appium Server AND Grid)', () => {
  // Found live wdio 9 refuses to start a session when a capability is neither W3C-standard nor
  // vendor-prefixed — the Android config's bare autoDismissAlerts / autoGrantPermissions failed every run.
  // wdio 7.40 (the Grid pin) rejects them the same way ("Invalid or unsupported WebDriver capabilities"),
  // so the Grid configs are held to the same rule.
  const W3C = new Set(['platformName', 'browserName', 'browserVersion', 'acceptInsecureCerts', 'pageLoadStrategy', 'proxy', 'setWindowRect', 'timeouts', 'strictFileInteractability', 'unhandledPromptBehavior']);
  const confs = all.filter((p) => /wdio(-oss)?\.conf\.js$/.test(p));

  it('found all four wdio configs', () => {
    assert.equal(confs.length, 4, confs.map(rel).join(', '));
  });

  it('every capability is W3C-standard or vendor-prefixed', () => {
    for (const p of confs) {
      const caps = readFileSync(p, 'utf-8').match(/capabilities:\s*\[\{([\s\S]*?)\}\]/)![1];
      const keys = [...caps.matchAll(/^\s*'?([\w:.-]+)'?\s*:/gm)].map((m) => m[1]);
      assert.ok(keys.length > 3, rel(p));
      for (const k of keys) assert.ok(W3C.has(k) || k.includes(':'), `${rel(p)}: unprefixed capability "${k}"`);
    }
  });
});

describe('adaptGradleForProjectType', () => {
  const sample = readFileSync(junit5Gradle[0], 'utf8');

  it('keeps the repository for standalone projects (default and explicit)', () => {
    assert.equal(adaptGradleForProjectType(sample), sample);
    assert.equal(adaptGradleForProjectType(sample, 'standalone-gradle'), sample);
  });

  it('strips the module-level repository for android-gradle-submodule, leaving the rest intact', () => {
    const out = adaptGradleForProjectType(sample, 'android-gradle-submodule');
    assert.doesNotMatch(out, /repositories/);
    assert.doesNotMatch(out, /Standalone use only/);
    assert.match(out, /useJUnitPlatform\(\)/);
    assert.match(out, /java-client/);
  });

  it('handles CRLF templates', () => {
    const out = adaptGradleForProjectType(sample.replace(/\n/g, '\r\n'), 'android-gradle-submodule');
    assert.doesNotMatch(out, /repositories/);
  });
});

describe('Python and Node template fixes', () => {
  const PY = walk(ROOT).filter((p) => p.endsWith('.py') && !p.endsWith('Report.py'));

  it('every Python tearDown is guarded — a failed setUp must not be masked by quit()', () => {
    assert.ok(PY.length >= 4, `expected the four Python templates, found ${PY.length}`);
    for (const p of PY) {
      const src = readFileSync(p, 'utf-8').replace(/\r\n/g, '\n');
      assert.match(src, /def tearDown\(self\):\n(?:.*\n)*?\s+if self\.driver is None:\n\s+return/, `${p}: tearDown lacks the None guard`);
      assert.match(src, /try:\n\s+self\.driver\.quit\(\)\n\s+finally:\n\s+self\.driver = None/, `${p}: quit() is not in try/finally`);
    }
  });

  it('wdio configs pass the mobile: shell object as ONE execute argument and wait long enough for a native app', () => {
    const confs = walk(ROOT).filter((p) => /wdio(-oss)?\.conf\.js$/.test(p));
    assert.ok(confs.length >= 4);
    for (const p of confs) {
      const src = readFileSync(p, 'utf-8');
      assert.ok(!/execute\('mobile: shell', \[/.test(src), `${p}: mobile: shell args are wrapped in an array (sent as args:[[{…}]])`);
      if (/mobile: shell/.test(src)) assert.match(src, /mobile: broadcast/, `${p}: should name the flag-free mobile: broadcast alternative`);
      if (p.includes('-oss')) assert.match(src, /waitforTimeout: 45000/, `${p}: OSS waitforTimeout should be 45 s`);
    }
  });
});

describe('Locators and waits in the templates', () => {
  // Page-object test variants (-po.*) hold no locators or waits themselves — those live in the shared screen classes,
  // checked separately below.
  const sources = walk(ROOT).filter((p) => /\.(py|java|js|robot)$/.test(p) && !/Report\.py$|wdio.*\.conf\.js$|-po\.(java|js)$|[\\/]shared[\\/]/.test(p));

  it('no iOS template locates by //*[@name=…] XPath — accessibility id is the same match without the tree walk', () => {
    const ios = sources.filter((p) => p.includes('iOS-Native'));
    assert.ok(ios.length >= 7, `found ${ios.length}`);
    for (const p of ios) {
      const src = readFileSync(p, 'utf-8');
      assert.doesNotMatch(src, /\/\/\*\[@name=/, `${p}: still uses //*[@name=] XPath`);
      assert.ok(/AppiumBy\.accessibilityId|MobileBy\.AccessibilityId|ACCESSIBILITY_ID|find\('~|accessibility_id=|_find\("/.test(src), `${p}: no accessibility-id locator`);
    }
  });

  it('every template waits explicitly and sets no implicit wait', () => {
    for (const p of sources) {
      const src = readFileSync(p, 'utf-8');
      assert.doesNotMatch(src, /implicitly_wait|implicitlyWait/, `${p}: implicit wait present`);
      assert.ok(/WebDriverWait|waitForDisplayed|Wait Until Element Is Visible/.test(src), `${p}: no explicit wait`);
      assert.doesNotMatch(src, /Thread\.sleep|time\.sleep|browser\.pause|\n\s+Sleep\s{2,}/, `${p}: fixed sleep present`);
    }
  });

  it('Android templates use By.id for the country button, not a resource-id XPath', () => {
    for (const p of sources.filter((p) => p.includes('Android-Native'))) {
      assert.doesNotMatch(readFileSync(p, 'utf-8'), /@resource-id='com\.experitest\.ExperiBank:id\/countryButton'|@resource-id="com\.experitest\.ExperiBank:id\/countryButton"/, p);
    }
  });

  it('Grid Java templates spell the strategy MobileBy (java-client 7.x); Appium Server ones AppiumBy', () => {
    for (const p of sources.filter((p) => p.includes('iOS-Native') && p.endsWith('.java'))) {
      const src = readFileSync(p, 'utf-8');
      if (p.endsWith('-oss.java')) assert.match(src, /AppiumBy\.accessibilityId/, p);
      else assert.match(src, /MobileBy\.AccessibilityId/, p);
    }
  });
});

describe('Page-object screen classes (release 4)', () => {
  const screens = walk(join(ROOT, 'shared'));
  const javaScreens = screens.filter((p) => p.endsWith('.java'));
  const nodeScreens = screens.filter((p) => p.endsWith('.js'));

  it('ships the Java and Node screen sets', () => {
    assert.deepEqual(javaScreens.map((p) => p.split(/[\\/]/).pop()).sort(), ['AppScreen.java', 'BaseScreen.java', 'DashboardScreen.java', 'LoginScreen.java', 'PaymentScreen.java']);
    assert.deepEqual(nodeScreens.map((p) => p.split(/[\\/]/).pop()).sort(), ['AppScreen.js', 'DashboardScreen.js', 'LoginScreen.js', 'PaymentScreen.js', 'PlaceholderScreen.js']);
  });

  it('base screens wait explicitly; demo screens use platform-chosen id / accessibility-id locators', () => {
    assert.match(readFileSync(javaScreens.find((p) => p.endsWith('BaseScreen.java'))!, 'utf-8'), /WebDriverWait\(driver, Duration\.ofSeconds\(20\)\)/);
    assert.match(readFileSync(nodeScreens.find((p) => p.endsWith('AppScreen.js'))!, 'utf-8'), /waitForDisplayed\(\)/);
    for (const p of [...javaScreens, ...nodeScreens]) {
      const src = readFileSync(p, 'utf-8');
      assert.doesNotMatch(src, /\/\/\*\[@name=|Thread\.sleep|browser\.pause|implicitly/, p);
      if (/(Login|Dashboard|Payment)Screen/.test(p)) assert.match(src, /platform\(/, `${p}: locators must be chosen per platform`);
    }
  });

  it('placeholder screens carry <…> tokens that validate_test_script flags; demo screens carry none', () => {
    for (const p of [...javaScreens, ...nodeScreens]) {
      const src = readFileSync(p, 'utf-8');
      if (/AppScreen\.java$|PlaceholderScreen\.js$/.test(p)) assert.match(src, /<resource-id from get_element_tree>/, p);
      else assert.doesNotMatch(src, /<[^>\n]*(resource-id|accessibility id)[^>\n]*>/, p);
    }
  });
});

describe('detectFabricationIssues — comments and URL placeholders', () => {
  const scaffold = [
    "test('x', async ({ page }) => {",
    "  await page.goto('[Enter target URL here]');",
    "  // await page.fill('<CSS selector from find_web_elements>', '<value>');",
    "  throw new Error('PLACEHOLDER TEST BODY');",
    '});',
  ].join('\n');

  it('ignores <…> tokens that only appear in comment lines', () => {
    const labels = detectFabricationIssues(scaffold).map((i) => i.label);
    assert.ok(!labels.includes('placeholder selectors'), labels.join(', '));
  });

  it('labels [Enter target URL here] as a placeholder URL, not a credential', () => {
    const issues = detectFabricationIssues(scaffold);
    assert.ok(issues.some((i) => i.label === 'placeholder URL' && i.severity === 'high'));
    assert.ok(!issues.some((i) => i.label === 'placeholder credentials'));
    assert.ok(issues.some((i) => i.label === 'scaffold guard present'));
  });

  it('no "no live inspection session" item for a file whose only locators are in comments', () => {
    const commentedOnly = ["test('x', async ({ page }) => {", "  // await page.locator('#login').click();", "  // await page.goto('https://example.com');", "  throw new Error('PLACEHOLDER TEST BODY');", '});'].join('\n');
    assert.ok(!detectFabricationIssues(commentedOnly).some((i) => i.label === 'no live inspection session'));
    const real = ["test('x', async ({ page }) => {", "  await page.locator('#login').click();", '});'].join('\n');
    assert.ok(detectFabricationIssues(real).some((i) => i.label === 'no live inspection session'), 'a file that locates elements keeps it');
  });

  it('a Node page-object screen that locates with this.platform(…) counts as locating elements', () => {
    const screen = ["class PaymentScreen extends AppScreen {", "  get amount() { return this.platform('id=amount', '~amount'); }", '}'].join('\n');
    assert.ok(detectFabricationIssues(screen).some((i) => i.label === 'no live inspection session'));
  });

  it('no "no live inspection session" item for tests written from an exploration', () => {
    const fromExploration = ['dc.setCapability("digitalai:explorationRun", "explore-abc123");', 'driver.findElement(By.xpath("//*[@text=\'Transfer\']")).click();'].join('\n');
    assert.ok(!detectFabricationIssues(fromExploration).some((i) => i.label === 'no live inspection session'));
  });

  it('ignores a bracketed URL placeholder that only appears in a commented example line', () => {
    const filled = [
      "test('x', async ({ page }) => {",
      '  //   await page.goto("[Enter target URL here]");',
      "  await page.goto('https://example.com');",
      '});',
    ].join('\n');
    assert.deepEqual(detectFabricationIssues(filled).filter((i) => i.severity === 'high'), []);
  });

  it('guard stripped, example comments left, no steps → "scaffold with no steps"', () => {
    const stripped = [
      "test('x', async ({ page }) => {",
      "  //   await page.locator('<CSS selector from find_web_elements>').click();",
      "  await page.goto('https://example.com');",
      '});',
    ].join('\n');
    const high = detectFabricationIssues(stripped).filter((i) => i.severity === 'high').map((i) => i.label);
    assert.deepEqual(high, ['scaffold with no steps']);
  });

  it('a filled-in test that kept the example comments is clean in every step style', () => {
    const comment = (c: string) => `${c}   find(By.id("<resource-id from get_element_tree>")).click();`;
    const filled: Record<string, string> = {
      java: `${comment('//')}\nfind(By.id("com.acme:id/login")).click();`,
      javaConstant: `${comment('//')}\nfind(AppiumBy.accessibilityId(LOGIN)).click();`,
      python: `${comment('#')}\nself.find(By.ID, "com.acme:id/login").click()`,
      pythonGrid: `${comment('#')}\nself._find("com.acme:id/login").click()`,
      wdio: `${comment('//')}\nawait $('~Login').click();`,
      nodeHelper: `${comment('//')}\nconst btn = await find('id=com.acme:id/login'); await btn.click();`,
      playwright: `${comment('//')}\nawait page.getByRole('button', { name: 'Login' }).click();`,
      pageObjects: `${comment('//')}\nnew LoginScreen(driver).login(user, pass);`,
      robot: `${comment('#')}\n    Wait And Click    id=com.acme:id/login`,
      robotVariable: `${comment('#')}\n\${LOGIN}    accessibility_id=Login\n    Wait And Click    \${LOGIN}`,
    };
    for (const [style, script] of Object.entries(filled)) {
      assert.deepEqual(detectFabricationIssues(script).filter((i) => i.severity === 'high'), [], style);
    }
  });

  it('still flags placeholders in code and credential brackets', () => {
    const issues = detectFabricationIssues("driver.findElement(By.id(\"<resource-id from get_element_tree>\"));\nString key = \"[Enter Your Access key here]\";");
    const labels = issues.map((i) => i.label);
    assert.ok(labels.includes('placeholder selectors'));
    assert.ok(labels.includes('placeholder credentials'));
  });
});
describe('validate_test_script: typed secrets (the report records typed text)', () => {
  const secret = (src: string) => detectFabricationIssues(src).filter((i) => i.label === 'typed secret in the report');
  it('warns for a password typed into a password field or from a secret-named variable, in every client', () => {
    for (const line of [
      '        find(By.id("com.app:id/password")).sendKeys(System.getenv("USER_PW"));',
      '        self.find(By.ID, "login").send_keys(os.environ["APP_PIN"])',
      "    await (await find('~loginField')).setValue(process.env.API_TOKEN);",
      '    Input Password    id=com.app:id/pass_field    %{SECRET}',
      '    Wait And Input    id=com.app:id/passwordTextField    hunter2',
    ]) {
      const hits = secret(line);
      assert.equal(hits.length, 1, line);
      assert.equal(hits[0].severity, 'warn');
      assert.match(hits[0].detail, /records the text a test types/);
    }
  });
  it('is quiet with a note at the step, for ordinary typing, and for the platform access key', () => {
    assert.deepEqual(secret('        find(By.id("pw")).sendKeys(System.getenv("APP_TEST_PASSWORD"));  // the report records typed text: use a test-only account'), []);
    assert.deepEqual(secret(['    # Enter the password (the report records typed text: use a test-only account)', '    Input Password    id=pw    %{APP_TEST_PASSWORD}'].join('\n')), []);
    assert.deepEqual(secret('        find(By.id("amount")).sendKeys("10");'), []);
    // Words that only contain the letters: a shipping field, a pinned item.
    assert.deepEqual(secret('        find(By.id("shipping")).sendKeys(System.getenv("SHIPPING_OPTION"));'), []);
    assert.deepEqual(secret('        find(By.id("pinnedSearch")).sendKeys("coffee");'), []);
    assert.deepEqual(secret('        caps.setCapability("digitalai:accessKey", System.getenv("DIGITAL_AI_ACCESS_KEY"));'), []);
    // A comment naming a password is not a step.
    assert.deepEqual(secret('        // type the password with sendKeys(password)'), []);
  });
});
describe('tests from a map: a field found by its position says so', () => {
  it('marks a positional login field, not a caption or id locator', () => {
    const ops = flowOps({ id: 'f', title: 't', kind: 'navigate', steps: [] } as never, {
      user: { using: 'xpath', value: "(//*[contains(@class,'EditText')])[1]" },
      password: { using: 'xpath', value: "//*[contains(@class,'EditText')][.//*[@text='Password']]" },
    } as never);
    const [user, pw] = ops.filter((o) => o.kind === 'type').map((o) => o.note);
    assert.match(user, /found by its position among the fields/);
    assert.doesNotMatch(pw, /position/);
  });
});
describe('tests from a map: a secret form field carries the report note', () => {
  it('a PIN field gets the note, an amount field does not', () => {
    const ops = flowOps({ id: 'f', title: 't', kind: 'form', steps: [], fields: [
      { label: 'PIN', locator: { using: 'id', value: 'pin' } },
      { label: 'Amount', locator: { using: 'id', value: 'amount' } },
    ] } as never);
    const notes = ops.filter((o) => o.kind === 'type').map((o) => o.note);
    assert.match(notes[0], /records typed text/);
    assert.doesNotMatch(notes[1], /report records/);
  });
});
describe('validate_test_script: intent', () => {
  const labels = (src: string) => detectFabricationIssues(src).filter((i) => /intent/.test(i.label)).map((i) => i.label).sort();
  const java = (doc: string, comment: string) => [
    'public class AppTest {',
    doc,
    '    @Test',
    '    public void payBill() {',
    `        find(By.id("pay")).click();${comment}`,
    '    }',
    '    private WebElement find(By by) {',
    '        return wait.until(ExpectedConditions.visibilityOfElementLocated(by));',
    '    }',
    '}',
  ].join('\n');
  it('Java: a test without its use case and a step without a comment are warned; a documented one is clean', () => {
    assert.deepEqual(labels(java('', '')), ['steps without intent', 'test intent missing']);
    assert.deepEqual(labels(java('    /** Use case: pay a bill. Expected outcome: the receipt. */', '  // Tap Pay -> expect: the receipt')), []);
    // The reporting wrapper's comment is not a statement of intent.
    assert.deepEqual(labels(java('    // Report the real outcome: without this a failed assertion still shows as Passed.', '  // Tap Pay')), ['test intent missing']);
  });
  it('Python: a docstring states the intent; a bare send_keys is a step without one', () => {
    const py = (doc: string) => ['class T(unittest.TestCase):', '    def test_pay(self):', doc, '        self.find(By.ID, "amount").send_keys(os.environ["AMOUNT"])', '        self.find(By.ID, "pay").click()  # Pay -> expect: receipt', '', '    def find(self, *loc):', '        return self.wait.until(EC.visibility_of_element_located(loc)).click()'].filter(Boolean).join('\n');
    assert.deepEqual(labels(py('')), ['steps without intent', 'test intent missing']);
    assert.match(detectFabricationIssues(py('')).find((i) => i.label === 'steps without intent')!.detail, /1 of 2 action/);
    assert.deepEqual(labels(py('        """Use case: pay a bill."""')), ['steps without intent']);
  });
  it('Node: a JSDoc on the function an it() names counts', () => {
    const js = (doc: string) => ["describe('app', () => {", "    it('pays', flow1);", '});', doc, 'async function flow1() {', "  await (await find('~pay')).click(); // Tap Pay -> expect: receipt", '}'].join('\n');
    assert.deepEqual(labels(js('')), ['test intent missing']);
    assert.deepEqual(labels(js('/** Use case: pay a bill. */')), []);
  });
  it('Robot: [Documentation] and step comments; the Keywords section is not a test', () => {
    const robot = (doc: string, comment: string) => ['*** Test Cases ***', 'Pay Bill', doc, comment, '    Wait And Click    id=pay', '', '*** Keywords ***', 'Wait And Click', '    [Arguments]    ${locator}', '    Click Element    ${locator}'].filter(Boolean).join('\n');
    assert.deepEqual(labels(robot('', '')), ['steps without intent', 'test intent missing']);
    assert.deepEqual(labels(robot('    [Documentation]    Use case: pay a bill.', '    # Tap Pay -> expect: the receipt')), []);
  });
  it('a quote inside a trailing comment is still a comment; "//" inside an XPath string or Robot xpath= is not', () => {
    assert.deepEqual(labels(java('    /** Use case: x. */', '  // Log in -> expect: the app\'s start screen')), []);
    const xp = ['public class A {', '    /** Use case: x. */', '    @Test', '    public void t() {', '        find(By.xpath("//*[@text=\'Go\']")).click();', '    }', '}'].join('\n');
    assert.deepEqual(labels(xp), ['steps without intent']);
    assert.deepEqual(labels(['*** Test Cases ***', 'T', '    [Documentation]    Use case: x.', "    Wait And Click    xpath=//*[@text='Go']"].join('\n')), ['steps without intent']);
  });
  it('a file without tests (a screen class) is not checked', () => {
    assert.deepEqual(labels('public class PayScreen {\n    public void pay() {\n        find(By.id("pay")).click();\n    }\n}'), []);
  });
});

describe('detectFabricationIssues: Android ids an app sets itself', () => {
  const has = (content: string) => detectFabricationIssues(content).find((i) => i.label === 'id the app sets itself');
  const serverJava = (loc: string) => `UiAutomator2Options options = new UiAutomator2Options();\noptions.setAppPackage("com.daibank.mobile");\n${loc}`;

  it('warns (never fails) on the id strategy with an id that has no ":id/", in every client form on Appium Server', () => {
    const forms = [
      serverJava('driver.findElement(AppiumBy.id("login.username")).click();'),
      serverJava('driver.findElement(By.id("login.username")).click();'),
      "options = UiAutomator2Options()\noptions.set_capability('appPackage', 'com.daibank.mobile')\nself.driver.find_element(AppiumBy.ID, 'login.username').click()",
      "capabilities: [{ platformName: 'Android', 'appium:appPackage': 'com.daibank.mobile' }]\nawait $('id=login.username').click();",
      '*** Settings ***\nLibrary    AppiumLibrary\n*** Test Cases ***\nLogin\n    Wait And Click    id=login.username',
    ];
    for (const f of forms) {
      const issue = has(f);
      assert.ok(issue, f);
      assert.equal(issue!.severity, 'warn');
      assert.match(issue!.detail, /does not match ids an app sets itself/);
      assert.match(issue!.detail, /\/\/\*\[@resource-id='login\.username'\]/);
      assert.match(issue!.detail, /new UiSelector\(\)\.resourceId\("login\.username"\)/);
    }
  });

  it('leaves alone full resource ids, classic names, iOS, the Appium Grid client form and web Selenium', () => {
    assert.equal(has(serverJava('driver.findElement(AppiumBy.id("com.daibank.mobile:id/login_button")).click();')), undefined);
    assert.equal(has(serverJava('driver.findElement(AppiumBy.id("usernameTextField")).click();')), undefined, 'a plain name is completed by the package prefix');
    assert.equal(has('XCUITestOptions options = new XCUITestOptions();\noptions.setBundleId("com.acme");\ndriver.findElement(AppiumBy.id("login.username"));'), undefined);
    assert.equal(has('DesiredCapabilities dc = new DesiredCapabilities();\ndc.setCapability("appPackage", "com.daibank.mobile");\ndriver.findElement(MobileBy.id("login.username"));'), undefined, 'the Grid accepts the bare id');
    assert.equal(has('ChromeOptions options = new ChromeOptions();\ndriver.get("https://example.com");\ndriver.findElement(By.id("login.username"));'), undefined);
  });

  it('a comment that mentions the id form is not a locator', () => {
    const node = "capabilities: [{ platformName: 'Android', 'appium:appPackage': 'com.daibank.mobile' }]\n" +
      '    // Android: resource-id ("id=…")\n' +
      "await $('id=com.daibank.mobile:id/login_button').click();";
    assert.equal(has(node), undefined);
    assert.equal(has(serverJava('# By.ID, "a.b" in a note\ndriver.findElement(AppiumBy.id("com.daibank.mobile:id/login_button"));')), undefined);
  });
});
