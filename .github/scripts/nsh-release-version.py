"""Check that a Zoo NSH release never rolls back the published update manifest."""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

CHANNEL_TAG = "nsh-updater"
SEMVER = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$")


def parse_version(value: str) -> tuple[tuple[int, int, int], tuple[str, ...]]:
    core, _, prerelease = value.partition("-")
    numbers = tuple(int(part) for part in core.split("."))
    if len(numbers) != 3:
        raise ValueError(f"version が semver ではありません: {value}")
    pre = tuple(prerelease.split(".")) if prerelease else ()
    return numbers, pre


def compare_versions(left: str, right: str) -> int:
    left_numbers, left_pre = parse_version(left)
    right_numbers, right_pre = parse_version(right)
    if left_numbers != right_numbers:
        return -1 if left_numbers < right_numbers else 1
    if not left_pre and not right_pre:
        return 0
    if not left_pre:
        return 1
    if not right_pre:
        return -1
    for a, b in zip(left_pre, right_pre):
        if a == b:
            continue
        if a.isdigit() and b.isdigit():
            return -1 if int(a) < int(b) else 1
        if a.isdigit() != b.isdigit():
            return -1 if a.isdigit() else 1
        return -1 if a < b else 1
    if len(left_pre) == len(right_pre):
        return 0
    return -1 if len(left_pre) < len(right_pre) else 1


def published_version_build(manifest: object) -> tuple[str, int]:
    if not isinstance(manifest, dict):
        raise ValueError("公開済みの latest.json の形式が想定と違います。")
    version = manifest.get("version")
    package = manifest.get("package")
    build = package.get("build") if isinstance(package, dict) else None
    if (
        not isinstance(version, str)
        or not SEMVER.fullmatch(version)
        or not isinstance(build, int)
        or isinstance(build, bool)
        or build < 1
    ):
        raise ValueError("公開済みの latest.json の version/build が想定と違います。")
    return version, build


def ensure_monotonic(
    published_version: str,
    published_build: int,
    target_version: str,
    target_build: int,
    reuse_assets: bool,
) -> None:
    comparison = compare_versions(target_version, published_version)
    if comparison < 0:
        raise ValueError(
            f"version {target_version} は公開済みの {published_version} より古いため公開しません。"
        )
    if target_build < published_build:
        raise ValueError(
            f"build {target_build} は公開済みの {published_build} より小さいため公開しません。"
        )
    if reuse_assets and comparison == 0 and target_build == published_build:
        return
    if comparison == 0:
        raise ValueError(
            f"version {target_version} は公開済みの manifest と同じです。version と build を上げてください。"
        )
    if target_build == published_build:
        raise ValueError(
            f"build {target_build} は公開済みの manifest と同じです。build を上げてください。"
        )


def channel_manifest(repo: str) -> dict | None:
    result = subprocess.run(
        ["gh", "api", f"repos/{repo}/releases/tags/{CHANNEL_TAG}"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        error = None
        try:
            error = json.loads(result.stdout)
        except json.JSONDecodeError:
            pass
        if (isinstance(error, dict) and str(error.get("status")) == "404") or (
            error is None and "HTTP 404" in result.stderr
        ):
            return None
        detail = result.stderr.strip() or result.stdout.strip()
        raise RuntimeError(
            f"更新チャネル {CHANNEL_TAG} のリリース情報を取得できませんでした。{detail}"
        )
    try:
        release = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(
            f"更新チャネル {CHANNEL_TAG} のリリース情報を読み取れません: {error}"
        ) from error
    assets = release.get("assets") if isinstance(release, dict) else None
    if not isinstance(assets, list):
        raise RuntimeError(
            f"更新チャネル {CHANNEL_TAG} のリリース情報の形式が想定と違います。"
        )
    if not any(
        isinstance(asset, dict) and asset.get("name") == "latest.json"
        for asset in assets
    ):
        return None
    with tempfile.TemporaryDirectory() as directory:
        download = subprocess.run(
            [
                "gh",
                "release",
                "download",
                CHANNEL_TAG,
                "--repo",
                repo,
                "--pattern",
                "latest.json",
                "--dir",
                directory,
                "--clobber",
            ],
            capture_output=True,
            text=True,
        )
        if download.returncode != 0:
            detail = download.stderr.strip() or download.stdout.strip()
            raise RuntimeError(
                f"公開済みの {CHANNEL_TAG}/latest.json を取得できませんでした。{detail}"
            )
        try:
            manifest = json.loads((Path(directory) / "latest.json").read_text())
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError(f"公開済みの latest.json を読み取れません: {error}") from error
        if not isinstance(manifest, dict):
            raise RuntimeError(
                f"公開済みの {CHANNEL_TAG}/latest.json の形式が想定と違います。"
            )
        return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True)
    parser.add_argument("--build", required=True, type=int)
    parser.add_argument("--reuse-assets", action="store_true")
    parser.add_argument(
        "--repo",
        default=os.environ.get("GH_REPO") or os.environ.get("GITHUB_REPOSITORY"),
    )
    args = parser.parse_args(argv)
    if not args.repo:
        print("::error::GH_REPO または GITHUB_REPOSITORY が必要です。", file=sys.stderr)
        return 1
    if not SEMVER.fullmatch(args.version) or args.build < 1:
        print(
            f"::error::version/build が想定と違います: {args.version} ({args.build})",
            file=sys.stderr,
        )
        return 1
    try:
        manifest = channel_manifest(args.repo)
        if manifest is None:
            print("公開済みの latest.json はありません。初回の公開として続行します。")
            return 0
        published_version, published_build = published_version_build(manifest)
        ensure_monotonic(
            published_version,
            published_build,
            args.version,
            args.build,
            args.reuse_assets,
        )
    except (RuntimeError, ValueError) as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    print(
        f"公開済み manifest: version {published_version} / build {published_build} -> "
        f"公開予定: version {args.version} / build {args.build}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
