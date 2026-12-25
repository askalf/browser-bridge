/**
 * browser-bridge launcher — stealth Chromium + proxy-fronted CDP.
 *
 * Stealth here means the browser is a real Chrome that says one consistent
 * thing about itself, not a headless one with its tells patched over in
 * JavaScript. New-headless Chromium already is a real Chrome (plugins,
 * window.chrome, permissions, all native), so the launcher adds no evasion
 * scripts. It sets launch flags for the few things headless mode gets wrong
 * (the user agent's `HeadlessChrome`, a pointer that cannot hover, a screen
 * smaller than the window) and restores the UA client hints the user-agent
 * flag blanks. stealth-score.mjs measures the result from a client's side.
 *
 * Two session models, chosen by BRIDGE_SESSION_MODE:
 *
 *   shared   (default) — one Chromium; every CDP client connects to the same
 *              browser target. Lowest memory; but a client's browser.close()
 *              or target enumeration reaches every other client's pages. The
 *              idle reaper reclaims tabs leaked by clients that die.
 *
 *   isolated — a session broker gives each connection its OWN stealth Chromium
 *              (see session-broker.mjs). Hard isolation: no client sees or
 *              closes another's targets, and browser.close() only kills that
 *              client's session. Named ?session= sessions are reused across
 *              reconnects; keyless connections are ephemeral. Higher memory /
 *              per-session launch latency, capped by BRIDGE_MAX_SESSIONS.
 *
 * Both modes front CDP with the same cdp-proxy (token auth, hostname connect,
 * root-path resolve) and serve /healthz + /metrics on the internal health port.
 *
 * Env (shared with both modes unless noted):
 *   BRIDGE_SESSION_MODE         — 'shared' (default) | 'isolated'.
 *   BRIDGE_MAX_SESSIONS         — isolated: concurrent-session cap. Default 20.
 *   BRIDGE_SESSION_IDLE_MS      — isolated: reap a session this long after its
 *                                 last connection closes. Default 300000 (5m).
 *   PUPPETEER_EXECUTABLE_PATH   — Chromium binary. Default /usr/bin/chromium.
 *   HTTPS_PROXY / HTTP_PROXY    — upstream proxy (VPN / residential egress).
 *                                 http://host:port, or http://user:pass@host:port
 *                                 for an authenticated proxy — credentials are
 *                                 served by a loopback relay, since Chromium
 *                                 cannot authenticate to a proxy itself.
 *   PROXY_FALLBACK              — 'off' (default) | 'direct'. What to do when
 *                                 the upstream proxy is unreachable: fail, or
 *                                 egress straight out of the container. See
 *                                 the failover note in proxy-auth-relay.mjs —
 *                                 'direct' trades an outage for a changed exit
 *                                 address, which is not always the better deal.
 *   PROXY_CONNECT_TIMEOUT_MS    — treat the upstream as unreachable after this
 *                                 long without a TCP connection. Default 8000.
 *   CDP_ALLOWED_ORIGIN          — allowed CDP websocket Origin values.
 *   BRIDGE_TOKEN                — shared secret; when set every CDP request /
 *                                 WebSocket must present it.
 *   BRIDGE_ALLOW_HOSTNAMES      — accept DNS-name Host headers without a token.
 *   BRIDGE_HEALTH_PORT          — health/metrics port. Default 9224.
 *   BRIDGE_REAP_INTERVAL_MS     — reaper cadence. Default 30000.
 *   BRIDGE_BLANK_TTL_MS         — shared: idle about:blank tab TTL. Default 120000.
 *   BRIDGE_MAX_IDLE_MS          — shared: reap any page idle this long. Default
 *                                 900000 (15m), measured from last navigation.
 *   BRIDGE_MAX_PAGES            — shared: hard page-count cap. Default 25.
 *   BROWSER_SESSION_ID          : ignored. It seeded a pick from a pool of
 *                                 user agents; there is one user agent now
 *                                 (see ua.mjs).
 */

import http from 'node:http';
import puppeteer from 'puppeteer-core';
import { createCdpProxy } from './cdp-proxy.mjs';
import { createSessionBroker } from './session-broker.mjs';
import { detectChromeMajor, buildUserAgent } from './ua.mjs';
import { createClientHints } from './client-hints.mjs';
import { buildLaunchOptions, envInt, envFlag, makeIsolatedLauncher, exitOnListenFailure } from './launch-opts.mjs';
import { clearStaleSingletonLock } from './profile-lock.mjs';
import { parseProxyUrl, startAuthRelay } from './proxy-auth-relay.mjs';

