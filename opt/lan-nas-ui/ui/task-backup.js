'use strict';
let backupPath='/backup/current', backupListTicket=0, backupStatusTicket=0, settingsEdited=false, backupPoll=false;
const rootNames={current:'当前副本',versions:'历史版本'};
async function backupCall(action,body){
 const headers={Authorization:await auth(true)},options={headers,cache:'no-store'};
 if(body!==undefined){headers['Content-Type']='application/json';options.method='POST';options.body=JSON.stringify(body)}
 const res=await fetch('/nas-backup/'+action,options);
 if(!res.ok){const detail=await res.json().catch(()=>({}));throw Error(detail.error||'读取或操作备份服务失败（'+res.status+'）')}
 return res.json();
}
function displayBackup(s){
 $('backupState').textContent=!s.disk?'备份硬盘未挂载':s.running?'正在备份':'备份硬盘已就绪';
 $('backupDisk').textContent=s.disk?'硬盘可用 '+pretty(s.disk.free)+' / '+pretty(s.disk.total):'';
 const legacy=s.progress,pr=s.running?s.transferProgress:s.history[0]?.progress;
 const jobOK=!s.running&&s.history[0]?.result==='success';
 $('backupProgress').hidden=!s.running&&!pr;
 const meter=$('backupMeter'),label=$('backupNumbers');meter.removeAttribute('value');
 if(s.running&&(!pr||pr.phase==='scan'))label.textContent='正在扫描源盘和备份盘，计算本次需要复制的字节…';
 else if(pr){
  if(jobOK){meter.value=100;label.textContent='上次备份完成 · 已同步 '+pretty(pr.bytes)}
  else if(pr.phase==='finalize'){meter.value=100;label.textContent='文件同步完成，正在收尾并备份账号库 · '+pretty(pr.bytes)}
  else{
   const known=pr.total>0,pc=known?Math.min(100,Math.floor(100*pr.bytes/pr.total)):0;
   if(known)meter.value=pc;
   label.textContent=(s.running?'同步中':'上次同步')+' · '+(known?pc+'% · ':'')+pretty(pr.bytes)+(known?' / 预计 '+pretty(pr.total):'')+' · '+pretty(pr.speed||0)+'/s';
  }
 }
 const fmt=t=>{const match=String(t||'').match(/(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)/);return match?match[1]+' '+match[2]:(t||'—')};
 const result=r=>r==='success'?'成功':'失败（'+r+'）';
 const last=s.history[0];
 $('backupLast').textContent=last?'上次备份'+result(last.result)+' · '+fmt(last.finished):'暂无完成记录';
 if(!s.running&&last&&legacy?.state==='done')$('backupLast').textContent+=' · 传输 '+pretty(legacy.done_bytes||0)+' · 用时 '+(legacy.elapsed||0)+' 秒';
 if(s.running&&legacy?.state==='running')label.textContent+=' · 已用 '+(legacy.elapsed||0)+' 秒'+(legacy.current?' · '+legacy.current:'');
 $('backupNext').textContent=s.enabled?'下次备份 · '+(s.timerActive?fmt(s.next):'定时器未运行'):'仅手动备份';
 if(!settingsEdited){$('backupMode').value=s.enabled?'daily':'manual';$('backupTime').value=s.time||'22:00'}
 $('backupTime').disabled=$('backupMode').value==='manual';
 $('runBackup').disabled=!s.disk||s.running;
 const history=$('backupHistory');history.replaceChildren();
 for(const job of s.history){const li=document.createElement('li');li.textContent=fmt(job.finished)+' · '+result(job.result);history.append(li)}
}
async function refreshBackupStatus(){
 const ticket=++backupStatusTicket;
 try{const s=await backupCall('status');if(ticket===backupStatusTicket)displayBackup(s)}
 catch(err){if(ticket===backupStatusTicket){$('backupState').textContent='状态读取失败';$('backupNext').textContent='';$('runBackup').disabled=true}throw err}
}
async function listBackup(target=backupPath){
 const ticket=++backupListTicket;const entries=await list(target);
 if(ticket!==backupListTicket||$('backups').hidden)return;
 backupPath=target;
 const parts=target.split('/').slice(2);
 $('backupPath').textContent=[rootNames[parts[0]],...parts.slice(1)].join(' / ');
 $('backupUp').disabled=parts.length<=1;
 $('currentCopy').setAttribute('aria-pressed',String(parts[0]==='current'));
 $('pastCopies').setAttribute('aria-pressed',String(parts[0]==='versions'));
 const table=$('backupEntries');table.replaceChildren();
 for(const item of entries.sort((a,b)=>Number(isDir(b))-Number(isDir(a))||collator.compare(a.name,b.name))){
  const folder=isDir(item),p=join(target,item.name),tr=document.createElement('tr');tr.className=folder?'row directory':'row';
  cell(tr,'name',folder?button(item.name,()=>listBackup(p),'folder'):item.name);
  const date=Date.parse(item.last_modified);
  cell(tr,'modified',Number.isNaN(date)?'—':dates.format(date));
  cell(tr,'',folder?'—':pretty(item.size||0));cell(tr,'',button('下载',()=>download(p,item)));table.append(tr);
 }
 $('backupEmpty').textContent=entries.length?'':'此目录为空';
}
$('backupNav').onclick=handle(async()=>{
 ++page;$('files').hidden=true;$('users').hidden=true;$('backups').hidden=false;
 for(const id of ['public','private','accounts','backupNav'])$(id).setAttribute('aria-current',String(id==='backupNav'));
 await Promise.all([refreshBackupStatus(),listBackup()]);
});
$('currentCopy').onclick=handle(()=>listBackup('/backup/current'));$('pastCopies').onclick=handle(()=>listBackup('/backup/versions'));
$('backupUp').onclick=handle(()=>listBackup(backupPath.slice(0,backupPath.lastIndexOf('/'))));
$('refreshBackup').onclick=handle(()=>Promise.all([refreshBackupStatus(),listBackup()]));
$('backupSettings').oninput=()=>{settingsEdited=true;$('backupTime').disabled=$('backupMode').value==='manual'};
$('backupSettings').onsubmit=handle(async e=>{
 e.preventDefault();const btn=e.submitter;if(btn)btn.disabled=true;
 try{const s=await backupCall('schedule',{enabled:$('backupMode').value==='daily',time:$('backupTime').value||'22:00'});
 ++backupStatusTicket;settingsEdited=false;displayBackup(s);msg('备份计划已保存')}finally{if(btn)btn.disabled=false}
});
$('runBackup').onclick=handle(async()=>{
 $('runBackup').disabled=true;
 try{const s=await backupCall('run',{});++backupStatusTicket;displayBackup(s);msg('已提交立即备份任务');await refreshBackupStatus()}
 catch(err){await refreshBackupStatus().catch(()=>{});throw err}
});
setInterval(async()=>{
 if(document.hidden||$('backups').hidden||backupPoll)return;
 backupPoll=true;try{await refreshBackupStatus()}catch{}finally{backupPoll=false}
},1500);

