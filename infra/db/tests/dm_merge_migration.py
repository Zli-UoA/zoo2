#!/usr/bin/env python3
"""Verify Atlas upgrade 20261219150000 -> 20261224000003 for split dm:/edm: unification."""
import os
from pathlib import Path
import subprocess
import time
from local_test_postgres import local_test_connection

raw_url = os.environ["DM_MERGE_MIGRATION_TEST_DATABASE_URL"]
database = "zoo_dm_merge_migration"
url, connection_env = local_test_connection(raw_url, database)
infra = Path(__file__).resolve().parents[2]
psql = ["psql", url, "-XqAt", "-v", "ON_ERROR_STOP=1"]
atlas = [os.environ.get("ATLAS", "atlas"), "migrate", "apply", "--config", "file://db/atlas.hcl", "--env", "local"]
atlas_env = {**connection_env, "DATABASE_URL": url}


def sql(statement):
    return subprocess.check_output([*psql, "-c", statement], env=connection_env, text=True, timeout=15).strip()


def sql_expect_error(statement, expected_substring):
    res = subprocess.run([*psql, "-c", statement], env=connection_env, text=True,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10)
    assert res.returncode != 0, f"Expected failure containing {expected_substring!r}, succeeded: {res.stdout}"
    assert expected_substring in res.stdout, f"Expected {expected_substring!r} in:\n{res.stdout}"


versions = sorted(path.name.split("_", 1)[0] for path in (infra / "db/migrations").glob("*.sql"))
pre_idx = versions.index("20261219150000") + 1
assert sql("SELECT to_regclass('public.channels') IS NULL") == "t"

# 1. Apply migrations up through 20261219150000 (base main before split-DM unification).
subprocess.run([*atlas, str(pre_idx)], cwd=infra, env=atlas_env, check=True, timeout=180)
assert sql("SELECT max(version) FROM atlas_schema_revisions.atlas_schema_revisions") == "20261219150000"