// One user agent: Chrome on Linux, which is what this is. The major comes from
// the installed Chromium (see ua.mjs), never from a constant, so the advertised
// version can't drift from the browser that renders the page.
const CHROME_PATH = process.env.PUPPETEER_EXECUTABLE_PATH ?? '/usr/bin/chromium';
const CHROME_MAJOR = detectChromeMajor(CHROME_PATH);
const USER_AGENT = buildUserAgent(CHROME_MAJOR);
if (process.env.BROWSER_SESSION_ID) {
  // Say so rather than let a deployment believe the seed still picks something.
  console.log('[browser-bridge] BROWSER_SESSION_ID ignored: every session presents the same user agent (Chrome on Linux)');
}

// Restores the UA client hints that --user-agent blanks, on every page of
// every browser this process launches (see client-hints.mjs).
const applyClientHints = createClientHints({
  userAgent: USER_AGENT,
  log: (msg) => console.log(`[browser-bridge] ${msg}`),
});
const launchBrowser = async (opts) => {
  const browser = await puppeteer.launch(opts);
  await applyClientHints(browser);
  return browser;
};

// Shared-mode profile. The image creates and chowns this for the `browser`
// user; mount a volume here to persist it. Passed as puppeteer's
// `userDataDir` option, never as an arg — see launch-opts.mjs.
const SHARED_USER_DATA_DIR = process.env.BRIDGE_USER_DATA_DIR ?? '/home/browser/data';

const INTERNAL_PORT = 9223; // shared mode: chromium binds here (127.0.0.1)
const EXTERNAL_PORT = 9222; // the CDP proxy exposes this on 0.0.0.0

const SESSION_MODE = (process.env.BRIDGE_SESSION_MODE ?? 'shared').toLowerCase();
const ISOLATED = SESSION_MODE === 'isolated';
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN ?? '';
const ALLOW_HOSTNAMES = envFlag('BRIDGE_ALLOW_HOSTNAMES');
const MAX_SESSIONS = envInt('BRIDGE_MAX_SESSIONS', 20);
const SESSION_IDLE_MS = envInt('BRIDGE_SESSION_IDLE_MS', 300000);

// CDP origin lock — restrict the CDP WebSocket Origin to loopback so a
// browser-based page can't drive the CDP via DNS rebinding. Puppeteer /
// Playwright send no Origin header and are unaffected.
const DEFAULT_ALLOWED_ORIGINS = [
  `http://127.0.0.1:${INTERNAL_PORT}`, `http://localhost:${INTERNAL_PORT}`,
  `http://127.0.0.1:${EXTERNAL_PORT}`, `http://localhost:${EXTERNAL_PORT}`,
].join(',');
const ALLOWED_ORIGINS = process.env.CDP_ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGINS;

const HEALTH_PORT = envInt('BRIDGE_HEALTH_PORT', 9224);
const REAP_INTERVAL_MS = envInt('BRIDGE_REAP_INTERVAL_MS', 30000);
const BLANK_TTL_MS = envInt('BRIDGE_BLANK_TTL_MS', 120000);
const MAX_IDLE_MS = envInt('BRIDGE_MAX_IDLE_MS', 900000);
const MAX_PAGES = envInt('BRIDGE_MAX_PAGES', 25);

