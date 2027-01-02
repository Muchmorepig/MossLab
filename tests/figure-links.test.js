'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../mosslab/figure-links.js'),'utf8'),{window, TextEncoder});
const {resolve, register} = window.figureLinks;
const root = '/data/实验';

test('only paths inside the project resolve, with literal UTF-8 component names', () => {
  assert.equal(resolve('/data/实验/组 1/图.PDF',root+'/'),'组 1/图.PDF');
  assert.equal(resolve('  "./foo/a b.png" ',root),'foo/a b.png');
  assert.equal(resolve('foo/./bar.SVG',root),'foo/bar.SVG');
  assert.equal(resolve('/a.tiff','/'),'a.tiff');
  for (const name of ['a.png','a.jpg','a.JPEG','a.webp','a.tif','a.pdf']) assert.equal(resolve(name,root),name);
  for (const name of ['../a.pdf', '/data/实验2/a.pdf', '/tmp/a.pdf', 'a/../x.pdf', './.git/a.pdf', '.foo.pdf',
    'file:///tmp/a.pdf', 'https://site/a.pdf', '//host/a.pdf', 'a.pdf?name=b.pdf', 'a.pdf.zip', 'a.pdf\n',
    '~/a.pdf', 'a\\b.pdf', 'a\u202eb.pdf', 'results//a.pdf', 'x'.repeat(252)+'.pdf']) assert.equal(resolve(name,root),null,name);
});

// A physical xterm row is made of cells, including zero-width continuation
// cells and empty cells used for padding before a wrapped wide character.
function terminal(rows, cols=100, tracking=false, wrapped=true) {
  const lines = rows.map((row, i) => {
    const cells = [];
    for (const ch of row) {
      const width = ch.codePointAt(0)>255 ? 2 : 1;
      cells.push({getWidth:()=>width, getChars:()=>ch});
      if (width===2) cells.push({getWidth:()=>0, getChars:()=>''});
    }
    assert.ok(cells.length<=cols);
    return {isWrapped:wrapped && i>0, translateToString:()=>row, getCell:x=>cells[x] || {getWidth:()=>1, getChars:()=>''}};
  });
  let provider;
  const opened = [];
  const disposable = {dispose() {provider=null;}};
  const term = {cols,rows:rows.length,buffer:{active:{viewportY:0,getLine:i=>lines[i]}}, registerLinkProvider(p){provider=p;return disposable;}};
  const handlers={}, state={visit:1,hover:null,selected:false};
  const surface={
    addEventListener(type,listener,capture){assert.equal(capture,true);handlers[type]=listener;},
    removeEventListener(type,listener){assert.equal(handlers[type],listener);delete handlers[type];},
    closest:()=>({getBoundingClientRect:()=>({left:0,top:0,width:term.cols*8,height:term.rows*16})})
  };
  term.hasSelection=()=>state.selected;
  term.modes={mouseTrackingMode:tracking?'any':'none'};
  const binding=register(term,root,{
    surface,visit:()=>state.visit,osc:()=>state.hover,
    open:(path,line,endLine)=>opened.push(line?[path,line,endLine]:path)
  });
  const mouse=(event,x,y,keys={})=>{
    const e={button:0,clientX:x*8-4,clientY:(y-term.buffer.active.viewportY)*16-8,target:surface,
      preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;},...keys};
    handlers[event]?.(e);
    return !!(e.prevented && e.stopped);
  };
  const click=(link,keys={})=>{
    const {x,y}=link.range.start;
    const down=mouse('mousedown',x,y,keys);
    const up=mouse('mouseup',x,y,keys);
    link.activate(keys); // redundant xterm activation must not repeat the open
    return down && up;
  };
  return {term,opened,state,mouse,click,binding, links(y=1){
    let links;
    provider.provideLinks(y, result=>{ links = Array.from(result); });
    return links;
  }};
}

