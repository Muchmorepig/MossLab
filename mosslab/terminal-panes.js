'use strict';

// A layout contains references to existing tabs only. No cloning xterm, moving
// its DOM, or reconnecting a PTY when two panes trade places.
window.createTerminalPanes = function({screen, sessions, active, activate, launch, capacity, dock=()=>null, dockId,
                                      redraw, focus, status, title, canLaunchCodex}) {
  const trigger=$('termSplit'), menu=$('paneMenu');
  const gap=10, header=30, minWidth=245, minHeight=119;
  let root=null, zoom=false, compact=false, dragging=null, direction='x';
  const leaves=(node=root)=>!node ? [] : node.item ? [node] : [...leaves(node.a),...leaves(node.b)];
  const find=s=>leaves().find(leaf=>leaf.item===s);
  const parent=(leaf,n=root)=>!n || n.item ? null : n.a===leaf || n.b===leaf ? n : parent(leaf,n.a)||parent(leaf,n.b);
  const sibling=(p,leaf)=>p.a===leaf?p.b:p.a;
  function replace(n,other){
    const p=parent(n);
    if(!p)root=other;
    else if(p.a===n)p.a=other;
    else p.b=other;
  }
  function dismiss(){
    if(menu.matches(':popover-open'))menu.hidePopover();
  }
  function remove(s){
    dismiss();
    const leaf=find(s);
    if(!leaf)return null;
    const p=parent(leaf);
    if(!p){root=null;zoom=false;return null}
    const keep=sibling(p,leaf);
    replace(p,keep);
    p.handle.remove();
    if(root.item)zoom=false;
    return leaves(keep)[0].item;
  }
  function select(s,previous,placement){
    dismiss();
    if(find(s))return;
    const origin=placement && find(placement.anchor);
    if(origin){
      const n={a:origin,b:{item:s},axis:placement.axis,ratio:.5};
      if(placement.before)[n.a,n.b]=[n.b,n.a];
      n.handle=separator(n);
      replace(origin,n);
      zoom=false;
    }else{
      const dest=find(previous) || leaves()[0];
      if(dest)dest.item=s;
      else root={item:s};
    }
  }
  function reset(){
    dismiss();
    clearDrag();
    screen.querySelectorAll('.pane-divider').forEach(el=>el.remove());
    trigger.classList.remove('has-split');
    trigger.querySelector('span').textContent='分屏';
    root=null;zoom=compact=false;direction='x';
  }
  const deckRatio=value=>Number.isFinite(value)?Math.max(.05,Math.min(.95,value)):.5;
  // MossLab displays one session per pane, but its tab bar may contain
  // additional sessions. Carry those along without duplicating a visible tab.
  function snapshot(){
    const current=active();
    if(!current)return null;
    const focus=dockId(current), selected=find(current);
    if(!selected)return {tree:{tabs:sessions.map(dockId),active:focus},focus,solo:false};
    const groups=leaves();
    const tabs=new Map(groups.map(n=>[n,[]]));
    for(const s of sessions){
      const n=find(s)||groups.find(g=>g.members?.has(s))||selected;
      tabs.get(n).push(dockId(s));
    }
    const write=n=>n.item ? {tabs:tabs.get(n),active:dockId(n.item)} :
      {axis:n.axis,ratio:deckRatio(n.ratio),a:write(n.a),b:write(n.b)};
    return {tree:write(root),focus,solo:false};
  }
  // Project a document layout back onto *existing* tabs. Only create the
  // divider controls. Hidden tabs retain their group on a second detachment.
  function resume(tree,focusId){
    reset();
    const remaining=new Map(sessions.map(s=>[dockId(s),s]));
    const current=active();
    function read(n,depth=0){
      if(!n || depth>9)return null;
      if(Array.isArray(n.tabs)){
        const tabs=n.tabs.map(id=>remaining.get(id)).filter(Boolean);
        if(!tabs.length)return null;
        for(const s of tabs)remaining.delete(dockId(s));
        const item=tabs.find(s=>dockId(s)===focusId)||tabs.find(s=>dockId(s)===n.active)||
          (tabs.includes(current)?current:tabs[0]);
        return {item,members:new WeakSet(tabs)};
      }
      if(n.axis!=='x'&&n.axis!=='y')return null;
      const a=read(n.a,depth+1),b=read(n.b,depth+1);
      if(!a||!b)return a||b;
      const branch={a,b,axis:n.axis,ratio:deckRatio(n.ratio)};
      branch.handle=separator(branch);
      return branch;
    }
    root=read(tree);
    if(!root&&current)root={item:current};
    const visible=leaves().map(n=>n.item);
    return visible.find(s=>dockId(s)===focusId)||(visible.includes(current)?current:visible[0]);
  }
  function swap(a,b){
    const first=find(a), second=find(b);
    if(!first||!second)return;
    [first.item,second.item]=[second.item,first.item];
    redraw();focus();
  }
  function toggle(s){
    if(!find(s))return;
    zoom=!zoom;
    if(active()!==s)activate(s);
    else {redraw();focus()}
  }
  function hide(s){
    if(!parent(find(s)))return;
    const next=remove(s);
    zoom=false;
    if(active()===s)activate(next);
    else {redraw();focus()}
  }

  // Tab order is independent of the stable PTY slot, Codex lane, pane tree
  // and active session. Only move the label, never the xterm surface.
  const orderKeys='Alt+Shift+ArrowLeft Alt+Shift+ArrowRight';
  function reorder(s,index){
    const from=sessions.indexOf(s);
    if(from<0 || index<0 || index>=sessions.length || index===from)return;
    sessions.splice(from,1);
    sessions.splice(index,0,s);
    s.tab.parentElement.insertBefore(s.tab,sessions[index+1]?.tab || null);
    s.tab.scrollIntoView({block:'nearest',inline:'nearest'});
    dock()?.order?.(sessions.map(dockId));
  }
  function clearHints(){
    for(const s of sessions){
      delete s.tab.dataset.insert;
      delete s.surface.dataset.paneDrop;
    }
  }
  function clearDrag(){
    if(dragging?.dock)dragging.dock.dragEnd();
    dragging=null;
    clearHints();
  }
  function beginDrag(e,s,tab){
    if(!sessions.includes(s) || !e.dataTransfer)return;
    dragging={s,tab,dock:dock()};
    e.dataTransfer.effectAllowed='move';
    // An in-memory identity is required at drop time. No path, command,
    // remote output or user-defined label is put on the system clipboard.
    e.dataTransfer.setData('application/x-mosslab-pane','pane');
    if(dragging.dock)dragging.dock.drag(dockId(s),e);
  }
  function bindTab(s){
    const {button,tab}=s;
    button.draggable=true;
    button.setAttribute('aria-keyshortcuts',[button.getAttribute('aria-keyshortcuts'),orderKeys].filter(Boolean).join(' '));
    button.onkeydown=e=>{
      if(!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.isComposing ||
         !['ArrowLeft','ArrowRight'].includes(e.key))return;
      e.preventDefault();e.stopPropagation();
      reorder(s,sessions.indexOf(s)+(e.key==='ArrowLeft'?-1:1));
      button.focus({preventScroll:true});
    };
    button.ondragstart=e=>beginDrag(e,s,true);
    button.ondragend=clearDrag;
    tab.ondragleave=()=>delete tab.dataset.insert;
    tab.ondragover=tab.ondrop=e=>{
      if(!dragging?.tab || dragging.s===s)return;
      e.preventDefault();e.stopPropagation();
      e.dataTransfer.dropEffect='move';
      const from=sessions.indexOf(dragging.s), to=sessions.indexOf(s);
      const r=tab.getBoundingClientRect();
      const dx=e.clientX-r.left-r.width/2;
      const after=Math.abs(dx)<3?from<to:dx>0;
      clearHints();
      if(e.type==='dragover')tab.dataset.insert=after?'after':'before';
      else {
        const source=dragging.s;
        clearDrag();
        reorder(source,to+(after?1:0)-(from<to?1:0));
      }
    };
  }
  function unbindTab(s){
    if(dragging?.s===s)clearDrag();
    // The primary Codex button doubles as the launcher when its tab closes.
    s.button.draggable=false;
    s.button.onkeydown=s.button.ondragstart=s.button.ondragend=null;
    s.tab.ondragover=s.tab.ondrop=s.tab.ondragleave=null;
    delete s.tab.dataset.insert;
  }
  function dropSide(s,e){
    if(!dragging.tab || zoom || compact)return 'center';
    const r=s.surface.getBoundingClientRect();
    const x=(e.clientX-r.left)/r.width, y=(e.clientY-r.top)/r.height;
    const edges=[];
    if(r.width>=2*minWidth+gap)edges.push([x,'left'],[1-x,'right']);
    if(r.height+(parent(find(s))?header:0)>=2*minHeight+gap)edges.push([y,'top'],[1-y,'bottom']);
    edges.sort((a,b)=>a[0]-b[0]);
    return edges.length && edges[0][0]<.25?edges[0][1]:'center';
  }
  function paneDrop(e){
    if(!dragging || dragging.dock)return;
    clearHints();
    const target=sessions.find(s=>s.surface.contains(e.target) || s.heading?.bar.contains(e.target));
    const source=dragging.s;
    if(!target || target===source || !find(target))return;
    e.preventDefault();e.stopPropagation();
    e.dataTransfer.dropEffect='move';
    const side=dropSide(target,e);
    if(e.type==='dragover'){target.surface.dataset.paneDrop=side;return}
    clearDrag();
    if(side==='center'){
      if(find(source) && (compact || zoom))return activate(source);
      if(find(source))return swap(source,target);
      select(source,target);
    }else{
      if(find(source))remove(source);
      select(source,null,{anchor:target,axis:side==='left'||side==='right'?'x':'y',
                          before:side==='left'||side==='top'});
    }
    if(source===active()){redraw();focus()}
    else activate(source);
  }
  screen.addEventListener('dragover',paneDrop,true);
  screen.addEventListener('drop',paneDrop,true);
  screen.addEventListener('dragleave',e=>{
    if(dragging && !screen.contains(e.relatedTarget))clearHints();
  });
  function makeHeader(s){
    const doc=screen.ownerDocument;
    const bar=doc.createElement('div');
    bar.className='pane-heading';
    const name=btn('',()=>activate(s)), state=doc.createElement('small');
    const enlarge=btn('放大',()=>toggle(s)), fold=btn('收起',()=>hide(s));
    name.className='pane-name';
    name.draggable=true;
    name.ondragstart=e=>beginDrag(e,s,false);
    name.ondragend=clearDrag;
    bar.append(name,state,enlarge,fold);
    screen.append(bar);
    return {bar,name,state,enlarge,fold};
  }
  function refresh(){
    for(const s of sessions){
      const h=s.heading;
      if(!h || h.bar.hidden)continue;
      h.name.textContent=s.name;
      h.name.title=title(s)+' · 拖到其他窗格交换位置';
      h.state.textContent=status(s);
      h.state.title=s.message;
      h.bar.dataset.state=s.button.dataset.state;
      h.bar.classList.toggle('current',s===active());
      h.enlarge.textContent=zoom?'还原':'放大';
      h.enlarge.title=(zoom?'还原布局':'放大窗格')+' · '+title(s);
      h.fold.title='收起 '+title(s)+'，保留会话';
    }
  }
  function separator(n){
    const el=screen.ownerDocument.createElement('div');
    el.className='pane-divider';el.tabIndex=0;
    el.setAttribute('role','separator');
    el.setAttribute('aria-label','调整终端分屏比例');
    el.title='拖动或按方向键调整，双击均分';
    function change(value){
      n.ratio=Math.max(n.min,Math.min(n.max,value));
      redraw();
    }
    el.onpointerdown=e=>{
      if(e.button!==0 || !e.isPrimary)return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
    };
    el.onpointermove=e=>{
      if(!el.hasPointerCapture(e.pointerId))return;
      const box=screen.getBoundingClientRect();
      change(((n.axis==='x'?e.clientX-box.left:e.clientY-box.top)-n.start-gap/2)/n.space);
    };
    el.onlostpointercapture=()=>focus();
    el.ondblclick=()=>change(.5);
    el.onkeydown=e=>{
      const i=(n.axis==='x'?['ArrowLeft','ArrowRight']:['ArrowUp','ArrowDown']).indexOf(e.key);
      if(e.key==='Enter'){e.preventDefault();focus();return}
      if(i<0 && e.key!=='Home' && e.key!=='End')return;
      e.preventDefault();
      change(e.key==='Home'?0:e.key==='End'?1:n.ratio+(i ? .05 : -.05));
    };
    screen.append(el);
    return el;
  }
  function measure(n){
    if(n.item)return {w:minWidth,h:minHeight};
    const a=n.sa=measure(n.a), b=n.sb=measure(n.b);
    n.handle.hidden=true;
    return n.axis==='x'?{w:a.w+gap+b.w,h:Math.max(a.h,b.h)}:{w:Math.max(a.w,b.w),h:a.h+gap+b.h};
  }
  function rect(el,x,y,w,h){
    Object.assign(el.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
  }
  function arrange(n,x,y,w,h){
    if(n.item){
      const s=n.item, head=s.heading??=makeHeader(s);
      head.bar.hidden=false;
      rect(head.bar,x,y,w,header-4);
      rect(s.surface,x,y+header,w,h-header);
      return;
    }
    const vertical=n.axis==='x', size=vertical?'w':'h';
    const total=n.space=(vertical?w:h)-gap;
    n.start=vertical?x:y;
    n.min=n.sa[size]/total;n.max=1-n.sb[size]/total;
    const pos=Math.round(total*Math.max(n.min,Math.min(n.max,n.ratio)));
    const bar=n.handle;
    bar.hidden=false;
    bar.setAttribute('aria-orientation',vertical?'vertical':'horizontal');
    for(const [k,v] of [['min',n.min],['max',n.max],['now',pos/total]])
      bar.setAttribute('aria-value'+k,Math.round(v*100));
    if(vertical){
      rect(bar,x+pos,y,gap,h);
      arrange(n.a,x,y,pos,h);arrange(n.b,x+pos+gap,y,total-pos,h);
    }else{
      rect(bar,x,y+pos,w,gap);
      arrange(n.a,x,y,w,pos);arrange(n.b,x,y+pos+gap,w,total-pos);
    }
  }
  function render(live){
    if(!live)dismiss();
    const w=screen.clientWidth,h=screen.clientHeight;
    const size=root&&measure(root), multi=root&&!root.item;
    compact=!!(multi && (w<size.w || h<size.h));
    const all=multi && !compact && !zoom;
    for(const s of sessions){
      const inLayout=!!find(s);
      s.surface.hidden=s!==active() && !(all&&inLayout);
      s.tab.classList.toggle('in-layout',!!multi && inLayout);
      if(s.heading)s.heading.bar.hidden=true;
      if(!all)s.surface.removeAttribute('style');
    }
    trigger.classList.toggle('has-split',!!multi);
    trigger.querySelector('span').textContent=compact?'空间不足':zoom?'还原':'分屏';
    if(all)arrange(root,0,0,w,h);
    else if(multi && zoom && !compact)arrange(find(active()),0,0,w,h);
    refresh();
  }
  function open(){
    const workspace=dock();
    if(workspace)return workspace.split();
    const s=active(), leaf=find(s);
    if(!leaf)return;
    if(menu.matches(':popover-open')){dismiss();focus();return}
    if(zoom&&!compact){toggle(s);return}
    menu.replaceChildren();
    const p=parent(leaf);
    function line(label){
      const el=document.createElement('div');
      el.className='pane-caption';el.textContent=label;menu.append(el);
    }
    function action(label,task,key,reason=''){
      const el=btn(label,()=>{
        dismiss();
        if(active()===s && find(s)===leaf)task();
      });
      el.disabled=!!reason;el.title=reason||label;el.dataset.paneAction=key;
      menu.append(el);
    }
    const hidden=sessions.filter(t=>!find(t));
    const full=sessions.length>=capacity;
    if(compact)line('空间不足，已暂时单窗显示。放大终端可恢复布局。');
    else if(hidden.length || !full){
      line('拆分 '+title(s));
      const axes=document.createElement('div');
      axes.className='pane-axes';menu.append(axes);
      const r=s.surface.getBoundingClientRect();
      const available={x:r.width>=2*minWidth+gap,y:r.height+(p?header:0)>=2*minHeight+gap};
      if(!available[direction])direction=direction==='x'?'y':'x';
      const choose=axis=>{
        direction=axis;
        for(const b of axes.children)b.setAttribute('aria-pressed',String(b.dataset.axis===axis));
      };
      for(const [axis,label] of [['x','左右分屏'],['y','上下分屏']]){
        const b=btn(label,()=>choose(axis));b.dataset.axis=axis;
        b.disabled=!available[axis];axes.append(b);
      }
      choose(direction);
      const where=()=>({anchor:s,axis:direction});
      if(!available[direction])line('窗格太小，请先拖动分隔线或放大终端。');
      else {
        for(const t of hidden)action('显示 '+title(t),()=>activate(t,true,where()),'show');
        if(!full){
          action('＋ 新建 Shell',()=>launch('shell',where()),'shell');
          action('＋ 打开 Codex',()=>launch('codex',where()),'codex',canLaunchCodex()?'':'请先在终端设置中检测 Codex');
        }else line('已达会话上限，可选择上面的已有标签。');
      }
    }
    if(p){
      line('当前布局');
      action(p.axis==='x'?'改为上下排列':'改为左右排列',()=>{
        p.axis=p.axis==='x'?'y':'x';redraw();focus();
      },'rotate');
      for(const other of leaves())if(other!==leaf)
        action('与 '+title(other.item)+' 交换',()=>swap(s,other.item),'swap');
      action('收起当前窗格，保留会话',()=>hide(s),'hide');
      action('退出分屏，保留全部会话',()=>{reset();root={item:s};redraw();focus()},'single');
    }
    if(sessions.length>1){
      line('标签顺序');
      const index=sessions.indexOf(s);
      if(index>0)action('向左移动标签',()=>{reorder(s,index-1);focus()},'move-left');
      if(index<sessions.length-1)action('向右移动标签',()=>{reorder(s,index+1);focus()},'move-right');
    }
    menu.showPopover();
    const r=trigger.getBoundingClientRect();
    menu.style.left=Math.max(6,Math.min(menu.ownerDocument.defaultView.innerWidth-menu.offsetWidth-6,r.right-menu.offsetWidth))+'px';
    menu.style.top=Math.max(6,Math.min(menu.ownerDocument.defaultView.innerHeight-menu.offsetHeight-6,r.bottom+5))+'px';
    menu.querySelector('button:enabled')?.focus({preventScroll:true});
  }
  menu.onbeforetoggle=e=>trigger.setAttribute('aria-expanded',String(e.newState==='open'));
  menu.onkeydown=e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss();focus()}
  };
  // Exclude the invoker from the native popover's light-dismiss targets.
  trigger.popoverTargetElement=menu;
  trigger.onclick=e=>{e.preventDefault();open()};
  window.addEventListener('resize',dismiss);
  return {select,remove,reset,render,refresh,open,find,snapshot,resume,bindTab,unbindTab,orderKeys,split:()=>!!root&&!root.item};
};