// Chromium args common to both modes. Per-instance args (debugging port, user
// data dir, user-agent) are appended per launch below.
const COMMON_ARGS = [
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu',
  '--disable-software-rasterizer',
  `--remote-allow-origins=${ALLOWED_ORIGINS}`,
  '--lang=en-US,en',
  // navigator.webdriver is false natively with this off; no script patches it.
  '--disable-blink-features=AutomationControlled',
  // Headless Chromium reports an 800x600 screen whatever the window size, so
  // a 1920x1080 window would be larger than the screen it is on. Give it the
  // screen a maximized 1920x1080 window sits on.
  '--window-size=1920,1080', '--window-position=0,0', '--screen-info={1920x1080}',
  // Headless Chromium has no input device, so `(hover: hover)` and
  // `(pointer: fine)` are false: a desktop browser that says it has no mouse,
  // and one that gets a site's touch styles. These are Blink's own settings
  // (HoverType hover = 2, PointerType fine = 4), applied to every page.
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
  '--disable-features=IsolateOrigins,site-per-process',
  '--enable-features=NetworkService,NetworkServiceInProcess',
  '--enable-webgl', '--enable-accelerated-2d-canvas', '--font-render-hinting=medium',
  // Every launch — including the fresh browser context runPageCheck() opens on
  // each healthcheck tick — otherwise pulls Chromium's own background chatter
  // (GCM, component updates, domain-reliability beacons, Sync) through
  // whatever proxy is wired in. On a metered/residential upstream that's
  // ongoing egress this image never asked for, on nothing it navigated to.
  // --disable-component-update also stops CRLSet (certificate-revocation)
  // updates, since Chromium ships that as a component too — an accepted
  // trade for an ephemeral, trusted-client CDP target; see CHANGELOG.
  '--disable-background-networking', '--disable-component-update',
  '--disable-domain-reliability', '--disable-sync',
  '--no-default-browser-check',
];
// Upstream proxy. Chromium strips credentials out of --proxy-server and has no
// flag to supply them, so when the URL carries a user:pass we stand up a
// loopback relay that adds Proxy-Authorization and point Chromium at that
// instead. See proxy-auth-relay.mjs for why this rather than page.authenticate().
const HTTP_PROXY = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
// What happens when the upstream proxy cannot be reached. Off by default: for
// a residential/VPN route the exit address IS the feature, so quietly leaving
// by the container's own IP can be worse than not leaving at all. Only the
// deployment knows which, so only the deployment turns it on.
const PROXY_FALLBACK = (process.env.PROXY_FALLBACK || 'off').trim().toLowerCase();
const PROXY_CONNECT_TIMEOUT_MS = envInt('PROXY_CONNECT_TIMEOUT_MS', 8000);
let authRelay = null;
// Counts failovers so a degraded egress shows up in /metrics rather than only
// in the logs, where nothing is watching.
let proxyFallbacks = 0;
if (HTTP_PROXY) {
  const upstream = parseProxyUrl(HTTP_PROXY);
  let proxyArg = upstream.proxyArg;
  if (upstream.hasCredentials) {
    authRelay = await startAuthRelay({
      ...upstream,
      fallback: PROXY_FALLBACK,
      connectTimeoutMs: PROXY_CONNECT_TIMEOUT_MS,
      log: (msg) => console.log(`[browser-bridge] proxy-auth-relay: ${msg}`),
      onEvent: (event) => { if (event === 'fallback-open') proxyFallbacks++; },
    });
    proxyArg = authRelay.url;
    console.log(`[browser-bridge] proxy auth relay on ${authRelay.url} -> ${upstream.redacted}`);
    console.log(`[browser-bridge] upstream-unreachable policy: ${PROXY_FALLBACK === 'direct' ? 'fall back to DIRECT egress' : 'fail (set PROXY_FALLBACK=direct to change)'}`);
  } else if (PROXY_FALLBACK === 'direct') {
    // Without credentials there is no relay in the path — Chromium talks to
    // the proxy itself, and nothing of ours is positioned to retry. Say so
    // rather than letting the operator believe failover is armed.
    console.log('[browser-bridge] PROXY_FALLBACK=direct ignored: it needs the auth relay, which only runs for a credentialed proxy URL');
  }
  COMMON_ARGS.push(`--proxy-server=${proxyArg}`);
  // Redacted: HTTPS_PROXY may carry a password and this line lands in the
  // container logs.
  console.log(`[browser-bridge] routing through proxy: ${upstream.redacted}`);
}

console.log(`[browser-bridge] session mode: ${ISOLATED ? 'isolated (process-per-session)' : 'shared'}`);
console.log(`[browser-bridge] CDP allowed origins: ${ALLOWED_ORIGINS}`);