const {placeholder,placeholderAtCell,atCell}=window.figureLinks;
const heading='No preview available for this file';
const pdf='29_Fig7b_Developmental_bias_examples.pdf';
const project='/data/team/project/results';
const where='in '+project+'/figures/';

test('the Codex split pane binds both heading and filename to the displayed directory',()=>{
  const rows=['左侧笔记   │ '+heading,'           │','left.md    │ '+pdf,'           │ '+where];
  const {term}=terminal(rows,120,true,false);
  const expected={path:'figures/'+pdf,line:null,endLine:null};
  assert.deepEqual({...placeholder(term,project)},expected);
  for (const [x,y] of [[15,1],[15,3],[14+pdf.length,3]]) {
    assert.deepEqual({...placeholderAtCell(term,project,x,y)},expected);
    assert.deepEqual({...atCell(term,project,x,y)},expected);
  }
  assert.equal(placeholderAtCell(term,project,3,3),null);
  assert.equal(atCell(term,project,3,3).path,'left.md');
  for (const [x,y] of [[14,3],[15+pdf.length,3],[15,2],[15,4],[1,1]]) {
    assert.equal(atCell(term,project,x,y),null);
  }
});

test('the native provider and mouse tracking agree and discard stale placeholders',()=>{
  const block=[heading,'','图1.PDF','in '+root+'/结果/'];
  const {term,links,opened,click}=terminal(['old',...block,'next'],100,true,false);
  const buffer=term.buffer.active;
  buffer.viewportY=1;
  term.rows=4;
  const original=buffer.getLine;
  buffer.getLine=i=>{assert.ok(i>=1 && i<=4);return original(i);};
  assert.equal(placeholder(term,root).path,'结果/图1.PDF');
  buffer.getLine=original;
  const [title]=links(2), [file]=links(4);
  assert.equal(click(title),false);
  assert.equal(click(file),false);
  assert.deepEqual(opened,[]);
  assert.equal(click(title,{ctrlKey:true}),true);
  assert.equal(click(file,{ctrlKey:true}),true);
  assert.deepEqual(opened,['结果/图1.PDF','结果/图1.PDF']);
  assert.equal(atCell(term,root,2,4).path,'结果/图1.PDF');
  buffer.viewportY=2;
  click(file,{ctrlKey:true});
  assert.equal(opened.length,2);
  assert.equal(placeholder(term,root),null);
  assert.equal(atCell(term,root,1,4),null);
  assert.deepEqual(links(4),[]);
  buffer.viewportY=0;
  assert.equal(placeholder(term,root),null);
  assert.equal(atCell(term,root,1,4),null);
});

test('the exact configured project root can contain spaces and apostrophes',()=>{
  const base="/tmp/tmpXYZ/地钱 课题'目录";
  const {term}=terminal([heading,'',pdf,'in '+base+'/plot/'],100,true,false);
  assert.equal(placeholder(term,base).path,'plot/'+pdf);
  assert.equal(atCell(term,base+'/',7,3).path,'plot/'+pdf);
  assert.equal(atCell(term,base+'2',7,3),null);
});

test('incomplete or ambiguous panels cannot fall back to a same-named root file',()=>{
  const valid=[heading,'',pdf,where];
  for (const rows of [
    [...valid,...valid], [...valid,heading], [heading,'not blank',pdf,where],
    [heading,'',pdf,' '+where], [heading,'',' '+pdf,where], [heading,'',pdf],
    ...['in /tmp/','in '+project+'2/','in '+project+'/.ssh/','in '+project+'/../',
      'in '+project+'/./',where.slice(0,-1),where+'.../',where+'…/',where+'$HOME/',
      'in https://example.org/','in ./','in '+project+'/foo//',where+'; pwd'].map(d=>[heading,'',pdf,d]),
    ...['.hidden.pdf','...example.pdf','图…1.pdf','sub/a.pdf','../a.pdf','/tmp/file.pdf',
      'cat a.pdf','$(pwd).pdf','a.pdf ; b.pdf','file:///tmp/a.pdf','a.pdf#L2','a.exe'].map(f=>[heading,'',f,where])
  ]) {
    const {term}=terminal(rows,140,true,false);
    assert.equal(placeholder(term,project),null,rows.join('|'));
    assert.equal(atCell(term,project,3,3),null,rows.join('|'));
  }
  const mixed=terminal(['   │ '+heading,'   │ ','   │ '+pdf,where+'   │ '],120,true,false);
  assert.equal(placeholder(mixed.term,project),null);
  assert.equal(atCell(mixed.term,project,8,3),null);
  assert.deepEqual(mixed.links(3),[]);
  assert.equal(placeholder(terminal(valid,120,true,true).term,project),null);
});

