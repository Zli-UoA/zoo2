use crate::models::{ApnsRevocation, ApnsSubscription, Notification, PushSubscription};
use crate::push::worker::WakeStream;
use std::future::poll_fn;
use tokio::sync::mpsc;
use tokio_postgres::AsyncMessage;

pub async fn init_db(url: &str) -> toasty::Result<toasty::Db> {
    init_db_with_pool(url, 10).await
}

pub async fn init_db_with_pool(url: &str, size: usize) -> toasty::Result<toasty::Db> {
    let mut builder = toasty::Db::builder();
    builder.models(toasty::models!(
        ApnsRevocation,
        ApnsSubscription,
        Notification,
        PushSubscription
    ));
    builder.max_pool_size(size);
    builder.connect(url).await
}

pub async fn listen(url: &str) -> anyhow::Result<WakeStream> {
    let (client, mut connection) = tokio_postgres::connect(url, tokio_postgres::NoTls).await?;
    let (send, recv) = mpsc::channel(256);
    tokio::spawn(async move {
        while let Some(Ok(message)) = poll_fn(|cx| connection.poll_message(cx)).await {
            if matches!(message, AsyncMessage::Notification(_)) && send.send(()).await.is_err() {
                break;
            }
        }
    });
    client.batch_execute("LISTEN zoo_notify").await?;
    Ok(Box::pin(futures_util::stream::unfold(
        (client, recv),
        |(client, mut recv)| async move {
            recv.recv().await?;
            Some(((), (client, recv)))
        },
    )))
}
