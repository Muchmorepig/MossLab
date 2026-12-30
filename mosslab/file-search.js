'use strict';
// A project may have both a local archive and an SSH directory. Standalone
// search uses only the current directory, including a local Unix workspace.
(() => {
  if (!window.remoteFiles?.authorized) return;
  const dialog=document.createElement('dialog');
  dialog.id='fileSearchDialog';
  dialog.setAttribute('aria-labelledby','fileSearchHeading');
  dialog.innerHTML=`
    <div class="lookup-head"><h2 id="fileSearchHeading">搜索课题文件</h2>
      <span id="fileSearchProject"></span><button id="fileSearchClose" aria-label="关闭文件搜索" title="关闭 (Esc)">×</button>
    </div>
    <div class="lookup-field">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>
      <input id="fileSearchInput" type="text" maxlength="200" autocomplete="off" spellcheck="false" autofocus
        role="combobox" aria-label="文件名或相对路径" aria-autocomplete="list" aria-expanded="false"
        aria-controls="fileSearchResults" aria-describedby="fileSearchHint"
        placeholder="输入文件名或路径，如 PCA vegetative 或 .pdf">
    </div>
    <div class="lookup-filter" role="group" aria-label="搜索范围">
      <button data-file-scope="all">全部</button><button data-file-scope="local">本地</button>
      <button data-file-scope="ssh">服务器</button>
    </div>
    <p id="fileSearchHint"></p>
    <div id="fileSearchResults" role="listbox" aria-label="匹配的课题文件"></div>
    <div id="fileSearchStatus" role="status"></div>
    <div class="lookup-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 预览</span><span><kbd>Esc</kbd> 关闭</span></div>`;
  document.body.append(dialog);
  const input=$('fileSearchInput'), list=$('fileSearchResults'), status=$('fileSearchStatus');
  const filterBar=dialog.querySelector('.lookup-filter');
  const filters=[...filterBar.querySelectorAll('[data-file-scope]')];
  const labels={local:'本地',ssh:'服务器'};
  const quick=$('fileQuickPreview');
  let owner, sources, scope, focus, work, rows=[], selected=-1, openFigure;
  function valid() {
    const p=currentProject();
    return dialog.open && !$('desk').hidden && owner===p?.id && (owner<0||owner===active) &&
      (!sources.local || sources.local.local===projectFolder) &&
      (!sources.ssh || (sources.ssh.host===p.host && sources.ssh.root===p.root));
  }
  function cancel(){
    if(!work)return;
    work.control.abort();
    work.timers.forEach(clearTimeout);
    work=null;
  }
  function select(index){
    list.children[selected]?.setAttribute('aria-selected','false');
    selected=index;
    const row=list.children[selected];
    if(!row){input.removeAttribute('aria-activedescendant');return}
    row.setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',row.id);
    row.scrollIntoView({block:'nearest'});
  }
  function openResult(index){
    if(!valid()){dialog.close();return}
    const item=rows[index];
    if(!item)return;
    const target=sources[item.source], trigger=focus, display=openFigure;
    cancel();dialog.close();
    // Only hand a losslessly decoded, valid SSH-relative preview path to
    // the review tool. Other files stay in the general-purpose reader.
    if(display && item.source==='ssh'){
      const path=entryPaths(target,item.match.names,item.match.parts);
      if(!path.lossy && window.figureLinks.parse(path.relative,target.root)?.path===path.relative
          && display(path.relative))return;
    }
    window.remoteFiles.openMatch(target,item.match,trigger);
  }
  function render(){
    const keep=rows[selected];
    rows=[];
    const doc=dialog.ownerDocument, fragment=doc.createDocumentFragment();
    const waiting=[], warnings=[];
    for(const source of work.targets){
      const result=work.outputs.get(source);
      if(!result){waiting.push(labels[source]);continue}
      if(result.error){warnings.push(labels[source]+' · '+result.error);continue}
      if(result.truncated)warnings.push(labels[source]+'仅显示部分结果，请细化关键词');
      for(const match of result.results){
        const index=rows.length;
        rows.push({source,match});
        const option=doc.createElement('div'), names=match.names;
        option.id='fileMatch-'+index;
        option.setAttribute('role','option');
        option.setAttribute('aria-selected','false');
        option.dataset.source=source;
        const title=textNode('strong',names.at(-1)), path=textNode('bdi',names.slice(0,-1).join('/')||(owner<0?'工作目录':'课题根目录'));
        option.append(textNode('span',labels[source]),title,path);
        option.title=labels[source]+' · '+names.join('/');
        option.onmousedown=e=>e.preventDefault();
        option.onclick=()=>openResult(index);
        fragment.append(option);
      }
    }
    list.replaceChildren(fragment);
    input.setAttribute('aria-expanded',String(rows.length>0));
    const held=rows.findIndex(r=>r.match===keep?.match);
    select(held>=0?held:rows.length?0:-1);
    const message=rows.length ? rows.length+' 个匹配文件' : !waiting.length && !warnings.length?'未找到匹配的文件':'';
    status.textContent=[message,waiting.length?'正在搜索'+waiting.join('、')+'…':'',...warnings].filter(Boolean).join(' · ');
  }
  function reset(){
    cancel();
    rows=[];list.replaceChildren();select(-1);
    input.setAttribute('aria-expanded','false');
    status.textContent='';
  }
  function schedule(){
    reset();
    const query=input.value.trim();
    if(!query) {
      status.textContent=Object.keys(sources).length?'空格可分隔多个关键词，只匹配文件名和相对路径。':'请先配置本地课题文件夹或关联 SSH 目录。';
      return;
    }
    const task=work={targets:Object.keys(sources).filter(s=>scope==='all'||scope===s),
      timers:[],outputs:new Map(),control:new AbortController()};
    render();
    for(const source of task.targets){
      task.timers.push(setTimeout(async()=>{
        if(task!==work||!valid())return;
        try{
          const data=await window.remoteFiles.search({...sources[source],query},task.control.signal);
          task.outputs.set(source,data);
        }catch(e){task.outputs.set(source,{error:e.message||'无法完成搜索。'})}
        if(task===work && valid())render();
      },source==='local'?130:380));
    }
  }
  function choose(key){
    scope=key;
    for(const button of filters){
      const name=button.dataset.fileScope;
      button.disabled=name==='all' ? Object.keys(sources).length<2 : !sources[name];
      button.setAttribute('aria-pressed',String(name===scope));
    }
    $('fileSearchHint').textContent=owner<0
      ? currentProject().local_shell?'仅在本机搜索当前工作目录，不连接服务器。'
        :'仅在 '+sources.ssh.host+' 的当前工作目录中搜索。'
      : scope==='local'?'仅查找当前课题的本地文件夹，包括文献原件和笔记。':
      sources.ssh?'搜索词将发送到 '+sources.ssh.host+'，仅查找已关联的课题目录。':'';
    input.focus({preventScroll:true});
    schedule();
  }
  function open(localOnly=false,display=null,doc=document){
    const project=currentProject();
    if(!project||(project.id>0 && project.id!==active)||$('desk').hidden||
       doc.querySelector('dialog:modal:not(#fileQuickPreview)'))return;
    // One search and one preview are shared by both windows. Don't reparent
    // an open modal, which would discard its focus and interrupt reading.
    const visible=dialog.open?dialog:quick.open?quick:null;
    if(visible && visible.ownerDocument!==doc){
      visible.ownerDocument.defaultView.focus();
      return;
    }
    window.mossTerm?.placeDialog(dialog,doc);
    if(!quick.open)window.mossTerm?.placeDialog(quick,doc);
    window.mossSettings?.closeMenu();
    openFigure=display;
    focus=doc.activeElement;
    owner=project.id;
    filterBar.hidden=owner<0;
    list.setAttribute('aria-label',owner<0?'匹配的文件':'匹配的课题文件');
    labels.ssh=project.local_shell?'本机':'服务器';
    filters.find(b=>b.dataset.fileScope==='ssh').textContent=labels.ssh;
    sources={};
    if(owner>0&&projectFolder)sources.local={project:owner,local:projectFolder};
    if(project.root && project.host && (owner<0 || !localOnly || sources.local))
      sources.ssh={project:owner,root:project.root,host:project.host};
    $('fileSearchProject').textContent=project.name;
    $('fileSearchHeading').textContent=display?'选择预览文件':owner<0?'搜索文件':'搜索课题文件';
    input.value='';
    dialog.showModal();
    choose(localOnly && sources.local?'local':sources.local&&sources.ssh?'all':sources.local?'local':'ssh');
  }
  // Popups have their own event chain. A quick preview can open another
  // search without first closing the file it was displaying.
  for(const modal of [dialog,quick])modal.addEventListener('keydown',e=>{
    const doc=modal.ownerDocument;
    if(doc===document||!window.mossKeys.match(e,'fileSearch'))return;
    e.preventDefault();e.stopPropagation();
    if(!e.repeat){if(modal===dialog)dialog.close();else open(false,null,doc)}
  });
  input.oncompositionstart=()=>reset();
  input.oncompositionend=schedule;
  input.oninput=e=>{if(!e.isComposing)schedule()};
  input.onkeydown=e=>{
    if(e.isComposing||e.keyCode===229||!rows.length)return;
    if(e.key==='ArrowUp'||e.key==='ArrowDown'){
      e.preventDefault();select((selected+(e.key==='ArrowUp'?-1:1)+rows.length)%rows.length);
    }else if(e.key==='Enter'){
      e.preventDefault();if(!e.repeat)openResult(selected);
    }
  };
  for(const button of filters)button.onclick=()=>choose(button.dataset.fileScope);
  dialog.onclose=()=>{if(!dialog.open){reset();input.value='';sources=focus=openFigure=null;}};
  window.openMossTermSearch=doc=>open(false,null,doc);
  window.searchForFigure=display=>open(false,display,$('figureSearch').ownerDocument);
  $('fileSearchClose').onclick=()=>dialog.close();
  for(const id of ['deskFileSearch','projectFileSearch','localFileSearch'])$(id).hidden=false;
  $('deskFileSearch').onclick=()=>open();
  // Both readers use the same path controls. Keep the SSH dock where it is
  // when a search button is clicked inside the workbench.
  document.addEventListener('click',e=>{
    if(!e.target.closest?.('#fileSearchAgain,#projectFileSearch'))return;
    e.stopPropagation();
    open();
  },true);
  $('localFileSearch').onclick=()=>{$('storageDialog').close();open(true)};
  window.addEventListener('keydown',e=>{
    if(!window.mossKeys.match(e,'fileSearch')||$('desk').hidden||
       document.querySelector('dialog:modal:not(#fileSearchDialog,#fileQuickPreview)'))return;
    e.preventDefault();e.stopPropagation();
    if(!e.repeat){if(dialog.open && dialog.ownerDocument===document)dialog.close();else open()}
  },true);
})();
