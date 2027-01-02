'use strict';

// Exercise the production controllers without opening an SSH connection.
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const createMossLayout=require('../mosslab/term-layout.js');
const asset=name=>readFileSync(join(__dirname,'../mosslab',name+'.js'),'utf8');

function harness(options={}){
  const elements=new Map(), sockets=[], terms=[], notices=[];
  const project={id:-8,host:'lab',root:'/work',terminal_auto_collapse:true};
  const window={mossTerminalKey:'test',mossTerm:{mounted:true,foreground:true},
    mossKeys:{aria:id=>id,label:id=>id,usable:()=>true,action:e=>e.action},addEventListener(){},
    dispatchEvent(e){if(e.type==='mosslab:terminal-status')notices.push(e.detail)},
    confirm:options.confirm||(()=>false),figureLinks:{register(){}}};
  class El {
    dataset={}; style={setProperty(){}}; children=[]; attrs={}; parts={};
    clientWidth=1100; clientHeight=570;
    classList={toggle(){},add(){},remove(){},contains(){return false}};
    get ownerDocument(){return document}
    getBoundingClientRect(){return {left:0,top:0,width:this.clientWidth,height:this.clientHeight}}
    setAttribute(k,v){this.attrs[k]=v}
    removeAttribute(k){delete this.attrs[k]}
    getAttribute(k){return this.attrs[k]??null}
    addEventListener(k,fn){this['on'+k]=fn}
    matches(){return false}
    contains(el){return this===el || this.children.includes(el)}
    querySelector(k){return this.parts[k]??=new El()}
    querySelectorAll(k){return this.children.filter(el=>'.'+el.className===k)}
    focus(){document.activeElement=this}
    append(...nodes){for(const n of nodes){n.parentElement=this;this.children.push(n)}}
    prepend(n){this.append(n)}
    replaceChildren(...nodes){this.children=[];this.append(...nodes)}
    insertBefore(node,ref){
      this.children.splice(this.children.indexOf(node),1);
      this.children.splice(ref?this.children.indexOf(ref):this.children.length,0,node);
    }
    remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(n=>n!==this)}
    before(){} after(){} scrollIntoView(){}
  }
  const $=id=>{if(!elements.has(id))elements.set(id,new El());return elements.get(id)};
  const document=Object.assign(new El(),{
    createElement:()=>new El(),head:{append(el){el.onload()}},
    currentScript:{dataset:{terminalLimit:String(options.limit||5)}},defaultView:window,
    querySelector:k=>k==='dialog:modal'?null:$(k)
  });
  $('termTabControls').content={cloneNode:()=>new El()};
  $('termScreen').parentElement=new El();
  $('termAction').parentElement=new El();
  class Terminal {
    options={}; cols=80; rows=24; buffer={active:{baseY:0,viewportY:0}};
    parser={registerOscHandler:(n,f)=>{this[n]=f}};
    constructor(){terms.push(this)}
    open(surface){this.surface=surface}
    hasSelection(){return false}
    onRender(){return {dispose(){}}}
    loadAddon(addon){this.fit=addon}
    resize(cols,rows){this.cols=cols;this.rows=rows}
    onTitleChange(){} onBell(){} onKey(){} onData(){} onBinary(){} onScroll(){}
    onWriteParsed(){} attachCustomKeyEventHandler(){} refresh(){} dispose(){}
    focus(){this.surface.focus()}
  }
  class WebSocket {
    static OPEN=1;
    readyState=1; sent=[];
    constructor(){sockets.push(this)}
    send(data){this.sent.push(JSON.parse(data))}
    close(){this.readyState=3}
    reply(data){this.onmessage({data:JSON.stringify(data)})}
    connect(){this.onopen();this.reply({ready:true})}
  }
  class Observer {
    constructor(fn){this.fn=fn}
    observe(el){el.observed=this.fn}
    unobserve(el){delete el.observed}
  }
  const ctx={$,document,window,workspace:{},currentProject:()=>project,
    location:{hash:'',host:'localhost'},btn:(text,fn)=>Object.assign(new El(),{onclick:fn}),
    TextEncoder,AbortController,URL,URLSearchParams,queueMicrotask,clearTimeout,createMossLayout,
    setTimeout:(fn,ms)=>ms<500?setTimeout(fn,0):setTimeout(fn,ms).unref(),
    Event:class {constructor(type,opts){this.type=type;Object.assign(this,opts)}},
    fetch:options.fetch|| (async()=>({ok:false})),getComputedStyle:()=>({getPropertyValue:()=>''}),
    requestAnimationFrame:()=>0,ResizeObserver:Observer,IntersectionObserver:Observer,
    Terminal,WebSocket,FitAddon:{FitAddon:class {proposeDimensions(){return this.dims??null}}}};
  ctx.CustomEvent=ctx.Event;
  runInNewContext(asset('terminal-panes'),ctx);
  runInNewContext(asset('terminal-appearance'),ctx);
  window.MossWorkbench={get:()=>window.MossTerminalAppearance.read({})};
  runInNewContext(asset('terminal'),ctx);
  const open=async()=>{await $('termNewShell').onclick();sockets.at(-1).connect()};
  return {$,project,open,api:window.projectTerminal,sockets,terms,notices,window,document};
}

