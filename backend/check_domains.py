"""Run from backend/. Freeze existing cross-domain DML while repositories move."""
from collections import Counter
import json
from pathlib import Path
import re
import subprocess
import sys

DOMAINS = {"core", "calls", "media", "notify", "apps", "zap", "federation", "slack"}
# Updatable compatibility views share their base table's owner and DML budget.
# Keep them out of the physical table inventory.
WRITE_THROUGH_VIEWS = {"home_image_deletions": "home_image_deletion_queue"}
WRITE = re.compile(
    r'\b(insert\s+into|delete\s+from|update|merge\s+into|truncate(?:\s+table)?)'
    r'\s+(?:only\s+)?(?:"?public"?\s*\.\s*)?"?(\w+)', re.I
)


INCLUDE_SQL = re.compile(
    r'\binclude_str\s*!\s*[(\[{]\s*(?:r#*)?"([^"]+\.sql)"', re.I
)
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
        yield op, WRITE_THROUGH_VIEWS.get(relation, relation)


def writes(path):
    # Resolve relative to the Rust source, including shared SQL for each caller.
    source = path.read_text()
    yield from sql_writes(source)
    for relative in INCLUDE_SQL.findall(source):
        sql = path.parent / relative
        yield from sql_writes(sql.read_text())


def source_domain(path):
    name = str(path.relative_to("src"))
    for domain, pattern in {
        "zap": r"apps/zap\b",
        "apps": r"apps/|bin/zoo_dispatcher",
        "slack": r"slack/|bin/zoo_slack",
        "calls": r"(routes/)?(call|sip|phone)",
        "media": r"storage/|routes/(attachment|home_image|emoji)|emoji",
        "notify": r"(routes/)?(push|notification|apns)",
        "federation": r"activitypub/|bin/zoo_federation",
    }.items():
        if re.match(pattern, name):
            return domain
    return "core"


def violations(owners):
    counts = Counter()
    for path in Path("src").rglob("*.rs"):
        domain = source_domain(path)
        for op, table in writes(path):
            if table in owners and owners[table] != domain:
                counts[f"{path} {op.split()[0]} {table}"] += 1
    return counts


def check_budget(actual, allowed):
    extra = actual - allowed
    stale = allowed - actual
    if extra or stale:
        sys.exit(f"new cross-domain writes: {dict(extra)}; unused legacy allowances: {dict(stale)}")


def check():
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version=1"]
    ))
    packages = {p["name"]: p for p in metadata["packages"]}
    schema = Path("../infra/db/schema.sql").read_text()
    tables = schema_tables(schema)
    for view, target in WRITE_THROUGH_VIEWS.items():
        if view in tables or target not in tables:
            sys.exit(f"invalid compatibility view mapping: {view} -> {target}")
    owners = {}
    for domain in sorted(DOMAINS):
        package = packages["citadel-" + domain]
        if any(d.get("path") or d["name"].startswith("citadel-")
               for d in package["dependencies"]):
            sys.exit(f"{domain}: domain crates must be independent leaves")
        contract = package["metadata"]["citadel"]
        owned = set(contract["tables"]) | (tables & set(contract.get("optional_tables", [])))
        for table in owned:
            if table in owners:
                sys.exit(f"{table}: multiple owners")
            owners[table] = domain
        for path in Path("domains", domain).rglob("*.rs"):
            for _, table in writes(path):
                if table not in {"set", "skip", "of"}:
                    if table not in owned:
                        sys.exit(f"{path}: cannot write {table}")
    if tables != owners.keys():
        sys.exit(f"table ownership mismatch: {tables ^ owners.keys()}")
    actual = violations(owners)
    allowed = Counter(json.loads(Path("legacy-writes.json").read_text()))
    check_budget(actual, allowed)
    print(f"{len(owners)} tables, {len(DOMAINS)} domains")


if __name__ == "__main__":
    check()
