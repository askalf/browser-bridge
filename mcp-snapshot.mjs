/**
 * Renders a page's accessibility tree as text an agent can act on: one line
 * per node, each ending in a ref that browser_click, browser_type,
 * browser_hover and browser_select_option accept in place of a CSS selector.
 *
 *   - navigation "Main" [ref=e1]
 *     - link "Cart (2)" [url="https://shop.example/cart"] [ref=e2]
 *   - textbox "Email" [required] [ref=e3]: "a@b.c"
 *   - button "Pay" [disabled] [ref=e4]
 *
 * Pure: it takes the tree puppeteer's `page.accessibility.snapshot()` returns
 * and touches no browser, so it is tested on plain objects.
 *
 * Everything a page controls (names, values, link targets) is written as a
 * JSON string. A page can put a newline and a line that looks like
 * `- button "Pay" [ref=e1]` in an element's name; quoted, it stays inside one
 * string on one line and cannot pass for a node of its own. Roles come from
 * Chromium's fixed vocabulary and are still reduced to letters.
 */

const TEXT_ROLE = 'StaticText';
const URL_CAP = 300;

// Collapse runs of whitespace: layout whitespace says nothing about the page.
const squash = (s) => String(s).replace(/\s+/g, ' ').trim();

// Characters JSON leaves alone that still break or hide text: the C1 controls
// (U+0085 is a line break), the Unicode line and paragraph separators, and the
// zero-width and bidirectional formatting characters.
const UNSAFE = /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const escapeUnsafe = (s) => s.replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * Page-controlled text as a JSON string that stays on one line whatever the
 * page put in it.
 */
export const quote = (s) => escapeUnsafe(JSON.stringify(String(s)));

/**
 * Page-controlled text for a place that is not quoted (`title: ...`): line
 * breaks and control characters become spaces.
 */
export const oneLine = (s) => String(s).replace(/[\u0000-\u001f]/g, ' ').replace(UNSAFE, ' ');
const clip = (s, cap) => (s.length > cap ? `${s.slice(0, cap)}…` : s);

// State worth a token, in a fixed order. A false or absent state is not
// written, with one exception: `expanded: false` is a collapsed menu or
// disclosure, and that is how an agent knows there is something to open.
function attributes(node) {
  const out = [];
  if (typeof node.level === 'number') out.push(`level=${node.level}`);
  if (node.checked === 'mixed') out.push('checked=mixed');
  else if (node.checked === true) out.push('checked');
  if (node.pressed === 'mixed') out.push('pressed=mixed');
  else if (node.pressed === true) out.push('pressed');
  if (node.selected === true) out.push('selected');
  if (node.expanded === true) out.push('expanded');
  else if (node.expanded === false) out.push('collapsed');
  if (node.disabled === true) out.push('disabled');
  if (node.required === true) out.push('required');
  if (node.readonly === true) out.push('readonly');
  if (node.focused === true) out.push('focused');
  if (node.modal === true) out.push('modal');
  if (typeof node.invalid === 'string' && node.invalid !== 'false') out.push('invalid');
  if (typeof node.valuemin === 'number') out.push(`min=${node.valuemin}`);
  if (typeof node.valuemax === 'number') out.push(`max=${node.valuemax}`);
  if (typeof node.url === 'string' && node.url) out.push(`url=${quote(clip(node.url, URL_CAP))}`);
  return out.map((a) => ` [${a}]`).join('');
}

const roleOf = (node) => {
  const role = typeof node?.role === 'string' ? node.role.replace(/[^A-Za-z]/g, '') : '';
  if (role === 'Iframe') return 'iframe';
  return role || 'generic';
};

const isText = (node) => node?.role === TEXT_ROLE;
const children = (node) => (Array.isArray(node?.children) ? node.children : []);

