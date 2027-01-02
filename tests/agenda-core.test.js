'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {analyze,replay,parseSeries}=require('../mosslab/agenda-core.js');

const rows='日龄\tTak-1\tTak-2\n0\t1\t1\n1\t2\t1\n3\t5\t2\n6\t9\t5\n11\t5\t9\n20\t2\t3';
const prediction='第 6 天起，Tak-1 的表达会持续高于 Tak-2。';
const day=n=>'2026-10-'+String(n).padStart(2,'0');
function hyp(n=1,v=1,extra={}){
  return {id:'hypothesis:'+n+':v'+v,kind:'hypothesis',title:'模块 M03 的发育趋势',
    created:day(1),text:prediction,ref:{id:n,version:v,prediction,group_id:n,...extra}};
}
function data(n,text=rows,title='module_M03.tsv',d=n){
  return {id:'result:'+n+':v1',kind:'result',text,title,created:day(d),ref:{id:n,note:text,version:1}};
}
const rev=(n,extra={})=>({id:'review:'+n+':v1',kind:'review',title:'首次复评',
  created:day(n),ref:{id:n,hypothesis:1,version:1,seq:1,decision:'agree',evidence:[],...extra}});
const note=(text,n=1)=>({id:'note:'+n+':v1',kind:'note',title:'观察记录',created:day(n),text});

test('one complete source table is parsed without sorting or changing measurements',()=>{
  const expected={labels:['6d','11d'],lines:[{name:'A',values:[9,5]},{name:'B',values:[5,9]}]};
  for(const text of [
    'day,A,B\n6d,9,5\n11d,5,9',
    '\uFEFFday\tA\tB\r\n6d\t9.0\t5e0\r\n11d\t5\t9',
    'td  A B\n6d 9 5\n11d 5 9',
    '先检查均值\n| day | A | B |\n|:---|:--:|--:|\n|6d|9|5|\n|11d|5|9|\n',
    'group,6d,11d\n"A",9,5\n"B",5,9',
    '日龄，A，B\n6d，9，5\n11d，5，9'
  ])assert.deepEqual(parseSeries(text),expected);
  for(const text of ['',null,'a,A,B\n1,5,1\n2,,9','day,A,B\n6d,9,5\n6d,5,9',
    'day,A,A\n6d,9,5\n11d,5,9','day,A,B\n6d,9,5\n11d,NaN,9','day,A,B\n6d,9,5\n11d,5,9\n20d,1',
    'day,A,B\n6d,9,5\n11d,5,9\n20d,-,5','day,A,B\n6d,9,5\n11d,5,1e999'])
    assert.equal(parseSeries(text),null);
});

test('new data identify the contrary observation, with observed maxima and a falsifiable alternative',()=>{
  const h=hyp(),r=data(2);
  const input=[r,h],backup=structuredClone(input),[c]=analyze(input);
  assert.deepEqual(input,backup);
  assert.equal(c.kind,'review');
  assert.equal(c.basis,'reversal');
  assert.match(c.summary,/6d .*9.*5.*11d .*5.*9/);
  assert.match(c.judgment,/11d 是原预测的候选反例/);
  assert.match(c.judgment,/时间错位/);
  assert.match(c.judgment,/不能判断显著性/);
  assert.match(c.challenge,/形态分期/);
  assert.match(c.alternative,/批次/);
  assert.match(c.reason,/独立性仍需核实/);
  assert.deepEqual(c.sourceIds,[h.id,r.id]);
  assert.equal(c.triggerId,r.id);
  assert.deepEqual(c.series,parseSeries(rows));
  assert.deepEqual(analyze([h,r,r]),[c]);
  for(const k of ['key','topic','title','prior','summary','judgment','alternative','challenge','next','plan','reason'])
    assert.ok(typeof c[k]==='string'&&c[k].trim());
});

test('manual mode respects opt-in and interests cannot change evidence or scientific value',()=>{
  const input=[hyp(),data(3)];
  assert.deepEqual(analyze(input,{mode:0}),[]);
  assert.deepEqual(replay(input,{mode:0}),[]);
  const [c]=analyze(input,{mode:0,manual:true,interests:'M03 模块'});
  const [d]=analyze(input,{mode:1,interests:'交通运输'});
  assert.ok(c.interest>d.interest);
  assert.deepEqual({...c,interest:d.interest},d);
  assert.deepEqual(analyze([]),[]);
  assert.deepEqual(analyze([{id:'chat',kind:'chat',text:rows}]),[]);
});

