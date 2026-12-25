'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const pc=require('../mosslab/personal-core.js');
const {eligible,extract,grounded,key,compose}=require('../mosslab/project-suggestions.js');
const turn=(question,personal=0)=>({question,id:27,personal,reply:'我决定这不是一个候选。'});

test('researcher statements preserve scope, uncertainty and negation',()=>{
  const entries=extract(turn('我有14个测序文库。先不要联合 RNA 分析。下一步比较样本。我推测存在性别差异。是否可以验证？'));
  assert.deepEqual(entries.map(x=>x.kind),['datasets','decision','plan','hypothesis']);
  assert.equal(entries[1].text,'先不要联合 RNA 分析');
  assert.ok(entries.every(x=>x.turn===27));
  assert.deepEqual(extract(turn('我计划申请 EMBO 和 MSCA 博士后基金。')),[]);
  assert.deepEqual(extract(turn('请帮我解释主要差异。')),[]);
  assert.equal(key('研究 DNA。'),key('研究 dna'));
});
test('skip personal turns, credentials and explicit opt-outs in both stores',()=>{
  assert.ok(!eligible(turn('我决定保留全部样本。',1)));
  for(const suffix of ['请勿记录','请不要自动保存','请别把这件事写入记忆','do not remember this','password=private','sk-samplekey']){
    const text='我决定保留全部样本。'+suffix;
    assert.ok(!eligible(turn(text)));
    assert.deepEqual(pc.extract(text,'测试'),[]);
  }
});
test('model suggestions require a verified quote, matching turn and supported kind',()=>{
  const t=turn('这批样本只分析早期，暂缓后续的分析。');
  const good={id:t.id,kind:'decision',text:'限定早期样本',quote:'这批样本只分析早期'};
  const items=[good,{...good,quote:'完全杜撰的引文'},{...good,id:129},{...good,kind:'conclusion'},null];
  const out=grounded([t],{items},'local');
  assert.equal(out.length,1);
  assert.equal(out[0].quote,good.quote);
  assert.deepEqual(grounded([{...t,personal:1}],{items},'local'),[]);
});
test('preview and save use the same target, never silently replace an existing field',()=>{
  assert.equal(compose('plan','append','原始数据','新增工作'),'原始数据\n\n新增工作');
  assert.equal(compose('plan','replace','原始数据','改后的计划'),'改后的计划');
  const first=compose('observation','append','','测试');
  assert.equal(compose('observation','append',first,'复核'),'## 研究观察\n\n测试\n\n复核');
  assert.equal(compose('hypothesis','append','','待验证'),'## 待验证假设\n\n待验证');
});
