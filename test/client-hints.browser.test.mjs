/**
 * client-hints.mjs against a real browser: the override reaches a client's
 * first document, and a client's own user agent wins over it whichever way the
 * client attaches. Chromium applies the user-agent override of the session
 * that attached last, so both properties rest on this module attaching first.
 *
 * Runs against the Chrome that GitHub's ubuntu runners ship (or CHROME_PATH);
 * skips where there is none.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import puppeteer, { CDPSessionEvent } from 'puppeteer-core';
import { createClientHints } from '../client-hints.mjs';

const CHROME = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => p && existsSync(p));
const skip = CHROME ? false : 'no Chrome on this machine';

const BRIDGE_UA = 'Mozilla/5.0 (X11; Linux x86_64) bridge';
const CLIENT_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) client';
// Never resolved: request interception answers it.
const URL = 'https://client-hints-test.invalid/';
const READ = `(async () => {
  const v = await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'uaFullVersion']);
  return { ua: navigator.userAgent, architecture: v.architecture, bitness: v.bitness, uaFullVersion: v.uaFullVersion, listed: v.fullVersionList.length };
})()`;

// A browser set up the way launch.mjs sets one up, and a second connection to
// it standing in for the bridge's client.
async function bridge(t) {
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, defaultViewport: null,
    args: ['--no-sandbox', '--remote-debugging-port=0', `--user-agent=${BRIDGE_UA}`],
  });
  t.after(() => browser.close());
  const metadata = await createClientHints({ userAgent: BRIDGE_UA })(browser);
  assert.ok(metadata, 'the browser reported brands the module could use');
  const client = await puppeteer.connect({ browserWSEndpoint: browser.wsEndpoint(), defaultViewport: null });
  return { client, metadata };
}

async function answerLocally(page) {
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    r.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><title>t</title>' }).catch(() => {});
  });
}

test('a client page has the full client hints on its first document', { skip }, async (t) => {
  const { client, metadata } = await bridge(t);
  const page = await client.newPage();
  await answerLocally(page);
  await page.goto(URL);
  assert.deepEqual(await page.evaluate(READ), {
    ua: BRIDGE_UA,
    architecture: metadata.architecture,
    bitness: '64',
    uaFullVersion: metadata.fullVersion,
    listed: metadata.fullVersionList.length,
  });
});

test('a client that sets its own user agent on a page gets it', { skip }, async (t) => {
  const { client } = await bridge(t);
  const page = await client.newPage();
  await page.setUserAgent({ userAgent: CLIENT_UA });
  await answerLocally(page);
  await page.goto(URL);
  assert.equal(await page.evaluate('navigator.userAgent'), CLIENT_UA);
});

test('so does a client that attaches the way Playwright does, ahead of the launcher\'s own page session', { skip }, async (t) => {
  const { client } = await bridge(t);
  // Browser-level auto-attach that pauses each new page, sets the user agent
  // from the paused session, then lets the page run. 0.8.0 set its override
  // from a session attached after this one, and the client's never applied.
  const session = await client.target().createCDPSession();
  session.on(CDPSessionEvent.SessionAttached, (attached) => {
    attached.send('Emulation.setUserAgentOverride', { userAgent: CLIENT_UA }).catch(() => {});
    attached.send('Runtime.runIfWaitingForDebugger').catch(() => {});
  });
  await session.send('Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page', exclude: false }],
  });
  const page = await client.newPage();
  await answerLocally(page);
  await page.goto(URL);
  assert.equal(await page.evaluate('navigator.userAgent'), CLIENT_UA);
});
