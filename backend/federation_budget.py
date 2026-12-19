"""Measure App/ZAP SQL in a new, network-isolated PostgreSQL container.

Run from the repository root with a new output directory argument.
Never connects to DATABASE_URL. Uses only docker exec and a locally built image.
"""
import csv
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
APPS = ROOT / 'backend/domains/apps/src'
ZAP = ROOT / 'backend/domains/zap/src/lib.rs'
FIXTURE = ROOT / 'backend/sql/federation-budget-fixture.sql'


def queries(release, consent, approval):
    # Extract the actual statements. Fail if the Rust templates change shape.
    mod, delivery = [(APPS / f'{name}.rs').read_text() for name in ('platform', 'delivery')]
    zap = ZAP.read_text()

    def find(src, pattern):
        match, = re.findall(pattern, src)
        return match

    def statement(src, part):
        return find(src, r'"((?:SELECT |INSERT INTO |WITH authorized )[^"]*' + re.escape(part) + r'[^"]*)"')

    cred = find(mod, r'const LIVE_CREDENTIAL: &str = "([^"]+)"')
    pending = find(mod, r'const AWAITING_APPROVAL: &str = "([^"]+)"')
    yield 'pending', statement(mod, '{AWAITING_APPROVAL} AND t.token_hash').format(AWAITING_APPROVAL=pending), ['10004']
    tables = find(zap, r'const LIVE_TABLES: &str = "([^"]+)"')
    live = find(zap, r'const LIVE: &str = "([^"]+)"')
    auth = find(zap, r'"(\{LIVE_TABLES\} JOIN zap_consents [^"]+)"').format(LIVE_TABLES=tables, LIVE=live)
    columns = statement(zap, '{projection}')
    destination = find(delivery, r'r#"(i.manifest[^"]*WITH connected[^"]*)"#')
    leased = find(delivery, r'r#"(WITH leased AS MATERIALIZED[^"]*)"#')
    scoped_filter = find(mod, r'const SCOPED_CREDENTIAL_FILTER: &str = "([^"]+)"')
    scoped_lookup = statement(mod, '{SCOPED_CREDENTIAL_FILTER}').format(
        LIVE_CREDENTIAL=cred, SCOPED_CREDENTIAL_FILTER=scoped_filter,
    )
    scope = find(mod, r'"(\{lookup\} SELECT [^"]*FROM authorized WHERE installation_id=\$2)"')
    yield 'token', statement(mod, '{LIVE_CREDENTIAL} AND t.token_hash').format(LIVE_CREDENTIAL=cred), ['1']
    yield 'scope', scope.format(lookup=scoped_lookup), ['3', '3', 'users:read']
    for name, src, part, params in [
        ('session', mod, 'EXISTS(SELECT 1 {LIVE_CREDENTIAL}', ['1', '1']),
        ('upgrade', delivery, '{LIVE_CREDENTIAL} AND t.id=$1 AND t.user_id', ['1']),
        ('presence', delivery, '{LIVE_CREDENTIAL} AND t.id=$1 AND i.revision', ['1', '1']),
    ]:
        yield name, statement(src, part).format(LIVE_CREDENTIAL=cred), params
    yield 'delivery', leased.format(destination=destination), ['1', 'lease', '1', '1']
    yield 'concentrated', leased.format(destination=destination), ['3', 'lease', '3', '1']
    yield 'consent', statement(zap, '{LIVE_TABLES} {LIVE} FOR SHARE').format(LIVE_TABLES=tables, LIVE=live), ['1', '1']
    for field in ('Bundle', 'Manifest'):
        projection = find(zap, f'VersionField::{field} => "([^"]+)"')
        yield field.lower(), columns.format(auth, projection=projection), ['1', '1', '1']
    yield 'recheck', statement(zap, 'c.xmin::text=$5').format(auth), ['1', '1', '1', release, consent, approval]
    yield 'rate', statement(mod, 'app_rate_limits(installation_id,window_start,requests)'), ['1']


def docker(db, *args, data=''):
    return subprocess.run(['docker', 'exec', '-i', db, *args], input=data,
                          text=True, stdout=subprocess.PIPE, check=True).stdout.strip()


