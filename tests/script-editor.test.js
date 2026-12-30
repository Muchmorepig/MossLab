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
    children=[];dataset={};attributes={};fields=new Map();
    classList={toggle(){},add(){},remove(){}};
    get ownerDocument(){return document}
    get lastChild(){return this.children.at(-1)}
    querySelector(k){if(!this.fields.has(k))this.fields.set(k,new Element());return this.fields.get(k)}
    setAttribute(k,v){this.attributes[k]=v}
    removeAttribute(k){delete this.attributes[k]}
    append(...items){this.children.push(...items)}
    prepend(...items){this.children.unshift(...items)}
    cloneNode(){return new Element()}
    replaceChildren(){this.children=[]}
    scrollIntoView(){} scrollTo(){} focus(){}
  }
  const document={body:new Element(),defaultView:window,createElement:()=>new Element(),
    createElementNS:()=>new Element(),addEventListener(){}};
  const $=k=>{if(!nodes.has(k))nodes.set(k,new Element());return nodes.get(k)};
  const pane=$('remotePreview'), field=k=>pane.querySelector('#'+k);
  const view=field('fileView'),tools=field('fileTools');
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
    textNode:(tag,text)=>Object.assign(new Element(),{textContent:text}),
    fetch,matchMedia:()=>({addEventListener(){}})};
  for(const name of ['file-tree','script-editor','remote-files'])
    runInNewContext(readFileSync(join(__dirname,'../mosslab',name+'.js'),'utf8'),ctx);
  const api=window.remoteFiles;
  const open=()=>api.row(target,{name:'plot.py',key:'cGxvdC5weQ=='},[],[]).children[1].onclick();
  const type=text=>{view.lastChild.value=text;view.lastChild.oninput()};
  return {window,target,api,open,type,file,runs,prompts,saves,view,tools,field};
}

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
