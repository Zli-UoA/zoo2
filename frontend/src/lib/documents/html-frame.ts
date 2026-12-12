/**
 * CSP for rendered HTML attachments. Nothing is fetched (images only from `data:`),
 * and scripts, forms, nested frames and `<base>` are refused even if the sandbox is bypassed.
 */
const HTML_FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

const SHADOW_ATTRIBUTE =
  /\bshadowroot(?:mode|delegatesfocus|clonable|serializable|referencetarget)?(?=[\s=/>])/gi;
/** Elements that load or navigate to something, or script the page. Dropped from the rendered copy. */
const REMOVED = "base, script, link, iframe, frame, object, embed, meta[http-equiv]";

/**
 * Build the `srcdoc` for an `<iframe sandbox="">`. An empty sandbox still lets a frame navigate
 * itself, so link targets and `<meta http-equiv=refresh>` are removed from this rendered copy
 * (the source view keeps the original). The doctype and CSP come first so that attachment
 * markup cannot precede or replace them. `DOMParser` neither runs scripts nor fetches resources.
 */
export function sandboxedHtmlDocument(html: string): string {
  // Keep declarative shadow roots from attaching during parsing (they would not serialize), and
  // show their content as ordinary markup instead.
  const parsed = new DOMParser().parseFromString(
    html.replace(SHADOW_ATTRIBUTE, "data-x-$&"),
    "text/html",
  );
  neutralize(parsed);
  parsed
    .querySelectorAll<HTMLTemplateElement>("template[data-x-shadowrootmode]")
    .forEach((template) => {
      template.replaceWith(template.content);
    });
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
  root
    .querySelectorAll<HTMLTemplateElement>("template")
    .forEach((template) => neutralize(template.content));
}
