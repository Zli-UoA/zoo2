/**
 * デスクトップ版（Tauri, `desktop-tauri/`）の中で、zli.chat がリモートで読み込まれたときの IPC。
 *
 * - OIDC の代わりに、Rust 側が持つトークンを `zoo_access_token` で受け取る。
 * - OS の通知は Rust 側が出すので、通知のコレクションの変化を `zoo_notifications_observed` で渡す。
 * - 判定は `window.__TAURI_INTERNALS__` があり、`zoo_session` の `protocol` が一致して
 *   `ui` が `remote` のときだけ。Web は Tauri 版と別にデプロイされるので、合わないことがある。
 *   そのときは OIDC へ進まず、アプリの更新を案内する（`AuthGate.tsx` の `DesktopAuthGate`）。
 *
 * 型と名前は `client-types/src/ipc.rs` と同じ。互換を崩すときは両方の PROTOCOL_VERSION を上げる。
 */

import { resolvePublicConfig } from "./config";
import { clearReadPositions, readPositionsNamespace } from "./offline/readPositions";

export const DESKTOP_PROTOCOL_VERSION = 1;

type InvokeOptions = { headers?: Record<string, string> };

type TauriInternals = {
  invoke: (cmd: string, args?: unknown, options?: InvokeOptions) => Promise<unknown>;
  transformCallback: (callback: (payload: unknown) => void, once?: boolean) => number;
};

type DesktopSessionInfo = {
  protocol: number;
  // "leptos" は、同梱の Leptos 画面があった古い版のアプリ。
  ui: "bundled" | "leptos" | "remote";
  api_base_url: string;
  state: { state: string; me?: { id: string } };
};

type DesktopAccessToken = { access_token: string; expires_at: number };

/** Rust 側の `shape::Change`。`row` は Electric の行と同じ列名を持つ。 */
export type DesktopChange =
  | { op: "upsert"; key: string; row: Record<string, unknown> }
  | { op: "delete"; key: string };

export type DesktopBatch = { reset: boolean; changes: DesktopChange[]; up_to_date: boolean };

export type DesktopOpenTarget = { channel_id: string; message_id: string | null };

/** 期限のこの時間前までは、受け取ったトークンを使い回す。Rust 側の更新の余裕と同じ。 */
const TOKEN_SKEW_MS = 60_000;

function internals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  return (
    (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__ ?? null
  );
}

/** Tauri の WebView の中にいるか（プロトコルの確認の前に、同期で分かる部分）。 */
export function hasDesktopBridge(): boolean {
  return internals() !== null;
}

let detected: Promise<boolean> | null = null;
let isDesktop = false;
let desktopUserId: string | null = null;
/** 直前の `detectDesktop` が失敗した理由。成功したか、まだ確かめていなければ null。 */
let detectFailure: unknown = null;

/**
 * デスクトップ版の (b) として動くかを確かめる。結果は覚えておく。
 * `zoo_session` の一時的な失敗は覚えず、次に呼ばれたらもう一度確かめる
 * （失敗を「デスクトップ版ではない」として固定すると、通信が戻ってもブラウザーの保存に切り替わったままになる）。
 */
export function detectDesktop(): Promise<boolean> {
  detected ??= (async () => {
    const bridge = internals();
    if (!bridge) return false;
    try {
      // まずマイクロタスクへ移してから呼ぶ。`invoke` が同期的に投げても、
      // 下の catch が「覚えた失敗」を残さないようにするため。
      const info = (await Promise.resolve().then(() =>
        bridge.invoke("zoo_session"),
      )) as DesktopSessionInfo;
      detectFailure = null;
      isDesktop = info.protocol === DESKTOP_PROTOCOL_VERSION && info.ui === "remote";
      desktopUserId =
        isDesktop && info.state?.state === "ready" ? (info.state.me?.id ?? null) : null;
    } catch (error) {
      detectFailure = error;
      detected = null;
      isDesktop = false;
    }
    return isDesktop;
  })();
  return detected;
}

/** 直前の `detectDesktop` が失敗した理由（[`detectDesktop`] が false を返したときだけ使う）。 */
export function desktopDetectionFailure(): unknown {
  return detectFailure;
}

