'use strict';

// The local server may change port between launches. Keep device choices in
// mossterm_display and geometry next to the existing verified directory binding.
window.MossWorkbench=(()=>{
  const root=document.documentElement;
  const defaults={terminalSize:'auto',readerSize:17,readerSpacing:185,readerWidth:47,readerSerif:false};
  const modes=new Map([[70,'阅读模式'],[60,'协作模式'],[50,'编程模式'],[25,'终端模式']]);
  const frame=$('mtWorkspace');
  const readerKeys=['readerSize','readerSpacing','readerWidth','readerSerif'];
  const deviceKeys=[...readerKeys,'terminalSize','terminalTone'];
  const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('moss-presentation'):null;
  let device={...defaults},binding=null,pending=Promise.resolve(),seq=0;
  let syncControls=()=>{};
  const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
  const pick=(object,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(object,k)).map(k=>[k,object[k]]));
  const name=(s)=>window.mossLocale?.t(s)||s;
  function get(){
    const forest=!root.dataset.mossScene||root.dataset.mossScene==='forest';
    const tone=device.terminalTone||((root.dataset.theme||'light')==='light'&&forest?'pine':'theme');
    return {tone,size:device.terminalSize,ratio:binding?.workRatio??60,bound:!!binding};
  }
  function mirror(doc){
    const html=doc.documentElement,{tone,size}=get();
    html.dataset.mossTerminalTone=tone;
    html.dataset.mossTerminalSize=size;
    html.style.setProperty('--moss-reader-size',device.readerSize+'px');
    html.style.setProperty('--moss-reader-spacing',String(device.readerSpacing/100));
    html.style.setProperty('--moss-reader-width',device.readerWidth+'em');
    html.style.setProperty('--moss-reader-face',device.readerSerif?'var(--study-serif)':'var(--study-sans)');
    if(binding?.outlineWidth)html.style.setProperty('--moss-outline-width',binding.outlineWidth+'px');
    else html.style.removeProperty('--moss-outline-width');
  }
  function paint(){
    mirror(document);
    root.dataset.mossPresentation=String(++seq);
    syncControls();
    document.dispatchEvent(new CustomEvent('moss-workbench-change',{detail:get()}));
  }
  function warn(){
    const error=name('未能保存显示偏好，当前窗口仍可使用。');
    const note=$('appSettings')?.open?$('settingsError'):frame.querySelector('.mt-dock-note');
    if(!note){console.warn(error);return}
    note.textContent=error;note.hidden=false;
    setTimeout(()=>{if(note.textContent===error)note.textContent=''},4200);
  }
  function save(project,layout){
    pending=pending.then(()=>window.mossTerm.command(project?'tree-layout':'display',project,{layout}))
      .then(()=>{if(!project)channel?.postMessage('changed')}).catch(warn);
    return pending;
  }
  function bind(project){
    if(!project?.root)return unbind();
    const {id,host,root}=project;
    if(binding&&binding.project.id===id&&binding.project.host===host&&binding.project.root===root)return;
    const state=binding={project:{id,host,root}};
    paint();
    pending.then(()=>window.mossTerm.command('tree-layout',state.project)).then(saved=>{
      if(state!==binding)return;
      for(const k of ['workRatio','outlineWidth'])if(!(k in state)&&k in saved)state[k]=saved[k];
      paint();
    }).catch(()=>{if(state===binding)warn()});
  }
  function unbind(){binding=null;paint()}
  function geometry(patch){
    if(!binding)return;
    const changed=Object.entries(patch).some(([k,v])=>v!==binding[k]);
    if(!changed)return;
    Object.assign(binding,patch);
    paint();
    return save(binding.project,patch);
  }
  function update(patch){
    const changes=pick(patch,readerKeys);
    if(['theme','pine','light'].includes(patch.tone))changes.terminalTone=patch.tone;
    if(['small','auto','large'].includes(patch.size))changes.terminalSize=patch.size;
    if(Object.keys(changes).length){
      Object.assign(device,changes);paint();save(null,changes);
    }
    if(binding&&Number.isFinite(patch.ratio)){
      const ratio=clamp(Math.round(patch.ratio),10,90);
      geometry({workRatio:ratio});
      if(window.mtDock?.enabled)window.mtDock.setRatio(ratio);
    }
    return pending;
  }
  document.addEventListener('moss-split-change',e=>{
    if(Number.isFinite(e.detail?.ratio))geometry({workRatio:clamp(Math.round(e.detail.ratio),10,90)});
  });
  function readDevice(request){
    const prior=pending;
    request.then(saved=>{
      if(prior!==pending)return;
      device={...defaults,...pick(saved,deviceKeys)};
      paint();
    }).catch(warn);
  }
  document.addEventListener('DOMContentLoaded',()=>{
    if(!window.mossTerm)return;
    readDevice(window.mossTerm.display);
    if(channel)channel.onmessage=()=>pending.then(()=>readDevice(window.mossTerm.command('display')));
  },{once:true});
  new MutationObserver(paint).observe(root,{attributes:true,attributeFilter:['data-theme','data-moss-scene']});

  const make=(tag,cls,text)=>{
    const el=document.createElement(tag);el.className=cls;
    if(text!==undefined)el.textContent=text;
    return el;
  };
  function button(label,cls,fn){
    const b=make('button',cls);b.type='button';
    b.setAttribute('aria-label',label);b.title=label;b.onclick=fn;
    return b;
  }
  function icon(path){
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),p=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
    p.setAttribute('d',path);svg.append(p);return svg;
  }
  function popover(trigger,body,refresh){
    body.setAttribute('popover','auto');
    body.setAttribute('role','group');
    body.setAttribute('aria-label',trigger.title);
    trigger.setAttribute('aria-haspopup','true');trigger.setAttribute('aria-expanded','false');
    trigger.onclick=event=>{
      if(body.matches(':popover-open'))return body.hidePopover();
      const win=trigger.ownerDocument.defaultView,rect=trigger.getBoundingClientRect();
      refresh();body.showPopover({source:trigger});
      body.style.left=clamp(rect.right-body.offsetWidth,6,win.innerWidth-body.offsetWidth-6)+'px';
      body.style.top=clamp(rect.bottom+6,6,win.innerHeight-body.offsetHeight-6)+'px';
      if(!event.detail)body.querySelector('button[aria-pressed=true],button')?.focus();
    };
    body.addEventListener('beforetoggle',e=>trigger.setAttribute('aria-expanded',String(e.newState==='open')));
    body.onkeydown=e=>{
      if(e.key==='Escape'){e.stopPropagation();e.preventDefault();body.hidePopover();trigger.focus()}
    };
  }
  // Split near the end without rewriting, translating or discarding a character.
  // The two spans still expose the complete name to accessibility tools.
  function filename(button,label){
    if(Array.from(label).length<17)return;
    const suffix=label.match(/[_-][^_-]{2,10}\.[a-zA-Z0-9]{1,7}$/)?.[0]||
      Array.from(label).slice(-9).join('');
    const prefix=label.slice(0,-suffix.length);
    button.replaceChildren(make('span','mw-prefix',prefix),make('span','mw-suffix',suffix));
    button.classList.add('mw-long');
  }
  function controls(line,layout){
    const existing=line.querySelector('.mw-controls');
    if(existing){layout.before(existing);syncControls();return}
    const group=make('div','mw-controls');
    const mode=button('切换工作区布局','mw-mode');
    const caption=make('span','mw-caption');
    mode.append(icon('M3 4h18v16H3zM9 4v16m0-7h12'),caption,icon('m6 9 6 6 6-6'));
    const menu=make('div','mw-pop mw-modes');
    menu.append(make('strong','','文稿与终端比例'));
    for(const [ratio,label] of modes){
      const choice=button(label,'mw-mode-item',()=>{
        menu.hidePopover();update({ratio});
      });
      const preview=make('i','mw-tile');
      preview.style.setProperty('--pct',ratio+'%');
      choice.dataset.ratio=ratio;
      choice.append(preview,make('span','',label),make('small','',ratio+' ∶ '+(100-ratio)),icon('m5 12 4 4 10-10'));
      menu.append(choice);
    }
    const max=button('最大化终端','mw-action',()=>{menu.hidePopover();window.mtDock.maximizeTerminal()});
    const advanced=button('工作空间与布局','mw-action',()=>{menu.hidePopover();window.mossTerm.openLayout()});
    advanced.textContent='工作空间与布局';
    menu.append(max,advanced);
    const activePane=()=>frame.querySelector('.mt-file-pane.mt-pane-focus[data-mt-read-kind]:not([hidden])')||
      frame.querySelector('.mt-file-pane[data-mt-read-kind]:not([hidden])');
    const outline=button('切换文稿目录','mw-outline',()=>activePane()?.querySelector('.mt-outline-toggle')?.click());
    outline.append(icon('M3 4h18v16H3zM15 4v16'));
    const focus=button('专注阅读','mw-focus',()=>activePane()?.querySelector('.mt-read-focus')?.click());
    focus.append(icon('M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4'));
    const aa=button('阅读排版','mw-aa');aa.textContent='Aa';
    const panel=make('div','mw-pop mw-font');
    const size=make('output','mw-size');
    const sizeRow=make('div','mw-row');
    const dec=button('减小字号','',()=>update({readerSize:Math.max(13,device.readerSize-1)}));
    const inc=button('增大字号','',()=>update({readerSize:Math.min(24,device.readerSize+1)}));
    dec.textContent='−';inc.textContent='+';
    sizeRow.append(make('span','','字号'),dec,size,inc);
    panel.append(make('strong','','阅读排版'),sizeRow);
    for(const [key,label,options] of [
      ['readerSerif','字体',[[false,'无衬线'],[true,'衬线']]],
      ['readerSpacing','行距',[[160,'紧凑'],[185,'常规'],[210,'宽松']]],
      ['readerWidth','页宽',[[36,'窄'],[47,'标准'],[68,'宽']]]
    ]){
      const row=make('div','mw-row');row.append(make('span','',label));
      for(const [value,text] of options){
        const option=button(text,'',()=>update({[key]:value}));
        option.textContent=text;option.dataset.field=key;option.dataset.value=value;row.append(option);
      }
      panel.append(row);
    }
    const reset=button('恢复默认排版','mw-action',()=>update(pick(defaults,readerKeys)));
    reset.textContent='恢复默认排版';panel.append(reset);
    group.append(mode,aa,outline,focus,menu,panel);layout.before(group);
    syncControls=()=>{
      const ratio=get().ratio;
      const label=window.mtDock?.maximized?'终端全屏':modes.get(ratio)||ratio+' ∶ '+(100-ratio);
      caption.textContent=name(label);
      for(const b of menu.querySelectorAll('[data-ratio]'))b.setAttribute('aria-pressed',String(+b.dataset.ratio===ratio));
      max.hidden=!window.mtDock?.hasFiles()||!frame.querySelector('.term-surface .xterm');
      max.textContent=name(window.mtDock?.maximized?'恢复文稿':'最大化终端');
      max.setAttribute('aria-label',max.title=max.textContent);
      size.textContent=device.readerSize+' px';dec.disabled=device.readerSize<=13;inc.disabled=device.readerSize>=24;
      for(const b of panel.querySelectorAll('[data-field]'))b.setAttribute('aria-pressed',String(b.dataset.value===String(device[b.dataset.field])));
    };
    popover(mode,menu,syncControls);popover(aa,panel,syncControls);
    syncControls();
  }
  function outlineGrip(body,side){
    const grip=make('div','mw-outline-grip');
    grip.tabIndex=0;grip.setAttribute('role','separator');grip.setAttribute('aria-orientation','vertical');
    grip.setAttribute('aria-label','调整目录宽度');grip.title='拖动调整目录，双击复位';
    grip.setAttribute('aria-valuemin','170');grip.setAttribute('aria-valuemax','500');
    const width=n=>clamp(Math.round(n),170,Math.min(500,body.clientWidth*.43));
    function commit(n){
      side.style.removeProperty('--moss-outline-width');
      geometry({outlineWidth:n});grip.setAttribute('aria-valuenow',String(side.offsetWidth));
    }
    const start=e=>{if(e.button===0){e.preventDefault();grip.setPointerCapture(e.pointerId)}};
    const value=e=>width(body.getBoundingClientRect().right-e.clientX);
    grip.onpointerdown=start;
    grip.onpointermove=e=>{
      if(!grip.hasPointerCapture(e.pointerId))return;
      const n=value(e);side.style.setProperty('--moss-outline-width',n+'px');
      grip.setAttribute('aria-valuenow',String(n));
    };
    grip.onpointerup=e=>{if(grip.hasPointerCapture(e.pointerId))commit(value(e))};
    grip.onpointercancel=()=>side.style.removeProperty('--moss-outline-width');
    grip.ondblclick=()=>commit(null);
    grip.onkeydown=e=>{
      if(!['ArrowLeft','ArrowRight','Home'].includes(e.key))return;
      e.preventDefault();e.stopPropagation();
      commit(e.key==='Home'?null:width(side.offsetWidth+(e.key==='ArrowLeft'?12:-12)));
    };
    side.append(grip);
  }
  function resetWidths(){
    if(!binding)return;
    // A linked project can open this setting before mounting its file tree.
    const mounted=window.mossTerm.resetTreeWidth();
    return geometry(mounted?{outlineWidth:null}:{width:null,outlineWidth:null});
  }
  return {get,update,bind,unbind,controls,mirror,filename,outlineGrip,resetWidths,refresh:()=>syncControls()};
})();
