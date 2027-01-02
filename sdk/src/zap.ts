export interface ZapRegistration {
  label: string;
  definition: ZapWebBundle;
}

export type ZapScope = "network" | "profile" | "clipboard" | "location" | "media" | "share" | "notify" | "login";
export type ZapJson = null | boolean | number | string | ZapJson[] | { [key: string]: ZapJson };

export interface ZapWebBundle {
  manifest: {
    api: 2;
    entry: string;
    scopes?: ZapScope[];
    origins?: string[];
    /** SHA-256 of the sorted path/digest index. */
    sha256: string;
    bytes: number;
  };
  files: Record<string, string>;
}

export type ZapRoute = { page: string; query: Record<string, string> };
export type ZapAppearance = { theme: "light" | "dark"; language: string };
export type ZapImage = { body: string; contentType: "image/png" | "image/jpeg" | "image/webp" };
export type ZapResponse = { status: number; contentType: string; body: string };
/** Optional request headers. Only `Authorization` with an RFC 6750 Bearer token is accepted. */
export type ZapRequestHeaders = { Authorization: string };
export type ZapCapability = keyof ZapBridge | "request.bearer" | (string & {});
export interface ZapEvents {
  launch: ZapRoute;
  page: ZapRoute;
  appearance: ZapAppearance;
  show: ZapRoute;
  hide: ZapRoute;
}

export interface ZapBridge {
  on<K extends keyof ZapEvents>(event: K, handler: (data: ZapEvents[K]) => void): () => void;
  getLaunchOptions(): Promise<ZapRoute>;
  /** Exact bundle-root path to a verified JSON or Wasm asset. */
  readAsset(options: { path: string }): Promise<Response>;
  navigateTo(options: { url: string }): Promise<boolean>;
  redirectTo(options: { url: string }): Promise<boolean>;
  navigateBack(options?: { delta?: number }): Promise<boolean>;
  reLaunch(options: { url: string }): Promise<boolean>;
  switchTab(options: { url: string }): Promise<boolean>;
  showToast(options: { title: string }): Promise<void>;
  showModal(options: { title: string; content: string }): Promise<{ confirm: boolean }>;
  showActionSheet(options: { items: string[] }): Promise<{ tapIndex: number }>;
  showLoading(options: { title: string }): Promise<void>;
  hideLoading(): Promise<void>;
  setNavigationBarTitle(options: { title: string }): Promise<void>;
  setNavigationBarColor(options: { color: string }): Promise<void>;
  /** Storage keys may contain at most 96 UTF-16 code units. Longer keys are rejected. */
  setStorage(options: { key: string; data: ZapJson }): Promise<void>;
  getStorage(options: { key: string }): Promise<ZapJson>;
  removeStorage(options: { key: string }): Promise<void>;
  clearStorage(): Promise<void>;
  getStorageInfo(): Promise<{ keys: string[]; bytes: number; limit: number }>;
  /** Request and response bodies use base64.
   * `headers.Authorization` may carry a mini-app-managed Bearer token (ASCII, up to 4,096 bytes).
   * The host never forwards Zoo credentials.
   */
  request(options: {
    url: string;
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: string;
    contentType?: string;
    headers?: ZapRequestHeaders;
  }): Promise<ZapResponse>;
  uploadFile(options: { url: string; body: string; contentType: string }): Promise<ZapResponse>;
  downloadFile(options: { url: string }): Promise<ZapResponse>;
  /** A short WSS exchange allows up to 8 messages in each direction, 32 KiB each.
   * Text and binary messages both count toward receive. Only text is returned.
   * The JSON-encoded outgoing message array must fit in 384,000 UTF-8 bytes.
   */
  connectSocket(options: { url: string; messages?: string[]; receive?: number }): Promise<{ messages: string[] }>;
  /** Use a registered HTTPS callback and an S256 PKCE challenge. */
  login(options: { redirectUri: string; codeChallenge: string }): Promise<{ code: string }>;
  authorize(options: { scope: ZapScope }): Promise<boolean>;
  getSetting(): Promise<Partial<Record<ZapScope, boolean>>>;
  getUserProfile(): Promise<{ displayName: string }>;
  share(options: { url: string; target: "qr" }): Promise<{ url: string; qr: boolean[][] }>;
  /** The original text is limited to 280 UTF-16 code units for channel and 500 for timeline.
   * Timeline posts including the separator and launch URL must fit in 1,000 Unicode code points.
   * Exceeding either limit rejects with ZAP_INVALID_ARGUMENT before confirmation.
   */
  share(options: { url: string; target?: "link" | "timeline" | "channel"; text?: string }): Promise<{ url: string }>;
  notify(options: { title: string }): Promise<void>;
  requestPayment(options: { intentId: string }): Promise<never>;
  getSystemInfo(): Promise<ZapAppearance & {
    platform: "android" | "ios";
    os: string;
    width: number;
    height: number;
    screenWidth: number;
    screenHeight: number;
    pixelRatio: number;
    safeArea: { top: number; right: number; bottom: number; left: number };
  }>;
  setClipboardData(options: { data: string }): Promise<void>;
  getClipboardData(): Promise<string>;
  chooseImage(): Promise<ZapImage>;
  previewImage(options: ZapImage): Promise<void>;
  scanCode(): Promise<{ result: string }>;
  vibrateShort(): Promise<void>;
  getLocation(): Promise<{ latitude: number; longitude: number; accuracy: number }>;
  /** Reports host implementation support without granting permission. May be absent on older hosts. */
  canIUse?(name: ZapCapability): boolean;
  /** Opens an approved HTTPS origin in an external browser after user confirmation.
   * Returns `false` when the user cancels; rejects on invalid input or missing permission.
   * May be absent on older hosts.
   */
  openExternal?(options: { url: string }): Promise<boolean>;
}

declare global {
  const zap: ZapBridge;
}

declare global {
  interface Window {
    readonly zap: ZapBridge;
  }
}
