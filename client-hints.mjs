/**
 * UA client hints for a browser launched with `--user-agent`.
 *
 * The flag is what takes `HeadlessChrome` out of the user agent everywhere, in
 * every page, worker and request from the first byte, with nothing to race.
 * Its cost: Chromium then answers the high-entropy client hints
 * (`Sec-CH-UA-Arch`, `-Bitness`, `-Full-Version-List`, and the same values
 * from `getHighEntropyValues()`) with empty strings, because it no longer
 * trusts that the user agent describes the build. A real Chrome never does
 * that. This module puts those values back, per page, with what this browser
 * reports when it is launched without the flag (ua.mjs `buildUaMetadata`).
 *
 * It is the only CDP override the bridge keeps, and it is built to lose:
 *
 *   - It states nothing that differs from the browser's own low-entropy hints,
 *     so a page that misses it shows empty high-entropy hints, never a
 *     contradiction.
 *   - A client's own user agent wins over it. When several CDP sessions set a
 *     user-agent override on one page, Chromium uses the one from the session
 *     that attached LAST, whatever order the commands were sent in. So this
 *     module attaches to pages through its own browser-level auto-attach,
 *     registered at launch, before any client connects and before puppeteer's
 *     own page session exists: its session is the first on every page, and a
 *     client that emulates a device (Playwright's `userAgent`, puppeteer's
 *     `page.emulate`) gets what it asked for. 0.8.0 set its override from the
 *     page session puppeteer attaches after the page is created, which is
 *     later than a Playwright client's, so a Playwright context's user agent
 *     never took effect.
 *   - It does not hold pages up. The auto-attach does not pause new pages
 *     (`waitForDebuggerOnStart: false`), so a page can never hang on this
 *     module. The override still lands before the first navigation: it is
 *     sent the moment the session attaches, while the page is still paused by
 *     every other auto-attacher, puppeteer's included.
 *
 * stealth-score.mjs checks `client_hints_complete` on a client's page, so a
 * Chromium or puppeteer release that drops the override costs that check and
 * lowers the score by one. That alone stays above the battery's default
 * floor (total minus one) and does not fail the stealth job. The battery
 * does not test which override wins either; test/client-hints.browser.test.mjs
 * covers the first document and a client's own user agent winning, where a
 * Chrome is available.
 */

import { CDPSessionEvent } from 'puppeteer-core';
import { buildUaMetadata, parseChromeVersion } from './ua.mjs';

// Never resolved: the probe's request is answered from here.
const PROBE_URL = 'https://client-hints-probe.invalid/';

/**
 * The low-entropy brands the browser reports for itself, read from a page.
 * `navigator.userAgentData` only exists on a secure origin, so the page
 * navigates to an https URL that request interception answers locally. It
 * runs in a throwaway context so the profile keeps no trace of it.
 *
 * @param {import('puppeteer-core').Browser} browser
 * @param {{timeoutMs?: number}} [o]
 * @returns {Promise<{brand: string, version: string}[]|null>}
 */
export async function readBrands(browser, { timeoutMs = 5000 } = {}) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      const done = r.url() === PROBE_URL
        ? r.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><title>probe</title>' })
        : r.abort();
      done.catch(() => {});
    });
    await page.goto(PROBE_URL, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    return await page.evaluate(() => (navigator.userAgentData
      ? navigator.userAgentData.brands.map((b) => ({ brand: b.brand, version: b.version }))
      : null));
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Build the per-browser hook that restores the high-entropy client hints.
 *
 * The metadata is the same for every browser launched from one binary, so it
 * is read once and reused (isolated mode launches a browser per session). A
 * failed read is not cached: the next browser tries again, and this one runs
 * with empty high-entropy hints, which is what the flag alone gives.
 *
 * @param {object} o
 * @param {string} o.userAgent  the user agent the browser was launched with
 * @param {string} [o.arch]  Node's `process.arch`
 * @param {(browser: object) => Promise<{brand: string, version: string}[]|null>} [o.read]  injectable for tests
 * @param {(msg: string) => void} [o.log]
 * @returns {(browser: import('puppeteer-core').Browser) => Promise<object|null>}  resolves the metadata applied, or null
 */
export function createClientHints({ userAgent, arch = process.arch, read = readBrands, log = () => {} }) {
  let cached = null;

  const metadataFor = async (browser) => {
    if (cached) return cached;
    const fullVersion = parseChromeVersion(await browser.version());
    const metadata = buildUaMetadata({ brands: await read(browser), fullVersion, arch });
    if (metadata) cached = metadata;
    return metadata;
  };

  return async (browser) => {
    let metadata = null;
    try {
      metadata = await metadataFor(browser);
    } catch (err) {
      log(`client hints: could not read the browser's brands (${err?.message || err})`);
    }
    if (!metadata) {
      log('client hints: high-entropy hints stay empty for this browser');
      return null;
    }
    const override = { userAgent, userAgentMetadata: metadata };
    try {
      // A browser-level session of our own. Auto-attach reaches the pages that
      // are already open as well as every one created later, in any browser
      // context. Pages only: a worker takes its hints from its page, and
      // staying attached to a service worker would keep it alive forever.
      const session = await browser.target().createCDPSession();
      session.on(CDPSessionEvent.SessionAttached, (page) => {
        // A page can be gone before it answers; that is not an error.
        page.send('Emulation.setUserAgentOverride', override).catch(() => {});
      });
      await session.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'page', exclude: false }],
      });
    } catch (err) {
      // The browser is up and usable; it only lacks the override. The caller
      // has no browser to clean up after, and must not be handed a rejection.
      log(`client hints: could not attach to the browser's pages (${err?.message || err})`);
      log('client hints: high-entropy hints stay empty for this browser');
      return null;
    }
    return metadata;
  };
}
