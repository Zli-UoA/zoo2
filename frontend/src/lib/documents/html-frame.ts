/**
 * CSP for rendered HTML attachments. Nothing is fetched (images only from `data:`),
 * and scripts, forms, nested frames and `<base>` are refused even if the sandbox is bypassed.
 */
const HTML_FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

/** Elements that load or navigate to something, or script the page. Dropped from the rendered copy. */
/** `template` is removed as well: declarative shadow DOM would make its (unscanned) content live. */
const REMOVED = "base, script, link, iframe, frame, object, embed, template, meta[http-equiv]";

/**
 * Build the `srcdoc` for an `<iframe sandbox="">`. An empty sandbox still lets a frame navigate
 * itself, so link targets and `<meta http-equiv=refresh>` are removed from this rendered copy
 * (the source view keeps the original). The doctype and CSP come first so that attachment
 * markup cannot precede or replace them. `DOMParser` neither runs scripts nor fetches resources.
 */
export function sandboxedHtmlDocument(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  neutralize(parsed);
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_CSP}">${parsed.documentElement.outerHTML}`;
}

/** `querySelectorAll` skips `<template>` content, which declarative shadow DOM makes live, so recurse. */
function neutralize(root: ParentNode) {
  root.querySelectorAll(REMOVED).forEach((element) => element.remove());
  root.querySelectorAll("a, area").forEach((link) => {
    for (const name of ["href", "xlink:href", "ping", "target"]) link.removeAttribute(name);
  });
  root.querySelectorAll("form, button, input").forEach((control) => {
    for (const name of ["action", "formaction", "target", "formtarget"])
      control.removeAttribute(name);
  });
  root.querySelectorAll("template").forEach((template) => neutralize(template.content));
}