test('labelled direction and time scope are respected and unknown units never imply a time lag',()=>{
  const before='日龄,Tak-1,Tak-2\n1,1,5\n6,9,4\n11,6,3';
  const [early]=analyze([hyp(),data(2,before)]);
  assert.equal(early.basis,'direction');
  assert.doesNotMatch(early.judgment,/反例/);
  const [negative]=analyze([hyp(1,1,{prediction:'Tak-1 并不高于 Tak-2。'}),data(2)]);
  assert.doesNotMatch(negative.judgment,/候选反例/);
  for(const x of [rows.replace('日龄','Dose'),rows.replace('6\t9\t5','60\t9\t5'),
    rows.replace('6\t9\t5','6\t5\t4'),rows.replace('6\t9\t5','6\t9\t5').replace('11\t5\t9','11\t5\t5')]){
    for(const c of analyze([data(2,x)]))assert.doesNotMatch(c.judgment,/时间错位/);
  }
  assert.deepEqual(analyze([{...data(2),truncated:true}]),[]);
});

test('directional claims and detected exceptions apply outside biology',()=>{
  const a={...hyp(8,1,{prediction:'Express is always lower than Local',results:[2]}),title:'Transit delays',text:''};
  const r=data(2,'station,Local,Express\nWest,12,8\nEast,2,7','Station delays');
  const [card]=analyze([a,r]);
  assert.match(card.judgment,/East 是原预测的候选反例/);
  assert.doesNotMatch(JSON.stringify(card),/发育|细胞|基因|时间错位/);
  assert.equal(analyze([r])[0].kind,'explore');
});

test('replay uses dated prefixes only and deduplicates repeated values in the same source group',()=>{
  const h=hyp(),a={...data(2,rows.split('\n').slice(0,5).join('\n')),group:'batch1'};
  const b={...data(3),group:'batch1'},again={...data(4),group:'batch1'};
  const next={...hyp(1,2,{prediction:'Tak-2 的峰值更晚。',results:[3]}),created:day(5)};
  const old={...h,ref:{...h.ref,latest:false}};
  const undated={...data(7),created:''};
  const events=replay([b,again,old,next,a,undated]);
  assert.deepEqual(events.map(x=>x.triggerId),[a.id,b.id,next.id]);
  assert.deepEqual(events.slice(0,1),replay([h,a]));
  assert.equal(events[0].basis,'direction');
  assert.equal(events[1].basis,'reversal');
  assert.equal(events[0].topic,events[1].topic);
  assert.notEqual(events[0].key,events[1].key);
  assert.equal(events[0].series.labels.length,4);
  assert.doesNotMatch(JSON.stringify(events[0]),/11d|20d/);
  assert.ok(events.every(e=>!e.sourceIds.includes(undated.id)));
  assert.ok(analyze([old,next,b]).every(c=>!c.sourceIds.includes(old.id)));
  assert.deepEqual(replay([undated]),[]);
});

test('latest review has precedence over an already covered result and estimates independence by source group',()=>{
  const h=hyp(),r=data(2),e={kind:'result',ref:2,source:'Run A',relation:'independent',stance:'support'};
  assert.deepEqual(analyze([h,r,rev(3,{evidence:[e]})]),[]);
  const v=rev(4,{decision:'dissent',opinion:'取材批次不同',evidence:[e,{...e,ref:21,stance:'refute'}]});
  const [c]=analyze([h,r,v]);
  assert.equal(c.basis,'recorded-review');
  assert.match(c.reason,/独立的有 1 组/);
  assert.match(c.summary,/支持与反驳.*取材批次/);
  assert.ok(c.evidence<=3);
  const later=rev(5,{decision:'agree',seq:2,evidence:[e]});
  assert.deepEqual(analyze([h,v,later,r]),[]);
  const stale=rev(4,{...v.ref,version:1,current:false});
  assert.deepEqual(analyze([hyp(1,2),stale]),[]);
});

test('a parked question can reopen on later pertinent records, never on missing dates or negative conditions',()=>{
  const n=note('暂缓比较新基因的细胞群偏好，等到细胞类型注释完成再核对。');
  const d=data(3,'已核对细胞类型注释和细胞群标签。','补充注释');
  const [c]=analyze([n,d]);
  assert.equal(c.kind,'rediscover');
  assert.match(c.challenge,/测序深度/);
  assert.doesNotMatch(c.judgment,/已满足/);
  for(const x of [{...d,created:''},{...d,created:day(1)},data(3,'细胞类型注释未完成','注释')])
    assert.ok(analyze([n,x]).every(x=>x.kind!=='rediscover'));
  assert.deepEqual(analyze([n,data(3,'Turnaround time','Shipping')]),[]);
});

