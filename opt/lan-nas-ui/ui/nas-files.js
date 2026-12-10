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
async function auth(admin=false){
  const old=tokens.get(admin);
  if(old && Date.now()<old.until) return old.value;
  const r=await fetch(apiRoot+(admin?'/token':'/user/token'),{headers:{Authorization:credentials},cache:'no-store'});
  if(!r.ok) throw Error(r.status===401?'账号或密码错误，或当前账号没有此权限。':'登录失败（'+r.status+'）');
  const j=await r.json(), value='Bearer '+j.access_token;
  tokens.set(admin,{value,until:Math.min(Date.now()+8*60000,Date.parse(j.expires_at)||Infinity)});
  return value;
}
async function api(endpoint,{method='GET',body,admin=false,signal}={}){
  const headers={Authorization:await auth(admin)};
  if(body!==undefined) headers['Content-Type']='application/json';
  const r=await fetch(apiRoot+endpoint,{method,headers,signal,body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
  if(!r.ok){
    const error=await r.text(); let reason=''; try{const j=JSON.parse(error);reason=j.error||j.message||''}catch{}
    throw Error(({403:'权限不足，或目标已存在',404:'找不到目标',409:'名称已存在',413:'空间配额不足或文件过大'}[r.status]||'请求失败')+'（'+r.status+'）'+(reason?' · '+reason:''));
  }
  return r;
}
const enc=encodeURIComponent;
const join=(a,b)=>a.replace(/\/$/,'')+'/'+b;
const dirs=p=>'/user/dirs?path='+enc(p);
const files=p=>'/user/files?path='+enc(p);
const list=async (p,signal)=>(await api(dirs(p),{signal})).json();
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
function renderList(){
 const needle=$('search').value.trim().toLocaleLowerCase();
 const filtered=entries.filter(item=>item.name.toLocaleLowerCase().includes(needle)).sort((a,b)=>{
  if(isDir(a)!==isDir(b))return isDir(a)?-1:1;
  const x=sortKey==='kind'?kind(a):a[sortKey],y=sortKey==='kind'?kind(b):b[sortKey];
  const diff=sortKey==='size'?(x||0)-(y||0):collator.compare(String(x||''),String(y||''));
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
  cell(row,'kind',kind(item));cell(row,'size',folder?'—':pretty(item.size||0));
  const actions=document.createElement('div');actions.className='actions';actions.append(button('下载',()=>download(p,item)));
  if(username==='admin')actions.append(button('删除',async()=>{
   if(confirm('删除“'+item.name+'”？')){await api(folder?dirs(p):files(p),{method:'DELETE'});await browse(parent)}
  }));
  cell(row,'',actions);el.append(row);
 }
 $('count').textContent=needle?filtered.length+' / '+entries.length+' 项':entries.length+' 项';
 $('empty').hidden=filtered.length>0;$('empty').textContent=needle?'没有匹配的项目':'此文件夹为空';
}
async function browse(target=path,at=null){
 const ticket=++page,data=await list(target);if(ticket!==page)return;
 if(target!==path||!$('users').hidden)$('search').value='';
 if(at!==null)historyIndex=at;
 else if(locations[historyIndex]!==target){
  locations.splice(historyIndex+1);locations.push(target);historyIndex=locations.length-1;
 }
 $('backups').hidden=true;path=target;entries=data;$('files').hidden=false;$('users').hidden=true;
 const key=path.split('/')[1];$('volume').textContent=spaces[key];
 for(const id of ['public','private','accounts','backupNav'])$(id).setAttribute('aria-current',String(id===key));
 renderPath();renderList();displayCapacity();await refreshCapacity();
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
 if(ticket!==page)return;$('backups').hidden=true;$('users').hidden=false;$('files').hidden=true;
 for(const key of ['public','private','accounts','backupNav'])$(key).setAttribute('aria-current',String(key==='accounts'));
 const el=$('members');el.replaceChildren();
 for(const m of members.sort((a,b)=>a.username.localeCompare(b.username,undefined,{numeric:true}))){
  const url='/users/'+enc(m.username);
  row(el,m.username,'公共空间',[
   button('重设密码',async()=>{const pw=await ask('为 '+m.username+' 设置新密码',true);if(!pw)return;const user=await(await api(url,{admin:true})).json();user.password=pw;await api(url,{method:'PUT',body:user,admin:true});msg('密码已更新')}),
   button('删除账号',async()=>{if(confirm('删除账号 '+m.username+'？公共文件会保留。')){await api(url,{method:'DELETE',admin:true});await accounts()}})]);
 }
}
$('loginForm').onsubmit=handle(async e=>{e.preventDefault();username=$('username').value.trim();credentials=basic(username,$('password').value);tokens.clear();await auth();await browse('/public');$('password').value='';$('desk').hidden=false;$('login').hidden=true;$('identity').textContent=username;$('logout').hidden=false;for(const id of ['private','accounts','backupNav'])$(id).hidden=username!=='admin';$('transferEntry').hidden=false;renderTransferPanel()});
$('logout').onclick=()=>{if(!busy||confirm('退出将中断本页传输，继续？'))location.reload()};
$('public').onclick=handle(()=>browse('/public'));$('private').onclick=handle(()=>browse('/private'));$('accounts').onclick=handle(accounts);
$('up').onclick=handle(()=>browse(path.slice(0,path.lastIndexOf('/'))));$('reload').onclick=handle(()=>browse());
$('newDir').onclick=handle(async()=>{const name=await ask('文件夹名称');if(!name)return;await api(dirs(join(path,safeName(name))),{method:'POST'});await browse()});
$('createForm').onsubmit=handle(async e=>{e.preventDefault();const name=$('newName').value.trim();if(!/^[a-zA-Z0-9._-]{1,64}$/.test(name)||name==='admin')throw Error('请输入有效的普通账号名');await api('/users',{method:'POST',admin:true,body:{username:name,password:$('newPass').value,status:1,permissions:{'/':['list']},groups:[{name:'public-members',type:1}],home_dir:'/var/lib/lan-sftpgo/roots/common'}});$('createForm').reset();await accounts();msg('已创建 '+name)});
const transferLog=[];
let currentTransfer=null,uploadControl=null,downloadControl=null;
function renderTransferPanel(){
 const ul=$('transferHistory');ul.replaceChildren();
 for(const t of transferLog.slice(0,8)){
  const li=document.createElement('li');li.className='t-'+t.status;
  const label={running:'进行中',done:'完成',error:'中断',cancelled:'已取消'}[t.status];
  li.textContent=label+' · '+t.title+(t.detail?' · '+t.detail:'');
  ul.append(li);
 }
 const active=transferLog.filter(t=>t.status==='running').length;
 $('transferEntryState').textContent=active?'进行中 '+active+' 项':transferLog.length?'最近 '+Math.min(transferLog.length,8)+' 条':'暂无记录';
 $('transferEntry').hidden=$('desk').hidden&&!transferLog.length;
}
function openTransfer(){$('transfer').hidden=false;renderTransferPanel()}
function progress(title,done,total,count,items){
 $('task').textContent=title;$('meter').value=total?100*done/total:(count===items?100:0);
 const detail=pretty(done)+' / '+pretty(total)+' · '+count+' / '+items+' 个文件';
 $('detail').textContent=detail;
 if(currentTransfer){currentTransfer.title=title;currentTransfer.detail=detail}
 renderTransferPanel();
}
function speedSamples(){
 const samples=[[performance.now(),0]];
 return{
  tick(sent){
   const now=performance.now();samples.push([now,sent]);
   while(samples.length>2&&samples[1][0]<=now-2500)samples.shift();
   const [start,initial]=samples[0];
   return pretty(1000*(sent-initial)/Math.max(1,now-start))+'/s';
  },
  avg(sent,started){return pretty(1000*sent/Math.max(1,performance.now()-started))+'/s'}
 };
}
async function transfer(fn,title){
 if(busy)throw Error('请等待当前传输完成');
 busy=true;
 const record={title:title||'传输',status:'running',detail:'',started:Date.now()};
 transferLog.unshift(record);currentTransfer=record;
 $('rate').hidden=true;$('dismissTransfer').hidden=false;$('cancelTransfer').hidden=false;$('cancelTransfer').disabled=false;
 window.onbeforeunload=e=>{e.preventDefault();e.returnValue=''};
 openTransfer();
 try{await fn(record);record.status='done'}
 catch(e){
  record.status=e.name==='AbortError'?'cancelled':'error';
  if(record.status==='cancelled')record.detail='用户取消';
  else record.detail=e.message;
  $('task').textContent=e.name==='AbortError'?'已取消':'传输中断';
  throw e;
 }finally{
  busy=false;currentTransfer=null;record.ended=Date.now();
  $('dismissTransfer').hidden=false;$('cancelTransfer').hidden=true;window.onbeforeunload=null;
  renderTransferPanel();
 }
}
$('cancelTransfer').onclick=()=>{
 $('cancelTransfer').disabled=true;
 if(uploadControl)uploadControl.abort();
 if(downloadControl)downloadControl.abort();
};
$('dismissTransfer').onclick=()=>{$('transfer').hidden=true;renderTransferPanel()};
$('transferEntry').onclick=()=>openTransfer();
function uploadFile(p,file,token,tick,signal){
 return new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  const req=new XMLHttpRequest(),form=new FormData(),slash=p.lastIndexOf('/');
  let committing=false;
  const abort=()=>{if(!committing)req.abort();else $('task').textContent='正在保存当前文件，后续上传已停止'};
  form.append('filenames',file,p.slice(slash+1));
  req.open('POST',apiRoot+'/user/files?mkdir_parents=true&path='+enc(p.slice(0,slash)));req.setRequestHeader('Authorization',token);
  req.upload.onprogress=e=>tick(e.lengthComputable&&e.total?Math.round(file.size*e.loaded/e.total):Math.min(file.size,e.loaded));
  req.upload.onload=()=>{committing=true;$('task').textContent='正在保存 · '+file.name};
  req.onload=()=>req.status>=200&&req.status<300?resolve():reject(Error(file.name+' 上传失败（'+req.status+'）'+(req.status===403?'，没有覆盖同名文件的权限。':'')));
  req.onerror=()=>reject(Error('网络中断：'+file.name));
  req.onabort=()=>reject(new DOMException('已取消','AbortError'));
  req.onloadend=()=>signal.removeEventListener('abort',abort);
  signal.addEventListener('abort',abort,{once:true});req.send(form);
 });
}
async function upload(source,target=path){await transfer(async()=>{
 const controller=new AbortController(),signal=controller.signal;
 uploadControl=controller;
 $('rate').hidden=false;$('rate').textContent='正在准备上传';
 let bytes=0,sent=0,completed=0,total=0,count=0,started=0;
 const speed=speedSamples();
 const timer=setInterval(()=>{$('rate').textContent='上传速度 '+speed.tick(sent)},400);
 try{
  progress('准备上传',0,0,0,0);
  const entries=typeof source==='function'?await source(signal):source;signal.throwIfAborted();
  const folders=entries.filter(x=>!x.file),data=entries.filter(x=>x.file);
  total=data.reduce((n,x)=>n+x.file.size,0);count=data.length;
  for(const e of folders){
   signal.throwIfAborted();const p=join(target,e.name);
   try{await api(dirs(p),{signal})}catch(err){signal.throwIfAborted();await api(dirs(p)+'&mkdir_parents=true',{method:'POST',signal})}
  }
  for(const e of data){
   if(!started)started=performance.now();
   signal.throwIfAborted();progress('上传 · '+e.name,bytes,total,completed,count);
   await uploadFile(join(target,e.name),e.file,await auth(),loaded=>{
    sent=bytes+loaded;progress('上传 · '+e.name,sent,total,completed,count);
   },signal);
   bytes+=e.file.size;sent=bytes;completed++;
  }
  progress('上传完成',bytes,total,completed,count);
  if(currentTransfer)currentTransfer.detail=pretty(bytes)+' · '+completed+' 个文件 · 平均 '+speed.avg(bytes,started);
 }catch(err){
  if(signal.aborted){progress('已取消',bytes,total,completed,count);throw new DOMException('已取消','AbortError')}
  throw err;
 }finally{
  clearInterval(timer);uploadControl=null;$('cancelTransfer').hidden=true;$('rate').hidden=!bytes;
  if(bytes)$('rate').textContent='平均上传速度 '+speed.avg(bytes,started);
  if(!$('files').hidden)await browse(path).catch(()=>refreshCapacity());else await refreshCapacity();
 }
},'上传')}

for(const [b,i] of [['pickFiles','fileInput'],['pickDir','dirInput']]){
 $(b).onclick=()=>$(i).click();$(i).onchange=handle(async()=>{const entries=Array.from($(i).files,f=>({file:f,name:f.webkitRelativePath||f.name}));$(i).value='';if(entries.length)await upload(entries)});
}
async function walkDrop(entry,prefix,out,signal){
 signal.throwIfAborted();
 const name=prefix+safeName(entry.name);
 if(entry.isFile){out.push({name,file:await new Promise((ok,fail)=>entry.file(ok,fail))});return}
 if(!entry.isDirectory)return;
 out.push({name});const reader=entry.createReader();for(;;){const batch=await new Promise((ok,fail)=>reader.readEntries(ok,fail));if(!batch.length)break;for(const child of batch)await walkDrop(child,name+'/',out,signal)}
}
const zone=$('drop');zone.ondragover=e=>{e.preventDefault();zone.classList.add('hover')};zone.ondragleave=()=>zone.classList.remove('hover');
zone.ondrop=handle(async e=>{e.preventDefault();zone.classList.remove('hover');const target=path,entries=[];
 const files=Array.from(e.dataTransfer.files);const roots=Array.from(e.dataTransfer.items,item=>item.webkitGetAsEntry?.()).filter(Boolean);
 await upload(async signal=>{if(roots.length){for(const root of roots)await walkDrop(root,'',entries,signal)}else{for(const file of files)entries.push({name:file.name,file})}return entries},target);
});
async function downloadFileTo(job,signal,onBytes){
 const response=await api(files(job.p),{signal});
 const h=job.single||await job.dest.getFileHandle(job.e.name,{create:true});
 const writer=await h.createWritable();let wrote=0;
 try{
  const reader=response.body.getReader();
  for(;;){
   const chunk=await reader.read();if(chunk.done)break;
   await writer.write(chunk.value);wrote+=chunk.value.length;onBytes(wrote);
  }
  if(wrote!==(job.e.size||0))throw Error('文件大小变化：'+job.e.name);
  await writer.close();
 }catch(err){await writer.abort().catch(()=>{});throw err}
 return wrote;
}
async function download(source,item){await transfer(async(record)=>{
 const folder=isDir(item);
 if(folder?!window.showDirectoryPicker:!window.showSaveFilePicker) throw Error('按原目录保存请使用桌面版 Edge 或 Chrome 并通过 HTTPS 打开。也可在「更多工具」里打开 SFTPGo 原生网页下载。');
 const controller=new AbortController(),signal=controller.signal;downloadControl=controller;
 let container,single;
 if(folder){const parent=await showDirectoryPicker({mode:'readwrite'});let name=item.name;
  for(let n=1;;n++){let exists=true;try{await parent.getDirectoryHandle(name)}catch(err){if(err.name==='NotFoundError')exists=false;else if(err.name!=='TypeMismatchError')throw err}
   if(!exists)break;name=item.name+' ('+n+')'}
  container=await parent.getDirectoryHandle(name,{create:true});
 }else{single=await showSaveFilePicker({suggestedName:item.name})}
 const jobs=[];let total=0,bytes=0,n=0;
 $('transfer').hidden=false;$('task').textContent='正在统计文件';$('meter').removeAttribute('value');$('detail').textContent='';
 async function scan(p,e,dest){
  if(!isDir(e)){jobs.push({p,e,dest,single});total+=e.size||0;return}
  for(const child of await list(p,signal)){
   safeName(child.name);const d=isDir(child)?await dest.getDirectoryHandle(child.name,{create:true}):dest;
   await scan(join(p,child.name),child,d);
  }
 }
 await scan(source,item,container);
 if(!jobs.length){progress('下载完成',0,0,0,0);return}
 $('rate').hidden=false;$('rate').textContent='正在准备下载';
 let sent=0,started=0;const failed=[];const speed=speedSamples();
 const timer=setInterval(()=>{$('rate').textContent='下载速度 '+speed.tick(sent)},400);
 try{
  for(const job of jobs){
   signal.throwIfAborted();
   if(!started)started=performance.now();
   progress('下载 · '+job.e.name,bytes+sent,total,n,jobs.length);
   let wrote=0,ok=false,lastErr;
   for(let attempt=1;attempt<=3;attempt++){
    try{wrote=await downloadFileTo(job,signal,w=>{sent=w;progress('下载 · '+job.e.name,bytes+w,total,n,jobs.length)});ok=true;break}
    catch(err){
     if(err.name==='AbortError')throw err;
     lastErr=err;
     if(attempt<3){$('task').textContent='重试 · '+job.e.name+'（第 '+attempt+' 次失败）';await new Promise(r=>setTimeout(r,700*attempt))}
    }
   }
   sent=0;
   if(ok){bytes+=wrote;n++}
   else failed.push(job.e.name+'（'+(lastErr?.message||'未知错误')+'）');
  }
  if(failed.length){
   const summary=n+' / '+jobs.length+' 个文件成功，'+failed.length+' 个失败';
   progress('下载结束 · '+summary,bytes,total,n,jobs.length);
   record.detail=summary+'：'+failed.slice(0,3).join('、')+(failed.length>3?' 等':'');
   msg('部分文件下载失败：'+failed.slice(0,3).join('、')+(failed.length>3?' 等':''));
   if(!n)throw Error(summary);
  }else{
   progress('下载完成',bytes,total,n,jobs.length);
   record.detail=pretty(bytes)+' · '+n+' 个文件 · 平均 '+speed.avg(bytes,started);
  }
 }catch(err){
  if(signal.aborted){progress('已取消',bytes+sent,total,n,jobs.length);throw new DOMException('已取消','AbortError')}
  throw err;
 }finally{
  clearInterval(timer);downloadControl=null;$('cancelTransfer').hidden=true;$('rate').hidden=!bytes;
  if(bytes)$('rate').textContent='平均下载速度 '+speed.avg(bytes,started);
  renderTransferPanel();
 }
},'下载 '+item.name)}


