pub(crate) async fn seed(
    client: &tokio_postgres::Client,
    total: u32,
) -> Result<(), tokio_postgres::Error> {
    client.batch_execute(&format!("
        INSERT INTO call_invites SELECT md5(n::text)::uuid,'c'||n,'u2',CASE WHEN n=1 THEN 'u1' ELSE 'u2' END,CASE WHEN n IN (1,3) THEN 'pending' ELSE 'cancelled' END,now()+interval '1 hour' FROM generate_series(1,{total}) n;
        -- 招待 1 の部屋（c1）は mesh、ほかは SFU（偏った分布）。
        INSERT INTO call_rooms(channel_id,mode) SELECT 'c'||n,CASE WHEN n=1 THEN 'mesh' ELSE 'sfu' END FROM generate_series(1,{total}) n;
    ")).await
}
