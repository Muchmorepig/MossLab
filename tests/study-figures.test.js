'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const source=readFileSync(join(__dirname,'../mosslab/study-figures.js'),'utf8');
const rec={id:9,version:2,project:1,created:'t1',location:{host:'server',root:'/data'},
  path:'plots/a.tsv',bound:true,fingerprint:'sha256:abc'};
const table='id\tmodule\tTak-1_0d\tTak-1_6d\tTak-2_0d\tTak-2_6d\na\tM1\t1\t2\t3\t4\nb\tM1\t3\t3\t3\t3\nc\tM2\t4\t3\t2\t1';
const rows=s=>s.split('\n').map(x=>x.split('\t'));
const response=(hash=rec.fingerprint,size=table.length)=>new Response(table,{headers:{
  'X-File-Fingerprint':hash,'X-Preview-Kind':'table','X-File-Size':String(size)}});
function harness(){
  class Element{
    constructor(tag){
      this.tag=tag;this.children=[];this.classList={add:cls=>this.className=cls};
    }
    append(...kids){for(const k of kids){k.remove?.();this.children.push(k);k.parent=this}}
    add(k){this.append(k)}
    remove(){if(this.parent)this.parent.children=this.parent.children.filter(k=>k!==this);this.parent=null}
    get firstChild(){return this.children[0]}
    setAttribute(k,v){this[k]=v}
    getAttribute(k){return this[k]}
    replaceChildren(...kids){this.children=[];this.append(...kids)}
    showModal(){this.open=true}
    close(){this.open=false;this.onclose()}
    find(cls){if(this.className===cls)return this;
      for(const c of this.children){const kid=c.find?.(cls);if(kid)return kid}}
    getContext(){return {fillRect(){},fillText(){},scale(){},beginPath(){},setLineDash(){},stroke(){},
      moveTo(){},lineTo(){},rect(){},arc(){},fill(){},drawImage(){},measureText:s=>({width:s.length*7})}}
    getBoundingClientRect(){return {top:0,height:this.height/2}}
    toDataURL(){return 'data:image/jpeg;base64,AAAA'}
  }
  const root=new Element('div'),body=new Element('body'),reads=[],shown=[],storage=new Map();
  const records=[rec,{...rec,id:10,path:'b.tsv',location:{local:'/tmp'}}];
  const window={Papa:{parse:s=>({errors:[],data:rows(s)})},
    resultBook:{latest:()=>records,showRecord:r=>shown.push(r)},
    remoteFiles:{authorized:true,readResult(...args){reads.push(args);return response()}}};
  const context={window,document:{body,documentElement:{lang:'en'},createElement:t=>new Element(t)},
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    Option:class{},TextDecoder,AbortController,Blob,URL,atob,active:1,epoch:3};
  runInNewContext(source.replace('return {mount,dispose,supports,gallery};','return {mount,dispose,supports,gallery,matrix};'),context);
  return {root,window,body,api:window.studyFigures,reads,shown,storage,context};
}

test('heatmap and module trends use exactly the same row-standardized measurements',()=>{
  const {api}=harness();
  const data=api.matrix(rows(table));
  assert.equal(data.count,3);
  assert.equal(data.groups.length,2);
  assert.equal(data.series.length,2);
  assert.equal(data.series[1].name,'Tak-2');
  assert.equal(data.series[1].start,2);
  const [a,b]=data.groups;
  assert.ok(a.rows[1].every(x=>x===0));
  assert.ok(Math.abs(a.means[0]+.75/Math.sqrt(5/3))<1e-9);
  assert.ok(Math.abs(b.means[0]+2*a.means[0])<1e-9);
  assert.ok(Math.abs(b.rows[0].reduce((s,v)=>s+v*v,0)-3)<1e-9);
  const generic=api.matrix([['A','B','C'],['1','0','-1'],['2','0','-2']]);
  assert.equal(generic.groups.length,1);
  assert.equal(generic.groups[0].means.length,3);
  assert.equal(api.matrix(rows(table.replace('Tak-2_0d','Tak-2_3d'))).series.length,1);
});

test('ambiguous or nonnumeric matrix values are not silently converted to zero',()=>{
  const {api}=harness();
  for(const input of ['id\tA\tB\na\t1\t','id\tA\tB\na\tNA\t2','module\tA\tB\n\t2\t3',
    'id\tA\tA\na\t1\t2','id\tA\tB\na\t1','id\tA\na\t1','id\tA\tB\na\t1e9999\t1'])
    assert.throws(()=>api.matrix(rows(input)),/numeric/);
});

