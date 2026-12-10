"""Validated password changes, transfer batches and paginated audit queries."""
import base64
import json
import math
import sqlite3
import time
import sys
from contextlib import closing
from urllib.request import Request, urlopen
from urllib.error import HTTPError

AUDIT_DB="file:/var/lib/nas-audit/events.sqlite?mode=ro"
TASK_DB='/var/lib/nas-transfers/tasks.sqlite'
SCHEMA='''CREATE TABLE IF NOT EXISTS batches (
 id INTEGER PRIMARY KEY, task_id TEXT UNIQUE NOT NULL, account TEXT NOT NULL,
 started REAL NOT NULL, ended REAL, kind TEXT NOT NULL, name TEXT NOT NULL,
 bytes INTEGER NOT NULL DEFAULT 0, seconds REAL NOT NULL DEFAULT 0,
 items INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT '进行中');
 CREATE INDEX IF NOT EXISTS batch_actor ON batches(account,started);'''

def task_db():
    db=sqlite3.connect(TASK_DB,timeout=5)
    db.execute('PRAGMA journal_mode=WAL')
    db.executescript(SCHEMA)
    return db

def save_batch(account,data):
    tid=data.get('task_id','')
    if not isinstance(tid,str) or not 1<=len(tid)<=80: raise ValueError('任务编号无效')
    now=time.time()
    with closing(task_db()) as db, db:
        if data.get('action')=='start':
            if data.get('kind') not in ('upload','download'): raise ValueError('任务类型无效')
            name=data.get('name','')
            if not isinstance(name,str) or not 1<=len(name)<=512: raise ValueError('名称无效')
            db.execute('INSERT OR IGNORE INTO batches(task_id,account,started,kind,name) VALUES(?,?,?,?,?)',(tid,account,now,data['kind'],name))
        else:
            state=data.get('state')
            if state not in ('已完成','部分失败','已中断','已取消'): raise ValueError('任务状态无效')
            nums=[data.get(k,0) for k in ('bytes','seconds','items')]
            if any(type(x) not in (int,float) or not math.isfinite(x) or not 0<=x<=2**53 for x in nums): raise ValueError('任务数值无效')
            name=data.get('name','')
            if not isinstance(name,str) or len(name)>512: raise ValueError('名称无效')
            existing=db.execute('SELECT account FROM batches WHERE task_id=?',(tid,)).fetchone()
            if existing is None:
                kind=data.get('kind')
                if kind not in ('upload','download') or not name: raise ValueError('任务不存在')
                db.execute('INSERT INTO batches(task_id,account,started,kind,name) VALUES(?,?,?,?,?)',(tid,account,now-min(nums[1],2592000),kind,name))
            elif existing[0]!=account: raise ValueError('任务归属无效')
            db.execute('UPDATE batches SET ended=?,bytes=?,seconds=?,items=?,state=?,name=COALESCE(NULLIF(?,char(0)),name) WHERE task_id=? AND account=?',(now,*nums,state,name or '\x00',tid,account))
        db.execute('DELETE FROM batches WHERE id < (SELECT MAX(id)-100000 FROM batches)')

def record_batch_safely(account,data):
    # 记录故障应报告到日志，不应阻止用户收发文件。
    try:save_batch(account,data)
    except (OSError,sqlite3.Error,ValueError):print('NAS transfer record unavailable',file=sys.stderr)

