# DB の ER 図: core

コア(ユーザー、チャンネル、メッセージ、通知など)。[一覧に戻る](../db-erd.md)

`infra/db/schema.sql` から自動生成しています。直接編集しないでください。

```mermaid
erDiagram
    activitypub_settings {
      boolean id PK
      text ltl_channel_pattern
    }
    apns_revocation_capacity {
      boolean id PK
      bigint records
    }
    apns_revocations {
      text id PK
      timestamp(3) revoked_at
      timestamp(3) invalidated_at
    }
    apns_subscriptions {
      text id PK
      text user_id FK
      text device_token
      text environment
      text revocation_hash
      timestamp(3) created_at
      timestamptz last_test_at
    }
    apns_subscriptions }o--o| users : apns_subscriptions_user_id_fkey
    assistant_sessions {
      text id PK
      text installation_id FK
      text user_id FK
      text actor_id FK
      text channel_id FK
      text parent_id FK
      text title
      text context
      text state
      timestamptz created_at
    }
    assistant_sessions }o--o| users : assistant_sessions_actor_id_fkey
    assistant_sessions }o--o| channels : assistant_sessions_channel_id_fkey
    assistant_sessions }o--o| app_installations : assistant_sessions_installation_id_fkey
    assistant_sessions }o--o| messages : assistant_sessions_parent_id_fkey
    assistant_sessions }o--o| users : assistant_sessions_user_id_fkey
    attachments {
      text id PK
      text message_id FK
      text uploader_id FK
      text channel_id FK
      text file_name
      bigint file_size
      text content_type
      text storage_key
      timestamp(3) created_at
      integer width
      integer height
      text blurhash
      boolean is_sensitive
    }
    attachments }o--o| channels : attachments_channel_id_fkey
    attachments }o--o| messages : attachments_message_id_fkey
    attachments }o--o| users : attachments_uploader_id_fkey
    bubble_chat_presence {
      text user_id PK,FK
      text session_id PK
      text content
      bigint seq
      timestamptz updated_at
      timestamptz expires_at
      timestamptz retention_until
    }
    bubble_chat_presence }o--o| users : bubble_chat_presence_user_id_fkey
    call_invites {
      uuid id PK
      text channel_id FK
      text inviter_id FK
      text invitee_id FK
      text status
      timestamptz created_at
      timestamptz expires_at
      timestamptz responded_at
      timestamptz joined_at
    }
    call_invites }o--o| channels : call_invites_channel_id_fkey
    call_invites }o--o| users : call_invites_invitee_id_fkey
    call_invites }o--o| users : call_invites_inviter_id_fkey
    call_presence {
      text channel_id PK,FK
      uuid session_id PK
      text user_id FK
      text user_name
      text display_name
      boolean is_muted
      text joined_at
      timestamptz expires_at
      boolean sfu_capable
      text sfu_id
      text sfu_room
      text cf_session_id
      text livekit_identity
      boolean video_capable
      boolean is_video_on
      boolean is_screen_sharing
    }
    call_presence }o--o| channels : call_presence_channel_id_fkey
    call_presence }o--o| users : call_presence_user_id_fkey
    call_rooms {
      text channel_id PK,FK
      text mode
      bigint epoch
      bigint track_version
      bigint bridge_epoch
      bigint bridge_room_gen
    }
    call_rooms |o--o| channels : call_rooms_channel_id_fkey
    call_sfu_bridge {
      smallint id PK
      bigint epoch
    }
    call_sfu_departures {
      bigint id PK
      text channel_id
      uuid session_id
      text sfu_id
      text sfu_room
      text cf_session_id
      text livekit_identity
      integer attempts
      timestamptz claimed_until
      timestamptz created_at
    }
    call_sfu_tracks {
      text channel_id PK,FK
      uuid session_id PK,FK
      text source PK
      text cf_session_id
      text track_name
      bigint bridge_epoch
      text bridge_publish_id
      bigint bridge_room_gen
    }
    call_sfu_tracks }o--o| call_presence : call_sfu_tracks_presence_fkey
    channel_leave {
      text user_id PK,FK
      text channel_id PK,FK
      timestamp(3) left_at
    }
    channel_leave }o--o| channels : channel_leave_channel_id_fkey
    channel_leave }o--o| users : channel_leave_user_id_fkey
    channel_message_authors {
      text channel_id PK,FK
      text user_id PK,FK
      timestamp(3) latest_at
    }
    channel_message_authors }o--o| channels : channel_message_authors_channel_id_fkey
    channel_message_authors }o--o| users : channel_message_authors_user_id_fkey
    channel_note_zeee_links {
      text note_id PK,FK
      text channel_id
      uuid page_id
      text identity_id FK
      integer synced_version
      timestamptz next_sync_at
      uuid attempt
      boolean failed
    }
    channel_note_zeee_links }o--o| user_identities : channel_note_zeee_links_identity_id_fkey
    channel_note_zeee_links |o--o| channel_notes : channel_note_zeee_links_note_id_fkey
    channel_notes {
      text id PK
      text channel_id FK
      character_varying(200) title
      text content
      integer position
      timestamp(3) deleted_at
      integer version
      text created_user_id FK
      timestamp(3) created_at
      timestamp(3) updated_at
    }
    channel_notes }o--o| channels : channel_notes_channel_id_fkey
    channel_notes }o--o| users : channel_notes_created_user_id_fkey
    channel_notes_cleanup_cursor {
      boolean id PK
      text last_channel_id
    }
    channel_pins {
      text channel_id PK,FK
      text item_type PK
      text item_id PK
      text created_by FK
      timestamptz created_at
    }
    channel_pins }o--o| channels : channel_pins_channel_id_fkey
    channel_pins }o--o| users : channel_pins_created_by_fkey
    channel_read_states {
      text user_id PK,FK
      text channel_id PK,FK
      timestamp(3) last_read_at
    }
    channel_read_states }o--o| channels : channel_read_states_channel_id_fkey
    channel_read_states }o--o| users : channel_read_states_user_id_fkey
    channel_user {
      text import_team_id
      text import_channel_id
      text user_id PK,FK
      text channel_id PK,FK
      timestamp(3) joined_at
      text notification_level
    }
    channel_user }o--o| channels : channel_user_channel_id_fkey
    channel_user }o--o| users : channel_user_user_id_fkey
    channel_webhooks {
      text id PK
      text channel_id FK
      character_varying(80) name
      text secret
      text user_id FK
      timestamp(3) created_at
    }
    channel_webhooks }o--o| channels : channel_webhooks_channel_id_fkey
    channel_webhooks }o--o| users : channel_webhooks_user_id_fkey
    channels {
      text id PK
      character_varying(255) channel_name
      character_varying(255) description
      text created_user_id FK
      boolean is_private
      boolean is_dm
      timestamp(3) created_at
      timestamp(3) updated_at
      timestamp(3) archive_at
      timestamp(3) deleted_at
      boolean imported_from_slack
      text slack_import_kind
      text slack_creation_job_id
      timestamp(3) slack_imported_at
      text topic
      text posting_policy
      boolean encrypted
      boolean is_nsfw
      bigint membership_epoch
    }
    channels }o--o| users : channels_created_user_id_fkey
    conversation_views {
      text user_id PK,FK
      text channel_id PK,FK
      boolean is_open
    }
    conversation_views }o--o| channels : conversation_views_channel_id_fkey
    conversation_views }o--o| users : conversation_views_user_id_fkey
    display_refresh_queue {
      text kind PK
      text target PK
      bigint generation PK
      text cursor_id
      integer attempts
      timestamptz retry_at
    }
    home_image_deletion_queue {
      text id PK
      text uploader_id
      bigint file_size
      timestamptz created_at
      boolean thumbnail_accounted
      bigint unconfirmed_thumbnail_bytes
      boolean legacy_write_pending
      boolean original_write_pending
      boolean thumbnail_write_pending
    }
    home_image_upload_rates {
      text user_id PK,FK
      timestamptz window_start PK
      integer requests
    }
    home_image_upload_rates }o--o| users : home_image_upload_rates_user_id_fkey
    home_images {
      text id PK
      text uploader_id FK
      bigint file_size
      text content_type
      text name
      integer width
      integer height
      text blurhash
      timestamptz created_at
      bigint thumbnail_bytes
      boolean thumbnail_ready
      boolean thumbnail_conditional_write
      boolean original_write_confirmed
      boolean thumbnail_write_pending
      timestamptz thumbnail_check_at
    }
    home_images }o--o| users : home_images_uploader_id_fkey
    home_posts {
      text id PK
      text user_id FK
      text content
      timestamptz created_at
      boolean apub
      text visibility
      text channel_id FK
      timestamptz updated_at
      timestamptz deleted_at
      text parent_id
      text parent_uri
      text reply_actor
      text reply_user_id FK
      jsonb media
      text reply_target_id
      text quote_uri
    }
    home_posts }o--o| channels : home_posts_channel_id_fkey
    home_posts }o--o| users : home_posts_reply_user_id_fkey
    home_posts }o--o| users : home_posts_user_id_fkey
    home_private_repost_totals {
      text user_id PK,FK
      text post_id PK
      bigint n
    }
    home_private_repost_totals }o--o| users : home_private_repost_totals_user_id_fkey
    home_reaction_totals {
      text post_id PK
      smallint source_kind PK
      text group_key PK
      text reaction
      jsonb emoji
      bigint n
    }
    home_repost_totals {
      text post_id PK
      bigint n
    }
    integration_queue_changes {
      xid8 writer PK
      bigint sequence PK
      regclass target
      bigint tick
      integer shard
      bigint delta
    }
    mcp_oauth_clients {
      text id PK
      text redirect_uris
      timestamptz expires_at
      character_varying(80) display_name
      boolean allows_refresh
    }
    mcp_oauth_credentials {
      text access_hash PK
      text refresh_hash
      text grant_hash FK
      timestamptz expires_at
      timestamptz rotated_at
      timestamptz retain_until
    }
    mcp_oauth_credentials }o--o| mcp_oauth_grants : mcp_oauth_credentials_grant_hash_fkey
    mcp_oauth_grants {
      text code_hash PK
      text client_id FK
      text user_id FK
      text redirect_uri
      text code_challenge
      text resource
      text scopes
      timestamptz code_expires_at
      timestamptz expires_at
      timestamptz used_at
      timestamptz revoked_at
      integer rotations
    }
    mcp_oauth_grants }o--o| mcp_oauth_clients : mcp_oauth_grants_client_id_fkey
    mcp_oauth_grants }o--o| users : mcp_oauth_grants_user_id_fkey
    mcp_oauth_registration_capacity {
      boolean singleton PK
      integer used
    }
    message_reactions {
      text id PK
      text message_id FK
      text user_id FK
      text emoji
      timestamp(3) created_at
    }
    message_reactions }o--o| messages : message_reactions_message_id_fkey
    message_reactions }o--o| users : message_reactions_user_id_fkey
    messages {
      text import_team_id
      text import_channel_id
      numeric import_version
      timestamp import_local_edited_at
      jsonb display_data
      text id PK
      text user_id FK
      text channel_id FK
      text content
      timestamp(3) created_at
      timestamp(3) updated_at
      timestamp(3) deleted_at
      text parent_id FK
      timestamp(3) thread_archive_at
      timestamp(3) thread_activity_at
      text card
      text app_blocks
      text app_attachments
      text app_unfurls
      text app_origin_id FK
      character_varying(80) mcp_app_name
      text message_kind
      boolean broadcast
      text metadata
      text home_post_id
      boolean apub
      text apub_visibility
      jsonb ciphertext
      bigint epoch
      integer revision
      text reply_target_id
      text components
      jsonb forwarded_message_ids
    }
    messages }o--o| apps : messages_app_origin_id_fkey
    messages }o--o| channels : messages_channel_id_fkey
    messages }o--o| messages : messages_parent_id_fkey
    messages }o--o| users : messages_user_id_fkey
    notification_events {
      boolean message_deleted
      jsonb display_data
      text id PK
      text user_id FK
      text source
      text actor_id
      text channel_id FK
      text message_id FK
      text notification_type
      text activity_id
      text post_id
      text reaction
      jsonb emoji
      boolean is_read
      timestamp created_at
      boolean in_app_only
    }
    notification_events }o--o| channels : notification_events_channel_id_fkey
    notification_events }o--o| messages : notification_events_message_id_fkey
    notification_events }o--o| users : notification_events_user_id_fkey
    notifications {
      text id PK
      text user_id FK
      text actor_id FK
      text channel_id FK
      text message_id FK
      text notification_type
      boolean is_read
      timestamp(3) created_at
    }
    notifications }o--o| users : notifications_actor_id_fkey
    notifications }o--o| channels : notifications_channel_id_fkey
    notifications }o--o| messages : notifications_message_id_fkey
    notifications }o--o| users : notifications_user_id_fkey
    notify_jobs {
      text id PK
      jsonb job
      timestamptz ready_at
      text lease
      text outcome
    }
    phone_sessions {
      text id PK
      text user_id FK
      text line_id FK
      timestamptz line_revision
      text peer_id
      bigint gateway_session_id
      bigint gateway_handle_id
      text lease_owner
      timestamptz expires_at
      timestamptz created_at
    }
    phone_sessions }o--o| sip_lines : phone_sessions_line_id_fkey
    phone_sessions }o--o| users : phone_sessions_user_id_fkey
    push_subscriptions {
      text id PK
      text user_id FK
      text endpoint
      timestamp(3) created_at
      text p256dh
      text auth_secret
    }
    push_subscriptions }o--o| users : push_subscriptions_user_id_fkey
    role {
      text id PK
      character_varying(255) role_name
    }
    saved_items {
      text user_id PK,FK
      text item_type PK
      text item_id PK
      text channel_id FK
      timestamptz created_at
    }
    saved_items }o--o| channels : saved_items_channel_id_fkey
    saved_items }o--o| users : saved_items_user_id_fkey
    shared_emoji_source {
      text id PK
      text url
    }
    shared_emojis {
      text name PK
      text url
      text category
      jsonb aliases
      integer width
      integer height
      text image_id
      timestamptz updated_at
    }
    sip_line_members {
      text line_id PK,FK
      text user_id PK,FK
    }
    sip_line_members }o--o| sip_lines : sip_line_members_line_id_fkey
    sip_line_members }o--o| users : sip_line_members_user_id_fkey
    sip_lines {
      text id PK
      text name
      text owner_user_id FK
      text websocket_path
      text sip_domain
      text username
      text password_ciphertext
      text phone_number
      text created_by FK
      timestamptz updated_at
    }
    sip_lines }o--o| users : sip_lines_created_by_fkey
    sip_lines }o--o| users : sip_lines_owner_user_id_fkey
    sip_phones {
      text id PK
      text line_id FK
      text name
      text extension
    }
    sip_phones }o--o| sip_lines : sip_phones_line_id_fkey
    thread_migration_completed {
      text thread_id PK,FK
      timestamptz completed_at
    }
    thread_migration_completed |o--o| messages : thread_migration_completed_thread_id_fkey
    thread_participants {
      text thread_id PK,FK
      text user_id PK,FK
      timestamp(3) joined_at
      timestamp(3) left_at
      timestamp(3) updated_at
    }
    thread_participants }o--o| messages : thread_participants_thread_id_fkey
    thread_participants }o--o| users : thread_participants_user_id_fkey
    thread_rollout {
      boolean id PK
      text phase
      text migration_after
    }
    typing_presence {
      text channel_id PK,FK
      text parent_id FK
      text user_id PK,FK
      text session_id PK
      timestamptz expires_at
    }
    typing_presence }o--o| channels : typing_presence_channel_id_fkey
    typing_presence }o--o| messages : typing_presence_parent_id_fkey
    typing_presence }o--o| users : typing_presence_user_id_fkey
    user_channel_notification_settings {
      text user_id PK,FK
      text channel_id PK,FK
      text notification_level
    }
    user_channel_notification_settings }o--o| channels : user_channel_notification_settings_channel_id_fkey
    user_channel_notification_settings }o--o| users : user_channel_notification_settings_user_id_fkey
    user_channel_pin_states {
      text user_id PK,FK
      bigint version
      timestamp(3) updated_at
    }
    user_channel_pin_states |o--o| users : user_channel_pin_states_user_id_fkey
    user_event_settings {
      text user_id PK,FK
      text preferences
      text presence
      text presence_override
      timestamptz active_until
      timestamptz dnd_until
      timestamptz dnd_resumed_at
    }
    user_event_settings |o--o| users : user_event_settings_user_id_fkey
    user_identities {
      text id PK
      text user_id FK
      text iss
      text sub
      timestamp(3) created_at
      timestamp(3) updated_at
    }
    user_identities }o--o| users : user_identities_user_id_fkey
    user_notification_keywords {
      text user_id PK,FK
      jsonb keywords
    }
    user_notification_keywords |o--o| users : user_notification_keywords_user_id_fkey
    user_oidc_names {
      text user_id PK,FK
      character_varying(255) display_name
    }
    user_oidc_names |o--o| users : user_oidc_names_user_id_fkey
    user_pinned_channels {
      text user_id PK,FK
      text channel_id PK,FK
      integer position
      timestamp(3) created_at
      timestamp(3) updated_at
    }
    user_pinned_channels }o--o| channels : user_pinned_channels_channel_id_fkey
    user_pinned_channels }o--o| users : user_pinned_channels_user_id_fkey
    user_reminders {
      text id PK
      text user_id FK
      text channel_id FK
      text content
      timestamptz due_at
      timestamptz fired_at
      timestamptz completed_at
    }
    user_reminders }o--o| channels : user_reminders_channel_id_fkey
    user_reminders }o--o| users : user_reminders_user_id_fkey
    user_role {
      text user_id PK,FK
      text role_id PK,FK
    }
    user_role }o--o| role : user_role_role_id_fkey
    user_role }o--o| users : user_role_user_id_fkey
    user_time_zones {
      text user_id PK,FK
      text time_zone
      boolean automatic
      timestamptz updated_at
    }
    user_time_zones |o--o| users : user_time_zones_user_id_fkey
    usergroup_members {
      text group_id PK,FK
      text user_id PK,FK
    }
    usergroup_members }o--o| usergroups : usergroup_members_group_id_fkey
    usergroup_members }o--o| users : usergroup_members_user_id_fkey
    usergroups {
      text id PK
      text name
      text handle
      text description
      boolean active
      text created_by FK
      timestamptz created_at
    }
    usergroups }o--o| users : usergroups_created_by_fkey
    users {
      text id PK
      text user_name
      character_varying(255) display_name
      timestamp(3) created_at
      timestamp(3) updated_at
      boolean is_bot
      text app_id FK
      text avatar_url
      boolean bot_mentionable
      boolean bot_dm_enabled
      boolean is_guest
      text guest_kind
      boolean is_deactivated
      text status_text
      text status_emoji
      timestamptz status_expires_at
      bigint profile_rev
      text profile_fields
    }
    users }o--o| apps : users_app_id_fkey
    workspace_audit_log {
      text id PK
      text actor_id FK
      text action
      timestamptz created_at
    }
    workspace_audit_log }o--o| users : workspace_audit_log_actor_id_fkey
    workspace_emojis {
      integer width
      integer height
      text image_id
      text name PK
      text url
      text created_by FK
      timestamptz updated_at
      text category
      jsonb aliases
    }
    workspace_emojis }o--o| users : workspace_emojis_created_by_fkey
    workspace_invite_requests {
      text id PK
      text email
      text requested_by FK
      text channel_id FK
      text status
      text resolved_by FK
      timestamptz created_at
    }
    workspace_invite_requests }o--o| channels : workspace_invite_requests_channel_id_fkey
    workspace_invite_requests }o--o| users : workspace_invite_requests_requested_by_fkey
    workspace_invite_requests }o--o| users : workspace_invite_requests_resolved_by_fkey
    workspace_settings {
      text id PK
      text name
      text preferences
      text profile_fields
      jsonb theme_topics
      boolean apps_unjoined_posts
    }
    zap_consents {
      text app_id PK,FK
      text version_id PK,FK
      text user_id PK,FK
    }
    zap_consents }o--o| zap_versions : zap_consents_app_id_version_id_fkey
    zap_consents }o--o| users : zap_consents_user_id_fkey
    zap_releases {
      text app_id PK,FK
      text version_id FK
      integer installation_revision
      uuid release_id
    }
    zap_releases |o--o| apps : zap_releases_app_id_fkey
    zap_releases }o--o| zap_versions : zap_releases_app_id_version_id_fkey
    zap_versions {
      text app_id PK,FK
      text id PK
      text label
      text definition
      text status
      timestamptz reviewed_at
      jsonb manifest
    }
    zap_versions }o--o| apps : zap_versions_app_id_fkey
    zeee_oauth_accounts {
      text identity_id PK,FK
      text state_hash
      text pending
      timestamptz pending_until
      uuid revision
      text credentials
      timestamptz expires_at
      timestamptz refreshing_until
    }
    zeee_oauth_accounts |o--o| user_identities : zeee_oauth_accounts_identity_id_fkey
```