test('cell lookups preserve anchored logical links and reject invalid click locations',()=>{
  const {term}=terminal(['> notes.md','#L241-L247'],10,true);
  for (const [x,y] of [[3,1],[10,1],[1,2],[10,2]]) {
    assert.deepEqual({...atCell(term,root,x,y)},{path:'notes.md',line:241,endLine:247});
  }
  for (const [x,y] of [[2,1],[0,1],[11,2],[0,0],[1.5,1],[3,3]]) assert.equal(atCell(term,root,x,y),null);
  for (const unsafe of ['https://example.org/file.pdf','/tmp/file.pdf','../file.pdf']) {
    assert.equal(atCell(terminal([unsafe]).term,root,unsafe.length,1),null);
  }
});

test('Markdown, quoted filenames, CJK punctuation and explicit Ctrl+click', () => {
  const {links,opened,click} = terminal(['已生成：`图 1.pdf`、[图](./plots/A.png) 和 “图 B.jpg”。']);
  const found = links();
  assert.deepEqual(found.map(l=>l.text),['图 1.pdf','./plots/A.png','图 B.jpg']);
  for (const link of found) click(link,{ctrlKey:false});
  assert.deepEqual(opened,[]);
  for (const link of found) click(link,{ctrlKey:true});
  assert.deepEqual(opened,['图 1.pdf','plots/A.png','图 B.jpg']);
});

test('exclude URLs, hidden paths and traversal, including Markdown labels', () => {
  const {links} = terminal(['[图.pdf](https://a.com/a.pdf) ../bad.jpg /tmp/a.pdf .private/b.pdf https://a/x.png']);
  assert.deepEqual(links(),[]);
});

test('link ranges target just the destination, including parentheses and spaces', () => {
  const {links} = terminal(['![a](figures/plot (old).png), **plot.pdf**. [abc.webp]']);
  const found = links();
  assert.deepEqual(found.map(l=>l.text),['figures/plot (old).png','plot.pdf','abc.webp']);
  assert.equal(found[0].range.start.x,6);
  assert.equal(found[0].range.end.x,27);
});

test('wrapped CJK paths use inclusive, 1-based xterm cells, not JS offsets', () => {
  const {links,opened,click} = terminal(['图: /data/', '实验/图😀.', 'pdf。'],10);
  for (let i=1;i<=3;i++) {
    const [link] = links(i);
    assert.equal(link.text,'/data/实验/图😀.pdf');
    assert.equal(link.range.start.x,5);
    assert.equal(link.range.start.y,1);
    assert.equal(link.range.end.x,3);
    assert.equal(link.range.end.y,3);
    click(link,{ctrlKey:true});
  }
  assert.deepEqual(opened,Array(3).fill('图😀.pdf'));
});

test('explicit file links stay bound to the current SSH root',()=>{
  const {fromFileUri}=window.figureLinks;
  assert.equal(fromFileUri('file:///data/实验/a%20b.pdf',root).path,'a b.pdf');
  for (const url of ['file://elsewhere/data/实验/test.pdf','https://example.org/test.pdf',
    'file:///tmp/test.pdf','file:///data/实验/%2e%2e/secret.pdf','file:///data/实验/x%0Ay.pdf',
    'file:///data/实验/%zz.pdf','file:///data/实验/.hidden/a.pdf']) assert.equal(fromFileUri(url,root),null);
});

