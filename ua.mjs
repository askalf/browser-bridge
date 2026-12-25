/**
 * The identity the browser presents: its user-agent string and its UA client
 * hints.
 *
 * The bridge says what it is, a desktop Chrome on Linux, and nothing else.
 * It used to rotate through a pool that also claimed Windows, macOS, Android
 * and iOS, with CDP overrides to back the claim up. They could not: a page
 * opened by a client lost the `navigator.platform` override on its first real
 * navigation, a worker never had it, and no override gives a 1920x1080
 * desktop window a touch screen. So five sessions in five said one operating
 * system in the user agent and Linux everywhere else, which is the mismatch
 * detectors look for first. Telling the truth needs no override that can be
 * lost: the page, its workers and the request headers agree because nothing
 * is patched. A client that wants another device emulates it itself
 * (Playwright's device descriptors, puppeteer's `page.emulate`), where the
 * user agent, viewport and touch move together.
 *
 * Two things still need stating, both about headless mode rather than about
 * the machine. The native user agent says `HeadlessChrome`, so the launcher
 * passes `--user-agent` without it. And a browser launched with that flag
 * answers the high-entropy client hints (architecture, bitness, full version
 * list) with empty strings, which no real Chrome does, so the launcher
 * restores them per page with the values this browser would have reported
 * (see `buildUaMetadata`).
 *
 * The Chrome major comes from the installed Chromium at startup, never from a
 * constant, so the user agent cannot drift from the engine that renders the
 * page.
 *
 * Everything here is pure or dependency-injected, so it is unit-tested
 * without a real Chromium.
 */

import { execFileSync } from 'node:child_process';

// Used ONLY when `chromium --version` can't be read or parsed: launch must
// never fail over UA detection. Keep roughly aligned with the Debian stable
// Chromium the image installs so the fallback isn't itself a stale mismatch.
export const FALLBACK_CHROME_MAJOR = 156;

/**
 * Extract the Chrome/Chromium major from a `--version` string. Pure. Returns
 * null if unparseable. The major is at most 5 digits and is the version's
 * first component: not the tail of a longer digit run, nor a later component.
 */
export function parseChromeMajor(versionOutput) {
  const m = /(?<![\d.])(\d{1,5})\.\d+\.\d+/.exec(String(versionOutput ?? ''));
  return m ? Number(m[1]) : null;
}

/**
 * Extract the full four-part version (`156.0.8078.159`) from a `--version`
 * line or a CDP product string (`HeadlessChrome/156.0.8078.159`). Pure.
 * Returns null if there is none; each part is at most 5 digits.
 */
export function parseChromeVersion(text) {
  const m = /(?<![\d.])(\d{1,5}\.\d{1,5}\.\d{1,5}\.\d{1,5})(?![\d.])/.exec(String(text ?? ''));
  return m ? m[1] : null;
}

/**
 * Detect the installed Chromium major by running `<chromePath> --version`
 * (e.g. "Chromium 140.0.7339.185 built on Debian ..."). `exec` is injectable
 * for tests. Falls back to FALLBACK_CHROME_MAJOR if the binary can't be run or
 * its output can't be parsed.
 */
export function detectChromeMajor(chromePath, exec = execFileSync) {
  try {
    const out = exec(chromePath, ['--version'], { timeout: 5000 }).toString();
    return parseChromeMajor(out) ?? FALLBACK_CHROME_MAJOR;
  } catch {
    return FALLBACK_CHROME_MAJOR;
  }
}

/**
 * The user agent Chrome on Linux reports for this major: the native headless
 * one with `HeadlessChrome` read as `Chrome`. The platform token is the same
 * on every Linux architecture, and the minor version is zeroed, because that
 * is what Chrome's reduced user agent does. Pure.
 */
export function buildUserAgent(major) {
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
 * The UA client hints metadata for `Emulation.setUserAgentOverride`: what
 * this Chromium reports on Linux when it is not launched with `--user-agent`.
 * Nothing here is a claim about another machine; it puts back what the flag
 * blanks.
 *
 * `brands` is read from the running browser (`navigator.userAgentData.brands`)
 * so the GREASE entry is whatever this Chromium build generates. The full
 * version list is the same brands with full versions: the browser's own for
 * its real brands, and `<major>.0.0.0` for the GREASE one, as Chromium does.
 *
 * Pure. Returns null when the inputs are not usable (no brands, no full
 * version), in which case the launcher sets no override.
 *
 * @param {object} o
 * @param {{brand: string, version: string}[]} o.brands  the browser's own low-entropy brands
 * @param {string|null} o.fullVersion  the browser's four-part version
 * @param {string} [o.arch]  Node's `process.arch` for the machine the browser runs on
 */
export function buildUaMetadata({ brands, fullVersion, arch = process.arch }) {
  if (!Array.isArray(brands) || brands.length === 0 || !fullVersion) return null;
  const clean = brands.filter((b) => b && typeof b.brand === 'string' && typeof b.version === 'string');
  if (clean.length !== brands.length || clean.some((b) => /headless/i.test(b.brand))) return null;
  // A low-entropy brand version is a bare major; anything else could not
  // become a four-part full version.
  if (clean.some((b) => !/^\d{1,5}$/.test(b.version))) return null;
  const major = fullVersion.split('.')[0];
  // The browser's own brands carry its major; the GREASE brand carries a
  // made-up one (8, 24, 99).
  if (!clean.some((b) => b.version === major)) return null;
  return {
    brands: clean.map((b) => ({ brand: b.brand, version: b.version })),
    // CDP calls this field deprecated, and it is still the only one that
    // fills `uaFullVersion`.
    fullVersion,
    fullVersionList: clean.map((b) => ({
      brand: b.brand,
      version: b.version === major ? fullVersion : `${b.version}.0.0.0`,
    })),
    platform: 'Linux',
    // Chrome on Linux reports an empty platform version.
    platformVersion: '',
    architecture: /^arm/.test(arch) ? 'arm' : 'x86',
    bitness: '64',
    model: '',
    mobile: false,
    wow64: false,
    formFactors: ['Desktop'],
  };
}
