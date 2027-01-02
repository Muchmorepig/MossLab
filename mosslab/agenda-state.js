'use strict';

// All mutations apply to a copy. The caller publishes it only after a successful
// compare-and-swap in the project database. A human opinion never edits a version.
const AgendaState=(()=>{
  const day=86400000;
  const defaults=()=>({
    schema:1,mode:1,scope:{results:true,hypotheses:true,notes:true,papers:false},
    items:[],plans:[],observations:[],sources:[],interests:'',reminders:1,
    interval:0,next:0,model:'',budget:1,spent:[],query:'',papers:[],runs:[],seen:''
  });
  const latest=item=>item.versions.at(-1);
  const active=item=>!item.pause&&!item.hidden;
  const category=s=>({paper:'papers',result:'results',review:'hypotheses',hypothesis:'hypotheses'})[s.kind]||'notes';
  function projectSources(data,rows){
    const ret=rows.filter(s=>data.scope[category(s)]);
    if(data.scope.results)ret.push(...data.observations);
    if(data.scope.papers&&data.query)ret.push(...data.papers);
    return ret;
  }
  function due(d,now){
    return d.mode!==0&&d.interval>0&&d.next<=now;
  }
  function budgetLeft(d,now){
    return Math.max(0,d.budget-d.spent.filter(at=>now-at<day).length);
  }
  function wake(d,now){
    let count=0;
    for(const item of d.items){
      if(item.pause?.until&&item.pause.until<=now){
        item.pause=null;item.unread=true;count++;
      }
    }
    return count;
  }
  function status(d,note,now){
    d.runs=[{at:now,note},...d.runs].slice(0,40);
  }
  // Scores are independent ordinal rubrics. Interest is only the last tie
  // breaker. A weakly supported, high-value question remains eligible.
  function rank(a,b){
    const x=latest(a),y=latest(b);
    return Number(b.unread)-Number(a.unread)||y.value-x.value||y.evidence-x.evidence||
      (b.interest??y.interest)-(a.interest??x.interest)||y.at-x.at||a.id.localeCompare(b.id);
  }
  function visible(data,filter='all'){
    return data.items.filter(x=>active(x)&&(filter==='all'||(filter==='star'?x.star:
      filter==='tentative'?latest(x).value>=4&&latest(x).evidence<3:latest(x).kind===filter))).sort(rank);
  }
  function excerpt(s){
    const raw=s.ref?.note||s.text||'';
    return {id:s.id,kind:s.kind,title:s.title.slice(0,240),created:s.created,
      text:raw.slice(0,700),group:s.group||'',truncated:!!s.truncated||raw.length>700,
      ref:{id:s.ref?.id,version:s.ref?.version,source:s.kind==='paper'?s.ref.source:''}};
  }
  function merge(data,proposals,rows,now,engine='本地规则'){
    const index=new Map(rows.map(s=>[s.id,s])),changed=[];
    const byTopic=new Map(data.items.map(it=>[it.topic,it]));
    const saved=new Set(data.sources.map(r=>r.id));
    function preserve(ids){
      for(const id of ids)if(!saved.has(id)&&index.has(id)){
        data.sources.push(excerpt(index.get(id)));
        saved.add(id);
      }
    }
    for(const raw of proposals){
      const refs=[...new Set(raw.sourceIds)];
      if(!refs.length||refs.some(id=>!index.has(id)))continue;
      const topic=raw.topic||'model/'+raw.kind+'/'+refs.map(id=>id.replace(/:v[^:]+$/,'')).sort().join('|')+'/'+raw.title;
      let item=byTopic.get(topic);
      const known=item?.versions.find(v=>v.key===raw.key);
      const aliases=(raw.duplicateIds||[]).filter(id=>index.has(id));
      if(known){
        // Register later renderings separately. The original snapshot and its
        // historical replay must not acquire evidence from the future.
        for(const id of [...refs,...aliases]){
          if(known.sourceIds.includes(id)||known.duplicateIds?.includes(id))continue;
          item.aliases??=[];
          if(!item.aliases.some(r=>r.key===known.key&&r.id===id))item.aliases.push({key:known.key,id,at:now});
        }
        preserve([...refs,...aliases]);
        if(raw.basis) item.interest=raw.interest;
        continue;
      }
      if(!item){
        item={topic,id:crypto.randomUUID(),versions:[],opinions:[],notes:[],hidden:false,star:false,unread:false};
        data.items.push(item);byTopic.set(topic,item);
      }
      const old=latest(item);
      const fresh=refs.some(id=>!old?.sourceIds.includes(id));
      preserve([...refs,...aliases]);
      const candidate={...raw,sourceIds:refs,at:now,engine};
      item.versions.push(candidate);item.interest=raw.interest;
      if(item.pause?.newMaterial&&fresh)item.pause=null;
      if(fresh&&active(item))item.unread=true;
      changed.push(item.id);
    }
    return changed;
  }
  function replay(d){
    return d.items.flatMap(item=>item.versions.map((v,n)=>({item,v,n}))).sort((a,b)=>a.v.at-b.v.at);
  }
  return {defaults,active,latest,visible,category,projectSources,due,budgetLeft,wake,status,merge,replay,day};
})();
if(typeof module!=='undefined')module.exports=AgendaState;
