/**
 * stealth-score: drive the bridge through a battery of bot-detection vectors,
 * count how many it passes, and emit a shields.io endpoint badge.
 *
 * Two kinds of check. The first thirteen are the vectors sannysoft
 * (bot.sannysoft.com) and CreepJS probe one at a time: is `navigator.webdriver`
 * false, are there plugins, is `window.chrome` there. The rest are coherence
 * checks: does everything the browser says about itself tell the same story.
 * A user agent that names one operating system while `navigator.platform`
 * names another passes every single-vector check and is still the first thing
 * a detector flags, so the battery compares the page, a worker, and the
 * headers of the request against each other.
 *
 * It connects as an ordinary CDP client, so it measures what a consumer of the
 * bridge gets and not a privileged in-process view, and it measures a page
 * that has navigated: a client's page loses CDP emulation it did not set
 * itself on its first real navigation, which is where a mismatch shows up.
 * The navigation is answered from here through request interception, so the
 * battery needs no network and still runs on a secure (https) origin, which
 * `navigator.userAgentData` requires.
 *
 *   node stealth-score.mjs --cdp http://127.0.0.1:9222 --out stealth.json
 *
 * `--facts <file>` also writes the raw facts every verdict was reached from,
 * for reading a failure or adding a fixture to test/stealth-score.test.mjs.
 *
 * Exit code is non-zero when passed < floor (BRIDGE_STEALTH_FLOOR, default
 * total-1), so it doubles as a CI gate.
 */

import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseStealthFloor } from './launch-opts.mjs';

// Never resolved: the request is fulfilled by the interception handler below.
export const BATTERY_URL = 'https://stealth-battery.invalid/';
const BATTERY_HTML = '<!doctype html><html><head><title>stealth</title></head><body>probe</body></html>';

// Runs in a dedicated worker. Kept to what a worker can see.
const WORKER_SOURCE = `onmessage = () => {
  const n = navigator;
  const d = n.userAgentData;
  postMessage({
    userAgent: n.userAgent, platform: n.platform, languages: Array.from(n.languages || []),
    hardwareConcurrency: n.hardwareConcurrency, deviceMemory: n.deviceMemory,
    uaData: d ? { platform: d.platform, mobile: d.mobile } : null,
  });
};`;

// Runs in the page and returns raw facts only. Every verdict is reached in
// scoreFacts() below, in Node, where it is unit-tested against fixtures.
export const COLLECT = `(async () => {
  const n = navigator;
  const attempt = async (fn) => { try { return await fn(); } catch (e) { return { error: String(e && e.message || e) }; } };

  const iframeChrome = await attempt(() => {
    const f = document.createElement('iframe');
    f.style.display = 'none';
    document.body.appendChild(f);
    const present = !!(f.contentWindow && f.contentWindow.chrome);
    f.remove();
    return present;
  });
  const permission = await attempt(async () => (await n.permissions.query({ name: 'notifications' })).state);
  const highEntropy = await attempt(async () => {
    const v = await n.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'uaFullVersion']);
    return { architecture: v.architecture, bitness: v.bitness, fullVersionList: v.fullVersionList, uaFullVersion: v.uaFullVersion };
  });
  const worker = await attempt(() => new Promise((resolve, reject) => {
    const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(WORKER_SOURCE)}], { type: 'text/javascript' })));
    const timer = setTimeout(() => reject(new Error('worker did not answer')), 5000);
    w.onmessage = (e) => { clearTimeout(timer); w.terminate(); resolve(e.data); };
    w.onerror = (e) => { clearTimeout(timer); reject(new Error(e.message || 'worker error')); };
    w.postMessage(0);
  }));
  const webgl = await attempt(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) + ' / ' + gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unavailable';
  });

  return {
    page: {
      userAgent: n.userAgent, platform: n.platform, webdriver: n.webdriver, vendor: n.vendor,
      languages: Array.isArray(n.languages) ? Array.from(n.languages) : null, language: n.language,
      hardwareConcurrency: n.hardwareConcurrency, deviceMemory: n.deviceMemory, maxTouchPoints: n.maxTouchPoints,
      plugins: n.plugins.length, pluginsTag: Object.prototype.toString.call(n.plugins), mimeTypes: n.mimeTypes.length,
      chromeType: window.chrome === null ? 'null' : typeof window.chrome,
      automationGlobals: !!(window.__nightmare || window._phantom || window.callPhantom || window.domAutomation || window.domAutomationController || window.__driver_evaluate || window.__webdriver_evaluate || window.__selenium_evaluate),
      iframeChrome, notification: typeof Notification === 'function' ? Notification.permission : 'missing', permission,
      uaData: n.userAgentData ? { platform: n.userAgentData.platform, mobile: n.userAgentData.mobile, brands: n.userAgentData.brands } : null,
      highEntropy,
      hover: matchMedia('(hover: hover)').matches, pointerFine: matchMedia('(pointer: fine)').matches,
      screen: [screen.width, screen.height, screen.availWidth, screen.availHeight],
      outer: [window.outerWidth, window.outerHeight], inner: [window.innerWidth, window.innerHeight],
    },
    worker,
    webgl: typeof webgl === 'string' ? webgl : 'unavailable',
  };
})()`;