test('Codex uses the same Ctrl + primary click for file and line references',()=>{
  const {links,opened,click}=terminal(['第 241–247 行 (Results_academic_humanizer.md#L241)，(Results.md#L199) 和 (figures/22_Fig5d_RNA_ATAC_TOGCN_by_day.pdf)。'],160,true);
  const found=links();
  assert.deepEqual(found.map(l=>l.text),['Results_academic_humanizer.md#L241','Results.md#L199','figures/22_Fig5d_RNA_ATAC_TOGCN_by_day.pdf']);
  for (const link of found) {
    assert.equal(click(link),false);
    assert.equal(click(link,{metaKey:true}),false);
  }
  assert.deepEqual(opened,[]);
  for (const link of found) assert.equal(click(link,{ctrlKey:true}),true);
  assert.deepEqual(opened,[['Results_academic_humanizer.md',241,null],['Results.md',199,null],'figures/22_Fig5d_RNA_ATAC_TOGCN_by_day.pdf']);
  assert.equal(resolve('Results.md',root),null);
});

test('history, wrapped terminals and OSC 8 understand the same source anchors',()=>{
  const {scan,fromFileUri}=window.figureLinks;
  const row='  > [结果](草图 A.md#L241-L247) 或 scripts/run.R:39，counts.tsv、table.xlsx';
  const files=[...scan(row,root)];
  for (const hit of files) assert.equal(row.slice(hit.offset,hit.offset+hit.text.length),hit.text);
  assert.deepEqual(files.map(hit=>[hit.path,hit.line,hit.endLine]),[
    ['草图 A.md',241,247],['scripts/run.R',39,null],['counts.tsv',null,null],['table.xlsx',null,null]
  ]);
  const hit=fromFileUri('file:///data/实验/草图%20A.md#L241-L247',root);
  assert.deepEqual([hit.path,hit.line,hit.endLine],['草图 A.md',241,247]);
  const {links,opened,click}=terminal(['> notes.md','#L241-L247'],10,true);
  assert.equal(links(2)[0].range.start.x,3);
  click(links(2)[0],{ctrlKey:true});
  assert.deepEqual(opened,[['notes.md',241,247]]);
});

test('untrusted terminal links stay within the SSH project and supported preview types',()=>{
  const {scan,fromFileUri}=window.figureLinks;
  for (const invalid of ['../demo.md#L22','[notes.md](https://x/notes.md#L2)','/tmp/report.md#L2',
    'notes.md#L2-L1','notes.md#L0','notes.md#L7z','foo.pdf#L1','foo.xlsx#L2',
    'file:///tmp/a.md','notes.md?file=x.md','.ssh/p.txt','/data/实验/../a.md','~/a.md','script.exe']) {
    assert.deepEqual([...scan(invalid,root)],[],invalid);
  }
  for (const invalid of ['file:///data/实验/%2e%2e/a.md#L2','file://host/data/实验/a.md#L2',
    'file:///data/实验/a.md#L1#L2','https://host/a.md','file:///data/实验/.ssh/k.md','file:///tmp/a.md#L1'])
    assert.equal(fromFileUri(invalid,root),null,invalid);
});

test('the preview field parses a whole SSH path or Markdown destination, preserving spaces',()=>{
  const {parse}=window.figureLinks;
  for (const [input,path,line=null,endLine=null] of [
    [' ./报告 1/结果 (修订版).md#L241-L247 ','报告 1/结果 (修订版).md',241,247],
    ['/data/实验/图表 结果/组 1.pdf','图表 结果/组 1.pdf'],
    ['"脚本 1.py":12:7','脚本 1.py',12],
    ['`Results.md#L199`','Results.md',199],
    ['[报告](<稿件/Results 2.md#L241-247> "修改记录")','稿件/Results 2.md',241,247],
    ['![图](./figures/a%20b%28v2%29.pdf)','figures/a b(v2).pdf'],
    [String.raw`[结果](./data/报告\(v2\).md#L5)`,'data/报告(v2).md',5],
    ['file:///data/实验/脚本%20A.R#L2','脚本 A.R',2],
    ['(sample.xlsx)','sample.xlsx']
  ]) {
    const result=parse(input,root);
    assert.ok(result,input);
    assert.deepEqual({...result},{path,line,endLine},input);
  }
});

