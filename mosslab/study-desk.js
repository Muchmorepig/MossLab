'use strict';

// One figure, one reading pane. The notebook and discussion retain their real
// forms, sources and project-scoped drafts when moved between workspaces.
window.studyDesk=(()=>{
  let current=null;
  const t=(zh,en)=>document.documentElement.lang==='en'?en:zh;
  const node=(tag,cls='',text='')=>{
    const n=textNode(tag,text);
    n.className=cls;
    return n;
  };
  const content=(tag,cls,text)=>{
    const n=node(tag,cls,text);
    n.translate=false;
    return n;
  };
  const icons={
    back:'M15 5l-7 7 7 7',term:'M4 5l7 7-7 7M12 19h8',swap:'M3 8h17l-4-4M21 16H4l4 4',
    papers:'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
    notes:'M5 3h14v12l-6 6H5zM13 21v-6h6M8 8h8M8 12h5',
    chat:'M6 18H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-6 4z',
    edit:'M15 5l4 4M4 20l4-1L21 6l-4-4L4 15z',add:'M5 12h14M12 5v14',
    expand:'M4 10V4h6M14 20h6v-6M20 4l-8 8M14 4h6v6'
  };
  function action(icon,label,fn,cls=''){
    const b=btn(label,fn);
    b.className='sd-action '+cls;
    if(icon){
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      const path=document.createElementNS(svg.namespaceURI,'path');
      svg.setAttribute('aria-hidden','true');
      svg.setAttribute('viewBox','0 0 24 24');
      path.setAttribute('d',icons[icon]);svg.append(path);b.prepend(svg);
    }
    return b;
  }
  function tool(icon,label,fn){
    const b=action(icon,'',fn,'sd-tool');
    b.title=label;b.setAttribute('aria-label',label);return b;
  }
  function borrow(target,el){
    const slot=document.createComment('Research desk');
    el.before(slot);
    target.append(el);
    return ()=>slot.replaceWith(el);
  }
  const live=s=>current===s&&active===s.project&&epoch===s.epoch;
  function hide(){
    const s=current;
    if(!s)return;
    current=null;
    s.events.abort();
    for(const release of s.release)release();
    window.studyFigures?.dispose();
    s.host.replaceChildren();
  }

  function split(s,grid,divider,swap){
    const key='mosslab.study.split',minPaneWidth=285;
    let ratio=57,reversed=false;
    try{
      const value=JSON.parse(localStorage.getItem(key));
      if(Number.isFinite(value?.ratio))ratio=Math.min(75,Math.max(25,value.ratio));
      reversed=value?.reversed===true;
    }catch{/* Layout preferences are optional. */}
    function save(){
      try{localStorage.setItem(key,JSON.stringify({ratio,reversed}))}catch{}
    }
    function bounds(){
      const gap=parseFloat(getComputedStyle(grid).columnGap)||0;
      const width=Math.max(1,grid.clientWidth-2*gap-1);
      const min=Math.min(50,Math.max(25,Math.ceil(100*minPaneWidth/width)));
      return {gap,width,min,max:100-min};
    }
    function draw(){
      const {min,max}=bounds();
      const left=Math.min(max,Math.max(min,reversed?100-ratio:ratio));
      grid.classList.toggle('sd-reverse',reversed);
      swap.setAttribute('aria-pressed',String(reversed));
      grid.style.setProperty('--sd-left',left+'fr');
      grid.style.setProperty('--sd-right',(100-left)+'fr');
      divider.setAttribute('aria-controls',reversed?'studyDeskReading':'studyDeskEvidence');
      divider.setAttribute('aria-valuenow',Math.round(left));
      divider.setAttribute('aria-valuemin',min);
      divider.setAttribute('aria-valuemax',max);
    }
    function move(value){
      const {min,max}=bounds();
      const left=Math.max(min,Math.min(max,value));
      ratio=reversed?100-left:left;draw();
    }
    swap.onclick=()=>{reversed=!reversed;draw();save()};
    divider.onpointerdown=e=>{
      if(!e.isPrimary||e.button!==0)return;
      e.preventDefault();divider.setPointerCapture(e.pointerId);
      divider.focus({preventScroll:true});
    };
    divider.onpointermove=e=>{
      if(!divider.hasPointerCapture(e.pointerId))return;
      const {gap,width}=bounds();
      move(100*(e.clientX-grid.getBoundingClientRect().left-gap)/width);
    };
    divider.onlostpointercapture=save;
    divider.ondblclick=()=>{ratio=57;draw();save()};
    divider.onkeydown=e=>{
      if(e.altKey||e.ctrlKey||e.metaKey||e.isComposing)return;
      const old=Number(divider.getAttribute('aria-valuenow'));
      const next={ArrowLeft:old-3,ArrowRight:old+3,Home:0,End:100};
      if(!Object.hasOwn(next,e.key))return;
      e.preventDefault();move(next[e.key]);save();
    };
    const observer=new ResizeObserver(draw);
    observer.observe(grid);
    s.release.push(()=>observer.disconnect());draw();
  }

  function notes(s,pane){
    const form=$('researchNoteForm'), select=node('select','sd-picker');
    select.setAttribute('aria-label',t('打开研究笔记','Open a research note'));
    select.translate=false;
    const open=action('add',t('新建笔记','New note'),()=>{researchWorkspace.openNote();refresh()});
    const bar=node('div','sd-row');
    bar.append(select,open);pane.append(bar);
    s.release.push(borrow(pane,form),borrow(pane,$('noteStatus')));
    function refresh(){
      const list=projectHome.notes();
      select.replaceChildren(new Option(form.hidden?t('打开笔记','Open a note'):t('新笔记','New note'),''));
      for(const note of list)select.add(new Option(note.title,note.id));
      select.value=researchWorkspace.currentNoteId()||'';
      select.hidden=!list.length;
      select.disabled=form.inert;
      open.hidden=!form.hidden&&!researchWorkspace.currentNoteId();
      bar.hidden=open.hidden&&select.hidden;
      open.disabled=form.inert;
    }
    select.onchange=()=>{researchWorkspace.openNote(select.value||null);refresh()};
    form.addEventListener('keydown',e=>{
      if(e.defaultPrevented||e.isComposing||e.shiftKey||e.altKey||!(e.ctrlKey||e.metaKey)||
          e.key.toLowerCase()!=='s'||document.querySelector('dialog:modal'))return;
      e.preventDefault();
      if(!form.inert&&!e.repeat)$('saveResearchNote').click();
    },{signal:s.events.signal});
    const observer=new MutationObserver(refresh);
    observer.observe(form,{attributes:true,attributeFilter:['hidden','inert']});
    observer.observe($('researchNotes'),{childList:true});
    s.release.push(()=>observer.disconnect());
    if(s.noteId!=null)researchWorkspace.openNote(s.noteId,false);
    if(form.hidden)researchWorkspace.openNote(null,false);
    refresh();
  }

  function papers(s,pane,switchTo){
    function library(){choosePanel('research');openResearchTab('exploreLibraryTab')}
    if(!documents.length){
      pane.append(node('p','sd-muted',t('课题中还没有文献。','This project has no saved references.')),
        action('add',t('导入文献','Import references'),library,'sd-light'));
      return;
    }
    const select=node('select','sd-picker'), bar=node('div','sd-row');
    select.translate=false;
    select.setAttribute('aria-label',t('选择文献','Select a reference'));
    for(const doc of documents)select.add(new Option(doc.title,doc.id,false,doc.id===s.docId));
    const body=content('article','sd-body',''), title=content('h2','sd-article-title','');
    const source=node('div','sd-source'), hint=node('div','sd-muted');
    body.tabIndex=0;hint.setAttribute('role','status');
    let doc,serial=0;
    const excerpt=action('add',t('摘录到笔记','Add selection to note'),()=>{
      if(!doc||!live(s))return;
      try{
        researchWorkspace.appendSelection(doc,body);
        hint.textContent='';
        switchTo('notes');$('researchNoteBody').focus();
      }catch(err){hint.textContent=err.message}
    },'sd-light');
    excerpt.onmousedown=e=>e.preventDefault();
    const tools=node('div','sd-row sd-paper-actions');
    tools.append(excerpt,action('papers',t('文献库','Library'),library));
    bar.append(select);
    pane.append(bar,title,source,tools,hint,body);
    select.onchange=async()=>{
      const request=++serial,id=Number(select.value);
      doc=null;excerpt.disabled=true;
      source.replaceChildren();title.textContent=body.textContent='';
      hint.textContent=t('正在读取…','Loading…');
      try{
        const result=await api('document',{id},s.project);
        if(!live(s)||serial!==request)return;
        doc=result;title.textContent=doc.title;hint.textContent='';
        source.append(content('span','',doc.scope));
        if(webSource(doc.source)){
          const link=content('a','',doc.source);
          link.href=doc.source;link.target='_blank';link.rel='noopener noreferrer';
          source.append(link);
        }else if(doc.source!==doc.title)source.append(content('span','',doc.source));
        body.textContent=doc.body;body.scrollTop=0;excerpt.disabled=false;
      }catch(err){if(live(s)&&serial===request)hint.textContent=err.message}
    };
    select.onchange();
  }

  const currentQuestion=s=>s.result?.question||(!s.result&&s.question)||brief.direction||'';
  function discussion(s,pane){
    const tools=node('div','sd-row'), hint=node('small','sd-muted');
    hint.setAttribute('role','status');
    const clearHint=()=>{hint.textContent=''};
    for(const type of ['input','submit'])$('chatForm').addEventListener(type,clearHint,{signal:s.events.signal});
    const insert=action('add',t('插入研究问题','Insert question'),()=>{
      const input=$('chatInput'),text=currentQuestion(s);
      if(!text||!live(s))return;
      if(input.readOnly){hint.textContent=t('对话尚未就绪。','Chat is not ready.');return}
      const addition=(input.value?'\n\n':'')+text;
      if(input.value.length+addition.length>input.maxLength){
        hint.textContent=t('请先精简草稿。','Shorten the draft first.');return;
      }
      input.setRangeText(addition,input.value.length,input.value.length,'end');
      input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();
      hint.textContent=t('已加入草稿，请核对后发送。','Review the draft before sending.');
    });
    const expand=tool('expand',t('打开完整对话','Open full chat'),()=>choosePanel('chat'));
    tools.append(insert,expand);pane.append(tools,hint);
    const chat=$('chat');
    if(chat.querySelector('.chat-room').inert)$('chatThreadsToggle').click();
    const restore=borrow(pane,chat);
    s.release.push(()=>{window.mossSettings?.closeMenu();chat.hidden=true;restore()});
    s.updateQuestion=()=>{
      insert.hidden=!(currentQuestion(s));
      insert.title=currentQuestion(s)||'';
    };
    s.updateQuestion();
  }

  function evidence(s,pane){
    const figures=node('div','sd-figures'), tools=node('div','sd-row sd-results');
    const picker=node('select','sd-picker'), note=content('blockquote','sd-observation','');
    const question=content('h3','sd-question','');
    picker.setAttribute('aria-label',t('选择研究结果','Select a result'));
    picker.translate=false;
    const register=action('add',t('登记结果','Register result'),()=>$('newResult').click(),'sd-light');
    const review=action('edit',t('更新判断','Review evidence'),()=>{
      if(!live(s)||!s.result)return;
      // Keep prediction selection and conflict checks in the original review
      // workflow. Never infer which of several predictions a result supports.
      if(!window.hypothesisHistory.items().length){
        window.hypothesisHistory.fromResult(s.result,review);
      }else{
        window.resultBook.showRecord(s.result,review);
        $('erFromResult')?.click();
      }
    },'sd-light');
    tools.append(picker,review);pane.append(figures,tools,question,note);
    function render(){
      window.studyFigures.dispose();
      figures.replaceChildren();
      const result=s.result;
      s.updateQuestion?.();
      question.textContent=currentQuestion(s);
      question.hidden=!question.textContent;
      note.textContent=result?.note||'';
      note.hidden=!note.textContent;
      tools.hidden=!result;
      if(!result){
        const empty=node('div','sd-empty');
        empty.append(node('p','',t('登记一张图表，与文献或笔记并排查看。','Register a figure to view it next to your reading or notes.')),register);
        figures.append(empty);return;
      }
      picker.value=String(result.id);
      picker.title=result.path;
      window.studyFigures.mount(figures,result);
    }
    function refresh(){
      if(!live(s))return;
      const list=window.resultBook.latest().filter(r=>r.project===s.project);
      const selected=list.find(r=>r.id===s.result?.id)||list.find(window.studyFigures.supports)||list[0];
      picker.replaceChildren();
      for(const r of list)picker.add(new Option(r.path.split('/').at(-1)+' · v'+r.version,r.id));
      picker.value=String(selected?.id||'');
      picker.disabled=list.length<2;
      if(selected&&s.result?.id===selected.id&&s.result.bound===selected.bound&&
         s.result.fingerprint===selected.fingerprint&&figures.childElementCount)return;
      s.result=selected;render();
    }
    picker.onchange=()=>{
      const next=window.resultBook.latest().find(r=>r.project===s.project&&r.id===Number(picker.value));
      if(!next||!live(s))return;
      s.result=next;render();
    };
    // A project may still be loading local metadata when the desk opens.
    // Refreshing the picker should not reset a plot or trigger a remote read.
    const observer=new MutationObserver(refresh);
    observer.observe($('recentResults'),{childList:true});
    s.release.push(()=>observer.disconnect());
    refresh();
  }

  function show({host,project,result,tab='notes',onBack,openTerm,docId,noteId,selectResult,question}){
    const projectId=project?.id??(typeof project==='number'?project:active);
    if(!active||active!==projectId||!host)return;
    // Sidebar jumps are tab changes within the same desk. Keep the current
    // result, plot mode, text selection and reading position intact.
    if(current&&live(current)&&current.host===host&&current.navigate&&!selectResult&&docId==null&&noteId==null){
      current.navigate(tab);
      return;
    }
    hide();
    const s=current={host,project:active,epoch,events:new AbortController(),release:[],result,docId,noteId,question};
    const banner=node('div','sd-banner'), scene=node('div','study-scene');
    scene.setAttribute('aria-hidden','true');scene.append(node('canvas'));
    const caption=node('div','sd-caption');
    const back=action('back',currentProject()?.name||t('课题主页','Project home'),onBack,'sd-back');
    back.translate=false;back.title=t('返回课题主页','Back to project home');
    caption.append(back,node('h1','',t('研究桌面','Research desk')));
    banner.append(scene,caption);
    if(openTerm)banner.append(action('term',t('在 MossTerm 分析','Analyze in MossTerm'),()=>openTerm(s.result),'sd-primary'));
    const shell=node('div','sd-shell'), grid=node('div','sd-grid');
    const figure=node('section','sd-evidence'), divider=node('div','sd-divider'), side=node('aside','sd-side');
    figure.id='studyDeskEvidence';side.id='studyDeskReading';
    divider.id='resizeDesk';divider.tabIndex=0;
    divider.setAttribute('role','separator');divider.setAttribute('aria-orientation','vertical');
    divider.setAttribute('aria-label',t('调整窗格宽度','Resize panes'));
    divider.title=t('拖动或按左右方向键调整，双击恢复默认宽度','Drag or use the arrow keys to resize. Double-click to reset.');
    const tools=node('div','sd-row sd-switch'), tabs=node('div','sd-tabs');
    tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label',t('研究工具','Research tools'));
    const swap=tool('swap',t('交换左右窗格','Swap panes'));
    tools.append(tabs,swap);side.append(tools);
    grid.append(figure,divider,side);shell.append(grid);host.replaceChildren(banner,shell);
    const entries=[
      ['notes',t('笔记','Notes'),notes],['papers',t('文献','Reading'),papers],['chat',t('讨论','Discuss'),discussion]
    ];
    const panels=new Map();
    function switchTo(name){
      if(!live(s))return;
      const target=panels.get(name);
      for(const entry of panels.values()){
        const selected=entry===target;
        entry.pane.hidden=!selected;
        entry.button.tabIndex=selected?0:-1;
        entry.button.setAttribute('aria-selected',String(selected));
      }
      if(!target.started){
        target.started=true;
        target.start(s,target.pane,switchTo);
      }
      if(panels.get('chat').started){
        if(name!=='chat')window.mossSettings?.closeMenu();
        $('chat').hidden=name!=='chat';
        if(name==='chat')projectChat.restore();
      }
    }
    entries.forEach(([name,label,start],i)=>{
      const pane=node('div','sd-panel sd-'+name);
      const button=action(name,label,()=>switchTo(name));
      pane.id='studyDesk-'+name;button.id='studyTab-'+name;
      button.setAttribute('role','tab');button.setAttribute('aria-controls',pane.id);
      pane.setAttribute('role','tabpanel');pane.setAttribute('aria-labelledby',button.id);
      button.onkeydown=e=>{
        if(e.ctrlKey||e.metaKey||e.altKey||e.isComposing)return;
        const n=entries.length,index={ArrowRight:(i+1)%n,ArrowLeft:(i+n-1)%n,Home:0,End:n-1}[e.key];
        if(index===undefined)return;
        e.preventDefault();tabs.children[index].click();tabs.children[index].focus();
      };
      panels.set(name,{button,pane,start});
      side.append(pane);tabs.append(button);
    });
    split(s,grid,divider,swap);
    evidence(s,figure);
    s.navigate=name=>switchTo(panels.has(name)?name:'notes');
    s.navigate(tab);
    window.mossStudy?.draw?.();
  }
  return {show,hide};
})();
