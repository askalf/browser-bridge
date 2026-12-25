# What a site sees

Back to the [README](../README.md).

The bridge presents as Chrome on Linux, because that is what runs in the container. Stealth here means the browser tells one consistent story about itself. It does not mean pretending to be a different machine.

## One user agent, and why

```
Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36
```

`<major>` is read from the installed Chromium at startup ([`ua.mjs`](../ua.mjs)). Every session presents it, in shared and isolated mode.

Through 0.8.0 the bridge picked one of five user agents per session: Windows, macOS, Linux (rewritten to Windows by the stealth plugin), Android and iOS. Run against that image, the checks below fail on every one of them:

| 0.8.0 user agent | What else the page said |
|---|---|
| Windows | `navigator.platform` is `Linux x86_64`, in the page and in every worker |
| macOS | The same, and a client hints platform of `Mac OS X`, which no Chrome sends (it is `macOS`) |
| Pixel 8 | An x86 platform, no touch screen, a 1920 pixel wide window |
| iPhone | The same, and client hints that say Mac |

The CDP override that was meant to keep `navigator.platform` in step with the user agent does not survive on a page a client opens: it is gone after the page's first real navigation, and a worker never has it. A script that patches the value instead can be found by the page. So the claim could not be backed, and a user agent that contradicts the platform is the first thing a detector checks. It also decided what a site served: a deployment whose seed picked the Pixel got the mobile site in a desktop window.

Telling the truth has less to lose. The page, its workers, its frames and the request headers agree because nothing claims another machine: the user agent comes from a launch flag, present from the first byte, and the one CDP override (below) restores values the flag blanks rather than inventing any.

## What differs from the native browser

Three things, all set at launch, plus one per-page override. `chromium --headless` reports `HeadlessChrome/<major>.0.0.0` in its user agent; the bridge launches with `--user-agent` set to the same string with `Chrome` in its place. Flags also give it a screen as large as its window and a pointer that can hover, which native headless lacks. Because of the user-agent flag, the high-entropy client hints are put back on every page by a CDP override; service workers do not get it and report empty high-entropy hints. Everything else a site can read is what this Chromium reports about itself.

There are no evasion scripts. New-headless Chromium is the real browser without a window: plugins, `window.chrome`, the permissions API and `navigator.webdriver` (false, with `--disable-blink-features=AutomationControlled`) are native. Launch flags cover what headless mode gets wrong:

| Flag | Without it |
|---|---|
| `--user-agent=…` | The user agent says `HeadlessChrome` |
| `--screen-info={1920x1080}`, `--window-position=0,0` | The screen is 800×600 and the 1920×1080 window is larger than it |
| `--blink-settings=primaryHoverType=2,…` | `(hover: hover)` and `(pointer: fine)` are false: a desktop with no mouse, which also gets a site's touch styles |

`--user-agent` has one side effect: Chromium then answers the high-entropy client hints (`Sec-CH-UA-Arch`, `-Bitness`, `-Full-Version-List`, and `getHighEntropyValues()`) with empty strings. [`client-hints.mjs`](../client-hints.mjs) puts back what this Chromium reports without the flag, on every page, before the page's first navigation. It is the only CDP override the bridge sets, it claims nothing (the values are the browser's own), and it never holds a page up.

Check it against a running container:

```bash
node stealth-score.mjs --cdp http://localhost:9222 --facts facts.json   # from a clone, after npm ci
```

## The twenty checks

[`stealth-score.mjs`](../stealth-score.mjs) connects as an ordinary CDP client, opens a page, navigates it (the request is answered locally, so there is no network), and reads the page, a worker and the request's headers. Thirteen checks are single vectors, the ones sannysoft and CreepJS probe. Seven compare one answer with another:

| Check | Passes when |
|---|---|
| `platform_matches_ua` | `navigator.platform` is one the user agent's operating system reports |
| `client_hints_match_ua` | `navigator.userAgentData` names the same operating system, form factor and major as the user agent, and no headless brand |
| `client_hints_complete` | The high-entropy hints are filled in: architecture, bitness, full version list |
| `worker_matches_page` | A worker reports the same user agent, platform, languages, core count, memory and hints as the page |
| `headers_match_page` | The request's `User-Agent` and `Sec-CH-UA` headers say what the page's JavaScript says |
| `input_matches_form_factor` | A desktop has a pointer that can hover; a phone has a touch screen |
| `screen_contains_window` | The screen is at least as large as the window, and the window as its viewport |

The 0.8.0 image scores 15 or 16 of 20 depending on the user agent it picked. Facts captured from both images are in [`test/fixtures/`](../test/fixtures), and [`test/stealth-score.test.mjs`](../test/stealth-score.test.mjs) asserts the verdict on each.

## Presenting another device

Do it from the client, where the user agent, viewport, touch and device scale move together:

```ts
// Playwright
const context = await browser.newContext({ ...devices['Pixel 7'] });

// Puppeteer
await page.emulate(KnownDevices['Pixel 5']);
```

A client's user agent wins over the bridge's client hints override on that page, however the client attaches. Chromium applies the override of the CDP session that attached last, so the bridge attaches to every page first, at launch, before a client can ([`test/client-hints.browser.test.mjs`](../test/client-hints.browser.test.mjs)). In 0.8.0 the launcher's override came from a session attached after a Playwright client's, and a Playwright context's `userAgent` never took effect.

How good the emulated device is belongs to the client library. Neither one changes `navigator.platform`, which stays `Linux x86_64`, and puppeteer's `page.emulate` sends no client hints. The battery scores the bridge's own browser, not an emulated one.

## What is still visible

- **The address.** A datacenter address is a stronger signal than anything on this page. Route through a proxy if it matters ([Egress through a proxy](proxies.md)).
- **The timezone.** It is the container's, UTC unless you set `TZ` (`-e TZ=America/New_York`). An address in one timezone and a clock in another do not agree.
- **No WebGL.** The container has no GPU and the launcher does not turn on Chromium's software renderer, so `getContext('webgl')` returns null. The battery reports it and does not score it.
- **Service workers.** They report the right user agent and platform, and empty high-entropy hints.
- **Fonts.** The image has Liberation and Noto Color Emoji, fewer than a desktop install.

The battery is a regression gate against a fixed set of checks. It is not a guarantee against detection, and a site that declines a browser is a result to report, not something to work around.
