import sqlite3
from pathlib import Path

DB = Path('/var/lib/nas-audit/events.sqlite')
LIMIT = 5 * 1024**3
TARGET = 4 * 1024**3

def total_bytes():
    return sum(path.stat().st_size for path in (DB, DB.with_name(DB.name+'-wal'), DB.with_name(DB.name+'-shm')) if path.exists())

if DB.exists() and total_bytes() > LIMIT:
    with sqlite3.connect(DB, timeout=30) as db:
        db.execute('PRAGMA busy_timeout=30000')
        while total_bytes() > TARGET:
            row = db.execute('SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET 10000').fetchone()
            if not row:
                break
            db.execute('DELETE FROM events WHERE id <= ?', (row[0],))
            db.commit()
            if total_bytes() <= LIMIT:
                break
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        db.execute('VACUUM')
print('audit bytes', total_bytes())
