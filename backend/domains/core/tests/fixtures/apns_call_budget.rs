pub(crate) async fn seed(
    client: &tokio_postgres::Client,
    total: u32,
) -> Result<(), tokio_postgres::Error> {
    client.batch_execute(&format!("
        INSERT INTO users(id,user_name,display_name,is_deactivated,is_guest) SELECT 'u'||n,'利用者','発信者',false,false FROM generate_series(1,{total}) n;
        INSERT INTO user_identities(id,user_id,iss,sub) SELECT 'i'||n,'u'||n,'https://incoming.example.invalid','u'||n FROM generate_series(1,{total}) n;
        INSERT INTO channels SELECT 'c'||n,NULL,NULL,n%2=1,true,true FROM generate_series(1,{total}) n;
        INSERT INTO channel_user SELECT 'u'||n,'c'||n FROM generate_series(1,{total}) n;
        -- 招待 3（c3、非公開の DM）の受信者 u2 も会員にする。会員でないと、部屋のモードに関係なく 0 件になる。
        INSERT INTO channel_user VALUES ('u2','c3');
        INSERT INTO user_event_settings SELECT 'u'||n,NULL FROM generate_series(1,{total}) n;
    ")).await
}
