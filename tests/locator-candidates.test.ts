/**
 * Test debugging, reproduction: the elements a locator that finds nothing most likely meant (src/utils/locator-candidates.ts).
 * Screens shaped like real apps' (a renamed id with the same label, a relabelled control, a moved tab); values made up.
 */
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { parseScreen } from '../src/utils/app-exploration.js';
import { nearestElements, locatorClues } from '../src/utils/locator-candidates.js';

const screen = (inner: string) => parseScreen(`<hierarchy><android.widget.FrameLayout class="android.widget.FrameLayout" package="org.example.reader" bounds="[0,0][1080,2340]" clickable="false" enabled="true">${inner}</android.widget.FrameLayout></hierarchy>`, 'android');
const button = (id: string, text: string, y: number) => `<android.widget.Button class="android.widget.Button" package="org.example.reader" resource-id="org.example.reader:id/${id}" text="${text}" bounds="[40,${y}][1040,${y + 120}]" clickable="true" enabled="true"/>`;
const label = (text: string, y: number) => `<android.widget.TextView class="android.widget.TextView" package="org.example.reader" text="${text}" bounds="[40,${y}][1040,${y + 60}]" clickable="false" enabled="true"/>`;

describe('what a locator says about its element', () => {
  it('reads labels and id words from every common form', () => {
    assert.deepEqual(locatorClues({ using: 'id', value: 'org.example.reader:id/get_started' }).idWords, new Set(['get', 'started']));
    assert.deepEqual(locatorClues({ using: 'xpath', value: "//*[@text='Saved']" }).labels, ['Saved']);
    assert.deepEqual(locatorClues({ using: 'accessibility id', value: 'Forward' }).labels, ['Forward']);
    assert.deepEqual(locatorClues({ using: 'xpath', value: "//*[@resource-id='org.example.reader:id/nav_tab_reading_lists']" }).idWords, new Set(['nav', 'tab', 'reading', 'lists']));
  });
});

describe('the element a locator that finds nothing most likely meant', () => {
  it('a renamed id: the control that still says what the step means comes first', () => {
    const els = screen(label('Save books offline', 200) + button('onboarding_next', 'GET STARTED', 1800) + button('skip', 'Skip for now', 2000));
    const c = nearestElements(els, 'android', { using: 'id', value: 'org.example.reader:id/get_started' }, 'GET STARTED');
    assert.equal(c[0].label, 'GET STARTED');
    assert.equal(c[0].locator.value, 'org.example.reader:id/onboarding_next');
    assert.match(c[0].why, /same label "GET STARTED"/);
  });

  it('a relabelled control found by the words its old id shares with the new one', () => {
    const els = screen(button('nav_tab_saved_articles', 'Library', 2140) + button('nav_tab_search', 'Search', 2140));
    const c = nearestElements(els, 'android', { using: 'id', value: 'org.example.reader:id/nav_tab_saved' }, 'Saved');
    assert.equal(c[0].locator.value, 'org.example.reader:id/nav_tab_saved_articles');
    assert.match(c[0].why, /its id shares "nav tab saved"/);
  });

  it('a similar label, case and punctuation aside', () => {
    const els = screen(button('cta', 'Get started!', 1800));
    const c = nearestElements(els, 'android', { using: 'xpath', value: "//*[@text='Get Started']" });
    assert.equal(c[0].label, 'Get started!');
    assert.match(c[0].why, /same label/);
  });

  it('nothing alike: no candidate rather than a guess', () => {
    const els = screen(label('Settings', 200) + button('about', 'About', 600));
    assert.deepEqual(nearestElements(els, 'android', { using: 'id', value: 'org.example.reader:id/get_started' }, 'GET STARTED'), []);
  });
});
