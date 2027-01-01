'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const A=require('../mosslab/agenda-state.js');
const {analyze}=require('../mosslab/agenda-core.js');
const row=(id,text='day,A,B\n1,2,5\n2,9,8')=>({kind:'result',group:'rep1',created:'2026-01-0'+id,
  id:'r'+id,title:'Study '+id,text,ref:{id,version:1,note:text}});
const card=(key,extra={})=>({topic:'a',key,kind:'review',title:'Control',judgment:'Check',value:4,evidence:2,
  interest:1,sourceIds:['r1'],...extra});

test('a second rendering is traceable without a new judgment or a snooze reset',()=>{
  const d=A.defaults(),r1=row(1),r2=row(2);
  A.merge(d,analyze([r1]),[r1],1);
  const item=d.items[0];
  item.pause={newMaterial:true};item.unread=false;
  const original=structuredClone(item.versions[0]);
  assert.deepEqual(A.merge(d,analyze([r1,r2]),[r1,r2],2),[]);
  assert.deepEqual(item.versions,[original]);
  assert.equal(item.aliases[0].id,r2.id);
  assert.equal(d.sources.length,2);
  assert.equal(item.unread,false);
  assert.ok(item.pause.newMaterial);
});

test('a new source reopens only a material-dependent pause and does not edit decisions',()=>{
  const d=A.defaults(),rows=[row(1),row(2),row(3)];
  A.merge(d,[card('a')],rows,1);
  const item=d.items[0];
  item.pause={newMaterial:true};
  item.opinions.push({version:1,stance:'保留异议'});
  d.plans.push({src:item.id,version:1,goal:'保持原计划'});
  A.merge(d,[card('b',{sourceIds:['r2']})],rows,3);
  assert.equal(item.pause,null);
  assert.equal(item.versions.length,2);
  assert.equal(A.replay(d)[0].v.key,'a');
  assert.equal(item.opinions[0].version,1);
  assert.equal(d.plans[0].version,1);
  item.pause={until:100};
  A.merge(d,[card('c',{sourceIds:['r3']})],rows,4);
  assert.equal(A.visible(d).length,0);
  assert.equal(A.wake(d,99),0);
  assert.equal(A.wake(d,100),1);
  assert.equal(A.visible(d).length,1);
  item.hidden=true;
  assert.equal(A.visible(d).length,0);
});

test('ranking preserves speculative value separately from researcher interest',()=>{
  const d=A.defaults();
  A.merge(d,[card('a'),card('b',{topic:'b',interest:5,value:3,evidence:5})],[row(1)],1);
  assert.equal(A.visible(d)[0].topic,'a');
  assert.deepEqual(A.visible(d,'tentative').map(it=>it.topic),['a']);
  d.items[1].star=true;
  assert.equal(A.visible(d,'star')[0].topic,'b');
  assert.equal(A.merge(d,[card('no-source',{sourceIds:['unknown']})],[row(1)],2).length,0);
});

test('the project scope governs manual inputs and watched papers too',()=>{
  const d=A.defaults();d.observations.push(row(2));d.query='title';d.papers.push({kind:'paper',id:'p'});
  const rows=[row(1),{kind:'note'},{kind:'review'}];
  assert.deepEqual(A.projectSources(d,rows).map(r=>r.kind),['result','note','review','result']);
  d.scope={papers:true,results:false,notes:false,hypotheses:false};
  assert.deepEqual(A.projectSources(d,rows),d.papers);
  d.query='';
  assert.deepEqual(A.projectSources(d,rows),[]);
});

test('scheduled checks are opt in and calls expire on a rolling 24 hour boundary',()=>{
  const d=A.defaults();
  assert.equal(A.due(d,10),false);
  d.interval=7;d.next=10;
  assert.equal(A.due(d,9),false);
  assert.equal(A.due(d,10),true);
  d.mode=0;
  assert.equal(A.due(d,1000),false);
  d.spent=[5];
  assert.equal(A.budgetLeft(d,A.day+4),0);
  assert.equal(A.budgetLeft(d,A.day+5),1);
});
