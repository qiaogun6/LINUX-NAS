'use strict';
const $ = id => document.getElementById(id);
const apiRoot = '/api/v2';
let credentials = '', username = '', path = '/public', busy = false, page = 0;
const tokens = new Map();
const msg = text => { $('notice').textContent = text; };
const pretty = bytes => {
  let i=0; while(bytes>=1000 && i<4){bytes/=1000;i++;}
  return bytes.toFixed(i?1:0)+' '+['B','KB','MB','GB','TB'][i];
};
function basic(name,pass){
  return 'Basic '+btoa(Array.from(new TextEncoder().encode(name+':'+pass),x=>String.fromCharCode(x)).join(''));
}
async function auth(admin=false,interactive=false){
  const old=tokens.get(admin);
  if(old && Date.now()<old.until) return old.value;
  const endpoint=admin?'/token':'/user/token?nas_login='+(interactive?'start':'refresh');
  const r=await fetch(apiRoot+endpoint,{headers:{Authorization:credentials},credentials:'omit',cache:'no-store'});
  if(!r.ok) throw Error(r.status===401?(admin?'管理员认证失败。':'账号或密码不正确，请重新输入。'):'登录失败（'+r.status+'）');
  const j=await r.json(), value='Bearer '+j.access_token;
  tokens.set(admin,{value,until:Math.min(Date.now()+8*60000,Date.parse(j.expires_at)||Infinity)});
  return value;
}
async function api(endpoint,{method='GET',body,admin=false,signal,extraHeaders={},renew=true}={}){
  const headers={...extraHeaders,Authorization:await auth(admin)};
  if(body!==undefined) headers['Content-Type']='application/json';
  const r=await fetch(apiRoot+endpoint,{method,headers,signal,body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
  if(r.status===401&&method==='GET'&&renew){tokens.delete(admin);return api(endpoint,{method,admin,signal,extraHeaders,renew:false})}
  if(!r.ok){
    const error=await r.text(); let reason=''; try{const j=JSON.parse(error);reason=j.error||j.message||''}catch{}
    throw Object.assign(Error(({403:'权限不足，或目标已存在',404:'找不到目标',409:'名称已存在',413:'空间配额不足或文件过大'}[r.status]||'请求失败')+'（'+r.status+'）'+(reason?' · '+reason:'')),{status:r.status});
  }
  return r;
}
const enc=encodeURIComponent;
const join=(a,b)=>a.replace(/\/$/,'')+'/'+b;
const dirs=p=>'/user/dirs?path='+enc(p);
const files=p=>'/user/files?path='+enc(p);
const list=async p=>(await api(dirs(p))).json();
const handle=fn=>async e=>{try{msg('');await fn(e)}catch(err){if(err.name!=='AbortError')msg(err.message)}};
function button(text,fn,cls){const b=document.createElement('button');b.textContent=text;b.onclick=handle(fn);if(cls)b.className=cls;return b}
function row(parent,title,size,actions){
 const r=document.createElement('div');r.className='row';
 const name=document.createElement('div');name.className='name';name.append(title);
 const s=document.createElement('span');s.className='size';s.textContent=size;
 const a=document.createElement('div');a.className='actions';a.append(...actions);r.append(name,s,a);parent.append(r);
}
const isDir=e=>(e.mode&0x80000000)!==0;
function ask(label,secret=false){
 const d=$('editor');$('fieldLabel').textContent=label;$('field').type=secret?'password':'text';$('field').value='';
 return new Promise(resolve=>{d.returnValue='';d.addEventListener('close',()=>{const v=$('field').value;$('field').value='';resolve(d.returnValue==='ok'?v:null)},{once:true});d.showModal();$('field').focus()});
}
function safeName(name){if(!name||name==='.'||name==='..'||/[\\/\x00-\x1f]/.test(name)) throw Error('名称无效');return name}
const spaces = {public:'公共空间',private:'个人空间'};
let capacity = {}, capacityTicket = 0, entries = [], historyIndex = -1;
const locations = [];
let sortKey = 'name', ascending = true;
const collator = new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
const dates = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
function formatFree(n){
 return n>=1e9 ? (Math.floor(n/1e6)/1000).toLocaleString('zh-CN',{maximumFractionDigits:3})+' GB' : pretty(n);
}
function displayCapacity(){
 for(const key of Object.keys(spaces)){
  const info=capacity['/'+key];
  $(key+'Free').textContent=info?formatFree(info.free)+' 可用':'';
 }
 const info=capacity['/'+path.split('/')[1]];
 $('freeSpace').textContent=info?formatFree(info.free)+' 可用':'容量暂不可用';
 $('usedSpace').textContent=info?'已用 '+pretty(info.used)+' · 总配额 '+formatFree(info.total):'';
 $('spaceMeter').hidden=!info;
 if(info){
  $('spaceMeter').value=Math.min(100,100*info.used/info.total);
  $('freeSpace').title=info.free.toLocaleString('zh-CN')+' 字节可用';
 }else $('freeSpace').removeAttribute('title');
}
async function refreshCapacity(){
 const ticket=++capacityTicket;
 try{
  const response=await fetch('/nas-space',{headers:{Authorization:await auth()},cache:'no-store'});
  if(!response.ok)throw Error('capacity');
  const next=await response.json();
  if(ticket===capacityTicket){capacity=next;displayCapacity()}
 }catch{if(ticket===capacityTicket){capacity={};displayCapacity()}}
}
setInterval(()=>{if(!document.hidden&&!$('desk').hidden)refreshCapacity()},20000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!$('desk').hidden)refreshCapacity()});