/** `detectDesktop` が済んだ後の結果。済む前は false。 */
export function isDesktopSession(): boolean {
  return isDesktop;
}

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const bridge = internals();
  if (!bridge || !isDesktop) return Promise.reject(new Error("デスクトップ版の中ではありません"));
  return bridge.invoke(cmd, args) as Promise<T>;
}

let cachedToken: { token: string; expiresAtMs: number } | null = null;

/**
 * `setTokenProvider` に渡す。ログインしていないときと、dev モードでトークンがないときは
 * null（呼び出し側は Authorization を付けずに送る。401 ならログアウトする）。IdP の一時的な障害などそれ以外の失敗では throw し、リクエストを
 * 通信のエラーとして失敗させる（null にすると 401 からログアウトしてトークンを消してしまう）。
 */
export async function desktopAccessToken(): Promise<string | null> {
  if (cachedToken && cachedToken.expiresAtMs - TOKEN_SKEW_MS > Date.now()) {
    return cachedToken.token;
  }
  try {
    const result = await invoke<DesktopAccessToken>("zoo_access_token");
    cachedToken = { token: result.access_token, expiresAtMs: result.expires_at * 1000 };
    return result.access_token;
  } catch (error) {
    cachedToken = null;
    if (hasNoToken(error)) return null;
    throw error instanceof Error ? error : new Error(errorMessage(error));
  }
}

/**
 * トークンがないと決まっているとき。ログインしていない (`not_logged_in`) か、Rust 側が
 * dev モード (`ZOO_DEV_USER`) で動いていてトークンを持たない (`wrong_mode`) とき。
 * dev モードでは `X-Dev-User` で送るので、トークンなしでリクエストを続ける。
 */
function hasNoToken(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "not_logged_in" || code === "wrong_mode";
}

function errorMessage(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "デスクトップ版からトークンを取れませんでした";
}

/** Rust 側でトークンを消す。Rust 側がウィンドウを同梱のログイン画面へ戻す。 */
export async function desktopLogout(): Promise<void> {
  if (desktopUserId) {
    clearReadPositions(readPositionsNamespace(resolvePublicConfig(), desktopUserId));
  }
  cachedToken = null;
  await invoke("zoo_logout");
}

/** 通知を抑えるため、前面かどうかと表示中のチャンネルを知らせる。 */
export function desktopSetFocus(channelId: string | null): void {
  void invoke("zoo_set_focus", {
    focus: { focused: document.hasFocus(), channel_id: channelId },
  }).catch(() => {});
}

let badgeInFlight = false;
let badgePending: number | null = null;

/**
 * Dock やランチャーのアイコンに未読数を出す。`0` 以下で消す。古い版のアプリでは何も起きない。
 * IPC の呼び出しは到着の順番が保証されないので、前の呼び出しが終わってから次を送る。
 * 待っている間に変わった値は、最後の 1 つだけ送る。
 */
export function desktopSetBadge(count: number): void {
  badgePending = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (badgeInFlight) return;
  badgeInFlight = true;
  void (async () => {
    while (badgePending !== null) {
      const next = badgePending;
      badgePending = null;
      try {
        await invoke("zoo_set_badge", { count: next });
      } catch {
        // 古い版のアプリにはこのコマンドがない。表示が出ないだけなので無視する。
      }
    }
    badgeInFlight = false;
  })();
}

let dndInFlight = false;
/**
 * メイン画面が表示されているか（トレイだけなら false）。`zoo://main-window` は変わったときだけ
 * 届くので、画面を開いたときに今の値を読む。デスクトップ版でないときと、古い版のアプリ
 * （コマンドがない）では true。
 */
export async function desktopMainWindowVisible(): Promise<boolean> {
  if (!isDesktop) return true;
  try {
    return (await invoke<boolean>("zoo_main_window_visible")) !== false;
  } catch {
    return true;
  }
}

let dndPending: {
  user_id: string;
  dnd_until: string | null;
  profile_rev?: number;
  settling?: true;
  unconfirmed?: true;
  dnd_unknown?: true;
} | null = null;