def sql(db, query, *args):
    return docker(db, 'psql', '-XAtq', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', *args, data=query)


def seed(db, lo, hi):
    sql(db, FIXTURE.read_text(), '-v', f'lo={lo}', '-v', f'hi={hi}')


def walk(node):
    yield node
    for child in node.get('Plans', []):
        yield from walk(child)


def bench(db, query, args, clients):
    # pgbench treats :read inside a string as a variable. Encode ':' in
    # PostgreSQL escape literals, preserving the value and its type.
    q = re.sub(r"'(ui|users):(read|write)'", r"E'\1\\072\2'", query)
    q = re.sub(r'\$(\d+)', r':p\1', q)
    docker(db, 'sh', '-ec', 'cat >/tmp/measure.sql', data=q + ';\n')
    params = [f'-Dp{i}={arg}' for i, arg in enumerate(args, 1)]
    docker(db, 'pgbench', '-U', 'postgres', '-n', '-M', 'prepared', *params,
           '-f', '/tmp/measure.sql', '-c', str(clients), '-t', '30',
           '-l', '--log-prefix=/tmp/measure', 'postgres')
    logs = docker(db, 'sh', '-ec', 'cat /tmp/measure.*[0-9]; rm /tmp/measure.*[0-9]')
    latencies = sorted(int(line.split()[2]) / 1000 for line in logs.splitlines())
    if len(latencies) != clients * 30:
        raise RuntimeError("Incomplete pgbench sample")
    return [latencies[math.ceil(p * len(latencies)) - 1] for p in (.5, .95, 1)]


def nested_delivery(db, prepare, execute, path, delegated=False):
    # Capture only these synthetic SQL-function plans, never cluster logs.
    query = """
        LOAD 'auto_explain';
        SET client_min_messages=log;
        SET auto_explain.log_min_duration=0;
        SET auto_explain.log_analyze=on;
        SET auto_explain.log_nested_statements=on;
        SET auto_explain.log_buffers=on;
        SET auto_explain.log_format=json;
    """ + prepare + execute
    result = subprocess.run(['docker', 'exec', '-i', db, 'psql', '-XAtq', '-U', 'postgres',
                             '-v', 'ON_ERROR_STOP=1'], input=query, text=True,
                            capture_output=True, check=True)
    plans = [json.JSONDecoder().raw_decode(text)[0] for text in
             re.split(r'LOG:  duration: [^\n]*\n', result.stderr)[1:]]
    if not any('SELECT identity.user_id' in plan['Query Text'] for plan in plans):
        raise RuntimeError('Missing nested app_event_access plan')
    path.write_text(json.dumps(plans, indent=2))
    root = [p['Plan'] for p in plans if 'SELECT identity.user_id' in p['Query Text']][-1]
    nodes = list(walk(root))
    scans = [n for n in nodes if 'Relation Name' in n and n['Actual Loops']]
    removed = sum(n.get('Rows Removed by Filter', 0) * n['Actual Loops'] for n in scans)
    scanned = rows(scans) + removed
    sort = rows(n['Plans'][0] for n in nodes if 'Sort' in n['Node Type'])
    buffers = root['Shared Hit Blocks'] + root['Shared Read Blocks']
    if delegated:
        return result.stdout.strip(), root, scans, scanned, removed, sort, buffers
    print(path.name, scanned, removed, sort, buffers)
    if scanned > 8 or removed or sort or buffers > 48 or any(
            n['Relation Name'] == 'app_credentials' or n['Node Type'] == 'Seq Scan' for n in scans):
        raise RuntimeError(f'{path}: expected bounded Bot lookup')
    if path.name.startswith('1000000-'):
        previous = json.loads(path.with_name(path.name.replace('1000000-', '300000-')).read_text())
        first, = (p['Plan'] for p in previous if 'SELECT identity.user_id' in p['Query Text'])
        if buffers > first['Shared Hit Blocks'] + first['Shared Read Blocks'] + 8:
            raise RuntimeError(f'{path}: excessive buffer growth')


def old_scope(db, size, out):
    # Reference predicate from 6d3bb79f. Keep the same live credential checks.
    mod = (APPS / 'platform.rs').read_text()
    live, = re.findall(r'const LIVE_CREDENTIAL: &str = "([^"]+)"', mod)
    text = sql(db, f"""
        SET plan_cache_mode=force_generic_plan;
        PREPARE q AS SELECT '{{}}'::text {live} AND t.id=$1 AND t.installation_id=$2
         AND t.scopes::jsonb ?& string_to_array($3,',')
         AND i.scopes::jsonb ?& string_to_array($3,',');
        EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE q('3','3','users:read');
    """)
    (out / f'{size}-reference.json').write_text(text)


def rows(nodes):
    return sum(n['Actual Rows'] * n['Actual Loops'] for n in nodes)


def check_plan(plan, name, case, path):
    root = plan['Plan']
    nodes = list(walk(root))
    scans = [n for n in nodes if 'Relation Name' in n and n['Actual Loops']]
    removed = sum(n.get('Rows Removed by Filter', 0) * n['Actual Loops'] for n in scans)
    scanned = rows(scans) + removed
    indexes = sorted({n['Index Name'] for n in scans if 'Index Name' in n})
    if name == 'scope' and 'app_credentials_pkey' not in indexes:
        raise RuntimeError(f'{path}: credential key lookup missing')
    limit = 5 if name in ('delivery', 'concentrated', 'recheck', 'bundle', 'manifest') else 4
    if scanned > limit or any(n['Node Type'] == 'Seq Scan' for n in scans):
        raise RuntimeError(f'{path}: {scanned} rows, indexes: {indexes}')
    if name not in ('session', 'rate') and root['Actual Rows'] != int(case in ('hit', 'legacy')):
        raise RuntimeError(f'{path}: unexpected result')
    return [plan['Planning Time'], plan['Execution Time'], scanned, removed,
            rows(nodes) - rows(scans),
            rows(n['Plans'][0] for n in nodes if 'Sort' in n['Node Type']),
            root['Shared Hit Blocks'] + root['Shared Read Blocks'], ' '.join(indexes)]


def delegated_access(db, size, out):
    # Installation 3 contains the Bot credential and delegates 4..10003.
    # The subject is the last inserted delegate, or a non-delegate.
    cases = [('last', '3', "'10003'", '10003'), ('denied', '3', "'10004'", ''),
             ('unjoined', '1', 'NULL', ''), ('guest', '2', 'NULL', '10003')]
    for mode in ('generic', 'custom'):
        prepare = (f'SET plan_cache_mode=force_{mode}_plan; '
                   'PREPARE q AS SELECT app_event_access($1,$2,$3,$4);')
        for name, channel, subject, expected in cases:
            scope = 'channels:read' if name == 'guest' else 'messages:read'
            call = f"EXECUTE q('3','{scope}','{channel}',{subject});"
            for run in (1, 2):
                key = f'{mode}-{name}-{run}'
                path = out / f'{size}-{key}.json'
                value, root, scans, scanned, removed, sort, buffers = nested_delivery(
                    db, prepare, call * run, path, delegated=True)
                if value != "\n".join([expected] * run).strip():
                    raise RuntimeError(f'{path}: unexpected identity')
                print(path.name, scanned, removed, sort, buffers, root['Actual Total Time'])
                if scanned > 10001 + 8 or sort or buffers > 256 or any(
                        n['Node Type'] == 'Seq Scan' for n in scans):
                    raise RuntimeError(f'{path}: excessive delegate scan')
                if name == 'unjoined' and any(n['Relation Name'] == 'app_credentials' for n in scans):
                    raise RuntimeError(f'{path}: unnecessary delegate scan')
                if size == 1000000:
                    earlier = json.loads((out / f'300000-{key}.json').read_text())
                    first = [p['Plan'] for p in earlier if 'SELECT identity.user_id' in p['Query Text']][-1]
                    if buffers > first['Shared Hit Blocks'] + first['Shared Read Blocks'] + 16:
                        raise RuntimeError(f'{path}: excessive delegate buffer growth')


def measure(db, size, out):
    access = sql(db, """SELECT app_event_access('3','messages:read','3',NULL),
                           app_event_access('3','messages:read','3','4'),
                           app_event_access('3','messages:read','3','10004')""")
    if access != '3|4|':
        raise RuntimeError('Expected Bot priority, delegated access and denial')
    delegated_access(db, size, out)
    old_scope(db, size, out)
    keys = sql(db, """SELECT r.release_id,c.xmin,extract(epoch from i.authorized_at)::text FROM zap_releases r JOIN zap_consents c
                       USING(app_id) JOIN app_installations i USING(app_id) WHERE r.app_id='1'""").split('|')
    with (out / f'{size}.csv').open('w') as summary:
        writer = csv.writer(summary)
        writer.writerow(['query','mode','case','pass','plan_ms','exec_ms','scan','removed',
                         'intermediate','sort_input','buffers','indexes'])
        for name, query, args in queries(*keys):
            print(size, name, flush=True)
            cases = {'hit': args}
            if name != 'rate':
                cases['missing'] = ['absent', *args[1:]]
            if name == 'pending':
                cases['approved'] = ['1']
            if name == 'delivery':
                cases.update(stale=['1', 'lease', '1', '0'], deleted=['2', 'lease', '2', '1'])
            if name in ('session', 'presence', 'recheck'):
                cases['stale'] = [*args[:-1], '0']
            if name == 'recheck':
                cases['withdrawn'] = [*args[:4], '0', args[-1]]
            if name == 'manifest':
                cases['legacy'] = ['2'] * 3
            if name == 'scope':
                cases['denied'] = ['3', '3', 'missing']
                cases['mismatch'] = ['3', '1', 'users:read']
            for mode in ('generic', 'custom'):
                prepare = f'SET plan_cache_mode=force_{mode}_plan; PREPARE q AS {query};'
                for case, params in cases.items():
                    execute = 'EXECUTE q(' + ','.join(map(repr, params)) + ');'
                    explain = 'EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + execute
                    raw = sql(db, prepare + explain * 2)
                    if name in ('delivery', 'concentrated') and case == 'hit':
                        nested_delivery(db, prepare, execute, out / f'{size}-{mode}-{name}-nested.json')
                    path = out / f'{size}-{name}-{mode}-{case}.json'
                    plans = json.loads('[' + raw.replace(']\n[', '],\n[') + ']')
                    path.write_text(json.dumps(plans, indent=2))
                    for run, (plan,) in enumerate(plans, 1):
                        writer.writerow([name, mode, case, run, *check_plan(plan, name, case, path)])
                    if name == 'session':
                        value = json.loads(sql(db, prepare + execute))
                        if value['ok'] != (case == 'hit'):
                            raise RuntimeError(f'{path}: unexpected session authorization')
            for clients in (1, 8):
                times = bench(db, query, args, clients)
                print('RTT', size, name, clients, *times, flush=True)
                with (out / 'latency.csv').open('a') as log:
                    csv.writer(log).writerow([size, name, clients, *times])


def main(out):
    out.mkdir()
    (out / 'latency.csv').write_text('size,query,clients,p50_ms,p95_ms,max_ms\n')
    db = 'app-budget-' + uuid.uuid4().hex
    subprocess.run(['docker','run','-d','--network','none','--pull','never','--name',db,
                    '-e','POSTGRES_HOST_AUTH_METHOD=trust','zoo2-postgres-bigm:16'], check=True)
    try:
        for _ in range(60):
            if subprocess.call(['docker','exec',db,'pg_isready','-h','127.0.0.1','-U','postgres'],
                               stdout=subprocess.DEVNULL) == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError('PostgreSQL did not start')
        print(docker(db, 'sh', '-ec', 'nproc; head -1 /proc/meminfo'))
        print(sql(db, "SELECT version(),current_setting('jit'),current_setting('shared_buffers'),current_setting('work_mem')"))
        sql(db, (ROOT/'infra/db/schema.sql').read_text())
        for lo, hi in [(1,300000),(300001,1000000)]:
            seed(db, lo, hi)
            measure(db, hi, out)
    finally:
        subprocess.run(['docker','rm','-fv',db], check=True)


if __name__ == '__main__':
    main(Path(sys.argv[1]))