let trafficPending=false;
function rateText(value){
 if(!Number.isFinite(value)||value<0)return '—';
 if(value>0&&value<1000)return '< 1 KB/s';
 return pretty(value)+'/s';
}
async function refreshTraffic(){
 if(trafficPending||document.hidden||$('desk').hidden||$('files').hidden||$('overallTraffic').hidden)return;
 trafficPending=true;
 let data=null;
 try{
  const read=Authorization=>fetch('/nas-space?traffic=1',{headers:{Authorization},cache:'no-store'});
  const authorization=await auth();
  let response=await read(authorization);
  if(response.status===401){
   if(tokens.get(false)?.value===authorization)tokens.delete(false);
   response=await read(await auth());
  }
  if(response.ok)data=await response.json();
 }catch{}finally{trafficPending=false}
 $('overallUpload').textContent=rateText(data?.upload);
 $('overallDownload').textContent=rateText(data?.download);
}
setInterval(refreshTraffic,2000);
document.addEventListener('visibilitychange',refreshTraffic);
function renderPath(){
 const parts=path.slice(1).split('/'),crumb=$('crumb');crumb.replaceChildren();
 parts.forEach((part,i)=>{
  if(i){const slash=document.createElement('span');slash.textContent='›';slash.setAttribute('aria-hidden','true');crumb.append(slash)}
  const label=i?part:spaces[part];
  if(i<parts.length-1){crumb.append(button(label,()=>browse('/'+parts.slice(0,i+1).join('/'))))}
  else{const current=document.createElement('span');current.textContent=label;current.setAttribute('aria-current','location');crumb.append(current)}
 });
 $('back').disabled=historyIndex<=0;$('forward').disabled=historyIndex>=locations.length-1;
 $('up').disabled=parts.length===1;
}
function kind(item){
 if(isDir(item))return '文件夹';
 const pos=item.name.lastIndexOf('.');
 return pos>0 && pos<item.name.length-1?item.name.slice(pos+1).toUpperCase()+' 文件':'文件';
}
function cell(row,cls,content){const td=document.createElement('td');td.className=cls;td.append(content);row.append(td);return td}
const itemBytes=item=>isDir(item)?item.directoryBytes:item.size;
function sizeCell(row,item){
 const bytes=itemBytes(item);
 const text=Number.isFinite(bytes)?pretty(bytes):bytes===undefined&&isDir(item)?'计算中…':'暂不可用';
 const size=cell(row,'size',text);
 if(Number.isFinite(bytes))size.title=bytes.toLocaleString('zh-CN')+' 字节';
}

