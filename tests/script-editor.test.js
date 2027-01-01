'use strict';

// Run the real tree, preview and editor controllers without a network or display.
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

function fixture() {
  const nodes=new Map(), saves=[], runs=[], prompts=[];
  const file={text:'\ufeffprint(1)\r\n',revision:1};
  const target={id:-3,host:'lab-node',root:'/test'};
  const window={mossTerminalKey:'offline',mossTerm:{mounted:true,previewPath(){}},
    fileContent:{render:(s,k,d,n,ui)=>{ui.view.textContent='read-only'}},
    projectTerminal:{runScript:spec=>runs.push({...spec})},
    confirm:message=>{prompts.push(message);return window.approve},
    addEventListener(k,f){this['on'+k]=f}};
  class Element {
    children=[];dataset={};attributes={};fields=new Map();events={};style={};
    classList={toggle(){},add(){},remove(){}};
    constructor(tag='div'){this.localName=tag}
    get ownerDocument(){return document}
    get lastChild(){return this.children.at(-1)}
    addEventListener(k,fn){this.events[k]=fn}
    querySelector(k){if(!this.fields.has(k))this.fields.set(k,new Element());return this.fields.get(k)}
    setAttribute(k,v){this.attributes[k]=v}
    toggleAttribute(k,v){if(v)this.setAttribute(k,'');else this.removeAttribute(k)}
    removeAttribute(k){delete this.attributes[k]}
    append(...items){this.children.push(...items)}
    prepend(...items){this.children.unshift(...items)}
    cloneNode(){return new Element()}
    replaceChildren(...items){this.children=items.flatMap(node=>node.fragment?node.children:[node])}
    scrollIntoView(){} scrollTo(){} focus(){}
  }
  const document={body:new Element(),defaultView:window,createElement:tag=>new Element(tag),
    createDocumentFragment:()=>Object.assign(new Element(),{fragment:true}),
    createTextNode:text=>({localName:'#text',textContent:text}),
    createElementNS:()=>new Element(),addEventListener(){}};
  const $=k=>{if(!nodes.has(k))nodes.set(k,new Element());return nodes.get(k)};
  const pane=$('remotePreview'), field=k=>pane.querySelector('#'+k);
  const view=field('fileView'),tools=field('fileTools');
  view.closest=selector=>selector==='.mt-file-pane'?pane:null;
  const fetch=async (url,request)=>{
    assert.equal(request.method,'POST');
    assert.equal(request.headers['X-MossLab-SSH'],'offline');
    const q=JSON.parse(request.body);
    if(url==='/api/remote/preview')return new Response(file.text,{headers:{
      'X-Preview-Kind':'text','X-File-Size':'13','X-File-Revision':String(file.revision),
      'X-File-Fingerprint':file.truncated?'':'v'+file.revision}});
    assert.equal(url,'/api/remote/save-script');
    if(q.fingerprint!=='v'+file.revision || q.revision!==String(file.revision))
      return Response.json({error:'conflict'},{status:400});
    saves.push(q);
    if(file.wait)await file.wait;
    file.text=q.text;
    file.revision++;
    return Response.json({size:12,revision:String(file.revision),fingerprint:'v'+file.revision});
  };
  const ctx={$,document,window,currentProject:()=>target,TextEncoder,TextDecoder,AbortController,
    textNode:(tag,text)=>Object.assign(new Element(tag),{textContent:text}),
    fetch,matchMedia:()=>({addEventListener(){}})};
  for(const name of ['file-tree','script-editor','remote-files'])
    runInNewContext(readFileSync(join(__dirname,'../mosslab',name+'.js'),'utf8'),ctx);
  const api=window.remoteFiles;
  const open=(name='plot.py')=>api.row(target,{name,key:Buffer.from(name).toString('base64')},[],[]).children[1].onclick();
  const type=text=>{view.lastChild.value=text;view.lastChild.oninput()};
  return {window,target,api,open,type,file,runs,prompts,saves,view,tools,field,pane};
}

