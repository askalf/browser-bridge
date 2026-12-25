/**
 * Unit tests for the stealth battery's scoring. The facts are collected in a
 * browser; the verdicts are reached in scoreFacts(), which is pure, so it is
 * asserted here against facts captured from real containers:
 *
 *   fixtures/stealth-facts-linux.json     the image built from this tree
 *   fixtures/stealth-facts-0.8.0-*.json   the 0.8.0 image, one per user agent
 *                                         its pool could pick
 *
 * Regenerate one with `node stealth-score.mjs --facts <file>` against a
 * running bridge.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  scoreFacts, osFromUserAgent, platformFitsOs, osFromClientHint, badgeColor, COLLECT, BATTERY_URL, parseSecChUa,
} from '../stealth-score.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/stealth-facts-${name}.json`, import.meta.url), 'utf8'));
const failing = (facts) => scoreFacts(facts).filter((r) => !r.pass).map((r) => r.name);
const linux = () => fixture('linux');

test('the image built from this tree passes every check', () => {
  const results = scoreFacts(linux());
  assert.equal(results.length, 20);
  assert.deepEqual(results.filter((r) => !r.pass), []);
});

test('check names are unique and every result carries a detail', () => {
  const results = scoreFacts(linux());
  assert.equal(new Set(results.map((r) => r.name)).size, results.length);
  for (const r of results) assert.equal(typeof r.detail, 'string');
});

// What 0.8.0 shipped: it passed the thirteen single-vector checks with every
// user agent in its pool, and none of them told one story.
test('0.8.0, Windows user agent: Linux platform, empty hints, no pointer, window larger than the screen', () => {
  assert.deepEqual(failing(fixture('0.8.0-windows')),
    ['platform_matches_ua', 'client_hints_complete', 'input_matches_form_factor', 'screen_contains_window']);
});

test('0.8.0, macOS user agent: also a client hints platform no Chrome sends', () => {
  assert.deepEqual(failing(fixture('0.8.0-macos')),
    ['platform_matches_ua', 'client_hints_match_ua', 'client_hints_complete', 'input_matches_form_factor', 'screen_contains_window']);
});

test('0.8.0, Pixel user agent: a phone with an x86 platform and no touch screen', () => {
  assert.deepEqual(failing(fixture('0.8.0-pixel')),
    ['platform_matches_ua', 'client_hints_complete', 'input_matches_form_factor', 'screen_contains_window']);
});

test('0.8.0, iPhone user agent: an iPhone whose client hints say Mac', () => {
  assert.deepEqual(failing(fixture('0.8.0-iphone')),
    ['platform_matches_ua', 'client_hints_match_ua', 'client_hints_complete', 'input_matches_form_factor', 'screen_contains_window']);
});

test('the 0.8.0 fixtures pass all thirteen single-vector checks', () => {
  for (const name of ['0.8.0-windows', '0.8.0-macos', '0.8.0-pixel', '0.8.0-iphone']) {
    const single = scoreFacts(fixture(name)).slice(0, 13);
    assert.deepEqual(single.filter((r) => !r.pass), [], name);
  }
});

// ── One fact changed at a time ──────────────────────────────────────

test('a headless user agent fails no_headless_ua', () => {
  const f = linux();
  f.page.userAgent = f.page.userAgent.replace('Chrome/', 'HeadlessChrome/');
  assert.ok(failing(f).includes('no_headless_ua'));
});

test('Notification.permission and the Permissions API must agree, in either direction', () => {
  const verdict = (notification, permission) => {
    const f = linux();
    f.page.notification = notification;
    f.page.permission = permission;
    return !failing(f).includes('permissions_consistency');
  };
  assert.equal(verdict('default', 'prompt'), true);
  assert.equal(verdict('granted', 'granted'), true);
  assert.equal(verdict('denied', 'denied'), true);
  // Old headless, as sannysoft tests it, and the reverse the thirteen-check battery looked for.
  assert.equal(verdict('denied', 'prompt'), false);
  assert.equal(verdict('default', 'denied'), false);
  assert.equal(verdict('default', { error: 'boom' }), false);
});

test('a page without userAgentData (an insecure origin) fails the client hints checks, not the run', () => {
  const f = linux();
  f.page.uaData = null;
  f.page.highEntropy = { error: "Cannot read properties of undefined (reading 'getHighEntropyValues')" };
  const names = failing(f);
  assert.ok(names.includes('client_hints_match_ua'));
  assert.ok(names.includes('client_hints_complete'));
});

test('a headless brand in the client hints fails client_hints_match_ua', () => {
  const f = linux();
  f.page.uaData.brands.push({ brand: 'HeadlessChrome', version: '156' });
  // The request's Sec-CH-UA no longer lists the page's brands either.
  assert.deepEqual(failing(f), ['client_hints_match_ua', 'headers_match_page']);
});

test('client hints for another major fail client_hints_match_ua', () => {
  const f = linux();
  f.page.uaData.brands = [{ brand: 'Chromium', version: '140' }, { brand: 'Not:A-Brand', version: '8' }];
  assert.deepEqual(failing(f), ['client_hints_match_ua', 'headers_match_page']);
  f.request['sec-ch-ua'] = '"Chromium";v="140", "Not:A-Brand";v="8"';
  assert.deepEqual(failing(f), ['client_hints_match_ua']);
});

test('empty high-entropy hints, what --user-agent alone gives, fail client_hints_complete', () => {
  const f = linux();
  f.page.highEntropy = { architecture: '', bitness: '', fullVersionList: [], uaFullVersion: '' };
  assert.deepEqual(failing(f), ['client_hints_complete']);
});

test('a worker that disagrees with the page fails worker_matches_page and says how', () => {
  for (const [key, value] of [['platform', 'Win32'], ['hardwareConcurrency', 64], ['languages', ['en-US']], ['userAgent', 'x']]) {
    const f = linux();
    f.worker[key] = value;
    const r = scoreFacts(f).find((x) => x.name === 'worker_matches_page');
    assert.equal(r.pass, false, key);
    assert.match(r.detail, new RegExp(key));
  }
});

test('a worker that could not start fails worker_matches_page', () => {
  const f = linux();
  f.worker = { error: 'worker did not answer' };
  const r = scoreFacts(f).find((x) => x.name === 'worker_matches_page');
  assert.equal(r.pass, false);
  assert.match(r.detail, /worker did not answer/);
});

test('request headers that disagree with the page fail headers_match_page', () => {
  const ua = linux();
  ua.request['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
  assert.deepEqual(failing(ua), ['headers_match_page']);

  const platform = linux();
  platform.request['sec-ch-ua-platform'] = '"Windows"';
  assert.deepEqual(failing(platform), ['headers_match_page']);

  const brand = linux();
  brand.request['sec-ch-ua'] = '"HeadlessChrome";v="156"';
  assert.deepEqual(failing(brand), ['headers_match_page']);

  const none = linux();
  none.request = null;
  assert.deepEqual(failing(none), ['headers_match_page']);
});

test('a Sec-CH-UA header that is missing or lists other brands or versions fails headers_match_page', () => {
  for (const value of [undefined, '', '"Not:A-Brand";v="8", "Chromium";v="140"', '"Chromium";v="156"', 'garbage']) {
    const f = linux();
    if (value === undefined) delete f.request['sec-ch-ua']; else f.request['sec-ch-ua'] = value;
    assert.deepEqual(failing(f), ['headers_match_page'], JSON.stringify(value));
  }
  // The same brands in another order agree.
  const reordered = linux();
  reordered.request['sec-ch-ua'] = '"Chromium";v="156", "Not:A-Brand";v="8"';
  assert.deepEqual(failing(reordered), []);
});

test('a worker whose client hints say mobile fails worker_matches_page', () => {
  const f = linux();
  f.worker.uaData.mobile = true;
  const r = scoreFacts(f).find((x) => x.name === 'worker_matches_page');
  assert.equal(r.pass, false);
  assert.match(r.detail, /userAgentData\.mobile/);
});

test('a header on another Chromium and a mobile worker together cost two checks', () => {
  const f = linux();
  f.request['sec-ch-ua'] = '"Not:A-Brand";v="8", "Chromium";v="140"';
  f.worker.uaData.mobile = true;
  assert.deepEqual(failing(f), ['worker_matches_page', 'headers_match_page']);
  assert.equal(scoreFacts(f).filter((r) => r.pass).length, 18);
});

test('parseSecChUa reads a brand list and refuses what is not one', () => {
  assert.deepEqual(parseSecChUa('"Not:A-Brand";v="8", "Chromium";v="156"'), ['Chromium v156', 'Not:A-Brand v8']);
  assert.deepEqual(parseSecChUa('" Not A;Brand";v="99", "Chromium";v="156"'), [' Not A;Brand v99', 'Chromium v156']);
  assert.equal(parseSecChUa(undefined), null);
  assert.equal(parseSecChUa(''), null);
  assert.equal(parseSecChUa('Chromium 156'), null);
});

test('a desktop with no hover-capable pointer fails input_matches_form_factor', () => {
  const f = linux();
  f.page.hover = false;
  f.page.pointerFine = false;
  assert.deepEqual(failing(f), ['input_matches_form_factor']);
});

test('a phone needs a touch screen and no hover', () => {
  const phone = fixture('0.8.0-pixel');
  phone.page.maxTouchPoints = 5;
  phone.page.hover = false;
  assert.ok(!failing(phone).includes('input_matches_form_factor'));
  phone.page.hover = true;
  assert.ok(failing(phone).includes('input_matches_form_factor'));
});

test('a window larger than its screen fails screen_contains_window', () => {
  const f = linux();
  f.page.screen = [800, 600, 800, 600];
  assert.deepEqual(failing(f), ['screen_contains_window']);
});

// ── Helpers ─────────────────────────────────────────────────────────

test('osFromUserAgent names the operating system a user agent claims', () => {
  assert.equal(osFromUserAgent('Mozilla/5.0 (X11; Linux x86_64) Chrome/156.0.0.0'), 'linux');
  assert.equal(osFromUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows');
  assert.equal(osFromUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'macos');
  assert.equal(osFromUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8)'), 'android', 'Android before Linux');
  assert.equal(osFromUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)'), 'ios', 'iPhone before Mac OS X');
  assert.equal(osFromUserAgent('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)'), 'chromeos');
  assert.equal(osFromUserAgent(''), 'unknown');
  assert.equal(osFromUserAgent(undefined), 'unknown');
});

test('platformFitsOs: an Android user agent does not fit an x86 Linux platform', () => {
  assert.equal(platformFitsOs('Linux x86_64', 'linux'), true);
  assert.equal(platformFitsOs('Linux aarch64', 'linux'), true);
  assert.equal(platformFitsOs('Linux x86_64', 'android'), false);
  assert.equal(platformFitsOs('Linux armv81', 'android'), true);
  assert.equal(platformFitsOs('Win32', 'windows'), true);
  assert.equal(platformFitsOs('Linux x86_64', 'windows'), false);
  assert.equal(platformFitsOs('MacIntel', 'macos'), true);
  assert.equal(platformFitsOs('MacIntel', 'ios'), false);
  assert.equal(platformFitsOs('iPhone', 'ios'), true);
  assert.equal(platformFitsOs('Linux x86_64', 'unknown'), false);
  assert.equal(platformFitsOs(undefined, 'linux'), false);
});

test('osFromClientHint knows the platform names Chrome sends, and not the ones it never did', () => {
  assert.equal(osFromClientHint('Linux'), 'linux');
  assert.equal(osFromClientHint('Windows'), 'windows');
  assert.equal(osFromClientHint('macOS'), 'macos');
  assert.equal(osFromClientHint('Android'), 'android');
  assert.equal(osFromClientHint('Chrome OS'), 'chromeos');
  assert.equal(osFromClientHint('Mac OS X'), 'unknown', 'the stealth plugin sent this; Chrome sends macOS');
  assert.equal(osFromClientHint(undefined), 'unknown');
});

test('badgeColor: green only at a full score, red below the floor', () => {
  assert.equal(badgeColor(20, 20, 19), 'brightgreen');
  assert.equal(badgeColor(19, 20, 19), 'yellow');
  assert.equal(badgeColor(18, 20, 19), 'red');
});

test('the in-page collector parses, and the battery URL is one no resolver answers', () => {
  // Compiled, never run: it needs a browser. A syntax error here would only
  // show up as a failed CI job otherwise.
  assert.doesNotThrow(() => new Function(`return ${COLLECT}`));
  assert.equal(new URL(BATTERY_URL).protocol, 'https:', 'userAgentData needs a secure origin');
  assert.match(new URL(BATTERY_URL).hostname, /\.invalid$/);
});