let sizeLookup=null;
async function updateFolderSizes(target,items,render){
 sizeLookup?.abort();
 if(!items.some(isDir))return;
 const controller=sizeLookup=new AbortController(),{signal}=controller;
 let sizes=null;
 try{
  const url='/nas-space?directory='+enc(target);
  const read=Authorization=>fetch(url,{headers:{Authorization},signal,cache:'no-store'});
  const authorization=await auth();
  let response=await read(authorization);
  if(response.status===401){
   if(tokens.get(false)?.value===authorization)tokens.delete(false);
   response=await read(await auth());
  }
  if(response.ok)sizes=await response.json();
 }catch{}
 finally{if(sizeLookup===controller)sizeLookup=null}
 if(signal.aborted)return;
 for(const item of items)if(isDir(item)){
  const bytes=sizes&&Object.hasOwn(sizes,item.name)?sizes[item.name]:null;
  item.directoryBytes=Number.isFinite(bytes)?bytes:null;
 }
 render();
}

function renderList(){
 const needle=$('search').value.trim().toLocaleLowerCase();
 const filtered=entries.filter(item=>item.name.toLocaleLowerCase().includes(needle)).sort((a,b)=>{
  if(isDir(a)!==isDir(b))return isDir(a)?-1:1;
  if(sortKey==='size'){
   const x=itemBytes(a),y=itemBytes(b);
   if(Number.isFinite(x)!==Number.isFinite(y))return Number(Number.isFinite(y))-Number(Number.isFinite(x));
   const difference=(x||0)-(y||0);
   return difference?(ascending?difference:-difference):collator.compare(a.name,b.name);
  }
  const x=sortKey==='kind'?kind(a):a[sortKey],y=sortKey==='kind'?kind(b):b[sortKey];
  const diff=collator.compare(String(x||''),String(y||''));
  return (ascending?1:-1)*(diff||collator.compare(a.name,b.name));
 });
 for(const b of document.querySelectorAll('[data-sort]')){
  b.parentElement.setAttribute('aria-sort',b.dataset.sort===sortKey?(ascending?'ascending':'descending'):'none');
 }
 const el=$('listing');el.replaceChildren();
 for(const item of filtered){
  const row=document.createElement('tr'),folder=isDir(item),parent=path,p=join(parent,item.name);
  row.className='row'+(folder?' directory':'');
  row.onclick=()=>{el.querySelector('.selected')?.classList.remove('selected');row.classList.add('selected')};
  row.ondblclick=handle(async e=>{if(!e.target.closest('button'))await(folder?browse(p):download(p,item))});
  cell(row,'name',folder?button(item.name,()=>browse(p),'folder'):item.name);
  const when=Date.parse(item.last_modified);
  cell(row,'modified',Number.isNaN(when)?'—':dates.format(when));
  cell(row,'kind',kind(item));sizeCell(row,item);
  const actions=document.createElement('div');actions.className='actions';actions.append(button('下载',()=>download(p,item)));
  if(username==='admin')actions.append(button('删除',async()=>{
   if(confirm('删除“'+item.name+'”？')){await api(folder?dirs(p):files(p),{method:'DELETE'});await browse(parent)}
  }));
  cell(row,'',actions);el.append(row);
 }
 $('count').textContent=needle?filtered.length+' / '+entries.length+' 项':entries.length+' 项';
 $('empty').hidden=filtered.length>0;$('empty').textContent=needle?'没有匹配的项目':'此文件夹为空';
}
function showWorkspace(panel,selected){
 sizeLookup?.abort();
 for(const id of ['files','users','backups','taskCenter','audit'])$(id).hidden=id!==panel;
 for(const id of ['public','private','accounts','backupNav','taskNav','auditNav'])$(id).setAttribute('aria-current',String(id===selected));
}