test('changing the order and splitting a hidden tab preserve slots, focus target and PTYs',async()=>{
  const {$,open,api,terms,sockets}=harness();
  await open();await open();
  const tabs=$('termShellTabs'),screen=$('termScreen');
  const [a,b]=tabs.children, left=a.children[0],right=b.children[0];
  const event={dataTransfer:{setData(){}},preventDefault(){},stopPropagation(){}};
  left.ondragstart(event);
  b.ondrop({...event,type:'drop',clientX:1050});
  assert.ok(tabs.children[0]===b&&tabs.children[1]===a);
  assert.equal(api.status().name,'Shell 2');
  left.onkeydown({...event,key:'ArrowLeft',altKey:true,shiftKey:true});
  assert.ok(tabs.children[0]===a&&tabs.children[1]===b);
  assert.equal(left.id,'termTabShell');
  assert.equal(right.getAttribute('aria-pressed'),'true');
  const [one,two]=terms.map(t=>t.surface);
  const edge={...event,target:two,clientX:15,clientY:180};
  screen.ondrop(edge); // A drag from outside this window is not a session.
  assert.equal(one.hidden,true);
  left.ondragstart(event);
  screen.ondragover({...edge,type:'dragover'});
  assert.equal(two.dataset.paneDrop,'left');
  screen.ondrop(edge);
  assert.equal(two.dataset.paneDrop,undefined);
  assert.ok(!one.hidden&&!two.hidden);
  assert.equal(one.style.left,'0px');
  assert.equal(api.status().name,'Shell 1');
  left.ondragstart(event);
  screen.ondrop({...edge,clientX:500,clientY:250});
  assert.equal(two.style.left,'0px');
  assert.equal(sockets.length,2);
  assert.deepEqual(sockets.map(ws=>ws.readyState),[1,1]);
});

test('only foreground OSC 7 reports affect status; disconnect and invalid paths reset it',async()=>{
  const {open,api,project,terms,sockets,notices,$}=harness();
  project.host='@local';project.local_shell=true;
  await open();await open();
  terms[0][7]('file:///work/one');
  terms[1][7]('file:///work/two%20words');
  assert.equal(notices.at(-1).cwd,'/work/two words');
  assert.equal(api.status().local,true);
  $('termShellTabs').children[0].children[0].onclick();
  assert.equal(notices.at(-1).cwd,'/work/one');
  for(const path of ['data:text/plain,foo','file:///work/%0Dtest','file:///work/%E2%80%AEevil']){
    terms[0][7](path);
    assert.equal(api.status().cwd,'/work');
    terms[0][7]('file:///work/one');
  }
  sockets[0].onclose();
  assert.equal(notices.at(-1).ended,true);
  assert.equal(notices.at(-1).cwd,'/work');
  assert.equal($('termRoot').textContent,'/work');
});

test('a background workspace keeps its PTY without taking shortcuts, focus or new runs',async()=>{
  const {open,api,project,sockets,terms,window,document}=harness();
  await open();
  window.mossTerm.foreground=false;
  document.activeElement=null;
  api.focusTerminal();
  api.terminalShortcut({action:'terminalShell'});
  await assert.rejects(api.runScript({project:project.id,host:project.host,root:project.root,
    parts:['cGxvdC5S'],revision:'rev1',fingerprint:'file1'}),/目录/);
  assert.equal(document.activeElement,null);
  assert.equal(sockets.length,1);
  assert.equal(api.connected(),true);
  window.mossTerm.foreground=true;
  api.focusTerminal();
  assert.ok(document.activeElement===terms[0].surface);
});

