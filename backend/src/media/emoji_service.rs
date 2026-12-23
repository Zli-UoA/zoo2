//! Coordinate Media catalog changes with backend app events and worker lifecycles.
use crate::{error::AppError, state::AppState};
use citadel_media::emoji_service::{self, CatalogSnapshot};
use serde_json::{Value, json};
use std::{sync::LazyLock, time::Duration};
use tokio::sync::Mutex;
/// 直近にDBへ反映した（接続先, 版）。同じ版の再反映（DBロックと全件照合）を省く。
static PROJECTED: LazyLock<Mutex<Option<(String, u64)>>> = LazyLock::new(|| Mutex::new(None));
pub fn service_url() -> Result<Option<reqwest::Url>, AppError> {
    Ok(emoji_service::service_url(
        std::env::var("EMOJI_SERVICE_URL").ok().as_deref(),
    )?)
}

async fn refresh_shared(origin: Option<reqwest::Url>) -> Result<Option<CatalogSnapshot>, AppError> {
    Ok(emoji_service::refresh_shared(origin, std::env::var("EMOJI_CACHE_FILE").ok()).await?)
}

pub fn writable() -> Result<(), AppError> {
    Ok(emoji_service::write_policy(
        service_url()?.is_some(),
        std::env::var("EMOJI_WRITES_PAUSED").ok().as_deref(),
    )?)
}
/// Keep SQL display joins and API reads on the same atomically committed projection.
pub async fn project_catalog(
    state: &AppState,
    source: Option<&reqwest::Url>,
    rows: &[Value],
) -> Result<(), AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    for change in emoji_service::project_catalog(&mut tx, source, rows).await? {
        let mut row = change.row;
        row["subtype"] = json!(change.kind.as_str());
        crate::apps::events::emit(&mut tx, "emoji.changed", row, None, None, None, None).await?;
    }
    tx.commit().await?;
    Ok(())
}

pub async fn uses_shared_catalog(
    state: &AppState,
    origin: &reqwest::Url,
) -> Result<bool, AppError> {
    Ok(emoji_service::uses_shared_catalog(&state.db, origin).await?)
}

pub async fn initialize(state: &AppState) -> Result<(), AppError> {
    let Some(origin) = service_url()? else {
        return project_catalog(state, None, &[]).await;
    };
    match refresh_shared(Some(origin.clone())).await {
        Ok(Some(CatalogSnapshot { rows, version })) => {
            project_shared(state, &origin, &rows, version).await
        }
        _ => {
            // Preserve a previous projection only when it belongs to the configured service.
            if !uses_shared_catalog(state, &origin).await? {
                project_catalog(state, None, &[]).await?;
            }
            tracing::warn!(
                "Shared emoji initial fetch failed; using the persisted read projection or legacy registry"
            );
            Ok(())
        }
    }
}
/// 利用者の同期操作。refreshの60秒ゲートを最短間隔とし、共有カタログがなければ何もしない。
pub async fn sync(state: &AppState) -> Result<(), AppError> {
    if let Some(origin) = service_url()?
        && let Some(CatalogSnapshot { rows, version }) =
            refresh_shared(Some(origin.clone())).await?
    {
        // 同時の同期は直列にし、反映済みの版では全件の照合を繰り返さない。
        let mut projected = PROJECTED.lock().await;
        if projected
            .as_ref()
            .is_some_and(|(o, v)| o == origin.as_str() && *v >= version)
        {
            return Ok(());
        }
        project_catalog(state, Some(&origin), &rows).await?;
        *projected = Some((origin.to_string(), version));
    }
    Ok(())
}
/// worker・起動時の反映。反映した版を記録し、直後の同期で再反映しないようにする。
async fn project_shared(
    state: &AppState,
    origin: &reqwest::Url,
    rows: &[Value],
    version: u64,
) -> Result<(), AppError> {
    let mut projected = PROJECTED.lock().await;
    // 後から取得した新しい一覧が反映済みなら、古い一覧で上書きしない。
    if projected
        .as_ref()
        .is_some_and(|(o, v)| o == origin.as_str() && *v > version)
    {
        return Ok(());
    }
    project_catalog(state, Some(origin), rows).await?;
    *projected = Some((origin.to_string(), version));
    Ok(())
}
pub async fn worker(state: AppState) {
    if !matches!(service_url(), Ok(Some(_))) {
        return;
    }
    loop {
        if let Ok(Some(origin)) = service_url()
            && let Ok(Some(CatalogSnapshot { rows, version })) =
                refresh_shared(Some(origin.clone())).await
            && project_shared(&state, &origin, &rows, version)
                .await
                .is_err()
        {
            tracing::warn!("Shared emoji projection update failed");
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}
