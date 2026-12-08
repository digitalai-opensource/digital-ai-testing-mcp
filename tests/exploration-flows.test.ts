import { describe, it, assert, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proposeFlows, stableCheckText } from '../src/utils/exploration-flows.js';
import { startStubApi, connectTools, accountInfo, type StubApi, type ToolClient } from './helpers/offline.js';
import { registerExplorationTools } from '../src/tools/exploration-tools.js';

const loc = (v: string) => ({ using: 'xpath', value: `//*[@text='${v}']` });
const manifest = {
  app: { platform: 'android', appId: 'com.acme.bank', version: '3.1' }, device: { name: 'Pixel', os: 'Android', version: '14' },
  startedAt: '', stoppedBecause: 'finished', taps: 9, notes: [],
  screens: [
    { signature: 'a', title: 'Sign in', foreground: null, path: [], elements: 9, assertable: [], navigation: [], notVisited: [], login: 'done' },
    { signature: 'b', title: 'Home', foreground: null, path: [], elements: 30, assertable: [{ label: 'Balance', locator: loc('Balance') }], navigation: [], notVisited: [{ label: 'Log Out', kind: 'destructive', reason: '' }] },
    { signature: 'c', title: 'Transfer', foreground: null, path: [{ label: 'Transfer', locator: loc('Transfer') }], elements: 20, assertable: [{ label: 'Amount', locator: loc('Amount') }],
      navigation: [], notVisited: [{ label: 'Amount', kind: 'input', reason: '' }, { label: 'To account', kind: 'input', reason: '' }, { label: 'Send money', kind: 'action', reason: '' }] },
  ],
};

describe('proposeFlows', () => {
  it('proposes log in, opening each screen, filling each form and each destructive action (marked)', () => {
    const flows = proposeFlows(manifest as never);
    assert.deepEqual(flows.map((f) => [f.id, f.kind]), [['login', 'login'], ['confirm-log-out', 'destructive'], ['open-transfer', 'navigate'], ['submit-transfer', 'form']]);
    const form = flows.find((f) => f.kind === 'form')!;
    assert.deepEqual(form.needsData, ['Amount', 'To account']);
    assert.equal(form.action, 'Send money');
    assert.match(flows.find((f) => f.kind === 'destructive')!.caution!, /Destructive/);
    assert.equal(flows.find((f) => f.id === 'open-transfer')!.check?.label, 'Amount');
  });

  it('never checks a text that changes with the user or the run (a greeting with a name, an amount, a date)', () => {
    const home = { ...manifest.screens[1], title: 'Welcome, Admin', assertable: [
      { label: 'Welcome, Admin', locator: loc('Welcome, Admin') }, { label: 'Checking $1,000.00', locator: loc('Checking $1,000.00') },
      { label: 'Last login 28/11 10:42', locator: loc('Last login 28/11 10:42') }, { label: 'Your Accounts', locator: loc('Your Accounts') }] };
    const m = { ...manifest, screens: [manifest.screens[0], home, manifest.screens[2]] };
    assert.equal(proposeFlows(m as never).find((f) => f.kind === 'login')!.check?.label, 'Your Accounts');
    assert.ok(stableCheckText('Welcome') && stableCheckText('Transfer Funds') && !stableCheckText('Hello, Sam') && !stableCheckText('Good morning Ana'));
  });
});

