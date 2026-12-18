use super::*;
use axum::{
    Json, Router,
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, KeyInit, Mac};
use std::{net::IpAddr, time::Duration};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/apps/v1/socket-ticket", post(ticket))
        .route("/api/apps/v1/socket", get(socket))
        .layer(axum::middleware::map_response(super::no_store))
}
#[derive(Deserialize)]
struct TicketQuery {
    ticket: String,
}
async fn ticket(State(s): State<AppState>, p: Principal) -> Result<Json<Value>, AppError> {
    if p.delegated {
        return Err(AppError::Forbidden(
            "Use a bot token for event delivery".into(),
        ));
    }
    if p.manifest.transport != Transport::Websocket {
        return Err(AppError::BadRequest("App uses HTTP delivery".into()));
    }
    let raw = secret("zoo_ws_");
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("INSERT INTO app_socket_tickets(ticket_hash,credential_id,expires_at) VALUES($1,$2,now()+interval '30 seconds')").bind(hash(&raw)).bind(p.credential_id).exec(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(
        json!({"ticket":raw,"expires_in":30,"path":"/api/apps/v1/socket"}),
    ))
}
async fn socket(
    State(s): State<AppState>,
    Query(q): Query<TicketQuery>,
    upgrade: WebSocketUpgrade,
) -> Result<axum::response::Response, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let v=one(&mut tx,"UPDATE app_socket_tickets SET used_at=now() WHERE ticket_hash=$1 AND expires_at>now() AND used_at IS NULL RETURNING json_build_object('credential',credential_id)::text",&[&hash(&q.ticket)]).await?;
    let credential = v["credential"].as_str().unwrap().to_owned();
    let v=one(&mut tx,"SELECT json_build_object('id',i.id)::text FROM app_credentials t JOIN app_installations i ON i.id=t.installation_id JOIN apps a ON a.id=i.app_id WHERE t.id=$1 AND t.revoked_at IS NULL AND t.expires_at>now() AND i.active AND a.status='installed' AND i.manifest::jsonb->>'transport'='websocket'",&[&credential]).await?;
    let installation = v["id"].as_str().unwrap().to_owned();
    lock_installation(&mut tx, &installation).await?;
    let live=one(&mut tx,&format!("SELECT json_build_object('revision',i.revision)::text {LIVE_CREDENTIAL} AND t.id=$1 AND t.user_id IS NULL AND i.manifest::jsonb->>'transport'='websocket'"),&[&credential]).await?;
    let revision = live["revision"].to_string();
    let count=one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM app_socket_sessions WHERE installation_id=$1 AND expires_at>now()",&[&installation]).await?;
    if count["count"].as_u64().unwrap_or(0) >= 4 {
        return Err(AppError::RateLimited);
    }
    let session = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO app_socket_sessions VALUES($1,$2,now()+interval '30 seconds')",
    )
    .bind(session.as_str())
    .bind(installation.as_str())
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(upgrade
        .max_message_size(64 * 1024)
        .on_upgrade(move |ws| run_socket(s, ws, installation, credential, session, revision)))
}
async fn active_revision(s: &AppState, credential: &str, revision: &str) -> Result<bool, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    session_active(&mut tx, credential, revision).await
}
/// WebSocket 向け。リースは 3 秒。
pub async fn claim(db: &toasty::Db, installation: &str) -> Result<Option<Value>, AppError> {
    claim_filtered(db, installation, false, 3, None).await
}
/// HTTP 配信向け。送信のタイムアウト（3 秒）に ACK を書く余裕を足して、リースは 5 秒。
/// 送信が遅くても、ACK 前にリースが切れて別のワーカーに取り直される窓を作らない。
///
/// `stop` が true になった後は、advisory lock を待っていた claim も、ロックを取った後・リースを
/// 更新する前に None で戻る（停止通知より前に始まった claim が、停止後にリースを取らない）。
pub async fn claim_http(
    db: &toasty::Db,
    installation: &str,
    stop: &tokio::sync::watch::Receiver<bool>,
) -> Result<Option<Value>, AppError> {
    claim_filtered(db, installation, false, HTTP_LEASE_SECS, Some(stop)).await
}
const HTTP_LEASE_SECS: u32 = 5;
async fn claim_filtered(
    db: &toasty::Db,
    installation: &str,
    terminal_only: bool,
    lease_secs: u32,
    stop: Option<&tokio::sync::watch::Receiver<bool>>,
) -> Result<Option<Value>, AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    // Serialize only dispatchers for this installation, never source transactions.
    one(&mut tx,"SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",&[&format!("app-dispatch:{installation}")]).await?;
    // ロック待ちの間に停止通知が来ていたら、何も更新せず（トランザクションは破棄）戻る。
    if stop.is_some_and(|s| *s.borrow()) {
        return Ok(None);
    }
    let usage=one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM app_deliveries WHERE installation_id=$1 AND first_delivered_at>=date_trunc('hour',now()) AND event_type<>'app.rate_limited' AND NOT app_event_quota_exempt(event_type)",&[installation]).await?;
    let limited = usage["count"].as_u64().unwrap_or(0) >= 30000;
    if limited {
        super::events::emit(
            &mut tx,
            "app.rate_limited",
            json!({"installation_id":installation,"limit":30000}),
            None,
            None,
            None,
            Some(installation),
        )
        .await?;
    }
    // リースの起点は now()（トランザクション開始）ではなく clock_timestamp()。advisory lock の
    // 待ちで開始から時間が経つと、リースが実質的に短くなり送信中に再取得されるため。
    // 初回の配信時刻（first_delivered_at。イベントを根拠にした書き込みの 15 分の起点）も、同じ理由で
    // advisory lock を取った後の clock_timestamp() にする。再配信では、保存済みの初回の時刻を変えない。
    // 他のインストールの履歴が多いと、推定件数が少なくなり、全候補を認可してから
    // ソートする計画が選ばれる。取得中だけ app_deliveries_claim_order の順に読み、
    // 最初の認可済み行で止める。入れ子の関数でソートのコスト補正による JIT 起動も避ける。
    one(
        &mut tx,
        "SELECT json_build_array(set_config('enable_sort','off',true),set_config('jit','off',true))::text",
        &[],
    ).await?;
    // ロック待ち中に作成された終了通知も、この文の開始時点で取得できるようにする。
    let lease = uuid::Uuid::new_v4().to_string();
    let rows=query(&mut tx,"WITH candidate AS(SELECT d.id FROM app_deliveries d WHERE d.installation_id=$1 AND app_delivery_allowed(d) AND (NOT $4::boolean OR d.event_type IN('app.uninstalled','tokens.revoked','app.deleted')) AND (NOT $3::boolean OR d.first_delivered_at IS NOT NULL OR app_event_quota_exempt(d.event_type)) AND d.acked_at IS NULL AND d.available_at<'infinity'::timestamptz AND d.available_at<=statement_timestamp() AND d.expires_at>statement_timestamp() AND (d.lease_until IS NULL OR d.lease_until<statement_timestamp()) ORDER BY CASE WHEN d.event_type='app.uninstalled' THEN 0 ELSE 1 END,d.created_at,d.id FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE app_deliveries d SET attempts=attempts+1,first_delivered_at=COALESCE(first_delivered_at,clock_timestamp()),lease_until=clock_timestamp()+make_interval(secs=>$5::text::int),lease_token=$2,available_at=clock_timestamp()+make_interval(secs=>LEAST(3600,power(2,LEAST(attempts+1,12))::integer)) FROM candidate c WHERE d.id=c.id RETURNING json_build_object('delivery_id',d.id,'ack_token',d.lease_token,'event',app_delivery_payload(d),'attempt',d.attempts)::text",&[installation,&lease,if limited {"true"}else{"false"},if terminal_only {"true"}else{"false"},&lease_secs.to_string()]).await?;
    tx.commit().await?;
    let value = rows.into_iter().next();
    if let Some(event) = &value {
        tracing::info!(
            delivery_id = event["delivery_id"].as_str().unwrap_or(""),
            event_id = event["event"]["id"].as_str().unwrap_or(""),
            attempt = event["attempt"].as_u64().unwrap_or(0),
            "App event claimed"
        );
    }
    Ok(value)
}
#[derive(Clone, Copy)]
pub enum DeliveryTarget<'a> {
    Http(&'a str, &'a str),
    WebSocket(&'a str),
    Session(&'a str, &'a str),
    Terminal,
}

