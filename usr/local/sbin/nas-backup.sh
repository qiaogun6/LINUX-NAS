#!/bin/bash
# NAS 备份：/nas -> /mnt/backup；具体物理设备由系统挂载配置决定。
set -uo pipefail
SRC="/nas/"
DST="/mnt/backup/current/"
VERBASE="/mnt/backup/versions"
PROGDIR="/var/lib/nas-backup-dashboard"
META="$PROGDIR/recycle.json"
PROG="$PROGDIR/progress.json"
P2LOG="$PROGDIR/rsync-stdout.log"
RLOG="$PROGDIR/rsync.log"
TS="$(date +%Y%m%d-%H%M%S)"
log() { echo "$(date '+%F %T') $*"; }

mountpoint -q /nas        || { log "ERROR: /nas 未挂载，跳过"; exit 1; }
mountpoint -q /mnt/backup || { log "ERROR: /mnt/backup 未挂载，跳过"; exit 1; }

mkdir -p "$DST" "$VERBASE" "$PROGDIR"
exec 9>"$PROGDIR/control.lock"
flock -x 9
/usr/bin/python3 /usr/local/lib/lan-nas/recycle_metadata.py "$SRC" "$DST" "$VERBASE" "$META" || { log "ERROR: 回收站时间记录失败，备份未开始"; exit 1; }

# 从 rsync 日志剥离时间戳前缀：2026/11/20 16:40:44 [24889] send ...
strip_log() { sed 's/^[0-9/]* [0-9:]* \[[0-9]*\] //'; }

# 进度写入：state percent transferred current files_done files_left rate_text
write_progress() {
  python3 - "$PROG" "$@" <<'PY'
import json, os, sys, tempfile, time, re
out = sys.argv[1]
state, percent, transferred, current, fdone, fleft, rate = sys.argv[2:9]
now = int(time.time())
meta = {}
try: meta = json.loads(open(out).read())
except Exception: pass
started = int(meta.get('started', now))
total = int(meta.get('total_bytes', 0))
ftotal = int(meta.get('files_total', 0))
if state == 'done':
    percent = 100.0
percent = max(0.0, min(100.0, float(percent)))
data = {'state': state, 'started': started, 'updated': now, 'elapsed': now - started,
        'percent': round(percent, 1), 'total_bytes': total,
        'done_bytes': max(0, int(float(re.sub(r'[^0-9.]', '', transferred) or 0) * ({'K':1000,'M':1000000,'G':1000000000}.get(re.sub(r'[0-9., ]','',transferred).rstrip('B'),1)))), 'files_total': ftotal,
        'files_done': max(0, int(fdone)), 'files_left': max(0, int(fleft)),
        'current': current[:200], 'rate_text': rate[:40]}
fd, tmp = tempfile.mkstemp(prefix='.pg-', dir=os.path.dirname(out) or '.')
with os.fdopen(fd, 'w') as f:
    json.dump(data, f)
os.replace(tmp, out)
PY
}

seed_progress() {
  python3 - "$PROG" "$1" "$2" <<'PY'
import json, os, sys, tempfile, time, re
out, total, ftotal = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
now = int(time.time())
data = {'state': 'running', 'started': now, 'updated': now, 'elapsed': 0,
        'percent': 0, 'total_bytes': total, 'done_bytes': 0, 'files_total': ftotal,
        'files_done': 0, 'files_left': ftotal, 'current': '正在评估变更', 'rate_text': ''}
fd, tmp = tempfile.mkstemp(prefix='.pg-', dir=os.path.dirname(out) or '.')
with os.fdopen(fd, 'w') as f:
    json.dump(data, f)
os.replace(tmp, out)
PY
}

EX_ARGS=(--exclude=.nas-upload-spool --exclude=.fbq-cache --exclude=lost+found --exclude='.Trash-*' --exclude='$RECYCLE.BIN')
TOTAL_BYTES=$(du -sb "${EX_ARGS[@]}" "$SRC" 2>/dev/null | cut -f1)
TOTAL_FILES=$(find "$SRC" -xdev \( -name '.nas-upload-spool' -o -name '.fbq-cache' -o -name 'lost+found' -o -name '.Trash-*' -o -name '$RECYCLE.BIN' \) -prune -o -type f -print 2>/dev/null | wc -l)
seed_progress "${TOTAL_BYTES:-0}" "${TOTAL_FILES:-0}"
log "开始备份 $SRC -> $DST（约 ${TOTAL_FILES:-?} 个文件，$TOTAL_BYTES 字节）"