async function browse(target=path,at=null){
 const ticket=++page,data=await list(target);if(ticket!==page)return;
 if(target!==path||!$('users').hidden)$('search').value='';
 if(at!==null)historyIndex=at;
 else if(locations[historyIndex]!==target){
  locations.splice(historyIndex+1);locations.push(target);historyIndex=locations.length-1;
 }
 path=target;entries=data;
 const key=path.split('/')[1];$('volume').textContent=spaces[key];
 showWorkspace('files',key);
 $('overallTraffic').hidden=key!=='public';
 refreshTraffic();
 renderPath();renderList();displayCapacity();
 updateFolderSizes(target,data,()=>{if(entries===data&&!$('files').hidden)renderList()});
 await refreshCapacity();
}
$('back').onclick=handle(()=>browse(locations[historyIndex-1],historyIndex-1));
$('forward').onclick=handle(()=>browse(locations[historyIndex+1],historyIndex+1));
$('search').oninput=renderList;
for(const b of document.querySelectorAll('[data-sort]'))b.onclick=()=>{
 ascending=sortKey===b.dataset.sort?!ascending:true;sortKey=b.dataset.sort;renderList();
};


async function accounts(){
 const ticket=++page;
 const members=[];for(let offset=0;;offset+=100){const group=await(await api('/users?limit=100&offset='+offset,{admin:true})).json();members.push(...group);if(group.length<100)break}
 if(ticket!==page)return;showWorkspace('users','accounts');
 const el=$('members');el.replaceChildren();
 for(const m of members.sort((a,b)=>a.username.localeCompare(b.username,undefined,{numeric:true}))){
  const url='/users/'+enc(m.username);
  row(el,m.username,'公共空间',[
   button('重设密码',async()=>{const pw=await ask('为 '+m.username+' 设置新密码',true);if(!pw)return;const user=await(await api(url,{admin:true})).json();user.password=pw;await api(url,{method:'PUT',body:user,admin:true});msg('密码已更新')}),
   button('删除账号',async()=>{if(confirm('删除账号 '+m.username+'？公共文件会保留。')){await api(url,{method:'DELETE',admin:true});await accounts()}})]);
 }
}
$('loginForm').onsubmit=async event=>{
  event.preventDefault();
  const form=event.currentTarget, submit=form.querySelector('button');
  if(submit.disabled)return;
  const error=$('loginError'), password=$('password');
  submit.disabled=true;
  submit.textContent='正在登录…';
  error.hidden=true;
  error.textContent='';
  try{
    username=$('username').value.trim();
    credentials=basic(username,password.value);
    tokens.clear();
    await auth(false,true);
    await browse('/public');
    password.value='';
    $('identity').textContent=username;
    for(const id of ['private','accounts','backupNav','auditNav'])$(id).hidden=username!=='admin';
    $('login').hidden=true;
    $('desk').hidden=false;
    $('logout').hidden=false;
    refreshTraffic();
  }catch(err){
    credentials='';
    username='';
    tokens.clear();
    error.hidden=false;
    error.textContent=err instanceof TypeError?'连接文件站失败，请重试。':err.message;
    password.focus();
    password.select();
  }finally{
    submit.disabled=false;
    submit.textContent='登录';
  }
};
$('logout').onclick=()=>{if(!busy||confirm('退出将中断本页传输，继续？')){try{sessionStorage.removeItem(historyKey())}catch{}location.reload()}};
$('public').onclick=handle(()=>browse('/public'));$('private').onclick=handle(()=>browse('/private'));$('accounts').onclick=handle(accounts);
$('up').onclick=handle(()=>browse(path.slice(0,path.lastIndexOf('/'))));$('reload').onclick=handle(()=>browse());
$('newDir').onclick=handle(async()=>{const name=await ask('文件夹名称');if(!name)return;await api(dirs(join(path,safeName(name))),{method:'POST'});await browse()});
$('createForm').onsubmit=handle(async e=>{e.preventDefault();const name=$('newName').value.trim();if(!/^[a-zA-Z0-9._-]{1,64}$/.test(name)||name==='admin')throw Error('请输入有效的普通账号名');await api('/users',{method:'POST',admin:true,body:{username:name,password:$('newPass').value,status:1,permissions:{'/':['list']},groups:[{name:'public-members',type:1}],home_dir:'/var/lib/lan-sftpgo/roots/common'}});$('createForm').reset();await accounts();msg('已创建 '+name)});
function uploadFile(p,file,token,tick,signal){
 return new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  const req=new XMLHttpRequest(),form=new FormData(),slash=p.lastIndexOf('/');
  let committing=false;
  const abort=()=>{if(!committing)req.abort()};
  form.append('filenames',file,p.slice(slash+1));
  const query=new URLSearchParams({mkdir_parents:'true',path:p.slice(0,slash),nas_upload_name:p.slice(slash+1),nas_upload_bytes:file.size});
  const route=apiRoot+'/user/files?'+query;
  req.open('POST',route);req.setRequestHeader('Authorization',token);
  req.upload.onprogress=e=>tick(e.lengthComputable&&e.total?Math.round(file.size*e.loaded/e.total):Math.min(file.size,e.loaded));
  req.upload.onload=()=>{committing=true;$('task').textContent='正在保存 · '+file.name};
  req.onload=()=>{
   if(req.status>=200&&req.status<300){resolve();return}
   const message={403:'服务器拒绝写入',409:'同名文件冲突',413:'配额不足或文件过大'}[req.status]||'上传失败';
   reject(Object.assign(Error(message+'（'+req.status+'）'),{status:req.status}));
  };
  req.onerror=()=>reject(Error('网络中断：'+file.name));
  req.onabort=()=>reject(new DOMException('已取消','AbortError'));
  req.onloadend=()=>signal.removeEventListener('abort',abort);
  signal.addEventListener('abort',abort,{once:true});req.send(form);
 });
}
async function resumeEntries(parent,cache,signal){
 if(cache.has(parent))return cache.get(parent);
 let items;
 try{items=await (await api(dirs(parent),{signal})).json()}
 catch(err){if(err.status!==404)throw err;items=[]}
 const entries=new Map(items.map(item=>[item.name,item]));
 cache.set(parent,entries);
 return entries;
}

