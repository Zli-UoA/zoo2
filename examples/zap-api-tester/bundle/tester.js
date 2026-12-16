(() => {
  "use strict";
  const api = window.zap;
  const root = document.querySelector("#tester");
  root.innerHTML = `
    <h1>ZAP API テスター</h1>
    <p id="route"></p>
    <nav aria-label="画面内リンク"><a href="#results">実行ログへ</a></nav>
    <div id="controls"></div>
    <section id="results" aria-labelledby="results-title">
      <h2 id="results-title">実行ログ</h2>
      <p id="latest" role="status"></p>
      <button type="button" id="clear-log">ログを消去</button>
      <ol id="history" reversed></ol>
    </section>`;
  document.querySelector("#route").textContent = location.pathname + location.search;
  if (!api) {
    document.querySelector("#latest").textContent = "Android または iOS の Zoo でパッケージを開いてください。";
    return;
  }

  const controls = document.querySelector("#controls");
  const history = document.querySelector("#history");
  const latest = document.querySelector("#latest");
  const logKey = "zap-api-tester:";
  let entries = [];
  let selectedImage;
  let busy = false;
  try {
    if (window.name.startsWith(logKey)) entries = JSON.parse(window.name.slice(logKey.length));
  } catch {
    entries = [];
  }

  function renderLog() {
    history.replaceChildren(...entries.map(({ title, detail }) => {
      const item = document.createElement("li");
      item.append(title);
      const pre = document.createElement("pre");
      pre.textContent = detail;
      item.append(pre);
      return item;
    }));
  }

  function saveLog() {
    window.name = logKey + JSON.stringify(entries);
    renderLog();
  }

  function record(name, status, result, ms) {
    const title = `${name} · ${status}${ms === undefined ? "" : ` · ${ms.toFixed(1)} ms`}`;
    const json = JSON.stringify(result ?? null, null, 2);
    entries.unshift({ title, detail: json.length > 1200 ? json.slice(0, 1200) + "\n…" : json });
    entries = entries.slice(0, 30);
    latest.textContent = title;
    saveLog();
  }

  renderLog();
  document.querySelector("#clear-log").onclick = () => {
    entries = [];
    latest.textContent = "ログを消去しました。";
    saveLog();
  };

  for (const event of ["launch", "page", "appearance", "show", "hide"]) {
    api.on(event, (data) => {
      if (event === "appearance") document.documentElement.dataset.theme = data.theme;
      record(event, "イベント", data);
    });
  }

  function group(title, fields = "", open = false) {
    const section = document.createElement("details");
    section.open = open;
    section.innerHTML = `<summary>${title}</summary>${fields}<div class="actions"></div>`;
    controls.append(section);
    return section.querySelector(".actions");
  }

  function action(group, name, invoke, format = (result) => result, expectedError) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    group.append(button);
    button.onclick = async () => {
      if (busy) return;
      busy = true;
      for (const control of controls.querySelectorAll("button")) control.disabled = true;
      latest.textContent = `${name} を実行中`;
      const start = performance.now();
      try {
        const result = format(await invoke());
        record(name, expectedError ? "FAIL" : "応答", result, performance.now() - start);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = expectedError ? (message === expectedError ? "PASS" : "FAIL") : "エラー";
        record(name, status, { error: message, ...(expectedError && { expected: expectedError }) }, performance.now() - start);
      } finally {
        busy = false;
        for (const control of controls.querySelectorAll("button")) control.disabled = false;
      }
    };
  }

  const value = (id) => document.querySelector("#" + id).value;
  const testKey = "api-tester";
  const testText = "ZAP API テスターの検証用データ";
  const sample = {
    contentType: "image/png",
    body: "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAQklEQVR4nGPg07HFipadfo0VkaqeYdSCUQuGgAXUMgiX+lELRi0YChZQyyBc6kctGLVgKFhALYNwqR+1YNSCIWABAIXRpkzm729uAAAAAElFTkSuQmCC",
  };
  const summarizeBody = ({ body, ...rest }) => ({ ...rest, base64Characters: body.length, sample: body.slice(0, 96) });
  const base64Url = (bytes) => btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

  const nav = group("ナビゲーション・イベント", "<p>サブページへ移動して戻ると履歴とイベントを確認できます。</p>", true);
  action(nav, "getLaunchOptions", () => api.getLaunchOptions());
  action(nav, "navigateTo", () => api.navigateTo({ url: "probe.html?via=navigateTo&value=Zoo%20App" }));
  action(nav, "redirectTo", () => api.redirectTo({ url: "probe.html?via=redirectTo" }));
  action(nav, "navigateBack", () => api.navigateBack({ delta: 1 }));
  action(nav, "reLaunch", () => api.reLaunch({ url: "index.html?via=reLaunch" }));
  action(nav, "switchTab", () => api.switchTab({ url: "probe.html?via=switchTab" }));

  const display = group("UI・表示");
  action(display, "showToast", () => api.showToast({ title: testText }));
  action(display, "showModal", () => api.showModal({ title: "表示テスト", content: "OK またはキャンセルを選んでください。" }));
  action(display, "showActionSheet", () => api.showActionSheet({ items: ["項目 A", "項目 B", "項目 C"] }));
  action(display, "showLoading → hideLoading", async () => {
    await api.showLoading({ title: "表示テスト（約 1 秒）" });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } finally {
      await api.hideLoading();
    }
    return { shown: true, hidden: true };
  });
  action(display, "hideLoading", () => api.hideLoading());
  action(display, "setNavigationBarTitle", () => api.setNavigationBarTitle({ title: "ZAP の表示テスト" }));
  action(display, "setNavigationBarColor", () => api.setNavigationBarColor({ color: "#A6CBEB" }));

  const storage = group("ストレージ", "<p>clearStorage はこのテスト App の保存データを消去します。</p>");
  action(storage, "setStorage", () => api.setStorage({ key: testKey, data: { text: testText, number: 42 } }));
  action(storage, "getStorage", () => api.getStorage({ key: testKey }));
  action(storage, "removeStorage", () => api.removeStorage({ key: testKey }));
  action(storage, "clearStorage", () => api.clearStorage());
  action(storage, "getStorageInfo", () => api.getStorageInfo());
  action(storage, "97 UTF-16 コード単位のキー", () => api.setStorage({
    key: "🔑".repeat(48) + "x", data: null,
  }), undefined, "ZAP_INVALID_ARGUMENT");

  const network = group("ネットワーク", `
    <p>拒否の確認には宣言外の URL を指定します。アップロードは同梱のテスト画像だけを送信します。</p>
    <label>HTTPS URL（HTTP 操作共通）<input id="http" type="url" value="https://example.org/" spellcheck="false"></label>
    <label>WSS URL（応答を返すテスト先）<input id="wss" type="url" value="wss://example.org/" spellcheck="false"></label>`);
  action(network, "request", () => api.request({ url: value("http"), method: "GET" }), summarizeBody);
  action(network, "uploadFile", () => api.uploadFile({ url: value("http"), ...sample }), summarizeBody);
  action(network, "downloadFile", () => api.downloadFile({ url: value("http") }), summarizeBody);
  action(network, "connectSocket", () => api.connectSocket({ url: value("wss"), messages: ["ZAP API test"], receive: 1 }));
  action(network, "宣言外オリジンに request", () => api.request({ url: "https://example.net/" }), summarizeBody);
  action(network, "宣言外オリジンに connectSocket", () => api.connectSocket({ url: "wss://example.net/", receive: 1 }));

  const scopes = ["network", "profile", "clipboard", "location", "media", "share", "notify", "login"];
  const auth = group("認証・権限", `
    <label>権限<select id="scope">${scopes.map((scope) => `<option>${scope}</option>`).join("")}</select></label>
    <label>登録済み HTTPS コールバック<input id="callback" type="url" placeholder="https://example.org/callback" spellcheck="false"></label>
    <p>login は短命なコードの受領を確認します。コードと照合用 verifier は表示・保存しません。</p>`);
  action(auth, "getSetting", () => api.getSetting());
  action(auth, "authorize", () => api.authorize({ scope: value("scope") }));
  action(auth, "getUserProfile", () => api.getUserProfile(), ({ displayName }) => ({ displayNameReceived: Boolean(displayName) }));
  action(auth, "login", async () => {
    const redirectUri = value("callback");
    if (new URL(redirectUri).protocol !== "https:") throw new Error("HTTPS コールバックを指定してください");
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const codeChallenge = base64Url(await zapTesterChallenge(verifier));
    const { code } = await api.login({ redirectUri, codeChallenge });
    if (typeof code !== "string" || !code) throw new Error("コードを受け取れませんでした");
    return { method: "S256", codeReceived: true, codeLength: code.length };
  });

  const zoo = group("Zoo 連携", '<canvas id="qr" hidden aria-label="テスト用の起動 QR コード" role="img"></canvas>');
  for (const target of ["link", "qr", "channel", "timeline"]) {
    action(zoo, `share (${target})`, () => api.share({
      url: "probe.html?via=share", target,
      ...(["channel", "timeline"].includes(target) && { text: testText }),
    }), ({ url, qr }) => {
      if (!qr) return { url };
      const canvas = document.querySelector("#qr");
      canvas.width = canvas.height = qr.length + 8;
      const context = canvas.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "#000";
      qr.forEach((row, y) => row.forEach((dark, x) => { if (dark) context.fillRect(x + 4, y + 4, 1, 1); }));
      canvas.hidden = false;
      return { url, qrSize: qr.length };
    });
  }
  action(zoo, "notify", () => api.notify({ title: testText }));

  const device = group("端末・メディア", "<p>クリップボードへの書き込みは既存の内容を置き換えます。QR 読み取りでは QR が写った画像を選びます。</p>");
  action(device, "getSystemInfo", () => api.getSystemInfo());
  action(device, "readAsset (JSON)", async () => (await api.readAsset({ path: "sample.json" })).json());
  action(device, "readAsset (Wasm)", async () => {
    const response = await api.readAsset({ path: "sample.wasm" });
    await WebAssembly.instantiate(await response.arrayBuffer());
    return "Wasm を読み込みました";
  });
  action(device, "setClipboardData", () => api.setClipboardData({ data: testText }));
  action(device, "getClipboardData", () => api.getClipboardData(), (text) => ({ characters: text.length, matchesTestText: text === testText }));
  action(device, "chooseImage", () => api.chooseImage(), (image) => {
    selectedImage = image;
    return { contentType: image.contentType, base64Characters: image.body.length };
  });
  action(device, "previewImage", () => api.previewImage(selectedImage ?? sample));
  action(device, "scanCode", () => api.scanCode(), ({ result }) => ({ scanned: true, characters: result.length }));
  action(device, "vibrateShort", () => api.vibrateShort());
  action(device, "getLocation", () => api.getLocation(), ({ latitude, longitude, accuracy }) => ({
    coordinatesReceived: Number.isFinite(latitude) && Number.isFinite(longitude), accuracy,
  }));

  const payment = group("Lilac 決済");
  action(payment, "requestPayment（未接続）", () => api.requestPayment({ intentId: "zap-api-tester-unconfigured" }), undefined, "ZAP_PAYMENT_UNAVAILABLE");

  const diagnostics = group("セキュリティ境界", '<p>オンラインの実機で実行してください。直接 API の拒否結果をログに表示します。</p><pre id="diagnosis" hidden></pre>');
  action(diagnostics, "直接通信の遮断を確認", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const fetchResult = fetch("https://example.org/", {
      mode: "no-cors", credentials: "omit", signal: controller.signal,
    }).then(
      () => "FAIL: 応答を受信",
      (error) => controller.signal.aborted || !navigator.onLine
        ? "FAIL: オフラインまたは時間切れで判定不可"
        : `PASS: リクエストが拒否された (${error.name})`,
    ).finally(() => clearTimeout(timer));
    const checkConstructor = (create) => {
      try {
        create().close();
        return "FAIL: インスタンスを作成できた";
      } catch (error) {
        return `PASS: インスタンスを作成できない (${error.name})`;
      }
    };
    const results = {
      WebSocket: checkConstructor(() => new WebSocket("wss://example.org/")),
      RTCPeerConnection: checkConstructor(() => new RTCPeerConnection()),
      fetch: await fetchResult,
    };
    const output = document.querySelector("#diagnosis");
    output.textContent = Object.entries(results).map(([name, result]) => `${name} — ${result}`).join("\n");
    output.hidden = false;
    return results;
  });
})();