test('indentation edits the draft, supports multiline outdent and leaves IME and Esc + Tab alone',async()=>{
  const {view,open,type,api,saves,runs}=fixture();
  await open();
  const area=view.lastChild;
  area.setSelectionRange=(a,b)=>{area.selectionStart=a;area.selectionEnd=b};
  area.setRangeText=(t,a,b)=>{
    area.value=area.value.slice(0,a)+t+area.value.slice(b);
    area.setSelectionRange(a+t.length,a+t.length);
  };
  function key(key,extra={}){
    let blocked=false;
    area.onkeydown({key,preventDefault(){blocked=true},stopPropagation(){},...extra});
    return blocked;
  }
  area.setSelectionRange(0,0);
  assert.ok(!key('Tab',{isComposing:true}));
  key('Escape');
  assert.ok(!key('Tab'));
  assert.ok(!api.hasDraft());
  assert.ok(key('Tab'));
  assert.equal(area.value,'    print(1)\n');
  assert.ok(api.hasDraft());
  assert.ok(key('Tab',{shiftKey:true}));
  assert.ok(!api.hasDraft());
  type('a\nb\nc');
  area.setSelectionRange(0,4);
  assert.ok(key('Tab'));
  assert.equal(area.value,'    a\n    b\nc');
  assert.ok(key('Tab',{shiftKey:true}));
  assert.equal(area.value,'a\nb\nc');
  assert.equal(saves.length+runs.length,0);
});

test('save and run confirms the exact target, preserves BOM/CRLF and passes only the saved version',async()=>{
  const {window,api,open,type,runs,prompts,saves,view,tools,field}=fixture();
  await open();
  assert.equal(view.lastChild.value,'print(1)\n');
  const save=tools.children.at(-2),run=tools.lastChild;
  assert.ok(save.disabled);
  type('print(2)\n');
  assert.ok(api.hasDraft());
  field('fileClose').onclick();
  assert.ok(api.previewing());
  await run.onclick();
  assert.match(prompts.at(-1),/lab-node/);
  assert.match(prompts.at(-1),/\/test\/plot.py/);
  assert.equal(runs.length+saves.length,0);
  await save.onclick();
  assert.equal(saves[0].text,'\ufeffprint(2)\r\n');
  assert.ok(!api.hasDraft());
  window.approve=true;
  type('print(3)\n');
  await run.onclick();
  assert.equal(saves[1].revision,'2');
  assert.deepEqual(JSON.parse(JSON.stringify(runs)),[{project:-3,host:'lab-node',root:'/test',
    parts:['cGxvdC5weQ=='],revision:'3',fingerprint:'v3'}]);
  assert.ok(!api.hasDraft());
});

test('a conflict blocks execution and refresh restores the draft without overwriting a new version',async()=>{
  const {window,api,open,type,file,runs,saves,view,tools,field}=fixture();
  await open();
  type('print(4)');
  file.revision++;
  window.approve=true;
  await tools.lastChild.onclick();
  assert.equal(field('fileHint').textContent,'conflict');
  assert.equal(runs.length+saves.length,0);
  api.closePreview();
  assert.ok(api.hasDraft());
  window.approve=false;
  assert.ok(!api.canLeave());
  window.approve=true;
  await open();
  assert.equal(view.lastChild.value,'print(4)');
  assert.ok(tools.children.at(-2).disabled && tools.lastChild.disabled);
  field('fileClose').onclick();
  assert.ok(!api.hasDraft());
});

test('save in progress blocks close and never launches after a target change',async()=>{
  const {window,target,api,open,type,file,runs,tools}=fixture();
  await open();
  type('print(5)');
  let complete;
  file.wait=new Promise(resolve=>{complete=resolve});
  window.approve=true;
  const job=tools.lastChild.onclick();
  assert.ok(!api.canLeave());
  target.root='/other';
  complete();
  await job;
  assert.equal(runs.length,0);
  assert.ok(api.hasDraft());
});

test('truncated, mixed line ending, binary and NAS previews stay read-only',async()=>{
  const {target,open,file,view}=fixture();
  for(const options of [{truncated:true},{text:'mixed\r\nendings\n'},{text:'binary\0'},{nas:true}]){
    Object.assign(file,{text:'print(6)',truncated:false},options);
    target.nas=options.nas;
    await open();
    assert.equal(view.textContent,'read-only');
    assert.equal(view.children.length,0);
  }
});

