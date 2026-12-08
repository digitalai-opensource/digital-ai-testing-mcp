/**
 * App exploration: proposed test flows from a finished manifest, for the USER to accept. Pure: in a
 * manifest, out a list. Tests are written only from accepted flows (user acceptance is a
 * prerequisite; the agent never accepts on the user's behalf).
 */
import type { Manifest } from '../api/app-crawl.js';
import { holdsEmail, maskEmails, maskEmailsDeep, type Locator } from './app-exploration.js';
import type { CodegenFlow, CodegenLogin } from './flow-codegen.js';

export type FlowKind = 'login' | 'navigate' | 'form' | 'destructive';

export interface ProposedFlow {
  id: string;
  kind: FlowKind;
  title: string;
  /** The screen the flow ends on (or acts on). */
  screen: string;
  /** Taps from the start screen, with locators verified by the crawl. */
  steps: Array<{ label: string; locator: Locator }>;
  /** An element on the final screen to assert on (verified by the crawl). */
  check?: { label: string; locator: Locator };
  /** Fields a form flow fills: the test data is the user's to give; the crawl never typed into them. */
  needsData?: string[];
  /** Drop-downs a form flow can set: the test keeps the value shown unless TEST_DATA_<FIELD> names an option. */
  choices?: Array<{ field: string; shown: string; options?: string[] }>;
  /** The control that submits a form or performs a destructive action. Never tapped by the crawl. */
  action?: string;
  /** What the user must know before accepting. */
  caution?: string;
}

