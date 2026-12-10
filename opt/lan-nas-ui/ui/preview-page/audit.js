'use strict';
const auditDates=new Intl.DateTimeFormat('zh-CN',{
 year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',
 hourCycle:'h23',timeZone:'Asia/Shanghai',
});
const auditLabels={login:'登录',upload:'上传',download:'下载'};
let auditTicket=0,auditPage=0,auditCursors=[null],auditNext=null;
let onlineTicket=0,onlineTimer=null,onlinePending=false;

async function readAudit(params){
 const url='/nas-space?'+params;
 const read=Authorization=>fetch(url,{headers:{Authorization},cache:'no-store'});
 const authorization=await auth(true);
 let response=await read(authorization);
 if(response.status===401){
  if(tokens.get(true)?.value===authorization)tokens.delete(true);
  response=await read(await auth(true));
 }
 if(!response.ok)throw Error('操作记录读取失败（'+response.status+'）');
 return response.json();
}

async function readOnline(){
 const read=Authorization=>fetch('/nas-session?view=1',{headers:{Authorization},cache:'no-store'});
 const authorization=await auth(true);
 let response=await read(authorization);
 if(response.status===401){
  if(tokens.get(true)?.value===authorization)tokens.delete(true);
  response=await read(await auth(true));
 }
 if(!response.ok)throw Error('在线状态读取失败（'+response.status+'）');
 return response.json();
}

function renderOnline(data){
 const rows=$('onlineRows');rows.replaceChildren();
 const online=(data.online||[]).sort((a,b)=>collator.compare(a.username,b.username));
 for(const entry of online){
  const row=document.createElement('tr');
  cell(row,'',entry.username);
  cell(row,'',entry.activity||'在线');
  const transfers=entry.transfers||[];
  const task=transfers.length?transfers.map(item=>{
   const label=item.operation==='upload'?'上传':item.operation==='download'?'下载':'传输';
   const text=label+(item.path?' · '+item.path:'');
   const span=document.createElement('span');span.textContent=text;span.title=text;return span;
  }):document.createTextNode('空闲');
  const taskCell=cell(row,'online-task','');taskCell.replaceChildren(...(Array.isArray(task)?task:[task]));
  const speed=transfers.reduce((sum,item)=>sum+(Number(item.speed)||0),0);
  cell(row,'audit-speed',speed?pretty(speed)+'/s':'—');
  cell(row,'',((entry.source||'网页')+(entry.remote_address?' · '+entry.remote_address:'')));
  cell(row,'audit-time',entry.last_seen?auditDates.format(new Date(entry.last_seen*1000)):'—');
  rows.append(row);
 }
 $('onlineState').textContent=online.length?'当前在线 '+online.length+' 个账号':'当前没有在线账号';
}

async function loadOnline(){
 if(!isAdmin||$('audit').hidden||onlinePending||document.hidden)return;
 onlinePending=true;
 const ticket=++onlineTicket;
 if(!$('onlineRows').children.length)$('onlineState').textContent='正在读取在线状态…';
 try{const data=await readOnline();if(ticket===onlineTicket&&!$('audit').hidden)renderOnline(data)}
 catch(error){if(ticket===onlineTicket&&!$('audit').hidden)$('onlineState').textContent=error.message}
 finally{onlinePending=false}
}

function renderAudit(data){
 const account=$('auditAccount'),active=account.value;
 account.replaceChildren(new Option('所有账号',''));
 for(const name of data.accounts.sort(collator.compare))account.add(new Option(name,name));
 account.value=active;
 const rows=$('auditRows');rows.replaceChildren();
 for(const entry of data.records){
  const row=document.createElement('tr');
  cell(row,'audit-time',auditDates.format(new Date(entry.at*1000)));
  cell(row,'',entry.account);
  const label=entry.kind==='login'&&entry.interactive===0?'认证续期':auditLabels[entry.kind];
  const action=cell(row,'',label+(entry.source==='batch'?' · '+entry.state:''));
  if(entry.kind==='login'&&entry.interactive===1)action.title='网页登录';
  const file=cell(row,'audit-file',(entry.path.split('/').pop()||'—')+(entry.source==='batch'?'（'+entry.items+' 项）':''));
  if(entry.path)file.title=entry.path;
  const size=cell(row,'size',entry.bytes===null?'—':pretty(entry.bytes));
  if(entry.bytes!==null)size.title=entry.bytes.toLocaleString('zh-CN')+' 字节';
  const speed=cell(row,'audit-speed',entry.seconds>0?pretty(entry.bytes/entry.seconds)+'/s':'—');
  if(entry.seconds>0)speed.title='传输耗时 '+entry.seconds.toLocaleString('zh-CN',{maximumFractionDigits:3})+' 秒';
  else if(entry.kind!=='login')speed.title='这条记录没有可匹配的网络传输耗时';
  rows.append(row);
 }
 $('auditState').textContent=data.records.length?'':'暂无符合条件的记录';
 auditPage=data.page-1;auditNext=data.page<data.pages;
 $('auditPageNumber').textContent='第 '+data.page+' / '+data.pages+' 页 · 共 '+data.total+' 条';
 $('auditPrev').disabled=auditPage===0;
 $('auditNext').disabled=!auditNext;
}

async function loadAudit(){
 if(!isAdmin)return;
 const ticket=++auditTicket;
 $('auditPageNumber').textContent='第 '+(auditPage+1)+' 页';
 const params=new URLSearchParams({audit:'1',page:String(auditPage+1),limit:$('auditPageSize').value});
 const account=$('auditAccount').value,kind=$('auditKind').value,before=auditCursors[auditPage];
 if(account)params.set('account',account);
 if(kind)params.set('kind',kind);
 
 $('auditState').textContent='正在读取操作记录…';
 $('auditPrev').disabled=true;$('auditNext').disabled=true;
 try{
  const data=await readAudit(params);
  if(ticket===auditTicket&&!$('audit').hidden)renderAudit(data);
 }catch(err){
  if(ticket!==auditTicket||$('audit').hidden)return;
  $('auditRows').replaceChildren();
  $('auditState').textContent=err.message;
 }
}

function resetAudit(){
 auditPage=0;auditCursors=[null];auditNext=null;
 return loadAudit();
}

$('auditNav').onclick=()=>{
 if(!isAdmin)return;
 ++page;showWorkspace('audit','auditNav');
 $('auditTitle').focus({preventScroll:true});
 resetAudit();loadOnline();clearInterval(onlineTimer);onlineTimer=setInterval(loadOnline,5000);
};
$('auditAccount').onchange=resetAudit;
$('auditKind').onchange=resetAudit;
$('auditPageSize').onchange=resetAudit;
$('auditReload').onclick=resetAudit;
$('onlineReload').onclick=loadOnline;
$('auditPrev').onclick=()=>{if(auditPage>0){auditPage--;loadAudit()}};
$('auditNext').onclick=()=>{if(auditNext){auditCursors[++auditPage]=auditNext;loadAudit()}};