// ── Shared metrics + proxy event wiring ─────────────────────────────
const metrics = {
  startedAt: Date.now(),
  navCount: 0, pagesCreated: 0, pagesReaped: 0, healthChecks: 0, lastReapAt: 0,
  authFailures: 0, hostBlocked: 0, cdpConnectionsTotal: 0, cdpConnectionsActive: 0,
  sessionsCreatedTotal: 0, sessionsRejected: 0,
};
const proxyOnEvent = (event) => {
  if (event === 'auth-failure') metrics.authFailures++;
  else if (event === 'host-blocked') metrics.hostBlocked++;
  else if (event === 'ws-open') { metrics.cdpConnectionsTotal++; metrics.cdpConnectionsActive++; }
  else if (event === 'ws-close') metrics.cdpConnectionsActive = Math.max(0, metrics.cdpConnectionsActive - 1);
};
const plog = (msg) => console.log(`[browser-bridge] cdp-proxy: ${msg}`);

// Filled in by whichever runtime we start. getHealth() returns { ok, pageCheck,
// pagesOpen }; snapshotMetrics() returns the mode-specific /metrics fields;
// reap()/heartbeat()/teardown() are the per-mode lifecycle hooks.
let cdpProxy;
let getHealth = async () => ({ ok: false, pageCheck: 'unknown', pagesOpen: 0 });
let snapshotMetrics = () => ({});
let reap = async () => {};
let heartbeat = async () => {};
let teardown = async () => {};

if (ISOLATED) {
  await startIsolated();
} else {
  await startShared();
}

// ── Common scaffolding (proxy listen, reaper, health/metrics, heartbeat) ──
exitOnListenFailure(cdpProxy, 'CDP proxy');
cdpProxy.listen(EXTERNAL_PORT, '0.0.0.0', () => {
  const authMode = BRIDGE_TOKEN
    ? 'token required'
    : `open${ALLOW_HOSTNAMES ? ', hostname Hosts allowed' : ''} (set BRIDGE_TOKEN to require auth)`;
  console.log(`[browser-bridge] CDP proxy on 0.0.0.0:${EXTERNAL_PORT} — auth: ${authMode}`);
});

const reaperTimer = setInterval(() => {
  reap().catch((e) => console.error('[browser-bridge] reaper error:', e?.message || e));
}, REAP_INTERVAL_MS);

const healthServer = http.createServer(async (req, res) => {
  if (req.url === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      uptimeSec: Math.round((Date.now() - metrics.startedAt) / 1000),
      mode: ISOLATED ? 'isolated' : 'shared',
      navCount: metrics.navCount,
      pagesReaped: metrics.pagesReaped,
      healthChecks: metrics.healthChecks,
      lastReapAt: metrics.lastReapAt,
      authFailures: metrics.authFailures,
      hostBlocked: metrics.hostBlocked,
      cdpConnectionsTotal: metrics.cdpConnectionsTotal,
      cdpConnectionsActive: metrics.cdpConnectionsActive,
      egress: authRelay ? authRelay.egressStatus() : 'direct',
      proxyFallbacks,
      ...snapshotMetrics(),
    }));
    return;
  }
  metrics.healthChecks++;
  const h = await getHealth();
  // `egress` is reported, never gated on. A container that has failed over is
  // still doing its job, and 503-ing here would hand it to autoheal and to any
  // deploy that health-gates a rollout — turning a degraded browser into a
  // restart loop. Degradation belongs in the payload, not in the status code.
  const egress = authRelay ? authRelay.egressStatus() : 'direct';
  res.writeHead(h.ok ? 200 : 503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: h.ok,
    connected: h.ok,
    pageCheck: h.pageCheck,
    pagesOpen: h.pagesOpen,
    egress,
    degraded: Boolean(authRelay) && egress !== 'upstream',
  }));
});
exitOnListenFailure(healthServer, 'health server');
healthServer.listen(HEALTH_PORT, '127.0.0.1', () => {
  console.log(`[browser-bridge] health/metrics on http://127.0.0.1:${HEALTH_PORT}/healthz (+ /metrics)`);
});

