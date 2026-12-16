"""Regression cases for the ownership checks run by cargo test --lib."""
from pathlib import Path
import os
import tempfile
import unittest

import check_domains


class OwnershipTests(unittest.TestCase):
    def test_repository(self):
        check_domains.check()

    def test_renamed_table_and_shared_includes(self):
        schema = """CREATE TABLE old_queue (id text);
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
                Path("src/storage").mkdir()
                Path("src/shared.sql").write_text("UPDATE home_image_deletion_queue SET id='x'")
                Path("src/storage/mod.rs").write_text('include_str!("../shared.sql")')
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
    unittest.main()