test('terminal paths keep exact offsets across prose, adjacent links and escaped punctuation',()=>{
  const {scan}=window.figureLinks;
  const rows=[
    ['已保存到./图/分析.pdf，见（结果 A.md#L3）（结果 B.md:5:7）。',
      [['图/分析.pdf'],['结果 A.md',3],['结果 B.md',5]]],
    ['参考[甲](./docs/甲.md#L2-L4)[乙](乙.md)，和scripts/run.R:39:2。',
      [['docs/甲.md',2,4],['乙.md'],['scripts/run.R',39]]],
    ['文件：/data/实验/图表 结果/a (v2).pdf、【草稿.md】、(./x.xlsx)',
      [['图表 结果/a (v2).pdf'],['草稿.md'],['x.xlsx']]],
    [String.raw`已输出：figs/图\ 1\(new\).pdf，“脚本 A.py”:5:8；file:///data/实验/图%20B.png`,
      [['figs/图 1(new).pdf'],['脚本 A.py',5],['图 B.png']]],
    ['参见（[段落](<docs/草稿%20A.md#L15>)）和 (plots/figure(v1).png)。',
      [['docs/草稿 A.md',15],['plots/figure(v1).png']]]
  ];
  for (const [row,expected] of rows) {
    const hits=[...scan(row,root)];
    assert.deepEqual(hits.map(h=>[h.path,h.line,h.endLine]),
      expected.map(([p,l=null,e=null])=>[p,l,e]),row);
    let end=0;
    for (const h of hits) {
      assert.ok(h.offset>=end);
      end=h.offset+h.text.length;
      assert.equal(row.slice(h.offset,end),h.text);
    }
  }
});

test('neither parsing nor scanning salvages a local filename from an unsafe destination',()=>{
  const {parse,scan}=window.figureLinks;
  for (const input of ['/tmp/outside folder/secret.md','../secret dir/data.xlsx','./.secret private/notes.md',
    '[alias.md](https://example.org/a.md "title.md")','[notes.md](../my notes.md)',
    '[notes.md](%2e%2e%2fnotes.md)','[test.md](%2Fetc%2Foutside.md)','[x](bad%0Aname.md)',
    'https://example.org/path/(x.md)','//host/abc.txt','file://host/report.md',
    'file:///tmp/other.md#L12','/data/实验/../secret.md','scripts/bad.py:2:0','q.md#L4-L3',
    'a.png#L2','$(cat fake.md)','safe\u202efile.md','./%2e%2e/bad.md','[notes.md](incomplete.md',
    '['.repeat(4000)+'.md','a'.repeat(8192)+'.md']) {
    assert.equal(parse(input,root),null,input.slice(0,120));
    assert.deepEqual([...scan(input,root)],[],input.slice(0,120));
  }
  assert.equal(parse(null,root),null);
});

test('scientific comparisons and nested code spans keep the following source references clickable',()=>{
  const {scan}=window.figureLinks;
  for (const row of [
    '  • Results.md，第 199–205 行 (Results.md#L199)',
    '  > q < 0.05，详见（`Results.md#L199`）',
    'n<=10 或 p<.05（**Results.md#L199**）',
    'P<0.05，FC > 2（ **`Results.md#L199`** ）'
  ]) {
    const hits=[...scan(row,root)], last=hits.at(-1);
    assert.equal(last?.line,199,row);
    assert.equal(last.path,'Results.md');
    assert.equal(last.text,'Results.md#L199');
    assert.equal(last.offset,row.indexOf(last.text));
    assert.ok(hits.every(h=>!h.markdown));
  }
  const row='见 (Results.md#L199, Results2.md#L3) 和（图A.pdf、图B.pdf），另见 <./图 C.pdf>。';
  assert.deepEqual([...scan(row,root)].map(h=>h.path),['Results.md','Results2.md','图A.pdf','图B.pdf','图 C.pdf']);
});

