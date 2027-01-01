// E2EE の再認証のリダイレクト先（docs/e2ee.md の「初回設定と解錠の流れ」の 7。#360）。
//
// 元のページ（同じオリジン）に認可コードと state だけを返す。PKCE の code verifier は元のページの
// メモリーにだけあり、このページは知らない。送り先は自分のオリジンに固定し、元のページはオリジンと
// state を確かめる。AuthZ を経由したあとに window.opener が切れる環境（Cross-Origin-Opener-Policy）
// のために、同じオリジンだけに届く BroadcastChannel でも送る。
(function () {
  var params = new URLSearchParams(window.location.search);
  var message = {
    type: "zoo-reauth",
    code: params.get("code"),
    state: params.get("state"),
    error: params.get("error"),
  };
  // 認可コードを履歴に残さない。
  window.history.replaceState(null, "", window.location.pathname);
  try {
    if (window.opener) window.opener.postMessage(message, window.location.origin);
  } catch {
    // opener が別のオリジンに移った場合など。BroadcastChannel で届く。
  }
  try {
    var channel = new BroadcastChannel("zoo-reauth");
    channel.postMessage(message);
    channel.close();
  } catch {
    // BroadcastChannel がない環境では postMessage だけを使う。
  }
  // NSH クライアントは BroadcastChannel を購読できないので、同じオリジンの localStorage
  // （NSH の Storage が使う nsh:<app id>: の領域）に一度だけ置く。NSH 側が読んだら消す。
  // キャンセル・期限切れのあとに遅れて戻ってきた認可コードを残さないよう、待機中の印がある
  // ときだけ保存する。既存 Web の再認証では state が nsh_ で始まらないため保存しない。
  try {
    if (message.state && message.state.indexOf("nsh_") === 0) {
      var pendingKey = "nsh:works.zli.zoo.nsh:zoo.nsh.reauth.pending." + message.state;
      var resultKey = "nsh:works.zli.zoo.nsh:zoo.nsh.reauth." + message.state;
      var pendingValid = function () {
        var raw = localStorage.getItem(pendingKey);
        if (raw === null) return false;
        var expiresAt = Number(raw);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
          localStorage.removeItem(pendingKey);
          return false;
        }
        return true;
      };
      if (pendingValid()) {
        localStorage.setItem(resultKey, JSON.stringify(message));
        // 書き込みの直前に待機が終わっていた場合は、書き戻しを消す。
        if (!pendingValid()) {
          localStorage.removeItem(resultKey);
        } else {
          localStorage.removeItem(pendingKey);
        }
      }
    }
  } catch {
    // localStorage が使えない環境では上の postMessage / BroadcastChannel に任せる。
  }
  window.close();
})();
