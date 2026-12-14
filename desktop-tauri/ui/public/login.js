// 同梱のログイン画面。ログインと、起動・設定のエラーの表示だけを持つ。
// 状態は Rust 側 (src-tauri/src/core.rs) から zoo://session で届き、操作は zoo_start_login など
// のコマンドで返す。ログインが済んだら、Rust 側がウィンドウを zli.chat の画面へ移す。
// 値は textContent で入れる (エラーの文言や URL を HTML として解釈しない)。
(function () {
  "use strict";

  const tauri = window.__TAURI__;
  let session = null;
  let starting = false;
  let error = null;

  const SVG_NS = "http://www.w3.org/2000/svg";

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children) {
      if (child) node.append(child);
    }
    return node;
  }

  function svg(tag, attrs, ...children) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, value);
    for (const child of children) node.append(child);
    return node;
  }

  function zooMark() {
    const paths = [
      "M91.0854 60C107.654 60 121.085 46.5685 121.085 30C121.085 13.4315 107.654 0 91.0854 0C74.5169 0 61.0854 13.4315 61.0854 30C61.0854 46.5685 74.5169 60 91.0854 60Z",
      "M152.171 82.2368C168.739 82.2368 182.171 68.8054 182.171 52.2368C182.171 35.6683 168.739 22.2368 152.171 22.2368C135.602 22.2368 122.171 35.6683 122.171 52.2368C122.171 68.8054 135.602 82.2368 152.171 82.2368Z",
      "M30 82.2368C46.5685 82.2368 60 68.8054 60 52.2368C60 35.6683 46.5685 22.2368 30 22.2368C13.4315 22.2368 0 35.6683 0 52.2368C0 68.8054 13.4315 82.2368 30 82.2368Z",
      "M91.0859 65C124.223 65.0003 151.086 91.8631 151.086 125C151.086 157.878 124.641 184.58 91.8613 184.995L91.0859 185H37.0859C33.7722 185 31.085 182.314 31.085 179V125C31.085 91.8629 57.9489 65 91.0859 65Z",
    ];
    const group = svg(
      "g",
      { transform: "translate(42.905 41.975) scale(.93)" },
      ...paths.map((d) => svg("path", { d, fill: "currentColor" })),
    );
    return svg(
      "svg",
      { class: "auth-logo", viewBox: "0 0 256 256", "aria-hidden": "true" },
      group,
    );
  }

  function externalLinkIcon() {
    return svg(
      "svg",
      {
        class: "auth-btn-icon",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      },
      svg("path", { d: "M15 3h6v6" }),
      svg("path", { d: "M10 14 21 3" }),
      svg("path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }),
    );
  }

  function eyebrow(label) {
    return el(
      "div",
      { class: "auth-eyebrow" },
      el("span", { class: "auth-pill", "aria-hidden": "true" }),
      el("span", { text: label }),
    );
  }

  function status(label) {
    return el(
      "div",
      { class: "auth-status" },
      el("span", { class: "auth-dot", "aria-hidden": "true" }),
      el("span", { text: label }),
    );
  }

  // 承認の URL は http(s) だけをリンクにする。
  function safeHref(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function openLink(url, className, ...children) {
    return el(
      "a",
      { class: className, href: safeHref(url) || undefined, target: "_blank", rel: "noopener noreferrer" },
      ...children,
    );
  }

  async function invoke(command, args) {
    return tauri.core.invoke(command, args || {});
  }

  function showError(err) {
    error = err && err.message ? err.message : String(err);
    render();
  }

  function begin(method) {
    if (starting) return;
    starting = true;
    error = null;
    render();
    invoke("zoo_start_login", { method })
      .catch(showError)
      .finally(() => {
        starting = false;
        render();
      });
  }

  function cancel() {
    invoke("zoo_cancel_login").catch(showError);
  }

  function fallbackDevice(note) {
    return el(
      "div",
      { class: "auth-fallback" },
      el("p", { class: "auth-fallback-note", text: note }),
      el("button", {
        type: "button",
        class: "auth-btn auth-btn-outline",
        disabled: starting,
        text: "確認コードでログイン",
        onclick: () => begin("device"),
      }),
    );
  }

  function panel(state) {
    switch (state && state.state) {
      case "logged_out":
        return [
          eyebrow("WELCOME BACK"),
          el("h1", { class: "auth-title", text: "ログイン" }),
          el("p", {
            class: "auth-lead",
            text: "zoo2 を始めるには、ブラウザーで Zli アカウントを認証してください。",
          }),
          el(
            "div",
            { class: "auth-actions" },
            el(
              "button",
              {
                type: "button",
                class: "auth-btn auth-btn-primary",
                disabled: starting,
                onclick: () => begin("browser"),
              },
              externalLinkIcon(),
              el("span", { text: starting ? "ブラウザーを開いています…" : "ブラウザーでログイン" }),
            ),
          ),
          el("p", {
            class: "auth-hint",
            text: "ボタンを押すと、通常は既定のブラウザーが自動で開きます。開かない場合は、次の画面から手動で開けます。",
          }),
          fallbackDevice("ブラウザーが開けない環境では、確認コードでもログインできます。"),
        ];
      case "logging_in": {
        const login = state.login || {};
        if (login.kind === "browser") {
          return [
            eyebrow("BROWSER LOGIN"),
            el("h1", { class: "auth-title", text: "ブラウザーで承認" }),
            el("p", {
              class: "auth-lead",
              text: "開いたブラウザーでログインを済ませると、このアプリに戻ります。",
            }),
            status("承認を待っています…"),
            el(
              "div",
              { class: "auth-actions" },
              openLink(login.url, "auth-btn auth-btn-primary", externalLinkIcon(), el("span", { text: "ブラウザーで開く" })),
              el("button", { type: "button", class: "auth-btn auth-btn-outline", text: "中止", onclick: cancel }),
            ),
            fallbackDevice(
              "自動で開かない場合は上のボタンを押してください。ブラウザーが開けない環境では、確認コードでもログインできます。",
            ),
          ];
        }
        const url = login.verification_uri_complete || login.verification_uri;
        const lead = !login.auto_open
          ? "下の「ブラウザーで開く」を押し、表示された画面に確認コードを入力して承認してください。"
          : login.verification_uri_complete
            ? "開いたブラウザーの画面に表示されているコードが一致しているか確かめて承認してください。"
            : "開いたブラウザーの画面に下の確認コードを入力して承認してください。";
        return [
          eyebrow("DEVICE AUTHORIZATION"),
          el("h1", { class: "auth-title", text: "ブラウザーで承認" }),
          el("p", { class: "auth-lead", text: lead }),
          el(
            "div",
            { class: "auth-code-card" },
            el("span", { class: "auth-code-label", text: "確認コード" }),
            el("p", { class: "auth-code", text: login.user_code || "" }),
          ),
          status("承認を待っています…"),
          el(
            "div",
            { class: "auth-actions" },
            openLink(url, "auth-btn auth-btn-primary", externalLinkIcon(), el("span", { text: "ブラウザーで開く" })),
            el("button", { type: "button", class: "auth-btn auth-btn-outline", text: "中止", onclick: cancel }),
          ),
          el(
            "div",
            { class: "auth-fallback" },
            el("p", {
              class: "auth-fallback-note",
              text: "自動で開かない場合は上のボタンまたは下のリンクを押してください。",
            }),
            openLink(url, "auth-url", document.createTextNode(url || "")),
          ),
        ];
      }
      case "failed":
        return [
          eyebrow("STARTUP ERROR"),
          el("h1", { class: "auth-title", text: "起動できませんでした" }),
          el("pre", { class: "auth-failed", text: state.message || "" }),
        ];
      default:
        // 状態が分からない間と、ログインが済んで zli.chat へ移る前。
        return [
          eyebrow("ZOO2 DESKTOP"),
          el("h1", { class: "auth-title", text: "読み込んでいます" }),
          el("p", { class: "auth-lead", text: "セッションを確認しています…" }),
          status("しばらくお待ちください"),
        ];
    }
  }

  function render() {
    const state = session && session.state;
    const nodes = [];
    if (error) {
      nodes.push(
        el("div", { class: "error", role: "alert", text: error, onclick: () => { error = null; render(); } }),
      );
    }
    nodes.push(
      el(
        "div",
        { class: "auth-shell" },
        el("aside", { class: "auth-hero", "aria-hidden": "true" }, el("div", { class: "auth-hero-inner" }, zooMark())),
        el("main", { class: "auth-main" }, el("section", { class: "auth-card" }, ...panel(state))),
      ),
    );
    document.body.replaceChildren(...nodes);
  }

  function setSession(info) {
    if (!info.state || info.state.state !== "logged_out") starting = false;
    session = info;
    render();
  }

  async function start() {
    render();
    if (!tauri) {
      showError("アプリの外では使えません");
      return;
    }
    await tauri.event.listen("zoo://session", (event) => setSession(event.payload));
    await tauri.event.listen("zoo://login-failed", (event) => showError(event.payload.message));
    try {
      setSession(await invoke("zoo_session"));
    } catch (err) {
      showError(err);
    }
  }

  start();
})();
