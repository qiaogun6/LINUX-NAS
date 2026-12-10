'use strict';
const $ = id => document.getElementById(id);
const apiRoot = '/api/v2';
let isAdmin=false,adminPermissions=new Set();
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
  if(typeof activeTask!=='undefined'&&activeTask&&endpoint.startsWith('/user/files?')&&!endpoint.includes('nas_task='))endpoint+='&nas_task='+enc(activeTask.id);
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
function ask(label,secret=false){
 const fallback=()=>Promise.resolve(window.prompt(label,''));
 const d=$('editor');
 if(!d||typeof d.showModal!=='function')return fallback();
 $('editorCancel').onclick=()=>d.close('cancel');
 $('fieldLabel').textContent=label;$('field').type=secret?'password':'text';$('field').value='';
 return new Promise(resolve=>{
  d.returnValue='';
  d.addEventListener('close',()=>{const v=$('field').value;$('field').value='';resolve(d.returnValue==='ok'?v:null)},{once:true});
  try{d.showModal();$('field').focus()}catch{fallback().then(resolve)}
 });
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
 $('usedSpace').textContent=info?'已用 '+pretty(info.used)+(info.limited===false?' · 容量 ':' · 配额 ')+formatFree(info.total):'';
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
// 容量每 10 秒刷新，也在文件操作后刷新，以反映其他账号的写入。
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
  const temperature=contains=>{
   const value=hardwareTemp(data.temperatures,contains);
   return value.includes('°C')?value.replaceAll('°C','')+'°C':value;
  };
  const usage=(used,total)=>{
   const divisor=total>=1e12?1e12:1e9,unit=total>=1e12?'TB':'GB';
   return (used/divisor).toFixed(used<divisor?2:1)+' / '+(total/divisor).toFixed(1)+' '+unit;
  };
  const cards=[
   ['处理器占用',Number(data.cpu).toFixed(1)+'%','温度 '+temperature('coretemp')],
   ['内存占用',usage(data.memory.used,data.memory.total),'待写缓存 '+pretty(data.memory.pending_write||0)],
   ['主板温度',temperature('acpitz'),''],
  ];
  const filesystems=new Map((data.filesystems||[]).map(item=>[item.path,item]));
  for(const disk of data.disks||[]){
   const mount=(disk.mounts||[]).includes('/mnt/backup')?'/mnt/backup':(disk.mounts||[]).includes('/nas')?'/nas':(disk.mounts||[]).includes('/')?'/':'';
   if(!mount)continue;
   const item=filesystems.get(mount),label=mount==='/'?'系统盘':mount==='/nas'?'公共盘':'备份盘';
   const temp=disk.temperature===null||disk.temperature===undefined?'暂无温度':disk.temperature+'°C';
   cards.push([label+' · '+temp,item?usage(item.used,item.total):'暂无容量','读 '+pretty(disk.read_speed||0)+'/s · 写 '+pretty(disk.write_speed||0)+'/s']);
  }
  for(const [label,value,detail] of cards){
   const card=document.createElement('span');card.className='system-stat';card.title=label+'：'+value+(detail?' · '+detail:'');
   const caption=document.createElement('small'),number=document.createElement('strong'),extra=document.createElement('em');
   caption.textContent=label;number.textContent=value;extra.textContent=detail||' ';card.append(caption,number,extra);grid.append(card);
  }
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
  row.className='row'+(folder?' directory':'')+(selectedPaths.has(p)?' selected':'');
  const viewable=!folder&&previewKind(item);
  const touchDevice=window.matchMedia?.('(pointer: coarse)').matches;
  row.onclick=handle(async e=>{
   if(e.target.closest('button,input'))return;
   if(!touchDevice){check.checked=!check.checked;check.onchange();return}
   if(folder)await browse(p);else if(viewable)await openPreview(p,item);else await download(p,item);
  });
  row.ondblclick=handle(async e=>{
   if(e.target.closest('button,input'))return;
   if(folder)await browse(p);
   else if(viewable)await openPreview(p,item);
   else await download(p,item);
  });
  const check=document.createElement('input');check.type='checkbox';check.checked=selectedPaths.has(p);check.setAttribute('aria-label','选择 '+item.name);check.onchange=()=>{if(check.checked)selectedPaths.add(p);else selectedPaths.delete(p);row.classList.toggle('selected',check.checked);updateSelection()};cell(row,'select-col',check);
  cell(row,'name',folder?button(item.name,()=>browse(p),'folder'):item.name);
  const when=Date.parse(item.last_modified);
  cell(row,'modified',Number.isNaN(when)?'—':dates.format(when));
  cell(row,'kind',kind(item));sizeCell(row,item);
  const actions=document.createElement('div');actions.className='actions';
  actions.append(button('移动',()=>openMoveDialog([item],parent)));
  if(viewable)actions.append(button('预览',()=>openPreview(p,item)));
  if(isAdmin)actions.append(button('重命名',async()=>{const name=await ask('新名称');if(name===null||name===item.name)return;await api('/user/file-actions/move?path='+enc(p)+'&target='+enc(join(parent,safeName(name))),{method:'POST'});folderSizeCache.clear();await browse(parent)}));
  if(isAdmin)actions.append(button('删除',async()=>{
   if(confirm('删除“'+item.name+'”？')){if(folder){msg('正在逐层删除 '+item.name+'…');await deleteDirectoryTree(p)}else await api(files(p),{method:'DELETE'});folderSizeCache.clear();await browse(parent)}
  }));
  cell(row,'',actions);el.append(row);
 }
 updateSelection();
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
 if(target!==path)selectedPaths.clear();
 path=target;entries=data;
 for(const p of selectedPaths)if(!entries.some(e=>join(path,e.name)===p))selectedPaths.delete(p);
 const key=path.split('/')[1];$('volume').textContent=spaces[key];$('capacityLabel').textContent=spaces[key];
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
 for(const m of members.filter(m=>m.username!=='admin').sort((a,b)=>a.username.localeCompare(b.username,undefined,{numeric:true}))){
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
    isAdmin=false;adminPermissions=new Set();try{const token=await auth(true);const part=token.split('.')[1];const claims=JSON.parse(atob(part.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(part.length/4)*4,'=')));adminPermissions=new Set(claims.permissions||[]);isAdmin=true}catch{}
    await acquireSession();
    try{await browse('/public')}catch(error){await releaseSession();throw error}
    password.value='';
    $('identity').textContent=username;$('identity').title=username;
    const roots=await list('/');$('private').hidden=!roots.some(e=>e.name==='private');
    const canView=adminPermissions.has('*')||adminPermissions.has('view_users');
    $('accounts').hidden=$('auditNav').hidden=!canView;
    $('backupNav').hidden=!(adminPermissions.has('*')||(username==='admin'&&canView));
    // 普通账号修改网页用户密码；兼具管理身份的账号还需同步自己的管理密码。
    $('changePassword').hidden=false;
    $('systemStats').hidden=false;
    $('login').hidden=true;
    $('desk').hidden=false;
    $('logout').hidden=false;updateSelection();refreshHardware();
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
 if(busy)throw Error('请先完成传输再修改密码');
 const current=await ask('当前密码',true);if(current===null)return;
 const next=await ask('新密码（至少 6 个字符）',true);if(next===null)return;
 if(next.length<6)throw Error('密码至少需要 6 个字符');
 const again=await ask('再次输入新密码',true);if(again===null)return;
 if(next!==again)throw Error('两次输入的新密码不一致');
 const response=await fetch('/nas-space?password=1',{method:'POST',headers:{Authorization:await auth(),'Content-Type':'application/json'},body:JSON.stringify({current_password:current,new_password:next,admin:isAdmin})});
 const result=await response.json();if(!response.ok)throw Error(result.error||'修改密码失败');
 credentials=basic(username,next);tokens.clear();
 await auth(false);if(isAdmin)await auth(true);
 msg('密码已修改并通过重新认证，下次请使用新密码登录');
});
$('up').onclick=handle(()=>browse(path.slice(0,path.lastIndexOf('/'))));$('reload').onclick=handle(()=>browse());
 $('newDir').onclick=handle(async()=>{const name=await ask('文件夹名称');if(!name)return;await api(dirs(join(path,safeName(name))),{method:'POST'});folderSizeCache.clear();await browse()});
 $('createForm').onsubmit=handle(async e=>{e.preventDefault();const name=$('newName').value.trim();if(!/^[a-zA-Z0-9._-]{1,64}$/.test(name)||name==='admin')throw Error('请输入有效的普通账号名');await api('/users',{method:'POST',admin:true,body:{username:name,password:$('newPass').value,status:1,max_sessions:8,permissions:{'/':['list']},groups:[{name:'public-members',type:1}],home_dir:'/var/lib/lan-sftpgo/roots/common'}});$('createForm').reset();await accounts();msg('已创建 '+name)});
