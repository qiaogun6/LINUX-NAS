#!/bin/bash
# FileBrowser Quantum 账号库/配置备份（不备份文件本体）
set -uo pipefail

DB=/opt/fbq/filebrowser.db
CFG=/opt/fbq/config.yaml
DEST=/var/backups/fbq
TS=$(date +%Y%m%d-%H%M)

mkdir -p "$DEST"
TMP=$(mktemp /tmp/fbq-backup.XXXXXX.db)

# 用 SQLite Online Backup API 做一致性快照（不停机）
python3 - "$DB" "$TMP" <<'PY'
import sqlite3, sys
src = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)
src.close()
dst.close()
PY

if [ $? -ne 0 ]; then
    echo "backup failed: sqlite snapshot error" >&2
    rm -f "$TMP"
    exit 1
fi

gzip -f "$TMP"
mv "$TMP.gz" "$DEST/fbq-$TS.db.gz"
cp "$CFG" "$DEST/config-$TS.yaml"
chmod 600 "$DEST"/*.gz "$DEST"/*.yaml

# 保留 14 天
find "$DEST" -type f -mtime +14 -delete

echo "ok: $DEST/fbq-$TS.db.gz"
