export interface LimeRegistration {
  label: string;
  definition: LimeWebBundle;
}

export type LimeScope = "network" | "profile" | "clipboard" | "location" | "media" | "share" | "notify" | "login";
export type LimeJson = null | boolean | number | string | LimeJson[] | { [key: string]: LimeJson };

export interface LimeWebBundle {
  manifest: {
    api: 2;
    entry: string;
    scopes?: LimeScope[];
    origins?: string[];
    /** SHA-256 of the sorted path/digest index. */
    sha256: string;
    bytes: number;
  };
  files: Record<string, string>;
}

export type LimeRoute = { page: string; query: Record<string, string> };
export type LimeAppearance = { theme: "light" | "dark"; language: string };
export type LimeImage = { body: string; contentType: "image/png" | "image/jpeg" | "image/webp" };
export type LimeResponse = { status: number; contentType: string; body: string };
export interface LimeEvents {
  launch: LimeRoute;
  page: LimeRoute;
  appearance: LimeAppearance;
  show: LimeRoute;
  hide: LimeRoute;
  pullDownRefresh: Record<string, never>;
}

export interface LimeBridge {
  on<K extends keyof LimeEvents>(event: K, handler: (data: LimeEvents[K]) => void): () => void;
  getLaunchOptions(): Promise<LimeRoute>;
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
  stopPullDownRefresh(): Promise<void>;
  setNavigationBarTitle(options: { title: string }): Promise<void>;
  setNavigationBarColor(options: { color: string }): Promise<void>;
  /** Storage keys may contain at most 96 UTF-16 code units. Longer keys are rejected. */
  setStorage(options: { key: string; data: LimeJson }): Promise<void>;
  getStorage(options: { key: string }): Promise<LimeJson>;
  removeStorage(options: { key: string }): Promise<void>;
  clearStorage(): Promise<void>;
  getStorageInfo(): Promise<{ keys: string[]; bytes: number; limit: number }>;
  /** Request and response bodies use base64. The host never forwards Zoo credentials. */
  request(options: {
    url: string;
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: string;
    contentType?: string;
  }): Promise<LimeResponse>;
  uploadFile(options: { url: string; body: string; contentType: string }): Promise<LimeResponse>;
  downloadFile(options: { url: string }): Promise<LimeResponse>;
  /** A short WSS exchange closes after up to eight reply frames. */
  connectSocket(options: { url: string; messages?: string[]; receive?: number }): Promise<{ messages: string[] }>;
  /** Use a registered HTTPS callback and an S256 PKCE challenge. */
  login(options: { redirectUri: string; codeChallenge: string }): Promise<{ code: string }>;
  authorize(options: { scope: LimeScope }): Promise<boolean>;
  getSetting(): Promise<Partial<Record<LimeScope, boolean>>>;
  getUserProfile(): Promise<{ displayName: string }>;
  share(options: { url: string; target: "qr" }): Promise<{ url: string; qr: boolean[][] }>;
  share(options: { url: string; target?: "link" | "timeline" | "channel"; text?: string }): Promise<{ url: string }>;
  notify(options: { title: string }): Promise<void>;
  requestPayment(options: { intentId: string }): Promise<never>;
  getSystemInfo(): Promise<LimeAppearance & {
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
  chooseImage(): Promise<LimeImage>;
  previewImage(options: LimeImage): Promise<void>;
  scanCode(): Promise<{ result: string }>;
  vibrateShort(): Promise<void>;
  getLocation(): Promise<{ latitude: number; longitude: number; accuracy: number }>;
}

declare global {
  const lime: LimeBridge;
}

declare global {
  interface Window {
    readonly lime: LimeBridge;
  }
}
