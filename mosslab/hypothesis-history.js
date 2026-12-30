'use strict';

// The notebook is the permanent source for older excerpts. These records
// have their own revision history and never write to confirmed project memory.
window.hypothesisHistory=(()=>{
  const dialog=$('hypothesisDialog'),form=$('hypothesisForm'),list=$('hypothesisList');
  const picker=$('hypResultPicker'),target=$('hypTarget'),version=$('hypVersion');
  const labels={question:'研究问题',prediction:'预测',scope:'适用范围',rationale:'判断依据',
    alternative:'其他可能的解释',counter:'可削弱预测的观察',test:'验证方式',reason:'修订理由',author:'记录人'};
  const code=h=>'H'+String(h.id).padStart(2,'0');
  const date=v=>v.created?new Date(v.created).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'}):'原时间未知';
  const node=(tag,cls,text='')=>{const el=textNode(tag,text);el.className=cls;return el};
  const button=(title,cls,act)=>{const b=btn(title,act);b.className=cls;return b};
  const resultName=r=>r.path+' · v'+r.version+' · '+(r.location.local?'本机':r.location.nas?'NAS':r.location.host)+' · #'+r.id;
  const results=()=>window.resultBook.versions().filter(r=>r.project===active);
  const byId=id=>rows.find(h=>h.id===id);
  let rows=[], originals=new Map(),generation=-1, serial=0, draft=null, origin=null;
  let displayed=null, activeVersion=0;
  const items=()=>generation===epoch?rows:[];
  const editing=()=>!!(draft?.dirty||draft?.busy);

  function render(){
    list.replaceChildren();
    stat('hypothesisCount',String(rows.length));
    stat('hypothesisStatus',rows.length?'':'先记下一个可检验的预测。之后可修订，或为同一问题添加并列解释。');
    for(const article of originals.values())article.querySelector('.hyp-original')?.remove();
    for(const h of rows){
      const v=h.versions[0];
      const b=button('','hyp-row',()=>view(h,b));
      b.dataset.hypothesis=String(h.id);
      const body=node('span','hyp-body');
      body.append(textNode('strong',v.question),textNode('span',v.prediction||'来自研究探索，待补充预测'));
      b.append(node('span','hyp-id',code(h)),body,node('small','hyp-ver','v'+v.version));
      list.append(b);
      const ref=originals.get(h.legacy_content);
      if(ref){
        const open=button('查看 '+code(h)+' 版本记录','hyp-original',()=>view(h,open));
        ref.append(open);
      }
    }
    projectHome.updateAgenda();
    window.evidenceReviews?.hypothesesChanged();
    if($('resultDialog').open)related();
  }

  // A historical result keeps the link to the exact hypothesis revision
  // that cited it, even if a later revision drops the result.
  function related(){
    const dest=$('hypRelated');
    if(!dest)return;
    const rid=Number(dest.dataset.result);
    dest.replaceChildren();
    for(const item of items()){
      const matched=item.versions.filter(v=>v.results.includes(rid));
      if(!matched.length)continue;
      if(!dest.childElementCount)dest.append(textNode('small','引用本版成果的假设'));
      const v=matched[0];
      const b=button(code(item)+' · v'+v.version+'　'+v.question,'result-link',()=>view(item,b,v.version));
      dest.append(b);
    }
  }

  async function load(notes=originals){
    if(!active)return;
    const job=++serial,gen=epoch;
    originals=notes;
    if(generation!==gen){
      generation=gen;rows=[];list.replaceChildren();
      stat('hypothesisCount','0');stat('hypothesisStatus','正在读取本课题的假设…');
    }
    try{
      const data=await api('hypothesis-history',{action:'list'});
      if(job!==serial||gen!==epoch)return;
      rows=data.items;render();
    }catch(err){
      if(job===serial&&gen===epoch)stat('hypothesisStatus','读取失败，请刷新。'+err.message);
    }
  }
  $('reloadHypotheses').onclick=()=>{load();window.resultBook.refresh()};
  function reset(){
    draft=displayed=origin=null;
    form.reset();form.inert=false;
    $('hypView').replaceChildren();$('hypPins').replaceChildren();$('hypConflict').replaceChildren();
    for(const sel of [target,picker,version])sel.replaceChildren();
    stat('hypContext');stat('hypMessage');
  }
  function leave(){
    ++serial;generation=-1;
    if(dialog.open)dialog.close();
    reset();rows=[];originals.clear();list.replaceChildren();
  }
  function dismiss(){
    if(draft?.busy||draft?.dirty&&!confirm('放弃尚未保存的假设草稿？'))return;
    dialog.close();
  }
  dialog.oncancel=e=>{e.preventDefault();dismiss()};
  $('hypClose').onclick=dismiss;
  dialog.onclose=()=>{
    if(dialog.open)return;
    const back=origin, id=displayed?.id;
    reset();
    const focus=back?.isConnected?back:list.querySelector('[data-hypothesis="'+id+'"]');
    if(focus?.getClientRects().length)focus.focus({preventScroll:true});
    else if(!$('overview').hidden)$('editProjectBrief').focus({preventScroll:true});
  };
  dialog.onkeydown=e=>{
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'&&!e.isComposing){
      e.preventDefault();if(!form.hidden&&!$('hypSave').disabled)form.requestSubmit();
    }
  };
  function show(title,edit,trigger){
    if(!dialog.open)origin=trigger||document.activeElement;
    stat('hypTitle',title);form.hidden=!edit;$('hypRead').hidden=edit;
    if(!dialog.open)dialog.showModal();
    dialog.scrollTop=0;
  }
  function info(box,key,value){
    if(!value)return;
    const line=node('div','hyp-line');
    line.append(textNode('small',key),textNode('span',value));box.append(line);
  }
  function view(h,trigger,selected=0){
    if(!h||!items().includes(h))return;
    displayed=h;draft=null;
    const v=h.versions.find(row=>row.version===selected)||h.versions[0];
    activeVersion=v.version;
    show(code(h)+' · 研究假设',false,trigger);
    version.replaceChildren();
    for(const entry of h.versions){
      const stamp='v'+entry.version+'  ·  '+date(entry)+'  ·  '+(entry.author||'记录人未知');
      version.add(new Option(stamp,String(entry.version)));
    }
    version.value=String(v.version);
    const box=$('hypView'),focus=node('div','hyp-focus');
    focus.append(textNode('small',v.version===1?'最初预测':'本版预测'),
      textNode('p',v.prediction||'原笔记未记录预测，可通过修订补充。'));
    box.replaceChildren(textNode('h3',v.question),focus);
    for(const field of ['reason','scope','rationale','alternative','counter','test'])info(box,labels[field],v[field]);
    if(v.version>1)info(box,'最初预测',h.versions.at(-1).prediction||'原笔记未记录');
    if(v.results.length)box.append(textNode('h4','关联成果版本'));
    const book=new Map(results().map(r=>[r.id,r]));
    for(const id of v.results){
      const r=book.get(id);
      if(!r){box.append(textNode('small','成果记录 #'+id+' 暂不可用，请刷新后重试。'));continue}
      const link=button(resultName(r),'hyp-result',()=>{
        // An existing result dialog may be underneath this one.
        if($('resultDialog').open)dialog.close();
        window.resultBook.showRecord(r,link);
      });
      box.append(link);
    }
    if(h.legacy_content){
      const article=originals.get(h.legacy_content);
      if(article)box.append(button('回到研究探索原文','hyp-result',()=>{
        if($('resultDialog').open)$('resultDialog').close();
        dialog.close();origin=null;
        choosePanel('research');openResearchTab('exploreSavedTab');
        article.tabIndex=-1;article.focus();article.scrollIntoView({block:'center'});
      }));
    }
    const peers=rows.filter(x=>x.group_id===h.group_id&&x.id!==h.id);
    if(peers.length)box.append(textNode('h4','同一问题的并列解释'));
    for(const peer of peers){
      const latest=peer.versions[0];
      box.append(button(code(peer)+'　'+(latest.prediction||latest.question),'hyp-peer',()=>view(peer)));
    }
    const old=v!==h.versions[0];
    $('hypRevise').hidden=$('hypParallel').hidden=old;
    if(old)box.append(button('返回最新版再修订','hyp-result',()=>view(h)));
    version.focus({preventScroll:true});
  }
  version.onchange=()=>view(displayed,null,Number(version.value));

  function renderPins(){
    const pins=$('hypPins'),book=new Map(results().map(r=>[r.id,r]));
    pins.replaceChildren();picker.replaceChildren();
    for(const id of draft.pins){
      const line=node('div','hyp-pin'),r=book.get(id);
      line.append(textNode('span',r?resultName(r):'成果记录 #'+id+' 暂不可用'),
        button('移除','hyp-remove',()=>{
          draft.pins.delete(id);draft.dirty=true;renderPins();picker.focus();
        }));
      pins.append(line);
    }
    for(const r of book.values())if(!draft.pins.has(r.id))picker.add(new Option(resultName(r),String(r.id)));
    const empty=!picker.options.length;
    if(empty)picker.add(new Option(book.size?'已添加所有成果版本':'暂无可选版本，可稍后修订补充',''));
    picker.disabled=$('hypPin').disabled=empty||draft.pins.size>=64;
  }
  $('hypPin').onclick=()=>{
    if(!picker.value)return;
    draft.pins.add(Number(picker.value));draft.dirty=true;renderPins();
  };
  // Result records are loaded independently when a project opens.
  function resultsChanged(){
    if(!dialog.open||generation!==epoch)return;
    if(draft){
      const previous=picker.value;
      renderPins();
      if(previous&&[...picker.options].some(o=>o.value===previous))picker.value=previous;
    }
    else if(displayed)view(displayed,null,activeVersion);
  }
  function edit({record=null,parent=null,result=null,trigger=null}={}){
    const current=record?.versions[0],sibling=parent?.versions[0];
    const source=current||sibling;
    const pins=new Set(source?.results||[]);
    if(result)pins.add(result.id);
    draft={record,result,parent,pins,base:current?.version||0,dirty:false,busy:false,gen:epoch};
    const title=record?'修订 '+code(record):parent?'添加并列解释':'新建研究假设';
    show(title,true,trigger);
    stat('hypContext',current?'保留 v'+current.version+' 及此前记录，保存为新版本。':
      parent?'与 '+code(parent)+' 讨论同一问题。保存后将获得独立编号。':
      '仅保存在本机当前课题，未确认的假设不会写入课题结论。');
    for(const key of Object.keys(labels))form.elements.namedItem(key).value=current?.[key]||'';
    $('hypQuestion').value=source?.question||result?.question||'';
    if(sibling)form.elements.namedItem('scope').value=sibling.scope;
    $('hypReasonRow').hidden=!current;$('hypReason').required=!!current;$('hypReason').value='';
    form.elements.namedItem('author').value='';
    $('hypTargetRow').hidden=!result;
    if(result){
      target.replaceChildren(new Option('新建假设'+(result.question_id?' · 沿用该成果的研究问题':''),''));
      for(const h of rows)target.add(new Option(code(h)+' · '+(h.versions[0].prediction||h.versions[0].question),String(h.id)));
      target.value=record?String(record.id):'';
    }
    stat('hypMessage');$('hypConflict').hidden=true;$('hypConflict').replaceChildren();
    stat('hypSave',current?'保存新版本':'保存假设');$('hypSave').disabled=false;
    renderPins();
    ($('hypQuestion').value?$('hypPrediction'):$('hypQuestion')).focus({preventScroll:true});
  }
  $('newHypothesis').onclick=e=>{displayed=null;edit({trigger:e.currentTarget})};
  $('hypAssess').onclick=()=>window.evidenceReviews.fromHypothesis(displayed,activeVersion);
  $('hypRevise').onclick=()=>edit({record:displayed});
  $('hypParallel').onclick=()=>edit({parent:displayed});
  $('hypCancel').onclick=()=>{
    if(!displayed){dismiss();return}
    if(draft?.dirty&&!confirm('放弃尚未保存的假设草稿？'))return;
    view(displayed);
  };
  function fromResult(result,trigger){
    if(!active||result.project!==active||dialog.open)return;
    displayed=null;edit({result,trigger});
  }
  target.onchange=()=>{
    if(draft.dirty&&!confirm('切换假设会放弃本次草稿，继续吗？')){
      target.value=String(draft.record?.id||'');return;
    }
    edit({record:byId(Number(target.value)),result:draft.result});
  };
  form.oninput=e=>{if(e.target!==target&&e.target!==picker)draft.dirty=true};

  async function compareConflict(d){
    const data=await api('hypothesis-history',{action:'list'});
    if(draft!==d||epoch!==d.gen)return;
    const item=data.items.find(h=>h.id===d.record.id),latest=item?.versions[0];
    if(!latest||latest.version<=d.base)return;
    const box=$('hypConflict');
    box.hidden=false;box.replaceChildren(textNode('h4','另一窗口已保存 v'+latest.version+'，你的草稿仍在上方。'));
    for(const [k,label] of Object.entries(labels))info(box,label,latest[k]);
    info(box,'已关联成果',latest.results.map(id=>'#'+id).join('、')||'无');
    $('hypSave').disabled=true;
    box.append(button('已核对，保留我的草稿继续修订','hyp-result',()=>{
      d.base=latest.version;box.hidden=true;$('hypSave').disabled=false;
      stat('hypContext','保存时将在 v'+d.base+' 后追加当前草稿，不改动已有版本。');
      stat('hypMessage','请确认上方内容与关联成果，再保存。');$('hypReason').focus();
    }));
    box.scrollIntoView({block:'nearest'});
  }
  form.onsubmit=async e=>{
    e.preventDefault();
    const d=draft;
    if(!d||d.busy||$('hypSave').disabled)return;
    const payload={action:'save',base:d.base,results:[...d.pins]};
    for(const k of Object.keys(labels))payload[k]=form.elements.namedItem(k).value.trim();
    if(d.record)payload.id=d.record.id;
    else if(d.parent)payload.parent=d.parent.id;
    else if(d.result?.question_id)payload.question_id=d.result.question_id;
    // Reuse the token only for an identical retry after a lost response.
    const key=JSON.stringify(payload);
    if(d.key!==key){d.key=key;d.token=crypto.randomUUID()}
    d.busy=true;form.inert=true;stat('hypMessage','正在保存…');
    try{
      const data=await api('hypothesis-history',{...payload,token:d.token});
      if(draft!==d||d.gen!==epoch)return;
      ++serial;rows=data.items;render();
      view(byId(data.saved_id));
    }catch(err){
      if(draft!==d||d.gen!==epoch)return;
      stat('hypMessage',err.message);
      if(err.status===409&&d.record){
        try{await compareConflict(d)}catch{if(draft===d)stat('hypMessage','无法加载新版，草稿已保留。请稍后重试。')}
      }
    }finally{
      d.busy=false;if(d.gen===epoch)form.inert=false;
    }
  };
  return {items,code,load,view,leave,current:()=>dialog.open&&displayed?{id:displayed.id,version:activeVersion,origin}:null,fromResult,editing,resultsChanged,related};
})();