test('open questions use common dates, independently of interest and before any causal interpretation',()=>{
  const x=data(3,'0d 1d 3d 6d 11d 20d','RNA-seq');
  const y=data(4,'1d 3d 6d 11d','ATAC-seq');
  const [c]=analyze([x,y]);
  assert.equal(c.basis,'aligned-times');
  assert.match(c.summary,/1d、3d、6d、11d/);
  assert.doesNotMatch(c.summary,/20d/);
  assert.match(c.plan,/避免从先后推断因果/);
  assert.deepEqual(analyze([{...x,group:'X'},{...y,group:'X'}]),[]);
  const a=note('电池放电容量受到温度影响。'),b=data(2,'仓库温度波动会影响电价','电网调度');
  const p=note('Water conductivity in copper'),q=data(3,'copper content in sediments','Sediment');
  assert.deepEqual(analyze([p,q],{mode:1}),[]);
  assert.equal(analyze([p,q],{mode:2})[0].basis,'distant');
  assert.deepEqual(analyze([a,b],{mode:1}),[]);
});

test('parallel explanations require group linkage, not identical titles',()=>{
  const a=hyp(),b=hyp(2,1,{prediction:'峰值不同，不存在稳定高低关系。'});
  assert.deepEqual(analyze([a,b]),[]);
  const c=analyze([a,{...b,ref:{...b.ref,group_id:1}}])[0];
  assert.equal(c.basis,'rivals');
  assert.equal(c.evidence,1);
  assert.match(c.alternative,/峰值不同/);
});

test('identical grouped curves retain provenance without a second alert or an increase in confidence',()=>{
  const a={...data(2),group:'input-2'};
  const b={...data(3,rows,'redrawn'),group:'input-2'};
  for(const sources of [[],[hyp()]]){
    const first=analyze([...sources,a])[0];
    const all=analyze([b,a,...sources]);
    assert.deepEqual(all,[{...first,duplicateIds:[b.id]}]);
    assert.deepEqual(replay([b,a,...sources]),replay([...sources,a]));
  }
  assert.equal(analyze([data(2,'day,A,B\n1,15,4\n2,7,4\n3,5,2')])[0].kind,'explore');
});

test('gaps cannot silently recast a data row as a header or truncate coverage',()=>{
  for(const text of ['time,A,B\n1,9,4\n2,NA,5\n3,4,8\n4,5,9',
    'day,A,B\n6,9,1\n11,5,9\n\n20,2,1','day,A,B\n6d,4,5\n11h,12,4','day,A,B\n0h,2,3\n1h,3,2'])
    assert.equal(parseSeries(text),null);
});
test('similarly labelled columns in other modules do not challenge a specific module prediction',()=>{
  const [c]=analyze([hyp(),data(2,rows,'module_M46.tsv')]);
  assert.equal(c.kind,'explore');
  assert.doesNotMatch(c.judgment,/反例/);
});

test('repeated and partial review evidence is never promoted to independent confirmation',()=>{
  const evidence=[{kind:'result',ref:2,source:'x',stance:'refute',relation:'partial'},
    {kind:'result',ref:3,source:'y',stance:'support',relation:'unknown'}];
  const a={...data(2),group:'same'},b={...data(3,rows.replace('11\t5','11\t4')),group:'same'};
  const [c]=analyze([hyp(),a,b,rev(4,{evidence,excluded:1})]);
  assert.match(c.reason,/独立的有 0 组/);
  assert.match(c.reason,/未展示全部材料/);
  assert.match(c.reason,/同一来源/);
  assert.ok(c.evidence<=2);
});

test('dissent survives a later series, and a tie does not uphold a strict directional claim',()=>{
  const v=rev(2,{decision:'dissent',opinion:'还缺批次分层'});
  const [c]=analyze([hyp(),v,data(3)]);
  assert.match(c.prior,/还缺批次分层/);
  assert.match(c.judgment,/异议/);
  const [d]=analyze([hyp(),data(2,'日龄,Tak-1,Tak-2\n6,3,3\n11,7,7')]);
  assert.match(d.judgment,/数值相同/);
  assert.doesNotMatch(d.judgment,/相符/);
});