const painted = layer => layer.children.map(part=>part.textContent).join('');
test('R, Python and Bash code stays literal and uses only inert text and token spans', async()=>{
  const {open,file,view}=fixture();
  for (const [name,text,expected] of [
    ['analysis.R','d <- read.csv("α#1")\nif (TRUE)\tmean(d$x) + 1.5e-3 # 中文\n',
      {function:'read.csv',operator:'<-',keyword:'TRUE',string:'"α#1"',number:'1.5e-3',comment:'# 中文'}],
    ['plot.py','from os import path\nprint("""</pre><img onerror=alert(0)>\n# kept""") # end\n',
      {keyword:'from',function:'print',string:'"""</pre><img onerror=alert(0)>\n# kept"""',comment:'# end'}],
    ['run.sh','#!/bin/bash\nset -eu\necho ${#files[@]} "# ok" # done\n',
      {keyword:'set',function:'echo',string:'"# ok"',comment:'# done'}],
  ]){
    file.text=text;
    await open(name);
    const [,layer,area]=view.children;
    assert.equal(area.localName,'textarea');
    assert.equal(area.value,text);
    assert.equal(layer.hidden,false);
    assert.equal(layer.attributes['aria-hidden'],'true');
    assert.equal(painted(layer),text);
    assert.ok(layer.children.every(part=>['span','#text'].includes(part.localName)));
    for (const [kind,value] of Object.entries(expected)) {
      assert.ok(layer.children.some(part=>part.className==='mt-token-'+kind && part.textContent===value),name+' '+kind);
    }
  }
});

test('native scrolling, IME and editing continue in an adopted preview window',async()=>{
  const {open,api,type,view,pane,saves,tools}=fixture();
  await open();
  const [lines,paint,area]=view.children;
  const child={...area.ownerDocument};
  let renders=0;
  child.createDocumentFragment=()=>{ renders++;return view.ownerDocument.createDocumentFragment(); };
  Object.defineProperty(area,'ownerDocument',{value:child});
  area.scrollTop=42;
  area.scrollLeft=85;
  area.onscroll();
  assert.equal(paint.scrollTop,42);
  assert.equal(paint.scrollLeft,85);
  assert.equal(lines.scrollTop,42);
  assert.ok(!('data-dirty' in pane.attributes));
  area.events.compositionstart();
  type('print("苔")');
  assert.ok(paint.hidden);
  assert.ok('data-dirty' in pane.attributes);
  assert.ok(api.hasDraft());
  area.onkeydown({code:'KeyS',ctrlKey:true});
  assert.equal(saves.length,0);
  area.events.compositionend();
  assert.equal(renders,1);
  assert.equal(painted(paint),area.value);
  assert.equal(paint.hidden,false);
  type('print(1)\n');
  assert.ok(!('data-dirty' in pane.attributes));
  type('print("苔藓")\n');
  await tools.children.at(-2).onclick();
  assert.equal(saves[0].text,'\ufeffprint("苔藓")\r\n');
  assert.ok(!('data-dirty' in pane.attributes));
  type('print(3)');
  api.closePreview();
  assert.ok(!('data-dirty' in pane.attributes));
  await open();
  assert.ok('data-dirty' in pane.attributes);
  assert.equal(view.lastChild.value,'print(3)');
});

test('large, token-heavy and unsupported previews retain a native editable source',async()=>{
  const {open,type,view,api}=fixture();
  await open();
  const [,paint,area]=view.children;
  for (const text of ['a'.repeat(65537),'x=1;'.repeat(1800)]) {
    type(text);
    assert.ok(paint.hidden);
    assert.equal(paint.children.length,0);
    assert.equal(area.value,text);
    assert.ok(api.hasDraft());
    type('print(1)');
    assert.equal(paint.hidden,false);
    assert.equal(painted(paint),area.value);
  }
  area.ownerDocument.createDocumentFragment=()=>{throw Error('unavailable')};
  type('print(2)');
  assert.ok(paint.hidden);
  assert.equal(area.value,'print(2)');
});
