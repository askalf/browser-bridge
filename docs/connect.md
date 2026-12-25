# Connecting to browser-bridge

Back to the [README](../README.md).

## Connect

### Playwright

```ts
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://localhost:9222');
const ctx = browser.contexts()[0] ?? await browser.newContext();
const page = await ctx.newPage();
await page.goto('https://example.com');
console.log(await page.title());
```

### Puppeteer

```ts
import puppeteer from 'puppeteer-core';

const browser = await puppeteer.connect({ browserWSEndpoint: 'ws://localhost:9222' });
```

### With a token

```ts
// The bridge resolves the root path to the browser target server-side,
// so there is no /devtools/browser/<uuid> discovery round-trip.
const browser = await chromium.connectOverCDP('ws://browser:9222/?token=' + process.env.BRIDGE_TOKEN);
```

```bash
curl -s "http://localhost:9222/json/version?token=$BRIDGE_TOKEN"
curl -s -H "X-Bridge-Token: $BRIDGE_TOKEN" http://localhost:9222/json/list
```

The token travels as `Authorization: Bearer`, `X-Bridge-Token`, or `?token=`. With a token set you can also connect by DNS or service name; without one, set `BRIDGE_ALLOW_HOSTNAMES=1` to accept hostname `Host` headers on an open bridge and accept the DNS-rebinding trade-off that comes with it.

### Raw CDP

```bash
curl -s http://localhost:9222/json/version | jq -r .webSocketDebuggerUrl
# ws://localhost:9222/devtools/browser/4b3f...
```

```jsonc
{ "id": 1, "method": "Page.navigate", "params": { "url": "https://example.com" } }
```

See the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) reference for the method surface.

### From other Own Your Stack tools

[fieldpass](../policy/) wraps the bridge with an injection firewall and action gate: set `PICKET_CDP` to the bridge's CDP URL. Anything built on Playwright can swap `chromium.launch()` for `chromium.connectOverCDP(process.env.BROWSER_BRIDGE_URL)` so many runs share one bridge. Most MCP browser servers accept a `browserURL`; point it at the bridge.

## Session isolation

By default every client connects to **one** Chromium: cheap, and a client that calls `browser.close()` takes the browser down for everyone. When independent clients share a bridge, set `BRIDGE_SESSION_MODE=isolated` and each connection gets its own stealth Chromium process:

```yaml
services:
  browser:
    image: ghcr.io/askalf/browser-bridge:latest
    environment:
      BRIDGE_SESSION_MODE: isolated
      BRIDGE_MAX_SESSIONS: "20"
    expose: ["9222"]
    shm_size: '512m'
```

```ts
// Ephemeral: a fresh browser for this connection, disposed on disconnect.
await chromium.connectOverCDP('http://browser:9222');

// Named: reused across reconnects until it goes idle, for a long-lived logged-in session.
await puppeteer.connect({ browserWSEndpoint: 'ws://browser:9222/?session=my-login' });
```

No client sees or closes another's targets. Every session launches through the same stealth configuration. The proxy still routes bytes; there is no per-message parsing. Named sessions are reaped after `BRIDGE_SESSION_IDLE_MS` (default 5 min) without a connection. Each session is a Chromium process, so size `BRIDGE_MAX_SESSIONS` to your RAM.

## MCP endpoint

[`mcp-server.mjs`](../mcp-server.mjs) is a thin MCP server that is itself a CDP client of the bridge, so any MCP client can drive a browser with no Puppeteer or CDP code of its own. Seventeen tools over Streamable HTTP.

An agent reads the page with `browser_snapshot`, then acts on a ref from it:

```
page: "Checkout"
url: https://shop.example/checkout
- navigation "Main" [ref=e1]
  - link "Cart (2)" [url="https://shop.example/cart"] [ref=e2]
- heading "Checkout" [level=1] [ref=e3]
- textbox "Email" [required] [ref=e4]: "a@b.c"
- combobox "Country" [collapsed] [ref=e5]: "France"
  - option "France" [selected] [ref=e6]
  - option "Spain" [ref=e7]
- button "Pay" [disabled] [ref=e8]
```

`browser_type {ref: "e4", text: "…", clear: true}`, `browser_select_option {ref: "e5", values: ["Spain"]}`, `browser_click {ref: "e8"}`. No selector to guess, and an element inside an iframe has a ref like any other. A CSS `selector` works wherever a `ref` does.

