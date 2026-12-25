// Fuzz ua.mjs. parseChromeMajor and parseChromeVersion run over
// `chromium --version` output and the browser's CDP product string, and
// buildUaMetadata over brands read out of a page, so all three see input the
// bridge doesn't control. Contracts: the parsers return a well-formed value or
// null (never throw); the user agent built from any major is one desktop
// Chrome user agent with no "Headless" in it; buildUaMetadata returns null or
// metadata that names no headless brand and lists a full version per brand.
import {
  parseChromeMajor,
  parseChromeVersion,
  buildUserAgent,
  buildUaMetadata,
  FALLBACK_CHROME_MAJOR,
} from '../ua.mjs';

export function fuzz(data) {
  const s = data.toString('utf8');

  const major = parseChromeMajor(s);
  if (major !== null && (!Number.isInteger(major) || major < 0)) {
    throw new Error(`parseChromeMajor returned a malformed major: ${major}`);
  }

  const version = parseChromeVersion(s);
  if (version !== null && !/^\d{1,5}(\.\d{1,5}){3}$/.test(version)) {
    throw new Error(`parseChromeVersion returned a malformed version: ${version}`);
  }

  const ua = buildUserAgent(major ?? FALLBACK_CHROME_MAJOR);
  if (!ua.includes(`Chrome/${major ?? FALLBACK_CHROME_MAJOR}.0.0.0`) || /headless/i.test(ua)) {
    throw new Error(`buildUserAgent produced a malformed user agent: ${ua}`);
  }

  // The fuzz input as a brand name next to a real one, and as the brands value itself.
  const fullVersion = version ?? '156.0.8078.159';
  const realMajor = fullVersion.split('.')[0];
  let parsed;
  try { parsed = JSON.parse(s); } catch { parsed = undefined; }
  for (const brands of [[{ brand: s, version: '8' }, { brand: 'Chromium', version: realMajor }], parsed]) {
    const m = buildUaMetadata({ brands, fullVersion, arch: 'x64' });
    if (m === null) continue;
    if (m.brands.some((b) => /headless/i.test(b.brand))) throw new Error('buildUaMetadata kept a headless brand');
    if (m.fullVersionList.length !== m.brands.length) throw new Error('buildUaMetadata lost a brand from the full version list');
    if (m.fullVersionList.some((b) => !/^\d+(\.\d+){3}$/.test(b.version) && !/\.0\.0\.0$/.test(b.version))) {
      throw new Error('buildUaMetadata produced a malformed full version');
    }
  }
}
