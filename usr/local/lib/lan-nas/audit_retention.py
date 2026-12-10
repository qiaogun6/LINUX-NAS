"""按有效数据库页估算保留量，一次回收空间，避免按未缩小的文件反复删记录。"""
import sqlite3
from contextlib import closing
from pathlib import Path
DB=Path('/var/lib/nas-audit/events.sqlite')
LIMIT=5*1024**3
TARGET=4*1024**3

def retain(path=DB,limit=LIMIT,target=TARGET):
    path=Path(path)
    if not path.exists():return 0
    size=sum(p.stat().st_size for p in (path,Path(str(path)+'-wal'),Path(str(path)+'-shm')) if p.exists())
    if size<=limit:return 0
    with closing(sqlite3.connect(path,timeout=30)) as db:
        db.execute('PRAGMA busy_timeout=30000')
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        pages=db.execute('PRAGMA page_count').fetchone()[0]
        free=db.execute('PRAGMA freelist_count').fetchone()[0]
        page_size=db.execute('PRAGMA page_size').fetchone()[0]
        used=max(1,(pages-free)*page_size);removed=0
        if used>limit:
            count=db.execute('SELECT COUNT(*) FROM events').fetchone()[0]
            keep=max(1,int(count*target/used*.95))
            row=db.execute('SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?',(keep,)).fetchone()
            if row:
                removed=db.execute('DELETE FROM events WHERE id<=?',(row[0],)).rowcount
                db.commit()
        # 空闲页导致文件偏大时，只整理空间，不继续删除有效记录。
        db.execute('VACUUM')
        return removed

if __name__=='__main__':
    print('audit removed',retain())
    print('audit bytes',DB.stat().st_size if DB.exists() else 0)
