'use strict';

// The document picker is shared by all four tabs. A saved note keeps its own
// references, independent of later changes to that selection.
window.researchWorkspace=(()=>{
  const form=$('researchNoteForm'),title=$('researchNoteTitle'),body=$('researchNoteBody');
  let editing=null,refs=[],saving=false;

  function dirty(){
    return !form.hidden && (title.value!==(editing?.title||'') || body.value!==(editing?.body||'') ||
      refs.join(',')!==(editing?.refs||[]).join(','));
  }
  function updateState(){
    const changed=dirty();
    $('exploreSavedTab').classList.toggle('has-draft',changed);
    stat('researchNoteState',changed?'尚未保存':editing?'正在编辑':'');
  }
  function renderRefs(){
    const box=$('noteRefs');
    box.replaceChildren();
    stat('noteRefCount',refs.length+' / 8');
    for(const id of refs){
      const name=documents.find(doc=>doc.id===id)?.title||'文献 #'+id;
      const row=textNode('div','');
      const remove=btn('移除',()=>{
        refs=refs.filter(ref=>ref!==id);
        renderRefs();
        $('researchNoteBody').focus();
      });
      remove.setAttribute('aria-label','移除关联文献 '+name);
      remove.className='subtle';
      row.append(textNode('span',name),remove);
      box.append(row);
    }
    updateState();
  }
  function edit(note=null,open=true,focus=true){
    editing=note;
    title.value=note?.title||'';
    body.value=note?.body||'';
    refs=[...(note?.refs||[])];
    form.hidden=!open;
    $('newNote').setAttribute('aria-expanded',String(open));
    stat('newNote',open?'返回编辑':'新建笔记');
    stat('noteStatus');
    renderRefs();
    if(open&&focus)title.focus();
  }
  // The desk and the notebook share a single editor and draft. Never open a
  // stale copy of a saved note or replace an in-progress draft on navigation.
  function openNote(id=null,focus=true){
    if(saving)return false;
    const next=id===null?null:projectHome.notes().find(note=>note.id===id);
    if(id!==null&&!next)return false;
    if(!form.hidden&&editing?.id===next?.id){
      if(focus)body.focus();
      return true;
    }
    if(dirty()&&!confirm('放弃当前草稿并编辑另一份笔记？'))return false;
    edit(next,true,focus);
    return true;
  }
  $('newNote').onclick=()=>form.hidden?edit():body.focus();
  $('cancelResearchNote').onclick=()=>{
    if(dirty()&&!confirm('放弃这份笔记尚未保存的修改？'))return;
    edit(null,false);
    $('newNote').focus();
  };
  form.oninput=updateState;

  function append(ids,excerpt=''){
    if(saving)throw Error('正在保存笔记，请稍后重试。');
    const next=[...new Set([...refs,...ids])];
    if(next.length>8)throw Error('一条笔记最多关联 8 篇文献，请先减少勾选或移除部分关联。');
    const draft=[body.value,excerpt].filter(Boolean).join('\n\n');
    if(draft.length>body.maxLength)throw Error('加入选段后将超过 12,000 字符，请缩短选段。');
    if(form.hidden)edit();
    refs=next;
    body.value=draft;
    renderRefs();
    stat('noteStatus',excerpt?'已将原文及来源加入草稿，请核对后保存。':'已关联到当前草稿，切换文献选择不会改动笔记。');
    body.focus();
    body.setSelectionRange(draft.length,draft.length);
  }
  $('libraryNote').onclick=$('attachEvidence').onclick=()=>{
    openResearchTab('exploreSavedTab');
    try{append([...picked])}catch(err){stat('noteStatus',err.message)}
  };
  function appendSelection(doc,article){
    const selection=window.getSelection();
    if(!selection?.toString().trim()||!article.contains(selection.anchorNode)||!article.contains(selection.focusNode)){
      throw Error('请先在正文中选中一段文字。');
    }
    const range=selection.getRangeAt(0),prefix=document.createRange();
    prefix.setStart(article,0);
    prefix.setEnd(range.startContainer,range.startOffset);
    const page=(prefix.toString().match(/^〔第 \d+ 页〕$/gm)||[]).at(-1)||'';
    const quote=selection.toString().trim().split('\n').map(line=>'> '+line).join('\n');
    append([doc.id],quote+'\n——《'+doc.title+'》'+page);
  }
  function offerExcerpt(doc){
    const hint=textNode('span','');
    hint.setAttribute('role','status');
    const button=btn('摘录到笔记',()=>{
      try{
        appendSelection(doc,$('readBody'));
        $('reader').close();
        if(tab!=='research')choosePanel('research');
        openResearchTab('exploreSavedTab');
        body.focus();
      }catch(err){hint.textContent=err.message}
    });
    // Keep the document selection intact until the click handler reads it.
    button.onmousedown=e=>e.preventDefault();
    $('readSource').append(button,hint);
  }

  function addProposal(article,proposal,noteId){
    const status=textNode('span','');
    status.setAttribute('role','status');
    const button=btn('送至课题待确认',async()=>{
      const gen=epoch;
      button.disabled=true;
      status.textContent='';
      try{
        if(noteId&&editing?.id===noteId&&dirty())throw Error('请先保存或取消这份笔记的修改。');
        if(proposal.text.length>12000)throw Error('内容超过 12,000 字符，请在笔记中整理后再提交。');
        await projectHome.propose({...proposal,source:proposal.source.slice(0,500)});
        if(epoch!==gen)return;
        status.append('已提交',btn('查看建议',()=>choosePanel('overview','review')));
      }catch(err){
        if(epoch===gen)status.textContent=err.message;
      }finally{button.disabled=false}
    });
    const line=textNode('div','');
    line.className='research-proposal';
    line.append(button,status);
    article.append(line);
  }

  function setBusy(busy){
    saving=form.inert=$('researchNotes').inert=$('newNote').disabled=busy;
  }
  async function persist(notes,message,close){
    const gen=epoch;
    setBusy(true);
    stat('noteStatus','正在保存…');
    try{
      await projectHome.saveNotes(notes);
      if(gen!==epoch)return;
      if(close)edit(null,false);
      renderNotes();
      stat('noteStatus',message);
    }catch(err){if(gen===epoch)stat('noteStatus',err.message)}
    finally{if(gen===epoch)setBusy(false)}
  }
  form.onsubmit=e=>{
    e.preventDefault();
    if(saving||form.hidden)return;
    const text=body.value.trim();
    if(!text){stat('noteStatus','请填写笔记正文。');body.focus();return}
    const note={
      id:editing?.id||crypto.randomUUID(),updatedAt:new Date().toISOString(),
      title:title.value.trim()||text.split('\n',1)[0].slice(0,60),body:text,refs:[...refs]
    };
    const rest=projectHome.notes().filter(other=>other.id!==note.id);
    persist([note,...rest],'笔记已保存',true);
  };
  document.addEventListener('keydown',e=>{
    if(window.mossTerm?.mounted&&!window.mossTerm.floating)return;
    if(e.defaultPrevented||e.isComposing||e.shiftKey||e.altKey||!(e.ctrlKey||e.metaKey)||
       e.key.toLowerCase()!=='s'||tab!=='research'||$('desk').hidden||form.hidden||
       $('exploreSaved').hidden||$('reader').open||document.querySelector('dialog:modal'))return;
    e.preventDefault();
    if(!saving&&!e.repeat)$('saveResearchNote').click();
  });

  function renderNotes(){
    const list=$('researchNotes');
    list.replaceChildren();
    for(const note of projectHome.notes()){
      if(!note?.id||typeof note.body!=='string'||typeof note.title!=='string'||!Array.isArray(note.refs))continue;
      const item=textNode('article','');
      item.className='record';
      const time=new Date(note.updatedAt);
      item.append(textNode('h3',note.title));
      if(Number.isFinite(time.valueOf()))item.append(textNode('small',time.toLocaleString('zh-CN',{hour12:false})));
      item.append(textNode('p',note.body));
      for(const id of note.refs){
        const doc=documents.find(d=>d.id===id);
        if(!doc){item.append(textNode('small','关联文献 #'+id+' 不可用'));continue}
        const link=btn('查看 '+doc.title,()=>readDoc(id).catch(err=>stat('noteStatus',err.message)));
        link.className='subtle';
        item.append(link);
      }
      const actions=textNode('div','');
      actions.append(btn('编辑',()=>openNote(note.id)),btn('删除',()=>{
        const current=editing?.id===note.id;
        const warning=current&&dirty()?'尚未保存的修改也会丢失。':'';
        if(!confirm('删除笔记《'+note.title+'》？'+warning+'原文献和已提交的建议将保留。'))return;
        persist(projectHome.notes().filter(n=>n.id!==note.id),'笔记已删除',current);
      }));
      item.append(actions);
      addProposal(actions,{kind:'note',source:'研究笔记 · '+note.title,text:note.body,refs:note.refs},note.id);
      list.append(item);
    }
    stat('noteCount',String(list.childElementCount));
  }
  function reset(){
    setBusy(false);
    edit(null,false);
    renderNotes();
  }
  return {reset,dirty,offerExcerpt,addProposal,appendSelection,openNote,currentNoteId:()=>editing?.id};
})();