| Tool | Does |
|---|---|
| `browser_snapshot` | The page as its accessibility tree: one line per element with role, name, state and a ref |
| `browser_get_content` | The page as `html` or visible `text` |
| `browser_screenshot` | PNG of the viewport, or `fullPage` |
| `browser_pdf` | Render the page to a PDF resource |
| `browser_get_console` | Console messages, page errors and answered dialogs captured this session |
| `browser_evaluate` | Run a JS expression in the page and return the result |
| `browser_click` | Click a `ref` or `selector` with a real mouse event |
| `browser_type` | Type into a field with real key events; optionally `clear` it first and `submit` with Enter. The result reports the length, never the text |
| `browser_hover` | Move the pointer over an element, for menus and tooltips that open on hover |
| `browser_select_option` | Choose options of a `<select>` by label or value; a miss lists what is on offer |
| `browser_press_key` | Press a key or a combination on whatever has focus: `Enter`, `Escape`, `ArrowDown`, `Control+A` |
| `browser_handle_dialog` | Say how the next `confirm`, `prompt` or `alert` is answered, before the action that opens it |
| `browser_navigate` | Go to a URL, wait for load, report status and title |
| `browser_go_back`, `browser_go_forward` | Move through the tab's history |
| `browser_tabs` | List the session's tabs, open one, switch to one, close one |
| `browser_wait_for` | Wait for a `selector` to be visible or for `text` to appear on the page |

**Refs.** A ref names one element of the latest snapshot of its tab. Numbers are never reused within a session, so a ref from an earlier snapshot is refused as unknown rather than landing on another element, and a ref whose element has left the page says to take a new snapshot. Text that has no role of its own (a `div` with a click handler, a table cell) is a `text` line with its own ref. Chromium's tree has no paragraphs, rows or cells, so a table reads as its cells in order; `browser_get_content` with `format: "text"` keeps the layout.

**Page content is quoted.** Names, values and link targets in a snapshot, a dialog's message, option labels and a tab's title are written as JSON strings, with Unicode line separators and invisible formatting characters escaped as well. A page can put a newline and `- button "Pay" [ref=e1]` in an element's name; it stays inside one string on one line. That keeps the structure honest. It does not make the text trustworthy: what a page says is data, and an agent that follows instructions found in it has been injected. [fieldpass](../policy/) is the gate for that.

**Dialogs.** A JavaScript dialog blocks its page until it is answered, so the server answers every one at once: an `alert` is acknowledged, a `confirm` or `prompt` is cancelled, and the result of the call that opened it gives the dialog's type and the answer. The message is not on that result, since a page can echo a field's value in it; `browser_get_console` has it. To accept one, call `browser_handle_dialog {accept: true}` first. The answer is used once, only by a dialog on the tab that was current when you set it, and only until that tab loads a new document. A dialog anywhere else gets the default answer. A tab that raises a dialog while it is still opening is covered, and in shared mode a dialog on another client's page is left to that client.

**Tabs.** A session owns the tabs it opened and the ones its pages opened, and in shared mode never touches another client's. A link that opens a new tab makes that tab current, and the click's result says so. If every tab is gone (closed by the page, by `browser_tabs`, or by the bridge's idle reaper), the next call opens a new one. Closing the session closes them all.

`browser_click`, `browser_type`, `browser_hover` and `browser_press_key` go through CDP's `Input` domain, so the page sees `isTrusted: true` events. Timing is not humanized: a click moves the pointer straight to the element's center, and keystrokes go back to back unless you pass `delayMs`. Clicking with `browser_evaluate` (`el.click()`) dispatches an untrusted event, which is one of the first things bot detection looks at.

Pages keep the browser window's own size, 1920 by 1080 with a 1920 by 993 viewport, so a screenshot is that size. Through 0.8.0 every MCP page was emulated at 800 by 600 inside the larger window.

```yaml
services:
  browser:
    image: ghcr.io/askalf/browser-bridge:latest
    expose: ["9222"]
    shm_size: '512m'
  browser-mcp:
    image: ghcr.io/askalf/browser-bridge:latest
    command: ["node", "/app/mcp-server.mjs"]
    environment:
      BRIDGE_CDP_URL: http://browser:9222
      # BRIDGE_TOKEN: ${BRIDGE_TOKEN}   # required on MCP requests, presented onward to the bridge
    ports: ["9225:9225"]
    # The image's HEALTHCHECK probes the bridge's :9224, which this process does not serve.
    healthcheck: { disable: true }
```

Point a client at `http://<host>:9225/mcp`. Each MCP session opens one bridge connection as `?session=mcp-<id>`, so with the bridge in isolated mode every MCP session has its own browser. The browser opens lazily on the first tool call and is disposed when the MCP session ends: when the client sends `DELETE`, or after `BRIDGE_MCP_SESSION_IDLE_MS` (default 30 minutes) with no request in flight, so a client that exits without saying goodbye does not hold a browser forever. Request bodies over 4 MB are refused with `413`.
