"""Collect NAS operations and add network timings from matching HTTP access logs."""
import json
import posixpath
import sqlite3
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

DB = Path('/var/lib/nas-audit/events.sqlite')
KINDS = {'login':'login','Upload':'upload','Download':'download'}
MAX_RECORD_BYTES = 5 * 1024 ** 3
TRIM_TO_BYTES = 4 * 1024 ** 3

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    cursor TEXT NOT NULL UNIQUE,
    at REAL NOT NULL,
    account TEXT NOT NULL,
    kind TEXT NOT NULL,
    path TEXT NOT NULL,
    bytes INTEGER,
    ip TEXT NOT NULL,
    seconds REAL,
    task_id TEXT,
    interactive INTEGER
);
CREATE INDEX IF NOT EXISTS event_actor ON events(account,id);
CREATE INDEX IF NOT EXISTS event_kind ON events(kind,id);
CREATE INDEX IF NOT EXISTS event_match ON events(kind,ip,path,at);
CREATE TABLE IF NOT EXISTS position (id INTEGER PRIMARY KEY CHECK(id=1), cursor TEXT NOT NULL);
"""


def store_bytes():
    return sum(p.stat().st_size for p in (DB, Path(str(DB) + '-wal'), Path(str(DB) + '-shm')) if p.exists())


def enforce_cap(db):
    """Evict the oldest events once the store outgrows its 5 GB budget."""
    if store_bytes() <= MAX_RECORD_BYTES:
        return
    count, average = db.execute(
        "SELECT COUNT(*), COALESCE(AVG(LENGTH(cursor)+LENGTH(path)+LENGTH(account)+180),256) FROM events"
    ).fetchone()
    if not count:
        return
    keep = max(1, int(TRIM_TO_BYTES / max(64, average)))
    if count > keep:
        db.execute("DELETE FROM events WHERE id <= (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?)", (keep,))
        db.execute("PRAGMA incremental_vacuum(2048)")


def ingest_operation(db, cursor, at, event):
    kind = KINDS.get(event.get('sender'))
    account = event.get('username')
    if not kind or not account or account == 'nas-recovery' or event.get('protocol') != 'HTTP':
        return False
    ip = event.get('ip' if kind == 'login' else 'remote_addr')
    path = '' if kind == 'login' else event.get('virtual_path','')
    size = None if kind == 'login' else event.get('size_bytes')
    if not isinstance(ip,str) or not isinstance(path,str) or (kind!='login' and not path.startswith('/')):
        return False
    if size is not None and (type(size) is not int or size < 0):
        return False
    db.execute("INSERT OR IGNORE INTO events(cursor,at,account,kind,path,bytes,ip) VALUES (?,?,?,?,?,?,?)",
               (cursor,at,account,kind,path,size,ip))
    return True


def match_timing(db, event):
    if not event.get('logger','').startswith('http.log.access.') or event.get('status') not in (200,201,206):
        return False
    request = event.get('request',{})
    route = urlsplit(request.get('uri',''))
    method = request.get('method')
    ip = request.get('remote_ip')
    end = float(event['ts'])
    duration = float(event['duration'])
    if not ip or not 0 <= duration <= 7*24*3600:
        return False
    query = parse_qs(route.query,keep_blank_values=True)
    if method == 'GET' and route.path == '/api/v2/user/token':
        action = query.get('nas_login',[''])[0]
        if action not in ('start','refresh'):
            return False
        matches = db.execute(
            "SELECT id FROM events WHERE kind='login' AND ip=? AND at BETWEEN ? AND ? LIMIT 2",
            (ip,end-.25,end+.18),
        ).fetchall()
        if len(matches)==1:
            db.execute("UPDATE events SET interactive=? WHERE id=? AND interactive IS NULL",
                       (int(action=='start'),matches[0][0]))
        return True
    path = query.get('path',[''])[0]
    if not path.startswith('/') or len(path) > 4096:
        return False
    path = posixpath.normpath('/'+path.lstrip('/'))
    if method == 'GET' and route.path == '/api/v2/user/files':
        kind = 'download'
        minimum = maximum = int(event['size'])
        start = end-duration-.18
    elif method == 'POST' and route.path in ('/api/v2/user/files','/api/v2/user/files/upload'):
        kind = 'upload'
        received = event.get('bytes_read')
        minimum, maximum = (received,received) if type(received) is int else (0,2**63-1)
        if route.path == '/api/v2/user/files':
            name = query.get('nas_upload_name',[''])[0]
            if not name or name in ('.','..') or '/' in name or '\\' in name:
                return False
            path = posixpath.join(path,name)
            declared = query.get('nas_upload_bytes',[''])[0]
            if declared.isascii() and declared.isdecimal() and len(declared)<19:
                minimum = maximum = int(declared)
            elif type(received) is int:
                minimum = max(0,received-16384)
        start = end-min(duration+.18,.8)
    else:
        return False
    if duration <= 0:
        return False
    matches = db.execute(
        "SELECT id FROM events WHERE kind=? AND ip=? AND path=? AND at BETWEEN ? AND ? "
        "AND bytes BETWEEN ? AND ? LIMIT 2",
        (kind,ip,path,start,end+.18,minimum,maximum),
    ).fetchall()
    if len(matches)==1:
        task=query.get('nas_task',[''])[0]
        db.execute("UPDATE events SET seconds=COALESCE(seconds,?),task_id=? WHERE id=?",(duration,task[:80] or None,matches[0][0]))
    return True


def follow(db, saved):
    args = ['/usr/bin/journalctl','-u','lan-sftpgo.service','-u','caddy.service','--no-pager',
            '--follow','--lines=all','--output=json','--output-fields=MESSAGE,_SYSTEMD_UNIT']
    if saved:
        args.extend(['--after-cursor',saved])
    else:
        args.extend(['--since','30 days ago'])
    with subprocess.Popen(args,stdout=subprocess.PIPE,text=True,encoding='utf-8') as journal:
        stored_count = 0
        for line in journal.stdout:
            try:
                record = json.loads(line)
                event = json.loads(record['MESSAGE'])
                if not isinstance(event,dict):
                    continue
                cursor = record['__CURSOR']
                with db:
                    if record.get('_SYSTEMD_UNIT')=='lan-sftpgo.service':
                        at = int(record['__REALTIME_TIMESTAMP'])/1e6
                        stored = ingest_operation(db,cursor,at,event)
                    elif record.get('_SYSTEMD_UNIT')=='caddy.service':
                        stored = match_timing(db,event)
                    else:
                        stored = False
                    if stored:
                        db.execute("INSERT INTO position VALUES(1,?) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor",
                                   (cursor,))
                if stored and (stored_count := stored_count + 1) % 500 == 0:
                    with db:
                        enforce_cap(db)
            except (ValueError,KeyError,TypeError,OverflowError):
                continue
        return journal.wait()


def main():
    with sqlite3.connect(DB) as db:
        DB.chmod(0o640)
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA synchronous=NORMAL')
        db.execute('PRAGMA auto_vacuum=INCREMENTAL')
        if db.execute('PRAGMA auto_vacuum').fetchone()[0] != 2:
            db.execute('VACUUM')
        db.executescript(SCHEMA)
        if 'task_id' not in [r[1] for r in db.execute('PRAGMA table_info(events)')]:
            db.execute('ALTER TABLE events ADD COLUMN task_id TEXT')
        with db:
            enforce_cap(db)
        current = db.execute('SELECT cursor FROM position WHERE id=1').fetchone()
        result = follow(db,current[0] if current else None)
        if result and current:
            follow(db,None)
        raise RuntimeError('NAS journal stream exited')


if __name__ == '__main__':
    main()

