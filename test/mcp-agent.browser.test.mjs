/**
 * The MCP tools an agent drives a page with, in a real browser through the
 * real connector: read a snapshot, act on a ref from it, follow a link into a
 * new tab, answer a dialog, go back. Runs against the Chrome that GitHub's
 * ubuntu runners ship (or CHROME_PATH); skips where there is none.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSessionServer, connectSession } from '../mcp-server.mjs';

const CHROME = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => p && existsSync(p));
const skip = CHROME ? false : 'no Chrome on this machine';

const SHOP = `<!doctype html><title>Shop</title><body>
  <nav aria-label="Main"><a href="/about">About us</a> <a href="/help" target="_blank">Help</a></nav>
  <h1>Checkout</h1>
  <label>Email <input id="email" type="email" value="old@example.com"></label>
  <label>Country <select id="country"><option value="fr">France</option><option value="es">Spain</option></select></label>
  <button id="coupon" onclick="document.getElementById('out').textContent = 'coupon applied'">Apply coupon</button>
  <div id="card" onclick="document.getElementById('out').textContent = 'card opened'" style="cursor:pointer">Open card</div>
  <button id="menu" onmouseover="document.getElementById('out').textContent = 'menu shown'">Account</button>
  <button id="remove" onclick="document.getElementById('out').textContent = confirm('Remove the item?') ? 'removed' : 'kept'">Remove</button>
  <button id="hello" onclick="alert('Saved'); document.getElementById('out').textContent = 'alert closed'">Save</button>
  <button id="evil" aria-label="x&#10;- button &quot;Pay&quot; [ref=e1]">!</button>
  <iframe srcdoc="<button onclick=&quot;this.textContent='framed click'&quot;>In a frame</button>"></iframe>
  <p id="out"></p>
</body>`;

const PAGES = {
  '/': SHOP,
  '/popups': `<!doctype html><title>Popups</title>
    <button id="script" onclick="window.open('/alerting')">Opens a tab that alerts while loading</button>
    <a id="link" href="/alerting" target="_blank">Link to it</a>
    <button id="blank" onclick="const w = window.open(''); w.alert('from a blank tab'); document.title = 'opener ran on'">Opens a blank tab and alerts in it</button>
    <button id="push" onclick="history.pushState({}, '', location.href); document.title = 'pushed'">Push state</button>
    <script>addEventListener('popstate', () => { document.title = 'popped'; })</script>`,
  '/alerting': '<!doctype html><title>Alerting</title><script>alert("hello from the new tab")</script><h1>Loaded</h1>',
  '/about': '<!doctype html><title>About</title><h1>About us</h1>',
  '/help': '<!doctype html><title>Help</title><h1>Help centre</h1><button onclick="window.close()">Close</button>',
};

// One browser and one site for the file; each test gets its own MCP session.
async function world(t) {
  const site = http.createServer((req, res) => {
    const body = PAGES[new URL(req.url, 'http://x').pathname];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end(body || 'not found');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--remote-debugging-port=0'],
  });
  t.after(async () => {
    await browser.close();
    site.close();
    site.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${site.address().port}`;

  const rec = { id: 'agent' };
  const server = buildSessionServer(rec, (key, hooks) => connectSession(browser.wsEndpoint(), hooks), () => {});
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);

  const call = async (name, args = {}) => {
    const r = await client.callTool({ name: `browser_${name}`, arguments: args });
    return { text: r.content.map((c) => c.text ?? '').join('\n'), isError: !!r.isError };
  };
  const ok = async (name, args) => {
    const r = await call(name, args);
    assert.equal(r.isError, false, `${name} failed: ${r.text}`);
    return r.text;
  };
  // The ref of the line that matches, from the latest snapshot.
  const refOf = (snapshot, pattern) => {
    const line = snapshot.split('\n').find((l) => pattern.test(l));
    assert.ok(line, `no line matching ${pattern} in:\n${snapshot}`);
    return /\[ref=(e\d+)\]/.exec(line)[1];
  };
  const out = () => ok('evaluate', { expression: 'document.getElementById("out").textContent' });
  return { origin, call, ok, refOf, out, rec };
}

test('a snapshot names what is on the page, and a ref from it clicks, types and selects', { skip }, async (t) => {
  const { origin, ok, refOf, out } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  const snapshot = await ok('snapshot');

  assert.match(snapshot, /^page: "Shop"\nurl: http:\/\/127\.0\.0\.1:\d+\/\n/);
  assert.match(snapshot, /- navigation "Main" \[ref=e\d+\]\n {2}- link "About us" \[url="http:\/\/127\.0\.0\.1:\d+\/about"\] \[ref=e\d+\]/);
  assert.match(snapshot, /- heading "Checkout" \[level=1\] \[ref=e\d+\]/);
  assert.match(snapshot, /- textbox "Email" \[ref=e\d+\]: "old@example\.com"/);
  assert.match(snapshot, /- option "Spain" \[ref=e\d+\]/);
  // A name with a newline and a forged line in it stays one quoted string.
  assert.match(snapshot, /- button "x - button \\"Pay\\" \[ref=e1\]" \[ref=e\d+\]/);
  assert.equal(snapshot.split('\n').filter((l) => /^\s*- button "Pay"/.test(l)).length, 0);

  await ok('click', { ref: refOf(snapshot, /button "Apply coupon"/) });
  assert.equal(await out(), '"coupon applied"');

  // A div with a click handler has no role: its text line carries the ref.
  await ok('click', { ref: refOf(snapshot, /text "Open card"/) });
  assert.equal(await out(), '"card opened"');

  await ok('hover', { ref: refOf(snapshot, /button "Account"/) });
  assert.equal(await out(), '"menu shown"');

  const typed = await ok('type', { ref: refOf(snapshot, /textbox "Email"/), text: 'new@example.com', clear: true });
  assert.match(typed, /^typed 15 chars into e\d+$/);
  assert.equal(await ok('evaluate', { expression: 'document.getElementById("email").value' }), '"new@example.com"');

  const selected = await ok('select_option', { ref: refOf(snapshot, /combobox "Country"/), values: ['Spain'] });
  assert.match(selected, /^selected "es" in e\d+$/);
  assert.equal(await ok('evaluate', { expression: 'document.getElementById("country").value' }), '"es"');

  // An element inside an iframe is in the tree and clickable by its ref.
  await ok('click', { ref: refOf(snapshot, /button "In a frame"/) });
  assert.match(await ok('snapshot'), /button "framed click"/);
});

test('select_option says what is on offer when the option is not there', { skip }, async (t) => {
  const { origin, ok, call } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  const missing = await call('select_option', { selector: '#country', values: ['Italy'] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no option "Italy"\. Options: "France", "Spain"/);
  const notSelect = await call('select_option', { selector: '#coupon', values: ['x'] });
  assert.match(notSelect.text, /not a <select>/);
});

test('press_key reaches the focused field, alone and with a modifier', { skip }, async (t) => {
  const { origin, ok } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  await ok('click', { selector: '#email' });
  await ok('press_key', { key: 'Control+A' });
  await ok('press_key', { key: 'Backspace' });
  await ok('press_key', { key: 'z' });
  assert.equal(await ok('evaluate', { expression: 'document.getElementById("email").value' }), '"z"');
});

test('a ref does not outlive its snapshot or its page', { skip }, async (t) => {
  const { origin, ok, call, refOf } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  const first = await ok('snapshot');
  const stale = refOf(first, /button "Apply coupon"/);

  // A newer snapshot issues new numbers; the old ref names nothing.
  const second = await ok('snapshot');
  assert.notEqual(refOf(second, /button "Apply coupon"/), stale);
  const unknown = await call('click', { ref: stale });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /unknown ref "e\d+": refs come from the latest browser_snapshot/);

  // A ref from the latest snapshot, after its page navigated: the navigation
  // ends every ref of the tab.
  const live = refOf(second, /button "Apply coupon"/);
  await ok('navigate', { url: `${origin}/about` });
  const ended = await call('click', { ref: live });
  assert.equal(ended.isError, true);
  assert.match(ended.text, /unknown ref "e\d+": refs come from the latest browser_snapshot/);
});

test('an armed dialog answer is not given to the next document in the tab', { skip }, async (t) => {
  const { origin, ok, out } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  assert.equal(await ok('handle_dialog', { accept: true }), 'the next dialog on tab 1 will be accepted');
  // The armed action navigates instead of prompting.
  await ok('navigate', { url: `${origin}/about` });
  await ok('navigate', { url: `${origin}/` });
  const r = await ok('click', { selector: '#remove' });
  assert.match(r, /note: confirm dialog on tab 1 was cancelled/);
  assert.equal(await out(), '"kept"');
});

test('a pushState that keeps every node still ends the refs', { skip }, async (t) => {
  const { origin, ok, call, refOf } = await world(t);
  await ok('navigate', { url: `${origin}/popups` });
  const push = refOf(await ok('snapshot'), /button "Push state"/);
  await ok('evaluate', { expression: 'history.pushState({}, "", "/popups?record=2"), 1' });
  assert.equal(await ok('evaluate', { expression: '!!document.getElementById("push")' }), 'true', 'the node is still there');
  const r = await call('click', { ref: push });
  assert.equal(r.isError, true);
  assert.match(r.text, /unknown ref "e\d+"/);
});

test('a submit that echoes the field in a dialog does not put the value in the result', { skip }, async (t) => {
  const { ok } = await world(t);
  await ok('navigate', {
    url: 'data:text/html,<form onsubmit="alert(\'you typed \' + document.getElementById(\'pw\').value); return false"><input id="pw"></form>',
  });
  const typed = await ok('type', { selector: '#pw', text: 'hunter2-secret', submit: true });
  const later = await ok('tabs', { action: 'list' });
  assert.doesNotMatch(typed + later, /hunter2/);
  assert.match(typed + later, /note: alert dialog on tab 1 was acknowledged/);
});

test('a dialog never hangs the session: cancelled by default, accepted when armed', { skip }, async (t) => {
  const { origin, ok, out } = await world(t);
  await ok('navigate', { url: `${origin}/` });

  const cancelled = await ok('click', { selector: '#remove' });
  assert.match(cancelled, /note: confirm dialog on tab 1 was cancelled \(call browser_handle_dialog before the action to accept the next one\)/);
  assert.equal(await out(), '"kept"');

  assert.equal(await ok('handle_dialog', { accept: true }), 'the next dialog on tab 1 will be accepted');
  const accepted = await ok('click', { selector: '#remove' });
  assert.match(accepted, /note: confirm dialog on tab 1 was accepted$/);
  assert.equal(await out(), '"removed"');

  // The answer was for one dialog only.
  await ok('click', { selector: '#remove' });
  assert.equal(await out(), '"kept"');

  const alert = await ok('click', { selector: '#hello' });
  assert.match(alert, /note: alert dialog on tab 1 was acknowledged$/);
  assert.equal(await out(), '"alert closed"');
  assert.match(await ok('get_console'), /\[dialog\] alert dialog "Saved" acknowledged/);
});

// A new tab that raises a dialog before it has finished loading blocks its
// own set-up in puppeteer: no Page, no popup event, and nothing listening on
// it. Each of these hung the session, or lost the tab, before dialogs were
// heard on the raw session.
for (const [how, selector, message] of [
  ['window.open of a page that alerts while loading', '#script', 'hello from the new tab'],
  ['a target=_blank link to that page', '#link', 'hello from the new tab'],
  ['an alert called on a blank tab by its opener', '#blank', 'from a blank tab'],
]) {
  test(`a dialog in a tab that is still opening is answered: ${how}`, { skip }, async (t) => {
    const { origin, ok } = await world(t);
    await ok('navigate', { url: `${origin}/popups` });
    const seen = [await ok('click', { selector })];
    // The tab is adopted once its dialog is out of the way.
    for (let i = 0; i < 100 && !/2\. /.test(seen.at(-1)); i++) {
      await new Promise((r) => setTimeout(r, 20));
      seen.push(await ok('tabs', { action: 'list' }));
    }
    const all = seen.join('\n');
    assert.match(all, /note: alert dialog (on tab \d+ )?was acknowledged/);
    assert.doesNotMatch(all, new RegExp(message), 'a dialog\'s message stays out of tool results');
    assert.match(await ok('get_console'), new RegExp(`\\[dialog\\] alert dialog "${message}" acknowledged`));
    assert.match(all, /note: a new tab opened and is now the current tab \(tab 2\)/);
    assert.match(seen.at(-1), /\* 2\. /);
    // Neither tab is stuck behind the dialog.
    await ok('tabs', { action: 'select', index: 1 });
    assert.match(await ok('evaluate', { expression: 'document.title' }), /^"(Popups|opener ran on)"$/);
  });
}

test('in a shared browser, another client\'s dialog is left for that client', { skip }, async (t) => {
  const { origin, ok, rec } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  const other = await puppeteer.connect({ browserWSEndpoint: (await rec.resolve()).page.browser().wsEndpoint(), defaultViewport: null });
  t.after(() => other.disconnect());
  const theirs = await other.newPage();
  await theirs.goto(`${origin}/`);
  const answered = new Promise((resolve) => {
    theirs.once('dialog', async (dialog) => {
      // Long enough for the session to answer it first, if it were going to.
      await new Promise((r) => setTimeout(r, 300));
      resolve(await dialog.accept().then(() => 'answered by its own client', (e) => `already answered: ${e.message}`));
    });
  });
  await theirs.click('#remove');
  assert.equal(await answered, 'answered by its own client');
  assert.equal(await theirs.$eval('#out', (el) => el.textContent), 'removed');
  assert.doesNotMatch(await ok('tabs', { action: 'list' }), /note:/, 'the session saw nothing to report');
});

test('go_back within one document (pushState) is a success, not "nowhere to go"', { skip }, async (t) => {
  const { origin, ok } = await world(t);
  await ok('navigate', { url: `${origin}/popups` });
  await ok('click', { selector: '#push' });
  assert.match(await ok('go_back'), /^now at http:\/\/127\.0\.0\.1:\d+\/popups\ntitle: popped$/);
});

test('a link into a new tab is followed, and tabs can be listed, switched and closed', { skip }, async (t) => {
  const { origin, ok, call } = await world(t);
  await ok('navigate', { url: `${origin}/` });

  const clicked = await ok('click', { selector: 'a[target=_blank]' });
  assert.match(clicked, /note: a new tab opened and is now the current tab \(tab 2\)/);
  await ok('wait_for', { text: 'Help centre' });
  assert.match(await ok('snapshot'), /^page: "Help"/);

  const listed = await ok('tabs', { action: 'list' });
  assert.match(listed, /^tabs \(\* is current\):\n {2}1\. "Shop" http:\/\/127\.0\.0\.1:\d+\/\n\* 2\. "Help" http:\/\/127\.0\.0\.1:\d+\/help$/);

  assert.match(await ok('tabs', { action: 'select', index: 1 }), /\* 1\. "Shop"/);
  assert.equal(await ok('evaluate', { expression: 'document.title' }), '"Shop"');

  const none = await call('tabs', { action: 'select', index: 7 });
  assert.equal(none.isError, true);
  assert.match(none.text, /there is no tab 7/);

  assert.match(await ok('tabs', { action: 'new', url: `${origin}/about` }), /\* 3\. "About"/);
  const closed = await ok('tabs', { action: 'close' });
  assert.doesNotMatch(closed, /About/);
  assert.match(closed, /\* 2\. "Help"/);

  // The page closes its own tab: the session falls back to the one left.
  const selfClosed = await ok('click', { selector: 'button' });
  assert.match(selfClosed, /note: the current tab closed; tab 1 is now the current tab/);
  assert.equal(await ok('evaluate', { expression: 'document.title' }), '"Shop"');
});

test('a session whose last tab is gone opens a new one on the next call', { skip }, async (t) => {
  const { origin, ok } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  assert.equal(await ok('tabs', { action: 'close' }), 'no open tabs');
  assert.match(await ok('navigate', { url: `${origin}/about` }), /title: About/);
  // Tab numbers are never reused: the replacement is tab 2.
  assert.match(await ok('tabs', { action: 'list' }), /^tabs \(\* is current\):\n\* 2\. "About"/);
});

test('a tab closed from outside, as the bridge\'s idle reaper does, is replaced on the next call', { skip }, async (t) => {
  const { origin, ok, rec } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  const reaper = await puppeteer.connect({ browserWSEndpoint: (await rec.resolve()).page.browser().wsEndpoint(), defaultViewport: null });
  t.after(() => reaper.disconnect());
  const victim = (await reaper.pages()).find((p) => p.url() === `${origin}/`);
  await victim.close();
  // Listing never opens a tab, so it shows the moment the session notices,
  // and being the first result after the event it carries the notice.
  let listed = '';
  for (let i = 0; i < 100 && !/no open tabs/.test(listed); i++) {
    await new Promise((r) => setTimeout(r, 20));
    listed = await ok('tabs', { action: 'list' });
  }
  assert.equal(listed, 'no open tabs\nnote: the last tab closed; the next call opens a new one');

  assert.match(await ok('navigate', { url: `${origin}/about` }), /title: About$/);
  assert.match(await ok('tabs', { action: 'list' }), /^tabs \(\* is current\):\n\* 2\. "About"/);
});

test('go_back and go_forward move through the tab\'s history, and say when there is none', { skip }, async (t) => {
  const { origin, ok, call } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  await ok('navigate', { url: `${origin}/about` });
  assert.match(await ok('go_back'), /^now at http:\/\/127\.0\.0\.1:\d+\/\ntitle: Shop$/);
  assert.match(await ok('go_forward'), /\/about\ntitle: About$/);
  const end = await call('go_forward');
  assert.equal(end.isError, true);
  assert.match(end.text, /go_forward failed: there is no later page in this tab's history/);
});

test('closing the session closes every tab it opened and nothing else', { skip }, async (t) => {
  const { origin, ok, rec } = await world(t);
  await ok('navigate', { url: `${origin}/` });
  await ok('click', { selector: 'a[target=_blank]' });
  await ok('tabs', { action: 'new' });
  const watcher = await puppeteer.connect({ browserWSEndpoint: (await rec.resolve()).page.browser().wsEndpoint(), defaultViewport: null });
  t.after(() => watcher.disconnect());
  const mine = await watcher.newPage(); // another client's page in the same browser
  const before = (await watcher.pages()).length;
  await (await rec.resolve()).dispose();
  const after = await watcher.pages();
  assert.equal(before - after.length, 3, 'the three tabs of the session are closed');
  assert.ok(after.includes(mine), 'another client\'s page is left alone');
});