test('mount, source and comparison stay offline until explicit load; switching plots does not fetch again',async()=>{
  const {api,root,reads,shown,body}=harness();
  api.mount(root,rec);
  root.find('sf-source').onclick();
  assert.equal(shown[0],rec);
  root.find('sf-compare').onclick();
  const modal=body.find('sf-dialog');
  assert.equal(modal.open,true);
  assert.equal(reads.length,0);
  modal.close();
  await root.find('sf-load').onclick();
  assert.equal(reads.length,1);
  assert.equal(reads[0][1],rec.location);
  root.find('sf-clickable').onclick({clientY:185});
  assert.match(root.find('sf-plot')['aria-label'],/^M2/);
  root.find('sf-heat').onclick();
  assert.ok(root.find('sf-clickable'));
  assert.equal(reads.length,1);
  api.dispose();
  assert.equal(root.children.length,0);
  assert.equal(reads[0].at(-1).aborted,true);
});

test('changed and truncated files cannot be presented or pinned as an original figure',async()=>{
  for(const reply of [response('sha256:other'),response('sha256:abc',5000)]){
    const {api,root,window}=harness();
    window.remoteFiles.readResult=()=>reply;
    api.mount(root,rec);
    await root.find('sf-load').onclick();
    assert.ok(!root.find('sf-clickable'));
    assert.ok(root.find('sf-thumb').hidden);
    assert.ok(root.find('sf-placeholder'));
  }
});

test('late previews cannot cross project boundaries; normal mounting cannot read unbound paths',async()=>{
  const {api,root,window,context}=harness();
  let finish,signal;
  window.remoteFiles.readResult=(...args)=>{signal=args.at(-1);return new Promise(resolve=>finish=resolve)};
  api.mount(root,rec);
  const p=root.find('sf-load').onclick();
  context.active=2;context.epoch++;
  api.mount(root,{...rec,project:2,bound:false});
  assert.ok(signal.aborted);
  finish(response());
  await p;
  assert.equal(root.find('sf-load').hidden,true);
  assert.ok(!root.find('sf-clickable'));
});

test('thumbnails require an explicit opt-in and exact project and result version, and can be forgotten',async()=>{
  const {api,root,storage,reads}=harness();
  api.mount(root,rec);
  await root.find('sf-load').onclick();
  assert.equal(storage.size,0);
  root.find('sf-thumb').onclick();
  assert.equal(storage.size,1);
  assert.ok(![...storage.values()][0].includes(rec.path));
  api.mount(root,{...rec,version:3});
  assert.ok(root.find('sf-placeholder'));
  api.mount(root,rec);
  assert.equal(root.find('sf-stage').firstChild.tag,'img');
  assert.match(root.find('sf-stage').firstChild.src,/^blob:/);
  assert.equal(reads.length,1);
  root.find('sf-thumb').onclick();
  assert.equal(storage.size,0);
  assert.ok(root.find('sf-placeholder'));
});

test('the gallery uses only latest project records, opens the selected source or desk, and never loads files implicitly',async()=>{
  const {api,root,body,reads,shown,window}=harness(),opened=[];
  const records=window.resultBook.latest();
  records.push({...rec,project:7,path:'another-project.png'});
  const gallery=api.gallery(root,{openDesk:r=>opened.push(r)});
  const grid=root.find('sf-album-grid');
  assert.equal(grid.children.length,2);
  grid.children[1].find('sf-tile').onclick();
  grid.children[1].find('sf-source').onclick();
  assert.equal(shown[0],records[1]);assert.equal(opened[0],records[1]);
  grid.children[1].find('sf-compare').onclick();
  assert.equal(body.find('sf-dialog').open,true);
  assert.equal(reads.length,0);
  gallery();
  assert.equal(body.children.length,0);
  assert.equal(root.children.length,0);
});

test('gallery restores only the matching pinned thumbnail and refreshes from local records',async()=>{
  const {api,root,window,reads}=harness();
  api.mount(root,rec);
  await root.find('sf-load').onclick();
  root.find('sf-thumb').onclick();
  api.dispose();
  const release=api.gallery(root,{openDesk(){}});
  const grid=root.find('sf-album-grid');
  assert.equal(grid.children[0].find('sf-frame').firstChild.tag,'img');
  assert.ok(grid.children[1].find('sf-format'));
  window.resultBook.refresh=async()=>{window.resultBook.latest().shift()};
  await root.find('sf-refresh').onclick();
  assert.equal(grid.children.length,1);
  assert.ok(grid.children[0].find('sf-format'));
  assert.equal(reads.length,1);
  release();
});
