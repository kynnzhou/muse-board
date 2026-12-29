"""Opt-in SQLite query benchmark with isolated synthetic records."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import statistics
import tempfile
from time import perf_counter

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--samples", type=int, default=30)
args = parser.parse_args()
if args.samples < 2:
    parser.error("--samples must be at least 2")
source = (Path(__file__).resolve().parents[1] / "src-tauri/src/asset_library.rs").read_text(encoding="utf-8")
function = source.split("fn studio_details(", 1)[1].split("// Decode", 1)[0]
bulk = function.split("db.prepare(", 1)[1].split('"', 2)[1]
projection = "json_object" + bulk.split("json_object", 1)[1].split("FROM json_each", 1)[0]
single = ("SELECT " + projection + "FROM work WHERE id=?1 "
          "AND json_extract(body,'$.accountId')=?2 AND json_extract(body,'$.messageId')=?3")

with tempfile.TemporaryDirectory(prefix="muse-asset-details-") as directory:
    with closing(sqlite3.connect(str(Path(directory) / "synthetic.sqlite3"))) as db:
        db.execute("CREATE TABLE work(id TEXT PRIMARY KEY,body TEXT NOT NULL)")
        db.executemany("INSERT INTO work VALUES (?,?)", (
            (str(i), json.dumps(dict(accountId="synthetic", messageId=str(i), project="sample",
                                    referenceIds=["reference"], caller="board", kind="image", prompt="sample")))
            for i in range(3000)))
        db.commit()
        for count in [300, 3000]:
            keys = json.dumps([[i, str(i), "synthetic", str(i)] for i in range(count)])
            expected = [db.execute(single, (str(i), "synthetic", str(i))).fetchone()[0] for i in range(count)]
            assert dict(db.execute(bulk, (keys,)).fetchall()) == dict(enumerate(expected))
            for name, read in [
                ("individual", lambda: [db.execute(single, (str(i), "synthetic", str(i))).fetchone() for i in range(count)]),
                ("batch", lambda: db.execute(bulk, (keys,)).fetchall()),
            ]:
                durations = []
                for _ in range(args.samples):
                    start = perf_counter()
                    records = read()
                    durations.append((perf_counter() - start) * 1000)
                    assert len(records) == count
                durations.sort()
                print(json.dumps(dict(sqlite=sqlite3.sqlite_version, count=count, mode=name, samples=args.samples,
                                      statements=count if name == "individual" else 1,
                                      medianMs=round(statistics.median(durations), 2),
                                      p95Ms=round(durations[max(0, (len(durations) * 95 + 99) // 100 - 1)], 2))), flush=True)