const isUploadConflict=error=>error.status===403||error.status===409;

async function upload(source,target=path){await transfer('上传',Array.isArray(source)&&source.length?source[0].name+(source.length>1?' 等 '+source.length+' 项':''):'拖入的文件',async control=>{
 const {signal}=control;
 let bytes=0,sent=0,completed=0,total=0,count=0;
 const cachedDirs=new Map();
 try{
  progress('准备上传',0,0,0,0);
  const entries=typeof source==='function'?await control.step(source):source;
  signal.throwIfAborted();
  const folders=entries.filter(x=>!x.file),data=entries.filter(x=>x.file);
  const checkExisting=username!=='admin'||folders.length>0||data.some(item=>item.name.includes('/'));
  total=data.reduce((n,x)=>n+x.file.size,0);count=data.length;
  for(const e of folders){
   signal.throwIfAborted();const p=join(target,e.name);
   try{
    await control.step(async signal=>{
     try{await api(dirs(p),{signal})}
     catch(err){
      signal.throwIfAborted();
      if(err.status!==404)throw err;
      await api(dirs(p)+'&mkdir_parents=true',{method:'POST',signal});
     }
    });
   }catch(err){
    if(!isUploadConflict(err))throw err;
    activeTask.errors.push(e.name+'：无法创建或访问文件夹（'+err.status+'）。');
   }
  }
  for(const e of data){
   signal.throwIfAborted();progress('上传 · '+e.name,bytes,total,completed,count);
   const destination=join(target,e.name), split=destination.lastIndexOf('/');
   const parent=destination.slice(0,split), filename=destination.slice(split+1);
   try{
    const completedFile=await control.step(async signal=>{
     const siblings=checkExisting?await resumeEntries(parent,cachedDirs,signal):null;
     signal.throwIfAborted();
     const existing=siblings?.get(filename);
     if(existing){
      if(isDir(existing)||existing.size!==e.file.size){
       activeTask.errors.push(e.name+'：已有同名项目，类型或大小不同。');
       return false;
      }
      activeTask.skipped=(activeTask.skipped||0)+1;
      return true;
     }
     const tick=loaded=>{
      const next=bytes+loaded;activeTask.addBytes(next-sent);sent=next;
      progress('上传 · '+e.name,sent,total,completed,count);
     };
     try{await uploadFile(destination,e.file,await auth(),tick,signal)}
     catch(err){
      signal.throwIfAborted();
      if(err.status!==401)throw err;
      tokens.delete(false);
      sent=bytes;
      await uploadFile(destination,e.file,await auth(),tick,signal);
     }
     siblings?.set(filename,{size:e.file.size,mode:0});
     return true;
    },()=>{
     cachedDirs.delete(parent);
     sent=bytes;
     progress('待继续 · '+e.name,bytes,total,completed,count);
    });
    if(!completedFile)continue;
   }catch(err){
    signal.throwIfAborted();
    if(!isUploadConflict(err))throw Error(e.name+'：'+err.message);
    activeTask.errors.push(e.name+'：'+err.message);
    sent=bytes;
    continue;
   }
   bytes+=e.file.size;sent=bytes;completed++;
  }
  progress('上传完成',bytes,total,completed,count);
  if(activeTask.skipped)$('detail').textContent+=' · 已跳过 '+activeTask.skipped+' 个相同路径和大小的文件';
 }catch(err){
  if(signal.aborted){progress('已取消',bytes,total,completed,count);throw new DOMException('已取消','AbortError')}
  throw err;
 }finally{
  if(!$('files').hidden)await browse(path).catch(()=>refreshCapacity());else await refreshCapacity();
 }
})}

