'use strict';

// Exercise the production controllers without opening an SSH connection.
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const asset=name=>readFileSync(join(__dirname,'../mosslab',name+'.js'),'utf8');

function harness(){
  const elements=new Map(), sockets=[], terms=[], notices=[];
  const project={id:-8,host:'lab',root:'/work',terminal_auto_collapse:true};
  const window={mossTerminalKey:'test',mossTerm:{mounted:true,foreground:true},
    mossKeys:{aria:id=>id,label:id=>id,usable:()=>true,action:e=>e.action},addEventListener(){},
    dispatchEvent(e){if(e.type==='mosslab:terminal-status')notices.push(e.detail)},
    figureLinks:{register(){}}};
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
    querySelectorAll(){return []}
    focus(){document.activeElement=this}
    append(...nodes){for(const n of nodes){n.parentElement=this;this.children.push(n)}}
    prepend(n){this.append(n)}
    replaceChildren(...nodes){this.children=[];this.append(...nodes)}
    insertBefore(node,ref){
      this.children.splice(this.children.indexOf(node),1);
      this.children.splice(ref?this.children.indexOf(ref):this.children.length,0,node);
    }
    before(){} after(){} remove(){} scrollIntoView(){}
  }
  const $=id=>{if(!elements.has(id))elements.set(id,new El());return elements.get(id)};
  const document=Object.assign(new El(),{
    createElement:()=>new El(),head:{append(el){el.onload()}},
    currentScript:{dataset:{terminalLimit:'5'}},defaultView:window,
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
    loadAddon(){} onBell(){} onKey(){} onData(){} onBinary(){} onScroll(){}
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
  class Observer {observe(){} unobserve(){}}
  const ctx={$,document,window,workspace:{},currentProject:()=>project,
    location:{hash:'',host:'localhost'},btn:(text,fn)=>Object.assign(new El(),{onclick:fn}),
    TextEncoder,AbortController,URL,URLSearchParams,queueMicrotask,clearTimeout,
    Event:class {constructor(type,opts){this.type=type;Object.assign(this,opts)}},
    fetch:async()=>({ok:false}),getComputedStyle:()=>({getPropertyValue:()=>''}),
    requestAnimationFrame:()=>0,ResizeObserver:Observer,IntersectionObserver:Observer,
    Terminal,WebSocket,FitAddon:{FitAddon:class {proposeDimensions(){return null}}}};
  ctx.CustomEvent=ctx.Event;
  runInNewContext(asset('terminal-panes'),ctx);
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

function mixedHarness(){
  const h=harness(), changes=[], activeTabs=[];
  const {dock}=h.api;
  h.window.mtDock={
    enabled:true,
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
