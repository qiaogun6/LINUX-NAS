"""在 rsync 前记录待移入回收站的路径，复制完成后再核实存在性。

每个路径保留最近一份旧副本；这符合现有 --backup-dir 行为，不是多代版本库。
"""
import json,os,sys,tempfile,time
from pathlib import Path
SKIP={'.nas-upload-spool','.fbq-cache','lost+found','$RECYCLE.BIN'}
def files(root):
    result={}
    for base,dirs,names in os.walk(root,followlinks=False):
        dirs[:]=[d for d in dirs if d not in SKIP and not d.startswith('.Trash-')]
        links=[d for d in dirs if (Path(base)/d).is_symlink()]
        dirs[:]=[d for d in dirs if d not in links]
        for name in [*names,*links]:
            if name in SKIP or name.startswith('.Trash-'):continue
            path=Path(base)/name;st=path.lstat()
            result[str(path.relative_to(root))]=(st.st_mode&0o170000,st.st_size,int(st.st_mtime))
    return result
def prepare(src,dst,versions,meta_path,now=None):
    try:metadata=json.loads(Path(meta_path).read_text(encoding='utf-8'))
    except FileNotFoundError:metadata={}
    if not isinstance(metadata,dict):raise ValueError('回收站元数据格式无效')
    current,source=files(Path(dst)),files(Path(src))
    stamp=int(time.time() if now is None else now)
    for relative,stat in current.items():
        if source.get(relative)!=stat:metadata[relative]=stamp
    # 新路径还未进入 versions，不能提前过滤，否则会丢失时间记录。
    target=Path(meta_path);fd,tmp=tempfile.mkstemp(prefix='.recycle-',dir=target.parent)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as out:json.dump(metadata,out,ensure_ascii=False)
        os.replace(tmp,target)
    finally:Path(tmp).unlink(missing_ok=True)
    return metadata
if __name__=='__main__':prepare(*sys.argv[1:])