# 2. Seed rich pre-migration fixtures.
sql("""
INSERT INTO users (id, user_name, display_name, is_bot) VALUES
  ('u-alice',   'alice',   'Alice',   false),
  ('u-bob',     'bob',     'Bob',     false),
  ('u-charlie', 'charlie', 'Charlie', false),
  ('u-dave',    'dave',    'Dave',    false),
  ('u-erin',    'erin',    'Erin',    false),
  ('u-frank',   'frank',   'Frank',   false),
  ('u-grace',   'grace',   'Grace',   false),
  ('u-heidi',   'heidi',   'Heidi',   false),
  ('u-bot',     'helper',  'Helper',  true);

-- Pair 1: alice + bob (600 plaintext msgs + threads + reactions + attachments + pins + saved + notifications + read states)
INSERT INTO channels (id, channel_name, created_user_id, is_private, is_dm, encrypted, membership_epoch) VALUES
  ('ch-dm-ab',  'dm:u-alice:u-bob',     'u-alice', true, true, false, 0),
  ('ch-edm-ab', 'edm:u-alice:u-bob',    'u-alice', true, true, true,  2),
  -- Pair 2: charlie self-DM
  ('ch-dm-cc',  'dm:u-charlie:u-charlie',  'u-charlie', true, true, false, 0),
  ('ch-edm-cc', 'edm:u-charlie:u-charlie', 'u-charlie', true, true, true,  1),
  -- Pair 3: dave + erin (interleaved timestamps)
  ('ch-dm-de',  'dm:u-dave:u-erin',     'u-dave', true, true, false, 0),
  ('ch-edm-de', 'edm:u-dave:u-erin',    'u-dave', true, true, true,  1),
  -- Pair 4: frank + grace (empty dm:)
  ('ch-dm-fg',  'dm:u-frank:u-grace',   'u-frank', true, true, false, 0),
  ('ch-edm-fg', 'edm:u-frank:u-grace',  'u-frank', true, true, true,  1),
  -- Untouched channels: group DM, plaintext-only DM, encrypted-only DM, public general
  ('ch-gdm',    'dm:group:11111111-1111-1111-1111-111111111111', 'u-alice', true, true, false, 0),
  ('ch-dm-only','dm:u-alice:u-heidi',   'u-alice', true, true, false, 0),
  ('ch-edm-only','edm:u-bob:u-heidi',   'u-bob',   true, true, true,  1),
  ('ch-general','general',              'u-alice', false, false, false, 0);

-- Memberships:
-- Pair 1: alice (all in dm:, mute in edm:) & bob & bot in dm:; ONLY alice in edm: (bob left edm:)
-- Verifies BEFORE INSERT trigger does not overwrite alice's existing edm: notification_level ('mute') with dm:'s ('all').
INSERT INTO channel_user (user_id, channel_id, joined_at, notification_level) VALUES
  ('u-alice',   'ch-dm-ab',  '2026-01-01 00:00:00', 'all'),
  ('u-bob',     'ch-dm-ab',  '2026-01-01 00:00:00', 'all'),
  ('u-bot',     'ch-dm-ab',  '2026-01-01 00:00:00', 'mute'),
  ('u-alice',   'ch-edm-ab', '2026-06-01 00:00:00', 'mute'),
  -- Pair 2 (self-DM)
  ('u-charlie', 'ch-dm-cc',  '2026-01-01 00:00:00', 'all'),
  ('u-charlie', 'ch-edm-cc', '2026-06-01 00:00:00', 'all'),
  -- Pair 3 (interleaved)
  ('u-dave',    'ch-dm-de',  '2026-01-01 00:00:00', 'mentions'),
  ('u-erin',    'ch-dm-de',  '2026-01-01 00:00:00', 'mentions'),
  ('u-dave',    'ch-edm-de', '2026-06-01 00:00:00', 'mentions'),
  ('u-erin',    'ch-edm-de', '2026-06-01 00:00:00', 'mentions'),
  -- Pair 4 (empty)
  ('u-frank',   'ch-dm-fg',  '2026-01-01 00:00:00', 'mentions'),
  ('u-grace',   'ch-dm-fg',  '2026-01-01 00:00:00', 'mentions'),
  ('u-frank',   'ch-edm-fg', '2026-06-01 00:00:00', 'mentions'),
  ('u-grace',   'ch-edm-fg', '2026-06-01 00:00:00', 'mentions'),
  -- Untouched
  ('u-alice',   'ch-gdm',    '2026-01-01 00:00:00', 'mentions'),
  ('u-bob',     'ch-gdm',    '2026-01-01 00:00:00', 'mentions'),
  ('u-heidi',   'ch-gdm',    '2026-01-01 00:00:00', 'mentions'),
  ('u-alice',   'ch-dm-only','2026-01-01 00:00:00', 'mentions'),
  ('u-heidi',   'ch-dm-only','2026-01-01 00:00:00', 'mentions'),
  ('u-bob',     'ch-edm-only','2026-01-01 00:00:00', 'mentions'),
  ('u-heidi',   'ch-edm-only','2026-01-01 00:00:00', 'mentions'),
  ('u-alice',   'ch-general','2026-01-01 00:00:00', 'mentions'),
  ('u-bob',     'ch-general','2026-01-01 00:00:00', 'mentions');

INSERT INTO channel_leave (user_id, channel_id, left_at) VALUES
  ('u-bob', 'ch-edm-ab', '2026-06-02 00:00:00');

-- Pair 1: 600 plaintext root messages in dm: (m-ab-0001..0600, spanning 3 batches of 256)
INSERT INTO messages (id, user_id, channel_id, content, created_at)
SELECT 'm-ab-' || lpad(n::text, 4, '0'),
       CASE WHEN n % 2 = 1 THEN 'u-alice' ELSE 'u-bob' END,
       'ch-dm-ab',
       'plaintext #' || n,
       timestamp '2026-01-01 00:00:00' + make_interval(secs => n)
FROM generate_series(1, 600) n;

-- Soft-deleted root + live reply in dm:, plus live root + reply
INSERT INTO messages (id, user_id, channel_id, content, created_at, deleted_at) VALUES
  ('m-ab-del-root', 'u-alice', 'ch-dm-ab', '', timestamp '2026-01-01 01:00:00', timestamp '2026-01-01 01:01:00');
INSERT INTO messages (id, user_id, channel_id, content, created_at, parent_id) VALUES
  ('m-ab-reply-1', 'u-bob',   'ch-dm-ab', 'reply to live root',    timestamp '2026-01-01 01:02:00', 'm-ab-0001'),
  ('m-ab-reply-2', 'u-bob',   'ch-dm-ab', 'reply to deleted root', timestamp '2026-01-01 01:03:00', 'm-ab-del-root');

INSERT INTO thread_participants (thread_id, user_id) VALUES
  ('m-ab-0001', 'u-alice'),
  ('m-ab-0001', 'u-bob')
ON CONFLICT DO NOTHING;
INSERT INTO thread_migration_completed (thread_id) VALUES ('m-ab-0001');

INSERT INTO message_reactions (id, message_id, user_id, emoji) VALUES
  ('rx-ab-1', 'm-ab-0001', 'u-bob', '👍'),
  ('rx-ab-2', 'm-ab-0500', 'u-alice', '🎉');

-- Encrypted messages in Pair 1 edm:
INSERT INTO messages (id, user_id, channel_id, content, ciphertext, epoch, created_at) VALUES
  ('m-ab-enc-1', 'u-alice', 'ch-edm-ab', '', '{"v":1,"c":"cipher-ab-1"}', 1, timestamp '2026-06-01 00:00:00'),
  ('m-ab-enc-2', 'u-bob',   'ch-edm-ab', '', '{"v":1,"c":"cipher-ab-2"}', 2, timestamp '2026-06-01 00:05:00');

-- Attachments in Pair 1 dm: (attached + unattached)
INSERT INTO attachments (id, message_id, channel_id, uploader_id, file_name, content_type, file_size, storage_key) VALUES
  ('att-ab-1', 'm-ab-0001', 'ch-dm-ab', 'u-alice', 'photo.png', 'image/png', 1024, 'attachments/ch-dm-ab/photo.png'),
  ('att-ab-2', 'm-ab-0500', 'ch-dm-ab', 'u-bob',   'doc.pdf',   'application/pdf', 2048, 'attachments/ch-dm-ab/doc.pdf'),
  ('att-ab-orphan', NULL,   'ch-dm-ab', 'u-alice', 'draft.png', 'image/png', 512, 'attachments/ch-dm-ab/draft.png');

-- Notifications in Pair 1 dm: (message notification + missed_call without message_id)
INSERT INTO notification_events (id, user_id, actor_id, channel_id, message_id, notification_type, is_read, source) VALUES
  ('ne-ab-1', 'u-bob',   'u-alice', 'ch-dm-ab', 'm-ab-0001', 'mention',     false, 'channel'),
  ('ne-ab-2', 'u-alice', 'u-bob',   'ch-dm-ab', 'm-ab-0500', 'dm',          true,  'channel'),
  ('ne-ab-3', 'u-alice', 'u-bob',   'ch-dm-ab', NULL,        'missed_call', false, 'channel');

-- Channel pins & saved items
INSERT INTO channel_pins (channel_id, item_type, item_id, created_by) VALUES
  ('ch-dm-ab',  'message', 'm-ab-0001',  'u-alice'),
  ('ch-dm-ab',  'message', 'm-ab-0500',  'u-bob'),
  ('ch-edm-ab', 'message', 'm-ab-enc-1', 'u-alice');

INSERT INTO saved_items (user_id, item_type, item_id, channel_id) VALUES
  ('u-alice', 'message', 'm-ab-0001', 'ch-dm-ab'),
  ('u-alice', 'file',    'att-ab-1',  'ch-dm-ab'),
  ('u-alice', 'channel', 'ch-dm-ab',  'ch-dm-ab'),
  ('u-bob',   'channel', 'ch-dm-ab',  'ch-dm-ab'),
  ('u-bob',   'channel', 'ch-edm-ab', 'ch-edm-ab');

-- Pinned channels (alice pins BOTH dm and edm; bob pins ONLY dm)
INSERT INTO user_channel_pin_states (user_id, version) VALUES
  ('u-alice', 3),
  ('u-bob',   5);
INSERT INTO user_pinned_channels (user_id, channel_id, position) VALUES
  ('u-alice', 'ch-dm-ab',   0),
  ('u-alice', 'ch-general', 1),
  ('u-alice', 'ch-edm-ab',  2),
  ('u-bob',   'ch-general', 0),
  ('u-bob',   'ch-dm-ab',   1);

-- Read states for Pair 1:
-- alice read ALL of dm: (after m-ab-0600 @ 00:10:00), edm: unread (m-ab-enc-2 @ 2026-06-01 00:05:00 > edm_r)
-- bob had UNREAD in dm: (dm_r = 00:05:00 < m-ab-0599 @ 00:09:59), edm: read through 2026-06-01 00:10:00
INSERT INTO channel_read_states (user_id, channel_id, last_read_at) VALUES
  ('u-alice', 'ch-dm-ab',  timestamp '2026-01-01 02:00:00'),
  ('u-alice', 'ch-edm-ab', timestamp '2026-06-01 00:01:00'),
  ('u-bob',   'ch-dm-ab',  timestamp '2026-01-01 00:05:00'),
  ('u-bob',   'ch-edm-ab', timestamp '2026-06-01 00:10:00');

INSERT INTO conversation_views (user_id, channel_id, is_open) VALUES
  ('u-alice', 'ch-dm-ab',  true),
  ('u-alice', 'ch-edm-ab', false),
  ('u-bob',   'ch-dm-ab',  true);

INSERT INTO typing_presence (channel_id, user_id, session_id, expires_at) VALUES
  ('ch-dm-ab', 'u-alice', 'sess-1', now() + interval '1 minute');
INSERT INTO call_rooms (channel_id) VALUES ('ch-dm-ab');
INSERT INTO call_invites (channel_id, inviter_id, invitee_id, status, expires_at) VALUES
  ('ch-dm-ab', 'u-alice', 'u-bob', 'pending', now() + interval '1 minute');

-- Pair 2: charlie self-DM
INSERT INTO messages (id, user_id, channel_id, content, created_at) VALUES
  ('m-cc-1', 'u-charlie', 'ch-dm-cc', 'self note plain', timestamp '2026-02-01 00:00:00');
INSERT INTO messages (id, user_id, channel_id, content, ciphertext, epoch, created_at) VALUES
  ('m-cc-2', 'u-charlie', 'ch-edm-cc', '', '{"v":1,"c":"cipher-cc-1"}', 1, timestamp '2026-06-02 00:00:00');
INSERT INTO channel_read_states (user_id, channel_id, last_read_at) VALUES
  ('u-charlie', 'ch-dm-cc', timestamp '2026-02-02 00:00:00');

-- Pair 3: dave + erin (interleaved timestamps)
INSERT INTO messages (id, user_id, channel_id, content, created_at) VALUES
  ('m-de-1', 'u-dave', 'ch-dm-de', 'before enc', timestamp '2026-03-01 00:00:00'),
  ('m-de-3', 'u-erin', 'ch-dm-de', 'after enc plain', timestamp '2026-06-10 00:00:00');
INSERT INTO messages (id, user_id, channel_id, content, ciphertext, epoch, created_at) VALUES
  ('m-de-2', 'u-dave', 'ch-edm-de', '', '{"v":1,"c":"cipher-de-1"}', 1, timestamp '2026-06-05 00:00:00');

-- Untouched DM & group DM messages
INSERT INTO messages (id, user_id, channel_id, content, created_at) VALUES
  ('m-gdm-1',     'u-alice', 'ch-gdm',     'group hello', timestamp '2026-01-05 00:00:00'),
  ('m-dm-only-1', 'u-alice', 'ch-dm-only', 'plain only',  timestamp '2026-01-05 00:00:00');
INSERT INTO messages (id, user_id, channel_id, content, ciphertext, epoch, created_at) VALUES
  ('m-edm-only-1', 'u-bob', 'ch-edm-only', '', '{"v":1,"c":"cipher-only"}', 1, timestamp '2026-06-05 00:00:00');
""")