function uploadFile(p,file,token,tick,signal){
 return new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  const req=new XMLHttpRequest();
  let committing=false,saveTimer=null,saveStarted=0;
  const abort=()=>{if(!committing)req.abort()};
  // Send the file as an application/octet-stream body. SFTPGo streams this
  // endpoint directly to the requested path, while multipart/form-data first
  // stages the complete request in its temporary upload directory.
  const route=apiRoot+'/user/files/upload?path='+encodeURIComponent(p)+'&nas_task='+enc(activeTask.id);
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

async function upload(source,target=path){await transfer('上传',Array.isArray(source)&&source.length?source[0].name+(source.length>1?' 等 '+source.length+' 项':''):'拖入的文件',async control=>{
 activeTask.target=target;
 const {signal}=control;
 let bytes=0,sent=0,completed=0,total=0,count=0;
 const cachedDirs=new Map(),ensuredDirs=new Set();
 try{
  progress('准备上传',0,0,0,0);
  const entries=typeof source==='function'?await control.step(source):source;
  signal.throwIfAborted();
  activeTask.directoryUpload=entries.some(e=>e.name.includes('/'));
  const names=entries.map(e=>e.name.split('/')[0]);
  if(names.length&&names.every(n=>n===names[0]))activeTask.name=names[0];
  // 文件夹上传保留原始目录；不自动改变为压缩包。
  const folders=entries.filter(e=>!e.file),data=entries.filter(e=>e.file);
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
     const siblings=await resumeEntries(parent,cachedDirs,signal);
     signal.throwIfAborted();
     const existing=siblings?.get(filename);
     if(existing){
      if(!retryingUpload||isDir(existing)||existing.size!==e.file.size){
       activeTask.errors.push(e.name+'：已有同名项目；为避免覆盖已跳过，请先重命名。');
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
 signal.throwIfAborted();
 const response=await fetch('/nas-download-ticket',{method:'POST',headers:{Authorization:await auth(),'Content-Type':'application/json'},body:JSON.stringify({path:source}),signal,cache:'no-store'});
 let data={};try{data=await response.json()}catch{}
 if(!response.ok||!data.url)throw Error(data.error||'无法创建下载链接（'+response.status+'）');
 const url=new URL(data.url,location.href).href;
 // The ticket endpoint returns a normal attachment response. Navigating a
 // popup to it lets mobile browsers stream to their download manager instead
 // of buffering the complete file in a Blob first.
  if(popup&&!popup.closed)popup.location=url;
  else{
   // A few mobile Edge builds return null from window.open even when the
   // original click was trusted. Use a real navigation link as the fallback;
   // the server's attachment headers then hand the stream to the download
   // manager without buffering the whole file in JavaScript.
   const link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener';link.download=item.name;link.hidden=true;
   document.body.append(link);link.click();link.remove();
  }
 msg('已交给浏览器下载，可在浏览器下载列表查看进度；操作记录由服务器在传输结束后更新');
}

async function downloadArchive(source,item){return serverArchive([source],item.name)}
async function serverArchive(paths,name='选中文件'){
 if(busy)throw Error('请等待当前传输完成');
 if(!paths.length)throw Error('请先选择文件或文件夹');
 if(paths.length>200)throw Error('一次最多打包 200 项，可选择其上级文件夹下载');
 const response=await fetch('/nas-download-ticket',{method:'POST',headers:{Authorization:await auth(),'Content-Type':'application/json'},body:JSON.stringify({paths,name})});
 const result=await response.json();if(!response.ok)throw Error('创建压缩下载失败（'+response.status+'）');
 const a=document.createElement('a');a.href=result.url;a.download=name+'.zip';document.body.append(a);a.click();a.remove();
 msg('已交给浏览器下载；服务器直接打包为 ZIP，可在浏览器下载列表查看进度');
}
const selectedPaths=new Set();
function updateSelection(){
 const items=entries.filter(e=>selectedPaths.has(join(path,e.name)));
 $('selectionCount').textContent=items.length?'已选 '+items.length+' 项':'勾选或点击文件行以选择';
 $('downloadSelected').disabled=$('zipSelected').disabled=$('browserDownload').disabled=!items.length;
 $('moveSelected').disabled=!items.length;
 const checks=[...$('listing').querySelectorAll('input[type=checkbox]')];
 $('selectAll').checked=checks.length>0&&checks.every(c=>c.checked);
 $('selectAll').indeterminate=checks.some(c=>c.checked)&&!$('selectAll').checked;
}
$('selectAll').onchange=()=>{const checked=$('selectAll').checked;for(const c of $('listing').querySelectorAll('input[type=checkbox]')){c.checked=checked;c.onchange()}updateSelection()};
$('downloadSelected').onclick=handle(async()=>{
 const items=entries.filter(e=>selectedPaths.has(join(path,e.name)));
 if(items.length===1&&!isDir(items[0]))return download(join(path,items[0].name),items[0]);
 return download(path,{name:'选中的 '+items.length+' 项',mode:0x80000000},items);
});
$('browserDownload').onclick=handle(()=>downloadByBrowser(path,entries.filter(e=>selectedPaths.has(join(path,e.name)))));
$('zipSelected').onclick=handle(()=>serverArchive([...selectedPaths]));
// 普通浏览器下载不要求网站写入本地目录；文件夹与多项统一用 ZIP。
async function downloadByBrowser(parent,items){
 if(!items.length)throw Error('请先选择文件或文件夹');
 if(items.length!==1||isDir(items[0]))return serverArchive(items.map(e=>join(parent,e.name)),items.length===1?items[0].name:'选中文件');
 const popup=window.open('about:blank','_blank');
 try{return await downloadMobileFile(join(parent,items[0].name),items[0],{signal:new AbortController().signal},popup)}
 catch(error){if(popup&&!popup.closed)popup.close();throw error}
}
async function download(source,item,selection=null){
 const folder=isDir(item),mobileFile=!folder&&!window.showSaveFilePicker;
 if(folder&&!window.showDirectoryPicker)return serverArchive(selection?selection.map(e=>join(source,e.name)):[source],item.name);
 if(source.startsWith('/backup/'))return downloadByBrowser(source.slice(0,source.lastIndexOf('/')),[item]);
 const popup=mobileFile?window.open('about:blank','_blank'):null;
 if(mobileFile){try{return await downloadMobileFile(source,item,{signal:new AbortController().signal},popup)}catch(error){if(popup&&!popup.closed)popup.close();throw error}}
 // 在用户点击的事件中先获取本地授权，再进行网络请求，避免交互授权过期。
 let container=null,single=null;
 try{
  if(folder){const parent=await showDirectoryPicker({mode:'readwrite',startIn:'downloads'});container=selection?parent:await parent.getDirectoryHandle(item.name,{create:true})}
  else single=await showSaveFilePicker({suggestedName:item.name,startIn:'downloads'});
 }catch(error){
  if(source.startsWith(path+'/')){selectedPaths.add(source);renderList()}
  const detail=error.name==='AbortError'?'取消了选择，或浏览器拒绝了该目录的写入权限':error.message;
  throw Error('尚未开始下载：'+detail+'。可更换个人目录，或勾选文件后点击“浏览器下载”。');
 }
 await transfer('下载',item.name,async control=>{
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
     // 既有本地文件未经过校验，会完整重下；本次网络重试才使用 If-Range 续传。
     wrote=0;writer=await out.createWritable();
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
  await batch(selection?selection.map(e=>({p:join(source,e.name),e,parts:isDir(e)?[e.name]:[]})):[first],control);
 });
}


// Keep the wallpaper's focal area below the actual, responsive header.
const wallpaperHeader=document.querySelector('header');
function updateWallpaperHeader(){document.documentElement.style.setProperty('--wallpaper-top',Math.ceil(wallpaperHeader.getBoundingClientRect().height)+'px')}
new ResizeObserver(updateWallpaperHeader).observe(wallpaperHeader);updateWallpaperHeader();
window.addEventListener('pageshow',event=>{if(event.persisted&&username){acquireSession().then(startSessionHeartbeat).catch(error=>msg(error.message))}});
