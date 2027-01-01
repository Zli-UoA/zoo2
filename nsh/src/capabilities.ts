import { platform } from "nsh";

/** The app runs in a browser page. */
export const isWeb = platform.name === "web";
/** The app runs in NSH's character-cell terminal backend. */
export const isTerminal = platform.idiom === "terminal";
/** Native WebView-backed surfaces (camera QR, PDF preview, WebRTC hosts) are unavailable in a terminal. */
export const hasNativeWebViewSurface = !isWeb && !isTerminal;
/** OIDC browser redirects are completed by a registered app or a web page, not a terminal. */
export const hasBrowserRedirectAuth = !isTerminal;
/** Host system dialogs (AlertDialog) are not implemented in the terminal; use the in-app sheet there. */
export const hasSystemDialogs = !isTerminal;
/** Native input text insertion (InputRef.insertText) is not implemented in the terminal. */
export const canInsertTextAtCursor = !isTerminal;
