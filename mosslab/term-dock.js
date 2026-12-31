'use strict';

// Standalone workspaces keep their original xterm surfaces. This layer owns
// the split geometry and document views, including while the PTY is idle.
window.mtDock=(()=>{
  const frame=$('mtWorkspace'), body=$('mtBody'), start=$('termStart'), screen=$('termScreen');
  const make=(tag,cls,text)=>{
    const el=document.createElement(tag);el.className=cls;
    if(text!=null)el.textContent=text;
    return el;
  };
  const button=(label,title,fn,cls='')=>{
    const el=make('button',cls,label);
    el.type='button';el.title=title;el.setAttribute('aria-label',title);el.onclick=fn;
    return el;
  };
  const layer=make('div','mt-deck'), headers=make('div','mt-strips'), marks=make('div','mt-guides');
  const menu=make('div','mt-dock-menu'), indicator=make('div','mt-drop-guide'), status=make('div','mt-dock-note');
  menu.setAttribute('popover','auto');status.setAttribute('role','status');
  layer.append(headers,marks,indicator,status,menu);
  const terminals=()=>window.projectTerminal.dock;
  const files=new Map(), handles=new Map(), strips=new Map();
  const isFile=id=>id?.startsWith('f:');
  const isTerm=id=>/^[sc]\d$/.test(id);
  const sessions=()=>terminals().list();
  const current=id=>sessions().find(s=>s.id===id);
  const label=id=>isFile(id)?id.split('/').pop().slice(id.includes('/')?0:2):id==='start'?'终端':current(id)?.name||id;
  let target=null, model, showing=null, pending=null, restoring=false, changed=false, restore=true;
  let writes=Promise.resolve(), saveTimer, noteTimer, epoch=0, compact=false;
  let dragId=null,pointer=null,hit=null,ignoreUntil=0,boxes=[],lastScript=null;
  indicator.hidden=true;
  const size=new ResizeObserver(()=>{if(target){render();terminals().fit()}});
  function notify(msg){
    status.textContent=msg;
    clearTimeout(noteTimer);noteTimer=setTimeout(()=>status.textContent='',3200);
  }
  function accepts(file){
    return !!target && !file.paths.lossy && !file.body.nas && !file.body.local &&
      file.body.project===target.id && file.body.host===target.host && file.body.root===target.root &&
      mosstermRelative(target.root,file.paths.absolute)===file.paths.relative;
  }
  // Merge this one validated field into the directory's local preferences.
  // Never persist a draft, shell text, credentials, or detached window handle.
  function flush(){
    clearTimeout(saveTimer);
    if(!target || !changed || !restore || restoring)return;
    const project=target, scales={};
    for(const [id,f] of files)if(f.zoom)scales[id]=f.zoom;
    const deck=model.serialize(sessions().map(s=>s.id),scales);
    changed=false;
    writes=writes.then(()=>window.mossTerm.command('tree-layout',project,{layout:{deck}}))
      .catch(()=>{if(target===project)notify('未能保存布局，仍可在本窗口使用。')});
  }
  function save(){
    if(!target || restoring)return;
    changed=true;clearTimeout(saveTimer);saveTimer=setTimeout(flush,180);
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
    if(isFile(id))frame.classList.remove('mt-output');
    const same=model.focus===id;
    if(!model.find(id))model.add(id);
    else model.select(id);
    if(pending && isTerm(id)){
      const {anchor,edge}=pending;pending=null;
      if(id!==anchor&&model.find(anchor))model.move(id,anchor,edge);
    }
    if(isFile(id)){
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
    if(id==='start')$('termShell').focus({preventScroll:true});
    const p=files.get(id)?.viewer.pane;
    if(p?.isConnected){
      if(window.mtPreviewWindow.floating(p))return window.mtPreviewWindow.open({pane:p});
      (p.querySelector('.mt-script-source')||p.querySelector('[data-mt-field=fileView]')).focus({preventScroll:true});
    }
  }
  function close(id){
    if(!target)return;
    const n=model.find(id);
    if(!n)return;
    const other=n.tabs.find(t=>isTerm(t)&&t!==id);
    if(isTerm(id)&&!sessions().length)model.substitute(id,'start');
    else model.remove(id);
    if(!isTerm(id)){
      const f=files.get(id);
      files.delete(id);f?.detach?.();f?.viewer.pane.remove();f?.placeholder.remove();
      if(showing===id){
        showing=null;
        primary(isFile(model.focus)?model.focus:[...files.keys()].at(-1));
      }
      if(lastScript===id){lastScript=null;frame.classList.remove('mt-output')}
    }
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
      closed:()=>close(id),ready:()=>{if(target)render()}};
    files.set(id,f);
    f.viewer=window.remoteFiles.dockViewer(f);
    const pane=f.viewer.pane;
    pane.setAttribute('aria-label',file.paths.relative);
    layer.prepend(pane);
    pane.addEventListener('pointerdown',()=>{if(target&&layer.contains(pane))select(id)},true);
    pane.addEventListener('focusin',()=>{if(target&&layer.contains(pane))select(id)});
    f.placeholder=make('div','mt-away');
    f.placeholder.hidden=true;
    f.placeholder.append(button(file.name+' ↗','切换到独立窗口',()=>floatFile(id)),
      button('收回预览','收回预览',()=>window.mtPreviewWindow.dock(pane)));
    layer.prepend(f.placeholder);
    function update(away){
      f.away=away;
      if(!away)f.placeholder.hidden=true;
      if(target&&files.get(id)===f){render();terminals().fit()}
    }
    f.detach=window.mtPreviewWindow.attach({
      pane,handle:pane.querySelector('.file-heading'),name:file.name,
      onFloat:()=>update(true),onDock:()=>update(false),onError:notify,valid:()=>!!target&&files.get(id)===f
    });
    f.load=background=>f.viewer.preview(file,origin,[],{background});
    return f;
  }
  function open(file,origin){
    const id='f:'+file.paths.relative;
    if(files.has(id))return activate(id);
    if(files.size>=16)return notify('已打开 16 个文件，请先关闭一个标签。');
    const f=createFile(file,origin);
    select(id);save();
    return f.load(false);
  }
  async function mount(project){
    if(project.id>=0||target)return;
    const version=++epoch;
    target=project;model=createMossLayout();changed=false;restoring=false;restore=true;
    window.remoteFiles.dockMode(true);
    body.append(layer);frame.classList.add('mt-unified');
    size.observe(layer);size.observe(screen);
    render();
    try{
      const [,saved]=await Promise.all([window.mossTerm.display,writes.then(()=>window.mossTerm.command('tree-layout',project))]);
      if(version!==epoch)return;
      restore=window.mossTermAppearance.restoreLayout!==false;
      const deck=saved.deck;
      if(!restore||!deck||changed||sessions().length||files.size)return;
      // One bare prompt is the launch screen. Never start a command at login.
      if(!deck.tree.axis && deck.tree.tabs.length===1 && deck.tree.tabs[0]==='s1')return;
      restoring=true;
      model=createMossLayout(deck);
      const reopen=model.ids().filter(isFile);
      for(const id of reopen) {
        const file=window.remoteFiles.dockFile(project,id.slice(2));
        createFile(file,$('mtTree'),deck.zoom[id]||1);
      }
      primary(isFile(deck.focus)?deck.focus:reopen[0]);
      if(deck.order.length)terminals().restore(deck.order,isTerm(deck.focus)?deck.focus:
        model.leaves().map(n=>n.active).find(isTerm));
      restoring=false;
      render();
      // Bound parallelism so large saved layouts leave the transfer pool
      // available for interactive requests. Closed files are never reopened.
      const queue=reopen.map(id=>files.get(id));
      async function read(){
        while(queue.length&&version===epoch){
          const f=queue.shift();
          if(files.get(f.id)===f)await f.load(true);
        }
      }
      await Promise.all([read(),read()]);
    }catch(error){
      if(version===epoch){restoring=false;notify('上次布局读取不完整，可以手动打开文件。')}
    }
  }
  function unmount(){
    window.mtPreviewWindow?.dockAll();
    if(!target)return;
    flush();epoch++;target=null;restoring=false;showing=null;lastScript=null;pending=null;
    clearDrag();ignoreUntil=0;size.disconnect();
    for(const f of files.values()){f.detach();f.viewer.close(false);f.viewer.pane.remove();f.placeholder.remove()}
    files.clear();handles.clear();strips.clear();marks.replaceChildren();headers.replaceChildren();
    menu.hidePopover?.();layer.remove();status.textContent='';
    start.removeAttribute('style');start.classList.remove('mt-start-hidden');
    frame.classList.remove('mt-unified','mt-output','mt-mixed','mt-solo');
    window.remoteFiles.dockMode(false);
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
  function resizeHandle(n){
    let bar=handles.get(n);
    if(bar)return bar;
    bar=make('div','mt-resize');
    handles.set(n,bar);marks.append(bar);
    bar.tabIndex=0;bar.setAttribute('role','separator');
    bar.title='拖动调整比例，双击均分';
    bar.setAttribute('aria-label','调整窗格大小');
    bar.dataset.axis=n.axis;
    bar.setAttribute('aria-orientation',n.axis==='x'?'vertical':'horizontal');
    const set=r=>{n.ratio=Math.min(bar.max,Math.max(bar.min,r));rerender()};
    bar.onpointerdown=e=>{if(e.button===0){e.preventDefault();bar.setPointerCapture(e.pointerId)}};
    bar.onpointermove=e=>{
      if(!bar.hasPointerCapture(e.pointerId))return;
      const r=layer.getBoundingClientRect();
      set(((n.axis==='x'?e.clientX-r.left:e.clientY-r.top)-bar.base-2)/bar.space);
    };
    bar.ondblclick=()=>set(.5);
    bar.onkeydown=e=>{
      const i=(n.axis==='x'?['ArrowLeft','ArrowRight']:['ArrowUp','ArrowDown']).indexOf(e.key);
      if(i>=0){e.preventDefault();set(n.ratio+(i?.04:-.04))}
    };
    return bar;
  }
  function floatFile(id,e){
    const f=files.get(id);if(!f)return;
    primary(id);
    window.mtPreviewWindow.open({pane:f.viewer.pane,screenX:e?.screenX,screenY:e?.screenY});
  }
  function maximize(id){
    model.maximize(id);
    if(isTerm(id))terminals().activate(id);
    else primary(id);
    rerender();
  }
  function tabStrip(n,all){
    let el=strips.get(n);
    if(!el){el=make('div','mt-strip');headers.append(el);strips.set(n,el)}
    const tabs=all||n.tabs;
    const selected=all?model.focus:n.active;
    const key=JSON.stringify([tabs.map(id=>[id,label(id),!!files.get(id)?.away]),selected,model.solo]);
    el.classList.toggle('mt-current',n===model.find(model.focus));
    if(el.dataset.signature===key)return el;
    el.dataset.signature=key;el.replaceChildren();
    const rail=make('div','mt-strip-scroll');
    rail.onwheel=e=>{if(e.deltaY&&rail.scrollWidth>rail.clientWidth){rail.scrollLeft+=e.deltaY;e.preventDefault()}};
    for(const id of tabs){
      const group=make('div','mt-doc-tab');
      group.dataset.id=id;
      const pin=button(label(id),isFile(id)?id.slice(2)+' · 拖动分屏或拖出独立窗口':label(id)+' · 拖动分屏',()=>{
        if(Date.now()>=ignoreUntil)activate(id);
      },'mt-tab-target');
      pin.dataset.kind=isFile(id)?'file':id.startsWith('c')?'codex':'term';
      pin.setAttribute('aria-pressed',String(selected===id));
      pin.onpointerdown=e=>beginMove(e,id,pin);
      pin.ondblclick=()=>maximize(id);
      pin.oncontextmenu=e=>{e.preventDefault();options(id,pin)};
      group.append(pin);
      if(id!=='start')group.append(button('×','关闭 '+label(id),()=>closeTab(id),'mt-tab-x'));
      rail.append(group);
    }
    el.append(rail);
    if(isFile(selected)){
      const f=files.get(selected);
      if(f?.away)el.append(button('收回','收回独立窗口',()=>window.mtPreviewWindow.dock(f.viewer.pane)));
    }else if(isTerm(selected))el.append(button('＋','新建 Shell',()=>terminals().launch('shell')));
    const more=button('···','窗格操作',()=>options(selected,more),'mt-more');
    el.append(button(model.solo?'⊟':'⛶',model.solo?'还原窗格':'放大窗格',()=>maximize(selected),'mt-expand'),more);
    return el;
  }
  function revealTab(strip){
    const rail=strip.firstElementChild;
    const chosen=rail.querySelector('[aria-pressed=true]');
    if(chosen){
      const item=chosen.parentElement;
      if(item.offsetLeft<rail.scrollLeft)rail.scrollLeft=item.offsetLeft;
      else if(item.offsetLeft+item.offsetWidth>rail.scrollLeft+rail.clientWidth)
        rail.scrollLeft=item.offsetLeft+item.offsetWidth-rail.clientWidth;
    }
  }
  function render(){
    if(!target)return;
    const active=terminals().active(), live=!$('termLive').hidden;
    const width=Math.min(layer.clientWidth,(live&&screen.clientWidth)||Infinity), height=layer.clientHeight;
    const group=model.tree;
    const zen=frame.classList.contains('mt-zen');
    const multi=!!group.axis, mixed=multi||files.size>0;
    frame.classList.toggle('mt-mixed',mixed);
    const limits=new Map(), gap=4;
    function measure(n){
      if(n.tabs)return {w:216,h:142};
      const a=measure(n.a),b=measure(n.b);
      limits.set(n,{a,b});
      return n.axis==='x'?{w:a.w+b.w+gap,h:Math.max(a.h,b.h)}:{w:Math.max(a.w,b.w),h:a.h+b.h+gap};
    }
    const min=measure(group);
    compact=multi&&(min.w>width||min.h>height||window.innerWidth<=760);
    const single=compact||model.solo||zen;
    const shown=single?model.find(zen&&active?active:model.focus):group;
    const at=new Map(),used=new Set(),bars=new Set();
    boxes=[];
    function place(n,x,y,w,h){
      if(!n)return;
      if(n.tabs){
        const row=mixed&&!zen?32:0;
        const id=zen&&active?active:n.active;
        if(row){
          const strip=tabStrip(n,single?model.ids():null);
          used.add(n);rect(strip,x,y,w,row);revealTab(strip);
        }
        boxes.push({x,y,w,h,id,row});
        at.set(id,[x,y+row,w,h-row]);return;
      }
      const across=n.axis==='x',size=across?'w':'h',space=(across?w:h)-gap;
      const {a,b}=limits.get(n),bar=resizeHandle(n);
      bars.add(n);
      bar.min=Math.max(.05,a[size]/space);bar.max=Math.min(.95,1-b[size]/space);
      bar.base=across?x:y;bar.space=space;
      const p=Math.round(space*Math.max(bar.min,Math.min(bar.max,n.ratio)));
      bar.setAttribute('aria-valuenow',Math.round(p*100/space));
      if(across){
        rect(bar,x+p,y,gap,h);place(n.a,x,y,p,h);place(n.b,x+p+gap,y,space-p,h);
      }else{
        rect(bar,x,y+p,w,gap);place(n.a,x,y,w,p);place(n.b,x,y+p+gap,w,space-p);
      }
    }
    place(shown,0,0,width,height);
    for(const [n,el] of strips)if(!used.has(n)){el.remove();strips.delete(n)}
    for(const [n,el] of handles)if(!bars.has(n)){el.remove();handles.delete(n)}
    for(const s of sessions()){
      const box=at.get(s.id);
      s.surface.hidden=!box||!live;
      if(box){let [x,y,w,h]=box;rect(s.surface,x+10,y+7,w-16,h-12)}
    }
    const launch=at.get('start')||(!live&&active&&at.get(active));
    start.classList.toggle('mt-start-hidden',!launch);
    if(launch)rect(start,...launch);
    for(const [id,f] of files){
      const pane=f.viewer.pane,box=at.get(id);
      if(pane.ownerDocument===document){
        pane.hidden=!box;
        if(box)rect(pane,...box);
      }
      if(f.away){
        f.placeholder.hidden=!box;
        if(box)rect(f.placeholder,...box);
      }
    }
  }

  function arrange(id,to,edge,before){
    if(!target||!model.find(to)||!model.find(id))return;
    if(edge!=='center' && model.leaves().length>=9){
      notify('已达分屏上限，请先合并窗格。');return;
    }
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
    if(isFile(id))add(files.get(id)?.away?'收回独立预览':'在独立窗口打开',()=>{
      const f=files.get(id);
      if(f?.away)window.mtPreviewWindow.dock(f.viewer.pane);
      else floatFile(id);
    });
    add(model.solo?'还原布局':'放大当前窗格',()=>maximize(id));
    if(n.tabs.length>1){
      const other=n.tabs.find(t=>t!==id);
      add('向右拆分当前标签',()=>arrange(id,other,'right'));
      add('向下拆分当前标签',()=>arrange(id,other,'bottom'));
    }
    for(const dest of model.leaves())if(dest!==n){
      add('移入 '+label(dest.active),()=>arrange(id,dest.active,'center'));
    }
    if(isTerm(id)){
      if(current(id)?.ended)add('重新连接',()=>terminals().retry(id));
      add('重命名',()=>terminals().rename(id));
    }
    for(const edge of ['right','bottom'])add(edge==='right'?'右侧新建 Shell':'下方新建 Shell',async()=>{
      const plan=pending={anchor:id,edge};
      try{await terminals().launch('shell')}finally{if(plan===pending)pending=null}
    });
    add('打开 Codex',()=>terminals().launch('codex'));
    for(const [mode,name] of [['side','右侧预览'],['wide','下方通栏终端'],['four','脚本、预览与双终端'],['single','合并为单窗格']]){
      add(name,()=>preset(mode));
    }
    if(id!=='start')add('关闭标签',()=>closeTab(id));
    menu.showPopover();
    const r=anchor.getBoundingClientRect();
    menu.style.left=Math.max(4,Math.min(innerWidth-menu.offsetWidth-5,r.left))+'px';
    menu.style.top=Math.max(4,Math.min(innerHeight-menu.offsetHeight-5,r.bottom))+'px';
    menu.firstElementChild.focus({preventScroll:true});
  }
  function preset(mode){
    if(!target)return;
    model.preset(mode);
    const id=terminals().active(), n=model.find(id);
    if(n && n!==model.find(model.focus))n.active=id;
    rerender();
  }
  function split(){options(terminals().active()||model.focus,$('termSplit'))}
  function clearDrag(){
    dragId=pointer=hit=null;indicator.hidden=true;
    frame.classList.remove('mt-moving');
  }
  function indicate(e){
    const r=layer.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;
    const b=boxes.find(t=>x>=t.x&&y>=t.y&&x<t.x+t.w&&y<t.y+t.h);
    indicator.hidden=true;hit=null;
    if(!b)return;
    const dest=model.find(b.id);
    let edge='center', before=null;
    let l=b.x,t=b.y,w=b.w,h=b.h;
    if(y-t<b.row){
      const el=document.elementFromPoint(e.clientX,e.clientY)?.closest('.mt-doc-tab');
      if(el){
        const box=el.getBoundingClientRect();
        const left=e.clientX<box.left+box.width/2;
        before=(left?el:el.nextElementSibling)?.dataset.id;
        if(el.dataset.id===dragId)return;
        l=(left?box.left:box.right)-r.left-1;w=3;h=b.row;
      }else h=b.row;
    }else{
      const rx=(x-l)/w,ry=(y-t)/h;
      if(!compact && !model.solo && !(dest===model.find(dragId)&&dest.tabs.length===1)){
        const candidates=[];
        if(w>=436)candidates.push([rx,'left'],[1-rx,'right']);
        if(h>=288)candidates.push([ry,'top'],[1-ry,'bottom']);
        candidates.sort((a,b)=>a[0]-b[0]);
        if(candidates.length&&candidates[0][0]<.27)edge=candidates[0][1];
      }
      if(edge==='left'||edge==='right'){w/=2;if(edge==='right')l+=w}
      if(edge==='top'||edge==='bottom'){h/=2;if(edge==='bottom')t+=h}
    }
    hit=[dragId,b.id,edge,before];
    rect(indicator,l,t,w,h);
    indicator.textContent=w<50?'':edge==='center'?'合并标签':'分屏';
    indicator.hidden=false;
  }
  function beginMove(e,id,pin){
    if(e.button!==0)return;
    pointer={pin,id,x:e.clientX,y:e.clientY,p:e.pointerId};
    pin.setPointerCapture(e.pointerId);
  }
  window.addEventListener('pointermove',e=>{
    if(!pointer||pointer.p!==e.pointerId)return;
    if(!dragId&&Math.hypot(pointer.x-e.clientX,pointer.y-e.clientY)<6)return;
    dragId=pointer.id;frame.classList.add('mt-moving');indicate(e);
  });
  window.addEventListener('pointercancel',e=>{if(pointer&&pointer.p===e.pointerId)clearDrag()});
  window.addEventListener('pointerup',e=>{
    if(!pointer||pointer.p!==e.pointerId)return;
    const id=dragId,to=hit;
    clearDrag();
    if(!id)return;
    ignoreUntil=Date.now()+240;
    const outside=e.clientX<0||e.clientY<0||e.clientX>=innerWidth||e.clientY>=innerHeight;
    if(outside&&isFile(id))floatFile(id,e);
    else if(to)arrange(...to);
  });
  function nativeDrop(e){
    if(!target||!dragId||pointer||e.target.closest?.('.term-bar'))return;
    e.stopPropagation();e.preventDefault();indicate(e);
    if(e.type==='drop'){
      const dest=hit;clearDrag();
      if(dest)arrange(...dest);
    }
  }
  body.addEventListener('dragover',nativeDrop,true);
  body.addEventListener('drop',nativeDrop,true);
  document.addEventListener('keydown',e=>{
    if(!target||e.defaultPrevented||e.key!=='Escape'||document.querySelector('dialog:modal')||
       frame.classList.contains('mt-zen')||!$('mtShade').hidden||menu.matches(':popover-open'))return;
    if(dragId){clearDrag();e.preventDefault();return}
    if(e.target.closest?.('.xterm,textarea,input,select'))return;
    if(model.solo){model.unzoom();rerender();e.preventDefault()}
    else if(isFile(model.focus)){e.preventDefault();closeTab(model.focus)}
  });
  window.addEventListener('pagehide',()=>{flush();window.mtPreviewWindow?.dockAll()});
  return {get enabled(){return !!target},mount,unmount,open,accepts,select,close,render,scriptOutput,back,
    hasFiles:()=>!!files.size,split,preset,
    order(ids){model.order(ids);rerender()},
    drag(id){dragId=id},dragEnd:clearDrag,
    refresh(){if(target)for(const btn of headers.querySelectorAll('.mt-tab-target')){
      const id=btn.parentElement.dataset.id;
      if(isTerm(id)&&current(id))btn.textContent=label(id);
    }}
  };
})();
