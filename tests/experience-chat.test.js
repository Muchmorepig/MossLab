'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {runInNewContext}=require('node:vm');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const ProjectSuggestions=require('../mosslab/project-suggestions.js');
const source=readFileSync(join(__dirname,'../mosslab/chat.js'),'utf8');

// Exercise the real send path, recording the outgoing messages and local
// history separately. No model connection, filesystem or API server is used.
async function fixture(){
  const entries=new Map(), listeners={}, calls=[], saved=[];
  const row={key:'record',owner:'4',version:1,title:'样本分组',citation:'仅供参考 · 按发育阶段配对'};
  const config={provider:'ollama',model:'test',base_url:'http://127.0.0.1:11434'};
  const element=(tag,textContent='')=>({
    tag,textContent,value:'',parentElement:{},children:[],
    setAttribute(){},focus(){},remove(){},replaceWith(){},closest(){return true},
    addEventListener(name,callback){listeners[name]=callback},
    append(...items){this.children.push(...items)},
    replaceChildren(...items){this.children=items},
    showModal(){this.open=true},close(){this.open=false;this.onclose?.()},
    querySelectorAll(selector){
      if(selector==='button'&&tag==='fragment')return [element('copy'),element('remember')];
      if(selector==='input')return this.children.map(label=>label.children[0]);
      return [];
    },
    querySelector(selector){
      if(selector==='input:checked')return this.querySelectorAll('input').find(box=>box.checked);
      return element(selector);
    },
  });
  const $=id=>{
    if(!entries.has(id))entries.set(id,element(id));
    return entries.get(id);
  };
  $('chatReplyActions').content={cloneNode:()=>element('fragment')};
  const experience={matches:()=>[row],canMarkChat:()=>true,confirmCitation:async()=>row.citation};
  const mossSettings={load:()=>config,complete:async(c,messages)=>{calls.push(messages);return {reply:'回显私有内容'}}};
  const chat=runInNewContext(source+'\nprojectChat',{
    $,URL,AbortController,textNode:element,stat:(id,m='')=>{$(id).textContent=m},tab:'chat',
    document:{...element('document'),createElement:element},window:{experience,mossSettings},
    CSS:{supports:()=>true},matchMedia:()=>$('media'),ResizeObserver:class {observe(){}},
    createChatView:()=>({reset(){},render(){},change(el,fn){fn()},live:()=>({finish(){},stop(){}})}),
    brief:{},documents:[],projectMemory:'',personalChat:{clear(){},populate(){},selection:()=>null},
    projectHome:{learn:()=>[]},PersonalContext:{learn(){}},ProjectSuggestions,btn:element,
    api(action,data){
      if(action==='chat-history')return {conversation:7,turns:[],conversations:[]};
      assert.equal(action,'chat-turn');
      saved.push({...data});return {id:saved.length,conversations:[]};
    }
  });
  await chat.open(4,7);
  const ask=text=>{$('chatInput').value=text;$('chatInput').oninput()};
  const send=()=>$('chatForm').onsubmit({preventDefault(){}});
  async function select(){
    await $('chatContext').onclick();
    const box=$('experienceChoices').querySelectorAll('input')[0];
    assert.equal(box.checked,false);
    box.checked=true;
    await $('contextDialog').onchange({target:box});
    assert.ok($('contextPreview').textContent.includes(row.citation));
    $('applyChatContext').onclick();
    assert.match($('chatIncluded').textContent,/研究经验/);
  }
  return {$,row,calls,saved,experience,ask,send,select,changed:()=>listeners.experiencechange()};
}

test('suggestions stay local, an approved citation lasts one turn and does not rewrite or replay the question',async()=>{
  const {ask,select,send,calls,saved,row,$}=await fixture();
  ask('样本一');assert.equal($('chatExperienceHint').hidden,false);
  await send();
  assert.equal(calls[0].at(-1).content,'样本一');
  ask('样本二');await select();await send();
  assert.ok(calls[1].at(-1).content.includes(row.citation));
  assert.equal(saved[1].question,'样本二');
  assert.equal(saved[1].personal,1);
  assert.ok(!JSON.stringify(saved[1]).includes(row.citation));
  ask('样本三');await send();
  assert.equal(calls[2].length,2);
  assert.equal(calls[2].at(-1).content,'样本三');
});

test('a different citation or revoked grant aborts sending and expires consent even when the draft is restored',async()=>{
  const {ask,select,send,calls,saved,row,$,experience,changed}=await fixture();
  ask('保留草稿');await select();
  row.citation='不能静默覆盖已预览的版本';
  await send();
  assert.equal(calls.length,0);assert.equal(saved.length,0);
  assert.equal($('chatInput').value,'保留草稿');
  await select();
  experience.confirmCitation=async()=>{throw Error('授权已撤回')};
  await send();
  assert.equal(calls.length,0);assert.match($('chatStatus').textContent,/撤回/);
  assert.equal($('chatInput').value,'保留草稿');
  await select();changed();
  assert.doesNotMatch($('chatIncluded').textContent,/研究经验/);
  await send();
  assert.equal(calls[0].at(-1).content,'保留草稿');
});