const SHOWS_VALUE = /[$€£¥]\s?\d|\(\s*[$€£¥]?\d[\d.,]*\s*\)/;
// A text that changes with the user or the run is never a check (a greeting with the user's name fails for another
// test login): greetings followed by a name, amounts, dates and times, and an e-mail address (the signed-in account's).
const VARIES = /^(welcome|hello|hi|hey|good (morning|afternoon|evening))\b\W+\S|\d{1,2}[:/.]\d{2}|\b(19|20)\d{2}\b/i;
export const stableCheckText = (label: string): boolean => !VARIES.test(label) && !SHOWS_VALUE.test(label) && !holdsEmail(label);
const slug =(t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'screen';

// A label that submits or moves a form on: the verb begins the label, alone or with a short object ("Review", "Pay now",
// "Send money", "Place order").
const SUBMIT_WORD = /^(review|pay|submit|send|continue|next|proceed|confirm|save|done|finish|transfer|deposit|withdraw|apply|book|order|place order|checkout|check out|sign up|register|create|update|add|post|publish|go)(\s+[\p{L}\p{N}$€£¥.,]+){0,3}$/iu;
// A link to a place where something is managed, not the form's submit ("Add or edit payees", "Manage accounts", "Edit list").
const MANAGES = /\b(edit|manage|or add|or edit)\b|^add or\b/i;
// A screen a submit leads to: the form's own next step or its result.
const RESULT_SCREEN = /\b(review|confirm|confirmation|summary|success|successful|done|thank|complete|completed|receipt|sent|scheduled|submitted)\b/i;
const NOT_SUBMIT = /a switch or check box|holds a switch|opens the app store|its centre is on/;

/**
 * The control that submits a form, or undefined when the map shows none. Only a label that submits or moves the form on
 * (SUBMIT_WORD) qualifies; a link to a management screen ("Add or edit payees") never does, nor a control the map shows
 * leading to another screen that is not this form's next step or result. Of the candidates, the first one after the last
 * field wins (a submit button sits below the form), else the first one.
 */
function submitControl(m: Manifest, s: Manifest['screens'][number]): string | undefined {
  const order = s.notVisited.map((n) => n.label);
  const lastField = Math.max(-1, ...s.notVisited.map((n, i) => (n.kind === 'input' || n.kind === 'choice' ? i : -1)));
  const leadsElsewhere = (to: string | undefined) => !!to && to !== s.title && !RESULT_SCREEN.test(to) && !RESULT_SCREEN.test(m.screens.find((x) => x.title === to)?.rawTitle ?? '');
  const candidates = [
    ...s.notVisited.filter((n) => (n.kind === 'action' || n.kind === 'unknown') && !NOT_SUBMIT.test(n.reason)).map((n) => ({ label: n.label, at: order.indexOf(n.label), to: undefined as string | undefined })),
    // With write paths allowed the crawl may have followed it: where it led is known.
    ...s.navigation.filter((n) => n.locator).map((n) => ({ label: n.label, at: order.length + s.navigation.indexOf(n), to: n.leadsTo })),
  ].filter((c) => SUBMIT_WORD.test(c.label.trim()) && !MANAGES.test(c.label) && !leadsElsewhere(c.to));
  if (!candidates.length) return undefined;
  return (candidates.find((c) => c.at > lastField) ?? candidates[0]).label;
}

/** Flows proposed from a manifest: log in, open each screen, fill each form, and each destructive action (to confirm). */
export function proposeFlows(m: Manifest): ProposedFlow[] {
  const flows: ProposedFlow[] = [];
  const used = new Set<string>();
  const id = (base: string) => { let k = base; for (let n = 2; used.has(k); n++) k = `${base}-${n}`; used.add(k); return k; };
  // A flow id never spells out an e-mail address the app showed (a screen titled with the signed-in account's address):
  // the id is made from the masked text. An id the user accepted before is kept, so the acceptance still matches.
  const acceptedIds = new Set((m.acceptedFlows ?? []).map((a) => a.id));
  const named = (prefix: string, text: string) => {
    const plain = `${prefix}-${slug(text)}`;
    return id(holdsEmail(text) && !acceptedIds.has(plain) ? `${prefix}-${slug(maskEmails(text))}` : plain);
  };
  // What proves a flow reached its screen: the screen's own title text, else an element the screen before it does not
  // have; never a framework container (android:id/content is on every screen).
  const check = (s: Manifest['screens'][number]) => {
    const prev = s.path.length ? m.screens.find((x) => !x.login && !x.noRoute && x.path.length === s.path.length - 1 && JSON.stringify(x.path) === JSON.stringify(s.path.slice(0, -1))) : undefined;
    const before = new Set((prev?.assertable ?? []).map((a) => a.locator.value));
    const usable = s.assertable.filter((a) => a.label && !/^\(?untitled/i.test(a.label) && !/^android:id\//.test(a.locator.value) && !before.has(a.locator.value) && stableCheckText(a.label));
    const title = s.rawTitle ?? s.title;
    return usable.find((a) => a.label === title) ?? usable.find((a) => a.locator.using !== 'xpath') ?? usable[0];
  };

  const login = m.screens.find((s) => s.login === 'done');
  if (login) {
    flows.push({
      id: id('login'), kind: 'login', title: 'Log in with the test login', screen: login.title, steps: [],
      ...(m.screens.find((s) => !s.login && s.path.length === 0) ? { check: check(m.screens.find((s) => !s.login && s.path.length === 0)!) } : {}),
      needsData: ['user name', 'password'],
      caution: 'The test reads the login from environment variables (never written into the test).',
    });
  }
  for (const s of m.screens) {
    // A screen with no known route (a guided session reached it by a point tap, a swipe or a key) gets no flow: a test
    // could not get there.
    if (s.login || s.noRoute) continue;
    if (s.path.length) {
      flows.push({ id: named('open', s.title), kind: 'navigate', title: `Open ${s.title}`, screen: s.title, steps: s.path, ...(check(s) ? { check: check(s) } : {}) });
    }
    // A field that already shows a value ("Checking ($1,000.00)") is a selection, not an entry field: the test keeps it.
    // (Explorations before drop-downs were recognised recorded them as text fields: the value test still applies there.)
    const fields = s.notVisited.filter((n) => n.kind === 'input' && !SHOWS_VALUE.test(n.label)).map((n) => n.field ?? n.label);
    const choices = s.notVisited.filter((n) => n.kind === 'choice').map((n) => ({ field: n.field ?? n.label, shown: n.label, ...(n.options ? { options: n.options } : {}) }));
    // The control that submits the form. Not every control the crawl left untapped as an "action" is one: a switch or
    // check box, a row that holds a switch, a link to the app store and a container that only wraps another control
    // are actions too, and a form often shows one of them above its submit button.
    if (fields.length || choices.length) {
      const submit = submitControl(m, s);
      flows.push({
        id: named('submit', s.title), kind: 'form', title: submit ? `Fill and submit ${s.title}` : `Fill in ${s.title}`, screen: s.title, steps: s.path,
        ...(fields.length ? { needsData: fields } : {}), ...(choices.length ? { choices } : {}), ...(submit ? { action: submit } : {}),
        caution: submit
          ? 'Submitting may change data in the app (the crawl never submitted it): use test data and a test account.'
          : 'The map shows no control that submits this form (none is labelled Review, Pay, Submit, Send, Continue, Next, Confirm, Save …): the test fills the form and stops. Name the submit control when accepting, or map the screen again.',
      });
    }
    for (const d of s.notVisited.filter((n) => n.kind === 'destructive')) {
      flows.push({
        id: named('confirm', d.label), kind: 'destructive', title: `${d.label} (on ${s.title})`, screen: s.title, steps: s.path, action: d.label,
        caution: 'Destructive: it may delete data or end the session. Accept only if a test should do this; the crawl never tapped it.',
      });
    }
  }
  return flows;
}

/**
 * The accepted flows of a manifest in the shape the code generator takes (src/utils/flow-codegen.ts), with the login
 * done at the start of every test when the exploration logged in. A flow whose controls have no verified locator is
 * left out and named in `skipped` (never written with a guessed one).
 */
export function codegenInput(m: Manifest, ids: string[]): { flows: CodegenFlow[]; login?: CodegenLogin; skipped: string[] } {
  const proposed = proposeFlows(m);
  const loginScreen = m.screens.find((s) => s.login === 'done' && s.loginLocators);
  const login = loginScreen?.loginLocators;
  const flows: CodegenFlow[] = [];
  const skipped: string[] = [];
  // A generated test never holds an e-mail address the app showed (the signed-in account's): a control found by one
  // only exists for that account, so a flow that needs such a locator is not written, and every text that goes into
  // the test (titles, labels, comments) is masked.
  const byAddress = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some(byAddress);
    if (!v || typeof v !== 'object') return false;
    const o = v as { using?: unknown; value?: unknown };
    return typeof o.using === 'string' && typeof o.value === 'string' ? holdsEmail(o.value) : Object.values(v).some(byAddress);
  };
  const done = () => {
    const kept = flows.filter((f) => !byAddress(f));
    for (const f of flows) if (!kept.includes(f)) skipped.push(`${f.id} (a step is found by an e-mail address the app showed, which exists only for that account)`);
    return { flows: maskEmailsDeep(kept), ...(login ? { login } : {}), skipped };
  };
  // Every flow starts behind the login: without its locators (an exploration from before they were kept) no test could
  // get past it, so none is written.
  if (m.screens.some((s) => s.login === 'done') && !login) {
    return { flows, skipped: ids.map((id) => `${id} (the exploration logged in, but its login fields were not recorded: run the exploration again with this version)`) };
  }
  // Each tap's expected outcome: the screen the exploration reached after it (the screen whose route is the steps so far).
  const key = (p: Array<{ label: string; locator: Locator }>) => JSON.stringify(p.map((x) => [x.label, x.locator.value]));
  const byPath = new Map(m.screens.filter((s) => !s.login && !s.noRoute).map((s) => [key(s.path), s.title]));
  const withDestinations = (steps: Array<{ label: string; locator: Locator }>) =>
    steps.map((st, i) => { const to = byPath.get(key(steps.slice(0, i + 1))); return { ...st, ...(to ? { leadsTo: to } : {}) }; });
  const purposeOf = new Map((m.acceptedFlows ?? []).filter((a) => a.purpose).map((a) => [a.id, a.purpose!]));
  for (const id of ids) {
    const p = proposed.find((x) => x.id === id);
    if (!p) { skipped.push(`${id} (not a flow of this exploration)`); continue; }
    const f = { ...p, steps: withDestinations(p.steps), ...(purposeOf.has(p.id) ? { purpose: purposeOf.get(p.id)! } : {}) };
    const extra = { screen: f.screen, ...(f.purpose ? { purpose: f.purpose } : {}) };
    const screen = m.screens.find((s) => s.title === f.screen);
    // A control's verified locator, with the page it sits on when the exploration found it below the fold.
    const loc = (label: string | undefined, kind?: string) => {
      const n = label ? screen?.notVisited.find((x) => (!kind || x.kind === kind) && ((x.field ?? x.label) === label || x.label === label)) : undefined;
      if (n?.locator) return { locator: n.locator, ...(n.scrollPage ? { scrollPage: n.scrollPage } : {}) };
      // A submit control the crawl followed (write paths allowed) is a route of the screen.
      const r = label && !kind ? screen?.navigation.find((x) => x.label === label && x.locator) : undefined;
      return r?.locator ? { locator: r.locator, ...(r.scrollPage ? { scrollPage: r.scrollPage } : {}) } : undefined;
    };
    if (f.kind === 'login') {
      if (!login) { skipped.push(`${f.id} (the login fields have no verified locators)`); continue; }
      flows.push({ id: f.id, title: f.title, kind: 'login', steps: [], ...extra, ...(f.check ? { check: f.check } : {}) });
      continue;
    }
    if (f.kind === 'form') {
      const fields = (f.needsData ?? []).map((label) => ({ label, ...loc(label, 'input') }));
      const choices = (f.choices ?? []).map((c) => ({ label: c.field, ...(c.options?.length ? { options: c.options } : {}), ...loc(c.field, 'choice') }));
      // No submit control on the map: the test fills the form and stops (never a guessed submit).
      const action = f.action ? loc(f.action) : undefined;
      if (fields.some((x) => !x.locator) || choices.some((x) => !x.locator) || (f.action && !action)) { skipped.push(`${f.id} (a field or the submit control has no verified locator)`); continue; }
      flows.push({
        id: f.id, title: f.title, kind: 'form', steps: f.steps, ...extra, fields: fields as CodegenFlow['fields'],
        ...(choices.length ? { choices: choices as CodegenFlow['choices'] } : {}), ...(f.action && action ? { action: { label: f.action, ...action } } : {}),
      });
      continue;
    }
    if (f.kind === 'destructive') {
      const action = loc(f.action);
      if (!action) { skipped.push(`${f.id} (the control has no verified locator)`); continue; }
      flows.push({ id: f.id, title: f.title, kind: 'destructive', steps: f.steps, ...extra, action: { label: f.action!, ...action } });
      continue;
    }
    flows.push({ id: f.id, title: f.title, kind: 'navigate', steps: f.steps, ...extra, ...(f.check ? { check: f.check } : {}) });
  }
  return done();
}
