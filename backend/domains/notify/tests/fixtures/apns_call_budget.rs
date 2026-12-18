pub(crate) async fn seed(
    client: &tokio_postgres::Client,
    total: u32,
) -> Result<(), tokio_postgres::Error> {
    client.batch_execute(&format!("
        INSERT INTO apns_subscriptions SELECT 's'||n,CASE WHEN n<=20 THEN 'u1' ELSE 'u'||(n-19) END,'token'||n,'sandbox','secret',now() FROM generate_series(1,{total}) n;
        INSERT INTO user_channel_notification_settings SELECT 'u'||n,'c'||n,'mentions' FROM generate_series(1,{total}) n;
    ")).await
}
