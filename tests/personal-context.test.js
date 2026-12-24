'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const pc = require('../mosslab/personal-core.js');
const {rank,block} = require('../mosslab/personal-chat.js');

const update=(data,entry)=>pc.reduce(data,{type:'upsert',entry});
const note=(text,options={})=>({text,category:'preferences',status:'active',access:'ask',projectId:null,...options});
const enabled=()=>pc.reduce(pc.initial(),{type:'settings',settings:{learn:true}});
const learn=(data,text,id=7)=>pc.reduce(data,{type:'learn',projectId:id,items:pc.extract(text,'对话 #8')});

test('opt-in, deduplication, no promotion even after repetition or across projects',()=>{
  const first=pc.initial();
  assert.equal(learn(first,'我习惯先查看质控。'),first);
  const a=learn(enabled(),'我习惯先查看质控。我推测存在细胞差异。先不要联合 RNA 分析。');
  assert.deepEqual(a.entries.map(e=>e.category),['preferences','hypothesis','decision']);
  assert.ok(a.entries.every(e=>e.status==='pending' && e.projectId===7 && e.access==='private'));
  assert.equal(learn(a,'先不要联合 RNA 分析。'),a);
  assert.equal(learn(a,'先不要联合 RNA 分析。',8).entries.length,4);
  assert.deepEqual(rank(a,7,'RNA',''),[]);
});

test('sensitive markers, explicit opt-out, pasted code and questions are skipped',()=>{
  for(const text of ['我习惯使用这个 API_KEY=private','我的服务器 https://example.org','我有 18600000000 这个号码',
    '请记住我的密码','不要记录。我习惯每天写日志。','我有重复吗？','I prefer to use this tool?',
    '我有这个邮箱 user@example.org','我习惯用 '+String.fromCharCode(96).repeat(3)+'python']){
    assert.deepEqual(pc.extract(text,'test'),[],text);
  }
});

test('correction is explicit and scoped, restore keeps newer restrictions and deletion removes history',()=>{
  let data=update(enabled(),note('先单独做 ATAC',{projectId:7}));
  data=learn(data,'更正，现在可以联合 RNA 分析。');
  const [old,candidate]=data.entries;
  const op={type:'replace',id:candidate.id,targetId:old.id};
  assert.throws(()=>pc.reduce(update(data,{...old,projectId:null}),op));
  data=pc.reduce(data,op);
  assert.equal(data.entries.length,1);
  const item=data.entries[0];
  assert.equal(item.versions[0].text,old.text);
  assert.equal(item.text,candidate.text);
  assert.equal(item.source,candidate.source);
  data=update(data,{...item,access:'private',status:'disabled',projectId:5});
  data=pc.reduce(data,{type:'restore',index:0,id:old.id});
  const restored=data.entries[0];
  assert.equal(restored.text,old.text);
  assert.equal(restored.status,'disabled');
  assert.equal(restored.access,'private');
  assert.equal(restored.projectId,5);
  assert.equal(restored.versions.length,3);
  assert.deepEqual(pc.reduce(data,{type:'remove',id:item.id}).entries,[]);
});

test('local ranking uses query and project, sharing includes current text only',()=>{
  let data=pc.initial();
  for(const e of [note('Python 绘图使用矢量输出'),note('发育图谱',{projectId:7}),note('RNA 样本',{projectId:8}),
    note('RNA 旧结果',{status:'disabled'}),note('RNA 私人',{access:'private'}),note('RNA 未确认',{status:'pending'})])
    data=update(data,e);
  const rows=rank(data,7,'如何使用 Python 绘图','发育研究');
  assert.equal(rows.length,2);
  assert.match(rows[0].why,/python/);
  assert.match(rows[1].why,/研究方向/);
  const source=block(rows.map(r=>r.entry));
  assert.doesNotMatch(source,/RNA|手动添加|undefined/);
  assert.throws(()=>block(Array(7).fill(note('过多'))));
  assert.throws(()=>block(Array(3).fill(note('X'.repeat(1800)))));
  data=pc.reduce(data,{type:'settings',settings:{suggest:false}});
  assert.ok(rank(data,7,'Python','').every(r=>!r.why && !r.score));
});

test('imports never inherit external permissions, model preferences or project identity',()=>{
  const original=update(enabled(),note('地钱发育',{projectId:7}));
  const imported=pc.reduce(pc.initial(),{type:'import',data:original});
  const [item]=imported.entries;
  assert.equal(imported.settings.learn,false);
  assert.equal(item.projectId,null);
  assert.ok(item.needsScope);
  assert.equal(item.status,'pending');
  assert.equal(item.access,'private');
  assert.notEqual(item.id,original.entries[0].id);
  assert.equal(pc.reduce(imported,{type:'import',data:original}).entries.length,1);
  assert.doesNotMatch(pc.markdown(imported,[]),/undefined/);
  for(const bad of [{category:['identity']},{updatedAt:1},{text:' '},{access:'auto'},{projectId:-5},{status:'other'}]){
    const entries=[{...original.entries[0],...bad}];
    assert.throws(()=>pc.reduce(imported,{type:'import',data:{...original,entries}}));
  }
});
