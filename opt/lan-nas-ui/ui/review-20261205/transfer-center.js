'use strict';
let taskControl=null, activeTask=null, records=[], recordOwner='';
let retryingUpload=false;
const retries=new Map();
const historyKey=()=> 'nas.transfer.history.'+username;
const activeStates=['进行中','正在暂停','已暂停','正在取消'];
function loadRecords(){
 if(recordOwner===username)return;
 recordOwner=username;
 try{records=JSON.parse(sessionStorage.getItem(historyKey())||'[]')}catch{records=[]}
 for(const r of records)if(activeStates.includes(r.state)){r.state='已中断';r.reason='页面已关闭或刷新。'}
 saveRecords();
}
function saveRecords(){
 try{sessionStorage.setItem(historyKey(),JSON.stringify(records))}catch{}
}
async function retryUploadRecord(record){
 if(busy)throw Error('请等待当前传输完成');
 const input=document.createElement('input');input.type='file';input.multiple=true;
 if(record.directoryUpload)input.webkitdirectory=true;
 const entries=await new Promise(resolve=>{
  input.value='';
  input.onchange=()=>{const next=Array.from(input.files,file=>({file,name:file.webkitRelativePath||file.name}));input.value='';resolve(next)};
  input.oncancel=()=>resolve([]);input.click();
 });
 if(entries.length){retryingUpload=true;try{await upload(entries,record.target||'/public')}finally{retryingUpload=false}}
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
  if(r.kind==='上传'&&['已中断','已取消','部分失败'].includes(r.state))card.append(button('重新选择文件并续传',()=>retryUploadRecord(r)));
  root.append(card);
 }
}
$('taskNav').onclick=()=>{
 ++page;loadRecords();showWorkspace('taskCenter','taskNav');taskHistory();
 $('transferTitle').focus({preventScroll:true});
};
$('closeTasks').onclick=handle(()=>browse());
$('pauseTransfer').onclick=()=>taskControl?.pause();
$('resumeTransfer').onclick=()=>taskControl?.resume();
$('cancelUpload').onclick=()=>taskControl?.cancel();

function renderTaskState(state){
 activeTask.state=state;
 $('taskState').textContent=state;
 $('pauseTransfer').hidden=state==='已暂停';
 $('pauseTransfer').disabled=state!=='进行中';
 $('resumeTransfer').hidden=state!=='已暂停';
 $('cancelUpload').disabled=state==='正在取消';
 $('taskNav').textContent=state==='已暂停'?'传输任务（已暂停）':'传输任务（1）';
 if(state!=='进行中')$('rate').textContent=state;
 saveRecords();
}

function createTransferControl(){
 const controller=new AbortController(),signal=controller.signal;
 const pauseReason=new DOMException('已暂停','AbortError');
 let current=null,paused=false,wake=null;
 async function checkpoint(){
  signal.throwIfAborted();
  if(paused){
   renderTaskState('已暂停');
   await new Promise(resolve=>{wake=resolve});
  }
  signal.throwIfAborted();
 }
 async function step(action,onPause){
  for(;;){
   await checkpoint();
   const request=new AbortController();
   current=request;
   try{return await action(request.signal)}
   catch(error){
    signal.throwIfAborted();
    if(request.signal.reason!==pauseReason)throw error;
    onPause?.();
   }finally{current=null}
  }
 }
 function release(){
  const resume=wake;wake=null;resume?.();
 }
 return {
  signal,checkpoint,step,
  pause(){
   if(activeTask.state!=='进行中')return;
   paused=true;renderTaskState('正在暂停');current?.abort(pauseReason);
  },
  resume(){
   if(activeTask.state!=='已暂停')return;
   paused=false;renderTaskState('进行中');release();
  },
  cancel(){
   if(signal.aborted)return;
   controller.abort();current?.abort();
   renderTaskState('正在取消');release();
  },
 };
}

