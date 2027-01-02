'use strict';

// All MossTerm workspaces keep their original xterm surfaces. This layer owns
// the split geometry and document views, including while the PTY is idle.
window.mtDock=(()=>{
  const frame=$('mtWorkspace'), body=$('mtBody'), screen=$('termScreen');
  const make=(tag,cls,text)=>{
    const el=frame.ownerDocument.createElement(tag);el.className=cls;
    if(text!=null)el.textContent=text;
    return el;
  };
  const button=(label,title,fn,cls='')=>{
    const el=make('button',cls,label);
    el.type='button';el.title=title;el.setAttribute('aria-label',title);el.onclick=fn;
    return el;
  };
  const layer=make('div','mt-deck'), headers=make('div','mt-doc-list'), marks=make('div','mt-guides');
  const menu=make('div','mt-dock-menu'), indicator=make('div','mt-drop-guide'), status=make('div','mt-dock-note');
  menu.setAttribute('popover','auto');status.setAttribute('role','status');
  layer.append(marks,indicator,status,menu);
  const terminals=()=>window.projectTerminal.dock;
  const files=new Map(), handles=new Map();
  let reader=null,folded=false,terminalOnly=false,readingChanged=false,readingReady=Promise.resolve();
  const ended=new Set(), reading=new Map();
  const empty=make('div','mt-folded-empty');
  empty.hidden=true;
  const openButton=button('打开 Shell','打开 Shell',()=>toggleTerminal());
  const welcome=make('strong','mt-idle-name');
  const idleTools=make('div','mt-idle-tools');
  idleTools.append(openButton,button('搜索文件','搜索文件',()=>$('mtSearch').click()));
  empty.append(welcome,idleTools);
  layer.append(empty);
  const isFile=id=>id?.startsWith('f:');
  const isTerm=id=>/^[sc]\d{1,2}$/.test(id);
  const sessions=()=>terminals().list();
  const current=id=>sessions().find(s=>s.id===id);
  const label=id=>isFile(id)?id.split('/').pop().slice(id.includes('/')?0:2):id==='start'?'终端':current(id)?.name||id;
  let target=null, model, showing=null, pending=null, restoring=false, changed=false, restore=true;
  let writes=Promise.resolve(), saveTimer, noteTimer, epoch=0, compact=false;
  let dragId=null,pointer=null,hit=null,boxes=[],lastScript=null;
  indicator.hidden=true;
  const doc=()=>frame.ownerDocument, owner=()=>doc().defaultView;
  let size, input, suppress=null, touched=false;
  const ghost=make('span','mt-drag-label');
  ghost.hidden=true;frame.append(ghost);
  const dirty=new MutationObserver(()=>syncDirty());
  function syncDirty(){
    const file=files.get(model?.focus);
    meta.textContent=file?.viewer.pane.dataset.mtMeta||'';
    meta.title=file?.file.paths.relative||'';
    meta.hidden=!meta.textContent;
    for(const group of headers.querySelectorAll('.mt-doc-tab')){
      const file=files.get(group.dataset.id);
      group.toggleAttribute('data-dirty',!!file?.viewer.pane.hasAttribute('data-dirty'));
    }
  }
  function notify(msg){
    status.textContent=msg;
    clearTimeout(noteTimer);noteTimer=setTimeout(()=>status.textContent='',3200);
  }
  function accepts(file){
    return !!target && !file.paths.lossy && !file.body.nas && !file.body.local &&
      file.body.project===target.id && file.body.host===target.host && file.body.root===target.root &&
      mosstermRelative(target.root,file.paths.absolute)===file.paths.relative;
  }
  // Keep navigation history independent of the tab layout. The bound
  // workspace owns the relative paths. Never save document text or headings.
  function remember(id,data){
    if(!target||!files.has(id)||!data)return;
    if(JSON.stringify(reading.get(id))===JSON.stringify(data))return;
    reading.delete(id);reading.set(id,data);
    readingChanged=true;clearTimeout(saveTimer);saveTimer=setTimeout(flush,260);
  }
  function flush(){
    clearTimeout(saveTimer);
    if(!target||restoring)return;
    const project=target,layout={};
    if(restore&&changed){
      const scales={};
      for(const [id,f] of files)if(f.zoom)scales[id]=f.zoom;
      layout.deck=model.serialize(sessions().map(s=>s.id),scales);
    }
    if(readingChanged){
      while(reading.size>24||new TextEncoder().encode(JSON.stringify(Object.fromEntries(reading))).length>24576)
        reading.delete(reading.keys().next().value);
      layout.reading=Object.fromEntries(reading);
    }
    if(!Object.keys(layout).length)return;
    changed=readingChanged=false;
    writes=writes.then(()=>window.mossTerm.command('tree-layout',project,{layout}))
      .catch(()=>{if(target===project)notify('未能保存布局或阅读进度，仍可在本窗口使用。')});
  }
  function save(){
    if(!target || restoring)return;
    touched=changed=true;clearTimeout(saveTimer);saveTimer=setTimeout(flush,180);
  }
  function primary(id){
    if(!files.has(id))return;
    if(showing!==id){
      files.get(showing)?.viewer.primary(false);
      showing=id;files.get(id).viewer.primary(true);
    }
  }
  function select(id){
    if(!target||restoring)return;
    touched=true;
    if(reader&&reader!==id)setReading(null);
    if(!isFile(id)){folded=false;ended.delete(id)}
    if(isFile(id)){
      terminalOnly=false;
      frame.classList.remove('mt-output');
    }
    const same=model.focus===id;
    if(!model.find(id))model.add(id,isFile(id)?showing:model.focus);
    else model.select(id);
    if(pending && isTerm(id)){
      const {anchor,edge}=pending;pending=null;
      if(id!==anchor&&model.find(anchor))model.move(id,anchor,edge);
    }
    if(isFile(id)&&(!same||showing!==id)){
      primary(id);
      const f=files.get(id);
      if(f)window.mossTerm.previewPath(f.file.paths);
    }
    if(!same){save();render()}
  }
  function activate(id,focus=true){
    if(!target||!model.find(id))return;
    if(isTerm(id)){terminals().activate(id,focus);return}
    select(id);render();
    if(!focus)return;
    const p=files.get(id)?.viewer.pane;
    if(p?.isConnected){
      if(window.mtPreviewWindow.floating(p))return window.mtPreviewWindow.open({pane:p});
      (p.querySelector('.mt-script-source')||p.querySelector('[data-mt-field=fileView]')).focus({preventScroll:true});
    }
  }
  function setReading(id){
    reader=id;
    frame.classList.toggle('mt-reading',!!reader);
  }
  function exitReading(){
    if(reader){setReading(null);render();terminals().fit()}
  }
  function readFocus(id){
    if(reader===id){exitReading();return}
    const f=files.get(id);
    if(!f||f.away||!f.viewer.pane.dataset.mtReadKind)return;
    if(!$('mtShade').hidden)$('mtShade').click();
    if(frame.classList.contains('mt-zen'))window.mossTerm.exitZen();
    select(id);setReading(id);render();terminals().fit();
  }
  function focusFile(){
    const order=[model.focus,showing,...model.files()].filter(id=>files.has(id));
    const id=order.find(id=>!files.get(id).away)||order[0];
    if(id){model.select(id);primary(id)}
    return id;
  }
  function toggleTerminal(){
    if(!target)return;
    const visible=boxes.some(b=>!isFile(b.id));
    if(visible){
      terminalOnly=false;folded=true;
      const id=focusFile();
      if(id&&!files.get(id).away)activate(id);
      else{
        render();
        const here=id?files.get(id).placeholder:empty;
        (here===empty?openButton:here.firstChild).focus({preventScroll:true});
      }
    }else{
      const active=current(terminals().active());
      // Restore a live session (including a deliberately folded Codex).
      // Only an explicit open may start a PTY, never layout or socket events.
      if(active&&!active.ended)activate(active.id);
      else openShell();
    }
    terminals().fit();
  }
  function openShell(){
    if(!target)return;
    if(!$('mtShade').hidden)$('mtShade').click();
    return terminals().openShell();
  }
  // Resolve the remote windows into the cached split tree. Only the live
  // inventory can add a connection; saved tab IDs are geometry, not commands.
  function workspaceTabs(ids,remote,focus){
    if(remote && model.find('start') && !files.size && !model.ids().some(isTerm))
      model=createMossLayout({tree:remote,focus},preferredRatio());
    const previous=model.focus;
    for(const id of model.ids().filter(isTerm)){
      if(ids.includes(id))continue;
      ended.delete(id);
      if(!ids.length && model.ids().filter(isTerm).length===1)model.substitute(id,'start');
      else model.remove(id);
    }
    const active=model.leaves().map(n=>n.active);
    for(const id of ids)if(!model.find(id))model.add(id);
    for(const id of active)if(model.find(id))model.select(id);
    if(model.find(previous))model.select(previous);
    else if(ids.length)model.select(ids[0]);
    for(const id of ids)ended.add(id);
    render();
    // An editor, a hidden terminal or a minimized workspace keeps focus.
    if(folded||isFile(model.focus)||reader||compact&&isFile(previous))return [];
    const visible=model.leaves().map(n=>n.active).filter(isTerm);
    return compact||model.solo?[model.focus]:[model.focus,...visible.filter(id=>id!==model.focus)];
  }
  function rekey(oldId,id){
    if(!target||model.find(id)||!model.find(oldId))return;
    model.substitute(oldId,id);
    if(ended.delete(oldId))ended.add(id);
    rerender();
  }
  // Keep the ended tab and output available. Explicitly selecting it
  // restores its pane; no new SSH connection is made.
  function endSession(id){
    if(!target||!model.find(id))return false;
    ended.add(id);
    const active=terminals().active();
    const live=sessions().filter(s=>!s.ended&&s.id!==id);
    const next=live.find(s=>s.id===active)||live.find(s=>model.find(s.id)===model.find(id))||live[0];
    if(model.focus===id){
      if(next)model.select(next.id);
      else if(files.size)focusFile();
    }
    // Move status and shortcut ownership without stealing focus from a
    // document or undoing manual folding when a background SSH shell exits.
    if(!live.length)terminalOnly=false;
    if(next&&active===id)terminals().follow(next.id);
    rerender();return true;
  }
  function close(id){
    if(!target)return;
    const n=model.find(id);
    if(!n)return;
    const other=n.tabs.find(t=>isTerm(t)&&t!==id);
    if(reader===id)setReading(null);
    ended.delete(id);
    if(isTerm(id)&&!sessions().length){
      model.substitute(id,'start');
      if(files.size)focusFile();
    }
    else model.remove(id);
    if(!isTerm(id)){
      const f=files.get(id);
      f?.viewer.captureReading?.();files.delete(id);f?.detach?.();f?.viewer.pane.remove();f?.placeholder.remove();
      if(showing===id){
        showing=null;
        primary(isFile(model.focus)?model.focus:[...files.keys()].at(-1));
      }
      if(lastScript===id){lastScript=null;frame.classList.remove('mt-output')}
    }
    if(files.size&&(model.focus==='start'||ended.has(model.focus)))focusFile();
    if(!files.size||!sessions().length)terminalOnly=false;
    if(!files.size&&!sessions().length)folded=false;
    if(isFile(id)&&isTerm(model.focus)&&model.focus!==terminals().active())
      terminals().activate(model.focus,false);
    save();render();
    return (n.tabs.includes(n.active)&&isTerm(n.active)?n.active:other) || model.leaves().map(g=>g.active).find(isTerm);
  }
  function closeTab(id){
    if(isTerm(id))return terminals().close(id);
    const f=files.get(id);
    if(f?.viewer.active())f.viewer.close(true);
    else if(f)close(id);
  }
  function createFile(file,origin,zoom=1){
    const id='f:'+file.paths.relative;
    // The extended reader renders SVG as an image and decodes the first TIFF page.
    if(/^(svg|tiff?)$/.test(file.ext))file.body.figure=true;
    const f={id,file,zoom,follow:true,save,
      readFocus:()=>readFocus(id),
      readState:()=>reading.get(id),
      saveReadState:data=>{if(files.get(id)===f)remember(id,data)},
      closed:()=>close(id),ready:()=>{if(target)render()}};
    files.set(id,f);
    f.viewer=window.remoteFiles.dockViewer(f);
    const pane=f.viewer.pane;
    pane.setAttribute('aria-label',file.paths.relative);
    // The preview can be adopted into a different document. Keep the
    // shortcut bound to the live pane, including its unsaved editor.
    pane.addEventListener('keydown',e=>closeByKey(e,id));
    layer.prepend(pane);
    dirty.observe(pane,{attributes:true,attributeFilter:['data-dirty','data-mt-meta']});
    pane.addEventListener('pointerdown',()=>{if(target&&layer.contains(pane))select(id)},true);
    pane.addEventListener('focusin',()=>{if(target&&layer.contains(pane))select(id)});
    f.placeholder=make('div','mt-away');
    f.placeholder.hidden=true;
    f.placeholder.append(button(file.name+' ↗','切换到独立窗口',()=>floatFile(id)),
      button('收回预览','收回预览',()=>window.mtPreviewWindow.dock(pane)));
    layer.prepend(f.placeholder);
    function update(away){
      if(away&&reader===id)setReading(null);
      f.away=away;
      if(!away)f.placeholder.hidden=true;
      if(target&&files.get(id)===f){render();terminals().fit()}
    }
    f.detach=window.mtPreviewWindow.attach({
      pane,handle:pane.querySelector('.file-heading'),name:file.name,
      onFloat:()=>update(true),onDock:()=>update(false),onError:notify,valid:()=>!!target&&files.get(id)===f
    });
    f.load=async background=>{
      await readingReady;
      if(files.get(id)===f)return f.viewer.preview(file,origin,[],{background});
    };
    return f;
  }
  function open(file,origin,placement){
    if(!accepts(file))return;
    const id='f:'+file.paths.relative;
    if(files.has(id)){
      if(placement)arrange(id,...placement);
      else activate(id);
      return;
    }
    if(files.size>=16)return notify('已打开 16 个文件，请先关闭一个标签。');
    if(placement&&!canArrange(...placement))return;
    const f=createFile(file,origin);
    if(placement){
      terminalOnly=false;
      model.move(id,...placement);
      primary(id);
      frame.classList.remove('mt-output');
      rerender();
    }else select(id);
    save();
    return f.load(false);
  }
  function openBeside(relative,origin,edge){
    if(!target)return;
    const file=window.remoteFiles.dockFile(target,relative),id='f:'+relative;
    if(!accepts(file))return;
    if(edge==='window'){
      if(!files.has(id))open(file,origin);
      if(files.has(id))floatFile(id);
      return;
    }
    const anchor=model.focus!==id ? model.focus : model.ids().find(t=>t!==id);
    if(anchor)open(file,origin,[anchor,edge]);
    else activate(id);
  }
  async function mount(project){
    if(target||!project?.root)return;
    const version=++epoch;
    // Linked projects can already own live PTYs when their DOM is adopted
    // by the detached workspace. Never replace or reconnect those sessions.
    const prior=terminals().snapshot();
    target=project;model=createMossLayout(prior,preferredRatio());touched=changed=false;restoring=false;restore=true;
    welcome.dir='auto';
    welcome.textContent=project.id>0?project.name:project.root.split('/').filter(Boolean).at(-1)||'/';
    welcome.title=project.root;
    ended.clear();reading.clear();readingChanged=folded=terminalOnly=false;
    const prefs=writes.then(()=>window.mossTerm.command('tree-layout',project));
    readingReady=prefs.then(saved=>{
      if(version===epoch)for(const [id,value] of Object.entries(saved.reading||{}))reading.set(id,value);
    }).catch(()=>{});
    const parked=window.remoteFiles.dockMode(true);
    body.append(layer);frame.classList.add('mt-unified');installLine();
    input=new AbortController();
    bindInput(input.signal);
    size=new (owner().ResizeObserver)(()=>{if(target){render();terminals().fit()}});
    size.observe(layer);size.observe(screen);
    projectTerminal.layout();
    render();
    try{
      const [,saved]=await Promise.all([window.mossTerm.display,prefs]);
      if(version!==epoch)return;
      restore=window.mossTermAppearance?.restoreLayout!==false;
      let deck=restore?saved.deck:null;
      if(touched||files.size)return;
      // The directory preference is read asynchronously. Keep a restored
      // custom split intact, but reuse this ratio for future document tabs.
      const ratio=Number.isFinite(saved.workRatio)?saved.workRatio/100:preferredRatio();
      model.setPreferredRatio(ratio);
      const incoming=parked&&accepts(parked.file)?parked:null;
      if(!deck||(prior&&!createMossLayout(deck).ids().some(isFile))||
         (!deck.tree.axis&&deck.tree.tabs.length===1&&deck.tree.tabs[0]==='s1')){
        if(incoming)open(incoming.file,incoming.origin);
        return;
      }
      restoring=true;
      model=createMossLayout(deck,ratio);
      // An explicit setting can be changed from MossLab while the dock is
      // closed. Reapply only to the document/terminal row, never a free split.
      const row=model.rowSplit();
      if(row&&Number.isFinite(saved.workRatio))row.ratio=ratio;
      if(prior){
        const live=sessions().map(s=>s.id);
        // Keep saved document groups. A PTY closed in MossLab stays closed;
        // sessions opened there between visits are inserted into the layout.
        for(const id of live)if(!model.find(id))model.add(id,isFile(id)?showing:model.focus);
        for(const id of deck.order)if(!live.includes(id))model.remove(id);
        if(model.find(prior.focus))model.select(prior.focus);
      }
      const reopen=model.ids().filter(isFile);
      for(const id of reopen) {
        const file=window.remoteFiles.dockFile(project,id.slice(2));
        createFile(file,$('mtTree'),deck.zoom[id]||1);
      }
      primary(isFile(deck.focus)?deck.focus:reopen[0]);
      if(!prior&&deck.order.length)terminals().restore(deck.order,isTerm(deck.focus)?deck.focus:
        model.leaves().map(n=>n.active).find(isTerm));
      for(const s of sessions())if(s.dormant||s.ended&&!s.script&&!target.local_shell)ended.add(s.id);
      if(files.size&&(model.focus==='start'||ended.has(model.focus)))focusFile();
      restoring=false;
      render();
      // Bound parallelism so large saved layouts leave the transfer pool
      // available for interactive requests. Closed files are never reopened.
      const queue=reopen.map(id=>files.get(id));
      if(incoming&&!files.has('f:'+incoming.file.paths.relative))open(incoming.file,incoming.origin);
      async function read(){
        while(queue.length&&version===epoch){
          const f=queue.shift();
          if(files.get(f.id)===f)await f.load(true);
        }
      }
      await Promise.all([read(),read()]);
    }catch(error){
      if(version===epoch){restoring=false;notify('上次布局读取不完整，可以手动打开文件。')}
    }finally{
      if(version===epoch && !prior && !project.local_shell && restore && !touched)
        terminals().restoreWorkspace();
    }
  }
  function unmount(){
    window.mtPreviewWindow?.dockAll();
    if(!target)return;
    terminalOnly=false;
    const returning=target.id>0?{tree:model.tree,focus:model.focus}:null;
    for(const f of files.values())f.viewer.captureReading?.();
    flush();setReading(null);epoch++;target=null;restoring=false;showing=null;lastScript=null;pending=null;
    clearDrag();suppress=null;input.abort();size.disconnect();dirty.disconnect();
    for(const f of files.values()){f.detach();f.viewer.close(false);f.viewer.pane.remove();f.placeholder.remove()}
    releaseLine();files.clear();handles.clear();marks.replaceChildren();headers.replaceChildren();
    menu.hidePopover?.();layer.remove();status.textContent='';
    frame.classList.remove('mt-unified','mt-output','mt-mixed','mt-solo','mt-terminal-only');
    window.remoteFiles.dockMode(false);
    return returning;
  }
  function scriptOutput(show){
    if(!target)return;
    if(show){
      lastScript=showing;
      model.unzoom();
      const id=terminals().active();
      if(id)select(id);
      render();
    }
  }
  function back(){
    if(!target||!lastScript||!files.has(lastScript))return false;
    activate(lastScript);return true;
  }
  function rect(el,x,y,w,h){
    const a=[x,y,w,h].map(v=>Math.max(0,Math.round(v))+'px');
    for(const [i,k] of ['left','top','width','height'].entries())if(el.style[k]!==a[i])el.style[k]=a[i];
  }
  function rerender(){render();terminals().fit();save()}
  function preferredRatio(){
    return (window.MossWorkbench?.get()?.ratio||60)/100;
  }
  function getRatio(){
    const row=target&&model?.rowSplit();
    return row?Math.round(row.ratio*100):null;
  }
  function setRatio(percent){
    if(!target||!Number.isFinite(percent)||percent<5||percent>95)return;
    setReading(null);folded=terminalOnly=false;
    model.setRatio(percent/100);
    const active=terminals().active(), n=model.find(active);
    if(n && n!==model.find(model.focus))n.active=active;
    // A row preset is a view change, never permission to open a new PTY.
    rerender();
  }
  function resizeHandle(n){
    let bar=handles.get(n);
    if(bar)return bar;
    bar=make('div','mt-resize');
    handles.set(n,bar);marks.append(bar);
    bar.tabIndex=0;bar.setAttribute('role','separator');
    bar.title=n===model.rowSplit()?'拖动调整比例，双击复位':'拖动调整比例，双击均分';
    bar.setAttribute('aria-label','调整窗格大小');
    bar.dataset.axis=n.axis;
    bar.setAttribute('aria-orientation',n.axis==='x'?'vertical':'horizontal');
    const commit=()=>{
      if(n===model.rowSplit())document.dispatchEvent(new CustomEvent('moss-split-change',{detail:{ratio:getRatio()}}));
    };
    const set=(r,drag=false)=>{
      n.ratio=Math.min(bar.max,Math.max(bar.min,r));
      if(n===model.rowSplit())model.setPreferredRatio(n.ratio);
      rerender();
      if(!drag)commit();
    };
    bar.onlostpointercapture=commit;
    bar.onpointerdown=e=>{if(e.button===0){e.preventDefault();bar.setPointerCapture(e.pointerId)}};
    bar.onpointermove=e=>{
      if(!bar.hasPointerCapture(e.pointerId))return;
      const r=layer.getBoundingClientRect();
      set(((n.axis==='x'?e.clientX-r.left:e.clientY-r.top)-bar.base-2)/bar.space,true);
    };
    const reset=()=>set(n===model.rowSplit() ? .6 : .5);
    bar.ondblclick=reset;
    bar.onkeydown=e=>{
      if(e.key==='Home'){e.preventDefault();reset();return}
      const i=(n.axis==='x'?['ArrowLeft','ArrowRight']:['ArrowUp','ArrowDown']).indexOf(e.key);
      if(i>=0){e.preventDefault();set(n.ratio+(i?.04:-.04))}
    };
    return bar;
  }
  function floatFile(id){
    const f=files.get(id);if(!f)return;
    primary(id);
    window.mtPreviewWindow.open({pane:f.viewer.pane});
  }
  function maximize(id){
    if(files.get(id)?.viewer.pane.dataset.mtReadKind)return readFocus(id);
    terminalOnly=false;model.maximize(id);
    if(isTerm(id))terminals().activate(id);
    else primary(id);
    rerender();
  }
  // The same native session controls live in exactly one document at a
  // time. Keep their click, keyboard, drag, accessibility and reconnect
  // handlers intact through a detach/return cycle.
  const line=make('div','mt-top-line'),meta=make('span','mt-file-meta');
  // Keep session buttons in the same DOM branch through layout changes,
  // including while dragging a tab. Only their visual placement changes.
  const strip=make('div','mt-session-strip');
  const tools=make('div','mt-terminal-actions');
  const fold=button('−','收起终端窗格',toggleTerminal,'mt-hide-console');
  const tone=button('','切换为暖白终端',()=>{
    window.MossWorkbench.update({tone:lightTerminal()?'pine':'light'});
    projectTerminal.focusTerminal();
  },'mt-console-tone');
  const expand=button('','最大化终端',maximizeTerminal,'mt-max-console');
  const pair=button('','左右分屏',togglePair,'mt-split-console');
  pair.append($('termSplit').querySelector('svg').cloneNode(true));
  tools.append(tone,pair,expand,fold);
  function lightTerminal(){
    const mode=window.MossWorkbench?.get()?.tone;
    return mode==='light'||(mode==='theme'&&['mist','clear-light'].includes(document.documentElement.dataset.theme));
  }
  function icon(btn,label,path){
    if(btn.dataset.symbol===path)return;
    btn.dataset.symbol=path;
    btn.title=label;btn.setAttribute('aria-label',label);
    const ns='http://www.w3.org/2000/svg';
    const svg=doc().createElementNS(ns,'svg'),p=doc().createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
    p.setAttribute('d',path);svg.append(p);btn.replaceChildren(svg);
  }
  function palette(){
    tone.hidden=!window.MossWorkbench;
    if(tone.hidden)return;
    if(lightTerminal())icon(tone,'切换为深松绿终端','M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z');
    else icon(tone,'切换为暖白终端','M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5');
  }
  document.addEventListener('moss-workbench-change',palette);
  window.addEventListener('mossthemechange',palette);
  // Hiding documents is a projection of the split tree. The full pane
  // arrangement, terminal groups and unsaved editors all stay mounted.
  function maximizeTerminal(){
    if(!target)return;
    const active=terminals().active();
    if(!active||!model.find(active))return;
    if(!files.size)return;
    terminalOnly=!terminalOnly;
    model.unzoom();setReading(null);folded=false;
    if(terminalOnly)activate(active);
    render();terminals().fit();projectTerminal.focusTerminal();
  }
  function togglePair(){
    const id=terminals().active(), n=model.find(id);
    const visible=boxes.filter(b=>isTerm(b.id));
    if(!n)return;
    if(visible.length===2 && !model.solo){
      const other=visible.find(b=>b.id!==id);
      const adjacent=other&&model.find(other.id);
      if(adjacent&&adjacent!==n&&adjacent.tabs.every(isTerm)){
        for(const tab of [...adjacent.tabs])model.move(tab,id,'center');
        model.select(id);rerender();projectTerminal.focusTerminal();return;
      }
    }
    const other=n.tabs.find(t=>isTerm(t)&&t!==id&&current(t)?.ended===false);
    if(visible.length!==1||!other||compact||model.leaves().length>=9||visible[0].w<360)
      return options(id,pair);
    // Prefer Shell on the left. Reuse the second live tab without issuing
    // a command, launching another lane, or moving the keyboard focus.
    model.move(other,id,id.startsWith('c')&&other.startsWith('s')?'left':'right');
    model.select(id);rerender();projectTerminal.focusTerminal();
  }
  const showTerm=button('','显示终端窗格',toggleTerminal,'mt-show-console');
  showTerm.append($('mtSessions').querySelector('svg').cloneNode(true));
  function menuButton(id,title,cls,open){
    const trigger=button('···',title,event=>{
      event.preventDefault();
      if(trigger.getAttribute('aria-expanded')==='true')menu.hidePopover();
      else open(trigger);
    },cls);
    // Associate the invoker with the native popover so pressing it a second
    // time does not light-dismiss on pointerdown and then reopen on click.
    trigger.id=id;trigger.popoverTargetElement=menu;
    trigger.setAttribute('aria-haspopup','true');trigger.setAttribute('aria-expanded','false');
    menu.addEventListener('beforetoggle',e=>{
      if(e.newState==='closed')trigger.setAttribute('aria-expanded','false');
    });
    return trigger;
  }
  const more=menuButton('mtMore','更多操作','mt-more',workspaceMenu);
  const fileTools=menuButton('mtTreeMore','文件树操作','mt-tree-more',treeMenu);
  const origins=[];
  function borrow(node,to,before=null){
    const mark=doc().createComment('MossTerm');
    node.before(mark);origins.push([mark,node]);to.insertBefore(node,before);
  }
  function syncTools(){
    if(!target)return;
    const rail=$('mtRail'),tree=$('mtTree'),search=$('mtSearch');
    // With the optional activity rail off, use the same controls in
    // the title row and directory header. Restore the saved order on exit.
    if(rail.hidden){
      tree.hidden=search.hidden=false;
      line.prepend(tree);
      fileTools.before(search);
    }
  }
  function installLine(){
    $('mtStage').append(line);
    $('projectFiles').querySelector('.file-actions').append(fileTools);
    borrow($('termSessions'),$('termStatusBar'),$('termSettings'));
    $('termSessions').before(meta);
    borrow($('termTabs'),line);
    $('termTabs').setAttribute('aria-label','终端与文件');
    strip.append(...$('termTabs').children,tools);
    palette();
    // The comment left by borrow(termSessions) still marks the final slot.
    $('termTabs').prepend(strip,headers);
    for(const name of ['termInline','termAlert','termCollapse'])borrow($(name),line);
    line.append(showTerm,more);
    window.MossWorkbench?.controls(line,more);
    syncTools();
  }
  function releaseLine(){
    for(const id of ['mtTree','mtSearch'])if(!$('mtRail').contains($(id)))$('mtRail').append($(id));
    fileTools.remove();headers.remove();meta.remove();tools.remove();
    strip.replaceWith(...strip.children);
    $('termTabs').setAttribute('aria-label','SSH 会话');
    while(origins.length){const [mark,node]=origins.pop();mark.replaceWith(node)}
    for(const s of sessions()){
      s.tab.classList.remove('mt-selected','mt-history-only');
      s.button.removeEventListener('contextmenu',sessionOptions);
      delete s.tab.dataset.session;
      s.surface.classList.remove('mt-pane-focus');
    }
    line.remove();delete headers.dataset.signature;
  }
  function syncTabs(live){
    const selected=model.focus, ids=model.files();
    const shortcut=window.mossKeys.label('terminalFileClose');
    const signature=JSON.stringify([shortcut,ids.map(id=>[id,!!files.get(id)?.away])]);
    if(headers.dataset.signature!==signature){
      headers.dataset.signature=signature;
      headers.replaceChildren();
      for(const id of ids){
        const group=make('div','mt-doc-tab');
        group.dataset.id=id;
        const pin=button(label(id),id.slice(2)+' · 拖动分屏，双击聚焦',event=>{
          if(!ignoreClick(event,pin))activate(id);
        },'mt-tab-target');
        window.MossWorkbench?.filename?.(pin,label(id));
        pin.dataset.format=files.get(id)?.file.ext||'';
        if(['md','markdown','pdf'].includes(pin.dataset.format))pin.title=id.slice(2)+' · 双击专注阅读';
        pin.dataset.kind='file';
        pin.onpointerdown=e=>beginMove(e,id,pin);
        pin.ondblclick=()=>maximize(id);
        pin.oncontextmenu=e=>{e.preventDefault();options(id,pin)};
        pin.onkeydown=e=>{
          if(!e.altKey||!e.shiftKey||!['ArrowLeft','ArrowRight'].includes(e.key))return;
          const list=model.files(),from=list.indexOf(id),step=e.key==='ArrowLeft'?-1:1;
          if(!list[from+step])return;
          e.preventDefault();e.stopPropagation();
          model.reorderFile(id,list[from+(step<0?-1:2)]);
          rerender();
          Array.from(headers.children).find(t=>t.dataset.id===id)?.firstChild.focus();
        };
        const close=button('×','关闭 '+label(id),()=>closeTab(id),'mt-tab-x');
        close.title+=' ('+shortcut+')';
        close.setAttribute('aria-keyshortcuts',window.mossKeys.aria('terminalFileClose'));
        group.append(pin,close);
        group.classList.toggle('mt-floating',!!files.get(id)?.away);
        headers.append(group);
      }
    }
    headers.hidden=!ids.length||terminalOnly;
    line.classList.toggle('mt-idle',!live);
    const tabs=sessions();
    const runningShell=tabs.some(s=>s.kind==='shell'&&!s.script&&!s.ended);
    for(const s of tabs){
      // Keep finished output in the session list, outside the document strip.
      const archive=s.kind==='shell'&&!s.script&&s.ended&&!s.dormant&&ended.has(s.id)&&!runningShell;
      s.tab.classList.toggle('mt-history-only',archive);
      s.tab.dataset.session=s.id;
      s.tab.classList.toggle('mt-selected',s.id===selected);
      s.button.addEventListener('contextmenu',sessionOptions);
    }
    const activeDoc=boxes.find(b=>b.id===showing)||boxes.find(b=>isFile(b.id));
    for(const group of headers.children){
      const on=group.dataset.id===selected;
      group.classList.toggle('mt-current-doc',group.dataset.id===activeDoc?.id);
      group.firstElementChild.setAttribute('aria-pressed',String(on));
      if(!on)continue;
      const left=group.offsetLeft,right=left+group.offsetWidth;
      if(left<headers.scrollLeft)headers.scrollLeft=left;
      else if(right>headers.scrollLeft+headers.clientWidth)headers.scrollLeft=right-headers.clientWidth;
    }
    syncDirty();
  }
  headers.onwheel=e=>{
    if(!e.ctrlKey&&e.deltaY&&headers.scrollWidth>headers.clientWidth){
      headers.scrollLeft+=e.deltaY;e.preventDefault();
    }
  };
  function sessionOptions(e){
    const id=e.currentTarget.parentElement.dataset.session;
    if(target&&id){e.preventDefault();options(id,e.currentTarget)}
  }
  function showMenu(anchor){
    if(!menu.children.length)return;
    menu.showPopover({source:anchor});
    if(anchor===more||anchor===fileTools)anchor.setAttribute('aria-expanded','true');
    const box=anchor.getBoundingClientRect();
    menu.style.left=Math.max(4,Math.min(owner().innerWidth-menu.offsetWidth-5,box.left))+'px';
    menu.style.top=Math.max(4,Math.min(owner().innerHeight-menu.offsetHeight-5,box.bottom))+'px';
    menu.querySelector('button:enabled')?.focus({preventScroll:true});
  }
  function menuActions(anchor,actions){
    if(menu.matches(':popover-open'))menu.hidePopover();
    menu.replaceChildren();
    for(const [id,title,fn] of actions){
      const source=id&&$(id);
      if(!fn&&(!source||source.hidden))continue;
      const action=button(title,source?.title||title,()=>{
        menu.hidePopover();anchor.focus({preventScroll:true});
        if(fn)fn();else source.click();
      });
      action.disabled=!!source?.disabled;
      if(source)action.dataset.action=id;
      menu.append(action);
    }
    showMenu(anchor);
  }
  function treeMenu(anchor){
    const actions=['mtFold','mtExpand','mtLocate','mtFollow','mtFavorites','mtTreeDone']
      .map(id=>[id,$(id).title||$(id).getAttribute('aria-label')]);
    menuActions(anchor,actions);
  }
  function workspaceMenu(anchor){
    const live=!$('termLive').hidden;
    menuActions(anchor,[
      [null,'新建 Shell',()=>terminals().launch('shell')],
      [live?'termCenter':'termCenterStart','会话中心'],
      [null,boxes.some(b=>!isFile(b.id))?'收起终端窗格':'显示终端窗格',toggleTerminal],
      ...(live?[
        [null,'全部会话与重命名',()=>$('termSessions').click()],
        ['termExcerpt','摘录终端内容'],['termPasteImage','粘贴图片'],['termFigure','按路径查看文件'],
      ]:[]),
      ...(files.size && live?[[null,terminalOnly?'恢复文稿':'最大化终端',maximizeTerminal]]:[]),
      [null,'当前标签与分屏',()=>options(model.focus,anchor)],
      ['termFocus','沉浸模式'],
      [null,'搜索文件',()=>$('mtSearch').click()],
      [null,'工作空间与布局',()=>window.mossTerm.openLayout()],
      [null,'终端设置',()=>$('termSettings').click()]
    ]);
  }
  // A full-width console below the documents gets its own session strip.
  // Small, side-by-side or freely mixed layouts keep the unified tab row.
  function placeSessions(width){
    const consoles=boxes.filter(b=>isTerm(b.id));
    showTerm.hidden=!!consoles.length||!files.size;
    const low=consoles[0];
    const below=!!low&&low.y>0&&low.h>=150&&width>=410&&
      consoles.every(c=>c.y===low.y&&c.h===low.h)&&
      boxes.every(b=>isTerm(b.id)||b.y+b.h<=low.y);
    strip.classList.toggle('mt-console-strip',below);
    tools.hidden=!consoles.length||(!below&&files.size>0&&!terminalOnly);
    expand.hidden=!files.size;
    const label=consoles.length===2?'合并分屏':'左右分屏';
    if(pair.dataset.label!==label){
      pair.dataset.label=pair.title=label;pair.setAttribute('aria-label',label);
    }
    if(terminalOnly)icon(expand,'恢复文稿','M3 9h12v12H3zM9 6V3h12v12h-3');
    else icon(expand,'最大化终端','M8 4H4v4m12-4h4v4M4 16v4h4m8 0h4v-4');
    if(!below)return 0;
    const origin=line.getBoundingClientRect(), deck=layer.getBoundingClientRect();
    const height=36;
    // The optional activity bar, parent frame and resizable directory all
    // affect the origin. Measure the live deck rather than duplicating CSS.
    strip.style.left=(deck.left-origin.left)+'px';
    strip.style.top=(deck.top-origin.top+low.y)+'px';
    strip.style.width=width+'px';
    strip.style.height=height+'px';
    return height;
  }
  function render(){
    if(!target)return;
    const live=!$('termLive').hidden;
    const width=Math.min(layer.clientWidth,(live&&screen.clientWidth)||Infinity), height=layer.clientHeight;
    // 'start' only remembers where to put the next PTY. Never reserve
    // screen space or a tab for it, even in previously saved layouts.
    const visible=id=>id==='start'||(!isFile(id)&&(!live||folded||ended.has(id)));
    let group=model.visible(id=>visible(id)||(terminalOnly&&isFile(id)));
    if(!group&&terminalOnly){
      terminalOnly=false;group=model.visible(visible);
    }
    if(frame.classList.contains('mt-terminal-only')!==terminalOnly){
      frame.classList.toggle('mt-terminal-only',terminalOnly);
      window.MossWorkbench?.refresh?.();
    }
    empty.hidden=!!group;
    if(!group){
      const label=sessions().some(s=>!s.ended)?'恢复终端':'打开 Shell';
      if(openButton.dataset.action!==label){
        openButton.dataset.action=label;
        openButton.textContent=openButton.title=label;
        openButton.setAttribute('aria-label',label);
      }
    }
    const zen=frame.classList.contains('mt-zen');
    const multi=!!group?.axis, mixed=multi||(!terminalOnly&&files.size>0);
    frame.classList.toggle('mt-mixed',mixed);
    const limits=new Map(), gap=4;
    function measure(n){
      if(n.tabs)return {w:178,h:120};
      const a=measure(n.a),b=measure(n.b);
      limits.set(n,{a,b});
      return n.axis==='x'?{w:a.w+b.w+gap,h:Math.max(a.h,b.h)}:{w:Math.max(a.w,b.w),h:a.h+b.h+gap};
    }
    const min=group&&measure(group);
    compact=multi&&(min.w>width||min.h>height||owner().innerWidth<=760);
    const single=compact||model.solo||zen||reader;
    const shown=group&&single?(model.leaves(group).find(n=>n.active===model.focus)||model.leaves(group)[0]):group;
    const at=new Map(),bars=new Set();
    boxes=[];
    function place(n,x,y,w,h){
      if(!n)return;
      if(n.tabs){
        const id=n.active;
        boxes.push({x,y,w,h,id});
        at.set(id,[x,y,w,h]);return;
      }
      const across=n.axis==='x',size=across?'w':'h',space=(across?w:h)-gap;
      const {a,b}=limits.get(n),bar=resizeHandle(n.source||n);
      bars.add(n.source||n);
      bar.min=Math.max(.05,a[size]/space);bar.max=Math.min(.95,1-b[size]/space);
      bar.base=across?x:y;bar.space=space;
      const p=Math.round(space*Math.max(bar.min,Math.min(bar.max,n.ratio)));
      bar.setAttribute('aria-valuemin',Math.round(bar.min*100));
      bar.setAttribute('aria-valuemax',Math.round(bar.max*100));
      bar.setAttribute('aria-valuenow',Math.round(p*100/space));
      if(across){
        rect(bar,x+p,y,gap,h);place(n.a,x,y,p,h);place(n.b,x+p+gap,y,space-p,h);
      }else{
        rect(bar,x,y+p,w,gap);place(n.a,x,y,w,p);place(n.b,x,y+p+gap,w,space-p);
      }
    }
    place(shown,0,0,width,height);
    const stripHeight=placeSessions(width);
    layer.classList.toggle('mt-multi-view',boxes.length>1);
    syncTabs(live);
    for(const [n,el] of handles)if(!bars.has(n)){el.remove();handles.delete(n)}
    for(const s of sessions()){
      const box=at.get(s.id);
      s.surface.hidden=!box||!live;
      s.surface.classList.toggle('mt-pane-focus',multi&&s.id===model.focus);
      if(box){let [x,y,w,h]=box;rect(s.surface,x+10,y+7+stripHeight,w-16,h-12-stripHeight)}
    }
    for(const [id,f] of files){
      const pane=f.viewer.pane,box=at.get(id);
      if(pane.ownerDocument===doc()){
        pane.hidden=!box;
        const focus=pane.querySelector('.mt-read-focus');
        if(focus){
          const on=id===reader;
          focus.setAttribute('aria-pressed',String(on));
          focus.title=on?'退出专注阅读 (Esc)':'专注阅读';
          focus.setAttribute('aria-label',on?'退出专注阅读':'专注阅读');
        }
        pane.classList.toggle('mt-pane-focus',multi&&id===model.focus);
        if(box)rect(pane,...box);
      }
      if(f.away){
        f.placeholder.hidden=!box;
        if(box)rect(f.placeholder,...box);
      }
    }
  }

  function canArrange(to,edge){
    if(!target||!model.find(to))return false;
    if(edge!=='center' && model.leaves().length>=9){
      notify('已达分屏上限，请先合并窗格。');return false;
    }
    return true;
  }
  function arrange(id,to,edge,before){
    if(!canArrange(to,edge)||!model.find(id))return;
    model.move(id,to,edge,before);
    if(isTerm(id))terminals().reorder(model.ids().filter(isTerm));
    activate(id);rerender();
  }
  function options(id,anchor){
    if(!id||!target)return;
    if(menu.matches(':popover-open'))menu.hidePopover();
    menu.replaceChildren();
    function add(label,fn){
      menu.append(button(label,label,()=>{menu.hidePopover();fn()}));
    }
    const n=model.find(id);
    if(!n)return;
    if(isFile(id))add('查看并复制路径',()=>window.remoteFiles.showPaths(files.get(id).file.paths,doc()));
    if(isFile(id))add(files.get(id)?.away?'收回独立预览':'在独立窗口打开',()=>{
      const f=files.get(id);
      if(f?.away)window.mtPreviewWindow.dock(f.viewer.pane);
      else floatFile(id);
    });
    add(files.get(id)?.viewer.pane.dataset.mtReadKind?(reader===id?'退出专注阅读':'专注阅读'):(model.solo?'还原布局':'放大当前窗格'),()=>maximize(id));
    if(n.tabs.length>1){
      const other=n.tabs.find(t=>t!==id);
      for(const [key,label] of [['left','左'],['right','右'],['top','上'],['bottom','下']])
        add('向'+label+'拆分当前标签',()=>arrange(id,other,key));
    }
    for(const dest of model.leaves())if(dest!==n&&dest.active!=='start'){
      add('移入 '+label(dest.active),()=>arrange(id,dest.active,'center'));
    }
    if(isTerm(id)){
      if(current(id)?.ended)add('重新连接',()=>terminals().retry(id));
      add('重命名',()=>terminals().rename(id));
      if(current(id)?.persistent && current(id).ready){
        add('后台保留',()=>terminals().close(id,'keep'));
        if(current(id).workspace)add('结束终端…',()=>terminals().close(id,'end'));
      }
    }
    for(const edge of ['right','bottom'])add(edge==='right'?'右侧新建 Shell':'下方新建 Shell',async()=>{
      const plan=pending={anchor:id,edge};
      try{await terminals().launch('shell',{id,axis:edge==='right'?'x':'y'})}finally{if(plan===pending)pending=null}
    });
    add('合并为单窗格',()=>preset('single'));
    if(id!=='start')add('关闭标签',()=>closeTab(id));
    showMenu(anchor);
  }
  function preset(mode){
    if(!target)return;
    setReading(null);folded=terminalOnly=false;
    model.preset(mode);
    const id=terminals().active(), n=model.find(id);
    if(n && n!==model.find(model.focus))n.active=id;
    rerender();
  }
  function split(){options(terminals().active()||model.focus,more)}
  function clearDrag(){
    clearTabHint();dragId=pointer=hit=null;indicator.hidden=ghost.hidden=true;
    frame.classList.remove('mt-moving');
  }
  function clearTabHint(){
    for(const el of headers.querySelectorAll('[data-insert]'))delete el.dataset.insert;
  }
  function indicate(e){
    clearTabHint();
    const el=doc().elementFromPoint(e.clientX,e.clientY)?.closest('.mt-doc-tab,[data-session]');
    if(el&&line.contains(el)){
      indicator.hidden=true;hit=null;
      const id=el.dataset.id||el.dataset.session;
      if(id===dragId)return;
      if(isFile(dragId)&&isFile(id)){
        const box=el.getBoundingClientRect(),left=e.clientX<box.left+box.width/2;
        el.dataset.insert=left?'before':'after';
        hit=[dragId,id,'order',(left?el:el.nextElementSibling)?.dataset.id];
      }else if(isFile(dragId)!==isFile(id)){
        hit=[dragId,id,'center'];
      }
      return;
    }
    const r=layer.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;
    // A completely empty deck remains a drop target for the first file.
    const b=boxes.find(t=>x>=t.x&&y>=t.y&&x<t.x+t.w&&y<t.y+t.h)||
      (!boxes.length&&x>=0&&y>=0&&x<r.width&&y<r.height&&
        {id:model.focus,x:0,y:0,w:r.width,h:r.height});
    indicator.hidden=true;hit=null;
    if(!b || e.clientX<0 || e.clientY<0 || e.clientX>=owner().innerWidth ||
       e.clientY>=owner().innerHeight)return;
    const dest=model.find(b.id);
    let edge='center', before=null;
    let l=b.x,t=b.y,w=b.w,h=b.h;
    {
      const rx=(x-l)/w,ry=(y-t)/h;
      if(boxes.length && !compact && !model.solo && !(dest===model.find(dragId)&&dest.tabs.length===1)){
        const candidates=[];
        if(w>=360)candidates.push([rx,'left'],[1-rx,'right']);
        if(h>=244)candidates.push([ry,'top'],[1-ry,'bottom']);
        candidates.sort((a,b)=>a[0]-b[0]);
        if(candidates.length&&candidates[0][0]<.27)edge=candidates[0][1];
      }
      if(edge==='left'||edge==='right'){w/=2;if(edge==='right')l+=w}
      if(edge==='top'||edge==='bottom'){h/=2;if(edge==='bottom')t+=h}
    }
    hit=[dragId,b.id,edge,before];
    rect(indicator,l,t,w,h);
    const action={left:'左侧分屏',right:'右侧分屏',top:'上方分屏',bottom:'下方分屏',center:'合并到此窗格'};
    indicator.textContent=w<50?'':action[edge];
    indicator.hidden=false;
  }
  function ignoreClick(e,button){
    if(!suppress||suppress.pin!==button||!e?.detail||Date.now()>suppress.until)return false;
    suppress=null;
    return true;
  }
  function beginFile(e,file,button){
    if(!accepts(file)||!frame.contains(button)||button.disabled)return;
    beginMove(e,'f:'+file.paths.relative,button,file);
  }
  function beginMove(e,id,pin,file=null){
    if(!target||e.button!==0||!e.isPrimary||pointer||dragId)return;
    suppress=null;
    pointer={pin,id,file,x:e.clientX,y:e.clientY,p:e.pointerId};
    pin.setPointerCapture(e.pointerId);
  }
  function dragMove(e){
    if(!pointer||pointer.p!==e.pointerId)return;
    if(!dragId&&Math.hypot(pointer.x-e.clientX,pointer.y-e.clientY)<6)return;
    dragId=pointer.id;
    if(ghost.hidden){
      frame.classList.add('mt-moving');
      ghost.textContent=label(dragId);
      ghost.hidden=false;
    }
    ghost.style.left=Math.max(0,Math.min(owner().innerWidth-ghost.offsetWidth,e.clientX+12))+'px';
    ghost.style.top=Math.max(0,Math.min(owner().innerHeight-ghost.offsetHeight,e.clientY+14))+'px';
    indicate(e);
  }
  function cancelMove(){
    if(pointer&&dragId)suppress={pin:pointer.pin,until:Date.now()+450};
    clearDrag();
  }
  function dragEnd(e){
    if(!pointer||pointer.p!==e.pointerId)return;
    // Recalculate on release. In particular, a previous valid target must
    // not be used if the pointer is released outside the workspace.
    if(dragId)indicate(e);
    const {pin,file}=pointer,id=dragId,to=hit;
    cancelMove();
    if(!id||!to)return;
    if(to[2]==='order'){
      if(file&&!model.find(id))open({...file},pin,[to[1],'center',to[3]]);
      if(!model.find(id))return;
      model.reorderFile(id,to[3]);activate(id);rerender();
    }else if(file&&!model.find(id))open({...file},pin,to.slice(1));
    else arrange(...to);
  }
  function nativeDrop(e){
    if(!target||!dragId||pointer||e.target.closest?.('.term-bar'))return;
    e.stopPropagation();e.preventDefault();indicate(e);
    if(e.type==='drop'){
      const dest=hit;clearDrag();
      if(dest)arrange(...dest);
    }
  }
  headers.addEventListener('dragover',nativeDrop,true);
  headers.addEventListener('drop',nativeDrop,true);
  body.addEventListener('dragover',nativeDrop,true);
  body.addEventListener('drop',nativeDrop,true);
  function closeByKey(e,id){
    if(!target||!files.has(id)||!window.mossKeys.match(e,'terminalFileClose')||
       e.target.ownerDocument.querySelector('dialog:modal,:popover-open'))return;
    e.preventDefault();e.stopPropagation();
    if(e.repeat)return;
    closeTab(id);
    if(files.has(id))return; // The user kept an edited file.
    if(isFile(model.focus)&&!files.get(model.focus)?.away)activate(model.focus);
    else if(isTerm(model.focus)&&boxes.some(b=>b.id===model.focus))projectTerminal.focusTerminal();
    else if(!empty.hidden)openButton.focus({preventScroll:true});
  }
  function onKey(e){
    if(!target||e.defaultPrevented||doc().querySelector('dialog:modal'))return;
    if(e.key!=='Escape'){
      // Never consume Ctrl+W from a shell, an input outside the file, or a
      // different window. A focused tab is a valid target in a split view.
      const tab=e.target.closest?.('.mt-doc-tab');
      if(tab)closeByKey(e,tab.dataset.id);
      else if(!e.target.closest?.('#termLive,#termTabs,.xterm,input,textarea,select,[contenteditable]')&&
              !files.get(model.focus)?.away)closeByKey(e,model.focus);
      return;
    }
    if(pointer||dragId){cancelMove();e.preventDefault();return}
    if(frame.classList.contains('mt-zen')||!$('mtShade').hidden||doc().querySelector(':popover-open'))return;
    if(e.target.closest?.('.xterm,textarea,input,select'))return;
    if(reader){exitReading();e.preventDefault();return}
    if(terminalOnly){maximizeTerminal();e.preventDefault();return}
    if(model.solo){model.unzoom();rerender();e.preventDefault()}
    else if(isFile(model.focus)){e.preventDefault();closeTab(model.focus)}
  }
  function bindInput(signal){
    // The real owner changes on every move to or from a native project
    // window. Attach to that document for this mount only.
    const view=owner();
    view.addEventListener('pointermove',dragMove,{signal});
    view.addEventListener('pointerup',dragEnd,{signal});
    view.addEventListener('pointercancel',e=>{
      if(pointer?.p===e.pointerId)cancelMove();
    },{signal});
    view.addEventListener('blur',cancelMove,{signal});
    doc().addEventListener('keydown',onKey,{signal});
  }
  window.addEventListener('pagehide',()=>{
    for(const f of files.values())f.viewer.captureReading?.();
    flush();window.mtPreviewWindow?.dockAll();
  });
  return {get enabled(){return !!target},mount,unmount,open,accepts,select,close,render,scriptOutput,back,
    getRatio,setRatio,maximizeTerminal,get maximized(){return terminalOnly},
    hasFiles:()=>!!files.size,get folded(){return folded},syncTools,exitReading,endSession,openShell,toggleTerminal,split,preset,beginFile,openBeside,ignoreClick,
    workspaceTabs,rekey,notify,
    order(ids){model.order(ids);rerender()},
    drag(id){dragId=id},dragEnd:clearDrag,
    refresh(){if(target)syncTabs(!$('termLive').hidden)}
  };
})();