describe('app_map_flows', () => {
  let stub: StubApi; let t: ToolClient;
  const dir = mkdtempSync(join(tmpdir(), 'dai-flows-'));
  const saved = process.env.MCP_EXPLORATION_DIR;
  beforeAll(async () => {
    process.env.MCP_EXPLORATION_DIR = dir;
    writeFileSync(join(dir, 'explore-bank1.json'), JSON.stringify(manifest));
    stub = await startStubApi((req) => (req.path === '/api/v1/users/my-account-info' ? accountInfo('User', 'Grid Project') : /\/reporter\/api\/tests\/list$/.test(req.path) ? { count: 0, data: [] } : undefined));
    t = await connectTools(registerExplorationTools);
  });
  afterAll(async () => { await t.close(); await stub.close(); if (saved === undefined) delete process.env.MCP_EXPLORATION_DIR; else process.env.MCP_EXPLORATION_DIR = saved; rmSync(dir, { recursive: true, force: true }); });

  it('lists proposals, refuses unknown ids, and saves only the accepted ones with the exploration', async () => {
    let r = await t.call('app_map_flows', { jobId: 'explore-bank1', outputFormat: 'human' });
    assert.match(r.text, /4 proposed flow\(s\)/);
    assert.match(r.text, /submit-transfer: Fill and submit Transfer .* needs test data: Amount, To account/);
    r = await t.call('app_map_flows', { jobId: 'explore-bank1', accept: ['nope'] });
    assert.equal(r.res.isError, true);
    r = await t.call('app_map_flows', { jobId: 'explore-bank1', accept: ['login', 'open-transfer'], outputFormat: 'human' });
    assert.match(r.text, /Accepted 2 flow\(s\)/);
    const stored = JSON.parse(readFileSync(join(dir, 'explore-bank1.json'), 'utf8'));
    assert.deepEqual(stored.acceptedFlows.map((a: { id: string }) => a.id), ['login', 'open-transfer']);
    r = await t.call('app_map_flows', { jobId: 'explore-bank1', outputFormat: 'human' });
    // Only the active project is looked in: "not run yet" would be a claim about every project.
    assert.match(r.text, /open-transfer: .*\[accepted; no run in project Grid Project\]/);
    assert.notMatch(r.text, /not run yet/);
    assert.match(r.text, /does NOT mean they never ran/);
  });

  it('the default list is short: no steps or locators, a shared caution once; detail "full" has them', async () => {
    const r = await t.call('app_map_flows', { jobId: 'explore-bank1' });
    const j = JSON.parse(r.text) as { flows: Array<Record<string, unknown>>; cautions: Record<string, string>; fullFlows: string };
    assert.deepEqual(j.flows.map((f) => f.id), ['login', 'confirm-log-out', 'open-transfer', 'submit-transfer']);
    assert.deepEqual(j.flows.find((f) => f.id === 'submit-transfer'), { id: 'submit-transfer', title: 'Fill and submit Transfer', kind: 'form', needsData: ['Amount', 'To account'] });
    // Accepted by the test above.
    assert.deepEqual(j.flows.find((f) => f.id === 'open-transfer'), { id: 'open-transfer', title: 'Open Transfer', kind: 'navigate', accepted: true });
    assert.notMatch(r.text, /"steps"|"locator"|"check"/);
    assert.match(j.cautions.destructive, /Destructive/);
    assert.match(j.cautions.form, /Submitting may change data/);
    assert.match(j.fullFlows, /detail: "full"/);
    const full = JSON.parse((await t.call('app_map_flows', { jobId: 'explore-bank1', detail: 'full' })).text) as { flows: Array<{ id: string; steps: Array<{ locator: unknown }>; caution?: string }>; fullFlows?: string };
    assert.deepEqual(full.flows.find((f) => f.id === 'open-transfer')!.steps[0].locator, loc('Transfer'));
    assert.match(full.flows.find((f) => f.id === 'submit-transfer')!.caution!, /Submitting may change data/);
    assert.equal(full.fullFlows, undefined);
  });

  it('records a repair the user approved on an accepted flow, and lists it with the flow', async () => {
    // The flow open-transfer was accepted by the test above; its route taps "Transfer".
    let r = await t.call('app_map_flows', { jobId: 'explore-bank1', repair: { flowId: 'open-transfer', changes: [{ from: loc('Transfer'), to: { using: 'id', value: 'com.acme.bank:id/transfer_tab' }, label: 'Transfer' }], report: '#42', verdict: 'app-changed', appReleaseVersion: '3.2', appBuildVersion: '9' }, outputFormat: 'human' });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(r.text, /Repair recorded on flow open-transfer of explore-bank1 \(\d+ place\(s\) in the map\)/);
    assert.match(r.text, /get_test_boilerplate mapId explore-bank1 flows \["open-transfer"\]/);
    const stored = JSON.parse(readFileSync(join(dir, 'explore-bank1.json'), 'utf8'));
    assert.equal(stored.screens.find((x: { title: string }) => x.title === 'Transfer').path[0].locator.value, 'com.acme.bank:id/transfer_tab');
    assert.equal(stored.app.appReleaseVersion, '3.2');
    r = await t.call('app_map_flows', { jobId: 'explore-bank1', outputFormat: 'human' });
    assert.match(r.text, /open-transfer: .*\[repaired 1 time\(s\); last: "Transfer" xpath=/);
    r = await t.call('app_map_flows', { jobId: 'explore-bank1', repair: { flowId: 'submit-transfer', changes: [{ from: loc('Transfer'), to: { using: 'id', value: 'x' } }] } });
    assert.equal(r.res.isError, true, 'a flow nobody accepted is not repaired');
    assert.match(r.text, /not accepted.*Nothing was changed/);
  });

  it('a moved screen: shows the old and new route first, and replaces the route only on the approved call', async () => {
    // The new build's map: Transfer now sits under Menu > Payments.
    const next = JSON.parse(JSON.stringify(manifest));
    const transfer = next.screens.find((x: { title: string }) => x.title === 'Transfer');
    transfer.path = ['Menu', 'Payments', 'Transfer'].map((l) => ({ label: l, locator: loc(l) }));
    writeFileSync(join(dir, 'explore-bank2.json'), JSON.stringify(next));
    let r = await t.call('app_map_flows', { jobId: 'explore-bank1', repair: { flowId: 'open-transfer', movedTo: { newMap: 'explore-bank2' } }, outputFormat: 'human' });
    assert.notEqual(r.res.isError, true, r.text);
    assert.match(r.text, /"Transfer" moved in the new build \(found by its title in map explore-bank2/);
    assert.match(r.text, /New route: Menu > Payments > Transfer/);
    assert.match(r.text, /Nothing was changed/);
    const before = JSON.parse(readFileSync(join(dir, 'explore-bank1.json'), 'utf8'));
    assert.notEqual(before.screens.find((x: { title: string }) => x.title === 'Transfer').path.length, 3, 'the preview changes nothing');
    r = await t.call('app_map_flows', { jobId: 'explore-bank1', repair: { flowId: 'open-transfer', movedTo: { newMap: 'explore-bank2', approved: true }, report: '#43', verdict: 'app-changed' }, outputFormat: 'human' });
    assert.match(r.text, /Repair recorded on flow open-transfer .*route to "Transfer": .* → Menu > Payments > Transfer/);
    const stored = JSON.parse(readFileSync(join(dir, 'explore-bank1.json'), 'utf8'));
    assert.deepEqual(stored.screens.find((x: { title: string }) => x.title === 'Transfer').path.map((s: { label: string }) => s.label), ['Menu', 'Payments', 'Transfer']);
    r = await t.call('app_map_flows', { jobId: 'explore-bank1', repair: { flowId: 'open-transfer', changes: [{ from: loc('Menu'), to: { using: 'id', value: 'x' } }], movedTo: { newMap: 'explore-bank2' } } });
    assert.match(r.text, /not both/);
  });
});

describe('the control a form flow submits with', () => {
  it('is the submit button, not a switch, a row that holds one or a store link shown above it', () => {
    const form = {
      ...manifest,
      screens: [{ signature: 'p', title: 'Pay a bill', foreground: null, path: [{ label: 'Bill Pay', locator: loc('Bill Pay') }], elements: 12, assertable: [], navigation: [],
        notVisited: [
          { label: 'Amount', kind: 'input', reason: 'a text field: typing is never done without the user' },
          { label: 'Save this payee', kind: 'action', reason: 'a switch or check box changes a setting' },
          { label: 'Remind me', kind: 'action', reason: '"Remind me" holds a switch: tapping the row turns a setting on or off' },
          { label: 'App Store', kind: 'action', reason: '"App Store" opens the app store, outside the app: not mapped' },
          { label: 'Pay', kind: 'action', reason: '"Pay" may change data (write paths not allowed for this session)' },
        ] }],
    };
    assert.equal(proposeFlows(form as never).find((f) => f.kind === 'form')!.action, 'Pay');
  });

  it('is a submit word after the form, never a link to a screen where something is managed ("Add or edit payees")', () => {
    const screen = (notVisited: unknown[], navigation: unknown[] = []) => ({ ...manifest, screens: [{ signature: 'p', title: 'Pay Bills', foreground: null, path: [{ label: 'Pay card', locator: loc('Pay card') }], elements: 12, assertable: [], navigation, notVisited }] });
    const payBills = [
      { label: 'DAI Visa ••3563', kind: 'choice', reason: '', field: 'Payee' },
      { label: 'Add or edit payees', kind: 'action', reason: '"Add or edit payees" may change data (write paths not allowed for this session)' },
      { label: 'Checking ••0954', kind: 'choice', reason: '', field: 'Pay from' },
      { label: 'Amount', kind: 'input', reason: '' },
      { label: 'billpay.date', kind: 'unknown', reason: '' },
      { label: 'Review', kind: 'unknown', reason: '"Review": a button whose effect is not known' },
    ];
    const form = proposeFlows(screen(payBills) as never).find((f) => f.kind === 'form')!;
    assert.equal(form.action, 'Review');
    assert.equal(form.title, 'Fill and submit Pay Bills');
    // A submit word the map shows leading to another screen that is not the form's next step is a link, not the submit.
    const linked = proposeFlows(screen(payBills.slice(0, 5), [{ label: 'Continue', locator: loc('Continue'), leadsTo: 'Payees' }]) as never).find((f) => f.kind === 'form')!;
    assert.equal(linked.action, undefined);
    const reviewed = proposeFlows(screen(payBills.slice(0, 5), [{ label: 'Continue', locator: loc('Continue'), leadsTo: 'Review payment' }]) as never).find((f) => f.kind === 'form')!;
    assert.equal(reviewed.action, 'Continue');
  });

  it('with no submit control on the map, the flow says so and its test fills the form and stops (no guessed submit)', async () => {
    const { codegenInput } = await import('../src/utils/exploration-flows.js');
    const m = { ...manifest, screens: [manifest.screens[1], { signature: 'n', title: 'Notes', foreground: null, path: [{ label: 'Notes', locator: loc('Notes') }], elements: 8, assertable: [], navigation: [],
      notVisited: [{ label: 'Note', kind: 'input', reason: '', locator: loc('Note') }, { label: 'Manage tags', kind: 'action', reason: '' }] }] };
    const form = proposeFlows(m as never).find((f) => f.kind === 'form')!;
    assert.equal(form.action, undefined);
    assert.equal(form.title, 'Fill in Notes');
    assert.match(form.caution!, /no control that submits this form/);
    const { flows, skipped } = codegenInput(m as never, [form.id]);
    assert.deepEqual(skipped, []);
    assert.equal(flows[0].action, undefined);
    const { flowOps, flowIntent } = await import('../src/utils/flow-codegen.js');
    assert.ok(!flowOps(flows[0]).some((o) => o.kind === 'expect' || /Submit/.test(o.phase)));
    assert.match(flowIntent(flows[0]).join('\n'), /does not submit it/);
  });
});

describe('controls below the fold, and screens with no known route', async () => {
  const { codegenInput } = await import('../src/utils/exploration-flows.js');

  it('a form flow carries the page each control was found on, so the test scrolls to it first', () => {
    const transfer = { ...manifest.screens[2], notVisited: [
      { label: 'Amount', kind: 'input', reason: '', locator: loc('Amount') },
      { label: 'Memo', kind: 'input', reason: '', locator: loc('Memo'), scrollPage: 1 },
      { label: 'Send money', kind: 'action', reason: '', locator: loc('Send money'), scrollPage: 2 },
    ] };
    const m = { ...manifest, screens: [manifest.screens[1], transfer] };
    const { flows, skipped } = codegenInput(m as never, ['submit-transfer']);
    assert.deepEqual(skipped, []);
    assert.deepEqual(flows[0].fields!.map((f) => [f.label, f.scrollPage]), [['Amount', undefined], ['Memo', 1]]);
    assert.equal(flows[0].action!.scrollPage, 2);
  });

  it('a control below the fold that has no locator of its own leaves the flow out, with why', () => {
    const transfer = { ...manifest.screens[2], notVisited: [
      { label: 'Amount', kind: 'input', reason: '', locator: loc('Amount') },
      { label: 'Memo', kind: 'input', reason: '', scrollPage: 1 },
      { label: 'Send money', kind: 'action', reason: '', locator: loc('Send money'), scrollPage: 1 },
    ] };
    const { flows, skipped } = codegenInput({ ...manifest, screens: [manifest.screens[1], transfer] } as never, ['submit-transfer']);
    assert.equal(flows.length, 0);
    assert.match(skipped[0], /no verified locator/);
  });

  it('a screen a guided session reached without a route gets no flow: a test could not get there', () => {
    const lost = { ...manifest.screens[2], path: [], noRoute: true };
    const flows = proposeFlows({ ...manifest, screens: [manifest.screens[0], manifest.screens[1], lost] } as never);
    assert.ok(!flows.some((f) => f.screen === 'Transfer'), flows.map((f) => f.id).join(', '));
    assert.deepEqual(flows.map((f) => f.id), ['login', 'confirm-log-out']);
  });
});
