"""Fixed operations for nas-backup.service. Invoked by systemd over a local socket."""
import datetime as dt
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

JOB = 'nas-backup.service'
TIMER = 'nas-backup.timer'
RULE = Path('/etc/systemd/system/nas-backup.timer.d/lan-hours.conf')
STATE = Path('/var/lib/nas-backup-dashboard')
HISTORY = STATE / 'history.json'
def system(*args):
    return subprocess.check_output(['systemctl', *args], text=True, timeout=12,
                                   env={**os.environ, 'LC_ALL':'C','TZ':'Asia/Shanghai'}).strip()
def properties(unit,*names):
    return dict(line.split('=',1) for line in system('show',unit,*['--property='+s for s in names]).splitlines())
def atomic(path,content,mode=0o644):
    fd,name=tempfile.mkstemp(prefix='.nas-',dir=path.parent)
    try:
        with os.fdopen(fd,'w') as f:
            os.fchmod(f.fileno(),mode);f.write(content);f.flush();os.fsync(f.fileno())
        os.replace(name,path)
    finally: Path(name).unlink(missing_ok=True)
def history():
    return json.loads(HISTORY.read_text()) if HISTORY.exists() else []
def read_progress():
    try:return json.loads((STATE/'progress.json').read_text())
    except (OSError,ValueError):return None
def live_progress(invocation):
    try:
        data=json.loads((STATE/'transfer-progress.json').read_text())
    except (FileNotFoundError,ValueError):
        return None
    return data if invocation and data.get('invocation')==invocation else None
def record():
    p=properties(JOB,'ExecMainStartTimestamp','ExecMainExitTimestamp','Result')
    if not p['ExecMainStartTimestamp']: return
    entry={'started':p['ExecMainStartTimestamp'],'finished':dt.datetime.now().astimezone().isoformat(timespec='seconds'),
           'result':os.environ.get('SERVICE_RESULT',p['Result'])}
    if '--seed' in sys.argv: entry['finished']=p['ExecMainExitTimestamp']
    progress=live_progress(os.environ.get('INVOCATION_ID'))
    if progress:entry['progress']=progress
    past=history()
    atomic(HISTORY,json.dumps([entry]+[x for x in past if x['started']!=entry['started']][:9]),0o600)
def mounted():
    return os.path.ismount('/nas') and os.path.ismount('/mnt/backup') and os.stat('/nas').st_dev!=os.stat('/mnt/backup').st_dev
def backup_usage():
    if not mounted():
        return None
    disk = Path('/mnt/backup')
    stat = os.statvfs(disk)
    paths = [str(disk/name) for name in ('current','versions') if (disk/name).is_dir()]
    output = subprocess.check_output(['du','-s','-x','-B1',*paths], text=True, timeout=10) if paths else ''
    # A single du invocation counts hard-linked blocks only once across copies.
    used = sum(int(row.split('\t',1)[0]) for row in output.splitlines())
    return {'used':used,'total':stat.f_blocks*stat.f_frsize,'free':stat.f_bavail*stat.f_frsize}
def snapshot():
    p=properties(TIMER,'ActiveState','NextElapseUSecRealtime','UnitFileState')
    job=properties(JOB,'ActiveState','Result','InvocationID')
    time=re.search(r'^OnCalendar=\*-\*-\* (\d\d:\d\d):00$',RULE.read_text(),re.M)
    disk=None
    if mounted():
        s=os.statvfs('/mnt/backup');disk={'total':s.f_blocks*s.f_frsize,'free':s.f_bavail*s.f_frsize}
    return {'enabled':p['UnitFileState']=='enabled','time':time[1] if time else '', 'timerActive':p['ActiveState']=='active',
            'next':p['NextElapseUSecRealtime'],'running':job['ActiveState'] in ('activating','active','deactivating'),
            'disk':disk,'history':history(),'progress':read_progress(),'transferProgress':live_progress(job.get('InvocationID'))}
def schedule(enabled,when):
    if type(enabled) is not bool or not isinstance(when,str) or not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d',when):
        raise ValueError('请选择有效的每日时间。')
    original=RULE.read_text();was_enabled=properties(TIMER,'UnitFileState')['UnitFileState']=='enabled'
    try:
        atomic(RULE,'[Timer]\nOnCalendar=\nOnCalendar=*-*-* '+when+':00\nRandomizedDelaySec=0\nAccuracySec=1s\nPersistent=true\n')
        system('daemon-reload')
        if enabled:
            system('enable',TIMER);system('restart',TIMER)
        else: system('disable','--now',TIMER)
    except Exception:
        atomic(RULE,original);system('daemon-reload')
        system('enable' if was_enabled else 'disable','--now',TIMER)
        if was_enabled:system('restart',TIMER)
        raise