test('confirmed script runs in a new PTY; closing or reconnecting cannot replay it',async()=>{
  const {open,api,project,sockets,$}=harness();
  await open();
  const script={parts:['cGxvdC5S'],revision:'rev1',fingerprint:'file1'};
  const target={...script,project:project.id,host:project.host,root:project.root};
  await assert.rejects(api.runScript({...target,root:'/other'}),/目录/);
  await assert.rejects(api.runScript({...target,revision:''}),/保存/);
  const first=structuredClone(sockets[0].sent);
  await api.runScript(target);
  sockets[1].connect();
  assert.deepEqual(sockets[1].sent[0].script,script);
  assert.deepEqual(sockets[0].sent,first);
  sockets[1].reply({exit:0});
  assert.equal(api.status().ended,true);
  assert.equal($('termLive').hidden,false);
  const second=$('termShellTabs').children[1];
  second.querySelector('.tab-retry').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  sockets[2].connect();
  assert.equal(sockets[2].sent[0].mode,'shell');
  assert.ok(!('script' in sockets[2].sent[0]));
  await api.runScript(target);
  project.root='/other';
  sockets[3].onopen();
  assert.equal(sockets[3].readyState,3);
  assert.deepEqual(sockets[3].sent,[]);
});

function mixedHarness(options){
  const h=harness(options), changes=[], activeTabs=[];
  const {dock}=h.api;
  h.window.mtDock={
    enabled:true,
    hasFiles:()=>false,
    endSession:()=>true,
    workspaceTabs(ids,tree,focus){return focus?[focus]:[]},
    rekey(from,to){changes.push(['rekey',from,to])},
    select(id){changes.push(['select',id,dock.active()]);activeTabs.splice(0,1,id)},
    render(){for(const s of dock.list())s.surface.hidden=activeTabs.length>0&&!activeTabs.includes(s.id)},
    close(id){changes.push(['close',id,dock.list().map(s=>s.id).join()])},
    order(ids){changes.push(['order',ids.join()])},
    drag(id){changes.push(['drag',id])},
    dragEnd(){changes.push(['end'])},
    split(){changes.push(['split'])}
  };
  return {...h,dock,changes,activeTabs};
}

const remotePane=(lane,options={})=>({lane,instance:'2-4-'+(600+lane)+'-1000',
  workspace:true,shell:true,clients:0,attached:false,legacy:false,wechat:false,...options});
function persistentHarness(lanes,options={}){
  const calls=[];
  const h=(options.embedded?harness:mixedHarness)({limit:32,confirm:options.confirm,
    async fetch(url,{body}){
      if(url.endsWith('codex-status'))return {ok:true,json:()=>({available:true})};
      const req=JSON.parse(body);
      calls.push(req);
      const reply=await options.query?.(req)??{persistent:true,lanes,partial:false};
      return {ok:true,json:()=>reply};
    }});
  h.api.show('terminal');
  return {...h,dock:h.api.dock,calls};
}

test('restore only verified detached workspace panes, with exact identity and no launch commands',async()=>{
  const last=remotePane(31);
  const {dock,calls,sockets}=persistentHarness([remotePane(0,{legacy:true}),remotePane(1,{attached:true}),
    remotePane(2,{clients:1}),remotePane(3,{instance:null}),remotePane(4,{workspace:false}),last]);
  assert.deepEqual([...dock.restore(['s1','s32','s33','c32'],'s1')],['s1','s32']);
  await Promise.all([dock.restoreWorkspace(),dock.openShell(),dock.openShell()]);
  assert.equal(sockets.length,1);
  assert.deepEqual(calls.map(c=>c.action),['workspace']);
  assert.deepEqual([...dock.list()].map(s=>s.id),['s32']);
  sockets[0].onopen();
  assert.deepEqual(sockets[0].sent,[{project:-8,host:'lab',root:'/work',mode:'shell',
    cols:80,rows:24,shellFirst:true,intent:'attach',lane:31,instance:last.instance}]);
  sockets[0].reply({channel:last});
  await dock.launch('shell',{id:'s32',axis:'y'});
  sockets[1].onopen();
  assert.deepEqual(sockets[1].sent[0].split,{instance:last.instance,axis:'y'});
  assert.equal(sockets[1].sent[0].intent,'new');
  await dock.launch('shell');
  sockets[2].onopen();
  assert.ok(!('split' in sockets[2].sent[0]));
});

