/**
 * @file sanitize-html.js
 * A conservative allowlist sanitiser for plugin-supplied result fragments.
 *
 * Every plugin — built-in or third-party — runs in a sandboxed iframe and is
 * therefore *untrusted*. The HTML/SVG strings a plugin sends to the results pane
 * cross the postMessage boundary as plain text and are then inserted into the
 * host DOM, so they MUST be sanitised first or a plugin could inject script,
 * event handlers, or navigation into the host page.
 *
 * This is a deliberately small, allowlist-based sanitiser covering the markup
 * analyses actually produce (tables and simple inline SVG plots): unknown
 * elements are unwrapped (their text kept), dangerous elements are dropped
 * entirely, only known-safe attributes survive (no `on*`, no URL-bearing attrs),
 * `style` is value-filtered against URL/escape/expression tricks, and the whole
 * fragment is size-capped against a denial-of-service blob.
 *
 * It is NOT a fully audited XSS library, and that's a deliberate, standing decision:
 * adopting **DOMPurify** would mean *vendoring* a security library (it runs on every
 * plugin result, including offline/air-gap, so it can't be lazily CDN-loaded — it must
 * always be present), i.e. a permanent pin-and-CVE maintenance burden the project
 * avoids. The residual risk is accepted because the surface is tiny (plot SVG only —
 * tables are host-rendered from data, notes are escaped markdown) and the #89 audit
 * found no confirmed bypass. Revisit only if a real bypass surfaces. A **host-page
 * CSP** (separate, no dependency) remains a cheap defence-in-depth option — see the
 * hardening TODO.
 */

/** Elements we render and keep, lowercased. Anything else is unwrapped. */
const ALLOWED_TAGS = new Set([
  // tables
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  // text / structure
  'p', 'div', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'em', 'b', 'i', 'u', 'sub', 'sup', 'small', 'abbr', 'code', 'pre',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'figure', 'figcaption',
  // inline SVG (drawing subset only)
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath',
  'title', 'desc',
]);

/** Elements removed wholesale (including their subtree). (`<style>` is handled
 * specially in cleanChildren — svglite plots embed a CSS block — kept only if its
 * content can't fetch/execute.) */
const DANGEROUS_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'link', 'meta', 'base',
  'form', 'input', 'textarea', 'button', 'select', 'option',
  'foreignobject', 'use', 'image', 'animate', 'animatetransform', 'animatemotion', 'set',
]);

/** Attributes allowed on any element. SVG presentation attrs included. */
const ALLOWED_ATTRS = new Set([
  // generic
  'class', 'title', 'dir', 'lang',
  // tables
  'colspan', 'rowspan', 'scope', 'headers', 'span',
  // svg geometry / presentation
  'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'transform', 'preserveaspectratio',
  'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin',
  'opacity', 'fill-opacity', 'stroke-opacity',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'font-size', 'font-family', 'font-weight', 'font-style',
  // `paint-order` so a stroked halo goes UNDER the glyph instead of over it. Without it
  // the stroke is still allowed and still painted — on top — so a label meant to stay
  // legible where a line crosses it is instead erased by its own outline. Found in the
  // app (#213): radar tick labels rendered perfectly in isolation and were invisible once
  // sanitised. Same safety class as `stroke-linejoin` above: no URL, no execution, no
  // network, purely how existing paint is ordered.
  'paint-order',
  // `dx`/`dy` so a MULTI-LINE text run stacks. `tspan` was already an allowed tag and
  // `x` an allowed attribute, so a wrapped label survived sanitising as the right number
  // of tspans at the right x and ALL AT THE SAME y — every line painted over the one
  // before it. Worse than not wrapping, which at least leaves one readable string.
  //
  // Found in the app (#220): a chart legend whose series label was long enough to wrap
  // rendered as overlapping glyph soup. It had been that way for every chart kind, since
  // `textLines` is shared — the labels in the test fixtures were simply all short.
  // Exactly the `paint-order` story one attribute along, and the same safety class:
  // pure geometry, no URL, no execution, no network.
  'dx', 'dy',
  'gradientunits', 'gradienttransform', 'offset', 'stop-color', 'stop-opacity', 'clip-path',
]);

