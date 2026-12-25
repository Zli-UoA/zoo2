//! 実際の起動経路で検査を外した場合、待ち受けを開始してしまう。
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use openssl::{
    bn::BigNumContext,
    ec::{EcGroup, EcKey, PointConversionForm},
    nid::Nid,
    pkey::PKey,
};
use std::time::Duration;
use tokio::{process::Command, time::timeout};

#[tokio::test]
async fn workers_refuse_a_larger_session_work_mem_before_delivery() -> anyhow::Result<()> {
    let mut url = reqwest::Url::parse(&backend::config::database_url_from_env())?;
    url.query_pairs_mut()
        .append_pair("options", "-c work_mem=16MB");
    for (bin, name, host, port) in [
        (
            env!("CARGO_BIN_EXE_zoo_dispatcher"),
            "zoo-dispatcher",
            "DISPATCHER_HOST",
            "DISPATCHER_PORT",
        ),
        (
            env!("CARGO_BIN_EXE_zoo_slack_worker"),
            "zoo-slack-worker",
            "SLACK_WORKER_HOST",
            "SLACK_WORKER_PORT",
        ),
        (
            env!("CARGO_BIN_EXE_zoo_federation_worker"),
            "zoo-federation-worker",
            "FEDERATION_WORKER_HOST",
            "FEDERATION_WORKER_PORT",
        ),
        (
            env!("CARGO_BIN_EXE_zoo_notify_worker"),
            "zoo-notify-worker",
            "NOTIFY_WORKER_HOST",
            "NOTIFY_WORKER_PORT",
        ),
    ] {
        let addr = std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?;
        let mut command = Command::new(bin);
        command
            .env_clear()
            .env(host, "127.0.0.1")
            .env(port, addr.port().to_string())
            .env("DATABASE_URL", url.as_str())
            .env("WORKER_EXPECTED_WORK_MEM_KB", "2048")
            .env("LOG_FORMAT", "json")
            .kill_on_drop(true);
        match name {
            "zoo-federation-worker" => {
                command.env("ACTIVITYPUB_BASE_URL", "https://federation.example");
            }
            "zoo-notify-worker" => {
                let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1)?;
                let key = EcKey::generate(&group)?;
                let mut context = BigNumContext::new()?;
                let public = key.public_key().to_bytes(
                    &group,
                    PointConversionForm::UNCOMPRESSED,
                    &mut context,
                )?;
                let private = PKey::from_ec_key(key)?.private_key_to_pem_pkcs8()?;
                command
                    .env("VAPID_PUBLIC_KEY", URL_SAFE_NO_PAD.encode(public))
                    .env("VAPID_PRIVATE_KEY", String::from_utf8(private)?)
                    .env("VAPID_SUBJECT", "mailto:notify@example.com");
            }
            _ => {}
        }
        let output = timeout(Duration::from_secs(10), command.output())
            .await
            .map_err(|_| anyhow::anyhow!("{name} did not stop after a work_mem mismatch"))??;
        assert!(!output.status.success(), "{name} accepted the mismatch");
        let logs = String::from_utf8_lossy(&output.stdout);
        assert!(logs.contains("Delivery pool work_mem mismatch"), "{name}");
        assert!(logs.contains(&format!("\"worker\":\"{name}\"")));
        assert!(logs.contains("\"work_mem\":\"16MB\""));
        assert!(!logs.contains("listening"));
        for stream in [output.stdout, output.stderr] {
            assert!(!String::from_utf8_lossy(&stream).contains(url.as_str()));
        }
    }
    Ok(())
}

/// 最初の接続だけ計測の応答を保留し、代替接続が来てから切断する。
/// プールが計測中の接続を再利用すると、上限1本では代替接続が来ない。
#[tokio::test]
async fn timed_out_sample_is_replaced_before_the_first_transaction() -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt, copy, copy_bidirectional};
    use tokio::net::{TcpListener, TcpStream};

    let mut url = reqwest::Url::parse(&backend::config::database_url_from_env())?;
    let upstream = (
        url.host_str().unwrap().to_owned(),
        url.port().unwrap_or(5432),
    );
    let proxy = TcpListener::bind("127.0.0.1:0").await?;
    url.set_host(Some("127.0.0.1"))?;
    url.set_port(Some(proxy.local_addr()?.port())).unwrap();
    url.query_pairs_mut().append_pair("sslmode", "disable");

    let relay = tokio::spawn(async move {
        let (mut first, _) = proxy.accept().await?;
        let mut pg = TcpStream::connect(upstream.clone()).await?;
        let (mut requests, mut replies) = first.split();
        let (mut responses, mut queries) = pg.split();
        let handshake = async {
            // PostgreSQL の ReadyForQuery まで認証応答を通す。
            loop {
                let kind = responses.read_u8().await?;
                let len = responses.read_u32().await?;
                anyhow::ensure!(len >= 4);
                replies.write_u8(kind).await?;
                replies.write_u32(len).await?;
                copy(&mut (&mut responses).take(u64::from(len - 4)), &mut replies).await?;
                if kind == b'Z' {
                    break;
                }
            }
            responses.read_u8().await?;
            Ok::<_, anyhow::Error>(())
        };
        tokio::select! {
            result = handshake => result?,
            _ = copy(&mut requests, &mut queries) => anyhow::bail!("first connection closed early"),
        };
        let (mut replacement, _) = proxy.accept().await?;
        drop(first);
        drop(pg);
        let mut db = TcpStream::connect(upstream).await?;
        copy_bidirectional(&mut replacement, &mut db).await?;
        Ok::<_, anyhow::Error>(())
    });
    timeout(Duration::from_secs(10), async {
        let mut db = backend::db::init_worker_db(url.as_str(), "test").await?;
        db.transaction().await?.commit().await?;
        drop(db);
        relay.await??;
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    Ok(())
}
