'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const source = name => readFileSync(join(__dirname,'../mosslab',name),'utf8');
const flush = () => new Promise(resolve=>setImmediate(resolve));

// Use the actual elements named in the shipped markup. The frame, PTY and
// desktop boundary are fakes. Both the host and the child bootstrap are real.
function setup(){
  const markup=source('mossterm.html')+source('settings.html')+source('index.html');
  const nodes=new Map(), writes=[], transfers=[], received=[], calls=[];
  class Element {
    children=[]; attrs={}; dataset={}; value=''; title=''; hidden=false;
    flags=new Set();
    classList={contains:k=>this.flags.has(k),remove:k=>this.flags.delete(k),
      toggle:(k,on)=>on?this.flags.add(k):this.flags.delete(k)};
    append(...items){
      for(const item of items){
        this.children=this.children.filter(n=>n!==item);
        this.children.push(item);
      }
    }
    replaceChildren(){this.children=[]}
    get childElementCount(){return this.children.length}
    get ownerDocument(){return document}
    setAttribute(k,v){this.attrs[k]=v}
    querySelector(s){return s==='[value=local]'?new Element():null}
    showModal(){this.open=true}
    close(){this.open=false}
    reset(){this.value=''}
    remove(){this.removed=true}
    click(){this.onclick?.()}
    addEventListener(name,cb){this['on'+name]=cb}
  }
  function $(id){
    assert.ok(markup.includes('id="'+id+'"'),id);
    if(!nodes.has(id))nodes.set(id,Object.assign(new Element(),{id}));
    return nodes.get(id);
  }
  const textNode=(tag,textContent)=>Object.assign(new Element(),{textContent});
  const location={origin:'http://127.0.0.1:1234',pathname:'/'};
  const window={location,focus(){},confirm:()=>true,requestAnimationFrame:cb=>cb(),
    addEventListener(name,fn){this[name]=fn},ipc:{postMessage:json=>transfers.push(JSON.parse(json))}};
  const document=window.document={body:new Element(),defaultView:window,createElement:()=>new Element(),
    getElementById:$,querySelector:()=>null,addEventListener(k,cb){this[k]=cb},removeEventListener(){}};
  $('appSettings').hidden=true;
  window.mossSettings={close(){$('appSettings').hidden=true},openSettings(section,owner){
    if(section==='general'){assert.equal(owner,document);calls.push('general');return}
    assert.equal(section,'workspace');
    assert.equal(owner,document);
    $('pref-workspace').hidden=false;
    $('appSettings').hidden=false;
  }};
  const first={id:-1,host:'lab',root:'/data/Marchantia'};
  const second={id:-2,host:'node',root:'/other/results'};
  const projectTerminal=window.projectTerminal={status:()=>first,layout(){},focusTerminal(){calls.push('focus')}};
  const ctx={window,document,location,$,textNode,projectTerminal,setTimeout,clearTimeout,mossKeys:{label:()=> 'Ctrl+Shift+J'}};
  for(const [,id,tool] of markup.matchAll(/<button [^>]*id="(mt\w+)"[^>]*data-tool="(\w+)"/g)){
    $(id).dataset.tool=tool;$(id).title=tool;$('mtRail').append($(id));
  }
  for(const page of ['spaces','rail','add']){
    const b=new Element();b.dataset.page=page;$('mtPages').append(b);
  }
  const command=async(action,p,fields)=>{
    if(action==='display'){writes.push(fields.layout);return fields.layout}
    if(action==='list')return {targets:[first,second],local_supported:true};
    assert.equal(action,'connect');assert.equal(fields.host,'node');
    return {target:second,page:{entries:[]}};
  };
  const frame=$('mtWorkspace');
  const create=runInNewContext(source('term-workspace.js')+'\ncreateTermWorkspace',ctx);
  const api=window.mossTerm=create({frame,command,display:Promise.resolve({}),child:null,key:'test'});
  api.mounted=true;
  api.mount(first,false);
  async function add(){
    $('mtAdd').click();await flush();
    $('mtOptionsList').children[0].click();await flush();
    const view=frame.children.at(-1);
    assert.equal(view.src,'/mossterm-space.html');
    const child=view.contentWindow={location:{...location,pathname:view.src},focus(){},
      document,requestAnimationFrame:cb=>cb(),mossTerm:{mounted:true,applyDisplay(layout){this.prefs=layout}},
      projectTerminal:{layout(){},focusTerminal(){},connected:()=>true,leave(){calls.push('leave')}},
      remoteFiles:{canLeave:()=>true,busy:()=>false,hasDraft:()=>false,closePreview(){},
        cancelTransfer(){},transfer:(ticket,data)=>received.push([ticket,data])}};
    assert.equal(api.takeSpace({location:child.location}),null);
    runInNewContext(source('term-child.js'),{parent:window,window:child,location:child.location});
    assert.equal(child.mossTerminalKey,'test');
    assert.equal(api.takeSpace(child),null);
    child.mossSpace.ready();await flush();
    return {view,child};
  }
  return {$,frame,window,document,api,first,add,writes,calls,transfers,received};
}

