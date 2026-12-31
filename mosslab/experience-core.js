'use strict';

// Project-local, deterministic suggestions. Keep source snapshots separate from
// the six fields a researcher can authorize for use outside the project.
const ExperienceCore=(()=>{
  const fields=['category','title','reminder','when','except','recheck'];
  const kinds=['review','chat','result'];
  const empty=()=>({schema:1,mode:1,scope:[true,true,true],rows:[]});
  const allowed=(data,kind)=>!!(data?.mode&&data.scope[kinds.indexOf(kind)]);
  const summary=row=>Object.fromEntries(fields.map(k=>[k,row[k]]));
  const snapshot=row=>({...summary(row),src:row.src});
  const manual=()=>({kind:'manual',id:'',short:'手动记录',name:'个人记录',quote:''});
  const clip=(s,n)=>s.length<=n?s:s.slice(0,n-1).replace(/[\uD800-\uDBFF]$/,'')+'…';
  function review(r){
    const id='H'+String(r.hypothesis).padStart(2,'0')+' v'+r.version;
    const decision={agree:'同意',defer:'暂缓',dissent:'保留异议'}[r.decision];
    return {kind:'review',id:r.id,series:id,seq:r.seq,short:'假设复评 · '+id+' · 第 '+r.seq+' 次',
      name:r.title,quote:r.opinion||r.unresolved||r.reason,
      extra:[decision,'依据　'+r.reason,r.unresolved&&'待核对　'+r.unresolved].filter(Boolean).join('\n'),
      check:r.unresolved||'',decision:r.decision};
  }
  // Keep a stable reference to the first registration, never its file path,
  // command, parameters, connected server, or file contents.
  function result(r,first){
    return {kind:'result',id:r.id,series:String(first),seq:r.version,
      short:'成果备注 · #'+r.id+' v'+r.version,name:'观察与取舍',quote:r.note.trim()};
  }
  const chat=t=>({kind:'chat',id:t.id,short:'已标记的对话 · #'+t.id,name:'研究者原话',quote:t.question.trim()});
  const same=(a,b)=>a.kind===b.kind&&a.id===b.id;
  const known=(rows,src)=>rows.find(r=>same(r.src,src)||r.versions.some(v=>same(v.src,src)));
  const reason=src=>({
    review:'这次复评记录了判断依据和适用范围。再次遇到类似情况时，可以先核对这些条件。',
    result:'你选中了这个版本的成果备注。可以把当时的取舍留到下一次分析时核对。',
    chat:'你标记了这段提问。可以把其中的要求整理为提醒，确认之后才会推荐。'
  })[src.kind]||'';
  function draft(src=manual()){
    const row={category:0,title:'',when:'',reminder:'',except:'',recheck:'',src,
      group:0,paused:false,versions:[],grants:[]};
    if(src.kind==='manual')return row;
    const review=src.kind==='review';
    const text=src.quote.replace(/\s+/g,' ');
    const topic=review?src.name:clip(text.split(/[。！？!?\n]/u)[0]||text,54);
    row.category=review?0:/偏好|风格|配色|字体|格式|默认|每次|习惯|请用|希望|prefer|always/i.test(text)?2:1;
    row.title=clip(topic,140);
    row.when=clip(review?'再次评估「'+topic+'」时':'再次涉及「'+topic+'」时',180);
    const action=review?({dissent:'保留这项异议',defer:'先核对重看条件',agree:'重新核对这项依据'})[src.decision]:
      row.category===2?'先确认这项偏好是否适用':'再次核对';
    row.reminder=clip(action+'　'+text,500);
    row.recheck=clip(src.check||(review?'同一版预测有新的复评时。':src.kind==='result'?'登记新的成果版本后。':''),500);
    return row;
  }
  // Exact source lineage is stronger than text similarity. In continuous
  // mode, a marked conversation can also trigger a targeted recheck when
  // several of the researcher's own terms recur in the new statement.
  const noise=new Set('需要 再次 核对 是否 应该 确认 如何 使用 这次 可以 一个 进行 分析 结果 检查 注意 以后 下次 实验 研究 记录 提醒 样本 什么 时候 数据'.split(' '));
  function terms(text){
    const words=new Set();
    for(const [s] of text.slice(0,3000).normalize('NFKC').toLowerCase().matchAll(/[a-z][a-z0-9_-]+|[\p{Script=Han}]+/gu)){
      if(/^[a-z]/.test(s)){if(!/^(the|this|and|that|with|what|how|for|are|can|should|from|will|have)$/.test(s))words.add(s)}
      else for(let i=1;i<s.length;i++){
        const w=s.slice(i-1,i+1);
        if(!noise.has(w))words.add(w);
      }
    }
    return words;
  }
  function score(row,tokens){
    let n=0;
    for(const t of terms([row.title,row.when,row.reminder,row.recheck].join(' ')))
      if(tokens.has(t))n+=/^[a-z].{2}/.test(t)?2:1;
    return n;
  }
  function related(rows,src){
    const active=rows.filter(r=>r.group===1&&!r.paused);
    if(src.series){
      const exact=active.find(r=>r.src.kind===src.kind&&r.src.series===src.series&&r.src.seq<src.seq);
      if(exact)return exact;
    }
    const tokens=terms(src.name+' '+src.quote);
    const candidates=active.filter(r=>r.src.kind!==src.kind||!src.series)
      .map(r=>[r,score(r,tokens)]).filter(([,s])=>s>=4).sort((a,b)=>b[1]-a[1]);
    return candidates.length&&(!candidates[1]||candidates[0][1]>candidates[1][1])?candidates[0][0]:null;
  }
  // Mutators operate on a private copy. The controller publishes it only
  // after SQLite accepts the revision, never on a failed write.
  function propose(data,src){
    if(!allowed(data,src.kind)||known(data.rows,src))return null;
    const row=draft(src);
    if(data.mode===2){
      const prior=data.rows.find(r=>r.group===1&&src.series&&r.src.kind===src.kind&&r.src.series===src.series);
      if(prior&&(prior.paused||prior.src.seq>=src.seq))return null;
      const old=related(data.rows,src);
      if(old){
        row.target=old.key;row.baseVersion=old.versions.length;
        row.category=old.category;row.title=old.title;row.when=old.when;
        row.except=old.except;row.recheck=src.check?row.recheck:old.recheck;
        row.reminder=clip(old.reminder,270)+'\n补充核对　'+clip(src.quote,210);
      }
    }
    row.key=crypto.randomUUID();data.rows.unshift(row);
    return row;
  }
  function save(rows,draft,use){
    const row={...draft};
    for(const field of ['title','when','reminder'])if(!row[field].trim())throw Error('请填写标题、提醒和适用条件。');
    const prev=rows.find(r=>r.key===row.key);
    if(row.key&&!prev)throw Error('经验已变化，请重新打开。');
    if(prev?.group===1&&(!use||fields.every(k=>prev[k]===row[k])))throw Error('内容没有变化，原版本已保留。');
    if(!row.key)row.key=crypto.randomUUID();
    if(row.target){
      const old=rows.find(r=>r.key===row.target);
      if(!old||old.paused||old.versions.length!==row.baseVersion)throw Error('原经验已停用或版本已变更，请重新核对。');
      if(use){
        rows.splice(rows.indexOf(old),1);
        Object.assign(row,{key:old.key,versions:old.versions});delete row.target;delete row.baseVersion;
      }
    }
    if(prev)rows.splice(rows.indexOf(prev),1);
    if(use){
      row.group=1;row.grants=[];
      row.versions=[...row.versions,{...snapshot(row),created:new Date().toISOString()}];
    }
    rows.unshift(row);return row;
  }
  function citations(data,shared,owner){
    const own=data.rows.filter(r=>r.group===1&&!r.paused).map(r=>({...summary(r),key:r.key,owner,version:r.versions.length}));
    return own.concat(shared).map(r=>({...r,citation:[
      '研究经验 v'+r.version+'（仅作参考，不计为证据）　'+r.title,r.reminder,
      '适用条件　'+r.when,r.except&&'例外情况　'+r.except,r.recheck&&'重新核对　'+r.recheck
    ].filter(Boolean).join('\n')}));
  }
  function matches(items,text){
    const tokens=terms(text);
    return items.map(item=>({item,value:score(item,tokens)})).filter(hit=>hit.value>=2)
      .sort((a,b)=>b.value-a.value).slice(0,2).map(hit=>hit.item);
  }
  return Object.freeze({empty,allowed,manual,review,result,chat,same,known,draft,reason,propose,save,citations,matches});
})();
if(typeof module!=='undefined')module.exports=ExperienceCore;
