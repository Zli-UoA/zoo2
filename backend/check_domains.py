"""Check Cargo dependencies, table ownership and static writes."""
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import sys

DOMAINS = {"core", "calls", "media", "notify", "apps", "zap", "federation", "slack"}
# Updatable compatibility views share their base table's owner and DML budget.
# Keep them out of the physical table inventory.
WRITE_THROUGH_VIEWS = {
    "home_image_deletions": "home_image_deletion_queue",
    "channel_notifications": "notification_events",
    "federated_notifications": "notification_events",
}
WRITE = re.compile(
    r'\bfor\s+(?:no\s+key\s+)?update\b|\b(insert\s+into|delete\s+from|update|merge\s+into|truncate(?:\s+table)?)'
    r'\s+(?:only\s+)?(?:"?public"?\s*\.\s*)?"?(\w+)', re.I
)


INCLUDE_STR = re.compile(
    r'\binclude_str\s*!\s*[(\[{]\s*(?:r#*)?"([^"]+)"', re.I
)
RUST_COMMENT_OR_LITERAL = re.compile(
    r'(?P<comment>//[^\n]*|/\*)'
    r'|\b(?:b|c)?r(?P<hashes>\#*)"(?s:.*?)"(?P=hashes)'
    r'|"(?:\\[\s\S]|[^"\\])*"'
    r"|'(?:\\.|[^'\\\n])'"
)
RUST_BLOCK_DELIMITER = re.compile(r'/\*|\*/')

TABLE_DDL = re.compile(
    r'^(CREATE|DROP|ALTER)\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF (?:NOT )?EXISTS\s+)?(?:public\.)?(\w+)'
    r'(?:\s+RENAME\s+TO\s+(\w+))?', re.I | re.M
)


def schema_tables(schema):
    tables = set()
    for action, name, renamed in TABLE_DDL.findall(schema.lower()):
        if action == "create":
            tables.add(name)
        elif action == "drop":
            tables.discard(name)
        elif renamed:
            tables.remove(name)
            tables.add(renamed)
    return tables


def sql_writes(text):
    for op, relation in WRITE.findall(text.lower()):
        if op:
            yield op, WRITE_THROUGH_VIEWS.get(relation, relation)


def without_rust_comments(source):
    # Preserve strings containing SQL, URLs, and include_str! arguments.
    chunks = []
    start = search_from = 0
    while (match := RUST_COMMENT_OR_LITERAL.search(source, search_from)) is not None:
        search_from = match.end()
        comment = match["comment"]
        if comment is None:
            continue
        if comment == "/*":
            depth = 1
            for delimiter in RUST_BLOCK_DELIMITER.finditer(source, search_from):
                depth += 1 if delimiter[0] == "/*" else -1
                if depth == 0:
                    search_from = delimiter.end()
                    break
            else:
                search_from = len(source)
        chunks.extend((source[start:match.start()], " "))
        start = search_from
    chunks.append(source[start:])
    return "".join(chunks)


def writes(path, *, build=False, include_root=None, forbidden_root=None):
    # Resolve relative to the Rust source, including shared SQL for each caller.
    source = without_rust_comments(path.read_text())
    yield from sql_writes(source)
    for relative in INCLUDE_STR.findall(source):
        sql = path.parent / relative.replace("\\", "/")
        if forbidden_root is not None and sql.resolve().is_relative_to(forbidden_root.resolve()):
            sys.exit(f"{path}: cannot include backend sources")
        if include_root is not None and not sql.resolve().is_relative_to(include_root.resolve()):
            sys.exit(f"{path}: cannot include files outside {include_root}")
        if sql.suffix.lower() != ".sql":
            continue
        if build and Path(os.path.relpath(sql)).parts[0] not in {"src", "domains"}:
            print(f"cargo::rerun-if-changed={sql}")
        yield from sql_writes(sql.read_text())


def source_domain(path):
    name = path.relative_to("src").as_posix()
    for domain, pattern in {
        "zap": r"apps/zap\b",
        "apps": r"apps/|bin/zoo_dispatcher",
        "slack": r"slack/|bin/zoo_slack|integrations/slack\b",
        "calls": r"(routes/)?(call|sip|phone|pbx)",
        "media": r"media/|routes/(attachment|home_image|emoji)",
        "notify": r"(routes/)?(push|notification|apns)|bin/zoo_notify",
        "federation": r"activitypub/|bin/zoo_federation|integrations/activitypub\b",
    }.items():
        if re.match(pattern, name):
            return domain
    return "core"


