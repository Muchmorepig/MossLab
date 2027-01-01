'use strict';
// Shared SSH, local and NAS directory browser. The host supplies a verified root.
// Only rows returned by the verified listing can be targeted by MossTerm.
const treeEntries=new WeakMap();
function entryPaths(project, names, parts){
  const windows=(project.nas||project.local) && /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(project.root);
  const path=windows ? project.root.replaceAll('/','\\') : project.root;
  const base=windows ? path.replace(/\\+$/, '') : path.replace(/\/+$/, '');
  const separator=windows?'\\':'/';
  const relative=names.length ? names.join(separator) : '.';
  // SSH replaces invalid UTF-8 with U+FFFD. Compare only ambiguous names
  // with their original bytes, including every parent directory.
  const lossy=names.some((name,i)=>name.includes('\uFFFD') &&
    btoa(String.fromCharCode(...new TextEncoder().encode(name)))!==parts?.[i]);
  return {host:project.host, nas:!!project.nas, local:!!project.local, absolute:names.length ? base+separator+relative : path, relative, lossy, separator};
}
function treeNotice(message=''){
  $('treeNotice').hidden=!message;
  $('treeNotice').textContent=message;
}
function resetLocation(message=''){
  const button=$('treeLocation');
  button.hidden=true;
  button.onclick=null;
  button.removeAttribute('title');
  button.removeAttribute('aria-label');
  $('treeHost').textContent=$('treeParent').firstElementChild.textContent=$('treeFolder').textContent='';
  treeNotice(message);
}
function locationText(project, names, parts=[]){
  const button=$('treeLocation'), paths=entryPaths(project,names,parts);
  // Preserve the complete string for copying. Only the parent segment shrinks.
  const {absolute:path, separator}=paths;
  let end=path.length;
  while(end>0 && path[end-1]===separator)end--;
  const split=end ? path.lastIndexOf(separator,end-1)+1 : 0;
  $('treeHost').textContent=project.local_shell?'本机':paths.host;
  $('treeParent').firstElementChild.textContent=path.slice(0,split);
  $('treeFolder').textContent=path.slice(split);
  button.hidden=false;
  button.toggleAttribute('data-tree-root',!names.length&&!project.nas);
  button.disabled=!window.remoteFiles;
  button.title=$('treeHost').textContent+' · '+path+(button.disabled?'':'\n查看并复制路径');
  button.setAttribute('aria-label',(button.disabled?'当前目录 ':'查看当前目录路径 ')+path);
  if(!button.disabled){
    button.setAttribute('aria-haspopup','dialog');
    button.setAttribute('aria-controls','pathDialog');
    button.onclick=()=>window.remoteFiles.showPaths(paths,button.ownerDocument);
  }
}
function directoryAction(button,bound,label){
  button.classList.toggle('primary',!bound);
  button.querySelector('span').textContent=button.title=label;
  button.setAttribute('aria-label',label);
}
function folderNode(project, label, parts, names, initial, entry){
  const node=document.createElement('details'), summary=document.createElement('summary');
  const name=textNode('span',label);
  name.className='tree-name';
  name.title=label;
  summary.append(name);
  if(window.remoteFiles){
    if(!parts.length){
      const heading=textNode('span','名称');
      heading.className='tree-heading';
      summary.append(heading);
    }
    summary.append(window.remoteFiles.treeMetadata(entry), window.remoteFiles.pathButton(entryPaths(project,names,parts),label));
  }
  const children=document.createElement('div');
  children.className='branches';
  if(window.remoteFiles)children.style.setProperty('--tree-depth',Math.min(names.length,10));
  node.append(summary,children);
  let started=false, loading=null, next=null;
  const info={paths:entryPaths(project,names,parts),get loaded(){return started},
    showLocation(){locationText(project,names,parts)},
    expand(){
      if(!node.open)node.open=true;
      if(!started){started=true;loading=loadPage(0,initial)}
      return loading;
    },
    more(){return next && next()}
  };
  treeEntries.set(node,info);
  async function loadPage(offset, page){
    const pending=textNode('span','正在读取…');
    pending.className='tree-note';pending.setAttribute('role','status');children.append(pending);
    try{
      const query={project:project.id,parts,offset};
      const data=page || await (project.nas
        ? window.remoteFiles.nasRequest({...query,action:'list',nas:project.nas})
        : project.id<0 ? window.mossTerm.command('tree',project,query)
        : request('/api/tree',{...query,host:project.host,root:project.root}));
      if(!node.isConnected)return;
      pending.remove();
      for(const entry of data.entries){
        if(entry.kind==='dir'){
          children.append(folderNode(project,entry.name,[...parts,entry.key],[...names,entry.name],undefined,entry));
        }else if(entry.kind==='file' && window.remoteFiles){
          const row=window.remoteFiles.row(project,entry,parts,names);
          treeEntries.set(row,{paths:entryPaths(project,[...names,entry.name],[...parts,entry.key])});
          children.append(row);
        }else{
          const leaf=textNode('div',entry.name);
          leaf.className='leaf';
          if(entry.kind==='link')leaf.append(textNode('small','  ↗ 链接'));
          if(entry.kind==='special')leaf.append(textNode('small','  特殊文件'));
          children.append(leaf);
        }
      }
      if(!data.entries.length && !offset)children.append(textNode('small','空目录'));
      if(data.next!==null){
        const more=textNode('button','显示更多');
        more.onclick=next=()=>{
          next=null;more.remove();loading=loadPage(data.next);return loading;
        };
        children.append(more);
      }
    }catch(err){
      pending.textContent=err.message+' ';
      const retry=textNode('button','重试');
      retry.onclick=()=>{pending.remove();loading=loadPage(offset)};
      pending.append(retry);
    }
  }
  node.ontoggle=()=>{
    if(!node.isConnected || !node.open)return;
    locationText(project,names,parts);
    info.expand();
  };
  summary.onclick=()=>{
    if(node.open)locationText(project,names.slice(0,-1),parts.slice(0,-1));
  };
  return node;
}
function renderTree(initial){
  window.remoteFiles?.closePreview();
  window.nasPanel?.markServer();
  const project=currentProject(), tree=$('tree');
  tree.replaceChildren();
  $('refreshTree').hidden=!project?.root;
  directoryAction($('linkDirectory'),!!project?.root,project?.root?'更改目录':'关联服务器目录');
  if(!project?.root){
    resetLocation('关联课题在服务器上的根目录，即可浏览文件。');
    return;
  }
  treeNotice(window.remoteFiles && !window.remoteFiles.authorized ? '预览和下载请使用桌面版或 SSH 专用地址。' : '');
  locationText(project,[]);
  const root=folderNode(project,project.root.split('/').filter(Boolean).pop() || '/',[],[],initial);
  tree.append(root);root.open=true;
}
$('refreshTree').onclick=()=>window.nasPanel?.selected() ? window.nasPanel.open() : renderTree();
