import json, os, shutil, sys, tempfile
root, meta_path, now = sys.argv[1], sys.argv[2], int(sys.argv[3])
try: metadata=json.load(open(meta_path,encoding='utf-8'))
except Exception: metadata={}
for key, deleted_at in list(metadata.items()):
    if now-int(deleted_at)>30*86400:
        target=os.path.join(root,key)
        if os.path.isdir(target): shutil.rmtree(target,ignore_errors=True)
        elif os.path.exists(target): os.unlink(target)
        metadata.pop(key,None)
metadata={key:value for key,value in metadata.items() if os.path.exists(os.path.join(root,key))}
fd,tmp=tempfile.mkstemp(prefix='.recycle-',dir=os.path.dirname(meta_path))
with os.fdopen(fd,'w',encoding='utf-8') as stream:json.dump(metadata,stream,ensure_ascii=False)
os.replace(tmp,meta_path)
