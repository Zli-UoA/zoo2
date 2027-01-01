import {
  createReauthRequest,
  exchangeReauthCode,
  type Discovery,
  type OidcSettings,
} from "./auth";
import { defaultAuthRedirectUri, waitForAuthorizationCode } from "./browserAuth";

/**
 * E2EE の直前の再認証（docs/e2ee.md の「初回設定と解錠の流れ」の 7）。
 * 通常ログインと同じシステムブラウザーの認可コード + PKCE 経路を使い、
 * `max_age=0` と ID トークンの検証だけを追加する。取得した ID トークンは
 * `X-Zoo-Reauth` に入れ、今のセッションのトークンは変えない。
 */
export async function reauthenticate(
  settings: OidcSettings,
  discovery: Discovery,
): Promise<string> {
  const redirectUri = settings.reauthRedirectUri?.trim() || defaultAuthRedirectUri();
  const request = await createReauthRequest(settings, discovery, redirectUri);
  const code = await waitForAuthorizationCode(request);
  return exchangeReauthCode(settings, discovery, request, code);
}