// ── Pure scoring ─────────────────────────────────────────────────────

/** Operating-system family a user-agent string claims. Pure. */
export function osFromUserAgent(ua) {
  const s = String(ua ?? '');
  if (/Android/.test(s)) return 'android';
  if (/iPhone|iPad|iPod/.test(s)) return 'ios';
  if (/Windows NT/.test(s)) return 'windows';
  if (/Mac OS X/.test(s)) return 'macos';
  if (/CrOS/.test(s)) return 'chromeos';
  if (/Linux|X11/.test(s)) return 'linux';
  return 'unknown';
}

/**
 * Whether a `navigator.platform` value is one a browser on `os` reports.
 * Desktop Linux and ChromeOS say `Linux x86_64` (or an ARM variant); Android
 * says `Linux armv81` or `Linux aarch64`, so an Android user agent on an x86
 * platform does not fit. Pure.
 */
export function platformFitsOs(platform, os) {
  const s = String(platform ?? '');
  switch (os) {
    case 'windows': return /^Win/.test(s);
    case 'macos': return /^Mac/.test(s);
    case 'ios': return /^(iPhone|iPad|iPod)/.test(s);
    case 'android': return /^Linux (arm|aarch64)/.test(s);
    case 'linux': case 'chromeos': return /^Linux/.test(s);
    default: return false;
  }
}

/** Operating-system family of a UA client hints platform (`Sec-CH-UA-Platform`). Pure. */
export function osFromClientHint(platform) {
  return {
    Windows: 'windows', macOS: 'macos', Linux: 'linux', Android: 'android',
    'Chrome OS': 'chromeos', 'Chromium OS': 'chromeos', iOS: 'ios',
  }[String(platform ?? '')] ?? 'unknown';
}

const isMobileUa = (ua) => /Mobile|Android|iPhone|iPad|iPod/.test(String(ua ?? ''));
const chromeMajorOf = (ua) => /(?:Chrome|CriOS)\/(\d+)\./.exec(String(ua ?? ''))?.[1] ?? null;
const unquote = (v) => String(v ?? '').replace(/^"|"$/g, '');

/**
 * The brand list of a `Sec-CH-UA` header (`"Chromium";v="156", ...`) as
 * `brand v version` entries, sorted; null when the header is absent or is not
 * a brand list. Pure.
 */
