/**
 * Unit tests for client-hints.mjs against a fake browser: what is sent, to
 * which targets, and what happens when the browser's brands cannot be read.
 * The real thing is measured by stealth-score.mjs (`client_hints_complete`),
 * and test/client-hints.browser.test.mjs checks the ordering against a real
 * Chromium when one is installed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CDPSessionEvent } from 'puppeteer-core';
import { createClientHints } from '../client-hints.mjs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const BRANDS = [{ brand: 'Not:A-Brand', version: '8' }, { brand: 'Chromium', version: '156' }];

// The browser-level session the module opens: an emitter that records what
// it was sent. Chromium reports each page it auto-attaches as an event on it.
function fakeBrowser({ version = 'HeadlessChrome/156.0.8078.159' } = {}) {
  const sessions = [];
  return {
    sessions,
    version: async () => version,
    target: () => ({
      createCDPSession: async () => {
        const session = new EventEmitter();
        session.sent = [];
        session.send = async (method, params) => { session.sent.push([method, params]); };
        sessions.push(session);
        return session;
      },
    }),
  };
}

function fakePage({ fail = false } = {}) {
  const sent = [];
  return {
    sent,
    send: (method, params) => {
      sent.push([method, params]);
      return fail ? Promise.reject(new Error('Target closed')) : Promise.resolve();
    },
  };
}

test('it auto-attaches to pages from its own browser-level session, without pausing them', async () => {
  const browser = fakeBrowser();
  await createClientHints({ userAgent: UA, arch: 'x64', read: async () => BRANDS })(browser);
  assert.equal(browser.sessions.length, 1);
  assert.deepEqual(browser.sessions[0].sent, [['Target.setAutoAttach', {
    autoAttach: true,
    // A page must never wait on this module to start.
    waitForDebuggerOnStart: false,
    flatten: true,
    // Pages only: attaching to a service worker would keep it alive.
    filter: [{ type: 'page', exclude: false }],
  }]]);
});

test('every page gets the override the moment it attaches', async () => {
  const browser = fakeBrowser();
  const metadata = await createClientHints({ userAgent: UA, arch: 'x64', read: async () => BRANDS })(browser);
  assert.equal(metadata.architecture, 'x86');
  assert.equal(metadata.fullVersion, '156.0.8078.159');

  const page = fakePage();
  browser.sessions[0].emit(CDPSessionEvent.SessionAttached, page);
  // Sent synchronously inside the event: that is what puts it on the wire
  // before any other auto-attacher resumes the page.
  assert.deepEqual(page.sent, [['Emulation.setUserAgentOverride', { userAgent: UA, userAgentMetadata: metadata }]]);
});

test('the listener is in place before auto-attach is switched on', async () => {
  // Chromium reports the pages that are already open while it answers
  // setAutoAttach, so a listener added after the call would miss them.
  const browser = fakeBrowser();
  const page = fakePage();
  const { target } = browser;
  browser.target = () => ({
    createCDPSession: async () => {
      const session = await target().createCDPSession();
      const { send } = session;
      session.send = async (method, params) => {
        if (method === 'Target.setAutoAttach') session.emit(CDPSessionEvent.SessionAttached, page);
        return send(method, params);
      };
      return session;
    },
  });
  await createClientHints({ userAgent: UA, arch: 'x64', read: async () => BRANDS })(browser);
  assert.equal(page.sent.length, 1);
});

test('the override names no platform and no language: the browser is right about both', async () => {
  const browser = fakeBrowser();
  await createClientHints({ userAgent: UA, arch: 'x64', read: async () => BRANDS })(browser);
  const page = fakePage();
  browser.sessions[0].emit(CDPSessionEvent.SessionAttached, page);
  assert.deepEqual(Object.keys(page.sent[0][1]).sort(), ['userAgent', 'userAgentMetadata']);
});

test('a page that is gone before it answers is not an error', async () => {
  const browser = fakeBrowser();
  await createClientHints({ userAgent: UA, arch: 'x64', read: async () => BRANDS })(browser);
  const page = fakePage({ fail: true });
  browser.sessions[0].emit(CDPSessionEvent.SessionAttached, page);
  await new Promise((r) => setImmediate(r)); // an unhandled rejection would fail the run
  assert.equal(page.sent.length, 1);
});

test('a browser that refuses the attach is still handed back: no rejection, a log line, no override', async () => {
  // launch.mjs awaits this right after the launch; a rejection there would
  // leave a Chromium running that nothing owns.
  for (const broken of [
    (browser) => { browser.target = () => ({ createCDPSession: async () => { throw new Error('Target closed'); } }); },
    (browser) => {
      const { target } = browser;
      browser.target = () => ({
        createCDPSession: async () => {
          const session = await target().createCDPSession();
          session.send = async () => { throw new Error("'Target.setAutoAttach' wasn't found"); };
          return session;
        },
      });
    },
  ]) {
    const logs = [];
    const browser = fakeBrowser();
    broken(browser);
    const applied = await createClientHints({ userAgent: UA, arch: 'x64', read: async () => BRANDS, log: (m) => logs.push(m) })(browser);
    assert.equal(applied, null);
    assert.match(logs.join('\n'), /could not attach to the browser's pages \(.+\)/);
    assert.match(logs.join('\n'), /high-entropy hints stay empty/);
  }
});

test('the brands are read once per process and reused for later browsers', async () => {
  let reads = 0;
  const apply = createClientHints({ userAgent: UA, arch: 'x64', read: async () => { reads++; return BRANDS; } });
  const first = await apply(fakeBrowser());
  const second = await apply(fakeBrowser());
  assert.equal(reads, 1);
  assert.equal(second, first);
});

test('brands that cannot be read: no override, a log line, and the next browser tries again', async () => {
  const logs = [];
  let reads = 0;
  const apply = createClientHints({
    userAgent: UA, arch: 'x64', log: (m) => logs.push(m),
    read: async () => { reads++; if (reads === 1) throw new Error('Navigation timeout'); return BRANDS; },
  });

  const broken = fakeBrowser();
  assert.equal(await apply(broken), null);
  assert.deepEqual(broken.sessions, [], 'nothing is attached without metadata to send');
  assert.match(logs.join('\n'), /Navigation timeout/);
  assert.match(logs.join('\n'), /high-entropy hints stay empty/);

  assert.notEqual(await apply(fakeBrowser()), null, 'a failed read is not cached');
  assert.equal(reads, 2);
});

test('a browser that reports no usable version or brands gets no override', async () => {
  const logs = [];
  const log = (m) => logs.push(m);
  assert.equal(await createClientHints({ userAgent: UA, read: async () => BRANDS, log })(fakeBrowser({ version: 'Chrome' })), null);
  assert.equal(await createClientHints({ userAgent: UA, read: async () => null, log })(fakeBrowser()), null);
  assert.equal(await createClientHints({ userAgent: UA, read: async () => [{ brand: 'HeadlessChrome', version: '156' }], log })(fakeBrowser()), null);
  assert.equal(logs.length, 3);
});
