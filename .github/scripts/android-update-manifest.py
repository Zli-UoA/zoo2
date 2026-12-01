"""Generate the public main-channel manifest after building a signed APK."""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path


UPDATE_BASE = "https://github.com/Zli-UoA/zoo2/releases/download/android-main/"


def apk_asset(apk: Path, url: str) -> dict:
    size = apk.stat().st_size
    if not 0 < size <= 200 * 1024 * 1024:
        raise ValueError("Invalid APK size")
    with apk.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"url": url, "size": size, "sha256": checksum}


def manifest(
    apk: Path, version_code: int, version_name: str, commit: str,
    variants: dict[str, Path] | None = None, previous: dict | None = None,
) -> dict:
    if not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise ValueError("Expected a full Git commit SHA")
    if not 0 < version_code <= 2**31 - 1:
        raise ValueError("Invalid Android version code")

    metadata = {"versionCode": version_code, "versionName": version_name, "commit": commit}
    legacy_url = UPDATE_BASE + f"zoo-android-main-{commit}.apk"
    result = {
        "channel": "main",
        "packageName": "works.zli.zoo",
        **metadata,
        **apk_asset(apk, legacy_url),
    }
    if not variants:
        return result
    if previous is not None and "release" in previous:
        # Keep the first version that understands the per-build release as the
        # upgrade path for clients that only read the original top-level fields.
        result = {key: previous[key] for key in result}

    tag = f"android-main-v{version_code:010d}"
    url = UPDATE_BASE.removesuffix("android-main/") + f"{tag}/zoo-{tag}"
    result["release"] = {
        **metadata,
        **apk_asset(apk, url + ".apk"),
        "variants": {abi: apk_asset(path, f"{url}-{abi}.apk") for abi, path in variants.items()},
    }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("version_code", type=int)
    parser.add_argument("version_name")
    parser.add_argument("commit")
    parser.add_argument("output", type=Path)
    parser.add_argument("--abi", action="append", nargs=2, metavar=("ABI", "APK"), default=[])
    parser.add_argument("--previous", type=Path)
    args = parser.parse_args()
    previous = json.loads(args.previous.read_text()) if args.previous and args.previous.is_file() else None
    variants = {abi: Path(path) for abi, path in args.abi}
    if not variants.keys() <= {"arm64-v8a", "armeabi-v7a", "x86_64"} or len(variants) != len(args.abi):
        parser.error("Expected unique supported ABIs")
    feed = manifest(args.apk, args.version_code, args.version_name, args.commit, variants, previous)
    args.output.write_text(json.dumps(feed, ensure_ascii=False, indent=2) + "\n")
