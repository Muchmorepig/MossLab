'use strict';

// The same rules run on an explicitly selected snapshot or its dated prefixes.
// No clock, DOM, storage, network, model output or assessment state is consulted.
(function(root, factory){
  const api=factory();
  if(root)root.AgendaCore=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window==='undefined'?null:window,()=>{
  const clean=x=>String(x??'').trim();
  const norm=x=>clean(x).normalize('NFKC').toLowerCase();
  const clip=(s,n=90)=>{s=clean(s).replace(/\s+/g,' ');return s.length<=n?s:s.slice(0,n-1).replace(/[\ud800-\udbff]$/,'')+'…'};
  const compare=(a,b)=>a<b?-1:a>b?1:0;
  const uniq=a=>[...new Set(a)];
  // Non-secret, stable identity for local UI de-duplication only.
  function tag(...parts){
    let a=2166136261,b=5381;
    for(const c of JSON.stringify(parts)){
      a=Math.imul(a^c.codePointAt(0),16777619);
      b=Math.imul(b,33)^c.codePointAt(0);
    }
    return (a>>>0).toString(36)+'-'+(b>>>0).toString(36);
  }

  // Read one complete, small table. Reject missing, repeated, non-finite and
  // ambiguous cells rather than joining the remaining points across a gap.
  const numeric=s=>/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s)&&Number.isFinite(+s);
  function split(line,sep){
    if(sep==='|')line=line.trim().replace(/^\||\|$/g,'');
    const fields=(sep===' '?line.trim().split(/\s+/):line.split(sep)).map(s=>s.trim().replace(/^"([^"]*)"$/,'$1'));
    return fields.some(s=>s.includes('"')||s.length>100)?[]:fields;
  }
  const unit=s=>/^(?:d|days?|天|日|日龄)$/i.test(s)?'d':
    /^(?:h|hours?|时|小时)$/i.test(s)?'h':/^(?:min|minutes?|分钟)$/i.test(s)?'min':'';
  function point(s){
    const m=norm(s).match(/^(?:(day|d|hour|h|t|第)\s*)?(-?\d+(?:\.\d+)?)\s*(days?|d|hours?|h|min|minutes?|小时|分钟|日龄|日|天|时)?$/);
    return m&&{x:+m[2],unit:unit(m[3]||m[1])};
  }
  function table(text){
    const rows=String(text??'').slice(0,65537).replace(/^\uFEFF/,'').split(/\r\n?|\n/);
    if(String(text??'').length>65536||rows.length>800)return null;
    for(let start=0;start<rows.length-2;start++){
      const line=rows[start];
      if(line.length>5000||!line.trim())continue;
      const sep=['\t','|',',','，',';'].find(s=>line.includes(s))||' ';
      const hdr=split(line,sep),n=hdr.length;
      if(n<3||n>121||hdr.slice(1).some(s=>!s)||new Set(hdr.slice(1).map(norm)).size!==n-1)continue;
      // A data line containing a gap must never turn into a new header.
      if(point(hdr[0])||hdr.slice(1).some(x=>/^(na|n\/a|nan|null|inf|#na)$/i.test(x)))continue;
      const body=[];
      let bad=false;
      for(let i=start+1;i<rows.length;i++){
        const raw=rows[i];
        if(!raw.trim()){
          let k=i+1;
          while(k<rows.length&&!rows[k].trim())k++;
          if(k<rows.length&&split(rows[k],sep).slice(1).some(numeric))bad=true;
          break;
        }
        if(/^(\x60{3}|~~~)/.test(raw.trim()))break;
        if(i===start+1&&sep==='|'&&/^[| :\t-]+$/.test(raw))continue;
        if(sep!==' '&&!raw.includes(sep)){
          if(/^\s*[+-]?\d/.test(raw))bad=true;
          break;
        }
        const row=split(raw,sep);
        if(row.length!==n||!row[0]||!row.slice(1).every(numeric)||body.length>=120){bad=true;break}
        body.push(row);
      }
      if(bad&&body.length)return null;
      if(bad||body.length<2||new Set(body.map(r=>norm(r[0]))).size!==body.length)continue;
      const axis=hdr[0],wide=hdr.slice(1).every(s=>point(s))&&!body.every(r=>point(r[0]));
      const labels=wide?hdr.slice(1):body.map(r=>r[0]);
      const lines=wide?body.map(r=>({name:r[0],values:r.slice(1).map(Number)})):
        hdr.slice(1).map((name,k)=>({name,values:body.map(r=>+r[k+1])}));
      if(lines.length>12||lines.every(l=>numeric(l.name)))continue;
      const points=labels.map(point),u=unit(axis)||points[0]?.unit||'';
      if(points.every(Boolean)&&new Set(points.map(p=>p.unit)).size>1)return null;
      if(u&&points.some(p=>p?.unit&&p.unit!==u))return null;
      const ordered=points.every((p,i)=>p&&(!i||p.x>points[i-1].x)&&p.unit===points[0].unit&&(!p.unit||p.unit===u));
      const time=ordered&&!!(u||/时间|时点|time|week|月龄|年龄|日期/i.test(axis)||labels.every(s=>/^t\d/i.test(s)));
      return {series:{labels,lines},axis,points,time,unit:u};
    }
    return null;
  }
  const parseSeries=text=>table(text)?.series||null;

  const noise=new Set(('是否 可以 问题 如何 研究 计划 假设 数据 样本 分析 独立 结果 核对 不同 影响 变化 方法 文件 课题 确认 进行 比较 因为 实验 观察 提供 证据 解释 方向 范围 明显 预测 条件 检查 需要 可能 表格 附件 信息 之间 这项 数据集 记录 已有 当前 最新 版本 备注 更新 正文 暂缓 重新 关联 限制 资料 对照 原因 部分 结果名称 '+
    'an and are is the at as it am within to in of on if or by do can all any out these those than into about we were no not be been has have would should could under does also our their with for has from study compared that which this when how changes between data analysis results result figure group sample samples table effect using was more after before same different test time day days tsv csv png jpg pdf svg txt xlsx md').split(' '));
  function terms(text){
    const items=new Set();
    for(const [word] of norm(text).slice(0,3400).matchAll(/[a-z][a-z0-9]*(?:-[a-z0-9]+)*|[\p{Script=Han}]+/gu)){
      if(/^[a-z]/.test(word)){
        if(word.length>1&&!noise.has(word))items.add(word);
      }else for(let i=1;i<word.length;i++){
        const t=word.slice(i-1,i+1);
        if(!noise.has(t))items.add(t);
      }
      if(items.size>=256)break;
    }
    return items;
  }
  function intersect(a,b){
    const words=[];
    for(const w of a)if(b.has(w))words.push(w);
    return words;
  }
  const weight=w=>/^[a-z]/.test(w)?(w.length>=4||/\d/.test(w)?3:2):1;
  const score=words=>words.reduce((sum,w)=>sum+weight(w),0);
  function keywords(words){
    const out=[];
    for(const w of words){
      if(out.length&&/[\p{Script=Han}]/u.test(w)&&out.at(-1).endsWith(w[0]))out[out.length-1]+=w[1];
      else if(out.length<3)out.push(w);
      else break;
    }
    return clip(out.join('、'),32);
  }
  const kinds=['hypothesis','review','brief','note','experience','paper','result'];
  const isData=r=>r.kind==='result'||r.kind==='paper';
  const later=(a,b)=>a.date!=null&&b.date!=null&&a.date>b.date;
  const suspended=/暂缓|搁置|重看条件|等到|待.{0,20}(?:后|再|完成)|缺少|缺乏|缺失|尚缺|pending|defer|on hold|awaiting/i;
  const missing=/未完成|还没|仍缺|缺失|尚未|无法|未能|未提供|missing|not yet/i;
  function prepare(rows,history){
    const seen=new Set(),out=[];
    for(const r of Array.isArray(rows)?rows:[]){
      if(!r||!kinds.includes(r.kind)||!clean(r.id)||seen.has(r.id))continue;
      const ref=r.ref||{},kind=r.kind,id=String(r.id),version=Number(ref.version)||1;
      if(!history&&(ref.latest===false||ref.current===false))continue;
      const created=clean(r.created),ms=Date.parse(created.replace(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)$/,'$1T$2Z'));
      const date=Number.isFinite(ms)?ms:null;
      if(history&&date==null)continue;
      seen.add(id);
      const title=clean(r.title)||clip(r.text,42)||'未命名记录',text=clean(r.text);
      const body=[title,text,ref.question,ref.prediction,ref.unresolved,ref.note,ref.reminder,ref.recheck].filter(Boolean).join('\n');
      const series=!r.truncated&&['result','note','brief'].includes(kind)?(table(ref.note)||table(text)):null;
      const entity=kind==='review'&&ref.hypothesis!=null?'review:'+ref.hypothesis+':'+version:
        kind==='hypothesis'&&ref.id!=null?'hypothesis:'+ref.id:id;
      out.push({id,kind,created,date,title,text,body,ref,version,entity,table:series,group:clean(r.group),
        truncated:!!r.truncated,words:terms(body),head:terms([title,ref.question].join(' '))});
    }
    return out.sort((a,b)=>(a.date??-Infinity)-(b.date??-Infinity)||kinds.indexOf(a.kind)-kinds.indexOf(b.kind)||
      a.version-b.version||(a.ref.seq||0)-(b.ref.seq||0)||compare(a.id,b.id));
  }

  function forecast(h){
    return clip(h.ref.prediction||h.ref.unresolved||h.ref.opinion||h.ref.reminder||h.text||h.title,160);
  }
  // Infer a directional prediction only when the named series, comparison
  // direction and applicable interval are explicit. Other cases remain questions.
  function prediction(h,t){
    if(!h)return null;
    const s=norm(h.ref.prediction||h.text),[a,b]=t.series.lines.map(l=>norm(l.name));
    if(/没有|并不|不会|未必|不再|不高|不低|并非|\b(?:not|never|no)\b|[?？]/.test(s))return null;
    const at=name=>{
      let k=s.indexOf(name);
      while(k>=0){
        if(!/[a-z0-9]/.test(s[k-1]||'')&&!/[a-z0-9]/.test(s[k+name.length]||''))return k;
        k=s.indexOf(name,k+1);
      }
      return -1;
    };
    const x=at(a),y=at(b);
    if(x<0||y<0||x===y)return null;
    const between=x<y?s.slice(x+a.length,y):s.slice(y+b.length,x);
    const up=/高于|大于|超过|higher than|greater than|above|>/.test(between);
    const down=/低于|小于|少于|lower than|less than|below|</.test(between);
    if(up===down||/[。；;!?]/.test(between)||/[<>]=/.test(between))return null;
    const dir=(up?1:-1)*(x<y?1:-1);
    const range=[...s.matchAll(/(?:第\s*)?(\d+(?:\.\d+)?)\s*(天|日|小时|分钟|days?|d|hours?|h|min)(?![a-z])/g)];
    if(range.length>1||/早期|晚期|仅在|之前|以前|首次|early|late|before|until/.test(s))return null;
    if(!range.length)return {dir,first:0};
    const m=range[0];
    if(!t.time||!t.unit||unit(m[2])!==t.unit||!/起|以后|之后|持续|总是|from|onward|remain|after/.test(s))return null;
    const after=/after|之后/.test(s);
    const first=t.points.findIndex(p=>after?p.x>+m[1]:p.x>=+m[1]);
    return first<0?null:{dir,first};
  }
  function trajectory(r,h){
    const t=r.table;
    if(!t||t.series.lines.length!==2)return null;
    const {labels,lines}=t.series,[a,b]=lines;
    const fixed=prediction(h,t);
    const diff=a.values.map((x,i)=>Math.sign(x-b.values[i]));
    const hits=diff.map((d,i)=>d&&i>=(fixed?.first||0)?i:-1).filter(i=>i>=0);
    const flip=hits.findIndex((i,k)=>k&&diff[i]!==diff[hits[k-1]]);
    const opposed=fixed&&hits.find(i=>diff[i]!==fixed.dir);
    const equal=fixed?diff.findIndex((d,i)=>i>=fixed.first&&d===0):-1;
    const against=opposed!=null;
    const steady=!fixed&&flip<0&&t.time&&hits.length>=3;
    if(flip<0&&!fixed&&!steady)return null;
    const i=flip>0?hits[flip-1]:against?opposed:(hits[0]??(equal>=0?equal:null));
    const j=flip>0?hits[flip]:against?opposed:(hits.at(-1)??i);
    if(i==null||j==null)return null;
    const label=k=>labels[k]+(t.unit&&!t.points[k]?.unit?t.unit:'');
    const pair=k=>label(k)+' 的 '+a.name+' 为 '+a.values[k]+'，'+b.name+' 为 '+b.values[k];
    const peak=({values:v})=>{const p=v.indexOf(Math.max(...v));return p>0&&p<v.length-1&&v.lastIndexOf(v[p])===p?p:-1};
    const p=peak(a),q=peak(b);
    const shift=t.time&&flip>0&&p>=0&&q>=0&&p!==q;
    const growth=shift&&/发育|生长|日龄|表达|development|growth|transcript/i.test(t.axis+r.body+(h?.body||''));
    const stage=growth?'独立形态分期':'独立于该指标的阶段标记';
    const next=shift?'核对'+stage+'和采样批次，再比较同一时点与相同阶段的两组差异。':
      '先确认两列的量纲、分组和配对关系，再按独立样本与批次查看各点的差值。';
    const change=flip>0?'两列的高低发生反转。':against?'这处取值与预测方向相反。':
      !hits.length?'预测范围内的取值都相同。':hits.length===1?'预测范围内仅有一处非零差值。':'目前可比较的非零差值方向一致。';
    return {
      basis:flip>0?'reversal':against?'opposite':'direction',kind:h?'review':'explore',
      title:shift?(growth?'发育节奏不同，能解释两组的变化吗？':'两组的变化是否存在时间错位？'):
        flip>0?'为什么在 '+label(i)+' 和 '+label(j)+' 会出现相反的高低关系？':
        against?'怎样解释 '+label(i)+' 与原预测相反的观察？':equal>=0?'在 '+label(equal)+' 两列相等，如何看待原预测？':'新取样点还会保持原来的高低关系吗？',
      summary:pair(i)+'。'+(i===j?'':pair(j)+'。')+change,
      prior:h?forecast(h):'从「'+clip(r.title,50)+'」的两列数值出发，尚未绑定明确的方向预测。',
      judgment:(against?'若两列可比，'+label(opposed)+' 是原预测的候选反例。':equal>=0?label(equal)+' 的数值相同，未体现严格的高低关系。请核对原始精度。':fixed?'已观察的非零差值方向暂时相符，未证实持续性。':h?'这是描述性对照，须核实是否落在预测的适用范围。':'先核实两列的单位与取样是否可比。')+
        (shift?'两组在所测时点的最大值分别见于 '+label(p)+' 和 '+label(q)+'，可能存在时间错位。':'')+
        '仅凭这张表不能判断显著性。',
      alternative:shift?'幅度、批次或样本组成不同也可能产生这种曲线。采样间隔会影响对峰值位置的判断。':
        '若量纲不同、批次不平衡或少数样本主导均值，直接比较两列可能误导。',
      challenge:shift?'若按'+stage+'对齐后差异仍稳定存在，单纯的时间错位解释就会减弱。':
        '若更换批次或逐个排除样本后方向不再稳定，应缩小判断范围。',
      next,plan:next+'\n保留每组原始点和重复数。逐批重算，标明结果是否依赖某一批次。'+
        (shift?'\n将按时点和按阶段的结果并排展示，避免用待检验的曲线本身定义阶段。':''),
      series:t.series,reason:'逐行对照「'+clip(r.title,60)+'」的 '+a.name+' 与 '+b.name+'，共 '+labels.length+' 个标签。'+
        (shift?'只有两条曲线在不同的内部采样点各有唯一最大值，才提出时间错位。':''),
      value:against?5:flip>0?4:3,evidence:hits.length<=1?1:2
    };
  }

  const evidenceOf=v=>Array.isArray(v?.ref.evidence)?v.ref.evidence:[];
  const identity=r=>r.ref.id==null?'':String(r.ref.id);
  const evidenceId=e=>({document:'paper',result:'result'})[e.kind]+':'+e.ref;
  const sourceRef=r=>r.kind+':'+identity(r);
  const exact=(h,r)=>r.kind==='result'&&((identity(r)&&Array.isArray(h.ref.results)&&h.ref.results.some(n=>String(n)===identity(r)))||
    (h.ref.question_id!=null&&h.ref.question_id===r.ref.question_id));
  function reviewCard(h,v,byRef){
    const rows=evidenceOf(v),stances=new Set(rows.map(e=>e.stance));
    const conflicting=stances.has('refute')&&stances.has('support');
    const doubt=v.ref.decision==='dissent',waiting=v.ref.decision==='defer';
    // A deferral alone is not a new observation. Wait for relevant material.
    if(!doubt&&!conflicting&&!stances.has('refute')&&!stances.has('limit'))return null;
    const available=uniq(rows.map(e=>byRef.get(evidenceId(e))).filter(Boolean));
    const groups=new Map();
    for(const e of rows){
      const group=clean(e.source);
      if(!group)continue;
      groups.set(group,(groups.get(group)??true)&&e.relation==='independent');
    }
    const independent=[...groups.values()].filter(Boolean).length;
    const grouped=available.map(r=>r.group).filter(Boolean);
    const collision=new Set(grouped).size<grouped.length;
    const limited=!!v.ref.excluded||collision;
    const note=clip(v.ref.opinion||v.ref.unresolved||v.ref.reason,125);
    const prompt=clip(h?.ref.counter||v.ref.unresolved);
    const goal=clip(h?.ref.test||'按来源组重列每份材料支持和限制的范围。');
    const question=clip(h?.title||v.title,30);
    return {sources:[h,v,...available.slice(0,4)].filter(Boolean),card:{
      kind:'review',basis:'recorded-review',title:(conflicting?'哪些条件能解释证据分歧？':doubt?'这项异议如何检验？':'原预测的适用范围需要调整吗？')+' '+question,
      summary:(conflicting?'本次复评同时标有支持与反驳。':stances.has('refute')?'本次复评标注了反驳材料。':doubt?'研究者保留了异议。':'复评记录了适用范围限制。')+note,
      prior:h?forecast(h):'当前资料中缺少这次复评对应的原预测。',
      judgment:(waiting?'保留暂缓状态。':doubt?'先保留异议。':'保留原复评意见。')+'证据方向与研究者决定分开核对。',
      alternative:clip(h?.ref.alternative)||'不同材料可能共享同一批样本，或适用的对象与测量条件不同。',
      challenge:prompt||'将共享来源合并后，相反判断能否在可比条件和独立材料中重现？',
      next:goal,plan:'按同一版预测整理证据，保留相反解读。\n'+goal+'\n区分缺乏证据与已有反例，给出需要复评的条件。',
      reason:'该版本最新复评可见 '+rows.length+' 条材料，标了 '+groups.size+' 个来源组，研究者标为独立的有 '+independent+' 组。'+
        (collision?'部分记录的输入来源相同，需重新核实分组。':'')+(v.ref.excluded?'当前范围未展示全部材料。':''),
      value:conflicting||stances.has('refute')?5:4,evidence:limited?2:independent>=2?4:independent?3:rows.length?2:1
    }};
  }

  function revisit(old,r,words,h){
    const topic=clip(h?.title||old.title,36);
    const condition=clip(old.ref.unresolved||old.ref.recheck||old.text,120);
    const names=keywords(words);
    const cells=/细胞群|细胞类型|细胞注释|cell.type|cluster/i.test(old.body+' '+r.body);
    const next=cells?'先确认细胞标签对应关系和每个样本的细胞数。按样本比较检出率，并控制测序深度与表达量。':
      '逐项核对原先缺少的对象、指标和取样范围，确认新资料能否补足这些条件。';
    return {basis:'reopen',kind:'rediscover',title:'现在能重新检查「'+topic+'」吗？',
      summary:'「'+clip(r.title,55)+'」登记在原记录之后，'+(names?'两份记录都涉及「'+names+'」。':'与原问题明确关联。'),
      prior:condition,judgment:'可以重新核对搁置条件。资料已登记，仍需确认内容是否充分。',
      alternative:cells?'测序深度、细胞数量或注释口径不同都可能造成表观偏好。':'即使术语相同，样本覆盖、测量口径或版本也可能不同。',
      challenge:cells?'若匹配测序深度与表达量后差异消失，就应降低对细胞偏好的支持。':
        '若对象或测量条件对不上，保留暂缓判断，写明还缺哪项材料。',
      next,plan:next+'\n'+(clip(h?.ref.test)||'先在相同口径下做小范围比较，记录仍缺失的对照和重复。'),
      reason:'按已知记录时间和原问题匹配。重看条件来自「'+clip(old.title,46)+'」。',value:4,evidence:2};
  }
  function follow(h,r,words,v){
    const counter=h.ref.counter,opposed=counter&&score(intersect(terms(counter),r.words))>=3;
    const direct=exact(h,r);
    const next=clip(h.ref.test)||'将新材料的对象、条件和观察值与原预测的适用范围逐一对照。';
    return {basis:opposed?'counter-check':'linked',kind:'review',
      title:opposed?'这份材料符合预先写下的反例条件吗？':'「'+clip(h.title,35)+'」有可核对的材料吗？',
      summary:'「'+clip(r.title,42)+'」'+(direct?'已与原预测或同一问题关联。':'与预测共用「'+keywords(words)+'」等术语。')+
        (v?.ref.decision==='dissent'?'上次异议仍需保留。':''),
      prior:forecast(h),judgment:opposed?'材料与反例条件出现相同术语，尚未确认实际观察方向。':'先核对适用性。仅凭关联无法判断支持或反驳。',
      alternative:clip(h.ref.alternative)||'不同取样范围、测量口径或背景变量也可能产生类似观察。',
      challenge:clip(counter)||'事先写下什么观察会削弱原预测，再检查新材料是否真的符合。',
      next,plan:'原预测 v'+h.version+'　'+forecast(h)+'\n'+next+'\n分别登记支持、相反与尚缺的观察，保留原预测。',
      reason:(direct?'依据已登记的成果或问题编号。':'依据资料中的共同术语，需核实它们是否指向同一对象。')+
        (h.ref.scope?'原适用范围为「'+clip(h.ref.scope)+'」。':'')+(v?'本次对照保留同一版本的复评记录。':''),
      value:opposed?4:3,evidence:direct?2:1};
  }
  function compareAlternatives(a,b){
    if(!a.ref.prediction||!b.ref.prediction||norm(a.ref.prediction)===norm(b.ref.prediction))return null;
    const next='找出两条预测会给出不同结果的条件，再选择一个可比较的观察。';
    return {basis:'rivals',kind:'explore',title:'什么观察能区分两种解释？',
      summary:'「'+clip(a.title,52)+'」下有两条并列预测，可以先设计区分它们的检验。',
      prior:forecast(a),judgment:'同一问题的两种解释可以同时成立，当前没有新增实测证据。',
      alternative:forecast(b),challenge:clip(a.ref.counter||b.ref.counter)||'若两种解释在所有已测条件下给出相同预期，现有数据无法区分它们。',
      next,plan:next+'\n'+(clip(a.ref.test)||'列出第一条预测的判定条件。')+'\n'+(clip(b.ref.test)||'列出另一条预测的判定条件。'),
      reason:'两条假设有相同的课题问题组编号，使用各自的当前版本。',value:3,evidence:1};
  }
  function times(r){
    const values=new Set();
    if(r.table?.time&&r.table.unit)for(const p of r.table.points)values.add(p.x+r.table.unit);
    for(const m of norm(r.body).matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*(days?|d|天|日龄|小时|hours?|h)(?![a-z])/g))values.add(+m[1]+unit(m[2]));
    return values;
  }
  function cross(a,b,words,mode){
    const name=keywords(words),atlas=r=>/atac[-_ ]?seq|染色质开放/i.test(r.body);
    const expression=r=>/rna[-_ ]?seq|转录组/i.test(r.body);
    const omics=(atlas(a)&&!expression(a)&&expression(b)&&!atlas(b))||(atlas(b)&&!expression(b)&&expression(a)&&!atlas(a));
    const shared=omics?intersect(times(a),times(b)):[];
    const scoreAB=score(words);
    const snippet='「'+clip(a.title,32)+'」与「'+clip(b.title,32)+'」';
    const common=shared.length>=3;
    const direct=scoreAB>=4||scoreAB>=3&&intersect(a.head,b.head).length;
    if(!common&&(!name||(!direct&&(mode!==2||scoreAB<2))))return null;
    if(common)return {basis:'aligned-times',kind:'explore',title:'染色质开放与转录的变化，哪一个更早？',
      summary:snippet+'共同提到 '+clip(shared.join('、'),60)+'。可以先核实取样时间表。',
      prior:'两类记录中均出现了这些时点。',judgment:'取样标签重合只提示有比较机会，实际样本与调控区域的对应关系仍需确认。',
      alternative:'两个信号可能在同一采样区间改变，也可能受组织组成与测量灵敏度影响。',
      challenge:'若更换峰定义或移除一个时点就改变先后关系，应放弃稳定先后的解释。',
      next:'核对样本、重复和峰与基因的对应关系，再列出首次变化的时间区间。',
      plan:'确认两类测量的样本与时间单位。\n预先固定区域与基因对应规则、变化阈值和比较基线。\n同时报告不确定或重叠的区间，避免从先后推断因果。',
      reason:'两种测量记录至少有三个共同时间标签，未读取未选中的原始矩阵。',value:4,evidence:2};
    const next='核对两份材料中「'+name+'」的定义、对象、单位与对照，选定一个可比较的指标。';
    return {basis:direct?'shared-terms':'distant',kind:'explore',
      title:'两份材料中的「'+name+'」可以直接比较吗？',summary:snippet+'都涉及「'+name+'」。',
      prior:'两份资料分别记录了相关对象，尚未核实是否采用同一定义。',
      judgment:direct?'可以从相同指标入手，先核对观察的边界。':'这是一条较弱的检索线索，先核对术语是否指向同一对象。',
      alternative:'相同术语可能对应不同定义、测量方法或样本背景。',
      challenge:'若限定相同对象和观察条件后已无交集，就停止这项比较。',
      next,plan:next+'\n分别写下两份材料中的预期与限制，再检查共同条件下是否出现不一致。',
      reason:'按本课题可见文本的共同术语匹配。'+(direct?'':'只有独立探索才列出这种较远的联系。'),value:direct?3:2,evidence:1};
  }

  function relationKeys(r){
    const keys=[...r.words];
    if(identity(r))keys.push('@'+sourceRef(r));
    if(r.ref.question_id!=null)keys.push('@q:'+r.ref.question_id);
    if(r.kind==='hypothesis'){
      if(Array.isArray(r.ref.results))for(const id of r.ref.results)keys.push('@result:'+id);
      if(r.ref.group_id!=null)keys.push('@parallel:'+r.ref.group_id);
    }
    if(r.kind==='review')keys.push('@hypothesis:'+r.ref.hypothesis);
    if(r.table?.series.lines.length===2)for(const line of r.table.series.lines)keys.push('@name:'+norm(line.name));
    if(r.kind==='hypothesis')for(const [word] of norm(r.ref.prediction||r.text).matchAll(/\b[a-z][a-z0-9-]*\b/g))keys.push('@name:'+word);
    if(/atac[-_ ]?seq|rna[-_ ]?seq|染色质开放|转录组/i.test(r.body))for(const t of times(r))keys.push('@time:'+t);
    return uniq(keys);
  }
  const base=r=>r.id.replace(/:v[^:]+$/,'');
  const byRank=(a,b)=>b.value-a.value||b.evidence-a.evidence||b.interest-a.interest||
    compare(b.at,a.at)||compare(a.key,b.key);
  function evaluate(rows,options,history){
    const mode=options.mode??1;
    if(mode===0&&!options.manual)return [];
    const prefs=terms(options.interests),items=prepare(rows,history);
    const copies=new Map(),aliases=new Map();
    function duplicate(r){
      if(!r.group||r.kind!=='result'||r.truncated)return false;
      const content=r.table?.series||clean(r.ref.note||r.text);
      if(!content)return false;
      const fingerprint=tag(r.group,content);
      const first=copies.get(fingerprint);
      if(!first){copies.set(fingerprint,r);return false}
      if(!history){
        if(!aliases.has(first.id))aliases.set(first.id,[]);
        aliases.get(first.id).push(r.id);
      }
      return true;
    }
    const current=new Map(),byRef=new Map(),index=new Map();
    const emitted=new Set(),output=[];
    const store=r=>{
      const old=current.get(r.entity);
      if(old&&((r.kind==='hypothesis'&&old.version>r.version)||
        (r.kind==='review'&&old.ref.seq>r.ref.seq)))return;
      current.set(r.entity,r);
      if(identity(r))byRef.set(sourceRef(r),r);
    };
    if(!history)items.forEach(store);
    const live=r=>current.get(r.entity)===r;
    const reviewFor=h=>current.get('review:'+identity(h)+':'+h.version);
    const activeHyp=v=>{
      const h=current.get('hypothesis:'+v.ref.hypothesis);
      return h?.version===v.version?h:null;
    };
    function emit(card,sources,topic){
      if(!card)return;
      const src=uniq(sources.filter(Boolean)),sourceIds=src.map(s=>s.id);
      const trigger=src.reduce((a,b)=>(a.date??-Infinity)>(b.date??-Infinity)?a:b);
      const groups=src.filter(isData).map(r=>r.group).filter(Boolean);
      const same=new Set(groups).size<groups.length;
      const cut=src.some(r=>r.truncated);
      const keywords=new Set(src.flatMap(r=>[...r.words]));
      const interest=prefs.size?Math.min(5,1+score(intersect(prefs,keywords))):3;
      const evidence=Math.min(card.evidence,cut||same?2:5);
      const reason=card.reason+(same?'材料标有同一来源，不增加独立证据。':
        card.basis==='recorded-review'?'':src.some(isData)?'样本独立性仍需核实。':'')+
        (cut?'部分资料为节选，请回查原文。':'');
      const signatures=src.map(s=>s.group&&s.kind==='result'?[s.group,s.table?.series||s.ref.note||s.text]:s.id);
      const key='rule-'+tag(topic,card.basis,signatures);
      if(emitted.has(key))return;
      emitted.add(key);
      output.push({...card,key,topic,sourceIds,interest,evidence,reason,triggerId:trigger.id,at:trigger.created});
    }
    for(const r of items){
      if(history)store(r);
      if(!live(r)||duplicate(r))continue;
      const keys=relationKeys(r);
      // Bounded inverted lists prevent a very common word in a large literature
      // collection from producing a full Cartesian join. Preserve explicit links.
      const hits=new Map();
      for(const key of keys){
        const links=index.get(key)||[];
        for(const other of links){
          if(!live(other))continue;
          hits.set(other,(hits.get(other)||0)+(key.startsWith('@')?key.startsWith('@name:')?2:10:weight(key)));
        }
        links.push(r);
        if(links.length>(key.startsWith('@')?100:16))links.shift();
        index.set(key,links);
      }
      const ranked=[...hits].sort((a,b)=>b[1]-a[1]||compare(a[0].id,b[0].id)).slice(0,16);
      const matches=ranked.map(([s])=>s);
      if(r.kind==='review'){
        const h=activeHyp(r);
        if(h||!current.has('hypothesis:'+r.ref.hypothesis)){
          const rec=reviewCard(h,r,byRef);
          if(rec)emit(rec.card,rec.sources,'hypothesis/'+r.ref.hypothesis);
        }
        continue;
      }
      let matched=false,crossed=false;
      for(const other of matches){
        const words=intersect(r.words,other.words);
        if(r.kind==='hypothesis'&&other.kind==='hypothesis'){
          if(r.ref.group_id!=null&&r.ref.group_id===other.ref.group_id&&r.entity!==other.entity)
            emit(compareAlternatives(other,r),[other,r],'rivals/'+[other.entity,r.entity].sort().join('/'));
          continue;
        }
        const h=r.kind==='hypothesis'?r:other.kind==='hypothesis'?other:null;
        const data=h===r?other:r;
        if(h){
          if(!isData(data)&&!(data.kind==='note'&&data.table))continue;
          const v=reviewFor(h);
          const direct=exact(h,data);
          // A series name shared by many outputs is not enough to override
          // conflicting feature labels (e.g. two modules with different IDs).
          const code=r=>[...r.head].filter(w=>/^[a-z]+\d+$/.test(w));
          const conflict=code(h).some(a=>code(data).some(b=>a!==b&&a.replace(/\d+$/,'')===b.replace(/\d+$/,'')));
          if(!direct&&conflict)continue;
          const named=data.table?.series.lines.length===2&&!!prediction(h,data.table);
          const related=direct||named||score(words)>=4||
            (score(words)>=2&&intersect(h.head,data.head).length>0);
          if(!related)continue;
          const topic='hypothesis/'+(identity(h)||base(h));
          const already=evidenceOf(v).some(e=>evidenceId(e)===sourceRef(data));
          if(already||(v&&!later(data,v))){matched=true;continue}
          const series=trajectory(data,h);
          if(v?.ref.decision==='dissent'&&series){
            series.prior+=' 上次异议为「'+clip(v.ref.opinion||v.ref.reason||'保留意见',72)+'」。';
            series.judgment+=' 新材料仍需对照原异议核实。';
          }
          if(v&&v.ref.decision==='defer'&&!missing.test(data.body)&&!series&&
            (!v.ref.unresolved||score(intersect(terms(v.ref.unresolved),data.words))>=2))
            emit(revisit(v,data,words,h),[h,v,data],topic);
          else if(!v&&suspended.test(h.body)&&later(data,h)&&!missing.test(data.body)&&!series)
            emit(revisit(h,data,words,h),[h,data],topic);
          else emit(series||follow(h,data,words,v),[h,v,data],topic);
          matched=true;
          continue;
        }
        const support=other.kind==='review'?activeHyp(other):null;
        if(other.kind==='review'&&!support)continue;
        if(isData(r)&&later(r,other)&&!missing.test(r.body)&&
          (!other.ref.unresolved||score(intersect(terms(other.ref.unresolved),r.words))>=2)&&
          (other.kind==='review'?other.ref.decision==='defer':
            ['experience','note','brief'].includes(other.kind)&&(suspended.test(other.body)||other.ref.recheck))&&score(words)>=2){
          emit(revisit(other,r,words,support),[support,other,r],
            support?'hypothesis/'+identity(support):'revisit/'+base(other));
          matched=true;
          continue;
        }
        if(crossed||matched||r.kind==='experience'||other.kind==='experience'||other.kind==='review'||
          (!isData(r)&&!isData(other))||r.group&&r.group===other.group||
          (norm(r.text)===norm(other.text)&&norm(r.title)===norm(other.title)))continue;
        const card=cross(other,r,words,mode);
        if(card){
          emit(card,[other,r],'cross/'+[base(other),base(r)].sort().join('/'));
          crossed=true;
        }
      }
      if(r.table&&!matched){
        const card=trajectory(r,null);
        if(card)emit(card,[r],'series/'+(r.group||base(r))+'/'+tag(r.table.series.lines.map(l=>l.name)));
      }
    }
    const selected=new Map();
    // Prefer direct tests over lexical retrieval for the same event. Only the
    // current best observation per question is returned on a regular scan.
    const strength=c=>['reversal','opposite','direction'].includes(c.basis)?3:
      ['recorded-review','reopen'].includes(c.basis)?2:1;
    for(const card of output){
      const slot=history?card.topic+'|'+card.triggerId:card.topic;
      const old=selected.get(slot);
      const prev=Date.parse(old?.at)||0,now=Date.parse(card.at)||0;
      if(!old||now>prev||now===prev&&(strength(card)>strength(old)||
        strength(card)===strength(old)&&byRank(card,old)<0))selected.set(slot,card);
    }
    const result=[...selected.values()];
    if(!history)for(const c of result){
      c.duplicateIds=uniq(c.sourceIds.flatMap(id=>aliases.get(id)||[])).filter(id=>!c.sourceIds.includes(id));
    }
    const focused=new Set(result.filter(c=>c.kind!=='explore').flatMap(c=>c.sourceIds));
    return history?result.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||byRank(a,b)):
      result.filter(c=>!(c.series&&c.kind==='explore'&&focused.has(c.sourceIds[0]))).sort(byRank);
  }
  return Object.freeze({parseSeries,
    analyze:(sources,options={})=>evaluate(sources,options,false),
    replay:(sources,options={})=>evaluate(sources,options,true)});
});