/// claim 後に変わり得る権限・本文の公開状態・宛先を、同じリースの最新の行で確認する。
/// 外部 I/O の間はトランザクションを保持しない。
pub async fn can_send(
    db: &toasty::Db,
    event: &Value,
    target: DeliveryTarget<'_>,
) -> Result<bool, AppError> {
    can_send_before(
        db,
        event,
        target,
        tokio::time::Instant::now() + Duration::from_secs(3),
    )
    .await
}

async fn can_send_before(
    db: &toasty::Db,
    event: &Value,
    target: DeliveryTarget<'_>,
    deadline: tokio::time::Instant,
) -> Result<bool, AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    // Future の破棄だけでは PostgreSQL のロック待ちは止まらない。
    // プール待ちを差し引いた残り時間を、再認可の文にも設定する（0 は無制限）。
    let millis = deadline
        .saturating_duration_since(tokio::time::Instant::now())
        .as_millis();
    if millis == 0 {
        return Ok(false);
    }
    one(
        &mut tx,
        "SELECT to_json(set_config('statement_timeout',$1,true))::text",
        &[&format!("{millis}ms")],
    )
    .await?;
    let mut params = vec![
        event["delivery_id"].as_str().unwrap(),
        event["ack_token"].as_str().unwrap(),
    ];
    // HTTP ワーカーには app_credentials.id の参照権限を与えない。
    // SQL に埋め込むのは固定の条件だけで、接続ごとの値はすべてバインドする。
    let destination = match target {
        DeliveryTarget::Http(url, signing) => {
            params.extend([url, signing]);
            "i.manifest::jsonb->>'transport'='http' AND i.manifest::jsonb->>'event_url'=$3 AND i.signing_secret=$4"
        }
        DeliveryTarget::WebSocket(credential) | DeliveryTarget::Session(credential, _) => {
            let revision = if let DeliveryTarget::Session(_, revision) = target {
                revision
            } else {
                ""
            };
            params.extend([credential, revision]);
            r#"i.manifest::jsonb->>'transport'='websocket' AND i.active AND EXISTS (
                WITH connected AS MATERIALIZED (
                    SELECT installation_id, user_id, revoked_at, expires_at, scopes
                    FROM app_credentials WHERE id=$3
                )
                SELECT 1 FROM connected t JOIN apps a ON a.id=i.app_id
                JOIN users u ON u.id=a.bot_user_id
                WHERE t.installation_id=i.id AND t.user_id IS NULL
                AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp()
                AND t.scopes::jsonb <@ i.scopes::jsonb
                AND a.status='installed' AND a.deleted_at IS NULL AND NOT u.is_deactivated
                AND a.revision=i.revision AND ($4='' OR i.revision::text=$4))"#
        }
        DeliveryTarget::Terminal => {
            r#"i.manifest::jsonb->>'transport'='websocket'
                AND (delivery).event_type IN ('app.uninstalled','tokens.revoked','app.deleted')
                AND EXISTS (SELECT 1 FROM apps a WHERE a.id=i.app_id AND a.status='disabled')"#
        }
    };
    let sql = format!(
        r#"WITH leased AS MATERIALIZED (
 SELECT d AS delivery FROM app_deliveries d WHERE d.id=$1 AND d.lease_token=$2
 )
 SELECT app_delivery_payload(delivery)::text
 FROM leased JOIN app_installations i ON i.id=(delivery).installation_id
 WHERE (delivery).acked_at IS NULL
 AND (delivery).lease_until>clock_timestamp() AND (delivery).expires_at>clock_timestamp()
 AND {destination}
 AND app_delivery_allowed(delivery)"#
    );
    let rows = query(&mut tx, &sql, &params).await?;
    Ok(rows.first() == Some(&event["event"]))
}

