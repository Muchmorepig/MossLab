'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {runInNewContext} = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const source = readFileSync(join(__dirname,'../mosslab/preview-window.js'),'utf8');

function fixture() {
  const location = {origin:'http://127.0.0.1:1234'};
  const clocks = new Set();
  const clear = fn => clocks.delete(fn);
  const add = fn => { clocks.add(fn);return fn; };
  const document = () => ({
    documentElement:{dataset:{}},addEventListener(){},
    createElement:()=>({setAttribute(){},remove(){}}),
    createComment:()=>({}),querySelectorAll:()=>[],
    head:{append(node){this.link=node;}},
    body:{append(pane){pane.ownerDocument=this.doc;}}
  });
  const parent = document(), calls = [], opened = [];
  const window = parent.defaultView = {
    addEventListener(name,fn){this[name]=fn;},
    open(url,target,features) {
      calls.push([url,target,features]);
      const doc = document();
      doc.body.doc=doc;
      const win = {
        document:doc, location:{href:location.origin+url},
        focus(){this.focused=true;}, close(){this.closed=true;},
        addEventListener(name,fn){this[name]=fn;}
      };
      doc.defaultView=win;
      opened.push(win);
      return win;
    }
  };
  class MutationObserver {observe(){} disconnect(){}}
  runInNewContext(source,{
    window,document:parent,location,MutationObserver,
    setTimeout:add,setInterval:add,clearTimeout:clear,clearInterval:clear
  });
  function viewer() {
    const view = {scrollLeft:20,scrollTop:84};
    return {
      pane:{
        ownerDocument:parent,hidden:false,inert:false,
        querySelector:()=>null,querySelectorAll:()=>[view],contains:()=>true,
        before(mark){
          mark.parentNode=parent;
          mark.replaceWith=pane=>{pane.ownerDocument=parent;};
        }
      },
      name:'a & b.tsv',onFloat(){view.scrollLeft=0;},onDock(){view.scrollTop=0;},
      view
    };
  }
  return {api:window.mtPreviewWindow,window,parent,viewer,opened,calls,clocks};
}

test('preview controls open and return the viewer without handling title gestures',()=>{
  const {api,parent,viewer,opened,calls}=fixture();
  const item=viewer(), controls=[], gestures=[];
  const dispose=api.attach({...item,handle:{
    querySelector:()=>null,append:(...buttons)=>controls.push(...buttons),
    addEventListener:type=>gestures.push(type)
  }});
  assert.deepEqual(gestures,[]);
  const [pop,back]=controls;
  assert.equal(pop.textContent,'↗');
  assert.doesNotMatch(pop.title,/拖/);
  pop.onclick();
  assert.equal(item.pane.ownerDocument,opened[0].document);
  assert.doesNotMatch(calls[0][2],/(left|top)=/);
  back.onclick();
  assert.equal(item.pane.ownerDocument,parent);
  assert.ok(opened[0].closed);
  dispose();
  assert.equal(pop.onclick,null);
});

test('independent previews reuse live views and return only the closed one',()=>{
  const {api,window,parent,viewer,opened,calls,clocks}=fixture();
  const first=viewer(),second=viewer();
  api.open(first);
  api.open(second);
  api.open(first);
  assert.equal(opened.length,2);
  assert.equal(calls[0][0],'/preview-window.html');
  assert.equal(first.pane.ownerDocument,opened[0].document);
  assert.equal(first.view.scrollLeft,20);
  opened[0].mtRecallPreview(); // native close
  assert.equal(first.pane.ownerDocument,parent);
  assert.equal(first.view.scrollTop,84);
  assert.equal(api.floating(first.pane),false);
  assert.equal(api.floating(second.pane),true);
  // A late event for an old child cannot claim the replacement window.
  api.open(first);
  opened[0].pagehide();
  assert.equal(first.pane.ownerDocument,opened[2].document);
  window.pagehide();
  assert.equal(second.pane.ownerDocument,parent);
  assert.equal(clocks.size,0);
  assert.ok(opened[1].closed && opened[2].closed);
});

test('blocked, expired and failed previews leave the original pane mounted',()=>{
  const {api,window,parent,viewer,opened,clocks}=fixture();
  const item=viewer();
  let errors=0;
  item.onError=()=>++errors;
  item.onFloat=()=>{throw Error('no space');};
  api.open(item);
  assert.equal(item.pane.ownerDocument,parent);
  assert.equal(api.floating(item.pane),false);
  assert.equal(errors,1);
  assert.ok(opened[0].closed);

  const open=window.open;
  window.open=()=>null;
  assert.equal(api.open(item),false);
  assert.equal(errors,2);
  assert.equal(item.pane.ownerDocument,parent);

  let valid=true;
  window.open=(...args)=>{
    const win=open(...args);
    win.location.href='about:blank';
    return win;
  };
  api.open({...item,valid:()=>valid});
  assert.equal(item.pane.ownerDocument,parent);
  valid=false;
  [...clocks][0]();
  assert.equal(api.floating(item.pane),false);
  assert.ok(opened[1].closed);
  assert.equal(clocks.size,0);
});

test('the viewer waits for popup styles before restoring its scroll',()=>{
  const {api,parent,viewer,opened,clocks}=fixture();
  const first=viewer();
  const tick=()=>{const fn=[...clocks][0];clocks.delete(fn);fn();};
  parent.querySelectorAll=()=>[{cloneNode:()=>({localName:'link'})}];
  api.open(first);
  const doc=opened[0].document;
  tick();
  assert.equal(first.pane.ownerDocument,parent);
  doc.head.link.onload();
  tick();
  assert.equal(first.pane.ownerDocument,doc);
  assert.equal(first.view.scrollLeft,20);
  api.dockAll();
  assert.equal(clocks.size,0);
});
