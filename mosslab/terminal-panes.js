'use strict';

// A layout contains references to existing tabs only. No cloning xterm, moving
// its DOM, or reconnecting a PTY when two panes trade places.
window.createTerminalPanes = function({screen, sessions, active, activate, launch, capacity,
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
    screen.querySelectorAll('.pane-divider').forEach(el=>el.remove());
    root=dragging=null;zoom=compact=false;direction='x';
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
  function makeHeader(s){
    const bar=document.createElement('div');
    bar.className='pane-heading';
    const name=btn('',()=>activate(s)), state=document.createElement('small');
    const enlarge=btn('放大',()=>toggle(s)), fold=btn('收起',()=>hide(s));
    name.className='pane-name';
    name.draggable=true;
    name.ondragstart=e=>{
      dragging=s;
      e.dataTransfer.effectAllowed='move';
      e.dataTransfer.setData('application/x-mosslab-pane','pane');
    };
    name.ondragend=()=>{dragging=null;screen.querySelectorAll('.pane-drop').forEach(el=>el.classList.remove('pane-drop'))};
    function allow(e){
      if(!dragging || dragging===s)return;
      e.preventDefault();e.stopPropagation();
      bar.classList.add('pane-drop');
      e.dataTransfer.dropEffect='move';
    }
    for(const el of [bar,s.surface]){
      el.addEventListener('dragover',allow,true);
      el.addEventListener('dragleave',()=>bar.classList.remove('pane-drop'));
      el.addEventListener('drop',e=>{
        if(!dragging)return;
        e.preventDefault();e.stopPropagation();
        bar.classList.remove('pane-drop');
        swap(dragging,s);
      },true);
    }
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
    const el=document.createElement('div');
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
  return {select,remove,reset,render,refresh,open,find,split:()=>!!root&&!root.item};
};