/**
 * 保存済みの通知の一時停止の期限（再開は null）を、アプリの OS 通知の抑止へすぐに渡す。
 * アプリは 5 分ごとにも取り直すが、それを待たずにメニューの表示とそろえる。今のセッションの
 * 利用者と違えばアプリ側が捨てる。`profileRev` はその値の本人のプロフィールの版で、アプリは
 * 自分の取得より古い版の値を使わない（分からなければ送らない）。送り方は `desktopSetBadge` と
 * 同じく、前の呼び出しの完了を待ってから最後の値だけ送る。古い版のアプリでは何も起きない。
 * `settling` は、通知の一時停止・再開の保存の結果がまだ分からない間（`OwnPresence.dndSettling`）。
 * アプリはその間、新着の OS 通知を出さない。
 * `unconfirmed` は、オフラインになった後、今の接続で本人の設定をまだ確かめていない間
 * （`OwnPresence.reconnectUnconfirmed`）。アプリはその間の新着の OS 通知を保留し、確かめた設定で
 * 出すかを決める。
 */
export function desktopSetDnd(
  userId: string,
  dndUntil: string | null,
  profileRev?: number,
  settling = false,
  unconfirmed = false,
): void {
  dndPending = {
    user_id: userId,
    dnd_until: dndUntil,
    ...(profileRev !== undefined && { profile_rev: profileRev }),
    ...(settling && { settling: true }),
    ...(unconfirmed && { unconfirmed: true }),
  };
  sendDnd();
}

/**
 * オフラインになった後、本人の設定をまだ一度も読めていない（期限も版も分からない）ときに、
 * アプリへ新着の OS 通知の保留だけを渡す。アプリは手元の期限と版を変えず、今の接続で確かめた値
 * （`desktopSetDnd`）を受け取るまで保留する。`desktopSetDnd` と同じ順で送る。
 */
export function desktopHoldNotifications(userId: string): void {
  dndPending = { user_id: userId, dnd_until: null, unconfirmed: true, dnd_unknown: true };
  sendDnd();
}

function sendDnd(): void {
  if (dndInFlight) return;
  dndInFlight = true;
  void (async () => {
    while (dndPending !== null) {
      const next = dndPending;
      dndPending = null;
      try {
        await invoke("zoo_set_dnd", { dnd: next });
      } catch {
        // 古い版のアプリにはこのコマンドがない。5 分ごとの取得で追いつく。
      }
    }
    dndInFlight = false;
  })();
}

/** アプリが OS の通知を出すかどうか。 */
export type DesktopNotificationSettings = { enabled: boolean };

/**
 * アプリの通知の設定を読む。古い版のアプリにはこのコマンドがないので、呼べなかったら null
 * （設定画面は、オン・オフの代わりに説明だけを出す）。
 */
export async function desktopNotificationSettings(): Promise<DesktopNotificationSettings | null> {
  try {
    return await invoke<DesktopNotificationSettings>("zoo_notification_settings");
  } catch {
    return null;
  }
}

/** アプリの通知のオン・オフを変える。Rust 側が保存する。 */
export async function desktopSetNotifications(enabled: boolean): Promise<void> {
  await invoke("zoo_set_notifications", { settings: { enabled } });
}

/** 添付を保存するときの設定。`directory` は画面に出すためだけで、JS からは指定できない。 */
export type DesktopDownloadSettings = {
  ask_every_time: boolean;
  directory: string | null;
};

/** 設定の変更。保存先のパスは送らず、変えられるのは確認の有無と既定への復帰だけ。 */
export type DesktopDownloadSettingsUpdate = {
  ask_every_time: boolean;
  reset_directory?: boolean;
};

/** `zoo_download_begin` の結果。`path` は保存する場所（画面に出すためだけ）。 */
export type DesktopDownloadStart =
  | { status: "started"; id: string; path: string; prompted: boolean }
  | { status: "cancelled" };

/**
 * アプリにコマンドが無い（または実行を許可されていない）ことによる失敗か。古い版のアプリでは、
 * この失敗だけを「保存のコマンドが無い」として扱う。設定ファイルの読み込みの競合など、
 * 一時的な失敗は区別する。
 *
 * Tauri は、コマンドが見つからないとき `Command {name} not found`、ACL で拒否されたとき
 * `Command {name} not allowed ...` を返す。デバッグ版は `zoo_download_settings not allowed.`
 * のようにコマンド名だけを出すこともある。`not found` だけを見ると、`settings not found`
 * のような関係のない失敗まで古い版とみなすので、コマンド名を伴うものだけにする。
 */