/// ACK を記録し、成功時はイベント作成から ACK までの秒数を返す。
pub async fn ack(
    db: &toasty::Db,
    installation: &str,
    id: &str,
    lease: &str,
) -> Result<Option<f64>, AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"UPDATE app_deliveries SET acked_at=now(),lease_until=NULL,last_error=NULL WHERE id=$1 AND installation_id=$2 AND lease_token=$3 AND acked_at IS NULL RETURNING json_build_object('latency',extract(epoch from now()-created_at))::text",&[id,installation,lease]).await?;
    tx.commit().await?;
    Ok(rows.first().and_then(|v| v["latency"].as_f64()))
}
async fn run_socket(
    s: AppState,
    mut ws: WebSocket,
    installation: String,
    credential: String,
    session: String,
    revision: String,
) {
    let _ws_guard = crate::metrics::WsConnectionGuard::enter("app_delivery");
    run_socket_inner(&s, &mut ws, &installation, &credential, &session, &revision).await;
    let mut db = s.db.clone();
    if let Ok(mut tx) = db.transaction().await {
        let _ = toasty::sql::statement("DELETE FROM app_socket_sessions WHERE id=$1")
            .bind(session)
            .exec(&mut tx)
            .await;
        let _ = tx.commit().await;
    }
}
async fn run_socket_inner(
    s: &AppState,
    ws: &mut WebSocket,
    installation: &str,
    credential: &str,
    session: &str,
    revision: &str,
) {
    if ws
        .send(Message::Text(
            json!({"type":"hello","version":1,"installation_id":installation})
                .to_string()
                .into(),
        ))
        .await
        .is_err()
    {
        return;
    }
    let mut subscriptions: Vec<String> = Vec::new();
    let mut previous_presence = Value::Null;
    let mut ticks = tokio::time::interval(Duration::from_secs(1));
    let mut frames = FrameBudget::default();
    let mut last_presence = std::time::Instant::now() - Duration::from_secs(5);
    'socket: loop {
        tokio::select! {
        _=ticks.tick()=>{
         if !active_revision(s,credential,revision).await.unwrap_or(false){terminal_socket(s,ws,installation,None).await;break;}
         if !renew_socket(s,session).await.unwrap_or(false){break;}
         if !subscriptions.is_empty() && last_presence.elapsed()>=Duration::from_secs(5) {
          last_presence=std::time::Instant::now();
          match presence_snapshot(s,credential,revision,&subscriptions).await {
           Ok(snapshot)=>{if snapshot!=previous_presence {previous_presence=snapshot.clone();if ws.send(Message::Text(json!({"type":"presence_snapshot","users":snapshot}).to_string().into())).await.is_err(){break;}}},Err(_)=>break
          }
         }
         for _ in 0..16 {match claim(&s.db,installation).await{
          Ok(Some(event))=>{
           if !can_send(&s.db,&event,DeliveryTarget::Session(credential,revision)).await.unwrap_or(false){
            if !active_revision(s,credential,revision).await.unwrap_or(false){
             terminal_socket(s,ws,installation,Some(event)).await;
             break 'socket;
            }
            break;
           }
           if ws.send(Message::Text(event.to_string().into())).await.is_err(){break;}
          },Ok(None)=>break,Err(_)=>return
         }}
        },
        frame=ws.recv()=>{if !frames.allow(){break;}match frame{
         Some(Ok(Message::Text(text)))=>{
          if !active_revision(s,credential,revision).await.unwrap_or(false){terminal_socket(s,ws,installation,None).await;break;}
          if let Ok(v)=serde_json::from_str::<Value>(&text)
           && matches!(v["type"].as_str(),Some("presence_query"|"presence_sub")) {
            if !presence_allowed(s,installation).await.unwrap_or(false){if ws.send(Message::Text(json!({"type":"error","error":"presence_rate_limited"}).to_string().into())).await.is_err(){break;}continue;}
            let users=v["users"].as_array().filter(|ids|ids.len()<=500).and_then(|ids|ids.iter().map(|id|id.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>());
            let result=match users.as_ref(){Some(ids)=>presence_snapshot(s,credential,revision,ids).await,None=>Err(AppError::BadRequest("users must contain at most 500 user IDs".into()))};
            match result {Ok(snapshot)=>{if v["type"]=="presence_sub"{subscriptions=users.unwrap();previous_presence=snapshot.clone();}
            if ws.send(Message::Text(json!({"type":"presence_snapshot","request_id":v["id"],"users":snapshot}).to_string().into())).await.is_err(){break;}},Err(_)=>{if ws.send(Message::Text(json!({"type":"error","request_id":v["id"],"error":"Presence request denied or invalid"}).to_string().into())).await.is_err(){break;}}}
            continue;
           }
          if let Ok(v)=serde_json::from_str::<Value>(&text)&& let(Some(id),Some(token))=(v["ack"].as_str(),v["ack_token"].as_str())&& ack(&s.db,installation,id,token).await.is_err(){break;}
         },Some(Ok(Message::Ping(data)))=>{if ws.send(Message::Pong(data)).await.is_err(){break;}},Some(Ok(Message::Close(_)))|None|Some(Err(_))=>break,_=>{}
        }}
        }
    }
    let _ = ws
        .send(Message::Text(
            json!({"type":"goodbye","reason":"connection_closed"})
                .to_string()
                .into(),
        ))
        .await;
    let _ = ws.close().await;
}

async fn presence_snapshot(
    s: &AppState,
    credential: &str,
    revision: &str,
    users: &[String],
) -> Result<Value, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let identity=one(&mut tx,&format!("SELECT json_build_object('id',COALESCE(t.user_id,a.bot_user_id))::text {LIVE_CREDENTIAL} AND t.id=$1 AND i.revision::text=$2 AND t.scopes::jsonb ? 'users:read' AND i.scopes::jsonb ? 'users:read'"),&[credential,revision]).await?;
    let rows=query(&mut tx,"SELECT json_build_object('user_id',u.id,'presence',CASE WHEN u.is_deactivated THEN 'away' ELSE COALESCE(e.presence,'away') END)::text FROM users u LEFT JOIN user_event_settings e ON e.user_id=u.id WHERE $1::jsonb ? u.id AND (u.id=$2 OR NOT EXISTS(SELECT 1 FROM users WHERE id=$2 AND is_guest) OR EXISTS(SELECT 1 FROM channel_user me JOIN channel_user other ON other.channel_id=me.channel_id JOIN channels c ON c.id=me.channel_id WHERE me.user_id=$2 AND other.user_id=u.id AND c.deleted_at IS NULL)) ORDER BY u.id",&[&json!(users).to_string(),identity["id"].as_str().unwrap()]).await?;
    if !session_active(&mut tx, credential, revision).await? {
        return Err(AppError::Unauthorized(
            "Presence subscription expired".into(),
        ));
    }
    Ok(json!(rows))
}

async fn terminal_socket(
    s: &AppState,
    ws: &mut WebSocket,
    installation: &str,
    claimed: Option<Value>,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let _ = tokio::time::timeout_at(
        deadline,
        send_terminal_events(s, ws, installation, claimed, deadline),
    )
    .await;
}

async fn send_terminal_events(
    s: &AppState,
    ws: &mut WebSocket,
    installation: &str,
    claimed: Option<Value>,
    deadline: tokio::time::Instant,
) {
    let mut pending = claimed.filter(|e| {
        matches!(
            e["event"]["type"].as_str(),
            Some("app.uninstalled" | "tokens.revoked" | "app.deleted")
        )
    });
    let mut db = s.db.clone();
    let Ok(mut tx) = db.transaction().await else {
        return;
    };
    let disabled=one(&mut tx,"SELECT json_build_object('ok',EXISTS(SELECT 1 FROM apps a JOIN app_installations i ON i.app_id=a.id WHERE i.id=$1 AND a.status='disabled'))::text",&[installation]).await.ok().is_some_and(|v|v["ok"]==true);
    drop(tx);
    if !disabled {
        return;
    }
    for _ in 0..64 {
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        let next = match pending.take() {
            Some(event) => Ok(Some(event)),
            None => claim_filtered(&s.db, installation, true, 3, None).await,
        };
        if let Ok(Some(event)) = next {
            if !can_send_before(&s.db, &event, DeliveryTarget::Terminal, deadline)
                .await
                .unwrap_or(false)
            {
                continue;
            }
            if tokio::time::Instant::now() >= deadline {
                return;
            }
            if ws
                .send(Message::Text(event.to_string().into()))
                .await
                .is_err()
            {
                return;
            }
            if let Ok(Some(Ok(Message::Text(text)))) =
                tokio::time::timeout_at(deadline, ws.recv()).await
                && let Ok(v) = serde_json::from_str::<Value>(&text)
                && v["ack"] == event["delivery_id"]
                && v["ack_token"] == event["ack_token"]
            {
                let _ = ack(
                    &s.db,
                    installation,
                    event["delivery_id"].as_str().unwrap(),
                    event["ack_token"].as_str().unwrap(),
                )
                .await;
            }
        } else {
            break;
        }
    }
}

