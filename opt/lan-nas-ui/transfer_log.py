"""Persistent per-user transfer records on the system SSD, capped at 5 GB.

Records are written by space_api.py when a browser transfer finishes and are
kept on disk until the store grows past MAX_RECORD_BYTES, at which point the
oldest records are evicted first (FIFO).
"""
import json
import os
import sqlite3
import time
from contextlib import closing

DB_DIR = "/var/lib/nas-transfers"
DB = DB_DIR + "/transfers.sqlite"
MAX_RECORD_BYTES = 5 * 1024 ** 3
TRIM_TO_BYTES = 4 * 1024 ** 3
ROW_OVERHEAD = 512
KINDS = ("upload", "download")
STATES = ("已完成", "部分失败", "已中断", "已取消")
MAX_FILES = 200000
MAX_ERRORS = 100

SCHEMA = """
CREATE TABLE IF NOT EXISTS transfers (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL UNIQUE,
    at REAL NOT NULL,
    account TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    state TEXT NOT NULL,
    items INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL,
    total INTEGER NOT NULL,
    seconds REAL NOT NULL,
    speed INTEGER NOT NULL,
    skipped INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    destination TEXT NOT NULL,
    ip TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    errors TEXT NOT NULL DEFAULT '[]',
    files TEXT NOT NULL DEFAULT '[]',
    size_bytes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS transfer_account ON transfers(account, id);
"""


class RecordError(ValueError):
    pass


def connect():
    os.makedirs(DB_DIR, exist_ok=True)
    db = sqlite3.connect(DB, timeout=5)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    db.execute("PRAGMA auto_vacuum=INCREMENTAL")
    if db.execute("PRAGMA auto_vacuum").fetchone()[0] != 2:
        db.execute("VACUUM")
    db.executescript(SCHEMA)
    return db


def _text(value, field, limit, allow_empty=False):
    if not isinstance(value, str):
        raise RecordError(field)
    if "\x00" in value or len(value) > limit or (not allow_empty and not value):
        raise RecordError(field)
    return value


def _integer(value, field, minimum=0, maximum=2 ** 63 - 1):
    if type(value) is not int or not minimum <= value <= maximum:
        raise RecordError(field)
    return value


def parse_payload(payload):
    if not isinstance(payload, dict):
        raise RecordError("body")
    kind = payload.get("kind")
    if kind not in KINDS:
        raise RecordError("kind")
    state = payload.get("state")
    if state not in STATES:
        raise RecordError("state")
    at = payload.get("at")
    if not isinstance(at, (int, float)) or not 1.6e9 <= at <= 2.2e9:
        raise RecordError("at")
    seconds = payload.get("seconds")
    if not isinstance(seconds, (int, float)) or not 0 <= seconds <= 30 * 24 * 3600:
        raise RecordError("seconds")
    files = payload.get("files", [])
    if not isinstance(files, list) or len(files) > MAX_FILES:
        raise RecordError("files")
    clean_files = []
    for entry in files:
        if not isinstance(entry, dict):
            raise RecordError("files")
        clean_files.append({
            "path": _text(entry.get("path"), "files.path", 1024, allow_empty=True),
            "bytes": _integer(entry.get("bytes", 0), "files.bytes"),
            "state": _text(entry.get("state", ""), "files.state", 16, allow_empty=True),
        })
    errors = payload.get("errors", [])
    if not isinstance(errors, list) or len(errors) > MAX_ERRORS:
        raise RecordError("errors")
    clean_errors = [_text(item, "errors.item", 512, allow_empty=True) for item in errors]
    return {
        "task_id": _text(payload.get("task_id", ""), "task_id", 64),
        "at": float(at),
        "kind": kind,
        "name": _text(payload.get("name"), "name", 512),
        "state": state,
        "items": _integer(payload.get("items", 0), "items", 0, 10 ** 9),
        "count": _integer(payload.get("count", 0), "count", 0, 10 ** 9),
        "bytes": _integer(payload.get("bytes", 0), "bytes"),
        "total": _integer(payload.get("total", 0), "total"),
        "seconds": float(seconds),
        "speed": _integer(payload.get("speed", 0), "speed", 0, 10 ** 12),
        "skipped": _integer(payload.get("skipped", 0), "skipped", 0, 10 ** 9),
        "source": _text(payload.get("source", ""), "source", 1024, allow_empty=True),
        "destination": _text(payload.get("destination", ""), "destination", 1024, allow_empty=True),
        "reason": _text(payload.get("reason", ""), "reason", 1024, allow_empty=True),
        "errors": clean_errors,
        "files": clean_files,
    }


def enforce_cap(db):
    total = db.execute("SELECT COALESCE(SUM(size_bytes), 0) FROM transfers").fetchone()[0]
    if total <= MAX_RECORD_BYTES:
        return
    newest = db.execute("SELECT MAX(id) FROM transfers").fetchone()[0]
    # Evict oldest first, but never the record just written.
    oldest = db.execute("SELECT id, size_bytes FROM transfers WHERE id < ? ORDER BY id", (newest,)).fetchall()
    removed = 0
    for record_id, size in oldest:
        if total <= TRIM_TO_BYTES:
            break
        db.execute("DELETE FROM transfers WHERE id=?", (record_id,))
        total -= size
        removed += 1
    if removed:
        db.execute("PRAGMA incremental_vacuum(2048)")


def add_record(account, ip, payload):
    record = parse_payload(payload)
    encoded_files = json.dumps(record.pop("files"), ensure_ascii=False, separators=(",", ":"))
    encoded_errors = json.dumps(record.pop("errors"), ensure_ascii=False, separators=(",", ":"))
    size_bytes = len(encoded_files) + len(encoded_errors) + ROW_OVERHEAD
    with closing(connect()) as db:
        with db:
            db.execute(
                "INSERT OR REPLACE INTO transfers"
                "(task_id, at, account, kind, name, state, items, count, bytes, total, seconds,"
                " speed, skipped, source, destination, ip, reason, errors, files, size_bytes)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (record["task_id"], record["at"], account, record["kind"], record["name"],
                 record["state"], record["items"], record["count"], record["bytes"], record["total"],
                 record["seconds"], record["speed"], record["skipped"], record["source"],
                 record["destination"], ip, record["reason"], encoded_errors, encoded_files,
                 size_bytes),
            )
            enforce_cap(db)


def list_records(account, before=None, limit=50, detail=False):
    limit = max(1, min(int(limit), 200))
    conditions = ["account=?"]
    params = [account]
    if before:
        conditions.append("id<?")
        params.append(int(before))
    columns = ("id, task_id, at, account, kind, name, state, items, count, bytes, total,"
               " seconds, speed, skipped, source, destination, ip, reason, errors")
    if detail:
        columns += ", files"
    with closing(connect()) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute(
            "SELECT " + columns + " FROM transfers WHERE " + " AND ".join(conditions)
            + " ORDER BY id DESC LIMIT ?", (*params, limit + 1),
        ).fetchall()
    records = []
    for row in rows[:limit]:
        item = dict(row)
        item["errors"] = json.loads(item["errors"])
        if detail:
            item["files"] = json.loads(item["files"])
        records.append(item)
    return {"records": records, "next": rows[limit]["id"] if len(rows) > limit else None}
