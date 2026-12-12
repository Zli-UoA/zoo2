/**
 * CSP for rendered HTML attachments. Nothing is fetched (images only from `data:`),
 * and scripts, forms, nested frames and `<base>` are refused even if the sandbox is bypassed.
 */
const HTML_FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

/** Elements that load or navigate to something, or script the page. Dropped from the rendered copy. */
const REMOVED = "base, script, link, iframe, frame, object, embed, meta[http-equiv]";

/**
 * Build the `srcdoc` for an `<iframe sandbox="">`. An empty sandbox still lets a frame navigate
 * itself, so link targets and `<meta http-equiv=refresh>` are removed from this rendered copy
 * (the source view keeps the original). The doctype and CSP come first so that attachment
 * markup cannot precede or replace them.
 *
 * The markup is parsed with `innerHTML` in a document without a browsing context: that neither
 * runs scripts nor fetches resources, and (unlike `DOMParser`) leaves declarative shadow DOM as
 * plain `<template>` elements, which are then unwrapped so their content stays visible.
 */
export function sandboxedHtmlDocument(html: string): string {
  const inert = document.implementation.createHTMLDocument("");
  inert.body.innerHTML = html;
  neutralize(inert.body);
  // `innerHTML` drops the attributes of <html> and <body> (page background, lang, dir, ...).
  // `DOMParser` keeps them; only its templates are unsafe to reuse, so copy just the attributes.
  const original = new DOMParser().parseFromString(html, "text/html");
  copyAttributes(original.documentElement, inert.documentElement);
  copyAttributes(original.body, inert.body);
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_CSP}">${inert.documentElement.outerHTML}`;
}

function copyAttributes(from: Element, to: Element) {
  for (const { name, value } of Array.from(from.attributes)) {
    try {
      to.setAttribute(name, value);
    } catch {
      // The HTML parser accepts names (such as one starting with "=") that setAttribute rejects.
    }
  }
}

/** `querySelectorAll` skips `<template>` content, so recurse into it (inner templates first). */
function neutralize(root: ParentNode) {
  root.querySelectorAll(REMOVED).forEach((element) => element.remove());
  root.querySelectorAll("a, area").forEach((link) => {
    for (const name of ["href", "xlink:href", "ping", "target"]) link.removeAttribute(name);
  });
  root.querySelectorAll("form, button, input").forEach((control) => {
    for (const name of ["action", "formaction", "target", "formtarget"])
      control.removeAttribute(name);
  });
  root.querySelectorAll("template").forEach((template) => {
    // SVG can contain an element named "template" that has no content.
    if (!(template instanceof HTMLTemplateElement)) return;
    neutralize(template.content);
    if (template.hasAttribute("shadowrootmode")) template.replaceWith(template.content);
  });
}