def forbids_owned_writes(path, domain):
    if domain in {"apps", "calls", "slack", "zap"}:
        return True
    if domain == "federation":
        name = path.relative_to("src").as_posix()
        return name != "activitypub/tests.rs"
    return False


def violations(owners, *, build=False):
    counts = Counter()
    for path in Path("src").rglob("*.rs"):
        domain = source_domain(path)
        for op, table in writes(path, build=build):
            # Migrated adapters delegate writes to the owning crate.
            if table in owners and (owners[table] != domain or forbids_owned_writes(path, domain)):
                counts[f"{path.as_posix()} {op.split()[0]} {table}"] += 1
    return counts


def check_budget(actual, allowed):
    extra = actual - allowed
    stale = allowed - actual
    if extra or stale:
        sys.exit(f"new cross-domain writes: {dict(extra)}; unused legacy allowances: {dict(stale)}")


def check_dependencies(domain, dependencies):
    # Cargo metadata reports the original package name in name, the alias in rename.
    for dep in dependencies:
        name = dep["name"]
        # Apps and Slack exchange component documents with the backend.
        if (domain in {"apps", "slack"} and name == "zoo-components" and dep.get("path")
                and Path(dep["path"]).resolve() == (Path.cwd().parent / "crates/zoo-components").resolve()):
            continue
        if dep.get("path") or name == "backend" or name.startswith("citadel-"):
            sys.exit(f"{domain}: domain crates must be independent leaves (found {name})")


def checked_tables(schema, *, build):
    # Only the deploy image omits the schema. Cargo tracks the opt-in in build.rs.
    if build and os.environ.get("ZOO_DEPLOY_WITHOUT_SCHEMA") == "1":
        return None
    if build:
        print(f"cargo::rerun-if-changed={schema}")
    if not schema.is_file():
        sys.exit(f"missing database schema: {schema}")
    tables = schema_tables(schema.read_text())
    for view, target in WRITE_THROUGH_VIEWS.items():
        if view in tables or target not in tables:
            sys.exit(f"invalid compatibility view mapping: {view} -> {target}")
    return tables


def check(*, build=False):
    metadata = json.loads(subprocess.check_output(
        [os.environ.get("CARGO", "cargo"), "metadata", "--locked", "--no-deps", "--format-version=1"]
    ))
    packages = {p["name"]: p for p in metadata["packages"]}
    if set(packages) != {"backend"} | {"citadel-" + d for d in DOMAINS}:
        sys.exit(f"unexpected workspace packages: {sorted(packages)}")
    tables = checked_tables(Path("../infra/db/schema.sql"), build=build)
    owners = {}
    for domain in sorted(DOMAINS):
        package = packages["citadel-" + domain]
        check_dependencies(domain, package["dependencies"])
        contract = package["metadata"]["citadel"]
        optional = set(contract.get("optional_tables", []))
        owned = set(contract["tables"]) | (optional if tables is None else tables & optional)
        for table in owned:
            if table in owners:
                sys.exit(f"{table}: multiple owners")
            owners[table] = domain
        domain_root = Path("domains", domain)
        for path in domain_root.rglob("*.rs"):
            for _, table in writes(path, build=build, include_root=domain_root if domain in {"slack", "zap"} else None,
                                   forbidden_root=Path("src")):
                if table not in {"set", "skip", "of"}:
                    if table not in owned:
                        sys.exit(f"{path}: cannot write {table}")
    if tables is not None and tables != owners.keys():
        sys.exit(f"table ownership mismatch: {tables ^ owners.keys()}")
    actual = violations(owners, build=build)
    allowed = Counter(json.loads(Path("legacy-writes.json").read_text()))
    if allowed:
        sys.exit("legacy-writes.json must remain empty")
    check_budget(actual, allowed)
    print(f"{len(owners)} tables, {len(DOMAINS)} domains")


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parent)
    check(build=sys.argv[1:] == ["--build"])