test('history can render a Markdown label while the terminal retains the precise destination range',()=>{
  const {scan}=window.figureLinks;
  const report=String.raw`[结果\]说明](<./稿件/结果%20A\(v2\).md#L3-L5> "说明")`;
  const plot='![图一](figures/a.pdf)';
  const row='🌿 参见'+report+'，以及'+plot+' 和 [外部.md](https://example.org/a.md)。';
  const hits=[...scan(row,root)];
  assert.equal(hits.length,2);
  for (const [hit,token,label] of [[hits[0],report,'结果\\]说明'],[hits[1],plot,'图一']]) {
    const {from,to}=hit.markdown;
    assert.equal(hit.markdown.label,label);
    assert.equal(row.slice(from,to),token);
    assert.equal(row.slice(hit.offset,hit.offset+hit.text.length),hit.text);
    assert.ok(from<hit.offset && hit.offset+hit.text.length<to);
  }
  assert.deepEqual(hits.map(h=>[h.path,h.line,h.endLine]),[['稿件/结果 A(v2).md',3,5],['figures/a.pdf',null,null]]);
});

test('plain and mouse-tracking terminals consume only deliberate Ctrl + primary clicks',()=>{
  const ctrl={ctrlKey:true};
  for (const tracking of [false,true]) {
    const {opened,links,click,state,mouse,binding}=terminal(['review.pdf'],80,tracking);
    const [link]=links();
    for (const keys of [{},{metaKey:true},{...ctrl,button:1},{...ctrl,button:2},
        {...ctrl,detail:2},{...ctrl,altKey:true},{...ctrl,shiftKey:true},{...ctrl,metaKey:true}])
      assert.equal(click(link,keys),false);
    state.selected=true;
    assert.equal(click(link,ctrl),false);
    state.selected=false;
    assert.equal(mouse('mousedown',30,1,ctrl),false);
    mouse('mouseup',1,1,ctrl);
    mouse('mousedown',1,1,{});
    mouse('mouseup',1,1,ctrl);
    assert.equal(mouse('mousedown',1,1,ctrl),true);
    assert.equal(mouse('mouseup',1,1,{}),true);
    mouse('mousedown',1,1,ctrl);
    mouse('mousemove',5,1,ctrl);
    mouse('mouseup',1,1,ctrl);
    mouse('mousedown',1,1,ctrl);
    state.visit++;
    mouse('mouseup',1,1,ctrl);
    mouse('mousedown',1,1,ctrl);
    mouse('pointercancel',1,1);
    mouse('mouseup',1,1,ctrl);
    assert.deepEqual(opened,[]);
    assert.equal(click(link,ctrl),true);
    assert.deepEqual(opened,['review.pdf']);
    binding.dispose();
    assert.equal(click(link,ctrl),false);
  }
});

test('OSC 8 checks the bound absolute destination and rejects stale or deceptive links',()=>{
  const ctrl={ctrlKey:true};
  const {links,click,mouse,state,opened}=terminal(['label.pdf']);
  const [label]=links();
  const uri='file:///data/实验/actual.R#L10-L13';
  for (const invalid of ['file:///elsewhere.pdf', 'https://host/label.pdf']) {
    state.hover={uri:invalid,range:label.range};
    assert.equal(click(label,ctrl),false);
  }
  state.hover={uri,range:label.range};
  click(label);
  click(label,{metaKey:true});
  mouse('mousedown',1,1,ctrl);
  state.hover=null;
  mouse('mouseup',1,1,ctrl);
  assert.deepEqual(opened,[]);
  state.hover={uri,range:label.range};
  assert.equal(click(label,ctrl),true);
  assert.deepEqual(opened,[['actual.R',10,13]]);
});

