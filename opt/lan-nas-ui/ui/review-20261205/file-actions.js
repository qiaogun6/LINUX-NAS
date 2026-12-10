'use strict';
// 只负责移动目的地选择；实际权限和文件移动仍由 SFTPGo 校验、执行。
let moveDialogState=null,moveDialogTicket=0,fileMutationBusy=false;
function movableDestination(target,parent,items){
 return target!==parent&&!items.some(item=>isDir(item)&&(target===join(parent,item.name)||target.startsWith(join(parent,item.name)+'/')));
}
function moveStatus(text){$('moveStatus').textContent=text}
function lockMoveDialog(locked){
 for(const el of $('moveDialog').querySelectorAll('button,input'))el.disabled=locked;
 $('moveCancel').disabled=fileMutationBusy;
 if(!locked&&moveDialogState){
  $('moveUp').disabled=moveDialogState.target.split('/').length<=2;
  for(const el of $('moveFolders').querySelectorAll('[data-blocked]'))el.disabled=true;
  $('confirmMove').disabled=!movableDestination(moveDialogState.target,moveDialogState.parent,moveDialogState.items);
 }
}
async function loadMoveDestination(target){
 const state=moveDialogState,ticket=++moveDialogTicket;
 if(!state)return;
 lockMoveDialog(true);moveStatus('正在读取文件夹…');
 try{
  const children=await list(target);
  if(ticket!==moveDialogTicket||moveDialogState!==state)return;
  state.target=target;$('movePath').value=target;
  const crumb=$('moveCrumb');crumb.replaceChildren();
  const parts=target.slice(1).split('/');
  parts.forEach((part,index)=>{
   if(index)crumb.append(' / ');
   crumb.append(button(index?part:spaces[part],()=>loadMoveDestination('/'+parts.slice(0,index+1).join('/'))));
  });
  const folders=children.filter(isDir).sort((a,b)=>collator.compare(a.name,b.name));
  const root=$('moveFolders');root.replaceChildren();
  for(const item of folders){
   const destination=join(target,item.name);
   const b=button('📁 '+item.name,()=>loadMoveDestination(destination),'move-folder');
   if(state.items.some(e=>isDir(e)&&destination===join(state.parent,e.name))){b.disabled=true;b.dataset.blocked='true';b.title='不能移入待移动文件夹自身'}
   root.append(b);
  }
  if(!folders.length){const p=document.createElement('p');p.textContent='此处没有子文件夹，可直接选择此位置或新建文件夹。';root.append(p)}
  moveStatus(target===state.parent?'请选择另一个目标文件夹。':movableDestination(target,state.parent,state.items)?'将保留原名称；同名项目不会覆盖。':'不能移动到自身或子文件夹。');
 }catch(error){if(ticket===moveDialogTicket){$('movePath').value=state.target;moveStatus(error.message)}}
 finally{
  if(ticket===moveDialogTicket&&moveDialogState===state){
   lockMoveDialog(false);
   for(const el of $('moveFolders').querySelectorAll('[data-blocked]'))el.disabled=true;
  }
 }
}
async function openMoveDialog(items,parent=path){
 if(busy||fileMutationBusy)throw Error('请等待当前文件操作完成');
 if(!items.length)throw Error('请先选择要移动的文件或文件夹');
 const roots=(await list('/')).filter(e=>isDir(e)&&Object.hasOwn(spaces,e.name));
 if(!roots.length)throw Error('没有可访问的存储空间');
 moveDialogState={parent,items:[...items],target:parent};
 $('moveTitle').textContent=items.length===1?'移动“'+items[0].name+'”':'移动选中的 '+items.length+' 项';
 $('moveSource').textContent='来源：'+parent;
 $('moveNewName').value='';$('moveCreateForm').hidden=true;
 $('moveRoots').replaceChildren(...roots.map(e=>button(spaces[e.name],()=>loadMoveDestination('/'+e.name))));
 $('moveDialog').showModal();
 await loadMoveDestination(parent);
}
$('moveCancel').onclick=()=>$('moveDialog').close();
$('moveDialog').addEventListener('cancel',event=>{if(fileMutationBusy)event.preventDefault()});
$('moveDialog').addEventListener('close',()=>{++moveDialogTicket;moveDialogState=null});
$('moveUp').onclick=handle(()=>loadMoveDestination(moveDialogState.target.slice(0,moveDialogState.target.lastIndexOf('/'))));
$('movePathForm').onsubmit=handle(async event=>{
 event.preventDefault();const target=$('movePath').value.trim().replace(/\/$/,'');
 if(!/^\/(public|private)(\/[^/]+)*$/.test(target)||target.split('/').some(p=>p==='.'||p==='..'||/[\\\x00-\x1f]/.test(p)))throw Error('目标路径无效');
 await loadMoveDestination(target);
});
$('moveCreate').onclick=()=>{$('moveCreateForm').hidden=!$('moveCreateForm').hidden;if(!$('moveCreateForm').hidden)$('moveNewName').focus()};
$('moveCreateForm').onsubmit=async event=>{
 event.preventDefault();const state=moveDialogState;
 try{
  const name=safeName($('moveNewName').value.trim()),target=join(state.target,name);
  lockMoveDialog(true);await api(dirs(target),{method:'POST'});
  $('moveNewName').value='';$('moveCreateForm').hidden=true;folderSizeCache.clear();
  await loadMoveDestination(target);
 }catch(error){moveStatus(error.message);lockMoveDialog(false)}
};
$('confirmMove').onclick=async()=>{
 const state=moveDialogState;if(!state||fileMutationBusy)return;
 const {parent,target,items}=state;
 if(!movableDestination(target,parent,items))return;
 let moved=0;
 fileMutationBusy=true;lockMoveDialog(true);
 try{
  const existing=await list(target),names=new Set(existing.map(e=>e.name));
  const conflicts=items.filter(e=>names.has(e.name));
  if(conflicts.length)throw Error('目标已有同名项目：'+conflicts.slice(0,3).map(e=>e.name).join('、')+'。请重命名或选择其他文件夹。');
  for(const item of items){
   moveStatus('正在移动 '+(moved+1)+' / '+items.length+'：'+item.name);
   try{await api('/user/file-actions/move?path='+enc(join(parent,item.name))+'&target='+enc(join(target,item.name)),{method:'POST'})}
   catch(error){if(error.status===403)throw Error('当前账号没有移动此项目的权限，或目标不可写。');throw error}
   selectedPaths.delete(join(parent,item.name));moved++;
  }
  $('moveDialog').close();
  msg('已移动 '+moved+' 项到 '+target);
 }catch(error){moveStatus((moved?'已移动 '+moved+' / '+items.length+' 项。':'')+error.message)}
 finally{
  fileMutationBusy=false;folderSizeCache.clear();
  if(moved){
   state.items=items.slice(moved);
   try{await browse(parent)}catch{msg('移动已提交，列表刷新失败，请点击刷新。')}
  }
  if(moveDialogState===state){lockMoveDialog(false);if(moved)$('moveTitle').textContent='剩余 '+state.items.length+' 项待移动'}
 }
};
$('moveSelected').onclick=handle(()=>openMoveDialog(entries.filter(e=>selectedPaths.has(join(path,e.name)))));