export function parseSecChUa(header) {
  if (typeof header !== 'string' || header.trim() === '') return null;
  const entries = [];
  for (const part of header.split(/,(?=\s*")/)) {
    const m = /^\s*"((?:[^"\\]|\\.)*)"\s*;\s*v\s*=\s*"([^"]*)"\s*$/.exec(part);
    if (!m) return null;
    entries.push(`${m[1]} v${m[2]}`);
  }
  return entries.sort();
}
const brandEntries = (brands) => (Array.isArray(brands) ? brands.map((b) => `${b?.brand} v${b?.version}`).sort() : null);
const failed = (v) => v !== null && typeof v === 'object' && 'error' in v;

/**
 * Turn the facts collected in the page into the battery's results. Pure, so
 * every check is asserted against fixtures in test/stealth-score.test.mjs.
 *
 * @param {{page: object, worker: object, request: Record<string, string>|null}} facts
 * @returns {{name: string, pass: boolean, detail: string}[]}
 */
export function scoreFacts(facts) {
  const { page: p, worker: w, request: h } = facts;
  const results = [];
  const add = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail: String(detail) });

  // ── Single vectors (the sannysoft / CreepJS set) ──
  add('webdriver_false', p.webdriver === false, `navigator.webdriver=${p.webdriver}`);
  add('no_headless_ua', !/headless/i.test(p.userAgent), p.userAgent);
  add('plugins_present', p.plugins > 0, `count=${p.plugins}`);
  add('plugins_is_pluginarray', p.pluginsTag === '[object PluginArray]', p.pluginsTag);
  add('mimetypes_present', p.mimeTypes > 0, `count=${p.mimeTypes}`);
  add('languages_present', Array.isArray(p.languages) && p.languages.length > 0, JSON.stringify(p.languages));
  add('window_chrome', p.chromeType === 'object', `typeof=${p.chromeType}`);
  add('vendor_google', p.vendor === 'Google Inc.', `vendor=${p.vendor}`);
  add('hardware_concurrency', typeof p.hardwareConcurrency === 'number' && p.hardwareConcurrency > 0, `hc=${p.hardwareConcurrency}`);
  add('outer_dimensions', p.outer[0] > 0 && p.outer[1] > 0, `${p.outer[0]}x${p.outer[1]}`);
  add('no_automation_globals', !p.automationGlobals, 'checked common driver globals');
  // A real Chrome exposes window.chrome inside same-origin iframes; unpatched
  // old headless did not.
  add('iframe_contentwindow_chrome', p.iframeChrome === true, failed(p.iframeChrome) ? `threw: ${p.iframeChrome.error}` : `iframe chrome present=${p.iframeChrome}`);
  // The two APIs read one setting, so they agree: 'default' is the Permissions
  // API's 'prompt'. Old headless answered 'denied' from one and 'prompt' from
  // the other, in whichever order the build got wrong.
  add('permissions_consistency', !failed(p.permission) && (p.notification === 'default' ? 'prompt' : p.notification) === p.permission,
    failed(p.permission) ? `query threw: ${p.permission.error}` : `Notification=${p.notification}, query=${p.permission}`);

  // ── Coherence: one story across the page, a worker and the request ──
  const os = osFromUserAgent(p.userAgent);
  const mobile = isMobileUa(p.userAgent);
  const major = chromeMajorOf(p.userAgent);

  add('platform_matches_ua', platformFitsOs(p.platform, os), `UA says ${os}, navigator.platform=${p.platform}`);

  const d = p.uaData;
  const brands = Array.isArray(d?.brands) ? d.brands : [];
  add('client_hints_match_ua',
    !!d && osFromClientHint(d.platform) === os && d.mobile === mobile
      && brands.length > 0 && !brands.some((b) => /headless/i.test(b.brand))
      && brands.some((b) => b.version === major),
    d ? `UA says ${os}${mobile ? ' mobile' : ''} ${major}, hints say ${d.platform}${d.mobile ? ' mobile' : ''} ${brands.map((b) => `${b.brand} ${b.version}`).join(', ')}` : 'navigator.userAgentData missing');

  // A browser launched with a custom user agent and nothing else answers the
  // high-entropy hints with empty strings; a real Chrome never does.
  const he = p.highEntropy;
  const fullList = Array.isArray(he?.fullVersionList) ? he.fullVersionList : [];
  add('client_hints_complete',
    !!he && !failed(he) && String(he.uaFullVersion).split('.')[0] === major
      && fullList.length > 0 && fullList.some((b) => String(b.version).split('.')[0] === major)
      && (mobile || (!!he.architecture && !!he.bitness)),
    !he || failed(he) ? `high-entropy hints unavailable${failed(he) ? `: ${he.error}` : ''}`
      : `uaFullVersion=${JSON.stringify(he.uaFullVersion)}, arch=${JSON.stringify(he.architecture)}, bitness=${JSON.stringify(he.bitness)}, fullVersionList has ${fullList.length}`);

  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const workerDiff = failed(w) ? [`worker failed: ${w.error}`] : [
    ['userAgent', w.userAgent, p.userAgent], ['platform', w.platform, p.platform],
    ['languages', w.languages, p.languages], ['hardwareConcurrency', w.hardwareConcurrency, p.hardwareConcurrency],
    ['deviceMemory', w.deviceMemory, p.deviceMemory], ['userAgentData.platform', w.uaData?.platform, d?.platform],
    ['userAgentData.mobile', w.uaData?.mobile, d?.mobile],
  ].filter(([, a, b]) => !same(a, b)).map(([k, a, b]) => `${k}: worker ${JSON.stringify(a)}, page ${JSON.stringify(b)}`);
  add('worker_matches_page', workerDiff.length === 0, workerDiff.length ? workerDiff.join('; ') : 'user agent, platform, languages, cores, memory and hints agree');

  const headerDiff = !h ? ['no request seen'] : [
    ['user-agent', h['user-agent'], p.userAgent],
    ['sec-ch-ua-platform', unquote(h['sec-ch-ua-platform']), d?.platform],
    ['sec-ch-ua-mobile', h['sec-ch-ua-mobile'], d ? (d.mobile ? '?1' : '?0') : undefined],
  ].filter(([, a, b]) => a !== b).map(([k, a, b]) => `${k}: header ${JSON.stringify(a)}, page ${JSON.stringify(b)}`);
  if (h) {
    // The header's brands and versions are the page's, entry for entry; a
    // missing or unreadable header disagrees.
    const header = parseSecChUa(h['sec-ch-ua']);
    const page = d ? brandEntries(d.brands) : null;
    if (!header || !page || !same(header, page)) {
      headerDiff.push(`sec-ch-ua: header ${JSON.stringify(h['sec-ch-ua'] ?? null)}, page ${JSON.stringify(page)}`);
    }
    if (/headless/i.test(h['sec-ch-ua'] ?? '')) headerDiff.push(`sec-ch-ua names a headless brand: ${h['sec-ch-ua']}`);
  }
  add('headers_match_page', headerDiff.length === 0, headerDiff.length ? headerDiff.join('; ') : 'user-agent and sec-ch-ua headers agree with the page');

  // A desktop has a pointer that can hover; a phone has a touch screen.
  add('input_matches_form_factor',
    mobile ? p.maxTouchPoints > 0 && !p.hover : p.hover && p.pointerFine,
    `${mobile ? 'mobile' : 'desktop'} UA, hover=${p.hover}, pointer fine=${p.pointerFine}, touch points=${p.maxTouchPoints}`);

  const [sw, sh, aw, ah] = p.screen;
  add('screen_contains_window',
    p.inner[0] > 0 && p.inner[1] > 0 && p.outer[0] >= p.inner[0] && p.outer[1] >= p.inner[1]
      && sw >= p.outer[0] && sh >= p.outer[1] && aw <= sw && ah <= sh,
    `screen ${sw}x${sh} (avail ${aw}x${ah}), window ${p.outer[0]}x${p.outer[1]}, viewport ${p.inner[0]}x${p.inner[1]}`);

  return results;
}

