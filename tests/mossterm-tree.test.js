const {test}=require('node:test');
const assert=require('node:assert/strict');
const {runInNewContext}=require('node:vm');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const script=file=>readFileSync(join(__dirname,'../mosslab',file+'.js'),'utf8');

test('only resolve normal path components beneath the current root',()=>{
  const relative=runInNewContext(script('mossterm')+'\nmosstermRelative',
    {window:{},location:{hash:''},URLSearchParams});
  assert.equal(relative('/projects/a/','/projects/a'),'.');
  assert.equal(relative('/projects/a','/projects/a/plot/图 1/'),'plot/图 1');
  assert.equal(relative('/','/work/qc'),'work/qc');
  for(const path of [null,123,'../a','/projects/abc','/projects/a//b','/projects/a/../other',
    '/projects/a/.secret','/projects/a/b\rX','/projects/a/\u202eleaf','/projects/a/./test'])
    assert.equal(relative('/projects/a',path),null);
});

test('only explicit navigation loads a directory, with pagination shared by all users',async()=>{
  const calls=[];
  const node=()=>({
    children:[],isConnected:true,open:false,
    append(...items){this.children.push(...items)},
    setAttribute(){},remove(){this.removed=true}
  });
  const ctx={window:{},document:{createElement:node},textNode:node,$:node,
    request:async(path,q)=>{
      calls.push(q.offset);
      return q.offset===0?{entries:[{kind:'dir',key:'Zm9v',name:'foo'}],next:200}:
        {entries:[],next:null};
    }};
  const api=runInNewContext(script('file-tree')+'\n({folderNode,treeEntries})',ctx);
  const root=api.folderNode({id:1,root:'/home/test',host:'lab'},'test',[],[]);
  const info=api.treeEntries.get(root);
  assert.equal(info.loaded,false);
  await Promise.all([info.expand(),info.expand()]);
  const child=root.children[1].children.find(n=>api.treeEntries.has(n));
  assert.equal(api.treeEntries.get(child).loaded,false);
  root.open=false;
  await info.expand();
  assert.deepEqual(calls,[0]);
  await info.more();
  assert.deepEqual(calls,[0,200]);
  assert.equal(info.more(),null);
});
