// Exercise the actual controller with simulated file and DOM boundaries.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {setTimeout:wait} = require('node:timers/promises');

const asset = name => readFileSync(join(__dirname,'../mosslab',name),'utf8');
const html = asset('index.html');
// Wait for the watch registration, not a guessed image decode duration.
async function revisionReady(watches,revision){
  for(let i=0;i<100 && watches.at(-1)?.version!==revision;i++)await wait(5);
  assert.equal(watches.at(-1)?.version,revision);
}

function harness(broken=false) {
  class Element {
    constructor() {
      this.style={setProperty(){}};
      this.classList={toggle:(name,value)=>{this[name]=value},contains:name=>this[name]};
      this.clientWidth=420;
      this.clientHeight=360;
      this.scrollTo(0,0);
    }
    scrollTo(x,y){ this.scrollLeft=x; this.scrollTop=y; }
    setAttribute(k,v){this[k]=v;}
    removeAttribute(k){delete this[k];}
    addEventListener(k,fn){this['on'+k]=fn;}
    append(...items){for(const node of items){this.layer=node;node.parentNode=this;(this.children??=[]).push(node);}}
    replaceChildren(...items){this.children=items;this.firstElementChild=items[0];}
    remove(){this.parentNode=null;}
    focus(){document.activeElement=this;}
    setPointerCapture(){}
    getBoundingClientRect(){return {left:10,top:10,width:420,height:360};}
    getContext(){return {drawImage(){}};}
    toBlob(callback,type){callback(new Blob(['pixels'],{type}));}
  }
  const dom=new Map(), document=new Element(), window={};
  document.createElement=()=>new Element();
  function $(id) {
    assert.ok(html.includes('id="'+id+'"'),id);
    if (!dom.has(id)) dom.set(id,new Element());
    return dom.get(id);
  }
  $('figurePanel').hidden=true;
  $('figureFollow').checked=true;
  let revision=1;
  const watches=[],reads=[],sent=[],locations=[];
  window.mossTerm={previewPath:paths=>locations.push(paths.absolute)};
  class Image extends Element {
    naturalWidth=800; naturalHeight=640;
    async decode(){ if(broken) throw Error(); }
    matches(){return true;}
  }
  window.remoteFiles={figureFile(project,relative){
    return {relative,name:relative,ext:'png',
      read:async signal=>{
        reads.push({signal,relative});
        return new Response('png',{headers:{'X-File-Revision':String(revision)}});
      },
      watch:(version,signal)=>new Promise(done=>watches.push({version,signal,done}))};
  }};
  window.fileContent={render:async (s,kind,data,size,{view})=>{view.textContent=s.file.relative;}};
  const ctx={window,document,$,Image,TextEncoder,setTimeout,clearTimeout,AbortController,Blob,URL,
    matchMedia:()=>new Element(),currentProject:()=>({root:'/lab'}),ResizeObserver:class {observe(){}}};
  for (const name of ['figure-links','figure-crop','figure-review']) runInNewContext(asset(name+'.js'),ctx);
  const api=window.createFigureReview({prepare(){},focus(){},attach(blob,context){sent.push({blob,context});return true;}});
  api.sync(true,true);
  return {api,$,watches,reads,sent,locations,update(fail=false){revision++;broken=fail;watches.at(-1).done({changed:true});}};
}

test('top and side dividers have independent values and do not fetch a second copy',async t=>{
  const {api,$,reads}=harness();
  t.after(()=>api.close(false));
  api.show('plots/test.png');
  await wait(20);
  const divider=$('figureDivider'), panes=$('termPanes');
  const press=key=>divider.onkeydown({key,preventDefault(){}});
  assert.equal(panes['review-top'],true);
  assert.equal(divider['aria-orientation'],'horizontal');
  press('ArrowDown');
  assert.equal(divider['aria-valuenow'],'57');
  api.setLayout('side');
  assert.equal(divider['aria-orientation'],'vertical');
  press('ArrowLeft');
  assert.equal(divider['aria-valuenow'],'55');
  api.setLayout('top');
  assert.equal(divider['aria-valuenow'],'57');
  divider.ondblclick();
  assert.equal(divider['aria-valuenow'],'52');
  api.setLayout('side');
  assert.equal(divider['aria-valuenow'],'55');
  assert.equal(reads.length,1);
});

