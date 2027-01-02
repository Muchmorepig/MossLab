'use strict';

// Connection IDs and action names are the only persisted identities. DOM
// order, display names and filtered list indices never select a PTY.
function mtOrdered(available, saved) {
  return [...new Set([...(Array.isArray(saved) ? saved : []), ...available])]
    .filter(id => available.includes(id));
}

function mtMove(order, from, to) {
  const next = order.slice(), start = next.indexOf(from), end = next.indexOf(to);
  if (start < 0 || end < 0 || start === end) return next;
  next.splice(start, 1);
  next.splice(end, 0, from);
  return next;
}

function createTermWorkspace({frame, command, display, child, key}) {
  const stage = $('mtStage'), tabs = $('mtTabs'), rail = $('mtRail');
  const options = $('appSettings'), list = $('mtOptionsList'), hint = $('mtOptionsHint');
  const form = $('mtNew'), protocol = $('mtProtocol'), host = $('mtNewHost'), root = $('mtNewRoot');
  const tools = new Map([...rail.children].map(node => [node.dataset.tool, node]));
  const names = new Map([...tools].map(([id,tool])=>[id,tool.title]));
  let prefs = {}, primary = null, active = null, standalone = false, page, recent = [];
  let generation = 0, busy = false, saves = Promise.resolve(), drag = null;
  const spaces = new Map();
  const owner = () => frame.ownerDocument.defaultView;
  const layoutOpen = () => !options.hidden && options.ownerDocument===frame.ownerDocument && !$('pref-workspace').hidden;
  const name = p => p.id > 0 ? p.name : p.root.split('/').filter(Boolean).at(-1) || '/';
  const address = p => (p.local_shell ? '本机' : p.host) + ' · ' + p.root;
  const contexts = () => [...spaces.values()].filter(s => s.view && s.ready);
  const win = s => s.view ? s.view.contentWindow : window;
  const visible = () => spaces.get(active);
  const viewOrder = () => mtOrdered([...spaces.keys()], prefs.order);
  const toolOrder = () => mtOrdered([...tools.keys()], prefs.tools);
  const hidden = (channel,id) => (prefs[channel]||[]).includes(id);
  function button(label, action, title=label) {
    const el = textNode('button',label);
    el.type='button';el.title=title;el.setAttribute('aria-label',title);el.onclick=action;
    return el;
  }
  function refit(w=window) {
    w.requestAnimationFrame(()=>{if(!w.closed && w.mossTerm?.mounted)w.projectTerminal?.layout()});
  }
  function onStatus(d) {
    if (!primary || !d || d.host!==primary.host || d.root!==primary.root) return;
    const path = $('mtPath'), kind = $('mtKind');
    kind.textContent = primary.local_shell ? '本机' : d.host;
    kind.title = primary.local_shell ? '本机终端' : 'SSH · '+d.host;
    path.title = path.textContent = d.cwd || d.root;
    $('mtLocation').dataset.state = d.ready ? 'ready' : d.state;
    $('mtSessionName').textContent = d.name || '';
  }
  window.addEventListener('mosslab:terminal-status',e=>onStatus(e.detail));

  function zen(on) {
    if(!primary)return;
    frame.classList.toggle('mt-zen',on);
    $('mtZenExit').hidden=!on;
    $('termFocus').setAttribute('aria-pressed',String(on));
    $('termFocus').setAttribute('aria-label',on?'退出沉浸模式':'沉浸模式');
    const label=(on?'退出沉浸模式':'沉浸模式')+' ('+mossKeys.label('terminalFocus')+')';
    $('termFocus').title=label;
    $('mtZenExit').title=label;
    if(child)child.zen(on);
    refit();
    if(!$('termLive').hidden&&!frame.querySelector('.mt-file-pane:not([hidden])'))projectTerminal.focusTerminal();
  }
  function toggleZen(){
    if(frame.classList.contains('mt-reading'))window.mtDock?.exitReading();
    else zen(!frame.classList.contains('mt-zen'));
  }
  function exitZen(){if(frame.classList.contains('mt-zen'))zen(false)}
  $('mtZenExit').onclick=exitZen;
  function shortcut(e) {
    if(e.defaultPrevented || e.isComposing || frame.ownerDocument.querySelector('dialog:modal'))return;
    // Never consume a plain Escape meant for vim, less or the Codex TUI.
    if(e.key==='Escape' && frame.classList.contains('mt-zen') && !frame.ownerDocument.querySelector(':popover-open') && !e.target.closest?.('.xterm,textarea,input,[contenteditable]')){
      e.preventDefault();exitZen();
    }
  }

  function applyDisplay(layout) {
    prefs={...prefs,...layout};
    if(!primary)return;
    frame.classList.toggle('mt-top-off',prefs.top===false);
    const selected=toolOrder().filter(id=>!hidden('hiddenTools',id));
    rail.hidden=prefs.rail===false||!selected.length;
    for(const id of toolOrder()){
      const tool=tools.get(id);
      tool.hidden=!selected.includes(id);
      rail.append(tool);
    }
    window.mtDock?.syncTools?.();
    if(!child){
      renderTabs();
      for(const s of contexts())win(s).mossTerm.applyDisplay(prefs);
    }
    refit();
  }
  function save(patch) {
    applyDisplay(patch);
    saves=saves.then(()=>command('display',null,{layout:patch})).catch(()=>{
      hint.textContent='当前布局已生效，但未能保存到本机。';
    });
  }
  function reorder(kind,from,to) {
    if(child){child.order(kind,from,to);return}
    if(kind==='tools')save({tools:mtMove(toolOrder(),from,to)});
    else {
      const order=mtMove(viewOrder(),from,to);
      save({order:mtOrdered([...order,...(prefs.order||[])],order).filter(id=>id<0).slice(0,256)});
    }
    if(layoutOpen())renderOptions();
  }
  function sortable(node,kind,id) {
    node.draggable=true;
    node.ondragstart=e=>{
      e.stopPropagation();
      drag={kind,id};
      e.dataTransfer.effectAllowed='move';
      e.dataTransfer.setData('text/plain',String(id));
    };
    node.ondragover=e=>{
      if(drag?.kind!==kind)return;
      e.preventDefault();node.classList.add('mt-drop');
    };
    node.ondragleave=()=>node.classList.remove('mt-drop');
    node.ondragend=()=>{node.classList.remove('mt-drop');drag=null};
    node.ondrop=e=>{
      node.classList.remove('mt-drop');
      if(drag?.kind!==kind)return;
      e.preventDefault();reorder(kind,drag.id,id);drag=null;
    };
  }
  function renderTabs(){
    tabs.replaceChildren();
    for(const id of viewOrder()){
      if(hidden('hiddenSpaces',id))continue;
      const s=spaces.get(id), p=s.target;
      const entry=button(name(p),()=>activate(id),address(p));
      entry.className='mt-tab';
      entry.setAttribute('aria-pressed',String(active===id));
      entry.dataset.space=String(id);
      sortable(entry,'order',id);
      tabs.append(entry);
    }
    tabs.hidden=!tabs.childElementCount;
    tabs.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  function activate(id){
    const s=spaces.get(id);
    if(!s?.ready)return;
    frame.classList.toggle('mt-child-zen',!!s.zen);
    active=id;
    stage.hidden=!!s.view;
    for(const item of contexts())item.view.hidden=item!==s;
    if(!busy && layoutOpen())window.mossSettings.close();
    renderTabs();
    const w=win(s);
    const surface=s.view?w:owner();
    surface.focus();refit(w);
    const editor=surface.document.querySelector('.mt-script-source');
    if(editor?.getClientRects().length)editor.focus({preventScroll:true});
    else if(surface.document.getElementById('termLive')?.hidden===false)w.projectTerminal.focusTerminal();
    if(!window.mossTerm.floating)document.title='MossTerm · '+name(s.target);
  }
  // Each additional directory owns a private instance of the existing
  // terminal, tree, preview and editor. Never move an already loaded iframe:
  // reparenting it would discard the PTY and any unsaved changes.
  function forwardTransfer(ticket,data) {
    const recipient=contexts().find(s=>s.download===ticket);
    if(!recipient)return;
    if(data.done)delete recipient.download;
    win(recipient).remoteFiles.transfer(ticket,data);
  }
  function takeSpace(source) {
    if(child || !standalone)return null;
    const s=[...spaces.values()].find(item=>item.view?.contentWindow===source);
    if(!s || !s.ticket || source.location.origin!==location.origin ||
       source.location.pathname!=='/mossterm-space.html')return null;
    const ticket=s.ticket;s.ticket=null;
    return {key,space:ticket};
  }
  function addView(result) {
    const p=result.target, id=p.id;
    if(spaces.has(id)){activate(id);return}
    const view=document.createElement('iframe');
    view.title='工作空间 · '+address(p);
    view.hidden=true;
    const s={view,target:p,ready:false};
    spaces.set(id,s);
    return new Promise((resolve,reject)=>{
      const failure=()=>{
        clearTimeout(s.timer);
        if(spaces.get(id)===s){spaces.delete(id);view.remove()}
        reject(Error('无法打开新的工作空间。原终端仍在运行。'));
      };
      s.timer=setTimeout(failure,20000);
      s.ticket={
        target:p,page:result.page,failure,
        ready(){
          clearTimeout(s.timer);
          if(spaces.get(id)!==s)return;
          s.ready=true;
          win(s).mossTerm.applyDisplay(prefs);
          activate(id);resolve();
        },
        reveal(){if(spaces.get(id)===s)activate(id)},
        options:openOptions,order:reorder,
        // Windows sends completion events to the top WebView. Keep ownership
        // by ticket even when that workspace is no longer in front.
        transfer:window.ipc?.postMessage ? (action,ticket)=>{
          if(!s.ready || spaces.get(id)!==s || !/^[a-zA-Z0-9_-]{32}$/.test(ticket))return;
          if(action==='save-remote')s.download=ticket;
          else if(action!=='cancel-remote' || ticket!==s.download)return;
          window.ipc.postMessage(JSON.stringify({action,ticket}));
        } : null,
        zen(on){s.zen=on;if(active===id)frame.classList.toggle('mt-child-zen',on)},
        appearance(){refreshAppearance(s)}
      };
      view.className='mt-child';
      view.src='/mossterm-space.html';
      frame.append(view);
    });
  }
  function otherWork(){
    return contexts().some(s=>{
      const w=win(s);
      return w.projectTerminal.connected()||w.remoteFiles.busy()||w.remoteFiles.hasDraft?.();
    });
  }
  function canLeave(){
    if(busy)return false;
    for(const s of contexts()){
      const w=win(s);
      if(!w.remoteFiles.canLeave()){activate(s.target.id);return false}
    }
    return !contexts().length || owner().confirm('将关闭全部 '+spaces.size+' 个工作空间。其他工作空间的普通终端及下载会中断。继续返回首页？');
  }
  function closeChild(s){
    const w=win(s);
    if(!w.remoteFiles.canLeave())return;
    if((w.projectTerminal.connected()||w.remoteFiles.busy())&&
       !owner().confirm('关闭「'+name(s.target)+'」？该工作空间的普通终端及下载会中断。'))return;
    w.mtDock?.unmount?.();w.remoteFiles.cancelTransfer();w.remoteFiles.closePreview(true);w.projectTerminal.leave();
    spaces.delete(s.target.id);
    s.view.remove();
    if(active===s.target.id)activate(primary.id);
    else {renderTabs();renderOptions()}
  }
  function setBusy(on){
    busy=on;
    for(const node of [$('mtOptions'),$('settingsNav'),$('closeSettings')])node.inert=on;
  }
  async function openDirectory(spec){
    if(busy||!standalone)return;
    if(spec.id && spaces.has(spec.id)){activate(spec.id);return}
    const epoch=generation;
    setBusy(true);hint.textContent='正在打开目录…';
    try{
      const result=await command(spec.local_shell?'local':'connect',null,{host:spec.host,root:spec.root});
      if(epoch!==generation)return;
      await addView(result);
      // The settings tab ignores dismissals while a child is starting.
      // Only leave after it is ready, preserving the form on failure.
      setBusy(false);
      if(layoutOpen())window.mossSettings.close();
      hint.textContent='';
    }catch(e){hint.textContent=e.message}
    finally{setBusy(false)}
  }
  function toggleLayout(key,label) {
    const row=textNode('label',label);
    row.className='mt-toggle';
    const box=document.createElement('input');box.type='checkbox';box.checked=prefs[key]!==false;
    box.onchange=()=>save({[key]:box.checked});
    box.dataset.pref=key;
    row.append(box);list.append(row);
  }
  function renderOptions(){
    list.replaceChildren();
    for(const b of $('mtPages').children){
      b.setAttribute('aria-pressed',String(b.dataset.page===page));
      b.hidden=b.dataset.page==='add'&&!standalone;
    }
    form.hidden=page!=='add';
    $('mtLayoutActions').hidden=!form.hidden;
    if(!form.hidden){
      for(const p of recent.filter(p=>!spaces.has(p.id))){
        const b=button(name(p),()=>openDirectory(p),address(p));
        b.className='mt-shortcut';b.append(textNode('small',address(p)));list.append(b);
      }
      return;
    }
    const isRail=page==='rail',order=isRail?toolOrder():viewOrder();
    const channel=isRail?'hiddenTools':'hiddenSpaces',kind=isRail?'tools':'order';
    const dock=win(visible()).mtDock;
    if(!isRail && dock?.enabled){
      const pick=document.createElement('div');pick.className='mt-presets';
      const caption=textNode('small','终端位置');
      caption.className='mt-preset-title';list.append(caption);
      for(const [mode,title] of [['bottom','底部'],['right','右侧'],['left','左侧'],['top','顶部'],['single','合并标签'],['side','右侧预览'],['duo','并排终端'],['four','四窗格']]){
        const apply=button(title,()=>{window.mossSettings.close();dock.preset(mode)});
        apply.dataset.preset=mode;pick.append(apply);
      }
      list.append(pick);
    }
    toggleLayout(isRail?'rail':'top',isRail?'显示左侧活动栏':'显示顶部工作空间标签');
    order.forEach((id,i)=>{
      const s=isRail?null:spaces.get(id);
      const label=isRail?names.get(id):name(s.target);
      const row=document.createElement('div');row.className='mt-layout-row';
      const entry=button(label,()=>{
        if(s)activate(id);
        else {window.mossSettings.close();(visible().view?.contentDocument||frame.ownerDocument).getElementById(tools.get(id).id).click()}
      },s?address(s.target):label);
      if(s){entry.translate=false;entry.append(textNode('small',address(s.target)))}
      if(s&&id===active)entry.setAttribute('aria-current','true');
      row.append(entry);
      if(s?.view)row.append(button('×',()=>closeChild(s),'关闭 '+label));
      const back=button('↑',()=>reorder(kind,id,order[i-1]),'上移 '+label);
      const next=button('↓',()=>reorder(kind,id,order[i+1]),'下移 '+label);
      back.disabled=i===0;next.disabled=i===order.length-1;
      const off=hidden(channel,id);
      const hide=button(off?'显示':'隐藏',()=>{
        const set=new Set(prefs[channel]||[]);
        if(off)set.delete(id);else set.add(id);
        save({[channel]:[...set].slice(-256)});renderOptions();
      },(off?'显示 ':'隐藏 ')+label);
      row.append(back,next);
      if(!s||id<0)row.append(hide);
      sortable(row,kind,id);list.append(row);
    });
  }
  function openOptions(next='spaces'){
    if(!primary||busy)return;
    // Child terminals have their own SSH preferences. Only the host owns
    // directory tabs, rail order and the active split preset.
    if(child){
      if(!options.hidden)window.mossSettings.close();
      child.options(next);
      return;
    }
    window.mossSettings.openSettings('workspace',frame.ownerDocument);
    if(!layoutOpen())return;
    page=next;hint.textContent='';
    renderOptions();
    if(page==='add'){
      const epoch=generation;
      command('list').then(data=>{
        if(epoch!==generation || page!=='add'||!layoutOpen())return;
        recent=data.targets;
        protocol.querySelector('[value=local]').hidden=!data.local_supported;
        if(!data.local_supported)protocol.value='ssh';
        if(data.local_supported && !root.value && primary.local_shell)protocol.value='local';
        protocol.onchange();renderOptions();
      }).catch(e=>hint.textContent=e.message);
    }
  }
  protocol.onchange=()=>{
    const local=protocol.value==='local';
    $('mtNewHostLabel').hidden=host.hidden=local;host.required=!local;
    root.placeholder=local?'/Users/…':'/data/projects';
  };
  form.onsubmit=e=>{
    e.preventDefault();openDirectory({host:host.value.trim(),root:root.value.trim(),local_shell:protocol.value==='local'});
  };
  for(const btn of $('mtPages').children)btn.onclick=()=>openOptions(btn.dataset.page);
  options.addEventListener('cancel',e=>{if(busy)e.preventDefault()});
  $('mtPreferences').onclick=()=>window.mossSettings.openSettings('general',frame.ownerDocument);
  $('mtAdd').onclick=()=>openOptions('add');
  $('mtReset').onclick=()=>{
    save({top:true,rail:true,order:[],tools:[],hiddenSpaces:[],hiddenTools:[]});renderOptions();
  };
  $('mtImmersive').onclick=()=>{
    window.mossSettings.close();win(visible()).mossTerm.toggleZen();
  };
  $('mtSessions').onclick=()=>window.mtDock?.openShell();
  function refreshAppearance(source) {
    if(child){child.appearance();return}
    if(source)window.mossTermAppearance.reload();
    for(const s of contexts())if(s!==source)win(s).mossTermAppearance.reload();
  }
  document.body.addEventListener('mosstermappearancechange',()=>refreshAppearance(null));
  for(const [id,node] of tools)sortable(node,'tools',id);
  function mount(p,detached){
    primary=p;active=p.id;standalone=p.id<0&&!child&&!detached;
    $('termFocus').setAttribute('aria-label','沉浸模式');
    $('termFocus').title='沉浸模式 ('+mossKeys.label('terminalFocus')+')';
    spaces.set(p.id,{target:p,ready:true});
    $('mtAdd').hidden=!standalone;
    frame.classList.toggle('mt-inside',!!child);
    protocol.onchange();
    frame.ownerDocument.addEventListener('keydown',shortcut);
    onStatus(projectTerminal.status());
    applyDisplay(prefs);
    const epoch=generation;
    display.then(layout=>{
      if(epoch!==generation||!primary||child)return;
      applyDisplay({...layout,...prefs});
    });
  }
  function unmount(){
    exitZen();
    $('termFocus').setAttribute('aria-label','专注模式');
    $('termFocus').title='专注模式 ('+mossKeys.label('terminalFocus')+')';
    generation++;
    if(layoutOpen())window.mossSettings.close();
    frame.ownerDocument.removeEventListener('keydown',shortcut);
    for(const s of spaces.values())if(s.view){
      clearTimeout(s.timer);
      if(s.ready){win(s).mtDock?.unmount?.();win(s).remoteFiles.cancelTransfer();win(s).remoteFiles.closePreview(true);win(s).projectTerminal.leave()}
      s.view.remove();
    }
    stage.hidden=false;
    spaces.clear();primary=active=null;standalone=false;
    recent=[];form.reset();tabs.replaceChildren();
    frame.classList.remove('mt-child-zen');
  }
  function reveal(){
    if (child) child.reveal();
    else if(primary && active!==primary.id) activate(primary.id);
  }
  return {mount,unmount,canLeave,otherWork,reveal,applyDisplay,toggleZen,exitZen,takeSpace,forwardTransfer,openOptions};
}
