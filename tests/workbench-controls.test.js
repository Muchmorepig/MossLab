'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');

const script=readFileSync(join(__dirname,'../mosslab/workbench-controls.js'),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(){
  const events={},writes=[],style=new Map(),dataset={theme:'light',mossScene:'forest'};
  style.setProperty=style.set;
  style.removeProperty=style.delete;
  const document={documentElement:{dataset,style},
    addEventListener(name,fn){events[name]=fn},dispatchEvent(){}};
  const mossTerm={
    display:Promise.resolve({readerSize:19,terminalSize:'large'}),
    resetTreeWidth:()=>false,
    async command(action,p,{layout}={}){
      if(!layout)return {workRatio:p.id===2?70:50,outlineWidth:232};
      writes.push([action,p?.root,JSON.parse(JSON.stringify(layout))]);
    }
  };
  const window={mossTerm};
  runInNewContext(script,{window,document,$:()=>({}),CustomEvent:class {},
    MutationObserver:class {observe(){}},console});
  events.DOMContentLoaded();
  return {ui:window.MossWorkbench,events,writes,style,dataset,mossTerm};
}

test('device display and bound geometry go to separate partial updates',async()=>{
  const {ui,style,dataset,writes,events}=fixture();
  await settle();
  assert.equal(dataset.mossTerminalTone,'pine');
  assert.equal(style.get('--moss-reader-size'),'19px');
  assert.equal(ui.get().size,'large');
  await ui.update({ratio:25});
  assert.equal(writes.length,0);
  ui.bind({id:2,host:'lab',root:'/project'});
  await settle();
  assert.equal(ui.get().ratio,70);
  assert.equal(style.get('--moss-outline-width'),'232px');
  await ui.update({tone:'light',readerSize:17,ratio:60});
  events['moss-split-change']({detail:{ratio:51}});
  await ui.resetWidths();
  assert.equal(style.has('--moss-outline-width'),false);
  assert.deepEqual(writes,[
    ['display',undefined,{readerSize:17,terminalTone:'light'}],
    ['tree-layout','/project',{workRatio:60}],
    ['tree-layout','/project',{workRatio:51}],
    ['tree-layout','/project',{width:null,outlineWidth:null}]
  ]);
  ui.unbind();
  assert.equal(ui.get().bound,false);
  assert.equal(ui.get().ratio,60);
  assert.equal(ui.get().tone,'light');
});

test('stale directory reads never undo a resize or overwrite another project',async()=>{
  const {ui,mossTerm,dataset}=fixture();
  const replies=[];
  mossTerm.command=(action,p,fields)=>fields?Promise.resolve():new Promise(resolve=>replies.push(resolve));
  ui.bind({id:3,host:'lab',root:'/one'});
  ui.bind({id:3,host:'lab',root:'/two'});
  await settle();
  replies[0]({workRatio:25});
  await settle();
  assert.equal(ui.get().ratio,60);
  await ui.update({ratio:70});
  replies[1]({workRatio:50});
  await settle();
  assert.equal(ui.get().ratio,70);
  dataset.theme='night-flat';
  assert.equal(ui.get().tone,'theme');
  dataset.theme='one-dark-pro';
  assert.equal(ui.get().tone,'theme');
});
