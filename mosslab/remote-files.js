'use strict';

// The desktop and the SSH launch link share the existing one-launch capability.
// terminal.js removes the fragment and deletes the temporary global immediately after this script.
window.remoteFiles = (() => {
  const key = window.mossTerminalKey || new URLSearchParams(location.hash.slice(1)).get('terminal');
  const pane = $('remotePreview'), view = $('fileView'), notice = $('fileTransfer');
  const quickDialog = document.createElement('dialog');
  quickDialog.id = 'fileQuickPreview';
  quickDialog.setAttribute('aria-labelledby','fileTitle');
  document.body.append(quickDialog);
  const {renderMarkdown} = window.fileContent;
  const requestTransfer = window.mossSpace?.transfer || (window.ipc?.postMessage
    ? (action,ticket)=>window.ipc.postMessage(JSON.stringify({action,ticket})) : null);
  let transferJob, noticeTimer;

  function node(tag, text='', cls='') {
    const el = textNode(tag, text);
    if (cls) el.className = cls;
    return el;
  }
  function button(label, handler, title) {
    const b = node('button',label);
    b.type = 'button';
    b.onclick = handler;
    if (title) { b.title = title; b.setAttribute('aria-label',title); }
    return b;
  }
  function icon(path) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const line = document.createElementNS(svg.namespaceURI,'path');
    line.setAttribute('d',path);
    svg.append(line);
    return svg;
  }
  const down = () => icon('M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5');
  const pathIcon = () => icon('M7 5h10a4 4 0 0 1 0 8H7a3 3 0 0 0 0 6h10M7 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0M21 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0');
  const pathDialog = $('pathDialog'), pathStatus = $('pathStatus');
  let copyRequest = 0;
  function showPaths(paths, doc=document) {
    if (pathDialog.open) { pathDialog.ownerDocument.defaultView.focus(); return; }
    window.mossTerm?.placeDialog(pathDialog, doc);
    $('pathSource').textContent = paths.host==='@local'?'本机':paths.host;
    $('pathAbsolute').textContent = paths.absolute;
    $('pathRelative').textContent = paths.relative;
    $('copyAbsolute').disabled = $('copyRelative').disabled = paths.lossy;
    pathStatus.textContent = paths.lossy
      ? '文件或目录名包含无法用 UTF-8 显示的字符。路径仅供查看，已停用复制。'
      : paths.host==='@local'?'相对路径以当前本机目录为起点。'
      : paths.local ? '相对路径以当前课题的本地文件夹为起点。'
      : '相对路径以课题关联的 '+(paths.nas?'NAS':'SSH')+' 根目录为起点，点号（.）表示根目录本身。';
    pathDialog.showModal();
  }
  function pathButton(paths, label) {
    const b = button('',event => {
      // A directory's path button lives inside its expandable summary.
      event.preventDefault();
      event.stopPropagation();
      showPaths(paths,b.ownerDocument);
    },'查看路径 '+label);
    b.className = 'remote-path';
    b.setAttribute('aria-haspopup','dialog');
    b.setAttribute('aria-controls','pathDialog');
    b.append(pathIcon());
    return b;
  }
  async function copyPath(field, label) {
    const request = ++copyRequest, doc = field.ownerDocument;
    try {
      await doc.defaultView.navigator.clipboard.writeText(field.textContent);
      if (request===copyRequest) pathStatus.textContent = '已复制'+label;
    } catch {
      if (request!==copyRequest || !pathDialog.open || field.ownerDocument!==doc) return;
      // The clipboard API may be unavailable in a browser or WebView.
      field.focus();
      const range = doc.createRange();
      range.selectNodeContents(field);
      const selection = doc.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      pathStatus.textContent = '已选中'+label+'，请按 '+(navigator.platform.startsWith('Mac')?'⌘':'Ctrl')+'+C 手动复制。';
    }
  }
  $('copyAbsolute').onclick = () => copyPath($('pathAbsolute'),'绝对路径');
  $('copyRelative').onclick = () => copyPath($('pathRelative'),'相对路径');
  $('pathClose').onclick = () => pathDialog.close();
  pathDialog.onclose = () => {
    if (pathDialog.open) return;
    ++copyRequest;
    $('pathSource').textContent = $('pathAbsolute').textContent = $('pathRelative').textContent = pathStatus.textContent = '';
  };
  $('treeLocation').append(pathIcon());
  function formatSize(size) {
    let unit = 0;
    while (size >= 1024 && unit < 4) { unit++; size /= 1024; }
    return (unit ? size.toFixed(1) : size) + ' ' + ['B','KiB','MiB','GiB','TiB'][unit];
  }
  const listDate = new Intl.DateTimeFormat('zh-CN',{
    year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'
  });
  function treeMetadata(entry) {
    const group = node('span','','tree-meta');
    const size = node('span',entry?'—':'大小','tree-bytes');
    const time = node(entry?'time':'span',entry?'—':'修改时间','tree-modified');
    if(Number.isSafeInteger(entry?.size) && entry.size>=0)size.textContent=formatSize(entry.size);
    if(Number.isFinite(entry?.mtime)){
      const date = new Date(entry.mtime*1000);
      if(Number.isFinite(date.getTime())){
        time.dateTime=date.toISOString();
        time.textContent=listDate.format(date);
        time.title=date.toLocaleString();
      }
    }
    group.append(size,time);
    return group;
  }
  function fileAt(location,{names,parts},{line,endLine,fragment}={}) {
    const name=names.at(-1), ext=name.includes('.')?name.split('.').pop().toLowerCase():'';
    const source=location.local?{host:'本地课题文件夹',local:true,root:location.local}:location;
    // NAS paths are for display only. Requests must use the original binding.
    const body=location.nas ? {project:location.project,nas:location.nas,parts} : {...location,parts};
    return {name,ext,line,endLine,fragment,location,root:source.root,body,paths:entryPaths(source,names,parts)};
  }
  function row(project, entry, parts, names) {
    const file=fileAt({project:project.id,host:project.host,root:project.root,nas:project.nas},
      {names:[...names,entry.name],parts:[...parts,entry.key]});
    const {ext}=file;
    const line = node('div','','remote-row');
    const open = button(entry.name,event => {
      if(window.mtDock?.ignoreClick?.(event,open))return;
      if(window.mtDock?.accepts(file))return window.mtDock.open({...file},open);
      if(window.mtDock?.enabled)return quickPreview.preview({...file},open);
      return treePreview.preview({...file},open);
    });
    open.title = '预览 '+entry.name;
    open.className = 'remote-open';
    window.MossWorkbench?.filename(open,entry.name);
    open.setAttribute('aria-label',entry.name);
    open.dataset.mtType=/^(r|py|sh|md|pdf|csv|tsv|xlsx)$/.test(ext)?ext:
      /^(svg|webp|png|jpe?g|tiff?)$/.test(ext)?'image':'file';
    // Only the verified listing can supply a file. Never put a server path,
    // credentials or command on a DataTransfer or accept an external drop.
    open.onpointerdown=e=>window.mtDock?.beginFile?.(e,file,open);
    const tag = node('span',ext && /^[a-z0-9]{1,5}$/.test(ext) ? ext.toUpperCase() : 'FILE','file-type');
    tag.setAttribute('aria-hidden','true');
    tag.dataset.format = ext;
    const save = button('下载',()=>download(file),'下载 '+entry.name);
    save.prepend(down());
    save.className = 'remote-save';
    save.disabled = open.disabled = !key;
    line.append(tag, open, treeMetadata(entry), save, pathButton(file.paths,entry.name));
    return line;
  }
  async function fetchFile(file, action, signal) {
    const res = await fetch('/api/remote/'+action,{
      method:'POST', signal, body:JSON.stringify(file.body),
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key}
    });
    if (!res.ok) throw Error((await res.json()).error || '无法读取文件。');
    return res;
  }
  function relativeMatch(relative) {
    const names = relative.split('/');
    const parts = names.map(n => btoa(String.fromCharCode(...new TextEncoder().encode(n))));
    return {names,parts};
  }
  async function checkResult(project,location,path,signal) {
    const {parts}=relativeMatch(path);
    const response=await fetchFile({body:{project,...location,parts,fingerprint:true}},'preview',signal);
    return (await response.json()).fingerprint;
  }
  // Both the modal and the research plot use the registered binding. Never
  // reconstruct NAS request parameters from the displayed host or root.
  async function resultFile(project,location,path,signal) {
    if(!key || project!==currentProject()?.id || signal?.aborted)throw Error('请重新打开原课题。');
    let source={project,...location};
    if(location.nas){
      const {location:mounted}=await nasRequest({project,action:'status'},signal);
      if(!mounted || mounted.binding!==location.nas)throw Error('原 NAS 目录已断开。');
      source={...source,root:mounted.root,host:mounted.host?'NAS · '+mounted.host:'NAS'};
    }
    if(project!==currentProject()?.id || signal?.aborted)throw Error('请重新打开原课题。');
    const file=fileAt(source,relativeMatch(path));
    // Only opt into the terminal's extended formats for explicit SSH results.
    if(location.host && /^(svg|tiff?)$/.test(file.ext))file.body.figure=true;
    return file;
  }
  async function readResult(project,location,path,signal) {
    const file=await resultFile(project,location,path,signal);
    return fetchFile(file,'preview',signal);
  }
  async function openResult(project,location,path,focus,expected) {
    const file=await resultFile(project,location,path);
    if(project!==currentProject()?.id || !focus.isConnected)return;
    file.expected=expected;
    return quickPreview.preview(file,focus);
  }
  // Resolve terminal paths against SSH even when the tree is showing a NAS.
  function openTerminal({id,host,root},relative,line,endLine,focus) {
    const project=currentProject();
    if (!key || !root || id!==project?.id || host!==project.host || root!==project.root) return;
    return openMatch({project:id,host,root},relativeMatch(relative),focus,line,endLine);
  }
  function figureFile(project, relative) {
    const {names,parts}=relativeMatch(relative);
    const {id, host, root} = project;
    const body = {project:id, host, root, parts, figure:true};
    const name = names.at(-1);
    return {
      name, relative, body, ext:name.split('.').pop().toLowerCase(),
      read:signal => fetchFile({body},'preview',signal),
      sheet:(snapshot,index,signal)=>readSheet(body,snapshot,index,signal),
      releaseWorkbook,
      watch:async (revision,signal) => (await fetchFile({body:{...body,watch:true,revision}},'preview',signal)).json(),
      download:() => download({name,body})
    };
  }
  async function readSheet(body,snapshot,index,signal) {
    const res=await fetchFile({body:{...body,snapshot,index}},'sheet',signal);
    return res.json();
  }
  function releaseWorkbook(snapshot) {
    // Cleanup must survive aborting the preview's own request.
    fetchFile({body:{snapshot,close:true}},'sheet').catch(()=>{});
  }
  function message(text, error=false) {
    clearTimeout(noticeTimer);
    (quickDialog.open ? quickDialog : server.ownerDocument.body).append(notice);
    notice.hidden = false;
    notice.classList.toggle('failed',error);
    notice.querySelector('span').textContent = text;
    notice.querySelector('button').textContent = transferJob ? '取消' : '关闭';
    if (!transferJob) noticeTimer=setTimeout(()=>{notice.hidden=true;}, error?10000:5000);
  }
  function transfer(ticket, data) {
    if (!transferJob || transferJob.ticket!==ticket) return window.mossTerm?.forwardTransfer?.(ticket,data);
    const name = transferJob.name;
    if (!data.done) {
      message('正在下载 '+name+' · '+formatSize(data.bytes)+' / '+formatSize(data.total));
      return;
    }
    transferJob = null;
    message(data.error || (data.canceled ? '已取消下载' : '已保存 '+name),!!data.error);
  }
  function cancelTransfer(){
    if (!transferJob) {notice.hidden=true;return;}
    if (transferJob.ticket) requestTransfer('cancel-remote',transferJob.ticket);
    else transferJob.controller.abort();
  }
  notice.querySelector('button').onclick=cancelTransfer;
  async function download(file) {
    if (transferJob) {message('正在下载 '+transferJob.name+'，请稍后再试。');return;}
    const controller = new AbortController();
    transferJob = {name:file.name,controller};
    message('正在准备下载 '+file.name);
    try {
      const res = await fetchFile(file,'prepare',controller.signal);
      const {ticket,name,size} = await res.json();
      if (requestTransfer) {
        transferJob.ticket = ticket;
        message('正在下载 '+name+' · '+formatSize(size));
        requestTransfer('save-remote',ticket);
      } else {
        const a = node('a');
        a.href = '/api/remote/download/'+encodeURIComponent(ticket);
        a.download = name;
        document.body.append(a);
        a.click();
        a.remove();
        transferJob = null;
        message('已交给浏览器下载 '+name);
      }
    } catch (err) {
      transferJob = null;
      message(controller.signal.aborted?'已取消下载':err.message,!controller.signal.aborted);
    }
  }

  // Keep the user's wide layout for this window. The compact drawer is transient.
  const server = $('server'), treeToggle = $('fileTreeToggle'), dismiss = $('fileTreeDismiss');
  const compactTree = matchMedia('(max-width:960px)');
  let collapsed = false, drawer = false;
  function updateTree() {
    const visible = compactTree.matches ? drawer : !collapsed;
    const action = visible ? '收起文件树' : '展开文件树';
    treeToggle.setAttribute('aria-expanded', String(visible));
    treeToggle.setAttribute('aria-label', action);
    treeToggle.title = action+' (Ctrl+B)';
    server.classList.toggle('tree-collapsed',collapsed);
    server.classList.toggle('tree-drawer',drawer);
    dismiss.hidden = !drawer;
    pane.inert = drawer;
  }
  function hideDrawer(restore=false) {
    drawer=false;
    updateTree();
    if (restore) treeToggle.focus({preventScroll:true});
  }
  function toggleTree() {
    if(window.mossTerm?.mounted)return window.mossTerm.toggleTree();
    const current=treePreview.active();
    if (!current || quickDialog.open) return;
    if (compactTree.matches) {
      if (drawer) return hideDrawer(true);
      drawer=true;
      updateTree();
      current.origin.scrollIntoView({block:'nearest'});
      dismiss.focus({preventScroll:true});
      return;
    }
    // Reflow text around the visible paragraph without fetching the file again.
    const box=view.getBoundingClientRect();
    const anchor=document.elementFromPoint(box.left+box.width/2,box.top+12)?.closest('.remote-md > *');
    const y=anchor?.getBoundingClientRect().top;
    collapsed=!collapsed;
    updateTree();
    if (anchor && view.contains(anchor)) view.scrollTop+=anchor.getBoundingClientRect().top-y;
    if (!collapsed) current.origin.scrollIntoView({block:'nearest'});
    else if ($('projectFiles').contains(document.activeElement)) treeToggle.focus({preventScroll:true});
  }
  compactTree.addEventListener('change',()=>{
    const wasFocused=$('projectFiles').contains(document.activeElement);
    hideDrawer();
    if (treePreview.active() && wasFocused && !server.hidden) treeToggle.focus({preventScroll:true});
  });
  treeToggle.onclick=toggleTree;
  dismiss.onclick=$('fileTreeShade').onclick=()=>hideDrawer(true);
  document.addEventListener('focusin',e=>{
    if (drawer && !server.contains(e.target) && !e.target.closest('dialog')) hideDrawer();
  });
  document.addEventListener('keydown', e => {
    if (!treePreview.active() || window.mtPreviewWindow?.floating(pane) || server.hidden || e.isComposing || e.defaultPrevented ||
        document.querySelector('dialog:modal') || $('terminal').contains(e.target)) return;
    if (!window.mossTerm?.mounted && e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.code==='KeyB' &&
        !e.target.closest('input,textarea,select,[contenteditable]')) {
      e.preventDefault();
      if (!e.repeat) toggleTree();
      return;
    }
    if (e.key!=='Escape' || (e.target !== document.body && !server.contains(e.target))) return;
    e.preventDefault();
    if (drawer) hideDrawer(true);
    else treePreview.close(true);
  });
  // The two viewers own separate render jobs, canvases and workbook snapshots.
  // Only one copy of the preview controls is connected to the DOM at a time,
  // preserving IDs, the tree reader's scroll position and the active workspace.
  const quickPane = pane.cloneNode(true);
  const template = pane.cloneNode(true);
  const anchor = document.createElement('template');
  // A single top-level window may have multiple workspace frames. Reserve at
  // least half the four transfer slots for user actions, including saves.
  const watching = new Set();
  function reserveWatch() {
    if (watching.size >= 2) return null;
    const release = () => watching.delete(release);
    watching.add(release);
    return release;
  }
  function dockMode(on) {
    if(on && pane.isConnected)pane.replaceWith(anchor);
    if(!on && anchor.isConnected)anchor.replaceWith(pane);
    if(on && treePreview.active()){
      const {file,origin}=treePreview.active();
      server.classList.remove('previewing');
      return {file,origin};
    }
    if(!on && treePreview.active())server.classList.add('previewing');
  }
  function dockFile(project, relative) {
    const {id,host,root}=project;
    return fileAt({project:id,host,root},relativeMatch(relative));
  }
  // Only the selected document has the compatibility IDs. Every instance
  // addresses its own controls by reference, even in a second window.
  function dockViewer(dock) {
    const el=template.cloneNode(true);
    const fields=[el,...el.querySelectorAll('[id]')];
    for(const field of fields){field.dataset.mtField=field.id;field.removeAttribute('id')}
    el.removeAttribute('aria-labelledby');
    el.classList.add('mt-file-pane');
    const viewer=createViewer(el,false,dock);
    return {...viewer,pane:el,primary(on){
      for(const field of fields){
        if(on)field.id=field.dataset.mtField;
        else field.removeAttribute('id');
      }
    }};
  }
  const treePreview = createViewer(pane, false);
  const quickPreview = createViewer(quickPane, true);
  const placeholder = node('div','','file-preview-slot');
  let saved;
  function showQuick(focus) {
    if (quickDialog.open) return;
    window.mtPreviewWindow?.dock(pane);
    saved = {focus, left:view.scrollLeft, top:view.scrollTop};
    placeholder.hidden=pane.hidden;
    if(pane.isConnected)pane.replaceWith(placeholder);
    quickDialog.append(quickPane);
    if (!notice.hidden) quickDialog.append(notice);
    quickDialog.showModal();
  }
  function hideQuick(restore) {
    if (!saved) return;
    const {focus,left,top}=saved;
    saved=null;
    if (quickDialog.contains(notice)) server.ownerDocument.body.append(notice);
    quickPane.remove();
    if(placeholder.isConnected)placeholder.replaceWith(pane);
    quickDialog.close();
    view.scrollTo(left,top);
    if (restore && focus?.isConnected) focus.focus({preventScroll:true});
  }
  quickDialog.oncancel = e => {
    e.preventDefault();
    quickPreview.close(true);
  };
  quickDialog.onclose = () => {
    // Workspace transitions may close all dialogs programmatically.
    if (!quickDialog.open && saved) quickPreview.close(false);
  };
  function hasDraft() {
    return window.mossScriptEditor?.hasDraft() ?? false;
  }
  function canLeave() {
    return window.mossScriptEditor?.canLeave(treePreview.active(),pane.ownerDocument.defaultView) ?? true;
  }
  function closePreview(discard=false) {
    if (discard) window.mossScriptEditor?.discardAll();
    if (pathDialog.open) pathDialog.close();
    quickPreview.close(false);
    treePreview.close(false);
  }

  // Keep the original action nodes with the document. They carry their
  // existing permissions, draft checks and opener across window adoption.
  function fileBar(pane,field,dock) {
    const bar=pane.querySelector('.file-heading'), actions=bar.querySelector('.file-actions-end');
    const identity=bar.querySelector('.file-identity'), tools=field('fileTools');
    const result=field('fileResult'), download=field('fileDownload'), foot=field('fileFoot');
    const size=field('fileSize'), hint=field('fileHint'), title=field('fileTitle');
    const extras=node('div','','mt-file-extras'), panel=node('div','','mt-file-menu');
    const warning=node('div','','mt-file-warning');
    warning.setAttribute('role','status');
    warning.hidden=true;
    pane.classList.add('mt-clean-viewer');
    bar.setAttribute('role','group');
    bar.setAttribute('aria-label','文件工具');
    panel.setAttribute('popover','auto');
    panel.setAttribute('role','group');
    panel.setAttribute('aria-label','文件操作');
    const more=button('···',toggle,'更多文件操作');
    const focus=button('',()=>dock.readFocus?.(),'专注阅读');
    focus.className='mt-read-focus';
    focus.append(icon('M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5'));
    focus.hidden=true;
    more.className='mt-file-more';
    more.popoverTargetElement=panel;
    more.setAttribute('aria-expanded','false');
    result.append('记为研究结果');
    panel.append(identity,extras,result,download,foot);
    pane.append(warning,bar,panel);
    // The original button remains in the menu for keyboard and compact views.
    const quick=button('',()=>download.click(),'下载原文件');
    quick.className='mw-quick-download';
    quick.append(icon('M4 16v4h16v-4M12 3v12m-5-5 5 5 5-5'));
    actions.append(quick,more);
    actions.before(tools,focus);
    // The preview child does not own the opener's path dialog. Make the
    // path selectable there, without requesting a second native dialog.
    const childPath=node('div','','mt-child-path');
    identity.append(childPath);
    function dismiss(){
      if(panel.matches(':popover-open'))panel.hidePopover();
    }
    function toggle(event){
      event.preventDefault();
      if(panel.matches(':popover-open')){dismiss();return}
      childPath.textContent=field('filePath').title;
      const win=pane.ownerDocument.defaultView;
      const box=more.getBoundingClientRect();
      panel.showPopover();
      panel.style.left=Math.max(6,Math.min(box.right-panel.offsetWidth,win.innerWidth-panel.offsetWidth-6))+'px';
      const above=box.top-panel.offsetHeight-7;
      const below=Math.min(box.bottom+7,win.innerHeight-panel.offsetHeight-6);
      panel.style.top=Math.max(6,above>=6?above:below)+'px';
      if(!event.detail)Array.from(panel.querySelectorAll('button')).find(b=>b.offsetWidth&&!b.disabled)?.focus();
    }
    panel.addEventListener('beforetoggle',e=>more.setAttribute('aria-expanded',String(e.newState==='open')));
    panel.addEventListener('click',e=>{if(e.target.closest('button'))dismiss()});
    function closeMenu(e){
      if(e.key!=='Escape'||!panel.matches(':popover-open'))return;
      e.stopPropagation();e.preventDefault();dismiss();more.focus();
    }
    for(const el of [more,panel])el.addEventListener('keydown',closeMenu);
    const state=new MutationObserver(()=>{
      if(pane.hidden)dismiss();
      quick.hidden=download.hidden;quick.disabled=download.disabled;
      const format=field('fileBadge').textContent;
      const meta=[format,size.textContent].filter(Boolean).join(' · ');
      if(pane.dataset.mtMeta!==meta)pane.dataset.mtMeta=meta;
      // Truncation, write errors and stale-source warnings are material to
      // the user's work even when the metadata panel isn't open.
      const text=hint.textContent;
      const important=hint.classList.contains('mt-script-error')||
        /截取|仅预览开头|无法匹配|超出预览|未找到对应|公式仅显示/.test(text);
      const message=[title.title!==title.textContent?title.title:'',important?text:''].filter(Boolean).join(' · ');
      warning.hidden=!message;
      warning.textContent=message;
    });
    state.observe(pane,{attributeFilter:['hidden']});
    state.observe(download,{attributeFilter:['hidden','disabled']});
    for(const el of [size,hint,title,field('fileBadge')])state.observe(el,{childList:true,attributeFilter:['class','title']});
    return {
      extras,
      reader(kind){
        pane.dataset.mtReadKind=kind;
        focus.hidden=!dock.readFocus;
        return window.fileContent.documentReader({pane,view:field('fileView'),tools,dock,icon});
      },
      reset(){
        dismiss();extras.replaceChildren();warning.hidden=true;
        focus.hidden=true;delete pane.dataset.mtReadKind;
      },
      dispose(){state.disconnect()}
    };
  }

  function createViewer(pane,quick,dock) {
    const field = id => pane.querySelector(dock?'[data-mt-field="'+id+'"]':'#'+id);
    const view=field('fileView'), tools=field('fileTools'), hint=field('fileHint');
    const downloadButton=field('fileDownload');
    const resultButton=field('fileResult');
    resultButton.onclick=()=>{
      if(!current || resultButton.hidden)return;
      const {file,fingerprint}=current;
      const path=file.paths.relative.split(file.paths.separator).join('/');
      window.resultBook.capture(file.body,path,fingerprint,resultButton);
    };
    let current;
    downloadButton.prepend(down());
    field('filePath').prepend(pathIcon());
    field('filePath').onclick = () => { if (current) showPaths(current.file.paths,field('filePath').ownerDocument); };
    field('fileSearchAgain').hidden=!key;
    field('fileTreeToggle').hidden=quick||!!dock;
    field('fileClose').onclick = () => close(true);
    const bar=dock?fileBar(pane,field,dock):null;
    function close(restore) {
      if (!current) return;
      if (restore && current.canLeave && !current.canLeave()) return;
      if (restore) current.discard?.();
      if (!dock && !quick) window.mtPreviewWindow?.dock(pane);
      if (pathDialog.open) pathDialog.close();
      const {origin}=current;
      cleanup();
      pane.hidden=true;
      field('fileTitle').textContent = field('fileTitle').title = field('filePathText').textContent = field('filePath').title = '';
      field('fileBadge').textContent='';
      if(dock){bar.dispose();dock.closed();return}
      if (quick) hideQuick(restore);
      else {
        hideDrawer();
        server.classList.remove('previewing');
        if (restore && origin.isConnected) origin.focus({preventScroll:true});
      }
    }
    function cleanup() {
      const old = current;
      current = null;
      resultButton.hidden=true;
      if (old) {
        if (!quick) old.origin.removeAttribute('aria-current');
        old.controller.abort();
        old.stopWatch?.();
        old.reader?.dispose();
        old.dispose?.();
      }
      view.replaceChildren();
      tools.replaceChildren();
      tools.hidden = true;
      bar?.reset();
      hint.textContent = field('fileSize').textContent = '';
      view.className = '';
      view.removeAttribute('aria-busy');
      view.scrollTo(0,0);
    }

    downloadButton.onclick = () => { if(current) download(current.file); };
    function error(s, reason) {
      if (s!==current) return;
      if(s.reader){s.reader.dispose();s.reader=null;bar.reset()}
      view.className='file-empty';
      view.replaceChildren(node('strong','无法预览'),node('p',reason),button('重新读取',s.reload));
      hint.textContent = dock?'可在「更多文件操作」中下载原文件。':
        s.file.body.local?'可点击右上角的「另存为」。':'可点击右上角的「下载原文件」。';
      tools.replaceChildren();
      if (s.back) tools.append(s.back);
      tools.hidden = !s.back;
    }
    async function preview(file,origin,history=[],restore) {
      if (current?.canLeave && !current.canLeave()) return;
      current?.discard?.();
      cleanup();
      if(!dock || !restore?.background)window.mossTerm?.previewPath(file.paths);
      const s = current = {file, origin, controller:new AbortController(),sourceMode:restore?.sourceMode,
        readingTop:restore?.top};
      s.reload=()=>preview(file,origin,history,restore);
      function openFile(target) {
        if (current!==s) return;
        const next=fileAt(file.location,relativeMatch(target.path),target);
        if(dock && window.mtDock.accepts(next))return window.mtDock.open(next,origin);
        history.push({file,sourceMode:s.sourceMode,left:view.scrollLeft,top:view.scrollTop});
        return preview(next,origin,history);
      }
      if (history.length) {
        s.back=button('返回',()=>{
          if (current!==s) return;
          const prev=history.at(-1);
          return preview(prev.file,origin,history.slice(0,-1),prev);
        });
        s.back.title='返回 '+history.at(-1).file.paths.relative;
        tools.append(s.back);
        tools.hidden=false;
      }
      if (!quick && !dock) origin.setAttribute('aria-current','true');
      field('fileTitle').textContent = field('fileTitle').title = file.name;
      field('filePathText').textContent = (quick?(file.body.local||file.body.host==='@local'?'本地 · ':'服务器 · '):'')+file.paths.relative;
      downloadButton.lastChild.textContent=file.body.local?'另存为':'下载原文件';
      downloadButton.title=downloadButton.lastChild.textContent;
      downloadButton.setAttribute('aria-label',downloadButton.title);
      field('filePath').title = file.paths.absolute;
      field('fileBadge').textContent = /^[a-z0-9]{1,5}$/.test(file.ext) ? file.ext.toUpperCase() : 'FILE';
      field('fileBadge').dataset.format = file.ext;
      view.className='file-empty';
      view.setAttribute('aria-busy','true');
      view.append(node('span',file.body.local||file.body.host==='@local'?'正在读取本地文件…':file.body.nas?'正在读取 NAS 文件…':'正在通过 SSH 读取文件…'));
      pane.hidden = false;
      if(dock)dock.ready();
      else if (quick) showQuick(origin);
      else {
        hideDrawer();
        server.classList.add('previewing');
        origin.scrollIntoView({block:'nearest'});
      }
      if(!restore?.background)view.focus({preventScroll:true});
      try {
        const res = await fetchFile(file,'preview',s.controller.signal);
        const kind = res.headers.get('X-Preview-Kind'), size = Number(res.headers.get('X-File-Size'));
        const data = kind==='xlsx' ? await res.json() : await res.arrayBuffer();
        if (current!==s) {
          if (kind==='xlsx') releaseWorkbook(data.snapshot);
          return;
        }
        field('fileSize').textContent = formatSize(size);
        s.fingerprint=res.headers.get('X-File-Fingerprint')||'';
        resultButton.hidden=!window.resultBook || file.paths.lossy || file.body.project<=0;
        if(file.expected && file.expected!==s.fingerprint){
          // Always identify a live file as such when it differs from a saved version.
          field('fileTitle').textContent=(s.fingerprint?'已变化':'未核对')+' · '+file.name;
          field('fileTitle').title='当前文件与所选版本不一定相同。请复核来源。';
        }
        view.replaceChildren();
        view.className = '';
        if (!quick && kind==='text' && window.mossScriptEditor?.mount(s,data,res.headers.get('X-File-Revision'),{
          view, tools, extras:bar?.extras, hint, resultButton, node, button, formatSize, size:field('fileSize'),
          isCurrent:()=>current===s,
          write:async changes => (await fetchFile({body:{...file.body,...changes}},'save-script')).json()
        })) return;
        if(bar&&(kind==='md'||kind==='pdf'))s.reader=bar.reader(kind);
        if (kind==='pdf') await pdfPreview(s,data);
        else if (kind==='image') await imagePreview(s,data);
        else await window.fileContent.render(s,kind,data,size,{
          view,tools,hint,isCurrent:()=>current===s,reload:s.reload,
          openFile:file.paths.lossy ? undefined : openFile,
          sheet:(snapshot,index,signal)=>readSheet(file.body,snapshot,index,signal),releaseWorkbook
        });
        if (current===s && restore && !s.reader) view.scrollTo(restore.left||0,restore.top||0);
        if(current===s && dock && (kind==='pdf'||kind==='image')){
          const rev=res.headers.get('X-File-Revision');
          if(rev)watchFigure(s,rev);
        }
      } catch (err) {
        error(s,err.name==='TypeError'?'读取中断，请检查连接或刷新目录。':err.message);
      } finally {
        if (s===current && !s.sheetRequest) view.removeAttribute('aria-busy');
      }
    }
    // Keep one bounded long-poll per visible chart. Never replace script
    // buffers, scan directories or move focus when a chart is rewritten.
    function watchFigure(s,revision) {
      let timer, request, stopped=false;
      const toggle=button('',()=>{dock.follow=!dock.follow;sync()});
      bar.extras.append(toggle);
      function cancel(){
        clearTimeout(timer);
        request?.abort();
        request=null;
      }
      function sync(){
        cancel();
        toggle.textContent=dock.follow?'自动刷新':'已暂停';
        toggle.setAttribute('aria-pressed',String(dock.follow));
        if(!stopped && dock.follow)timer=setTimeout(check,1200);
      }
      async function check(){
        if(stopped||!dock.follow||current!==s)return;
        if(!view.clientWidth||view.ownerDocument.hidden){timer=setTimeout(check,2500);return}
        const release=window.top.remoteFiles.reserveWatch();
        if(!release){timer=setTimeout(check,1700);return}
        const ctrl=request=new AbortController();
        ctrl.signal.addEventListener('abort',release,{once:true});
        try{
          const res=await fetchFile({body:{...s.file.body,watch:true,revision}},'preview',ctrl.signal);
          const reply=await res.json();
          if(ctrl.signal.aborted||current!==s||stopped)return;
          if(reply.changed){
            return preview(s.file,s.origin,[],{background:true,top:view.scrollTop,left:view.scrollLeft});
          }
          timer=setTimeout(check,1200);
        }catch{
          if(ctrl.signal.aborted||current!==s)return;
          toggle.textContent='刷新重试中';
          timer=setTimeout(check,12000);
        }finally{
          release();
          if(request===ctrl)request=null;
        }
      }
      const visibility=new ResizeObserver(()=>{
        if(!view.clientWidth)cancel();
        else if(!request && !stopped && dock.follow)sync();
      });
      visibility.observe(view);
      s.stopWatch=()=>{stopped=true;visibility.disconnect();cancel()};
      sync();
    }
    async function pdfPreview(s,data) {
      const pdf=await import('/pdf.mjs');
      if (current!==s) return;
      pdf.GlobalWorkerOptions.workerSrc='/pdf.worker.mjs';
      const loading=pdf.getDocument({data,isEvalSupported:false,useSystemFonts:true,enableXfa:false,
        maxImageSize:32000000,stopAtErrors:true});
      let render,seq=0,timer,zoom=dock?.zoom||1,index=dock?.page||s.reader?.page||1;
      // MossTerm opens figures as full pages, while a reader fitted to
      // width keeps its canvas on terminal expansion. Debounce live resizes.
      let lastWidth=0,lastHeight=0,paintedIndex=0;
      const observer = new ResizeObserver(()=>{
        if(!view.clientWidth||!view.clientHeight)return;
        if(view.clientWidth===lastWidth && (!dock||dock.fitWidth||view.clientHeight===lastHeight))return;
        clearTimeout(timer);
        timer=setTimeout(paint,130);
      });
      s.dispose=()=>{
        clearTimeout(timer);
        observer.disconnect();
        render?.cancel();
        loading.destroy().catch(()=>{});
      };
      let doc;
      try { doc = await loading.promise; }
      catch(err) {throw Error(err.name==='PasswordException'?'加密 PDF 请下载后使用本机阅读器打开。':'PDF 内容不完整或不受支持。');}
      if (current!==s) return;
      const prev=button('上一页',()=>go(index-1)), next=button('下一页',()=>go(index+1));
      const page=node('input');
      index=Math.min(index,doc.numPages);
      page.type='number';page.value=String(index);page.min='1';page.max=String(doc.numPages);
      page.setAttribute('aria-label','PDF 页码');
      const minus=button('−',()=>scale(zoom/1.25),'缩小');
      const plus=button('＋',()=>scale(zoom*1.25),'放大');
      const fit=button('适应宽度',()=>{if(dock)dock.fitWidth=true;scale(1)});
      const ratio=dock?button('',()=>{dock.fitWidth=false;scale(1)},'适应页面'):node('span');
      function go(n) {
        index=Math.max(1,Math.min(doc.numPages,Math.round(n)||index));
        page.value=String(index);
        if(dock)dock.page=index;
        s.reader?.turn(index);
        paint();
      }
      function scale(n) {zoom=Math.min(3.1,Math.max(.4,n));if(dock){dock.zoom=zoom;dock.save()}paint();}
      page.onchange=()=>go(Number(page.value));
      page.onkeydown=e=>{if(e.key==='Enter')page.blur();};
      if(!dock||doc.numPages>1){
        if(dock){
          for(const [b,arrow] of [[prev,'‹'],[next,'›']]){
            b.title=b.textContent;b.setAttribute('aria-label',b.title);b.textContent=arrow;
          }
        }
        tools.append(prev,page,node('span','/ '+doc.numPages),next,node('span','','tool-spacer'));
      }
      tools.append(minus,ratio,plus);
      (bar?.extras||tools).append(fit);
      tools.hidden=false;
      view.className='file-pdf';
      s.reader?.pdf(doc,go,index);
      async function paint(){
        if (s!==current) return;
        if (!view.clientWidth||!view.clientHeight) { lastWidth=0; return; }
        lastWidth=view.clientWidth;lastHeight=view.clientHeight;
        render?.cancel();
        const token=++seq;
        prev.disabled=index<=1;next.disabled=index>=doc.numPages;
        ratio.textContent=dock&&!dock.fitWidth&&zoom===1?'适应':Math.round(zoom*100)+'%';
        hint.textContent='正在渲染第 '+index+' 页…';
        try {
          const pdfPage=await doc.getPage(index);
          if (token!==seq || current!==s) return;
          const normal=pdfPage.getViewport({scale:1});
          const available=dock?Math.max(1,view.clientWidth-24):Math.max(200,view.clientWidth-44);
          const fitPage=Math.max(1,view.clientHeight-24)*normal.width/normal.height;
          const width=zoom*(dock&&!dock.fitWidth?Math.min(available,fitPage):available);
          const height=width*normal.height/normal.width;
          const density=Math.min(2,view.ownerDocument.defaultView.devicePixelRatio||1,Math.sqrt(12000000/(width*height)),8000/Math.max(width,height));
          const viewport=pdfPage.getViewport({scale:width/normal.width*density});
          const canvas=node('canvas');
          canvas.width=Math.ceil(viewport.width);
          canvas.height=Math.ceil(viewport.height);
          canvas.style.width=width+'px';
          // Fractional PDF dimensions and raster rounding must not add a
          // scrollbar that repeatedly changes the usable fit width.
          if(dock)canvas.style.height=height+'px';
          canvas.setAttribute('aria-label','第 '+index+' 页');
          render=pdfPage.render({canvasContext:canvas.getContext('2d'),viewport});
          await render.promise;
          if (token!==seq || current!==s) return;
          const old = view.firstElementChild;
          const factor = paintedIndex === index && old?.clientWidth ? width / old.clientWidth : 0;
          const left = view.scrollLeft * factor, top = view.scrollTop * factor;
          view.replaceChildren(canvas);
          paintedIndex = index;
          view.scrollTo(left,top);
          s.reader?.painted(index);
          hint.textContent='第 '+index+' 页，共 '+doc.numPages+' 页';
          pdfPage.cleanup();
        }catch(err){
          if (token===seq && s===current && err.name!=='RenderingCancelledException') error(s,'此页无法显示，请下载原文件查看。');
        }
      }
      observer.observe(view);
    }
    async function imagePreview(s,data) {
      const tiff=/^tiff?$/.test(s.file.ext);
      let img;
      if(tiff){
        img=await window.fileContent.tiff(data,s.controller.signal);
        img.setAttribute('aria-label',s.file.name+' · TIFF 首页');
      }else{
        const mime=({svg:'svg+xml',jpg:'jpeg'})[s.file.ext]||s.file.ext;
        // Load SVG only as an image. Never inject it into the workbench DOM.
        const url=URL.createObjectURL(new Blob([data],{type:'image/'+mime}));
        s.dispose=()=>URL.revokeObjectURL(url);
        img=node('img');img.alt=s.file.name;img.src=url;
        try {await img.decode();} catch {throw Error('图片损坏或无法解码。');}
      }
      if (s!==current) return;
      view.className='file-image';view.append(img);
      if(dock){
        const w=tiff?img.width:img.naturalWidth,h=tiff?img.height:img.naturalHeight;
        const ratio=button('',()=>scale(1),'适应窗口');
        function draw(){
          if(!view.clientWidth||!view.clientHeight)return;
          const fit=Math.max(.001,Math.min((view.clientWidth-24)/w,(view.clientHeight-24)/h,1));
          img.style.width=Math.round(w*(dock.original?1:fit*dock.zoom))+'px';
          img.style.height='auto';
          ratio.textContent=dock.original?'原图':dock.zoom===1?'适应':Math.round(dock.zoom*100)+'%';
        }
        function scale(n,original=false){
          dock.original=original;
          dock.zoom=Math.max(.4,Math.min(3.1,n));
          draw();dock.save();
        }
        img.classList.add('original');
        tools.append(button('−',()=>scale(dock.zoom/1.25),'缩小'),ratio,
          button('＋',()=>scale(dock.zoom*1.25),'放大'));
        bar.extras.append(button('原始大小',()=>scale(1,true)));
        tools.hidden=false;
        hint.textContent=(tiff?'TIFF 首页 · ':'')+w+' × '+h+' px';
        const observer=new ResizeObserver(draw), dispose=s.dispose;
        observer.observe(view);
        s.dispose=()=>{observer.disconnect();dispose?.()};
        draw();
        return;
      }
      const buttonSize=button('原始大小',()=>{
        buttonSize.textContent=img.classList.toggle('original')?'适应窗口':'原始大小';
      });
      tools.append(buttonSize);tools.hidden=false;
      hint.textContent=tiff?'TIFF 首页 · '+img.width+' × '+img.height+' px':img.naturalWidth+' × '+img.naturalHeight+' px';
    }
    return {preview,close,active:()=>current,captureReading:()=>current?.reader?.capture()};
  }
  async function nasRequest(body,signal) {
    return (await fetchFile({body},'nas',signal)).json();
  }
  async function search(body,signal){
    return (await fetchFile({body},'search',signal)).json();
  }
  function openMatch(location,match,focus,line=null,endLine=null){
    const file=fileAt(location,match,{line,endLine});
    if(window.mtDock?.accepts(file))return window.mtDock.open(file,focus);
    return quickPreview.preview(file,focus);
  }
  function previewing() {
    return (!!treePreview.active() && !window.mtPreviewWindow?.floating(pane)) || !!window.mtDock?.hasFiles();
  }
  return {reserveWatch,dockMode,dockFile,dockViewer,row,treeMetadata,cancelTransfer,canLeave,hasDraft,figureFile,openTerminal,pathButton,showPaths,transfer,closePreview,renderMarkdown,previewing,busy:()=>!!transferJob,nasRequest,search,openMatch,openResult,readResult,checkResult,authorized:!!key};
})();