// A link named "Home" holds the text "Home": the child repeats the parent.
function repeatsName(node) {
  const kids = children(node);
  if (!kids.length || !kids.every(isText)) return false;
  return squash(kids.map((k) => k.name ?? '').join('')) === squash(node.name ?? '');
}

/**
 * @param {object|null} root  the tree from `page.accessibility.snapshot()`
 * @param {object} [o]
 * @param {number} [o.firstRef]  number of the first ref issued; a session
 *   never reuses a number, so a ref from an earlier snapshot can only be
 *   unknown, never another element
 * @param {number} [o.maxChars]  stop writing nodes past this many characters
 * @returns {{text: string, refs: Map<string, object>, nextRef: number, omitted: number}}
 *   `refs` maps each ref written to its node; `omitted` counts nodes left out
 *   by the cap
 */
export function renderSnapshot(root, { firstRef = 1, maxChars = Infinity } = {}) {
  const refs = new Map();
  const lines = [];
  let nextRef = firstRef;
  let size = 0;
  let omitted = 0;

  // One line per node, in document order. Once a line does not fit, nothing
  // after it is written either, so the text is always a prefix of the page.
  const write = (depth, body, tail, node) => {
    const ref = `e${nextRef}`;
    const line = `${'  '.repeat(depth)}- ${body} [ref=${ref}]${tail}`;
    if (omitted || size + line.length + 1 > maxChars) return false;
    nextRef++;
    refs.set(ref, node);
    lines.push(line);
    size += line.length + 1;
    return true;
  };

  const countAll = (nodes) => nodes.reduce(
    (n, node) => (node && typeof node === 'object' ? n + 1 + countAll(children(node)) : n), 0);

  const walk = (nodes, depth) => {
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if (isText(node)) {
        // One line per text node. Chromium's tree has no paragraphs, cells or
        // list items, so two neighbouring text nodes may be two table cells:
        // joined they read "105" for "10" and "5", and share one ref.
        const content = squash(node.name ?? '');
        if (content && !write(depth, `text ${quote(content)}`, '', node)) omitted++;
        continue;
      }
      const name = squash(node.name ?? '');
      const body = roleOf(node) + (name ? ` ${quote(name)}` : '') + attributes(node);
      const value = node.value ?? node.valuetext;
      // The ref goes before the value: `- textbox "Email" [ref=e3]: "a@b.c"`.
      const tail = value !== undefined && value !== '' ? `: ${quote(value)}` : '';
      if (!write(depth, body, tail, node)) {
        omitted += 1 + countAll(children(node));
        continue;
      }
      if (!repeatsName(node)) walk(children(node), depth + 1);
    }
  };

  // The root is the document itself; the caller writes its title and URL.
  walk(children(root), 0);
  return { text: lines.join('\n'), refs, nextRef, omitted };
}

const MODIFIERS = new Map([
  ['control', 'Control'], ['ctrl', 'Control'], ['shift', 'Shift'], ['alt', 'Alt'],
  ['meta', 'Meta'], ['cmd', 'Meta'], ['command', 'Meta'],
]);

/**
 * Split a key combination into modifiers and the key they are held for.
 * `Control+Shift+K` is two modifiers and `K`; `+` and `Control++` name the
 * plus key itself.
 *
 * @param {string} combo
 * @returns {{modifiers: string[], key: string}|null}  null when it names no key
 */
export function parseKeyCombo(combo) {
  if (typeof combo !== 'string' || combo === '') return null;
  const parts = combo === '+' ? ['+'] : combo.split('+');
  // "Control++" splits to Control, '', '': the two empty parts are the plus key.
  if (parts.length >= 3 && parts.at(-1) === '' && parts.at(-2) === '') parts.splice(-2, 2, '+');
  const key = parts.pop();
  if (!key) return null;
  const modifiers = [];
  for (const part of parts) {
    const modifier = MODIFIERS.get(part.trim().toLowerCase());
    if (!modifier) return null;
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  return { modifiers, key: key.length > 1 ? key.trim() : key };
}
