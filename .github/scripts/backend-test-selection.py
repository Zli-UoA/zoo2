"""Read the backend workspace without invoking rustup in selection jobs."""
import json
from pathlib import Path
import tomllib

ROOT = Path(__file__).resolve().parents[2] / "backend"


def manifest(directory):
    with (directory / "Cargo.toml").open("rb") as source:
        return tomllib.load(source)


def dependencies(package, directory, workspace):
    # Include all platforms and optional features, even when inactive on this runner.
    for table in (package, *package.get("target", {}).values()):
        for key in ("dependencies", "dev-dependencies", "build-dependencies"):
            if "-" in key and key.replace("-", "_") in table:
                raise ValueError("unsupported legacy dependency table")
            for alias, spec in table.get(key, {}).items():
                base = directory
                if isinstance(spec, dict) and spec.get("workspace"):
                    spec = workspace["dependencies"][alias]
                    base = ROOT
                if isinstance(spec, dict) and "path" in spec:
                    yield spec.get("package", alias), (base / spec["path"]).resolve()


def workspace_graph():
    root = manifest(ROOT)
    workspace = root["workspace"]
    if (workspace["members"] != ["domains/*"] or workspace.get("exclude")
            or "patch" in root or "replace" in root):
        raise ValueError("unrecognized workspace layout")
    members = {ROOT: root}
    for directory in (ROOT / "domains").iterdir():
        if directory.is_dir():
            members[directory] = manifest(directory)
    graph = {}
    for directory, package in members.items():
        name = package["package"]["name"]
        expected = "backend" if directory == ROOT else "citadel-" + directory.name
        if name != expected or directory.is_symlink():
            raise ValueError(f"unexpected package at {directory}")
        edges = set()
        for dependency, target in dependencies(package, directory, workspace):
            if target in members:
                if members[target]["package"]["name"] != dependency:
                    raise ValueError(f"incorrect dependency name for {target}")
                edges.add(dependency)
            elif (name in {"citadel-apps", "citadel-slack"} and dependency == "zoo-components"
                  and target == ROOT.parent / "crates/zoo-components"):
                continue
            elif directory != ROOT or target.is_relative_to(ROOT) or dependency.startswith("citadel-"):
                raise ValueError(f"unknown local dependency {target}")
        graph[name] = sorted(edges)
    return graph


if __name__ == "__main__":
    print(json.dumps(workspace_graph(), sort_keys=True))