RECYCLE = STATE / 'recycle.json'
BACKUP_TARGETS = {
    'cleanup': ('/backup/versions', Path('/mnt/backup/versions')),
    'delete': ('/backup/current', Path('/mnt/backup/current')),
}

def recycle_dates(path='/backup/versions'):
    virtual='/backup/versions'
    if not isinstance(path,str) or not (path==virtual or path.startswith(virtual+'/')):raise ValueError('路径无效。')
    relative=path[len(virtual):].strip('/')
    if relative and any(p in ('','.','..') for p in relative.split('/')):raise ValueError('路径无效。')
    try:metadata=json.loads(RECYCLE.read_text(encoding='utf-8'))
    except FileNotFoundError:metadata={}
    if not isinstance(metadata,dict):raise ValueError('回收站时间信息不可读。')
    prefix=relative+'/' if relative else '';result={}
    for key,stamp in metadata.items():
        if not key.startswith(prefix):continue
        child=prefix+key[len(prefix):].split('/')[0]
        try:result[child]=max(result.get(child,0),int(stamp))
        except (TypeError,ValueError):continue
    return result

def prune_recycle(relative):
    try: metadata = json.loads(RECYCLE.read_text(encoding='utf-8'))
    except (OSError,ValueError): metadata = {}
    prefix = relative.rstrip('/') + '/'
    metadata = {key:value for key,value in metadata.items() if key != relative and not key.startswith(prefix)}
    atomic(RECYCLE, json.dumps(metadata, ensure_ascii=False), 0o644)

def remove_entry(op, path):
    virtual, root = BACKUP_TARGETS[op]
    if not isinstance(path,str) or not path.startswith(virtual+'/'):
        raise ValueError('路径无效。')
    relative = path[len(virtual):].lstrip('/')
    if not relative or any(part in ('','.','..') for part in relative.split('/')):
        raise ValueError('路径无效。')
    if not mounted(): raise ValueError('数据盘或备份盘未挂载。')
    if snapshot()['running']: raise ValueError('备份正在运行，请完成后再删除。')
    base = root.resolve()
    raw=base/relative
    # Never follow a symlink when deleting an entry.
    target=raw.parent.resolve()/raw.name
    if target != base and base not in target.parents:
        raise ValueError('路径无效。')
    before=os.statvfs(root).f_bavail*os.statvfs(root).f_frsize
    if target.is_symlink():
        target.unlink()
    elif target.is_dir():
        shutil.rmtree(target)
    elif target.exists():
        target.unlink()
    else:
        raise ValueError('找不到目标。')
    if op == 'cleanup':
        prune_recycle(relative)
    os.sync()
    after=os.statvfs(root).f_bavail*os.statvfs(root).f_frsize
    return {'deleted':relative,'released':max(0,after-before),'free':after}

def invoke(request):
    op=request.get('op')
    if op=='status': return snapshot()
    if op=='usage': return backup_usage()
    if op=='recycle-meta': return recycle_dates(request.get('path','/backup/versions'))
    with (STATE/'control.lock').open('a') as lock:
        try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: raise ValueError('已有控制操作正在进行，请稍后再试。')
        if op=='run':
            if not mounted():raise ValueError('数据盘或备份盘未挂载。')
            if not snapshot()['running']:system('start','--no-block',JOB)
        elif op=='schedule':schedule(request.get('enabled'),request.get('time'))
        elif op in ('cleanup','delete'):
            result=remove_entry(op,request.get('path',''));return {**snapshot(),'deletion':result}
        else:raise ValueError('未知操作。')
        return snapshot()
if __name__=='__main__':
    if sys.argv[1:] in (['--record'],['--seed']):record()
    else:
        try:
            request=json.loads(sys.stdin.buffer.readline(8193))
            response={'ok':True,'data':invoke(request)}
        except ValueError as exc:response={'ok':False,'error':str(exc)}
        except Exception as exc:
            print(type(exc).__name__,file=sys.stderr)
            response={'ok':False,'error':'备份服务操作失败，请检查备份任务状态。'}
        print(json.dumps(response),flush=True)