test('automatic restoration never takes WeChat from a detached primary or from another project',async()=>{
  const h=persistentHarness([remotePane(0,{wechat:true})]);
  await h.dock.restoreWorkspace();
  assert.equal(h.sockets.length,0);
  assert.ok(h.dock.list()[0].dormant);
  await h.dock.openShell();
  assert.equal(h.sockets.length,1);
  h.sockets[0].onopen();
  assert.equal(h.sockets[0].sent[0].intent,'attach');
  const stale=persistentHarness([remotePane(1)]);
  const opening=stale.dock.openShell();
  await Promise.resolve();
  stale.project.root='/unrelated';
  await opening;
  assert.equal(stale.sockets.length,0);
  const hidden=persistentHarness([remotePane(1)]);
  const scan=hidden.dock.restoreWorkspace();
  hidden.window.mossTerm.foreground=false;
  await scan;
  assert.equal(hidden.sockets.length,0);
});

test('reopening waits for release after disconnect; keep, force and protected terminals stay distinct',async()=>{
  const row=remotePane(7);
  let answer=false,released,closedFirst;
  const h=persistentHarness([row],{confirm:()=>answer,query:req=>{
    if(req.action==='release'){
      closedFirst=h.sockets.at(-1).readyState===3;
      return new Promise(resolve=>{released=resolve});
    }
  }});
  await h.dock.openShell();
  function attach(){
    const ws=h.sockets.at(-1);
    ws.onopen();
    assert.equal(ws.sent[0].instance,row.instance);
    ws.reply({channel:row});
  }
  attach();
  assert.equal(h.dock.close('s8'),true);
  assert.equal(closedFirst,true);
  const open=h.dock.openShell();
  await Promise.resolve();
  assert.deepEqual(h.calls.map(c=>c.action),['workspace','release']);
  assert.equal(h.calls.at(-1).force,false);
  released({released:false,reason:'protected'});
  await open;
  attach();
  assert.equal(h.dock.close('s8','end'),false);
  assert.equal(h.sockets.at(-1).readyState,1);
  assert.equal(h.dock.close('s8','keep'),true);
  assert.equal(h.calls.length,3);
  await h.dock.openShell();
  attach();
  answer=true;
  assert.equal(h.dock.close('s8','end'),true);
  assert.deepEqual(h.calls.at(-1),{project:-8,host:'lab',root:'/work',action:'release',
    lane:7,instance:row.instance,force:true});
  released({released:true});
});

test('MossLab restores split geometry from tmux and project leave only detaches',async()=>{
  const a=remotePane(0,{window:'@1',left:0,top:0,width:48,height:24});
  const b=remotePane(1,{window:'@1',left:49,top:0,width:31,height:24});
  const {api,sockets,calls,dock}=persistentHarness([a,b],{embedded:true});
  await dock.restoreWorkspace();
  assert.equal(sockets.length,2);
  for(const ws of sockets){
    ws.onopen();ws.reply({channel:[a,b][ws.sent[0].lane]});
  }
  assert.equal(dock.snapshot().tree.axis,'x');
  api.leave();
  assert.ok(sockets.every(ws=>ws.readyState===3));
  assert.deepEqual(calls.map(c=>c.action),['workspace']);
});

