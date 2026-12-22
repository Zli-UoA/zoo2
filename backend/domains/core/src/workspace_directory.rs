pub use repository::{
    create_group, replace_group_members, request_invite, resolve_invite, update_group,
    update_workspace,
};

mod repository {
    pub async fn update_workspace(
        tx: &mut toasty::Transaction<'_>,
        patch: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE workspace_settings SET name=COALESCE($1::jsonb->>'name',name),preferences=CASE WHEN $1::jsonb->'preferences'<>'null'::jsonb THEN (($1::jsonb->'preferences') || jsonb_build_object('default_channel_ids',COALESCE(preferences::jsonb->'default_channel_ids','[]'::jsonb)))::text ELSE preferences END,profile_fields=CASE WHEN $1::jsonb->'fields'<>'null'::jsonb THEN ($1::jsonb->'fields')::text ELSE profile_fields END WHERE id='workspace' RETURNING json_build_object('name',name,'preferences',preferences::jsonb,'profile_fields',profile_fields::jsonb)::text", &[patch]).await
    }

    pub async fn create_group(
        tx: &mut toasty::Transaction<'_>,
        group_id: &str,
        name: &str,
        handle: &str,
        description: &str,
        active: &str,
        actor_id: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "INSERT INTO usergroups(id,name,handle,description,active,created_by) VALUES($1,$2,$3,$4,$5::boolean,$6) RETURNING row_to_json(usergroups)::text", &[group_id, name, handle, description, active, actor_id]).await
    }

    pub async fn update_group(
        tx: &mut toasty::Transaction<'_>,
        group_id: &str,
        name: &str,
        handle: &str,
        description: &str,
        active: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE usergroups SET name=$2,handle=$3,description=$4,active=$5::boolean WHERE id=$1 RETURNING row_to_json(usergroups)::text", &[group_id, name, handle, description, active]).await
    }

    pub async fn replace_group_members(
        tx: &mut toasty::Transaction<'_>,
        group_id: &str,
        users: &[String],
    ) -> Result<(), toasty::Error> {
        let encoded = serde_json::json!(users).to_string();
        toasty::sql::statement("DELETE FROM usergroup_members WHERE group_id=$1 AND user_id NOT IN(SELECT jsonb_array_elements_text($2::jsonb))").bind(group_id).bind(encoded).exec(tx).await?;
        for user in users {
            toasty::sql::statement(
                "INSERT INTO usergroup_members VALUES($1,$2) ON CONFLICT DO NOTHING",
            )
            .bind(group_id)
            .bind(user)
            .exec(tx)
            .await?;
        }

        Ok(())
    }

    pub async fn request_invite(
        tx: &mut toasty::Transaction<'_>,
        invite_id: &str,
        email: &str,
        requested_by: &str,
        channel_id: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "INSERT INTO workspace_invite_requests(id,email,requested_by,channel_id) VALUES($1,$2,$3,NULLIF($4,'')) RETURNING row_to_json(workspace_invite_requests)::text", &[invite_id, email, requested_by, channel_id]).await
    }

    pub async fn resolve_invite(
        tx: &mut toasty::Transaction<'_>,
        invite_id: &str,
        status: &str,
        resolved_by: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE workspace_invite_requests SET status=$2,resolved_by=$3 WHERE id=$1 AND status='pending' RETURNING row_to_json(workspace_invite_requests)::text", &[invite_id, status, resolved_by]).await
    }
}