function startTask(kind,name){
 loadRecords();
 activeTask={id:crypto.randomUUID(),kind,name,time:Date.now(),state:'进行中',done:0,total:0,count:0,items:0,errors:[],target:'/public'};
 records.unshift(activeTask);
 for(const r of records.splice(20))retries.delete(r.id);
 busy=true;$('transfer').hidden=false;$('taskName').textContent=kind+' · '+name;
 $('cancelUpload').textContent='取消'+kind;
 $('task').textContent='准备'+kind;$('detail').textContent='';$('meter').removeAttribute('value');
 $('rate').textContent=kind+'速度 0 B/s';
 renderTaskState('进行中');
 let lastSample=performance.now(),lastSave=lastSample,bytes=0,activeTime=0;
 const samples=[[lastSample,0]];
 activeTask.addBytes=n=>{bytes+=Math.max(0,n);activeTask.transferred=bytes};
 const timer=setInterval(()=>{
  const now=performance.now();
  if(activeTask.state==='进行中'){
   activeTime+=now-lastSample;
   samples.push([now,bytes]);
   while(samples.length>2&&samples[1][0]<=now-2500)samples.shift();
   const measured=Math.round((bytes-samples[0][1])*1000/Math.max(1,now-samples[0][0]));
   activeTask.speed=measured;
   $('rate').textContent=kind+'速度 '+pretty(activeTask.speed)+'/s';
   if(now-lastSave>2000){saveRecords();lastSave=now}
  }else samples.splice(0,samples.length,[now,bytes]);
  lastSample=now;
 },400);
 taskHistory();
 return ()=>{
  clearInterval(timer);
  activeTask.speed=0;
  activeTask.average=bytes*1000/Math.max(1,activeTime+performance.now()-lastSample);
 };
}
function progress(title,done,total,count,items){
 const separator=title.indexOf(' · ');
 Object.assign(activeTask,{done,total,count,items,currentPath:separator>=0?title.slice(separator+3):title});
 $('task').textContent=title;
 if(total||count===items)$('meter').value=total?Math.min(100,100*done/total):100;
 else $('meter').removeAttribute('value');
 $('detail').textContent=pretty(done)+' / '+pretty(total)+' · '+count+' / '+items+' 个文件';
}
async function recordTransfer(task,action){
 const response=await fetch('/nas-space?transfer=1',{method:'POST',headers:{Authorization:await auth(),'Content-Type':'application/json'},body:JSON.stringify({action,task_id:task.id,kind:task.kind==='上传'?'upload':'download',name:task.name,state:task.state,bytes:task.done,seconds:Math.max(0,(Date.now()-task.time)/1000),items:task.items})});
 if(!response.ok)throw Error('传输记录保存失败（'+response.status+'）');
}
async function transfer(kind,name,fn){
 if(busy)throw Error('请等待当前传输完成');
 let recordWarning='',recordStartFailed=false;
 const finishTimer=startTask(kind,name);
 const control=taskControl=createTransferControl();
 window.onbeforeunload=e=>{e.preventDefault();e.returnValue=''};
 try{
  try{await recordTransfer(activeTask,'start')}catch(error){recordStartFailed=true;recordWarning=error.message;msg('记录服务暂不可用，文件传输继续。')}
  await fn(control);control.signal.throwIfAborted();
  activeTask.state=activeTask.errors.length?'部分失败':'已完成';
  if(activeTask.errors.length){
   $('task').textContent=kind+'有 '+activeTask.errors.length+' 项失败';
   msg(retries.has(activeTask.id)?'在「传输任务」查看失败明细并重试。':'在「传输任务」查看失败明细。');
  }
 }catch(err){
  activeTask.state=err.name==='AbortError'?'已取消':'已中断';activeTask.reason=err.message;
  $('task').textContent=activeTask.state;throw err;
 }finally{
  finishTimer();try{await recordTransfer(activeTask,'finish');recordWarning=''}catch(error){recordWarning=error.message}if(recordWarning)msg(recordWarning+'，本页保留了本地记录');else if(recordStartFailed)msg('记录已补存，可在传输任务查看结果');taskControl=null;$('transfer').hidden=true;
  $('taskNav').textContent='传输任务';busy=false;activeTask=null;window.onbeforeunload=null;saveRecords();
  taskHistory();
 }
}