test('momentary detach overlap and interrupted SSH both retain the exact pane until actual exit',async()=>{
  const row=remotePane(6);
  let reads=0;
  const {dock,sockets}=persistentHarness([row],{query:()=>++reads===2?
    {persistent:true,lanes:[{...row,clients:1,attached:true}]}:null});
  async function reconnect(){
    await dock.openShell();
    const ws=sockets.at(-1);
    ws.onopen();
    assert.equal(ws.sent[0].intent,'attach');
    assert.equal(ws.sent[0].instance,row.instance);
    ws.reply({channel:row});
    return ws;
  }
  await reconnect();
  dock.close('s7','keep');
  const ws=await reconnect();
  assert.equal(reads,3);
  ws.onclose();
  await dock.openShell();
  sockets.at(-1).onopen();
  assert.equal(sockets.at(-1).sent[0].instance,row.instance);
  sockets.at(-1).reply({error:'SSH lost during attach'});
  const recovered=await reconnect();
  assert.equal(reads,3);
  recovered.reply({exit:0});
  await dock.openShell();
  sockets.at(-1).onopen();
  assert.equal(sockets.at(-1).sent[0].intent,'new');
  assert.ok(!('instance' in sockets.at(-1).sent[0]));
});

test('a partial inventory, open settings or active file cannot trigger a background launch',async()=>{
  const partial=persistentHarness([remotePane(0)],{query:()=>({persistent:true,partial:true,lanes:[remotePane(1)]})});
  await partial.dock.restoreWorkspace();
  assert.equal(partial.sockets.length,0);
  const hidden=persistentHarness([remotePane(0)]);
  const opening=hidden.dock.restoreWorkspace();
  hidden.window.mossSettings={visible:true};
  await opening;
  assert.equal(hidden.sockets.length,0);
  hidden.window.mossSettings.visible=false;
  hidden.window.mtDock.workspaceTabs=()=>[];
  await hidden.dock.restoreWorkspace();
  assert.ok(hidden.dock.list()[0].dormant);
  assert.equal(hidden.sockets.length,0);
});

test('a mismatched ready channel cannot take input, redirect retry or trigger pane release',async()=>{
  const row=remotePane(3);
  const {dock,calls,sockets}=persistentHarness([row]);
  await dock.openShell();
  sockets[0].onopen();
  sockets[0].reply({channel:remotePane(3,{instance:'7-8-9-10'})});
  assert.equal(sockets[0].readyState,3);
  assert.ok(dock.list()[0].ended && !dock.list()[0].ready);
  await dock.retry('s4');
  sockets[1].onopen();
  assert.equal(sockets[1].sent[0].instance,row.instance);
  dock.close('s4');
  assert.deepEqual(calls.map(req=>req.action),['workspace']);
});

test('direct Shell reuses pending and live slots and never resumes Codex or replays input',async()=>{
  const {dock,window,sockets}=mixedHarness();
  window.mtDock.endSession=()=>true;
  dock.restore(['c0','s2','s1'],'c0');
  const opening=dock.openShell();
  await dock.openShell();
  await opening;
  assert.equal(sockets.length,1);
  sockets[0].connect();
  assert.equal(sockets[0].sent[0].mode,'shell');
  const active=dock.active();
  assert.match(active,/^s[12]$/);
  await dock.openShell();
  assert.equal(dock.active(),active);
  assert.equal(sockets.length,1);
  sockets[0].reply({exit:0});
  assert.equal(sockets.length,1);
  await dock.openShell();
  assert.equal(sockets.length,2);
  sockets[1].connect();
  assert.equal(sockets[1].sent[0].mode,'shell');
  assert.ok(!('script' in sockets[1].sent[0]));
});

test('restoring terminal slots never starts a process or replays a script',async()=>{
  const {api,dock,changes,terms,sockets}=mixedHarness();
  assert.deepEqual([...dock.restore(['s2','c0','s2','s1','c4'],'c0')],['s2','c0','s1','c4']);
  assert.equal(dock.active(),'c0');
  assert.equal(api.connected(),false);
  assert.equal(terms.length,0);
  assert.equal(sockets.length,0);
  assert.equal(changes.length,0);
  assert.ok(dock.list().every(s=>s.dormant&&s.ended&&!s.ready));
  assert.equal(dock.restore(['s3']).length,0);
  dock.activate('s1');
  assert.equal(sockets.length,0);
  assert.deepEqual(changes.at(-1),['select','s1','s1']);
  assert.equal(await dock.retry('s1'),true);
  assert.equal(sockets.length,1);
  sockets[0].connect();
  assert.equal(sockets[0].sent[0].mode,'shell');
  assert.ok(!('script' in sockets[0].sent[0]));
  assert.deepEqual(Array.from(dock.list(),s=>s.id),['s2','c0','s1','c4']);
  assert.equal(dock.list()[2].dormant,false);
  assert.equal(dock.list()[2].ready,true);
  assert.equal(dock.close('c0'),true);
  assert.deepEqual(changes.at(-1),['close','c0','s2,s1,c4']);
  assert.equal(dock.active(),'s1');
  assert.equal(sockets.length,1);
  api.leave();
  assert.equal(dock.list().length,0);
  assert.equal(sockets[0].readyState,3);
});