export const badgeColor = (passed, total, floor) =>
  passed === total ? 'brightgreen' : passed >= floor ? 'yellow' : 'red';

// ── Collection ───────────────────────────────────────────────────────

/**
 * Collect the battery's facts from a bridge, as an ordinary CDP client.
 * `defaultViewport: null` matters: puppeteer otherwise emulates an 800x600
 * viewport, and the battery would score its own emulation instead of the
 * window and screen the bridge gives a client.
 */
export async function collectFacts(cdpUrl) {
  const browser = await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null });
  try {
    const page = await browser.newPage();
    let request = null;
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      if (r.url() !== BATTERY_URL) { r.abort().catch(() => {}); return; }
      request = r.headers();
      r.respond({ status: 200, contentType: 'text/html', body: BATTERY_HTML }).catch(() => {});
    });
    await page.goto(BATTERY_URL, { waitUntil: 'load' });
    const collected = await page.evaluate(COLLECT);
    await page.close().catch(() => {});
    return { ...collected, request };
  } finally {
    await browser.disconnect().catch(() => {});
  }
}

async function main() {
  const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
  };
  const cdpUrl = arg('cdp', process.env.BRIDGE_CDP_URL || 'http://127.0.0.1:9222');
  const out = arg('out', process.env.BRIDGE_STEALTH_OUT || 'stealth.json');

  const facts = await collectFacts(cdpUrl);
  const factsOut = arg('facts', '');
  if (factsOut) fs.writeFileSync(factsOut, JSON.stringify(facts, null, 2) + '\n');
  const results = scoreFacts(facts);
  const total = results.length;
  const passed = results.filter((r) => r.pass).length;
  let floor;
  try {
    floor = parseStealthFloor(process.env.BRIDGE_STEALTH_FLOOR, total);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  for (const r of results) console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.name.padEnd(28)} ${r.detail}`);
  // Reported, not scored: it depends on the runner's GPU or software renderer
  // and would add noise to a regression gate.
  console.log(`  ----  webgl (informational)        ${facts.webgl}`);
  console.log(`\nstealth score: ${passed}/${total} (floor ${floor})`);

  const badge = { schemaVersion: 1, label: 'stealth', message: `${passed}/${total}`, color: badgeColor(passed, total, floor) };
  fs.writeFileSync(out, JSON.stringify(badge, null, 2) + '\n');
  console.log(`wrote ${out}: ${JSON.stringify(badge)}`);

  if (passed < floor) {
    console.error(`\nFAIL: stealth score ${passed}/${total} below floor ${floor}: a stealth regression?`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error('stealth-score error:', err.message); process.exit(2); });
}