test('refresh preserves zoom and viewport, discards corrupt replacements and stops on close',async t=>{
  const {api,$,reads,update,watches,locations}=harness();
  t.after(()=>api.close(false));
  api.show('/lab/图 1.png');
  await revisionReady(watches,'1');
  assert.deepEqual(locations,['/lab/图 1.png']);
  const view=$('figureView'),stage=$('figureStage');
  assert.equal(watches.at(-1).version,'1');
  const first=stage.firstElementChild;
  await $('figurePlus').onclick();
  assert.equal(watches.length,1);
  assert.equal(watches[0].signal.aborted,false);
  view.scrollTo(47,122);
  await wait(10);
  update();
  await revisionReady(watches,'2');
  assert.equal(reads.length,2);
  assert.equal(watches.at(-1).version,'2');
  assert.notEqual(stage.firstElementChild,first);
  assert.deepEqual([view.scrollLeft,view.scrollTop,$('figureFit').textContent],[47,122,'125%']);
  const good=stage.firstElementChild;
  update(true);
  await revisionReady(watches,'3');
  assert.equal(stage.firstElementChild,good);
  assert.equal(watches.at(-1).version,'3');
  assert.match($('figureHint').textContent,/已保留/);
  update(false);
  await revisionReady(watches,'4');
  assert.notEqual(stage.firstElementChild,good);
  api.show('other.png');
  assert.equal(locations.at(-1),'/lab/other.png');
  for(let i=0;i<100 && watches.length<5;i++)await wait(5);
  assert.equal(watches.length,5);
  api.close();
  assert.ok(watches.at(-1).signal.aborted);
  assert.ok($('figurePanel').hidden);
  assert.equal(stage.firstElementChild,undefined);
});

test('no cross-tab attachment, no transfer until explicit insert, no late refresh after closing',async t=>{
  const {api,$,watches,reads,sent}=harness();
  t.after(()=>api.close(false));
  api.show('../bad.pdf');
  assert.equal(reads.length,0);
  api.show('plots/test.png');
  await revisionReady(watches,'1');
  const select=$('figureSelect'), insert=$('figureInsert');
  function drag() {
    select.onclick();
    const layer=$('figureStage').layer;
    const event={button:0,isPrimary:true,pointerId:1,preventDefault(){},clientX:52,clientY:46};
    layer.onpointerdown(event);
    layer.onpointerup({...event,clientX:220,clientY:190});
  }
  drag();
  assert.equal(sent.length,0);
  assert.ok(watches.at(-1).signal.aborted);
  assert.ok(!insert.hidden);
  api.sync(true,false,true);
  assert.ok(select.disabled && insert.hidden);
  await insert.onclick();
  assert.equal(sent.length,0);
  api.sync(true,true,true);
  drag();
  await insert.onclick();
  assert.equal(sent.length,1);
  assert.equal(sent[0].blob.type,'image/png');
  assert.match(sent[0].context,/plots\/test.png.*第 1 页.*距左 10%–50%/);
  assert.doesNotMatch(sent[0].context,/[\r\n\x1b]/);
  await wait(10);
  api.sync(false,false);
  watches.at(-1).done({changed:true});
  await wait(10);
  assert.equal(reads.length,1);
});

test('an initially incomplete figure recovers on the next stable revision',async t=>{
  const {api,$,watches,reads,update}=harness(true);
  t.after(()=>api.close(false));
  api.show('plots/in-progress.png');
  await revisionReady(watches,'1');
  assert.equal($('figureStage').hidden,true);
  assert.equal(watches.at(-1).version,'1');
  update(false);
  await revisionReady(watches,'2');
  assert.equal(reads.length,2);
  assert.equal($('figureStage').hidden,false);
  assert.equal(watches.at(-1).version,'2');
  $('figurePath').value='../outside.png';
  $('figureForm').onsubmit({preventDefault(){}});
  assert.equal($('figurePath').value,'plots/in-progress.png');
  assert.equal(reads.length,2);
});

test('documents share the review panel and restore figure scale and source anchors',async t=>{
  const {api,$,watches,reads}=harness();
  t.after(()=>api.close(false));
  api.show('figures/test.png');
  await revisionReady(watches,'1');
  await $('figurePlus').onclick();
  api.show('[报告](docs/结果.md#L241-L247)');
  await wait(10);
  assert.equal(reads.at(-1).relative,'docs/结果.md');
  assert.equal($('reviewDocument').textContent,'docs/结果.md');
  assert.equal($('figureView').hidden,true);
  assert.equal($('figureFollowLabel').hidden,true);
  assert.ok(watches.at(-1).signal.aborted);
  assert.equal(api.snapshot().line,241);
  assert.equal(api.snapshot().endLine,247);
  const tabs=$('reviewTabs');
  assert.equal(tabs.children.length,2);
  tabs.children[0].children[0].onclick();
  await wait(20);
  assert.equal($('figureFit').textContent,'125%');
  assert.equal($('reviewDocument').hidden,true);
  assert.equal($('figureTools').hidden,false);
  const state=api.snapshot();
  api.close(false);
  assert.equal(api.snapshot().tabs.length,0);
  api.show(state.path,state);
  tabs.children[0].children[1].onclick();
  assert.equal($('figurePath').value,'docs/结果.md#L241-L247');
  assert.equal(tabs.hidden,true);
  assert.equal(api.snapshot().tabs.length,1);
  api.show('notes.md',{line:3});
  assert.equal($('figurePath').value,'notes.md#L3');
  api.show('notes.md',{line:4});
  assert.equal(api.snapshot().tabs.length,2);
  assert.equal(api.snapshot().line,4);
});