test('the workspace bridge accepts only bounded shell and Codex identifiers',()=>{
  const {dock,sockets,window}=mixedHarness();
  assert.equal(dock.restore(['s0','c5','s09','s1; echo',{}]).length,0);
  assert.equal(dock.restore({s1:true}).length,0);
  window.mtDock.enabled=false;
  assert.equal(dock.restore(['s1']).length,0);
  window.mtDock.enabled=true;
  assert.equal(dock.restore(['s1','s2','s3','s4','s5','c0']).length,5);
  assert.equal(sockets.length,0);
});

test('mixed pane controls forward order and drag events without replacing PTY surfaces',async()=>{
  const {dock,terms,sockets,changes,$,activeTabs,api}=mixedHarness();
  await dock.launch('shell');sockets[0].connect();
  await dock.launch('shell');sockets[1].connect();
  const [a,b]=dock.list();
  assert.equal(a.surface.hidden,true);
  assert.equal(b.surface.hidden,false);
  assert.ok(!('socket' in a)&&!('term' in a));
  b.button.onkeydown({altKey:true,shiftKey:true,key:'ArrowLeft',preventDefault(){},stopPropagation(){}});
  assert.deepEqual(changes.at(-1),['order','s2,s1']);
  a.button.ondragstart({dataTransfer:{setData(){}}});
  assert.deepEqual(changes.at(-1),['drag','s1']);
  a.button.ondragend();
  assert.deepEqual(changes.at(-1),['end']);
  $('termSplit').onclick({preventDefault(){}});
  assert.deepEqual(changes.at(-1),['split']);
  activeTabs.push('s1');
  api.layout();
  assert.equal(a.surface.hidden,false);
  a.surface.onpointerdown();
  assert.equal(dock.active(),'s1');
  assert.ok(a.surface===terms[0].surface && b.surface===terms[1].surface);
  assert.equal(sockets.length,2);
  assert.ok(sockets.every(s=>s.readyState===1));
});

test('a live project split keeps its ratio, hidden tabs, focus and PTYs across a mixed workspace',async()=>{
  const {$,project,open,api,window,terms,sockets,document}=harness();
  project.id=12;
  const {dock}=api,screen=$('termScreen');
  assert.equal(dock.snapshot(),null);
  await open();await open();await open();
  const [one,two,three]=dock.list();
  const event={dataTransfer:{setData(){}},preventDefault(){},stopPropagation(){}};
  one.button.ondragstart(event);
  screen.ondrop({...event,target:three.surface,clientX:12,clientY:170});
  screen.querySelectorAll('.pane-divider')[0].onkeydown({...event,key:'ArrowRight'});
  const prior=dock.snapshot();
  const sent=structuredClone(sockets.map(ws=>ws.sent));
  assert.deepEqual(structuredClone(prior),{
    tree:{axis:'x',ratio:.55,a:{tabs:['s1','s2'],active:'s1'},b:{tabs:['s3'],active:'s3'}},
    focus:'s1',solo:false
  });
  const model=createMossLayout(prior);
  window.mtDock={enabled:true,render(){},select:id=>model.select(id)};
  api.layout();
  assert.equal(screen.querySelectorAll('.pane-divider').length,0);
  model.add('f:result.pdf');
  model.select('s2');
  assert.equal(model.tree.a.active,'f:result.pdf');
  assert.equal(model.tree.b.axis,'x');
  model.tree.b.ratio=.64;
  window.mtDock.enabled=false;
  one.surface.focus();
  dock.resume(model.tree,model.focus);
  assert.equal(dock.active(),'s2');
  assert.equal(document.activeElement,two.surface);
  assert.ok(one.surface.hidden&&!two.surface.hidden&&!three.surface.hidden);
  assert.equal(two.surface.style.width,Math.round((screen.clientWidth-10)*.64)+'px');
  assert.equal(screen.querySelectorAll('.pane-divider').length,1);
  screen.clientWidth=370;
  api.layout();
  assert.ok(three.surface.hidden);
  screen.clientWidth=1100;
  api.layout();
  assert.equal(three.surface.hidden,false);
  dock.activate('s3',false);
  const again=dock.snapshot();
  assert.equal(again.focus,'s3');
  assert.deepEqual(structuredClone(again.tree),{
    axis:'x',ratio:.64,a:{tabs:['s1','s2'],active:'s2'},b:{tabs:['s3'],active:'s3'}
  });
  assert.equal(terms.length,3);
  assert.ok(dock.list().every((s,i)=>s.surface===terms[i].surface));
  assert.equal(sockets.length,3);
  assert.ok(sockets.every(s=>s.readyState===1));
  assert.deepEqual(sockets.map(ws=>ws.sent),sent);
});

