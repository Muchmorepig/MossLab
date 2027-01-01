'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const model=require('../mosslab/agenda-model.js');

const old='两项测量的变化趋势应保持一致。',now='上周的记录显示两项变化趋势相反。';
const hypothesis={id:'hypothesis:42:v3',kind:'hypothesis',title:'预测',text:old};
const result={id:'result:7:v2',kind:'result',title:'private-path',text:now+'\nprivate-path',
  group:'private-fingerprint',ref:{note:now,script:'private-script',parameters:'private-parameters'}};
const experience={id:'experience:2:v1',kind:'experience',title:'个人偏好',text:'我上次特别关注的是第二项测量。'};
const sources=[result,hypothesis,experience];
const idea={kind:'review',title:'变化趋势还一致吗？',summary:'观察方向相反',prior:'预期方向一致',
  judgment:'现有观察挑战预测，但可比性未知',alternative:'两次测量的条件可能不同',challenge:'相同条件下方向保持一致',
  next:'有同条件记录时复评',plan:'复查测量条件',reason:'已有相反的观察记录',value:4,evidence:5,interest:1,
  citations:[{id:'S1',quote:old},{id:'S2',quote:now}]};
const opts={model:'local-model',automatic:true};
function proxy(t,reply,models=['local-model','vendor:cloud','remote:32b-cloud']){
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const body=JSON.parse(options.body);
    calls.push({url,body});
    assert.equal(body.provider,'ollama');
    assert.equal(body.base_url,'http://127.0.0.1:11434');
    assert.equal(options.redirect,'error');
    return {ok:true,json:async()=>url.endsWith('/models')?{models}:{reply}};
  });
  return calls;
}

test('the frozen preview limits and interleaves authorized sources, with no raw result paths or identifiers',()=>{
  const many=Array.from({length:30},(_,i)=>({...result,id:'result:'+i}));
  const p=model.prepare([...many,hypothesis,hypothesis,{id:'a',kind:'chat',text:'private-chat'},
    {id:'b',kind:'note',text:'a'.repeat(699)+'🌱private-tail'},experience]);
  assert.equal(p.count,16);
  assert.ok(p.messages.every(m=>p.preview.includes(m.content)));
  assert.doesNotMatch(JSON.stringify(p),/private|hypothesis:42|result:7/);
  const data=JSON.parse(p.messages[1].content).sources;
  assert.equal(data[0].text,old);
  assert.equal(data[1].text,now);
  assert.equal(data[2].text,'a'.repeat(699));
  assert.equal(data[1].group,data[4].group);
  assert.throws(()=>{p.messages[0].content='edited'},TypeError);
  assert.throws(()=>p.messages.pop(),TypeError);
  assert.equal(model.prepare([{...result,ref:{path:'private'}}]).count,0);
});

test('a scheduled run only lists local models and posts the exact preview without saving chat',async t=>{
  const calls=proxy(t,JSON.stringify({ideas:[{...idea,status:'approved',command:'run',sourceIds:['fake']},
    {...idea,title:'改写标题',citations:idea.citations.slice().reverse()}]}));
  const packet=model.prepare(sources),rows=await model.run(packet,{...opts,base_url:'https://other.example',api_key:'secret'});
  assert.deepEqual(calls.map(c=>c.url),['/api/chat/models','/api/chat/complete']);
  assert.deepEqual(calls[1].body,{provider:'ollama',base_url:'http://127.0.0.1:11434',model:opts.model,
    messages:packet.messages,stream:false,agenda_json:true});
  assert.equal(rows.length,1);
  assert.match(rows[0].key,/^model-review-/);
  assert.equal(rows[0].status,undefined);
  assert.equal(rows[0].command,undefined);
  assert.deepEqual(rows[0].sourceIds,[hypothesis.id,result.id]);
  assert.deepEqual(rows[0].citations,[{id:hypothesis.id,quote:old},{id:result.id,quote:now}]);
  assert.deepEqual([rows[0].value,rows[0].evidence,rows[0].interest],[4,2,1]);
});

