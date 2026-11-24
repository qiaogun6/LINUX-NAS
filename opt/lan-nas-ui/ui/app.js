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
async function api(endpoint,{method='GET',body,admin=false}={}){
  const headers={Authorization:await auth(admin)};
  if(body!==undefined) headers['Content-Type']='application/json';
  const r=await fetch(apiRoot+endpoint,{method,headers,body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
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
async function browse(target=path){
 const ticket=++page;const data=await list(target);if(ticket!==page)return;
 path=target;$('files').hidden=false;$('users').hidden=true;
 const parts=path.slice(1).split('/');$('volume').textContent=parts[0]==='public'?'公共空间 · 400 GB':'个人空间 · 60 GB';
 $('crumb').textContent=parts.slice(1).join(' / ')||'根目录';$('up').disabled=parts.length<=1;
 for(const key of ['public','private','accounts'])$(key).setAttribute('aria-current',String(key===parts[0]));
 const el=$('listing');el.replaceChildren();
 for(const item of data.sort((a,b)=>Number(isDir(b))-Number(isDir(a))||a.name.localeCompare(b.name,'zh-CN'))){
  const p=join(target,item.name);const d=isDir(item);
  const actions=[button('下载',()=>download(p,item))];
  if(username==='admin') actions.push(button('删除',async()=>{if(confirm('删除“'+item.name+'”？')){await api(d?dirs(p):files(p),{method:'DELETE'});await browse(target)}}));
  row(el,d?button(item.name,()=>browse(p),'folder'):item.name,d?'文件夹':pretty(item.size||0),actions);
 }
 if(!data.length)el.textContent='此文件夹为空';
}
async function accounts(){
 const ticket=++page;
 const members=[];for(let offset=0;;offset+=100){const group=await(await api('/users?limit=100&offset='+offset,{admin:true})).json();members.push(...group);if(group.length<100)break}
 if(ticket!==page)return;$('users').hidden=false;$('files').hidden=true;
 for(const key of ['public','private','accounts'])$(key).setAttribute('aria-current',String(key==='accounts'));
 const el=$('members');el.replaceChildren();
 for(const m of members.sort((a,b)=>a.username.localeCompare(b.username,undefined,{numeric:true}))){
  const url='/users/'+enc(m.username);
  row(el,m.username,'公共空间',[
   button('重设密码',async()=>{const pw=await ask('为 '+m.username+' 设置新密码',true);if(!pw)return;const user=await(await api(url,{admin:true})).json();user.password=pw;await api(url,{method:'PUT',body:user,admin:true});msg('密码已更新')}),
   button('删除账号',async()=>{if(confirm('删除账号 '+m.username+'？公共文件会保留。')){await api(url,{method:'DELETE',admin:true});await accounts()}})]);
 }
}
$('loginForm').onsubmit=handle(async e=>{e.preventDefault();username=$('username').value.trim();credentials=basic(username,$('password').value);tokens.clear();await auth();await browse('/public');$('password').value='';$('desk').hidden=false;$('login').hidden=true;$('identity').textContent=username;$('logout').hidden=false;for(const id of ['private','accounts'])$(id).hidden=username!=='admin'});
$('logout').onclick=()=>{if(!busy||confirm('退出将中断本页传输，继续？'))location.reload()};
$('public').onclick=handle(()=>browse('/public'));$('private').onclick=handle(()=>browse('/private'));$('accounts').onclick=handle(accounts);
$('up').onclick=handle(()=>browse(path.slice(0,path.lastIndexOf('/'))));$('reload').onclick=handle(()=>browse());
$('newDir').onclick=handle(async()=>{const name=await ask('文件夹名称');if(!name)return;await api(dirs(join(path,safeName(name))),{method:'POST'});await browse()});
$('createForm').onsubmit=handle(async e=>{e.preventDefault();const name=$('newName').value.trim();if(!/^[a-zA-Z0-9._-]{1,64}$/.test(name)||name==='admin')throw Error('请输入有效的普通账号名');await api('/users',{method:'POST',admin:true,body:{username:name,password:$('newPass').value,status:1,permissions:{'/':['list']},groups:[{name:'public-members',type:1}],home_dir:'/var/lib/lan-sftpgo/roots/common'}});$('createForm').reset();await accounts();msg('已创建 '+name)});
function progress(title,done,total,count,items){
 $('transfer').hidden=false;$('task').textContent=title;$('meter').value=total?100*done/total:(count===items?100:0);
 $('detail').textContent=pretty(done)+' / '+pretty(total)+' · '+count+' / '+items+' 个文件';
}
async function transfer(fn){
 if(busy)throw Error('请等待当前传输完成');
 busy=true;window.onbeforeunload=e=>{e.preventDefault();e.returnValue=''};
 try{await fn()}catch(e){$('task').textContent=e.name==='AbortError'?'已取消':'传输中断';throw e}finally{busy=false;window.onbeforeunload=null}
}
function uploadFile(p,file,token,tick){
 return new Promise((resolve,reject)=>{const req=new XMLHttpRequest();
 req.open('POST',apiRoot+'/user/files/upload?mkdir_parents=true&path='+enc(p));req.setRequestHeader('Authorization',token);
 req.setRequestHeader('Content-Type','application/octet-stream');req.upload.onprogress=e=>tick(e.loaded);
 req.onload=()=>req.status>=200&&req.status<300?resolve():reject(Error(file.name+' 上传失败（'+req.status+'）'+(req.status===403?'，没有覆盖同名文件的权限。':'')));
 req.onerror=()=>reject(Error('网络中断：'+file.name));req.send(file)});
}
async function upload(entries,target=path){await transfer(async()=>{
 const folders=entries.filter(x=>!x.file),data=entries.filter(x=>x.file);
 const total=data.reduce((n,x)=>n+x.file.size,0);
 let bytes=0,n=0;progress('准备上传',0,total,0,data.length);
 for(const e of folders){
  const p=join(target,e.name);try{await list(p)}catch{await api(dirs(p)+'&mkdir_parents=true',{method:'POST'})}
 }
 for(const e of data){
  const p=join(target,e.name);await uploadFile(p,e.file,await auth(),loaded=>progress('上传 · '+e.name,bytes+loaded,total,n,data.length));
  bytes+=e.file.size;n++;progress('上传中',bytes,total,n,data.length);
 }
 progress('上传完成',bytes,total,n,data.length);if(!$('files').hidden)await browse(path);
})}
for(const [b,i] of [['pickFiles','fileInput'],['pickDir','dirInput']]){
 $(b).onclick=()=>$(i).click();$(i).onchange=handle(async()=>{const entries=Array.from($(i).files,f=>({file:f,name:f.webkitRelativePath||f.name}));$(i).value='';if(entries.length)await upload(entries)});
}
async function walkDrop(entry,prefix,out){
 const name=prefix+safeName(entry.name);
 if(entry.isFile){out.push({name,file:await new Promise((ok,fail)=>entry.file(ok,fail))});return}
 if(!entry.isDirectory)return;
 out.push({name});const reader=entry.createReader();for(;;){const batch=await new Promise((ok,fail)=>reader.readEntries(ok,fail));if(!batch.length)break;for(const child of batch)await walkDrop(child,name+'/',out)}
}
const zone=$('drop');zone.ondragover=e=>{e.preventDefault();zone.classList.add('hover')};zone.ondragleave=()=>zone.classList.remove('hover');
zone.ondrop=handle(async e=>{e.preventDefault();zone.classList.remove('hover');const target=path,entries=[];
 const files=Array.from(e.dataTransfer.files);const roots=Array.from(e.dataTransfer.items,item=>item.webkitGetAsEntry?.()).filter(Boolean);
 if(roots.length){for(const root of roots)await walkDrop(root,'',entries)}else{for(const file of files)entries.push({name:file.name,file})}
 if(entries.length)await upload(entries,target);
});
async function download(source,item){await transfer(async()=>{
 const folder=isDir(item);
 if(folder?!window.showDirectoryPicker:!window.showSaveFilePicker) throw Error('按原目录保存请使用桌面版 Edge 或 Chrome 并通过 HTTPS 打开。也可以从标准文件客户端直接下载。');
 let container,single;
 if(folder){const parent=await showDirectoryPicker({mode:'readwrite'});let name=item.name;
  for(let n=1;;n++){let exists=true;try{await parent.getDirectoryHandle(name)}catch(err){if(err.name==='NotFoundError')exists=false;else if(err.name!=='TypeMismatchError')throw err}
   if(!exists)break;name=item.name+' ('+n+')'}
  container=await parent.getDirectoryHandle(name,{create:true});
 }else{single=await showSaveFilePicker({suggestedName:item.name})}
 const jobs=[];let total=0,bytes=0,n=0;
 $('transfer').hidden=false;$('task').textContent='正在统计文件';$('meter').removeAttribute('value');$('detail').textContent='';
 async function scan(p,e,dest){
  if(!isDir(e)){jobs.push({p,e,dest});total+=e.size||0;return}
  for(const child of await list(p)){
   safeName(child.name);const d=isDir(child)?await dest.getDirectoryHandle(child.name,{create:true}):dest;
   await scan(join(p,child.name),child,d);
  }
 }
 await scan(source,item,container);
 for(const job of jobs){
  const response=await api(files(job.p));
  const h=single||await job.dest.getFileHandle(job.e.name,{create:true});
  const writer=await h.createWritable();let wrote=0;
  try{const reader=response.body.getReader();for(;;){const chunk=await reader.read();if(chunk.done)break;await writer.write(chunk.value);wrote+=chunk.value.length;progress('下载 · '+job.e.name,bytes+wrote,total,n,jobs.length)}if(wrote!==(job.e.size||0))throw Error('下载期间文件大小发生变化：'+job.e.name);await writer.close()}catch(err){await writer.abort().catch(()=>{});throw err}
  bytes+=wrote;n++;
 }
 progress('下载完成',bytes,total,n,jobs.length);
})}

