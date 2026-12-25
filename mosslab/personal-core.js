'use strict';
// One user-owned workspace. Models never read or write this store directly.
const PersonalContext = (() => {
  const categories = Object.freeze({
    identity:'个人背景', preferences:'工作偏好', expertise:'专业能力', interests:'研究兴趣',
    goals:'长期目标', experience:'研究经验', resources:'可用资源', thinking:'研究思路',
    decision:'研究决策', hypothesis:'研究假设'
  });
  const states = {active:'已确认', pending:'待确认', disabled:'已停用'};
  const initial = () => ({schema:1,settings:{learn:false,suggest:true},entries:[]});
  const validProject = id => Number.isSafeInteger(id) && id>0;
  const normalized = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim().replace(/[。.!！]+$/u,'');
  function check(ok, message='个人空间数据格式有误，未更改任何记录。'){
    if(!ok)throw Error(message);
  }
  function fields(item){
    check(item && typeof item.category==='string' && Object.hasOwn(categories,item.category),'请选择有效的记忆类别。');
    check(typeof item.text==='string' && item.text.trim() && item.text.length<=2000,'记忆正文需为 1 至 2,000 个字符。');
    check(item.projectId===null || validProject(item.projectId),'请选择适用的课题。');
    check(['private','ask'].includes(item.access) && typeof item.status==='string' && Object.hasOwn(states,item.status));
    return {category:item.category, text:item.text.trim(), projectId:item.projectId, access:item.access, status:item.status};
  }
  function validate(data){
    check(data?.schema===1 && Array.isArray(data.entries) && typeof data.settings?.learn==='boolean'
      && typeof data.settings.suggest==='boolean','个人空间数据无效或版本不兼容。');
    const ids=new Set();
    for(const entry of data.entries){
      check(typeof entry?.id==='string' && /^[a-zA-Z0-9-]{1,80}$/.test(entry.id) && !ids.has(entry.id) && Array.isArray(entry.versions));
      ids.add(entry.id);
      for(const item of [entry,...entry.versions]){
        fields(item);
        check(typeof item.source==='string' && item.source.length<=500 &&
          [item.createdAt,item.updatedAt].every(t=>typeof t==='string' && t.length<40 && Number.isFinite(Date.parse(t))));
        check(item.needsScope===undefined || typeof item.needsScope==='boolean');
        if(item.needsScope)check(item.status==='pending' && item.access==='private');
      }
    }
    return data;
  }
  function create(item,source,now){
    return {...fields(item),id:crypto.randomUUID(),source,createdAt:now,updatedAt:now,versions:[]};
  }
  function revise(entry,changes,now){
    const {versions,...previous}=entry;
    const next={...previous,...changes,updatedAt:now,versions:[...versions,previous]};
    if(next.status!=='pending')delete next.needsScope;
    return next;
  }
  function reduce(data,op){
    const now=new Date().toISOString();
    const entries=data.entries.slice();
    const index=id=>{
      const i=entries.findIndex(e=>e.id===id);
      check(i>=0,'此记忆已不存在，请刷新个人空间。');
      return i;
    };
    switch(op.type){
      case 'settings': {
        const {learn,suggest}={...data.settings,...op.settings};
        return validate({...data,settings:{learn,suggest}});
      }
      case 'upsert': {
        const values=fields(op.entry);
        if(op.entry.id){
          const i=index(op.entry.id), old=entries[i];
          if(old.needsScope)check(Object.hasOwn(op.entry,'projectId'));
          entries[i]=revise(old,values,now);
        }else{
          entries.push(create(values,'手动添加',now));
        }
        break;
      }
      case 'remove': entries.splice(index(op.id),1);break;
      case 'restore': {
        const i=index(op.id), old=entries[i];
        const past=old.versions[op.index];
        check(Number.isInteger(op.index) && past,'该版本已不存在。');
        // Restore content, never silently undo a newer access restriction or scope.
        entries[i]=revise(old,{text:past.text,category:past.category,source:past.source},now);
        break;
      }
      case 'replace': {
        const a=index(op.id), b=index(op.targetId), candidate=entries[a], target=entries[b];
        check(candidate.status==='pending' && !candidate.needsScope && target.status!=='pending'
          && candidate.projectId===target.projectId,'请选择相同范围内的原记忆。');
        entries[b]=revise(target,{text:candidate.text,category:candidate.category,source:candidate.source},now);
        entries.splice(a,1);
        break;
      }
      case 'import': {
        // Local project IDs are not portable. Do not transfer permissions or preferences.
        const incoming=validate(op.data);
        const keys=new Set(entries.map(e=>[e.category,e.source,normalized(e.text)].join('\n')));
        for(const old of incoming.entries){
          const unbound=old.projectId!==null || old.needsScope;
          const source=('导入 · '+(unbound?'原课题 #'+(old.projectId??'?')+' · ':'')+old.source).slice(0,500);
          const key=[old.category,source,normalized(old.text)].join('\n');
          if(keys.has(key))continue;
          keys.add(key);
          const entry=create({...old,access:'private',status:'pending',projectId:null},source,now);
          entry.createdAt=old.createdAt;
          if(unbound)entry.needsScope=true;
          entry.versions=old.versions.map(v=>({...fields(v),id:entry.id,projectId:null,
            access:'private',status:'pending',source:v.source,createdAt:v.createdAt,updatedAt:v.updatedAt}));
          entries.push(entry);
        }
        break;
      }
      case 'learn': {
        if(!data.settings.learn || !validProject(op.projectId))return data;
        const seen=new Set();
        for(const e of entries){
          if(e.projectId===op.projectId || e.projectId===null){
            for(const v of [e,...e.versions])seen.add(normalized(v.text));
          }
        }
        for(const item of op.items){
          const key=normalized(item.text);
          if(!key || seen.has(key))continue;
          seen.add(key);
          entries.push(create({...item,projectId:op.projectId,access:'private',status:'pending'},item.source,now));
        }
        if(entries.length===data.entries.length)return data;
        break;
      }
      default: throw Error('未知的记忆操作。');
    }
    return validate({...data,entries});
  }
  async function request(payload){
    const res=await fetch('/api/personal',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(payload),cache:'no-store'});
    const json=await res.json();
    if(!res.ok)throw Object.assign(Error(json.error||'暂时无法访问个人空间。'),{status:res.status});
    return json;
  }
  async function read(){
    const {revision,data}=await request({action:'read'});
    check(Number.isSafeInteger(revision) && revision>=0);
    return {revision,data:revision===0 && data===null?initial():validate(data)};
  }
  async function change(snapshot,op){
    const data=reduce(snapshot.data,op);
    if(snapshot.data===data)return snapshot;
    const {revision}=await request({action:'write',revision:snapshot.revision,data});
    if(typeof document!=='undefined')document.dispatchEvent(new CustomEvent('personal-context-changed',{detail:{revision}}));
    return {revision,data};
  }

  // Only first-person declarations and explicitly named decisions. Never infer a
  // result from repetition, pasted source code, a model's reply or terminal output.
  const rules=[
    ['hypothesis',/^(?:我的假设|我(?:们)?(?:推测|怀疑|猜测|假设)|研究假设|假设[：:]|I (?:suspect|hypothesize)\b)/i],
    ['decision',/^(?:更正|纠正|修正|我之前说错|我弄错|改为|(?:我(?:们)?|本课题|当前阶段|这次|目前)?(?:暂时|先(?:不|做|看|分析|用|处理|考虑)|决定|只考虑|不再)|研究决策|(?:we|I) decided\b|correction\b)/i],
    ['preferences',/^(?:请记住|记住[：:]|我(?:以后|希望以后|习惯|偏好|倾向|喜欢|通常|更喜欢|更希望|更习惯)|以后(?:请|优先|默认|使用|用|都)|I (?:usually|prefer|always)\b)/i],
    ['goals',/^(?:我的(?:长期|研究)?目标|我(?:计划|准备|打算|想申请)|I plan to\b|my goal\b)/i],
    ['thinking',/^(?:我的研究思路|我的判断依据|我通常会先|我判断|我的思路)/i],
    ['interests',/^(?:我的研究方向|我(?:长期|主要|最近|目前)?(?:关注|研究|感兴趣)|我对.+感兴趣|my research\b)/i],
    ['expertise',/^(?:我(?:擅长|掌握|熟悉|精通)|I specialize\b)/i],
    ['experience',/^(?:我(?:曾经|已经|之前|最近)?(?:完成|尝试|做过|使用过|用过|发现了)|I (?:finished|completed)\b)/i],
    ['resources',/^(?:我(?:们)?(?:手里|目前|现在|还|已经)?有|我的(?:服务器|数据|样本|电脑|环境)|I have\b)/i],
    ['identity',/^(?:我是|我的专业|I am (?:a |an ))/i]
  ];
  const sensitive=/(?:密码|验证码|密钥|私钥|口令|password|passphrase|api[ _-]?key|\btoken\b|\bbearer\b|secret|sk-[a-z0-9_-]{6,}|gh[pousr]_|github_pat_|-----BEGIN|https?:\/\/|[\w.-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ -]?){10,})/i;
  const optOut=/(?:不要|请勿|不必|别|禁止|无需|不允许)[^。！？\n]{0,30}?(?:保存|记录|记住|记下|学习|整理|存入|写入|加入|记忆|留存)|(?:do not|don't|never) (?:\w+ ){0,3}(?:save|remember|record|store|learn|retain)/i;
  function canLearn(text){
    return typeof text==='string' && !!text.trim() && text.length<=12000 &&
      !text.includes('\x60\x60\x60') && !sensitive.test(text) && !optOut.test(text);
  }
  function extract(text,source){
    if(!canLearn(text))return [];
    const items=[];
    for(const raw of text.split(/(?<=[。！？!?；;\n])|\.\s+/u)){
      if(/[?？]/.test(raw))continue;
      const part=raw.trim().replace(/[。！!；;]$/u,'');
      if(part.length<5 || part.length>300 || /(?:吗|么|呢)$|(?:是否|如何|怎么|能否|可否|记住我的密码)/.test(part))continue;
      const rule=rules.find(([,re])=>re.test(part));
      if(rule)items.push({category:rule[0],text:part,source});
      if(items.length>=4)break;
    }
    return items;
  }
  async function learn(projectId,text,source,include=()=>true){
    const items=extract(text,source).filter(item=>include(item.text));
    if(!items.length)return;
    for(let attempt=0;attempt<2;attempt++){
      const snap=await read();
      if(!snap.data.settings.learn)return;
      try{return await change(snap,{type:'learn',items,projectId});}
      catch(e){if(e.status!==409 || attempt)throw e;}
    }
  }
  function markdown(data,projects){
    const lines=['# MossLab 个人空间','', '本地导出的个人档案，包含待确认和停用的记忆。',''];
    const literal=s=>s.split('\n').map(line=>'    '+line).join('\n');
    for(const [cat,label] of Object.entries(categories)){
      const group=data.entries.filter(e=>e.category===cat);
      if(!group.length)continue;
      lines.push('## '+label,'');
      for(const e of group){
        const scope=e.needsScope?'需重选课题':e.projectId===null?'全局':
          projects.find(p=>p.id===e.projectId)?.name||'课题 #'+e.projectId;
        lines.push('### '+states[e.status]+' · '+(e.access==='ask'?'逐轮确认':'仅自己可见'),'',
          literal(scope+' · '+e.updatedAt+' · '+e.source),'',literal(e.text),'');
      }
    }
    return lines.join('\n');
  }

  return Object.freeze({categories,read,change,learn,canLearn,extract,markdown,initial,reduce});
})();
if(typeof window!=='undefined')window.PersonalContext=PersonalContext;
if(typeof module!=='undefined')module.exports=PersonalContext;
