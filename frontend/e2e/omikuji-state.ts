/**
 * E2E が元日に実行されても、確認対象の画面におみくじのダイアログが重ならないよう、
 * その年の表示済みとして保存した状態を作る。
 */
export function omikujiSeenState(baseURL: string, userIds: string[]) {
  const year = String(new Date().getFullYear());
  return {
    cookies: [],
    origins: [
      {
        origin: new URL(baseURL).origin,
        localStorage: userIds.map((userId) => ({
          name: `zoo:omikuji:v1:${userId}`,
          value: year,
        })),
      },
    ],
  };
}

/**
 * 動的に作られる OIDC のユーザーや、storageState を使わないコンテキストでも、
 * 元日に自動で開くおみくじを無効にする。表示済みの年を返すだけのテスト用の初期化スクリプト。
 */
export function omikujiSeenInitScript() {
  const year = String(new Date().getFullYear());
  const original = Storage.prototype.getItem;
  Storage.prototype.getItem = function (this: Storage, key: string) {
    if (typeof key === "string" && key.startsWith("zoo:omikuji:v1:")) return year;
    return original.call(this, key);
  };
}
