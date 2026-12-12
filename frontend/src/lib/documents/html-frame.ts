/**
 * CSP for rendered HTML attachments. Nothing is fetched (images only from `data:`),
 * and scripts, forms, nested frames and `<base>` are refused even if the sandbox is bypassed.
 */
const HTML_FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

/**
 * Build the `srcdoc` for an `<iframe sandbox="">`. The doctype and CSP come first so that
 * attachment markup cannot precede or remove them; the attachment's own doctype is then ignored.
 */
export function sandboxedHtmlDocument(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_CSP}">${html}`;
}