# 3. Apply migrations 1 (index) and 2 (trigger support).
subprocess.run([*atlas, "2"], cwd=infra, env=atlas_env, check=True, timeout=60)
assert sql("SELECT max(version) FROM atlas_schema_revisions.atlas_schema_revisions") == "20261224000002"

# 4. Trigger security invariants BEFORE data migration runs:
# 4a) Cannot move plaintext message to edm without setting zoo.dm_merge_migration = 'on'
sql_expect_error(
    "UPDATE messages SET channel_id = 'ch-edm-ab' WHERE id = 'm-ab-0001'",
    "messages in an encrypted channel require ciphertext and empty content",
)
# 4b) Even WITH zoo.dm_merge_migration = 'on', cannot move to a DIFFERENT pair's edm:
sql_expect_error(
    "BEGIN; SET LOCAL zoo.dm_merge_migration = 'on'; UPDATE messages SET channel_id = 'ch-edm-cc' WHERE id = 'm-ab-0001'; COMMIT;",
    "messages in an encrypted channel require ciphertext and empty content",
)
# 4c) Even WITH zoo.dm_merge_migration = 'on', cannot alter content while moving:
sql_expect_error(
    "BEGIN; SET LOCAL zoo.dm_merge_migration = 'on'; UPDATE messages SET channel_id = 'ch-edm-ab', content = 'tampered' WHERE id = 'm-ab-0001'; COMMIT;",
    "messages in an encrypted channel require ciphertext and empty content",
)
# 4d) Cannot move from group DM:
sql_expect_error(
    "BEGIN; SET LOCAL zoo.dm_merge_migration = 'on'; UPDATE messages SET channel_id = 'ch-edm-ab' WHERE id = 'm-gdm-1'; COMMIT;",
    "messages in an encrypted channel require ciphertext and empty content",
)
# 4e) Cannot move unattached attachment OR attachment whose message is still in dm:
sql_expect_error(
    "BEGIN; SET LOCAL zoo.dm_merge_migration = 'on'; UPDATE attachments SET channel_id = 'ch-edm-ab' WHERE id = 'att-ab-orphan'; COMMIT;",
    "attachments uploaded before the channel was encrypted cannot be changed",
)
sql_expect_error(
    "BEGIN; SET LOCAL zoo.dm_merge_migration = 'on'; UPDATE attachments SET channel_id = 'ch-edm-ab' WHERE id = 'att-ab-1'; COMMIT;",
    "attachments uploaded before the channel was encrypted cannot be changed",
)

