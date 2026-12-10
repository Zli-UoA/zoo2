//! 同梱の Leptos の画面。ログインと、起動・設定のエラーの表示だけを持つ。メッセージ画面は
//! 廃止した（ログインしたら、Rust 側がウィンドウを `https://zli.chat` の画面へ移す）。

mod tauri;

use leptos::{prelude::*, task::spawn_local};
use zoo2_client_types::ipc::{
    IpcError, LoginFailed, LoginPrompt, SessionInfo, SessionState, command, event,
};

fn main() {
    console_error_panic_hook::set_once();
    leptos::mount::mount_to_body(App);
}

#[derive(Clone, Copy)]
struct Ctx {
    session: RwSignal<Option<SessionInfo>>,
    error: RwSignal<Option<String>>,
    starting: RwSignal<bool>,
}

impl Ctx {
    fn report(&self, result: Result<(), IpcError>) {
        if let Err(err) = result {
            self.error.set(Some(err.message));
        }
    }

    fn set_session(&self, info: SessionInfo) {
        if !matches!(info.state, SessionState::LoggedOut) {
            self.starting.set(false);
        }
        self.session.set(Some(info));
    }
}

#[component]
fn App() -> impl IntoView {
    let ctx = Ctx {
        session: RwSignal::new(None),
        error: RwSignal::new(None),
        starting: RwSignal::new(false),
    };
    provide_context(ctx);

    spawn_local(async move {
        tauri::listen(event::SESSION, move |info: SessionInfo| {
            ctx.set_session(info)
        })
        .await;
        tauri::listen(event::LOGIN_FAILED, move |failed: LoginFailed| {
            ctx.error.set(Some(failed.message));
        })
        .await;
        match tauri::invoke0::<SessionInfo>(command::SESSION).await {
            Ok(info) => ctx.set_session(info),
            Err(err) => ctx.error.set(Some(err.message)),
        }
    });

    view! {
        <Show when=move || ctx.error.get().is_some()>
            <div class="error" on:click=move |_| ctx.error.set(None)>
                {move || ctx.error.get().unwrap_or_default()}
            </div>
        </Show>
        {move || match ctx.session.get().map(|s| s.state) {
            // ログインしたら、Rust 側がウィンドウをリモートの画面へ移す。それまでは読み込み中の表示。
            Some(SessionState::Ready { .. }) => view! { <Login state=Some(SessionState::Starting) /> },
            state => view! { <Login state=state /> },
        }}
    }
}

#[component]
fn ZooMark() -> impl IntoView {
    view! {
        <svg class="auth-logo" viewBox="0 0 256 256" aria-hidden="true">
            <g transform="translate(42.905 41.975) scale(.93)">
                <path
                    d="M91.0854 60C107.654 60 121.085 46.5685 121.085 30C121.085 13.4315 107.654 0 91.0854 0C74.5169 0 61.0854 13.4315 61.0854 30C61.0854 46.5685 74.5169 60 91.0854 60Z"
                    fill="currentColor"
                />
                <path
                    d="M152.171 82.2368C168.739 82.2368 182.171 68.8054 182.171 52.2368C182.171 35.6683 168.739 22.2368 152.171 22.2368C135.602 22.2368 122.171 35.6683 122.171 52.2368C122.171 68.8054 135.602 82.2368 152.171 82.2368Z"
                    fill="currentColor"
                />
                <path
                    d="M30 82.2368C46.5685 82.2368 60 68.8054 60 52.2368C60 35.6683 46.5685 22.2368 30 22.2368C13.4315 22.2368 0 35.6683 0 52.2368C0 68.8054 13.4315 82.2368 30 82.2368Z"
                    fill="currentColor"
                />
                <path
                    d="M91.0859 65C124.223 65.0003 151.086 91.8631 151.086 125C151.086 157.878 124.641 184.58 91.8613 184.995L91.0859 185H37.0859C33.7722 185 31.085 182.314 31.085 179V125C31.085 91.8629 57.9489 65 91.0859 65Z"
                    fill="currentColor"
                />
            </g>
        </svg>
    }
}

#[component]
fn ExternalLinkIcon() -> impl IntoView {
    view! {
        <svg
            class="auth-btn-icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
        >
            <path d="M15 3h6v6" />
            <path d="M10 14 21 3" />
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
        </svg>
    }
}

