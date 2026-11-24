import os, sqlite3, tempfile
from pathlib import Path
if not os.path.ismount('/mnt/backup'): raise SystemExit('Backup disk unavailable')
folder=Path('/mnt/backup/.nas-system')
folder.mkdir(exist_ok=True,mode=0o700)
os.umask(0o077)
fd, name=tempfile.mkstemp(dir=folder,prefix='.sqlite-')
os.close(fd)
try:
    with sqlite3.connect('file:/var/lib/lan-sftpgo/nas.db?mode=ro',uri=True) as src, sqlite3.connect(name) as dest:
        src.backup(dest)
        if dest.execute('pragma quick_check').fetchone()!=('ok',): raise RuntimeError('Database backup check failed')
    os.replace(name,folder/'accounts.sqlite')
finally:
    Path(name).unlink(missing_ok=True)