export function isMissingCommandError(error: unknown): boolean {
  const message =
    typeof error === "string"
      ? error
      : typeof (error as { message?: unknown } | null)?.message === "string"
        ? String((error as { message: string }).message)
        : "";
  return (
    /コマンドがありません/.test(message) ||
    /\bcommand\b[^\n]*\bnot found\b/i.test(message) ||
    /\bcommand\b[^\n]*\bnot allowed\b/i.test(message) ||
    /\bzoo_[a-z0-9_]+\b[^\n]*\bnot allowed\b/i.test(message)
  );
}

/**
 * 添付の保存の設定を読む。古い版のアプリにはこのコマンドがないので、そのときだけ null
 * （画面はブラウザーの保存に戻す）。設定を読めなかっただけのときは、更新を促さずに
 * 呼び出し側で再読み込みできるよう、失敗を返す。
 */
export async function desktopDownloadSettings(): Promise<DesktopDownloadSettings | null> {
  try {
    return await invoke<DesktopDownloadSettings>("zoo_download_settings");
  } catch (error) {
    if (isMissingCommandError(error)) return null;
    throw error;
  }
}

/**
 * 保存の設定を読む。古い版のアプリ（コマンドがない）か、一時的な失敗かを呼び出し側で
 * 分けられるよう、失敗をそのまま返す。
 */
export async function probeDesktopDownloadSettings(): Promise<DesktopDownloadSettings> {
  return invoke<DesktopDownloadSettings>("zoo_download_settings");
}

/** 確認の有無を変える。Rust 側が保存し、新しい設定を返す。保存先のパスは送らない。 */
export async function desktopSetDownloadSettings(
  settings: DesktopDownloadSettingsUpdate,
): Promise<DesktopDownloadSettings> {
  return invoke<DesktopDownloadSettings>("zoo_set_download_settings", { settings });
}

/**
 * OS のフォルダーの選択。選ばれた保存先は Rust 側が保存する。閉じられたら null。
 * パスは返してもらうだけで、保存先として送ることはない。
 */
export async function desktopPickDownloadDirectory(): Promise<DesktopDownloadSettings | null> {
  return (await invoke<DesktopDownloadSettings | null>("zoo_pick_download_directory")) ?? null;
}

/**
 * 保存先が、既存のファイルを上書きせずに保存する操作に対応していない。
 * Rust 側の `ErrorCode::UnsupportedDestination` を、画面が文言を変えられる形にしたもの。
 */
export class DesktopDownloadDestinationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopDownloadDestinationError";
  }
}

/**
 * 同時に保存できる件数の上限に達した。ほかの保存が終われば保存できる。
 * Rust 側の `ErrorCode::TooManyDownloads` を、画面が文言を変えられる形にしたもの。
 */
export class DesktopDownloadLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopDownloadLimitError";
  }
}

function downloadError(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  const message = (error as { message?: unknown } | null)?.message;
  if (code === "unsupported_destination") {
    return new DesktopDownloadDestinationError(
      typeof message === "string" ? message : "この保存先には保存できません",
    );
  }
  if (code === "too_many_downloads") {
    return new DesktopDownloadLimitError(
      typeof message === "string" ? message : "同時に保存できる件数の上限に達しました",
    );
  }
  return error;
}

/** OS の保存ダイアログを出し、書き込み先を決める。`size` は添付の大きさ（分かれば）。 */
export async function desktopDownloadBegin(
  fileName: string,
  size?: number | null,
): Promise<DesktopDownloadStart> {
  const begin: { file_name: string; size?: number } = { file_name: fileName };
  if (typeof size === "number" && Number.isFinite(size) && size > 0) {
    begin.size = Math.floor(size);
  }
  try {
    return await invoke<DesktopDownloadStart>("zoo_download_begin", { begin });
  } catch (error) {
    throw downloadError(error);
  }
}

