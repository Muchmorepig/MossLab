'use strict';

window.experience=(()=>{
  const core=ExperienceCore, panel=$('projectLessons'), badge=$('lessonCount');
  let session=null;
  const live=s=>!!s&&s===session&&s.gen===epoch&&active===s.pid;
  const current=s=>{if(!live(s))throw Error('课题已切换，请重新打开。')};
  const find=(s,key)=>s.data.rows.find(r=>r.key===key);
  const projects=()=>workspace.projects.map(({name,id})=>({name,id:String(id)}));
  const editing=()=>!!(session?.dirty||session?.busy);
  const canMarkChat=()=>core.allowed(session?.data,'chat');
  const canMarkResult=()=>core.allowed(session?.data,'result');
  function publish(s){
    const count=s.data?.rows.filter(r=>r.group===0).length||0;
    badge.hidden=!count;badge.textContent=count||'';
    document.dispatchEvent(new Event('experiencechange'));
  }
  function render(s,reset=true){
    if(!live(s)||!s.data)return;
    const d=find(s,s.selected);
    if(s.page==='list'&&!s.data.rows.some(r=>r.group===s.filter&&r.key===s.focus))
      s.focus=s.data.rows.find(r=>r.group===s.filter)?.key;
    panel.innerHTML=window.experienceView({...s.data,page:s.page,selected:s.selected,focus:s.focus,
      filter:s.filter,info:s.info,canUndo:!!s.undo,settings:s.settings,draft:s.draft,sources:s.sources,
      projects:projects(),project:String(s.pid),shared:s.shared,reason:d?.group===0?core.reason(d.src):''});
    if(reset)panel.scrollTop=0;
  }
  function list(s,filter=s.filter,key=null,info='',undo=null){
    Object.assign(s,{page:'list',filter,focus:key,selected:null,info,undo,route:[],
      draft:null,sources:[],settings:null,dirty:false});
    render(s);
  }
  function enter(s,page,selected=s.selected){
    s.route.push({page:s.page,selected:s.selected,scroll:panel.scrollTop});
    Object.assign(s,{page,selected,undo:null,info:'',dirty:false});
    render(s);
  }
  function back(s,info=''){
    const parent=s.route.pop();
    if(!parent)return list(s,s.filter,s.focus,info);
    Object.assign(s,{page:parent.page,selected:parent.selected,info,dirty:false,draft:null,settings:null,sources:[]});
    render(s);panel.scrollTop=parent.scroll;
  }
  function error(s,err){
    if(!live(s))return;
    let box=panel.querySelector('[role=alert]');
    if(!box){
      box=document.createElement('div');box.className='ml-alert';box.setAttribute('role','alert');panel.prepend(box);
    }
    box.hidden=false;box.textContent=err.message;
    if(!s.data||err.status===409){
      const reload=btn('刷新经验',()=>{});
      reload.dataset.go='refresh';box.append(' ',reload);
    }
    if(!panel.hidden)box.scrollIntoView({block:'nearest'});
  }
  // All operations capture a specific project and run in order. A late
  // response is never installed into the next project or a different draft.
  function queue(s,task){
    const job=s.pending.then(()=>{current(s);return task()});
    s.pending=job.catch(()=>{});
    return job;
  }
  async function read(s){
    const result=await api('experience',{action:'read'},s.pid);
    current(s);return result;
  }
  // serde_json and the Python server can serialize the same source with
  // different field order. A refresh must not discard an unrelated draft.
  const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
  async function load(s){
    const res=await read(s);
    const data=res.data||core.empty();
    if(s.page==='editor'&&s.draft?.key){
      const fresh=data.rows.find(r=>r.key===s.draft.key);
      if(canonical(fresh)!==canonical(s.draft))throw Error('这条经验已变更。请复制草稿后取消编辑，再刷新并核对新版本。');
    }
    s.data=data;s.revision=res.revision;s.shared=res.shared;publish(s);
    if(s.page==='editor'){
      const warning=panel.querySelector('[role=alert]');
      warning.textContent='已刷新其他经验。草稿保留，请核对后重新保存。';warning.hidden=false;
    }else list(s,s.filter,s.focus);
  }
  async function write(s,change){
    current(s);
    if(!s.data)throw Error('研究经验暂不可用，请刷新。');
    const next=structuredClone(s.data), value=change(next);
    if(value===null)return null;
    const result=await api('experience',{action:'write',data:next,revision:s.revision},s.pid);
    current(s);
    s.data=next;s.revision=result.revision;publish(s);
    return value;
  }
  function open(){
    leave();
    const s=session={pid:active,gen:epoch,filter:0,page:'list',pending:Promise.resolve(),route:[],shared:[]};
    panel.textContent='正在读取研究经验…';
    queue(s,()=>load(s)).catch(e=>error(s,e));
  }
  function leave(){
    session=null;panel.replaceChildren();panel.inert=false;badge.hidden=true;badge.textContent='';
  }
  function show(){
    const s=session;
    if(!live(s)||!s.data||s.page!=='list')return;
    render(s,false);
  }
  function start(s,draft){
    s.draft=draft;s.autofill=draft;
    const sources=[core.manual(),draft.src,...window.evidenceReviews.records().map(core.review),
      ...s.data.rows.map(r=>r.src)];
    const seen=new Set();
    s.sources=sources.filter(src=>{
      const key=src.kind+':'+src.id;
      if(seen.has(key))return false;
      seen.add(key);return true;
    });
    enter(s,'editor',draft.key);
    panel.querySelector('[name=title]').focus({preventScroll:true});
  }
  function formData(s){
    const form=panel.querySelector('#ml-editor');
    if(!form.reportValidity())return null;
    const input=new FormData(form), row={...s.draft,category:Number(input.get('category'))};
    for(const key of ['title','reminder','when','except','recheck'])row[key]=input.get(key).trim();
    if(input.has('src'))row.src=s.sources[Number(input.get('src'))];
    return row;
  }
  async function store(s,d,use){
    const row=await write(s,data=>core.save(data.rows,d,use));
    const message=!use?'已保存到待确认，暂不用于提醒。':row.versions.length>1?
      '已保存为 v'+row.versions.length+'，历史版本可回看，跨课题引用需重新授权。':'已采纳到本课题。课题记忆和证据数未改变。';
    list(s,row.group,row.key,message);
  }
  async function scan(s){
    if(!core.allowed(s.data,'review'))throw Error('尚未允许整理复评。');
    const {reviews}=await api('evidence-reviews',{action:'list'},s.pid);
    current(s);
    const added=await write(s,data=>{
      const batch=[];
      for(const r of reviews){
        const src=core.review(r);
        if(!safe(src))continue;
        const row=core.propose(data,src);
        if(row)batch.push(row);
        if(batch.length===30)break;
      }
      return batch.length?batch:null;
    });
    list(s,0,added?.[0].key,added?'已整理 '+added.length+' 条，等待你确认。'+(added.length===30?'再次点击可继续整理。':''):'没有新的可提炼复评。已处理的来源不会重复加入。');
  }
  // New reviews can arrive while an editor is open. Update only the badge
  // in that case: never reconstruct a form that contains unsaved changes.
  const safe=src=>[src.name,src.quote,src.extra].filter(Boolean).every(v=>PersonalContext.canLearn(v));
  function reviewSaved(record){
    const s=session;
    return queue(s,async()=>{
      if(!s.data)throw Error('请刷新研究经验。');
      if(!core.allowed(s.data,'review'))return false;
      const src=core.review(record);
      if(!safe(src))return false;
      const row=await write(s,data=>core.propose(data,src));
      if(row&&s.page==='list')render(s,false);
      return !!row;
    });
  }
  async function extract(src,manual){
    const s=session;
    try{
      await queue(s,async()=>{
        if(!s.data)throw Error('请刷新研究经验。');
        if(s.dirty&&!confirm('放弃当前未保存的经验草稿？'))return;
        if(!manual){
          if(!core.allowed(s.data,src.kind))throw Error('未允许从此来源学习，可手动提炼。');
          if(!safe(src))throw Error('该记录含隐私提示或敏感内容，请先整理后手动记录。');
          const existing=core.known(s.data.rows,src);
          const row=existing||await write(s,data=>core.propose(data,src));
          if(!row)throw Error('已停用相关经验或已有更新版本，未生成建议。');
          list(s,row.group,row.key,existing?'已找到这条来源对应的经验。':'已加入待确认，请核对适用条件。');
        }else{
          list(s);start(s,core.draft(src));
        }
        choosePanel('overview','lessons');
      });
    }catch(err){
      if(!live(s))return;
      choosePanel('overview','lessons');error(s,err);
    }
  }
  function matches(text){
    const s=session;
    if(!live(s)||!s.data||!text.trim())return [];
    return core.matches(core.citations(s.data,s.shared,String(s.pid)),text);
  }
  async function confirmCitation(item){
    const s=session;
    return queue(s,async()=>{
      const latest=await read(s);
      const valid=core.citations(latest.data||core.empty(),latest.shared,String(s.pid))
        .find(r=>r.owner===item.owner&&r.key===item.key&&r.version===item.version&&r.citation===item.citation);
      if(!valid){
        s.shared=latest.shared;
        throw Error('研究经验已变化、停用或撤回授权，请刷新后重新选择。');
      }
      return valid.citation;
    });
  }
  async function action(s,command){
    const [op,arg,dest]=command.split(':');
    if(op==='refresh')return load(s);
    const d=find(s,arg);
    switch(op){
      case 'legacy':return window.personalSpace.open(s.pid,'experience');
      case 'filter':return list(s,Number(arg));
      case 'open':return list(s,s.filter,arg);
      case 'dismiss':s.info='';s.undo=null;return render(s,false);
      case 'source':case 'history':case 'permission':case 'try':return enter(s,op,arg);
      case 'include':return enter(s,'include');
      case 'skip':case 'included':return list(s,1,s.selected,op==='skip'?'本次未引用。':'预览结束，未发送给模型。');
      case 'back':return back(s);
      case 'add':return start(s,core.draft());
      case 'edit':return start(s,d);
      case 'save':case 'saveUse':{
        const row=formData(s);if(row)return store(s,row,op==='saveUse');return;
      }
      case 'accept':return store(s,d,true);
      case 'settings':s.settings={mode:s.data.mode,scope:s.data.scope.slice()};return enter(s,'settings');
      case 'apply':
        if(s.settings.mode&&!s.settings.scope.some(Boolean))throw Error('请至少选择一种资料来源，或切换到手动记录。');
        await write(s,data=>Object.assign(data,s.settings));
        return list(s,s.filter,s.focus,'已保存本课题的学习设置。已有记录保留。');
      case 'scan':return scan(s);
      case 'ignore':case 'later':case 'restore':case 'undo':{
        const restore=op==='restore'||op==='undo';
        const key=op==='undo'?s.undo:arg;
        const row=await write(s,data=>{
          const item=data.rows.find(r=>r.key===key);
          item.group=restore?0:2;
          item.reason=restore?'':op==='later'?'稍后再看':item.target?'保留原版':'已忽略';
          return item;
        });
        return list(s,0,restore?key:null,restore?'已移回待确认。':row.reason+'，可在「已搁置」找回。',restore?null:key);
      }
      case 'toggle':case 'share':case 'unshare':{
        const target=op==='share'?panel.querySelector('[name=destination]').value:dest;
        const row=await write(s,data=>{
          const item=data.rows.find(r=>r.key===arg);
          if(op==='toggle'){
            item.paused=!item.paused;
            if(item.paused)item.grants=[];
          }else if(op==='share')item.grants.push(target);
          else item.grants=item.grants.filter(id=>id!==target);
          return item;
        });
        if(op==='share')return back(s,'已授权所选课题引用本版摘要。');
        s.info=op==='unshare'?'已撤回授权。':row.paused?'已停用并撤回跨课题授权。':'已重新启用，仅对本课题生效。';
        return render(s,false);
      }
    }
  }
  panel.addEventListener('input',()=>{if(session)session.dirty=true});
  panel.addEventListener('change',e=>{
    const el=e.target,s=session;
    if(el.name==='ml-learn'){
      s.settings.mode=Number(el.value);render(s,false);
      panel.querySelector('[name=ml-learn]:checked').focus({preventScroll:true});
    }else if(el.hasAttribute('data-scope'))s.settings.scope[Number(el.dataset.scope)]=el.checked;
    else if(el.name==='src'){
      const cite=panel.querySelector('[data-cite]'),src=s.sources[Number(el.value)];
      const next=core.draft(src);
      for(const k of ['category','title','when','reminder','except','recheck']){
        const field=el.form.elements.namedItem(k);
        if(field.value===String(s.autofill[k]))field.value=next[k];
      }
      s.autofill=next;
      cite.textContent=src.quote;cite.hidden=!cite.textContent;
    }
  });
  panel.addEventListener('submit',e=>{e.preventDefault()});
  panel.addEventListener('click',e=>{
    const button=e.target.closest('button[data-go]'),s=session;
    if(!button||!live(s)||s.busy||button.disabled)return;
    const command=button.dataset.go;
    s.busy=true;
    queue(s,async()=>{
      const task=action(s,command);
      panel.inert=true;
      await task;
    }).catch(err=>error(s,err)).finally(()=>{
      if(live(s))s.busy=panel.inert=false;
    });
  });
  return {open,leave,show,editing,reviewSaved,canMarkChat,canMarkResult,matches,confirmCitation,
    extractResult:(r,first,manual)=>extract(core.result(r,first),manual),
    extractReview:r=>extract(core.review(r),true),
    extractChat:(turn,manual)=>ProjectSuggestions.eligible(turn)&&extract(core.chat(turn),manual)};
})();