const shutdown = async (signal) => {
  console.log(`[browser-bridge] ${signal} received, shutting down...`);
  clearInterval(reaperTimer);
  try { healthServer.close(); } catch { /* already closed */ }
  try { cdpProxy.close(); } catch { /* already closed */ }
  try { authRelay?.server.close(); } catch { /* already closed */ }
  try { await teardown(); } catch (err) { console.error('[browser-bridge] teardown error:', err.message); }
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Heartbeat every 60s so log scrapers can confirm liveness.
setInterval(() => { heartbeat().catch(() => {}); }, 60_000).unref();

// ════════════════════════════════════════════════════════════════════
// SHARED runtime — one Chromium, fronted directly by the proxy.
// ════════════════════════════════════════════════════════════════════
async function startShared() {
  const opts = buildLaunchOptions({
    chromePath: CHROME_PATH,
    commonArgs: COMMON_ARGS,
    debugPort: INTERNAL_PORT,
    userDataDir: SHARED_USER_DATA_DIR,
    userAgent: USER_AGENT,
  });
  console.log('[browser-bridge] launching stealth Chromium...');
  console.log(`[browser-bridge] Chromium major: ${CHROME_MAJOR} (the user agent tracks the real browser)`);
  console.log(`[browser-bridge] UA: ${USER_AGENT}`);
  console.log(`[browser-bridge] profile: ${SHARED_USER_DATA_DIR}`);

  // A profile on a volume outlives the container, and a container is killed
  // rather than shut down, so Chromium's singleton lock survives naming a
  // hostname that no longer exists and every later launch is refused. Clear it
  // before launching, not after a failure — the failure is fatal to startup.
  clearStaleSingletonLock(SHARED_USER_DATA_DIR, {
    log: (msg) => console.log(`[browser-bridge] ${msg}`),
  });

  let browser;
  try {
    browser = await launchBrowser(opts);
    console.log('[browser-bridge] stealth Chromium running');
    console.log(`[browser-bridge] CDP (external): ws://0.0.0.0:${EXTERNAL_PORT}/... (via cdp-proxy)`);
  } catch (err) {
    console.error('[browser-bridge] failed to launch:', err.message);
    process.exit(1);
  }

  // Target tracking — use the Target object as the map key (puppeteer emits
  // the same instance for created/changed/destroyed).
  const targets = new Map(); // Target -> { createdAt, lastActivity, url }
  browser.on('targetcreated', (t) => {
    try {
      if (t.type() !== 'page') return;
      const now = Date.now();
      targets.set(t, { createdAt: now, lastActivity: now, url: t.url() });
      metrics.pagesCreated++;
    } catch { /* target gone */ }
  });
  browser.on('targetchanged', (t) => {
    try {
      if (t.type() !== 'page') return;
      const now = Date.now();
      const rec = targets.get(t) || { createdAt: now };
      rec.url = t.url();
      rec.lastActivity = now;
      targets.set(t, rec);
      if (rec.url && rec.url !== 'about:blank') {
        metrics.navCount++;
        console.log(`[browser-bridge] nav -> ${rec.url}`);
      }
    } catch { /* target gone */ }
  });
  browser.on('targetdestroyed', (t) => { targets.delete(t); });

  cdpProxy = createCdpProxy({
    internalPort: INTERNAL_PORT, externalPort: EXTERNAL_PORT,
    token: BRIDGE_TOKEN, allowHostnames: ALLOW_HOSTNAMES,
    onEvent: proxyOnEvent, log: plog,
  });

  // Reaper — reclaim leaked / abandoned pages.
  reap = async () => {
    const now = Date.now();
    const idleOf = (page) => {
      try { const rec = targets.get(page.target()); if (rec) return now - (rec.lastActivity ?? rec.createdAt); } catch { /* no target */ }
      return 0;
    };
    const live = (await browser.pages()).filter((p) => !p.isClosed?.());
    for (const page of live) {
      const url = page.url();
      const idle = idleOf(page);
      const isBlank = !url || url === 'about:blank';
      if ((isBlank && idle > BLANK_TTL_MS) || (idle > MAX_IDLE_MS)) {
        await page.close().catch(() => {});
        metrics.pagesReaped++;
        console.log(`[browser-bridge] reaped page (idle=${Math.round(idle / 1000)}s, url=${url || 'about:blank'})`);
      }
    }
    const remaining = (await browser.pages()).filter((p) => !p.isClosed?.());
    if (remaining.length > MAX_PAGES) {
      const sorted = remaining.map((p) => ({ p, idle: idleOf(p) })).sort((a, b) => b.idle - a.idle);
      const excess = sorted.slice(0, remaining.length - MAX_PAGES);
      for (const { p } of excess) { await p.close().catch(() => {}); metrics.pagesReaped++; }
      console.log(`[browser-bridge] page cap ${MAX_PAGES} exceeded — reaped ${excess.length} most-idle`);
    }
    metrics.lastReapAt = now;
  };

  // Health — deep page-load check refreshed at most every 60s.
  let healthCache = { at: 0, pageCheck: 'unknown' };
  const runPageCheck = async () => {
    let ctx;
    try {
      ctx = await browser.createBrowserContext();
      const p = await ctx.newPage();
      const r = await Promise.race([
        p.evaluate(() => 1 + 1),
        new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), 4000)),
      ]);
      await ctx.close().catch(() => {});
      return r === 2 ? 'ok' : 'degraded';
    } catch {
      if (ctx) await ctx.close().catch(() => {});
      return 'degraded';
    }
  };
  getHealth = async () => {
    const connected = browser.connected;
    const now = Date.now();
    if (connected && now - healthCache.at > 60000) healthCache = { at: now, pageCheck: await runPageCheck() };
    return { ok: connected, pageCheck: connected ? healthCache.pageCheck : 'down', pagesOpen: targets.size };
  };

  snapshotMetrics = () => ({ pagesOpen: targets.size, pagesCreated: metrics.pagesCreated });

  heartbeat = async () => {
    try {
      await browser.pages();
      console.log(`[browser-bridge] alive — ${targets.size} page(s), ${metrics.navCount} nav, ${metrics.pagesReaped} reaped`);
    } catch {
      console.error('[browser-bridge] browser disconnected, exiting');
      process.exit(1);
    }
  };

  teardown = async () => { await browser.close(); };
}