# 5. Crash/resume + lock_timeout + concurrent straggler test on migration 3!
# Hold a row lock on message #300 (second batch of 256 in ch-dm-ab).
lock = subprocess.Popen(psql, env=connection_env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    lock.stdin.write("BEGIN; SELECT id FROM messages WHERE id = 'm-ab-0300' FOR UPDATE;\n")
    lock.stdin.flush()
    assert lock.stdout.readline().strip() == "m-ab-0300"

    probe_url, _ = local_test_connection(raw_url, database, application_name="dm_merge_probe")
    migrate_env = {**atlas_env, "DATABASE_URL": probe_url}
    with subprocess.Popen([*atlas, "1"], cwd=infra, env=migrate_env,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as migrate:
        try:
            deadline = time.monotonic() + 10
            probe_row = ""
            while time.monotonic() < deadline and migrate.poll() is None:
                # Detect the lock wait, read batch 1 progress, and cancel in ONE round-trip
                # so we never race the migration's 2s lock_timeout on slow CI runners.
                probe_row = sql("""SELECT pid || '|' || pg_cancel_backend(pid)::text || '|' ||
                    (SELECT count(*) FROM messages WHERE channel_id = 'ch-edm-ab' AND ciphertext IS NULL)::text
                    FROM pg_stat_activity
                    WHERE application_name = 'dm_merge_probe' AND wait_event_type = 'Lock'
                    LIMIT 1""")
                if probe_row:
                    break
                time.sleep(0.01)
            assert probe_row, "Atlas did not wait on batch 2 lock"
            _, cancelled, moved_so_far_str = probe_row.split("|")
            assert cancelled in ("t", "true"), f"Failed to cancel migration probe: {probe_row}"
            moved_so_far = int(moved_so_far_str)
            assert moved_so_far == 256, f"Expected 256 committed messages from batch 1, got {moved_so_far}"

            output, _ = migrate.communicate(timeout=10)
            assert migrate.returncode != 0 and "57014" in output, output
        finally:
            if migrate.poll() is None:
                migrate.terminate()

    # Concurrent normal write to ch-dm-ab succeeds between batches (while lock on m-ab-0300 is held)
    # and concurrent mark_read on ch-edm-ab advances bob's edm watermark during mid-migration!
    sql("""
        SET lock_timeout = '1s';
        INSERT INTO messages (id, user_id, channel_id, content, created_at)
          VALUES ('m-ab-straggler', 'u-alice', 'ch-dm-ab', 'concurrent late msg', timestamp '2026-01-01 01:30:00');
        INSERT INTO attachments (id, message_id, channel_id, uploader_id, file_name, content_type, file_size, storage_key)
          VALUES ('att-ab-straggler', 'm-ab-straggler', 'ch-dm-ab', 'u-alice', 'late.txt', 'text/plain', 10, 'attachments/ch-dm-ab/late.txt');
        INSERT INTO notification_events (id, user_id, actor_id, channel_id, message_id, notification_type, is_read, source)
          VALUES ('ne-ab-straggler', 'u-bob', 'u-alice', 'ch-dm-ab', 'm-ab-straggler', 'dm', false, 'channel');
        UPDATE channel_read_states
          SET last_read_at = timestamp '2026-06-01 00:20:00'
          WHERE user_id = 'u-bob' AND channel_id = 'ch-edm-ab';
    """)

    # Retry while blocker is STILL held -> must fail fast via SET LOCAL lock_timeout = '2s' (55P03).
    start = time.monotonic()
    retry = subprocess.run([*atlas, "1"], cwd=infra, env=atlas_env,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=8)
    assert retry.returncode != 0 and "55P03" in retry.stdout and "lock timeout" in retry.stdout, retry.stdout
    print(f"Retry hit lock_timeout (55P03) in {time.monotonic() - start:.3f}s.", flush=True)
finally:
    lock.stdin.close()
    lock.wait(timeout=10)

# 6. Resume migration after lock release -> must complete cleanly!
subprocess.run([*atlas, "1"], cwd=infra, env=atlas_env, check=True, timeout=60)
assert sql("""SELECT applied = total FROM atlas_schema_revisions.atlas_schema_revisions
              WHERE version = '20261224000003'""") == "t"

# 7. Verify ALL invariants after migration!
# 7a) Pair 1: dm: soft-deleted & zero members; edm: has all 600 + 1 del-root + 2 replies + 1 straggler + 2 enc = 606 msgs
assert sql("SELECT deleted_at IS NOT NULL FROM channels WHERE id = 'ch-dm-ab'") == "t"
assert sql("SELECT count(*) FROM channel_user WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM messages WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM messages WHERE channel_id = 'ch-edm-ab'") == "606"
assert sql("SELECT count(*) FROM messages WHERE channel_id = 'ch-edm-ab' AND ciphertext IS NULL AND deleted_at IS NULL") == "603"
assert sql("SELECT count(*) FROM messages WHERE channel_id = 'ch-edm-ab' AND ciphertext IS NOT NULL") == "2"

# Exact order & timestamp preservation: first encrypted message comes AFTER all 603 plaintext messages
assert sql("""SELECT count(*) FROM messages
              WHERE channel_id = 'ch-edm-ab' AND deleted_at IS NULL AND ciphertext IS NULL
                AND created_at < (SELECT min(created_at) FROM messages WHERE channel_id = 'ch-edm-ab' AND ciphertext IS NOT NULL)""") == "603"

# Threads, reactions, attachments
assert sql("SELECT count(*) FROM messages WHERE id IN ('m-ab-reply-1','m-ab-reply-2') AND channel_id = 'ch-edm-ab'") == "2"
assert sql("SELECT count(*) FROM thread_participants WHERE thread_id = 'm-ab-0001'") == "2"
assert sql("SELECT count(*) FROM thread_migration_completed WHERE thread_id = 'm-ab-0001'") == "1"
assert sql("SELECT count(*) FROM message_reactions WHERE id IN ('rx-ab-1','rx-ab-2')") == "2"
assert sql("SELECT count(*) FROM attachments WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM attachments WHERE channel_id = 'ch-edm-ab' AND id IN ('att-ab-1','att-ab-2','att-ab-straggler')") == "3"
assert sql("SELECT count(*) FROM attachments WHERE id = 'att-ab-orphan'") == "0"
assert sql("SELECT storage_key FROM attachments WHERE id = 'att-ab-1'") == "attachments/ch-dm-ab/photo.png"

# Notifications & display_data
assert sql("SELECT count(*) FROM notification_events WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM notifications WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM notification_events WHERE channel_id = 'ch-edm-ab' AND id IN ('ne-ab-1','ne-ab-2','ne-ab-3','ne-ab-straggler')") == "4"
assert sql("SELECT count(*) FROM notifications WHERE channel_id = 'ch-edm-ab' AND id IN ('ne-ab-1','ne-ab-2','ne-ab-straggler')") == "3"
assert sql("SELECT display_data->'channel'->>'id' FROM notification_events WHERE id = 'ne-ab-1'") == "ch-edm-ab"
assert sql("SELECT display_data->'message'->>'id' FROM notification_events WHERE id = 'ne-ab-1'") == "m-ab-0001"

# Members (bob rejoined edm: with notification_level = 'all' in user_channel_notification_settings, bot excluded, epoch bumped 2 -> 3)
assert sql("SELECT string_agg(user_id, ',' ORDER BY user_id) FROM channel_user WHERE channel_id = 'ch-edm-ab'") == "u-alice,u-bob"
assert sql("SELECT string_agg(user_id || ':' || notification_level, ',' ORDER BY user_id) FROM user_channel_notification_settings WHERE channel_id = 'ch-edm-ab'") == "u-alice:mute,u-bob:all"
assert sql("SELECT count(*) FROM user_channel_notification_settings WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT membership_epoch FROM channels WHERE id = 'ch-edm-ab'") == "3"
assert sql("SELECT count(*) FROM channel_leave WHERE user_id = 'u-bob' AND channel_id = 'ch-edm-ab'") == "0"

# Read states: alice keeps edm_r (2026-06-01 00:01:00 -> edm unread preserved, dm already read);
# bob lowered to dm_r (2026-01-01 00:05:00 -> dm unread preserved!)
assert sql("SELECT to_char(last_read_at, 'YYYY-MM-DD HH24:MI:SS') FROM channel_read_states WHERE user_id = 'u-alice' AND channel_id = 'ch-edm-ab'") == "2026-06-01 00:01:00"
assert sql("SELECT to_char(last_read_at, 'YYYY-MM-DD HH24:MI:SS') FROM channel_read_states WHERE user_id = 'u-bob' AND channel_id = 'ch-edm-ab'") == "2026-01-01 00:05:00"
assert sql("SELECT count(*) FROM channel_read_states WHERE channel_id = 'ch-dm-ab'") == "0"

# Pins & saved items & pinned channels
assert sql("SELECT count(*) FROM channel_pins WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM channel_pins WHERE channel_id = 'ch-edm-ab'") == "3"
assert sql("SELECT count(*) FROM saved_items WHERE channel_id = 'ch-dm-ab' OR (item_type = 'channel' AND item_id = 'ch-dm-ab')") == "0"
assert sql("SELECT count(*) FROM saved_items WHERE user_id = 'u-alice' AND channel_id = 'ch-edm-ab'") == "3"
assert sql("SELECT count(*) FROM saved_items WHERE user_id = 'u-bob' AND item_type = 'channel' AND item_id = 'ch-edm-ab'") == "1"
assert sql("SELECT string_agg(channel_id || '@' || position, ',' ORDER BY position) FROM user_pinned_channels WHERE user_id = 'u-alice'") == "ch-general@0,ch-edm-ab@1"
assert sql("SELECT string_agg(channel_id || '@' || position, ',' ORDER BY position) FROM user_pinned_channels WHERE user_id = 'u-bob'") == "ch-general@0,ch-edm-ab@1"
assert sql("SELECT version FROM user_channel_pin_states WHERE user_id = 'u-alice'") == "4"
assert sql("SELECT version FROM user_channel_pin_states WHERE user_id = 'u-bob'") == "6"

# Conversation views, presence, calls, authors
assert sql("SELECT is_open FROM conversation_views WHERE user_id = 'u-alice' AND channel_id = 'ch-edm-ab'") == "t"
assert sql("SELECT is_open FROM conversation_views WHERE user_id = 'u-bob' AND channel_id = 'ch-edm-ab'") == "t"
assert sql("SELECT count(*) FROM typing_presence WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM call_rooms WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM call_invites WHERE channel_id = 'ch-dm-ab' AND status = 'pending'") == "0"
assert sql("SELECT count(*) FROM channel_message_authors WHERE channel_id = 'ch-dm-ab'") == "0"
assert sql("SELECT count(*) FROM channel_message_authors WHERE channel_id = 'ch-edm-ab'") == "2"

# Pair 2 (self-DM), Pair 3 (interleaved timestamps), Pair 4 (empty dm:)
assert sql("SELECT deleted_at IS NOT NULL FROM channels WHERE id = 'ch-dm-cc'") == "t"
assert sql("SELECT count(*) FROM messages WHERE channel_id = 'ch-edm-cc'") == "2"
assert sql("SELECT to_char(last_read_at, 'YYYY-MM-DD HH24:MI:SS') FROM channel_read_states WHERE user_id = 'u-charlie' AND channel_id = 'ch-edm-cc'") == "2026-02-02 00:00:00"

assert sql("SELECT deleted_at IS NOT NULL FROM channels WHERE id = 'ch-dm-de'") == "t"
assert sql("SELECT string_agg(id, ',' ORDER BY created_at ASC, id ASC) FROM messages WHERE channel_id = 'ch-edm-de'") == "m-de-1,m-de-2,m-de-3"

assert sql("SELECT deleted_at IS NOT NULL FROM channels WHERE id = 'ch-dm-fg'") == "t"
assert sql("SELECT count(*) FROM channel_user WHERE channel_id = 'ch-dm-fg'") == "0"

# Untouched channels preserved
assert sql("SELECT count(*) FROM channels WHERE id IN ('ch-gdm','ch-dm-only','ch-edm-only','ch-general') AND deleted_at IS NULL") == "4"
assert sql("SELECT count(*) FROM messages WHERE channel_id = 'ch-gdm'") == "1"
assert sql("SELECT count(*) FROM messages WHERE channel_id = 'ch-dm-only'") == "1"

# Search visibility excludes both soft-deleted dm: and encrypted edm:
assert sql("SELECT count(*) FROM channels WHERE id IN ('ch-dm-ab','ch-edm-ab','ch-dm-cc','ch-edm-cc') AND deleted_at IS NULL AND NOT encrypted") == "0"

# 8. Post-migration E2EE protection on moved plaintext rows & attachments:
sql_expect_error(
    "UPDATE messages SET content = 'edited after merge' WHERE id = 'm-ab-0001'",
    "messages written before the channel was encrypted cannot be changed to carry new content",
)
sql("UPDATE messages SET deleted_at = timestamp '2026-07-01 00:00:00', content = '' WHERE id = 'm-ab-0002'")
sql("UPDATE attachments SET is_sensitive = true WHERE id = 'att-ab-1'")
sql_expect_error(
    "UPDATE attachments SET file_name = 'evil.png' WHERE id = 'att-ab-1'",
    "attachments uploaded before the channel was encrypted cannot be changed",
)
# Cannot insert new messages or attachments into the soft-deleted dm: channel (guards old-backend race):
sql_expect_error(
    "INSERT INTO messages (id, user_id, channel_id, content) VALUES ('m-post-del', 'u-alice', 'ch-dm-ab', 'late')",
    "cannot write to a deleted DM channel",
)
sql_expect_error(
    "INSERT INTO attachments (id, message_id, channel_id, uploader_id, file_name, content_type, file_size, storage_key) VALUES ('att-post-del', NULL, 'ch-dm-ab', 'u-alice', 'late.png', 'image/png', 10, 'attachments/ch-dm-ab/late.png')",
    "cannot write to a deleted DM channel",
)

# 9. Re-running migration 3 SQL directly is a 100% idempotent no-op!
subprocess.run([*psql, "-f", str(infra / "db/migrations/20261224000003_merge_split_dm_channels.sql")],
               env=connection_env, check=True, timeout=30)
assert sql("SELECT membership_epoch FROM channels WHERE id = 'ch-edm-ab'") == "3"
assert sql("SELECT version FROM user_channel_pin_states WHERE user_id = 'u-alice'") == "4"
assert sql("SELECT version FROM user_channel_pin_states WHERE user_id = 'u-bob'") == "6"

print("ALL split-DM merge migration tests (batching, crash/resume, lock_timeout, concurrent straggler, E2EE invariants, idempotency) PASSED!")
