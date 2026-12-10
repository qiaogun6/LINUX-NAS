'use strict';
const previewFormats={
 video:new Set(['mp4','m4v','webm','ogv']),
 audio:new Set(['mp3','wav','m4a','ogg','flac','aac']),
 image:new Set(['png','jpg','jpeg','gif','webp','avif','bmp']),
 pdf:new Set(['pdf']),
 text:new Set(['txt','md','csv','tsv','json','log','xml','ini']),
 office:new Set(['doc','docx','xls','xlsx','ppt','pptx','odt','ods','odp']),
};
const previewTextLimit=2*1024*1024;
const previewOfficeLimit=16*1024*1024;
let activePreview=null;

function previewKind(item){
 const dot=item.name.lastIndexOf('.');
 if(dot<0)return '';
 const extension=item.name.slice(dot+1).toLowerCase();
 return Object.keys(previewFormats).find(kind=>previewFormats[kind].has(extension))||'';
}

async function previewRequest(session,id){
 const signal=session.controller.signal;
 const body=JSON.stringify({path:session.source,id:id||''});
 const request=Authorization=>fetch('/nas-space?preview=1',{
  method:'POST',body,signal,cache:'no-store',headers:{Authorization,'Content-Type':'application/json'},
 });
 const token=await auth();
 let response=await request(token);
 if(response.status===401){
  if(tokens.get(false)?.value===token)tokens.delete(false);
  response=await request(await auth());
 }
 if(!response.ok){
  const details=await response.json().catch(()=>({}));
  throw Error(details.error||'无法预览该文件（'+response.status+'）');
 }
 return response;
}

function mountPreview(session,url,resumed=false){
 const {kind,item}=session;
 const element=session.element||document.createElement({
  video:'video',audio:'audio',image:'img',pdf:'iframe',office:'iframe',
 }[kind]);
 if(!session.element){
  session.element=element;
  element.title=item.name;
  if(element instanceof HTMLMediaElement){
   element.controls=true;
   element.preload='metadata';
   element.playsInline=true;
   element.setAttribute('playsinline','');
   element.setAttribute('webkit-playsinline','');
  }
  if(kind==='image')element.alt=item.name;
  element.addEventListener('error',()=>{
   if(activePreview===session)$('previewStatus').textContent='浏览器无法打开该文件，可下载后查看。';
  });
  $('previewContent').replaceChildren(element);
 }
 if(resumed&&element instanceof HTMLMediaElement){
  const position=element.currentTime;
  const playing=!element.paused;
  element.addEventListener('loadedmetadata',()=>{
   if(position>0)element.currentTime=position;
   if(playing)element.play().catch(()=>{});
  },{once:true});
 }
 element.src=url;
}

async function refreshMediaPreview(session){
 if(session.renewing)return;
 session.renewing=true;
 try{
  const response=await previewRequest(session,session.id);
  const {id,url}=await response.json();
  if(activePreview!==session)return;
  session.id=id;
  session.lastGrant=Date.now();
  $('previewStatus').textContent='';
  if(session.url!==url){
   mountPreview(session,url,Boolean(session.url));
   session.url=url;
  }
 }finally{session.renewing=false}
}

async function loadTextPreview(session){
 const response=await api(files(session.source),{
  signal:session.controller.signal,extraHeaders:{Range:'bytes=0-'+(previewTextLimit-1)},
 });
 const bytes=await response.arrayBuffer();
 if(bytes.byteLength>previewTextLimit)throw Error('文本预览上限为 2 MiB，请下载后查看。');
 const pre=document.createElement('pre');
 const signature=new Uint8Array(bytes,0,Math.min(2,bytes.byteLength));
 if(signature[0]===255&&signature[1]===254)pre.textContent=new TextDecoder('utf-16le').decode(bytes);
 else if(signature[0]===254&&signature[1]===255)pre.textContent=new TextDecoder('utf-16be').decode(bytes);
 else{
  try{pre.textContent=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}
  catch{pre.textContent=new TextDecoder('gb18030').decode(bytes)}
 }
 if(activePreview===session)$('previewContent').replaceChildren(pre);
}

async function openPreview(source,item){
 const kind=previewKind(item);
 if(!kind)return;
 const session={source,item,kind,controller:new AbortController(),lastGrant:0};
 activePreview=session;
 const dialog=$('filePreview');
 $('previewTitle').textContent=item.name;
 $('previewContent').replaceChildren();
 $('previewStatus').textContent=kind==='office'?'正在转换文档…':'正在打开文件…';
 if(!dialog.open)dialog.showModal();
 try{
  if(kind==='text'){
   if(item.size>previewTextLimit)throw Error('文本预览上限为 2 MiB，请下载后查看。');
   if(item.size===0){
    if(activePreview===session)$('previewStatus').textContent='文件为空';
    return;
   }
   await loadTextPreview(session);
  }else if(kind==='office'){
   if(item.size>previewOfficeLimit)throw Error('Office 文件预览上限为 16 MiB，请下载后查看。');
   const pdf=await(await previewRequest(session)).blob();
   if(activePreview!==session)return;
   session.blobUrl=URL.createObjectURL(pdf);
   mountPreview(session,session.blobUrl);
  }else await refreshMediaPreview(session);
  if(activePreview===session)$('previewStatus').textContent='';
 }catch(err){
  if(activePreview===session&&err.name!=='AbortError')$('previewStatus').textContent=err.message;
 }
}

function renewVisiblePreview(){
 const session=activePreview;
 if(!session?.id||document.hidden||Date.now()-session.lastGrant<240000)return;
 refreshMediaPreview(session).catch(err=>{
  if(activePreview===session&&err.name!=='AbortError')$('previewStatus').textContent=err.message;
 });
}
setInterval(renewVisiblePreview,30000);
document.addEventListener('visibilitychange',renewVisiblePreview);

$('previewClose').onclick=()=>$('filePreview').close();
$('previewDownload').onclick=handle(async()=>{
 const session=activePreview;
 if(!session)return;
 $('filePreview').close();
 await download(session.source,session.item);
});
$('filePreview').addEventListener('close',()=>{
 const session=activePreview;
 activePreview=null;
 if(!session)return;
 session.controller.abort();
 if(session.element instanceof HTMLMediaElement){
  session.element.pause();
  session.element.removeAttribute('src');
  session.element.load();
 }
 $('previewContent').replaceChildren();
 if(session.blobUrl)URL.revokeObjectURL(session.blobUrl);
});

