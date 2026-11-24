'use strict';
const auditDates=new Intl.DateTimeFormat('zh-CN',{
 year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',
 hourCycle:'h23',timeZone:'Asia/Shanghai',
});
const auditLabels={login:'登录',upload:'上传',download:'下载'};
let auditTicket=0,auditPage=0,auditCursors=[null],auditNext=null;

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
  const action=cell(row,'',label);
  if(entry.kind==='login'&&entry.interactive===1)action.title='网页登录';
  const file=cell(row,'audit-file',entry.path.split('/').pop()||'—');
  if(entry.path)file.title=entry.path;
  const size=cell(row,'size',entry.bytes===null?'—':pretty(entry.bytes));
  if(entry.bytes!==null)size.title=entry.bytes.toLocaleString('zh-CN')+' 字节';
  const speed=cell(row,'audit-speed',entry.seconds>0?pretty(entry.bytes/entry.seconds)+'/s':'—');
  if(entry.seconds>0)speed.title='传输耗时 '+entry.seconds.toLocaleString('zh-CN',{maximumFractionDigits:3})+' 秒';
  else if(entry.kind!=='login')speed.title='这条记录没有可匹配的网络传输耗时';
  rows.append(row);
 }
 $('auditState').textContent=data.records.length?'':'暂无符合条件的记录';
 auditNext=data.next;
 $('auditPrev').disabled=auditPage===0;
 $('auditNext').disabled=!auditNext;
}

async function loadAudit(){
 if(username!=='admin')return;
 const ticket=++auditTicket;
 const params=new URLSearchParams({audit:'1'});
 const account=$('auditAccount').value,kind=$('auditKind').value,before=auditCursors[auditPage];
 if(account)params.set('account',account);
 if(kind)params.set('kind',kind);
 if(before)params.set('before',before);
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
 if(username!=='admin')return;
 ++page;showWorkspace('audit','auditNav');
 $('auditTitle').focus({preventScroll:true});
 resetAudit();
};
$('auditAccount').onchange=resetAudit;
$('auditKind').onchange=resetAudit;
$('auditReload').onclick=resetAudit;
$('auditPrev').onclick=()=>{if(auditPage>0){auditPage--;loadAudit()}};
$('auditNext').onclick=()=>{if(auditNext){auditCursors[++auditPage]=auditNext;loadAudit()}};