pub(crate) fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_multicast()
                && !v.is_unspecified()
                && !v.is_broadcast()
                && o[0] != 0
                && o[0] < 224
                && !(o[0] == 100 && (64..128).contains(&o[1]))
                && !(o[0] == 192 && o[1] == 0)
                && !(o[0] == 198 && (o[1] == 18 || o[1] == 19))
                && !v.is_documentation()
        }
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(v4));
            }
            let seg = v.segments();
            (seg[0] & 0xe000) == 0x2000
                && !(seg[0] == 0x2001 && (seg[1] <= 0x01ff || seg[1] == 0x0db8))
        }
    }
}
const MSG_LOOKUP: &str = "Event host lookup failed";
const MSG_NOT_PUBLIC: &str = "Event endpoint must resolve to public addresses";
const MSG_SEND: &str = "Event delivery failed";
const MSG_TIMEOUT: &str = "Event delivery timed out";
const MSG_STATUS_PREFIX: &str = "Event endpoint returned ";

/// メトリクスのラベル用に配信エラーを分類する（ホスト名や本文は含めない）。
fn status_class(e: &AppError) -> &'static str {
    let (AppError::BadGateway(m) | AppError::BadRequest(m)) = e else {
        return "other";
    };
    if m == MSG_LOOKUP {
        "dns"
    } else if m == MSG_NOT_PUBLIC {
        "blocked"
    } else if m == MSG_TIMEOUT {
        "timeout"
    } else if m == MSG_SEND {
        "network"
    } else if let Some(code) = m.strip_prefix(MSG_STATUS_PREFIX) {
        match code.chars().next() {
            Some('3') => "3xx",
            Some('4') => "4xx",
            Some('5') => "5xx",
            _ => "other",
        }
    } else {
        "other"
    }
}
async fn pinned_client(url: &str) -> Result<reqwest::Client, AppError> {
    validate_https(url)?;
    let url = reqwest::Url::parse(url).map_err(|e| AppError::Internal(e.into()))?;
    let host = url.host_str().unwrap();
    let port = url.port_or_known_default().unwrap();
    let addresses: Vec<_> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| AppError::BadGateway(MSG_LOOKUP.into()))?
        .collect();
    if addresses.is_empty() || addresses.iter().any(|a| !public_ip(a.ip())) {
        return Err(AppError::BadRequest(MSG_NOT_PUBLIC.into()));
    }
    // Pin DNS and disable redirects/proxies to prevent validation-to-request rebinding.
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &addresses)
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| AppError::Internal(e.into()))?;
    Ok(client)
}

async fn signed_post(
    client: reqwest::Client,
    url: &str,
    signing: &str,
    event: &Value,
) -> Result<reqwest::Response, AppError> {
    let timestamp = jiff::Timestamp::now().as_second().to_string();
    let body = event.to_string();
    let mut mac = Hmac::<Sha256>::new_from_slice(signing.as_bytes()).unwrap();
    mac.update(format!("v1:{timestamp}:{body}").as_bytes());
    let signature = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let response = client
        .post(url)
        .header("content-type", "application/json")
        .header("x-zoo-timestamp", timestamp)
        .header("x-zoo-signature", format!("v1={signature}"))
        .body(body)
        .send()
        .await
        .map_err(|e| {
            AppError::BadGateway(
                if e.is_timeout() {
                    MSG_TIMEOUT
                } else {
                    MSG_SEND
                }
                .into(),
            )
        })?;
    if !response.status().is_success() {
        return Err(AppError::BadGateway(format!(
            "{MSG_STATUS_PREFIX}{}",
            response.status().as_u16()
        )));
    }
    Ok(response)
}
fn authorization_timeout(error: tokio::time::error::Elapsed) -> AppError {
    AppError::Internal(error.into())
}

async fn deliver(
    db: &toasty::Db,
    url: &str,
    signing: &str,
    event: &Value,
) -> Result<bool, AppError> {
    // 3 秒の予算は共通。DB 待ちの期限切れは送信先の障害に数えない。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let timeout = |_| AppError::BadGateway(MSG_TIMEOUT.into());
    let client = tokio::time::timeout_at(deadline, pinned_client(url))
        .await
        .map_err(timeout)??;
    authorize_and_send(
        deadline,
        can_send_before(db, event, DeliveryTarget::Http(url, signing), deadline),
        signed_post(client, url, signing, event),
    )
    .await
}

// 通常の再認可に 100ms を見込む。これを超えて送信時間が削られたときは、
// 全体の期限切れだけでは宛先の遅延と区別できない。DNS・接続エラー・HTTP 応答は従来どおり扱う。
const AUTHORIZATION_ALLOWANCE: Duration = Duration::from_millis(100);

async fn authorize_and_send<T>(
    deadline: tokio::time::Instant,
    authorize: impl Future<Output = Result<bool, AppError>>,
    send: impl Future<Output = Result<T, AppError>>,
) -> Result<bool, AppError> {
    let start = tokio::time::Instant::now();
    if !tokio::time::timeout_at(deadline, authorize)
        .await
        .map_err(authorization_timeout)??
    {
        return Ok(false);
    }
    let now = tokio::time::Instant::now();
    if now >= deadline {
        return Ok(false);
    }
    match tokio::time::timeout_at(deadline, send).await {
        Ok(response) => {
            response?;
        }
        Err(e) if now.duration_since(start) > AUTHORIZATION_ALLOWANCE => {
            return Err(authorization_timeout(e));
        }
        Err(_) => return Err(AppError::BadGateway(MSG_TIMEOUT.into())),
    }
    Ok(true)
}