function reported(rows,tracking=false) {
  const fixture=terminal(rows,120,tracking,false);
  const {term,binding}=fixture, markers=[];
  const normal=term.buffer.normal=term.buffer.active;
  Object.assign(normal,{type:'normal',baseY:0,cursorY:0,cursorX:0});
  term.registerMarker=()=>{
    const b=term.buffer.active;
    const marker={line:b.baseY+b.cursorY,isDisposed:false,
      onDispose(f){ this.release=f; },
      dispose(){ this.line=-1; this.isDisposed=true; this.release(); }};
    markers.push(marker);
    return marker;
  };
  function report(y,cwd,column=0) {
    Object.assign(term.buffer.active,{cursorY:y-1,cursorX:column});
    binding.recordDirectory(cwd);
  }
  return {...fixture,markers,normal,report};
}

test('Ctrl+click resolves each relative reference at its original OSC 7 directory',()=>{
  const ctrl={ctrlKey:true};
  const {report,links,click,opened,binding,markers}=reported([
    'before.md', 'run.py:11', '[读图](./图%20A.pdf) data.xlsx', 'old.md new.md', 'run.py:11'
  ],true);
  report(2,root+'/子 目录/');
  for (let i=0;i<100;i++) report(3,root+'/子 目录/');
  report(4,root+'/after',7);
  assert.equal(markers.length,2);
  for (let y=1;y<=5;y++) for (const link of links(y)) {
    assert.equal(click(link),false);
    assert.equal(click(link,ctrl),true);
  }
  assert.deepEqual(opened,['before.md',['子 目录/run.py',11,null],'子 目录/图 A.pdf','子 目录/data.xlsx',
                           '子 目录/old.md','after/new.md',['after/run.py',11,null]]);
  binding.dispose();
  assert.ok(markers.every(m=>m.isDisposed));
});

test('directory markers follow reflow and trimming, without leaking between xterm buffers',()=>{
  const ctrl={ctrlKey:true};
  const {term,report,normal,links,click,opened,markers}=reported(['x.md','x.md','x.md','x.md','x.md']);
  report(1,root+'/first');
  report(3,root+'/second');
  markers[1].line=3;
  click(links(3)[0],ctrl);
  click(links(4)[0],ctrl);
  normal.baseY=1;
  markers[0].dispose();
  markers[1].line--;
  click(links(1)[0],ctrl);
  click(links(3)[0],ctrl);
  term.buffer.active={...normal,type:'alternate',baseY:0};
  click(links(1)[0],ctrl);
  report(1,root+'/tui');
  click(links(1)[0],ctrl);
  term.buffer.active=normal;
  click(links(1)[0],ctrl);
  assert.deepEqual(opened,['first/x.md','second/x.md','first/x.md','second/x.md',
                           'second/x.md','tui/x.md','first/x.md']);
});

test('out-of-workspace reports cannot rebase relative links or alter absolute and OSC 8 targets',()=>{
  for (const cwd of ['/elsewhere',root+'-other',root+'/.ssh',root+'/bad/..',null]) {
    const {report,links,click,opened,state}=reported([
      'secret.md', root+'/absolute.pdf', 'file://'+root+'/file.md', '../test.md'
    ]);
    report(1,cwd);
    assert.deepEqual(links(1),[]);
    assert.deepEqual(links(4),[]);
    click(links(2)[0],{ctrlKey:true});
    click(links(3)[0],{ctrlKey:true});
    const label={range:{start:{x:1,y:1},end:{x:9,y:1}},activate(){}};
    state.hover={uri:'file://'+root+'/target.md#L3',range:label.range};
    click(label,{ctrlKey:true});
    assert.deepEqual(opened,['absolute.pdf','file.md',['target.md',3,null]]);
  }
});
