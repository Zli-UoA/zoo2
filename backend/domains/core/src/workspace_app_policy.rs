use toasty::{Error, Transaction};

/// Applies the workspace-wide posting policy and records actual changes.
/// The caller must authorize the actor before and after this operation, since
/// locking the policy row can wait for a concurrent writer.
pub async fn set_unjoined_posting(
    tx: &mut Transaction<'_>,
    actor_id: &str,
    enabled: bool,
) -> Result<bool, Error> {
    repository::set_unjoined_posting(tx, actor_id, enabled).await
}

mod repository {
    use toasty::{Error, Transaction, sql};

    pub(super) async fn set_unjoined_posting(
        tx: &mut Transaction<'_>,
        actor_id: &str,
        enabled: bool,
    ) -> Result<bool, Error> {
        let workspace =
            sql::query("SELECT id FROM workspace_settings WHERE id='workspace' FOR UPDATE")
                .exec(tx)
                .await?;
        if workspace.is_empty() {
            return Ok(false);
        }

        let enabled = if enabled { "true" } else { "false" };
        let changed = sql::statement(
            "UPDATE workspace_settings SET apps_unjoined_posts=$1::boolean
             WHERE id='workspace' AND apps_unjoined_posts IS DISTINCT FROM $1::boolean",
        )
        .bind(enabled)
        .exec(tx)
        .await?;
        if changed > 0 {
            sql::statement("INSERT INTO workspace_audit_log(id,actor_id,action) VALUES($1,$2,$3)")
                .bind(uuid::Uuid::new_v4().to_string())
                .bind(actor_id)
                .bind(format!("app_settings.unjoined_posts enabled:{enabled}"))
                .exec(tx)
                .await?;
        }
        Ok(true)
    }
}