class RepairAPI:
    def repair_body(self,limit=16384):
        n=int(self.headers.get('Content-Length','0'))
        if not 0<n<=limit: raise ValueError('请求大小无效')
        data=json.loads(self.rfile.read(n))
        if not isinstance(data,dict): raise ValueError('请求格式无效')
        return data

    def transfer_record(self):
        try:
            name=self.user_identity()
            save_batch(name,self.repair_body())
            return self.reply(200,{'ok':True})
        except HTTPError as exc: return self.reply(exc.code if exc.code in (401,403) else 503,{})
        except (ValueError,TypeError): return self.reply(400,{'error':'任务记录无效'})
        except (OSError,sqlite3.Error): return self.reply(503,{'error':'任务记录暂时不可用'})

    def password_change(self):
        try:
            remote=self.headers.get('X-Real-IP','127.0.0.1')
            name=self.user_identity()
            data=self.repair_body()
            old,new=data.get('current_password'),data.get('new_password')
            if not isinstance(old,str) or not isinstance(new,str) or not 6<=len(new)<=256 or any(c in new for c in '\r\n\x00'):
                return self.reply(400,{'error':'新密码需为 6–256 个字符，不能含换行或空字符'})
            def get_token(password,admin=False):
                basic=base64.b64encode((name+':'+password).encode()).decode()
                with urlopen(Request('http://127.0.0.1:9080/api/v2/'+('token' if admin else 'user/token'),headers={'Authorization':'Basic '+basic,'X-Real-IP':remote}),timeout=8) as r:
                    return 'Bearer '+json.load(r)['access_token']
            user_token=get_token(old)
            # admin always has both roles, irrespective of a caller supplied flag.
            admin=name=='admin' or data.get('admin') is True
            admin_token=get_token(old,True) if admin else None
            def change(token,admin,current,password):
                payload=json.dumps({'current_password':current,'new_password':password}).encode()
                with urlopen(Request('http://127.0.0.1:9080/api/v2/'+('admin' if admin else 'user')+'/changepwd',method='PUT',headers={'Authorization':token,'Content-Type':'application/json','X-Real-IP':remote},data=payload),timeout=10) as r: r.read()
            change(user_token,False,old,new)
            try:
                if admin: change(admin_token,True,old,new)
                get_token(new)
                if admin: get_token(new,True)
            except Exception:
                # 部分修改失败时尽力回滚，并验证旧密码；无法确认恢复则明确告知。
                rollback_ok=True
                try: change(get_token(new),False,new,old)
                except Exception:
                    try:get_token(old)
                    except Exception:rollback_ok=False
                if admin:
                    try: change(get_token(new,True),True,new,old)
                    except Exception:
                        try:get_token(old,True)
                        except Exception:rollback_ok=False
                if not rollback_ok:return self.reply(503,{'error':'改密中途失败，无法确认原密码已恢复，请联系管理员核对。'})
                raise
            return self.reply(200,{'ok':True})
        except HTTPError as exc:
            return self.reply(400,{'error':'当前密码不正确、管理员密码未同步或新密码不符合服务器要求（'+str(exc.code)+'）'})
        except (ValueError,TypeError,KeyError): return self.reply(400,{'error':'改密请求无效'})
        except OSError: return self.reply(503,{'error':'认证服务暂时不可用，请重新登录核对密码'})

    def audit_records(self,query):
        try:
            status=self.admin_status()
            if status!=200: return self.reply(status,{})
            if set(query)-{'audit','account','kind','page','limit'} or any(len(v)!=1 for v in query.values()): raise ValueError()
            account=query.get('account',[''])[0];kind=query.get('kind',[''])[0]
            page=int(query.get('page',['1'])[0]);limit=int(query.get('limit',['50'])[0])
            if not 1<=page<=10000000 or limit not in (25,50,100) or len(account)>255 or kind not in ('','login','upload','download'): raise ValueError()
            with closing(task_db()) as tasks: pass
            with closing(sqlite3.connect(AUDIT_DB,uri=True,timeout=5)) as db:
                db.row_factory=sqlite3.Row
                db.execute('ATTACH DATABASE ? AS tasks',(TASK_DB,))
                cte='''WITH combined AS (
                  SELECT e.id,e.at,e.account,e.kind,e.path,e.bytes,e.seconds,e.interactive,1 AS items,'' AS state,'detail' AS source
                  FROM events e WHERE e.kind='login' OR NOT EXISTS (
                    SELECT 1 FROM tasks.batches b WHERE b.account=e.account AND b.kind=e.kind
                    AND (e.task_id=b.task_id OR ((b.task_id LIKE 'zip_%' OR b.task_id LIKE 'ticket_%') AND e.at BETWEEN b.started-0.5 AND COALESCE(b.ended,b.started+86400)+1)))
                  UNION ALL SELECT -id,started,account,kind,name,bytes,seconds,NULL,items,state,'batch' FROM tasks.batches)
                '''
                conditions=[];params=[]
                for field,value in (('account',account),('kind',kind)):
                    if value: conditions.append(field+'=?');params.append(value)
                where=' WHERE '+' AND '.join(conditions) if conditions else ''
                total=db.execute(cte+'SELECT COUNT(*) FROM combined'+where,params).fetchone()[0]
                pages=max(1,math.ceil(total/limit));page=min(page,pages)
                rows=db.execute(cte+'SELECT * FROM combined'+where+' ORDER BY at DESC,id DESC LIMIT ? OFFSET ?',(*params,limit,(page-1)*limit)).fetchall()
                accounts=[r[0] for r in db.execute('SELECT account FROM events UNION SELECT account FROM tasks.batches ORDER BY account')]
            return self.reply(200,{'records':[dict(r) for r in rows],'accounts':accounts,'total':total,'pages':pages,'page':page,'limit':limit})
        except HTTPError as exc: return self.reply(exc.code if exc.code in (401,403) else 503,{})
        except (ValueError,TypeError): return self.reply(400,{})
        except (OSError,sqlite3.Error): return self.reply(503,{})