#[component]
fn Login(state: Option<SessionState>) -> impl IntoView {
    let ctx = expect_context::<Ctx>();
    let starting = ctx.starting;
    // 既定はブラウザー（認可コード + PKCE）。ブラウザーを開けない環境のために、確認コード
    // （デバイス認可）でも始められる。
    let begin = move |method: &'static str| {
        if starting.get_untracked() {
            return;
        }
        starting.set(true);
        ctx.error.set(None);
        spawn_local(async move {
            if let Err(err) = tauri::invoke::<LoginPrompt>(
                command::START_LOGIN,
                serde_json::json!({ "method": method }),
            )
            .await
            {
                ctx.error.set(Some(err.message));
            }
            starting.set(false);
        });
    };
    let start = move |_| begin("browser");
    let start_device = move |_| begin("device");
    let cancel = move |_| {
        spawn_local(async move {
            ctx.report(tauri::invoke0::<()>(command::CANCEL_LOGIN).await);
        });
    };
    let panel = match state {
        None | Some(SessionState::Starting) => view! {
            <div class="auth-eyebrow">
                <span class="auth-pill" aria-hidden="true"></span>
                <span>"ZOO2 DESKTOP"</span>
            </div>
            <h1 class="auth-title">"読み込んでいます"</h1>
            <p class="auth-lead">"セッションを確認しています…"</p>
            <div class="auth-status">
                <span class="auth-dot" aria-hidden="true"></span>
                <span>"しばらくお待ちください"</span>
            </div>
        }
        .into_any(),
        Some(SessionState::LoggedOut) => view! {
            <div class="auth-eyebrow">
                <span class="auth-pill" aria-hidden="true"></span>
                <span>"WELCOME BACK"</span>
            </div>
            <h1 class="auth-title">"ログイン"</h1>
            <p class="auth-lead">"zoo2 を始めるには、ブラウザーで Zli アカウントを認証してください。"</p>
            <div class="auth-actions">
                <button
                    type="button"
                    class="auth-btn auth-btn-primary"
                    disabled=move || starting.get()
                    on:click=start
                >
                    <ExternalLinkIcon />
                    <span>
                        {move || if starting.get() { "ブラウザーを開いています…" } else { "ブラウザーでログイン" }}
                    </span>
                </button>
            </div>
            <p class="auth-hint">"ボタンを押すと、通常は既定のブラウザーが自動で開きます。開かない場合は、次の画面から手動で開けます。"</p>
            <div class="auth-fallback">
                <p class="auth-fallback-note">"ブラウザーが開けない環境では、確認コードでもログインできます。"</p>
                <button
                    type="button"
                    class="auth-btn auth-btn-outline"
                    disabled=move || starting.get()
                    on:click=start_device
                >
                    "確認コードでログイン"
                </button>
            </div>
        }
        .into_any(),
        Some(SessionState::LoggingIn {
            login: LoginPrompt::Browser(login),
        }) => view! {
            <div class="auth-eyebrow">
                <span class="auth-pill" aria-hidden="true"></span>
                <span>"BROWSER LOGIN"</span>
            </div>
            <h1 class="auth-title">"ブラウザーで承認"</h1>
            <p class="auth-lead">"開いたブラウザーでログインを済ませると、このアプリに戻ります。"</p>
            <div class="auth-status">
                <span class="auth-dot" aria-hidden="true"></span>
                <span>"承認を待っています…"</span>
            </div>
            <div class="auth-actions">
                <a
                    class="auth-btn auth-btn-primary"
                    href=login.url.clone()
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    <ExternalLinkIcon />
                    <span>"ブラウザーで開く"</span>
                </a>
                <button type="button" class="auth-btn auth-btn-outline" on:click=cancel>
                    "中止"
                </button>
            </div>
            <div class="auth-fallback">
                <p class="auth-fallback-note">"自動で開かない場合は上のボタンを押してください。ブラウザーが開けない環境では、確認コードでもログインできます。"</p>
                <button
                    type="button"
                    class="auth-btn auth-btn-outline"
                    disabled=move || starting.get()
                    on:click=start_device
                >
                    "確認コードでログイン"
                </button>
            </div>
        }
        .into_any(),
        Some(SessionState::LoggingIn {
            login: LoginPrompt::Device(login),
        }) => {
            let has_complete = login.verification_uri_complete.is_some();
            let lead = if !login.auto_open {
                "下の「ブラウザーで開く」を押し、表示された画面に確認コードを入力して承認してください。"
            } else if has_complete {
                "開いたブラウザーの画面に表示されているコードが一致しているか確かめて承認してください。"
            } else {
                "開いたブラウザーの画面に下の確認コードを入力して承認してください。"
            };
            let url = login
                .verification_uri_complete
                .clone()
                .unwrap_or(login.verification_uri.clone());
            view! {
                <div class="auth-eyebrow">
                    <span class="auth-pill" aria-hidden="true"></span>
                    <span>"DEVICE AUTHORIZATION"</span>
                </div>
                <h1 class="auth-title">"ブラウザーで承認"</h1>
                <p class="auth-lead">{lead}</p>
                <div class="auth-code-card">
                    <span class="auth-code-label">"確認コード"</span>
                    <p class="auth-code">{login.user_code}</p>
                </div>
                <div class="auth-status">
                    <span class="auth-dot" aria-hidden="true"></span>
                    <span>"承認を待っています…"</span>
                </div>
                <div class="auth-actions">
                    <a
                        class="auth-btn auth-btn-primary"
                        href=url.clone()
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        <ExternalLinkIcon />
                        <span>"ブラウザーで開く"</span>
                    </a>
                    <button type="button" class="auth-btn auth-btn-outline" on:click=cancel>
                        "中止"
                    </button>
                </div>
                <div class="auth-fallback">
                    <p class="auth-fallback-note">"自動で開かない場合は上のボタンまたは下のリンクを押してください。"</p>
                    <a class="auth-url" href=url.clone() target="_blank" rel="noopener noreferrer">{url.clone()}</a>
                </div>
            }
            .into_any()
        }
        Some(SessionState::Failed { message }) => view! {
            <div class="auth-eyebrow">
                <span class="auth-pill" aria-hidden="true"></span>
                <span>"STARTUP ERROR"</span>
            </div>
            <h1 class="auth-title">"起動できませんでした"</h1>
            <pre class="auth-failed">{message}</pre>
        }
        .into_any(),
        Some(SessionState::Ready { .. }) => ().into_any(),
    };
    view! {
        <div class="auth-shell">
            <aside class="auth-hero" aria-hidden="true">
                <div class="auth-hero-inner">
                    <ZooMark />
                </div>
            </aside>
            <main class="auth-main">
                <section class="auth-card">{panel}</section>
            </main>
        </div>
    }
}
