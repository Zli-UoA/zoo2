use aws_credential_types::Credentials;
use aws_sdk_s3::Client;
use aws_sdk_s3::config::Region;

pub struct ClientConfig<'a> {
    pub endpoint: &'a str,
    pub region: &'a str,
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
    pub force_path_style: bool,
}

/// S3Config から S3 クライアントを初期化する
pub fn create_s3_client(config: ClientConfig<'_>) -> Client {
    let credentials = Credentials::new(
        config.access_key_id,
        config.secret_access_key,
        None,
        None,
        "static",
    );

    let region = Region::new(config.region.to_owned());

    let s3_config = aws_sdk_s3::config::Builder::new()
        .behavior_version(aws_sdk_s3::config::BehaviorVersion::latest())
        .credentials_provider(credentials)
        .region(region)
        .endpoint_url(config.endpoint)
        .force_path_style(config.force_path_style)
        .build();

    Client::from_conf(s3_config)
}

/// 指定した S3 バケットが存在しない場合に作成する (主に開発・テスト用)
pub async fn ensure_bucket_exists(client: &Client, bucket: &str) {
    if client.head_bucket().bucket(bucket).send().await.is_err() {
        let _ = client.create_bucket().bucket(bucket).send().await;
    }
}
