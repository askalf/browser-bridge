/**
 * Unit tests for ua.mjs: the user agent and client hints are derived from the
 * ACTUAL installed Chromium, so these pin the parsing and building logic
 * without a real browser (detection uses an injected exec stub). Run with
 * `node --test test/`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseChromeMajor, parseChromeVersion, detectChromeMajor, buildUserAgent, buildUaMetadata,
  FALLBACK_CHROME_MAJOR,
} from '../ua.mjs';

// ── parseChromeMajor ────────────────────────────────────────────────

test('parseChromeMajor — Debian chromium --version line', () => {
  assert.equal(parseChromeMajor('Chromium 140.0.7339.185 built on Debian GNU/Linux'), 140);
});

test('parseChromeMajor: an absurdly long digit run is unparseable, never Infinity', () => {
  // The fuzzer's input: `parseInt` on 400 digits is Infinity.
  assert.equal(parseChromeMajor(`Chromium ${'9'.repeat(400)}.0.1.2`), null);
  assert.equal(parseChromeMajor('Chromium 123456.0.1'), null, 'not the tail of a longer major');
  assert.equal(parseChromeMajor('Chromium 99999.0.1'), 99999);
});

test('parseChromeMajor — Google Chrome and bare version strings', () => {
  assert.equal(parseChromeMajor('Google Chrome 141.0.7390.54'), 141);
  assert.equal(parseChromeMajor('149.0.0.0'), 149);
});

test('parseChromeMajor — unparseable input returns null', () => {
  assert.equal(parseChromeMajor(''), null);
  assert.equal(parseChromeMajor('not a version'), null);
  assert.equal(parseChromeMajor(undefined), null);
});

// ── parseChromeVersion ──────────────────────────────────────────────

test('parseChromeVersion: the four-part version from a --version line or a CDP product', () => {
  assert.equal(parseChromeVersion('Chromium 156.0.8078.159 built on Debian GNU/Linux 13 (trixie)'), '156.0.8078.159');
  assert.equal(parseChromeVersion('HeadlessChrome/156.0.8078.159'), '156.0.8078.159');
  assert.equal(parseChromeVersion('Chrome/159.0.8154.112'), '159.0.8154.112');
});

test('parseChromeVersion: anything else is null', () => {
  assert.equal(parseChromeVersion('Chrome/156.0.0'), null, 'three parts');
  assert.equal(parseChromeVersion('1.2.3.4.5'), null, 'five parts');
  assert.equal(parseChromeVersion(`${'9'.repeat(400)}.0.1.2`), null, 'a digit run longer than a version part');
  assert.equal(parseChromeVersion(''), null);
  assert.equal(parseChromeVersion(undefined), null);
});

// ── buildUserAgent ──────────────────────────────────────────────────

test('buildUserAgent: the native headless user agent with Headless removed, nothing else', () => {
  // What `chromium --headless` reports for itself in the 156 image.
  const native = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Safari/537.36';
  assert.equal(buildUserAgent(156), native.replace('HeadlessChrome', 'Chrome'));
});

test('buildUserAgent: one user agent, a desktop one, for any major', () => {
  const ua = buildUserAgent(140);
  assert.match(ua, /Chrome\/140\.0\.0\.0 Safari\/537\.36$/);
  assert.doesNotMatch(ua, /Headless|Mobile|Android|iPhone|Windows|Macintosh/);
});

// ── buildUaMetadata ─────────────────────────────────────────────────

// getHighEntropyValues() from the image's Chromium 156 launched WITHOUT
// --user-agent: the values the flag blanks and buildUaMetadata restores.
const NATIVE_156 = {
  architecture: 'x86', bitness: '64', mobile: false, model: '', platform: 'Linux', platformVersion: '',
  uaFullVersion: '156.0.8078.159', wow64: false, formFactors: ['Desktop'],
  brands: [{ brand: 'Not:A-Brand', version: '8' }, { brand: 'Chromium', version: '156' }],
  fullVersionList: [{ brand: 'Not:A-Brand', version: '8.0.0.0' }, { brand: 'Chromium', version: '156.0.8078.159' }],
};

test('buildUaMetadata: reproduces what Chromium 156 reports natively on Linux', () => {
  const m = buildUaMetadata({ brands: NATIVE_156.brands, fullVersion: '156.0.8078.159', arch: 'x64' });
  const { fullVersion, ...rest } = m;
  const { uaFullVersion, ...native } = NATIVE_156;
  assert.deepEqual(rest, native);
  assert.equal(fullVersion, uaFullVersion, 'CDP fills uaFullVersion from fullVersion');
});

test('buildUaMetadata: keeps the order and the GREASE brand the browser generated', () => {
  // Chrome for Testing 159 orders and spells them differently from 156.
  const brands = [{ brand: 'Chromium', version: '159' }, { brand: 'Not/A)Brand', version: '8' }];
  const m = buildUaMetadata({ brands, fullVersion: '159.0.8154.112', arch: 'x64' });
  assert.deepEqual(m.brands, brands);
  assert.deepEqual(m.fullVersionList, [
    { brand: 'Chromium', version: '159.0.8154.112' },
    { brand: 'Not/A)Brand', version: '8.0.0.0' },
  ]);
});

test('buildUaMetadata: an arm64 machine reports arm', () => {
  assert.equal(buildUaMetadata({ brands: NATIVE_156.brands, fullVersion: '156.0.8078.159', arch: 'arm64' }).architecture, 'arm');
  assert.equal(buildUaMetadata({ brands: NATIVE_156.brands, fullVersion: '156.0.8078.159', arch: 'x64' }).architecture, 'x86');
});

test('buildUaMetadata: null rather than a guess when the inputs are not usable', () => {
  const ok = { brands: NATIVE_156.brands, fullVersion: '156.0.8078.159', arch: 'x64' };
  assert.equal(buildUaMetadata({ ...ok, brands: null }), null);
  assert.equal(buildUaMetadata({ ...ok, brands: [] }), null);
  assert.equal(buildUaMetadata({ ...ok, fullVersion: null }), null);
  assert.equal(buildUaMetadata({ ...ok, brands: [{ brand: 'Chromium' }] }), null, 'a brand with no version');
  assert.equal(buildUaMetadata({ ...ok, brands: [{ brand: 'Chromium', version: '140' }] }), null, 'brands for another major');
  assert.equal(
    buildUaMetadata({ ...ok, brands: [{ brand: 'X', version: 'abc' }, { brand: 'Chromium', version: '156' }] }), null,
    'a brand version that is not a number',
  );
  assert.equal(
    buildUaMetadata({ ...ok, brands: [{ brand: 'X', version: '8.1' }, { brand: 'Chromium', version: '156' }] }), null,
    'a brand version that is not a bare major',
  );
  assert.equal(
    buildUaMetadata({ ...ok, brands: [...NATIVE_156.brands, { brand: 'HeadlessChrome', version: '156' }] }), null,
    'never restores a headless brand',
  );
});

// ── detectChromeMajor (injected exec) ───────────────────────────────

test('detectChromeMajor — reads the major from `--version` output', () => {
  const exec = (bin, args) => {
    assert.equal(args[0], '--version');
    return 'Chromium 142.0.7444.0 built on Debian';
  };
  assert.equal(detectChromeMajor('/usr/bin/chromium', exec), 142);
});

test('detectChromeMajor — falls back when the binary throws (never fails launch)', () => {
  const exec = () => { throw new Error('ENOENT'); };
  assert.equal(detectChromeMajor('/nope/chromium', exec), FALLBACK_CHROME_MAJOR);
});

test('detectChromeMajor — falls back when output is unparseable', () => {
  const exec = () => 'garbage output';
  assert.equal(detectChromeMajor('/usr/bin/chromium', exec), FALLBACK_CHROME_MAJOR);
});