pub async fn verify_endpoint(url: &str, signing: &str) -> Result<(), AppError> {
    let challenge = secret("zoo_challenge_");
    let response = signed_post(
        pinned_client(url).await?,
        url,
        signing,
        &json!({"type":"url_verification","challenge":challenge}),
    )
    .await?;
    if response.content_length().is_some_and(|n| n > 4096) {
        return Err(AppError::BadGateway(
            "Challenge response is too large".into(),
        ));
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk =
            chunk.map_err(|_| AppError::BadGateway("Could not read challenge response".into()))?;
        if bytes.len() + chunk.len() > 4096 {
            return Err(AppError::BadGateway(
                "Challenge response is too large".into(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    let matched = valid_challenge_response(&bytes, &challenge);
    if !matched {
        return Err(AppError::BadGateway(
            "Endpoint did not return the challenge".into(),
        ));
    }
    Ok(())
}
fn valid_challenge_response(bytes: &[u8], challenge: &str) -> bool {
    serde_json::from_slice::<Value>(bytes)
        .ok()
        .is_some_and(|v| v["challenge"] == challenge)
        || bytes == challenge.as_bytes()
}
/// `APP_HTTP_DELIVERY_WORKER` が `false`/`0`/`off`/`disabled`/`no` のとき、この
/// プロセスでは HTTP 配信と配信履歴（30 日保持）の削除を行わない（`zoo-dispatcher` に任せる）。
/// API 側の期限切れ行の削除と `events::maintain` は、この設定にかかわらず動く。
/// 未設定・空・その他の値は有効（従来どおり）。
pub fn http_delivery_enabled_from(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("false" | "0" | "off" | "disabled" | "no")
    )
}

pub fn http_delivery_enabled() -> bool {
    let raw = std::env::var("APP_HTTP_DELIVERY_WORKER").ok();
    let enabled = http_delivery_enabled_from(raw.as_deref());
    // 書き間違い（`flase` など）は有効扱いになる。外向き通信を塞いだ環境で気づけるよう警告する。
    if let Some(value) = raw.as_deref().map(str::trim)
        && enabled
        && !value.is_empty()
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "true" | "1" | "on" | "enabled" | "yes"
        )
    {
        tracing::warn!(
            value,
            "Unrecognized APP_HTTP_DELIVERY_WORKER; HTTP delivery stays enabled"
        );
    }
    enabled
}

pub async fn worker(s: AppState) {
    worker_with(s, http_delivery_enabled()).await
}

/// `http` が false でも `events::maintain`（在席・ステータス期限・リマインダー）は動かす。
/// これは配信ではなく API 側の機能で、dispatcher が 0 台でも止めないため。
pub async fn worker_with(s: AppState, http: bool) {
    if !http {
        tracing::info!("HTTP app delivery is disabled in this process (APP_HTTP_DELIVERY_WORKER)");
    }
    let maintenance = maintenance_loop(s.db.clone());
    let dispatch = async {
        if !http {
            return std::future::pending::<()>().await;
        }
        // 停止信号を送る側がいないので、このループは終了しない。
        let (_keep_alive, shutdown) = tokio::sync::watch::channel(false);
        http_loop(s.db.clone(), shutdown).await
    };
    tokio::join!(maintenance, dispatch);
}

/// 在席・ステータス期限・リマインダー、API 側の期限切れ行の削除。配信と無関係なので、
/// HTTP 配信を止めていても（dispatcher が 0 台でも）動かし続ける。
pub async fn maintenance_loop(db: toasty::Db) {
    let maintain = async {
        let mut ticks = tokio::time::interval(Duration::from_secs(1));
        loop {
            ticks.tick().await;
            if let Err(e) = super::events::maintain(&db).await {
                tracing::warn!(error=%e,"Event maintenance failed");
            }
        }
    };
    // 遅い削除が maintain の tick を止めないよう、別の周期で回す。
    let expiry = async {
        let mut ticks = tokio::time::interval(Duration::from_secs(60));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticks.tick().await;
            if let Err(e) = cleanup_expired(&db).await {
                tracing::warn!(error=%e,"App expiry cleanup failed");
            }
        }
    };
    // HTTP を停止した API でも WebSocket の滞留を掃除する。末尾まで進んだら 1 分休む。
    let prune = async {
        let mut cursor = None;
        loop {
            match prune_delivery_queue(&db, cursor.take()).await {
                Ok(next) => cursor = next,
                Err(e) => tracing::warn!(error=%e,"App delivery expiry failed"),
            }
            tokio::time::sleep(if cursor.is_some() {
                Duration::from_millis(100)
            } else {
                Duration::from_secs(60)
            })
            .await;
        }
    };
    tokio::join!(maintain, expiry, prune);
}

/// 未 ACK 行を期限順に最大 256 件確認。自然期限切れは履歴と遅着 ACK 用のリースを残す。
/// 回収済みの行は取得と巡回の両索引から外し、手動再送で available_at が戻れば再び対象にする。
pub async fn prune_delivery_queue(
    db: &toasty::Db,
    cursor: Option<(String, String)>,
) -> Result<Option<(String, String)>, AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    // 同一期限の行が多いと expiry 単列の索引と incremental sort は LIMIT 前に全件読む。
    // このトランザクションだけ、期限と ID の両方で順序付けた索引から取得する。
    one(&mut tx, "SELECT json_build_array(set_config('enable_incremental_sort','off',true),set_config('enable_sort','off',true))::text",&[]).await?;
    let (expiry, id) = cursor.unwrap_or_else(|| ("-infinity".into(), String::new()));
    let row = one(&mut tx,r#"WITH page AS MATERIALIZED (
 SELECT expires_at,id FROM app_deliveries
 WHERE acked_at IS NULL AND available_at<'infinity'::timestamptz AND (expires_at,id)>($1::text::timestamptz,$2)
 ORDER BY expires_at,id LIMIT 256
), stale AS MATERIALIZED (
 SELECT d.id FROM page p CROSS JOIN LATERAL (
  SELECT id FROM app_deliveries q WHERE q.id=p.id AND q.acked_at IS NULL
   AND q.expires_at=p.expires_at AND q.available_at<'infinity'::timestamptz
   AND CASE WHEN q.expires_at<=now() THEN true ELSE NOT app_delivery_source_exists(q) END
  FOR UPDATE SKIP LOCKED
 ) d
), expired AS (
 UPDATE app_deliveries d SET available_at='infinity',expires_at=LEAST(d.expires_at,now()),
 -- 送信済みの同じ試行の ACK は、投稿の回収後も受理する。
 lease_until=CASE WHEN d.expires_at<=now() THEN d.lease_until END,
 last_error=CASE WHEN d.expires_at<=now() THEN d.last_error ELSE 'Message no longer available' END
 FROM stale WHERE d.id=stale.id
)
SELECT json_build_object('expiry',max(expires_at),'id',max(id))::text FROM page
 WHERE expires_at=(SELECT max(expires_at) FROM page) AND (SELECT count(*) FROM page)=256"#,&[&expiry,&id]).await?;
    tx.commit().await?;
    Ok(row["expiry"]
        .as_str()
        .zip(row["id"].as_str())
        .map(|(e, i)| (e.to_owned(), i.to_owned())))
}

/// HTTP 配信と配信履歴（30 日保持）の削除のループ。`shutdown` が true になると新しい配信（リース）を取らず、
/// 実行中の 1 回分を終えてから戻る。
pub async fn http_loop(db: toasty::Db, shutdown: tokio::sync::watch::Receiver<bool>) {
    http_loop_with(
        db,
        shutdown,
        std::sync::Arc::new(tokio::sync::Notify::new()),
        Duration::from_millis(500),
    )
    .await
}

/// `wake` が通知されるとすぐ 1 回分を配信する。通知が無くても `poll` ごとに回る
/// （バックオフ明け・リース切れ・通知の取りこぼしのため。新規の配信と手動再送は NOTIFY で起こす）。
pub async fn http_loop_with(
    db: toasty::Db,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
    wake: std::sync::Arc<tokio::sync::Notify>,
    poll: Duration,
) {
    // 履歴削除は配信と別タスクで回す。遅い削除が配信の tick を止めないため。
    let cleanup_task = tokio::spawn({
        let db = db.clone();
        async move {
            let mut ticks = tokio::time::interval(Duration::from_secs(60));
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                if let Err(e) = cleanup_deliveries(&db).await {
                    tracing::warn!(error=%e,"App delivery retention failed");
                }
            }
        }
    });
    let mut ticks = tokio::time::interval(poll);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => break,
            _ = async { tokio::select! { _ = ticks.tick() => {}, _ = wake.notified() => {} } } => {
                match http_pass_until(&db, &shutdown).await {
                    // 溜まっている分は、次の通知や poll を待たずに続けて消化する。
                    Ok(true) => wake.notify_one(),
                    Ok(false) => {}
                    Err(e) => tracing::warn!(error=%e,"App delivery failed"),
                }
            }
        }
    }
    cleanup_task.abort();
}

