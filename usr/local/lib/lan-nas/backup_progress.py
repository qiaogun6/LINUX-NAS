"""Measure pending bytes before passing the original backup options to rsync."""
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

STATE=Path('/var/lib/nas-backup-dashboard/transfer-progress.json')
PROGRESS=re.compile(rb'^\s*([\d,]+)\s+\d+%\s+')
def sync(args,state=STATE):
    invocation=os.environ.get('INVOCATION_ID','')
    plan=None
    def save(phase,done=0,speed=0):
        entry=dict(invocation=invocation,phase=phase,bytes=done,total=plan,speed=int(speed))
        tmp=state.with_suffix('.next')
        tmp.write_text(json.dumps(entry));os.replace(tmp,state)
    save('scan')
    env={**os.environ,'LC_ALL':'C'}
    # Keep the full-list dry run for an accurate pending-byte estimate. The
    # real copy can use incremental recursion so rsync starts transferring
    # earlier and holds a smaller file list in memory on fragmented trees.
    scan_command=['/usr/bin/rsync','--no-inc-recursive','--no-human-readable']
    copy_command=['/usr/bin/rsync','--no-human-readable']
    scan_args=[arg for arg in args if not arg.startswith(('--log-file=','--log-file-format=','--info='))]
    scan=subprocess.run(scan_command+['--dry-run','--stats']+scan_args,stdout=subprocess.PIPE,env=env)
    if scan.returncode: return scan.returncode
    m=re.search(rb'^Total transferred file size: ([\d,]+) bytes',scan.stdout,re.M)
    if m:plan=int(m[1].replace(b',',b''))
    save('copy')
    last_time=time.monotonic();last_bytes=0;done=0
    with subprocess.Popen(copy_command+['--info=progress2','--outbuf=N']+args,stdout=subprocess.PIPE,env=env) as proc:
        pending=b''
        while chunk:=proc.stdout.read1(65536):
            sys.stdout.buffer.write(chunk);sys.stdout.buffer.flush()
            lines=re.split(rb'[\r\n]',pending+chunk);pending=lines.pop()
            for line in lines:
                row=PROGRESS.match(line)
                if not row:continue
                done=max(done,int(row[1].replace(b',',b'')))
                now=time.monotonic()
                if now-last_time>=0.5:
                    save('copy',done,(done-last_bytes)/(now-last_time))
                    last_time=now;last_bytes=done
        rc=proc.wait()
    save('finalize' if rc==0 else 'error',done)
    return rc
if __name__=='__main__':sys.exit(sync(sys.argv[1:]))

