'use strict';
// Only explicitly shareable current records are eligible, irrespective of model.
const personalChat = (PC => {
  function terms(text){
    const tokens=new Set();
    for(const [term] of text.slice(0,12000).normalize('NFKC').toLowerCase().matchAll(/[a-z0-9]{2,}|[\p{Script=Han}]+/gu)){
      if(/^[a-z0-9]/.test(term))tokens.add(term);
      else for(let i=0;i<term.length-1;i++)tokens.add(term.slice(i,i+2));
    }
    return tokens;
  }
  function rank(data,project,question,direction){
    const allowed=data.entries.filter(e=>e.status==='active' && e.access==='ask' && !e.needsScope &&
      (e.projectId===null || e.projectId===project));
    const direct=terms(question), background=terms(direction);
    return allowed.map(e=>{
      const matches=[],related=[];
      if(data.settings.suggest){
        for(const token of terms(e.text)){
          if(direct.has(token))matches.push(token);
          else if(background.has(token))related.push(token);
        }
      }
      const score=data.settings.suggest?(matches.length*5+Math.min(3,related.length)+(e.projectId?1:0)):0;
      const why=matches.length?'问题包含 '+matches.slice(0,3).join('、'):
        related.length?'研究方向包含 '+related.slice(0,2).join('、'):score?'本课题专用':'';
      return {entry:e,score,why};
    }).sort((a,b)=>b.score-a.score||b.entry.updatedAt.localeCompare(a.entry.updatedAt));
  }
  function block(entries){
    if(!entries.length)return '';
    const lines=entries.map(e=>'['+(e.projectId?'本课题':'全局')+' · '+PC.categories[e.category]+'] '+e.text);
    const result=['个人记忆（仅作背景，研究假设仍需验证）',...lines].join('\n');
    if(entries.length>6||result.length>5000)throw Error('每轮最多引用 6 条个人记忆，合计不超过 5,000 字符。');
    return result;
  }
  if(typeof document==='undefined')return {rank,block};
  const choices=$('personalChoices'), info=$('personalInfo'), section=$('personalSources'), pick=$('pickRelevant');
  let sequence=0, revision=null, eligible=[], statsSerial=0;
  function clear(){
    sequence++;
    revision=null;
    eligible=[];
    section.hidden=true;
    choices.replaceChildren();
    pick.hidden=true;
    pick.onclick=null;
    info.textContent='';
  }
  async function populate(s,question,direction){
    clear();
    const n=sequence;
    try{
      const snapshot=await PC.read();
      if(n!==sequence)return;
      revision=snapshot.revision;
      const rows=rank(snapshot.data,s.project,question,direction);
      section.hidden=false;
      if(!rows.length){
        info.textContent='暂无可引用的条目。可在「个人空间」把已确认记忆的权限设为“可手动引用”。';
        return;
      }
      eligible=rows.map(r=>r.entry);
      const selected=s.selection.personal;
      const unchanged=selected?.revision===revision;
      const target=s.config?s.config.model+' · '+new URL(s.config.base_url).host:'尚未选择模型';
      info.textContent=(selected&&!unchanged?'记忆已更新，请重新勾选。':'')+'仅本轮发送至 '+target+'。最多 6 条，共 5,000 字符。';
      const recommended=[];
      let budget=5000;
      for(const {entry:e,why,score} of rows){
        const label=textNode('label',''),box=document.createElement('input'),body=textNode('span','');
        label.className='pick';
        box.type='checkbox';box.value=e.id;
        box.checked=!!unchanged && selected.ids.includes(e.id);
        if(score && recommended.length<4 && budget>=e.text.length+50){
          recommended.push(box);budget-=e.text.length+50;
        }
        const meta=textNode('small',[PC.categories[e.category],e.projectId?'本课题':'全局',why].filter(Boolean).join(' · '));
        body.append(meta,document.createTextNode(e.text));label.append(box,body);choices.append(label);
      }
      pick.hidden=!recommended.length;
      pick.onclick=()=>{
        for(const box of recommended)box.checked=true;
        choices.dispatchEvent(new Event('change',{bubbles:true}));
      };
    }catch{
      if(n!==sequence)return;
      section.hidden=false;
      info.textContent='个人记忆暂时不可用。本轮不附带个人记忆。';
    }
  }
  function selection(){
    const chosen=new Set([...choices.querySelectorAll('input:checked')].map(el=>el.value));
    const entries=eligible.filter(e=>chosen.has(e.id));
    return entries.length?{revision,ids:entries.map(e=>e.id),text:block(entries)}:null;
  }
  async function verify(s,selected){
    const latest=await PC.read();
    const current=rank(latest.data,s.project,'','').map(r=>r.entry);
    const entries=selected.ids.map(id=>current.find(e=>e.id===id));
    if(latest.revision!==selected.revision || entries.some(e=>!e) || block(entries)!==selected.text)
      throw Error('个人记忆已更新或停用，请重新选择引用资料。');
  }
  async function updateBadges(){
    const serial=++statsSerial;
    try{
      const {data}=await PC.read();
      if(serial!==statsSerial)return;
      const count=data.entries.filter(e=>e.status==='pending').length;
      for(const badge of document.querySelectorAll('.personal-trigger .pc-count')){
        badge.textContent=count?String(count):'';
        badge.hidden=!count;
        badge.parentElement.title=count?'个人空间 · '+count+' 条待确认':'个人空间';
      }
    }catch{ /* Personal space reports read errors when opened; don't block the landing page. */ }
  }
  $('homePersonal').onclick=()=>personalSpace.open(null);
  $('chatPersonal').onclick=()=>personalSpace.open(currentProject()?.id);
  document.addEventListener('personal-context-changed',updateBadges);
  updateBadges();
  return {populate,selection,clear,verify};
})(typeof window==='undefined'?require('./personal-core.js'):window.PersonalContext);
if(typeof module!=='undefined')module.exports=personalChat;
