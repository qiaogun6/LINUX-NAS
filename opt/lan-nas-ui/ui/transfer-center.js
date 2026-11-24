'use strict';
let downloadControl=null, activeTask=null, records=[], recordOwner='', minimized=false, centerTimer=0, lastSave=0;
const retries=new Map();
const popupParent=$('transfer').parentElement;
const historyKey=()=> 'nas.transfer.history.'+username;
function loadRecords(){
 if(recordOwner===username)return;
 recordOwner=username;
 try{records=JSON.parse(sessionStorage.getItem(historyKey())||'[]')}catch{records=[]}
 for(const r of records)if(r.state==='进行中'){r.state='已中断';r.reason='页面已关闭或刷新。'}
 saveRecords();
}
function saveRecords(){
 try{sessionStorage.setItem(historyKey(),JSON.stringify(records))}catch{}
}
function taskHistory(){
 const root=$('recentTasks');root.replaceChildren();
 const finished=records.filter(r=>r!==activeTask);
 if(!finished.length){root.textContent=activeTask?'':'暂无传输记录';return}
 for(const r of finished){
  const card=document.createElement('article'),title=document.createElement('strong'),summary=document.createElement('p');
  title.textContent=r.kind+' · '+r.name+' · '+r.state;
  summary.textContent=new Date(r.time).toLocaleString('zh-CN')+' · '+pretty(r.done)+' / '+pretty(r.total)+' · '+r.count+' / '+r.items+' 个文件'+(r.average?' · 平均 '+pretty(r.average)+'/s':'');
  card.append(title,summary);
  if(r.skipped){const p=document.createElement('p');p.textContent='已跳过 '+r.skipped+' 个路径和大小相同的文件。';card.append(p)}
  if(r.reason){const p=document.createElement('p');p.textContent=r.reason;card.append(p)}
  if(r.errors?.length){
   const details=document.createElement('details'),label=document.createElement('summary');label.textContent='失败明细（'+r.errors.length+'）';details.append(label);
   for(const line of r.errors){const p=document.createElement('p');p.textContent=line;details.append(p)}card.append(details);
  }
  if(retries.has(r.id))card.append(button('仅重试失败项',async()=>{if(busy)throw Error('请等待当前传输完成');const retry=retries.get(r.id);await retry()}));
  root.append(card);
 }
}
$('taskNav').onclick=()=>{loadRecords();$('taskDock').append($('transfer'));$('transfer').hidden=!activeTask;taskHistory();$('taskCenter').showModal()};
$('closeTasks').onclick=()=>$('taskCenter').close();
$('taskCenter').addEventListener('close',()=>{popupParent.append($('transfer'));$('transfer').hidden=minimized||!activeTask});
$('dismissTransfer').onclick=()=>{minimized=true;$('transfer').hidden=true};
function startTask(kind,name){
 loadRecords();minimized=false;
 activeTask={id:crypto.randomUUID(),kind,name,time:Date.now(),state:'进行中',done:0,total:0,count:0,items:0,errors:[]};
 records.unshift(activeTask);
 for(const r of records.splice(20))retries.delete(r.id);
 busy=true;$('transfer').hidden=false;$('dismissTransfer').hidden=false;$('rate').hidden=false;
 $('task').textContent='准备'+kind;$('detail').textContent='';$('meter').removeAttribute('value');
 $('taskNav').textContent='传输任务（1）';$('rate').textContent=kind+'速度 0 B/s';
 const samples=[[performance.now(),0]];let bytes=0;
 activeTask.addBytes=n=>{bytes+=Math.max(0,n);activeTask.transferred=bytes};
 centerTimer=setInterval(()=>{
  const now=performance.now();samples.push([now,bytes]);
  while(samples.length>2&&samples[1][0]<=now-2500)samples.shift();
  $('rate').textContent=kind+'速度 '+pretty((bytes-samples[0][1])*1000/Math.max(1,now-samples[0][0]))+'/s';
  if(now-lastSave>2000){saveRecords();lastSave=now}
 },400);
 saveRecords();taskHistory();
}
function progress(title,done,total,count,items){
 Object.assign(activeTask,{done,total,count,items});
 $('task').textContent=title;
 if(total||count===items)$('meter').value=total?Math.min(100,100*done/total):100;
 else $('meter').removeAttribute('value');
 $('detail').textContent=pretty(done)+' / '+pretty(total)+' · '+count+' / '+items+' 个文件';
}
async function transfer(kind,name,fn){
 if(busy)throw Error('请等待当前传输完成');
 startTask(kind,name);
 if(kind==='下载'){downloadControl=new AbortController();$('cancelUpload').textContent='取消下载';$('cancelUpload').disabled=false;$('cancelUpload').hidden=false}else $('cancelUpload').textContent='取消上传';
 window.onbeforeunload=e=>{e.preventDefault();e.returnValue=''};
 try{
  await fn();activeTask.state=activeTask.errors.length?'部分失败':'已完成';
  if(activeTask.errors.length){
   $('task').textContent=kind+'有 '+activeTask.errors.length+' 项失败';
   msg(retries.has(activeTask.id)?'在「传输任务」查看失败明细并重试。':'在「传输任务」查看失败明细。');
  }
 }catch(err){
  activeTask.state=err.name==='AbortError'?'已取消':'已中断';activeTask.reason=err.message;
  $('task').textContent=activeTask.state;throw err;
 }finally{
  clearInterval(centerTimer);downloadControl=null;$('cancelUpload').hidden=true;const r=activeTask;r.average=(r.transferred||0)*1000/Math.max(1,Date.now()-r.time);
  $('rate').textContent='平均'+kind+'速度 '+pretty(r.average)+'/s';$('rate').hidden=false;
  $('taskNav').textContent='传输任务';busy=false;activeTask=null;window.onbeforeunload=null;saveRecords();
  if($('taskCenter').open)$('transfer').hidden=true;
  taskHistory();
 }
}