/** Reject `style` values that can fetch, execute, or smuggle via CSS escapes. The
 * backslash catch kills escape bypasses like `u\72l(` that decode to `url(`. */
const UNSAFE_STYLE = /(url\s*\(|image-set|expression\s*\(|javascript:|@import|behavior\s*:|binding\s*:|\\|<)/i;

/** Hard cap on elements in one fragment — a defence against a plugin sending a
 * pathologically huge/deep blob to hang the parser. Real result fragments are
 * tiny (summarised tables, one plot); this is orders of magnitude above that. */
const MAX_ELEMENTS = 50000;

/**
 * Sanitise an HTML/SVG fragment string, returning safe HTML.
 *
 * @param {string} html - Untrusted fragment from a plugin.
 * @returns {string} Sanitised HTML safe to assign to `innerHTML` in the host.
 */
export function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  if (doc.body.getElementsByTagName('*').length > MAX_ELEMENTS) {
    return '<div class="results-error">[output too large to display]</div>';
  }
  cleanChildren(doc.body);
  return doc.body.innerHTML;
}

/**
 * Recursively clean an element's children in place.
 * @param {Element} parent
 */
function cleanChildren(parent) {
  // Snapshot the list because we mutate during iteration.
  for (const node of [...parent.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) continue;
    if (node.nodeType !== Node.ELEMENT_NODE) {
      node.remove(); // comments, processing instructions, etc.
      continue;
    }
    const tag = node.localName.toLowerCase();

    if (tag === 'style') {
      // svglite plots embed a <style> block (default fill/stroke for the panel
      // box, axes, etc.); without it, unfilled shapes fall back to solid black.
      // Keep it, but only if the CSS can't fetch or execute — same URL/escape/
      // expression check used for inline styles.
      if (UNSAFE_STYLE.test(node.textContent || '')) node.remove();
      continue; // kept verbatim; its CSS text is not unwrapped
    }
    if (DANGEROUS_TAGS.has(tag)) {
      node.remove();
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      // Unknown but not obviously dangerous: keep its text, drop the element.
      cleanChildren(node);
      node.replaceWith(...node.childNodes);
      continue;
    }
    cleanAttributes(node);
    cleanChildren(node);
  }
}

/**
 * `role` and any `aria-*` attribute.
 *
 * These were absent from {@link ALLOWED_ATTRS}, which put a hard ceiling on the
 * accessibility of the **entire output surface**: every fragment a plugin or the
 * results pane inserts is sanitised, so no plugin could ship an accessible result no
 * matter how it was written. Two already tried — builtin-textanalytics and
 * builtin-caqdas both emit `<svg role="img" aria-label="Word cloud">` — and both were
 * silently stripped down to an unlabelled graphic.
 *
 * Safe to allow: they carry no URL, execute nothing, and cannot reach the network. The
 * one thing they can do is *describe* content, which is the point. Note `id` is still
 * NOT allowed, so IDREF forms like `aria-labelledby` will not resolve — `aria-label` is
 * the form to use in sanitised output, and allowing `id` would invite DOM clobbering.
 */
function isAccessibilityAttr(name) {
  return name === 'role' || name.startsWith('aria-');
}

/**
 * Strip every attribute that is not explicitly allowed (and sanitise `style`).
 * @param {Element} el
 */
function cleanAttributes(el) {
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const ok =
      name === 'style'
        ? !UNSAFE_STYLE.test(attr.value)
        : (ALLOWED_ATTRS.has(name) || isAccessibilityAttr(name)) && !name.startsWith('on');
    if (!ok) el.removeAttribute(attr.name);
  }
}