/// `app_delivery` チャンネルを LISTEN し、通知（と再接続）のたびに `wake` を起こす。
/// 切断中の通知は失われるので、接続し直したら必ず 1 回起こす。
pub fn listen_for_deliveries(
    database_url: String,
    wake: std::sync::Arc<tokio::sync::Notify>,
) -> tokio::task::JoinHandle<()> {
    listen_for_deliveries_with(database_url, wake, None)
}

/// `listen_for_deliveries`。`ready` があれば、LISTEN が成立するたびに通知する（テスト用）。
pub fn listen_for_deliveries_with(
    database_url: String,
    wake: std::sync::Arc<tokio::sync::Notify>,
    ready: Option<std::sync::Arc<tokio::sync::Notify>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match crate::db::connect_raw_listener(&database_url).await {
                Ok(mut listener) => {
                    if let Err(e) = listener.client.batch_execute("LISTEN app_delivery").await {
                        tracing::warn!(error=%e,"LISTEN app_delivery failed");
                    } else {
                        tracing::info!("Subscribed to PostgreSQL channel app_delivery");
                        if let Some(ready) = &ready {
                            ready.notify_one();
                        }
                        wake.notify_one();
                        while let Some(n) = listener.notifications.recv().await {
                            if n.channel() == "app_delivery" {
                                wake.notify_one();
                            }
                        }
                        tracing::warn!("app_delivery notification stream ended");
                    }
                }
                Err(e) => tracing::warn!(error=%e,"Could not connect for LISTEN app_delivery"),
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    })
}

/// 滞留状況のゲージを更新する。管理 API と同じ定義（未 ACK かつ期限内）。
pub async fn refresh_queue_metrics(db: &toasty::Db) -> Result<(), AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    // 未 ACK 行が多いときに配信（claim・ACK）と同じ DB を圧迫しないよう、時間を制限する。
    toasty::sql::statement("SET LOCAL statement_timeout = '3s'")
        .exec(&mut tx)
        .await?;
    let row=one(&mut tx,"SELECT json_build_object('depth',count(*),'oldest',COALESCE(extract(epoch from now()-min(created_at)),0))::text FROM app_deliveries WHERE acked_at IS NULL AND expires_at>now()",&[]).await?;
    drop(tx);
    super::dispatch_metrics::global().set_queue(
        row["depth"].as_u64().unwrap_or(0),
        row["oldest"].as_f64().unwrap_or(0.0),
    );
    Ok(())
}
/// Reserve a fair page across workers; inaccessible and currently leased events cannot occupy it.
pub async fn http_candidates(db: &toasty::Db) -> Result<Vec<Value>, AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    let installs=query(&mut tx,r#"WITH candidates AS (
 SELECT i.id FROM app_installations i JOIN apps a ON a.id=i.app_id
 WHERE (i.active AND a.status='installed' OR a.status='disabled')
 AND i.manifest::jsonb->>'transport'='http'
 AND EXISTS(SELECT 1 FROM app_deliveries d WHERE d.installation_id=i.id
  AND d.acked_at IS NULL AND d.available_at<=now() AND d.expires_at>now()
  AND (d.lease_until IS NULL OR d.lease_until<now()) AND app_delivery_allowed(d))
 ORDER BY i.last_http_dispatch_at NULLS FIRST,i.id LIMIT 100 FOR NO KEY UPDATE OF i SKIP LOCKED
), selected AS (
 UPDATE app_installations i SET last_http_dispatch_at=clock_timestamp() FROM candidates c WHERE i.id=c.id RETURNING i.*
) SELECT json_build_object('id',id,'url',manifest::jsonb->>'event_url','secret',signing_secret)::text FROM selected"#,&[]).await?;
    tx.commit().await?;
    Ok(installs)
}

/// Run one bounded dispatch batch, also used by the periodic worker.
pub async fn http_pass(db: &toasty::Db) -> Result<(), AppError> {
    let (_keep, never_stops) = tokio::sync::watch::channel(false);
    http_pass_until(db, &never_stops).await.map(|_| ())
}

/// `http_pass`。`stop` が true になった後は、バッチの途中でも新しいリースを取らない
/// （取得済みの送信と ACK だけ終える）。1 件でも claim できたら true を返し、呼び出し側は
/// 待たずに次の pass を回す。
pub async fn http_pass_until(
    db: &toasty::Db,
    stop: &tokio::sync::watch::Receiver<bool>,
) -> Result<bool, AppError> {
    let installs = http_candidates(db).await?;
    let budget = HostBudget::default();
    let budget = &budget;
    // 予算が尽きて見送ったインストール。次の pass で先に回すため、巡回済みの印を戻す。
    let skipped = std::sync::Mutex::new(std::collections::HashSet::<String>::new());
    let skipped = &skipped;
    // 1 件でも claim できたときだけ true。候補が上限（100）に達しても、配信上限などで 1 件も取れない
    // なら false にして、次の通知か poll まで待つ（取れないのに即時に回し続けない）。
    let mut more = false;
    let results = futures_util::stream::iter(installs)
        .map(|i| async move {
            // 宛先ホストが落ちている間は配信を取らず（試行回数を消費せず）、開放時刻まで先送りする。
            let fan_out = match super::circuit::global()
                .check(&super::circuit::host_of(i["url"].as_str().unwrap_or("")))
            {
                // 1 インストールが 1 ホストの枠（16）を独り占めしないよう、同時に出すのは枠と同じ数。
                // 同じホストの別インストールにも、同じ pass の中で順番が回る。
                super::circuit::Decision::Closed => super::circuit::HOST_CONCURRENCY,
                super::circuit::Decision::Probe => 1,
                super::circuit::Decision::Open(wait) => {
                    defer_install(db, i["id"].as_str().unwrap(), wait).await?;
                    return Ok(false);
                }
            };
            let sends = futures_util::stream::iter(0..fan_out)
                .map(|_| http_install(db, i.clone(), stop, budget, skipped))
                .buffer_unordered(32)
                .collect::<Vec<_>>()
                .await;
            let mut claimed = false;
            for result in sends {
                claimed |= result?;
            }
            Ok::<bool, AppError>(claimed)
        })
        .buffer_unordered(8)
        .collect::<Vec<_>>()
        .await;
    for result in results {
        more |= result?;
    }
    release_skipped(db, skipped).await?;

    Ok(more)
}

