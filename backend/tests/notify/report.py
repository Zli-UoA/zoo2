"""Render the measurements from plans.py and enqueue_api as Markdown."""
import json
import math
import os
from pathlib import Path

out = Path(os.environ["NOTIFY_BUDGET_OUTPUT"])


def stats(values):
    x = sorted(values)
    return "/".join(f"{x[math.ceil(len(x)*p)-1]:.3f}" for p in (.50, .95, 1))


print("""# Push キューと配送前認可の実測

[測定条件と再現方法](notify-worker.md#追加計測の上限)を参照。時間は初回を含む p50/p95/最大（ms）。
準備はサーバー起動 1 回の時間。プールは投稿時の接続取得、投入は outbox 書き込み開始から投稿のコミット完了まで。
通常時の HTTP はレスポンス本文の読み取りまで。右 2 列は各条件で別途 30 回、単独で強制競合させた値。

|履歴|計画|同時|準備|プール|投入|HTTP|ロック待ち下限|競合時 HTTP|
|---:|---|---:|---:|---|---|---|---|---|""")
for row in json.loads((out/"api.json").read_text()):
    pool, enqueue = zip(*row["pool_enqueue"])
    lock, http = zip(*row["lock_api"])
    times = "|".join(map(stats, (pool, enqueue, row["api"], lock, http)))
    print(f"|{row['total']}|{row['mode']}|{row['workers']}|{row['prepare']:.2f}|{times}|")

print("""
## SQL 別の集計

各規模で custom と generic、単独と 8 同時を合算した。1 ケース 540 回。
接続時間は psql 起動とセッション設定を含む。準備は PREPARE の往復。
SQL 往復は EXPLAIN 結果の受信を含む。ブロックは shared hit + read の最大。
走査は初回の各計画で全表の走査行数（除外を加算し loops を乗算）を合計した最大。
全 30 回の各ノードについても個別に上限を検査した。失効関数の内部走査は外側の計画に現れないため、ブロック数で比較した。

|履歴|SQL|走査|ブロック|準備|計画|実行|SQL 往復|
|---:|---|---:|---:|---|---|---|---|""")
for size in (300000, 1000000):
    batch = []
    for path in sorted(out.glob(f"{size}-*.json")):
        batch.extend(json.loads(path.read_text()))
    for key in batch[0]:
        rows = [session[key] for session in batch]
        scans = max(sum(row["scans"].values()) for row in rows)
        plan, execute, elapsed, blocks = zip(*(s for row in rows for s in row["samples"]))
        times = "|".join(map(stats, ([row["prepare"] for row in rows],plan,execute,elapsed)))
        print(f"|{size}|{key}|{scans}|{max(blocks)}|{times}|")
    print(f"\n{size} 件の接続時間は {stats(s['event']['connect'] for s in batch)} ms。")
    if size == 300000:
        print("\n|履歴|SQL|走査|ブロック|準備|計画|実行|SQL 往復|\n|---:|---|---:|---:|---|---|---|---|")