: > "$P2LOG"; : > "$RLOG"
MON_STOP=0
monitor() {
  while [ "$MON_STOP" -eq 0 ]; do
    local p2 pct xfer rate fdone fleft cur
    p2=$(tr '\r' '\n' < "$P2LOG" 2>/dev/null | grep -E '[0-9]+%' | tail -n1)
    pct=0; xfer=0; rate=''; fleft=0
    if [ -n "$p2" ]; then
      xfer=$(echo "$p2" | awk '{print $1}' | tr -d ',')
      pct=$(echo "$p2" | awk '{print $2}' | tr -d '%')
      rate=$(echo "$p2" | awk '{print $3}')
      fleft=$(echo "$p2" | sed -n 's/.*to-chk=\([0-9]*\).*/\1/p')
    fi
    fdone=$(strip_log < "$RLOG" 2>/dev/null | grep -c '^send \|^recv ')
    cur=$(strip_log < "$RLOG" 2>/dev/null | grep '^send \|^recv ' | tail -n1 | cut -c6-200)
    if [ -z "$cur" ]; then
      if [ "${xfer:-0}" != "0" ]; then cur='正在传输数据'; else cur='正在扫描文件列表'; fi
    fi
    write_progress running "${pct:-0}" "${xfer:-0}" "$cur" "${fdone:-0}" "${fleft:-0}" "${rate:-}"
    sleep 1
  done
}
monitor & MON_PID=$!

LC_ALL=C /usr/bin/python3 -B /usr/local/lib/lan-nas/backup_progress.py -aHAX --numeric-ids --delete \
      --backup --backup-dir="$VERBASE" \
      --info=progress2 --stats --log-file="$RLOG" --log-file-format='%o %f %l' \
      --exclude='.nas-upload-spool/' --exclude='.fbq-cache/' \
      --exclude='lost+found/' \
      --exclude='.Trash-*/' \
      --exclude='$RECYCLE.BIN/' \
      "$SRC" "$DST" >"$P2LOG" 2>>"$PROGDIR/rsync-stderr.log"
rc=$?

MON_STOP=1
kill "$MON_PID" 2>/dev/null || true
wait "$MON_PID" 2>/dev/null || true

p2=$(tr '\r' '\n' < "$P2LOG" 2>/dev/null | grep -E '[0-9]+%' | tail -n1)
XFER=$(echo "$p2" | awk '{print $1}' | tr -d ',')
if [ -z "${XFER:-}" ] || [ "${XFER:-0}" = "0" ]; then
  XFER=$(grep -i 'Total transferred file size' "$P2LOG" | tr -d ',' | grep -oE '[0-9]+' | tail -n1)
fi
if [ -z "${XFER:-}" ] || [ "${XFER:-0}" = "0" ]; then
  XFER=$(strip_log < "$RLOG" | awk '/^send |^recv /{s+=$NF} END{print s+0}')
fi
XFER=${XFER:-0}
FDONE=$(strip_log < "$RLOG" 2>/dev/null | grep -c '^send \|^recv ')

NOW=$(date +%s)
/usr/bin/python3 /usr/local/lib/lan-nas/recycle_cleanup.py "$VERBASE" "$META" "$NOW" || { log "ERROR: 旧副本已同步，但回收站清理失败"; rc=1; }
find "$VERBASE" -mindepth 1 -type d -empty -delete 2>/dev/null || true

if [ $rc -eq 0 ]; then
  log "备份完成 rc=0 本次传输 $XFER 字节，$FDONE 个文件，$(du -sh "$DST" 2>/dev/null | cut -f1)"
  write_progress done 100 "$XFER" "备份完成" "${TOTAL_FILES:-0}" 0 ""
else
  log "备份失败 rc=$rc"
  write_progress failed 0 "$XFER" "备份失败 rc=$rc" "$FDONE" 0 ""
fi
exit $rc
