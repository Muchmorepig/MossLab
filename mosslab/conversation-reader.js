'use strict';

// An explicit, read-only view of one thread. No PTY, launch credentials or
// session data are persisted here. The center owns all terminal actions.
window.mossConversationReader = function({dialog,request,valid,primary,back,close}) {
  const panel=document.createElement('section');
  panel.id='conversationReader';
  panel.hidden=true;
  panel.innerHTML=`
    <div class="cr-top">
      <button id="crBack" aria-label="返回会话列表" title="返回会话列表 (Esc)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5m6-6-6 6 6 6"/></svg>
      </button>
      <div class="cr-info"><h2 id="crTitle" dir="auto"></h2><small>历史对话 <span id="crId"></span></small></div>
      <div id="crLaunch"></div>
      <button id="crClose" aria-label="关闭会话中心" title="关闭会话中心">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>
      </button>
    </div>
    <form class="cr-toolbar" role="search">
      <div class="cr-search">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>
        <input id="crQuery" type="search" maxlength="160" placeholder="搜索此对话" aria-label="搜索此对话"
          autocomplete="off" spellcheck="false">
        <button id="crSubmit" type="submit">搜索</button>
      </div>
      <div id="crNavigation" hidden>
        <span id="crCount" aria-live="polite"></span>
        <button type="button" id="crPrev" title="上一条匹配消息" aria-label="上一条匹配消息">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>
        </button>
        <button type="button" id="crNext" title="下一条匹配消息" aria-label="下一条匹配消息">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </button>
        <button type="button" id="crReset">返回全文</button>
      </div>
      <button type="button" id="crLatest">最新消息</button>
    </form>
    <div id="crScroll" tabindex="0" role="region" aria-label="历史对话">
      <div class="cr-pages"><button id="crEarlier" hidden></button></div>
      <div id="crMessages"></div>
    </div>
    <div class="cr-summary">
      <span id="crTotal"></span>
      <span role="status" id="crNotice"></span>
      <button id="crRetry" hidden>重试</button>
    </div>`;
  dialog.append(panel);
  const el=id=>panel.querySelector('#cr'+id);
  const viewport=el('Scroll'), query=el('Query'), messages=el('Messages');
  const earlier=el('Earlier'), notice=el('Notice'), retry=el('Retry');
  const create=(tag,text,cls)=>{
    const element=panel.ownerDocument.createElement(tag);
    if(text!=null)element.textContent=text;
    if(cls)element.className=cls;
    return element;
  };
  let session=null;
  const active=s=>s===session && dialog.open && valid(s.target);
  function updatePrimary() {
    if(!session)return;
    const action=primary(session.thread);
    const old=el('Launch').firstElementChild;
    if(!old || old.dataset.action!==action.dataset.action)el('Launch').replaceChildren(action);
    else {
      old.disabled=action.disabled;
      old.title=action.title;
      old.onclick=action.onclick;
    }
  }
  function dismiss() {
    if(!session)return;
    session.read?.abort();
    session=null;
    panel.hidden=true;
    dialog.classList.remove('cc-reading');
    dialog.setAttribute('aria-labelledby','centerHeading');
    for(const id of ['Title','Id','Messages','Notice','Total','Count','Launch'])el(id).replaceChildren();
    el('Title').removeAttribute('title');
    query.value='';
  }
  function returnToList(){
    const s=session;
    dismiss();
    if(s)back(s.thread,s.scroll);
  }
  el('Close').onclick=close;
  el('Back').onclick=returnToList;
  function drawStatus(s,info='',failed=false){
    const v=s.view, count=messages.childElementCount;
    const searching=!!v.query;
    viewport.setAttribute('aria-busy',String(!!s.read));
    el('Navigation').hidden=!searching;
    el('Latest').hidden=searching||!count;
    el('Count').textContent=(count?v.index+1:0)+' / '+count;
    el('Prev').disabled=el('Next').disabled=count<2;
    el('Total').replaceChildren();
    if(count)el('Total').append(create('span',searching?'匹配消息':'已加载'),' '+count+' ',create('span','条消息'));
    earlier.textContent=searching?'查找更早的匹配':'加载更早的消息';
    earlier.hidden=!v.next;
    earlier.disabled=!!s.read;
    retry.hidden=!failed;
    notice.classList.toggle('cc-error',failed);
    notice.textContent=info || (s.read?(searching?'正在查找…':'正在读取对话…'):
      v.partial?'部分记录不完整，已显示可读取的内容。':v.next?'还有更早的记录。':'');
  }
  function move(index){
    const s=session, count=messages.childElementCount;
    if(!s || !count)return;
    const v=s.view;
    messages.children[v.index]?.removeAttribute('aria-current');
    v.index=(index+count)%count;
    const item=messages.children[v.index];
    item.setAttribute('aria-current','true');
    el('Count').textContent=(v.index+1)+' / '+count;
    const hit=item.querySelector('mark') || item;
    hit.scrollIntoView({block:'center'});
  }
  el('Prev').onclick=()=>move(session.view.index-1);
  el('Next').onclick=()=>move(session.view.index+1);
  el('Latest').onclick=()=>{viewport.scrollTop=viewport.scrollHeight};
  function highlight(container,text,term){
    // Literal matching only. A single repeated letter must not expand a
    // long answer into thousands of HTML elements.
    const pattern=new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu');
    let start=0;
    for(let i=0;i<80;i++){
      const match=pattern.exec(text);
      if(!match)break;
      container.append(text.slice(start,match.index),create('mark',match[0]));
      start=pattern.lastIndex;
    }
    container.append(text.slice(start));
  }
  async function message(s,item,term){
    const {role,text,timestamp,truncated}=item;
    const row=create('div',null,'cr-message cr-'+role);
    const meta=create('div',null,'cr-meta');
    meta.append(create('strong',role==='user'?'你':'Codex'));
    if(timestamp){
      const d=new Date(timestamp*1000);
      if(Number.isFinite(d.getTime()))meta.append(create('time',d.toLocaleString(
        panel.ownerDocument.documentElement.lang,{dateStyle:'medium',timeStyle:'short'})));
    }
    if(truncated)meta.append(create('span','仅显示部分内容','cc-error'));
    const copy=create('button','复制原文','cr-copy');
    copy.type='button';
    copy.onclick=async()=>{
      if(!active(s))return;
      try{
        await panel.ownerDocument.defaultView.navigator.clipboard.writeText(text);
        copy.textContent='已复制';
        setTimeout(()=>{copy.textContent='复制原文'},1500);
      }catch{
        if(active(s)&&messages.contains(row))notice.textContent='复制失败，请选择文字后手动复制。';
      }
    };
    meta.append(copy);
    const body=create('div',null,'cr-body');
    body.setAttribute('translate','no');
    body.dir='auto';
    if(term)highlight(body,text,term);
    else if(role==='assistant' && window.fileContent){
      // Use the project's existing inert Markdown renderer: HTML is disabled,
      // images become alt text and no external links are resolved on read.
      try{
        body.innerHTML=await window.fileContent.renderMarkdown(text);
        body.classList.add('cr-markdown');
      }catch{body.textContent=text}
    }else body.textContent=text;
    row.append(meta,body);
    return row;
  }
  async function load(s){
    if(!active(s)||s.read)return;
    const v=s.view, controller=s.read=new AbortController();
    const current=()=>active(s)&&s.read===controller;
    const fields={action:'transcript',threadId:s.thread.id};
    if(v.query)fields.query=v.query;
    if(v.next)fields.before=v.next;
    drawStatus(s);
    try{
      const reply=await request(s.target,fields,controller.signal);
      if(!current())return;
      if(reply.error||reply.threadId!==s.thread.id||!Array.isArray(reply.messages))
        throw Error(reply.error||'读取对话失败。');
      const rows=await Promise.all(reply.messages.filter(item=>['assistant','user'].includes(item?.role)
        &&typeof item.text==='string').map(item=>message(s,item,v.query)));
      if(!current())return;
      const anchor=messages.firstElementChild;
      const top=anchor?.getBoundingClientRect().top;
      messages.prepend(...rows);
      v.next=reply.next;
      v.partial ||= reply.partial;
      v.loaded=true;
      s.read=null;
      drawStatus(s);
      if(v.query && rows.length){
        if(anchor)messages.children[v.index+rows.length]?.removeAttribute('aria-current');
        move(anchor?rows.length-1:0);
      }else if(anchor)viewport.scrollTop+=anchor.getBoundingClientRect().top-top;
      else if(rows.length)messages.lastElementChild.scrollIntoView({block:'start'});
      if(!messages.childElementCount&&!v.next){
        notice.textContent=v.query?'未找到匹配的消息。':'暂无可显示的消息。';
      }
    }catch(e){
      if(!current())return;
      s.read=null;
      drawStatus(s,e.message||'读取对话失败。',true);
    }
  }
  earlier.onclick=retry.onclick=()=>{
    viewport.focus({preventScroll:true});
    load(session);
  };
  function reset(){
    const s=session;
    query.value='';
    if(!s?.view.query)return;
    s.read?.abort();s.read=null;
    s.view=s.full;
    messages.replaceChildren(s.cache);
    drawStatus(s);
    viewport.scrollTop=s.offset;
    if(!s.view.loaded)load(s);
  }
  el('Reset').onclick=()=>{reset();query.focus()};
  query.oninput=()=>{if(!query.value)reset()};
  panel.querySelector('form').onsubmit=e=>{
    e.preventDefault();
    const s=session, term=query.value.trim();
    if(!term)return reset();
    if(term===s.view.query){
      if(!retry.hidden)load(s);
      else move(s.view.index+1);
      return;
    }
    s.read?.abort();s.read=null;
    if(!s.view.query){
      s.offset=viewport.scrollTop;
      s.cache=panel.ownerDocument.createDocumentFragment();
      s.cache.append(...messages.children);
    }
    s.view={query:term,index:0};
    messages.replaceChildren();
    viewport.scrollTop=0;
    load(s);
  };
  panel.onkeydown=e=>{
    if(e.isComposing)return;
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='f'){
      e.preventDefault();query.focus();query.select();
    }else if(e.key==='Escape'&&(query.value||session.view.query)){
      e.preventDefault();reset();
    }else if(e.target===query&&e.key==='Enter'&&e.shiftKey&&session.view.query){
      e.preventDefault();move(session.view.index-1);
    }
  };
  function open(target,thread,scroll){
    dismiss();
    const full={query:'',index:0};
    const s=session={target,thread,scroll,view:full,full};
    el('Title').textContent=thread.title||'未命名对话';
    el('Title').title=thread.title||thread.id;
    el('Id').textContent=' · '+thread.id.slice(-8);
    dialog.classList.add('cc-reading');
    dialog.setAttribute('aria-labelledby','crTitle');
    panel.hidden=false;
    updatePrimary();
    viewport.scrollTop=0;
    viewport.focus({preventScroll:true});
    load(s);
  }
  return {open,dismiss,updatePrimary,back:returnToList,get active(){return !!session}};
};
