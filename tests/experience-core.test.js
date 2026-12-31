'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const core=require('../mosslab/experience-core.js');
const review=(n,extra={})=>core.review({id:n,hypothesis:2,version:1,seq:n,name:'遗传背景',
  title:'雌雄地钱的遗传背景',reason:'私有研究依据',opinion:'补充材料 '+n,decision:'dissent',...extra});

test('only authorized local sources create candidates, even after shelving',()=>{
  const data=core.empty(),src=review(1);
  assert.equal(data.mode,1);
  data.mode=0;
  assert.equal(core.propose(data,src),null);
  data.mode=1;data.scope[0]=false;
  assert.equal(core.propose(data,src),null);
  const chat=core.chat({id:1,question:'每次保留原始配色',reply:'不选择回复'});
  const row=core.propose(data,chat);
  assert.equal(row.category,2);
  assert.equal(row.group,0);
  assert.ok(!JSON.stringify(row).includes('不选择回复'));
  row.group=2;
  assert.equal(core.propose(data,chat),null);
  assert.deepEqual(core.citations(data,[],'1'),[]);
});

test('version-bound suggestions need approval and the old source cannot be replayed',()=>{
  const data=core.empty(),rows=data.rows;
  const pending=core.propose(data,review(1));
  const saved=core.save(rows,pending,true);
  saved.grants=['2'];data.mode=2;
  const change=core.propose(data,review(2));
  assert.equal(change.target,saved.key);
  assert.equal(saved.versions.length,1);
  assert.equal(core.citations(data,[],'1').length,1);
  assert.deepEqual(saved.grants,['2']);
  const next=core.save(rows,change,true);
  assert.equal(next.key,saved.key);
  assert.deepEqual(next.versions.map(v=>v.src.seq),[1,2]);
  assert.deepEqual(next.grants,[]);
  assert.equal(core.propose(data,review(1)),null);
  const candidate=core.propose(data,review(3));
  const revised=core.save(rows,{...next,except:'例外'},true);
  assert.throws(()=>core.save(rows,candidate,true),/版本/);
  assert.equal(revised.versions[2].except,'例外');
  assert.equal(revised.versions[0].except,'');
  revised.paused=true;
  assert.equal(core.propose(data,review(4)),null);
  assert.deepEqual(core.citations(data,[],'1'),[]);
});

test('manual adoption, result provenance and one-turn references retain only public fields',()=>{
  const data=core.empty(),rows=data.rows;
  const src=core.result({id:7,version:2,note:'比较 motif 富集时核对峰宽',command:'秘密命令',path:'/hidden/results'},6);
  assert.doesNotMatch(JSON.stringify(src),/秘密命令|hidden/);
  core.save(rows,core.draft(src),true);
  const item=core.save(rows,core.draft(review(1)),true);
  const refs=core.citations(data,[],'1');
  assert.equal(refs.length,2);
  assert.doesNotMatch(JSON.stringify(refs),/私有研究依据|versions|grants|src/);
  assert.equal(core.matches(refs,'作用于地钱的遗传背景')[0].key,item.key);
  assert.equal(core.matches(refs,'motif 和峰宽')[0].title,src.quote);
  assert.deepEqual(core.matches(refs,'无关提问'),[]);
  assert.throws(()=>core.save(rows,core.draft(),true),/填写/);
  const manual=core.save(rows,{...core.draft(),title:'手动',reminder:'组会绘图要附脚本',when:'组会'},false);
  assert.equal(manual.group,0);
  assert.equal(core.save(rows,manual,true).versions.length,1);
  assert.throws(()=>core.save(rows,rows[0],true),/没有变化/);
});

test('a newer result can suggest a revision only in continuous mode',()=>{
  const make=n=>core.result({id:n,note:'样本阶段 '+n,version:n},1);
  const data=core.empty();
  const original=core.save(data.rows,core.draft(make(1)),true);
  assert.equal(core.propose(data,make(2)).target,undefined);
  data.mode=2;
  const update=core.propose(data,make(3));
  assert.equal(update.target,original.key);
  assert.equal(update.baseVersion,1);
  data.scope[2]=false;
  assert.equal(core.propose(data,make(4)),null);
});