// ════════════════════════════════════════════════════════════════════
// ISOLATED runtime — a broker gives each connection its own Chromium.
// ════════════════════════════════════════════════════════════════════
async function startIsolated() {
  const launch = makeIsolatedLauncher({
    launchBrowser,
    optionsFor: (key, userDataDir) => buildLaunchOptions({
      chromePath: CHROME_PATH,
      commonArgs: COMMON_ARGS,
      debugPort: 0,
      userDataDir,
      userAgent: USER_AGENT,
    }),
  });

  const broker = createSessionBroker({
    launch, maxSessions: MAX_SESSIONS, idleTtlMs: SESSION_IDLE_MS,
    onEvent: (event) => {
      if (event === 'session-created') metrics.sessionsCreatedTotal++;
      else if (event === 'session-rejected') metrics.sessionsRejected++;
    },
    log: (msg) => console.log(`[browser-bridge] broker: ${msg}`),
  });

  console.log(`[browser-bridge] session broker ready — max ${MAX_SESSIONS} sessions, idle TTL ${Math.round(SESSION_IDLE_MS / 1000)}s`);
  console.log(`[browser-bridge] CDP (external): ws://0.0.0.0:${EXTERNAL_PORT}/?session=<key> (via cdp-proxy)`);

  cdpProxy = createCdpProxy({
    externalPort: EXTERNAL_PORT, token: BRIDGE_TOKEN, allowHostnames: ALLOW_HOSTNAMES,
    broker, onEvent: proxyOnEvent, log: plog,
  });

  reap = async () => { await broker.reap(); metrics.lastReapAt = Date.now(); };

  // Health — a broker is healthy if it can still launch a browser. The probe
  // spins up a throwaway session, so refresh it slowly (5m) to bound cost.
  let healthCache = { at: 0, pageCheck: 'unknown' };
  getHealth = async () => {
    const now = Date.now();
    if (now - healthCache.at > 300000) healthCache = { at: now, pageCheck: await broker.probe() };
    // 'saturated' (every session slot in use) is healthy: a busy bridge is
    // not a broken one, and restarting it would drop every live session.
    const ok = healthCache.pageCheck !== 'degraded';
    return { ok, pageCheck: healthCache.pageCheck, pagesOpen: broker.stats().sessionsActive };
  };

  snapshotMetrics = () => {
    const s = broker.stats();
    return {
      sessionsActive: s.sessionsActive,
      sessionsReferenced: s.sessionsReferenced,
      sessionsCreatedTotal: s.sessionsCreatedTotal,
      sessionsRejected: metrics.sessionsRejected,
      maxSessions: s.maxSessions,
    };
  };

  heartbeat = async () => {
    const s = broker.stats();
    console.log(`[browser-bridge] alive — ${s.sessionsActive} session(s), ${s.sessionsCreatedTotal} created, ${metrics.pagesReaped} reaped`);
  };

  teardown = async () => { await broker.disposeAll(); };
}
