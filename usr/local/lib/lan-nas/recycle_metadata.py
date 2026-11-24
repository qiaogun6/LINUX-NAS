import json, os, sys, tempfile, time
src, dst, versions, meta_path = sys.argv[1:]
skip={'.nas-upload-spool','.fbq-cache','lost+found'}
def files(root):
    result=set()
    for base, dirs, names in os.walk(root):
        dirs[:]=[d for d in dirs if d not in skip and not d.startswith('.Trash-') and d!='$RECYCLE.BIN']
        for name in names:
            if name not in skip and not name.startswith('.Trash-') and name!='$RECYCLE.BIN': result.add(os.path.relpath(os.path.join(base,name),root))
    return result
try: metadata=json.load(open(meta_path,encoding='utf-8'))
except Exception: metadata={}
for relative in files(dst)-files(src): metadata.setdefault(relative,int(time.time()))
metadata={key:value for key,value in metadata.items() if os.path.exists(os.path.join(versions,key))}
fd,tmp=tempfile.mkstemp(prefix='.recycle-',dir=os.path.dirname(meta_path))
with os.fdopen(fd,'w',encoding='utf-8') as stream:json.dump(metadata,stream,ensure_ascii=False)
os.replace(tmp,meta_path)