test('returning to MossLab discards file-only and stale panes without starting dormant Codex lanes',()=>{
  const {$,project,dock,window,sockets,terms,document}=mixedHarness();
  project.id=35;
  dock.restore(['s2','c0','c1','s4'],'c0');
  dock.close('c1');
  const tree={axis:'x',ratio:.46,
    a:{tabs:['f:result.pdf','c1'],active:'c1'},
    b:{axis:'y',ratio:.71,
      a:{tabs:['s2','c0','f:edit.R'],active:'f:edit.R'},
      b:{tabs:['s4','s2'],active:'s4'}}};
  window.mtDock.enabled=false;
  $('termSettings').focus();
  dock.resume(tree,'f:edit.R');
  assert.equal(document.activeElement,$('termSettings'));
  assert.deepEqual(structuredClone(dock.snapshot()),{
    focus:'c0',solo:false,tree:{axis:'y',ratio:.71,
      a:{tabs:['s2','c0'],active:'c0'},b:{tabs:['s4'],active:'s4'}}
  });
  assert.equal($('termScreen').querySelectorAll('.pane-divider').length,1);
  dock.resume({tabs:['f:edit.R','s5'],active:'s5'},'s5');
  assert.equal($('termScreen').querySelectorAll('.pane-divider').length,0);
  assert.deepEqual([...dock.snapshot().tree.tabs],['s2','c0','s4']);
  assert.equal(sockets.length,0);
  assert.equal(terms.length,0);
});

test('a resize frame queued in a detached window cannot block the project window',async()=>{
  const {$,open,window,api}=harness();
  await open();await open();
  const screen=$('termScreen');
  const tree={axis:'x',ratio:.5,a:{tabs:['s1'],active:'s1'},b:{tabs:['s2'],active:'s2'}};
  api.dock.resume(tree,'s1');
  const [first,second]=api.dock.list();
  let popupFrame,projectFrame;
  const popup={defaultView:{requestAnimationFrame(fn){popupFrame=fn}}};
  Object.defineProperty(screen,'ownerDocument',{configurable:true,value:popup});
  screen.observed();
  delete screen.ownerDocument;
  window.requestAnimationFrame=fn=>{projectFrame=fn};
  screen.clientWidth=360;
  screen.observed();
  popupFrame();
  assert.ok(!first.surface.hidden&&!second.surface.hidden);
  projectFrame();
  assert.ok(!first.surface.hidden&&second.surface.hidden);
});

test('a surface-only resize updates the live PTY once, skipping hidden or zero-size panes',async()=>{
  const {open,terms,sockets,$}=harness();
  await open();
  const [term]=terms,[ws]=sockets;
  const initial=ws.sent.length;
  term.fit.dims={cols:123,rows:45};
  term.surface.observed();
  assert.equal(ws.sent.length,initial+1);
  assert.deepEqual(ws.sent.at(-1),term.fit.dims);
  assert.equal($('termSize').textContent,'123 × 45');
  term.surface.observed();
  term.fit.dims={cols:98,rows:22};
  term.surface.clientHeight=0;
  term.surface.observed();
  term.surface.clientHeight=560;
  term.surface.hidden=true;
  term.surface.observed();
  assert.equal(ws.sent.length,initial+1);
  term.surface.hidden=false;
  term.surface.observed();
  assert.equal(ws.sent.length,initial+2);
  assert.deepEqual(ws.sent.at(-1),term.fit.dims);
});