test('status ignores stale paths and immersive mode preserves TUI Escape',()=>{
  const {api,window,document,first,$,frame}=setup();
  const report=detail=>window['mosslab:terminal-status']({detail});
  report({...first,cwd:'/data/Marchantia/qc',name:'Shell 2',ready:true});
  report({...first,host:'elsewhere',cwd:'/wrong'});
  assert.equal($('mtPath').textContent,'/data/Marchantia/qc');
  assert.equal($('mtSessionName').textContent,'Shell 2');
  api.toggleZen();
  assert.ok(frame.flags.has('mt-zen'));
  document.keydown({key:'Escape',target:{closest:()=>true},preventDefault:()=>assert.fail()});
  assert.equal($('mtZenExit').hidden,false);
  $('mtZenExit').click();
  assert.equal($('mtZenExit').hidden,true);
  assert.equal($('termFocus').attrs['aria-pressed'],'false');
  api.unmount();
  assert.equal($('termFocus').attrs['aria-label'],'专注模式');
});

test('sorting and hiding controls never replace a running view and a canceled exit keeps it alive',async()=>{
  const {api,add,$,calls,writes,frame}=setup();
  const {child,view}=await add();
  assert.ok($('mtStage').hidden && !view.hidden && api.otherWork());
  child.mossSpace.order('tools','search','files');
  child.mossSpace.order('order',-2,-1);
  await flush();
  assert.equal($('mtRail').children[0].dataset.tool,'search');
  assert.equal($('mtTabs').children[0].textContent,'results');
  assert.deepEqual([...writes.at(-1).order],[-2,-1]);
  $('mtTabs').children[1].click();
  assert.ok(!$('mtStage').hidden && view.hidden);
  api.applyDisplay({rail:false,top:false,hiddenSpaces:[-2]});
  assert.equal(child.mossTerm.prefs.rail,false);
  assert.equal($('mtTabs').children.length,1);
  assert.ok(frame.flags.has('mt-top-off') && $('mtRail').hidden);
  $('mtPreferences').click();
  assert.equal(calls.at(-1),'general');
  api.openOptions();
  assert.equal($('appSettings').hidden,false);
  assert.equal($('mtOptions').open,undefined);
  $('mtReset').click();
  assert.equal($('mtTabs').children.length,2);
  child.remoteFiles.canLeave=()=>false;
  assert.equal(api.canLeave(),false);
  assert.ok(!view.hidden && !view.removed && !calls.includes('leave'));
  child.remoteFiles.canLeave=()=>true;
  assert.ok(api.canLeave());
  api.unmount();
  assert.ok(view.removed && !$('mtStage').hidden && calls.includes('leave'));
});

test('native transfer results return to the originating workspace after switching tabs',async()=>{
  const {api,add,$,transfers,received}=setup();
  const {child}=await add(), ticket='a'.repeat(32);
  child.mossSpace.transfer('save-remote',ticket);
  child.mossSpace.transfer('unknown',ticket);
  child.mossSpace.transfer('cancel-remote','b'.repeat(32));
  assert.deepEqual(transfers,[{action:'save-remote',ticket}]);
  $('mtTabs').children[0].click();
  api.forwardTransfer('b'.repeat(32),{done:true});
  api.forwardTransfer(ticket,{done:true});
  api.forwardTransfer(ticket,{done:true});
  assert.deepEqual(received,[[ticket,{done:true}]]);
  api.unmount();
});

test('saved rail order ignores removed launchers and keeps live controls',()=>{
  const {api,$}=setup();
  assert.deepEqual($('mtRail').children.map(t=>t.dataset.tool),['files','search','sessions','settings']);
  api.applyDisplay({tools:['spaces','codex','sessions','appearance','files'],hiddenTools:['codex','appearance']});
  const tools=$('mtRail').children.map(t=>t.dataset.tool);
  assert.deepEqual(tools,['sessions','files','search','settings']);
  assert.equal($('mtSessions').hidden,false);
  api.unmount();
});
