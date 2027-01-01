'use strict';

// Manual reviews belong to a specific prediction version. No model, remote
// preview or shared context is consulted when opening a review.
window.evidenceReviews=(()=>{
  const workspace=$('erWorkspace'),picker=$('erHyp'),material=$('erMaterialForm');
  const page=$('projectReview'),memoryDialog=$('erMemoryDialog');
  const requestReview=fields=>api('evidence-reviews',fields);
  const decisions={agree:'同意',dissent:'保留异议',defer:'暂缓'};
  const directions={support:'支持',refute:'反驳',limit:'限制范围',unclear:'暂无法判断'};
  const relations={independent:'独立数据',partial:'部分重叠',unknown:'待核实'};
  const fields={title:'erTitle',reason:'erReason',unresolved:'erUnresolved',author:'erAuthor'};
  const hypotheses=()=>window.hypothesisHistory.items();
  const books=()=>window.resultBook.versions().filter(r=>r.project===active);
  const summary=r=>'H'+String(r.hypothesis).padStart(2,'0')+' · v'+r.version+' · 第 '+r.seq+' 次复评';
  const date=r=>new Date(r.created).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'});
  const key=(id,version)=>id+':'+version;
  const reviewKey=r=>key(r.hypothesis,r.version);
  const code=h=>window.hypothesisHistory.code(h);
  const text=(tag,value,cls='')=>{const el=textNode(tag,value);el.className=cls;return el};
  const link=(name,handler)=>{const el=btn(name,handler);el.className='er-link';return el};
  const show=(id,visible)=>{$(id).hidden=!visible};
  const message=(value='')=>stat('erMessage',value);
  const input=id=>$(id).value.trim();
  const buttons=[...$('erDecision').querySelectorAll('[data-decision]')];
  let rows=[],ready=false,serial=0,state=null,origin=null,preview=null,paperSerial=0;
  const editing=()=>!!(state?.dirty||state?.busy||!material.hidden);
  const match=which=>rows.filter(r=>reviewKey(r)===which);
  const findHypothesis=id=>hypotheses().find(h=>h.id===id);
  const current=()=>findHypothesis(state?.hypothesis);
  const prediction=()=>current()?.versions.find(v=>v.version===state.version);
  const visibleState=s=>s===state&&s.gen===epoch;
  const canReplace=()=>!state?.busy&&(!editing()||confirm('放弃本次尚未保存的复评草稿？'));

  function section(mode,pending=0){
    const review=mode==='reviews'||(mode==='default'&&(editing()||(!pending&&hypotheses().length)));
    show('erWorkspace',review);show('erPending',!review);
    $('erReviews').setAttribute('aria-pressed',String(!!review));
    $('erUpdates').setAttribute('aria-pressed',String(!review));
    show('erReturn',!!origin&&review);
    if(mode!=='default'||!editing())page.scrollTop=0;
  }
  $('erReviews').onclick=()=>section('reviews');
  $('erUpdates').onclick=()=>section('updates');
  $('erNotebook').onclick=()=>{
    choosePanel('research');openResearchTab('exploreSavedTab');
    $('newHypothesis').focus();
  };

  // Independent loads of the notebook, results and reviews can finish in
  // any order. Never re-initialize an in-progress editor on a late response.
  function hypothesesChanged(){
    picker.replaceChildren();
    for(const h of hypotheses())for(const v of h.versions){
      const label=code(h)+' · v'+v.version+'　'+v.question;
      picker.add(new Option(label,key(h.id,v.version)));
    }
    if(state)picker.value=state.key;
    picker.disabled=!ready||!picker.options.length||!!state?.busy;
    show('erEmpty',ready&&!picker.options.length);
    if(ready&&!state&&picker.value)select(picker.value);
  }
  async function load(){
    const job=++serial, gen=epoch;
    message('正在读取复评记录…');
    try{
      const data=await requestReview({action:'list'});
      if(gen!==epoch||job!==serial)return false;
      rows=data.reviews;ready=true;projectHome.judgments();
      message();hypothesesChanged();related();
      return true;
    }catch(e){
      if(gen===epoch&&job===serial)message('读取失败，请刷新后重试。'+e.message);
      return false;
    }
  }
  function open(){
    leave();section('updates');load();
  }
  function leave(){
    ++serial;rows=[];state=origin=preview=null;ready=false;
    if(memoryDialog.open)memoryDialog.close();
    clearPreview();closeMaterial();
    for(const id of ['erRead','erSources','erLog','erBefore','erConflict','erHyp','erQuestion','erMessage','erCount'])$(id).replaceChildren();
    for(const id of [...Object.values(fields),'erOpinion'])$(id).value='';
    show('erBody',false);show('erEmpty',false);show('erLog',false);
    workspace.inert=false;$('erHistory').disabled=true;picker.disabled=true;
  }
  $('erReload').onclick=async()=>{
    if(!canReplace())return;
    const which=state?.key,previous=state;
    if(await load()&&which&&state===previous)select(which);
  };
  picker.onchange=()=>{
    if(!canReplace()){picker.value=state.key;return}
    select(picker.value);
  };
  function select(which,record=null,create=false){
    const [hypothesis,version]=which.split(':').map(Number);
    const h=findHypothesis(hypothesis),v=h?.versions.find(x=>x.version===version);
    if(!v){message('未找到这版预测，请刷新研究笔记。');return}
    const history=match(which),last=history[0];
    const read=create?null:(record||last);
    const previous=read?history.find(r=>r.seq===read.seq-1):last;
    const base=read||last;
    state={gen:epoch,key:which,hypothesis,version,read,previous,base:last?.seq||0,dirty:false,busy:false,
      evidence:(base?.evidence||[]).map(e=>({...e})),decision:'',opinions:{}};
    closeMaterial();picker.disabled=false;message();picker.value=which;
    show('erBody',true);show('erEmpty',false);show('erLog',false);
    $('erConflict').replaceChildren();show('erConflict',false);
    const logCount=rows.filter(r=>r.hypothesis===hypothesis).length;
    $('erHistory').disabled=!logCount;stat('erHistory','复评记录 · '+logCount);
    stat('erQuestion',v.question);
    const before=$('erBefore');
    before.replaceChildren(text('small',previous?'上次判断 · 第 '+previous.seq+' 次复评':'原预测 · '+code(h)+' · v'+v.version),
      text('h3',previous?.title||v.prediction||'旧笔记未记录预测'),
      text('p',previous?.reason||v.scope||'首次复评，尚无历史判断。'));
    if(previous){
      before.append(text('small',decisions[previous.decision]+(previous.opinion?' · '+previous.opinion:'')));
    }else if(v.counter)before.append(text('small','反例条件　'+v.counter));
    for(const id of ['erDraft','erDecision','erOpenQuestions','erAdd'])show(id,!read);
    for(const id of ['erRecorded','erRead'])show(id,!!read);
    const box=$('erRead');box.replaceChildren();
    if(read){
      box.append(text('small','第 '+read.seq+' 次复评 · '+date(read)+' · '+(read.author||'记录人未填写')),
        text('h3',read.title),text('p',read.reason));
      if(read.unresolved)box.append(text('p','待核对　'+read.unresolved));
      box.append(text('strong',decisions[read.decision]));
      if(read.opinion)box.append(text('p',read.opinion));
      box.append(link('提炼经验',()=>window.experience.extractReview(read)));
      show('erPreview',!read.memory_revision&&read.decision==='agree'&&read.id===last?.id);
      stat('erRecordedInfo',read.memory_revision?'已追加到课题记忆 v'+read.memory_revision:'仅存于复评记录');
    }else{
      for(const [name,id] of Object.entries(fields))$(id).value=name==='author'?'':last?.[name]||'';
      chooseDecision('');
    }
    renderEvidence();page.scrollTop=0;
  }
  $('erOriginal').onclick=e=>{
    if(current())window.hypothesisHistory.view(current(),e.currentTarget,state.version);
  };
  $('erNew').onclick=()=>{select(state.key,null,true);$('erTitle').focus()};
  function log(){
    const box=$('erLog'),open=box.hidden;
    show('erLog',open);show('erBody',!open);page.scrollTop=0;
    if(!open){
      stat('erHistory','复评记录 · '+rows.filter(r=>r.hypothesis===state.hypothesis).length);
      return;
    }
    stat('erHistory','返回复评');
    box.replaceChildren(text('small',code(current())+' 的全部复评 · 按保存时间倒序'));
    for(const r of rows.filter(r=>r.hypothesis===state.hypothesis)){
      const entry=text('article','','er-log-entry');
      const action=link('查看这次复评',()=>{if(canReplace())select(reviewKey(r),r)});
      entry.append(text('small',summary(r)+'　'+date(r)+' · '+(r.author||'记录人未填写')),
        text('h3',r.title),text('p',r.reason),text('p',decisions[r.decision]+(r.opinion?'　'+r.opinion:'')),
        text('small',count(r.evidence)+(r.memory_revision?' · 已追加记忆 v'+r.memory_revision:'')),action);
      box.append(entry);
    }
  }
  $('erHistory').onclick=log;

  // Enter via a particular result or prediction, then restore the same
  // reading position and dialog stack. Do not carry it across projects.
  async function enter(which,review=null,result=null){
    if(!canReplace())return;
    const gen=epoch;
    if(!ready&&!await load())return;
    if(gen!==epoch)return;
    const returning=tab==='overview'&&!page.hidden;
    if(!returning){
      origin={tab,view:projectHome.currentView(),hyp:window.hypothesisHistory.current(),result:window.resultBook.current(),
        hypTop:$('hypothesisDialog').scrollTop,resultTop:$('resultDialog').scrollTop};
    }
    for(const id of ['hypothesisDialog','resultDialog'])if($(id).open)$(id).close();
    choosePanel('overview','review');section('reviews');
    if(which||picker.value)select(which||picker.value,review,!!result);
    if(result&&state){
      if(state.evidence.some(e=>e.kind==='result'&&e.ref===result.id))message('这一版成果已经关联，可展开核对解读。');
      else beginMaterial(null,result);
    }
    page.scrollTop=0;
  }
  function fromHypothesis(h,version){
    if(tab==='overview'&&!page.hidden&&state?.key===key(h.id,version)){
      $('hypothesisDialog').close();section('reviews');return;
    }
    enter(key(h.id,version));
  }
  $('erReturn').onclick=()=>{
    if(!origin||!canReplace())return;
    const back=origin;origin=null;
    if(editing())select(state.key);
    show('erReturn',false);
    choosePanel(back.tab,back.view);
    if(back.result){
      window.resultBook.showRecord(back.result.record,back.result.origin);
      $('resultDialog').scrollTop=back.resultTop;
    }
    if(back.hyp){
      window.hypothesisHistory.view(findHypothesis(back.hyp.id),back.hyp.origin,back.hyp.version);
      $('hypothesisDialog').scrollTop=back.hypTop;
    }
  };
  function related(){
    const box=$('erResultLinks');
    if(!box)return;
    box.replaceChildren();
    for(const r of rows){
      if(!r.evidence.some(m=>m.kind==='result'&&m.ref===Number(box.dataset.id)))continue;
      if(!box.childElementCount)box.append(text('small','引用本版成果的复评'));
      box.append(link(summary(r)+'　'+r.title,()=>enter(reviewKey(r),r)));
    }
  }
  function attachResult(result,detail,bar){
    const box=text('div','');box.id='erResultLinks';box.dataset.id=String(result.id);detail.append(box);
    const target=text('select','');
    target.id='erTarget';target.hidden=true;
    target.setAttribute('aria-label','选择这版成果要复评的预测');
    target.onchange=()=>{if(target.value)enter(target.value,null,result)};
    const hint=text('small','');
    const action=btn('用于复评',()=>{
      const choices=hypotheses().flatMap(h=>h.versions.map(v=>({
        key:key(h.id,v.version),pinned:v.results.includes(result.id),
        label:code(h)+' · v'+v.version+'　'+v.question
      })));
      if(!choices.length){
        hint.textContent='请先用「关联假设」登记一条预测。';hint.scrollIntoView({block:'nearest'});return;
      }
      if(choices.length===1){enter(choices[0].key,null,result);return}
      // A result may be linked to multiple predictions. Never choose the
      // first matching version on the researcher's behalf.
      hint.textContent='选择要复评的预测，当前成果版本将随之带入。';
      target.replaceChildren(new Option('选择一版预测…',''));
      for(const c of choices.sort((a,b)=>Number(b.pinned)-Number(a.pinned))){
        target.add(new Option((c.pinned?'已引用 · ':'')+c.label,c.key));
      }
      target.hidden=false;target.focus();target.scrollIntoView({block:'nearest'});
    });
    detail.append(hint,target);
    action.id='erFromResult';bar.append(action);related();
  }
  function groupMap(list){
    const groups=new Map();
    for(const e of list){
      if(!groups.has(e.source))groups.set(e.source,[]);
      groups.get(e.source).push(e);
    }
    return groups;
  }
  function count(list){
    const groups=[...groupMap(list).values()];
    const total=relation=>groups.filter(g=>g[0].relation===relation).length;
    const partial=total('partial'),unknown=total('unknown');
    return list.length+' 条材料 · '+total('independent')+' 组独立数据'+
      (partial?' · '+partial+' 组部分重叠':'')+(unknown?' · '+unknown+' 组待核实':'');
  }
  function renderEvidence(){
    const box=$('erSources'),list=state.evidence;
    box.replaceChildren();stat('erCount',count(list));
    if(!list.length)box.append(text('p','关联一版成果、一段原文或一份样本表。同批样本使用相同的来源组名。','er-hint'));
    for(const [source,items] of groupMap(list)){
      const details=text('details','','er-source'),head=text('summary','','er-row');
      const title=text('span','','er-source-label');
      title.append(text('strong',source));
      if(state.previous&&!state.previous.evidence.some(e=>e.source===source))title.append(text('em','新增来源组'));
      title.append(text('small',items.map(e=>[e.label,e.locator].filter(Boolean).join(' · ')).join('　/　')));
      head.append(title,text('span',items.length+' 条 · '+relations[items[0].relation],'er-relation'));
      const stances=[...new Set(items.map(e=>e.stance))];
      if(stances.length===1)head.append(text('span',directions[stances[0]],'er-stance er-'+stances[0]));
      else head.append(text('span','多种解读','er-stance'));
      details.append(head,text('p','分组依据　'+items[0].basis,'er-hint'));
      for(const e of items){
        const row=text('div','','er-evidence');
        const meta=text('div','','er-row');
        if(e.kind==='sample')meta.append(text('strong',e.label));
        else if(e.kind==='result')meta.append(link(e.label,ev=>{
          const r=books().find(r=>r.id===e.ref);
          if(r)window.resultBook.showRecord(r,ev.currentTarget);
          else message('本机暂未读取到该版成果，请在成果页刷新。');
        }));
        else meta.append(link(e.label,()=>readDoc(e.ref,e.quote).catch(err=>{if(row.isConnected)message(err.message)})));
        meta.append(text('span',directions[e.stance],'er-stance er-'+e.stance));
        row.append(meta);
        if(e.locator)row.append(text('small',e.locator),text('blockquote',e.quote));
        row.append(text('p',e.interpretation));
        if(!state.read){
          const actions=text('div','','er-row');
          actions.append(link('编辑',()=>beginMaterial(e)),link('移除',()=>{
            if(!material.hidden){stat('erMaterialError','请先完成当前材料的编辑。');return}
            list.splice(list.indexOf(e),1);state.dirty=true;renderEvidence();
          }));
          row.append(actions);
        }
        details.append(row);
      }
      box.append(details);
    }
    $('erAdd').disabled=!material.hidden||list.length>=64;
  }

  function closeMaterial(){
    ++paperSerial;
    material.reset();material.hidden=true;
    if(state)state.editItem=null;
    $('erRef').replaceChildren();$('erGroups').replaceChildren();
    stat('erPaperText');stat('erMaterialError');show('erPaper',false);
    $('erAdd').disabled=(state?.evidence.length||0)>=64;
    $('erSave').disabled=!!state?.blocked;
  }
  function references(){
    const kind=$('erKind').value,ref=$('erRef'),sample=kind==='sample',doc=kind==='document';
    ++paperSerial;show('erPaper',false);stat('erPaperText');stat('erMaterialError');
    $('erExcerpt').disabled=false;
    show('erLabelRow',sample);show('erRefRow',!sample);show('erExcerpt',doc);
    show('erDetailFields',sample||doc);
    $('erLabel').required=sample;$('erLocator').required=$('erQuote').required=sample||doc;
    stat('erRefTitle',doc?'本课题的文献':'成果版本');
    stat('erLocationLabel',doc?'页码或段落':'表格的行与列');
    stat('erQuoteLabel',doc?'原文摘录':'样本表快照');
    $('erQuote').placeholder=doc?'粘贴原文，保存时核对已导入的文本':'粘贴相关行列，保留这次复评时的内容';
    ref.replaceChildren();
    if(sample)return;
    const pinned=prediction()?.results||[];
    if(doc){
      for(const d of documents)ref.add(new Option(d.title+' · #'+d.id,String(d.id)));
    }else{
      const ordered=books().slice().sort((a,b)=>Number(pinned.includes(b.id))-Number(pinned.includes(a.id)));
      for(const r of ordered)ref.add(new Option((pinned.includes(r.id)?'已引用 · ':'')+r.path+' · v'+r.version+' · #'+r.id,String(r.id)));
    }
    if(!ref.options.length)ref.add(new Option(doc?'请先导入文献':'请先登记成果',''));
  }
  function syncSource(){
    const same=state.evidence.find(e=>e!==state.editItem&&e.source===input('erSource'));
    const fixed=same&&state.editItem?.source!==same.source;
    if(fixed){
      $('erRelation').value=same.relation;$('erBasis').value=same.basis;
    }else if($('erRelation').disabled){
      $('erRelation').value='unknown';$('erBasis').value='';
    }
    $('erRelation').disabled=$('erBasis').readOnly=!!fixed;
    stat('erGroupHint',fixed?'已归入同一组，不增加独立数据数。':
      same?'修改独立性与依据将应用到本次复评中的整个来源组。':'无法排除样本重叠时，标为待核实，不计入独立数据数。');
  }
  function beginMaterial(item=null,result=null){
    if(!material.hidden){stat('erMaterialError','请先完成当前材料的编辑。');return}
    closeMaterial();
    state.editItem=item;
    $('erKind').value=item?.kind||'result';references();
    $('erRelation').disabled=$('erBasis').readOnly=false;
    if(item){
      if(item.ref)$('erRef').value=String(item.ref);
      for(const name of ['Label','Locator','Quote','Source','Relation','Basis','Stance','Interpretation']){
        $('er'+name).value=item[name.toLowerCase()];
      }
    }else if(result)$('erRef').value=String(result.id);
    for(const source of groupMap(state.evidence).keys())$('erGroups').append(new Option(source,source));
    syncSource();stat('erAttach',item?'更新材料':'加入本次复评');
    material.hidden=false;$('erAdd').disabled=$('erSave').disabled=true;
    $('erKind').focus({preventScroll:true});material.scrollIntoView({block:'nearest'});
  }
  $('erAdd').onclick=()=>beginMaterial();
  $('erCancelMaterial').onclick=()=>{closeMaterial();$('erAdd').focus()};
  $('erKind').onchange=()=>{
    for(const id of ['erLabel','erLocator','erQuote'])$(id).value='';
    references();
  };
  $('erRef').onchange=()=>{
    ++paperSerial;show('erPaper',false);stat('erPaperText');$('erExcerpt').disabled=false;
    $('erLocator').value=$('erQuote').value='';
  };
  $('erSource').oninput=syncSource;
  $('erExcerpt').onclick=async()=>{
    if(!$('erRef').value){stat('erMaterialError','请先在本课题中导入文献。');return}
    const job=++paperSerial;
    $('erExcerpt').disabled=true;
    try{
      const d=await api('document',{id:Number($('erRef').value)});
      if(job!==paperSerial)return;
      stat('erPaperText',d.body);show('erPaper',true);$('erPaperText').scrollTop=0;
    }catch(e){if(job===paperSerial)stat('erMaterialError',e.message)}
    finally{if(job===paperSerial)$('erExcerpt').disabled=false}
  };
  $('erTakeQuote').onmousedown=e=>e.preventDefault();
  $('erTakeQuote').onclick=()=>{
    const sel=getSelection(),body=$('erPaperText'),value=sel.toString().trim();
    if(!body.contains(sel.anchorNode)||!body.contains(sel.focusNode)||!value||value.length>4000){
      stat('erMaterialError','请在原文中选中 1 至 4000 个字符。');return;
    }
    const range=sel.getRangeAt(0),prefix=document.createRange();
    prefix.selectNodeContents(body);prefix.setEnd(range.startContainer,range.startOffset);
    const markers=prefix.toString().match(/〔第 \d+ 页〕/g);
    $('erLocator').value=markers?.at(-1)||'第 '+(prefix.toString().split('\n').length)+' 行';
    $('erQuote').value=value;show('erPaper',false);stat('erMaterialError');$('erQuote').focus();
  };
  function identity(e){
    if(e.kind==='result')return 'result#'+e.ref;
    return JSON.stringify([e.kind,e.kind==='document'?e.ref:e.label,e.locator,e.quote]);
  }
  material.onsubmit=e=>{
    e.preventDefault();
    const kind=input('erKind'),ref=kind==='sample'?0:Number($('erRef').value);
    const item={kind,ref,source:input('erSource'),basis:input('erBasis'),relation:input('erRelation'),
      stance:input('erStance'),interpretation:input('erInterpretation'),label:input('erLabel'),
      locator:kind==='result'?'':input('erLocator'),quote:kind==='result'?'':input('erQuote')};
    if(kind==='result'){
      const r=books().find(r=>r.id===ref);
      item.label=r?r.path+' · v'+r.version:'';
    }else if(kind==='document')item.label=documents.find(d=>d.id===ref)?.title||'';
    const invalid=msg=>stat('erMaterialError',msg);
    if(!item.label||!item.source||!item.basis||!item.interpretation||kind!=='result'&&(!item.quote||!item.locator)){
      invalid('请补全材料来源、分组依据和解读。');return;
    }
    const list=state.evidence,old=state.editItem;
    if(list.some(m=>m!==old&&identity(m)===identity(item))){
      invalid('这条材料已关联，请直接编辑原有解读。');return;
    }
    if(old)list[list.indexOf(old)]=item;
    else list.push(item);
    for(const m of list)if(m.source===item.source){
      m.basis=item.basis;m.relation=item.relation;
    }
    state.dirty=true;closeMaterial();renderEvidence();message();
    $('erAdd').focus({preventScroll:true});
  };

  function chooseDecision(value){
    state.decision=value;
    buttons.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.decision===value)));
    show('erOpinionRow',value==='dissent'||value==='defer');
    stat('erOpinionLabel',value==='dissent'?'保留哪些不同意见？':'出现什么材料或条件时重新讨论？');
    $('erOpinion').value=state.opinions[value]||'';
  }
  buttons.forEach(b=>b.onclick=()=>{
    state.dirty=true;
    chooseDecision(b.dataset.decision);
    if(state.decision!=='agree')$('erOpinion').focus();
  });
  $('erOpinion').oninput=()=>{state.opinions[state.decision]=$('erOpinion').value;state.dirty=true};
  for(const id of Object.values(fields))$(id).oninput=()=>{state.dirty=true};
  function showConflict(s,latest){
    const conflict=$('erConflict');
    $('erSave').disabled=s.blocked=true;
    conflict.replaceChildren(text('h3','另一窗口已保存第 '+latest.seq+' 次复评，你的草稿仍在上方。'),
      text('strong',latest.title),text('p',latest.reason),text('p',decisions[latest.decision]+'　'+latest.opinion));
    if(latest.unresolved)conflict.append(text('p','待核对　'+latest.unresolved));
    for(const m of latest.evidence)conflict.append(text('p',m.label+' · '+m.source+' · '+relations[m.relation]+' · '+directions[m.stance]+'　'+m.interpretation));
    conflict.append(link('已核对，在新版之后保留我的草稿',()=>{
      s.base=latest.seq;s.previous=latest;renderEvidence();$('erSave').disabled=s.blocked=false;
      show('erConflict',false);
      $('erBefore').replaceChildren(text('small','上次判断 · 第 '+latest.seq+' 次复评'),text('h3',latest.title),
        text('p',latest.reason),text('small',decisions[latest.decision]+' · '+latest.opinion));
      message('请核对草稿和材料后，再保存新复评。');$('erTitle').focus();
    }));
    conflict.hidden=false;conflict.scrollIntoView({block:'nearest'});
  }
  $('erSave').onclick=async()=>{
    const s=state;
    if(!s||s.busy||s.read||s.blocked||!material.hidden)return;
    const payload={action:'save',hypothesis:s.hypothesis,version:s.version,base:s.base,
      decision:s.decision,opinion:s.decision==='agree'?'':input('erOpinion'),evidence:s.evidence};
    for(const [k,id] of Object.entries(fields))payload[k]=input(id);
    if(!payload.title||!payload.reason){message('请先填写本次判断和依据。');$(!payload.title?'erTitle':'erReason').focus();return}
    if(!s.evidence.length){message('至少需要一条材料。');$('erAdd').focus();return}
    if(!s.decision){message('请先选择你的意见。');buttons[0].focus();return}
    if(s.decision!=='agree'&&!payload.opinion){message('请填写异议或重看条件。');$('erOpinion').focus();return}
    const json=JSON.stringify(payload);
    if(s.request!==json){s.token=crypto.randomUUID();s.request=json}
    workspace.inert=s.busy=true;message('正在保存复评…');
    try{
      const result=await requestReview({...payload,token:s.token});
      if(!visibleState(s))return;
      ++serial;rows=result.reviews;
      const saved=rows.find(r=>r.id===result.saved_id);
      select(s.key,saved);
      message(saved.seq<=s.base?'内容相同，未重复保存。':'已保存复评，课题记忆未改动。');
      if(saved.seq>s.base){
        const current=state;
        window.experience.reviewSaved(saved).then(added=>{
          if(added&&visibleState(current))message('已保存复评，已生成一条待确认的研究经验。课题记忆未改动。');
        }).catch(err=>{
          if(visibleState(current))message('复评已保存。未生成经验，请到研究经验页重新整理。'+err.message);
        });
      }
    }catch(err){
      if(!visibleState(s))return;
      message(err.message);
      if(err.status===409){
        try{
          const response=await requestReview({action:'list'});
          if(!visibleState(s))return;
          rows=response.reviews;
          const latest=match(s.key)[0];
          if(latest&&latest.seq>s.base)showConflict(s,latest);
        }catch{if(visibleState(s))message('未能读取最新复评，草稿仍在。请稍后重试。')}
      }
    }finally{if(s.gen===epoch)workspace.inert=s.busy=false}
  };

  // Confirmation is intentionally a second, version-checked transaction.
  function clearPreview(){
    preview=null;
    for(const id of ['erDestination','erExisting','erAddition','erMemoryError'])stat(id);
    $('erConfirm').disabled=false;$('erCancelMemory').disabled=false;
    memoryDialog.querySelector('details').open=false;
  }
  $('erPreview').onclick=async()=>{
    const s=state;
    if(!s?.read||s.busy)return;
    if(memoryDirty||$('saveMemory').disabled){message('请先完成课题记忆的编辑。');return}
    s.busy=true;workspace.inert=true;
    try{
      const result=await requestReview({action:'preview',id:s.read.id});
      if(!visibleState(s))return;
      clearPreview();preview=result;
      stat('erDestination',currentProject().name+'　/　'+summary(s.read)+'　/　课题记忆 v'+result.revision);
      stat('erExisting',result.memory||'还没有课题记忆。');stat('erAddition',result.addition);
      memoryDialog.querySelector('details').open=memoryRevision!==result.revision;
      memoryDialog.showModal();
    }catch(err){if(visibleState(s))message(err.message)}
    finally{if(s.gen===epoch)workspace.inert=s.busy=false}
  };
  memoryDialog.oncancel=e=>{if(state?.busy)e.preventDefault()};
  memoryDialog.onclose=()=>{if(!memoryDialog.open)clearPreview()};
  $('erCancelMemory').onclick=()=>memoryDialog.close();
  $('erConfirm').onclick=async()=>{
    const s=state;
    if(!preview||!s?.read||s.busy||!memoryDialog.open)return;
    if(memoryDirty||$('saveMemory').disabled){stat('erMemoryError','记忆正在编辑，请取消并核对。');return}
    $('erConfirm').disabled=$('erCancelMemory').disabled=s.busy=true;
    try{
      const result=await requestReview({action:'confirm',id:s.read.id,revision:preview.revision,confirmed:true});
      if(!visibleState(s))return;
      s.read.memory_revision=result.revision;
      projectMemory=result.memory;memoryRevision=result.revision;
      $('memoryText').value=projectMemory;memoryView(false);editMemory();
      projectChat.sourceSaved('memory');projectHome.saved(result);
      memoryDialog.close();show('erPreview',false);
      stat('erRecordedInfo','已追加到课题记忆 v'+result.revision);
      message(result.storage_warning?'已保存，课题文件夹待同步。':'已追加到课题记忆，可在研究历程中查看。');
    }catch(err){
      if(visibleState(s))stat('erMemoryError',err.message+' 请取消后重新预览，核对新内容。');
    }finally{
      if(visibleState(s))$('erCancelMemory').disabled=s.busy=false;
    }
  };
  function revisit(review){
    if(rows.includes(review))enter(reviewKey(review),review);
  }
  return {open,leave,section,hypothesesChanged,editing,attachResult,fromHypothesis,revisit,records:()=>rows};
})();
