"""Regression cases for the ownership checks run by cargo test --lib."""
from collections import Counter
from pathlib import Path, PurePosixPath, PureWindowsPath
import os
import tempfile
import unittest
from unittest.mock import patch

import check_domains


class OwnershipTests(unittest.TestCase):
    def test_source_ownership_on_both_path_styles(self):
        paths = {
            "apps/management.rs": "apps",
            "apps/zap.rs": "zap",
            "routes/pbx.rs": "calls",
            "routes/call_invites.rs": "calls",
            "routes/call_sfu.rs": "calls",
            "media/storage.rs": "media",
            "integrations/slack.rs": "slack",
            "integrations/activitypub.rs": "federation",
            "bin/zoo_dispatcher.rs": "apps",
            "bin/zoo_federation_worker.rs": "federation",
            "bin/zoo_notify_worker.rs": "notify",
            "bin/zoo_slack_worker.rs": "slack",
            "bin/zoo_components_backfill.rs": "core",
        }
        for style in (PurePosixPath, PureWindowsPath):
            for name, owner in paths.items():
                path = style("src", name)
                with self.subTest(path=path):
                    self.assertEqual(check_domains.source_domain(path), owner)

    def test_migrated_federation_adapters_cannot_write_owned_tables(self):
        for style in (PurePosixPath, PureWindowsPath):
            for name in ("activitypub/bridge.rs", "activitypub/routes.rs", "bin/zoo_federation_worker.rs"):
                path = style("src", name)
                with self.subTest(path=path):
                    self.assertTrue(check_domains.forbids_owned_writes(path, check_domains.source_domain(path)))
            for name in ("activitypub/tests.rs",):
                path = style("src", name)
                with self.subTest(path=path):
                    self.assertFalse(check_domains.forbids_owned_writes(path, check_domains.source_domain(path)))

    def test_slack_adapters_cannot_write_owned_tables(self):
        for style in (PurePosixPath, PureWindowsPath):
            for name in ("slack/ports.rs", "integrations/slack.rs", "bin/zoo_slack_worker.rs"):
                path = style("src", name)
                with self.subTest(path=path):
                    self.assertTrue(check_domains.forbids_owned_writes(path, check_domains.source_domain(path)))

    def test_zap_adapter_cannot_write_owned_tables_on_either_path_style(self):
        for style in (PurePosixPath, PureWindowsPath):
            path = style("src", "apps/zap.rs")
            with self.subTest(path=path):
                self.assertTrue(check_domains.forbids_owned_writes(path, check_domains.source_domain(path)))
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            try:
                os.chdir(root)
                path = Path("src/apps/zap.rs")
                path.parent.mkdir(parents=True)
                path.write_text('let sql = "DELETE FROM zap_consents";')
                self.assertEqual(
                    check_domains.violations({"zap_consents": "zap"}),
                    {"src/apps/zap.rs delete zap_consents": 1},
                )
            finally:
                os.chdir(previous)

    def test_zap_cannot_include_backend_sources(self):
        with tempfile.TemporaryDirectory() as root:
            backend = Path(root)
            domain = backend / "domains/zap"
            path = domain / "src/lib.rs"
            path.parent.mkdir(parents=True)
            path.write_text('include_str!("../../../src/apps/zap.rs");')
            with self.assertRaisesRegex(SystemExit, "cannot include files outside"):
                list(check_domains.writes(path, include_root=domain))

    def test_apps_adapters_cannot_write_owned_tables_on_either_path_style(self):
        for style in (PurePosixPath, PureWindowsPath):
            for name in ("apps/management.rs", "bin/zoo_dispatcher.rs"):
                path = style("src", name)
                self.assertTrue(check_domains.forbids_owned_writes(path, check_domains.source_domain(path)))

    def test_apps_cannot_include_backend_sources_with_either_separator(self):
        with tempfile.TemporaryDirectory() as root:
            backend = Path(root)
            path = backend / "domains/apps/src/platform.rs"
            path.parent.mkdir(parents=True)
            for relative in ("../../../src/apps/mod.rs", r"..\..\..\src\apps\mod.rs"):
                with self.subTest(relative=relative):
                    path.write_text(f'include_str!(r"{relative}");')
                    with self.assertRaisesRegex(SystemExit, "cannot include backend sources"):
                        list(check_domains.writes(path, forbidden_root=backend / "src"))
            path.write_text('// UPDATE events only after approval.\nlet sql = "UPDATE apps SET status=\'installed\'";')
            self.assertEqual(list(check_domains.writes(path)), [("update", "apps")])

    def test_documented_include_example_is_ignored(self):
        with tempfile.TemporaryDirectory() as root:
            backend = Path(root)
            path = backend / "domains/apps/src/platform.rs"
            path.parent.mkdir(parents=True)
            path.write_text(
                '  /// include_str!("../../../src/apps/mod.rs");\n'
                'let url = r#"https://example.test/*literal*/"#; '
                '// include_str!("../../../src/apps/mod.rs");\n'
                '/* example /* nested */ include_str!("../../../src/apps/mod.rs"); */'
            )
            self.assertEqual(list(check_domains.writes(path, forbidden_root=backend / "src")), [])
            path.write_text('include_str! /* real reference */ ("../../../src/apps/mod.rs");')
            with self.assertRaisesRegex(SystemExit, "cannot include backend sources"):
                list(check_domains.writes(path, forbidden_root=backend / "src"))

    def test_row_locks_are_not_writes(self):
        sql = """
            SELECT id FROM attachments FOR UPDATE NOWAIT;
            SELECT id FROM workspace_emojis FOR NO KEY UPDATE SKIP LOCKED;
            SELECT id FROM home_images FOR UPDATE OF home_images;
            UPDATE public.attachments SET width=1;
        """
        self.assertEqual(list(check_domains.sql_writes(sql)), [("update", "attachments")])

    def test_notify_worker_cannot_update_messages(self):
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            try:
                os.chdir(root)
                Path("src/bin").mkdir(parents=True)
                Path("src/bin/zoo_notify_worker.rs").write_text(
                    'let sql = "UPDATE messages SET content=$1; DELETE FROM notify_jobs";'
                )
                self.assertEqual(check_domains.violations({"messages": "core", "notify_jobs": "notify"}), {
                    "src/bin/zoo_notify_worker.rs update messages": 1,
                })
            finally:
                os.chdir(previous)

    def test_calls_adapters_cannot_write_calls_tables(self):
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            try:
                os.chdir(root)
                path = Path("src/routes/call_invites.rs")
                path.parent.mkdir(parents=True)
                path.write_text('let sql = "SELECT id FROM call_invites; UPDATE call_invites SET status=$1";')
                self.assertEqual(check_domains.violations({"call_invites": "calls"}), {
                    "src/routes/call_invites.rs update call_invites": 1,
                })
            finally:
                os.chdir(previous)

    def test_domain_dependencies_use_package_identity_even_without_a_path(self):
        for dep in [
            {"name": "backend", "rename": "api", "source": "git+https://example.invalid/zoo2"},
            {"name": "citadel-core", "rename": "shared", "kind": "build", "target": "cfg(windows)"},
            {"name": "helper", "path": "/local/helper", "kind": "dev"},
        ]:
            with self.subTest(dep=dep), self.assertRaisesRegex(SystemExit, "independent leaves"):
                check_domains.check_dependencies("apps", [dep])
        check_domains.check_dependencies("apps", [{"name": "serde", "rename": "backend"}])

    def test_apps_and_slack_can_depend_on_the_existing_component_contract(self):
        dep = {
            "name": "zoo-components",
            "path": str(Path.cwd().parent / "crates/zoo-components"),
        }
        check_domains.check_dependencies("apps", [dep])
        check_domains.check_dependencies("slack", [dep])
        with self.assertRaisesRegex(SystemExit, "independent leaves"):
            check_domains.check_dependencies("core", [dep])
        with self.assertRaisesRegex(SystemExit, "independent leaves"):
            check_domains.check_dependencies("apps", [{**dep, "path": "/local/helper"}])

    def test_missing_schema_requires_explicit_deploy_build(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ):
            schema = Path(root, "db", "schema.sql")
            os.environ.pop("ZOO_DEPLOY_WITHOUT_SCHEMA", None)
            with self.assertRaisesRegex(SystemExit, "missing database schema"):
                check_domains.checked_tables(schema, build=True)
            os.environ["ZOO_DEPLOY_WITHOUT_SCHEMA"] = "1"
            self.assertIsNone(check_domains.checked_tables(schema, build=True))
            with self.assertRaisesRegex(SystemExit, "missing database schema"):
                check_domains.checked_tables(schema, build=False)

    def test_legacy_counts_must_match_in_both_directions(self):
        key = "src/slack/reformat.rs update messages"
        allowed = Counter({key: 2})
        check_domains.check_budget(Counter({key: 2}), allowed)
        for count in (0, 1, 3):
            with self.subTest(count=count), self.assertRaisesRegex(SystemExit, key):
                check_domains.check_budget(Counter({key: count}), allowed)

    def test_compatibility_view_shares_the_queue_write_budget(self):
        queue = "home_image_deletion_queue"
        view = "home_image_deletions"
        tables = check_domains.schema_tables(Path("../infra/db/schema.sql").read_text())
        self.assertIn(queue, tables)
        self.assertNotIn(view, tables)
        owners = {queue: "media"}
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            try:
                os.chdir(root)
                for path in [Path("src/media/storage.rs"), Path("src/slack/sync.rs")]:
                    path.parent.mkdir(parents=True)
                    sql = f"DELETE FROM {view} WHERE id=$1; DELETE FROM {queue} WHERE id=$1;"
                    path.with_suffix(".sql").write_text(sql)
                    path.write_text(f'let direct = "{sql}"; include_str!("{path.stem}.sql");')
                    self.assertEqual(list(check_domains.writes(path)), [("delete from", queue)] * 4)
                self.assertEqual(check_domains.violations(owners), {
                    f"src/slack/sync.rs delete {queue}": 4,
                })
            finally:
                os.chdir(previous)

    def test_federation_adapter_write_requires_the_leaf(self):
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            try:
                os.chdir(root)
                path = Path("src/activitypub/bridge.rs")
                path.parent.mkdir(parents=True)
                path.write_text('let sql = "UPDATE apub_deliveries SET attempts=42";')
                self.assertEqual(
                    check_domains.violations({"apub_deliveries": "federation"}),
                    {"src/activitypub/bridge.rs update apub_deliveries": 1},
                )
            finally:
                os.chdir(previous)

    def test_notification_views_are_owned_by_notify(self):
        tables = check_domains.schema_tables(Path("../infra/db/schema.sql").read_text())
        self.assertIn("notification_events", tables)
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            try:
                os.chdir(root)
                for view, sql, verb in [
                    ("channel_notifications", "INSERT INTO public.channel_notifications(id) VALUES ($1)", "insert"),
                    ("federated_notifications", "UPDATE federated_notifications SET is_read=true", "update"),
                    ("federated_notifications", "DELETE FROM federated_notifications WHERE post_id=$1", "delete"),
                ]:
                    with self.subTest(sql=sql):
                        self.assertNotIn(view, tables)
                        for directory in ("src/activitypub", "src/routes"):
                            path = Path(directory, "notifications.rs")
                            path.parent.mkdir(parents=True, exist_ok=True)
                            path.write_text(f'let statement = "{sql}";')
                        self.assertEqual(
                            check_domains.violations({"notification_events": "notify"}),
                            {f"src/activitypub/notifications.rs {verb} notification_events": 1},
                        )
            finally:
                os.chdir(previous)

    def test_renamed_table_and_shared_includes(self):
        schema = """CREATE UNLOGGED TABLE old_queue (id text);
ALTER TABLE old_queue RENAME TO home_image_deletion_queue;
CREATE VIEW old_queue AS SELECT * FROM home_image_deletion_queue;
"""
        self.assertEqual(check_domains.schema_tables(schema), {"home_image_deletion_queue"})
        owners = {"home_image_deletion_queue": "media", "messages": "core"}
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            try:
                os.chdir(root)
                Path("src/slack").mkdir(parents=True)
                Path("src/media").mkdir()
                Path("src/shared.sql").write_text("UPDATE home_image_deletion_queue SET id='x'")
                Path("src/media/mod.rs").write_text('include_str!("../shared.sql")')
                self.assertFalse(check_domains.violations(owners))
                Path("src/slack/sync.rs").write_text(
                    'include_str!(\n r#"../shared.sql"#\n); include_str!("claim.sql")'
                )
                Path("src/slack/claim.sql").write_text("UPDATE public.messages SET content='x'")
                self.assertEqual(check_domains.violations(owners), {
                    "src/slack/sync.rs update home_image_deletion_queue": 1,
                    "src/slack/sync.rs update messages": 1,
                })
            finally:
                os.chdir(previous)


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parent)
    unittest.main()
