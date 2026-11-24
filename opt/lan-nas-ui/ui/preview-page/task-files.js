'use strict';
const $ = id => document.getElementById(id);
const apiRoot = '/api/v2';
let credentials = '', username = '', path = '/public', busy = false, page = 0;
const tokens = new Map();
let sessionId = '', sessionTimer = null, sessionRequestBusy = false;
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
async function sessionCall(action, extra={}){
 const token=await auth(false),body=JSON.stringify({action,session:sessionId,...extra});
 const response=await fetch('/nas-session',{method:'POST',headers:{Authorization:token,'Content-Type':'application/json'},body,cache:'no-store'});
 let data={};try{data=await response.json()}catch{}
 if(!response.ok)throw Object.assign(Error(data.error||'登录状态更新失败。'),{status:response.status});
 return data;
}
async function acquireSession(){
 const previous=sessionId;
 sessionId='';
 const response=await fetch('/nas-session',{method:'POST',headers:{Authorization:await auth(false),'Content-Type':'application/json'},body:JSON.stringify({action:'acquire',session:previous}),cache:'no-store'});
 let data={};try{data=await response.json()}catch{}
 if(!response.ok)throw Object.assign(Error(data.error||'账号已被登录，请等待原登录退出。'),{status:response.status});
 sessionId=data.session||'';
}
async function heartbeatSession(){
 if(!sessionId||sessionRequestBusy)return;
 sessionRequestBusy=true;
 try{
  const task=typeof activeTask!=='undefined'?activeTask:null;
  const running=task&&task.state==='进行中';
  const operation=running?(task.kind==='上传'?'upload':task.kind==='下载'?'download':''):'';
  await sessionCall('heartbeat',{
   activity:running?task.state:(document.hidden?'后台':'空闲'),
   operation,
   path:running?(task.currentPath||task.name):'',
   bytes:running?task.done:0,
   total:running?task.total:0,
   speed:running?task.speed||0:0,
  });
 }catch(error){
  if(error.status===409){sessionId='';clearInterval(sessionTimer);sessionTimer=null;msg(error.message)}
 }finally{sessionRequestBusy=false}
}
function startSessionHeartbeat(){
 clearInterval(sessionTimer);sessionTimer=setInterval(heartbeatSession,10000);heartbeatSession();
}
async function releaseSession(){
 if(!sessionId)return;
 const current=sessionId;sessionId='';clearInterval(sessionTimer);sessionTimer=null;
 try{await fetch('/nas-session',{method:'POST',headers:{Authorization:await auth(false),'Content-Type':'application/json'},body:JSON.stringify({action:'release',session:current}),keepalive:true,cache:'no-store'})}catch{}
}
window.addEventListener('pagehide',()=>{
 if(!sessionId)return;
 const token=tokens.get(false)?.value;if(!token)return;
 fetch('/nas-session',{method:'POST',headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify({action:'release',session:sessionId}),keepalive:true,cache:'no-store'}).catch(()=>{});
 sessionId='';
});
document.addEventListener('visibilitychange',()=>{if(sessionId)heartbeatSession()});
async function api(endpoint,{method='GET',body,admin=false,signal,extraHeaders={},renew=true}={}){
  const headers={...extraHeaders,Authorization:await auth(admin)};
  if(body!==undefined) headers['Content-Type']='application/json';
  const r=await fetch(apiRoot+endpoint,{method,headers,signal,body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
  if(r.status===401&&method==='GET'&&renew){tokens.delete(admin);return api(endpoint,{method,admin,signal,extraHeaders,renew:false})}
  if(!r.ok){
    const error=await r.text(); let reason=''; try{const j=JSON.parse(error);reason=j.error||j.message||''}catch{}
    const conflict=endpoint.includes('changepwd')?'当前密码不正确，或新密码不符合要求':'名称已存在';
    throw Object.assign(Error(({403:'权限不足，或目标已存在',404:'找不到目标',409:conflict,413:'空间配额不足或文件过大'}[r.status]||'请求失败')+'（'+r.status+'）'+(reason?' · '+reason:'')),{status:r.status});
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
function ask(label,secret=false,value=''){
 const d=$('editor');$('fieldLabel').textContent=label;$('field').type=secret?'password':'text';$('field').value=value;
 return new Promise(resolve=>{d.returnValue='';d.addEventListener('close',()=>{const v=$('field').value;$('field').value='';resolve(d.returnValue==='ok'?v:null)},{once:true});d.showModal();$('field').select()});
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
 $('usedSpace').textContent=info?'已用 '+pretty(info.used)+' · 配额 '+formatFree(info.total):'';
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
// Hardware telemetry is intentionally refreshed every second. Capacity only
// changes after a file operation, so polling it once per second needlessly
// repeats an upstream directory listing and quota database query while a
// large upload is writing to the HDD.
setInterval(()=>{if(!document.hidden&&!$('desk').hidden)refreshCapacity()},10000);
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
let hardwarePending=false;
function hardwareTemp(chip,contains){
 const values=[];for(const [name,items] of Object.entries(chip||{}))if(name.toLowerCase().includes(contains))for(const item of items||[])if(Number.isFinite(item.value))values.push(item.value+'°C');
 return values.join(' / ')||'暂无数据';
}
async function refreshHardware(){
 if(!username||hardwarePending||document.hidden||$('systemStats').hidden)return;
 hardwarePending=true;
 try{
  const token=await auth(),response=await fetch('/nas-hardware',{headers:{Authorization:token},cache:'no-store'});
  if(!response.ok)throw Error('设备状态读取失败');
  const data=await response.json(),grid=$('systemStatsGrid');grid.replaceChildren();
  const cards=[
   ['处理器占用',Number(data.cpu).toFixed(1)+'%'],
   ['内存占用',pretty(data.memory.used)+' / '+pretty(data.memory.total)],
   ['待写入缓存',pretty(data.memory.pending_write||0)],
   ['处理器温度',hardwareTemp(data.temperatures,'coretemp')],
   ['主板温度',hardwareTemp(data.temperatures,'acpitz')],
  ];
  const filesystems=new Map((data.filesystems||[]).map(item=>[item.path,item]));
  for(const disk of data.disks||[]){
   const path=(disk.mounts||[]).includes('/mnt/backup')?'/mnt/backup':(disk.mounts||[]).includes('/nas')?'/nas':(disk.mounts||[]).includes('/')?'/':'';
   if(!path)continue;
   const item=filesystems.get(path),label=path==='/'?'系统盘':path==='/nas'?'公共盘':'备份盘';
   const temperature=disk.temperature===null||disk.temperature===undefined?'暂无温度':disk.temperature+'°C';
   cards.push([label+' · '+temperature,item?pretty(item.used)+' / '+pretty(item.total):'暂无容量','读 '+pretty(disk.read_speed||0)+'/s · 写 '+pretty(disk.write_speed||0)+'/s']);
  }
  for(const [label,value,io] of cards){const card=document.createElement('span');card.className='system-stat';card.innerHTML='<small></small><strong></strong>'+(io?'<em></em>':'');card.querySelector('small').textContent=label;card.querySelector('strong').textContent=value;if(io)card.querySelector('em').textContent=io;grid.append(card)}
 }catch(error){$('systemStatsGrid').textContent=error.message}
 finally{hardwarePending=false}
}
setInterval(refreshHardware,1000);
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
const folderSizeCache=new Map();
async function updateFolderSizes(target,items,render){
 sizeLookup?.abort();
 if(!items.some(isDir))return;
 const cached=folderSizeCache.get(target);
 if(cached&&Date.now()-cached.at<30000){
  for(const item of items)if(isDir(item))item.directoryBytes=Number.isFinite(cached.sizes[item.name])?cached.sizes[item.name]:null;
  render();return;
 }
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
 if(sizes)folderSizeCache.set(target,{at:Date.now(),sizes});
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
  const viewable=!folder&&previewKind(item);
  const touchDevice=window.matchMedia?.('(pointer: coarse)').matches;
  row.onclick=handle(async e=>{
   el.querySelector('.selected')?.classList.remove('selected');row.classList.add('selected');
   if(e.target.closest('button')||!touchDevice)return;
   if(folder)await browse(p);else if(viewable)await openPreview(p,item);else await download(p,item);
  });
  row.ondblclick=handle(async e=>{
   if(e.target.closest('button'))return;
   if(folder)await browse(p);
   else if(viewable)await openPreview(p,item);
   else await download(p,item);
  });
  cell(row,'name',folder?button(item.name,()=>browse(p),'folder'):item.name);
  const when=Date.parse(item.last_modified);
  cell(row,'modified',Number.isNaN(when)?'—':dates.format(when));
  cell(row,'kind',kind(item));sizeCell(row,item);
  const actions=document.createElement('div');actions.className='actions';
  if(viewable)actions.append(button('预览',()=>openPreview(p,item)));
  if(folder)actions.append(button('压缩下载',()=>downloadArchive(p,item)));
  actions.append(button('下载',()=>download(p,item)));
  if(username==='admin')actions.append(button('移动',()=>moveEntry(p,item)));
  if(username==='admin')actions.append(button('重命名',()=>renameEntry(p,item)));
  if(username==='admin')actions.append(button('删除',async()=>{
   if(confirm('删除“'+item.name+'”？')){if(folder){msg('正在逐层删除 '+item.name+'…');await deleteDirectoryTree(p)}else await api(files(p),{method:'DELETE'});folderSizeCache.clear();await browse(parent)}
  }));
  cell(row,'',actions);el.append(row);
 }
 $('count').textContent=needle?filtered.length+' / '+entries.length+' 项':entries.length+' 项';
 $('empty').hidden=filtered.length>0;$('empty').textContent=needle?'没有匹配的项目':'此文件夹为空';
}
async function deleteDirectoryTree(target){
 for(;;){
  let children;
  try{children=await list(target)}catch(error){if(error.status===404)return;throw error}
  if(!children.length)break;
  for(let offset=0;offset<children.length;offset+=6){
   const batch=children.slice(offset,offset+6);
   await Promise.all(batch.map(async child=>{
    const childPath=join(target,child.name);
    if(isDir(child))await deleteDirectoryTree(childPath);else await api(files(childPath),{method:'DELETE'});
   }));
  }
 }
 try{await api(dirs(target),{method:'DELETE'})}catch(error){if(error.status!==404)throw error}
}
function pickMoveTarget(itemName,source){
 return new Promise(resolve=>{
  const dialog=document.createElement('dialog');
  const title=document.createElement('h3');title.textContent='移动「'+itemName+'」到…';
  const nav=document.createElement('div');nav.className='actions';
  const where=document.createElement('p');where.style.color='#456269';where.style.fontSize='14px';where.style.margin='10px 0';
  const listBox=document.createElement('div');listBox.style.maxHeight='280px';listBox.style.overflow='auto';listBox.style.border='1px solid #e3e9e9';listBox.style.borderRadius='8px';listBox.style.padding='4px 10px';
  const foot=document.createElement('div');foot.className='actions';foot.style.justifyContent='flex-end';foot.style.marginTop='12px';
  let current=source.slice(0,source.lastIndexOf('/'))||'/';
  const confirm=button('移动到这里',()=>{
   const dest=join(current,itemName);
   dialog.close(dest);
  },'primary');
  foot.append(button('取消',()=>dialog.close('')),confirm);
  async function render(){
   const dest=join(current,itemName);
   const blocked=dest===source?'已经在这个目录下':dest.startsWith(source+'/')?'不能移动到它自己的子目录里':'';
   confirm.disabled=!!blocked;
   where.textContent='目标位置：'+dest+(blocked?'（'+blocked+'）':'');
   listBox.replaceChildren();
   let entries;
   try{entries=await list(current)}
   catch(err){listBox.textContent='无法读取此目录（'+(err.message||err.status)+'）';return}
   const dirs=entries.filter(isDir).sort((a,b)=>collator.compare(a.name,b.name));
   if(!dirs.length){listBox.textContent='此目录下没有子文件夹';return}
   for(const item of dirs)listBox.append(button(item.name,()=>{current=join(current,item.name);render()},'folder'));
  }
  nav.append(button('上一级',()=>{current=current.slice(0,current.lastIndexOf('/'))||'/';render()}),
    button('根目录',()=>{current='/';render()}),
    button('公共空间',()=>{current='/public';render()}),
    button('个人空间',()=>{current='/private';render()}));
  dialog.append(title,nav,where,listBox,foot);
  dialog.addEventListener('close',()=>{resolve(dialog.returnValue||null);dialog.remove()});
  document.body.append(dialog);
  dialog.showModal();render();
 });
}
async function moveEntry(source,item){
 const target=await pickMoveTarget(item.name,source);
 if(!target)return;
 await api('/user/file-actions/move?path='+enc(source)+'&target='+enc(target),{method:'POST'});
 folderSizeCache.clear();
 await browse();
 msg('已移动「'+item.name+'」到 '+target);
}
async function renameEntry(source,item){
 const raw=await ask('新名称',false,item.name);
 if(raw===null)return;
 const name=safeName(raw.trim());
 if(name===item.name)return;
 const parent=source.slice(0,source.lastIndexOf('/'))||'/';
 await api('/user/file-actions/move?path='+enc(source)+'&target='+enc(join(parent,name)),{method:'POST'});
 folderSizeCache.clear();
 await browse();
 msg('已重命名为「'+name+'」');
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
  const passwordState=m.has_password===false?'未设置':'已设置';
  const changed=m.last_password_change?dates.format(new Date(m.last_password_change)):'修改时间不可用';
  row(el,m.username,passwordState+' · '+changed,[
   button('重设密码',async()=>{const pw=await ask('为 '+m.username+' 设置新密码',true);if(!pw)return;if(pw.length<6)throw Error('密码至少需要 6 个字符');const user=await(await api(url,{admin:true})).json();user.password=pw;await api(url,{method:'PUT',body:user,admin:true});await accounts();msg('密码已更新')}),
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
    await acquireSession();
    try{await browse('/public')}catch(error){await releaseSession();throw error}
    password.value='';
    $('identity').textContent=username;
    for(const id of ['private','accounts','backupNav','auditNav'])$(id).hidden=username!=='admin';
    $('changePassword').hidden=username==='admin';
    $('systemStats').hidden=false;
    $('login').hidden=true;
    $('desk').hidden=false;
    $('logout').hidden=false;
    startSessionHeartbeat();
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
$('logout').onclick=async()=>{if(!busy||confirm('退出将中断本页传输，继续？')){await releaseSession();try{sessionStorage.removeItem(historyKey())}catch{}location.reload()}};
$('systemStatsReload').onclick=handle(refreshHardware);
$('public').onclick=handle(()=>browse('/public'));$('private').onclick=handle(()=>browse('/private'));$('accounts').onclick=handle(accounts);
$('changePassword').onclick=handle(async()=>{
 const current=await ask('当前密码',true);if(!current)return;
 const next=await ask('新密码（至少 6 个字符）',true);if(!next)return;
 if(next.length<6)throw Error('密码至少需要 6 个字符');
 const confirmPassword=await ask('再次输入新密码',true);if(!confirmPassword)return;
 if(next!==confirmPassword)throw Error('两次输入的新密码不一致');
 await api('/user/changepwd',{method:'PUT',body:{current_password:current,new_password:next}});
 credentials=basic(username,next);tokens.clear();await auth(false);await heartbeatSession();msg('密码已修改');
});
$('up').onclick=handle(()=>browse(path.slice(0,path.lastIndexOf('/'))));$('reload').onclick=handle(()=>browse());
 $('newDir').onclick=handle(async()=>{const name=await ask('文件夹名称');if(!name)return;await api(dirs(join(path,safeName(name))),{method:'POST'});folderSizeCache.clear();await browse()});
 $('createForm').onsubmit=handle(async e=>{e.preventDefault();const name=$('newName').value.trim();if(!/^[a-zA-Z0-9._-]{1,64}$/.test(name)||name==='admin')throw Error('请输入有效的普通账号名');await api('/users',{method:'POST',admin:true,body:{username:name,password:$('newPass').value,status:1,max_sessions:1,permissions:{'/':['list']},groups:[{name:'public-members',type:1}],home_dir:'/var/lib/lan-sftpgo/roots/common'}});$('createForm').reset();await accounts();msg('已创建 '+name)});
function uploadFile(p,file,token,tick,signal){
 return new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  const req=new XMLHttpRequest();
  let committing=false,saveTimer=null,saveStarted=0;
  const abort=()=>{if(!committing)req.abort()};
  // Send the file as an application/octet-stream body. SFTPGo streams this
  // endpoint directly to the requested path, while multipart/form-data first
  // stages the complete request in its temporary upload directory.
  const route=apiRoot+'/user/files/upload?path='+encodeURIComponent(p);
  req.open('POST',route);req.setRequestHeader('Authorization',token);
  req.setRequestHeader('Content-Type',file.type||'application/octet-stream');
  req.upload.onprogress=e=>{
   const loaded=e.lengthComputable&&e.total?Math.round(file.size*e.loaded/e.total):Math.min(file.size,e.loaded);
   // Browser upload progress reaches 100% when the request body has left the
   // browser. Keep one byte for the server-side save/close response so the
   // bar does not claim completion while the HDD is still committing data.
   tick(file.size>1?Math.min(file.size-1,loaded):loaded);
  };
  req.upload.onload=()=>{committing=true;saveStarted=performance.now();activeTask.speed=0;$('task').textContent='正在保存到硬盘 · '+file.name;$('rate').textContent='等待 NAS 完成保存';saveTimer=setInterval(()=>{$('task').textContent='正在保存到硬盘 · '+file.name+' · 已等待 '+((performance.now()-saveStarted)/1000).toFixed(1)+' 秒'},500)};
  req.onload=()=>{
   if(saveTimer){clearInterval(saveTimer);saveTimer=null}
   if(req.status>=200&&req.status<300){tick(file.size);resolve();return}
   const message={403:'服务器拒绝写入',409:'同名文件冲突',413:'配额不足或文件过大'}[req.status]||'上传失败';
   reject(Object.assign(Error(message+'（'+req.status+'）'),{status:req.status}));
  };
  req.onerror=()=>reject(Error('网络中断：'+file.name));
  req.onabort=()=>reject(new DOMException('已取消','AbortError'));
  req.onloadend=()=>{if(saveTimer){clearInterval(saveTimer);saveTimer=null}signal.removeEventListener('abort',abort)};
  signal.addEventListener('abort',abort,{once:true});req.send(file);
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

function tarField(value,length){
 const bytes=new Uint8Array(length),encoded=new TextEncoder().encode(String(value));
 bytes.set(encoded.slice(0,length-1));return bytes;
}
function tarNumber(value,length){
 const text=Math.max(0,value).toString(8).padStart(length-1,'0');
 return tarField(text+'\0',length);
}
function tarHeader(name,size,directory=false){
 const header=new Uint8Array(512);header.set(tarField(name+(directory&&!name.endsWith('/')?'/':''),100),0);header.set(tarNumber(directory?0o755:0o644,8),100);header.set(tarNumber(0,8),108);header.set(tarNumber(0,8),116);header.set(tarNumber(size,12),124);header.set(tarNumber(Math.floor(Date.now()/1000),12),136);header.fill(32,148,156);header[156]=directory?53:48;header.set(tarField('ustar\0',6),257);header.set(tarField('00',2),263);let sum=0;for(const byte of header)sum+=byte;header.set(tarField(sum.toString(8).padStart(6,'0')+'\0',8),148);return header;
}
async function createTarGz(entries,signal){
 if(!window.CompressionStream)throw Error('当前浏览器不支持 tar.gz 压缩，请使用新版 Edge 或 Chrome。');
 const stream=new CompressionStream('gzip'),writer=stream.writable.getWriter(),output=new Response(stream.readable).blob();
 for(const entry of entries){
  signal.throwIfAborted();const name=entry.name||'';
  if(!entry.file){await writer.write(tarHeader(name,0,true));continue}
  await writer.write(tarHeader(name,entry.file.size,false));
  const reader=entry.file.stream().getReader();for(;;){const part=await reader.read();if(part.done)break;signal.throwIfAborted();await writer.write(part.value)}
  const padding=(512-entry.file.size%512)%512;if(padding)await writer.write(new Uint8Array(padding));
 }
 await writer.write(new Uint8Array(1024));await writer.close();return new File([await output],'archive.tar.gz',{type:'application/gzip'});
}

function buildUploadTree(entries){
 const root={path:'',files:[],children:new Map()};
 const nodeFor=(parts)=>{let node=root,current='';for(const part of parts){current=current?current+'/'+part:part;if(!node.children.has(part))node.children.set(part,{path:current,files:[],children:new Map()});node=node.children.get(part)}return node};
 for(const entry of entries){const parts=entry.name.split('/').filter(Boolean);if(!parts.length)continue;if(entry.file){nodeFor(parts.slice(0,-1)).files.push(entry)}else nodeFor(parts)}
 return root;
}
function planUploadPackages(entries){
 const root=buildUploadTree(entries),selected=new Map(),largeLimit=1024*1024*1024;
 function walk(node){
  let count=node.files.filter(e=>e.file.size<=largeLimit).length,total=0,hasPackage=false;
  for(const file of node.files)total+=file.file.size;
  for(const child of node.children.values()){const info=walk(child);count+=info.count;total+=info.total;hasPackage=hasPackage||info.hasPackage}
  if(node.path&&count>=200&&!hasPackage){selected.set(node.path,{path:node.path,files:[],count,total});return {count,total,hasPackage:true}}
  return {count,total,hasPackage};
 }
 walk(root);
 const smallEntries=[],packaged=new Set();
 for(const entry of entries){
  if(!entry.file){smallEntries.push(entry);continue}
  const packagePath=[...selected.keys()].find(path=>entry.name.startsWith(path+'/')&&entry.file.size<=largeLimit);
  if(packagePath){selected.get(packagePath).files.push({name:entry.name.slice(packagePath.length+1),file:entry.file});packaged.add(entry.name);}
  else smallEntries.push(entry);
 }
 for(const pkg of selected.values()){const archiveName=pkg.path+'.tar.gz';smallEntries.push({name:archiveName,file:null,packageEntries:pkg.files,packageSize:pkg.total});}
 return smallEntries;
}

async function upload(source,target=path){await transfer('上传',Array.isArray(source)&&source.length?source[0].name+(source.length>1?' 等 '+source.length+' 项':''):'拖入的文件',async control=>{
 activeTask.target=target;
 const {signal}=control;
 let bytes=0,sent=0,completed=0,total=0,count=0;
 const cachedDirs=new Map(),ensuredDirs=new Set();
 try{
  progress('准备上传',0,0,0,0);
  const entries=typeof source==='function'?await control.step(source):source;
  signal.throwIfAborted();
  const sourceData=entries.filter(x=>x.file);
  let planned=entries;
  if(sourceData.length>=200&&window.CompressionStream&&confirm('检测到大量文件，系统会按子文件夹分别判断，只压缩文件数达到 200 个且没有更深层压缩的子文件夹。是否继续？')){
   $('task').textContent='正在分析子文件夹…';planned=planUploadPackages(entries);
  }
  const prepared=[];
  for(const entry of planned){
   if(entry.packageEntries){$('task').textContent='正在压缩 '+entry.name+'…';prepared.push({name:entry.name,file:await createTarGz(entry.packageEntries,signal)})}
   else prepared.push(entry);
  }
  const folders2=prepared.filter(x=>!x.file),data2=prepared.filter(x=>x.file);
  const checkExisting=retryingUpload||username!=='admin'||folders2.length>0||data2.some(item=>item.name.includes('/'));
  const folders=folders2,data=data2;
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
     if(!ensuredDirs.has(parent)){
      try{await api(dirs(parent),{signal})}
      catch(err){
       signal.throwIfAborted();
       if(err.status!==404)throw err;
       await api(dirs(parent)+'&mkdir_parents=true',{method:'POST',signal});
      }
      ensuredDirs.add(parent);
     }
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
 folderSizeCache.clear();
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
async function downloadMobileFile(source,item,control,popup){
 const {signal}=control;
 const response=await api(files(source),{signal});
 const total=item.size||Number(response.headers.get('Content-Length'))||0;
 const reader=response.body?.getReader();
 const chunks=[];let done=0;
 if(reader){
  for(;;){
   signal.throwIfAborted();
   const part=await reader.read();if(part.done)break;
   chunks.push(part.value);done+=part.value.byteLength;activeTask.addBytes(part.value.byteLength);
   progress('下载 · '+item.name,done,total,0,1);
  }
  reader.releaseLock();
 }else{const blob=await response.blob();chunks.push(blob);done=blob.size;activeTask.addBytes(done)}
 const blob=new Blob(chunks,{type:response.headers.get('Content-Type')||'application/octet-stream'});
 const url=URL.createObjectURL(blob);
 if(popup&&!popup.closed)popup.location=url;
 else{
  const link=document.createElement('a');link.href=url;link.download=item.name;link.rel='noopener';link.hidden=true;
  document.body.append(link);link.click();link.remove();
 }
 setTimeout(()=>URL.revokeObjectURL(url),60000);
 progress('下载完成',done,total,1,1);
}

// Chromium refuses to create .dll/.sys/.lnk files through getFileHandle
// ("Name is not allowed") — a write-blocklist for dangerous extensions. Those
// files are packed into one tar.gz the user extracts locally instead.
const isBlockedLocalName=err=>!!err&&/Name is not allowed/.test(err.message||'');
async function openLocalFile(parent,name){
 try{return await parent.getFileHandle(name,{create:true})}
 catch(err){if(!isBlockedLocalName(err))throw err;return null}
}
async function streamTarGz(jobs,sink,control,label,total){
 const stream=new CompressionStream('gzip'),writer=stream.writable.getWriter();
 const pipe=sink?stream.readable.pipeTo(sink):new Response(stream.readable).blob();
 try{
  let done=0;
  for(const job of jobs){
   const response=await control.step(async signal=>api(files(job.remote),{signal}));await writer.write(tarHeader(job.name,job.size,false));
   const reader=response.body.getReader();for(;;){const part=await reader.read();if(part.done)break;await writer.write(part.value);done+=part.value.byteLength;activeTask.addBytes(part.value.byteLength);progress(label+' · '+job.name,done,total,0,jobs.length)}
   const padding=(512-job.size%512)%512;if(padding)await writer.write(new Uint8Array(padding));
  }
  await writer.write(new Uint8Array(1024));await writer.close();
  if(sink){await pipe;return {done}}
  return {done,blob:await pipe};
 }catch(err){await writer.abort().catch(()=>{});await pipe.catch(()=>{});throw err}
}
function notifyBlocked(archiveName,destLabel,entries){
 return new Promise(resolve=>{
  const dialog=document.createElement('dialog');
  const title=document.createElement('h3');
  title.textContent='有 '+entries.length+' 个文件被浏览器拦截，已打包下载';
  const body=document.createElement('div');body.style.lineHeight='1.9';
  const lines=[
   '浏览器安全策略不允许网页直接写入 .dll / .sys / .lnk 文件，这些文件已压缩为：',
   '　'+archiveName+'（已保存到「'+destLabel+'」文件夹）',
   '请把压缩包解压到当前文件夹，文件会按原来的目录位置自动归位，之后即可正常运行：',
   '1. 在「'+destLabel+'」中右键该压缩包 →「全部解压缩」（或用 7-Zip / WinRAR）',
   '2. 解压目标选择“当前文件夹”，提示覆盖时选「替换」',
   '包含文件：'+entries.slice(0,6).map(e=>e.name).join('、')+(entries.length>6?' 等 '+entries.length+' 个':''),
  ];
  for(const line of lines){const p=document.createElement('p');p.textContent=line;p.style.margin='6px 0';body.append(p)}
  const foot=document.createElement('div');foot.className='actions';foot.style.justifyContent='flex-end';foot.style.marginTop='12px';
  foot.append(button('我知道了',()=>dialog.close('ok'),'primary'));
  dialog.append(title,body,foot);
  dialog.addEventListener('close',()=>{resolve();dialog.remove()});
  document.body.append(dialog);
  dialog.showModal();
 });
}
async function downloadArchive(source,item){
 await transfer('下载',item.name+'.tar.gz',async control=>{
  const jobs=[];let total=0;
  async function scan(parent,relative){
   const children=await control.step(async signal=>(await api(dirs(parent),{signal})).json());
   for(const child of children){
    const remote=join(parent,child.name),name=join(relative,child.name);
    if(isDir(child))await scan(remote,name);else{jobs.push({remote,name,size:child.size||0});total+=child.size||0}
   }
  }
  await scan(source,item.name);progress('准备压缩下载',0,total,0,jobs.length);
  // Stream straight to the chosen folder: building the archive in memory
  // crashed on large folders, and the blob download link renamed retries to
  // "name (1)" which forced a fresh start.
  let parent=null,sink=null;
  if(window.showDirectoryPicker){
   parent=await showDirectoryPicker({mode:'readwrite'});
   sink=await (await parent.getFileHandle(item.name+'.tar.gz',{create:true})).createWritable();
  }
  const result=await streamTarGz(jobs,sink,control,'压缩下载',total);
  if(result.blob){
   const url=URL.createObjectURL(result.blob),link=document.createElement('a');link.href=url;link.download=item.name+'.tar.gz';link.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  progress('下载完成',result.done,total,jobs.length,jobs.length);
 });
}

async function download(source,item){
 const folder=isDir(item),mobileFile=!folder&&!window.showDirectoryPicker;
 const popup=mobileFile?window.open('about:blank','_blank'):null;
 await transfer('下载',item.name,async control=>{
  if(folder&&!window.showDirectoryPicker)throw Error('手机端暂不支持整文件夹下载，请打开文件夹后逐个下载文件。');
  if(mobileFile){await downloadMobileFile(source,item,control,popup);return}
  let container=null,single=null,dropTarget=null,destLabel='';
  const parent=await showDirectoryPicker({mode:'readwrite'});
  if(folder){
   // Reuse the selected folder so a retry can find files already written by
   // the previous attempt. A new "(1)" folder would defeat resume.
   container=await parent.getDirectoryHandle(item.name,{create:true});
   dropTarget=container;destLabel=parent.name+'/'+item.name;
  }else{
   // Write under the original name inside the chosen folder so a retry finds
   // the previous attempt's file and resumes, instead of the save dialog
   // renaming the target to "name (1)" and forcing a fresh download.
   single=await openLocalFile(parent,item.name);
   dropTarget=parent;destLabel=parent.name;
  }
  const first={p:source,e:item,parts:[]};
  async function batch(seeds,control){
   const {signal}=control;signal.throwIfAborted();
   const jobs=[],failed=[],blocked=[],cache=new Map([['',container]]);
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
     const out=single||await openLocalFile(container?await directory(job.parts):dropTarget,job.e.name);
     if(!out){
      // Blocked name (.dll/.sys/.lnk): collect and pack into one tar.gz at the
      // end — extracting it locally writes the original names unrestricted.
      blocked.push({remote:job.p,name:[...job.parts,job.e.name].join('/'),size});
      continue;
     }
     try{wrote=(await out.getFile()).size}catch(error){if(error.name!=='NotFoundError')throw error}
     if(wrote>size){wrote=0;writer=await out.createWritable()}
     else if(wrote===size){done+=size;completed++;progress('跳过已完成 · '+job.e.name,done,total,completed,jobs.length);continue}
     else{writer=await out.createWritable({keepExistingData:true});await writer.seek(wrote)}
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
   if(blocked.length){
    const archiveName=folder?'受阻文件-解压到本文件夹.tar.gz':item.name+'.tar.gz';
    const blockedBytes=blocked.reduce((n,j)=>n+j.size,0);
    progress('打包浏览器拦截的文件',done,total,completed,jobs.length);
    const sink=await (await dropTarget.getFileHandle(archiveName,{create:true})).createWritable();
    await streamTarGz(blocked,sink,control,'打包受阻文件',blockedBytes);
    done+=blockedBytes;completed+=blocked.length;
    progress('打包完成',done,total,completed,jobs.length);
    await notifyBlocked(archiveName,destLabel,blocked);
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

