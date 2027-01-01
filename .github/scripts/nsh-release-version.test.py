import importlib.util
import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location(
    "nsh_release_version",
    Path(__file__).with_name("nsh-release-version.py"),
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def completed(returncode=0, stdout="", stderr=""):
    return module.subprocess.CompletedProcess([], returncode, stdout, stderr)


class VersionTest(unittest.TestCase):
    def test_semver_order(self):
        self.assertEqual(module.compare_versions("0.2.0", "0.1.0"), 1)
        self.assertEqual(module.compare_versions("0.1.0", "0.1.0"), 0)
        self.assertEqual(module.compare_versions("0.1.0-rc.2", "0.1.0"), -1)
        self.assertEqual(module.compare_versions("0.1.0-rc.10", "0.1.0-rc.2"), 1)
        self.assertEqual(module.compare_versions("0.1.0-alpha", "0.1.0-alpha.1"), -1)

    def test_monotonic_versions_and_builds(self):
        module.ensure_monotonic("0.1.0", 1, "0.2.0", 2, False)
        module.ensure_monotonic("0.1.0", 1, "0.2.0", 2, True)
        module.ensure_monotonic("0.1.0", 1, "0.1.0", 1, True)
        for version, build, reuse in [
            ("0.0.9", 2, False),
            ("0.1.0", 2, False),
            ("0.1.0", 2, True),
            ("0.2.0", 1, False),
            ("0.2.0", 1, True),
            ("0.1.0", 1, False),
        ]:
            with self.subTest(version=version, build=build, reuse=reuse):
                with self.assertRaises(ValueError):
                    module.ensure_monotonic("0.1.0", 1, version, build, reuse)

    def test_rejects_malformed_published_manifest(self):
        for manifest in [None, {}, {"version": "bad", "package": {"build": 1}},
                         {"version": "0.1.0", "package": {"build": 0}},
                         {"version": "0.1.0", "package": {"build": True}},
                         {"version": "0.1.0"}]:
            with self.subTest(manifest=manifest):
                with self.assertRaises(ValueError):
                    module.published_version_build(manifest)


class ChannelTest(unittest.TestCase):
    def test_missing_release_is_confirmed_by_404(self):
        for result in [
            completed(1, '{"message":"Not Found","status":"404"}', "gh: Not Found (HTTP 404)"),
            completed(1, "", "gh: Not Found (HTTP 404)"),
        ]:
            with self.subTest(result=result):
                with mock.patch.object(module.subprocess, "run", return_value=result):
                    self.assertIsNone(module.channel_manifest("owner/repo"))

    def test_network_or_api_failure_aborts_instead_of_treating_as_first_release(self):
        for result in [
            completed(1, "", "error connecting to api.github.com"),
            completed(1, '{"message":"Server Error","status":"500"}', "gh: HTTP 500"),
            completed(0, "not json", ""),
            completed(0, "{}", ""),
        ]:
            with self.subTest(result=result):
                with mock.patch.object(module.subprocess, "run", return_value=result):
                    with self.assertRaises(RuntimeError):
                        module.channel_manifest("owner/repo")

    def test_release_without_manifest_has_no_published_version(self):
        release = {"assets": [{"name": "notes.md"}]}
        with mock.patch.object(
            module.subprocess,
            "run",
            return_value=completed(0, json.dumps(release), ""),
        ):
            self.assertIsNone(module.channel_manifest("owner/repo"))

    def test_manifest_download_failure_aborts(self):
        release = {"assets": [{"name": "latest.json"}]}
        results = [completed(0, json.dumps(release), ""), completed(1, "", "network down")]
        with mock.patch.object(module.subprocess, "run", side_effect=results):
            with self.assertRaises(RuntimeError):
                module.channel_manifest("owner/repo")

    def test_reads_published_manifest_asset(self):
        release = {"assets": [{"name": "latest.json"}]}
        manifest = {"version": "0.1.0", "package": {"build": 1}}

        def run(args, **kwargs):
            if "download" in args:
                directory = Path(args[args.index("--dir") + 1])
                (directory / "latest.json").write_text(json.dumps(manifest))
                return completed()
            return completed(0, json.dumps(release), "")

        with mock.patch.object(module.subprocess, "run", side_effect=run):
            self.assertEqual(module.channel_manifest("owner/repo"), manifest)

    def test_main_returns_failure_on_fetch_error(self):
        with mock.patch.object(
            module.subprocess,
            "run",
            return_value=completed(1, "", "network down"),
        ):
            with mock.patch("sys.stderr", new_callable=io.StringIO):
                self.assertEqual(
                    module.main(["--version", "0.2.0", "--build", "2", "--repo", "owner/repo"]),
                    1,
                )

    def test_non_object_manifest_aborts(self):
        release = {"assets": [{"name": "latest.json"}]}
        for manifest in ["null", "[]", '"text"', "1", "true"]:
            def run(args, **kwargs):
                if "download" in args:
                    directory = Path(args[args.index("--dir") + 1])
                    (directory / "latest.json").write_text(manifest)
                    return completed()
                return completed(0, json.dumps(release), "")

            with self.subTest(manifest=manifest):
                with mock.patch.object(module.subprocess, "run", side_effect=run):
                    with self.assertRaises(RuntimeError):
                        module.channel_manifest("owner/repo")

    def test_main_rejects_null_published_manifest(self):
        release = {"assets": [{"name": "latest.json"}]}

        def run(args, **kwargs):
            if "download" in args:
                directory = Path(args[args.index("--dir") + 1])
                (directory / "latest.json").write_text("null")
                return completed()
            return completed(0, json.dumps(release), "")

        stderr = io.StringIO()
        with mock.patch.object(module.subprocess, "run", side_effect=run):
            with mock.patch("sys.stderr", stderr):
                self.assertEqual(
                    module.main(["--version", "0.2.0", "--build", "2", "--repo", "owner/repo"]),
                    1,
                )
        self.assertIn("latest.json", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