function invokeRaw(
  cmd: string,
  body: Uint8Array,
  headers: Record<string, string>,
): Promise<unknown> {
  const bridge = internals();
  if (!bridge || !isDesktop) return Promise.reject(new Error("デスクトップ版の中ではありません"));
  // CSP が IPC のオリジンを許可していない画面では、Tauri が postMessage に切り替え、
  // 本文を 0〜255 の JSON 配列にして送る。Rust 側はどちらの形も受ける。
  return bridge.invoke(cmd, body, { headers });
}

/** 本文の一部を、書き込み中のファイルに追記する（octet-stream）。 */
export async function desktopDownloadWrite(
  id: string,
  bytes: Uint8Array,
  offset?: number,
): Promise<void> {
  const headers: Record<string, string> = { "x-zoo-download-id": id };
  if (offset !== undefined) headers["x-zoo-download-offset"] = String(offset);
  await invokeRaw("zoo_download_write", bytes, headers);
}

/** `.part` を本来の名前に置き換え、実際に保存された名前を返す。 */
export async function desktopDownloadFinish(id: string): Promise<string> {
  try {
    return await invoke<string>("zoo_download_finish", { id });
  } catch (error) {
    throw downloadError(error);
  }
}

/** 中止して、途中までのファイルを消す。 */
export async function desktopDownloadCancel(id: string): Promise<void> {
  await invoke("zoo_download_cancel", { id });
}

/** 着信のトーストの「応答」を押した、と Rust 側が知らせるイベント（中身なし）。印は `desktopTakeCallAccept` で取る。 */
export const DESKTOP_CALL_ACCEPT_EVENT = "zoo://call-accept";

/**
 * トーストの「応答」を押した招待の ID を、一度だけ受け取る（なければ null）。Rust 側だけが残す印で、
 * イベントや URL だけでは応答しない。古い版のアプリにはこのコマンドがないので、呼べなかったら null。
 */
export async function desktopTakeCallAccept(): Promise<string | null> {
  try {
    const inviteId = await invoke<string | null>("zoo_take_call_accept");
    return typeof inviteId === "string" ? inviteId : null;
  } catch {
    return null;
  }
}

/** `desktopReauthenticate` の失敗。`code` は Rust 側の `ErrorCode`（`client-types/src/ipc.rs`）。 */
export class DesktopReauthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DesktopReauthError";
  }
}

/**
 * E2EE の再認証。Rust 側が既定のブラウザーで AuthZ にログインし直してもらい（`max_age=0`）、
 * ループバックのリダイレクトで受け取った ID トークンを返す。Rust 側が dev モード
 * （`ZOO_DEV_USER`。backend も再認証を確かめない）のときは null。
 * 古い版のアプリにはこのコマンドがないので、`code` が `unsupported` の失敗にする。
 */
export async function desktopReauthenticate(): Promise<string | null> {
  try {
    return await invoke<string>("zoo_reauthenticate");
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "wrong_mode") return null;
    if (typeof code === "string") throw new DesktopReauthError(code, errorMessage(error));
    // 型の付いたエラーでないのは、コマンドがない（古い版のアプリ）か、許されていないとき。
    throw new DesktopReauthError("unsupported", String(error));
  }
}

export function desktopReportNotifications(batch: DesktopBatch): void {
  void invoke("zoo_notifications_observed", { observed: { batch } }).catch(() => {});
}

/**
 * Rust 側のイベントを購読する。`@tauri-apps/api` の `listen` と同じ呼び方で、
 * 依存を増やさないために internals を直接使う。戻り値で購読をやめる。
 */
export async function desktopListen<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  const bridge = internals();
  if (!bridge || !isDesktop) return () => {};
  const callback = bridge.transformCallback((message) => {
    handler((message as { payload: T }).payload);
  });
  const eventId = (await bridge.invoke("plugin:event|listen", {
    event,
    target: { kind: "Any" },
    handler: callback,
  })) as number;
  return () => {
    void bridge.invoke("plugin:event|unlisten", { event, eventId }).catch(() => {});
  };
}

/** テスト用。判定の結果とトークンのキャッシュを捨てる。 */
export function resetDesktopForTest(): void {
  desktopUserId = null;
  badgeInFlight = false;
  badgePending = null;
  dndInFlight = false;
  dndPending = null;
  detected = null;
  detectFailure = null;
  isDesktop = false;
  cachedToken = null;
}
