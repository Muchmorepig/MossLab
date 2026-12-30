'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {runInNewContext} = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const personal = require('../mosslab/personal-core.js');
const source = readFileSync(join(__dirname,'../mosslab/chat.js'),'utf8');

// Run the chat controller with empty local histories and no external service.
// The input must only append, regardless of the pre-existing cursor selection.
function fixture(){
  const elements = new Map(), panels = [];
  const $ = id => {
    if(!elements.has(id))elements.set(id,{
      value:'',parentElement:{},children:[],setAttribute(){},addEventListener(){},
      querySelectorAll(){return []},replaceChildren(){},append(){},
    });
    return elements.get(id);
  };
  const input = $('chatInput');
  input.maxLength = 12000;
  input.focus = () => {input.focused=true};
  input.setRangeText = (text,start,end,cursor) => {
    assert.equal(start,input.value.length);
    assert.equal(start,end);
    assert.equal(cursor,'end');
    input.value+=text;
  };
  const calls = [];
  const chat = runInNewContext(source+'\nprojectChat',{
    $,window:{},document:$('document'),CSS:{supports:()=>true},
    createChatView:()=>({reset(){}}),matchMedia:()=>$('media'),ResizeObserver:class {observe(){}},
    choosePanel:name=>panels.push(name),personalChat:{clear(){}},stat:(id,message='')=>{$(id).textContent=message},
    api(action,{conversation},project){
      calls.push([action,project]);
      return {conversation,turns:[],conversations:[]};
    }
  });
  return {chat,input,panels,calls};
}

test('only the current local draft receives fenced, non-learnable output',async()=>{
  const {chat,input,panels,calls}=fixture();
  await chat.open(4,7);
  input.value='解读以下输出';
  const output='我希望以后使用示例\r\n```txt\r\n<em>literal</em>\r\n```';
  assert.equal(chat.appendExcerpt(4,'Codex 2',output),undefined);
  const draft='解读以下输出\n\n终端摘录 · Codex 2\n````text\n'+output.replaceAll('\r','')+'\n````\n';
  assert.equal(input.value,draft);
  assert.ok(input.focused);
  assert.equal(personal.canLearn(draft),false);
  assert.deepEqual(panels,['chat']);
  assert.deepEqual(calls,[['chat-history',4]]);
  chat.leave();
  for(const [project,thread,expected] of [[4,8,''],[5,7,''],[4,7,draft]]){
    await chat.open(project,thread);
    assert.equal(input.value,expected);
    chat.leave();
  }
});

test('empty, oversized, stale and loading selections never replace a draft or navigate',async()=>{
  const {chat,input,panels}=fixture();
  const load=chat.open(4,7);
  assert.match(chat.appendExcerpt(4,'Codex','text'),/未就绪/);
  await load;
  input.value='x'.repeat(11998);
  assert.match(chat.appendExcerpt(4,'Shell 1','  '),/选中/);
  assert.match(chat.appendExcerpt(5,'Shell 1','a'),/未就绪/);
  assert.match(chat.appendExcerpt(4,'Shell 1','a'),/12,000/);
  assert.match(chat.appendExcerpt(4,'Shell 1','a'.repeat(13000)),/12,000/);
  assert.equal(input.value,'x'.repeat(11998));
  assert.deepEqual(panels,[]);
});
