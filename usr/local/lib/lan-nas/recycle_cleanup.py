"""清理过期旧副本；删除失败则保留记录供下次重试，并拒绝越界路径。"""
import json,os,shutil,sys,tempfile
from pathlib import Path
def cleanup(root,meta_path,now):
    base=Path(root).resolve();meta=Path(meta_path)
    try:metadata=json.loads(meta.read_text(encoding='utf-8'))
    except FileNotFoundError:metadata={}
    if not isinstance(metadata,dict):raise ValueError('回收站元数据格式无效')
    remaining={};failures=0
    for key,stamp in metadata.items():
        try:
            if not isinstance(key,str) or key.startswith('/') or any(p in ('','.','..') for p in key.split('/')):continue
            target=base/key;parent=target.parent.resolve()
            if parent!=base and base not in parent.parents:continue
            stamp=int(stamp)
            if not os.path.lexists(target):continue
            if int(now)-stamp>30*86400:
                try:
                    if target.is_symlink():target.unlink()
                    elif target.is_dir():shutil.rmtree(target)
                    else:target.unlink()
                except OSError:remaining[key]=stamp;failures+=1
            else:remaining[key]=stamp
        except (ValueError,TypeError,OSError):failures+=1
    fd,tmp=tempfile.mkstemp(prefix='.recycle-',dir=meta.parent)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as out:json.dump(remaining,out,ensure_ascii=False)
        os.replace(tmp,meta)
    finally:Path(tmp).unlink(missing_ok=True)
    if failures:print('回收站有 '+str(failures)+' 项未能清理，将在下次重试。',file=sys.stderr)
    return failures
if __name__=='__main__':sys.exit(bool(cleanup(sys.argv[1],sys.argv[2],int(sys.argv[3]))))