test('cloud tags, uninstalled models, zero budget and aborts cannot post the prompt',async t=>{
  const calls=proxy(t,'');
  assert.deepEqual(await model.localModels(),['local-model']);
  for(const name of ['vendor:cloud','remote:32b-cloud','absent'])
    await assert.rejects(model.run(model.prepare(sources),{model:name}),/本机/);
  const controller=new AbortController();controller.abort();
  await assert.rejects(model.run(model.prepare(sources),{...opts,signal:controller.signal}),{name:'AbortError'});
  await assert.rejects(model.run(model.prepare(sources,{limit:0}),opts),/额度/);
  await assert.rejects(model.run({...model.prepare(sources)},opts),/资料/);
  assert.ok(calls.every(c=>c.url==='/api/chat/models'&&!c.body.messages));
});

test('discard the whole item on a single misattributed quote, invented source, weak critique or invalid score',async t=>{
  const bad=[
    {citations:[...idea.citations,{id:'S9',quote:now}]},
    {citations:[...idea.citations,{id:'S2',quote:old}]},
    {citations:[...idea.citations,{id:'S3',quote:experience.text}]},
    {citations:[...idea.citations,{id:'S2',quote:now.slice(0,5)}]},
    {citations:[idea.citations[0],idea.citations[0]]},
    {alternative:''},{challenge:idea.judgment},{interest:'2'},{value:6},{kind:'action'}
  ].map((item,i)=>({...idea,...item,title:String(i)}));
  proxy(t,JSON.stringify({ideas:[...bad,idea]}));
  const [row]=await model.run(model.prepare(sources,{limit:1}),opts);
  assert.equal(row.title,idea.title);
});

test('a single observation can suggest an independent question only in independent mode',async t=>{
  const proposal={...idea,kind:'explore',citations:[{id:'S1',quote:now}]};
  proxy(t,JSON.stringify({ideas:[proposal]}));
  await assert.rejects(model.run(model.prepare([result]),opts),/引文/);
  const [row]=await model.run(model.prepare([result],{mode:2}),opts);
  assert.equal(row.kind,'explore');
});

test('configured requests consume one preview, require an explicit manual choice and never retry elsewhere',async t=>{
  const config={model:'named',provider:'openai',base_url:'https://example.invalid/v1'};
  const packet=model.prepare(sources),params={project:2,config,consent:true},sent=[];
  globalThis.projectChat={agendaModel:project=>project===2?config:null,
    agendaComplete:async(...args)=>{sent.push(args);return {reply:'{"ideas":[]}'}}};
  t.after(()=>{delete globalThis.projectChat});
  const calls=proxy(t,'');
  assert.equal(model.configured(2),config);
  for(const extra of [{consent:false},{automatic:true},{model:'local-model'}])
    await assert.rejects(model.run(packet,{...params,...extra}),/手动确认/);
  assert.deepEqual(sent,[]);
  assert.deepEqual(await model.run(packet,params),[]);
  await assert.rejects(model.run(packet,params),/资料/);
  assert.deepEqual(sent,[[2,config,packet.messages,undefined]]);
  assert.deepEqual(calls,[]);
});

test('provider transcripts never appear in a malformed-response diagnostic',async t=>{
  proxy(t,'Invalid reply plus private project notes');
  await assert.rejects(model.run(model.prepare(sources),opts),err=>/JSON/.test(err.message)&&!err.message.includes('private'));
});

test('versioned source IDs determine the proposal, independently from model phrasing',async t=>{
  const replies=[idea,{...idea,title:'换一个标题',citations:idea.citations.slice().reverse()},idea];
  t.mock.method(globalThis,'fetch',async url=>({ok:true,json:async()=>url.endsWith('/models')?
    {models:[opts.model]}:{reply:JSON.stringify({ideas:[replies.shift()]})}}));
  const [first]=await model.run(model.prepare(sources),opts);
  const [repeat]=await model.run(model.prepare(sources),opts);
  const [changed]=await model.run(model.prepare([{...hypothesis,id:'hypothesis:42:v4'},result]),opts);
  assert.equal(first.topic,repeat.topic);
  assert.equal(first.key,repeat.key);
  assert.equal(changed.topic,repeat.topic);
  assert.notEqual(changed.key,repeat.key);
});

test('additional views of the same input and unverified identities cannot raise the evidence score',async t=>{
  proxy(t,JSON.stringify({ideas:[{...idea,citations:[...idea.citations,{id:'S3',quote:now}]}]}));
  for(const group of [result.group,'','second-input']){
    const [row]=await model.run(model.prepare([hypothesis,result,{...result,id:'other-result',group}]),opts);
    assert.equal(row.evidence,group==='second-input'?3:2);
  }
});