for(const [buttonId,inputId] of [['pickFiles','fileInput'],['pickDir','dirInput']]){
 const input=$(inputId);
 $(buttonId).onclick=()=>input.click();
 input.onchange=handle(async()=>{
  const entries=Array.from(input.files,file=>({file,name:file.webkitRelativePath||file.name}));
  input.value='';
  if(entries.length)await upload(entries);
 });
}
async function walkDrop(entry,prefix,out,signal){
 signal.throwIfAborted();
 const name=prefix+safeName(entry.name);
 if(entry.isFile){out.push({name,file:await new Promise((ok,fail)=>entry.file(ok,fail))});return}
 if(!entry.isDirectory)return;
 out.push({name});const reader=entry.createReader();for(;;){const batch=await new Promise((ok,fail)=>reader.readEntries(ok,fail));if(!batch.length)break;for(const child of batch)await walkDrop(child,name+'/',out,signal)}
}
const zone=$('drop');zone.ondragover=e=>{e.preventDefault();zone.classList.add('hover')};zone.ondragleave=()=>zone.classList.remove('hover');
zone.ondrop=handle(async e=>{e.preventDefault();zone.classList.remove('hover');const target=path;
 const files=Array.from(e.dataTransfer.files);const roots=Array.from(e.dataTransfer.items,item=>item.webkitGetAsEntry?.()).filter(Boolean);
 await upload(async signal=>{
  if(!roots.length)return files.map(file=>({name:file.name,file}));
  const entries=[];
  for(const root of roots)await walkDrop(root,'',entries,signal);
  return entries;
 },target);
});
async function download(source,item){
 await transfer('下载',item.name,async control=>{
  const folder=isDir(item);
  if(folder?!window.showDirectoryPicker:!window.showSaveFilePicker)throw Error('请使用支持保存文件的桌面浏览器通过 HTTPS 打开文件站。');
  let container=null,single=null;
  if(folder){
   const parent=await showDirectoryPicker({mode:'readwrite'});
   let name=item.name;
   for(let n=1;;n++){try{await parent.getDirectoryHandle(name)}catch(err){if(err.name==='NotFoundError')break;if(err.name!=='TypeMismatchError')throw err}name=item.name+' ('+n+')'}
   container=await parent.getDirectoryHandle(name,{create:true});
  }else single=await showSaveFilePicker({suggestedName:item.name});
  const first={p:source,e:item,parts:[]};
  async function batch(seeds,control){
   const {signal}=control;signal.throwIfAborted();
   const jobs=[],failed=[],cache=new Map([['',container]]);
   let total=0,done=0,completed=0;
   function failure(job,stage,err){
    failed.push(job);
    const rel=job.p.slice(source.length+1)||item.name;
    activeTask.errors.push(rel+' · '+stage+' · '+err.name+'：'+err.message);
   }
   async function directory(parts){
    let handle=container,key='';
    for(const part of parts){key+='/'+part;if(!cache.has(key))cache.set(key,await handle.getDirectoryHandle(part,{create:true}));handle=cache.get(key)}
    return handle;
   }
   async function scan(job){
    await control.checkpoint();
    if(!isDir(job.e)){jobs.push(job);total+=job.e.size||0;return}
    let children;
    try{children=await control.step(async signal=>(await api(dirs(job.p),{signal})).json())}
    catch(err){signal.throwIfAborted();failure(job,'读取 NAS 目录',err);return}
    if(!children.length){try{await directory(job.parts)}catch(err){failure(job,'创建本地目录',err)}}
    for(const child of children){
     const childJob={p:join(job.p,child.name),e:child,parts:isDir(child)?[...job.parts,child.name]:job.parts};
     try{safeName(child.name)}catch(err){failure(childJob,'文件名',err);continue}
     await scan(childJob);
    }
    $('task').textContent='统计下载 · 已找到 '+jobs.length+' 个文件';
   }
   for(const job of seeds)await scan(job);
   progress('准备下载',0,total,0,jobs.length);
   for(const job of jobs){
    await control.checkpoint();
    const size=job.e.size||0;let wrote=0,writer,validator='',stage='打开本地文件';
    try{
     const out=single||await(await directory(job.parts)).getFileHandle(job.e.name,{create:true});
     writer=await out.createWritable();
     for(let attempt=0;;attempt++){
      let network=false;
      try{
       await control.step(async signal=>{
        if(wrote===size&&wrote>0)return;
        let reader=null;
        try{
         stage='从 NAS 下载';network=true;
         const headers=wrote&&validator?{Range:'bytes='+wrote+'-','If-Range':validator}:{};
         const response=await api(files(job.p),{extraHeaders:headers,signal});
         if(wrote && response.status===200){network=false;await writer.truncate(0);await writer.seek(0);wrote=0}
         else if(wrote && !(response.headers.get('Content-Range')||'').startsWith('bytes '+wrote+'-'))throw Error('服务器返回的续传位置不一致');
         validator=response.headers.get('ETag')||response.headers.get('Last-Modified')||'';
         reader=response.body.getReader();
         for(;;){
          signal.throwIfAborted();
          network=true;stage='从 NAS 下载';const chunk=await reader.read();if(chunk.done)break;
          activeTask.addBytes(chunk.value.length);network=false;stage='写入本地文件';await writer.write(chunk.value);wrote+=chunk.value.length;
          progress('下载 · '+job.e.name,done+wrote,total,completed,jobs.length);
         }
         network=true;stage='校验长度';
         if(wrote!==size)throw Error('预期 '+size+' 字节，已收到 '+wrote+' 字节');
        }catch(err){if(reader)await reader.cancel().catch(()=>{});throw err}
        finally{reader?.releaseLock()}
       });
       break;
      }catch(err){
       signal.throwIfAborted();
       if(!network||attempt>=2||wrote>size||(err.status&&err.status<500&&err.status!==429))throw err;
       $('task').textContent='重新连接 · '+job.e.name;
       await new Promise(resolve=>setTimeout(resolve,400*(attempt+1)));
      }
     }
     stage='保存本地文件';await writer.close();writer=null;done+=wrote;completed++;
    }catch(err){if(writer)await writer.abort().catch(()=>{});signal.throwIfAborted();failure(job,stage,err)}
    progress('下载中',done,total,completed,jobs.length);
   }
   progress(failed.length?'部分文件未保存':'下载完成',done,total,completed,jobs.length);
   if(failed.length){
    const id=activeTask.id;
    retries.set(id,()=>transfer('下载',item.name+'（重试）',async control=>{
     retries.delete(id);await batch(failed,control);
    }));
   }
  }
  await batch([first],control);
 });
}