/// 予算が尽きて見送ったインストールを、次の `http_candidates` で先頭に来るようにする
/// （`last_http_dispatch_at` を NULL に戻す）。巡回済み扱いのままだと、同じホストで先頭の
/// インストールが毎回予算を使い切り、後ろのインストールに順番が回らない。
async fn release_skipped(
    db: &toasty::Db,
    skipped: &std::sync::Mutex<std::collections::HashSet<String>>,
) -> Result<(), AppError> {
    let ids: Vec<String> = skipped.lock().unwrap().iter().cloned().collect();
    if ids.is_empty() {
        return Ok(());
    }
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement(
        "UPDATE app_installations SET last_http_dispatch_at=NULL WHERE id IN(SELECT jsonb_array_elements_text($1::text::jsonb))",
    )
    .bind(serde_json::to_string(&ids).unwrap())
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// サーキットが開いている宛先の配信を、`wait` だけ先送りする。`attempts` は増やさない。
/// 一度に大量の行を更新しないよう 1000 行ずつ・最大 10 回に分ける（残りは次の pass が続ける）。
pub async fn defer_install(
    db: &toasty::Db,
    installation: &str,
    wait: Duration,
) -> Result<(), AppError> {
    let secs = wait.as_secs_f64().ceil().to_string();
    for _ in 0..10 {
        let mut db = db.clone();
        let mut tx = db.transaction().await?;
        let moved = one(
            &mut tx,
            "WITH batch AS(SELECT id FROM app_deliveries WHERE installation_id=$1 AND acked_at IS NULL AND expires_at>now() AND available_at<=clock_timestamp() ORDER BY available_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED),moved AS(UPDATE app_deliveries d SET available_at=clock_timestamp()+make_interval(secs=>$2::text::float8) FROM batch WHERE d.id=batch.id RETURNING d.id) SELECT json_build_object('count',count(*))::text FROM moved",
            &[installation, secs.as_str()],
        )
        .await?;
        tx.commit().await?;
        if moved["count"].as_u64().unwrap_or(0) < 1000 {
            break;
        }
        tokio::task::yield_now().await;
    }
    Ok(())
}

/// 送信結果が宛先ホストの健康状態を表すか。応答があれば（4xx でも）生きているとみなす。
fn breaker_outcome(result: &Result<(), AppError>) -> super::circuit::Outcome {
    use super::circuit::Outcome;
    match result {
        Ok(()) => Outcome::Success,
        Err(e) => match status_class(e) {
            "dns" | "timeout" | "network" | "5xx" => Outcome::Failure,
            "3xx" | "4xx" => Outcome::Success,
            _ => Outcome::Ignore,
        },
    }
}

/// 1 回の pass で 1 ホストに送る件数の予約。上限の判定と予約を同じロックで行うので、
/// claim を待っている複数の処理が同時に「上限未満」と判定して超えることはない。
#[derive(Default)]
struct HostBudget(std::sync::Mutex<std::collections::HashMap<String, usize>>);
impl HostBudget {
    /// 枠 16 件の 2 波ぶん（最悪でも 1 ホストあたり約 6 秒）。
    const PER_PASS: usize = super::circuit::HOST_CONCURRENCY * 2;
    /// 上限未満なら 1 件ぶん予約して true。
    fn reserve(&self, host: &str) -> bool {
        let mut map = self.0.lock().unwrap();
        let used = map.entry(host.to_owned()).or_default();
        if *used >= Self::PER_PASS {
            return false;
        }
        *used += 1;
        true
    }
    /// claim できなかった（送るものが無かった）ときに予約を戻す。
    fn release(&self, host: &str) {
        if let Some(used) = self.0.lock().unwrap().get_mut(host) {
            *used = used.saturating_sub(1);
        }
    }
}

async fn http_install(
    db: &toasty::Db,
    i: Value,
    stop: &tokio::sync::watch::Receiver<bool>,
    budget: &HostBudget,
    skipped: &std::sync::Mutex<std::collections::HashSet<String>>,
) -> Result<bool, AppError> {
    let id = i["id"].as_str().unwrap();
    if *stop.borrow() {
        return Ok(false);
    }
    let host = super::circuit::host_of(i["url"].as_str().unwrap_or(""));
    // 同じホストへの同時送信を絞る。待つのは claim の前なので、リースは消費しない。
    let breakers = super::circuit::global();
    // 公開 IP でないアドレス直書きは送信前に弾かれる（外へ出ない）ので枠を使わない。
    let sends_outside = host
        .parse::<IpAddr>()
        .map(public_ip)
        .unwrap_or(!host.is_empty());
    let _permit = if sends_outside {
        Some(
            breakers
                .semaphore(&host)
                .acquire_owned()
                .await
                .map_err(|e| AppError::Internal(e.into()))?,
        )
    } else {
        None
    };
    // 枠を待っている間に回路が開いたら、claim せずに戻す（試行回数を消費しない）。
    // 先送りは次の http_pass が行う。
    if breakers.is_open(&host) {
        return Ok(false);
    }
    // 枠を待っている間に停止通知が来た場合も、claim せずに戻す。
    if *stop.borrow() {
        return Ok(false);
    }
    // 1 回の pass でこのホストに送る件数の上限（枠待ちの波が続いて pass が長引かないように）。
    // 外に出ない宛先（公開 IP でないアドレス直書き）は数えない。
    let counted = sends_outside;
    if counted && !budget.reserve(&host) {
        skipped.lock().unwrap().insert(id.to_owned());
        return Ok(false);
    }
    let claimed = claim_http(db, id, stop).await;
    let Some(event) = claimed? else {
        if counted {
            budget.release(&host);
        }
        return Ok(false);
    };
    {
        let result = deliver(
            db,
            i["url"].as_str().unwrap_or(""),
            i["secret"].as_str().unwrap(),
            &event,
        )
        .await;
        let result = match result {
            Ok(false) => {
                breakers.record(&host, super::circuit::Outcome::Ignore);
                return Ok(false);
            }
            other => other.map(|_| ()),
        };
        breakers.record(&host, breaker_outcome(&result));
        match result {
            Ok(()) => {
                let m = super::dispatch_metrics::global();
                m.record_attempt(true, "2xx");
                if let Some(latency) = ack(
                    db,
                    id,
                    event["delivery_id"].as_str().unwrap(),
                    event["ack_token"].as_str().unwrap(),
                )
                .await?
                {
                    m.observe_latency(latency);
                }
            }
            Err(e) => {
                super::dispatch_metrics::global().record_attempt(false, status_class(&e));
                let mut db = db.clone();
                let mut tx = db.transaction().await?;
                toasty::sql::statement(
                    "UPDATE app_deliveries SET last_error=$2 WHERE id=$1 AND lease_token=$3",
                )
                .bind(event["delivery_id"].as_str().unwrap())
                .bind(e.to_string())
                .bind(event["ack_token"].as_str().unwrap())
                .exec(&mut tx)
                .await?;
                tx.commit().await?;
            }
        }
    }
    Ok(true)
}

/// API 側の期限切れ行の削除と、配信履歴の 30 日保持の両方。
pub async fn cleanup(db: &toasty::Db) -> Result<(), AppError> {
    cleanup_expired(db).await?;
    cleanup_deliveries(db).await
}

/// WebSocket・OAuth・UI・レート制限など、API 側の表の期限切れ行を消す。
pub async fn cleanup_expired(db: &toasty::Db) -> Result<(), AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    for sql in [
        "DELETE FROM app_rate_limits WHERE window_start<now()-interval '1 hour'",
        "DELETE FROM app_socket_tickets WHERE expires_at<now()-interval '1 day'",
        "DELETE FROM app_ui WHERE expires_at<now()",
        "DELETE FROM app_responses WHERE expires_at<now()",
        // モーダルで送ったファイルの、アプリが取得できる期限（1 日）
        "DELETE FROM app_submitted_files WHERE expires_at<now()",
        "DELETE FROM app_oauth_codes WHERE expires_at<now()-interval '1 day'",
        "DELETE FROM app_socket_sessions WHERE expires_at<now()",
        "DELETE FROM app_socket_presence_limits WHERE window_start<now()-interval '1 hour'",
    ] {
        toasty::sql::statement(sql).exec(&mut tx).await?;
    }
    // 投稿グラントの期限切れの失効・削除と、参加していないチャンネルへの投稿の監査の削除（それぞれ 1000 件まで）
    super::grants::expire_grants(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

/// 作成から 30 日を過ぎた配信履歴を消す。
pub async fn cleanup_deliveries(db: &toasty::Db) -> Result<(), AppError> {
    let mut db = db.clone();
    // Bounded transactions use the retention index; this worker never locks an entire backlog.
    for _ in 0..10 {
        let mut tx = db.transaction().await?;
        let count=one(&mut tx,"WITH batch AS(SELECT id FROM app_deliveries WHERE created_at<now()-interval '30 days' ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED),removed AS(DELETE FROM app_deliveries d USING batch WHERE d.id=batch.id RETURNING d.id) SELECT json_build_object('count',count(*))::text FROM removed",&[]).await?;
        tx.commit().await?;
        if count["count"].as_u64().unwrap_or(0) < 1000 {
            break;
        }
        tokio::task::yield_now().await;
    }
    Ok(())
}
#[derive(Default)]
struct FrameBudget {
    window: Option<std::time::Instant>,
    count: u32,
}
impl FrameBudget {
    fn allow(&mut self) -> bool {
        let now = std::time::Instant::now();
        if self
            .window
            .is_none_or(|start| now.duration_since(start) >= Duration::from_secs(1))
        {
            self.window = Some(now);
            self.count = 0;
        }
        self.count += 1;
        self.count <= 20
    }
}
async fn renew_socket(s: &AppState, session: &str) -> Result<bool, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let result=one(&mut tx,"WITH updated AS(UPDATE app_socket_sessions SET expires_at=now()+interval '30 seconds' WHERE id=$1 AND expires_at>now() RETURNING id) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM updated))::text",&[session]).await?;
    tx.commit().await?;
    Ok(result["ok"] == true)
}
async fn presence_allowed(s: &AppState, installation: &str) -> Result<bool, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let result=one(&mut tx,"INSERT INTO app_socket_presence_limits VALUES($1,date_trunc('minute',now()),1) ON CONFLICT(installation_id,window_start) DO UPDATE SET requests=app_socket_presence_limits.requests+1 RETURNING json_build_object('ok',requests<=30)::text",&[installation]).await?;
    tx.commit().await?;
    Ok(result["ok"] == true)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_budget_reserves_atomically_and_releases_unused_slots() {
        let b = HostBudget::default();
        for _ in 0..HostBudget::PER_PASS {
            assert!(b.reserve("slow.example"));
        }
        assert!(
            !b.reserve("slow.example"),
            "the reservation must not exceed the cap"
        );
        assert!(b.reserve("other.example"));
        // claim できなかった分は戻す。
        b.release("slow.example");
        assert!(b.reserve("slow.example"));
        assert!(!b.reserve("slow.example"));
    }
    #[tokio::test]
    async fn authorization_timeout_does_not_open_the_host_circuit() {
        let result = tokio::time::timeout(Duration::ZERO, std::future::pending::<()>())
            .await
            .map_err(authorization_timeout);
        assert!(matches!(
            breaker_outcome(&result),
            super::super::circuit::Outcome::Ignore
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn late_authorization_does_not_blame_the_endpoint() {
        use super::super::circuit::Outcome;
        use tokio::time::{Instant, sleep};
        for (delay, expected) in [
            (2900, Outcome::Ignore),
            (100, Outcome::Failure),
            (101, Outcome::Ignore),
            (1, Outcome::Failure),
        ] {
            let start = Instant::now();
            let result = authorize_and_send(
                start + Duration::from_secs(3),
                async {
                    sleep(Duration::from_millis(delay)).await;
                    Ok(true)
                },
                async {
                    sleep(Duration::from_secs(4)).await;
                    Ok(())
                },
            )
            .await
            .map(|_| ());
            assert_eq!(start.elapsed(), Duration::from_secs(3));
            assert_eq!(breaker_outcome(&result), expected);
        }
        for error in [MSG_SEND.to_owned(), format!("{MSG_STATUS_PREFIX}503")] {
            let result = authorize_and_send(
                Instant::now() + Duration::from_secs(3),
                async {
                    sleep(Duration::from_millis(2900)).await;
                    Ok(true)
                },
                async { Err::<(), _>(AppError::BadGateway(error)) },
            )
            .await
            .map(|_| ());
            assert_eq!(breaker_outcome(&result), Outcome::Failure);
        }
    }

    #[test]
    fn classifies_delivery_errors_without_leaking_details() {
        let bad = |m: &str| AppError::BadGateway(m.into());
        assert_eq!(
            status_class(&bad(&format!("{MSG_STATUS_PREFIX}503"))),
            "5xx"
        );
        assert_eq!(
            status_class(&bad(&format!("{MSG_STATUS_PREFIX}404"))),
            "4xx"
        );
        assert_eq!(
            status_class(&bad(&format!("{MSG_STATUS_PREFIX}302"))),
            "3xx"
        );
        assert_eq!(status_class(&bad(MSG_SEND)), "network");
        assert_eq!(status_class(&bad(MSG_TIMEOUT)), "timeout");
        assert_eq!(status_class(&bad(MSG_LOOKUP)), "dns");
        assert_eq!(
            status_class(&AppError::BadRequest(MSG_NOT_PUBLIC.into())),
            "blocked"
        );
        assert_eq!(status_class(&bad("something else")), "other");
    }
    #[test]
    fn http_delivery_switch_defaults_to_enabled() {
        assert!(http_delivery_enabled_from(None));
        assert!(http_delivery_enabled_from(Some("")));
        assert!(http_delivery_enabled_from(Some("true")));
        for off in ["false", "0", "OFF", " disabled ", "no"] {
            assert!(!http_delivery_enabled_from(Some(off)), "{off}");
        }
    }
    #[test]
    fn verifies_exact_challenge_responses() {
        assert!(valid_challenge_response(b"abc", "abc"));
        assert!(valid_challenge_response(br#"{"challenge":"abc"}"#, "abc"));
        assert!(!valid_challenge_response(b"abcd", "abc"));
        assert!(!valid_challenge_response(
            br#"{"challenge":"other"}"#,
            "abc"
        ));
        assert!(!valid_challenge_response(b"{}", "abc"));
    }
    #[test]
    fn rejects_nonpublic_destinations() {
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "2001:db8::1",
        ] {
            assert!(!public_ip(ip.parse().unwrap()), "{ip}");
        }
        assert!(public_ip(IpAddr::V4(std::net::Ipv4Addr::new(8, 8, 8, 8))));
    }
}
